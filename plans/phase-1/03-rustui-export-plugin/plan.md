# Plan 1C: Official `od-rustui-export` Multi-Framework Rust UI Export Plugin

- **Workstream:** Phase 1 — Agent 1C (Parallel Wave 1)
- **Suggested branch:** `feat/p1-rustui-export-plugin`
- **Depends on:** None
- **Blocks:** Agent 2 (Integration — roster & marketplace registration)

---

## 1. Objective

Create the bundled first-party downstream export plugin `od-rustui-export` under `plugins/_official/scenarios/od-rustui-export/` to translate an accepted OpenDesign HTML/CSS artifact + `DESIGN.md` into idiomatic Rust UI code across major **non-Dioxus Rust UI frameworks** (and Dioxus if chosen via the general entry point):
- **Leptos** (`view!` macro + Tailwind/CSS + reactive signals)
- **Slint** (`.slint` declarative UI + Rust state bridge + `export global Palette`)
- **Iced** (`Element<Message>` Elm architecture + custom `Theme` / `Style`)
- **GPUI** (`Render` trait + Tailwind-inspired `div().flex()...` builder + `rgb`/`hsla` theme)
- **egui / eframe** (immediate-mode `egui::Ui` + custom `egui::Visuals` & `FontDefinitions`)
- **Freya** (Dioxus-based native Skia `rsx!` with Freya layout/theme primitives)
- **Ratatui** (`Widget` / `StatefulWidget` + `Layout` + `Style` / `Color` TUI translation)

---

## 2. Owned Files (Strict Boundary)

You may **only** create files inside:
- `plugins/_official/scenarios/od-rustui-export/open-design.json`
- `plugins/_official/scenarios/od-rustui-export/SKILL.md`
- `plugins/_official/scenarios/od-rustui-export/README.md`
- `plugins/_official/scenarios/od-rustui-export/references/framework-targets.md`

Do **NOT** modify `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts` or `plugins/registry/official/open-design-marketplace.json` — Agent 2 owns those shared files in Wave 2.

---

## 3. Required Reading Before Editing

1. `plugins/_official/scenarios/od-react-export/open-design.json` and `SKILL.md`
2. `plugins/_official/scenarios/od-vue-export/open-design.json` and `SKILL.md`
3. `plugins/AGENTS.md`
4. `plugins/spec/AGENT-DEVELOPMENT.md`
5. `docs/schemas/open-design.plugin.v1.json`

---

## 4. Detailed Specification

### A. `open-design.json`

Follow the exact v1 schema and 18-locale convention of `od-react-export` / `od-vue-export`:
- `"$schema": "https://open-design.ai/schemas/plugin.v1.json"`
- `"specVersion": "1.0.0"`
- `"name": "od-rustui-export"`
- `"title": "Export to Rust UI"`
- `"title_i18n"`: all 18 locales matching `od-react-export`.
- `"version": "0.1.0"`
- `"publishedAt"`: ISO-8601 UTC timestamp
- `"description"`: `"Starter downstream export plugin for turning an accepted OpenDesign artifact into idiomatic Rust UI code (Leptos, Slint, Iced, GPUI, egui, Freya, or Ratatui)."`
- `"description_i18n"`: all 18 locales matching `od-react-export`.
- `"license": "MIT"`
- `"author"`: `{ "name": "OpenDesign", "url": "https://github.com/nexu-io" }`
- `"homepage"`: `"https://github.com/nexu-io/open-design/tree/main/plugins/_official/scenarios/od-rustui-export"`
- `"tags"`: `["scenario", "first-party", "export", "downstream", "handoff", "rust", "rust-ui", "leptos", "slint", "iced", "gpui", "egui", "freya", "ratatui"]`
- `"compat": { "agentSkills": [{ "path": "./SKILL.md" }] }`
- `"od"`:
  - `"kind": "scenario"`
  - `"taskKind": "tune-collab"`
  - `"scenario": "downstream-export"`
  - `"mode": "export"`
  - `"pipeline": { "stages": [{ "id": "handoff", "atoms": ["handoff"] }] }`
  - `"capabilities": ["prompt:inject", "fs:read", "fs:write"]`
  - `"useCase"`:
    - `"query"` (`en` and `zh-CN`) describing translating an accepted OpenDesign artifact + `DESIGN.md` tokens into the selected Rust UI framework with clean theme/token bindings and integration notes.
    - `"exampleOutputs": []`
  - `"inputs"`:
    1. `framework` (`select`, required: false, label `"Rust UI framework"`, options: `["Leptos", "Slint", "Iced", "GPUI", "egui", "Freya", "Ratatui"]`, default `"Leptos"`)
    2. `componentName` (`string`, required: false, label `"Component / View name"`, placeholder `"DashboardShell"`)
    3. `tokenStrategy` (`select`, required: false, label `"Design token strategy"`, options: `["Native theme module (theme.rs / palette.slint)", "CSS / Tailwind tokens", "Inline constants"]`, default `"Native theme module (theme.rs / palette.slint)"`)

