import { ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AuthorizeProjectRequest } from '../src/collab/project-request-authority.js';
import { sendApiError } from '../src/http/api-errors.js';
import { requireLocalDaemonRequest } from '../src/http/local-daemon-request.js';
import { registerRustPreviewBridgeRoutes } from '../src/routes/rust-preview-bridges.js';
import { registerTerminalRoutes, type RegisterTerminalRoutesDeps } from '../src/routes/terminal.js';
import {
  captureNativeRustPreviewSnapshot,
  detectRustPreviewCapabilities,
  listNativeRustSnapshots,
  MAX_SNAPSHOT_BYTES,
  PREVIEW_SNAPSHOT_SUBDIR,
  readNativeRustSnapshot,
  type CaptureNativeRustSnapshotOptions,
} from '../src/rust-preview-bridges.js';
import { buildTerminalSpawnCommand, createTerminalService } from '../src/terminals.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nEVwAAAAASUVORK5CYII=', 'base64');
const CAPTURE = { mode: 'example', target: 'demo', outputName: 'card.png', allowNativeSnapshot: true } as const;
let projectDir: string;

beforeEach(async () => {
  vi.stubEnv('OD_ENABLE_NATIVE_RUST_SNAPSHOT', undefined);
  projectDir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'od-rust-preview-')));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await fs.rm(projectDir, { recursive: true, force: true });
});

function previews() { return path.join(projectDir, PREVIEW_SNAPSHOT_SUBDIR); }

async function writeProjectFile(name: string, bytes: string | Buffer) {
  const filename = path.join(projectDir, name);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, bytes);
}

function spawnWriting(write: (output: string) => Promise<void>) {
  return vi.fn((_command: string, _args: string[], options: SpawnOptions) => {
    const child = new ChildProcess();
    const stdout = new PassThrough();
    child.stdout = stdout;
    void write(options.env!.OD_SNAPSHOT_OUT!).then(() => {
      stdout.write('renderer output');
      stdout.end();
      child.emit('close', 0, null);
    }, (err) => child.emit('error', err));
    return child;
  });
}

function spawnPng() { return spawnWriting((filename) => fs.writeFile(filename, PNG)); }

describe('Ratatui terminal preset', () => {
  it.each([
    [{ kind: 'ratatui-preview' }, []],
    [{ kind: 'ratatui-preview', bin: 'tui-app' }, ['--bin', 'tui-app']],
    [{ kind: 'ratatui-preview', example: 'demo' }, ['--example', 'demo']],
  ] as const)('uses the fixed Cargo executable and argv for %j', (preset, targetArgs) => {
    expect(buildTerminalSpawnCommand({ cwd: projectDir, shell: 'not-cargo', preset })).toEqual({
      command: 'cargo', args: ['run', '--quiet', ...targetArgs], preset,
    });
  });

  it.each([
    { bin: 'app; rm -rf /' }, { example: '../evil' }, { bin: 'app', example: 'demo' },
    { bin: '--release' }, { bin: '' }, { bin: 'line\n' },
  ])('rejects invalid target selection %j', (target) => {
    expect(() => buildTerminalSpawnCommand({ cwd: projectDir, preset: { kind: 'ratatui-preview', ...target } })).toThrow();
  });

  it('preserves non-preset shell behavior and gives ordinary sessions a null preset', () => {
    expect(buildTerminalSpawnCommand({ cwd: projectDir, shell: 'my-shell' })).toEqual({ command: 'my-shell', args: [] });
    expect(createTerminalService().statusBody({})).toHaveProperty('preset', null);
  });
});

