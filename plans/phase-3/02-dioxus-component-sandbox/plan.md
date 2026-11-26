# Plan 3B: Pre-Warmed Dioxus Component Sandbox & `dioxus-component` Artifact Renderer

- **Workstream:** Phase 3 — Agent 3B (Parallel Wave 1)
- **Suggested branch:** `feat/p3-dioxus-component-sandbox`
- **Depends on:** Phase 1 & Phase 2 merged
- **Blocks:** Agent 3D (Wave 2 Integration)

---

## 1. Objective

1. Add first-class `dioxus-component` artifact kind, `dioxus-component` renderer, and `'rs'` export type across daemon and web artifact manifest contracts.
2. Build a daemon-owned, pre-warmed Dioxus component sandbox (`<RUNTIME_DATA_DIR>/cache/dioxus-sandbox/`) that keeps a reusable Cargo workspace (`dioxus` web + optional Tailwind/CSS) so single-file `.rs` Dioxus component artifacts can swap `src/artifact.rs` and rebuild incrementally into a Powered Preview WASM bundle.

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `apps/daemon/src/artifacts/manifest.ts`
- `apps/daemon/src/dioxus-sandbox.ts` *(new module)*
- `apps/daemon/src/routes/dioxus-sandbox.ts` *(new Express route module)*
- `apps/web/src/artifacts/types.ts`
- `apps/web/src/artifacts/manifest.ts`
- `apps/web/src/artifacts/renderer-registry.ts`
- `apps/daemon/tests/artifacts/manifest.test.ts`
- `apps/daemon/tests/dioxus-sandbox.test.ts` *(new test file)*
- `apps/web/tests/artifacts/dioxus-renderer.test.ts` *(new test file)*

Do **NOT** edit `apps/daemon/src/server.ts`, `apps/daemon/src/cli.ts`, or `apps/daemon/src/routes/project/index.ts` (route mounting belongs to Wave 2 / Agent 3D).

---

## 3. Required Reading Before Editing

1. `apps/daemon/src/artifacts/manifest.ts` (full file)
2. `apps/web/src/artifacts/types.ts`, `apps/web/src/artifacts/manifest.ts`, `apps/web/src/artifacts/renderer-registry.ts` (full files)
3. `apps/daemon/tests/artifacts/manifest.test.ts`
4. Root `AGENTS.md` section **Daemon data directory contract** (critical: every cache path must derive from an explicit `runtimeDataDir` parameter passed from `RUNTIME_DATA_DIR` — never cwd fallback!).

---

## 4. Detailed Implementation Steps

### Step 1: Extend Artifact Manifest & Renderer Registry (Daemon + Web)

1. **`apps/daemon/src/artifacts/manifest.ts`:**
   - Add `'dioxus-component'` to `ALLOWED_KINDS` and `ALLOWED_RENDERERS`.
   - Add `'rs'` to `ALLOWED_EXPORTS`.
   - Keep `inferLegacyManifest` backward-compatible (do NOT break existing `.rs` plain files; keep `.rs` returning `null` in `inferLegacyManifest` or only infer when explicitly requested — verify `apps/daemon/tests/artifacts/manifest.test.ts` passes!).
2. **`apps/web/src/artifacts/types.ts`:**
   - Add `'dioxus-component'` to `ArtifactKind` and `ArtifactRendererId`.
   - Add `'rs'` to `ArtifactExportKind`.
3. **`apps/web/src/artifacts/manifest.ts`:**
   - Add `'dioxus-component'` to `ALLOWED_KINDS` and `ALLOWED_RENDERERS`.
   - Add `'rs'` to `ALLOWED_EXPORTS`.
   - In `exportsForKind(kind)`: add `if (kind === 'dioxus-component') return ['rs', 'html', 'zip'];`.
   - In `inferKindFromEntry(entry)`: keep `.rs` mapping to `'code-snippet'` (or keep existing extensions intact while explicit `.artifact.json` manifests with `kind: 'dioxus-component'` parse cleanly — verify no existing web artifact tests break).
