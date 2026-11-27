import type { SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { DevPreviewStatusResponse, ProjectFileResponse } from '@open-design/contracts';
import type { DioxusSandboxStatus } from '../src/dioxus-sandbox.js';
import { projectPoweredPreviewHostname } from '../src/http/powered-preview-origin.js';
import type { StartServerResult } from '../src/server.js';

const ptySpawn = vi.hoisted(() => vi.fn(() => {
  let onExit: (event: { exitCode: number; signal: number }) => void;
  return {
    onData() {},
    onExit(callback: typeof onExit) { onExit = callback; },
    kill() { onExit({ exitCode: 0, signal: 15 }); },
  };
}));
const toolEvents = new EventEmitter();

// Keep the actual HTTP server, readiness checks, child processes, and teardown.
// Substitute only the external tool executables and the native PTY boundary.
vi.mock('node-pty', () => ({ spawn: ptySpawn }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn(command: string, args?: string[], options?: SpawnOptions) {
      if ((command === 'dx' || command === 'dx.exe') || (command === 'cargo' && options?.env?.OD_SNAPSHOT_OUT)) {
        const fixture = fileURLToPath(new URL('./fixtures/phase3-rust-toolchain.ts', import.meta.url));
        const child = actual.spawn(process.execPath, [fixture, ...(args ?? [])], options ?? {});
        if (args?.[0] === 'build') {
          child.stdout?.once('data', (chunk: Buffer) => {
            if (chunk.toString().includes('Build waiting for shutdown')) toolEvents.emit('build-waiting');
          });
        }
        return child;
      }
      return Reflect.apply(actual.spawn, undefined, arguments);
    },
  };
});

const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const timeoutMs = 5_000;

async function expectJson<T = unknown>(response: Response, status = 200): Promise<T> {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body as T;
}

function requestOnPreviewHost(daemonUrl: string, projectId: string, pathname: string, method = 'GET', origin?: string) {
  const host = `${projectPoweredPreviewHostname(projectId)}:${new URL(daemonUrl).port}`;
  // Connect to loopback but send the reserved hostname, without relying on DNS
  // or letting the HTTP client normalize away the Host header being tested.
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
    const req = request(daemonUrl + pathname, {
      method, headers: { Host: host, ...(origin ? { Origin: origin } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    }, async (res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode!, headers: res.headers, bytes: Buffer.concat(chunks) });
      } catch (error) { reject(error); }
    });
    req.on('error', reject).end();
  });
}