### B. `SKILL.md`

Portable Agent Skill instructions:
1. Clear **"Use this plugin when..."** opening (and note that for Dioxus-specific projects with `rsx!` + `rust-ui`, `od-dioxus-export` is even more specialized).
2. **Workflow**:
   - Inspect the accepted OpenDesign HTML/CSS artifact and active `DESIGN.md` / `tokens.css`.
   - Read `references/framework-targets.md` for the chosen `framework`.
   - **Step 1 — Token extraction:** Always emit a dedicated design-token layer first (`theme.rs`, `palette.slint`, or `tokens.css` depending on target) mapping `DESIGN.md` surface, foreground, muted, accent, border, radius, spacing, and typography scales into the framework's native types.
   - **Step 2 — Layout & structural translation:** Translate CSS Flexbox/Grid hierarchy into the target's idiomatic layout model (avoid pixel-hardcoded absolute positions; preserve responsive/constraint behavior).
   - **Step 3 — State & interaction model:** Translate interactive elements (buttons, inputs, tabs, lists, dialogs, hover/focus/disabled states) into the framework's idiomatic state pattern (reactive signals for Leptos/Freya, `Message` enum + `update()` for Iced, `Model`/`Context` for GPUI, immediate-mode `&mut State` for egui, property bindings/callbacks for Slint, `StatefulWidget` + keybindings for Ratatui).
   - **Step 4 — Fidelity & degradation notes:** For non-DOM/TUI targets (e.g., Ratatui or egui), explicitly document purposeful visual adaptations (shadows → subtle borders/surface contrast, webfonts → bundled font loading notes, blur/glassmorphism → solid/tinted fallback).
   - **Step 5 — Integration handoff:** Provide exact file placement, `Cargo.toml` dependencies/features, font/asset loading, and `cargo check` command.
3. **Quality Bar**:
   - Never emit pseudocode or uncompilable placeholder macros.
   - Never ignore `DESIGN.md` tokens in favor of framework default grey/blue themes (especially egui/Iced/Slint defaults).
   - Always preserve keyboard focusability, contrast, and interactive states (hover, active, disabled, loading, empty).

### C. `references/framework-targets.md`

Structured per-framework quick reference (concise, practical, accurate):
1. **Leptos (0.7+):** `#[component]`, `view! { ... }`, `RwSignal`/`Signal`, Tailwind v4 / `stylers`, `class:active=move || ...`.
2. **Slint (1.x):** `export global Tokens { ... }`, `export component ...`, `HorizontalLayout`/`VerticalLayout`/`GridLayout`, `in`/`in-out`/`callback` properties, Rust `slint::include_modules!()` bridge.
3. **Iced (0.13+):** `Message` enum, `view(&self) -> Element<'_, Message>`, `row!`/`column!`/`container`, custom `theme::Palette` & widget `Style` closures.
4. **GPUI (Zed):** `impl Render for ...`, `div().flex().flex_col().bg(rgb(...)).rounded(px(...))`, `Entity<T>`, `cx.listener(...)`, `FocusHandle`.
5. **egui / eframe (0.29+):** Custom `egui::Visuals` + `Stroke`/`Rounding`/`Margin` token struct, `Frame::none().fill(...).inner_margin(...)`, `egui::Layout`, `FontDefinitions` setup.
6. **Freya:** Dioxus `rsx!` with Freya native elements (`rect`, `label`, `paragraph`, `ScrollView`, `direction: "horizontal"`, `spacing`, `corner_radius`, `background`).
7. **Ratatui (0.28+):** `Layout::default().direction(...).constraints(...)`, `Block` + `Borders` + `BorderType::Rounded`, `Style::new().fg(Color::Rgb(...)).bg(...)`, `Paragraph`/`List`/`Table`/`Tabs`, keyboard navigation mapping.

### D. `README.md`

Concise overview, supported frameworks table, inputs, and CLI usage (`od plugin apply od-rustui-export --input framework=GPUI`).

---

## 5. Verification Commands

```bash
pnpm guard
pnpm --filter @open-design/plugin-runtime typecheck
node -e "const fs=require('fs'); const m=JSON.parse(fs.readFileSync('plugins/_official/scenarios/od-rustui-export/open-design.json','utf8')); console.log(m.name, m.od.kind, m.od.taskKind, Object.keys(m.title_i18n).length);"
```

---

## 6. Handoff Output Required for Agent 2

Include in your completion summary:
- Confirm all 4 files created under `plugins/_official/scenarios/od-rustui-export/`.
- Paste the exact marketplace metadata snippet (`name`, `title`, `version`, `description`, `tags`, `capabilitiesSummary`, `mode`, `taskKind`) for Agent 2 to insert into `plugins/registry/official/open-design-marketplace.json`.
