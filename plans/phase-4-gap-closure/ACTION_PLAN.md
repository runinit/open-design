# Phase 4 — Complete Gap Closure Action Plan (#1–#9)

- **Base commit:** `064ceb3c99` (`feat/phase-2-3-review-fixes`)
- **Implementation model:** Sol 6.2 Medium (`pi` / `openai/gpt-6.2-sol`, `thinking: "medium"`)
- **Final review model:** Claude Opus 5.5 High (`claudeAgent` / `claude-opus-5-5`, `effort: "high"`)

---

## 1. Execution Topology

```text
                       ┌──► G1: Daemon hardening (#1 Referer fallback, #2 /latest, #3 activePorts SSRF, #4 bwrap/sandbox-exec, #5 PID-reuse pruning)
                       │
  feat/phase-2-3-      ├──► G2: MCP server parity (#7 dev-preview, dioxus-sandbox, rust-previews, import-rust-ui)
  review-fixes         │
                       ├──► G3: Web Studio UI parity (#2 remote/cached FileViewer UX, #6 RustPreviewPanel, Ratatui launcher, rust-ui import UI)
                       │
                       └──► G4: E2E & real toolchain (#8 Playwright real-browser WASM + /s-<token>/ E2E, #9 real rustc/cargo/dx smoke fixtures)
                                          │
                                          ▼ (merge G1–G4)
                            G5 (Wave 2):  server.ts wiring, integration test, full guard/typecheck/vitest/playwright gate
                                          │
                                          ▼
                            Final Review: Claude Opus 5.5 High adversarial review
```

---

## 2. Strict Wave 1 File Ownership Matrix (Zero Overlaps)

### Workstream G1 — Daemon Hardening & Sandbox Defense-in-Depth
**Owned files:**
- `apps/daemon/src/dev-preview-proxy.ts`
- `apps/daemon/src/routes/dev-preview.ts`
- `apps/daemon/src/dioxus-sandbox.ts`
- `apps/daemon/src/routes/dioxus-sandbox.ts`
- `apps/daemon/src/routes/static-resource.ts`
- `apps/daemon/tests/dev-preview-proxy.test.ts`
- `apps/daemon/tests/dioxus-sandbox.test.ts`
- `apps/daemon/tests/rustui-import.test.ts`

**Required changes:**
1. **Gap #1 (Team-mode WASM runtime absolute URLs):**
   - In `apps/daemon/src/routes/dev-preview.ts`: when a request to `/api/projects/:id/dev-preview/app/*` has NO `/s-<token>/` segment in `req.path`, NO explicit `x-od-workspace-*` headers, and NO `workspaceId`/`workspaceMemberId` query params, check `req.headers.referer`:
     - Accept ONLY if `Referer` parses to the exact expected `od-<hash>.localhost:<daemonPort>` origin for `target.projectId`, its pathname matches `/api/projects/<projectId>/dev-preview/app/s-<token>/...`, and that `<token>` resolves to a live, non-expired `'dev-preview'` scope bound to `target.projectId` and the currently active `session.abortController.signal`.
     - Otherwise fail closed (never accept cross-origin, cross-project, expired, or forged referers).
   - Add unit tests in `dev-preview-proxy.test.ts` covering valid same-project `Referer` fallback, expired/cross-project/foreign-origin `Referer` rejection, and explicit header precedence.
2. **Gap #2 (Daemon half — cached bundle read endpoint):**
   - In `apps/daemon/src/routes/dioxus-sandbox.ts`: add `GET /api/projects/:id/dioxus-sandbox/latest` (gated on `{ mode: 'read' }` auth, NOT `requireLocalDaemonRequest` so remote workspace members can check!) returning `{ available: true, bundleId, previewUrl: '/api/projects/<id>/dioxus-sandbox/preview/<bundleId>/index.html' }` when a bundle is already built, or `{ available: false }` when none exists.
   - Add tests in `dioxus-sandbox.test.ts` proving remote/read-only callers can query `/latest` and receive the current bundle URL without hitting `POST /build`.
3. **Gap #3 (Block live dev-preview ephemeral ports in Rust UI SSRF guard):**
   - In `apps/daemon/src/dev-preview-proxy.ts`: export `activePorts(): number[]` on `DevPreviewProxyService` returning all currently running/starting upstream loopback ports.
   - In `apps/daemon/src/routes/static-resource.ts`: accept optional `getDevPreviewActivePorts?: () => Iterable<number>` in route deps (preserving backward compatibility with current `server.ts` until G5 wires it) and include those ports in `forbiddenLoopbackPorts`.
   - Add tests verifying active dev-preview ports are blocked.
