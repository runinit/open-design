---
name: od-dioxus-export
description: Use this plugin when the user wants an accepted HTML/CSS prototype exported as a Dioxus Rust component handoff.
license: MIT
---

# Export to Dioxus

Use this plugin when the user wants an accepted prototype handed off to a Dioxus 0.6 or 0.7 app without redesigning it.

## Workflow

1. Read the accepted HTML/CSS, referenced assets, active `DESIGN.md`, and `tokens.css` if present. Inventory responsive layouts, interactive states, and asset dependencies. Ask which artifact to use only if the accepted source is missing or ambiguous.
2. Inspect the destination app's manifests and conventions if available. Honor the requested Dioxus version, styling, kit, and platform; otherwise prefer the existing app's setup. For a new handoff, default to Dioxus 0.7, Tailwind CSS v4, plain RSX, and shared Web + Desktop components. Name the primary component after the input or its role. Extract modules only at clear semantic or reuse boundaries; do not dump an entire page into one large `rsx!` block.
3. Carry over semantic colors, typography, spacing, radii and theme variants into `assets/tokens.css` or a Tailwind v4 `@theme` in `assets/tailwind.css`. Register the plain CSS or compiled Tailwind output once near the app root via `document::Stylesheet { href: asset!("/assets/...") }`. With inline styles, use existing CSS variables and retain a stylesheet for responsive rules, pseudo-classes and focus treatment that inline declarations cannot express.
4. Translate markup and behavior into `#[component]` and `rsx!`. Load [the RSX mapping reference](references/dioxus-rsx-mapping.md) for attributes, keyed loops, props, assets, and kit conventions. Preserve headings, landmarks, links, button and label semantics, accessible names, image alt text, and visible keyboard focus.
5. Use typed inline props for values or callbacks that vary; use a named `#[derive(Props, Clone, PartialEq)]` struct when it clarifies a larger interface. Keep static content static. Use `use_signal` for mutable local state such as inputs, toggles or active tabs, and `use_memo` for derived reactive values when useful. Expose real app data and actions as integration points rather than inventing APIs.
6. If the requested kit is rust-ui or dioxus-primitives, inspect the installed components or the version-matched source before choosing imports and props. Use the kit's accessible dialog, tabs, select and tooltip patterns where available. Prefer native buttons and inputs over inventing missing kit APIs. Preserve keyboard behavior and focus restoration, and record any native fallbacks.
7. Deliver Rust modules, the styles and assets they reference, and handoff notes. In an existing Rust workspace, run `dx check` if the installed CLI supports it or `cargo check` with the target app's actual package, renderer features and target. For Web + Desktop check both configurations separately when tooling permits. Record exactly what passed or could not run. If no compatible app is available, document precise file placement, dependency versions and features in `Cargo.toml`, applicable `Dioxus.toml` settings, the assets and CSS build steps, and the checks the integrator should run. Leave the accepted source intact.

## Studio live preview

Optionally ship a sibling `.artifact.json` (`kind:
"dioxus-component"`, `renderer: "dioxus-component"`, `exports:
["rs", "html", "zip"]`) so the handoff previews in Studio's warm
Dioxus sandbox, which auto-injects Tailwind v4 utilities plus the
active design-system tokens.

## Quality bar

- No JSX `className`, `onClick`, `htmlFor` or `{...props}` in RSX.
- Prefer native RSX markup including SVG; never use `dangerous_inner_html` except for explicitly required, sanitized user HTML or SVG.
- Reuse semantic tokens instead of hardcoding colors already defined in `DESIGN.md` or `tokens.css`.
- Do not invent framework or kit APIs or imply successful compilation without a check. State version, platform, routing and data assumptions.