describe('Rust preview detection', () => {
  it('detects Ratatui and only returns top-level, valid target names', async () => {
    await writeProjectFile('Cargo.toml', '[dependencies]\nratatui = "0.30"\n');
    await writeProjectFile('src/bin/app.rs', '');
    await writeProjectFile('src/bin/invalid target.rs', '');
    await writeProjectFile('src/bin/nested/main.rs', '');
    await writeProjectFile('examples/demo.rs', '');
    await writeProjectFile('examples/notes.txt', '');
    expect(await detectRustPreviewCapabilities(projectDir)).toEqual({
      mode: 'ratatui-pty', framework: 'ratatui', bins: ['app'], examples: ['demo'], snapshots: [],
    });
  });

  it.each([
    ['gpui = "*"', null, null, 'gpui', 'native-snapshot'],
    ['freya = "*"', null, null, 'freya', 'native-snapshot'],
    ['dioxus = { version = "0.7", features = ["desktop"] }', 'Dioxus.toml', '', 'dioxus', 'native-snapshot'],
    ['dioxus = "*"', 'Dioxus.toml', '[application]\ndefault_platform = "desktop"\n', 'dioxus', 'native-snapshot'],
    ['dioxus = { version = "0.7", features = ["web"] }', null, null, 'dioxus', 'wasm-dev-server'],
    ['dioxus = "*"', 'Dioxus.toml', '', 'dioxus', 'wasm-dev-server'],
    ['leptos = "*"', null, null, 'leptos', 'wasm-dev-server'],
    ['yew = "*"', 'Trunk.toml', '', null, 'wasm-dev-server'],
    ['serde = "*"', null, null, null, 'none'],
  ])('classifies preview mode for %s with config %s %s', async (dependency, config, content, framework, mode) => {
    await writeProjectFile('Cargo.toml', `[dependencies]\n${dependency}\n`);
    if (config) await writeProjectFile(config, content ?? '');
    expect(await detectRustPreviewCapabilities(projectDir)).toMatchObject({ framework, mode });
  });
});