4. **Gap #4 (OS-level filesystem sandboxing for `dx build`):**
   - In `apps/daemon/src/dioxus-sandbox.ts`:
     - Add an optional `osSandbox?: 'auto' | 'bwrap' | 'sandbox-exec' | 'none'` option (default `'auto'`, overrideable via `OD_DIOXUS_OS_SANDBOX`).
     - Export `detectDioxusOsSandbox()` and `buildOsSandboxedSpawn(bin, args, dir, env, options)`:
       - On Linux (`'bwrap'`): probe `bwrap` availability and verify a quick `bwrap --ro-bind / / true` capability check (so unprivileged containers without user namespaces degrade cleanly to `'none'` instead of breaking builds!). When functional, wrap `dx build` with `bwrap --unshare-net --die-with-parent --ro-bind /usr /usr --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --ro-bind-try /bin /bin --ro-bind-try /etc /etc --dev /dev --proc /proc --tmpfs /tmp --ro-bind-try <CARGO_HOME> <CARGO_HOME> --ro-bind-try <RUSTUP_HOME> <RUSTUP_HOME> --ro-bind-try <dxBinDir> <dxBinDir> --bind <sandboxDir> <sandboxDir> --chdir <sandboxDir> -- <dxBin> <args...>` — so even a hypothetical future rustc bypass cannot read `~/.ssh` or any host file outside the sandbox & toolchain! Note: only mount `/etc/resolv.conf` / `/etc/ssl` / `/etc/passwd` or minimal `/etc` entries if needed; explicitly do NOT bind `$HOME` (only `CARGO_HOME`, `RUSTUP_HOME`, and the `dx` binary directory!).
       - On macOS (`'sandbox-exec'`): build a minimal Seatbelt `(version 1) (deny default) ...` profile allowing reads to `/usr`, `/System`, `/Library`, `CARGO_HOME`, `RUSTUP_HOME`, and read-write to `sandboxDir` + `TMPDIR`.
     - Expose `osSandbox: 'bwrap' | 'sandbox-exec' | 'none'` on `DioxusSandboxStatus` (additive field).
     - Keep `validateDioxusArtifactSource` active as the first line of defense regardless of OS sandbox availability.
   - Add unit tests in `dioxus-sandbox.test.ts` verifying generated `bwrap` and `sandbox-exec` spawn arguments (including confirming `$HOME` is NOT bound, only `sandboxDir`, `CARGO_HOME`, `RUSTUP_HOME`, and `dx` bin dir) and graceful fallback when `bwrap` is unavailable or unprivileged.
5. **Gap #5 (Prune stale reaper record on PID reuse):**
   - In both `apps/daemon/src/dev-preview-proxy.ts` and `apps/daemon/src/dioxus-sandbox.ts`: when reaping leftover run records, if `process` exists (`kill(pid, 0)` succeeds) AND `ps` returns a start time that **definitely disagrees** with the recorded `startedAt` / `processStartedAt` (proving the original daemon/child died and the OS reused the PID), safely unlink the stale JSON record WITHOUT signaling the unrelated process! Add unit tests for PID-reuse record pruning in both files.

---

### Workstream G2 — MCP Server Parity (#7)
**Owned files:**
- `apps/daemon/src/mcp.ts`
- `apps/daemon/tests/mcp-rust-ui-tools.test.ts` *(new)*

**Required changes:**
1. Inspect existing tool registration (`ListToolsRequestSchema`), `SAFE_MCP_DAEMON_RETRY_CALLS`, and `handleMcpToolCall` in `apps/daemon/src/mcp.ts`.
2. Add 9 clean MCP tools proxying to the daemon's HTTP API (zero direct filesystem or Cargo access in `mcp.ts`):
   - `dev_preview_status` (`project`) → `GET /api/projects/:id/dev-preview/status` (read-only, add to `SAFE_MCP_DAEMON_RETRY_CALLS`)
   - `dev_preview_start` (`project`, `template?`, `idleTimeoutMs?`) → `POST /api/projects/:id/dev-preview/start`
   - `dev_preview_stop` (`project`) → `POST /api/projects/:id/dev-preview/stop`
   - `dioxus_sandbox_status` () → `GET /api/dioxus-sandbox/status` (read-only, add to `SAFE_MCP_DAEMON_RETRY_CALLS`)
   - `dioxus_sandbox_build` (`project`, `entry?`, `sourceRs?`, `css?`, `release?`) → `POST /api/projects/:id/dioxus-sandbox/build`
   - `rust_previews_detect` (`project`) → `GET /api/projects/:id/rust-previews/detect` (read-only, add to `SAFE_MCP_DAEMON_RETRY_CALLS`)
   - `rust_previews_snapshots` (`project`) → `GET /api/projects/:id/rust-previews/snapshots` (read-only, add to `SAFE_MCP_DAEMON_RETRY_CALLS`)
   - `rust_previews_capture` (`project`, `mode`, `target`, `outputName`, `label?`, `allowNativeSnapshot?`) → `POST /api/projects/:id/rust-previews/snapshots/capture`
   - `import_rust_ui_design_system` (`reference`, `name?`, `importMode?`, `craftApplies?`) → `POST /api/design-systems/import/rust-ui`
