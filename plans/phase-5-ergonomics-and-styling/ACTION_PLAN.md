# Phase 5 — Day-1 Ergonomics, Sandbox Tailwind/Tokens, Live Canvas Preview & Prompt Parity

- **Base commit:** `13bcab2d35` (`feat/phase-2-3-review-fixes`)
- **Implementation model:** Muse Spark 1.3 Max (`providerInstanceId: "muse"`, `driverKind: "muse"`, `model: "muse-spark-1.3"`, `options: { reasoningEffort: "max" }`)

---

## 1. Execution Topology

```text
                       ┌──► E1: Dioxus sandbox Tailwind v4 + auto design-system/project CSS + macOS Seatbelt hardening (#1, #7)
                       │
  feat/phase-2-3-      ├──► E2: Web Studio UX — preview any rsx! .rs file, full-canvas dev-preview tab w/ bridge, placeholder & syntax aliases (#2, #3, #5, #6)
  review-fixes         │
                       └──► E3: Cargo/Rust prompt parity in migration atoms, od-code-migration, od-dioxus-export & dioxus-design (#2, #4)
                                          │
                                          ▼ (merge E1–E3)
                            E4 (Wave 2):  server.ts readDesignSystemCss wiring, integration test, full guard/typecheck/vitest/playwright gate
                                          │
                                          ▼
                            Orchestrator: Branch/worktree cleanup (#8) & final report
```

---

## 2. Strict Wave 1 File Ownership Matrix (Zero Overlaps)

### Workstream E1 — Dioxus Sandbox Tailwind v4, Auto Design-System Tokens & macOS Seatbelt (#1, #7)
**Owned files:**
- `apps/daemon/src/dioxus-sandbox-css.ts` *(new module)*
- `apps/daemon/src/dioxus-sandbox.ts`
- `apps/daemon/src/routes/dioxus-sandbox.ts`
- `apps/daemon/tests/dioxus-sandbox.test.ts`

**Required changes:**
1. **Create `apps/daemon/src/dioxus-sandbox-css.ts`:**
   - Pure, security-hardened CSS & Tailwind v4 compiler for the warm Dioxus sandbox:
     - `extractRustClassCandidates(sourceRs: string): string[]`: safely extracts class attribute string tokens (e.g., `class: "flex items-center gap-4 bg-surface text-ink"`, `class: "{...}"`, plain utility tokens) from Rust source so Tailwind v4 only generates needed utilities.
     - `compileDioxusSandboxCss(input: { sourceRs: string; designSystemCss?: string | null; projectCss?: string | null; customCss?: string | null }): Promise<string>`:
       - Concatenates safe CSS layers in precedence order:
         1. Base reset (`DEFAULT_CSS`)
         2. Active design system CSS (`designSystemCss`: `tokens.css` / `tailwind-v4.css`)
         3. Auto-discovered project CSS (`projectCss`: `assets/tokens.css`, `tokens.css`, `assets/tailwind.css`, `assets/main.css`, `assets/dx-components-theme.css`, sibling `<stem>.css`)
         4. Explicit `customCss` override (when caller passed `css`)
       - Strip/reject unsafe external `@import` statements referencing arbitrary host paths (allow ONLY `@import "tailwindcss"` / `@import 'tailwindcss'` and relative/token imports resolved safely inside the `tailwindcss` package).
       - Attempt programmatic offline compilation via `tailwindcss` v4 (`compile()` from `tailwindcss`, resolving ONLY `tailwindcss` built-in stylesheets via `createRequire(import.meta.url)` — ZERO arbitrary filesystem reads, ZERO network calls!).
       - If `tailwindcss` package is not resolvable in a stripped runtime, degrade gracefully by returning the concatenated base + design-system + project + custom CSS without crashing the build.
