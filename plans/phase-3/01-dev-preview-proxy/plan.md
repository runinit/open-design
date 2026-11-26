# Plan 3A: Daemon-Managed Rust Dev Preview Proxy (`/api/projects/:id/dev-preview/*`)

- **Workstream:** Phase 3 — Agent 3A (Parallel Wave 1)
- **Suggested branch:** `feat/p3-dev-preview-proxy`
- **Depends on:** Phase 1 & Phase 2 merged
- **Blocks:** Agent 3D (Wave 2 Integration)

---

## 1. Objective

Build a daemon-managed, controlled dev-server process supervisor and HTTP + WebSocket reverse proxy for live-reloading Rust Web/WASM UI apps (`dx serve`, `trunk serve`, `cargo leptos watch`), mounted onto OpenDesign's per-project cross-origin-isolated preview origin (`od-<hash>.localhost`) with preview bridge injection (`od-direct-edit.js`) so live comment pins, inspect, and screenshot critique work on running Dioxus/Trunk/Leptos apps.

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `packages/contracts/src/api/dev-preview.ts` *(new contract types)*
- `apps/daemon/src/dev-preview-proxy.ts` *(new service module)*
- `apps/daemon/src/routes/dev-preview.ts` *(new Express route + WS upgrade handler module)*
- `apps/daemon/src/http/powered-preview-origin.ts` *(allow `/api/projects/:id/dev-preview/app/*` on matching `od-<hash>.localhost`)*
- `apps/daemon/tests/dev-preview-proxy.test.ts` *(new unit + HTTP/WS integration test)*
- `apps/daemon/tests/http/powered-preview-origin.test.ts` *(extend origin policy tests)*

Do **NOT** edit `apps/daemon/src/server.ts`, `apps/daemon/src/cli.ts`, or `packages/contracts/src/index.ts` (those belong to Wave 2 / Agent 3D).

---

## 3. Required Reading Before Editing

1. `apps/daemon/src/http/powered-preview-origin.ts` (full file).
2. `apps/daemon/src/routes/project/index.ts` — lines 6025–6056 (`setPoweredPreviewHeaders`) and `applyUrlPreviewBridgesToHtml` usage around lines 7320–7345.
3. `apps/daemon/src/wasm-preview.ts` (Phase 1 static URL rewriting conventions).
4. `apps/daemon/src/terminals.ts` (in-memory session manager + `shutdownActive()` pattern).

---

## 4. Detailed Implementation Steps

### Step 1: Define Pure-TS Contracts (`packages/contracts/src/api/dev-preview.ts`)

Export clean DTOs:
- `DevPreviewTemplate = 'dx' | 'trunk' | 'leptos'`
- `DevPreviewSessionStatus = 'starting' | 'running' | 'stopped' | 'error'`
- `DevPreviewSessionInfo`:
  - `projectId`, `template`, `status`, `upstreamPort`, `proxyBasePath` (`/api/projects/${projectId}/dev-preview/app/`), `startedAt`, `lastActivityAt`, `idleTimeoutMs`, `exitCode`, `error?`, `recentLogs: string[]`
- `DevPreviewStartRequest = { template?: DevPreviewTemplate; idleTimeoutMs?: number }`
- `DevPreviewStatusResponse = { active: boolean; detectedTemplate: DevPreviewTemplate | null; session: DevPreviewSessionInfo | null }`

### Step 2: Create `apps/daemon/src/dev-preview-proxy.ts`

Implement `createDevPreviewProxyService(options)` with injectable `spawnFn`, `allocatePortFn`, and `readinessCheckFn` so unit tests never need `dx`/`trunk`/`cargo-leptos` installed:

