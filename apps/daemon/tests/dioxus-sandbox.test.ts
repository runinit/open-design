import { type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDioxusSandbox,
  ensureDioxusSandbox,
  getDioxusSandboxPreviewDir,
  getDioxusSandboxStatus,
  normalizeDioxusArtifactSource,
  resolveDioxusSandboxDir,
  shutdownDioxusSandbox,
  stageDioxusArtifact,
  type DioxusSandboxBuildOptions,
} from '../src/dioxus-sandbox.js';
import { resolveProjectFilePath } from '../src/projects.js';
import { registerDioxusSandboxRoutes } from '../src/routes/dioxus-sandbox.js';
import type { AuthorizeProjectRequest } from '../src/collab/project-request-authority.js';

let runtimeDataDir: string;
const artifact = (name: string) => ({ sourceRs: `rsx! { p { "${name}" } }` });
const hasBinaryFn = () => true;
const toolchain = { hasBinaryFn };

beforeEach(async () => {
  runtimeDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'od-dioxus-sandbox-test-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await shutdownDioxusSandbox(runtimeDataDir);
  await fs.rm(runtimeDataDir, { recursive: true, force: true });
});

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => { queueMicrotask(() => child.emit('close', null, 'SIGKILL')); return true; }),
  });
  return { child, process: child as unknown as ChildProcess };
}

async function writeBundle(cwd: string, label: string, release = false): Promise<void> {
  const dir = path.join(cwd, 'target', 'dx', 'od_dioxus_sandbox', release ? 'release' : 'debug', 'web', 'public');
  await fs.mkdir(path.join(dir, 'wasm'), { recursive: true });
  await fs.writeFile(path.join(dir, 'index.html'), `<main>${label}</main><script>import('/./wasm/od_dioxus_sandbox.js');</script>`);
  await fs.writeFile(path.join(dir, 'wasm', 'od_dioxus_sandbox.js'), '__wbg_init({module_or_path: "/./wasm/app_bg.wasm"});');
  await fs.writeFile(path.join(dir, 'wasm', 'app_bg.wasm'), label);
}

function signal<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

describe('Dioxus sandbox workspace', () => {
  it('rejects empty or cwd-relative runtime roots', () => {
    for (const root of ['', '  ', 'relative']) expect(() => resolveDioxusSandboxDir(root)).toThrow('runtimeDataDir');
  });

  it('initializes an explicitly rooted workspace and keeps the same template files warm', async () => {
    const dir = await ensureDioxusSandbox(runtimeDataDir);
    expect(dir).toBe(path.join(runtimeDataDir, 'cache', 'dioxus-sandbox'));
    const cargo = path.join(dir, 'Cargo.toml');
    expect(await fs.readFile(cargo, 'utf8')).toContain('dioxus = { version = "0.6", features = ["web"] }');
    expect(await fs.readFile(path.join(dir, 'Dioxus.toml'), 'utf8')).toContain('OpenDesign Dioxus Sandbox');
    expect(await fs.readFile(path.join(dir, 'src/main.rs'), 'utf8')).toContain('artifact::Artifact {}');
    expect(await fs.readFile(path.join(dir, 'src/artifact.rs'), 'utf8')).toContain('pub fn Artifact');
    expect(await fs.readFile(path.join(dir, 'assets/main.css'), 'utf8')).toContain(':root');
    const fixed = new Date('2020-01-01Z');
    await fs.utimes(cargo, fixed, fixed);
    expect(await ensureDioxusSandbox(runtimeDataDir)).toBe(dir);
    expect((await fs.stat(cargo)).mtimeMs).toBe(fixed.getTime());
    await ensureDioxusSandbox(runtimeDataDir, { dioxusVersion: '0.7' });
    await stageDioxusArtifact(runtimeDataDir, { ...artifact('card'), css: ':root {}' });
    expect(await fs.readFile(cargo, 'utf8')).toContain('version = "0.7"');
    expect(await fs.readFile(path.join(dir, 'assets/main.css'), 'utf8')).toBe(':root {}');
    await stageDioxusArtifact(runtimeDataDir, artifact('another component'));
    expect(await fs.readFile(path.join(dir, 'assets/main.css'), 'utf8')).toBe(':root {}');
  });

  it('adds the prelude without duplicating or wrapping a public Artifact', () => {
    const source = 'pub fn Artifact() -> Element { rsx! { p {} } }';
    const normalized = normalizeDioxusArtifactSource(runtimeDataDir, source);
    expect(normalized).toBe(`use dioxus::prelude::*;\n\n${source}\n`);
    expect(normalizeDioxusArtifactSource(runtimeDataDir, normalized)).toBe(normalized);
  });

  it.each(['\n', ' '])('makes a private Artifact component public after a component attribute (%j)', (spacing) => {
    const normalized = normalizeDioxusArtifactSource(runtimeDataDir, `#[component]${spacing}fn Artifact() -> Element { rsx! {} }`);
    expect(normalized).toContain(`#[component]${spacing}pub fn Artifact()`);
    expect(normalized.match(/fn Artifact/g)).toHaveLength(1);
  });

  it('wraps a named no-props component', () => {
    const normalized = normalizeDioxusArtifactSource(runtimeDataDir, '#[component]\nfn HeroCard() -> Element { rsx! { div {} } }');
    expect(normalized).toContain('pub fn Artifact() -> Element');
    expect(normalized).toContain('rsx! { HeroCard {} }');
  });

  it('wraps bare rsx as a component expression', () => {
    expect(normalizeDioxusArtifactSource(runtimeDataDir, 'rsx! { div {} };')).toContain('Element {\nrsx! { div {} }\n}');
  });
});