function upgrade(daemonUrl: string, host: string, pathname: string) {
  type Result = { status: number; socket?: Socket; head?: Buffer };
  return new Promise<Result>((resolve, reject) => {
    const req = request(daemonUrl + pathname, {
      headers: {
        Host: host, Origin: 'http://' + host, Upgrade: 'websocket', Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    req.once('upgrade', (res, socket, head) => resolve({ status: res.statusCode!, socket, head }));
    req.once('response', (res) => { res.resume(); resolve({ status: res.statusCode! }); });
    req.on('error', reject).end();
  });
}

it('runs the live dev server, warm Dioxus artifact and native Rust previews through the production daemon', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'od-phase3-studio-')));
  const toolchain = path.join(root, 'toolchain');
  const runtimeDataDir = path.join(root, 'runtime');
  vi.stubEnv('OD_DATA_DIR', runtimeDataDir);
  vi.stubEnv('OD_WORKSPACE_CONTEXT_SOURCE', undefined);
  vi.stubEnv('OD_ENABLE_NATIVE_RUST_SNAPSHOT', undefined);
  vi.stubEnv('PATH', [toolchain, process.env.PATH ?? ''].join(path.delimiter));
  let daemon: StartServerResult | undefined;
  let client: Socket | undefined;
  try {
    await mkdir(toolchain);
    const suffix = process.platform === 'win32' ? '.exe' : '';
    for (const tool of ['dx', 'cargo']) {
      await writeFile(path.join(toolchain, tool + suffix), 'Toolchain presence probe only', { mode: 0o755 });
    }
    // RUNTIME_DATA_DIR is resolved at import time.
    const { startServer } = await import('../src/server.js');
    daemon = await startServer({ host: '127.0.0.1', port: 0, returnServer: true }) as StartServerResult;
    const { url } = daemon;
    const call = (endpoint: string, init?: RequestInit) =>
      fetch(url + endpoint, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const post = (endpoint: string, body: unknown = {}) => call(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const writeProjectFile = (endpoint: string, name: string, content: string, artifactManifest?: object) =>
      post(endpoint + '/files', { name, content, artifactManifest }).then(expectJson<ProjectFileResponse>);
    const project = async (id: string, files: Record<string, string>) => {
      await expectJson(await post('/api/projects', { id, name: id }));
      const endpoint = '/api/projects/' + id;
      for (const [name, contents] of Object.entries(files)) await writeProjectFile(endpoint, name, contents);
      return endpoint;
    };

    const studioId = 'phase3-studio';
    const studio = await project(studioId, { 'Dioxus.toml': '[application]\ndefault_platform = "web"\n' });
    const live = studio + '/dev-preview';
    const app = live + '/app/';
    const previewHost = `${projectPoweredPreviewHostname(studioId)}:${new URL(url).port}`;
    const previewOrigin = 'http://' + previewHost;
    const preview = (endpoint: string, method?: string) =>
      requestOnPreviewHost(url, studioId, endpoint, method, previewOrigin);
    const liveStatus = async (endpoint = live) =>
      expectJson<DevPreviewStatusResponse>(await call(endpoint + '/status'));
    const startLive = async (endpoint = live) => {
      await expectJson(await post(endpoint + '/start', { template: 'dx' }));
      await vi.waitFor(async () => {
        const status = await liveStatus(endpoint);
        expect(status, JSON.stringify(status)).toMatchObject({ active: true, session: { status: 'running' } });
      }, { timeout: timeoutMs });
      return (await liveStatus(endpoint)).session!.upstreamPort;
    };
    const expectUpstreamStopped = (port: number) =>
      expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeoutMs) }))
        .rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });

    expect(await liveStatus()).toEqual({ active: false, detectedTemplate: 'dx', session: null });
    const port = await startLive();
    expect((await call(app)).status).toBe(403);
    expect((await preview('/api/projects')).status).toBe(403);
    expect((await preview('/api/projects/other/dev-preview/app/')).status).toBe(403);
    expect((await preview(live + '/stop', 'POST')).status).toBe(403);
    const liveHtml = await preview(app + '?odPreviewBridge=1');
    expect(liveHtml).toMatchObject({ status: 200, headers: {
      'document-isolation-policy': 'isolate-and-credentialless', 'cross-origin-resource-policy': 'cross-origin',
    } });
    expect(liveHtml.bytes.toString()).toContain('data-od-url-scroll-bridge');
    expect(liveHtml.bytes.toString()).toContain('data-od-dev-preview-hmr');
    expect(liveHtml.bytes.toString()).toContain('href="' + app + 'wasm/app_bg.wasm"');
    expect(await preview(app + 'wasm/app_bg.wasm')).toMatchObject({
      status: 200, headers: { 'content-type': 'application/wasm' }, bytes: wasm,
    });
    expect((await upgrade(url, previewHost, '/api/projects/other/dev-preview/app/_dioxus')).status).toBe(403);
    const upgraded = await upgrade(url, previewHost, app + '_dioxus');
    client = upgraded.socket;
    expect(upgraded.status).toBe(101);
    expect(client).toBeDefined();
    let frame = upgraded.head!;
    while (frame.length < 4) {
      const [chunk] = await once(client!, 'data', { signal: AbortSignal.timeout(timeoutMs) });
      frame = Buffer.concat([frame, chunk]);
    }
    expect(frame).toEqual(Buffer.from([0x81, 2, 0x68, 0x69]));
    const disconnected = once(client!, 'close', { signal: AbortSignal.timeout(timeoutMs) });
    await expectJson(await post(live + '/stop'));
    await disconnected;
    expect(await liveStatus()).toMatchObject({ active: false, session: { status: 'stopped' } });
    expect((await preview(app)).status).toBe(409);
    await expectUpstreamStopped(port);

    const deleted = await project('phase3-deleted', { 'Dioxus.toml': '[application]\ndefault_platform = "web"\n' });
    const deletedPort = await startLive(deleted + '/dev-preview');
    await expectJson(await call(deleted, { method: 'DELETE' }));
    await expectUpstreamStopped(deletedPort);

    const statusPath = '/api/dioxus-sandbox/status';
    const { sandboxDir } = await expectJson<DioxusSandboxStatus>(await call(statusPath));
    expect(sandboxDir).toBe(path.join(runtimeDataDir, 'cache', 'dioxus-sandbox'));
    const manifest = { kind: 'dioxus-component', renderer: 'dioxus-component', exports: ['rs', 'html', 'zip'] };
    const entry = 'Card.rs';
    const stored = await writeProjectFile(studio, entry, 'rsx! { p { "Phase 3 card" } }', manifest);
    expect(stored.file.artifactManifest).toMatchObject({ ...manifest, entry });
    const buildPath = studio + '/dioxus-sandbox/build';
    expect((await preview(buildPath, 'POST')).status).toBe(403);
    const built = await expectJson<{ previewUrl: string }>(await post(buildPath, { entry }));
    const index = built.previewUrl;
    expect(index).toBe(studio + '/dioxus-sandbox/preview/index.html');
    expect(await expectJson(await call(statusPath))).toMatchObject({ initialized: true, building: false, toolchains: { dx: true, cargo: true } });
    const cargo = path.join(sandboxDir, 'Cargo.toml');
    const warmMtime = (await stat(cargo)).mtimeMs;
    await expectJson(await post(buildPath, { entry }));
    expect((await stat(cargo)).mtimeMs).toBe(warmMtime);
    const sandboxHtml = await preview(index);
    expect(sandboxHtml.status).toBe(200);
    expect(sandboxHtml.headers['content-security-policy']).toBeUndefined();
    expect(sandboxHtml.bytes.toString()).toContain('href="wasm/app_bg.wasm"');
    expect((await call(index)).headers.get('content-security-policy')).toContain('sandbox');
    expect((await requestOnPreviewHost(url, 'other', index)).status).toBe(403);
    expect(await preview(index.replace('index.html', 'wasm/app_bg.wasm'))).toMatchObject({
      status: 200, headers: {
        'content-type': 'application/wasm', 'document-isolation-policy': 'isolate-and-credentialless',
      }, bytes: wasm,
    });

    const tui = await project('phase3-tui', { 'Cargo.toml': '[dependencies]\nratatui = "*"' });
    const native = await project('phase3-gpui', { 'Cargo.toml': '[dependencies]\ngpui = "*"' });
    expect(await expectJson(await call(tui + '/rust-previews/detect'))).toMatchObject({ framework: 'ratatui', mode: 'ratatui-pty' });
    expect(await expectJson(await call(native + '/rust-previews/detect'))).toMatchObject({ framework: 'gpui', mode: 'native-snapshot' });
    const terminals = tui + '/terminals';
    expect((await post(terminals, { preset: { kind: 'ratatui-preview', bin: '../invalid' } })).status).toBe(400);
    expect(ptySpawn).not.toHaveBeenCalled();
    const preset = { kind: 'ratatui-preview', example: 'demo' };
    const { terminal } = await expectJson<{ terminal: { id: string; preset: unknown } }>(await post(terminals, { preset }));
    expect(terminal.preset).toEqual(preset);
    expect(ptySpawn).toHaveBeenCalledExactlyOnceWith('cargo', ['run', '--quiet', '--example', 'demo'],
      expect.objectContaining({ cwd: path.join(runtimeDataDir, 'projects', 'phase3-tui'), name: 'xterm-256color' }));
    await expectJson(await call(terminals + '/' + terminal.id, { method: 'DELETE' }));
    const snapshots = native + '/rust-previews/snapshots';
    const capture = { mode: 'example', target: 'demo', outputName: 'card.png' };
    expect((await post(snapshots + '/capture', capture)).status).toBe(403);
    expect(await expectJson(await post(snapshots + '/capture', { ...capture, allowNativeSnapshot: true })))
      .toMatchObject({ ok: true, snapshot: { name: 'card.png', framework: 'gpui', width: 1, height: 1 } });
    expect(await expectJson(await call(snapshots))).toMatchObject({ snapshots: [{ name: 'card.png' }] });
    expect((await call(snapshots + '/..%2fcard.png')).status).toBe(400);
    const png = await call(snapshots + '/card.png');
    expect(png.status).toBe(200);
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await png.arrayBuffer())).toEqual(await readFile(
      path.join(runtimeDataDir, 'projects', 'phase3-gpui', '.od', 'previews', 'card.png'),
    ));

    const shutdownPort = await startLive();
    await writeProjectFile(studio, 'Hold.rs', 'rsx! { p { "Phase 3 card hold-for-shutdown" } }');
    const waiting = once(toolEvents, 'build-waiting', { signal: AbortSignal.timeout(timeoutMs) });
    const pending = post(buildPath, { entry: 'Hold.rs' }).then((response) => expectJson(response, 503));
    await Promise.race([waiting, pending.then(() => { throw new Error('Build exited before shutdown'); })]);
    await daemon.shutdown();
    await expectUpstreamStopped(shutdownPort);
    expect(await pending).toMatchObject({ code: 'BUILD_CANCELLED' });
    expect(await expectJson(await post(buildPath, { entry }), 503)).toMatchObject({ code: 'BUILD_CANCELLED' });
  } finally {
    client?.destroy();
    try {
      if (daemon) {
        try { await daemon.shutdown(); }
        finally { await new Promise<void>((resolve, reject) => daemon!.server.close((error) => error ? reject(error) : resolve())); }
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
});
