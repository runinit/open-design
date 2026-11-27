# Phase 2 & 3 Claude Opus Review Remediation — Action Plan

- **Base commit:** `765791a538` (`feat/phase-2-3-dioxus-rustui`)
- **Working branch:** `feat/phase-2-3-review-fixes`
- **Source review:** Claude Opus 5.5 adversarial review of `9aaa673136..765791a538` (4 P1, 7 P2, 10 P3, 6 missing critical test paths)

---

## 1. Execution Topology & Model Assignment

```text
                       ┌──► R1 (Sol 6.2 Medium):          Dev preview proxy, origin policy, POST/base-path, WS, reaper
                       │
  feat/phase-2-3-      ├──► R2 (Spark 1.3 Contributor):   Dioxus sandbox security, cancel, bundle grace, contracts, FileViewer
  review-fixes         │
                       └──► R3 (Spark 1.3 Contributor):   Snapshot opt-in, env scrub, rust-colors, rustui-import SSRF, JS compat
                                          │
                                          ▼ (merge R1, R2, R3)
                            R4 (Sol 6.2 Medium):          server.ts shutdown/reap/WS, static-resource port guard, CLI parity, contracts export, full gate
```

---

## 2. Complete Finding Traceability Matrix (All 21 Items)

| ID | Severity | Summary | Owner |
|---|---|---|---|
| **P1-1** | P1 | Gate native snapshot capture strictly on daemon-side opt-in + `requireLocalDaemonRequest` (body flag cannot bypass) | **R3** |
| **P1-2** | P1 | Consistent `requireLocalDaemonRequest` trust boundary across `POST /dev-preview/start`, `/snapshots/capture`, `/dioxus-sandbox/build` | **R1, R3** |
| **P1-3** | P1 | Per-template / progress-aware readiness timeout for cold `cargo leptos watch` & `trunk serve` builds | **R1** |
| **P1-4** | P1 | Reject compile-time FS/env macros (`include_str`, `include_bytes`, `include`, `env`, `option_env`) and `#[path` in Dioxus sandbox before staging | **R2** |
| **P2-1** | P2 | Scrubbed allowlisted environment builder for all Rust child spawns (`dev-preview-proxy.ts`, `rust-preview-bridges.ts`) | **R1, R3** |
| **P2-2** | P2 | Use `Promise.allSettled` + logging in `server.ts` `shutdownDaemonRuns` so dev-preview/sandbox stop failure never skips downstream shutdown | **R4** |
| **P2-3** | P2 | Persist PID/PGID under `<RUNTIME_DATA_DIR>/run/` and reap leftover dev-preview / sandbox processes on startup | **R1, R2, R4** |
| **P2-4** | P2 | Fix Team-workspace sub-resource loading on `/dev-preview/app/*` and `/dioxus-sandbox/preview/*` (scoped cookie / preview scope) | **R1, R2, R4** |
| **P2-5** | P2 | Support `POST` on per-project preview origin for `/dev-preview/app/*` (Leptos server functions) + rebase `/api/` or cleanly handle | **R1** |
| **P2-6** | P2 | Complete contracts (`dioxus-sandbox.ts`, `rust-previews.ts`), CLI (`od rust-previews capture`, `od dioxus-sandbox build --release/--css/--source-file`), and `FileViewer.tsx` `'dioxus-component'` branch | **R2, R3, R4** |
| **P2-7** | P2 | Pass native base-path flags (`trunk serve --public-url`, `dx serve --base-path`, `LEPTOS_SITE_PKG_DIR`) + expand HTML rewriter fallback | **R1** |
| **P3-1** | P3 | Non-dev-preview WS upgrades return without closing socket so future WS consumers work cleanly | **R1, R4** |
| **P3-2** | P3 | Keep dev-preview idle timeout alive while any WebSocket tunnel is open | **R1** |
| **P3-3** | P3 | Prevent Dioxus bundle swap 404 race (bundle-id URL or N-1 grace retention) | **R2** |
| **P3-4** | P3 | Cancel queued/running Dioxus sandbox build via `AbortSignal` on HTTP client disconnect | **R2** |
| **P3-5** | P3 | Un-premultiply `Color32::from_rgba_premultiplied`, restrict `iced::color!` to 6-hex RGB, tighten `bindingBefore` regex | **R3** |
| **P3-6** | P3 | Scope `target` skiplist in `code-import.ts` to Cargo repos (`Cargo.toml` present) and preserve JS `COMPONENT_NAMES` / `relPath` compatibility in `import.ts` | **R3** |
| **P3-7** | P3 | Refuse daemon's own port on loopback `rustui-import.ts` fetches | **R3, R4** |
| **P3-8** | P3 | Redact/omit `upstreamPort` from public `DevPreviewSessionInfo` (or document/restrict) to mitigate loopback DNS rebinding | **R1** |
| **P3-9** | P3 | Add direct `validatingLookup` DNS-level SSRF tests (`rustui-import.test.ts`); restore strict `ProjectFile` type in `renderer-registry.ts` | **R2, R3** |
| **P3-10** | P3 | Strip pre-rewrite `content-length` on proxied `HEAD` HTML responses in `dev-preview-proxy.ts` | **R1** |

