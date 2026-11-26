# Plan 2A: Cargo-Aware Migration Atoms (`code-import`, `design-extract`, `rewrite-plan`, `build-test`)

- **Workstream:** Phase 2 — Agent 2A (Parallel Wave 1)
- **Suggested branch:** `feat/p2-cargo-migration-atoms`
- **Depends on:** Phase 1 merged
- **Blocks:** Agent 2D (Wave 2 Integration)

---

## 1. Objective

Make OpenDesign's four core code-migration atoms (`code-import`, `design-extract`, `rewrite-plan`, `build-test`) natively understand Cargo / Rust UI repositories (single-crate and Cargo workspaces) while preserving 100% backward compatibility with JS/TS web repositories.

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `apps/daemon/src/plugins/atoms/cargo-manifest.ts` *(new module)*
- `apps/daemon/src/plugins/atoms/code-import.ts`
- `apps/daemon/src/plugins/atoms/design-extract.ts`
- `apps/daemon/src/plugins/atoms/rewrite-plan.ts`
- `apps/daemon/src/plugins/atoms/build-test.ts`
- `apps/daemon/tests/plugins-code-import.test.ts`
- `apps/daemon/tests/plugins-cargo-migration.test.ts` *(new test file)*

Do **NOT** modify `apps/daemon/src/design-systems/*`, `apps/daemon/src/routes/*`, `apps/daemon/src/cli.ts`, or any files outside your owned list.

---

## 3. Required Reading Before Editing

1. `apps/daemon/src/plugins/atoms/code-import.ts`
2. `apps/daemon/src/plugins/atoms/design-extract.ts`
3. `apps/daemon/src/plugins/atoms/rewrite-plan.ts`
4. `apps/daemon/src/plugins/atoms/build-test.ts`
5. `apps/daemon/tests/plugins-code-import.test.ts`

---

## 4. Detailed Implementation Steps

### Step 1: Create `apps/daemon/src/plugins/atoms/cargo-manifest.ts`

Implement a zero-dependency, deterministic TOML section parser scoped cleanly to `Cargo.toml` metadata (no shell-outs, no external TOML package required unless already in `apps/daemon/package.json` — keep it self-contained and fast):

1. Export types & functions:
   - `CargoManifestSummary`:
     ```ts
     export interface CargoManifestSummary {
       name?: string;
       version?: string;
       description?: string;
       workspaceMembers?: string[];
       dependencies: Record<string, string>;
       devDependencies: Record<string, string>;
       workspaceDependencies?: Record<string, string>;
     }
     ```
   - `parseCargoToml(raw: string): CargoManifestSummary`
     - Strips `# ...` line comments (outside quoted strings).
     - Parses `[package]` (`name`, `version`, `description`).
     - Parses `[workspace]` `members = [...]` (including multi-line arrays).
     - Parses `[dependencies]`, `[dev-dependencies]`, `[build-dependencies]`, `[workspace.dependencies]`, and dotted forms like `[dependencies.dioxus]` (`version = "0.6"` / inline table `{ version = "0.6", features = [...] }` / `{ workspace = true }` / git/path specs).
   - `readCargoManifest(repoPath: string): Promise<CargoManifestSummary | undefined>`:
     - Reads root `Cargo.toml`. If it defines `workspaceMembers`, also best-effort reads member `Cargo.toml` files (bounded to e.g. 24 concrete non-glob/simple-glob members, never leaving `repoPath`) and merges member dependencies into `dependencies` / `devDependencies` so workspace crates like `crates/app/Cargo.toml` still get accurate framework detection.
   - `detectRustUiFramework(cargo: CargoManifestSummary | undefined)`:
     - Checks merged dependencies (`dependencies`, `devDependencies`, `workspaceDependencies`) in priority order:
       - `dioxus` (or `dioxus-web` / `dioxus-desktop` / `dioxus-fullstack`) → `'dioxus'`
       - `leptos` → `'leptos'`
       - `slint` → `'slint'`
       - `iced` → `'iced'`
       - `gpui` → `'gpui'`
       - `eframe` or `egui` → `'egui'`
       - `freya` → `'freya'`
       - `makepad-widgets` or `makepad_widgets` → `'makepad'`
       - `ratatui` → `'ratatui'`
       - otherwise `undefined`
   - `detectRustStyleSystem(repoPath: string, cargo: CargoManifestSummary | undefined, pkgTailwind: boolean)`:
     - Returns `'tailwind'` if `tailwind.config.*` / `input.css` with `@import "tailwindcss"` / `package.json` tailwindcss / `Dioxus.toml` referencing tailwind exists.
     - Returns `'css'` if `dioxus` or `leptos` is present and `.css` / `assets/` styles exist.
     - Returns `'native-theme'` for `slint | iced | gpui | egui | freya | makepad | ratatui`.