describe('native Rust snapshot store', () => {
  it('reconciles index metadata with valid, actual PNG files', async () => {
    await writeProjectFile('.od/previews/card.png', PNG);
    await writeProjectFile('.od/previews/unindexed.png', PNG);
    await writeProjectFile('.od/previews/broken.png', 'not a PNG');
    await writeProjectFile('.od/previews/index.json', JSON.stringify({ snapshots: [
      { name: 'card.png', label: 'Card', framework: 'gpui', capturedAt: '2026-07-05T00:00:00.000Z', width: 7, sizeBytes: 7 },
      { name: 'missing.png', capturedAt: '2026-07-05T00:00:00.000Z' },
    ] }));
    expect(await listNativeRustSnapshots(projectDir)).toEqual([
      { name: 'card.png', label: 'Card', framework: 'gpui', capturedAt: '2026-07-05T00:00:00.000Z', width: 1, height: 1, sizeBytes: PNG.length },
      { name: 'unindexed.png', framework: null, capturedAt: expect.any(String), width: 1, height: 1, sizeBytes: PNG.length },
    ]);
    await writeProjectFile('.od/previews/index.json', 'bad json');
    expect(await listNativeRustSnapshots(projectDir)).toHaveLength(2);
  });

  it('rejects traversal, invalid names, bad magic and files over 20 MiB', async () => {
    await writeProjectFile('.od/outside.png', PNG);
    await writeProjectFile('.od/previews/not-png.png', 'not a PNG');
    await writeProjectFile('.od/previews/big.png', PNG);
    await fs.truncate(path.join(previews(), 'big.png'), MAX_SNAPSHOT_BYTES + 1);
    for (const name of ['../outside.png', path.join(projectDir, '.od/outside.png'), 'card.PNG', 'not-png.png', 'big.png']) {
      expect(await readNativeRustSnapshot(projectDir, name), name).toBeNull();
    }
    expect(await listNativeRustSnapshots(projectDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses symlinked PNGs and both symlinked parent directories', async () => {
    await writeProjectFile('outside/previews/secret.png', PNG);
    await fs.mkdir(previews(), { recursive: true });
    const secret = path.join(projectDir, 'outside/previews/secret.png');
    await fs.symlink(secret, path.join(previews(), 'secret.png'));
    expect(await readNativeRustSnapshot(projectDir, 'secret.png')).toBeNull();
    expect(await listNativeRustSnapshots(projectDir)).toEqual([]);
    await fs.rm(previews(), { recursive: true });
    await fs.symlink(path.dirname(secret), previews(), 'dir');
    expect(await readNativeRustSnapshot(projectDir, 'secret.png')).toBeNull();
    await fs.rm(path.join(projectDir, '.od'), { recursive: true });
    await fs.symlink(path.join(projectDir, 'outside'), path.join(projectDir, '.od'), 'dir');
    const spawnFn = vi.fn();
    expect(await readNativeRustSnapshot(projectDir, 'secret.png')).toBeNull();
    expect(await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, daemonAllowNativeSnapshot: true, spawnFn,
    })).toMatchObject({ code: 'SNAPSHOT_FAILED' });
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

describe('native Rust snapshot capture', () => {
  it('rejects a body-flag opt-in without daemon-side opt-in (P1-1)', async () => {
    const spawnFn = vi.fn();
    // allowNativeSnapshot: true alone must never enable capture.
    expect(await captureNativeRustPreviewSnapshot(projectDir, { ...CAPTURE, spawnFn }))
      .toMatchObject({ ok: false, code: 'SNAPSHOT_DISABLED' });
    expect(await captureNativeRustPreviewSnapshot(projectDir, {
      mode: 'example', target: 'demo', outputName: 'card.png', spawnFn,
    })).toMatchObject({ ok: false, code: 'SNAPSHOT_DISABLED' });
    expect(spawnFn).not.toHaveBeenCalled();
    expect(await fs.readdir(projectDir)).toEqual([]);
  });

  it('passes a scrubbed allowlisted environment to the cargo child (P2-1)', async () => {
    vi.stubEnv('OD_API_TOKEN', 'daemon-secret');
    vi.stubEnv('OPENAI_API_KEY', 'sk-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-secret');
    vi.stubEnv('GEMINI_API_KEY', 'gemini-secret');
    vi.stubEnv('PATH', '/usr/bin');
    const spawnFn = spawnPng();
    expect(await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, daemonAllowNativeSnapshot: true, spawnFn,
    })).toMatchObject({ ok: true });
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const env = spawnFn.mock.calls[0]![2].env!;
    expect(env.OD_SNAPSHOT_OUT).toMatch(/card\.png$/);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.OD_API_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    for (const key of Object.keys(env)) {
      expect(key).not.toMatch(/token|secret|api[_-]?key/i);
    }
  });

  it('disabled by default, even before other snapshot writes', async () => {
    const spawnFn = vi.fn();
    expect(await captureNativeRustPreviewSnapshot(projectDir, { ...CAPTURE, allowNativeSnapshot: false, spawnFn }))
      .toMatchObject({ ok: false, code: 'SNAPSHOT_DISABLED' });
    expect(spawnFn).not.toHaveBeenCalled();
    expect(await fs.readdir(projectDir)).toEqual([]);
  });

  it.each([
    { target: '--release' }, { target: 'demo;other' }, { outputName: '../card.png' },
    { outputName: 'has spaces.png' }, { mode: 'test', target: 'ui::--exact' }, { mode: 'test', target: 'ui ::render' },
  ] satisfies Partial<CaptureNativeRustSnapshotOptions>[])('rejects invalid capture input %j before spawning', async (override) => {
    const spawnFn = vi.fn();
    expect(await captureNativeRustPreviewSnapshot(projectDir, { ...CAPTURE, ...override, spawnFn }))
      .toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('passes fixed example args and publishes the verified PNG and enriched index', async () => {
    await writeProjectFile('Cargo.toml', '[dependencies]\ngpui = "*"\n');
    const spawnFn = spawnPng();
    const daemonAllowNativeSnapshot = true;
    const result = await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, label: 'Dashboard', daemonAllowNativeSnapshot, spawnFn,
    });
    expect(result).toMatchObject({ ok: true, durationMs: expect.any(Number), logs: 'renderer output', snapshot: {
      name: 'card.png', label: 'Dashboard', framework: 'gpui', width: 1, height: 1, sizeBytes: PNG.length,
    } });
    const output = spawnFn.mock.calls[0]![2].env!.OD_SNAPSHOT_OUT!;
    expect(path.basename(output)).toBe('card.png');
    expect(path.dirname(path.dirname(output))).toBe(previews());
    expect(spawnFn).toHaveBeenCalledWith('cargo', ['run', '--quiet', '--example', 'demo', '--', '--od-snapshot-out', output],
      expect.objectContaining({ cwd: projectDir, shell: false }));
    expect(await readNativeRustSnapshot(projectDir, 'card.png')).toMatchObject({ bytes: PNG, sizeBytes: PNG.length });
    expect(JSON.parse(await fs.readFile(path.join(previews(), 'index.json'), 'utf8')).snapshots).toEqual(await listNativeRustSnapshots(projectDir));
    expect((await fs.readdir(previews())).sort()).toEqual(['card.png', 'index.json']);
  });

  it('supports environment opt-in and fixed exact test args for Rust module paths', async () => {
    vi.stubEnv('OD_ENABLE_NATIVE_RUST_SNAPSHOT', '1');
    const spawnFn = spawnPng();
    expect(await captureNativeRustPreviewSnapshot(projectDir, {
      mode: 'test', target: 'ui::tests::render_card', outputName: 'test.png',
      allowNativeSnapshot: true, spawnFn,
    })).toMatchObject({ ok: true });
    expect(spawnFn).toHaveBeenCalledWith('cargo', ['test', '--quiet', 'ui::tests::render_card', '--', '--exact'],
      expect.objectContaining({ shell: false, env: expect.objectContaining({ OD_SNAPSHOT_OUT: expect.stringMatching(/test\.png$/) }) }));
  });

  it.each([true, false])('rejects a new invalid or absent PNG without replacing the last good capture (writes file: %s)', async (writeGarbage) => {
    expect(await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, daemonAllowNativeSnapshot: true, spawnFn: spawnPng(),
    })).toMatchObject({ ok: true });
    const before = await fs.readFile(path.join(previews(), 'index.json'));
    const result = await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, daemonAllowNativeSnapshot: true, spawnFn: spawnWriting(async (output) => {
        if (writeGarbage) await fs.writeFile(output, 'not a PNG');
      }),
    });
    expect(result).toMatchObject({ ok: false, code: 'INVALID_SNAPSHOT' });
    expect(await fs.readFile(path.join(previews(), 'card.png'))).toEqual(PNG);
    expect(await fs.readFile(path.join(previews(), 'index.json'))).toEqual(before);
  });

  it('publishes both index rows for concurrent captures', async () => {
    const spawnFn = spawnPng();
    const results = await Promise.all(['one.png', 'two.png'].map((outputName) =>
      captureNativeRustPreviewSnapshot(projectDir, {
        ...CAPTURE, outputName, daemonAllowNativeSnapshot: true, spawnFn,
      })));
    expect(results.map(({ ok }) => ok)).toEqual([true, true]);
    expect(JSON.parse(await fs.readFile(path.join(previews(), 'index.json'), 'utf8')).snapshots)
      .toEqual(expect.arrayContaining(results.flatMap((result) => result.ok ? [result.snapshot] : [])));
  });

  it('does not publish a PNG from a failed Cargo process', async () => {
    const spawnFn: NonNullable<CaptureNativeRustSnapshotOptions['spawnFn']> = (_command, _args, options) => {
      const child = new ChildProcess();
      void fs.writeFile(options.env!.OD_SNAPSHOT_OUT!, PNG).then(
        () => child.emit('close', 1, null),
        (err) => child.emit('error', err),
      );
      return child;
    };
    expect(await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, daemonAllowNativeSnapshot: true, spawnFn,
    })).toMatchObject({
      ok: false, code: 'SNAPSHOT_FAILED', message: expect.stringContaining('code 1'),
    });
    expect(await fs.readdir(previews())).toEqual([]);
  });

  it('terminates the command at the timeout boundary and never publishes its output', async () => {
    vi.useFakeTimers();
    const child = new ChildProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const run = captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, timeoutMs: 100, daemonAllowNativeSnapshot: true,
      spawnFn: () => { notifyStarted(); return child; },
    });
    await started;
    await vi.advanceTimersByTimeAsync(99);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(await run).toMatchObject({ ok: false, code: 'SNAPSHOT_TIMEOUT' });
    expect(await fs.readdir(previews())).toEqual([]);
  });

  it('cancels a running capture without publishing', async () => {
    const controller = new AbortController();
    const child = new ChildProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    const run = await captureNativeRustPreviewSnapshot(projectDir, {
      ...CAPTURE, signal: controller.signal, daemonAllowNativeSnapshot: true,
      spawnFn: () => { queueMicrotask(() => controller.abort()); return child; },
    });
    expect(run).toMatchObject({ ok: false, code: 'SNAPSHOT_FAILED', message: expect.stringContaining('cancelled') });
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(await fs.readdir(previews())).toEqual([]);
  });
});

