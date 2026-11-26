# Phase 1 Multi-Agent Orchestration Guide

This guide coordinates **4 parallel Wave 1 agents** and **1 Wave 2 integration agent** so Phase 1 can be executed cleanly in isolated git worktrees with **zero file-ownership overlaps**.

---

## 1. Execution Topology

```text
           ┌──► Agent 1A: 01-daemon-wasm-and-rust-files/plan.md   (daemon code + unit tests)
           │
  Fork ────┼──► Agent 1B: 02-dioxus-export-plugin/plan.md         (plugins/_official/scenarios/od-dioxus-export/)
  Base     │
  Branch   ├──► Agent 1C: 03-rustui-export-plugin/plan.md         (plugins/_official/scenarios/od-rustui-export/)
           │
           └──► Agent 1D: 04-dioxus-and-rustui-skills/plan.md     (skills/dioxus-design/, skills/rust-ui/)
                              │
                              ▼  (merge all 4 Wave 1 branches)
                Agent 2:  05-integration-and-verification/plan.md (roster test, marketplace JSON, full CI gate)
```

---

## 2. Strict File Ownership Matrix

To guarantee zero merge conflicts, **Wave 1 agents MUST NOT edit files outside their owned paths.** In particular, **no Wave 1 agent may touch** `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts` or `plugins/registry/official/open-design-marketplace.json` — those belong exclusively to Wave 2 (`Agent 2`).

| Agent | Branch Name | Owned Files / Directories | Read-Only Reference Files |
|---|---|---|---|
| **1A** | `feat/p1-daemon-wasm-rust` | `apps/daemon/src/projects.ts`<br>`apps/daemon/src/wasm-preview.ts` *(new)*<br>`apps/daemon/src/routes/project/index.ts` *(minimal wiring)*<br>`apps/daemon/tests/wasm-preview-mime.test.ts` *(new)*<br>`apps/daemon/tests/projects-list-files.test.ts` | `apps/web/src/components/file-viewer-render-mode.ts`<br>`apps/web/src/runtime/powered-preview.ts`<br>`apps/daemon/src/project-ignored-dirs.ts` |
| **1B** | `feat/p1-dioxus-export-plugin` | `plugins/_official/scenarios/od-dioxus-export/**` *(new)* | `plugins/_official/scenarios/od-react-export/**`<br>`plugins/_official/scenarios/od-vue-export/**`<br>`plugins/AGENTS.md`<br>`plugins/spec/SPEC.md`<br>`docs/schemas/open-design.plugin.v1.json` |
| **1C** | `feat/p1-rustui-export-plugin` | `plugins/_official/scenarios/od-rustui-export/**` *(new)* | `plugins/_official/scenarios/od-react-export/**`<br>`plugins/_official/scenarios/od-vue-export/**`<br>`plugins/AGENTS.md`<br>`docs/schemas/open-design.plugin.v1.json` |
| **1D** | `feat/p1-dioxus-rustui-skills` | `skills/dioxus-design/**` *(new)*<br>`skills/rust-ui/**` *(new)* | `skills/AGENTS.md`<br>`skills/swiftui-design/SKILL.md`<br>`skills/shadcn-ui/SKILL.md`<br>`apps/daemon/src/skills.ts` |
| **2** | `feat/phase-1-dioxus-rustui` | `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts`<br>`plugins/registry/official/open-design-marketplace.json`<br>*(merge resolution & final verification only)* | All outputs from Agents 1A–1D |

---

## 3. Prerequisites Before Dispatching Wave 1

Run once on the forked OpenDesign checkout:

```bash
# 1. Confirm clean fork branch
git checkout -b feat/phase-1-dioxus-rustui

# 2. Ensure dependencies are installed and baseline passes
corepack enable && pnpm install
pnpm guard
```

> **Note for Agent 1B & 1C during Wave 1:** `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts` asserts the exact list of directories under `plugins/_official/scenarios/`. Because Wave 1 agents do NOT modify that test file, expect that specific roster test to flag the new directory until Wave 2 merges and updates the roster. Validate plugins in Wave 1 using `pnpm guard`, `pnpm --filter @open-design/plugin-runtime typecheck`, and `od plugin validate <dir>` (or JSON schema validation).

---

## 4. Handoff Contract Between Agents

Each Wave 1 agent must finish with:
1. Clean git diff restricted strictly to its owned paths.
2. Its local validation commands run and passing (see each `plan.md`).
3. A short handoff summary listing:
   - Exact files added/modified.
   - Exact plugin IDs, versions, descriptions, tags, capabilities, and `taskKind` (for 1B/1C — needed verbatim by Agent 2 for `open-design-marketplace.json`).
   - Exact skill IDs, triggers, and modes (for 1D).
   - Any edge cases or follow-ups deferred to Phase 2.

---

## 5. Wave 2 Completion Gate

Phase 1 is **DONE** only when Agent 2 has merged all 4 Wave 1 branches into `feat/phase-1-dioxus-rustui` and ALL of the following pass with zero errors:

1. `pnpm guard`
2. `pnpm typecheck`
3. `pnpm --filter @open-design/plugin-runtime typecheck`
4. `pnpm --filter @open-design/daemon test -- tests/wasm-preview-mime.test.ts tests/projects-list-files.test.ts tests/http/powered-preview-origin.test.ts tests/plugins-bundled-scenarios-roster.test.ts tests/plugins-marketplaces.test.ts tests/skills.test.ts`
5. Live smoke verification (or HTTP route test) proving:
   - `/api/projects/:id/powered/<path>.wasm` returns `200` with `Content-Type: application/wasm` and `Document-Isolation-Policy: isolate-and-credentialless`.
   - `/api/plugins` includes `od-dioxus-export` and `od-rustui-export`.
   - `/api/skills` includes `dioxus-design` and `rust-ui`.