---

## 3. Strict Wave 1 File Ownership Matrix (Zero Overlaps)

### Workstream R1 — Dev Preview Proxy & Origin Policy (Sol 6.2 Medium)
**Owned files:**
- `packages/contracts/src/api/dev-preview.ts`
- `apps/daemon/src/dev-preview-proxy.ts`
- `apps/daemon/src/routes/dev-preview.ts`
- `apps/daemon/src/http/powered-preview-origin.ts`
- `apps/daemon/tests/dev-preview-proxy.test.ts`
- `apps/daemon/tests/http/powered-preview-origin.test.ts`

**Required changes:**
1. **P1-2:** Enforce `requireLocalDaemonRequest` on `POST /api/projects/:id/dev-preview/start` (and `POST .../stop`) with a clear trust-boundary comment matching `routes/dioxus-sandbox.ts`.
2. **P1-3:** Replace flat 30s readiness timeout with per-template budgets (e.g. `dx`: 120s, `trunk`: 300s, `leptos`: 600s) AND reset/extend the stall timer whenever the child emits compiler stdout/stderr progress (capped by an overall hard ceiling). Return `{ session }` cleanly with `status: 'starting'` or wait until ready with streaming progress logs; add a test proving a slow cold start (> readiness interval with active compiler log output) succeeds instead of being killed.
3. **P2-1:** Replace `{ ...process.env, ...spec.env }` in `dev-preview-proxy.ts` with a scrubbed allowlisted environment builder (mirroring `dioxus-sandbox.ts`: `PATH`, `HOME`, `USERPROFILE`, `CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`, `TMP`/`TEMP`/`TMPDIR`, `SystemRoot`/`SystemDrive`/`APPDATA`/`LOCALAPPDATA`, `LANG`/`LC_ALL`, plus template-specific `spec.env`). Never inherit `OD_API_TOKEN` or LLM provider keys.
4. **P2-3:** Accept optional `runtimeDataDir?: string` in `createDevPreviewProxyService`. When provided, persist active child PID/PGID records under `path.join(runtimeDataDir, 'run', 'dev-preview')` (removed on clean stop), and export `reapLeftoverDevPreviewProcesses(runtimeDataDir: string)` to safely reap orphaned process groups from a prior crashed daemon on startup.
5. **P2-4:** Support Team-workspace sub-resource loads under `/api/projects/:id/dev-preview/app/*`: when an authorized initial HTML navigation carries `workspaceId` / `workspaceMemberId` (query or headers), set a short-lived `HttpOnly; SameSite=Lax; Path=/api/projects/<encodedId>/dev-preview/app/` cookie on the per-project preview origin (signed or bound in an in-memory per-project scope map keyed by opaque random token, never storing raw unverified workspace IDs!) and accept that scope token in the `dev-preview/app/*` read gate for subsequent `<script>`/`<link>`/`.wasm`/`fetch` sub-resources and WS upgrades. Test Team-workspace HTML + sub-resource asset fetches!
6. **P2-5:** Enable `POST` on `/api/projects/:id/dev-preview/app/*` for Leptos server functions:
   - In `powered-preview-origin.ts`: allow `GET` and `POST` for `/api/projects/:id/dev-preview/app(/.*)?$` ONLY (keep `/powered/*` strictly `GET`-only, keep exact host/port/Origin checks).
   - In `routes/dev-preview.ts`: register `app.post(APP, ...)` with the exact same preview-origin + read/scope check, forwarding the POST body safely to loopback upstream.
   - Rebase root-relative `/api/...` paths inside proxied HTML/JS ONLY if they don't already start with `/api/projects/` (e.g. Leptos server function `/api/<fn>`), OR let native base-path handle it cleanly.
