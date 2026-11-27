import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import type { Duplex, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DevPreviewSessionInfo, DevPreviewStartRequest, DevPreviewStatusResponse, DevPreviewTemplate,
} from '@open-design/contracts';
import {
  captureProcessSnapshot, collectProcessTreePids, isProcessAlive, isProcessGroupAlive, listProcessSnapshots,
  readProcessIdentities, selectOwnedProcessTree, stopProcesses, terminateProcessGroup,
} from '@open-design/platform';
import { load } from 'cheerio';

const LOOPBACK = '127.0.0.1';
const DEFAULT_IDLE_MS = 600_000;
/** Hard cap: even an open-but-idle WebSocket cannot pin Cargo forever. */
const DEFAULT_MAX_SESSION_LIFETIME_MS = 4 * 60 * 60_000;
const DEFAULT_GRACE_MS = 3_000;
const KILL_GRACE_MS = 1_000;
const UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 2_048;
const MAX_LOG_BYTES = 64 * 1024;
const READY_STALL_MS: Record<DevPreviewTemplate, number> = { dx: 120_000, trunk: 300_000, leptos: 600_000 };
const READY_HARD_LIMIT_MS = 20 * 60_000;
// OS wall-clock process ages (e.g. ps lstart) can lag the spawn clock slightly.
const SPAWN_CLOCK_TOLERANCE_MS = 2_000;
const TOOLCHAIN_ENV = [
  'PATH', 'HOME', 'USERPROFILE', 'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN',
  'TMP', 'TEMP', 'TMPDIR', 'SystemRoot', 'SystemDrive', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL',
];

function rustPreviewEnv(overrides: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of TOOLCHAIN_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return Object.assign(env, overrides);
}

export function isDevPreviewTemplate(value: unknown): value is DevPreviewTemplate {
  return value === 'dx' || value === 'trunk' || value === 'leptos';
}

async function readProjectPrefix(projectDir: string, filename: string): Promise<string> {
  // A named pipe (or a symlink swapped in during detection) must not hang status.
  const flags = fsConstants.O_RDONLY
    | (process.platform === 'win32' ? 0 : fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
  const file = await open(path.join(projectDir, filename), flags).catch(() => null);
  if (!file) return '';
  try {
    if (!(await file.stat()).isFile()) return '';
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await file.read(buffer);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function detectDevPreviewTemplate(projectDir: string): Promise<DevPreviewTemplate | null> {
  const hasFile = async (name: string) => (await stat(path.join(projectDir, name)).catch(() => null))?.isFile();
  if (await hasFile('Dioxus.toml')) return 'dx';
  if (await hasFile('Trunk.toml')) return 'trunk';
  const html = await readProjectPrefix(projectDir, 'index.html');
  if (/\bdata-trunk\b/i.test(html) && load(html, {}, false)('[data-trunk]').length) return 'trunk';
  const manifest = await readProjectPrefix(projectDir, 'Cargo.toml');
  if (/^\s*(?:\[[^\]\n]*\bleptos\b[^\]\n]*\]|["']?leptos["']?(?:\.workspace)?\s*=)/m.test(manifest)) return 'leptos';
  return null;
}

function checkPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new RangeError('invalid dev preview port');
  return port;
}

export function buildTemplateSpawnSpec(
  template: DevPreviewTemplate, port: number, reloadPort?: number, proxyBasePath?: string,
): { bin: string; args: string[]; env?: NodeJS.ProcessEnv } {
  const portArg = String(checkPort(port));
  switch (template) {
    case 'dx': return { bin: 'dx', args: ['serve', '--platform', 'web', '--addr', LOOPBACK, '--port', portArg,
      ...(proxyBasePath ? ['--base-path', proxyBasePath.replace(/^\/|\/$/g, '')] : [])] };
    case 'trunk': return { bin: 'trunk', args: ['serve', '--address', LOOPBACK, '--port', portArg,
      ...(proxyBasePath ? ['--public-url', proxyBasePath] : [])] };
    case 'leptos':
      if (reloadPort === undefined || reloadPort === port) throw new RangeError('Leptos needs a separate reload port');
      return {
        bin: 'cargo', args: ['leptos', 'watch'],
        // Keep the project's site-pkg-dir (cargo-leptos defaults to "pkg").
        // It names an output directory, not the HTTP mount path.
        env: { LEPTOS_SITE_ADDR: LOOPBACK + ':' + portArg, LEPTOS_RELOAD_PORT: String(checkPort(reloadPort)) },
      };
    default: throw new TypeError('unsupported dev preview template');
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      server.close((error) => {
        if (error || !address || typeof address === 'string') reject(error ?? new Error('Could not allocate port'));
        else resolve(address.port);
      });
    });
  });
}

async function waitForHttp(port: number, signal: AbortSignal, pathname: string): Promise<void> {
  while (!signal.aborted) {
    const listening = await new Promise<boolean>((resolve) => {
      const probe = request({ hostname: LOOPBACK, port, method: 'GET', path: pathname, signal, agent: false }, (response) => {
        // Even a build-error page proves the dev server is listening.
        response.destroy();
        resolve(true);
      });
      probe.on('error', () => resolve(false));
      probe.setTimeout(500, () => probe.destroy(new Error('Dev preview readiness probe timed out')));
      probe.end();
    });
    if (listening) return;
    await delay(200, undefined, { signal, ref: false });
  }
}