3. Create `apps/daemon/tests/mcp-rust-ui-tools.test.ts` testing tool listing, schema validation, project resolution, successful HTTP proxying, and error formatting for all 9 tools against an in-process mock daemon server.

---

### Workstream G3 — Web Studio UI Parity (#2 web half & #6)
**Owned files:**
- `apps/web/src/components/FileViewer.tsx`
- `apps/web/src/components/workspace/RustPreviewPanel.tsx` *(new)*
- `apps/web/src/components/FileWorkspace.tsx`
- `apps/web/src/providers/registry.ts`
- `apps/web/src/components/DesignSystemsSection.tsx`
- `apps/web/src/components/design-system-metadata.ts`
- `apps/web/src/i18n/types.ts` and `apps/web/src/i18n/locales/*.ts` *(check existing locale structure before editing; keep keys consistent so `pnpm typecheck` and `pnpm guard` pass!)*
- `apps/web/tests/rust-preview-ui.test.tsx` *(new)*

**Required changes:**
1. **Gap #2 (Web half in `FileViewer.tsx`):**
   - On entering Preview mode for a `'dioxus-component'` artifact (when not force-reloading and not already cached in memory), first call `GET /api/projects/:id/dioxus-sandbox/latest`:
     - If `available === true` and `previewUrl` is returned AND the user is remote (or if `POST /build` returns `403`), display the cached bundle cleanly instead of failing with a 403 error!
     - On local sessions where no cached bundle exists (or Reload is clicked), call `POST /build` as today.
   - When `resolvePoweredBaseOrigin()` returns `null` (powered preview origin unsupported/remote), render a clear, token-styled info banner explaining that interactive WASM previews require a local powered-preview origin (and offer a "View Source" action) rather than mounting a blank inert iframe.
2. **Gap #6a (`RustPreviewPanel.tsx` + `FileWorkspace.tsx`):**
   - Build a clean, compact, token-first component `apps/web/src/components/workspace/RustPreviewPanel.tsx` (strictly NO hardcoded colors/Tailwind palettes — pass `pnpm guard` style policy! Presentation-only, calling daemon HTTP APIs only):
     - Queries `GET /api/projects/:id/rust-previews/detect` + `GET /api/projects/:id/dev-preview/status`.
     - **WASM Dev Preview section** (for `dx` / `trunk` / `leptos` projects): Start / Stop buttons, template badge, status/logs viewer, and powered-preview iframe (`od-<hash>.localhost` via `resolvePoweredPreviewUrl` with `POWERED_PREVIEW_SANDBOX` & `POWERED_PREVIEW_ALLOW`).
     - **Ratatui TUI section** (for `ratatui` projects): target picker (default / bins / examples) + "Launch Ratatui in Terminal" button calling `POST /api/projects/:id/terminals` with `{ preset: { kind: 'ratatui-preview', bin?, example? } }` and invoking a callback (`onOpenTerminalTab(sessionId)`) to open it in `<TerminalViewer>`!
     - **Native Snapshot section** (for `gpui` / `freya` / `iced` / `slint` / `egui` / desktop projects): lists `.od/previews/*.png` snapshots (`GET .../snapshots`, renders thumbnails via `GET .../snapshots/:name`), plus an opt-in "Capture Snapshot" form calling `POST .../snapshots/capture` with clear handling for `403 SNAPSHOT_DISABLED`.
   - Mount `RustPreviewPanel` cleanly in `FileWorkspace.tsx` (e.g. a dedicated Rust Preview toolbar button/tab shown only when a project contains `Cargo.toml` or `.rs`/`.slint` files, so non-Rust projects see zero UI clutter!).
3. **Gap #6b (`rust-ui` Design System Import in Settings):**
   - Add `importRustUiDesignSystem` to `apps/web/src/providers/registry.ts` calling `POST /api/design-systems/import/rust-ui`.
   - Extend `importSource` in `apps/web/src/components/DesignSystemsSection.tsx` from `'local' | 'github' | 'shadcn'` to `'local' | 'github' | 'shadcn' | 'rust-ui'`, with placeholder `rust-ui:button` / `DioxusLabs/components/button` and metadata entry in `apps/web/src/components/design-system-metadata.ts` (`'rust-ui': 'rust-ui.com'`).
