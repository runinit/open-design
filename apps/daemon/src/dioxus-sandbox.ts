import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { DioxusOsSandbox, DioxusSandboxBuildErrorCode, DioxusSandboxStatusResponse } from '@open-design/contracts';
import {
  captureProcessSnapshot, isProcessAlive, isProcessGroupAlive, pathContains, readProcessIdentities,
  selectOwnedProcessTree, stopProcesses, terminateProcessGroup,
} from '@open-design/platform';
import { DIOXUS_SANDBOX_BASE_CSS } from './dioxus-sandbox-css.js';

const CRATE = 'od_dioxus_sandbox';
const TEMPLATE = '# OpenDesign Dioxus sandbox template v1';
const VERSION_HEADER = /^# OpenDesign Dioxus sandbox template v\d+; dioxus ([\w.-]+)\r?\n/;
const DEFAULT_DIOXUS_VERSION = '0.6';
const BUILD_TIMEOUT_MS = 180_000;
/** Network warm-up downloads crates and dx's wasm-bindgen; allow more time. */
const WARMUP_TIMEOUT_MS = 600_000;
const WARMUP_MARKER_PREFIX = '.od-warmup-';
const MAX_RETAINED_BUNDLES = 16;
const MAX_LOG_BYTES = 64 * 1024;
const DEFAULT_CSS = DIOXUS_SANDBOX_BASE_CSS;
const PLACEHOLDER = 'rsx! { p { "Build a Dioxus component to preview it here." } }';

export interface DioxusSandboxOptions {
  dioxusVersion?: string;
}

export interface DioxusArtifactInput {
  sourceRs: string;
  css?: string;
}

