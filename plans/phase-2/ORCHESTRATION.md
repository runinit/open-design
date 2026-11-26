# Phase 2 Multi-Agent Orchestration Guide — Cargo Repo Migration & Rust Design System Import

This guide coordinates **3 parallel Wave 1 agents** and **1 Wave 2 integration agent** so Phase 2 can be executed cleanly in isolated git worktrees with **zero file-ownership overlaps** and **independent worktree compilation**.

> **Prerequisite:** Phase 1 (`feat/phase-1-dioxus-rustui`) is already merged into the base branch.

---

## 1. Execution Topology

```text
           ┌──► Agent 2A: 01-cargo-migration-atoms/plan.md         (Cargo.toml parser + 4 migration atoms)
           │
  Phase 2 ─┼──► Agent 2B: 02-rust-colors-and-token-evidence/plan.md (rust-colors.ts + token-evidence + swatch extraction)
  Base     │
  Branch   └──► Agent 2C: 03-rustui-design-system-import/plan.md   (rustui-import.ts + import.ts Cargo scan + HTTP/CLI)
                              │
                              ▼  (merge all 3 Wave 1 branches)
                Agent 2D: 04-integration-and-verification/plan.md  (connect rust-colors → import.ts, full Phase 2 gate)
```

---

## 2. Strict File Ownership Matrix

To guarantee zero merge conflicts and independent `pnpm typecheck` inside every Wave 1 worktree, **Wave 1 agents MUST NOT edit files outside their owned paths.**

| Agent | Suggested Branch | Owned Files / Directories | Read-Only Reference Files |
|---|---|---|---|
| **2A** | `feat/p2-cargo-migration-atoms` | `apps/daemon/src/plugins/atoms/cargo-manifest.ts` *(new)*<br>`apps/daemon/src/plugins/atoms/code-import.ts`<br>`apps/daemon/src/plugins/atoms/design-extract.ts`<br>`apps/daemon/src/plugins/atoms/rewrite-plan.ts`<br>`apps/daemon/src/plugins/atoms/build-test.ts`<br>`apps/daemon/tests/plugins-code-import.test.ts`<br>`apps/daemon/tests/plugins-cargo-migration.test.ts` *(new)* | `apps/daemon/src/design-systems/token-evidence.ts`<br>`apps/daemon/src/plugins/until.ts` |
| **2B** | `feat/p2-rust-colors-evidence` | `apps/daemon/src/design-systems/rust-colors.ts` *(new)*<br>`apps/daemon/src/design-systems/token-evidence.ts`<br>`apps/daemon/src/design-systems/index.ts` *(minimal Form E hook only)*<br>`apps/daemon/tests/rust-colors.test.ts` *(new)* | `apps/daemon/src/design-systems/swift-colors.ts`<br>`apps/daemon/src/plugins/atoms/design-extract.ts` |
| **2C** | `feat/p2-rustui-ds-import` | `apps/daemon/src/design-systems/rustui-import.ts` *(new)*<br>`apps/daemon/src/design-systems/import.ts`<br>`apps/daemon/src/routes/static-resource.ts` *(minimal `/api/design-systems/import/rust-ui` route)*<br>`apps/daemon/src/cli.ts` *(minimal `import-rust-ui` subcommand)*<br>`apps/daemon/src/cli-help/design-systems-cli-help.ts`<br>`apps/daemon/tests/rustui-import.test.ts` *(new)* | `apps/daemon/src/design-systems/shadcn-import.ts`<br>`apps/daemon/src/design-systems/token-contract.ts` |
| **2D** | `feat/phase-2-rust-migration-ds` | `apps/daemon/src/design-systems/import.ts` *(wire `extractRustColors` into local Rust scan)*<br>`apps/daemon/tests/phase2-rust-integration.test.ts` *(new)*<br>*(merge resolution & final verification)* | All outputs from Agents 2A–2C |

---

## 3. Handoff Contract Between Agents

Each Wave 1 agent must finish with:
1. Clean git diff restricted strictly to its owned paths, committed cleanly on its worktree branch.
2. Local validation passing (`pnpm --filter @open-design/daemon typecheck`, targeted Vitest suites, `pnpm guard`).
3. A concise handoff summary listing:
   - Branch name and HEAD commit SHA.
   - Exact files added/modified and exported helper signatures.
   - Validation command results (pass/fail + test counts).
   - Any edge cases or follow-ups for Wave 2.

---

## 4. Wave 2 Completion Gate

Phase 2 is **DONE** only when Agent 2D has merged all 3 Wave 1 branches into `feat/phase-2-rust-migration-ds`, wired `extractRustColors` into local Rust project design-system scanning, and ALL of the following pass with zero errors:

1. `pnpm guard`
2. `pnpm typecheck`
3. `pnpm --filter @open-design/daemon test -- tests/plugins-code-import.test.ts tests/plugins-cargo-migration.test.ts tests/rust-colors.test.ts tests/rustui-import.test.ts tests/phase2-rust-integration.test.ts tests/wasm-preview-mime.test.ts tests/projects-list-files.test.ts`
4. End-to-end integration test proving:
   - Running `runCodeImport` → `runDesignExtract` → `runRewritePlan` → `runBuildTest` on fixture Dioxus, GPUI, and Slint Cargo repos produces valid `code/index.json`, `code/tokens.json`, `plan/ownership.json`, `plan/steps.json`, and `critique/build-test.json`.
   - Importing a local Rust UI repo and a mocked `rust-ui` registry kit both produce schema-valid OpenDesign design systems (`DESIGN.md`, `tokens.css`, `design-tokens.json`, `tailwind-v4.css`, `components.manifest.json`, `manifest.json`).
