import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type OutgoingHttpHeaders, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestWithWorkspaceNavigationScope } from '../src/collab/workspace-resource-mutation.js';
import {
  buildTemplateSpawnSpec, createDevPreviewProxyService, detectDevPreviewTemplate, proxyHttpRequest,
  reapLeftoverDevPreviewProcesses, rewriteProxiedDevPreviewHtml,
} from '../src/dev-preview-proxy.js';
import { projectPoweredPreviewHostname } from '../src/http/powered-preview-origin.js';
import { mintPreviewPathScope } from '../src/http/preview-path-scope.js';
import {
  createDevPreviewUpgradeHandler, hasDevPreviewRefererScope, registerDevPreviewRoutes, rejectUnclaimedUpgrade, skipDevPreviewAppBodies,
} from '../src/routes/dev-preview.js';

const projectId = 'p1';
const api = '/api/projects/' + projectId + '/dev-preview';
const base = api + '/app/';
let projectDir: string;

beforeEach(async () => {
  projectDir = await mkdtemp(path.join(os.tmpdir(), 'od-dev-preview-'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(projectDir, { recursive: true, force: true });
});

class MockChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((signal: NodeJS.Signals) => {
    if (!this.ignoreTerm || signal === 'SIGKILL') this.emit('exit', null, signal);
    return true;
  });
  constructor(private readonly ignoreTerm = false) { super(); }
  asChild(): ChildProcess { return this as unknown as ChildProcess; }
}

describe('dev preview template detection', () => {
  it.each([
    ['Dioxus.toml', '', 'dx'],
    ['Trunk.toml', '', 'trunk'],
    ['index.html', '<link data-trunk rel="rust">', 'trunk'],
    ['Cargo.toml', '[package.metadata.leptos]\nsite-root = "target/site"', 'leptos'],
    ['Cargo.toml', '[dependencies]\nleptos = "0.8"', 'leptos'],
    ['Cargo.toml', '[dependencies]\nleptos.workspace = true', 'leptos'],
    ['Cargo.toml', '# leptos\n[package]\nname = "not-leptos"', null],
  ])('detects %s (%s) as %s', async (file, content, template) => {
    await writeFile(path.join(projectDir, file), content);
    expect(await detectDevPreviewTemplate(projectDir)).toBe(template);
  });

  it('prioritizes Dioxus over Trunk and Leptos at the project root', async () => {
    await Promise.all(['Dioxus.toml', 'Trunk.toml', 'Cargo.toml'].map((file) =>
      writeFile(path.join(projectDir, file), 'leptos = "0.8"')));
    expect(await detectDevPreviewTemplate(projectDir)).toBe('dx');
  });

  it('builds only controlled loopback templates', () => {
    expect(buildTemplateSpawnSpec('dx', 1234, undefined, base)).toEqual({
      bin: 'dx', args: ['serve', '--platform', 'web', '--addr', '127.0.0.1', '--port', '1234', '--base-path', base.slice(1, -1)],
    });
    expect(buildTemplateSpawnSpec('trunk', 1234, undefined, base)).toEqual({
      bin: 'trunk', args: ['serve', '--address', '127.0.0.1', '--port', '1234', '--public-url', base],
    });
    expect(buildTemplateSpawnSpec('leptos', 1234, 1235)).toEqual({
      bin: 'cargo', args: ['leptos', 'watch'], env: { LEPTOS_SITE_ADDR: '127.0.0.1:1234', LEPTOS_RELOAD_PORT: '1235' },
    });
    expect(() => buildTemplateSpawnSpec('arbitrary' as 'dx', 1234)).toThrow('unsupported');
    expect(() => buildTemplateSpawnSpec('dx', -1)).toThrow('invalid dev preview port');
  });
});

describe('live preview HTML rewriting', () => {
  it('rebases generated roots and app APIs without changing external, data, or daemon project URLs', () => {
    const html = [
      '<!doctype html><html><head><!-- <script src="/assets/comment.js"></script> -->',
      '<link href="/assets/site.css"><link href=/pkg/p.wasm><script src=\'/bundle.js\'></script>',
      '<base href="/"><style>body{background:url(/assets/bg.png)}</style>',
      '<script type="module">const tag = "</head>"; const ws = "/_dioxus"; boot(\'/wasm/p.wasm\');',
      '// "/assets/comment.js"',
      'fetch("/api/save"); fetch("/api/projects/p1"); import "https://remote.test/asset.js"; </script>',
      '<script type="application/json">{"src":"/assets/data.js"}</script>',
      '</head><body><img src="data:image/png;base64,y"><img src="//external.test/p.png">',
      '<form action="/api/write"><img srcset="/one.webp 1x, data:image/png;base64,y 2x, /three.webp 3x"',
      " style=\"background:url('/assets/page.png')\"></form>",
      '<img src="' + base + 'assets/current.png"><img src="relative.png"></body></html>',
    ].join('\n');
    const bridge = '<script>window.testBridge = true;</script>';
    const output = rewriteProxiedDevPreviewHtml(html, base, { injectBridgeScript: bridge });
    for (const rel of ['assets/site.css', 'pkg/p.wasm', 'bundle.js', '_dioxus', 'wasm/p.wasm', 'assets/current.png',
      'api/save', 'api/write', 'one.webp', 'three.webp', 'assets/bg.png', 'assets/page.png']) {
      expect(output.split(base + rel)).toHaveLength(2);
    }
    expect(output).toContain('<base href="' + base + '">');
    for (const kept of ['/assets/comment.js', 'fetch("/api/projects/p1")', 'https://remote.test/asset.js',
      '/assets/data.js', 'data:image/png;base64,y', '//external.test/p.png', 'src="relative.png"']) {
      expect(output).toContain(kept);
    }
    expect(output).toContain(bridge + '</head><body>');
    expect(output).toContain('const tag = "</head>"');
    expect(rewriteProxiedDevPreviewHtml(output, base)).toBe(output);
  });

  it('injects the bridge before the real body close if there is no explicit head', () => {
    const bridge = '<script>install()</script>';
    expect(rewriteProxiedDevPreviewHtml('<body><p>preview</p></body>', base, { injectBridgeScript: bridge }))
      .toBe('<body><p>preview</p>' + bridge + '</body>');
  });
});

describe('dev preview process lifecycle', () => {
  it('serializes duplicate starts and tears down the old child before switching template', async () => {
    const children = [new MockChild(), new MockChild()];
    const spawnFn = vi.fn().mockReturnValueOnce(children[0]!.asChild()).mockReturnValueOnce(children[1]!.asChild());
    const allocatePortFn = vi.fn().mockResolvedValueOnce(6301).mockResolvedValueOnce(6302);
    const service = createDevPreviewProxyService({ spawnFn, allocatePortFn, readinessCheckFn: async () => {} });
    try {
      const options = { projectId, projectDir, template: 'dx' as const };
      const [first, second] = await Promise.all([service.start(options), service.start(options)]);
      expect(first.startedAt).toBe(second.startedAt);
      expect(first).not.toHaveProperty('upstreamPort');
      expect(spawnFn).toHaveBeenCalledExactlyOnceWith('dx',
        ['serve', '--platform', 'web', '--addr', '127.0.0.1', '--port', '6301', '--base-path', base.slice(1, -1)],
        expect.objectContaining({ cwd: projectDir, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }));
      expect(await service.start({ ...options, template: 'trunk' })).toMatchObject({ template: 'trunk' });
      expect(children[0]!.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await expect(service.start({ ...options, template: 'sh -c cargo' as 'dx' })).rejects.toThrow('unsupported');
      expect(spawnFn).toHaveBeenCalledTimes(2);
    } finally {
      await service.shutdownActive();
    }
    expect(children[1]!.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(service.getRunningSession(projectId)).toBeNull();
  });

  it('clamps idle timeout, refreshes on touch, then escalates shutdown after the grace period', async () => {
    vi.useFakeTimers();
    const child = new MockChild(true);
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301, readinessCheckFn: async () => {}, shutdownGraceMs: 50,
    });
    const info = await service.start({ projectId, projectDir, template: 'dx', idleTimeoutMs: 1 });
    expect(info.idleTimeoutMs).toBe(30_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(child.kill).not.toHaveBeenCalled();
    const target = service.getRunningSession(projectId)!;
    target.touch();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(target.signal.aborted).toBe(true);
    const shutdown = service.shutdownActive();
    await vi.advanceTimersByTimeAsync(49);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(await service.status(projectId, projectDir)).toMatchObject({ active: false, session: { status: 'stopped' } });
  });

  it('times out a non-ready child and retains only a bounded log tail', async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301,
      readinessCheckFn: () => new Promise(() => {}), readinessTimeoutMs: 100,
    });
    await service.start({ projectId, projectDir, template: 'dx' });
    child.stdout.write(Array.from({ length: 400 }, (_, i) => 'log ' + i + '\n').join(''));
    child.stderr.write('🎨'.repeat(50_000) + '\nlast message');
    await vi.advanceTimersByTimeAsync(99);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    const state = await service.status(projectId, projectDir);
    expect(state).toMatchObject({ active: false, session: { status: 'error', error: expect.stringContaining('ready') } });
    const logs = state.session!.recentLogs;
    expect(logs.length).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(logs.join('\n'))).toBeLessThanOrEqual(64 * 1024);
    expect(logs.at(-1)).toBe('last message');
    await service.shutdownActive();
  });

  it('starts without a crash-recovery record when ps is unavailable (F8)', async () => {
    const child = new MockChild();
    Object.defineProperty(child, 'pid', { value: 424_242 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const readProcessIdentitiesFn = vi.fn(async () => {
      throw Object.assign(new Error('spawn ps ENOENT'), { code: 'ENOENT' });
    });
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301, readinessCheckFn: async () => {},
      runtimeDataDir: projectDir, readProcessIdentitiesFn,
    });
    try {
      const info = await service.start({ projectId, projectDir, template: 'dx' });
      expect(info.status).toBe('starting');
      expect(readProcessIdentitiesFn).toHaveBeenCalledWith([424_242]);
      await vi.waitFor(() => expect(service.getRunningSession(projectId)).not.toBeNull());
      await expect(readdir(path.join(projectDir, 'run', 'dev-preview'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('process identity unavailable'), expect.any(Error));
    } finally {
      warn.mockRestore();
      await service.shutdownActive();
    }
  });

  it('stops a session at its hard max lifetime even while a WebSocket stays open (F8)', async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301, readinessCheckFn: async () => {},
      maxSessionLifetimeMs: 60_000,
    });
    try {
      await service.start({ projectId, projectDir, template: 'dx', idleTimeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(0);
      const target = service.getRunningSession(projectId)!;
      target.openWebSocket();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      expect(target.signal.aborted).toBe(true);
      expect(await service.status(projectId, projectDir)).toMatchObject({
        active: false, session: { status: 'error', error: expect.stringContaining('maximum lifetime') },
      });
    } finally {
      await service.shutdownActive();
    }
  });

  it('defaults the hard max lifetime to four hours', async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301, readinessCheckFn: async () => {},
    });
    try {
      await service.start({ projectId, projectDir, template: 'dx' });
      await vi.advanceTimersByTimeAsync(0);
      service.getRunningSession(projectId)!.openWebSocket();
      await vi.advanceTimersByTimeAsync(4 * 60 * 60_000 - 1);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    } finally {
      await service.shutdownActive();
    }
  });

  it('re-arms the idle countdown only after the last tunnel closes', async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301, readinessCheckFn: async () => {},
    });
    try {
      await service.start({ projectId, projectDir, template: 'dx', idleTimeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(0);
      const target = service.getRunningSession(projectId)!;
      const first = target.openWebSocket();
      const second = target.openWebSocket();
      first();
      first();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(child.kill).not.toHaveBeenCalled();
      second();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    } finally {
      await service.shutdownActive();
    }
  });

  it('keeps an unexpected child exit diagnostic and never marks that session ready', async () => {
    const child = new MockChild();
    let markReady!: () => void;
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301,
      readinessCheckFn: () => new Promise((resolve) => { markReady = resolve; }),
    });
    await service.start({ projectId, projectDir, template: 'dx' });
    child.emit('exit', 42, null);
    markReady();
    expect(await service.status(projectId, projectDir)).toMatchObject({
      active: false, session: { status: 'error', exitCode: 42 },
    });
    expect(service.getRunningSession(projectId)).toBeNull();
    await service.shutdownActive();
  });

  it('keeps a slow cold start alive while the compiler is making progress', async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    let markReady!: () => void;
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: async () => 6301, readinessTimeoutMs: 100,
      readinessCheckFn: () => new Promise<void>((resolve) => { markReady = resolve; }),
    });
    try {
      expect(await service.start({ projectId, projectDir, template: 'trunk' })).toMatchObject({ status: 'starting' });
      await vi.advanceTimersByTimeAsync(90);
      child.stdout.write('Compiling dependencies\n');
      await vi.advanceTimersByTimeAsync(90);
      child.stderr.write('Linking Wasm\r');
      await vi.advanceTimersByTimeAsync(90);
      expect(child.kill).not.toHaveBeenCalled();
      markReady();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.getRunningSession(projectId)).not.toBeNull();
    } finally {
      await service.shutdownActive();
    }
  });

  it('enforces the hard readiness cap even with continuous compiler output', async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    const service = createDevPreviewProxyService({
      spawnFn: () => child.asChild(), allocatePortFn: vi.fn().mockResolvedValueOnce(6301).mockResolvedValueOnce(6302),
      readinessCheckFn: () => new Promise(() => {}),
    });
    try {
      await service.start({ projectId, projectDir, template: 'leptos' });
      for (let minute = 1; minute < 20; minute++) {
        await vi.advanceTimersByTimeAsync(60_000);
        child.stdout.write('Compiling dependency ' + minute + '\n');
      }
      await vi.advanceTimersByTimeAsync(59_999);
      expect(child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    } finally {
      await service.shutdownActive();
    }
  });

  it('reserves a distinct reload port for Leptos', async () => {
    for (const key of ['OD_API_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'LEPTOS_SITE_PKG_DIR', 'RUSTC_WRAPPER']) {
      vi.stubEnv(key, 'daemon-only');
    }
    vi.stubEnv('CARGO_HOME', '/test-cargo-home');
    const child = new MockChild();
    const spawnFn = vi.fn((_bin: string, _args: string[], _options: SpawnOptions) => child.asChild());
    const allocatePortFn = vi.fn().mockResolvedValueOnce(6301).mockResolvedValueOnce(6301).mockResolvedValueOnce(6302);
    let markReady!: () => void;
    const service = createDevPreviewProxyService({ spawnFn, allocatePortFn,
      readinessCheckFn: () => new Promise<void>((resolve) => { markReady = resolve; }) });
    try {
      await service.start({ projectId, projectDir, template: 'leptos' });
      expect(service.getRunningSession(projectId)).toBeNull();
      expect(service.activePorts()).toEqual([6301, 6302]);
      markReady();
      expect(spawnFn).toHaveBeenCalledExactlyOnceWith('cargo', ['leptos', 'watch'], expect.objectContaining({
        env: expect.objectContaining({ CARGO_HOME: '/test-cargo-home',
          LEPTOS_SITE_ADDR: '127.0.0.1:6301', LEPTOS_RELOAD_PORT: '6302' }),
      }));
      expect(Object.values(spawnFn.mock.lastCall![2].env!)).not.toContain('daemon-only');
      child.stdout.write('Listening on 127.0.0.1:6301; reloading on 6302\n');
      const state = await service.status(projectId, projectDir);
      expect(state).toMatchObject({ session: { status: 'running' } });
      expect(state.session).not.toHaveProperty('upstreamPort');
      expect(state.session?.recentLogs.at(-1)).toBe('Listening on 127.0.0.1:[preview port]; reloading on [preview port]');
      expect(service.getRunningSession(projectId)).toMatchObject({ upstreamPort: 6301, reloadPort: 6302 });
      expect(service.activePorts()).toEqual([6301, 6302]);
    } finally {
      await service.shutdownActive();
    }
    expect(service.activePorts()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('persists PID/PGID, removes clean stops, and reaps only verified orphan groups', async () => {
    const children: ChildProcess[] = [];
    const service = createDevPreviewProxyService({
      spawnFn: (_bin, _args, options) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], options);
        children.push(child);
        return child;
      },
      allocatePortFn: async () => 6301, readinessCheckFn: async () => {}, runtimeDataDir: projectDir,
    });
    const dir = path.join(projectDir, 'run', 'dev-preview');
    const start = () => service.start({ projectId, projectDir, template: 'trunk' });
    try {
      await start();
      const [name] = await readdir(dir);
      const record = JSON.parse(await readFile(path.join(dir, name!), 'utf8'));
      expect(record).toMatchObject({ pid: children[0]!.pid, pgid: children[0]!.pid, ownerPid: process.pid,
        startedAtMs: expect.any(Number) });
      await reapLeftoverDevPreviewProcesses(projectDir);
      expect(children[0]!.signalCode).toBeNull();
      expect(await readdir(dir)).toEqual([name]);
      await service.stop(projectId);
      expect(await readdir(dir)).toEqual([]);

      await start();
      const [next] = await readdir(dir);
      const file = path.join(dir, next!);
      const active = JSON.parse(await readFile(file, 'utf8'));
      const owner = spawn(process.execPath, ['-e', '']);
      await once(owner, 'exit');
      const orphan = { ...active, ownerPid: owner.pid };
      await writeFile(file, JSON.stringify({ ...orphan, startedAtMs: orphan.startedAtMs - 5000 }));
      await reapLeftoverDevPreviewProcesses(projectDir);
      expect(await readdir(dir)).toEqual([]);
      expect(children[1]!.signalCode).toBeNull();
      expect(children[1]!.kill(0)).toBe(true);
      const exited = once(children[1]!, 'exit');
      await writeFile(file, JSON.stringify(orphan));
      await reapLeftoverDevPreviewProcesses(projectDir);
      expect(await exited).toEqual([null, 'SIGTERM']);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await service.shutdownActive();
    }
  });
});

