# HTML/CSS to Dioxus RSX (0.6 and 0.7)

Use the destination's Dioxus minor version and check its actual renderer features and kit source before exporting.

| HTML / JSX | Dioxus RSX |
| --- | --- |
| `class` / `className` | `class: "hero"` |
| `type` | `r#type: "button"` |
| `for` / `htmlFor` | `r#for: "email"` on the label, `id: "email"` on the input |
| `aria-label` | `aria_label: "Close"` |
| `data-state` | `"data-state": "open"` |
| `onClick` | `onclick: move |_| open.toggle()` for a boolean signal, or a closure that calls the typed callback |
| Text interpolation | `"{value}"` |
| Conditional child | `if open() { p { "Details" } }` |
| Child list | `for item in items.iter() { li { key: "{item.id}", "{item.label}" } }` |

Use stable domain IDs as keys at the list-item root, not positions in reorderable lists. Place attributes before children. Keep native semantic elements wherever possible; preserve relationships such as `aria_describedby` plus the referenced element's ID. Do not copy browser JavaScript inline handlers into RSX.

## Assets and CSS

Use `document::Stylesheet { href: asset!("/assets/main.css") }` near the root and `img { src: asset!("/assets/hero.webp"), alt: "…" }` for a packaged image. The leading slash resolves from the Cargo package root at build time; it is not an origin-root URL to hardcode in deployed markup. Verify the packaged CSS, images and fonts under the site's base path and the Desktop webview protocol.

For Tailwind v4, keep the source CSS separate from the generated stylesheet:

```css
@import "tailwindcss";
@source "../src";
@theme inline {
  --color-surface: var(--background);
  --color-ink: var(--foreground);
}
```

Here the input file is in `assets/` and the source path is relative to it. Define the referenced semantic variables from the accepted design. Use full literal utility class names in Rust source so Tailwind can detect them. Build the v4 input with the destination's Tailwind pipeline and point `asset!` at the generated CSS, not the source containing unprocessed directives. With plain CSS, load tokens before component CSS.

## Props and state

- Use `#[component]` inline arguments for small interfaces. If using an explicit props struct, derive `Props, Clone, PartialEq` and accept the struct as the component's props.
- Use `EventHandler<T>` for a callback with a meaningful payload, e.g. `EventHandler<String>` and `on_change.call(event.value())` from an `oninput` handler.
- Use `let mut open = use_signal(|| false);` for local mutable state, read with `open()` and write with `open.set(value)`. Call hooks unconditionally in component body order.
- Pass `ReadSignal<T>` for a reactive input that the child should only read; use `Signal<T>` only if the child should also write. Prefer ordinary values and typed events for non-reactive data or explicit parent-owned updates. Use `use_memo` for useful derived reactive state, not for static markup.

## Optional component kits

Treat rust-ui as source components when that is how the target app installs them. Follow their checked-in modules, imports and CSS. For dioxus-primitives, pin a version or revision compatible with the destination Dioxus minor, and check its module docs. Do not assume the two kits expose identical APIs.

| Design role | Kit or native mapping | Semantic token mapping (adapt to actual kit variables) |
| --- | --- | --- |
| Surface / text | Dialog or select content | Surface → `--background`; body text → `--foreground` |
| Primary action | Kit button wrapper or native `button` | Action → `--primary`; action text → `--primary-foreground` |
| Active view | Tabs root, list, trigger and content | Selected state → primary or accent tokens; preserve selected semantics |
| Form controls | Select primitive; kit input wrapper or native labelled `input` | Border, field and focus tokens → `--border`, `--input`, `--ring` |
| Help / overlay | Tooltip primitive or visible help text | Overlay surface and text → popover tokens; corner token → `--radius` |

Map variables by semantic role, not by coincidental hex equality, and preserve light/dark overrides. Verify keyboard activation, tab order, arrow-key behavior where applicable, Escape dismissal and focus return against the actual component version. Keep essential names and instructions available without hover.

## Platform integration

Use the host's Web, Desktop or Fullstack features and build commands; shared Web + Desktop code does not require enabling both renderers in the same build. Avoid raw `web_sys` calls in shared components. If a browser-only API is unavoidable, gate it and its dependency to `wasm32` with an appropriate native fallback, and keep browser-only effects out of server rendering. Keep native filesystem and window APIs out of the WASM build. Document feature flags, stylesheet preparation, and exact per-target checks instead of assuming a native Cargo check proves the web bundle.