export interface DioxusSandboxBuildOptions extends DioxusSandboxOptions {
  osSandbox?: 'auto' | DioxusOsSandbox;
  /** Stage this input while holding the same lock as the compiler. */
  artifact?: DioxusArtifactInput;
  /** Publish a separate, last-successful bundle for this project. */
  projectId?: string;
  release?: boolean;
  timeoutMs?: number;
  /** Aborts a queued wait before it starts and the in-flight `dx` child. */
  signal?: AbortSignal;
  hasBinaryFn?: (bin: 'dx' | 'cargo') => boolean | Promise<boolean>;
  spawnFn?: (bin: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** Test seam for the OS sandbox capability probe. */
  probe?: (bin: string, args: string[]) => Promise<boolean>;
  /** Test seam: the raw `dx --version` output, or null when unavailable. */
  dxVersionFn?: () => Promise<string | null>;
  /** Project-relative `.rs` file the staged artifact was read from. */
  entry?: string;
}

type DioxusSandboxBuildError = DioxusSandboxBuildErrorCode;

export type DioxusSandboxBuildResult = { durationMs: number; diagnostics: string[]; logs: string } & (
  | { ok: true; outputDir: string; bundleId: string | null }
  | { ok: false; code: DioxusSandboxBuildError; message: string }
);

export type { DioxusOsSandbox } from '@open-design/contracts';
export type DioxusSandboxStatus = DioxusSandboxStatusResponse;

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

/**
 * Map an installed `dx --version` (`dioxus 0.7.10 (57d6794)`) to the
 * `dioxus` crate requirement the template must use. `dx` refuses to build
 * a crate whose Dioxus major.minor differs from its own.
 */
export function dioxusVersionForDx(output: string | null | undefined): string | null {
  const match = /(?:^|\s)(\d+)\.(\d+)\.\d+/.exec(output ?? '');
  if (!match) return null;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major === 0 && minor >= 6 ? `0.${minor}` : major > 0 ? `${major}.${minor}` : DEFAULT_DIOXUS_VERSION;
}

const dxVersions = new Map<string, Promise<string | null>>();

/** Cached per `dx` binary identity so an upgrade is noticed without a restart. */
async function readDxVersion(dir: string): Promise<string | null> {
  const env = buildEnvironment(dir);
  const executable = await findExecutable(process.platform === 'win32' ? 'dx.exe' : 'dx', env.PATH ?? '');
  if (!executable) return null;
  const stat = await fs.stat(executable).catch(() => null);
  const key = `${executable}:${stat?.mtimeMs ?? 0}:${stat?.size ?? 0}`;
  let version = dxVersions.get(key);
  if (!version) {
    version = new Promise((resolve) => {
      try {
        execFile(executable, ['--version'], { env, timeout: 10_000, killSignal: 'SIGKILL', windowsHide: true }, (error, stdout) => {
          resolve(error ? null : String(stdout).trim() || null);
        });
      } catch {
        resolve(null); // e.g. ENOEXEC is thrown synchronously, not reported via the callback.
      }
    });
    dxVersions.set(key, version);
    void version.then((value) => { if (value === null && dxVersions.get(key) === version) dxVersions.delete(key); });
  }
  return version;
}

export function ensureDioxusSandbox(runtimeDataDir: string, options: DioxusSandboxOptions = {}): Promise<string> {
  const dir = resolveDioxusSandboxDir(runtimeDataDir);
  return enqueue(dir, () => ensureWorkspace(dir, options));
}

export type ValidateDioxusArtifactSourceResult = { ok: true } | { ok: false; message: string };

interface RustStringLiteral { start: number; end: number; value: string; raw: boolean }

/**
 * Strip comments/strings so the safety scan only sees real code tokens.
 * Offsets are preserved (every stripped byte becomes a space) so positions in
 * the returned code line up with the recorded string literals. Handles every
 * rustc literal prefix (`b`, `c`, `r`, `br`, `cr` with any number of `#`) and
 * nested block comments, so a crafted literal can never swallow real code.
 */
function scanRustSource(source: string): { code: string; strings: RustStringLiteral[] } {
  let out = '';
  const strings: RustStringLiteral[] = [];
  let i = 0;
  const length = source.length;
  const pushSpaces = (count: number) => { out += ' '.repeat(count); };
  const isIdent = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
  while (i < length) {
    const char = source[i]!;
    const next = i + 1 < length ? source[i + 1]! : '';
    if (char === '/' && next === '/') {
      let end = source.indexOf('\n', i);
      if (end === -1) end = length;
      pushSpaces(end - i);
      i = end;
      continue;
    }
    if (char === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < length && depth > 0) {
        if (source[j] === '/' && source[j + 1] === '*') { depth += 1; j += 2; }
        else if (source[j] === '*' && source[j + 1] === '/') { depth -= 1; j += 2; }
        else j += 1;
      }
      pushSpaces(j - i);
      i = j;
      continue;
    }
    if (!isIdent(source[i - 1])) {
      // Raw strings: r"..", r#".."#, br"..", cr#".."#, ...
      const raw = /^(?:b|c)?r(#*)"/.exec(source.slice(i, i + 260));
      if (raw) {
        const terminator = `"${raw[1]}`;
        const bodyStart = i + raw[0].length;
        const close = source.indexOf(terminator, bodyStart);
        const end = close === -1 ? length : close + terminator.length;
        strings.push({ start: i, end, value: source.slice(bodyStart, close === -1 ? length : close), raw: true });
        pushSpaces(end - i);
        i = end;
        continue;
      }
      // Byte / C strings with escapes: b"..", c"..".
      if ((char === 'b' || char === 'c') && next === '"') {
        out += ' ';
        i += 1;
        continue; // fall into the `"` branch on the next iteration
      }
      // Byte char literal: b'x'.
      if (char === 'b' && next === '\'') {
        const literal = /^b'(?:\\(?:[nrt0'"\\]|x[0-9A-Fa-f]{2})|[^'\\\n])'/.exec(source.slice(i, i + 8));
        if (literal) {
          pushSpaces(literal[0].length);
          i += literal[0].length;
          continue;
        }
      }
    }
    if (char === '"') {
      let j = i + 1;
      while (j < length) {
        if (source[j] === '\\') j += 2;
        else if (source[j] === '"') { j += 1; break; }
        else j += 1;
      }
      if (j > length) j = length;
      strings.push({ start: i, end: j, value: source.slice(i + 1, Math.max(i + 1, j - 1)), raw: false });
      pushSpaces(j - i);
      i = j;
      continue;
    }
    if (char === '\'') {
      // Only a real char literal is blanked; a lifetime (`'a`) is left in
      // place so the rest of its line stays visible to the safety scan.
      const literal = /^'(?:\\(?:[nrt0'"\\]|x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f]{1,6}\})|[^'\\\n])'/.exec(source.slice(i, i + 14));
      if (literal) {
        pushSpaces(literal[0].length);
        i += literal[0].length;
      } else {
        out += char;
        i += 1;
      }
      continue;
    }
    out += char;
    i += 1;
  }
  return { code: out, strings };
}

/** Raw identifiers (`r#include_str`) name the same item; scan them as plain words. */
function unrawIdentifiers(code: string): string {
  return code.replace(/(^|[^A-Za-z0-9_])r#([A-Za-z_]\w*)/g, (_m, lead: string, ident: string) => `${lead}  ${ident}`);
}

/** Banned anywhere as a whole word: aliasing (`use std::include_str as inc`) or path-qualified invocation. */
const FORBIDDEN_WORD_PATTERN = /(?<![A-Za-z0-9_])(include_str|include_bytes|include|option_env|macro_rules)(?![A-Za-z0-9_])/;
/** `env` is a common word; ban it as a macro, as a path segment, and inside `use` items. */
const FORBIDDEN_ENV_PATTERN = /(?<![A-Za-z0-9_])env\s*!|::\s*env(?![A-Za-z0-9_])/;
const USE_ITEM_PATTERN = /(?<![A-Za-z0-9_])use(?![A-Za-z0-9_])[^;]*;?/g;
const ENV_WORD_PATTERN = /(?<![A-Za-z0-9_])env(?![A-Za-z0-9_])/;
/** Macro-generated invocations / attributes (`$m!`, `#[$meta]`). */
const MACRO_METAVAR_PATTERN = /\$[A-Za-z_]\w*\s*!|#\s*!?\s*\[\s*\$/;
const ATTRIBUTE_START_PATTERN = /#\s*!?\s*\[/g;
const PATH_WORD_PATTERN = /(?<![A-Za-z0-9_])path(?![A-Za-z0-9_])/;
const ASSET_MACRO_PATTERN = /(?<![A-Za-z0-9_])(asset|mg)\s*!\s*([({\[])/g;
const SAFE_ASSET_PATH = /^\/?assets\/[A-Za-z0-9_\-][A-Za-z0-9_\-./]*$/;

function matchingClose(code: string, openIndex: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  for (let j = openIndex; j < code.length; j += 1) {
    const ch = code[j]!;
    if (pairs[ch]) stack.push(pairs[ch]!);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return j;
    }
  }
  return code.length;
}

function isSafeAssetPath(value: string): boolean {
  if (value.includes('\0') || value.includes('\\') || /^[A-Za-z]:/.test(value)) return false;
  if (value.split('/').some((segment) => segment === '..' || segment === '.')) return false;
  if (value.includes('..')) return false;
  return SAFE_ASSET_PATH.test(value);
}

/**
 * Pre-stage safety gate (P1-4): reject compile-time host reads and file
 * inclusion before anything is written or `dx` runs. Comments and string
 * literals are stripped first so an innocent `// see include_str! docs`
 * remark cannot fail the build — only real code tokens are scanned.
 * Returns a static message; never echoes host paths back to the caller.
 */
export function validateDioxusArtifactSource(sourceRs: string): ValidateDioxusArtifactSourceResult {
  if (typeof sourceRs !== 'string' || !sourceRs.trim()) {
    return { ok: false, message: 'Dioxus artifact source must be a non-empty string' };
  }
  const scanned = scanRustSource(sourceRs);
  const code = unrawIdentifiers(scanned.code);
  const word = FORBIDDEN_WORD_PATTERN.exec(code)?.[1];
  if (word === 'macro_rules') {
    return { ok: false, message: "Dioxus sandbox artifacts must not define macros with 'macro_rules!'" };
  }
  if (word) {
    return {
      ok: false,
      message: `Dioxus sandbox artifacts must not use compile-time host macro '${word}!'; inline the value instead`,
    };
  }
  const envInUse = [...code.matchAll(USE_ITEM_PATTERN)].some((m) => ENV_WORD_PATTERN.test(m[0]));
  if (envInUse || FORBIDDEN_ENV_PATTERN.test(code)) {
    return {
      ok: false,
      message: "Dioxus sandbox artifacts must not use compile-time host macro 'env!'; inline the value instead",
    };
  }
  if (MACRO_METAVAR_PATTERN.test(code)) {
    return { ok: false, message: 'Dioxus sandbox artifacts must not use macro-generated invocations or attributes' };
  }
  for (const match of code.matchAll(ATTRIBUTE_START_PATTERN)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const body = code.slice(open + 1, matchingClose(code, open));
    if (PATH_WORD_PATTERN.test(body)) {
      return { ok: false, message: 'Dioxus sandbox artifacts must not use #[path] file-inclusion attributes' };
    }
  }
  for (const match of code.matchAll(ASSET_MACRO_PATTERN)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = matchingClose(code, open);
    const literals = scanned.strings.filter((s) => s.start > open && s.start < close);
    if (literals.length === 0 || literals.some((s) => !isSafeAssetPath(s.value))) {
      return {
        ok: false,
        message: 'Dioxus sandbox asset paths must be literal paths under /assets/ without traversal',
      };
    }
  }
  return { ok: true };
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
    const verdict = validateDioxusArtifactSource(input.sourceRs);
    if (!verdict.ok) throw Object.assign(new Error(verdict.message), { code: 'UNSAFE_SOURCE' });
    await ensureWorkspace(dir, {});
    await stageArtifact(dir, input);
  });
}

/**
 * Daemon data directory contract: sandbox PID/PGID records live under
 * `<RUNTIME_DATA_DIR>/run/dioxus-sandbox` (removed on clean build exit).
 * The daemon calls `reapLeftoverDioxusSandboxProcesses(RUNTIME_DATA_DIR)` at
 * startup to clean up orphaned `dx`/`cargo` groups after a daemon crash.
 */
export function resolveDioxusSandboxRunDir(runtimeDataDir: string): string {
  resolveDioxusSandboxDir(runtimeDataDir);
  return path.join(runtimeDataDir, 'run', 'dioxus-sandbox');
}

interface DioxusSandboxBuildRecord {
  pid: number;
  /** Process-group leader when the child was spawned detached (POSIX). */
  pgid: number | null;
  ownerPid: number;
  startedAtMs: number;
}

async function writeBuildRecord(runDir: string, pid: number, spawnedAtMs: number, spawnReturnedAtMs: number): Promise<string | null> {
  try {
    const pgid = process.platform === 'win32' ? null : pid;
    const identity = (await readProcessIdentities([pid])).get(pid);
    const toleranceMs = 2_000; // OS wall-clock start times may lag the spawn clock.
    if (!identity || identity.startedAtMs === null || identity.ppid !== process.pid || identity.processGroupId !== pgid
      || identity.startedAtMs < spawnedAtMs - identity.startedAtResolutionMs - toleranceMs
      || identity.startedAtMs > spawnReturnedAtMs + toleranceMs) return null;
    const record: DioxusSandboxBuildRecord = { pid, pgid, ownerPid: process.pid, startedAtMs: identity.startedAtMs };
    const file = path.join(runDir, `${pid}.json`);
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function removeBuildRecord(file: string): void {
  void fs.rm(file, { force: true }).catch((error) => {
    console.warn('[dioxus-sandbox] process record cleanup failed', error);
  });
}

export interface ReapLeftoverDioxusSandboxResult {
  reaped: number;
  removed: number;
}

/**
 * Kill orphaned sandbox compiler groups left behind by a crashed daemon and
 * remove their record files. A stale PID alone is not sufficient: only
 * signal verified process identities whose daemon owner is no longer alive.
 */
export async function reapLeftoverDioxusSandboxProcesses(
  runtimeDataDir: string,
  options: { daemonStartedAtMs?: number } = {},
): Promise<ReapLeftoverDioxusSandboxResult> {
  const result: ReapLeftoverDioxusSandboxResult = { reaped: 0, removed: 0 };
  const runDir = resolveDioxusSandboxRunDir(runtimeDataDir);
  const entries = await fs.readdir(runDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const errors: unknown[] = [];
  const daemonStartedAtMs = options.daemonStartedAtMs;
  for (const entry of entries) {
    const { name } = entry;
    if (!entry.isFile() || !/^\d+\.json$/.test(name)) continue;
    const file = path.join(runDir, name);
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) continue;
      if (daemonStartedAtMs !== undefined && stat.mtimeMs >= daemonStartedAtMs) continue;
      const record = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<DioxusSandboxBuildRecord> | null;
      const { pid, pgid, ownerPid, startedAtMs } = record ?? {};
      if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid
        && name === `${pid}.json` && pgid === (process.platform === 'win32' ? null : pid)
        && typeof ownerPid === 'number' && Number.isSafeInteger(ownerPid) && ownerPid > 0 && ownerPid !== pid
        && typeof startedAtMs === 'number' && Number.isSafeInteger(startedAtMs) && startedAtMs > 0) {
        if (isProcessAlive(ownerPid)) continue;
        const identity = (await readProcessIdentities([pid])).get(pid);
        if ((!identity || identity.startedAtMs === null) && (isProcessAlive(pid) || isProcessGroupAlive(pgid))) {
          throw new Error(`Unverifiable leftover Dioxus sandbox process ${pid}`);
        }
        if (identity?.startedAtMs != null && identity.startedAtMs !== startedAtMs) {
          // This PID belongs to a different process. Never signal it or its group.
          await fs.rm(file, { force: true });
          result.removed += 1;
          continue;
        }
        if (identity && identity.startedAtMs === startedAtMs) {
          if (identity.processGroupId !== pgid) throw new Error(`Unverifiable leftover Dioxus sandbox group ${pid}`);
          if (pgid !== null) {
            const { survived } = await terminateProcessGroup(pgid, { termGraceMs: 500, killGraceMs: 1_000 });
            if (survived) throw new Error(`Leftover Dioxus sandbox process group survived: ${pgid}`);
          } else {
            const tree = selectOwnedProcessTree([{ ...identity, startedAtMs }], await captureProcessSnapshot());
            const { remainingPids } = await stopProcesses(tree.map((entry) => entry.pid), { termGraceMs: 500, killGraceMs: 1_000 });
            if (remainingPids.length) throw new Error(`Leftover Dioxus sandbox process tree survived: ${pid}`);
          }
          result.reaped += 1;
        }
      }
      await fs.rm(file, { force: true });
      result.removed += 1;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Dioxus sandbox process reap failed');
  return result;
}

function toolchainPath(): string {
  return (process.env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).join(path.delimiter);
}

async function findExecutable(name: string, searchPath: string): Promise<string | null> {
  for (const dir of searchPath.split(path.delimiter).filter((dir) => path.isAbsolute(dir))) {
    const candidate = path.join(dir, name);
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next PATH entry. */ }
  }
  return null;
}

async function hasBinary(bin: 'dx' | 'cargo'): Promise<boolean> {
  return Boolean(await findExecutable(process.platform === 'win32' ? `${bin}.exe` : bin, toolchainPath()));
}

type OsSandboxProbe = (bin: string, args: string[]) => Promise<boolean>;
const BWRAP_ISOLATION = [
  '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
  '--die-with-parent', '--cap-drop', 'ALL',
];
const SEATBELT_BASE = ['(version 1)', '(deny default)', '(allow process-fork process-exec)', '(allow sysctl-read)'];
const sandboxProbes = new Map<string, Promise<boolean>>();

/**
 * Only a successful probe is cached: a timeout or transient failure (a busy
 * host, a briefly exhausted user-namespace quota) must not disable the OS
 * sandbox for the rest of the daemon's lifetime.
 */
function probeOsSandbox(bin: string, args: string[]): Promise<boolean> {
  const env = { PATH: toolchainPath() };
  const key = `${bin}:${env.PATH}:${args.join('\0')}`;
  const cached = sandboxProbes.get(key);
  if (cached) return cached;
  const result = new Promise<boolean>((resolve) => {
    try {
      execFile(bin, args, { env, timeout: 2_000, killSignal: 'SIGKILL' }, (error) => resolve(!error));
    } catch {
      resolve(false); // Synchronous spawn failures (e.g. ENOEXEC) mean unusable.
    }
  });
  sandboxProbes.set(key, result);
  void result.then((ok) => { if (!ok && sandboxProbes.get(key) === result) sandboxProbes.delete(key); });
  return result;
}

const sandboxFallbackWarnings = new Set<string>();

/** Test seam: forget cached probes and already-emitted fallback warnings. */
export function resetDioxusSandboxProbesForTests(): void {
  sandboxProbes.clear();
  sandboxFallbackWarnings.clear();
}

function warnSandboxFallback(message: string): void {
  if (sandboxFallbackWarnings.has(message)) return;
  sandboxFallbackWarnings.add(message);
  console.warn(`[dioxus-sandbox] ${message}; building without an OS sandbox (set OD_DIOXUS_OS_SANDBOX=none to silence)`);
}

/** Probe actual isolation support: bwrap may exist without usable user namespaces. */
export async function detectDioxusOsSandbox(options: {
  osSandbox?: DioxusSandboxBuildOptions['osSandbox'];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probe?: OsSandboxProbe;
} = {}): Promise<DioxusOsSandbox> {
  const { env = process.env, platform = process.platform, probe = probeOsSandbox } = options;
  const supported = platform === 'linux' ? 'bwrap' : platform === 'darwin' ? 'sandbox-exec' : 'none';
  const configured = env.OD_DIOXUS_OS_SANDBOX;
  const mode = options.osSandbox ?? (configured === 'none' || configured === 'bwrap' || configured === 'sandbox-exec' ? configured : 'auto');
  if (mode === 'none') return 'none';
  if (supported === 'none') {
    warnSandboxFallback(`no OS sandbox is available on ${platform}`);
    return 'none';
  }
  if (mode !== 'auto' && mode !== supported) {
    warnSandboxFallback(`OS sandbox '${mode}' is not available on ${platform}`);
    return 'none';
  }
  const args = supported === 'bwrap'
    ? [...BWRAP_ISOLATION, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/usr/bin/true']
    : ['-p', [...SEATBELT_BASE, '(allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library"))'].join('\n'), '/usr/bin/true'];
  let usable = false;
  try {
    usable = await probe(supported, args);
  } catch {
    usable = false;
  }
  if (!usable) warnSandboxFallback(`the ${supported} isolation probe failed (not installed or unusable)`);
  return usable ? supported : 'none';
}

async function resolveToolchainMount(dir: string): Promise<{ source: string; dest: string } | null> {
  if (!path.isAbsolute(dir)) throw new Error('Dioxus toolchain directories must be absolute');
  const source = await fs.realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return source ? { source, dest: path.resolve(dir) } : null;
}

/** Only these `$CARGO_HOME` children are toolchain inputs; the root holds `credentials.toml` and `config.toml`. */
const CARGO_HOME_MOUNTS = ['bin', 'registry', 'git'];

/**
 * PATH directory and real directory of each of `cargo`/`rustc`, so Homebrew,
 * Nix, mise, asdf and linuxbrew toolchains (symlinked into a PATH shim dir)
 * resolve inside the sandbox exactly as they do on the host.
 */
async function toolchainBinaryDirs(searchPath: string): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of ['cargo', 'rustc']) {
    const found = await findExecutable(name, searchPath);
    if (!found) continue;
    dirs.push(path.dirname(found));
    const real = await fs.realpath(found).catch(() => null);
    if (real) dirs.push(path.dirname(real));
  }
  return dirs;
}

/** The environment every toolchain process sees; also used by the networked template warm-up. */
function isolatedToolchainEnv(sandboxDir: string, env: NodeJS.ProcessEnv, home: string, tmp: string, offline: boolean): NodeJS.ProcessEnv {
  return { ...env, HOME: sandboxDir,
    CARGO_HOME: env.CARGO_HOME ?? path.join(home, '.cargo'), RUSTUP_HOME: env.RUSTUP_HOME ?? path.join(home, '.rustup'),
    CARGO_TARGET_DIR: path.join(sandboxDir, 'target'),
    XDG_DATA_HOME: path.join(sandboxDir, '.local', 'share'), XDG_CACHE_HOME: path.join(sandboxDir, '.cache'),
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    ...(offline ? { CARGO_NET_OFFLINE: 'true' } : {}),
    // Override user Cargo config wrappers which can point to unmounted host tools.
    RUSTC_WRAPPER: '', RUSTC_WORKSPACE_WRAPPER: '',
  };
}

/**
 * Build a shell-free spawn spec. The sandbox never receives a home directory
 * bind, and never the `$CARGO_HOME` root (registry tokens, user config).
 */
export async function buildOsSandboxedSpawn(
  bin: string, args: string[], dir: string, env: NodeJS.ProcessEnv, options: { osSandbox: DioxusOsSandbox },
): Promise<{ bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> {
  if (options.osSandbox === 'none') return { bin, args, cwd: dir, env };
  const sandboxDir = await fs.realpath(dir);
  const home = env.HOME ?? homedir();
  const homes = await Promise.all([home, homedir()].map(async (p) => await fs.realpath(p).catch(() => path.resolve(p))));
  const executable = path.isAbsolute(bin) ? bin : await findExecutable(bin, env.PATH ?? '');
  if (!executable) throw new Error('Could not locate dx for the Dioxus OS sandbox');
  const dx = await fs.realpath(executable);
  const tmp = options.osSandbox === 'bwrap' ? '/tmp' : sandboxDir;
  const isolatedEnv = isolatedToolchainEnv(sandboxDir, env, home, tmp, true);
  const cargoHome = isolatedEnv.CARGO_HOME!;
  const rustupHome = isolatedEnv.RUSTUP_HOME!;
  const toolHomes = await Promise.all([cargoHome, rustupHome].map(async (p) => await fs.realpath(p).catch(() => path.resolve(p))));
  if (toolHomes.some((toolHome) => homes.some((h) => pathContains(toolHome, h)))) {
    throw new Error('The Dioxus OS sandbox cannot expose a home directory');
  }
  const mountDirs = [
    ...CARGO_HOME_MOUNTS.map((child) => path.join(cargoHome, child)), rustupHome, path.dirname(dx),
    ...await toolchainBinaryDirs(env.PATH ?? ''),
  ];
  const mounts = (await Promise.all(mountDirs.map(resolveToolchainMount))).filter((mount) => mount !== null);
  if (homes.some((h) => pathContains(sandboxDir, h) || mounts.some(({ source, dest }) =>
    pathContains(source, h) || pathContains(dest, h)))) {
    throw new Error('The Dioxus OS sandbox cannot expose a home directory');
  }
  if (mounts.some(({ source, dest }) => source === path.parse(source).root || dest === path.parse(dest).root)) {
    throw new Error('The Dioxus OS sandbox cannot expose the filesystem root');
  }
  if (options.osSandbox === 'bwrap') {
    const binds = ['/lib', '/lib64', '/bin', '/etc/ld.so.cache', '/etc/passwd', '/etc/group', '/etc/resolv.conf', '/etc/ssl']
      .flatMap((p) => ['--ro-bind-try', p, p]);
    const toolchainBinds = [...new Map(mounts.map(({ source, dest }) => [dest, source]))]
      .flatMap(([dest, source]) => ['--ro-bind-try', source, dest]);
    return { bin: 'bwrap', cwd: sandboxDir, env: isolatedEnv, args: [
      ...BWRAP_ISOLATION, '--ro-bind', '/usr', '/usr', ...binds,
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
      ...toolchainBinds,
      '--bind', sandboxDir, sandboxDir, '--chdir', sandboxDir, '--', dx, ...args,
    ] };
  }
  const subpath = (p: string) => `(subpath ${JSON.stringify(p)})`;
  const literal = (p: string) => `(literal ${JSON.stringify(p)})`;
  const readOnly = [...new Set([
    '/usr', '/bin', '/System', '/Library', '/private/var/db', '/private/etc',
    ...mounts.map(({ source }) => source), sandboxDir,
  ])];
  // Metadata traversal needs the ancestor directories of every allowed path
  // as exact literals — never as subpaths, which would expose sibling
  // secrets such as `~/.cargo/credentials.toml` through a shared parent.
  const metadataAncestors = [...new Set(readOnly.flatMap((allowed) => {
    const ancestors: string[] = [];
    let dir = path.dirname(allowed);
    for (;;) {
      if (!readOnly.includes(dir)) ancestors.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return ancestors;
  }))].sort();
  // Item #7: the macOS toolchain needs scoped Mach lookups, metadata stats
  // over the mounted paths, and reads of the system databases; $HOME and
  // ~/.cargo credentials stay denied via `(deny default)`. Real macOS
  // end-to-end validation still requires running on a macOS host.
  const profile = [...SEATBELT_BASE,
    '(allow mach-lookup (global-name-prefix "com.apple.system.") (global-name-prefix "com.apple.coreservices.")'
      + ' (global-name "com.apple.SecurityServer") (global-name "com.apple.bsd.dirhelper"))',
    `(allow file-read-metadata ${readOnly.map(subpath).join(' ')}${metadataAncestors.map((dir) => ` ${literal(dir)}`).join('')})`,
    `(allow file-read* ${readOnly.map(subpath).join(' ')} (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))`,
    `(allow file-write* ${subpath(sandboxDir)} (literal "/dev/null"))`,
  ].join('\n');
  return { bin: 'sandbox-exec', cwd: sandboxDir, env: isolatedEnv, args: ['-p', profile, dx, ...args] };
}

async function probeToolchains(probe: NonNullable<DioxusSandboxBuildOptions['hasBinaryFn']>): Promise<DioxusSandboxStatus['toolchains']> {
  const [dx, cargo] = await Promise.all([probe('dx'), probe('cargo')]);
  return { dx, cargo };
}

export async function getDioxusSandboxStatus(
  runtimeDataDir: string,
  options: Pick<DioxusSandboxBuildOptions, 'hasBinaryFn' | 'osSandbox'> = {},
): Promise<DioxusSandboxStatus> {
  const sandboxDir = resolveDioxusSandboxDir(runtimeDataDir);
  const [cargo, dioxus, main, toolchains, osSandbox] = await Promise.all([
    readIfExists(path.join(sandboxDir, 'Cargo.toml')),
    readIfExists(path.join(sandboxDir, 'Dioxus.toml')),
    readIfExists(path.join(sandboxDir, 'src', 'main.rs')),
    probeToolchains(options.hasBinaryFn ?? hasBinary),
    detectDioxusOsSandbox(options),
  ]);
  return { sandboxDir, initialized: Boolean(cargo && dioxus && main), toolchains, osSandbox, building: Boolean(queues.get(sandboxDir)?.builds.size) };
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

type ProcessSpec = { bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };
type ProcessOutcome = { logs: string; error?: { code: DioxusSandboxBuildError; message: string } };

function dxArgs(options: DioxusSandboxBuildOptions): string[] {
  const args = ['build', '--platform', 'web'];
  if (options.release) args.push('--release');
  return args;
}

async function runDx(dir: string, options: DioxusSandboxBuildOptions, osSandbox: DioxusOsSandbox, signal: AbortSignal, runDir: string | null): Promise<ProcessOutcome> {
  const spec = await buildOsSandboxedSpawn(process.platform === 'win32' ? 'dx.exe' : 'dx', dxArgs(options), dir, buildEnvironment(dir), { osSandbox });
  return runProcess(spec, options, options.timeoutMs ?? BUILD_TIMEOUT_MS, 'dx build', signal, runDir);
}

function runProcess(
  spec: ProcessSpec, options: DioxusSandboxBuildOptions, timeoutMs: number, label: string,
  signal: AbortSignal, runDir: string | null,
): Promise<ProcessOutcome> {
  if (signal.aborted) return Promise.resolve({ logs: '', error: { code: 'BUILD_CANCELLED', message: 'Dioxus sandbox build was cancelled' } });
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const spawnedAtMs = Date.now();
    const child = (options.spawnFn ?? spawn)(spec.bin, spec.args, {
      cwd: spec.cwd, shell: false, detached: grouped, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: spec.env,
    });
    // Best-effort PID/PGID record so a startup reaper can kill this group
    // if the daemon crashes mid-build. Removed on clean exit in `finish`;
    // if the write lands after `finish`, it removes itself immediately.
    let recordPath: string | null = null;
    if (runDir && child.pid) {
      void writeBuildRecord(runDir, child.pid, spawnedAtMs, Date.now()).then((file) => {
        recordPath = file;
        if (settled && file) removeBuildRecord(file);
      });
    }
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
      if (recordPath) removeBuildRecord(recordPath);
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
    const timer = setTimeout(() => { void stop('BUILD_TIMEOUT', `${label} exceeded ${timeoutMs} ms`); }, timeoutMs);
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.once('error', (err) => {
      error ??= { code: 'BUILD_FAILED', message: err.message };
      finish();
    });
    child.once('close', (code, killedBy) => {
      closed = true;
      if (code !== 0) error ??= { code: 'BUILD_FAILED', message: `${label} exited with ${killedBy ?? code}` };
      finish();
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function warmupMarker(dir: string, options: DioxusSandboxBuildOptions): string {
  return path.join(dir, `${WARMUP_MARKER_PREFIX}${options.release ? 'release' : 'debug'}.json`);
}

async function warmupKey(dir: string, dxVersion: string | null, options: DioxusSandboxBuildOptions): Promise<string> {
  const hash = createHash('sha256').update(`dx:${dxVersion ?? 'unknown'}\0release:${options.release === true}\0`);
  for (const name of ['Cargo.toml', 'Dioxus.toml', path.join('src', 'main.rs')]) {
    hash.update(`${name}\0${await readIfExists(path.join(dir, name)) ?? ''}\0`);
  }
  return hash.digest('hex');
}

const WARMUP_ESCAPE_HATCH = 'Set OD_DIOXUS_OS_SANDBOX=none to build without the OS sandbox (for example on an offline host).';

/**
 * bwrap builds run with no network, so Cargo's registry, the template's
 * dependency graph and dx's wasm-bindgen (cached under the sandbox's
 * `XDG_DATA_HOME`) must be populated beforehand. Warm-up runs once per
 * template + dx version, only ever compiles the daemon's own placeholder
 * component (no user code runs while the network is available), and uses
 * the same scrubbed environment as sandboxed builds (no daemon token or
 * provider keys).
 */
async function ensureWarmup(
  dir: string, options: DioxusSandboxBuildOptions, dxVersion: string | null, signal: AbortSignal, runDir: string | null,
): Promise<ProcessOutcome & { warmed: boolean }> {
  const marker = warmupMarker(dir, options);
  const key = await warmupKey(dir, dxVersion, options);
  const existing = await readIfExists(marker).then((raw) => {
    try { return raw ? (JSON.parse(raw) as { key?: unknown }).key : undefined; } catch { return undefined; }
  });
  if (existing === key) return { logs: '', warmed: false };
  await fs.rm(marker, { force: true });
  await atomicWrite(path.join(dir, 'src', 'artifact.rs'), normalizeSource(PLACEHOLDER));
  await atomicWrite(path.join(dir, 'assets', 'main.css'), DEFAULT_CSS);
  const sandboxDir = await fs.realpath(dir);
  const base = buildEnvironment(sandboxDir);
  const env = isolatedToolchainEnv(sandboxDir, base, base.HOME ?? homedir(), base.TMPDIR ?? path.join(sandboxDir, '.tmp'), false);
  await fs.mkdir(env.TMPDIR!, { recursive: true });
  const timeoutMs = Math.max(options.timeoutMs ?? 0, WARMUP_TIMEOUT_MS);
  const steps: Array<[string, string[], string]> = [
    [process.platform === 'win32' ? 'cargo.exe' : 'cargo', ['fetch'], 'cargo fetch (warm-up)'],
    [process.platform === 'win32' ? 'dx.exe' : 'dx', dxArgs(options), 'dx build (warm-up)'],
  ];
  let logs = '';
  for (const [bin, args, label] of steps) {
    const outcome = await runProcess({ bin, args, cwd: sandboxDir, env }, options, timeoutMs, label, signal, runDir);
    logs = outcome.logs;
    if (outcome.error) {
      if (outcome.error.code === 'BUILD_CANCELLED') return { ...outcome, warmed: false };
      return {
        logs, warmed: false,
        error: { code: outcome.error.code, message: `Dioxus sandbox warm-up failed: ${outcome.error.message}. ${WARMUP_ESCAPE_HATCH}` },
      };
    }
  }
  await atomicWrite(marker, JSON.stringify({ key, dxVersion, warmedAt: new Date().toISOString() }));
  return { logs, warmed: true };
}

/** Offline failures after a cache was cleaned re-arm the warm-up on the next build. */
const OFFLINE_FAILURE_PATTERN = /but --offline was specified|failed to download|could not download|unable to (?:download|install)|failed to (?:fetch|install) wasm-bindgen/i;

function projectBundleRoot(dir: string, projectId: string): string {
  return path.join(dir, 'previews', createHash('sha256').update(projectId).digest('hex'));
}

export function isDioxusSandboxBundleName(name: string | undefined): name is string {
  return typeof name === 'string' && /^bundle-[\da-f-]{36}$/.test(name);
}

export async function getDioxusSandboxPreviewDir(
  runtimeDataDir: string,
  projectId: string,
  bundleId?: string,
): Promise<string | null> {
  const root = projectBundleRoot(resolveDioxusSandboxDir(runtimeDataDir), projectId);
  const id = bundleId ?? await readIfExists(path.join(root, 'latest'));
  if (!isDioxusSandboxBundleName(id)) return null;
  const dir = path.join(root, id);
  const stat = await fs.lstat(dir).catch(() => null);
  return stat?.isDirectory() ? dir : null;
}

export interface DioxusSandboxBundleMetadata {
  /** Project-relative `.rs` file the bundle was built from; absent for inline source. */
  entry?: string;
  bundleId: string;
  builtAt: string;
}

export interface DioxusSandboxLatestBundle extends DioxusSandboxBundleMetadata {
  dir: string;
}

async function readBundleMetadata(root: string, bundleId: string): Promise<DioxusSandboxBundleMetadata | null> {
  const raw = await readIfExists(path.join(root, `${bundleId}.json`)).catch(() => undefined);
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw) as Partial<DioxusSandboxBundleMetadata> | null;
    if (!meta || meta.bundleId !== bundleId || typeof meta.builtAt !== 'string') return null;
    if (meta.entry !== undefined && typeof meta.entry !== 'string') return null;
    return { bundleId, builtAt: meta.builtAt, ...(meta.entry === undefined ? {} : { entry: meta.entry }) };
  } catch {
    return null;
  }
}

async function listBundleMetadata(root: string): Promise<DioxusSandboxBundleMetadata[]> {
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const metas = await Promise.all(names
    .filter((name) => name.endsWith('.json') && isDioxusSandboxBundleName(name.slice(0, -5)))
    .map((name) => readBundleMetadata(root, name.slice(0, -5))));
  return metas.filter((meta) => meta !== null)
    .sort((a, b) => b.builtAt.localeCompare(a.builtAt));
}

/**
 * The project's latest bundle, or — with `entry` — the newest bundle built
 * from exactly that project file. Bundles without metadata (inline source,
 * pre-metadata daemons) never match an entry.
 */
export async function getDioxusSandboxLatestBundle(
  runtimeDataDir: string, projectId: string, options: { entry?: string } = {},
): Promise<DioxusSandboxLatestBundle | null> {
  const root = projectBundleRoot(resolveDioxusSandboxDir(runtimeDataDir), projectId);
  if (options.entry === undefined) {
    const dir = await getDioxusSandboxPreviewDir(runtimeDataDir, projectId);
    if (!dir) return null;
    const bundleId = path.basename(dir);
    const meta = await readBundleMetadata(root, bundleId);
    return { dir, bundleId, builtAt: meta?.builtAt ?? '', ...(meta?.entry === undefined ? {} : { entry: meta.entry }) };
  }
  for (const meta of await listBundleMetadata(root)) {
    if (meta.entry !== options.entry) continue;
    const dir = await getDioxusSandboxPreviewDir(runtimeDataDir, projectId, meta.bundleId);
    if (dir) return { ...meta, dir };
  }
  return null;
}

async function publishBundle(dir: string, projectId: string, outputDir: string, entry: string | undefined): Promise<string> {
  const root = projectBundleRoot(dir, projectId);
  await fs.mkdir(root, { recursive: true });
  const marker = path.join(root, 'latest');
  const previous = await readIfExists(marker);
  const name = `bundle-${randomUUID()}`;
  const snapshot = path.join(root, name);
  const metadata: DioxusSandboxBundleMetadata = { ...(entry === undefined ? {} : { entry }), bundleId: name, builtAt: new Date().toISOString() };
  try {
    await fs.cp(outputDir, snapshot, { recursive: true, filter: async (entry) => {
      const stat = await fs.lstat(entry);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('Preview bundles must contain only regular files and directories');
      return true;
    } });
    await atomicWrite(path.join(root, `${name}.json`), JSON.stringify(metadata));
    await atomicWrite(marker, name);
  } catch (err) {
    await fs.rm(snapshot, { recursive: true, force: true });
    await fs.rm(path.join(root, `${name}.json`), { force: true });
    throw err;
  }
  // Bundle-swap grace (P3-3): keep the previous bundle so in-flight iframe
  // sub-resource fetches against its URL keep resolving after a rebuild.
  // P2-4: also keep the newest bundle of each entry so every file's viewer
  // can find its own preview, bounded to MAX_RETAINED_BUNDLES overall.
  const keep = new Set([name]);
  if (isDioxusSandboxBundleName(previous)) {
    keep.add(previous);
    await atomicWrite(path.join(root, 'previous'), previous);
  }
  const seenEntries = new Set<string>();
  for (const meta of await listBundleMetadata(root)) {
    if (keep.size >= MAX_RETAINED_BUNDLES) break;
    if (meta.entry === undefined || seenEntries.has(meta.entry)) continue;
    seenEntries.add(meta.entry);
    keep.add(meta.bundleId);
  }
  const entries = await fs.readdir(root).catch(() => [] as string[]);
  for (const entry of entries) {
    const bundle = entry.endsWith('.json') ? entry.slice(0, -5) : entry;
    if (!isDioxusSandboxBundleName(bundle) || keep.has(bundle)) continue;
    await fs.rm(path.join(root, entry), { recursive: true, force: true }).catch(() => {});
  }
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
  // P3-4: an external signal (HTTP client disconnect) aborts both the queued
  // wait below and the in-flight `dx` child via this controller.
  const externalSignal = options.signal;
  if (externalSignal?.aborted) {
    const message = 'Dioxus sandbox build was cancelled';
    return Promise.resolve({ ok: false, code: 'BUILD_CANCELLED', message, durationMs: 0, diagnostics: [message], logs: '' });
  }
  const onExternalAbort = () => controller.abort();
  if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  // Best-effort PID/PGID directory for the startup reaper; missing only when
  // the data root cannot be resolved, which already threw above.
  let runDir: string | null = null;
  try {
    runDir = resolveDioxusSandboxRunDir(runtimeDataDir);
  } catch {
    runDir = null;
  }
  return enqueue(dir, async () => {
    const started = Date.now();
    let logs = '';
    const failure = (code: DioxusSandboxBuildError, message: string): DioxusSandboxBuildResult => ({
      ok: false, code, message, durationMs: Date.now() - started, diagnostics: [message], logs,
    });
    try {
      // An abort that landed while queued resolves cancelled without
      // spawning the compiler or consuming the staging lock's build slot.
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox build was cancelled');
      if (options.artifact) {
        const verdict = validateDioxusArtifactSource(options.artifact.sourceRs);
        if (!verdict.ok) return failure('UNSAFE_SOURCE', verdict.message);
      }
      const toolchains = await probeToolchains(options.hasBinaryFn ?? hasBinary);
      if (!toolchains.dx) return failure('TOOLCHAIN_MISSING', 'dx CLI not found on PATH; install dioxus-cli (`cargo install dioxus-cli`)');
      if (!toolchains.cargo) return failure('TOOLCHAIN_MISSING', 'cargo not found on PATH; install the Rust toolchain');
      // P1-1: align the template's `dioxus` requirement with the installed dx.
      const dxVersion = await (options.dxVersionFn ?? (() => readDxVersion(dir)))();
      const dioxusVersion = options.dioxusVersion ?? dioxusVersionForDx(dxVersion);
      await ensureWorkspace(dir, dioxusVersion ? { dioxusVersion } : {});
      const osSandbox = await detectDioxusOsSandbox(options);
      if (osSandbox === 'bwrap') {
        const warmup = await ensureWarmup(dir, options, dxVersion, controller.signal, runDir);
        logs = warmup.logs;
        if (warmup.error) return failure(warmup.error.code, warmup.error.message);
      }
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox is shutting down');
      // A request with a new artifact owns both staged inputs. In particular,
      // missing CSS must not carry the previous project's stylesheet forward.
      if (options.artifact) await stageArtifact(dir, { ...options.artifact, css: options.artifact.css ?? DEFAULT_CSS });
      const profile = options.release ? 'release' : 'debug';
      const outputs = [path.join(dir, 'target', 'dx', CRATE, profile, 'web', 'public'), path.join(dir, 'dist')];
      // Delete only the generated site, not Cargo's incremental build state.
      // A previous successful build must not pass output checks for this one.
      for (const output of outputs) await fs.rm(output, { force: true, recursive: true });
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox is shutting down');
      const execution = await runDx(dir, options, osSandbox, controller.signal, runDir);
      logs = execution.logs;
      if (execution.error) {
        if (osSandbox === 'bwrap' && execution.error.code === 'BUILD_FAILED' && OFFLINE_FAILURE_PATTERN.test(logs)) {
          // A cleaned Cargo/dx cache cannot be refilled offline; re-warm next time.
          await fs.rm(warmupMarker(dir, options), { force: true });
          return failure('BUILD_FAILED', `${execution.error.message}. The offline toolchain cache may be incomplete; `
            + `the next build re-runs the template warm-up. ${WARMUP_ESCAPE_HATCH}`);
        }
        return failure(execution.error.code, execution.error.message);
      }
      if (controller.signal.aborted) return failure('BUILD_CANCELLED', 'Dioxus sandbox is shutting down');
      for (const output of outputs) {
        const index = await fs.lstat(path.join(output, 'index.html')).catch(() => null);
        if (!index?.isFile()) continue;
        const realOutput = await fs.realpath(output);
        if (!pathContains(await fs.realpath(dir), realOutput)) throw new Error('Built bundle escaped the sandbox');
        await prepareBundle(dir, realOutput);
        const outputDir = options.projectId === undefined ? realOutput
          : await publishBundle(dir, options.projectId, realOutput, options.artifact ? options.entry : undefined);
        const bundleId = options.projectId === undefined ? null : path.basename(outputDir);
        return { ok: true, outputDir, bundleId, durationMs: Date.now() - started, diagnostics: [], logs };
      }
      return failure('OUTPUT_MISSING', 'dx build succeeded but did not produce a web bundle');
    } catch (err) {
      return failure('BUILD_FAILED', err instanceof Error ? err.message : String(err));
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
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
