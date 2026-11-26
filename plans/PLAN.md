# OpenDesign Fork: Dioxus & Rust UI Support — Master Plan

> **Target codebase:** Fork of `nexu-io/open-design` (local baseline at `~/04_Src/open-design`)
> **Scope:** First-class design, export, codebase migration, design-system import, and live preview support for **Dioxus** (including `rust-ui.com` / `dioxus-components` / `dioxus-primitives`) and the broader **Rust UI** ecosystem (**Leptos**, **Slint**, **Iced**, **GPUI**, **egui/eframe**, **Freya**, **Makepad**, **Ratatui**).

---

## 1. Strategic Architecture & Fork Principles

OpenDesign is a local-first AI design workspace (`apps/web` Next.js 16 + `apps/daemon` Express/SQLite + `packages/contracts` + `plugins/` + `skills/` + `design-systems/`). Rather than replacing its instant HTML/CSS design canvas, our fork extends OpenDesign cleanly along its native seams:

1. **Keep fork diff minimal and upstream-mergeable:** Isolate new Rust-specific logic into dedicated modules (`apps/daemon/src/wasm-preview.ts`, `apps/daemon/src/design-systems/rust-colors.ts`, `apps/daemon/src/design-systems/rustui-import.ts`, new plugin/skill directories) with surgical hook points in existing files (`projects.ts`, `routes/project/index.ts`, migration atoms).
2. **Respect OpenDesign's architecture boundaries** (`specs/current/architecture-boundaries.md`):
   - `apps/web` stays presentation-only (no filesystem, no Cargo/CLI spawning).
   - `apps/daemon` owns all filesystem resolution, MIME serving, Cargo/`dx` invocation, and process lifecycle.
   - `packages/contracts` holds shared pure-TS DTOs and union types.
3. **Preserve dual-track parity:** Every user-facing capability works via both the web/desktop Studio UI and the `od` CLI / MCP server.
4. **Two-tier preview strategy for Rust UI:**
   - **Web/WASM Rust UI (Dioxus Web, Leptos, egui/eframe, Slint WASM, Iced WASM, Makepad):** Leverage OpenDesign's existing cross-origin-isolated **Powered Preview** (`od-<hash>.localhost` + `Document-Isolation-Policy: isolate-and-credentialless`), extended with proper `application/wasm` serving, static bundle resolution, and eventually a managed `dx serve` / `trunk serve` dev-server proxy.
   - **Native-only & TUI Rust UI (GPUI, Freya, Dioxus Desktop, Ratatui):** Pair fast HTML/CSS design-twin prototyping + export/migration with PTY `<TerminalViewer>` (for Ratatui) or headless snapshot capture (for GPUI/Freya).

---

## 2. Three-Phase Roadmap

### Phase 1 — Foundations, WASM Serving, Export Plugins & Design Skills *(Detailed plans ready)*
**Goal:** Make OpenDesign immediately useful for Dioxus & Rust UI workflows with minimal core diff and zero breaking changes to upstream flows.

| Workstream | Deliverable | Core vs Content |
|---|---|---|
| **1A** (`01-daemon-wasm-and-rust-files`) | Fix `.wasm` (`application/wasm`), `.rs`, `.toml`, `.slint`, `.wgsl` MIME & `kindFor` classification; add static Dioxus/Trunk WASM preview bundle resolution; verify Powered Preview serves WASM cleanly | Small core daemon patch |
| **1B** (`02-dioxus-export-plugin`) | Official `od-dioxus-export` scenario plugin (`rsx!`, `#[component]`, `asset!()`, Tailwind v4 / CSS, `rust-ui` / `dioxus-primitives` option, 18-locale metadata) | Bundled plugin |
| **1C** (`03-rustui-export-plugin`) | Official `od-rustui-export` multi-framework scenario plugin (Leptos, Slint, Iced, GPUI, egui, Freya, Ratatui) with framework reference specs | Bundled plugin |
| **1D** (`04-dioxus-and-rustui-skills`) | Functional skills `skills/dioxus-design/` and `skills/rust-ui/` with curated pattern & component references | Bundled skills |
| **2** (`05-integration-and-verification`) | Register scenarios in roster test & marketplace manifest; run `pnpm guard`, `pnpm typecheck`, vitest, `od plugin validate`, and WASM smoke check | Integration & QA |

**Exit criteria for Phase 1:**
- An agent can design in Studio using any of the 151 design systems and export idiomatic Dioxus (`rsx!` + `rust-ui`) or Leptos/Slint/Iced/GPUI/egui/Ratatui code via first-party plugins.
- Opening a `.rs`, `.toml`, `.slint`, or `.wgsl` file in Studio displays it as syntax-highlighted code instead of binary.
- A pre-built Dioxus Web / Trunk WASM app inside a project loads cleanly in Studio's Powered Preview iframe with `Content-Type: application/wasm` and cross-origin isolation headers.

---

