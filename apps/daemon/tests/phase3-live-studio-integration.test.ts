import { execFile, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type {
  DevPreviewStatusResponse, DioxusSandboxBuildResponse, DioxusSandboxLatestResponse,
  DioxusSandboxStatusResponse, ProjectFileResponse,
} from '@open-design/contracts';
import { projectPoweredPreviewHostname } from '../src/http/powered-preview-origin.js';
import { PREVIEW_PATH_SCOPE_TTL_MS } from '../src/http/preview-path-scope.js';
import { isLoopbackPeerAddress } from '../src/http/local-daemon-request.js';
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
const toolSpawns = vi.hoisted(() => vi.fn<(command: string, args: string[]) => void>());
const previewShutdownFailure = vi.hoisted(() => new Error('Test preview shutdown failure'));
const browserShutdown = vi.hoisted(() => vi.fn());
const stockTelemetryFlush = vi.hoisted(() => vi.fn());
const analyticsShutdown = vi.hoisted(() => vi.fn());

// Keep the actual HTTP server, readiness checks, child processes, and teardown.
// Substitute external tools and inject a failure after real preview teardown.
vi.mock('../src/dev-preview-proxy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/dev-preview-proxy.js')>();
  return {
    ...actual,
    createDevPreviewProxyService(...args: Parameters<typeof actual.createDevPreviewProxyService>) {
      const service = actual.createDevPreviewProxyService(...args);
      return {
        ...service,
        async shutdownActive() {
          await service.shutdownActive();
          throw previewShutdownFailure;
        },
      };
    },
  };
});
vi.mock('../src/browser-sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/browser-sessions.js')>();
  return {
    ...actual,
    createBrowserSessionService(...args: Parameters<typeof actual.createBrowserSessionService>) {
      const service = actual.createBrowserSessionService(...args);
      return {
        ...service,
        async shutdownActive() {
          browserShutdown();
          await service.shutdownActive();
        },
      };
    },
  };
});
vi.mock('../src/routes/telemetry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/routes/telemetry.js')>();
  return {
    ...actual,
    registerTelemetryRoutes(...args: Parameters<typeof actual.registerTelemetryRoutes>) {
      const telemetry = actual.registerTelemetryRoutes(...args);
      const shutdown = telemetry.analyticsService.shutdown.bind(telemetry.analyticsService);
      vi.spyOn(telemetry.analyticsService, 'shutdown').mockImplementation(async () => {
        analyticsShutdown();
        await shutdown();
      });
      return {
        ...telemetry,
        async flushStockTelemetry() {
          stockTelemetryFlush();
          await telemetry.flushStockTelemetry();
        },
      };
    },
  };
});
vi.mock('node-pty', () => ({ spawn: ptySpawn }));
vi.mock('../src/http/local-daemon-request.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/http/local-daemon-request.js')>();
  return { ...actual, isLoopbackPeerAddress: vi.fn(actual.isLoopbackPeerAddress) };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn(command: string, args?: string[], options?: SpawnOptions) {
      if ((command === 'dx' || command === 'dx.exe') || (command === 'cargo' && options?.env?.OD_SNAPSHOT_OUT)) {
        toolSpawns(command, args ?? []);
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

function requestOnPreviewHost(daemonUrl: string, projectId: string, pathname: string, method = 'GET', origin?: string, referer?: string) {
  const host = `${projectPoweredPreviewHostname(projectId)}:${new URL(daemonUrl).port}`;
  // Connect to loopback but send the reserved hostname, without relying on DNS
  // or letting the HTTP client normalize away the Host header being tested.
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
    const req = request(daemonUrl + pathname, {
      method, headers: { Host: host, ...(origin ? { Origin: origin } : {}), ...(referer ? { Referer: referer } : {}) },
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
  const warn = vi.spyOn(console, 'warn');
  vi.stubEnv('OD_DATA_DIR', runtimeDataDir);
  vi.stubEnv('OD_WORKSPACE_CONTEXT_SOURCE', undefined);
  vi.stubEnv('OD_ENABLE_NATIVE_RUST_SNAPSHOT', undefined);
  vi.stubEnv('OD_DIOXUS_OS_SANDBOX', 'none'); // Keep the fake compiler independent of host sandbox availability.
  vi.stubEnv('OD_API_TOKEN', 'phase3-studio-test-token');
  vi.stubEnv('OD_DISABLE_API_AUTH', undefined);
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
    const runCli = async (args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url)),
        fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
        ...args, '--daemon-url', url, '--json',
      ], { timeout: timeoutMs });
      return JSON.parse(stdout);
    };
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
    const preview = (endpoint: string, method?: string, referer?: string) =>
      requestOnPreviewHost(url, studioId, endpoint, method, previewOrigin, referer);
    const liveStatus = async (endpoint = live) =>
      expectJson<DevPreviewStatusResponse>(await call(endpoint + '/status'));
    const startLive = async (endpoint = live) => {
      expect((await expectJson<DevPreviewStatusResponse>(await post(endpoint + '/start', { template: 'dx' }))).session)
        .not.toHaveProperty('upstreamPort');
      await vi.waitFor(async () => {
        const status = await liveStatus(endpoint);
        expect(status, JSON.stringify(status)).toMatchObject({ active: true, session: { status: 'running' } });
      }, { timeout: timeoutMs });
      const args = toolSpawns.mock.lastCall?.[1] ?? [];
      const port = Number(args[args.indexOf('--port') + 1]);
      expect(port).toBeGreaterThan(0);
      return port;
    };
    const expectUpstreamStopped = (port: number) =>
      expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeoutMs) }))
        .rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });

    expect(await liveStatus()).toEqual({ active: false, detectedTemplate: 'dx', session: null });
    expect((await preview(live + '/start', 'POST')).status).toBe(403);
    const port = await startLive();
    expect(await readdir(path.join(runtimeDataDir, 'run', 'dev-preview'))).toHaveLength(1);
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

    const navigation = await preview(app + '?workspaceId=studio-team&workspaceMemberId=studio-member');
    expect(navigation.status).toBe(307);
    const scopedPath = navigation.headers.location ?? '';
    expect(scopedPath.startsWith(app)).toBe(true);
    expect(scopedPath.slice(app.length)).toMatch(/^s-[A-Za-z0-9_-]{43}\/$/);
    const referer = previewOrigin + scopedPath;
    // Exercise the daemon API-token gate without binding an externally reachable listener.
    const peerCheck = vi.mocked(isLoopbackPeerAddress).mockReturnValue(false);
    try {
      const asset = app + 'wasm/app_bg.wasm';
      expect((await preview(asset)).status).toBe(401);
      expect((await preview(scopedPath)).status).toBe(200);
      expect(await preview(asset, 'GET', referer)).toMatchObject({ status: 200, bytes: wasm });
      const inheritedHtml = await preview(app, 'GET', referer);
      expect(inheritedHtml.status).toBe(200);
      expect(inheritedHtml.bytes.toString()).toContain('href="' + scopedPath + 'wasm/app_bg.wasm"');
      expect((await preview(asset, 'GET', 'http://foreign.localhost:' + new URL(url).port + scopedPath)).status).toBe(401);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + PREVIEW_PATH_SCOPE_TTL_MS);
      try {
        expect((await preview(asset, 'GET', referer)).status).toBe(401);
      } finally {
        clock.mockRestore();
      }
    } finally {
      peerCheck.mockReset();
    }
    expect(await expectJson(await post('/api/design-systems/import/rust-ui', {
      reference: `http://127.0.0.1:${port}/fixture.json`,
    }), 400)).toMatchObject({ error: { code: 'BAD_REQUEST', message: expect.stringContaining('daemon loopback port') } });

    // F6: the daemon answers any upgrade no route claims with a prompt 404.
    expect((await upgrade(url, new URL(url).host, '/unrelated-upgrade')).status).toBe(404);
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
    const { sandboxDir, osSandbox } = await expectJson<DioxusSandboxStatusResponse>(await call(statusPath));
    expect(osSandbox).toBe('none');
    expect(sandboxDir).toBe(path.join(runtimeDataDir, 'cache', 'dioxus-sandbox'));
    const manifest = { kind: 'dioxus-component', renderer: 'dioxus-component', exports: ['rs', 'html', 'zip'] };
    const entry = 'Card.rs';
    const stored = await writeProjectFile(studio, entry, 'rsx! { p { "Phase 3 card" } }', manifest);
    expect(stored.file.artifactManifest).toMatchObject({ ...manifest, entry });
    const buildPath = studio + '/dioxus-sandbox/build';
    const latestPath = studio + '/dioxus-sandbox/latest';
    expect(await expectJson<DioxusSandboxLatestResponse>(await call(latestPath))).toEqual({ available: false });
    expect((await preview(buildPath, 'POST')).status).toBe(403);
    const spawnCount = toolSpawns.mock.calls.length;
    expect(await expectJson(await post(buildPath, { sourceRs: 'rsx! { p { include_str!("fixture.txt") } }' }), 422))
      .toMatchObject({ ok: false, code: 'UNSAFE_SOURCE' });
    expect(toolSpawns).toHaveBeenCalledTimes(spawnCount);
    const built = await expectJson<Extract<DioxusSandboxBuildResponse, { ok: true }>>(await post(buildPath, { entry }));
    const index = built.previewUrl;
    expect(built.bundleId).toBeTruthy();
    expect(index).toBe(studio + '/dioxus-sandbox/preview/' + built.bundleId + '/index.html');
    expect(await expectJson<DioxusSandboxLatestResponse>(await call(latestPath))).toEqual({
      available: true, bundleId: built.bundleId, previewUrl: index, entry,
    });
    expect(await expectJson(await call(statusPath))).toMatchObject({ initialized: true, building: false, toolchains: { dx: true, cargo: true } });
    const cargo = path.join(sandboxDir, 'Cargo.toml');
    const warmMtime = (await stat(cargo)).mtimeMs;
    const sourceFile = path.join(root, 'client.rs');
    const cssFile = path.join(root, 'client.css');
    await writeFile(sourceFile, 'rsx! { p { "Phase 3 card release" } }');
    const css = 'p { color: blue; }';
    await writeFile(cssFile, css);
    expect(await runCli(['dioxus-sandbox', 'build', studioId, '--source-file', sourceFile, '--css', cssFile, '--release']))
      .toMatchObject({ ok: true, bundleId: expect.any(String) });
    expect(toolSpawns.mock.lastCall?.[1]).toEqual(['build', '--platform', 'web', '--release']);
    // P2-5: the CLI reads the same per-entry latest bundle as the web viewer.
    expect(await runCli(['dioxus-sandbox', 'latest', studioId, '--entry', entry]))
      .toEqual({ available: true, bundleId: built.bundleId, previewUrl: index, entry });
    const cliLatest = await runCli(['dioxus-sandbox', 'latest', studioId]);
    expect(cliLatest).toMatchObject({ available: true });
    expect(cliLatest.bundleId).not.toBe(built.bundleId);
    expect(cliLatest.entry).toBeUndefined();
    expect(await runCli(['dioxus-sandbox', 'latest', studioId, '--entry', 'Missing.rs'])).toEqual({ available: false });
    // Phase 5 E1 stages the compiled sandbox stylesheet (base reset + Tailwind
    // layers + custom CSS), not the raw custom CSS, so match the custom rule
    // instead of the exact staged bytes.
    const stagedCss = await readFile(path.join(sandboxDir, 'assets', 'main.css'), 'utf8');
    expect(stagedCss).toContain('p {');
    expect(stagedCss).toContain('color: blue');
    // P2-4: no `class:` candidates and no Tailwind layer signals means no
    // Tailwind compilation — the custom rule survives but preflight is absent.
    expect(stagedCss).not.toContain('box-sizing');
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

    // Phase 5 E4: project stylesheets plus Tailwind utilities in the staged
    // source reach the published bundle through the real compiler, and the
    // preview endpoint serves them as `assets/od-sandbox.css`.
    await writeProjectFile(studio, 'tokens.css',
      ':root { --phase3-project-token: #7c3aed; }\n.project-token-rule { color: var(--phase3-project-token); }');
    await writeProjectFile(studio, 'Styled.rs',
      'rsx! { div { class: "flex items-center gap-4 p-6", p { "Phase 3 card styled" } } }');
    const styled = await expectJson<Extract<DioxusSandboxBuildResponse, { ok: true }>>(
      await post(buildPath, { entry: 'Styled.rs' }));
    const styledCss = await preview(styled.previewUrl.replace('index.html', 'assets/od-sandbox.css'));
    expect(styledCss.status).toBe(200);
    expect(styledCss.headers['content-type']).toContain('text/css');
    const styledCssText = styledCss.bytes.toString();
    expect(styledCssText).toContain('.flex');
    expect(styledCssText).toContain('.items-center');
    expect(styledCssText).toContain('.gap-4');
    expect(styledCssText).toContain('.p-6');
    expect(styledCssText).toContain('--phase3-project-token');
    expect(styledCssText).toContain('.project-token-rule');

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
    const confirmedCapture = { ...capture, allowNativeSnapshot: true };
    expect(await expectJson(await post(snapshots + '/capture', confirmedCapture), 403))
      .toMatchObject({ error: { code: 'SNAPSHOT_DISABLED' } });
    vi.stubEnv('OD_ENABLE_NATIVE_RUST_SNAPSHOT', '1');
    expect((await requestOnPreviewHost(url, 'phase3-gpui', snapshots + '/capture', 'POST')).status).toBe(403);
    expect(await expectJson(await post(snapshots + '/capture', capture), 403))
      .toMatchObject({ error: { code: 'SNAPSHOT_DISABLED' } });
    expect(await runCli(['rust-previews', 'capture', 'phase3-gpui', '--mode', 'example', '--target', 'demo',
      '--output', 'card.png', '--label', 'Card']))
      .toMatchObject({ ok: true, snapshot: { name: 'card.png', label: 'Card', framework: 'gpui', width: 1, height: 1 } });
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
    expect(warn).toHaveBeenCalledWith('[dev-preview] shutdown failed', previewShutdownFailure);
    expect(browserShutdown).toHaveBeenCalledOnce();
    expect(stockTelemetryFlush).toHaveBeenCalledOnce();
    expect(analyticsShutdown).toHaveBeenCalledOnce();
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
      warn.mockRestore();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
});