### Step 2: Update `apps/daemon/src/plugins/atoms/code-import.ts`

1. Add `'target'` to `SKIPLIST` (prevents walking multi-GB Cargo build trees).
2. Extend `CodeImportFileEntry['language']` with `'rs' | 'toml' | 'slint' | 'wgsl'`.
3. Extend `LANG_EXT` with:
   ```ts
   '.rs':    'rs',
   '.toml':  'toml',
   '.slint': 'slint',
   '.wgsl':  'wgsl',
   ```
4. Extend `CodeImportIndex` unions:
   - `framework`: add `'dioxus' | 'leptos' | 'slint' | 'iced' | 'gpui' | 'egui' | 'freya' | 'makepad' | 'ratatui'`
   - `packageManager`: add `'cargo'`
   - `styleSystem`: add `'native-theme'`
   - `routes.kind`: add `'dioxus-router' | 'leptos-router'`
   - Optional field `cargoToml?: CargoManifestSummary`
5. In `runCodeImport`:
   - Read `cargo = await readCargoManifest(repoPath)` alongside `readPackageJson(repoPath)`.
   - Framework detection: keep existing JS/TS detection first if `package.json` identifies a JS framework (`next`, `vite`, etc.), and fall back to `detectRustUiFramework(cargo)` when JS framework is `'unknown'` (or prefer Rust UI when `Cargo.toml` declares a Rust UI crate and `package.json` only holds Tailwind tooling!). **Important:** A Dioxus + Tailwind repo often has a `package.json` with ONLY `tailwindcss` in `devDependencies` — make sure `detectFramework` returns `'dioxus'` (not `'unknown'`) and `detectPackageManager` returns `'cargo'` when `Cargo.toml` is present and no JS framework owns the app!
   - Dependency edge extraction:
     - For `lang === 'rs'`, extract `use ...;` paths (e.g. `use crate::components::Button;`, `use dioxus::prelude::*;`) and `mod <name>;` declarations via clean non-backtracking regexes (`extractRustImports(text)`).
     - For `lang === 'slint'`, extract `import { ... } from "...";` paths (`extractSlintImports(text)`).
   - Route detection:
     - For `framework === 'dioxus'`: detect `#[derive(...Routable...)]` in walked `.rs` files or `dioxus-router` dep → `{ kind: 'dioxus-router' }`.
     - For `framework === 'leptos'`: detect `leptos_router` / `leptos-router` dep or `<Routes` in walked `.rs` files → `{ kind: 'leptos-router' }`.
   - Attach `index.cargoToml = cargo` when `cargo` is present.

### Step 3: Update `apps/daemon/src/plugins/atoms/design-extract.ts`

1. Extend the scanned language allowlist in `runDesignExtract` (line 63) to include `'rs'` and `'slint'`:
   ```ts
   if (lang !== 'css' && lang !== 'scss' && lang !== 'ts' && lang !== 'tsx' &&
       lang !== 'js' && lang !== 'jsx' && lang !== 'html' && lang !== 'json' &&
       lang !== 'rs' && lang !== 'slint') {
     continue;
   }
   ```
2. Keep `collector.scanText({ text, file: entry.path, language: lang })` unchanged so Wave 2 automatically gets Rust color token extraction once Agent 2B's `token-evidence.ts` update merges.

### Step 4: Update `apps/daemon/src/plugins/atoms/rewrite-plan.ts`