7. **P2-7:** Pass native base-path arguments to templates in `buildTemplateSpawnSpec`:
   - `trunk`: `['serve', '--address', '127.0.0.1', '--port', String(port), '--public-url', proxyBasePath]`
   - `dx`: `['serve', '--platform', 'web', '--addr', '127.0.0.1', '--port', String(port), '--base-path', proxyBasePath.replace(/^\/|\/$/g, '')]`
   - `leptos`: set `LEPTOS_SITE_ADDR` and `LEPTOS_RELOAD_PORT` (and `LEPTOS_SITE_PKG_DIR` if appropriate, preserving `pkg` default)
   - Keep `rewriteProxiedDevPreviewHtml` as a fallback and extend it to also rebase `srcset`, `<base href="/...">`, `<form action="/...">`, and inline CSS `url(/...)`.
8. **P3-1:** In `createDevPreviewUpgradeHandler`, return immediately **without** writing to or closing `socket` when `!parseAppRequest(req.url ?? '')` (so future WS handlers on the same HTTP server are not broken). Keep rejecting matching `/dev-preview/app/*` upgrades that fail auth/origin/session checks.
9. **P3-2:** Track active WebSocket tunnel count per session (`activeWebSockets`); do not idle-evict a session while `activeWebSockets > 0`, and touch `lastActivityAt` on tunnel open/data/close.
10. **P3-8:** Remove `upstreamPort` from the public `DevPreviewSessionInfo` response returned over HTTP (keep it internal on the managed session object only so callers cannot bypass the proxy or expose loopback port to DNS rebinding).
11. **P3-10:** On `HEAD` responses for `text/html` in `proxyHttpRequest`, omit/strip `content-length` so we never forward a stale pre-rewrite length.

---

### Workstream R2 — Dioxus Sandbox Security, Lifecycle, Contracts & Web Renderer (Spark 1.3 Contributor)
**Owned files:**
- `packages/contracts/src/api/dioxus-sandbox.ts` *(new)*
- `apps/daemon/src/dioxus-sandbox.ts`
- `apps/daemon/src/routes/dioxus-sandbox.ts`
- `apps/web/src/artifacts/renderer-registry.ts`
- `apps/web/src/components/FileViewer.tsx` *(minimal `'dioxus-component'` branch)*
- `apps/daemon/tests/dioxus-sandbox.test.ts`
- `apps/web/tests/artifacts/dioxus-renderer.test.ts`

**Required changes:**
1. **P1-4:** Add a strict pre-stage source validator `validateDioxusArtifactSource(sourceRs: string)` called inside `normalizeSource` / `stageArtifact` (before writing `artifact.rs` or invoking `dx`):
   - Strip Rust line/block comments and string literals carefully OR scan token-safely to reject any occurrence of compile-time host-read macros or file-inclusion attributes:
     - `include_str!` / `include_bytes!` / `include!` (including whitespace before `!` and path-qualified `std::include_str!`, `core::include_bytes!`, `::core::include!`, etc.)
     - `env!` / `option_env!` (including path-qualified `std::env!`, `core::option_env!`)
     - `#[path` / `#![path` attributes (including whitespace `# [ path = ... ]` and `#[cfg_attr(..., path = ...)]`)
   - Return a clear structured build error (`code: 'UNSAFE_SOURCE'`, HTTP `400` / `422`) without invoking `dx` or leaking host paths. Add dedicated unit + route tests covering all variants!
2. **P2-3:** Persist active sandbox build PID/PGID under `path.join(runtimeDataDir, 'run', 'dioxus-sandbox')` (cleaned up on build exit) and export `reapLeftoverDioxusSandboxProcesses(runtimeDataDir: string)` to clean up orphaned `dx`/`cargo` builds after a daemon crash.
3. **P2-4:** Support Team-workspace sub-resource loads under `/api/projects/:id/dioxus-sandbox/preview/*`: when `index.html` is loaded with valid `workspaceId`/`workspaceMemberId` navigation auth, mint an opaque short-lived in-memory preview scope cookie (`HttpOnly; SameSite=Lax; Path=/api/projects/<encodedId>/dioxus-sandbox/preview/`) and honor it on subsequent asset/WASM requests under that project's preview path. Add a Team-workspace sub-resource test!
4. **P2-6 (Contracts + Web):**
   - Create `packages/contracts/src/api/dioxus-sandbox.ts` defining `DioxusSandboxStatusResponse`, `DioxusSandboxBuildRequest`, `DioxusSandboxBuildResponse`, `DioxusSandboxBuildErrorCode` and use them in `apps/daemon/src/dioxus-sandbox.ts` / `routes/dioxus-sandbox.ts`.
   - In `apps/web/src/components/FileViewer.tsx`, add a minimal, clean `'dioxus-component'` viewer branch (matching the `'react-component'` pattern around line 2039, token-first styling, zero direct FS/Cargo access in web) that offers a Preview/Code view calling the daemon's `/api/projects/:id/dioxus-sandbox/build` endpoint and rendering the returned `previewUrl` in an iframe (with clear toolchain-missing / build-error diagnostics).
