import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { request, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import type { Duplex, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { collectProcessTreePids, listProcessSnapshots, stopProcesses, terminateProcessGroup } from '@open-design/platform';
import { load } from 'cheerio';
// Wave 1: declaration-only until the package root export lands in Wave 2.
import type {
  DevPreviewSessionInfo, DevPreviewStartRequest, DevPreviewStatusResponse, DevPreviewTemplate,
} from '../../../packages/contracts/dist/api/dev-preview.js';

const LOOPBACK = '127.0.0.1';
const DEFAULT_IDLE_MS = 600_000;
const DEFAULT_GRACE_MS = 3_000;
const KILL_GRACE_MS = 1_000;
const UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 2_048;
const MAX_LOG_BYTES = 64 * 1024;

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
  template: DevPreviewTemplate, port: number, reloadPort?: number,
): { bin: string; args: string[]; env?: NodeJS.ProcessEnv } {
  const portArg = String(checkPort(port));
  switch (template) {
    case 'dx': return { bin: 'dx', args: ['serve', '--platform', 'web', '--addr', LOOPBACK, '--port', portArg] };
    case 'trunk': return { bin: 'trunk', args: ['serve', '--address', LOOPBACK, '--port', portArg] };
    case 'leptos':
      if (reloadPort === undefined || reloadPort === port) throw new RangeError('Leptos needs a separate reload port');
      return {
        bin: 'cargo', args: ['leptos', 'watch'],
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

async function waitForHttp(port: number, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const listening = await new Promise<boolean>((resolve) => {
      const probe = request({ hostname: LOOPBACK, port, method: 'GET', path: '/', signal, agent: false }, (response) => {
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
  spawnFn?: (bin: string, args: string[], options: SpawnOptions) => ChildProcess;
  allocatePortFn?: () => Promise<number>;
  readinessCheckFn?: (port: number, signal: AbortSignal) => Promise<void>;
  readinessTimeoutMs?: number;
  shutdownGraceMs?: number;
}

export interface DevPreviewProxyTarget {
  readonly upstreamPort: number;
  readonly reloadPort?: number;
  readonly proxyBasePath: string;
  readonly signal: AbortSignal;
  touch(): void;
}

export type DevPreviewStartOptions = DevPreviewStartRequest & { projectId: string; projectDir: string };
type Session = {
  info: DevPreviewSessionInfo;
  projectDir: string;
  child: ChildProcess;
  hasExited: boolean;
  exited: Promise<void>;
  controller: AbortController;
  readinessTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  termination?: Promise<void>;
  reloadPort?: number;
  snapshotLogs(): string[];
};

function captureLogs(child: ChildProcess): () => string[] {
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

export interface DevPreviewProxyService {
  /** Returns after spawning; poll status until the process is running or has failed. */
  start(options: DevPreviewStartOptions): Promise<DevPreviewSessionInfo>;
  stop(projectId: string): Promise<void>;
  status(projectId: string, projectDir: string): Promise<DevPreviewStatusResponse>;
  getRunningSession(projectId: string): DevPreviewProxyTarget | null;
  shutdownActive(options?: { graceMs?: number }): Promise<void>;
}

export function createDevPreviewProxyService({
  spawnFn = spawn,
  allocatePortFn = allocateLoopbackPort,
  readinessCheckFn = waitForHttp,
  readinessTimeoutMs = 30_000,
  shutdownGraceMs = DEFAULT_GRACE_MS,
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
    clearTimeout(session.idleTimer);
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
      reservedPorts.delete(session.info.upstreamPort);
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
    session.idleTimer = setTimeout(() => {
      void terminate(session, shutdownGraceMs).catch(() => {});
    }, session.info.idleTimeoutMs).unref();
  }

  function snapshot(session: Session): DevPreviewSessionInfo {
    return { ...session.info, recentLogs: session.snapshotLogs() };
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
      let reloadPort: number | undefined;
      let child: ChildProcess;
      try {
        reloadPort = selected === 'leptos' ? await reservePort() : undefined;
        if (closing) throw new Error('Dev preview service is shutting down');
        const spec = buildTemplateSpawnSpec(selected, port, reloadPort);
        child = spawnFn(spec.bin, spec.args, {
          cwd: projectDir, env: { ...process.env, ...spec.env },
          shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
        });
      } catch (error) {
        reservedPorts.delete(port);
        if (reloadPort !== undefined) reservedPorts.delete(reloadPort);
        throw error;
      }

      const now = Date.now();
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => { markExited = resolve; });
      const session: Session = {
        info: {
          projectId, template: selected, status: 'starting', upstreamPort: port,
          proxyBasePath: '/api/projects/' + encodeURIComponent(projectId) + '/dev-preview/app/',
          startedAt: now, lastActivityAt: now,
          idleTimeoutMs: Number.isFinite(idleTimeoutMs) ? Math.min(3_600_000, Math.max(30_000, Math.trunc(idleTimeoutMs!))) : DEFAULT_IDLE_MS,
          exitCode: null, recentLogs: [],
        },
        projectDir, child, hasExited: false, exited, controller: new AbortController(),
        ...(reloadPort !== undefined ? { reloadPort } : {}), snapshotLogs: captureLogs(child),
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
      session.readinessTimer = setTimeout(() => fail('Dev preview server did not become ready'), readinessTimeoutMs).unref();
      void Promise.resolve().then(() => readinessCheckFn(port, session.controller.signal)).then(() => {
        if (session.controller.signal.aborted) return;
        clearTimeout(session.readinessTimer);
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
    getRunningSession(projectId) {
      const session = sessions.get(projectId);
      if (closing || !session || session.info.status !== 'running' || session.controller.signal.aborted) return null;
      return {
        upstreamPort: session.info.upstreamPort, proxyBasePath: session.info.proxyBasePath, signal: session.controller.signal,
        ...(session.reloadPort !== undefined ? { reloadPort: session.reloadPort } : {}),
        touch() {
          if (session.controller.signal.aborted) return;
          session.info.lastActivityAt = Date.now();
          session.idleTimer?.refresh();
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

export function rewriteProxiedDevPreviewHtml(
  html: string, proxyBasePath: string, options: { injectBridgeScript?: string } = {},
): string {
  const prefix = proxyBasePath.replace(/\/$/, '');
  const rebase = (url: string) => /^\/(?![/\\])/.test(url) && !/^\/api(?:[/?#]|$)/i.test(url)
    && url !== prefix && !url.startsWith(prefix + '/') ? prefix + url : url;
  const $ = load(html, { sourceCodeLocationInfo: true });
  const edits: { start: number; end: number; text: string }[] = [];
  function edit(start: number, end: number, transform: (source: string) => string) {
    const source = html.slice(start, end);
    const text = transform(source);
    if (text !== source) edits.push({ start, end, text });
  }
  $('[href], [src], script').each((_index, node) => {
    const location = node.sourceCodeLocation;
    if (!location?.startTag) return;
    const attrs = 'attrs' in location
      ? location.attrs as Record<string, { startOffset: number; endOffset: number }>
      : undefined;
    for (const name of ['href', 'src']) {
      const attr = attrs?.[name];
      if (!attr) continue;
      edit(attr.startOffset, attr.endOffset, (source) => source.replace(
        /^([^=]+\s*=\s*["']?\s*)([^"'\s]+)/,
        (_match, assignment: string, url: string) => assignment + rebase(url),
      ));
    }
    const type = ($(node).attr('type') ?? '').trim().toLowerCase();
    if (node.name !== 'script' || $(node).attr('src') !== undefined || $(node).attr('data-od-dev-preview-hmr') !== undefined
      || !['', 'module', 'text/javascript', 'application/javascript'].includes(type)) return;
    edit(location.startTag.endOffset, location.endTag?.startOffset ?? html.length, (script) => script.replace(
      /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/g,
      (match, literal: string | undefined) => {
        const url = literal?.slice(1, -1);
        return literal && url && INLINE_DEV_PATH.test(url) ? literal[0] + rebase(url) + literal[0] : match;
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

const HMR_PATHS = ['/_dioxus', '/_trunk/ws', '/.well-known/trunk/ws', '/live_reload'];

/** Dioxus constructs /_dioxus in WASM, and Leptos builds its socket URL using a separate port. */
function injectHmrAdapter(html: string, session: DevPreviewProxyTarget): string {
  const $ = load(html, { sourceCodeLocationInfo: true });
  const head = $('head').get(0)?.sourceCodeLocation?.startTag?.endOffset;
  const root = $('html').get(0)?.sourceCodeLocation?.startTag?.endOffset;
  const offset = head ?? root ?? (/^\s*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0);
  const args = JSON.stringify({
    base: session.proxyBasePath, paths: HMR_PATHS, port: session.upstreamPort, reload: session.reloadPort,
  }).replace(/</g, '\\u003c');
  const script = [
    '<script data-od-dev-preview-hmr>(() => {',
    'const { base, paths, port, reload } = ' + args + ';',
    'const ws = location.protocol === "https:" ? "wss:" : "ws:";',
    'window.WebSocket = class extends window.WebSocket {',
    'constructor(input, ...protocols) {',
    'let url; try { url = new URL(input, location.href); } catch {}',
    'if (url && ["ws:", "wss:", "http:", "https:"].includes(url.protocol) && !url.username && !url.password) {',
    'const localTool = [location.hostname, "127.0.0.1", "localhost"].includes(url.hostname)',
    '&& [port, reload].includes(Number(url.port));',
    'if ((url.host === location.host || localTool) && paths.includes(url.pathname)) {',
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

const HTTP_HEADERS_IN = ['accept', 'accept-language', 'range', 'content-type', 'content-length'];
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
}

export function proxyHttpRequest(
  session: DevPreviewProxyTarget, upstreamPath: string, req: IncomingMessage, res: ServerResponse,
  options: ProxyDevPreviewHttpOptions = {},
): void {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  if (!validUpstreamPath(upstreamPath) || session.signal.aborted) {
    res.writeHead(session.signal.aborted ? 409 : 400).end();
    return;
  }
  setDevPreviewIsolationHeaders(res);
  session.touch();
  const headers = pickHeaders(req.headers, HTTP_HEADERS_IN);
  headers['accept-encoding'] = 'identity';
  if (req.method !== 'POST') delete headers['content-length'];
  const port = checkPort(session.upstreamPort);
  const localOrigin = 'http://' + LOOPBACK + ':' + port;
  const upstream = request({ hostname: LOOPBACK, port, path: upstreamPath, method: req.method, headers,
    agent: false, signal: session.signal }, (response) => {
    response.on('error', () => fail());
    const status = response.statusCode ?? 502;
    const outgoing = pickHeaders(response.headers, HTTP_HEADERS_OUT);
    if (response.headers.location && status >= 300 && status < 400) {
      try {
        const destination = new URL(response.headers.location, localOrigin + upstreamPath);
        if (destination.origin !== localOrigin) throw new Error('Off-origin dev preview redirect');
        outgoing.location = session.proxyBasePath + destination.pathname.slice(1) + destination.search + destination.hash;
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
    if (req.method === 'HEAD' || status === 204 || status === 304 || !/^text\/html(?:\s*;|\s*$)/i.test(mime)) {
      res.writeHead(status, outgoing);
      response.pipe(res);
      return;
    }
    if (status === 206 || (outgoing['content-encoding'] && outgoing['content-encoding'] !== 'identity')
      || Number(outgoing['content-length']) > MAX_HTML_BYTES) {
      fail();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    response.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_HTML_BYTES) fail();
      else chunks.push(chunk);
    });
    response.on('end', () => {
      if (res.destroyed || res.writableEnded) return;
      try {
        const html = injectHmrAdapter(rewriteProxiedDevPreviewHtml(
          Buffer.concat(chunks, bytes).toString('utf8'), session.proxyBasePath,
        ), session);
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
  if (req.method === 'POST') req.pipe(upstream);
  else upstream.end();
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
  const port = checkPort(upstreamPath.split('?')[0] === '/live_reload' ? session.reloadPort ?? session.upstreamPort : session.upstreamPort);
  const headers = pickHeaders(req.headers, WS_HEADERS_IN);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  if (req.headers.origin) headers.origin = 'http://' + LOOPBACK + ':' + port;
  const upstream = request({ hostname: LOOPBACK, port, path: upstreamPath, method: 'GET', headers, agent: false });
  let tunnel: Duplex | undefined;
  function close() {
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
