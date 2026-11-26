# Plan 3D: Phase 3 Integration, Daemon/CLI Wiring & Full Verification

- **Workstream:** Phase 3 — Agent 3D (Wave 2 Integration)
- **Branch:** `feat/phase-3-live-dioxus-studio` (all Wave 1 branches 3A, 3B, 3C already merged)
- **Depends on:** Agents 3A, 3B, 3C

---

## 1. Objective

Wire all three Phase 3 subsystems cleanly into OpenDesign's daemon entrypoint, HTTP/WebSocket server lifecycle, CLI, and contracts package, and run the complete Phase 3 verification gate (plus Phase 1 & Phase 2 regression checks).

---

## 2. Owned Files

- `packages/contracts/src/index.ts` *(re-export `api/dev-preview.ts`)*
- `apps/daemon/src/server.ts` *(instantiate `devPreviewProxy`, register `dev-preview`, `dioxus-sandbox`, and `rust-preview-bridges` routes, wire WebSocket `server.on('upgrade', ...)`, wire `devPreviewProxy.shutdownActive()` into `shutdownDaemonRuns`)*
- `apps/daemon/src/cli.ts` *(add `od dev-preview start|status|stop <projectId>`, `od dioxus-sandbox status|build <projectId>`, and `od rust-previews detect|snapshots <projectId>`)*
- `apps/daemon/tests/phase3-live-studio-integration.test.ts` *(new end-to-end integration test)*
- *(Any minimal merge-conflict or type fixups surfaced by integrating 3A–3C)*

---

## 3. Detailed Implementation Steps

### Step 1: Re-export Contracts (`packages/contracts/src/index.ts`)

- Export types from `./api/dev-preview.js` so both `apps/daemon` and `apps/web` can import `DevPreviewTemplate`, `DevPreviewSessionInfo`, `DevPreviewStatusResponse`, etc. from `@open-design/contracts`.

### Step 2: Wire Services, Routes, WebSocket Upgrade & Shutdown into `apps/daemon/src/server.ts`

1. Import:
   - `createDevPreviewProxyService` from `./dev-preview-proxy.js`
   - `registerDevPreviewRoutes`, `createDevPreviewUpgradeHandler` from `./routes/dev-preview.js`
   - `registerDioxusSandboxRoutes` from `./routes/dioxus-sandbox.js`
   - `registerRustPreviewBridgeRoutes` from `./routes/rust-preview-bridges.js`
2. Instantiate `const devPreviewProxy = createDevPreviewProxyService();`.
3. Register routes right next to `registerTerminalRoutes` (around line 9615):
   - `registerDevPreviewRoutes(app, { ... })` — pass `applyPreviewBridge` reusing the same `odPreviewBridge` injection helper from project preview routes (or a shared helper if clean) so `?odPreviewBridge=1` works identically.
   - `registerDioxusSandboxRoutes(app, { ..., paths: { PROJECTS_DIR, RUNTIME_DATA_DIR } })` — pass `RUNTIME_DATA_DIR` explicitly per the Daemon data directory contract!
   - `registerRustPreviewBridgeRoutes(app, { ... })`.
4. Attach WebSocket upgrade handling on `server` (right after `server = app.listen(port, host)` around line 18835):
   - Attach `server.on('upgrade', createDevPreviewUpgradeHandler({ ... }))` so WebSocket upgrade requests targeting `/api/projects/:id/dev-preview/app/*` are proxied cleanly to the project's active loopback dev server (and non-matching/unauthorized upgrades close cleanly with 403/404).
5. In `shutdownDaemonRuns` (right next to `await terminalService.shutdownActive()` around line 18826):
   - Add `await devPreviewProxy.shutdownActive();`.

### Step 3: Wire Dual-Track CLI Parity (`apps/daemon/src/cli.ts`)

Add concise CLI commands mirroring existing daemon-backed subcommands:
- `od dev-preview status <projectId>` → `GET /api/projects/:id/dev-preview/status`
- `od dev-preview start <projectId> [--template dx|trunk|leptos]` → `POST /api/projects/:id/dev-preview/start`
- `od dev-preview stop <projectId>` → `POST /api/projects/:id/dev-preview/stop`
- `od dioxus-sandbox status` → `GET /api/dioxus-sandbox/status`
- `od dioxus-sandbox build <projectId> --entry <path>` → `POST /api/projects/:id/dioxus-sandbox/build`
- `od rust-previews detect <projectId>` → `GET /api/projects/:id/rust-previews/detect`
- `od rust-previews snapshots <projectId>` → `GET /api/projects/:id/rust-previews/snapshots`

### Step 4: Add End-to-End Integration Test (`apps/daemon/tests/phase3-live-studio-integration.test.ts`)

Verify all three Phase 3 surfaces working together cleanly:
1. **Dev preview proxy + origin isolation:** Mounted route responds to status/start/stop, proxies HTML + `.wasm` + WebSocket upgrade over loopback, and respects `projectPoweredPreviewOriginDecision`.
2. **Warm Dioxus sandbox + `dioxus-component` manifest:** Stages a `.rs` Dioxus component under an isolated temp `RUNTIME_DATA_DIR`, builds via mock `dx`, serves the built `.wasm` with `Content-Type: application/wasm` and `Document-Isolation-Policy: isolate-and-credentialless`, and validates a `dioxus-component` artifact manifest.
3. **Non-WASM preview bridges:** Detects a Ratatui project + GPUI project, validates Ratatui PTY spawn args, captures an opt-in mock PNG snapshot into `.od/previews/`, and serves it over HTTP with `image/png`.

---

## 4. Phase 3 Completion Gate (Run All Commands)

```bash
pnpm guard
pnpm typecheck
pnpm --filter @open-design/plugin-runtime typecheck
pnpm --filter @open-design/daemon test -- \
  tests/dev-preview-proxy.test.ts \
  tests/http/powered-preview-origin.test.ts \
  tests/dioxus-sandbox.test.ts \
  tests/artifacts/manifest.test.ts \
  tests/rust-preview-bridges.test.ts \
  tests/phase3-live-studio-integration.test.ts \
  tests/wasm-preview-mime.test.ts \
  tests/plugins-code-import.test.ts \
  tests/plugins-cargo-migration.test.ts \
  tests/rust-colors.test.ts \
  tests/rustui-import.test.ts \
  tests/phase2-rust-integration.test.ts
pnpm --filter @open-design/web test -- tests/artifacts/dioxus-renderer.test.ts
```

---

## 5. Acceptance Criteria

- [ ] All 3 Wave 1 branches merged cleanly with zero unresolved conflicts.
- [ ] `devPreviewProxy`, `dioxus-sandbox`, and `rust-preview-bridges` are registered in `apps/daemon/src/server.ts`, including WS upgrade and graceful `shutdownActive()`.
- [ ] `RUNTIME_DATA_DIR` flows explicitly into `dioxus-sandbox` (zero cwd fallbacks).
- [ ] CLI parity wired in `apps/daemon/src/cli.ts`.
- [ ] `pnpm guard`, `pnpm typecheck`, and all daemon + web targeted Vitest suites pass with zero errors.
