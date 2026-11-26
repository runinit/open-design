# Dioxus component libraries and theme composition

- [Rust/UI](https://rust-ui.com) is a copy-and-own registry for Dioxus and Tailwind v4, not an installable widget crate. Copy the chosen source, dependencies, and required CSS; check Dioxus version compatibility rather than mixing a 0.7 registry component into 0.6 without a port.
- [Dioxus Components](https://github.com/DioxusLabs/components) provides styled copy-and-own examples built on [Dioxus Primitives](https://docs.rs/dioxus-primitives/). The primitives are unstyled behavior building blocks, not a palette contract. Keep their event handlers, accessibility attributes, and state hooks intact when styling. Inspect the specific copied CSS: styled examples may not use Rust/UI's variable names. Alias the variables required by your version or wire semantic tokens into your primitive wrappers.

## Semantic crosswalk

Use the active design system's values, not the registry demo palette. Adapt its `tokens.css` into a source layer using the names below. The crosswalk uses the OpenDesign roles `--bg`, `--surface`, `--fg`, `--muted`, `--accent`, and so on; `--od-*` denotes their namespaced equivalents to prevent collisions with the registry. In particular, OpenDesign's accent is the brand action color, whereas Rust/UI's accent is often a quiet interaction background; OpenDesign's muted is usually **text**, whereas Rust/UI's muted is a **surface**.

| OpenDesign source role | Rust/UI adapter variable(s) | Tailwind v4 namespace (examples) |
| --- | --- | --- |
| `--bg`, `--fg` | `--background`, `--foreground` | `--color-background`, `--color-foreground` |
| `--surface`, `--fg` | `--card` / `--popover`, their `-foreground` counterparts | `--color-card`, `--color-popover`, `--color-card-foreground`, `--color-popover-foreground` |
| `--accent`, `--accent-on` | `--primary`, `--primary-foreground` | `--color-primary`, `--color-primary-foreground` |
| `--surface`, `--fg` | `--secondary`, `--secondary-foreground` | `--color-secondary`, `--color-secondary-foreground` |
| `--surface`, `--muted` | `--muted`, `--muted-foreground` | `--color-muted`, `--color-muted-foreground` |
| `--surface-warm` (or an approved interaction surface), `--fg` | `--accent`, `--accent-foreground` | `--color-accent`, `--color-accent-foreground` |
| `--danger`, accessible on-danger role | `--destructive`, `--destructive-foreground` where consumed | `--color-destructive`, `--color-destructive-foreground` |
| `--border` | `--border`, `--input` | `--color-border`, `--color-input` |
| Focus role (or `--accent` if contrast passes) | `--ring` | `--color-ring` |
| `--radius-md` plus the authored radius scale | `--radius` and authored per-size overrides | `--radius-md`, `--radius-sm`, `--radius-lg` |
| `--font-body`, `--font-display`, `--font-mono` | Font families in the app shell and wrappers | `--font-sans`, `--font-display`, `--font-mono` |

For example, bind the runtime roles at the same scope as each light/dark theme (including portal content), then use `@theme inline` in the Tailwind input to emit utilities that resolve those scoped roles:

```css
:root, [data-theme] {
  --primary: var(--od-accent);
  --primary-foreground: var(--od-accent-on);
  --accent: var(--od-surface-warm, var(--od-surface));
  --accent-foreground: var(--od-fg);
  --muted: var(--od-surface);
  --muted-foreground: var(--od-muted);
  --radius: var(--od-radius-md);
}

@theme inline {
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-accent: var(--accent);
  --color-accent-foreground: var(--accent-foreground);
  --color-muted: var(--muted);
  --color-muted-foreground: var(--muted-foreground);
  --radius-md: var(--radius);
}
```

Remove or replace competing registry demo theme definitions. Keep `bg-primary text-primary-foreground` for primary actions; map any required hover/pressed shade from the brand's state roles, not an unrelated preset. Add explicitly approved missing tokens and check contrast on every intended surface.

## Composition checklist

| Pattern | Verify before shipping |
| --- | --- |
| Dialog | Accessible name/description; initial focus, modal focus containment, Escape, focus return; safe default for destructive confirmations. |
| Popover | Anchor/disclosure semantics; outside dismissal and Escape; safe viewport placement or scrolling content. Do not trap focus in a nonmodal popover. |
| Tabs | Tablist and linked panels; selected tab and roving focus; arrow keys with orientation-aware behavior; no automatic activation if the panel takes time to load. |
| Select | Prefer a styled native select for ordinary choices; for custom selects, verify option names, arrow keys/typeahead, Escape, selected value, and disabled options. |
| Command palette | Discoverable shortcut and visible trigger; named input, keyboard selection, no-results state; keep focus behavior correct across filtering and close. |
| Form | Visible labels, valid submit semantics, pending state, associated field errors and preserved input on failure. |
| Data table | Headers and sort state; named row actions, loading/empty/error states; keep table semantics unless the interaction truly requires a keyboard-managed grid. |
