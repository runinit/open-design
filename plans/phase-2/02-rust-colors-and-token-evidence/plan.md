# Plan 2B: Rust Color/Token Extractor (`rust-colors.ts`) & Evidence Collector Integration

- **Workstream:** Phase 2 — Agent 2B (Parallel Wave 1)
- **Suggested branch:** `feat/p2-rust-colors-evidence`
- **Depends on:** Phase 1 merged
- **Blocks:** Agent 2D (Wave 2 Integration)

---

## 1. Objective

Create a first-class Rust UI color/token extractor (`apps/daemon/src/design-systems/rust-colors.ts`, mirroring `swift-colors.ts`) and wire it into both `token-evidence.ts` (used by `design-extract` and design-system imports) and `design-systems/index.ts` (swatch extraction for `DESIGN.md` / Rust theme files).

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `apps/daemon/src/design-systems/rust-colors.ts` *(new module)*
- `apps/daemon/src/design-systems/token-evidence.ts`
- `apps/daemon/src/design-systems/index.ts` *(minimal Form E hook right after `extractSwiftColors` around line 4274)*
- `apps/daemon/tests/rust-colors.test.ts` *(new test file)*

Do **NOT** modify `apps/daemon/src/design-systems/import.ts`, `apps/daemon/src/plugins/atoms/*`, `apps/daemon/src/routes/*`, or `apps/daemon/src/cli.ts`.

---

## 3. Required Reading Before Editing

1. `apps/daemon/src/design-systems/swift-colors.ts` (full file — match its style, bounded regex discipline, and helper design).
2. `apps/daemon/src/design-systems/token-evidence.ts` (full file).
3. `apps/daemon/src/design-systems/index.ts` — lines 20–35 and 4240–4320 (`extractSwiftColors` Form D usage).

---

## 4. Detailed Implementation Steps

### Step 1: Create `apps/daemon/src/design-systems/rust-colors.ts`

Implement pure, ReDoS-safe parsing and color conversion for Rust UI color definitions:

1. Export types:
   ```ts
   export type RustColorFramework = 'gpui' | 'iced' | 'egui' | 'slint';

   export interface RustColorToken {
     name: string;
     hex: string;
     framework: RustColorFramework;
     line: number;
   }
   ```