type TerminalCreate = ReturnType<typeof createTerminalService>['create'];

async function routeFixture(run: (url: string, services: {
  authorize: Mock<AuthorizeProjectRequest>;
  spawnFn: ReturnType<typeof spawnPng>;
  createTerminal: Mock<TerminalCreate>;
}) => Promise<void>, overrides?: { daemonAllowNativeSnapshot?: boolean }) {
  const app = express();
  app.use(express.json());
  const spawnFn = spawnPng();
  const authorize = vi.fn<AuthorizeProjectRequest>(async () => true);
  const createTerminal = vi.fn<TerminalCreate>(async (meta) => ({
    id: '00000000-0000-0000-0000-000000000000', projectId: 'p1', preset: meta.preset,
  }) as unknown as Awaited<ReturnType<TerminalCreate>>);
  const terminals = { ...createTerminalService(), create: createTerminal };
  const deps = {
    db: {},
    http: { sendApiError, createSseResponse: vi.fn() },
    paths: { PROJECTS_DIR: projectDir },
    projectStore: { getProject: (_db: unknown, id: string) => id === 'p1' ? { id, metadata: null } : null },
    projectFiles: { resolveProjectDir: () => projectDir },
    authorizeProjectRequest: authorize,
  };
  registerRustPreviewBridgeRoutes(app, {
    ...deps,
    captureOptions: {
      spawnFn,
      daemonAllowNativeSnapshot: overrides?.daemonAllowNativeSnapshot ?? true,
    },
  });
  registerTerminalRoutes(app, { ...deps, terminals } as unknown as RegisterTerminalRoutesDeps);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    await run(`http://127.0.0.1:${address.port}/api/projects`, { authorize, spawnFn, createTerminal });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
}