1. **Controlled Template Allowlist (No Free-Form Shell Commands):**
   - `detectDevPreviewTemplate(projectDir: string): Promise<DevPreviewTemplate | null>`:
     - `Dioxus.toml` → `'dx'`
     - `Trunk.toml` (or root `index.html` containing `data-trunk`) → `'trunk'`
     - `Cargo.toml` containing `[package.metadata.leptos]` or `leptos` → `'leptos'`
     - otherwise `null`
   - `buildTemplateSpawnSpec(template: DevPreviewTemplate, port: number, reloadPort?: number)`:
     - `'dx'`: `bin: 'dx'`, `args: ['serve', '--platform', 'web', '--addr', '127.0.0.1', '--port', String(port)]`
     - `'trunk'`: `bin: 'trunk'`, `args: ['serve', '--address', '127.0.0.1', '--port', String(port), '--no-autoreload=false']` (or standard `['serve', '--address', '127.0.0.1', '--port', String(port)]`)
     - `'leptos'`: `bin: 'cargo'`, `args: ['leptos', 'watch']`, `env: { LEPTOS_SITE_ADDR: `127.0.0.1:${port}`, LEPTOS_RELOAD_PORT: String(reloadPort) }`
   - Always spawn with `shell: false`, `cwd: projectDir`, `stdio: ['ignore', 'pipe', 'pipe']`.
2. **Ephemeral Port Allocation & Lifecycle Management:**
   - Bind a temporary `net.createServer()` on `127.0.0.1:0` to obtain a free loopback port.
   - Maintain `Map<string, ManagedDevPreviewSession>` keyed by `projectId` (at most 1 active dev server per project; starting again when already running with the same template returns the existing session, or cleanly restarts if template changed).
   - Capture bounded recent stdout/stderr lines (e.g. last 200 lines / 64 KiB cap) for diagnostics.
   - Readiness check: poll `http://127.0.0.1:<port>/` with bounded timeout (default e.g. 30s; fast in tests) until listening or process exits.
   - **Idle teardown timer:** Touch `lastActivityAt` on every proxied HTTP request / WebSocket message; sweep idle sessions (default 10 min, clamped to `[30_000, 3_600_000]`) and kill gracefully (`SIGTERM`, then `SIGKILL` after grace period).
   - **`shutdownActive({ graceMs })`:** Cleanly terminates all active dev preview child processes on daemon shutdown.
3. **HTML Rewriting & Preview Bridge Injection:**
   - Export pure helper `rewriteProxiedDevPreviewHtml(html: string, proxyBasePath: string, options?: { injectBridgeScript?: string })`:
     - Rewrites root-relative asset/HMR paths (`href="/assets/..."`, `src="/assets/..."`, `src="/wasm/..."`, `href="/pkg/..."`, `src="/pkg/..."`, `"/_dioxus"`, `"/assets/"`, `"/wasm/"`) to be prefixed cleanly with `proxyBasePath` (preserving external `http(s)://`, `data:`, and already-prefixed `/api/` URLs).
     - When `injectBridgeScript` is supplied (e.g. from `applyUrlPreviewBridgesToHtml`), injects it before `</head>` / `</body>` so OpenDesign comment pins, inspect, and snapshot hooks work seamlessly inside the proxied live app!
