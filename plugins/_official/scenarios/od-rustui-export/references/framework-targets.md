# Rust UI framework targets

Match the destination's manifest and lockfile. The API names below are starting points, not standalone code. Keep view state separate from the theme and integrate with the project's existing entry point.

## Leptos (0.7+)

Use `#[component]` and `view!` with semantic HTML. Keep Flexbox/Grid and breakpoints in CSS. Expose custom properties in `tokens.css` and bind them to Tailwind v4 `@theme` when already configured; reuse `stylers` only if the project supports it. For a native module, bind values from `theme.rs` to CSS variables. Use `RwSignal` or read-only `Signal` for state and `class:active=move || selected.get()` for a reactive class. Match the app's CSR or SSR/hydration features.

## Slint (1.x)

Define `export global Tokens` in `palette.slint` and import it into an `export component` view. Use `HorizontalLayout`, `VerticalLayout` and `GridLayout` with stretch and minimum constraints. Use `in property` for input data, `in-out property` for editable values and `callback` for commands forwarded to Rust. Compile the root UI via `slint-build` in `build.rs`, then load the generated code with `slint::include_modules!()`. Align the Slint crate versions.

## Iced (0.13+)

Use a `Message` enum, an update function and `view(&self) -> Element<'_, Message>` or an equivalent application view. Use `row!`, `column!` and `container` with fill lengths and padding. Base `Theme::custom` on a `theme::Palette`; express borders, radii and interaction colors via widget style closures, using widget status where supported.

## GPUI (Zed)

Implement `Render` using the pinned release's window and `Context<Self>` signature. Compose with builders such as `div().flex().flex_col().bg(rgb(...)).rounded(px(...))`; use native layout constraints instead of literal browser CSS. Centralize semantic colors as `rgb`/`hsla` values. Use `Entity<T>` and `cx.listener(...)` for state and events. Track a `FocusHandle`, bind keyboard actions and request a redraw when state changes. Record the crate version or git revision.

## egui / eframe (0.29+)

Draw from `&mut State` in immediate mode, using `egui::Layout` and available width. Set custom `egui::Visuals`, including interactive widget states. Group `Stroke`, radii and `Margin` tokens and register fonts via `FontDefinitions` and `Context::set_fonts`. For 0.29 use `Rounding` and `Frame::none().fill(...).inner_margin(...)`; later releases use `CornerRadius` and `Frame::new()`. Check types and units against the target release.

## Freya

For 0.3, use Dioxus-style `rsx!` with native `rect`, `label`, `paragraph` and `ScrollView`. Group children with `direction: "horizontal"`, sizing constraints and `spacing`. Map surfaces and radii to `background` and `corner_radius`, and use signals for state. Freya 0.4 uses typed builders and `use_state` instead; do not mix those APIs with 0.3 RSX. Neither version renders browser CSS.

## Ratatui (0.28+)

Use `Layout::default().direction(...).constraints(...)` with constraints measured in terminal cells. Use `Block`, `Borders`, `BorderType::Rounded` and `Style::new().fg(Color::Rgb(...)).bg(...)`; document a limited-color fallback. Use `Paragraph`, `List`, `Table` and `Tabs` as appropriate. Store list/table selection in app state and render it via `StatefulWidget`. Map Tab/Shift+Tab, arrows, Enter and Escape to focus movement, navigation, activation and dismissal where applicable. Show key hints and visible focus. Font and cell sizes are terminal constraints.

## Dioxus (explicit request in a portable skill session)

Prefer `od-dioxus-export` when available. Otherwise match the project's Dioxus version and renderer, use `rsx!` components and signals, and reuse its `rust-ui` components and token integration. Do not assume browser CSS support on a non-web renderer.
