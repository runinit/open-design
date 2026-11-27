import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathContains } from '@open-design/platform';

const CRATE = 'od_dioxus_sandbox';
const TEMPLATE = '# OpenDesign Dioxus sandbox template v1';
const VERSION_HEADER = /^# OpenDesign Dioxus sandbox template v\d+; dioxus ([\w.-]+)\r?\n/;
const DEFAULT_DIOXUS_VERSION = '0.6';
const BUILD_TIMEOUT_MS = 180_000;
const MAX_LOG_BYTES = 64 * 1024;
const DEFAULT_CSS = ':root { color-scheme: light dark; font-family: system-ui, sans-serif; }\nbody { margin: 0; }\n';
const PLACEHOLDER = 'rsx! { p { "Build a Dioxus component to preview it here." } }';

export interface DioxusSandboxOptions {
  dioxusVersion?: string;
}

export interface DioxusArtifactInput {
  sourceRs: string;
  css?: string;
}

export interface DioxusSandboxBuildOptions extends DioxusSandboxOptions {
  /** Stage this input while holding the same lock as the compiler. */
  artifact?: DioxusArtifactInput;
  /** Publish a separate, last-successful bundle for this project. */
  projectId?: string;
  release?: boolean;
  timeoutMs?: number;
  hasBinaryFn?: (bin: 'dx' | 'cargo') => boolean | Promise<boolean>;
  spawnFn?: (bin: string, args: string[], options: SpawnOptions) => ChildProcess;
}

export type DioxusSandboxBuildError =
  | 'TOOLCHAIN_MISSING' | 'BUILD_FAILED' | 'BUILD_TIMEOUT' | 'BUILD_CANCELLED' | 'OUTPUT_MISSING';

export type DioxusSandboxBuildResult = { durationMs: number; diagnostics: string[]; logs: string } & (
  | { ok: true; outputDir: string }
  | { ok: false; code: DioxusSandboxBuildError; message: string }
);

export interface DioxusSandboxStatus {
  sandboxDir: string;
  initialized: boolean;
  toolchains: { dx: boolean; cargo: boolean };
  building: boolean;
}

interface SandboxQueue {
  tail: Promise<void>;
  builds: Set<AbortController>;
  stopping: boolean;
}

const queues = new Map<string, SandboxQueue>();

export function resolveDioxusSandboxDir(runtimeDataDir: string): string {
  if (typeof runtimeDataDir !== 'string' || !runtimeDataDir.trim() || !path.isAbsolute(runtimeDataDir)) {
    throw new Error('runtimeDataDir must be an explicit absolute path');
  }
  return path.join(runtimeDataDir, 'cache', 'dioxus-sandbox');
}

