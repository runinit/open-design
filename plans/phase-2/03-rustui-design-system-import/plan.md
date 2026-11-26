# Plan 2C: Rust Local Design System Import & `rust-ui.com` / `dioxus-components` Importer

- **Workstream:** Phase 2 — Agent 2C (Parallel Wave 1)
- **Suggested branch:** `feat/p2-rustui-ds-import`
- **Depends on:** Phase 1 merged
- **Blocks:** Agent 2D (Wave 2 Integration)

---

## 1. Objective

1. Extend OpenDesign's local design-system importer (`apps/daemon/src/design-systems/import.ts`) to scan Rust UI repositories (`.rs` and `.slint` components + `Cargo.toml` package metadata and Rust UI framework detection).
2. Add `apps/daemon/src/design-systems/rustui-import.ts` (mirroring `shadcn-import.ts`) to import `rust-ui.com` / `dioxus-components` / `dioxus-primitives` component kits directly into OpenDesign design-system packages (`DESIGN.md` + `tokens.css` + `design-tokens.json` + `tailwind-v4.css` + `components.manifest.json`).
3. Expose dual-track parity via HTTP (`POST /api/design-systems/import/rust-ui`) and CLI (`od design-systems import-rust-ui <reference>`).

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `apps/daemon/src/design-systems/rustui-import.ts` *(new module)*
- `apps/daemon/src/design-systems/import.ts`
- `apps/daemon/src/routes/static-resource.ts` *(add `POST /api/design-systems/import/rust-ui` right next to `POST /api/design-systems/import/shadcn`)*
- `apps/daemon/src/cli.ts` *(add `import-rust-ui` subcommand right next to `import-shadcn`)*
- `apps/daemon/src/cli-help/design-systems-cli-help.ts`
- `apps/daemon/tests/rustui-import.test.ts` *(new test file)*

Do **NOT** modify `apps/daemon/src/design-systems/rust-colors.ts`, `token-evidence.ts`, `design-systems/index.ts`, or `apps/daemon/src/plugins/atoms/*`. (Wave 2 will wire `extractRustColors` into `import.ts` after merging Agent 2B.)

---

## 3. Required Reading Before Editing

1. `apps/daemon/src/design-systems/import.ts` — lines 1–320 and component/manifest rendering helpers.
2. `apps/daemon/src/design-systems/shadcn-import.ts` — full architecture, SSRF egress safety (`assertFetchableUrl`), fetch budget (`withFetchBudget`), and temp-dir materialization into `importLocalDesignSystemProject`.
3. `apps/daemon/src/routes/static-resource.ts` — lines 1390–1445 (`POST /api/design-systems/import/shadcn`).
4. `apps/daemon/src/cli.ts` — lines 10660–10680 and 10884–10925 (`import-shadcn`).
5. `apps/daemon/src/cli-help/design-systems-cli-help.ts`.

---

## 4. Detailed Implementation Steps

### Step 1: Extend `apps/daemon/src/design-systems/import.ts`

1. Extend `DesignSystemProjectSource` union with:
   ```ts
   | {
       type: 'rust-ui';
       reference: string;
       registryUrl?: string;
       item?: string;
       homepage?: string;
       importedAt?: string;
     }
   ```
2. Extend `COMPONENT_EXTENSIONS` (line 115) with `'.rs'` and `'.slint'`:
   ```ts
   const COMPONENT_EXTENSIONS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.rs', '.slint']);
   ```
   Also check `findComponentSignals` so snake_case Rust filenames (`button.rs`, `input.rs`, `card.rs`, `navbar.rs`, `sidebar.rs`, `dialog.rs`, `badge.rs`) match `COMPONENT_NAMES` case-insensitively!
3. Add `readCargoProjectMetadata(sourceRoot)` alongside `readPackageJson(sourceRoot)` in `scanProject`:
   - Reads root `Cargo.toml` if present; extracts `[package]` `name` and `description`, plus detects Rust UI tech dependencies (`dioxus`, `dioxus-primitives`, `dioxus-components`, `leptos`, `slint`, `iced`, `gpui`, `egui`, `eframe`, `freya`, `makepad-widgets`, `ratatui`, `tailwindcss`).
   - Merges `packageName`, `packageDescription`, and `packageTech` (de-duplicated) when `package.json` is absent or sparse.
4. Keep `IGNORED_DIRS` skipping `'target'` (already present on line 111!).

### Step 2: Create `apps/daemon/src/design-systems/rustui-import.ts`

Mirror the exact security, budget, and delegation pattern of `shadcn-import.ts`:

1. **Supported reference forms (`parseRustUiReference(input: string)`):**
   - `rust-ui:<kit-or-component>` (shorthand defaulting to official `rust-ui` / `dioxus-components` GitHub registry: e.g. `DioxusLabs/components` or configurable default registry URL, selecting `<kit-or-component>`).
   - `<owner>/<repo>/<item>[#<ref>]` — GitHub shorthand resolving a Rust UI / Dioxus component registry manifest (`registry.json` or `components.json` or `rust-ui.json`, supporting both shadcn-compatible `cssVars` + `.rs`/`.css` `files[]` AND Dioxus components kit layout where `theme.css` / `tokens.css` + `src/components/<item>/mod.rs` + `style.css` live in the repo).
   - `https://<host>/.../<item>.json[#<item>]` (or `http://127.0.0.1:...` / `http://localhost:...` for loopback testing) — direct registry JSON or index JSON URL.
2. **Strict network & filesystem safety (matching `shadcn-import.ts`):**
   - Validate every URL against SSRF egress rules (`https:` only, except loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]`; reject private/link-local/non-routable IP literals; `redirect: 'error'`).
   - Bounded per-request timeout (15s), overall wall-clock ceiling (60s), max document bytes (2 MiB), max file bytes (256 KiB), max files (100), max total fetches (200).
   - Path-traversal protection when materializing files under `rust-ui-files/` inside `mkdtemp(path.join(tmpRoot, 'rustui-design-system-imports', 'kit-'))`.
3. **Materialization into OpenDesign design-system package:**
   - Supports:
     - `cssVars` (`theme` / `light` / `dark`, including bare HSL triplets, OKLCH, and hex values) → writes `tokens.css`.
     - Inline or fetched `.css` theme files (`dx-components-theme.css`, `theme.css`, `style.css`, `main.css`) → writes under `rust-ui-files/` so `importLocalDesignSystemProject` extracts all CSS custom properties (`--primary-color-*`, `--secondary-color-*`, `--background`, `--foreground`, etc.).
     - Inline or fetched `.rs` component files (e.g. `button/mod.rs`, `card/mod.rs`) → writes under `rust-ui-files/components/` so `importLocalDesignSystemProject` captures component signals and source evidence.
     - Synthesizes a clean `README.md` and `Cargo.toml` snippet describing the imported kit (`dioxus`, `dioxus-primitives` / `rust-ui`) so `DESIGN.md` and `USAGE.md` accurately reflect Dioxus + `rust-ui` usage!
   - Calls `importLocalDesignSystemProject(tempDir, userDesignSystemsRoot, { ..., source: { type: 'rust-ui', ... } })` and cleans up `tempDir` in `finally`.
4. **Injectable `fetchImpl`** in `RustUiDesignSystemImportOptions` for fast, offline deterministic unit tests.

### Step 3: Wire HTTP Route & CLI Subcommand

1. In `apps/daemon/src/routes/static-resource.ts`:
   - Import `importRustUiDesignSystemProject` from `../design-systems/rustui-import.js`.
   - Add `POST /api/design-systems/import/rust-ui` right after `POST /api/design-systems/import/shadcn` with identical `requireLocalOrigin`, workspace authority check, `reservedDesignSystemDirIds`, `claimImportedDesignSystem`, and `LocalDesignSystemImportError` mapping.
   - Note on temp dir: follow the Daemon data directory contract — pass `path.join(RUNTIME_DATA_DIR, 'tmp')` if available in route deps (or match `import/shadcn`'s existing tmpRoot argument without creating new cwd-relative defaults). Check what `ctx.paths` exposes in `static-resource.ts`!
2. In `apps/daemon/src/cli.ts` & `apps/daemon/src/cli-help/design-systems-cli-help.ts`:
   - Add `od design-systems import-rust-ui <reference> [--name <name>] [--import-mode <mode>] [--craft <slugs>] [--json] [--daemon-url <url>]` posting to `/api/design-systems/import/rust-ui`.

### Step 4: Write Comprehensive Tests (`apps/daemon/tests/rustui-import.test.ts`)

Cover:
- `parseRustUiReference`: shorthand `rust-ui:button`, GitHub `DioxusLabs/components/button#main`, direct `https://...` URL with/without `#fragment`, rejection of empty/malformed/private-IP/non-loopback-http URLs.
- `importRustUiDesignSystemProject` with mocked `fetchImpl`:
  - Registry JSON with `cssVars` + `.rs` + `.css` component files produces a complete valid design system (`DESIGN.md`, `tokens.css`, `design-tokens.json`, `tailwind-v4.css`, `components.manifest.json`, `manifest.json` with `source.type === 'rust-ui'`).
  - Registry index URL with `#item` fragment resolves the selected kit.
  - Path traversal in `files[].target` (`../../etc/passwd`) is rejected with `BAD_REQUEST`.
- `importLocalDesignSystemProject` on a fixture Dioxus/Rust project directory containing `Cargo.toml`, `assets/theme.css`, and `src/components/button.rs` + `src/components/card.rs`:
  - Extracts crate name, description, `dioxus` tech, CSS variables, and detects `Button` & `Card` `.rs` components.

---

## 5. Verification Commands

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test -- tests/rustui-import.test.ts
pnpm guard
```
