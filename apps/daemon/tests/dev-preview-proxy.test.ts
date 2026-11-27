import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTemplateSpawnSpec, createDevPreviewProxyService, detectDevPreviewTemplate, rewriteProxiedDevPreviewHtml,
} from '../src/dev-preview-proxy.js';
import { projectPoweredPreviewHostname } from '../src/http/powered-preview-origin.js';
import { createDevPreviewUpgradeHandler, registerDevPreviewRoutes } from '../src/routes/dev-preview.js';

const projectId = 'p1';
const api = '/api/projects/' + projectId + '/dev-preview';
const base = api + '/app/';
let projectDir: string;

beforeEach(async () => {
  projectDir = await mkdtemp(path.join(os.tmpdir(), 'od-dev-preview-'));
});
afterEach(async () => {
  vi.useRealTimers();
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
    expect(buildTemplateSpawnSpec('dx', 1234)).toEqual({
      bin: 'dx', args: ['serve', '--platform', 'web', '--addr', '127.0.0.1', '--port', '1234'],
    });
    expect(buildTemplateSpawnSpec('trunk', 1234)).toEqual({
      bin: 'trunk', args: ['serve', '--address', '127.0.0.1', '--port', '1234'],
    });
    expect(buildTemplateSpawnSpec('leptos', 1234, 1235)).toEqual({
      bin: 'cargo', args: ['leptos', 'watch'], env: { LEPTOS_SITE_ADDR: '127.0.0.1:1234', LEPTOS_RELOAD_PORT: '1235' },
    });
    expect(() => buildTemplateSpawnSpec('arbitrary' as 'dx', 1234)).toThrow('unsupported');
    expect(() => buildTemplateSpawnSpec('dx', -1)).toThrow('invalid dev preview port');
  });
});

