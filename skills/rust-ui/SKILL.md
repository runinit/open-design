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

# Rust UI design engineering

Preserve the accepted design's hierarchy, affordances, and interaction states—not its HTML tree. Start with the existing crate and deployment target. If the stack is open, choose by platform, accessibility, input devices, and packaging needs before selecting widgets:

- **DOM/CSS:** Choose Dioxus or Leptos for browser semantics, CSS fidelity, and a web preview. Dioxus Desktop uses a webview; use the Dioxus design skill for its RSX and asset conventions.
- **Compiled declarative:** Choose Slint for a declarative native or embedded UI; translate CSS into its layout primitives, properties, and theme globals.
- **Retained GPU/native:** Choose GPUI, Iced, Freya, or Makepad when native windows or custom renderer behavior matter. Validate target support and accessibility on the intended renderer first.
- **Immediate mode:** Choose egui for tools and inspectors that benefit from frame-driven composition; use stable widget IDs and keep durable state in the app model.
- **Terminal:** Choose Ratatui for keyboard-first, character-cell workflows. Design for narrow terminals, no-color sessions, and terminal-specific input.

## Design-to-crate workflow

1. **Agree on direction in Studio.** Use an HTML/CSS prototype to settle content, hierarchy, responsive behavior, and interaction states. Lock the relevant design decisions into `DESIGN.md` before porting. Inspect existing Rust conventions before creating new layers.
2. **Translate tokens by role.** Map canvas and surface tiers, foreground levels, border, accent and on-accent, focus, and semantic states. Map elevations to the available shadow, contrast, or border treatments. Preserve type roles (display/body/mono), weights, and line rhythm with licensed bundled fonts or documented fallbacks. Convert spacing, radii, and touch targets to toolkit logical units; in a TUI, choose whole-cell spacing and use border weight or separator style instead of exact radii. Carry over motion intent and reduced-motion alternatives, not CSS curves the target cannot render.
3. **Centralize the mapping.** Use shared CSS variables for DOM targets, a typed `theme.rs` palette/spacing model or toolkit theme adapter for native targets, or an exported Slint global for `.slint` components. Expose roles such as primary, quiet, danger, selected, and focused. Style stock egui, Iced, or Slint controls before arranging screens: change the default skin, not the expected behavior. Check all text/background pairs, including selected rows and muted text.
4. **Port structure, then interactions.** Recreate constraints and alignment with the target's primitives. Map default, hover, focus, pressed, disabled, loading, empty, and failure states. Verify actual keyboard traversal, labels, and platform accessibility output; a visible focus ring or a drawn label is not a semantic accessibility tree.
5. **Verify and report by target.** Compare the running crate to the accepted prototype with identical content and window sizes. For an actual WASM web build, preview the generated HTML entry with its JS, WASM, and assets through OpenDesign Powered Preview; a native binary, WASM file by itself, or SSR build requiring a live server isn't a static preview. Verify native and terminal builds locally on their intended targets. Note any compromises (font substitution, unsupported effects, inaccessible custom widgets) rather than silently changing the design.

Read [the ecosystem matrix](references/ecosystem-matrix.md) for target selection, styling, layout, accessibility, and verification.