describe('Dioxus sandbox compiler', () => {
  it.each(['dx', 'cargo'] as const)('reports missing %s without starting a compiler', async (missing) => {
    const spawnFn = vi.fn();
    const result = await buildDioxusSandbox(runtimeDataDir, { hasBinaryFn: (bin) => bin !== missing, spawnFn });
    expect(result).toMatchObject({ ok: false, code: 'TOOLCHAIN_MISSING', message: expect.stringContaining(missing) });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('uses only dx web build arguments and bounds the compiler logs', async () => {
    const spawnFn = vi.fn<NonNullable<DioxusSandboxBuildOptions['spawnFn']>>((_bin, _args, options) => {
      const { child, process } = fakeChild();
      void writeBundle(options.cwd as string, 'release', true).then(() => {
        child.stdout.write('x'.repeat(70 * 1024));
        child.emit('close', 0, null);
      }, (err: unknown) => child.emit('error', err));
      return process;
    });
    const result = await buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, release: true });
    expect(result).toMatchObject({ ok: true, outputDir: expect.stringContaining(path.join('release', 'web', 'public')) });
    expect(result.logs).toHaveLength(64 * 1024 + '\n[build logs truncated]'.length);
    expect(spawnFn).toHaveBeenCalledExactlyOnceWith(process.platform === 'win32' ? 'dx.exe' : 'dx',
      ['build', '--platform', 'web', '--release'],
      expect.objectContaining({ shell: false, cwd: resolveDioxusSandboxDir(runtimeDataDir) }));
  });

  it('serializes source staging, compilation and publication across projects', async () => {
    const first = signal<ReturnType<typeof fakeChild>>();
    const second = signal<ReturnType<typeof fakeChild>>();
    const sources: string[] = [];
    const cwd = resolveDioxusSandboxDir(runtimeDataDir);
    const spawnFn = vi.fn(() => {
      const fake = fakeChild();
      sources.push(readFileSync(path.join(cwd, 'src', 'artifact.rs'), 'utf8'));
      (sources.length === 1 ? first : second).resolve(fake);
      return fake.process;
    });
    const build1 = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, artifact: { ...artifact('first'), css: ':root {}' }, projectId: 'p1' });
    const build2 = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, artifact: artifact('second'), projectId: 'p2' });
    const child1 = (await first.promise).child;
    expect(await getDioxusSandboxStatus(runtimeDataDir, toolchain)).toMatchObject({ initialized: true, building: true });
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(sources[0]).toContain('first');
    await writeBundle(cwd, 'first');
    child1.emit('close', 0, null);
    const firstResult = await build1;
    const child2 = (await second.promise).child;
    expect(sources[1]).toContain('second');
    await writeBundle(cwd, 'second');
    child2.emit('close', 0, null);
    const secondResult = await build2;
    expect(firstResult.ok && secondResult.ok).toBe(true);
    for (const [id, label] of [['p1', 'first'], ['p2', 'second']] as const) {
      const bundle = await getDioxusSandboxPreviewDir(runtimeDataDir, id);
      expect(await fs.readFile(path.join(bundle!, 'wasm', 'app_bg.wasm'), 'utf8')).toBe(label);
      expect(await fs.readFile(path.join(bundle!, 'assets', 'od-sandbox.css'), 'utf8'))
        .toContain(label === 'first' ? ':root {}' : 'font-family');
    }
    expect((await getDioxusSandboxStatus(runtimeDataDir, toolchain)).building).toBe(false);
  });

  it('does not replace a published snapshot when a later build emits no bundle', async () => {
    const cwd = resolveDioxusSandboxDir(runtimeDataDir);
    const initial = await buildDioxusSandbox(runtimeDataDir, {
      ...toolchain, projectId: 'p1', spawnFn: () => {
        const { child, process } = fakeChild();
        void writeBundle(cwd, 'previous build').then(() => child.emit('close', 0, null), (err: unknown) => child.emit('error', err));
        return process;
      },
    });
    expect(initial.ok).toBe(true);
    const snapshot = await getDioxusSandboxPreviewDir(runtimeDataDir, 'p1');
    const later = await buildDioxusSandbox(runtimeDataDir, {
      ...toolchain, projectId: 'p1', spawnFn: () => {
        const { child, process } = fakeChild();
        queueMicrotask(() => child.emit('close', 0, null));
        return process;
      },
    });
    expect(later).toMatchObject({ ok: false, code: 'OUTPUT_MISSING' });
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'p1')).toBe(snapshot);
    expect(await fs.readFile(path.join(snapshot!, 'wasm', 'app_bg.wasm'), 'utf8')).toBe('previous build');
  });

  it('kills a timed-out build before moving on and never publishes stale output', async () => {
    const cwd = resolveDioxusSandboxDir(runtimeDataDir);
    await writeBundle(cwd, 'old');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = signal<ReturnType<typeof fakeChild>>();
    const spawnFn = () => {
      const fake = fakeChild();
      started.resolve(fake);
      return fake.process;
    };
    const build = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, timeoutMs: 100, projectId: 'p1' });
    const fake = await started.promise;
    await vi.advanceTimersByTimeAsync(99);
    expect(fake.child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await build).toMatchObject({ ok: false, code: 'BUILD_TIMEOUT' });
    expect(fake.child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'p1')).toBeNull();
    await expect(fs.access(path.join(cwd, 'target', 'dx', 'od_dioxus_sandbox', 'debug', 'web', 'public'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancels both the active and queued builds at daemon shutdown', async () => {
    const started = signal<ReturnType<typeof fakeChild>>();
    const spawnFn = vi.fn(() => {
      const fake = fakeChild();
      started.resolve(fake);
      return fake.process;
    });
    const build1 = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn });
    const build2 = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn });
    const fake = await started.promise;
    await shutdownDioxusSandbox(runtimeDataDir);
    for (const build of [build1, build2]) expect(await build).toMatchObject({ ok: false, code: 'BUILD_CANCELLED' });
    expect(fake.child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });
});

