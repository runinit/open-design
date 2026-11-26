# Plan 1D: Functional Skills — `skills/dioxus-design/` & `skills/rust-ui/`

- **Workstream:** Phase 1 — Agent 1D (Parallel Wave 1)
- **Suggested branch:** `feat/p1-dioxus-rustui-skills`
- **Depends on:** None
- **Blocks:** Agent 2 (Integration)

---

## 1. Objective

Create two first-class functional skills under `skills/` (surfaced automatically by `GET /api/skills` and Integrations → Skills) that equip any coding agent working in OpenDesign with deep craft rules, architecture patterns, and component conventions for:
1. **`skills/dioxus-design/`** — Designing and building polished Dioxus UIs (`rsx!`, Tailwind v4 + `DESIGN.md` tokens, `rust-ui.com` / `dioxus-components` / `dioxus-primitives`, cross-platform Web/Desktop/Mobile ergonomics, state coverage, and anti-AI-slop rules).
2. **`skills/rust-ui/`** — General Rust UI design-engineering guidance across DOM-based (Dioxus, Leptos), declarative-compiled (Slint), retained GPU (GPUI, Iced, Freya, Makepad), immediate-mode (egui), and terminal (Ratatui) UI stacks.

---

## 2. Owned Files (Strict Boundary)

You may **only** create files inside:
- `skills/dioxus-design/SKILL.md`
- `skills/dioxus-design/references/rsx-patterns.md`
- `skills/dioxus-design/references/rust-ui-components.md`
- `skills/rust-ui/SKILL.md`
- `skills/rust-ui/references/ecosystem-matrix.md`

Do **NOT** modify `apps/daemon/`, `plugins/`, `design-templates/`, or `scripts/`.

---

## 3. Required Reading Before Editing

1. `skills/AGENTS.md` — functional skill contract, frontmatter fields, and relative reference path conventions.
2. `skills/swiftui-design/SKILL.md` and `skills/shadcn-ui/SKILL.md` — examples of existing design-system / UI framework functional skills.
3. `apps/daemon/src/skills.ts` — verify how YAML frontmatter (`name`, `description`, `triggers`, `od.mode`, `od.category`, `od.craft`) is parsed and validated, and ensure our skills pass `listSkills()` and `apps/daemon/tests/skills.test.ts` cleanly!
4. `craft/README.md` and `craft/anti-ai-slop.md` — align with OpenDesign's craft vocabulary.

---

## 4. Detailed Specification

### A. `skills/dioxus-design/`

1. **`skills/dioxus-design/SKILL.md` frontmatter:**
   ```yaml
   ---
   name: dioxus-design
   description: |
     Dioxus UI design engineering skill — maps DESIGN.md tokens into rsx!, Tailwind v4 / asset!() CSS, and rust-ui / dioxus-primitives components with anti-AI-slop discipline, accessibility, and full interactive state coverage.
   triggers:
     - "dioxus design"
     - "dioxus ui"
     - "rsx component"
     - "rust-ui"
     - "dioxus components"
     - "dioxus app"
   od:
     mode: design-system
     category: design-systems
   ---
   ```
   *(Check `apps/daemon/src/skills.ts` to confirm `od.mode: design-system` keeps it in functional skills and does not trigger design-template classification—per `specs/current/skills-and-design-templates.md:43`, `utility` and `design-system` stay in `skills/`.)*

2. **`skills/dioxus-design/SKILL.md` body:**
   - **When to use:** Building or refining Dioxus Web/Desktop/Mobile/Fullstack interfaces, translating an OpenDesign prototype or `DESIGN.md` into Dioxus, or styling with `rust-ui` / `dioxus-components`.
   - **Design-to-Dioxus Principles:**
     - Single source of truth for tokens (`assets/tokens.css` or Tailwind v4 `@theme` bound directly from `DESIGN.md`).
     - Semantic HTML inside `rsx!` (`header`, `nav`, `main`, `section`, `button`, `dialog`, `label`) — no `div`-soup.
     - State completeness: every interactive view must cover default, hover, focus-visible, active, disabled, loading, empty, and error states using Dioxus signals/resources (`use_signal`, `use_resource`).
     - Anti-AI-slop discipline tailored to Rust/Dioxus apps (avoid generic purple-gradient SaaS cards, avoid unstyled native browser form controls, keep type hierarchy deliberate, preserve crisp alignment and spacing rhythm).
     - Cross-platform awareness: keep layout/styles portable across Web (WASM) and Desktop (WRY webview), gate browser-only calls behind `#[cfg(target_arch = "wasm32")]`, handle desktop window drag/safe-area considerations cleanly.
   - **When to load references:**
     - Tell the agent to read `references/rsx-patterns.md` when authoring components, props, signals, routing, or assets.
     - Tell the agent to read `references/rust-ui-components.md` when integrating `rust-ui.com` / `dioxus-components` / `dioxus-primitives` primitives and theming them with `DESIGN.md`.