export interface DevPreviewProxyServiceOptions {
  runtimeDataDir?: string;
  spawnFn?: (bin: string, args: string[], options: SpawnOptions) => ChildProcess;
  allocatePortFn?: () => Promise<number>;
  readinessCheckFn?: (port: number, signal: AbortSignal) => Promise<void>;
  /** Override the no-progress timeout, not the hard readiness limit. */
  readinessTimeoutMs?: number;
  shutdownGraceMs?: number;
  /** Hard wall-clock cap per session, regardless of activity (default 4 hours). */
  maxSessionLifetimeMs?: number;
  /** Test seam for the OS process-identity probe (`ps` on POSIX). */
  readProcessIdentitiesFn?: typeof readProcessIdentities;
}

export interface DevPreviewProxyTarget {
  readonly upstreamPort: number;
  readonly reloadPort?: number;
  readonly proxyBasePath: string;
  readonly signal: AbortSignal;
  readonly template: DevPreviewTemplate;
  touch(): void;
  /** Returns the idempotent close callback for an accepted tunnel. */
  openWebSocket(): () => void;
}

export type DevPreviewStartOptions = DevPreviewStartRequest & { projectId: string; projectDir: string };
type Session = {
  info: DevPreviewSessionInfo;
  upstreamPort: number;
  projectDir: string;
  child: ChildProcess;
  hasExited: boolean;
  exited: Promise<void>;
  controller: AbortController;
  readinessTimer?: NodeJS.Timeout;
  hardReadinessTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  lifetimeTimer?: NodeJS.Timeout;
  termination?: Promise<void>;
  reloadPort?: number;
  activeWebSockets: number;
  processRecord?: Promise<string | undefined>;
  snapshotLogs(): string[];
};

function captureLogs(child: ChildProcess, onProgress: () => void): () => string[] {
  const entries: Array<{ line: string; bytes: number }> = [];
  const partials = new Map<Readable, string>();
  let bytes = 0;
  function add(line: string) {
    const entry = { line: line.slice(-MAX_LOG_LINE_CHARS), bytes: 0 };
    entry.bytes = Buffer.byteLength(entry.line) + 1;
    entries.push(entry);
    bytes += entry.bytes;
    while (entries.length > MAX_LOG_LINES || bytes > MAX_LOG_BYTES) bytes -= entries.shift()!.bytes;
  }
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    stream.setEncoding('utf8');
    stream.on('error', () => {});
    stream.on('data', (chunk: string) => {
      if (chunk.length) onProgress();
      const lines = (partials.get(stream) ?? '').concat(chunk).split(/\r\n|\n|\r/);
      partials.set(stream, lines.pop()!.slice(-MAX_LOG_LINE_CHARS));
      for (const line of lines) if (line) add(line);
    });
    stream.on('end', () => {
      const tail = partials.get(stream);
      if (tail) add(tail);
      partials.delete(stream);
    });
  }
  return () => {
    const lines = entries.map((entry) => entry.line).concat([...partials.values()].filter(Boolean));
    let total = 0;
    let index = lines.length;
    while (index > Math.max(0, lines.length - MAX_LOG_LINES)) {
      total += Buffer.byteLength(lines[index - 1]!) + 1;
      if (total > MAX_LOG_BYTES) break;
      index--;
    }
    return lines.slice(index);
  };
}

function waitForExit(session: Session, deadlineMs: number): Promise<boolean> {
  if (session.hasExited || deadlineMs <= 0) return Promise.resolve(session.hasExited);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), deadlineMs);
    void session.exited.then(() => { clearTimeout(timer); resolve(true); });
  });
}

interface DevPreviewProcessRecord {
  pid: number;
  pgid: number | null;
  ownerPid: number;
  startedAtMs: number;
}

function processRecordDirectory(runtimeDataDir: string): string {
  return path.join(runtimeDataDir, 'run', 'dev-preview');
}

