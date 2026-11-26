# Plan 1B: Official `od-dioxus-export` Scenario Plugin

- **Workstream:** Phase 1 — Agent 1B (Parallel Wave 1)
- **Suggested branch:** `feat/p1-dioxus-export-plugin`
- **Depends on:** None
- **Blocks:** Agent 2 (Integration — roster & marketplace registration)

---

## 1. Objective

Create the bundled first-party downstream export plugin `od-dioxus-export` under `plugins/_official/scenarios/od-dioxus-export/` so users can take any accepted OpenDesign HTML/CSS prototype + `DESIGN.md` and export it into idiomatic **Dioxus 0.6/0.7** Rust code (`#[component]` + `rsx!`, `asset!()`, Tailwind CSS v4 or plain CSS, and optional **`rust-ui` / `dioxus-primitives`** component primitives).

---

## 2. Owned Files (Strict Boundary)

You may **only** create files inside:
- `plugins/_official/scenarios/od-dioxus-export/open-design.json`
- `plugins/_official/scenarios/od-dioxus-export/SKILL.md`
- `plugins/_official/scenarios/od-dioxus-export/README.md`
- `plugins/_official/scenarios/od-dioxus-export/references/dioxus-rsx-mapping.md`

Do **NOT** modify `apps/daemon/tests/plugins-bundled-scenarios-roster.test.ts` or `plugins/registry/official/open-design-marketplace.json` — Agent 2 owns those shared files in Wave 2.

---

## 3. Required Reading Before Editing

1. `plugins/_official/scenarios/od-react-export/open-design.json` and `SKILL.md`
2. `plugins/_official/scenarios/od-nextjs-export/open-design.json` and `SKILL.md`
3. `plugins/_official/scenarios/od-vue-export/open-design.json` and `SKILL.md`
4. `plugins/AGENTS.md`
5. `plugins/spec/AGENT-DEVELOPMENT.md`
6. `docs/schemas/open-design.plugin.v1.json`

---

## 4. Detailed Specification

### A. `open-design.json`

Match the exact v1 plugin schema and conventions of `od-react-export` / `od-vue-export`:
- `"$schema": "https://open-design.ai/schemas/plugin.v1.json"`
- `"specVersion": "1.0.0"`
- `"name": "od-dioxus-export"` *(MUST NOT be a canonical `od-<taskKind>` id)*
- `"title": "Export to Dioxus"`
- `"title_i18n"`: include all 18 locales present in `od-react-export/open-design.json` (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `de`, `fr`, `ru`, `es`, `pt-BR`, `it`, `vi`, `pl`, `id`, `nl`, `ar`, `tr`, `uk`).
- `"version": "0.1.0"`
- `"publishedAt"`: ISO-8601 UTC timestamp
- `"description"`: `"Starter downstream export plugin for turning an accepted OpenDesign artifact into a Dioxus (Rust) RSX component handoff."`
- `"description_i18n"`: all 18 locales matching `od-react-export`.
- `"license": "MIT"`
- `"author"`: `{ "name": "OpenDesign", "url": "https://github.com/nexu-io" }`
- `"homepage"`: `"https://github.com/nexu-io/open-design/tree/main/plugins/_official/scenarios/od-dioxus-export"`
- `"tags"`: `["scenario", "first-party", "export", "downstream", "handoff", "dioxus", "rust", "rust-ui", "rsx"]`
- `"compat": { "agentSkills": [{ "path": "./SKILL.md" }] }`
- `"od"`:
  - `"kind": "scenario"`
  - `"taskKind": "tune-collab"`
  - `"scenario": "downstream-export"`
  - `"mode": "export"`
  - `"pipeline": { "stages": [{ "id": "handoff", "atoms": ["handoff"] }] }`
  - `"capabilities": ["prompt:inject", "fs:read", "fs:write"]` *(minimum necessary)*
  - `"useCase"`:
    - `"query"` (`en` and `zh-CN`) describing export to idiomatic Dioxus `#[component]` + `rsx!` with `DESIGN.md` token fidelity, typed props, reactive signals, and `Cargo.toml` / `Dioxus.toml` integration notes.
    - `"exampleOutputs": []`
  - `"inputs"`:
    1. `componentName` (`string`, optional, label `"Component name"`, placeholder `"LandingHero"`)
    2. `dioxusVersion` (`select`, optional, label `"Dioxus version"`, options: `["0.7", "0.6"]`, default `"0.7"`)
    3. `styling` (`select`, optional, label `"Styling"`, options: `["Tailwind CSS v4", "CSS stylesheet (asset!)", "Inline styles"]`, default `"Tailwind CSS v4"`)
    4. `componentKit` (`select`, optional, label `"Component kit"`, options: `["Plain rsx! (no extra kit)", "rust-ui", "dioxus-primitives"]`, default `"Plain rsx! (no extra kit)"`)
    5. `platform` (`select`, optional, label `"Target platform"`, options: `["Web + Desktop (cross-platform)", "Web (WASM)", "Desktop", "Fullstack"]`, default `"Web + Desktop (cross-platform)"`)