function post(url: string, body: unknown) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

describe('Rust preview HTTP routes', () => {
  it('detects, lists and serves a PNG with explicit read and navigation authority', async () => {
    await writeProjectFile('Cargo.toml', '[dependencies]\ngpui = "*"\n');
    await writeProjectFile('.od/previews/card.png', PNG);
    await routeFixture(async (url, { authorize }) => {
      const base = `${url}/p1/rust-previews`;
      const detect = await fetch(`${base}/detect`);
      expect(detect.status).toBe(200);
      expect(await detect.json()).toMatchObject({ mode: 'native-snapshot', snapshots: [{ name: 'card.png' }] });
      const list = await fetch(`${base}/snapshots`);
      expect(list.status).toBe(200);
      expect(await list.json()).toMatchObject({ snapshots: [{ name: 'card.png', sizeBytes: PNG.length }] });
      const frame = await fetch(`${base}/snapshots/card.png`);
      expect(frame.status).toBe(200);
      expect(frame.headers.get('Content-Type')).toBe('image/png');
      expect(frame.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(frame.headers.get('Cache-Control')).toBe('no-store');
      expect(Buffer.from(await frame.arrayBuffer())).toEqual(PNG);
      expect(authorize.mock.calls.map(([, , id, options]) => [id, options])).toEqual([
        ['p1', { mode: 'read' }], ['p1', { mode: 'read' }], ['p1', { mode: 'read', allowNavigationQuery: true }],
      ]);
      expect((await fetch(`${base}/snapshots/..%2Fsecret.png`)).status).toBe(400);
      expect((await fetch(`${base}/snapshots/missing.png`)).status).toBe(404);
      expect((await fetch(`${url}/missing/rust-previews/detect`)).status).toBe(404);
    });
  });

  it('gates capture on write authority, strict input, and an explicit opt-in', async () => {
    await routeFixture(async (url, { authorize, spawnFn }) => {
      const capture = `${url}/p1/rust-previews/snapshots/capture`;
      authorize.mockImplementationOnce(async (_req, res) => { res.sendStatus(403); return false; });
      expect((await post(capture, CAPTURE)).status).toBe(403);
      expect((await post(capture, { ...CAPTURE, target: '--release' })).status).toBe(400);
      expect((await post(capture, { ...CAPTURE, allowNativeSnapshot: 'true' })).status).toBe(400);
      const disabled = await post(capture, { ...CAPTURE, allowNativeSnapshot: false });
      expect(disabled.status).toBe(403);
      expect(await disabled.json()).toMatchObject({ error: { code: 'SNAPSHOT_DISABLED' } });
      expect(spawnFn).not.toHaveBeenCalled();
      const success = await post(capture, CAPTURE);
      expect(success.status).toBe(200);
      expect(await success.json()).toMatchObject({ ok: true, snapshot: { name: 'card.png' } });
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(authorize).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p1', { mode: 'write', capability: 'writeFiles' });
    });
  });

  it('rejects a body-flag opt-in without daemon-side opt-in (P1-1)', async () => {
    await routeFixture(async (url, { authorize, spawnFn }) => {
      const disabled = await post(`${url}/p1/rust-previews/snapshots/capture`, CAPTURE);
      expect(disabled.status).toBe(403);
      expect(await disabled.json()).toMatchObject({ error: { code: 'SNAPSHOT_DISABLED' } });
      expect(spawnFn).not.toHaveBeenCalled();
      expect(authorize).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p1', {
        mode: 'write', capability: 'writeFiles',
      });
    }, { daemonAllowNativeSnapshot: false });
  });

  it('requires a loopback daemon caller on the capture route (P1-2)', async () => {
    // The capture route must sit behind requireLocalDaemonRequest: a
    // non-loopback peer is rejected before project authority runs.
    const app = express();
    app.use(express.json());
    const authorize = vi.fn<AuthorizeProjectRequest>(async () => true);
    registerRustPreviewBridgeRoutes(app, {
      db: {},
      http: { sendApiError },
      paths: { PROJECTS_DIR: projectDir },
      projectStore: { getProject: () => ({ id: 'p1', metadata: null }) },
      projectFiles: { resolveProjectDir: () => projectDir },
      authorizeProjectRequest: authorize,
      captureOptions: { spawnFn: spawnPng(), daemonAllowNativeSnapshot: true },
    });
    const stack = (app as unknown as { router?: { stack?: Array<{
      route?: { path?: string; stack?: Array<{ handle?: unknown }> };
    }> } }).router?.stack ?? [];
    const capture = stack.find((layer) =>
      layer.route?.path === '/api/projects/:id/rust-previews/snapshots/capture');
    expect(capture, 'capture route must be registered').toBeDefined();
    expect(capture!.route!.stack!.map((handler) => handler.handle))
      .toContain(requireLocalDaemonRequest);

    for (const remoteAddress of ['203.0.113.7', '192.168.1.20', '::ffff:203.0.113.7']) {
      const next = vi.fn();
      const statuses: number[] = [];
      const bodies: unknown[] = [];
      const req = {
        socket: { remoteAddress },
        get: (header: string) => header.toLowerCase() === 'host' ? '127.0.0.1:1' : undefined,
      };
      const res = {
        req,
        status: (status: number) => { statuses.push(status); return res; },
        json: (body: unknown) => { bodies.push(body); return res; },
      };
      requireLocalDaemonRequest(req as never, res as never, next);
      expect(next, remoteAddress).not.toHaveBeenCalled();
      expect(statuses, remoteAddress).toEqual([403]);
      expect(bodies, remoteAddress).toMatchObject([{ error: { code: 'FORBIDDEN' } }]);
    }
    {
      const next = vi.fn();
      const req = {
        socket: { remoteAddress: '127.0.0.1' },
        get: (header: string) => header.toLowerCase() === 'host' ? '127.0.0.1:1' : undefined,
      };
      const headers: Record<string, string> = {};
      const res = { req, setHeader: (k: string, v: string) => { headers[k] = v; } };
      requireLocalDaemonRequest(req as never, res as never, next);
      expect(next).toHaveBeenCalledTimes(1);
    }
    expect(authorize).not.toHaveBeenCalled();
  });

  it('validates terminal presets before forwarding only the controlled launch fields', async () => {
    await routeFixture(async (url, { createTerminal }) => {
      const terminals = `${url}/p1/terminals`;
      for (const preset of [{ kind: 'unknown' }, { kind: 'ratatui-preview', bin: '--release' },
        { kind: 'ratatui-preview', bin: 'tui', example: 'demo' }, { kind: 'ratatui-preview', example: null }]) {
        const response = await post(terminals, { preset });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: 'BAD_REQUEST' } });
      }
      expect(createTerminal).not.toHaveBeenCalled();
      const preset = { kind: 'ratatui-preview', example: 'demo' };
      const response = await post(terminals, { preset, shell: 'ignored-shell', cols: 80, rows: 24 });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ terminal: { preset } });
      expect(createTerminal).toHaveBeenCalledWith({ projectId: 'p1', cwd: projectDir, cols: 80, rows: 24, preset });
    });
  });
});