3. **`skills/dioxus-design/references/rsx-patterns.md`:**
   - Idiomatic Dioxus 0.6/0.7 component anatomy (`#[component]`, `Props`, `Element`, `children: Element`, `EventHandler`).
   - `asset!()` macro for CSS, fonts, images, and Tailwind v4 setup in `Dioxus.toml`.
   - Reactive UI state patterns (optimistic toggles, form validation state, `use_resource` loading/error skeletons, keyboard shortcuts).
   - Testing & previewing locally (`dx serve --platform web`, `dx build --platform web` for OpenDesign Powered Preview, `dx check` / `cargo check`).

4. **`skills/dioxus-design/references/rust-ui-components.md`:**
   - How `rust-ui` (shadcn-style copy-and-own Dioxus components) and `dioxus-primitives` structure theme tokens (`--background`, `--foreground`, `--card`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--border`, `--ring`, `--radius`).
   - Exact crosswalk between OpenDesign `tokens.css` semantic variables and `rust-ui` / Tailwind v4 variables.
   - Composition checklist for Dialogs, Popovers, Tabs, Selects, Command palettes, Forms, and Data Tables.

### B. `skills/rust-ui/`

1. **`skills/rust-ui/SKILL.md` frontmatter:**
   ```yaml
   ---
   name: rust-ui
   description: |
     Rust UI design engineering skill — bridges OpenDesign DESIGN.md systems and prototypes to Rust UI frameworks (Dioxus, Leptos, Slint, Iced, GPUI, egui, Freya, Ratatui) with token translation, layout fidelity, and native ergonomics.
   triggers:
     - "rust ui"
     - "rust gui"
     - "leptos ui"
     - "slint ui"
     - "iced ui"
     - "gpui"
     - "egui design"
     - "ratatui design"
   od:
     mode: design-system
     category: design-systems
   ---
   ```

2. **`skills/rust-ui/SKILL.md` body:**
   - **Framework selection & rendering paradigm awareness:** DOM/CSS (Dioxus Web/Desktop, Leptos), Compiled Declarative (Slint), GPU Retained (GPUI, Iced, Freya, Makepad), Immediate Mode (egui), Terminal (Ratatui).
   - **Token translation protocol:** How to preserve `DESIGN.md` brand identity (palette hierarchy, surface elevation, typography scale, border radius, spacing rhythm, motion discipline) when moving out of CSS into native Rust structs/enums or `.slint` globals.
   - **Anti-default-skin rule:** Native Rust toolkits (especially egui, Iced, Slint) ship recognizable default widgets; always override theme/visuals from `DESIGN.md` before laying out screens.
   - **OpenDesign workflow guidance:** How to prototype visually in Studio first (HTML/CSS), lock tokens & direction, then port or sync into the Rust crate (and preview WASM-capable crates directly in OpenDesign Powered Preview).
   - Direct pointer to `references/ecosystem-matrix.md`.

3. **`skills/rust-ui/references/ecosystem-matrix.md`:**
   - Side-by-side matrix comparing Dioxus, Leptos, Slint, Iced, GPUI, egui, Freya, Makepad, and Ratatui on:
     - Rendering backend & WASM previewability in OpenDesign
     - Styling / token mechanism (`tokens.css`, Tailwind, `theme.rs`, `.slint` globals, `Visuals`)
     - Layout primitives (Flexbox/Grid vs Constraints vs immediate-mode)
     - Typography & custom font bundling
     - Accessibility & keyboard focus patterns
     - Recommended verification command (`dx check`, `cargo check`, `cargo test`, `trunk build`).

---

## 5. Verification Commands

Run inside the worktree:

```bash
pnpm guard
pnpm --filter @open-design/daemon test -- tests/skills.test.ts
```

Also verify via a quick Node check that `listSkills` discovers both `dioxus-design` and `rust-ui` with expected `mode`, `category`, and `triggers`.

---

## 6. Handoff Output Required for Agent 2

Include in your completion summary:
- List of created files under `skills/dioxus-design/` and `skills/rust-ui/`.
- Output confirming `listSkills()` loads both entries with zero frontmatter/parse warnings and `tests/skills.test.ts` passes.