describe('Dioxus sandbox HTTP routes', () => {
  it('reads the authorized entry and serves only that project’s isolated snapshot', async () => {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'p1'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'p1', 'Card.rs'), artifact('from the project').sourceRs);
    const authorizeProjectRequest = vi.fn<AuthorizeProjectRequest>(async (req, res) => {
      if (req.get('x-deny')) { res.sendStatus(403); return false; }
      return true;
    });
    const app = express();
    app.use(express.json());
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => ['p1', 'p2'].includes(id) ? {} : null },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest,
      buildOptions: { ...toolchain, spawnFn: (_command, _args, options) => {
        const cwd = options.cwd as string;
        const { child, process } = fakeChild();
        const source = readFileSync(path.join(cwd, 'src', 'artifact.rs'), 'utf8');
        void writeBundle(cwd, source.includes('from the project') ? 'p1' : 'body').then(() => {
          child.emit('close', 0, null);
        }, (err: unknown) => child.emit('error', err));
        return process;
      } },
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP address');
      const base = `http://127.0.0.1:${address.port}`;
      const status = await fetch(`${base}/api/dioxus-sandbox/status`);
      expect(await status.json()).toMatchObject({ initialized: false, building: false, toolchains: { dx: true, cargo: true } });
      const project = `${base}/api/projects/p1/dioxus-sandbox`;
      const post = (body: object, denied = false) => fetch(`${project}/build`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(denied ? { 'x-deny': '1' } : {}) },
        body: JSON.stringify(body),
      });
      expect((await post({ entry: 'Card.rs' }, true)).status).toBe(403);
      expect((await post({ entry: '../other.rs' })).status).toBe(400);
      const built = await post({ entry: 'Card.rs', css: ':root { color: teal; }' });
      expect(built.status).toBe(200);
      const previewUrl = '/api/projects/p1/dioxus-sandbox/preview/index.html';
      expect(await built.json()).toMatchObject({ ok: true, previewUrl, diagnostics: [], logs: '' });
      const index = await fetch(`${base}${previewUrl}`);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain("import('./wasm/od_dioxus_sandbox.js')");
      expect(index.headers.get('content-security-policy')).toContain('sandbox');
      const script = await fetch(`${project}/preview/wasm/od_dioxus_sandbox.js`);
      expect(script.status).toBe(200);
      expect(await script.text()).toContain("new URL('./app_bg.wasm', import.meta.url)");
      const wasm = await fetch(`${project}/preview/wasm/app_bg.wasm`);
      expect(wasm.status).toBe(200);
      expect(wasm.headers.get('content-type')).toBe('application/wasm');
      expect(wasm.headers.get('document-isolation-policy')).toBe('isolate-and-credentialless');
      expect(wasm.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      expect(await wasm.text()).toBe('p1');
      const css = await fetch(`${project}/preview/assets/od-sandbox.css`);
      expect(await css.text()).toBe(':root { color: teal; }');
      expect((await fetch(`${project}/preview/wasm/app_bg.wasm`, { headers: { 'x-deny': '1' } })).status).toBe(403);
      expect((await fetch(`${project}/preview/%2e%2e%2fsecret.txt`)).status).toBe(400);
      expect((await fetch(`${base}${previewUrl.replace('/p1/', '/p2/')}`)).status).toBe(404);
      expect(await fs.readdir(path.join(projectsDir, 'p1'))).toEqual(['Card.rs']);
      expect(authorizeProjectRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p1', { mode: 'write', capability: 'writeFiles' });
      expect(authorizeProjectRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'p1', { mode: 'read', allowNavigationQuery: true });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });
});