4. **HTTP & WebSocket Reverse Proxy Helpers:**
   - `proxyHttpRequest(session, upstreamPath, req, res, options)`:
     - Proxies `GET`/`HEAD`/`POST` requests to `http://127.0.0.1:${session.upstreamPort}${upstreamPath}` using Node's `node:http` (loopback-only — never follows arbitrary external hosts).
     - Stamps Powered Preview isolation headers (`Document-Isolation-Policy: isolate-and-credentialless`, `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, removes restrictive CSP).
     - Preserves `Content-Type` (ensuring `.wasm` always gets `application/wasm`).
     - Buffers & transforms `text/html` responses (up to size cap, e.g. 4 MiB) through `rewriteProxiedDevPreviewHtml` + optional bridge callback; streams binary/WASM/JS/CSS responses directly without buffering bloat.
   - `proxyWebSocketUpgrade(session, upstreamPath, req, socket, head)`:
     - Connects raw TCP loopback socket via `net.connect(session.upstreamPort, '127.0.0.1')`, forwards the HTTP `Upgrade` request line + sanitized headers (`Host: 127.0.0.1:${session.upstreamPort}`), and pipes bidirectional bytes cleanly with error/close teardown on both sockets so `dx` hot-patch / Trunk / Leptos HMR WebSockets work natively without extra dependencies!

### Step 3: Create `apps/daemon/src/routes/dev-preview.ts`

Export `registerDevPreviewRoutes(app: Express, deps: RegisterDevPreviewRoutesDeps)`:
- `GET /api/projects/:id/dev-preview/status` (read auth) → returns `DevPreviewStatusResponse`.
- `POST /api/projects/:id/dev-preview/start` (write auth, `capability: 'writeFiles'`) → validates optional `template` against allowlist (`dx | trunk | leptos`), starts/reuses session, returns `{ session }`.
- `POST /api/projects/:id/dev-preview/stop` (write auth, `capability: 'writeFiles'`) → stops session, returns `{ ok: true }`.
- `GET` / `HEAD` `/api/projects/:id/dev-preview/app` and `/api/projects/:id/dev-preview/app/*` (read auth with `allowNavigationQuery: true`) → proxies to active session (returns 404/409 JSON error if no session running).
- Also export `createDevPreviewUpgradeHandler(deps)` returning `(req: IncomingMessage, socket: Duplex, head: Buffer) => void` for Wave 2 to attach to `server.on('upgrade', ...)` in `server.ts`, checking `projectPoweredPreviewOriginDecision` and project existence before upgrading `/api/projects/:id/dev-preview/app/*`.

### Step 4: Update `apps/daemon/src/http/powered-preview-origin.ts`

- Extend the allowed path matcher on line 58 so `od-<hash>.localhost` can access BOTH:
  - `/api/projects/:id/powered/*`
  - `/api/projects/:id/dev-preview/app` and `/api/projects/:id/dev-preview/app/*`
- Keep every single security guard intact: exact hostname hash match, exact daemon port match, `GET` method (and WebSocket upgrade is `GET`), origin/referer match, and `sec-fetch-site`/`sec-fetch-dest` checks. Never allow `/dev-preview/start` or `/dev-preview/stop` from a preview origin!

### Step 5: Write Comprehensive Tests

1. Update `apps/daemon/tests/http/powered-preview-origin.test.ts`:
   - Verify matching `od-<hash>.localhost` is allowed for `GET /api/projects/:id/dev-preview/app/` and `GET /api/projects/:id/dev-preview/app/wasm/app_bg.wasm`.
   - Verify `POST /api/projects/:id/dev-preview/start` and mismatched project IDs are **rejected** from preview origins.
2. Create `apps/daemon/tests/dev-preview-proxy.test.ts`:
   - Template detection tests (`Dioxus.toml`, `Trunk.toml`, `Cargo.toml` leptos metadata, invalid template rejection).
   - HTML URL rewriting + bridge injection tests (`rewriteProxiedDevPreviewHtml`).
   - Full loopback HTTP + WebSocket proxy test against a lightweight in-process Node `http.createServer` mock upstream:
     - Proxies HTML with rewritten `/wasm/` URLs, injected bridge markup, and `Document-Isolation-Policy: isolate-and-credentialless`.
     - Proxies `.wasm` binary with `Content-Type: application/wasm`.
     - Proxies raw WebSocket upgrade handshake + echo frame over loopback.
     - Idle timeout auto-stops session and `shutdownActive()` kills active child processes cleanly.

---

## 5. Verification Commands

```bash
pnpm --filter @open-design/contracts typecheck
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test -- tests/dev-preview-proxy.test.ts tests/http/powered-preview-origin.test.ts
pnpm guard
```