5. **P3-3:** Fix bundle-swap 404 race: publish each build under a unique `bundleId` directory and include `bundleId` in the preview URL (e.g. `/api/projects/:id/dioxus-sandbox/preview/<bundleId>/index.html`, while keeping `/preview/index.html` resolving to latest for backward compat) AND retain the previous N-1 bundle for a short grace period (e.g. 60s, or keep the last 2 bundles) before pruning older ones.
6. **P3-4:** Thread `signal?: AbortSignal` through `buildDioxusSandbox` (aborting both queued waits AND in-flight `dx` child process cleanly) and wire `res.once('close', ...)` in `POST /api/projects/:id/dioxus-sandbox/build` so a disconnected HTTP client immediately releases its build queue slot and terminates the build.
7. **P3-9:** Tighten `ArtifactRendererContext.file` in `apps/web/src/artifacts/renderer-registry.ts` back to `ProjectFile` (updating the web test fixture to provide a properly typed `ProjectFile`).

---

### Workstream R3 — Snapshot Security, Env Scrub, Rust Colors, Importer SSRF & JS Compat (Spark 1.3 Contributor)
**Owned files:**
- `packages/contracts/src/api/rust-previews.ts` *(new)*
- `apps/daemon/src/rust-preview-bridges.ts`
- `apps/daemon/src/routes/rust-preview-bridges.ts`
- `apps/daemon/src/design-systems/rust-colors.ts`
- `apps/daemon/src/design-systems/rustui-import.ts`
- `apps/daemon/src/design-systems/import.ts`
- `apps/daemon/src/plugins/atoms/code-import.ts`
- `apps/daemon/tests/rust-preview-bridges.test.ts`
- `apps/daemon/tests/rust-colors.test.ts`
- `apps/daemon/tests/rustui-import.test.ts`
- `apps/daemon/tests/plugins-code-import.test.ts`

**Required changes:**
1. **P1-1 & P1-2:**
   - In `apps/daemon/src/rust-preview-bridges.ts`: gate snapshot capture strictly on daemon-side opt-in (`options.daemonAllowNativeSnapshot === true || process.env.OD_ENABLE_NATIVE_RUST_SNAPSHOT === '1'`). The caller's request body `allowNativeSnapshot` flag may at most act as a secondary confirmation — NEVER as the sole gate!
   - In `apps/daemon/src/routes/rust-preview-bridges.ts`: add `requireLocalDaemonRequest` to `POST /api/projects/:id/rust-previews/snapshots/capture` with an explicit trust-boundary comment matching `dioxus-sandbox.ts`.
   - Add tests verifying: (a) non-local caller is rejected (403), (b) local caller sending `allowNativeSnapshot: true` in POST body WITHOUT `OD_ENABLE_NATIVE_RUST_SNAPSHOT=1` (or daemon config) is rejected with `403 SNAPSHOT_DISABLED`.
2. **P2-1:** Replace `{ ...process.env, OD_SNAPSHOT_OUT }` in `rust-preview-bridges.ts` with a scrubbed allowlisted environment builder (no `OD_API_TOKEN`, no LLM provider keys; keep `PATH`, `HOME`, `USERPROFILE`, `CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`, `TMP`/`TEMP`/`TMPDIR`, `DISPLAY`/`WAYLAND_DISPLAY`/`XDG_RUNTIME_DIR` for headless/GUI snapshot runners, plus `OD_SNAPSHOT_OUT`).
3. **P2-6 (Contracts):** Create `packages/contracts/src/api/rust-previews.ts` defining `RustPreviewMode`, `RustPreviewCapabilitiesResponse`, `RustPreviewSnapshotEntry`, `RustPreviewSnapshotCaptureRequest`, `RustPreviewSnapshotCaptureResponse` and import them in `rust-preview-bridges.ts`.
4. **P3-5 (`rust-colors.ts`):**
   - Un-premultiply `Color32::from_rgba_premultiplied(r, g, b, a)`: when `0 < a < 255`, compute `Math.min(255, Math.round((c * 255) / a))` for `r`, `g`, `b` (when `a === 0`, keep `0, 0, 0`).
   - Restrict `iced::color!` to 6-hex RGB literals only (`0xRRGGBB`, rejecting 8-hex `0xRRGGBBAA`).
   - Rewrite `bindingBefore` without quadratic backtracking (linear scan backward on the current line from `match.index` for `=` / `:` and identifier).
   - Add unit tests for premultiplied RGBA math, 8-hex `iced::color!` rejection, and large-line performance.