async function recordDevPreviewProcess(
  runtimeDataDir: string, pid: number, spawnedAtMs: number, spawnReturnedAtMs: number,
  readIdentities: typeof readProcessIdentities = readProcessIdentities,
): Promise<string | undefined> {
  const pgid = process.platform === 'win32' ? null : pid;
  let identities: Awaited<ReturnType<typeof readProcessIdentities>>;
  try {
    identities = await readIdentities([pid]);
  } catch (error) {
    // Slim containers may lack `ps`. Like the Dioxus sandbox, run without a
    // crash-recovery record instead of refusing to start the preview; the
    // live session still terminates its own process group normally.
    console.warn('[dev-preview] process identity unavailable; skipping crash-recovery record', error);
    return undefined;
  }
  const identity = identities.get(pid);
  if (!identity && !isProcessAlive(pid) && !isProcessGroupAlive(pgid)) return;
  if (!identity || identity.startedAtMs === null || identity.processGroupId !== pgid || identity.ppid !== process.pid
    || identity.startedAtMs < spawnedAtMs - identity.startedAtResolutionMs - SPAWN_CLOCK_TOLERANCE_MS
    || identity.startedAtMs > spawnReturnedAtMs + SPAWN_CLOCK_TOLERANCE_MS) {
    throw new Error('Could not verify dev preview process identity');
  }
  const dir = processRecordDirectory(runtimeDataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, randomUUID() + '.json');
  const pending = file + '.tmp';
  const record: DevPreviewProcessRecord = { pid, pgid, ownerPid: process.pid, startedAtMs: identity.startedAtMs };
  try {
    await writeFile(pending, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    await rename(pending, file);
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
  return file;
}

function isDevPreviewProcessRecord(value: unknown): value is DevPreviewProcessRecord {
  if (!value || typeof value !== 'object') return false;
  const { pid, pgid, ownerPid, startedAtMs } = value as Partial<DevPreviewProcessRecord>;
  return Number.isSafeInteger(pid) && pid! > 1 && Number.isSafeInteger(ownerPid) && ownerPid! > 0
    && pid !== ownerPid && pgid === (process.platform === 'win32' ? null : pid)
    && Number.isSafeInteger(startedAtMs) && startedAtMs! > 0;
}

/** Reap only groups still led by the recorded process; never signal a bare, recycled PID/PGID. */
export async function reapLeftoverDevPreviewProcesses(runtimeDataDir: string): Promise<void> {
  const dir = processRecordDirectory(runtimeDataDir);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const results = await Promise.allSettled(entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map(async ({ name }) => {
      const file = path.join(dir, name);
      let record: unknown;
      try {
        record = JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (!isDevPreviewProcessRecord(record)) return rm(file, { force: true });
      const { pid, pgid, ownerPid, startedAtMs } = record;
      // Another daemon using this data root may still own the preview.
      if (isProcessAlive(ownerPid) || pid === process.pid) return;
      const identity = (await readProcessIdentities([pid])).get(pid);
      if (!identity) {
        if (isProcessAlive(pid) || isProcessGroupAlive(pgid)) throw new Error('Unverifiable leftover dev preview group ' + pid);
      } else if (identity.startedAtMs === null) {
        throw new Error('Unverifiable leftover dev preview process ' + pid);
      } else if (identity.startedAtMs !== startedAtMs) {
        // ps reported a different process at this PID. Drop only the record.
        return rm(file, { force: true });
      } else if (identity.processGroupId === pgid) {
        const options = { termGraceMs: DEFAULT_GRACE_MS, killGraceMs: KILL_GRACE_MS };
        if (pgid !== null) {
          const { survived } = await terminateProcessGroup(pgid, options);
          if (survived) throw new Error('Leftover dev preview group survived: ' + pgid);
        } else {
          const tree = selectOwnedProcessTree([{ ...identity, startedAtMs }], await captureProcessSnapshot());
          const { remainingPids } = await stopProcesses(tree.map((entry) => entry.pid), options);
          if (remainingPids.length) throw new Error('Leftover dev preview process tree survived: ' + pid);
        }
      } else if (isProcessAlive(pid) || isProcessGroupAlive(pgid)) {
        throw new Error('Unverifiable leftover dev preview group ' + pid);
      }
      await rm(file, { force: true });
    }));
  const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, 'Dev preview process reap failed');
}

export interface DevPreviewProxyService {
  /** Returns after spawning; poll status until the process is running or has failed. */
  start(options: DevPreviewStartOptions): Promise<DevPreviewSessionInfo>;
  stop(projectId: string): Promise<void>;
  status(projectId: string, projectDir: string): Promise<DevPreviewStatusResponse>;
  getRunningSession(projectId: string): DevPreviewProxyTarget | null;
  /** Upstream ports reserved by previews until termination is confirmed. */
  activePorts(): number[];
  shutdownActive(options?: { graceMs?: number }): Promise<void>;
}

export function createDevPreviewProxyService({
  spawnFn = spawn,
  allocatePortFn = allocateLoopbackPort,
  readinessCheckFn,
  readinessTimeoutMs,
  shutdownGraceMs = DEFAULT_GRACE_MS,
  runtimeDataDir,
  maxSessionLifetimeMs = DEFAULT_MAX_SESSION_LIFETIME_MS,
  readProcessIdentitiesFn = readProcessIdentities,
}: DevPreviewProxyServiceOptions = {}): DevPreviewProxyService {
  const sessions = new Map<string, Session>();
  const operations = new Map<string, Promise<unknown>>();
  const reservedPorts = new Set<number>();
  let closing = false;
  let shutdown: Promise<void> | undefined;

  function serial<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const work = (operations.get(projectId) ?? Promise.resolve()).then(run);
    const settled = work.catch(() => {});
    operations.set(projectId, settled);
    void settled.then(() => { if (operations.get(projectId) === settled) operations.delete(projectId); });
    return work;
  }

  async function reservePort(): Promise<number> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const port = checkPort(await allocatePortFn());
      if (reservedPorts.has(port)) continue;
      reservedPorts.add(port);
      return port;
    }
    throw new Error('Could not reserve a unique dev preview port');
  }

  function terminate(session: Session, graceMs: number, error?: string): Promise<void> {
    if (session.termination) return session.termination;
    session.info.status = error ? 'error' : 'stopped';
    if (error) session.info.error = error;
    clearTimeout(session.readinessTimer);
    delete session.readinessTimer;
    clearTimeout(session.hardReadinessTimer);
    clearTimeout(session.idleTimer);
    clearTimeout(session.lifetimeTimer);
    session.controller.abort();
    // Deferring signal delivery lets even a synchronous mock exit callback see the same termination.
    const work = Promise.resolve().then(async () => {
      const pid = session.child.pid;
      if (spawnFn === spawn && pid && process.platform !== 'win32') {
        const { survived } = await terminateProcessGroup(pid, { termGraceMs: graceMs, killGraceMs: KILL_GRACE_MS });
        if (survived) throw new Error('Could not confirm termination of dev preview process group');
      } else if (!session.hasExited) {
        if (spawnFn === spawn && pid && process.platform === 'win32') {
          // Windows has no detached POSIX process group: snapshot Cargo's descendants before killing their parent.
          const snapshot = await listProcessSnapshots().catch(() => []);
          if (!session.hasExited) {
            const result = await stopProcesses(collectProcessTreePids(snapshot, [pid]), {
              termGraceMs: graceMs, killGraceMs: KILL_GRACE_MS,
            });
            if (result.remainingPids.length) throw new Error('Could not terminate dev preview process tree');
          }
        } else {
          session.child.kill('SIGTERM');
          if (!await waitForExit(session, graceMs)) session.child.kill('SIGKILL');
        }
      }
      if (!await waitForExit(session, KILL_GRACE_MS)) throw new Error('Could not terminate dev preview process');
      const file = await session.processRecord?.catch(() => undefined);
      if (file) await rm(file, { force: true });
      reservedPorts.delete(session.upstreamPort);
      if (session.reloadPort !== undefined) reservedPorts.delete(session.reloadPort);
    });
    session.termination = work.catch((failure: unknown) => {
      session.info.status = 'error';
      session.info.error = String(failure);
      delete session.termination;
      throw failure;
    });
    return session.termination;
  }

  function armIdleTimer(session: Session) {
    if (session.controller.signal.aborted || session.activeWebSockets > 0) return;
    session.idleTimer = setTimeout(() => {
      void terminate(session, shutdownGraceMs).catch(() => {});
    }, session.info.idleTimeoutMs).unref();
  }

  function snapshot(session: Session): DevPreviewSessionInfo {
    const ports = new RegExp('\\b(?:' + [session.upstreamPort, session.reloadPort].filter(Boolean).join('|') + ')\\b', 'g');
    const redact = (text: string) => text.replace(ports, '[preview port]');
    return { ...session.info, ...(session.info.error ? { error: redact(session.info.error) } : {}),
      recentLogs: session.snapshotLogs().map(redact) };
  }

  return {
    start: ({ projectId, projectDir, template, idleTimeoutMs }) => serial(projectId, async () => {
      if (closing) throw new Error('Dev preview service is shutting down');
      if (template !== undefined && !isDevPreviewTemplate(template)) throw new TypeError('unsupported dev preview template');
      const selected = template ?? await detectDevPreviewTemplate(projectDir);
      if (!selected) throw new TypeError('No supported dev preview template was detected');
      const existing = sessions.get(projectId);
      if (existing) {
        if (!existing.controller.signal.aborted && existing.info.template === selected && existing.projectDir === projectDir) {
          return snapshot(existing);
        }
        await terminate(existing, shutdownGraceMs, existing.info.error);
      }

      const port = await reservePort();
      const proxyBasePath = '/api/projects/' + encodeURIComponent(projectId) + '/dev-preview/app/';
      let reloadPort: number | undefined;
      let child: ChildProcess;
      let spawnedAtMs: number;
      let spawnReturnedAtMs: number;
      try {
        reloadPort = selected === 'leptos' ? await reservePort() : undefined;
        if (closing) throw new Error('Dev preview service is shutting down');
        const spec = buildTemplateSpawnSpec(selected, port, reloadPort, proxyBasePath);
        spawnedAtMs = Date.now();
        child = spawnFn(spec.bin, spec.args, {
          cwd: projectDir, env: rustPreviewEnv(spec.env),
          shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
        });
        spawnReturnedAtMs = Date.now();
      } catch (error) {
        reservedPorts.delete(port);
        if (reloadPort !== undefined) reservedPorts.delete(reloadPort);
        throw error;
      }

      const now = Date.now();
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => { markExited = resolve; });
      const snapshotLogs = captureLogs(child, () => session.readinessTimer?.refresh());
      const session: Session = {
        info: {
          projectId, template: selected, status: 'starting', proxyBasePath,
          startedAt: now, lastActivityAt: now,
          idleTimeoutMs: Number.isFinite(idleTimeoutMs) ? Math.min(3_600_000, Math.max(30_000, Math.trunc(idleTimeoutMs!))) : DEFAULT_IDLE_MS,
          exitCode: null, recentLogs: [],
        },
        projectDir, child, hasExited: false, exited, controller: new AbortController(), upstreamPort: port,
        activeWebSockets: 0, ...(reloadPort !== undefined ? { reloadPort } : {}), snapshotLogs,
      };
      sessions.set(projectId, session);
      const fail = (error: string) => {
        if (!session.controller.signal.aborted) void terminate(session, shutdownGraceMs, error).catch(() => {});
      };
      child.once('exit', (code, signal) => {
        session.hasExited = true;
        session.info.exitCode = code;
        markExited();
        fail('Dev preview server exited (' + (code ?? signal ?? 'unknown') + ')');
      });
      child.on('error', (error) => {
        if (!child.pid) { session.hasExited = true; markExited(); }
        fail(error.message);
      });
      if (runtimeDataDir !== undefined && child.pid) {
        session.processRecord = recordDevPreviewProcess(
          runtimeDataDir, child.pid, spawnedAtMs, spawnReturnedAtMs, readProcessIdentitiesFn,
        );
        try {
          await session.processRecord;
        } catch (error) {
          await terminate(session, shutdownGraceMs, 'Could not persist dev preview process record');
          throw error;
        }
      }
      if (session.controller.signal.aborted) return snapshot(session);
      if (Number.isFinite(maxSessionLifetimeMs) && maxSessionLifetimeMs > 0) {
        session.lifetimeTimer = setTimeout(() => {
          void terminate(session, shutdownGraceMs, 'Dev preview session reached its maximum lifetime; start it again')
            .catch(() => {});
        }, Math.min(maxSessionLifetimeMs, 2_147_483_647)).unref();
      }
      session.readinessTimer = setTimeout(() => fail('Dev preview server did not become ready (no compiler progress)'),
        readinessTimeoutMs ?? READY_STALL_MS[selected]).unref();
      session.hardReadinessTimer = setTimeout(() => fail('Dev preview server did not become ready (time limit)'),
        READY_HARD_LIMIT_MS).unref();
      void Promise.resolve().then(() => readinessCheckFn
        ? readinessCheckFn(port, session.controller.signal)
        : waitForHttp(port, session.controller.signal, selected === 'leptos' ? '/' : proxyBasePath)).then(() => {
        if (session.controller.signal.aborted) return;
        clearTimeout(session.readinessTimer);
        delete session.readinessTimer;
        clearTimeout(session.hardReadinessTimer);
        session.info.status = 'running';
        session.info.lastActivityAt = Date.now();
        armIdleTimer(session);
      }, (error: unknown) => fail(String(error)));
      return snapshot(session);
    }),
    stop: (projectId) => serial(projectId, async () => {
      const session = sessions.get(projectId);
      if (session) await terminate(session, shutdownGraceMs, session.info.error);
    }),
    status: async (projectId, projectDir) => {
      const detectedTemplate = await detectDevPreviewTemplate(projectDir);
      const session = sessions.get(projectId);
      return { active: !!session && !session.controller.signal.aborted, detectedTemplate, session: session ? snapshot(session) : null };
    },
    activePorts: () => [...reservedPorts],
    getRunningSession(projectId) {
      const session = sessions.get(projectId);
      if (closing || !session || session.info.status !== 'running' || session.controller.signal.aborted) return null;
      const touch = () => {
        if (session.controller.signal.aborted) return;
        session.info.lastActivityAt = Date.now();
        if (session.activeWebSockets === 0) session.idleTimer?.refresh();
      };
      return {
        upstreamPort: session.upstreamPort, proxyBasePath: session.info.proxyBasePath, signal: session.controller.signal,
        template: session.info.template,
        ...(session.reloadPort !== undefined ? { reloadPort: session.reloadPort } : {}),
        touch,
        openWebSocket() {
          ++session.activeWebSockets;
          clearTimeout(session.idleTimer);
          delete session.idleTimer;
          touch();
          let closed = false;
          return () => {
            if (closed) return;
            closed = true;
            --session.activeWebSockets;
            touch();
            armIdleTimer(session);
          };
        },
      };
    },
    shutdownActive({ graceMs = shutdownGraceMs } = {}) {
      if (shutdown) return shutdown;
      closing = true;
      shutdown = (async () => {
        const stopping = [...sessions.values()].map((session) => terminate(session, graceMs, session.info.error));
        const results = await Promise.allSettled([...stopping, ...operations.values()]);
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), 'Dev preview shutdown failed');
      })();
      return shutdown;
    },
  };
}