describe('live preview HTML rewriting', () => {
  it('rebases generated roots and preserves external/data/API URLs and non-code markup', () => {
    const html = [
      '<!doctype html><html><head><!-- <script src="/assets/comment.js"></script> -->',
      '<link href="/assets/site.css"><link href=/pkg/p.wasm><script src=\'/bundle.js\'></script>',
      '<script type="module">const tag = "</head>"; const ws = "/_dioxus"; boot(\'/wasm/p.wasm\');',
      '// "/assets/comment.js"',
      'fetch("/api/control"); import "https://remote.test/asset.js"; </script>',
      '<script type="application/json">{"src":"/assets/data.js"}</script>',
      '</head><body><img src="data:image/png;base64,y"><img src="//external.test/p.png">',
      '<img src="' + base + 'assets/current.png"><img src="relative.png"></body></html>',
    ].join('\n');
    const bridge = '<script>window.testBridge = true;</script>';
    const output = rewriteProxiedDevPreviewHtml(html, base, { injectBridgeScript: bridge });
    for (const rel of ['assets/site.css', 'pkg/p.wasm', 'bundle.js', '_dioxus', 'wasm/p.wasm', 'assets/current.png']) {
      expect(output.split(base + rel)).toHaveLength(2);
    }
    for (const kept of ['/assets/comment.js', 'fetch("/api/control")', 'https://remote.test/asset.js',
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
      expect(first?.upstreamPort).toBe(second?.upstreamPort);
      expect(spawnFn).toHaveBeenCalledExactlyOnceWith('dx',
        ['serve', '--platform', 'web', '--addr', '127.0.0.1', '--port', '6301'],
        expect.objectContaining({ cwd: projectDir, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }));
      expect(await service.start({ ...options, template: 'trunk' })).toMatchObject({ template: 'trunk', upstreamPort: 6302 });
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

  it('reserves a distinct reload port for Leptos', async () => {
    const child = new MockChild();
    const spawnFn = vi.fn(() => child.asChild());
    const allocatePortFn = vi.fn().mockResolvedValueOnce(6301).mockResolvedValueOnce(6301).mockResolvedValueOnce(6302);
    const service = createDevPreviewProxyService({ spawnFn, allocatePortFn, readinessCheckFn: async () => {} });
    try {
      await service.start({ projectId, projectDir, template: 'leptos' });
      expect(spawnFn).toHaveBeenCalledExactlyOnceWith('cargo', ['leptos', 'watch'], expect.objectContaining({
        env: expect.objectContaining({ LEPTOS_SITE_ADDR: '127.0.0.1:6301', LEPTOS_RELOAD_PORT: '6302' }),
      }));
      expect(await service.status(projectId, projectDir)).toMatchObject({ session: { status: 'running' } });
      expect(service.getRunningSession(projectId)).toMatchObject({ upstreamPort: 6301, reloadPort: 6302 });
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

function readHttp(port: number, host: string, method: string, url: string, json?: unknown) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method, path: url, agent: false,
      headers: { host, authorization: 'Bearer daemon-only', cookie: 'daemon-only=value',
        ...(json === undefined ? {} : { 'content-type': 'application/json' }) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(json === undefined ? undefined : JSON.stringify(json));
  });
}

function upgradeHttp(socket: Socket, host: string, url: string, origin: string, head?: Buffer) {
  const key = randomBytes(16).toString('base64');
  const req = Buffer.from([
    'GET ' + url + ' HTTP/1.1', 'Host: ' + host, 'Origin: ' + origin, 'Connection: Upgrade',
    'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: ' + key,
    'Cookie: daemon-only=value', 'Authorization: Bearer daemon-only', '', '',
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
  it('forwards isolated HTML, binary WASM and live WebSocket frames to the session loopback port', async () => {
    const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    const upstreamRequests: Array<{ url: string | undefined; host: string | undefined; auth: string | undefined; cookie: string | undefined }> = [];
    const upstreamSockets = new Set<import('node:stream').Duplex>();
    const upstream = createServer((req, res) => {
      if (req.url === '/bad-redirect') return res.writeHead(307, { Location: 'http://external.test/' }).end();
      if (req.url === '/good-redirect') return res.writeHead(307, { Location: '/wasm/app.wasm' }).end();
      if (req.url === '/oversized') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.write(Buffer.alloc(4 * 1024 * 1024));
        return res.end('x');
      }
      if (req.url?.startsWith('/wasm/app.wasm')) return res.writeHead(200, { 'Content-Type': 'text/plain' }).end(wasm);
      const { host, authorization: auth, cookie } = req.headers;
      upstreamRequests.push({ url: req.url, host, auth, cookie });
      return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'none'",
        'Set-Cookie': 'upstream=leak', 'Access-Control-Allow-Origin': '*' }).end(
        '<!doctype html><head><script src="/wasm/app.js"></script></head><body>live</body>');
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
    const service = createDevPreviewProxyService({ spawnFn: () => child.asChild(), allocatePortFn: async () => upstreamPort });
    const app = express();
    app.use(express.json());
    let daemonPort = 0;
    let denyReads = false;
    let denyDaemonAccess = false;
    const authorizeProjectRequest = vi.fn(async (req, res, _projectId, options) => {
      if (denyReads && options.mode === 'read') { res.status(403).json({ error: 'denied' }); return false; }
      if (req.get('x-od-workspace-id')) return false;
      return true;
    });
    const deps = {
      devPreviewProxy: service, getProjectDir: (id: string) => id === projectId ? projectDir : null,
      getDaemonPort: () => daemonPort, authorizeProjectRequest,
      hasDaemonApiAccess: () => !denyDaemonAccess,
    };
    registerDevPreviewRoutes(app, { ...deps, applyPreviewBridge: (html, _mime, req) => req.query.odPreviewBridge === '1'
      ? rewriteProxiedDevPreviewHtml(html, base, { injectBridgeScript: '<script data-bridge></script>' }) : html });
    const downstream = createServer(app);
    downstream.on('upgrade', createDevPreviewUpgradeHandler(deps));
    const sockets = new Set<Socket>();
    try {
      daemonPort = await listen(downstream);
      const normalHost = '127.0.0.1:' + daemonPort;
      const host = projectPoweredPreviewHostname(projectId) + ':' + daemonPort;
      const origin = 'http://' + host;
      const http = (method: string, url: string, body?: unknown) => readHttp(daemonPort, host, method, url, body);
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
      expect((await control('POST', api + '/start', { template: 'arbitrary' })).status).toBe(400);
      expect((await control('POST', api + '/start', { command: 'sh' })).status).toBe(400);
      expect((await control('POST', api + '/start', { template: 'dx' })).status).toBe(200);
      expect(authorizeProjectRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), projectId, { mode: 'write', capability: 'writeFiles' });
      await vi.waitFor(() => expect(service.getRunningSession(projectId)).not.toBeNull());
      const status = await control('GET', api + '/status');
      expect(status.status).toBe(200);
      expect(JSON.parse(status.body.toString())).toMatchObject({ active: true, detectedTemplate: null,
        session: { projectId, template: 'dx', status: 'running', proxyBasePath: base },
      });
      expect((await control('GET', base)).status).toBe(403);
      expect((await control('HEAD', base + 'wasm/app.wasm')).headers['content-type']).toBe('application/wasm');
      expect((await http('HEAD', base)).status).toBe(403);
      const redirect = await http('GET', base.slice(0, -1) + '?odPreviewBridge=1');
      expect(redirect).toMatchObject({ status: 307, headers: { location: base + '?odPreviewBridge=1' } });
      const html = await http('GET', base + '?odPreviewBridge=1&workspaceId=w&workspaceMemberId=m&app=hello%20you');
      expect(html).toMatchObject({ status: 200, headers: {
        'content-type': 'text/html; charset=utf-8', 'document-isolation-policy': 'isolate-and-credentialless',
        'cross-origin-resource-policy': 'cross-origin', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      } });
      expect(html.headers['content-security-policy']).toBeUndefined();
      expect(html.headers['set-cookie']).toBeUndefined();
      expect(html.headers['access-control-allow-origin']).toBeUndefined();
      expect(html.body.toString()).toContain('<script data-bridge></script></head>');
      expect(html.body.toString()).toContain('src="' + base + 'wasm/app.js"');
      expect(html.body.toString().indexOf('data-od-dev-preview-hmr')).toBeLessThan(html.body.toString().indexOf('src="'));
      const hmrScript = /<script data-od-dev-preview-hmr>([\s\S]+?)<\/script>/.exec(html.body.toString())?.[1];
      expect(hmrScript).toBeTruthy();
      const window = { WebSocket: class { constructor(readonly url: string) {} } };
      runInNewContext(hmrScript!, { window, URL, URLSearchParams,
        location: new URL(origin + base + '?workspaceId=w&workspaceMemberId=m') });
      expect(new window.WebSocket('ws://' + host + '/_dioxus?build_id=1').url)
        .toBe('ws://' + host + base + '_dioxus?build_id=1&workspaceId=w&workspaceMemberId=m');
      expect(new window.WebSocket('ws://127.0.0.1:' + upstreamPort + '/.well-known/trunk/ws').url)
        .toBe('ws://' + host + base + '.well-known/trunk/ws?workspaceId=w&workspaceMemberId=m');
      expect(new window.WebSocket('wss://external.test/_dioxus').url).toBe('wss://external.test/_dioxus');
      expect(upstreamRequests.at(-1)).toEqual({ url: '/?app=hello%20you', host: '127.0.0.1:' + upstreamPort, auth: undefined, cookie: undefined });
      const asset = await http('GET', base + 'wasm/app.wasm?v=1');
      expect(asset.headers['content-type']).toBe('application/wasm');
      expect(asset.body).toEqual(wasm);
      expect((await http('GET', base + '?name=app.wasm')).headers['content-type']).toBe('text/html; charset=utf-8');
      expect((await http('GET', base + 'bad-redirect')).status).toBe(502);
      expect((await http('GET', base + 'good-redirect')).headers.location).toBe(base + 'wasm/app.wasm');
      expect((await http('GET', base + 'oversized')).status).toBe(502);
      expect((await http('GET', base + '/bad-path')).status).toBe(400);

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

      const client = wsClient();
      const echoed = readSocket(client, (data) => {
        const separator = data.indexOf('\r\n\r\n');
        return separator >= 0 && data.length >= separator + 7;
      });
      const accept = upgradeHttp(client, host, base + '_dioxus?build_id=123&workspaceId=w&workspaceMemberId=m', origin,
        Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x78 ^ 1]));
      const bytes = await echoed;
      const headerEnd = bytes.indexOf('\r\n\r\n');
      const response = bytes.toString('utf8', 0, headerEnd).toLowerCase();
      expect(response).toContain('http/1.1 101');
      expect(response).toContain('sec-websocket-accept: ' + accept.toLowerCase());
      expect(response).not.toContain('set-cookie:');
      expect(bytes.subarray(headerEnd + 4)).toEqual(Buffer.from([0x81, 1, 0x78]));
      expect(upstreamRequests.at(-1)).toEqual({ url: '/_dioxus?build_id=123', host: '127.0.0.1:' + upstreamPort, auth: undefined, cookie: undefined });
      expect(authorizeProjectRequest).toHaveBeenLastCalledWith(expect.objectContaining({ query: { workspaceId: 'w', workspaceMemberId: 'm' } }),
        expect.anything(), projectId, { mode: 'read', allowNavigationQuery: true });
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
