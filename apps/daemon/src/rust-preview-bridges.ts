import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
// Type-only bridge until packages/contracts/src/index.ts re-exports
// ./api/rust-previews.js (Wave 2 R4); erased at runtime, so no cross-package
// runtime coupling. R4 should switch this to '@open-design/contracts'.
// NOTE: points at built declarations because tsconfig rootDir forbids
// importing contracts sources directly into the daemon program.
import type {
  RustPreviewCapabilities,
  RustPreviewMode,
  RustPreviewSnapshotCaptureRequest,
  RustPreviewSnapshotCaptureResponse,
  RustPreviewSnapshotEntry,
  RustPreviewSnapshotFailure,
} from '../../../packages/contracts/dist/api/rust-previews.js';
import {
  detectRustUiFramework,
  readCargoManifest,
  type RustUiFramework,
} from './plugins/atoms/cargo-manifest.js';
import { validateCargoTargetName } from './terminals.js';

export const PREVIEW_SNAPSHOT_SUBDIR = '.od/previews';
export const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
const PNG_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.png$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_PREFIX_BYTES = 24;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_LOG_LENGTH = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const TEST_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/;

export type { RustPreviewMode, RustPreviewSnapshotEntry };

export type { RustPreviewCapabilities };

export function validateNativeRustSnapshotFilename(value: unknown): value is string {
  return typeof value === 'string' && PNG_FILENAME.test(value);
}

function validLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
}