function enqueue<T>(dir: string, operation: () => Promise<T>, controller?: AbortController): Promise<T> {
  const queue = queues.get(dir) ?? { tail: Promise.resolve(), builds: new Set<AbortController>(), stopping: false };
  if (queue.stopping) return Promise.reject(new Error('Dioxus sandbox is shutting down'));
  queues.set(dir, queue);
  if (controller) queue.builds.add(controller);
  const result = queue.tail.then(operation).finally(() => {
    if (controller) queue.builds.delete(controller);
    if (queues.get(dir) === queue && queue.tail === tail && !queue.stopping) queues.delete(dir);
  });
  const tail = result.then(() => {}, () => {});
  queue.tail = tail;
  return result;
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, data, { flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function ensureWorkspace(dir: string, options: DioxusSandboxOptions): Promise<string> {
  const existing = await readIfExists(path.join(dir, 'Cargo.toml'));
  const version = options.dioxusVersion ?? existing?.match(VERSION_HEADER)?.[1] ?? DEFAULT_DIOXUS_VERSION;
  if (!/^\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?$/.test(version)) throw new Error('Invalid Dioxus version');
  const header = `${TEMPLATE}; dioxus ${version}`;
  const templates = {
    'Cargo.toml': [
      '[package]', `name = "${CRATE}"`, 'version = "0.1.0"', 'edition = "2021"', '',
      '[workspace]', '', '[dependencies]', `dioxus = { version = "${version}", features = ["web"] }`, '',
      '[profile.wasm-dev]', 'inherits = "dev"', 'opt-level = 1', 'debug = 0', 'incremental = true', '',
      '[profile.release]', 'incremental = true', '',
    ].join('\n'),
    'Dioxus.toml': [
      '[application]', `name = "${CRATE}"`, 'default_platform = "web"', '',
      '[web.app]', 'title = "OpenDesign Dioxus Sandbox"', '',
    ].join('\n'),
    'src/main.rs': [
      'use dioxus::prelude::*;', 'mod artifact;', '',
      'fn main() { dioxus::launch(App); }', '',
      '#[component]', 'fn App() -> Element {', '    rsx! {',
      '        document::Stylesheet { href: "./assets/od-sandbox.css" }',
      '        artifact::Artifact {}', '    }', '}', '',
    ].join('\n'),
  };
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
  for (const [name, body] of Object.entries(templates)) {
    const file = path.join(dir, name);
    const comment = name.endsWith('.rs') ? header.replace(/^#/, '//') : header;
    const current = name === 'Cargo.toml' ? existing : await readIfExists(file);
    if (!current?.startsWith(`${comment}\n`)) {
      await atomicWrite(file, `${comment}\n${body}`);
    }
  }
  const artifact = path.join(dir, 'src', 'artifact.rs');
  if (await readIfExists(artifact) === undefined) await atomicWrite(artifact, normalizeSource(PLACEHOLDER));
  const css = path.join(dir, 'assets', 'main.css');
  if (await readIfExists(css) === undefined) await atomicWrite(css, DEFAULT_CSS);
  return dir;
}

export function ensureDioxusSandbox(runtimeDataDir: string, options: DioxusSandboxOptions = {}): Promise<string> {
  const dir = resolveDioxusSandboxDir(runtimeDataDir);
  return enqueue(dir, () => ensureWorkspace(dir, options));
}

function normalizeSource(sourceRs: string): string {
  let source = sourceRs.trim();
  const prelude = 'use dioxus::prelude::*;';
  if (/^rsx!\s*[{(\[]/.test(source)) {
    return `${prelude}\n\n#[component]\npub fn Artifact() -> Element {\n${source.replace(/;$/, '')}\n}\n`;
  }
  const artifact = /^([ \t]*(?:#\[[^\]\r\n]*\][ \t]*)*)(?:(pub(?:\([^\r\n()]*\))?)\s+)?fn\s+Artifact\s*\(/m.exec(source);
  if (artifact && artifact[2] !== 'pub') {
    source = source.replace(artifact[0], `${artifact[1]}pub fn Artifact(`);
  } else if (!artifact) {
    const named = /#\[(?:dioxus::prelude::)?component\]\s*(?:pub(?:\([^\r\n()]*\))?\s+)?fn\s+([A-Za-z_]\w*)\s*\(\s*\)/.exec(source);
    if (named) {
      source += `\n\n#[component]\npub fn Artifact() -> Element {\n    rsx! { ${named[1]} {} }\n}`;
    }
  }
  if (!/^\s*use\s+dioxus::prelude::\*\s*;/m.test(source)) {
    // Inner attributes and module docs must precede the first `use` item.
    const moduleHeader = /^(?:[ \t]*#!\[[^\]]*\][ \t]*\r?\n|[ \t]*\/\/![^\r\n]*\r?\n|[ \t]*\r?\n)*/.exec(source)?.[0] ?? '';
    source = `${moduleHeader}${prelude}\n\n${source.slice(moduleHeader.length)}`;
  }
  return `${source}\n`;
}

export function normalizeDioxusArtifactSource(runtimeDataDir: string, sourceRs: string): string {
  resolveDioxusSandboxDir(runtimeDataDir);
  return normalizeSource(sourceRs);
}

async function stageArtifact(dir: string, input: DioxusArtifactInput): Promise<void> {
  const files = [
    [path.join(dir, 'src', 'artifact.rs'), normalizeSource(input.sourceRs)],
    [path.join(dir, 'assets', 'main.css'), input.css],
  ] as const;
  for (const [file, contents] of files) {
    if (contents !== undefined && await readIfExists(file) !== contents) await atomicWrite(file, contents);
  }
}

export function stageDioxusArtifact(runtimeDataDir: string, input: DioxusArtifactInput): Promise<void> {
  const dir = resolveDioxusSandboxDir(runtimeDataDir);
  return enqueue(dir, async () => {
    await ensureWorkspace(dir, {});
    await stageArtifact(dir, input);
  });
}

function toolchainPath(): string {
  return (process.env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).join(path.delimiter);
}

async function hasBinary(bin: 'dx' | 'cargo'): Promise<boolean> {
  const name = process.platform === 'win32' ? `${bin}.exe` : bin;
  for (const dir of toolchainPath().split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, constants.X_OK);
      return true;
    } catch { /* Try the next PATH entry. */ }
  }
  return false;
}

async function probeToolchains(probe: NonNullable<DioxusSandboxBuildOptions['hasBinaryFn']>): Promise<DioxusSandboxStatus['toolchains']> {
  const [dx, cargo] = await Promise.all([probe('dx'), probe('cargo')]);
  return { dx, cargo };
}

export async function getDioxusSandboxStatus(
  runtimeDataDir: string,
  options: Pick<DioxusSandboxBuildOptions, 'hasBinaryFn'> = {},
): Promise<DioxusSandboxStatus> {
  const sandboxDir = resolveDioxusSandboxDir(runtimeDataDir);
  const [cargo, dioxus, main, toolchains] = await Promise.all([
    readIfExists(path.join(sandboxDir, 'Cargo.toml')),
    readIfExists(path.join(sandboxDir, 'Dioxus.toml')),
    readIfExists(path.join(sandboxDir, 'src', 'main.rs')),
    probeToolchains(options.hasBinaryFn ?? hasBinary),
  ]);
  return { sandboxDir, initialized: Boolean(cargo && dioxus && main), toolchains, building: Boolean(queues.get(sandboxDir)?.builds.size) };
}

function buildEnvironment(dir: string): NodeJS.ProcessEnv {
  // Rust macros can read their compiler environment. Do not hand them daemon
  // auth tokens, provider keys or process-wide build/wrapper overrides.
  const env: NodeJS.ProcessEnv = { PATH: toolchainPath(), CARGO_TARGET_DIR: path.join(dir, 'target') };
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'SystemDrive', 'APPDATA', 'LOCALAPPDATA',
    'TMP', 'TEMP', 'TMPDIR', 'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

async function killBuild(child: ChildProcess, grouped: boolean): Promise<void> {
  if (grouped && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch { /* Fall back to the direct child (already exited or no group). */ }
  }
  if (process.platform === 'win32' && child.pid && child.exitCode === null && process.env.SystemRoot) {
    // End Cargo/rustc too: killing only dx lets a descendant keep writing
    // to the warm workspace after the next build has taken the lock.
    const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    const stopped = await new Promise<boolean>((resolve) => {
      execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 1_000 }, (err) => resolve(!err));
    });
    if (stopped) return;
  }
  child.kill('SIGKILL');
}

function runDx(dir: string, options: DioxusSandboxBuildOptions, signal: AbortSignal): Promise<{
  logs: string; error?: { code: DioxusSandboxBuildError; message: string };
}> {
  const timeoutMs = options.timeoutMs ?? BUILD_TIMEOUT_MS;
  const args = ['build', '--platform', 'web'];
  if (options.release) args.push('--release');
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = (options.spawnFn ?? spawn)(process.platform === 'win32' ? 'dx.exe' : 'dx', args, {
      cwd: dir, shell: false, detached: grouped, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: buildEnvironment(dir),
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let error: { code: DioxusSandboxBuildError; message: string } | undefined;
    let terminating = false;
    let closed = false;
    let settled = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const capture = (data: Buffer | string) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      // The final compiler diagnostics are more useful than the first
      // progress lines. Retain only the last MAX_LOG_BYTES bytes.
      if (buffer.length === 0) return;
      const length = Math.min(buffer.length, MAX_LOG_BYTES);
      chunks.push(Buffer.from(buffer.subarray(buffer.length - length)));
      if (bytes + buffer.length > MAX_LOG_BYTES) truncated = true;
      bytes += length;
      while (bytes > MAX_LOG_BYTES) {
        const head = chunks[0]!;
        const excess = bytes - MAX_LOG_BYTES;
        if (head.length <= excess) {
          chunks.shift();
          bytes -= head.length;
        } else {
          chunks[0] = head.subarray(excess);
          bytes = MAX_LOG_BYTES;
        }
      }
    };
    const finish = () => {
      if (settled || terminating) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      signal.removeEventListener('abort', cancel);
      child.stdout?.off('data', capture);
      child.stderr?.off('data', capture);
      const logs = Buffer.concat(chunks, bytes).toString('utf8') + (truncated ? '\n[build logs truncated]' : '');
      chunks.length = 0;
      resolve(error ? { logs, error } : { logs });
    };
    const stop = async (code: DioxusSandboxBuildError, message: string) => {
      if (error || settled) return;
      error = { code, message };
      terminating = true;
      // Keep the staging lock until close. Bound even the abnormal case where
      // a descendant outlives the group and leaves a pipe open.
      try { await killBuild(child, grouped); } catch { /* It may have exited on its own. */ }
      terminating = false;
      if (closed) return finish();
      settleTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, 1_000);
    };
    const cancel = () => { void stop('BUILD_CANCELLED', 'Dioxus sandbox is shutting down'); };
    const timer = setTimeout(() => { void stop('BUILD_TIMEOUT', `dx build exceeded ${timeoutMs} ms`); }, timeoutMs);
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.once('error', (err) => {
      error ??= { code: 'BUILD_FAILED', message: err.message };
      finish();
    });
    child.once('close', (code, killedBy) => {
      closed = true;
      if (code !== 0) error ??= { code: 'BUILD_FAILED', message: `dx build exited with ${killedBy ?? code}` };
      finish();
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function projectBundleRoot(dir: string, projectId: string): string {
  return path.join(dir, 'previews', createHash('sha256').update(projectId).digest('hex'));
}

function isBundleName(name: string | undefined): name is string {
  return typeof name === 'string' && /^bundle-[\da-f-]{36}$/.test(name);
}

export async function getDioxusSandboxPreviewDir(runtimeDataDir: string, projectId: string): Promise<string | null> {
  const root = projectBundleRoot(resolveDioxusSandboxDir(runtimeDataDir), projectId);
  const latest = await readIfExists(path.join(root, 'latest'));
  return isBundleName(latest) ? path.join(root, latest) : null;
}

async function publishBundle(dir: string, projectId: string, outputDir: string): Promise<string> {
  const root = projectBundleRoot(dir, projectId);
  await fs.mkdir(root, { recursive: true });
  const marker = path.join(root, 'latest');
  const previous = await readIfExists(marker);
  const name = `bundle-${randomUUID()}`;
  const snapshot = path.join(root, name);
  try {
    await fs.cp(outputDir, snapshot, { recursive: true, filter: async (entry) => {
      const stat = await fs.lstat(entry);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('Preview bundles must contain only regular files and directories');
      return true;
    } });
    await atomicWrite(marker, name);
  } catch (err) {
    await fs.rm(snapshot, { recursive: true, force: true });
    throw err;
  }
  if (isBundleName(previous)) await fs.rm(path.join(root, previous), { recursive: true, force: true }).catch(() => {});
  return snapshot;
}

async function prepareBundle(dir: string, output: string): Promise<void> {
  const assets = path.join(output, 'assets');
  await fs.mkdir(assets, { recursive: true });
  if (!(await fs.lstat(assets)).isDirectory()) throw new Error('Built assets directory is not a regular directory');
  await atomicWrite(path.join(assets, 'od-sandbox.css'), await fs.readFile(path.join(dir, 'assets', 'main.css'), 'utf8'));

  // dx 0.6 inlines the WASM bootstrap in index.html. dx 0.7 emits it
  // separately; its generated absolute WASM fetch must be relative to the
  // module, not to the loopback origin root or the document URL.
  const wasm = path.join(output, 'wasm');
  const bootstrap = path.join(wasm, `${CRATE}.js`);
  const wasmDir = await fs.lstat(wasm).catch(() => null);
  if (!wasmDir) return;
  if (!wasmDir.isDirectory()) throw new Error('Built wasm directory is not a regular directory');
  const stat = await fs.lstat(bootstrap).catch(() => null);
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Built bootstrap is not a regular file');
  const source = await fs.readFile(bootstrap, 'utf8');
  const relocated = source.replace(
    /(module_or_path:\s*)(["'])\/(?:\.\/)?wasm\/([\w.-]+\.wasm)\2/g,
    (_match, assignment: string, _quote: string, file: string) => `${assignment}new URL('./${file}', import.meta.url)`,
  );
  if (source !== relocated) await atomicWrite(bootstrap, relocated);
}

export function buildDioxusSandbox(runtimeDataDir: string, options: DioxusSandboxBuildOptions = {}): Promise<DioxusSandboxBuildResult> {
  const dir = resolveDioxusSandboxDir(runtimeDataDir);
  if (queues.get(dir)?.stopping) {
    const message = 'Dioxus sandbox is shutting down';
    return Promise.resolve({ ok: false, code: 'BUILD_CANCELLED', message, durationMs: 0, diagnostics: [message], logs: '' });
  }
  const controller = new AbortController();
  return enqueue(dir, async () => {
    const started = Date.now();
    let logs = '';
    const failure = (code: DioxusSandboxBuildError, message: string): DioxusSandboxBuildResult => ({
      ok: false, code, message, durationMs: Date.now() - started, diagnostics: [message], logs,
    });
    try {
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox is shutting down');
      const toolchains = await probeToolchains(options.hasBinaryFn ?? hasBinary);
      if (!toolchains.dx) return failure('TOOLCHAIN_MISSING', 'dx CLI not found on PATH; install dioxus-cli (`cargo install dioxus-cli`)');
      if (!toolchains.cargo) return failure('TOOLCHAIN_MISSING', 'cargo not found on PATH; install the Rust toolchain');
      await ensureWorkspace(dir, options);
      // A request with a new artifact owns both staged inputs. In particular,
      // missing CSS must not carry the previous project's stylesheet forward.
      if (options.artifact) await stageArtifact(dir, { ...options.artifact, css: options.artifact.css ?? DEFAULT_CSS });
      const profile = options.release ? 'release' : 'debug';
      const outputs = [path.join(dir, 'target', 'dx', CRATE, profile, 'web', 'public'), path.join(dir, 'dist')];
      // Delete only the generated site, not Cargo's incremental build state.
      // A previous successful build must not pass output checks for this one.
      for (const output of outputs) await fs.rm(output, { force: true, recursive: true });
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox is shutting down');
      const execution = await runDx(dir, options, controller.signal);
      logs = execution.logs;
      if (execution.error) return failure(execution.error.code, execution.error.message);
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox is shutting down');
      for (const output of outputs) {
        const index = await fs.lstat(path.join(output, 'index.html')).catch(() => null);
        if (!index?.isFile()) continue;
        const realOutput = await fs.realpath(output);
        if (!pathContains(await fs.realpath(dir), realOutput)) throw new Error('Built bundle escaped the sandbox');
        await prepareBundle(dir, realOutput);
        const outputDir = options.projectId === undefined ? realOutput : await publishBundle(dir, options.projectId, realOutput);
        return { ok: true, outputDir, durationMs: Date.now() - started, diagnostics: [], logs };
      }
      return failure('OUTPUT_MISSING', 'dx build succeeded but did not produce a web bundle');
    } catch (err) {
      return failure('BUILD_FAILED', err instanceof Error ? err.message : String(err));
    }
  }, controller);
}

export async function shutdownDioxusSandbox(runtimeDataDir: string): Promise<void> {
  const dir = resolveDioxusSandboxDir(runtimeDataDir);
  const queue = queues.get(dir);
  if (!queue) return;
  queue.stopping = true;
  for (const build of queue.builds) build.abort();
  await queue.tail;
  if (queues.get(dir) === queue) queues.delete(dir);
}