const INLINE_DEV_PATH = /^\/(?:assets\/|wasm\/|pkg\/|_dioxus(?=$|[/?#])|_trunk\/|\.well-known\/trunk\/|[\w.-]+\.(?:m?js|css|wasm)(?=$|[?#]))/i;
const APP_API_PATH = /^\/api\/(?!projects(?:[/?#]|$))/i;

export function rewriteProxiedDevPreviewHtml(
  html: string, proxyBasePath: string, options: { injectBridgeScript?: string; mountedBasePath?: string } = {},
): string {
  const prefix = proxyBasePath.replace(/\/$/, '');
  // A scoped document is served under `<mount>/s-<token>/`, but the dev server
  // emits URLs under its own mount; move those under the scoped prefix too.
  const mounted = options.mountedBasePath && options.mountedBasePath !== prefix + '/' ? options.mountedBasePath : undefined;
  const isMounted = (url: string) => mounted !== undefined && url.startsWith(mounted) && !url.startsWith(prefix + '/');
  const rebase = (url: string) => isMounted(url) ? prefix + '/' + url.slice(mounted!.length)
    : /^\/(?![/\\])/.test(url) && !/^\/api\/projects(?:[/?#]|$)/i.test(url)
    && url !== prefix && !url.startsWith(prefix + '/') ? prefix + url : url;
  const rebaseCss = (css: string) => css.replace(
    /\burl\(\s*(?:(["'])(\/[^"']*)\1|(\/[^\s)]+))\s*\)/gi,
    (match, _quote: string | undefined, quoted: string | undefined, unquoted: string | undefined) => {
      const url = quoted ?? unquoted!;
      return match.replace(url, rebase(url));
    },
  );
  // srcset candidates consume a URL token first, then optional descriptors
  // up to the next comma. The URL itself may contain commas (e.g. data:).
  const rebaseSrcset = (srcset: string) => srcset.replace(
    /(^|,)(\s*)([^\s,]+(?:,[^\s,]+)*)([^,]*)/g,
    (_match, comma: string, space: string, url: string, descriptors: string) => comma + space + rebase(url) + descriptors,
  );
  const $ = load(html, { sourceCodeLocationInfo: true });
  const edits: { start: number; end: number; text: string }[] = [];
  function edit(start: number, end: number, transform: (source: string) => string) {
    const source = html.slice(start, end);
    const text = transform(source);
    if (text !== source) edits.push({ start, end, text });
  }
  $('[href], [src], [srcset], [style], form[action], style, script').each((_index, node) => {
    const location = node.sourceCodeLocation;
    if (!location?.startTag) return;
    const attrs = 'attrs' in location
      ? location.attrs as Record<string, { startOffset: number; endOffset: number }>
      : undefined;
    for (const name of ['href', 'src', 'srcset', 'style', 'action']) {
      const attr = attrs?.[name];
      if (!attr) continue;
      edit(attr.startOffset, attr.endOffset, (source) => source.replace(
        /^([^=]+=\s*)(?:"([^"]*)"|'([^']*)'|([^\s]+))$/,
        (_match, assignment: string, double: string | undefined, single: string | undefined, bare: string | undefined) => {
          const value = double ?? single ?? bare!;
          const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
          const rewritten = name === 'style' ? rebaseCss(value) : name === 'srcset' ? rebaseSrcset(value)
            : value.replace(/^\s*\S+/, (url) => url.replace(/\S+/, rebase));
          return assignment + quote + rewritten + quote;
        },
      ));
    }
    if (node.name === 'style') {
      edit(location.startTag.endOffset, location.endTag?.startOffset ?? html.length, rebaseCss);
    }
    const type = ($(node).attr('type') ?? '').trim().toLowerCase();
    if (node.name !== 'script' || $(node).attr('src') !== undefined || $(node).attr('data-od-dev-preview-hmr') !== undefined
      || !['', 'module', 'text/javascript', 'application/javascript'].includes(type)) return;
    edit(location.startTag.endOffset, location.endTag?.startOffset ?? html.length, (script) => script.replace(
      /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/g,
      (match, literal: string | undefined) => {
        const url = literal?.slice(1, -1);
        return literal && url && (INLINE_DEV_PATH.test(url) || APP_API_PATH.test(url) || isMounted(url))
          ? literal[0] + rebase(url) + literal[0] : match;
      },
    ));
  });
  if (options.injectBridgeScript) {
    const offset = $('head').get(0)?.sourceCodeLocation?.endTag?.startOffset
      ?? $('body').get(0)?.sourceCodeLocation?.endTag?.startOffset ?? html.length;
    edits.push({ start: offset, end: offset, text: options.injectBridgeScript });
  }
  let cursor = 0;
  const output: string[] = [];
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    output.push(html.slice(cursor, start), text);
    cursor = end;
  }
  output.push(html.slice(cursor));
  return output.join('');
}

const HMR_PATHS = ['/_dioxus', '/_dioxus/build_status', '/_trunk/ws', '/.well-known/trunk/ws', '/live_reload'];

/** Dioxus constructs /_dioxus in WASM, and Leptos builds its socket URL using a separate port. */
function injectHmrAdapter(html: string, session: DevPreviewProxyTarget, base: string): string {
  const $ = load(html, { sourceCodeLocationInfo: true });
  const head = $('head').get(0)?.sourceCodeLocation?.startTag?.endOffset;
  const root = $('html').get(0)?.sourceCodeLocation?.startTag?.endOffset;
  const offset = head ?? root ?? (/^\s*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0);
  const args = JSON.stringify({
    base, paths: HMR_PATHS, leptos: session.template === 'leptos',
  }).replace(/</g, '\\u003c');
  const script = [
    '<script data-od-dev-preview-hmr>(() => {',
    'const { base, paths, leptos } = ' + args + ';',
    // Leptos server functions may build root-relative requests from WASM.
    // Keep them on the preview route without allowing /api on its origin.
    'if (leptos) {',
    'const fetch = window.fetch.bind(window);',
    'window.fetch = (input, init) => {',
    'let url; try { url = new URL(input instanceof Request ? input.url : input, location.href); } catch {}',
    'if (url && url.origin === location.origin && url.pathname.startsWith("/api/")',
    '&& !/^\\/api\\/projects(?:\\/|$)/i.test(url.pathname)) {',
    'url.pathname = base + url.pathname.slice(1);',
    'if (input instanceof Request) {',
    'const source = new Request(input, init);',
    'input = new Request(url, { method: source.method, headers: source.headers, body: source.body,',
    'mode: source.mode === "navigate" ? "same-origin" : source.mode, credentials: source.credentials,',
    'cache: source.cache, redirect: source.redirect, referrer: source.referrer, referrerPolicy: source.referrerPolicy,',
    'integrity: source.integrity, keepalive: source.keepalive, signal: source.signal, duplex: source.duplex });',
    'init = undefined;',
    '} else input = url;',
    '}',
    'return fetch(input, init);',
    '};',
    '}',
    'const ws = location.protocol === "https:" ? "wss:" : "ws:";',
    'window.WebSocket = class extends window.WebSocket {',
    'constructor(input, ...protocols) {',
    'let url; try { url = new URL(input, location.href); } catch {}',
    'if (url && ["ws:", "wss:", "http:", "https:"].includes(url.protocol) && !url.username && !url.password) {',
    'const localTool = [location.hostname, "127.0.0.1", "localhost"].includes(url.hostname);',
    'if (localTool && paths.includes(url.pathname)) {',
    'input = ws + "//" + location.host + base + url.pathname.slice(1) + url.search;',
    '}',
    'if (typeof input === "string" && input.startsWith(ws + "//" + location.host + base)) {',
    'const target = new URL(input); const scope = new URLSearchParams(location.search);',
    'for (const key of ["workspaceId", "workspaceMemberId"]) {',
    'if (!target.searchParams.has(key) && scope.has(key)) target.searchParams.set(key, scope.get(key));',
    '}',
    'input = target.href;',
    '}',
    '}',
    'super(input, ...protocols);',
    '}',
    '};',
    '})()</script>',
  ].join('\n');
  return html.slice(0, offset) + script + html.slice(offset);
}

const HTTP_HEADERS_IN = ['accept', 'accept-language', 'range', 'content-type', 'content-length', 'content-encoding'];
const HTTP_HEADERS_OUT = ['content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges'];
const WS_HEADERS_IN = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions'];
const WS_HEADERS_OUT = ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions'];
const PREVIEW_HEADERS = {
  'Document-Isolation-Policy': 'isolate-and-credentialless',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function setDevPreviewIsolationHeaders(res: ServerResponse): void {
  for (const [key, value] of Object.entries(PREVIEW_HEADERS)) res.setHeader(key, value);
  res.removeHeader('Content-Security-Policy');
  res.removeHeader('Content-Security-Policy-Report-Only');
}

function pickHeaders(headers: IncomingHttpHeaders, keys: string[]): IncomingHttpHeaders {
  const nominated = (headers.connection ?? '').toLowerCase().split(',').map((token) => token.trim());
  const result: IncomingHttpHeaders = {};
  for (const key of keys) {
    const value = headers[key];
    if (value !== undefined && !nominated.includes(key)) result[key] = value;
  }
  return result;
}

function validUpstreamPath(upstreamPath: string): boolean {
  // Only an origin-form request target, never a second host, fragment, or header text.
  return upstreamPath.startsWith('/') && !upstreamPath.startsWith('//') && !/[\\#\x00-\x20\x7f-\uffff]/u.test(upstreamPath);
}

export interface ProxyDevPreviewHttpOptions {
  applyPreviewBridge?: (html: string, mime: string) => string | Buffer;
  /**
   * The browser-visible mount, e.g. `<proxyBasePath>s-<token>/` for a
   * path-scoped team preview. HTML, JS, and redirects are rebased onto it so
   * sub-resources keep the scope segment. Defaults to `proxyBasePath`.
   */
  publicBasePath?: string;
  /** Bound for streamed POST bodies (bytes). */
  maxRequestBodyBytes?: number;
}

export const DEV_PREVIEW_MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SCRIPT_REWRITE_BYTES = 8 * 1024 * 1024;

function mountedUpstreamPath(session: DevPreviewProxyTarget, upstreamPath: string): string {
  return session.template === 'dx' || session.template === 'trunk'
    ? session.proxyBasePath + upstreamPath.slice(1) : upstreamPath;
}

export function proxyHttpRequest(
  session: DevPreviewProxyTarget, upstreamPath: string, req: IncomingMessage, res: ServerResponse,
  options: ProxyDevPreviewHttpOptions = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  if (!validUpstreamPath(upstreamPath) || session.signal.aborted) {
    res.writeHead(session.signal.aborted ? 409 : 400).end();
    return;
  }
  setDevPreviewIsolationHeaders(res);
  const maxBodyBytes = options.maxRequestBodyBytes ?? DEV_PREVIEW_MAX_REQUEST_BODY_BYTES;
  if (req.method === 'POST' && Number(req.headers['content-length']) > maxBodyBytes) {
    res.writeHead(413, { Connection: 'close' }).end();
    return;
  }
  session.touch();
  const publicBasePath = options.publicBasePath ?? session.proxyBasePath;
  const scoped = publicBasePath !== session.proxyBasePath;
  const headers = pickHeaders(req.headers, HTTP_HEADERS_IN);
  headers['accept-encoding'] = 'identity';
  if (req.method !== 'POST') delete headers['content-length'];
  const port = checkPort(session.upstreamPort);
  const localOrigin = 'http://' + LOOPBACK + ':' + port;
  const mountedPath = mountedUpstreamPath(session, upstreamPath);
  const upstream = request({ hostname: LOOPBACK, port, path: mountedPath, method: req.method, headers,
    agent: false, signal: session.signal }, (response) => {
    response.on('error', () => fail());
    const status = response.statusCode ?? 502;
    const outgoing = pickHeaders(response.headers, HTTP_HEADERS_OUT);
    if (response.headers.location && status >= 300 && status < 400) {
      try {
        const destination = new URL(response.headers.location, localOrigin + mountedPath);
        if (destination.origin !== localOrigin) throw new Error('Off-origin dev preview redirect');
        const pathname = destination.pathname.startsWith(session.proxyBasePath)
          ? publicBasePath + destination.pathname.slice(session.proxyBasePath.length)
          : publicBasePath + destination.pathname.slice(1);
        outgoing.location = pathname + destination.search + destination.hash;
      } catch {
        fail();
        return;
      }
    }
    if (/(?:\.|%2e)wasm$/i.test(upstreamPath.split('?', 1)[0]!)) {
      outgoing['content-type'] = 'application/wasm';
    }
    const mime = outgoing['content-type'] ?? 'application/octet-stream';
    outgoing['content-type'] = mime;
    const isHtml = /^text\/html(?:\s*;|\s*$)/i.test(mime);
    // A scoped document's scripts may name the dev server's absolute mount;
    // rebase those onto the scope segment as well.
    const isScript = scoped && /^(?:text|application)\/(?:javascript|ecmascript)(?:\s*;|\s*$)/i.test(mime);
    if (req.method === 'HEAD' && (isHtml || isScript)) delete outgoing['content-length'];
    if (req.method === 'HEAD' || status === 204 || status === 304 || (!isHtml && !isScript)) {
      res.writeHead(status, outgoing);
      response.pipe(res);
      return;
    }
    const limit = isHtml ? MAX_HTML_BYTES : MAX_SCRIPT_REWRITE_BYTES;
    if (status === 206 || (outgoing['content-encoding'] && outgoing['content-encoding'] !== 'identity')
      || Number(outgoing['content-length']) > limit) {
      fail();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    response.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limit) fail();
      else chunks.push(chunk);
    });
    response.on('end', () => {
      if (res.destroyed || res.writableEnded) return;
      try {
        const text = Buffer.concat(chunks, bytes).toString('utf8');
        if (!isHtml) {
          const script = text.split(session.proxyBasePath).join(publicBasePath);
          outgoing['content-length'] = String(Buffer.byteLength(script));
          res.writeHead(status, outgoing).end(script);
          return;
        }
        const html = injectHmrAdapter(rewriteProxiedDevPreviewHtml(text, publicBasePath, {
          mountedBasePath: session.proxyBasePath,
        }), session, publicBasePath);
        const body = options.applyPreviewBridge?.(html, mime) ?? html;
        outgoing['content-type'] = 'text/html; charset=utf-8';
        outgoing['content-length'] = String(Buffer.byteLength(body));
        delete outgoing['content-encoding'];
        res.writeHead(status, outgoing).end(body);
      } catch {
        fail();
      }
    });
  });
  function fail() {
    upstream.destroy();
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Dev preview upstream unavailable');
  }
  upstream.on('error', fail);
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, fail);
  res.on('close', () => upstream.destroy());
  if (req.method === 'POST') {
    // Forward the request body byte-for-byte (no JSON re-encoding), bounded.
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBodyBytes) {
        req.unpipe(upstream);
        upstream.destroy();
        if (!res.headersSent && !res.writableEnded) res.writeHead(413, { Connection: 'close' }).end();
      }
    });
    req.pipe(upstream);
  } else upstream.end();
}

export function proxyWebSocketUpgrade(
  session: DevPreviewProxyTarget, upstreamPath: string, req: IncomingMessage, socket: Duplex, head: Buffer,
): void {
  const key = req.headers['sec-websocket-key'];
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' || !validUpstreamPath(upstreamPath)
    || typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) || req.headers['sec-websocket-version'] !== '13'
    || session.signal.aborted) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  session.touch();
  const pathname = upstreamPath.split('?', 1)[0];
  const port = checkPort(pathname === '/live_reload' ? session.reloadPort ?? session.upstreamPort : session.upstreamPort);
  const headers = pickHeaders(req.headers, WS_HEADERS_IN);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  if (req.headers.origin) headers.origin = 'http://' + LOOPBACK + ':' + port;
  // dx keeps its devtools router at the upstream root, outside the native
  // static app mount. Trunk mounts its reload endpoint under the public URL.
  const dioxusDevtools = session.template === 'dx' && (pathname === '/_dioxus' || pathname?.startsWith('/_dioxus/'));
  const upstream = request({ hostname: LOOPBACK, port, path: dioxusDevtools ? upstreamPath : mountedUpstreamPath(session, upstreamPath),
    method: 'GET', headers, agent: false });
  let tunnel: Duplex | undefined;
  let onTunnelClosed: (() => void) | undefined;
  function close() {
    onTunnelClosed?.();
    session.signal.removeEventListener('abort', close);
    upstream.destroy();
    tunnel?.destroy();
    socket.destroy();
  }
  function fail() {
    if (!socket.destroyed && !socket.writableEnded && !tunnel) {
      upstream.destroy();
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    } else close();
  }
  session.signal.addEventListener('abort', close, { once: true });
  socket.once('close', close);
  socket.on('error', close);
  upstream.on('error', fail);
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, fail);
  upstream.on('response', (response) => { response.destroy(); fail(); });
  upstream.on('upgrade', (response, peer, peerHead) => {
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    if (response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket'
      || response.headers['sec-websocket-accept'] !== accept || socket.destroyed) {
      peer.destroy();
      fail();
      return;
    }
    tunnel = peer;
    onTunnelClosed = session.openWebSocket();
    peer.setTimeout(0);
    peer.once('close', close);
    peer.on('error', close);
    const responseHeaders = {
      ...pickHeaders(response.headers, WS_HEADERS_OUT), ...PREVIEW_HEADERS, Connection: 'Upgrade', Upgrade: 'websocket',
    };
    socket.write('HTTP/1.1 101 ' + STATUS_CODES[101] + '\r\n' + Object.entries(responseHeaders)
      .map(([key, value]) => key + ': ' + value + '\r\n').join('') + '\r\n');
    if (peerHead.length) socket.write(peerHead);
    if (head.length) peer.write(head);
    socket.on('data', () => session.touch());
    peer.on('data', () => session.touch());
    socket.pipe(peer);
    peer.pipe(socket);
  });
  upstream.end();
}