interface CheckedFile {
  bytes: Buffer;
  stat: Stats;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Open a bounded regular file without following links; only consume bytes from the checked fd. */
async function readCheckedFile(
  directory: string,
  name: string,
  maxBytes: number,
  prefixBytes?: number,
): Promise<CheckedFile | null> {
  const filePath = path.resolve(directory, name);
  if (path.dirname(filePath) !== directory) return null;
  if (await fs.realpath(directory).catch(() => null) !== directory) return null;
  const seen = await fs.lstat(filePath).catch(() => null);
  if (!seen?.isFile() || seen.size > maxBytes) return null;
  // NONBLOCK avoids hanging if a concurrent writer exchanges the file for a FIFO.
  const file = await fs.open(filePath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !sameFile(seen, stat) || stat.size > maxBytes ||
        await fs.realpath(directory).catch(() => null) !== directory) return null;
    const bytes = Buffer.allocUnsafe(Math.min(stat.size, prefixBytes ?? stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    return { bytes, stat };
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

async function previewDirectory(projectDir: string, create = false): Promise<string | null> {
  const root = await fs.realpath(projectDir).catch(() => null);
  if (!root) return null;
  let directory = root;
  // Check both components: a regular PNG is unsafe under a symlinked parent.
  for (const part of PREVIEW_SNAPSHOT_SUBDIR.split('/')) {
    directory = path.join(directory, part);
    if (create) await fs.mkdir(directory, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    if (!(await fs.lstat(directory).catch(() => null))?.isDirectory() ||
        await fs.realpath(directory).catch(() => null) !== directory) return null;
  }
  return directory;
}

async function readPng(directory: string, name: string, prefixOnly = false): Promise<CheckedFile | null> {
  if (!validateNativeRustSnapshotFilename(name)) return null;
  const file = await readCheckedFile(directory, name, MAX_SNAPSHOT_BYTES, prefixOnly ? PNG_PREFIX_BYTES : undefined);
  return file?.bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) ? file : null;
}

export async function readNativeRustSnapshot(
  projectDir: string,
  filename: string,
): Promise<{ bytes: Buffer; sizeBytes: number; mtimeMs: number } | null> {
  if (!validateNativeRustSnapshotFilename(filename)) return null;
  const directory = await previewDirectory(projectDir);
  const png = directory && await readPng(directory, filename);
  return png ? { bytes: png.bytes, sizeBytes: png.bytes.length, mtimeMs: png.stat.mtimeMs } : null;
}

const FRAMEWORKS = ['dioxus', 'leptos', 'slint', 'iced', 'gpui', 'egui', 'freya', 'makepad', 'ratatui'] as const;
const NATIVE_FRAMEWORKS = new Set<RustUiFramework>(['dioxus', 'slint', 'iced', 'gpui', 'egui', 'freya']);

function isFramework(value: unknown): value is RustUiFramework {
  return FRAMEWORKS.some((framework) => value === framework);
}

type SnapshotMetadata = Omit<RustPreviewSnapshotEntry, 'sizeBytes'> & { sizeBytes?: number };

function validDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff;
}

async function readIndex(directory: string): Promise<Map<string, SnapshotMetadata>> {
  const index = new Map<string, SnapshotMetadata>();
  const file = await readCheckedFile(directory, 'index.json', MAX_METADATA_BYTES);
  if (!file) return index;
  try {
    const data = JSON.parse(file.bytes.toString('utf8'));
    if (!Array.isArray(data?.snapshots)) return index;
    for (const row of data.snapshots) {
      if (!validateNativeRustSnapshotFilename(row?.name) ||
          typeof row.capturedAt !== 'string' || !Number.isFinite(Date.parse(row.capturedAt))) continue;
      index.set(row.name, {
        name: row.name,
        framework: isFramework(row.framework) ? row.framework : null,
        capturedAt: row.capturedAt,
        ...(validLabel(row.label) ? { label: row.label } : {}),
        ...(validDimension(row.width) && validDimension(row.height) ? { width: row.width, height: row.height } : {}),
        ...(validDimension(row.sizeBytes) && row.sizeBytes <= MAX_SNAPSHOT_BYTES ? { sizeBytes: row.sizeBytes } : {}),
      });
    }
  } catch { /* An absent, stale or malformed index must not hide real PNGs. */ }
  return index;
}

function snapshotEntry(metadata: SnapshotMetadata, png: CheckedFile): RustPreviewSnapshotEntry {
  // PNG dimensions, when present, are in the first chunk (IHDR).
  const { bytes, stat } = png;
  const entry = { ...metadata, sizeBytes: stat.size };
  if (bytes.length >= PNG_PREFIX_BYTES && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (validDimension(width) && validDimension(height)) return { ...entry, width, height };
  }
  return entry;
}

export async function listNativeRustSnapshots(projectDir: string): Promise<RustPreviewSnapshotEntry[]> {
  const directory = await previewDirectory(projectDir);
  if (!directory) return [];
  const index = await readIndex(directory);
  const files = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const snapshots: RustPreviewSnapshotEntry[] = [];
  for (const file of files) {
    if (!file.isFile()) continue;
    const png = await readPng(directory, file.name, true);
    if (!png) continue;
    snapshots.push(snapshotEntry(index.get(file.name) ?? {
      name: file.name,
      framework: null,
      capturedAt: png.stat.mtime.toISOString(),
    }, png));
  }
  return snapshots.sort((a, b) => a.name.localeCompare(b.name));
}

async function scanCargoTargets(root: string, subdir: string): Promise<string[]> {
  const directory = path.join(root, subdir);
  if (await fs.realpath(directory).catch(() => null) !== directory) return [];
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.flatMap((entry) => {
    const name = entry.isFile() && entry.name.endsWith('.rs') && validateCargoTargetName(entry.name.slice(0, -3));
    return name ? [name] : [];
  }).sort();
}

async function detectPreviewMode(projectDir: string, cargo: Awaited<ReturnType<typeof readCargoManifest>>): Promise<{
  mode: RustPreviewMode;
  framework: RustUiFramework | null;
}> {
  const framework = detectRustUiFramework(cargo) ?? null;
  if (!cargo) return { mode: 'none', framework };
  if (framework === 'ratatui') return { mode: 'ratatui-pty', framework };
  if (framework === 'leptos' || (await fs.lstat(path.join(projectDir, 'Trunk.toml')).catch(() => null))?.isFile()) {
    return { mode: 'wasm-dev-server', framework };
  }
  if (framework === 'dioxus' || !framework) {
    const config = await readCheckedFile(projectDir, 'Dioxus.toml', MAX_METADATA_BYTES);
    if (framework === 'dioxus' || config) {
      const platform = /^\s*default_platform\s*=\s*["'](web|desktop)["']/m.exec(config?.bytes.toString('utf8') ?? '')?.[1];
      const deps = [cargo.dependencies, cargo.devDependencies, cargo.workspaceDependencies];
      const has = (name: string) => deps.some((table) => table && Object.hasOwn(table, name));
      const manifest = await readCheckedFile(projectDir, 'Cargo.toml', MAX_METADATA_BYTES);
      const source = (manifest?.bytes.toString('utf8') ?? '').replace(/#[^\r\n]*/g, '');
      // The shared summary tracks dependency names, not features. Use limited
      // feature hints here, including a Dioxus dependency's inline feature list.
      const web = has('dioxus-web') || /["']dioxus\/web["']/.test(source) ||
        /^\s*dioxus\s*=\s*\{[^}]*\bfeatures\s*=\s*\[[^\]]*["']web["']/m.test(source);
      const desktop = has('dioxus-desktop') || /["']dioxus\/desktop["']/.test(source) ||
        /^\s*dioxus\s*=\s*\{[^}]*\bfeatures\s*=\s*\[[^\]]*["']desktop["']/m.test(source);
      const isWeb = platform ? platform === 'web' : web || Boolean(config && !desktop);
      return { mode: isWeb ? 'wasm-dev-server' : 'native-snapshot', framework: 'dioxus' };
    }
  }
  return { mode: framework && NATIVE_FRAMEWORKS.has(framework) ? 'native-snapshot' : 'none', framework };
}

export async function detectRustPreviewCapabilities(projectDir: string): Promise<RustPreviewCapabilities> {
  const root = await fs.realpath(projectDir).catch(() => path.resolve(projectDir));
  const [detection, bins, examples, snapshots] = await Promise.all([
    readCargoManifest(root).then((cargo) => detectPreviewMode(root, cargo)),
    scanCargoTargets(root, 'src/bin'),
    scanCargoTargets(root, 'examples'),
    listNativeRustSnapshots(root),
  ]);
  return { ...detection, bins, examples, snapshots };
}

export interface NativeRustSnapshotRequest extends RustPreviewSnapshotCaptureRequest {
  /**
   * Per-request confirmation. This is never sufficient on its own: capture
   * additionally requires daemon-side opt-in (see
   * {@link CaptureNativeRustSnapshotOptions.daemonAllowNativeSnapshot}).
   */
  allowNativeSnapshot?: boolean;
}

export interface CaptureNativeRustSnapshotOptions extends NativeRustSnapshotRequest {
  spawnFn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Daemon-side opt-in for native snapshot capture. The request body's
   * `allowNativeSnapshot` flag may confirm a capture but can never enable
   * one without this flag or `OD_ENABLE_NATIVE_RUST_SNAPSHOT=1`.
   */
  daemonAllowNativeSnapshot?: boolean;
}

type SnapshotFailure = RustPreviewSnapshotFailure;

export type CaptureNativeRustSnapshotResult = RustPreviewSnapshotCaptureResponse;

export function validateNativeRustSnapshotRequest(input: unknown): NativeRustSnapshotRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Snapshot request body is required');
  const { mode, target, outputName, label, allowNativeSnapshot } = input as Record<string, unknown>;
  if (mode !== 'example' && mode !== 'test') throw new Error('mode must be example or test');
  if (typeof target !== 'string' || (mode === 'example'
    ? !validateCargoTargetName(target)
    : target.length > 256 || !TEST_NAME.test(target))) throw new Error('Invalid Cargo snapshot target name');
  if (!validateNativeRustSnapshotFilename(outputName)) throw new Error('Invalid snapshot PNG filename');
  if (label !== undefined && !validLabel(label)) throw new Error('Invalid snapshot label');
  if (allowNativeSnapshot !== undefined && typeof allowNativeSnapshot !== 'boolean') {
    throw new Error('allowNativeSnapshot must be a boolean');
  }
  return {
    mode, target, outputName,
    ...(label === undefined ? {} : { label }),
    ...(allowNativeSnapshot === undefined ? {} : { allowNativeSnapshot }),
  };
}

type CargoResult = { code: SnapshotFailure; message: string; logs: string } | { logs: string };

/**
 * Scrubbed allowlisted environment for snapshot `cargo` children. Native
 * snapshot targets are compiled Rust code that can read its process
 * environment (including `env!` at compile time), so only toolchain and
 * OS-session variables cross the boundary: never daemon auth tokens
 * (`OD_API_TOKEN`) or LLM provider keys.
 */
export function buildNativeSnapshotEnv(output: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { OD_SNAPSHOT_OUT: output };
  for (const key of [
    'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SystemDrive',
    'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN',
    'TMP', 'TEMP', 'TMPDIR',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
    'LANG', 'LC_ALL',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function runSnapshotCargo(
  cwd: string,
  output: string,
  request: NativeRustSnapshotRequest,
  { spawnFn = spawn, timeoutMs = DEFAULT_TIMEOUT_MS, signal }: CaptureNativeRustSnapshotOptions,
): Promise<CargoResult> {
  return new Promise((resolve) => {
    let logs = '';
    const fail = (code: SnapshotFailure, message: string) => ({ code, message, logs });
    if (signal?.aborted) return resolve(fail('SNAPSHOT_FAILED', 'Snapshot capture was cancelled'));
    const args = request.mode === 'example'
      ? ['run', '--quiet', '--example', request.target, '--', '--od-snapshot-out', output]
      : ['test', '--quiet', request.target, '--', '--exact'];
    const detached = process.platform !== 'win32';
    const child = spawnFn('cargo', args, {
      cwd,
      shell: false,
      detached,
      windowsHide: true,
      env: buildNativeSnapshotEnv(output),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const append = (chunk: string) => { logs = (logs + chunk).slice(-MAX_LOG_LENGTH); };
    child.stdout?.setEncoding('utf8').on('data', append);
    child.stderr?.setEncoding('utf8').on('data', append);

    function finish(result: CargoResult) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(result);
    }
    function stop(result: CargoResult) {
      // Cargo may have started rustc or a native renderer; kill the whole
      // launch group where the OS supports it, not only the Cargo parent.
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* The process may already have exited. */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(result);
    }
    function abort() { stop(fail('SNAPSHOT_FAILED', 'Snapshot capture was cancelled')); }
    const timer = setTimeout(() => stop(fail('SNAPSHOT_TIMEOUT', 'Cargo snapshot timed out')), timeoutMs);
    child.once('error', (err) => finish(fail('SNAPSHOT_FAILED', err.message)));
    child.once('close', (code, exitSignal) => finish(code === 0 ? { logs } :
      fail('SNAPSHOT_FAILED', `Cargo snapshot exited with ${exitSignal ?? `code ${code}`}`)));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const publications = new Map<string, Promise<void>>();

async function publishSnapshot(
  directory: string,
  staging: string,
  snapshot: RustPreviewSnapshotEntry,
  png: Buffer,
): Promise<void> {
  // Serialize only publication so concurrent captures do not lose index rows.
  const previous = publications.get(directory) ?? Promise.resolve();
  const published = previous.catch(() => {}).then(async () => {
    if (await fs.realpath(staging) !== staging) throw new Error('Snapshot staging directory changed');
    const index = await readIndex(directory);
    const files = new Set((await fs.readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => entry.name));
    const snapshots = [...index.values()].filter((entry) => entry.name !== snapshot.name && files.has(entry.name));
    const json = JSON.stringify({ snapshots: [...snapshots, snapshot] }, null, 2) + '\n';
    if (Buffer.byteLength(json) > MAX_METADATA_BYTES) throw new Error('Snapshot index exceeds size limit');
    const pendingPng = path.join(staging, '.verified');
    const pendingIndex = path.join(staging, 'index.json');
    const pngDestination = path.join(directory, snapshot.name);
    const indexDestination = path.join(directory, 'index.json');
    for (const destination of [pngDestination, indexDestination]) {
      const existing = await fs.lstat(destination).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if (existing && !existing.isFile()) throw new Error('Snapshot destination is not a regular file');
    }
    await fs.writeFile(pendingPng, png, { flag: 'wx', mode: 0o600 });
    await fs.writeFile(pendingIndex, json, { flag: 'wx', mode: 0o600 });
    if (await fs.realpath(staging) !== staging) throw new Error('Snapshot staging directory changed');
    await fs.rename(pendingPng, pngDestination);
    await fs.rename(pendingIndex, indexDestination);
  });
  publications.set(directory, published);
  try {
    await published;
  } finally {
    if (publications.get(directory) === published) publications.delete(directory);
  }
}

/** This is native project code execution, not a sandbox. Only opt in for trusted crates. */
export async function captureNativeRustPreviewSnapshot(
  projectDir: string,
  options: CaptureNativeRustSnapshotOptions,
): Promise<CaptureNativeRustSnapshotResult> {
  let request: NativeRustSnapshotRequest;
  try {
    request = validateNativeRustSnapshotRequest(options);
  } catch (err) {
    return { ok: false, code: 'BAD_REQUEST', message: String((err as Error).message) };
  }
  // P1-1: the request body's allowNativeSnapshot flag is only a per-request
  // confirmation. It can never enable capture on its own; daemon-side opt-in
  // (deployment config or OD_ENABLE_NATIVE_RUST_SNAPSHOT=1) is required.
  const daemonOptIn = options.daemonAllowNativeSnapshot === true
    || process.env.OD_ENABLE_NATIVE_RUST_SNAPSHOT === '1';
  if (!daemonOptIn || request.allowNativeSnapshot !== true) {
    return { ok: false, code: 'SNAPSHOT_DISABLED', message: 'Native snapshot capture requires explicit daemon-side opt-in and runs trusted Rust code' };
  }

  const started = Date.now();
  let staging: string | undefined;
  let logs = '';
  try {
    const cwd = await fs.realpath(projectDir);
    const directory = await previewDirectory(cwd, true);
    if (!directory) return { ok: false, code: 'SNAPSHOT_FAILED', message: 'Unsafe .od/previews directory' };
    // A fresh, private staging directory keeps partial writes and old PNGs out
    // of the success path, even for repeated captures with the same name.
    staging = await fs.mkdtemp(path.join(directory, '.capture-'));
    const result = await runSnapshotCargo(cwd, path.join(staging, request.outputName), request, options);
    logs = result.logs;
    if ('code' in result) return { ok: false, ...result };
    const png = await readPng(staging, request.outputName);
    if (!png) {
      return { ok: false, code: 'INVALID_SNAPSHOT', message: 'Cargo did not generate a regular PNG within the snapshot size limit', logs };
    }
    const snapshot = snapshotEntry({
      name: request.outputName,
      framework: detectRustUiFramework(await readCargoManifest(cwd)) ?? null,
      capturedAt: new Date().toISOString(),
      ...(request.label === undefined ? {} : { label: request.label }),
    }, png);
    await publishSnapshot(directory, staging, snapshot, png.bytes);
    return { ok: true, snapshot, durationMs: Date.now() - started, logs };
  } catch (err) {
    return { ok: false, code: 'SNAPSHOT_FAILED', message: err instanceof Error ? err.message : String(err), logs };
  } finally {
    if (staging && await fs.realpath(path.dirname(staging)).catch(() => null) === path.dirname(staging)) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
}