2. Export pure conversion helpers:
   - `rgbUnitToHex(r: number, g: number, b: number): string` (clamped `0..1` → `#rrggbb`)
   - `rgbBytesToHex(r: number, g: number, b: number): string` (clamped `0..255` → `#rrggbb`)
   - `hslUnitToHex(h: number, s: number, l: number): string` (HSL where `h`, `s`, `l` are `0..1` floats as used by GPUI `hsla(h, s, l, a)` — note GPUI uses **HSL** with hue in `0..1`, NOT SwiftUI's HSB!)
   - `u32HexToRgbHex(hexLiteral: string): string | null` (handles `0xRRGGBB`, `0xRRGGBBAA`, `0x1e_1e_2e` with Rust numeric underscores)
3. Export `extractRustColors(raw: string): RustColorToken[]`:
   - Recognizes optional leading Rust identifier bindings on the same line (bounded modifier count to prevent backtracking):
     - `pub const SURFACE: ... = ...` / `const ACCENT = ...` / `let bg = ...` / struct field `background: ...`
     - Slint property bindings: `in-out property <color> surface: ...;` / `out property <brush> accent: ...;` / `background: #...;`
   - Extracts all of these color constructor forms:
     1. **GPUI:**
        - `rgb(0x1e1e2e)` / `gpui::rgb(0x1e_1e_2e)`
        - `rgba(0x1e1e2eff)` / `gpui::rgba(0x1e1e2e80)` (drops alpha byte for 6-char hex swatch)
        - `hsla(0.62, 0.80, 0.55, 1.0)` / `gpui::hsla(...)` (supports simple fractions like `220.0 / 360.0` too!)
     2. **Iced:**
        - `Color::from_rgb(0.12, 0.14, 0.18)` / `Color::from_rgba(r, g, b, a)` (supports `0xF4 as f32 / 255.0` or float literals)
        - `Color::from_rgb8(30, 30, 46)` / `Color::from_rgba8(30, 30, 46, 1.0)`
        - `color!(0x1e1e2e)` / `iced::color!(0x1e1e2e)`
     3. **egui:**
        - `Color32::from_rgb(30, 30, 46)`
        - `Color32::from_rgba_unmultiplied(30, 30, 46, 255)` / `Color32::from_rgba_premultiplied(30, 30, 46, 255)`
        - `Color32::from_hex("#1e1e2e")`
        - `Color32::from_gray(240)`
     4. **Slint:**
        - `property <color> <name>: #1e1e2e;` / `property <brush> <name>: #1e1e2e;`
        - `Palette` / Slint `Colors::rgb(30, 30, 46)` or `rgb(30, 30, 46)` inside Slint property declarations
   - Records accurate 1-based `line` numbers for every token.
   - Skips non-literal dynamic expressions cleanly (returns nothing rather than guessing).

### Step 2: Wire `extractRustColors` into `apps/daemon/src/design-systems/token-evidence.ts`

1. Import `extractRustColors` from `./rust-colors.js`.
2. In `createDesignTokenEvidenceCollector().scanText({ text, file, language })`:
   - When `language === 'rs' || language === 'slint'`:
     - Call `extractRustColors(text)` and push each token into `colors` using `pushSource`:
       - If token has a `name`, key by `rc:${token.name.toLowerCase()}` with `name: token.name`, `value: token.hex`, `source: `${file}:${token.line}``.
       - Otherwise key by `c:${token.hex.toLowerCase()}` with `value: token.hex`, `source: `${file}:${token.line}``.
   - Also scan Rust/Slint string hex literals (`'#...'` / `"#..."`) when `language === 'rs' || language === 'slint'` (already covered by `HEX_COLOR_RE`, so verify no duplicates).

### Step 3: Wire Form E into `apps/daemon/src/design-systems/index.ts`

1. Import `extractRustColors` from `./rust-colors.js` right next to `extractSwiftColors`.
2. Right after Form D (`extractSwiftColors`, line ~4274), add Form E:
   ```ts
   // Form E: Rust UI color declarations (GPUI rgb/rgba/hsla, Iced Color::from_rgb*,
   // egui Color32::from_rgb*, Slint property <color>), converted to hex.
   for (const token of extractRustColors(raw)) push(token.name, token.hex);
   ```

### Step 4: Write Comprehensive Tests (`apps/daemon/tests/rust-colors.test.ts`)

Cover:
- GPUI: `rgb(0x1e1e2e)`, `rgb(0x1e_1e_2e)`, `rgba(0x533afdff)`, `hsla(0.5, 0.5, 0.5, 1.0)`, `hsla(240.0 / 360.0, 1.0, 0.5, 1.0)` → `#0000ff`.
- Iced: `Color::from_rgb(1.0, 0.0, 0.5)`, `Color::from_rgba(0.0, 1.0, 0.0, 0.8)`, `Color::from_rgb8(83, 58, 253)`, `color!(0x0f172a)`.
- egui: `Color32::from_rgb(15, 23, 42)`, `Color32::from_rgba_unmultiplied(255, 128, 0, 200)`, `Color32::from_hex("#3b82f6")`, `Color32::from_gray(128)`.
- Slint: `export global Palette { out property <color> surface: #0f172a; in-out property <brush> accent: #3b82f6; }`.
- Identifier capture (`pub const BACKGROUND: Rgba = rgb(0x0b0f19);`, struct field `accent: Color32::from_rgb(99, 102, 241),`).
- Non-literal dynamic expressions (`rgb(some_var)`, `Color::from_rgb(r, g, b)`) safely ignored.
- `createDesignTokenEvidenceCollector().scanText({ text, file: 'src/theme.rs', language: 'rs' })` records named Rust color tokens with accurate line numbers.
- Swatch extraction via `design-systems/index.ts` extracts a 4-color swatch row from a Rust-only `DESIGN.md` quoting GPUI / Iced / egui tokens.

---

## 5. Verification Commands

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test -- tests/rust-colors.test.ts
pnpm guard
```
