# Phase 3 Multi-Agent Orchestration Guide — Live Dioxus Studio (`dx serve` Proxy, Warm Sandbox & Native Bridges)

This guide coordinates **3 parallel Wave 1 agents** and **1 Wave 2 integration agent** so Phase 3 can be executed cleanly in isolated git worktrees with **zero file-ownership overlaps** and **independent worktree compilation**.

> **Prerequisite:** Phase 1 and Phase 2 are already merged into the base branch.

---

## 1. Execution Topology

```text
           ┌──► Agent 3A: 01-dev-preview-proxy/plan.md          (dev-preview proxy service + HTTP/WS routes + origin policy)
           │
  Phase 3 ─┼──► Agent 3B: 02-dioxus-component-sandbox/plan.md   (warm Dioxus sandbox + dioxus-component artifact & renderer)
  Base     │
  Branch   └──► Agent 3C: 03-non-wasm-preview-bridges/plan.md   (Ratatui PTY preset + GPUI/Freya/Desktop snapshot bridge)
                              │
                              ▼  (merge all 3 Wave 1 branches)
                Agent 3D: 04-integration-and-verification/plan.md (server.ts, cli.ts, contracts exports, full Phase 3 gate)
```

---

## 2. Strict File Ownership Matrix

To guarantee zero merge conflicts across Wave 1, **no Wave 1 agent may edit `apps/daemon/src/server.ts`, `apps/daemon/src/cli.ts`, or `packages/contracts/src/index.ts`** — those shared entrypoints belong exclusively to Wave 2 (`Agent 3D`).

| Agent | Suggested Branch | Owned Files / Directories | Read-Only Reference Files |
|---|---|---|---|
| **3A** | `feat/p3-dev-preview-proxy` | `apps/daemon/src/dev-preview-proxy.ts` *(new)*<br>`apps/daemon/src/routes/dev-preview.ts` *(new)*<br>`apps/daemon/src/http/powered-preview-origin.ts`<br>`packages/contracts/src/api/dev-preview.ts` *(new)*<br>`apps/daemon/tests/dev-preview-proxy.test.ts` *(new)*<br>`apps/daemon/tests/http/powered-preview-origin.test.ts` | `apps/daemon/src/routes/project/index.ts` (`setPoweredPreviewHeaders`, `applyUrlPreviewBridgesToHtml`)<br>`apps/daemon/src/wasm-preview.ts`<br>`apps/daemon/src/terminals.ts` |
| **3B** | `feat/p3-dioxus-component-sandbox` | `apps/daemon/src/dioxus-sandbox.ts` *(new)*<br>`apps/daemon/src/routes/dioxus-sandbox.ts` *(new)*<br>`apps/daemon/src/artifacts/manifest.ts`<br>`apps/web/src/artifacts/types.ts`<br>`apps/web/src/artifacts/manifest.ts`<br>`apps/web/src/artifacts/renderer-registry.ts`<br>`apps/daemon/tests/dioxus-sandbox.test.ts` *(new)*<br>`apps/daemon/tests/artifacts/manifest.test.ts`<br>`apps/web/tests/artifacts/dioxus-renderer.test.ts` *(new)* | `apps/daemon/src/server.ts` (`RUNTIME_DATA_DIR` contract)<br>`apps/daemon/src/wasm-preview.ts` |
| **3C** | `feat/p3-non-wasm-preview-bridges` | `apps/daemon/src/rust-preview-bridges.ts` *(new)*<br>`apps/daemon/src/routes/rust-preview-bridges.ts` *(new)*<br>`apps/daemon/src/terminals.ts`<br>`apps/daemon/src/routes/terminal.ts`<br>`apps/daemon/tests/rust-preview-bridges.test.ts` *(new)* | `apps/daemon/src/plugins/atoms/cargo-manifest.ts`<br>`apps/web/src/components/workspace/TerminalViewer.tsx` |
| **3D** | `feat/phase-3-live-dioxus-studio` | `apps/daemon/src/server.ts` *(mount 3A/3B/3C routes, WS upgrade, shutdown hook)*<br>`apps/daemon/src/cli.ts` *(CLI parity for `dev-preview`, `dioxus-sandbox`, `rust-previews`)*<br>`packages/contracts/src/index.ts` *(re-export `dev-preview` contracts)*<br>`apps/daemon/tests/phase3-live-studio-integration.test.ts` *(new)* | All outputs from Agents 3A–3C |

---

## 3. Architecture & Security Invariants (Mandatory for All Phase 3 Agents)

1. **Agent Command Boundary:** Never accept or execute arbitrary shell commands from HTTP/CLI requests. Every spawned process (`dx serve`, `trunk serve`, `cargo leptos watch`, `dx build`, `cargo run` for Ratatui or snapshots) must come from a closed allowlist of templates with strict argument validation (`execFile` / `spawn(bin, args, { shell: false })` or `node-pty` direct binary+args).
2. **Daemon Data Directory Contract:** Every daemon-owned cache (such as the warm Dioxus sandbox at `<RUNTIME_DATA_DIR>/cache/dioxus-sandbox`) must receive `runtimeDataDir` explicitly from `RUNTIME_DATA_DIR` — never compute a cwd-relative fallback.
3. **Origin & Isolation Boundary:** Proxied dev previews on `od-<hash>.localhost` must only serve the matching project's `/api/projects/:id/dev-preview/app/*` routes with `Document-Isolation-Policy: isolate-and-credentialless` and `Cross-Origin-Resource-Policy: cross-origin`, and never leak access to normal daemon `/api/*` endpoints.
4. **Clean Teardown:** Every spawned dev server or sandbox process must be tracked, cleaned up on project close or idle timeout, and terminated cleanly during daemon `shutdownActive()`.

---

## 4. Wave 2 Completion Gate

Phase 3 is **DONE** only when Agent 3D has merged all 3 Wave 1 branches, wired `server.ts`, `cli.ts`, and `packages/contracts/src/index.ts`, and ALL of the following pass with zero errors:

1. `pnpm guard`
2. `pnpm typecheck`
3. `pnpm --filter @open-design/daemon test -- tests/dev-preview-proxy.test.ts tests/http/powered-preview-origin.test.ts tests/dioxus-sandbox.test.ts tests/artifacts/manifest.test.ts tests/rust-preview-bridges.test.ts tests/phase3-live-studio-integration.test.ts tests/wasm-preview-mime.test.ts`
4. `pnpm --filter @open-design/web test -- tests/artifacts/dioxus-renderer.test.ts`
5. Live/in-process HTTP + WebSocket integration verification proving:
   - Starting a dev preview session proxies HTTP + WebSocket frames over `/api/projects/:id/dev-preview/app/*`, injects preview bridge markup on HTML when requested, stamps Powered Preview headers, and tears down cleanly on stop/shutdown.
   - Staging a `.rs` Dioxus component into the warm sandbox under a temp `RUNTIME_DATA_DIR` produces a valid workspace & build output and validates `dioxus-component` manifests across daemon & web.
   - Ratatui PTY preset validates binary/example names (rejecting shell metacharacters) and native snapshot routes list/serve `.od/previews/*.png` safely with traversal rejection.
