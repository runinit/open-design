# Plan 2 (Wave 2): Integration, Roster & Marketplace Registration, and End-to-End Verification

- **Workstream:** Phase 1 — Agent 2 (Wave 2 — runs AFTER Agents 1A, 1B, 1C, 1D complete)
- **Suggested branch:** `feat/phase-1-dioxus-rustui`
- **Depends on:** Agent 1A, Agent 1B, Agent 1C, Agent 1D

---

## 1. Objective

Merge all four Wave 1 branches into `feat/phase-1-dioxus-rustui`, update the two shared registry/roster files that Wave 1 intentionally left untouched, and execute the complete validation and smoke-test gate for Phase 1.

---

## 2. Owned Files (Shared Files Reserved for Wave 2)

- `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts`
- `plugins/registry/official/open-design-marketplace.json`
- *(Plus any minor merge conflict resolution if needed, though Wave 1 ownership is disjoint.)*

---

## 3. Step-by-Step Integration Procedure

### Step 1: Merge Wave 1 Branches

Merge in order (fast-forward or clean merge commits) into `feat/phase-1-dioxus-rustui`:
1. `feat/p1-daemon-wasm-rust` (Agent 1A)
2. `feat/p1-dioxus-export-plugin` (Agent 1B)
3. `feat/p1-rustui-export-plugin` (Agent 1C)
4. `feat/p1-dioxus-rustui-skills` (Agent 1D)

Verify `git status` is clean and all expected files from 1A–1D are present.

### Step 2: Update Bundled Scenarios Roster Test

Edit `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts`:
- Add both new downstream export plugins to `SIBLINGS` (around lines 48–51, alongside `od-react-export`, `od-nextjs-export`, `od-vue-export`):
  ```ts
  ['od-dioxus-export',    { taskKind: 'tune-collab' }],
  ['od-rustui-export',    { taskKind: 'tune-collab' }],
  ```
- Confirm neither uses a canonical `od-<taskKind>` id so `od-tune-collab` remains the canonical fallback winner.

### Step 3: Update Official Marketplace Catalog

Edit `plugins/registry/official/open-design-marketplace.json`:
- Insert entries for `open-design/od-dioxus-export` and `open-design/od-rustui-export` matching the exact schema of `open-design/od-react-export` (lines ~9940–9968) and `open-design/od-vue-export` (lines ~9995–10022).
- Verify every field (`name`, `title`, `version`, `source`, `publisher`, `capabilitiesSummary`, `description`, `tags`, `homepage`, `license`, `mode`, `taskKind`) matches each plugin's `open-design.json` verbatim!
- Check if `plugins/registry/official/open-design-marketplace.json` has a top-level count or alphabetical ordering convention and preserve it.

### Step 4: Run Full Automated Validation Gate

Run every check below and fix any issue found before signing off:

```bash
# 1. Repo-wide structural & contract guard
pnpm guard

# 2. Workspace-wide TypeScript check
pnpm typecheck
pnpm --filter @open-design/plugin-runtime typecheck

# 3. Daemon test suites covering all Phase 1 touchpoints
pnpm --filter @open-design/daemon test -- \
  tests/wasm-preview-mime.test.ts \
  tests/projects-list-files.test.ts \
  tests/http/powered-preview-origin.test.ts \
  tests/plugins-bundled-scenarios-roster.test.ts \
  tests/plugins-marketplaces.test.ts \
  tests/plugins-bundled-content-craft.test.ts \
  tests/skills.test.ts
```

### Step 5: CLI / Plugin Validation Smoke Check

If the daemon CLI (`od`) is built or runnable via `tsx`:

```bash
pnpm --filter @open-design/daemon exec tsx src/cli.ts plugin validate ../../plugins/_official/scenarios/od-dioxus-export
pnpm --filter @open-design/daemon exec tsx src/cli.ts plugin validate ../../plugins/_official/scenarios/od-rustui-export
```

### Step 6: End-to-End WASM Powered Preview Smoke Check

Verify (either via an automated daemon HTTP test or ephemeral local `tools-dev` smoke run):
1. A test project containing `index.html` (referencing `/wasm/app_bg.wasm` and `/wasm/app.js`), `wasm/app_bg.wasm` (valid 8-byte WASM magic header `\0asm\x01\0\0\0`), and `src/main.rs`:
   - `GET /api/projects/:id/files` classifies `src/main.rs` as `kind: "code"`.
   - `GET /api/projects/:id/powered/wasm/app_bg.wasm` returns `200` with:
     - `Content-Type: application/wasm`
     - `Document-Isolation-Policy: isolate-and-credentialless`
     - `Cross-Origin-Resource-Policy: cross-origin`
   - `GET /api/projects/:id/powered/index.html` rewrites `/wasm/app_bg.wasm` → `wasm/app_bg.wasm`.
2. `GET /api/skills` includes `dioxus-design` and `rust-ui`.
3. `GET /api/plugins` includes `od-dioxus-export` and `od-rustui-export`.

---

## 4. Final Sign-Off Checklist

- [ ] All 4 Wave 1 branches cleanly merged into `feat/phase-1-dioxus-rustui`.
- [ ] `pnpm guard` passes.
- [ ] `pnpm typecheck` and `@open-design/plugin-runtime typecheck` pass.
- [ ] All targeted daemon Vitest suites pass (including `plugins-bundled-scenarios-roster.test.ts` and `plugins-marketplaces.test.ts`).
- [ ] `od plugin validate` passes for both new scenario plugins.
- [ ] WASM Powered Preview headers (`application/wasm` + `Document-Isolation-Policy`) verified.
- [ ] Ready to open PR on fork and kick off Phase 2 planning (Cargo migration atoms + Rust design system import).