2. **Integrate into `apps/daemon/src/dioxus-sandbox.ts` & `apps/daemon/src/routes/dioxus-sandbox.ts`:**
   - In `routes/dioxus-sandbox.ts`:
     - Add optional `readDesignSystemCss?: (designSystemId: string) => Promise<string | null>` to `RegisterDioxusSandboxRoutesDeps` (optional so `server.ts` compiles cleanly until E4 wires it!).
     - When building a project's `entry` (or `sourceRs`), auto-discover:
       - Active design system CSS if `project.metadata.designSystemId` (or equivalent metadata field — inspect `ProjectMetadata` shape!) is set and `readDesignSystemCss` is provided.
       - Project-local stylesheets safely via `resolveProjectFilePath` (checking `tokens.css`, `assets/tokens.css`, `assets/tailwind.css`, `assets/main.css`, `assets/dx-components-theme.css`, and sibling `<entryStem>.css`, bounded to 256 KiB total, ignoring missing files).
     - Compile the final `od-sandbox.css` via `compileDioxusSandboxCss` and pass it into `buildDioxusSandbox` so the published bundle's `assets/od-sandbox.css` includes real Tailwind v4 utilities + design-system tokens + project CSS automatically!
3. **macOS Seatbelt Profile Hardening (Item #7) in `apps/daemon/src/dioxus-sandbox.ts`:**
   - Extend `buildSeatbeltProfile` with essential macOS toolchain permissions while keeping `$HOME` and `~/.cargo/credentials.toml` / `config.toml` strictly denied:
     - `(allow mach-lookup)`
     - `(allow file-read-metadata)` (allows `stat`/`realpath` on ancestor directories without exposing file contents)
     - `(allow file-read* (subpath "/private/var/db") (subpath "/private/etc") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))`
   - Keep a concise comment noting that real macOS end-to-end validation still requires running on a macOS host.
4. **Tests (`apps/daemon/tests/dioxus-sandbox.test.ts`):**
   - Test `extractRustClassCandidates` and `compileDioxusSandboxCss`:
     - Verifies Tailwind classes (`flex`, `items-center`, `gap-4`, `p-6`, `rounded-xl`) compile into actual CSS rules in `od-sandbox.css`.
     - Verifies `@import "/etc/passwd";` or `@import "../../secret.css";` is refused/stripped and never read from disk.
     - Verifies active design-system CSS + project `tokens.css` are automatically bundled into published `assets/od-sandbox.css` during `POST /api/projects/:id/dioxus-sandbox/build`.
   - Test updated macOS Seatbelt profile rules (`mach-lookup`, `file-read-metadata`, `/private/var/db`, `/private/etc`, and `$HOME` still denied).

---

### Workstream E2 — Web Studio UX: Any-`.rs` Preview, Full-Canvas Live Dev-Preview Tab, Placeholder Fix & Syntax Aliases (#2, #3, #5, #6)
**Owned files:**
- `apps/web/src/components/FileViewer.tsx`
- `apps/web/src/components/FileWorkspace.tsx`
- `apps/web/src/components/workspace/RustPreviewPanel.tsx`
- `apps/web/src/components/DesignSystemsSection.tsx`
- `apps/web/src/runtime/shiki.ts`
- `apps/web/src/i18n/types.ts` + `apps/web/src/i18n/locales/*.ts` *(keep all 19 locales in sync if adding keys!)*
- `apps/web/tests/rust-preview-ui.test.tsx`
- `apps/web/tests/components/DesignSystemsSection.test.tsx`

**Required changes:**
1. **Item #2 (One-click Dioxus Sandbox preview for ANY `rsx!` / `#[component]` `.rs` file):**
   - Export a clean pure helper `looksLikeDioxusComponentSource(fileName: string, source: string | null): boolean` (true iff `/\.rs$/i.test(fileName)` and `source` contains `/\brsx!\s*\{|#\[(?:dioxus::prelude::)?component\]/`).
   - In `FileViewer.tsx`, when viewing a `.rs` code file that does NOT already match `DioxusComponentRenderer` via `.artifact.json`: if `looksLikeDioxusComponentSource(file.name, codeContent)` is true, show a token-styled **"Preview in Dioxus"** button in the code viewer toolbar that switches directly into `DioxusComponentViewer` (with a toggle back to the plain code view).
2. **Item #3 (Full-canvas live dev-preview tab with `?odPreviewBridge=1`):**
   - In `RustPreviewPanel.tsx`:
     - Accept optional `onOpenLivePreviewTab?: (previewPath: string) => void`.
     - When `dev?.session?.status === 'running'` and `onOpenLivePreviewTab` is provided, render an **"Open in Canvas"** / **"Open Tab"** button next to Stop/Reload that calls `onOpenLivePreviewTab(session.proxyBasePath)` and closes the dialog.
   - In `FileWorkspace.tsx`:
     - Add support for a dedicated tab kind `rust-live-preview:${projectId}` (with helpers `isRustLivePreviewTabId` / `rustLivePreviewTabId`) mounted in the main workspace canvas area (full width & height, matching HTML preview / terminal tabs).
     - The full-canvas live preview resolves the project's `od-<hash>.localhost` powered origin via `resolvePoweredPreviewUrl`, appends `odPreviewBridge=1` (plus `workspaceResourceUrl` scope), renders the iframe with `POWERED_PREVIEW_SANDBOX` and `POWERED_PREVIEW_ALLOW`, and offers a minimal toolbar (Reload, Stop Dev Server, Settings/Logs dialog, Close).
3. **Item #5 (`rust-ui` placeholder fix):**
   - In `apps/web/src/components/DesignSystemsSection.tsx:73`, update placeholder `'rust-ui:button / DioxusLabs/components/button'` → `'rust-ui:button / DioxusLabs/dioxus-components/button'`.
4. **Item #6 (Syntax highlighting aliases):**
   - In `apps/web/src/components/FileViewer.tsx`:
     - Add `rs: { lang: 'rust', label: 'Rust' }`, `slint: { lang: 'css', label: 'Slint' }`, and `wgsl: { lang: 'wgsl', label: 'WGSL' }` (check if `shiki/bundle/web` includes `'wgsl'`; if not, map `wgsl` safely to `'rust'` or `'c'` so `highlightCode` returns highlighted HTML cleanly instead of failing/empty!).
     - Ensure `CodeWithLines` / file-extension language inference maps `.rs` → `'rust'`, `.toml` → `'toml'`, `.slint` → `'slint'`/`'css'`, `.wgsl` → `'wgsl'`/`'rust'`.
5. **Tests:**
   - Update `apps/web/tests/rust-preview-ui.test.tsx` to cover:
     - `looksLikeDioxusComponentSource` + one-click Dioxus preview toggle on plain `.rs` files containing `rsx!` / `#[component]` (and NOT shown on non-Dioxus `.rs` files like `fn main() { println!("hi"); }`).
     - `RustPreviewPanel` **"Open in Canvas"** action invoking `onOpenLivePreviewTab` and full-canvas live preview iframe URL carrying `?odPreviewBridge=1`.
   - Update `apps/web/tests/components/DesignSystemsSection.test.tsx` to verify the fixed `DioxusLabs/dioxus-components/button` placeholder.

---

### Workstream E3 — Cargo/Rust Prompt Parity Across Migration Atoms, `od-code-migration`, `od-dioxus-export`, & `skills/dioxus-design` (#2, #4)
**Owned files:**
- `plugins/_official/atoms/code-import/SKILL.md`
- `plugins/_official/atoms/design-extract/SKILL.md`
- `plugins/_official/atoms/rewrite-plan/SKILL.md`
- `plugins/_official/atoms/build-test/SKILL.md`
- `plugins/_official/scenarios/od-code-migration/SKILL.md`
- `plugins/_official/scenarios/od-dioxus-export/SKILL.md`
- `skills/dioxus-design/SKILL.md`

**Required changes:**
1. Keep edits crisp, additive, and concise (do NOT break any existing JS/TS wording or exceed prompt budgets checked by `pnpm guard` or atom prompt tests):
   - `plugins/_official/atoms/code-import/SKILL.md`: document `Cargo.toml` / `[workspace]` detection (`dioxus`, `leptos`, `slint`, `iced`, `gpui`, `egui`, `freya`, `makepad`, `ratatui`), Cargo-only `target/` skipping, `.rs`/`.toml`/`.slint`/`.wgsl` indexing, `use`/`mod` & Slint `import` edges, and `dioxus-router` / `leptos-router` routes.
   - `plugins/_official/atoms/design-extract/SKILL.md`: document `.rs` and `.slint` token extraction (GPUI `rgb`/`rgba`/`hsla`, Iced `Color::from_rgb*`/`color!`, egui `Color32::from_*`, Slint `Palette` / `property <color>`).
   - `plugins/_official/atoms/rewrite-plan/SKILL.md`: document Rust ownership tiers (`Cargo.toml`, `Dioxus.toml`, `Trunk.toml`, `main.rs`, `lib.rs`, `app.rs`, `theme.rs`, `app.slint` → `shell`; `views/`/`pages/`/`routes/`/`screens/` → `route`; `components/` `.rs`/`.slint` → `leaf`).
   - `plugins/_official/atoms/build-test/SKILL.md`: add `dioxus` (`dx check` or `cargo check --all-targets` / `cargo test`) and `rust / cargo` (`cargo check --all-targets` / `cargo test`) rows to the "Default commands by framework" table.
   - `plugins/_official/scenarios/od-code-migration/SKILL.md`: mention `Cargo.toml` / `Dioxus.toml` alongside `package.json` for `buildCommand` / `testCommand` inference.
   - `plugins/_official/scenarios/od-dioxus-export/SKILL.md` & `skills/dioxus-design/SKILL.md`: add a concise note documenting optional `.artifact.json` (`kind: "dioxus-component"`, `renderer: "dioxus-component"`, `exports: ["rs", "html", "zip"]`) for live preview in Studio's warm Dioxus sandbox (which automatically injects Tailwind v4 utilities + active design-system tokens).
2. Validate with `pnpm guard`, `pnpm --filter @open-design/plugin-runtime typecheck`, and bundled atom/scenario/skills daemon tests.

---

### Workstream E4 — Wave 2 Integration: `server.ts` Design-System CSS Wiring & Full Gate
**Owned files:**
- `apps/daemon/src/server.ts`
- `apps/daemon/tests/phase3-live-studio-integration.test.ts`

**Required changes:**
1. Wire `readDesignSystemCss` into `registerDioxusSandboxRoutes` in `apps/daemon/src/server.ts` (reading the active design system's `tokens.css` and `tailwind-v4.css` via `readAvailableDesignSystemStaticFile` cleanly within workspace scope!).
2. Extend `apps/daemon/tests/phase3-live-studio-integration.test.ts` to verify a Dioxus sandbox build in a project with `tokens.css` + Tailwind utility classes serves compiled Tailwind CSS + design-system tokens in `assets/od-sandbox.css`.
3. Run the COMPLETE gate:
   - `pnpm guard`
   - `pnpm typecheck`
   - `pnpm --filter @open-design/plugin-runtime typecheck`
   - Daemon Vitest (all 15 Rust/Dioxus suites + atom/scenario/skills suites)
   - Web Vitest (`tests/artifacts/dioxus-renderer.test.ts`, `tests/rust-preview-ui.test.tsx`, `tests/components/DesignSystemsSection.test.tsx`, `tests/components/FileWorkspace.test.tsx`)
   - Playwright E2E (`ui/dioxus-powered-preview.test.ts`)