### Phase 2 — Cargo Repo Migration & Rust Design System Import *(Detailed plans ready)*
**Goal:** Point OpenDesign at any existing Rust UI git repository to extract a `DESIGN.md` design system or run the full `od-code-migration` patch-and-verify devloop.

1. **Cargo-aware `code-import` atom** (`apps/daemon/src/plugins/atoms/code-import.ts` + `cargo-manifest.ts`):
   - Add `'target'` to `SKIPLIST` (prevents walking multi-GB Cargo build trees).
   - Add `.rs`, `.toml`, `.slint`, `.wgsl` to `LANG_EXT`; extract `use ...;` / `mod ...;` and Slint `import` dependency edges.
   - Parse `Cargo.toml` (including `[workspace]` members and `[workspace.dependencies]`) to detect `framework` (`dioxus`, `leptos`, `slint`, `iced`, `gpui`, `egui`, `freya`, `makepad`, `ratatui`), `packageManager: 'cargo'`, `styleSystem` (`tailwind`, `css`, `native-theme`), and routes (`#[derive(Routable)]`, Leptos `<Routes>`).
2. **Rust-aware `design-extract` & `rewrite-plan` atoms**:
   - Extend `apps/daemon/src/plugins/atoms/design-extract.ts` allowlist to scan `.rs` and `.slint`.
   - Extend `apps/daemon/src/plugins/atoms/rewrite-plan.ts` ownership tiers for Rust conventions (`main.rs`, `lib.rs`, `app.rs`, `theme.rs`, `Cargo.toml`, `Dioxus.toml` as `shell`; `src/views/`, `src/pages/` as `route`; `src/components/` as `leaf`).
3. **Cargo-aware `build-test` atom** (`apps/daemon/src/plugins/atoms/build-test.ts`):
   - Fallback from `package.json` to `Cargo.toml`:
     - Dioxus projects (`Dioxus.toml` or `dioxus` dep): `dx check` (if `dx` on `PATH`) else `cargo check --all-targets`; tests: `cargo test`.
     - Other Rust crates: `cargo check --all-targets` and `cargo test`.
4. **Rust Design System Importer & Color/Token Extractor**:
   - Extend `apps/daemon/src/design-systems/import.ts` (`COMPONENT_EXTENSIONS` + `.rs`/`.slint`, `Cargo.toml` package scan).
   - Add `apps/daemon/src/design-systems/rust-colors.ts` (mirroring `swift-colors.ts`) to extract hex/RGB/HSLA tokens from GPUI (`rgb(0x...)`, `hsla(...)`), Iced (`Color::from_rgb`), egui (`Color32::from_rgb`), and Slint `Palette` definitions.
   - Add `apps/daemon/src/design-systems/rustui-import.ts` (mirroring `shadcn-import.ts`) to import `rust-ui.com` / `dioxus-components` component kits directly into OpenDesign design-system packages (`DESIGN.md` + `tokens.css` + `components.manifest.json`).

---

### Phase 3 — Live Dioxus Studio (`dx serve` Proxy, Warm Sandbox & Native Bridges) *(Detailed plans ready)*
**Goal:** Turn OpenDesign into an interactive live-reloading Rust UI workbench, closing the feedback loop between agent edits and visual inspection.

1. **Daemon-managed Dev Preview Proxy (`/api/projects/:id/dev-preview/*`)**:
   - Controlled process templates (no free-form user shell commands, preserving the Agent Command Boundary): `dx serve --platform web --port <ephemeral>`, `trunk serve --port <ephemeral>`, `cargo leptos watch`.
   - Reverse-proxy HTTP + WebSocket (for `dx` hot-patch/HMR) onto the per-project isolated preview origin (`od-<hash>.localhost`), with automatic idle teardown and cleanup on project close/daemon shutdown.
   - Inject OpenDesign's `od-direct-edit.js` / comment / snapshot bridge into the proxied HTML response so **comment pins, inspect, and screenshot critique work live on a running Dioxus/Leptos app**.
2. **Pre-warmed Dioxus Component Sandbox (`dioxus-component` renderer)**:
   - Extend `apps/daemon/src/artifacts/manifest.ts` (`ALLOWED_KINDS`, `ALLOWED_RENDERERS`, `ALLOWED_EXPORTS += 'rs'`) and `apps/web/src/artifacts/renderer-registry.ts`.
   - Maintain a cached daemon-owned Cargo workspace (`$OD_DATA_DIR/cache/dioxus-sandbox/`) with `dioxus` + `rust-ui` + Tailwind precompiled, allowing single-file `.rs` component artifacts to swap `src/artifact.rs` and hot-patch in <1–2s.
3. **Non-WASM Preview Bridges**:
   - **Ratatui live preview:** Launch in managed PTY (`apps/daemon/src/routes/terminal.ts`) and surface directly inside `<TerminalViewer>` as a preview mode.
   - **GPUI / Freya / Desktop snapshot bridge:** Opt-in headless render runner emitting PNG frames into `.od/previews/` for visual review & critique theater.

