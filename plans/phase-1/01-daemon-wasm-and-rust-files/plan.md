# Plan 1A: Daemon WASM Serving, Rust File Classification & Static WASM Preview Resolution

- **Workstream:** Phase 1 — Agent 1A (Parallel Wave 1)
- **Suggested branch:** `feat/p1-daemon-wasm-rust`
- **Depends on:** None
- **Blocks:** Agent 2 (Integration)

---

## 1. Objective

Enable OpenDesign's daemon to natively serve and classify Rust UI source files and compiled WebAssembly (WASM) bundles so that:
1. `.rs`, `.toml`, `.slint`, and `.wgsl` files appear as syntax-highlighted `'code'` files in Studio (instead of falling through to `'binary'`).
2. `.wasm` files are served with `Content-Type: application/wasm` (required by browser `WebAssembly.instantiateStreaming()` used by `dx build`, `trunk build`, `wasm-bindgen`, Leptos, egui/eframe, Slint WASM, and Iced WASM).
3. Static Dioxus Web / Trunk WASM build outputs (`dist/index.html` and Dioxus `target/dx/<crate>/release/web/public/index.html` or `web/public/index.html`) can be transparently resolved and served via `/api/projects/:id/powered/*` without broken root-relative asset URLs, mirroring the existing Vite preview resolver.

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `apps/daemon/src/projects.ts`
- `apps/daemon/src/wasm-preview.ts` *(new module)*
- `apps/daemon/src/routes/project/index.ts` *(minimal call-site integration only)*
- `apps/daemon/tests/wasm-preview-mime.test.ts` *(new test file)*
- `apps/daemon/tests/projects-list-files.test.ts`

Do **NOT** modify `plugins/`, `skills/`, `apps/web/`, or `plugins-bundled-scenarios-roster.test.ts`.

---

## 3. Required Reading Before Editing

Read these files in full or at the noted line ranges:
1. `apps/daemon/src/projects.ts` — lines 1605–1650 (`EXT_MIME`, `mimeFor`) and lines 1735–1763 (`kindFor`), plus `isViteDevHtmlEntry` around lines 990–1035 and 1289–1320.
2. `apps/daemon/src/routes/project/index.ts` — lines 6020–6056 (`setPoweredPreviewHeaders`), lines 6630–6675 (`maybeResolveVitePreviewHtml`, `rewriteViteDistAssetUrlsForPreview`), and lines 7280–7347 (`/api/projects/:id/powered/*`).
3. `apps/daemon/src/project-ignored-dirs.ts` — note that `'dist'` and `'target'` are ignored for file listing/watching, while direct reads via `readProjectFile` / `resolveSafeReal` still work unless blocked by `containsIgnoredProjectDirSegment`. **Verify carefully** whether `resolveProjectFilePath` / `readProjectFile` allows reading `dist/*` and `target/dx/*/web/public/*`!
4. `apps/web/src/components/file-viewer-render-mode.ts` — lines 222–262 (`htmlNeedsPoweredPreview`) to verify what HTML patterns trigger Powered Preview automatically.

---

## 4. Detailed Implementation Steps

### Step 1: Fix MIME Types & File Classification in `apps/daemon/src/projects.ts`

1. In `EXT_MIME` (`apps/daemon/src/projects.ts` around line 1609):
   - Add:
     ```ts
     '.wasm': 'application/wasm',
     '.rs': 'text/plain; charset=utf-8',
     '.toml': 'text/plain; charset=utf-8',
     '.slint': 'text/plain; charset=utf-8',
     '.wgsl': 'text/plain; charset=utf-8',
     ```
   - Double-check if `.mjs` / `.js` / `.css` / `.svg` / `.woff2` / `.ttf` are present; add `'.woff2': 'font/woff2'`, `'.woff': 'font/woff'`, `'.ttf': 'font/ttf'` if missing and helpful for WASM web bundles.
2. In `kindFor(name)` (`apps/daemon/src/projects.ts` around line 1755):
   - Extend the `'code'` extension list:
     ```ts
     if ([
       '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
       '.json', '.css', '.scss', '.py',
       '.rs', '.toml', '.slint', '.wgsl',
     ].includes(ext)) {
       return 'code';
     }
     ```
   - Keep `.wasm` returning `'binary'` (it is a binary artifact, not editable text).

### Step 2: Create `apps/daemon/src/wasm-preview.ts`

Create a clean, pure-logic + small-I/O helper module (matching the style of `maybeResolveVitePreviewHtml`) to handle static Trunk & Dioxus web bundle HTML rewriting and entry resolution:

1. **Detect Trunk / Dioxus dev/template HTML entries:**
   - **Trunk source `index.html`:** contains `<link data-trunk ...>` (e.g. `<link data-trunk rel="rust" ...>`). When served raw from repo root, the browser cannot execute `data-trunk` directives; if `<ownerDir>/dist/index.html` exists, resolve and serve `dist/index.html` with root-relative asset URLs rewritten to `dist/...`.
   - **Dioxus built HTML (`index.html` referencing `/wasm/` or `/assets/` or `/./wasm/`):**
     - Note: `dx build --platform web` generates `index.html` referencing `/assets/...` and `/wasm/<crate>_bg.wasm` + `/wasm/<crate>.js` (or relative `./assets/...` depending on `Dioxus.toml` `base_path`).
     - When `index.html` is loaded under `/api/projects/:id/powered/<subdir>/index.html`, any root-relative URL like `href="/assets/..."`, `src="/assets/..."`, `src="/wasm/..."`, or inline JS `import("/wasm/...")` / `fetch("/wasm/...")` / `"/./wasm/..."` will 404 against the daemon origin root unless rewritten to a relative path (`assets/...`, `wasm/...`) or prefixed with the bundle directory (`dist/...`).
   - Write pure, unit-testable functions:
     - `isTrunkSourceHtmlEntry(html: string): boolean`
     - `rewriteWasmBundleAssetUrlsForPreview(html: string, prefix = ''): string`
       - Rewrites `href="/assets/..."`, `src="/assets/..."`, `href="/wasm/..."`, `src="/wasm/..."`, `href="/./assets/..."`, `src="/./wasm/..."`, and module script imports/fetch strings for `/wasm/` and `/assets/` to `${prefix}assets/` and `${prefix}wasm/` (preserving quotes and avoiding rewriting external URLs like `https://...` or `/api/...`).
     - `maybeResolveWasmPreviewHtml(...)`:
       - If `isTrunkSourceHtmlEntry(html)` is true, try reading `<ownerDir>/dist/index.html`; if found, return `rewriteWasmBundleAssetUrlsForPreview(distHtml, 'dist/')`.
       - Otherwise, if HTML looks like a Dioxus/WASM bundle (`\.wasm\b` or `/wasm/` or `data-trunk` artifacts in HTML), apply `rewriteWasmBundleAssetUrlsForPreview(html, '')` so root-relative `/wasm/` and `/assets/` resolve relative to the current `/powered/<dir>/` prefix!
2. **Verify `readProjectFile` / `resolveProjectFilePath` safety for `dist/` subresources:**
   - Check how `/api/projects/:id/powered/dist/app_bg.wasm` behaves right now in `apps/daemon/src/projects.ts` and `apps/daemon/src/routes/project/index.ts`.
   - Ensure `dist/` and `target/dx/*/web/public/` are NOT accidentally blocked from `/powered/*` asset fetches while still staying ignored in `listFiles()` / `chokidar` watchers (so Cargo's multi-GB `target/debug` is never watched or listed!). Document the exact behavior in a comment in `wasm-preview.ts`.
   - Never weaken path-traversal, symlink (`O_NOFOLLOW`), or hidden-segment (`assertVisibleForImportedProject`) guards!

### Step 3: Wire `maybeResolveWasmPreviewHtml` into `apps/daemon/src/routes/project/index.ts`

- In the `/api/projects/:id/powered/*` handler (around line 7321) and `/api/projects/:id/raw/*` handler (if Vite preview transform also runs there — check both!):
  - Chain `maybeResolveWasmPreviewHtml` right after `maybeResolveVitePreviewHtml` for `text/html` responses.
  - Keep the diff in `routes/project/index.ts` under ~20 lines.

### Step 4: Write Comprehensive Tests

1. Update `apps/daemon/tests/projects-list-files.test.ts`:
   - Test that `.rs`, `.toml`, `.slint`, `.wgsl` files are listed with `kind: 'code'`.
   - Test that `.wasm` files are listed with `kind: 'binary'` (or appropriate kind) and `mimeFor('app_bg.wasm') === 'application/wasm'`, `mimeFor('main.rs') === 'text/plain; charset=utf-8'`, `mimeFor('Cargo.toml') === 'text/plain; charset=utf-8'`, `mimeFor('app.slint') === 'text/plain; charset=utf-8'`.
2. Create `apps/daemon/tests/wasm-preview-mime.test.ts`:
   - Unit tests for `isTrunkSourceHtmlEntry` (matches `<link data-trunk rel="rust" />`, ignores ordinary HTML).
   - Unit tests for `rewriteWasmBundleAssetUrlsForPreview`:
     - Rewrites `src="/wasm/app.js"`, `href="/assets/tailwind.css"`, `import("/wasm/app.js")`, `"/./wasm/app_bg.wasm"` cleanly with and without `dist/` prefix.
     - Does NOT rewrite `https://cdn.example.com/assets/foo.css` or `/api/projects/...`.
   - Unit tests for `maybeResolveWasmPreviewHtml` with a temporary project directory containing a Trunk source `index.html` + `dist/index.html` + `dist/app_bg.wasm`, and a Dioxus built `index.html` with `/wasm/` references.
   - HTTP-level test (if daemon test harness makes it easy, mirroring `apps/daemon/tests/http/powered-preview-origin.test.ts` or `apps/daemon/tests/routes/projects.test.ts`) verifying `/api/projects/:id/powered/app_bg.wasm` responds with `Content-Type: application/wasm` and `Document-Isolation-Policy: isolate-and-credentialless`.

---

## 5. Verification Commands

Run inside the worktree before handing off:

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test -- tests/wasm-preview-mime.test.ts tests/projects-list-files.test.ts tests/http/powered-preview-origin.test.ts
pnpm guard
```

---

## 6. Acceptance Criteria

- [ ] `mimeFor('foo.wasm')` returns `'application/wasm'`.
- [ ] `mimeFor` and `kindFor` classify `.rs`, `.toml`, `.slint`, `.wgsl` as text/code.
- [ ] Trunk source `index.html` resolves to `dist/index.html` with rewritten relative URLs when `dist/index.html` exists.
- [ ] Dioxus web `index.html` root-relative `/wasm/` and `/assets/` URLs rewrite cleanly without breaking absolute URLs or `/api/` paths.
- [ ] No security regressions on hidden dotfiles, path traversal, or `target/` directory watching.
- [ ] All unit tests, typecheck, and `pnpm guard` pass.