5. **P3-6 (JS/TS backward compatibility):**
   - In `apps/daemon/src/plugins/atoms/code-import.ts`: do NOT blindly add `'target'` to the global `SKIPLIST` for JS/TS repos; skip `'target'` only when `Boolean(cargo)` (i.e. a `Cargo.toml` is present at repo root). Add a test confirming a JS repo with a `target/` folder still walks it while a Cargo repo skips `target/`!
   - In `apps/daemon/src/design-systems/import.ts`: preserve original `COMPONENT_NAMES` order (`['Button', 'Input', 'Card', 'Nav', 'Navbar', 'Sidebar']`) for JS/TS files and only extend with Rust-specific component names (`Dialog`, `Badge`) when scanning `.rs`/`.slint` files, preserving original `relPath` formatting for non-Rust projects.
6. **P3-7 & P3-9 (`rustui-import.ts`):**
   - Add optional `forbiddenLoopbackPort?: number` to `RustUiDesignSystemImportOptions`; refuse any loopback URL whose resolved port equals `forbiddenLoopbackPort` (so loopback imports cannot read the daemon's own GET API).
   - Export `validatingLookup` (or a clean testable helper) and add direct unit tests in `rustui-import.test.ts` verifying DNS-level SSRF blocking for private IPv4 (`10.0.0.1`, `192.168.1.1`, `169.254.169.254`), IPv4-mapped IPv6 (`::ffff:127.0.0.1`, `::ffff:10.0.0.1`), IPv6 ULA/link-local (`fc00::1`, `fe80::1`), mixed valid+private DNS answer sets, and forbidden daemon loopback port rejection.

---

### Workstream R4 — Wave 2 Integration, `server.ts`, `cli.ts`, Contracts Export & Full Verification Gate (Sol 6.2 Medium)
**Owned files:**
- `packages/contracts/src/index.ts`
- `apps/daemon/src/server.ts`
- `apps/daemon/src/routes/static-resource.ts`
- `apps/daemon/src/cli.ts`
- `apps/daemon/tests/phase3-live-studio-integration.test.ts`

**Required changes:**
1. **P2-2 (`server.ts` shutdown resilience):** Change `await Promise.all([devPreviewProxy.shutdownActive(), shutdownDioxusSandbox(RUNTIME_DATA_DIR)])` to `Promise.allSettled(...)` and log any rejected reasons with `console.warn(...)` so `browserSessionService.shutdownActive()`, `telemetry.flushStockTelemetry()`, and `design.analytics.shutdown()` ALWAYS execute.
2. **P2-3 (`server.ts` startup reapers):** Pass `{ runtimeDataDir: RUNTIME_DATA_DIR }` to `createDevPreviewProxyService`, and invoke `void reapLeftoverDevPreviewProcesses(RUNTIME_DATA_DIR)` and `void reapLeftoverDioxusSandboxProcesses(RUNTIME_DATA_DIR)` alongside `reapLeftoverAgentProcesses` at startup (catching and logging errors).
3. **P3-1 (`server.ts` upgrade listener):** Ensure the `server.on('upgrade', ...)` chain lets `createDevPreviewUpgradeHandler` pass through non-matching paths cleanly without breaking future WS consumers.
4. **P3-7 (`routes/static-resource.ts`):** Pass `forbiddenLoopbackPort: getResolvedPort?.()` into `importRustUiDesignSystemProject` so loopback Rust UI imports cannot hit the daemon's own HTTP server.
5. **P2-6 (Contracts + CLI parity):**
   - Re-export `./api/dioxus-sandbox.js` and `./api/rust-previews.js` from `packages/contracts/src/index.ts`.
   - In `apps/daemon/src/cli.ts`:
     - Add `od rust-previews capture <projectId> --mode <example|test> --target <name> --output <file.png> [--label <text>]`
     - Extend `od dioxus-sandbox build <projectId>` with `--release`, `--css <path>`, and `--source-file <path>` flags.
6. **Tests & Full Gate:**
   - Extend `apps/daemon/tests/phase3-live-studio-integration.test.ts` to cover:
     - Shutdown resilience when `devPreviewProxy.shutdownActive()` rejects.
     - End-to-end verification of P1-1..P1-4 fixes.
   - Run the complete gate:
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
