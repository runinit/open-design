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

# Dioxus design engineering

Use this skill to build or refine Dioxus Web, Desktop, Mobile, or Fullstack UI; translate an OpenDesign prototype and its `DESIGN.md` into RSX; or integrate and theme a Dioxus component library. For choosing a non-Dioxus stack, use the general Rust UI skill.

1. **Read the project first.** Inspect `Cargo.toml`, the pinned Dioxus and CLI versions, target features, the existing component conventions, and the active `DESIGN.md` and token assets. Identify the primary task, the content hierarchy, and the interactions the prototype must preserve.
2. **Bind one token source.** Keep authored values in `assets/tokens.css` or a Tailwind v4 theme derived from `DESIGN.md`. Alias library tokens rather than copying values into every component. Preserve display/body fonts, spacing rhythm, dense vs. roomy surfaces, and one clear accent. Avoid stock purple-gradient SaaS cards, arbitrary accent tiles, and browser-default forms: theme native controls without removing their semantics or keyboard behavior.
3. **Write semantic RSX.** Use `header`, `nav`, `main`, and named `section` landmarks where appropriate; use buttons for actions, links for navigation, and associated labels for inputs. Use a tested accessible dialog primitive or correctly implement native `dialog` behavior. Break components at repeated patterns and state boundaries, not at every wrapper.
4. **Implement the full state model.** Verify default, hover (when supported), focus-visible, active, and disabled controls. Give data views loading, empty, success, and actionable error states; keep refresh distinct from initial loading. Use `use_signal` for local interaction state and `use_resource` for reactive reads. Preserve focus and user input on failure; announce pending/result changes without repeatedly stealing focus.
5. **Keep the UI portable.** Share layout and styles across browser WASM and Desktop's WRY webview; test the actual webview's CSS and font support. Keep browser-only APIs in web adapters (gate WASM-only calls with `#[cfg(target_arch = "wasm32")]` and the web feature if the crate has other WASM targets), and keep window management in a native adapter. Limit window dragging to a dedicated non-interactive region. On mobile, honor safe-area insets and software keyboards; never require hover or a desktop shortcut to finish a task.
6. **Verify with real content.** Check narrow and wide layouts, zoom, keyboard-only flows, reduced motion, and long or RTL text. Confirm alignment, type hierarchy, control states, and fallbacks in each requested renderer.

## Studio live preview

Optionally ship a sibling `.artifact.json` (`kind:
"dioxus-component"`, `renderer: "dioxus-component"`, `exports:
["rs", "html", "zip"]`) so the component previews in Studio's
warm Dioxus sandbox, which auto-injects Tailwind v4 utilities
plus the active design-system tokens.

## References

- Read [RSX patterns](references/rsx-patterns.md) when authoring components, props, signals, routing, or assets, or preparing a web preview build.
- Read [Rust UI components](references/rust-ui-components.md) when integrating Rust/UI, Dioxus Components, or Dioxus Primitives and mapping their theme to `DESIGN.md`.