async function listen(server: Server): Promise<number> {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const listeningAddress = server.address();
  if (!listeningAddress || typeof listeningAddress === 'string') throw new Error('TCP test server did not listen');
  return listeningAddress.port;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

function readHttp(port: number, host: string, method: string, url: string, input?: unknown, headers?: OutgoingHttpHeaders) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method, path: url, agent: false,
      headers: { host, authorization: 'Bearer daemon-only', cookie: 'daemon-only=value',
        ...(input === undefined ? {} : { 'content-type': Buffer.isBuffer(input) ? 'application/octet-stream' : 'application/json' }),
        ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(input === undefined || Buffer.isBuffer(input) ? input : JSON.stringify(input));
  });
}

function upgradeHttp(socket: Socket, host: string, url: string, origin: string, head?: Buffer, cookie = 'daemon-only=value') {
  const key = randomBytes(16).toString('base64');
  const req = Buffer.from([
    'GET ' + url + ' HTTP/1.1', 'Host: ' + host, 'Origin: ' + origin, 'Connection: Upgrade',
    'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: ' + key,
    'Cookie: ' + cookie, 'Authorization: Bearer daemon-only', '', '',
  ].join('\r\n'));
  socket.write(head ? Buffer.concat([req, head]) : req);
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function readSocket(socket: Socket, finished: (data: Buffer) => boolean) {
  return new Promise<Buffer>((resolve, reject) => {
    let data = Buffer.alloc(0);
    function cleanup() {
      socket.off('data', onData);
      socket.off('close', onClose);
      socket.off('error', onClose);
    }
    function onClose() { cleanup(); reject(new Error('Socket closed before expected bytes')); }
    function onData(chunk: Buffer) {
      data = Buffer.concat([data, chunk]);
      if (finished(data)) { cleanup(); resolve(data); }
    }
    socket.on('data', onData);
    socket.on('close', onClose);
    socket.on('error', onClose);
  });
}

describe('live dev preview HTTP and upgrade routes', () => {
  it('keeps Leptos server functions and their request bodies under the preview app path', async () => {
    const upstream = createServer(async (req, res) => {
      if (req.url === '/api/save' && req.method === 'POST') {
        res.setHeader('Content-Type', 'text/plain');
        req.pipe(res);
      } else if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><head></head>');
      } else res.writeHead(404).end();
    });
    const port = await listen(upstream);
    const downstream = createServer((req, res) => proxyHttpRequest({
      template: 'leptos', upstreamPort: port, proxyBasePath: base, signal: new AbortController().signal,
      touch() {}, openWebSocket: () => () => {},
    }, '/' + req.url!.slice(base.length), req, res));
    try {
      const daemonPort = await listen(downstream);
      const host = '127.0.0.1:' + daemonPort;
      const html = (await readHttp(daemonPort, host, 'GET', base)).body.toString();
      const script = /<script data-od-dev-preview-hmr>([\s\S]+?)<\/script>/.exec(html)?.[1];
      const location = new URL('http://' + host + base);
      const send = vi.fn(async (input: Request | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        const result = await readHttp(daemonPort, host, req.method, url.pathname, Buffer.from(await req.arrayBuffer()));
        return new Response(result.body.toString(), { status: result.status });
      });
      const window = { WebSocket: class {}, fetch: send };
      runInNewContext(script!, { window, URL, Request, location });
      const input = new Request(new URL('/api/save', location), { method: 'POST', body: 'hello' });
      expect(await (await window.fetch(input)).text()).toBe('hello');
      const request = send.mock.calls[0]![0] as Request;
      expect(new URL(request.url).pathname).toBe(base + 'api/save');
    } finally {
      await Promise.all([close(downstream), close(upstream)]);
    }
  });

  it('forwards isolated HTML, binary WASM and live WebSocket frames to the session loopback port', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    const upstreamRequests: Array<{ url: string | undefined; host: string | undefined; auth: string | undefined; cookie: string | undefined }> = [];
    const upstreamSockets = new Set<import('node:stream').Duplex>();
    const upstream = createServer(async (req, res) => {
      if (!req.url?.startsWith(base)) return res.writeHead(404).end();
      const local = req.url.slice(base.length);
      if (local === 'bad-redirect') return res.writeHead(307, { Location: 'http://external.test/' }).end();
      if (local === 'good-redirect') return res.writeHead(307, { Location: base + 'wasm/app.wasm' }).end();
      if (local === 'oversized') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.write(Buffer.alloc(4 * 1024 * 1024));
        return res.end('x');
      }
      const { host, authorization: auth, cookie } = req.headers;
      upstreamRequests.push({ url: req.url, host, auth, cookie });
      if (local === 'api/save' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.concat(chunks));
      }
      if (local.startsWith('wasm/app.wasm')) return res.writeHead(200, { 'Content-Type': 'text/plain' }).end(wasm);
      const html = '<!doctype html><head><script src="/wasm/app.js"></script></head><body>live</body>';
      return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'none'",
        'Set-Cookie': 'upstream=leak', 'Access-Control-Allow-Origin': '*', 'Content-Length': Buffer.byteLength(html) }).end(html);
    });
    upstream.on('upgrade', (req, socket, head) => {
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
      socket.on('error', () => socket.destroy());
      const { host, authorization: auth, cookie } = req.headers;
      upstreamRequests.push({ url: req.url, host, auth, cookie });
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '
        + accept + '\r\nSet-Cookie: upstream=leak\r\n\r\n');
      // A one-byte masked text frame sent with the client upgrade is echoed as
      // a server frame. Collect chunks: the handshake and frame can split.
      let data = head;
      const echo = (chunk: Buffer) => {
        data = Buffer.concat([data, chunk]);
        if (data.length < 7) return;
        socket.write(Buffer.from([0x81, 1, data[6]! ^ data[2]!]));
        socket.off('data', echo);
      };
      socket.on('data', echo);
      echo(Buffer.alloc(0));
    });
    const upstreamPort = await listen(upstream);
    const child = new MockChild();
    const service = createDevPreviewProxyService({ spawnFn: () => child.asChild(), allocatePortFn: async () => upstreamPort,
      readinessCheckFn: async () => {} });
    const app = express();
    app.use((req, _res, next) => {
      if (req.get('x-test-remote-peer')) Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.5' });
      next();
    });
    // Mirrors the daemon: the global JSON parser skips proxied app bodies.
    app.use(skipDevPreviewAppBodies(express.json()));
    let daemonPort = 0;
    let denyReads = false;
    let denyDaemonAccess = false;
    let teamReads = false;
    const authorizeProjectRequest = vi.fn(async (req, res, _projectId, options) => {
      if (denyReads && options.mode === 'read') { res.status(403).json({ error: 'denied' }); return false; }
      if (teamReads && options.mode === 'read') {
        const scoped = requestWithWorkspaceNavigationScope(req);
        if (scoped === 'conflict' || scoped.get('x-od-workspace-id') !== 'w' || scoped.get('x-od-workspace-member-id') !== 'm') {
          res.status(403).json({ error: 'team scope required' });
          return false;
        }
      }
      return true;
    });
    const deps = {
      devPreviewProxy: service, getProjectDir: (id: string) => id === projectId ? projectDir : null,
      getDaemonPort: () => daemonPort, authorizeProjectRequest,
      hasDaemonApiAccess: () => !denyDaemonAccess,
    };
    app.use('/api', (req, res, next) => {
      if (!req.get('x-test-api-token-gate') || hasDevPreviewRefererScope(req, deps)) return next();
      return res.sendStatus(401);
    });
    registerDevPreviewRoutes(app, { ...deps, applyPreviewBridge: (html, _mime, req) => req.query.odPreviewBridge === '1'
      ? rewriteProxiedDevPreviewHtml(html, base, { injectBridgeScript: '<script data-bridge></script>' }) : html });
    const downstream = createServer(app);
    const devPreviewUpgrade = createDevPreviewUpgradeHandler(deps);
    downstream.on('upgrade', (req, socket, head) => {
      if (devPreviewUpgrade(req, socket, head)) return;
      if (req.url === '/another-websocket') socket.end('HTTP/1.1 418 Other Handler\r\nContent-Length: 0\r\n\r\n');
      else rejectUnclaimedUpgrade(socket);
    });
    const sockets = new Set<Socket>();
    try {
      daemonPort = await listen(downstream);
      const normalHost = '127.0.0.1:' + daemonPort;
      const host = projectPoweredPreviewHostname(projectId) + ':' + daemonPort;
      const origin = 'http://' + host;
      const http = (method: string, url: string, body?: unknown, headers?: OutgoingHttpHeaders) =>
        readHttp(daemonPort, host, method, url, body, headers);
      const control = (method: string, url: string, body?: unknown) => readHttp(daemonPort, normalHost, method, url, body);
      const wsClient = () => {
        const socket = connect(daemonPort, '127.0.0.1');
        sockets.add(socket);
        return socket;
      };
      const readHandshake = (socket: Socket) => readSocket(socket, (data) => data.includes('\r\n\r\n'));
      expect((await http('GET', base)).status).toBe(409);
      expect((await http('POST', api + '/start', { template: 'dx' })).status).toBe(403);
      expect((await http('POST', api + '/stop')).status).toBe(403);
      expect((await readHttp(daemonPort, 'remote.example:' + daemonPort, 'POST', api + '/start', { template: 'dx' })).status).toBe(403);
      expect((await readHttp(daemonPort, normalHost, 'POST', api + '/start', { template: 'dx' },
        { origin: 'https://remote.example' })).status).toBe(403);
      expect((await readHttp(daemonPort, normalHost, 'POST', api + '/start', { template: 'dx' },
        { 'x-test-remote-peer': '1' })).status).toBe(403);
      expect(authorizeProjectRequest).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), projectId,
        { mode: 'write', capability: 'writeFiles' });
      expect((await control('POST', api + '/start', { template: 'arbitrary' })).status).toBe(400);
      expect((await control('POST', api + '/start', { command: 'sh' })).status).toBe(400);
      const started = await control('POST', api + '/start', { template: 'dx', idleTimeoutMs: 30_000 });
      expect(started.status).toBe(200);
      expect(JSON.parse(started.body.toString()).session).not.toHaveProperty('upstreamPort');
      expect(authorizeProjectRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), projectId, { mode: 'write', capability: 'writeFiles' });
      await vi.waitFor(() => expect(service.getRunningSession(projectId)).not.toBeNull());
      const status = await control('GET', api + '/status');
      expect(status.status).toBe(200);
      expect(JSON.parse(status.body.toString())).toMatchObject({ active: true, detectedTemplate: null,
        session: { projectId, template: 'dx', status: 'running', proxyBasePath: base },
      });
      expect(JSON.parse(status.body.toString()).session).not.toHaveProperty('upstreamPort');
      expect((await control('GET', base)).status).toBe(403);
      expect((await control('HEAD', base + 'wasm/app.wasm')).headers['content-type']).toBe('application/wasm');
      const htmlHead = await control('HEAD', base);
      expect(htmlHead.status).toBe(200);
      expect(htmlHead.headers['content-length']).toBeUndefined();
      expect(htmlHead.body).toHaveLength(0);
      expect((await http('HEAD', base)).status).toBe(403);
      const redirect = await http('GET', base.slice(0, -1) + '?odPreviewBridge=1');
      expect(redirect).toMatchObject({ status: 307, headers: { location: base + '?odPreviewBridge=1' } });
      teamReads = true;
      const unauthorized = await http('GET', base + '?workspaceId=w&workspaceMemberId=unknown');
      expect(unauthorized.status).toBe(403);
      expect(unauthorized.headers.location).toBeUndefined();
      // F3: the authorized navigation mints a session-bound path scope and
      // moves the document under `/s-<token>/`, dropping the identity query.
      const navigation = await http('GET', base + '?odPreviewBridge=1&workspaceId=w&workspaceMemberId=m&app=hello%20you');
      expect(navigation.status).toBe(307);
      expect(navigation.headers['set-cookie']).toBeUndefined();
      const scopedLocation = /^(.+\/app\/(s-[A-Za-z0-9_-]{43})\/)\?odPreviewBridge=1&app=hello%20you$/.exec(navigation.headers.location!);
      expect(scopedLocation?.[1]?.startsWith(base)).toBe(true);
      const scopedBase = scopedLocation![1]!;
      const scopeSegment = scopedLocation![2]!;
      const html = await http('GET', navigation.headers.location!);
      expect(html).toMatchObject({ status: 200, headers: {
        'content-type': 'text/html; charset=utf-8', 'document-isolation-policy': 'isolate-and-credentialless',
        'cross-origin-resource-policy': 'cross-origin', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      } });
      expect(html.headers['content-security-policy']).toBeUndefined();
      expect(html.headers['set-cookie']).toBeUndefined();
      expect(html.headers['access-control-allow-origin']).toBeUndefined();
      expect(html.body.toString()).toContain('<script data-bridge></script></head>');
      expect(html.body.toString()).toContain('src="' + scopedBase + 'wasm/app.js"');
      expect(html.body.toString().indexOf('data-od-dev-preview-hmr')).toBeLessThan(html.body.toString().indexOf('src="'));
      const hmrScript = /<script data-od-dev-preview-hmr>([\s\S]+?)<\/script>/.exec(html.body.toString())?.[1];
      expect(hmrScript).toBeTruthy();
      expect(hmrScript).not.toContain(String(upstreamPort));
      const window = { WebSocket: class { constructor(readonly url: string) {} } };
      runInNewContext(hmrScript!, { window, URL, URLSearchParams, location: new URL(origin + scopedBase) });
      expect(new window.WebSocket('ws://' + host + '/_dioxus?build_id=1').url)
        .toBe('ws://' + host + scopedBase + '_dioxus?build_id=1');
      expect(new window.WebSocket('ws://127.0.0.1:' + upstreamPort + '/.well-known/trunk/ws').url)
        .toBe('ws://' + host + scopedBase + '.well-known/trunk/ws');
      expect(new window.WebSocket('wss://external.test/_dioxus').url).toBe('wss://external.test/_dioxus');
      expect(upstreamRequests.at(-1)).toEqual({ url: base + '?app=hello%20you', host: '127.0.0.1:' + upstreamPort,
        auth: undefined, cookie: undefined });
      expect((await http('GET', base + 'wasm/app.wasm')).status).toBe(403);
      const forgedBase = base + 's-' + 'A'.repeat(43) + '/';
      expect((await http('GET', forgedBase + 'wasm/app.wasm')).status).toBe(403);
      expect((await http('GET', base + 's-short/wasm/app.wasm')).status).toBe(403);
      expect((await http('GET', scopedBase + 'wasm/app.wasm?workspaceId=w')).status).toBe(403);
      // F4: explicit Workspace headers outrank the path scope.
      expect((await http('GET', scopedBase + 'wasm/app.wasm', undefined,
        { 'x-od-workspace-id': 'w', 'x-od-workspace-member-id': 'intruder' })).status).toBe(403);
      // The scope on the normal daemon host grants nothing executable.
      expect((await control('GET', scopedBase + 'wasm/app.wasm')).status).toBe(403);
      // Sub-resources inherit the path scope with zero cookies or headers.
      const asset = await http('GET', scopedBase + 'wasm/app.wasm?v=1', undefined, { cookie: '' });
      expect(asset.status).toBe(200);
      expect(asset.headers['content-type']).toBe('application/wasm');
      expect(asset.body).toEqual(wasm);
      expect(asset.headers['set-cookie']).toBeUndefined();
      expect(upstreamRequests.at(-1)).toMatchObject({ url: base + 'wasm/app.wasm?v=1', cookie: undefined });
      const unscopedAsset = base + 'wasm/app.wasm';
      const referer = origin + scopedBase + 'index.html';
      expect(await http('GET', unscopedAsset, undefined, { referer })).toMatchObject({ status: 200, body: wasm });
      expect(await http('GET', unscopedAsset, undefined, { referer, 'x-test-api-token-gate': '1' }))
        .toMatchObject({ status: 200, body: wasm });
      const wrongSessionScope = mintPreviewPathScope({
        kind: 'dev-preview', projectId, signal: new AbortController().signal, workspaceId: 'w', workspaceMemberId: 'm',
      });
      for (const invalidReferer of [
        'https://foreign.example' + scopedBase, origin + scopedBase.replace('/p1/', '/p2/'),
        origin + base + wrongSessionScope + '/index.html', origin + forgedBase + 'index.html',
      ]) {
        expect((await http('GET', unscopedAsset, undefined, { referer: invalidReferer })).status).toBe(403);
        expect((await http('GET', unscopedAsset, undefined, { referer: invalidReferer, 'x-test-api-token-gate': '1' })).status).toBe(401);
      }
      expect((await http('GET', unscopedAsset, undefined,
        { referer, 'x-od-workspace-id': 'w', 'x-od-workspace-member-id': 'intruder' })).status).toBe(403);
      expect((await http('GET', unscopedAsset + '?workspaceId=w', undefined, { referer })).status).toBe(403);
      const postHeaders = { origin, 'sec-fetch-site': 'same-origin' };
      const raw = Buffer.from([0, 255, 42]);
      expect(await http('POST', scopedBase + 'api/save', raw, postHeaders)).toMatchObject({ status: 200, body: raw });
      const json = { message: 'élé' };
      expect(await http('POST', scopedBase + 'api/save', json, postHeaders)).toMatchObject({
        status: 200, body: Buffer.from(JSON.stringify(json)),
      });
      // F5: bodies reach upstream byte-for-byte, never re-encoded by a parser.
      const bigInt = Buffer.from('{"big":9007199254740993}');
      expect(await http('POST', scopedBase + 'api/save', bigInt, { ...postHeaders, 'content-type': 'application/json' }))
        .toMatchObject({ status: 200, body: bigInt });
      expect(await http('POST', scopedBase + 'api/save', Buffer.alloc(0), { ...postHeaders, 'content-type': 'application/json' }))
        .toMatchObject({ status: 200, body: Buffer.alloc(0) });
      const scalar = Buffer.from(' "text" ');
      expect(await http('POST', scopedBase + 'api/save', scalar, { ...postHeaders, 'content-type': 'application/json' }))
        .toMatchObject({ status: 200, body: scalar });
      expect((await control('POST', base + 'api/save', raw)).status).toBe(403);
      expect((await http('POST', scopedBase + 'api/save', raw, { ...postHeaders, origin: 'https://foreign.example' })).status).toBe(403);
      teamReads = false;
      expect((await http('GET', base + '?name=app.wasm')).headers['content-type']).toBe('text/html; charset=utf-8');
      expect((await http('GET', base + 'bad-redirect')).status).toBe(502);
      expect((await http('GET', base + 'good-redirect')).headers.location).toBe(base + 'wasm/app.wasm');
      expect((await http('GET', base + 'oversized')).status).toBe(502);
      expect((await http('GET', base + '/bad-path')).status).toBe(400);

      const unrelated = wsClient();
      const unrelatedHandshake = readHandshake(unrelated);
      upgradeHttp(unrelated, host, '/another-websocket', origin);
      expect((await unrelatedHandshake).toString()).toContain('HTTP/1.1 418 Other Handler');

      // F6: an upgrade nobody claims is answered 404 and closed, not left hanging.
      const unclaimed = wsClient();
      const unclaimedClosed = once(unclaimed, 'close');
      const unclaimedHandshake = readHandshake(unclaimed);
      upgradeHttp(unclaimed, normalHost, '/api/projects/p1/not-a-socket', 'http://' + normalHost);
      expect((await unclaimedHandshake).toString()).toContain('HTTP/1.1 404 Not Found');
      unclaimed.end();
      await unclaimedClosed;

      const forgedScope = wsClient();
      const forgedScopeHandshake = readHandshake(forgedScope);
      upgradeHttp(forgedScope, host, forgedBase + '_dioxus', origin, undefined, '');
      expect((await forgedScopeHandshake).toString()).toContain('HTTP/1.1 403');

      const foreign = wsClient();
      const foreignHandshake = readHandshake(foreign);
      upgradeHttp(foreign, host, base + '_dioxus', 'https://foreign.example');
      expect((await foreignHandshake).toString()).toContain('HTTP/1.1 403');
      const crossProject = wsClient();
      const crossProjectHandshake = readHandshake(crossProject);
      upgradeHttp(crossProject, host, '/api/projects/other/dev-preview/app/_dioxus', origin);
      expect((await crossProjectHandshake).toString()).toContain('HTTP/1.1 403');
      denyReads = true;
      const denied = wsClient();
      const deniedHandshake = readHandshake(denied);
      upgradeHttp(denied, host, base + '_dioxus', origin);
      expect((await deniedHandshake).toString()).toContain('HTTP/1.1 403');
      denyReads = false;
      denyDaemonAccess = true;
      const unauthenticated = wsClient();
      const unauthenticatedHandshake = readHandshake(unauthenticated);
      upgradeHttp(unauthenticated, host, base + '_dioxus', origin);
      expect((await unauthenticatedHandshake).toString()).toContain('HTTP/1.1 403');
      denyDaemonAccess = false;

      teamReads = true;
      const client = wsClient();
      const echoed = readSocket(client, (data) => {
        const separator = data.indexOf('\r\n\r\n');
        return separator >= 0 && data.length >= separator + 7;
      });
      const accept = upgradeHttp(client, host, scopedBase + '_dioxus?build_id=123', origin,
        Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x78 ^ 1]), '');
      const bytes = await echoed;
      const headerEnd = bytes.indexOf('\r\n\r\n');
      const response = bytes.toString('utf8', 0, headerEnd).toLowerCase();
      expect(response).toContain('http/1.1 101');
      expect(response).toContain('sec-websocket-accept: ' + accept.toLowerCase());
      expect(response).not.toContain('set-cookie:');
      expect(bytes.subarray(headerEnd + 4)).toEqual(Buffer.from([0x81, 1, 0x78]));
      expect(upstreamRequests.at(-1)).toEqual({ url: '/_dioxus?build_id=123', host: '127.0.0.1:' + upstreamPort, auth: undefined, cookie: undefined });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(child.kill).not.toHaveBeenCalled(); // Silent socket is still healthy.
      expect((await http('GET', scopedBase + 'wasm/app.wasm')).status).toBe(200); // Still within the scope TTL.
      await vi.advanceTimersByTimeAsync(301_000);
      expect((await http('GET', scopedBase + 'wasm/app.wasm')).status).toBe(403); // Expired scope.
      expect((await http('GET', unscopedAsset, undefined, { referer })).status).toBe(403);
      expect(scopeSegment).toMatch(/^s-/);
      teamReads = false;
      const closed = once(client, 'close');
      expect((await control('POST', api + '/stop')).status).toBe(200);
      await closed;
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      expect((await http('GET', base)).status).toBe(409);
    } finally {
      for (const socket of sockets) socket.destroy();
      try {
        await service.shutdownActive();
      } finally {
        for (const socket of upstreamSockets) socket.destroy();
        await Promise.all([close(downstream), close(upstream)]);
      }
    }
  });
});