---

## 3. Fork Hygiene & Git Workflow

1. Create fork of `nexu-io/open-design` and configure remotes:
   - `origin` → your fork
   - `upstream` → `https://github.com/nexu-io/open-design.git`
2. Develop on feature branches off `main` (e.g. `feat/phase-1-dioxus-rustui`), with one branch/worktree per parallel agent workstream.
3. Keep all fork-specific docs under `docs/rust-ui/` or `specs/current/` so upstream rebases stay clean.
4. Never commit generated artifacts or secrets; every PR/merge must pass:
   - `pnpm guard`
   - `pnpm typecheck`
   - Targeted `pnpm --filter @open-design/daemon test -- <files>`
   - `pnpm --filter @open-design/plugin-runtime typecheck`

---

## 4. Phase 1 Plan Index

Ready for multi-agent execution under `plans/phase-1/`:

- [`phase-1/ORCHESTRATION.md`](./phase-1/ORCHESTRATION.md) — Wave schedule, file ownership matrix, worktree/merge protocol, and verification checklist
- [`phase-1/01-daemon-wasm-and-rust-files/plan.md`](./phase-1/01-daemon-wasm-and-rust-files/plan.md) — **Agent 1A**: Daemon WASM MIME, Rust code classification & static WASM preview resolver
- [`phase-1/02-dioxus-export-plugin/plan.md`](./phase-1/02-dioxus-export-plugin/plan.md) — **Agent 1B**: `od-dioxus-export` official scenario plugin
- [`phase-1/03-rustui-export-plugin/plan.md`](./phase-1/03-rustui-export-plugin/plan.md) — **Agent 1C**: `od-rustui-export` multi-framework Rust UI export plugin
- [`phase-1/04-dioxus-and-rustui-skills/plan.md`](./phase-1/04-dioxus-and-rustui-skills/plan.md) — **Agent 1D**: `skills/dioxus-design/` and `skills/rust-ui/` functional skills
- [`phase-1/05-integration-and-verification/plan.md`](./phase-1/05-integration-and-verification/plan.md) — **Agent 2 (Wave 2)**: Roster test, marketplace registry, and full E2E verification

---

## 5. Phase 2 Plan Index

Ready for multi-agent execution under `plans/phase-2/`:

- [`phase-2/ORCHESTRATION.md`](./phase-2/ORCHESTRATION.md) — Wave schedule, zero-overlap file ownership matrix, handoff contract, and completion gate
- [`phase-2/01-cargo-migration-atoms/plan.md`](./phase-2/01-cargo-migration-atoms/plan.md) — **Agent 2A**: `cargo-manifest.ts` + Cargo-aware `code-import`, `design-extract`, `rewrite-plan`, `build-test`
- [`phase-2/02-rust-colors-and-token-evidence/plan.md`](./phase-2/02-rust-colors-and-token-evidence/plan.md) — **Agent 2B**: `rust-colors.ts` (GPUI/Iced/egui/Slint), `token-evidence.ts`, Form E swatch extraction
- [`phase-2/03-rustui-design-system-import/plan.md`](./phase-2/03-rustui-design-system-import/plan.md) — **Agent 2C**: `rustui-import.ts` + `import.ts` Cargo/.rs/.slint scan + HTTP & CLI parity
- [`phase-2/04-integration-and-verification/plan.md`](./phase-2/04-integration-and-verification/plan.md) — **Agent 2D (Wave 2)**: Wire `extractRustColors` into local import & run full Phase 2 verification gate

---

## 6. Phase 3 Plan Index

Ready for multi-agent execution under `plans/phase-3/`:

- [`phase-3/ORCHESTRATION.md`](./phase-3/ORCHESTRATION.md) — Wave schedule, zero-overlap file ownership matrix, security/data-dir invariants, and completion gate
- [`phase-3/01-dev-preview-proxy/plan.md`](./phase-3/01-dev-preview-proxy/plan.md) — **Agent 3A**: Controlled `dx`/`trunk`/`leptos` dev-server supervisor, HTTP+WS reverse proxy, bridge injection & origin policy
- [`phase-3/02-dioxus-component-sandbox/plan.md`](./phase-3/02-dioxus-component-sandbox/plan.md) — **Agent 3B**: Warm Dioxus sandbox (`<RUNTIME_DATA_DIR>/cache/dioxus-sandbox`) + `dioxus-component` artifact kind & web renderer
- [`phase-3/03-non-wasm-preview-bridges/plan.md`](./phase-3/03-non-wasm-preview-bridges/plan.md) — **Agent 3C**: Ratatui validated PTY preset + GPUI/Freya/Desktop opt-in `.od/previews/` snapshot bridge
- [`phase-3/04-integration-and-verification/plan.md`](./phase-3/04-integration-and-verification/plan.md) — **Agent 3D (Wave 2)**: `server.ts` route/WS/shutdown wiring, `cli.ts` parity, contracts export, and full Phase 3 verification gate