1. Extend `SHELL_BASENAMES` with Rust entry/theme/manifest boundaries:
   - `'main.rs'`, `'lib.rs'`, `'app.rs'`, `'theme.rs'`, `'Cargo.toml'`, `'Dioxus.toml'`, `'Trunk.toml'`, `'app.slint'`, `'main.slint'`, `'theme.slint'`
2. Extend `ROUTE_DIR_HINT` to include `(?:^|\/)(?:app|pages|views|routes|screens)\/`.
3. In `classifyOne(file)`:
   - Files matching `/(?:^|\/)(?:views|pages|routes|screens)\//` with `.rs` or `.slint` extension (excluding `mod.rs` if you want, or including `mod.rs` as `'route'`) classify as `'route'`.
   - Files under `components/` (e.g. `src/components/button.rs`, `ui/components/card.slint`) classify as `'leaf'`.
   - `Cargo.toml` / `Dioxus.toml` classify as `'shell'`.
4. Extend `leafFiles` filter in `composeSteps` (line 188) to include `.rs` and `.slint`:
   ```ts
   const leafFiles = args.ownership.filter(
     (o) => o.layer === 'leaf' && /\.(?:tsx|jsx|ts|js|vue|svelte|rs|slint)$/.test(o.file),
   );
   ```

### Step 5: Update `apps/daemon/src/plugins/atoms/build-test.ts`

1. Add an optional `hasBinaryFn?: (bin: string) => Promise<boolean>` to `BuildTestRunOptions` (defaulting to a safe `PATH` lookup checking executable files across `process.env.PATH`, no shell spawning needed).
2. In `inferCommands(cwd, hasBinaryFn)`:
   - First try `package.json` as today. If `package.json` yields at least one of `build` or `test`, return it (preserving existing behavior).
   - Otherwise, check for `Cargo.toml` in `cwd`:
     - Read `Cargo.toml` (and check for `Dioxus.toml` in `cwd`).
     - Is Dioxus project? (`Dioxus.toml` exists OR parsed `Cargo.toml` depends on `dioxus`).
     - If Dioxus project and `await hasBinary('dx')` is true: `build = 'dx check'`, else `build = 'cargo check --all-targets'`.
     - `test = 'cargo test'`.
   - Update skipReason messages to mention `Cargo.toml` alongside `package.json`.

### Step 6: Tests

1. Extend `apps/daemon/tests/plugins-code-import.test.ts` with tests covering:
   - Cargo Dioxus + Tailwind repo (skips `target/`, detects `framework: 'dioxus'`, `packageManager: 'cargo'`, `styleSystem: 'tailwind'`, `routes: { kind: 'dioxus-router' }`, extracts `use`/`mod` imports).
   - Cargo workspace with member crate using `gpui` or `slint` (`styleSystem: 'native-theme'`, `.slint` import extraction).
2. Create `apps/daemon/tests/plugins-cargo-migration.test.ts` testing:
   - `parseCargoToml` edge cases (inline tables, `[workspace.dependencies]`, `[dependencies.leptos]`, comments, multi-line workspace members).
   - `runDesignExtract` scanning `.rs` and `.slint` files (extracting hex/CSS colors & recording scanned files).
   - `runRewritePlan` ownership tiers on a Rust UI repo (`Cargo.toml`, `Dioxus.toml`, `src/main.rs`, `src/theme.rs` → `shell`; `src/views/home.rs` → `route`; `src/components/button.rs` → `leaf`; `src/lib/state.rs` → `shared`) and verifying `.rs`/`.slint` leaf rewrite steps are generated.
   - `runBuildTest` with mock `spawnFn` + `hasBinaryFn`:
     - Dioxus repo with `dx` present → runs `dx check` + `cargo test`.
     - Dioxus repo without `dx` → runs `cargo check --all-targets` + `cargo test`.
     - Generic Rust repo (`Cargo.toml` only) → runs `cargo check --all-targets` + `cargo test`.
     - JS `package.json` repo continues to take precedence when scripts exist.

---

## 5. Verification Commands

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test -- tests/plugins-code-import.test.ts tests/plugins-cargo-migration.test.ts
pnpm guard
```
