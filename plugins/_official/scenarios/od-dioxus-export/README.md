# Export to Dioxus

Turn an accepted OpenDesign HTML/CSS prototype and its `DESIGN.md` into Rust components using Dioxus 0.6 or 0.7. The handoff preserves semantic design tokens and UI behavior, with asset and integration notes for the target app.

| Input | Values | Default |
| --- | --- | --- |
| Component name (`componentName`) | Rust component name, e.g. `LandingHero` | Infer from the artifact |
| Dioxus version (`dioxusVersion`) | `0.7`, `0.6` | `0.7` |
| Styling (`styling`) | Tailwind CSS v4, CSS stylesheet (asset!), Inline styles | Tailwind CSS v4 |
| Component kit (`componentKit`) | Plain rsx! (no extra kit), rust-ui, dioxus-primitives | Plain rsx! (no extra kit) |
| Target platform (`platform`) | Web + Desktop (cross-platform), Web (WASM), Desktop, Fullstack | Web + Desktop (cross-platform) |

In Studio, open the project with the accepted artifact, choose **Export to Dioxus** from the plugin gallery, and apply it. Identify the artifact and its design tokens in the export request if the project contains multiple candidates.

With the plugin available in the daemon, prepare the same configuration from the CLI:

```sh
od plugin apply od-dioxus-export --project "$PROJECT_ID" \
  --inputs '{"componentName":"LandingHero","dioxusVersion":"0.7"}' --json
```

Set `PROJECT_ID` to the project ID. `apply` returns the plugin configuration for a run; it does not itself generate the Rust files.

Example handoff for the CSS stylesheet option, relative to the destination crate:

```text
src/components/landing_hero.rs
assets/tokens.css
assets/landing-hero.css
assets/hero.webp
handoff-summary.md
```

The notes explain how to register the module and assets, configure `Cargo.toml` and `Dioxus.toml`, and verify the selected renderer. This plugin provides a code handoff, not a hosted build or native installer.
