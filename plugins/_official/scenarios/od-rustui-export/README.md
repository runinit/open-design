# Export to Rust UI

Convert an accepted OpenDesign HTML/CSS artifact and its design tokens into a Rust UI view, a token layer and integration notes.

| Framework | Handoff |
| --- | --- |
| Leptos | Reactive web component with CSS or Tailwind tokens |
| Slint | Declarative view, palette and Rust state bridge |
| Iced | Views, messages and a custom theme |
| GPUI | Render tree, entity state and styling helpers |
| egui / eframe | Immediate-mode view with custom visuals and fonts |
| Freya | Native Skia view matched to the destination's Freya version |
| Ratatui | Terminal layout, styled widgets and key bindings |

For Dioxus, prefer `od-dioxus-export`. A portable skill session can also accept an explicit Dioxus request; Dioxus is not in this scenario's framework picker.

## Inputs

| Input | Options or default |
| --- | --- |
| `framework` | Leptos (default), Slint, Iced, GPUI, egui, Freya, Ratatui |
| `componentName` | Optional view name, e.g. `DashboardShell` |
| `tokenStrategy` | Native theme module (theme.rs / palette.slint) (default), CSS / Tailwind tokens, or Inline constants |

## CLI

In an OpenDesign runtime with the scenario bundled:

```sh
od plugin apply od-rustui-export --input framework=GPUI
```

`apply` prepares the plugin context; it does not generate code on its own. Use the prepared context in a run against the accepted artifact and its `DESIGN.md`.

See [Framework targets](references/framework-targets.md) for version-specific guidance.
