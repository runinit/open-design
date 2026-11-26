# Plan 3C: Non-WASM Rust UI Preview Bridges (Ratatui PTY Preview & GPUI/Freya/Desktop Headless Snapshots)

- **Workstream:** Phase 3 — Agent 3C (Parallel Wave 1)
- **Suggested branch:** `feat/p3-non-wasm-preview-bridges`
- **Depends on:** Phase 1 & Phase 2 merged
- **Blocks:** Agent 3D (Wave 2 Integration)

---

## 1. Objective

Close the visual feedback loop for **non-WASM Rust UI frameworks** (Ratatui, GPUI, Freya, Dioxus Desktop, Slint Desktop, Iced Native):
1. **Ratatui live PTY preview:** Allow launching a Ratatui crate inside OpenDesign's existing managed PTY (`apps/daemon/src/terminals.ts` / `/api/projects/:id/terminals`) via a strictly validated preset so `<TerminalViewer>` can render interactive TUI previews without arbitrary shell injection.
2. **GPUI / Freya / Dioxus Desktop snapshot bridge:** Provide an opt-in, controlled headless snapshot capture runner emitting PNG frames + manifest metadata into `<projectDir>/.od/previews/`, plus safe HTTP endpoints to detect Rust preview targets, list snapshots, serve PNG frames, and trigger opt-in captures.

---

## 2. Owned Files (Strict Boundary)

You may **only** create or edit:
- `apps/daemon/src/rust-preview-bridges.ts` *(new module)*
- `apps/daemon/src/routes/rust-preview-bridges.ts` *(new Express route module)*
- `apps/daemon/src/terminals.ts` *(minimal controlled `preset` support)*
- `apps/daemon/src/routes/terminal.ts` *(accept validated `preset` in `POST /api/projects/:id/terminals`)*
- `apps/daemon/tests/rust-preview-bridges.test.ts` *(new unit + HTTP route test file)*

Do **NOT** edit `apps/daemon/src/server.ts`, `apps/daemon/src/cli.ts`, or `apps/daemon/src/routes/project/index.ts` (route mounting belongs to Wave 2 / Agent 3D).

---

## 3. Required Reading Before Editing

1. `apps/daemon/src/terminals.ts` (full file — `CreateTerminalMeta`, `create`, `statusBody`).
2. `apps/daemon/src/routes/terminal.ts` (full file).
3. `apps/daemon/src/plugins/atoms/cargo-manifest.ts` (from Phase 2 — reuse `readCargoManifest` and `detectRustUiFramework`!).

---

## 4. Detailed Implementation Steps

### Step 1: Extend Managed PTY for Ratatui Preview (`apps/daemon/src/terminals.ts` & `apps/daemon/src/routes/terminal.ts`)

1. Define a strict, validated terminal launch preset type in `apps/daemon/src/terminals.ts`:
   ```ts
   export interface RatatuiPreviewPreset {
     kind: 'ratatui-preview';
     bin?: string;
     example?: string;
   }
   ```
   - Export `validateCargoTargetName(value: unknown): string | null`: accepts only `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/` (rejects whitespace, quotes, `;`, `&&`, `--`, path separators, etc.).
   - Export `buildTerminalSpawnCommand(meta: CreateTerminalMeta): { command: string; args: string[]; preset?: RatatuiPreviewPreset }`:
     - If `meta.preset?.kind === 'ratatui-preview'`:
       - Reject if both `bin` and `example` are set, or if either fails `validateCargoTargetName` (throw descriptive error).
       - Build `command: 'cargo'`, `args: ['run', '--quiet', ...(bin ? ['--bin', bin] : []), ...(example ? ['--example', example] : [])]`.
       - Never invoke a shell string! Spawn `pty.spawn('cargo', args, { name: 'xterm-256color', cols, rows, cwd, env })`.
     - Otherwise preserve existing `resolveShell(meta.shell)` + `args: []` behavior unchanged.
   - Include `preset: session.preset ?? null` in `statusBody(session)` (backward-compatible additive field).
2. In `apps/daemon/src/routes/terminal.ts`:
   - In `POST /api/projects/:id/terminals`, inspect optional `body.preset`:
     - If `body.preset !== undefined && body.preset !== null`:
       - Validate `body.preset.kind === 'ratatui-preview'` and validate optional `bin`/`example` via `validateCargoTargetName`; return `400 BAD_REQUEST` on any invalid preset/target name.
       - Pass `preset` into `terminals.create(...)`.

### Step 2: Create `apps/daemon/src/rust-preview-bridges.ts`