4. **`apps/web/src/artifacts/renderer-registry.ts`:**
   - Add and register `DioxusComponentRenderer`:
     ```ts
     export const DioxusComponentRenderer: ArtifactRenderer = {
       id: 'dioxus-component',
       supportsStreaming: false,
       canRender: ({ file }) => {
         const manifest = resolveManifest(file);
         if (!manifest) return false;
         return manifest.kind === 'dioxus-component' || manifest.renderer === 'dioxus-component';
       },
     };
     ```
   - Include `DioxusComponentRenderer` in `artifactRendererRegistry` (right next to `ReactComponentRenderer`).

### Step 2: Create `apps/daemon/src/dioxus-sandbox.ts`

Strictly follow the **Daemon data directory contract** — every public function accepts `runtimeDataDir: string` (no module-level cwd defaults, no reading `process.env.OD_DATA_DIR` directly inside helper defaults):

1. **Path resolution:**
   - `resolveDioxusSandboxDir(runtimeDataDir: string): string` → `path.join(runtimeDataDir, 'cache', 'dioxus-sandbox')`.
   - Rejects empty `runtimeDataDir`.
2. **Deterministic Workspace Template (`ensureDioxusSandbox(runtimeDataDir, options?)`):**
   - Idempotently creates `<sandboxDir>/`:
     - `Cargo.toml` — pinned workspace crate (`od_dioxus_sandbox`) with `dioxus = { version = "0.6", features = ["web"] }` (configurable `dioxusVersion` option, default `"0.6"`), `[profile.wasm-dev]` / `[profile.release]` tuned for fast rebuilds.
     - `Dioxus.toml` — `[application]` `name = "od_dioxus_sandbox"`, `[web.app]` `title = "OpenDesign Dioxus Sandbox"`.
     - `assets/main.css` — default minimal design-token base stylesheet (updated when caller provides CSS tokens).
     - `src/main.rs` — mounts `mod artifact; fn main() { dioxus::launch(App); } #[component] fn App() -> Element { rsx! { artifact::Artifact {} } }`.
     - `src/artifact.rs` — minimal placeholder `Artifact` component if absent.
   - Only overwrites `Cargo.toml` / `Dioxus.toml` / `src/main.rs` when template version header changes (so Cargo's compiled `target/` artifacts stay warm across rebuilds!).
3. **Component Source Normalization & Atomic Staging (`stageDioxusArtifact(runtimeDataDir, input)`):**
   - `normalizeDioxusArtifactSource(sourceRs: string): string`:
     - If `sourceRs` already defines `pub fn Artifact(` (or `fn Artifact(` with `#[component]`), ensures `pub fn Artifact` is public and includes `use dioxus::prelude::*;` if missing.
     - If `sourceRs` defines another `#[component]` function (e.g. `pub fn PricingCard()`), appends a thin `#[component] pub fn Artifact() -> Element { rsx! { PricingCard {} } }` wrapper automatically!
     - If `sourceRs` is a bare `rsx! { ... }` snippet, wraps it in `use dioxus::prelude::*;\n#[component]\npub fn Artifact() -> Element { ... }`.
   - Writes `src/artifact.rs` (and optional `assets/main.css` if `css` is provided) atomically (`write temp + rename`).
4. **Controlled Build Execution & Serialization Lock (`buildDioxusSandbox(runtimeDataDir, options)`):**
   - Serializes concurrent builds via an in-process promise queue (Cargo holds a lock on `target/`, so concurrent builds would contend).
   - Checks toolchain availability (`dx`, `cargo`) via injectable `hasBinaryFn`; if `dx` is missing, returns a structured `{ ok: false, code: 'TOOLCHAIN_MISSING', message: 'dx CLI not found on PATH; install dioxus-cli (`cargo install dioxus-cli`)', ... }` instead of crashing.
   - Runs controlled `dx build --platform web` (no shell interpolation, `shell: false`, timeout-bounded, bounded log capture, injectable `spawnFn` for tests).
   - Locates built output directory (`target/dx/od_dioxus_sandbox/debug/web/public` or `release/web/public` or `dist`) and optionally copies the built bundle into a target preview output directory inside the project (e.g. `.od/dioxus-preview/<artifactSlug>/`) so OpenDesign's existing Powered Preview (`/api/projects/:id/powered/.od/dioxus-preview/...` — wait: note hidden `.od` segments may be blocked by `assertVisibleForImportedProject`! Use a non-hidden path or serve directly via `routes/dioxus-sandbox.ts` `/api/projects/:id/dioxus-sandbox/preview/*` with `setPoweredPreviewHeaders`!).
   - **Important design decision:** Serving the built sandbox output directly via `GET /api/projects/:id/dioxus-sandbox/preview/*` (with `Content-Type: application/wasm` for `.wasm` and `setPoweredPreviewHeaders` + `rewriteWasmBundleAssetUrlsForPreview`) keeps the user's project directory 100% clean (no generated build artifacts polluting project files or git status!). Implement that clean daemon-served preview route!

### Step 3: Create `apps/daemon/src/routes/dioxus-sandbox.ts`

Export `registerDioxusSandboxRoutes(app: Express, deps: RegisterDioxusSandboxRoutesDeps)`:
- `GET /api/dioxus-sandbox/status` — returns `{ sandboxDir, initialized, toolchains: { dx, cargo }, building }`.
- `POST /api/projects/:id/dioxus-sandbox/build` (write auth) — accepts `{ entry?: string; sourceRs?: string; css?: string; release?: boolean }`. Reads `entry` safely from project files if `sourceRs` not supplied, stages into sandbox, builds via `buildDioxusSandbox`, stores per-project built bundle reference, and returns `{ ok, previewUrl: `/api/projects/${id}/dioxus-sandbox/preview/index.html`, durationMs, diagnostics, logs }`.
- `GET /api/projects/:id/dioxus-sandbox/preview/*` (read auth, `allowNavigationQuery: true`) — serves built WASM/JS/CSS/HTML files safely from the sandbox output directory (strict path-traversal check via `path.resolve` + `startsWith`, `application/wasm` MIME for `.wasm`, Powered Preview isolation headers, and `rewriteWasmBundleAssetUrlsForPreview` on `index.html`).

### Step 4: Write Comprehensive Tests

1. Extend `apps/daemon/tests/artifacts/manifest.test.ts`:
   - `validateArtifactManifestInput` accepts `kind: 'dioxus-component'`, `renderer: 'dioxus-component'`, `exports: ['rs', 'html', 'zip']`.
2. Create `apps/daemon/tests/dioxus-sandbox.test.ts`:
   - `ensureDioxusSandbox` creates expected files under `<tempRuntimeDataDir>/cache/dioxus-sandbox` and preserves unchanged `Cargo.toml` on repeat calls.
   - `normalizeDioxusArtifactSource` handles: (a) explicit `pub fn Artifact`, (b) named `#[component] fn HeroCard()`, (c) bare `rsx! { ... }`.
   - `buildDioxusSandbox` returns `TOOLCHAIN_MISSING` when `dx` is unavailable, runs `dx build --platform web` via mock `spawnFn` when available, and serializes concurrent builds.
   - Route test verifies `POST /api/projects/:id/dioxus-sandbox/build` + `GET /api/projects/:id/dioxus-sandbox/preview/wasm/app_bg.wasm` returns `200`, `Content-Type: application/wasm`, `Document-Isolation-Policy: isolate-and-credentialless`, and rejects `../` traversal with `400`/`403`.
3. Create `apps/web/tests/artifacts/dioxus-renderer.test.ts`:
   - `parseArtifactManifest` accepts `dioxus-component` with `exports: ['rs', 'zip']`.
   - `artifactRendererRegistry.resolve` resolves a `.rs` file with a `dioxus-component` manifest to `DioxusComponentRenderer`.

---

## 5. Verification Commands

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/web typecheck
pnpm --filter @open-design/daemon test -- tests/dioxus-sandbox.test.ts tests/artifacts/manifest.test.ts
pnpm --filter @open-design/web test -- tests/artifacts/dioxus-renderer.test.ts
pnpm guard
```