4. **Tests (`apps/web/tests/rust-preview-ui.test.tsx`):**
   - Test `RustPreviewPanel` rendering & interactions for all 3 modes (dev-preview start/stop, Ratatui PTY launch with preset payload, native snapshots list & capture).
   - Test `FileViewer` remote-cached Dioxus preview fallback on `403` and explicit notice when powered origin is unavailable.
   - Test `DesignSystemsSection` selecting `rust-ui` source and posting to `/api/design-systems/import/rust-ui`.

---

### Workstream G4 — Real-Browser Playwright E2E (#8) & Real Rust Toolchain Smoke Fixtures (#9)
**Owned files:**
- `e2e/ui/dioxus-powered-preview.test.ts` *(new)*
- `apps/daemon/tests/rust-toolchain-smoke.test.ts` *(new)*

**Required changes:**
1. **Gap #8 (`e2e/ui/dioxus-powered-preview.test.ts`):**
   - Read `e2e/AGENTS.md` and an existing `e2e/ui/*.test.ts` file first to follow every convention (`@/playwright/suite`, `@/timeouts`, flat `e2e/ui/` file, order-independent, zero `serial` mode, isolated per-test project creation).
   - Create a real daemon project containing a minimal valid compiled WebAssembly module (inline static 41-byte valid `.wasm` exporting `add(i32, i32) -> i32`, compiled from standard WAT bytes) + an `index.html` + `boot.js` that calls `WebAssembly.instantiateStreaming(fetch('./app.wasm'))`, computes `add(19, 23) === 42`, and renders `WASM_OK:42:COI=<window.crossOriginIsolated>` into the DOM.
   - Open the project in real Chromium via Playwright, navigate to the file in Studio (and/or verify the `od-<hash>.localhost` powered-preview iframe directly + relative sub-resource loading with `Content-Type: application/wasm` and `Document-Isolation-Policy: isolate-and-credentialless`), asserting `WASM_OK:42:COI=true` inside the rendered iframe!
   - Also verify team-mode `/s-<token>/` path-scoped preview loads HTML + relative `.js`/`.wasm` cleanly in the real browser with zero cookies.
2. **Gap #9 (`apps/daemon/tests/rust-toolchain-smoke.test.ts`):**
   - Auto-detect `rustc` / `cargo` on `PATH` (skip gracefully via `describe.skipIf(!hasRustc)` only if absent; on this dev machine both `/usr/bin/rustc` and `/usr/bin/cargo` are installed, so tests WILL execute!).
   - Compile real minimal Rust UI fixtures with `rustc --edition 2021 --crate-type lib` in a temp directory (no network crates required!) verifying:
     1. Phase 1 `od-dioxus-export` & `od-rustui-export` canonical theme/token/component Rust snippets pass `rustc` syntax & type checking cleanly.
     2. Real `rustc` confirms every bypass PoC in F1 (`use std::include_str as inc`, `br"\""`, `#[r#path = ...]`, `macro_rules!`) IS rejected by `validateDioxusArtifactSource`, while legitimate Dioxus/Rust UI component code passes `validateDioxusArtifactSource`!
     3. If `bwrap` is installed and usable on Linux, verify a real `bwrap` probe executes cleanly and blocks reading a sentinel file outside the bound directory!

---

### Workstream G5 — Wave 2 Integration, `server.ts` Wiring & Full Verification Gate
**Owned files:**
- `apps/daemon/src/server.ts`
- `apps/daemon/tests/phase3-live-studio-integration.test.ts`
- *(Any minimal merge-conflict or type fixups surfaced by integrating G1–G4)*

**Required changes:**
1. Wire `getDevPreviewActivePorts: () => devPreviewProxy.activePorts()` into `registerStaticResourceRoutes` in `apps/daemon/src/server.ts`.
2. Update `apps/daemon/tests/phase3-live-studio-integration.test.ts` to cover Gap #1 (`Referer` fallback), Gap #2 (`GET .../dioxus-sandbox/latest`), Gap #3 (active dev-preview port blocked in `rustui-import`), and Gap #4 (`osSandbox` status).
3. Run the complete verification gate:
   - `pnpm guard`
   - `pnpm typecheck`
   - `pnpm --filter @open-design/plugin-runtime typecheck`
   - All targeted daemon Vitest suites (including `mcp-rust-ui-tools.test.ts` and `rust-toolchain-smoke.test.ts`)
   - Targeted web Vitest suites (`tests/artifacts/dioxus-renderer.test.ts`, `tests/rust-preview-ui.test.tsx`)
   - Playwright E2E test (`pnpm --filter @open-design/e2e exec playwright test ui/dioxus-powered-preview.test.ts`, or document exact invocation/result if browser/headless display needs env setup).
