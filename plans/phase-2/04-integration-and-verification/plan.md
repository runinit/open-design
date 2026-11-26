# Plan 2D: Phase 2 Integration, Rust Color Wiring & Full Verification

- **Workstream:** Phase 2 — Agent 2D (Wave 2 Integration)
- **Branch:** `feat/phase-2-rust-migration-ds` (all Wave 1 branches 2A, 2B, 2C already merged)
- **Depends on:** Agents 2A, 2B, 2C

---

## 1. Objective

Complete Phase 2 by:
1. Wiring Agent 2B's `extractRustColors` into Agent 2C's `apps/daemon/src/design-systems/import.ts` so importing a native Rust UI repository (GPUI / Iced / egui / Slint) with no `.css` files still extracts color tokens into `tokens.css` and `DESIGN.md`.
2. Adding an end-to-end integration test (`apps/daemon/tests/phase2-rust-integration.test.ts`) exercising the full Cargo migration pipeline + Rust design-system imports together.
3. Running the full Phase 2 verification gate and confirming zero regressions against Phase 1.

---

## 2. Owned Files

- `apps/daemon/src/design-systems/import.ts` *(wire `extractRustColors` into `scanProject`)*
- `apps/daemon/tests/phase2-rust-integration.test.ts` *(new integration test)*
- *(Any minimal merge-conflict or type fixups surfaced by integrating 2A–2C)*

---

## 3. Detailed Implementation Steps

### Step 1: Wire `extractRustColors` into `apps/daemon/src/design-systems/import.ts`

1. Import `extractRustColors` from `./rust-colors.js`.
2. In `scanProject(sourceRoot)`:
   - Scan `.rs` and `.slint` files (capped at e.g. 80 files, matching `styleFiles`) with `extractRustColors`.
   - Convert extracted tokens into synthetic `CssVariable` entries (e.g. `--rust-${slug(token.name)}` when named, or `--rust-color-${index}` when anonymous, deduplicated, preserving `source: file.relPath` and `line: token.line`) and append them after any real CSS custom properties (respecting the existing cap so CSS variables remain primary when both exist).
   - Verify `buildDesignTokenContract` turns these into a valid `tokens.css` + `design-tokens.json` + `tailwind-v4.css` even when a GPUI/Iced/egui/Slint repo has zero `.css` files!

### Step 2: Add `apps/daemon/tests/phase2-rust-integration.test.ts`

Write a focused, deterministic integration suite verifying the cross-workstream contracts:
1. **Dioxus + Tailwind repo full atom pipeline:**
   - Fixture repo with `Cargo.toml` (`dioxus`, `dioxus-router`), `Dioxus.toml`, `assets/main.css` (`--primary: #3b82f6;`), `src/main.rs`, `src/theme.rs`, `src/views/dashboard.rs`, `src/components/metric_card.rs`, and a decoy `target/debug/huge.rs`.
   - Run `runCodeImport` → `runDesignExtract` → `runRewritePlan` → `runBuildTest` (mocked `spawnFn` + `hasBinaryFn`).
   - Assert: `target/` skipped, `framework: 'dioxus'`, `packageManager: 'cargo'`, `routes.kind: 'dioxus-router'`, tokens extracted from both `assets/main.css` and `src/theme.rs`, ownership tiers match Rust conventions, `dx check` + `cargo test` selected when `dx` present.
2. **GPUI native Rust repo (no CSS) → `design-extract` + `importLocalDesignSystemProject`:**
   - Fixture repo with `Cargo.toml` (`gpui`), `src/theme.rs` (`pub const BACKGROUND: Rgba = rgb(0x0f172a); pub const ACCENT: Hsla = hsla(0.60, 0.85, 0.58, 1.0);`), `src/components/button.rs`.
   - Assert `runDesignExtract` finds GPUI colors in `code/tokens.json`.
   - Assert `importLocalDesignSystemProject` produces a complete, valid OpenDesign design system with extracted GPUI color tokens in `tokens.css` and `DESIGN.md`.
3. **`rust-ui` kit import:**
   - Verify `importRustUiDesignSystemProject` (mocked fetch) generates a valid OpenDesign design system with `source.type === 'rust-ui'` and component signals for `.rs` components.

---

## 4. Phase 2 Completion Gate (Run All Commands)

```bash
pnpm guard
pnpm typecheck
pnpm --filter @open-design/daemon test -- \
  tests/plugins-code-import.test.ts \
  tests/plugins-cargo-migration.test.ts \
  tests/rust-colors.test.ts \
  tests/rustui-import.test.ts \
  tests/phase2-rust-integration.test.ts \
  tests/wasm-preview-mime.test.ts \
  tests/projects-list-files.test.ts
```

---

## 5. Acceptance Criteria

- [ ] All 3 Wave 1 branches merged cleanly with zero unresolved conflicts.
- [ ] Local import of a CSS-less GPUI/Iced/egui/Slint repo produces populated `tokens.css` and `DESIGN.md`.
- [ ] `pnpm guard` exits 0.
- [ ] `pnpm typecheck` exits 0.
- [ ] All 7 targeted Vitest suites pass with zero failures.