### B. `SKILL.md`

Keep `SKILL.md` portable (works in any Agent Skills compatible coding agent, with zero OD-only marketplace boilerplate):
1. Clear **"Use this plugin when..."** opening.
2. **Workflow** (step-by-step):
   - Inspect the accepted HTML/CSS artifact and active `DESIGN.md` / `tokens.css`.
   - Identify the smallest clean `#[component]` module boundary (avoid dumping an entire page into one 600-line `rsx!` block; split only at clear semantic boundaries).
   - Map `DESIGN.md` tokens into `assets/tokens.css` (or Tailwind v4 `@theme` in `assets/tailwind.css`) loaded via `document::Stylesheet { href: asset!("/assets/...") }`.
   - Translate HTML into valid Dioxus `rsx! { ... }` syntax (snake_case attributes like `r#type`, `r#for`, `class`, `aria_label`, `onclick: move |_| ...`, string interpolation `"{value}"`, loops `for item in items { ... }`, conditionals `if cond { ... }`).
   - Define strongly-typed `#[derive(Props, Clone, PartialEq)]` only where content/state genuinely varies; use `use_signal` / `use_memo` for interactive state (tabs, toggles, modals, form inputs).
   - If `componentKit` is `rust-ui` or `dioxus-primitives`, map interactive primitives (Dialog, Tabs, Select, Button, Input, Tooltip) to those crate/module patterns rather than hand-rolling broken keyboard/ARIA logic.
   - Preserve semantic HTML and accessibility (`button`, `nav`, `main`, `label`, `aria_*`, focus rings, `alt`).
   - When `Cargo.toml` is present in the target workspace, verify compilation (`dx check` or `cargo check`) or provide exact `Cargo.toml`, `Dioxus.toml`, and `assets/` placement notes.
   - Point the agent to `references/dioxus-rsx-mapping.md` for exact syntax traps and `rust-ui` conventions.
3. **Quality Bar** (anti-patterns):
   - Never emit JSX (`className`, `onClick`, `{...props}`, `htmlFor`) inside `rsx!`.
   - Never use `dangerous_inner_html` unless explicitly rendering sanitized user HTML/SVG, and prefer native `rsx!` SVG elements.
   - Never hardcode raw hex colors when `DESIGN.md` / `tokens.css` defines semantic CSS variables.
   - Never invent non-existent `dioxus` or `rust-ui` crate APIs; state assumptions clearly in integration notes.

### C. `references/dioxus-rsx-mapping.md`

Concise, high-signal technical reference loaded by the agent during export:
- HTML/JSX → Dioxus `rsx!` cheat sheet (`className` → `class`, `type` → `r#type`, `for` → `r#for`, `onClick` → `onclick`, `aria-label` → `aria_label`, `data-state` → `"data-state"`, conditional/loop syntax, `key` attribute).
- Dioxus 0.6/0.7 asset & styling integration (`asset!("/assets/main.css")`, `document::Stylesheet`, Tailwind v4 `@import "tailwindcss"; @theme { ... }`).
- Props & state patterns (`#[component]` inline args vs `#[derive(Props, Clone, PartialEq)]`, `EventHandler<T>`, `Signal<T>`, `ReadSignal<T>`).
- `rust-ui` / `dioxus-primitives` mapping table (how OpenDesign tokens map to `--background`, `--foreground`, `--primary`, `--radius`, etc.).
- Cross-platform caveats (WASM vs Desktop webview asset paths, avoiding raw `web_sys` unless gated with `#[cfg(target_arch = "wasm32")]`).

### D. `README.md`

Short human-readable overview: purpose, inputs table, usage via Studio and `od plugin apply od-dioxus-export`, and example output structure.

---

## 5. Verification Commands

Run inside the worktree:

```bash
pnpm guard
pnpm --filter @open-design/plugin-runtime typecheck
# Validate manifest JSON parses and matches schema
node -e "const fs=require('fs'); const m=JSON.parse(fs.readFileSync('plugins/_official/scenarios/od-dioxus-export/open-design.json','utf8')); console.log(m.name, m.od.kind, m.od.taskKind, Object.keys(m.title_i18n).length);"
```

*(Note: `plugins-bundled-scenarios-roster.test.ts` will be updated by Agent 2 in Wave 2; do not modify it here.)*

---

## 6. Handoff Output Required for Agent 2

Include in your completion summary:
- Confirm all 4 files created under `plugins/_official/scenarios/od-dioxus-export/`.
- Paste the exact marketplace metadata snippet (`name`, `title`, `version`, `description`, `tags`, `capabilitiesSummary`, `mode`, `taskKind`) for Agent 2 to insert into `plugins/registry/official/open-design-marketplace.json`.
