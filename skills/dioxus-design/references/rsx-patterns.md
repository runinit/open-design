# RSX patterns for Dioxus 0.6 / 0.7

## Component boundaries

Use `#[component]` for ordinary typed props and derive `Props, Clone, PartialEq` for a named props struct when you need to share or document its shape. Components return `Element`; `children: Element` accepts nested RSX. Use an `EventHandler<T>` to report user intent to the owner of the state, rather than mirroring parent values into a second local signal. Use stable domain IDs as keys for mutable lists so focus and local state follow the item, not its index.

```rust
use dioxus::prelude::*;

#[component]
fn Action(
    disabled: bool,
    on_activate: EventHandler<()>,
    children: Element,
) -> Element {
    rsx! {
        button {
            class: "action",
            r#type: "button",
            disabled,
            onclick: move |_| on_activate.call(()),
            {children}
        }
    }
}
```

Use a typed `Routable` enum and the router's `Link` for navigable destinations; keep durable, shareable filters in the route rather than only in signals. Use buttons only for actions. Test browser back/forward, direct entry, and deep links on the deployed web host; an iframe serving static assets may not rewrite arbitrary paths to your HTML entry.

## Assets and Tailwind

For plain CSS, declare a stylesheet with `document::Stylesheet { href: asset!("/assets/tokens.css") }` in the app shell. Use `asset!("/assets/logo.svg")` for images, and bundle licensed fonts with your stylesheet using relative `@font-face` URLs that resolve in the emitted bundle (or pass an `asset!()` font URL into an inline style definition). Include fallbacks and verify font requests after a production build. Do not use host-absolute URLs for project assets.

With the Dioxus 0.7 CLI's Tailwind integration, place the input at the crate root and load **compiled** CSS from the shell:

```toml
# Dioxus.toml
[application]
tailwind_input = "tailwind.css"
tailwind_output = "assets/tailwind.css"
```

```css
/* tailwind.css at the crate root */
@import "tailwindcss";
@import "./assets/tokens.css";
@source "./src";
```

```rust
rsx! { document::Stylesheet { href: asset!("/assets/tailwind.css") } }
```

Keep input and output distinct. On 0.6 or with a custom pipeline, use the project's pinned Tailwind v4 CLI to generate the same output before running `dx`; do not assume the 0.7 watcher exists. Include any other directories containing RSX in the scan. Use complete literal class names in Rust branches instead of building names from fragments; otherwise the compiler may omit them.

## Reactive UI patterns

- **Optimistic toggle:** Save the confirmed value, commit the visible change in its event handler, then send a mutation. Disable or serialize further changes while pending, or ignore stale completions by request ID. On failure roll back and expose a retry message. Never hold a signal read/write guard across an await.
- **Validation:** Keep editable values and touched/submitted state in signals; derive purely local errors instead of duplicating them. Use associated labels and `aria-describedby` for help/errors; mark invalid fields after interaction or submit. On server rejection preserve values and put focus on the first invalid field or the error summary.
- **Async data:** Use `use_resource` and read dependency signals inside the async work so changing them re-fetches. Render initial `None` as a size-stable skeleton with a status label, `Some(Err(_))` as an actionable error, `Some(Ok(empty))` as a meaningful empty state, and successful content otherwise. For refresh, track pending separately if the resource keeps the previous result; do not assume a refresh resets it to `None`.
- **Keyboard:** Prefer native control behavior. Scope extra shortcuts to the relevant view, avoid firing while typing or composing in text inputs, and prevent default only when handling the key. Show platform-appropriate hints and expose the same action through a control.

## Verify

- `dx serve --platform web` for iteration with real mouse, touch, and keyboard paths.
- `dx check` where supported by the pinned CLI for Dioxus-specific linting; use `cargo check` with the crate's target features and `cargo test` for model logic. Neither substitutes for launching each shipping renderer.
- `dx build --platform web` for OpenDesign Powered Preview. Use the generated public HTML entry and keep its JS/WASM/assets together. Check the browser's requests under the powered path, including asset base paths. A fullstack app that depends on server functions needs a running backend or an explicit preview fixture; a static bundle alone does not verify it.
