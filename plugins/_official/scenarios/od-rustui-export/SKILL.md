---
name: od-rustui-export
description: Use this plugin when the user wants to turn an accepted OpenDesign HTML/CSS artifact into working Rust UI code with design tokens and integration notes.
license: MIT
---

# Export to Rust UI

Use this plugin when the user wants an accepted OpenDesign artifact handed off to a Rust UI project. For Dioxus projects using `rsx!` and `rust-ui`, prefer `od-dioxus-export`.

## Workflow

Inspect the approved HTML/CSS, active `DESIGN.md`, `tokens.css` if present, and referenced assets. Use the requested framework or the destination project's existing framework; otherwise default to Leptos. Read the matching section of [Framework targets](references/framework-targets.md) and check the destination's Cargo manifest and lockfile. Use the requested component name or derive one from the view's role.

1. **Extract tokens first.** Map surface, foreground, muted, accent, border, radius, spacing and typography roles into target-native types. Keep tokens together in `theme.rs`, `palette.slint` or, for web CSS/Tailwind, `tokens.css`. For inline strategy, use named constants grouped in the view module, not scattered literals. If the renderer cannot consume the requested format, explain why and use equivalent native tokens.
2. **Translate layout.** Map Flexbox/Grid to the target's layout primitives while preserving reading order, spacing and resize behavior. Prefer fill, wrapping, minimum widths and content constraints over fixed coordinates.
3. **Implement behavior.** Translate buttons, inputs, tabs, lists and dialogs using the target's state model: Leptos/Freya signals (Freya 0.3), Slint properties and callbacks, Iced messages and updates, GPUI entities and context, mutable egui state, or Ratatui app state and stateful widgets. Wire keyboard focus and activation, and ensure disabled controls cannot trigger actions.
4. **Document adaptations.** Where unsupported, replace shadows with borders or surface contrast, and blur with solid or tinted surfaces. Explain bundled font loading where supported. Where the terminal controls typography, use spacing, emphasis and contrast instead.
5. **Hand off integration.** Deliver the view, token layer and notes covering exact file locations, `Cargo.toml` dependencies and features, module/build registration, and font/asset loading. Give the exact `cargo check` command for the package, features and target. Run it when the destination and toolchain are available, and report what was not verified.

## Quality bar

- Deliver real target-version code, not pseudocode or placeholder macros.
- Use the artifact's design tokens rather than falling back to stock themes.
- Preserve contrast, visible keyboard focus, and hover, active, disabled, loading and empty states where applicable. Check narrow and wide layouts, and document any states the target cannot represent.