1. **Rust Preview Mode Detection (`detectRustPreviewCapabilities(projectDir: string)`):**
   - Uses `readCargoManifest` and `detectRustUiFramework` (from Phase 2's `cargo-manifest.ts`).
   - Classifies the project's primary preview mode:
     - `'wasm-dev-server'` (`dioxus` with web target / `Dioxus.toml`, `leptos`, `Trunk.toml`)
     - `'ratatui-pty'` (`ratatui`)
     - `'native-snapshot'` (`gpui`, `freya`, `iced`, `slint`, `egui`, or desktop `dioxus`)
     - `'none'` (not a Rust UI project)
   - Scans `src/bin/*.rs` and `examples/*.rs` (top-level only, non-recursive) to report runnable `bins: string[]` and `examples: string[]` (each filtered through `validateCargoTargetName`).
   - Lists any existing snapshots in `<projectDir>/.od/previews/`.
2. **Snapshot Store under `<projectDir>/.od/previews/`:**
   - Constants: `PREVIEW_SNAPSHOT_SUBDIR = '.od/previews'`, `MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024`, strict filename regex `/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.png$/`.
   - `listNativeRustSnapshots(projectDir: string): Promise<RustPreviewSnapshotEntry[]>`:
     - Reads `.od/previews/index.json` if present (enriched metadata: `name`, `label`, `framework`, `capturedAt`, `width`, `height`, `sizeBytes`) and reconciles with actual `.png` files in `.od/previews/`.
   - `readNativeRustSnapshot(projectDir: string, filename: string): Promise<{ bytes: Buffer; sizeBytes: number; mtimeMs: number } | null>`:
     - Enforces filename regex + `path.resolve` containment inside `<projectDir>/.od/previews` + `lstat` refusing symlinks + size cap.
3. **Opt-In Controlled Headless Snapshot Runner (`captureNativeRustPreviewSnapshot`):**
   - Explicitly opt-in: requires `options.allowNativeSnapshot === true` (or env `OD_ENABLE_NATIVE_RUST_SNAPSHOT === '1'`); otherwise returns `{ ok: false, code: 'SNAPSHOT_DISABLED', message: '...' }` without spawning anything.
   - Controlled Cargo invocations only (`shell: false`, injectable `spawnFn`, timeout default 120s):
     - Mode `'example'`: `cargo run --quiet --example <exampleName> -- --od-snapshot-out <absOutputPng>` with env `OD_SNAPSHOT_OUT=<absOutputPng>`
     - Mode `'test'`: `cargo test --quiet <testName> -- --exact` with env `OD_SNAPSHOT_OUT=<absOutputPng>`
   - Validates `exampleName` / `testName` (strict identifier regex, allowing `::` module paths for Rust test names like `ui::tests::render_card` with no whitespace or shell chars) and `outputName` (strict `.png` filename regex).
   - After exit code 0, verifies the output PNG exists, is non-empty, starts with the 8-byte PNG magic header (`89 50 4E 47 0D 0A 1A 0A`), updates `.od/previews/index.json` atomically, and returns `{ ok: true, snapshot, durationMs, logs }`.

### Step 3: Create `apps/daemon/src/routes/rust-preview-bridges.ts`

Export `registerRustPreviewBridgeRoutes(app: Express, deps: RegisterRustPreviewBridgeRoutesDeps)`:
- `GET /api/projects/:id/rust-previews/detect` (read auth) → returns `detectRustPreviewCapabilities(projectDir)`.
- `GET /api/projects/:id/rust-previews/snapshots` (read auth) → returns `{ snapshots }`.
- `GET /api/projects/:id/rust-previews/snapshots/:name` (read auth, `allowNavigationQuery: true`) → validates filename, serves PNG with `Content-Type: image/png`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- `POST /api/projects/:id/rust-previews/snapshots/capture` (write auth, `capability: 'writeFiles'`) → validates request body (`mode: 'example' | 'test'`, `target`, `outputName`, `label?`, `allowNativeSnapshot`), calls `captureNativeRustPreviewSnapshot`, returns `200` on success, `400` on invalid input, `403` when opt-in flag disabled.

### Step 4: Write Comprehensive Tests (`apps/daemon/tests/rust-preview-bridges.test.ts`)

Cover:
- `buildTerminalSpawnCommand`:
  - Ratatui preset with no target → `cargo run --quiet`.
  - Ratatui preset with `bin: 'tui-app'` → `cargo run --quiet --bin tui-app`.
  - Ratatui preset with `example: 'demo'` → `cargo run --quiet --example demo`.
  - Rejects shell injection attempts (`bin: 'app; rm -rf /'`, `example: '../evil'`, both `bin` and `example` set).
- `detectRustPreviewCapabilities`:
  - Ratatui project with `src/bin/app.rs` & `examples/demo.rs` → `mode: 'ratatui-pty'`, lists bins & examples.
  - GPUI project → `mode: 'native-snapshot'`.
- `captureNativeRustPreviewSnapshot`:
  - Refuses execution when opt-in is false (`SNAPSHOT_DISABLED`).
  - Runs mocked `spawnFn` that writes a valid PNG header to `OD_SNAPSHOT_OUT`, updates `.od/previews/index.json`, and fails cleanly if process writes non-PNG garbage.
- HTTP route tests for `/detect`, `/snapshots`, `/snapshots/:name` (serving valid PNG and rejecting `../secret.png` with 400/404), and `/snapshots/capture`.

---

## 5. Verification Commands

```bash
pnpm --filter @open-design/daemon typecheck
pnpm --filter @open-design/daemon test -- tests/rust-preview-bridges.test.ts tests/terminals.spawn-helper.test.ts
pnpm guard
```
