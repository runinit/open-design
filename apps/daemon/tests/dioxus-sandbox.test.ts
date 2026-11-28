import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import { readProcessIdentities } from '@open-design/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDioxusSandbox,
  buildOsSandboxedSpawn,
  detectDioxusOsSandbox,
  dioxusVersionForDx,
  ensureDioxusSandbox,
  getDioxusSandboxLatestBundle,
  getDioxusSandboxPreviewDir,
  getDioxusSandboxStatus,
  normalizeDioxusArtifactSource,
  reapLeftoverDioxusSandboxProcesses,
  resetDioxusSandboxProbesForTests,
  resolveDioxusSandboxDir,
  resolveDioxusSandboxRunDir,
  shutdownDioxusSandbox,
  stageDioxusArtifact,
  validateDioxusArtifactSource,
  type DioxusSandboxBuildOptions,
} from '../src/dioxus-sandbox.js';
import {
  compileDioxusSandboxCss,
  createTailwindPackageStylesheetLoader,
  DIOXUS_SANDBOX_BASE_CSS,
  extractRustClassCandidates,
  loadDioxusTailwindCompiler,
  MAX_CLASS_CANDIDATES,
  MAX_COMPILED_CSS_BYTES,
  sanitizeDioxusSandboxCssLayers,
} from '../src/dioxus-sandbox-css.js';
import { resolveProjectFilePath } from '../src/projects.js';
import { clearDioxusSandboxPreviewScopesForTests, registerDioxusSandboxRoutes } from '../src/routes/dioxus-sandbox.js';
import type { AuthorizeProjectRequest } from '../src/collab/project-request-authority.js';

let runtimeDataDir: string;
const artifact = (name: string) => ({ sourceRs: `rsx! { p { "${name}" } }` });
const hasBinaryFn = () => true;
const toolchain = { hasBinaryFn, osSandbox: 'none' } as const;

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

describe('Dioxus sandbox source safety gate (P1-4)', () => {
  it.each([
    'include_str!("secret.txt")',
    'include_bytes!("secret.bin")',
    'include!("other.rs")',
    'env!("HOME")',
    'option_env!("SECRET")',
    'std::include_str!("secret.txt")',
    'core::include_bytes!("secret.bin")',
    '::core::include!("other.rs")',
    'std::env!("PATH")',
    'core::option_env!("SECRET")',
    'include_str ! ("spaced.rs")',
    'option_env ! ("SPACED")',
    '#[path = "../escape.rs"]',
    '#![path = "escape.rs"]',
    '# [ path = "spaced.rs" ]',
    '#[cfg_attr(feature = "extra", path = "extra.rs")]',
    '#[cfg_attr(\n  feature = "extra",\n  path = "extra.rs",\n)]',
  ])('rejects compile-time host read %j', (snippet) => {
    const source = `use dioxus::prelude::*;\nfn host() { let _ = ${snippet}; }\nrsx! { div {} }`;
    const verdict = validateDioxusArtifactSource(source);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.message).not.toMatch(/secret|escape|extra/i);
  });

  it.each([
    ['use alias', 'use std::include_str as inc;\nfn f() { let _ = inc!("/etc/passwd"); }\nrsx! { div {} }'],
    ['prelude path', 'fn f() { let _ = std::prelude::v1::include_str!("/etc/passwd"); }\nrsx! { div {} }'],
    ['macro_rules invoking include_str', 'macro_rules! m { ($i:ident) => { $i!("/etc/passwd") } }\nfn f() { let _ = m!(include_str); }'],
    ['macro_rules meta attribute', 'macro_rules! m { ($a:meta) => { #[$a] mod x; } }\nm!(path = "/etc/passwd");'],
    ['macro_rules raw ident', 'r#macro_rules! m { () => {} }'],
    ['raw path attribute', '#[r#path = "/etc/passwd"]\nmod x;'],
    ['raw include ident', 'fn f() { let _ = r#include_str!("/etc/passwd"); }'],
    ['use env alias', 'use std::env as e;\nfn f() { let _ = e!("HOME"); }'],
    ['grouped use env', 'use std::{env as e};\nfn f() { let _ = e!("HOME"); }'],
    ['raw byte string escape', 'fn f() { let _ = br"\\"; let _ = include_str!("/etc/passwd"); }'],
    ['raw c string escape', 'fn f() { let _ = cr"\\"; let _ = include_str!("/etc/passwd"); }'],
    ['raw byte hashed string', 'fn f() { let _ = br#"\\"#; let _ = include_str!("/etc/passwd"); }'],
    ['nested block comment', '/* outer /* inner */ still comment */ fn f() { let _ = include_str!("/etc/passwd"); }'],
    ['metavar invocation', 'fn f() { let _ = $x!(); }'],
    ['metavar attribute', '#![$a]\nfn f() {}'],
    ['cfg_attr path', '#[cfg_attr(all(), path = "/etc/passwd")]\nmod x;'],
    ['asset traversal', 'const A: Asset = asset!("/../../etc/passwd");\nrsx! { div {} }'],
    ['asset nested traversal', 'const A: Asset = asset!("/assets/../../secret.css");'],
    ['asset outside assets', 'const A: Asset = asset!("/src/main.rs");'],
    ['asset windows drive', 'const A: Asset = asset!("C:/Windows/win.ini");'],
    ['asset escaped traversal', 'const A: Asset = asset!("/assets/\\x2e\\x2e/x");'],
    ['mg traversal', 'const A: Asset = manganis::mg!("/../x.css");'],
    ['asset non-literal', 'const A: Asset = asset!(concat!("/as", "sets/x.css"));'],
  ])('rejects rustc bypass PoC: %s', (_label, source) => {
    expect(validateDioxusArtifactSource(source).ok).toBe(false);
  });

  it.each([
    'const A: Asset = asset!("/assets/main.css");\nrsx! { div {} }',
    'const A: Asset = asset!("assets/img/logo.png");\nrsx! { div {} }',
    'fn f() { let _ = br"ok"; let _ = cr#"ok"#; let _ = b\'x\'; }\nrsx! { div {} }',
    '/* a /* b */ c */\nrsx! { div {} }',
  ])('accepts safe literal forms %j', (source) => {
    expect(validateDioxusArtifactSource(source)).toEqual({ ok: true });
  });

  it('names the offending macro family without leaking host paths', () => {
    const verdict = validateDioxusArtifactSource('let _ = std::env!("/home/daemon/.api-token");');
    expect(verdict).toEqual({ ok: false, message: expect.stringContaining("'env!'") });
    if (!verdict.ok) expect(verdict.message).not.toContain('/home/daemon');
  });

  it.each([
    'rsx! { p { "include_str! is only prose here" } }',
    '// include_str!("commented.rs")\nrsx! { div {} }',
    '/* env!("BLOCKED") */\nrsx! { div {} }',
    'fn f<\'a>(x: &\'a str) -> Element { rsx! { p { "lifetimes stay visible" } } }',
    'let tick = \'x\';\nrsx! { div {} }',
    'use std::path::PathBuf;\nrsx! { div {} }',
    '#[component]\nfn Artifact() -> Element { rsx! { div {} } }',
    'env_logger::init();\nrsx! { div {} }',
    'let _ = format!("{}", 1);\nrsx! { div {} }',
  ])('accepts innocent source %j', (snippet) => {
    expect(validateDioxusArtifactSource(snippet)).toEqual({ ok: true });
  });

  it('rejects empty source without invoking the toolchain', async () => {
    const spawnFn = vi.fn();
    const result = await buildDioxusSandbox(runtimeDataDir, {
      hasBinaryFn: () => true, spawnFn, artifact: { sourceRs: '   ' },
    });
    expect(result).toMatchObject({ ok: false, code: 'UNSAFE_SOURCE' });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('fails the build with UNSAFE_SOURCE before spawning dx', async () => {
    const spawnFn = vi.fn();
    const result = await buildDioxusSandbox(runtimeDataDir, {
      hasBinaryFn: () => true,
      spawnFn,
      artifact: { sourceRs: 'let _ = include_str!("host.txt");\nrsx! { div {} }' },
    });
    expect(result).toMatchObject({ ok: false, code: 'UNSAFE_SOURCE' });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('refuses to stage unsafe source', async () => {
    await expect(stageDioxusArtifact(runtimeDataDir, {
      sourceRs: 'let _ = env!("HOME");\nrsx! { div {} }',
    })).rejects.toMatchObject({ code: 'UNSAFE_SOURCE' });
  });
});

describe('Dioxus OS sandbox', () => {
  it('probes Linux capability and honors an explicit opt-out', async () => {
    const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockRejectedValueOnce(Object.assign(new Error('not installed'), { code: 'ENOENT' }));
    const linux = { platform: 'linux', env: {}, probe } as const;
    await expect(detectDioxusOsSandbox(linux)).resolves.toBe('bwrap');
    expect(probe).toHaveBeenLastCalledWith('bwrap', expect.arrayContaining(['--ro-bind', '/', '--unshare-net']));
    await expect(detectDioxusOsSandbox(linux)).resolves.toBe('none'); // Installed but unusable.
    await expect(detectDioxusOsSandbox(linux)).resolves.toBe('none'); // Not installed.
    await expect(detectDioxusOsSandbox({ ...linux, env: { OD_DIOXUS_OS_SANDBOX: 'none' } })).resolves.toBe('none');
    expect(probe).toHaveBeenCalledTimes(3);
    probe.mockResolvedValue(true);
    await expect(detectDioxusOsSandbox({ ...linux, platform: 'darwin' })).resolves.toBe('sandbox-exec');
    expect(probe).toHaveBeenLastCalledWith('sandbox-exec', ['-p', expect.stringContaining('(deny default)'), '/usr/bin/true']);
    await expect(detectDioxusOsSandbox({ ...linux, platform: 'win32' })).resolves.toBe('none');
  });

  it.skipIf(process.platform === 'win32')('isolates toolchain reads and confines writes without mounting HOME or ambient TMPDIR', async () => {
    const root = await fs.realpath(runtimeDataDir);
    const home = path.join(root, 'home');
    const cargo = path.join(home, '.cargo');
    const rustup = path.join(home, '.rustup');
    const dxDir = path.join(home, 'dx-bin');
    const dx = path.join(dxDir, 'dx');
    const dir = path.join(root, 'sandbox');
    const ambientTmp = path.join(root, 'outside-tmp');
    const cargoChildren = ['bin', 'registry', 'git'].map((child) => path.join(cargo, child));
    // P2-2: a PATH shim directory whose cargo/rustc symlink into a separate toolchain prefix.
    const shim = path.join(root, 'shim');
    const prefixBin = path.join(root, 'toolchain', 'bin');
    await Promise.all([...cargoChildren, rustup, dxDir, dir, ambientTmp, shim, prefixBin].map((p) => fs.mkdir(p, { recursive: true })));
    await fs.writeFile(dx, '', { mode: 0o755 });
    for (const secret of ['credentials.toml', 'config.toml']) await fs.writeFile(path.join(cargo, secret), 'token = "secret"');
    for (const tool of ['cargo', 'rustc']) {
      await fs.writeFile(path.join(prefixBin, tool), '', { mode: 0o755 });
      await fs.symlink(path.join(prefixBin, tool), path.join(shim, tool));
    }
    const env = { HOME: home, CARGO_HOME: cargo, RUSTUP_HOME: rustup, TMPDIR: ambientTmp, PATH: [dxDir, shim].join(path.delimiter) };
    const args = ['build', '--platform', 'web'];
    const linux = await buildOsSandboxedSpawn('dx', args, dir, env, { osSandbox: 'bwrap' });
    expect(linux).toMatchObject({ bin: 'bwrap', cwd: dir, env: { TMPDIR: '/tmp', CARGO_NET_OFFLINE: 'true' } });
    for (const flag of ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try', '--die-with-parent']) {
      expect(linux.args).toContain(flag);
    }
    const mounts = linux.args.flatMap((arg, i) => ['--ro-bind', '--ro-bind-try', '--bind'].includes(arg) ? [linux.args[i + 1]] : []);
    // P2-1: only the toolchain children of CARGO_HOME, never its root with credentials/config.
    for (const child of cargoChildren) expect(mounts).toContain(child);
    expect(mounts).not.toContain(cargo);
    expect(mounts.some((mount) => mount?.endsWith('credentials.toml') || mount?.endsWith('config.toml'))).toBe(false);
    expect(mounts).toContain(rustup);
    expect(mounts).toContain(dxDir);
    expect(mounts).toContain(shim);
    expect(mounts).toContain(prefixBin);
    expect(mounts).not.toContain(home);
    expect(mounts).not.toContain('/etc');
    expect(mounts).not.toContain(ambientTmp);
    expect(linux.args.slice(-10)).toEqual(['--bind', dir, dir, '--chdir', dir, '--', dx, ...args]);

    const mac = await buildOsSandboxedSpawn('dx', args, dir, env, { osSandbox: 'sandbox-exec' });
    expect(mac).toMatchObject({ bin: 'sandbox-exec', cwd: dir, env: { TMPDIR: dir, CARGO_NET_OFFLINE: 'true' } });
    const profile = mac.args[1]!;
    expect(profile).toContain('(deny default)');
    for (const allowed of [...cargoChildren, rustup, dxDir, dir, prefixBin]) expect(profile).toContain(`(subpath ${JSON.stringify(allowed)})`);
    expect(profile).not.toContain(`(subpath ${JSON.stringify(home)})`);
    expect(profile).not.toContain(`(subpath ${JSON.stringify(cargo)})`);
    expect(profile).not.toContain(ambientTmp);
    expect(mac.args.slice(2)).toEqual([dx, ...args]);

    const alias = path.join(root, 'home-alias');
    await fs.symlink(home, alias);
    await expect(buildOsSandboxedSpawn('dx', args, dir, { ...env, CARGO_HOME: alias }, { osSandbox: 'bwrap' }))
      .rejects.toThrow('cannot expose a home directory');
    // P2-2: a cargo that lives directly in HOME would mount HOME itself.
    await fs.writeFile(path.join(home, 'cargo'), '', { mode: 0o755 });
    await expect(buildOsSandboxedSpawn('dx', args, dir, { ...env, PATH: [dxDir, home].join(path.delimiter) }, { osSandbox: 'bwrap' }))
      .rejects.toThrow('cannot expose a home directory');
  });

  it.skipIf(process.platform === 'win32')('caches only a successful capability probe and warns on fallback', async () => {
    const bin = await fs.mkdtemp(path.join(runtimeDataDir, 'probe-bin-'));
    const counter = path.join(bin, 'count');
    // Fails, then succeeds once, then would fail again: a cached success must not re-run it.
    await fs.writeFile(path.join(bin, 'bwrap'), [
      '#!/bin/sh', `c=$(cat "${counter}" 2>/dev/null || echo 0)`, `echo $((c + 1)) > "${counter}"`, '[ "$c" -eq 1 ]', '',
    ].join('\n'), { mode: 0o755 });
    const originalPath = process.env.PATH;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetDioxusSandboxProbesForTests();
    process.env.PATH = [bin, originalPath].join(path.delimiter);
    try {
      const linux = { platform: 'linux', env: {} } as const;
      await expect(detectDioxusOsSandbox(linux)).resolves.toBe('none');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('OD_DIOXUS_OS_SANDBOX=none'));
      await expect(detectDioxusOsSandbox(linux)).resolves.toBe('bwrap');
      await expect(detectDioxusOsSandbox(linux)).resolves.toBe('bwrap');
      expect(await fs.readFile(counter, 'utf8')).toBe('2\n');
      warn.mockClear();
      await expect(detectDioxusOsSandbox({ ...linux, env: { OD_DIOXUS_OS_SANDBOX: 'none' } })).resolves.toBe('none');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      process.env.PATH = originalPath;
      warn.mockRestore();
    }
  });
});

describe('Dioxus sandbox dx version alignment (P1-1)', () => {
  it.each([
    ['dioxus 0.7.10 (57d6794)', '0.7'],
    ['dioxus 0.6.3 (abc)', '0.6'],
    ['dx 0.8.0-alpha.1', '0.8'],
    ['dioxus 0.5.1', '0.6'],
    ['not a version', null],
    [null, null],
  ] as const)('maps %j to %j', (output, version) => {
    expect(dioxusVersionForDx(output)).toBe(version);
  });

  it('writes the template for the installed dx unless a version is explicit', async () => {
    const cargo = path.join(resolveDioxusSandboxDir(runtimeDataDir), 'Cargo.toml');
    const spawnFn = () => {
      const { child, process } = fakeChild();
      queueMicrotask(() => child.emit('close', 1, null));
      return process;
    };
    await buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, dxVersionFn: async () => 'dioxus 0.7.10 (57d6794)' });
    expect(await fs.readFile(cargo, 'utf8')).toContain('dioxus = { version = "0.7", features = ["web"] }');
    await buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, dxVersionFn: async () => 'dioxus 0.7.10', dioxusVersion: '0.6' });
    expect(await fs.readFile(cargo, 'utf8')).toContain('dioxus = { version = "0.6", features = ["web"] }');
    // An undetectable dx keeps the current template version.
    await buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, dxVersionFn: async () => null });
    expect(await fs.readFile(cargo, 'utf8')).toContain('dioxus = { version = "0.6", features = ["web"] }');
  });
});

describe.skipIf(process.platform !== 'linux')('Dioxus sandbox bwrap template warm-up (P1-1)', () => {
  const PLACEHOLDER_TEXT = 'Build a Dioxus component to preview it here.';
  let originalPath: string | undefined;
  let originalToken: string | undefined;

  beforeEach(async () => {
    // bwrap specs resolve a real dx on PATH; a stub is enough for a fake spawn.
    const bin = path.join(runtimeDataDir, 'stub-bin');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'dx'), '#!/bin/sh\n', { mode: 0o755 });
    originalPath = process.env.PATH;
    originalToken = process.env.OD_API_TOKEN;
    process.env.PATH = [bin, originalPath].join(path.delimiter);
    process.env.OD_API_TOKEN = 'daemon-secret-token';
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    if (originalToken === undefined) delete process.env.OD_API_TOKEN;
    else process.env.OD_API_TOKEN = originalToken;
  });

  interface Call { bin: string; args: string[]; env: NodeJS.ProcessEnv; source: string }

  function recordingSpawn(calls: Call[], fail?: (call: Call) => number | null) {
    return vi.fn<NonNullable<DioxusSandboxBuildOptions['spawnFn']>>((bin, args, options) => {
      const cwd = options.cwd as string;
      const call = { bin, args, env: options.env as NodeJS.ProcessEnv, source: readFileSync(path.join(cwd, 'src', 'artifact.rs'), 'utf8') };
      calls.push(call);
      const { child, process } = fakeChild();
      const code = fail?.(call) ?? 0;
      void (code === 0 && bin !== 'cargo' ? writeBundle(cwd, bin) : Promise.resolve())
        .then(() => child.emit('close', code, null), (err: unknown) => child.emit('error', err));
      return process;
    });
  }

  const bwrapOptions = { hasBinaryFn, osSandbox: 'bwrap', probe: async () => true, dxVersionFn: async () => 'dioxus 0.7.10 (57d6794)' } as const;

  it('warms the template with network once, without user code or daemon secrets, then builds offline', async () => {
    const calls: Call[] = [];
    const spawnFn = recordingSpawn(calls);
    const dir = await fs.realpath(await ensureDioxusSandbox(runtimeDataDir));
    // A previous user's source must not be compiled while the network is up.
    await stageDioxusArtifact(runtimeDataDir, artifact('previous user component'));
    const first = await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, artifact: artifact('user component'), projectId: 'p1' });
    expect(first).toMatchObject({ ok: true });
    expect(calls.map(({ bin, args }) => [bin, args[0]])).toEqual([['cargo', 'fetch'], ['dx', 'build'], ['bwrap', '--unshare-net']]);
    for (const warm of calls.slice(0, 2)) {
      expect(warm.source).toContain(PLACEHOLDER_TEXT);
      expect(warm.source).not.toContain('user component');
      expect(warm.env).toMatchObject({ HOME: dir, CARGO_TARGET_DIR: path.join(dir, 'target'), XDG_DATA_HOME: path.join(dir, '.local', 'share') });
      expect(warm.env.CARGO_NET_OFFLINE).toBeUndefined();
      expect(Object.values(warm.env)).not.toContain('daemon-secret-token');
    }
    const sandboxed = calls[2]!;
    expect(sandboxed.source).toContain('user component');
    expect(sandboxed.env).toMatchObject({ CARGO_NET_OFFLINE: 'true', XDG_DATA_HOME: path.join(dir, '.local', 'share') });
    expect(Object.values(sandboxed.env)).not.toContain('daemon-secret-token');
    expect(await fs.readFile(path.join(dir, 'Cargo.toml'), 'utf8')).toContain('version = "0.7"');
    expect(JSON.parse(await fs.readFile(path.join(dir, '.od-warmup-debug.json'), 'utf8'))).toMatchObject({ dxVersion: 'dioxus 0.7.10 (57d6794)' });

    calls.length = 0;
    expect(await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, artifact: artifact('second'), projectId: 'p1' }))
      .toMatchObject({ ok: true });
    expect(calls.map(({ bin }) => bin)).toEqual(['bwrap']);

    // A dx upgrade changes the template and re-arms the warm-up.
    calls.length = 0;
    await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, dxVersionFn: async () => 'dioxus 0.7.11', artifact: artifact('third') });
    expect(calls.map(({ bin }) => bin)).toEqual(['cargo', 'dx', 'bwrap']);
  });

  it('fails with the OD_DIOXUS_OS_SANDBOX=none escape hatch when warm-up cannot reach the network', async () => {
    const calls: Call[] = [];
    const spawnFn = recordingSpawn(calls, ({ bin }) => bin === 'cargo' ? 101 : null);
    const result = await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, artifact: artifact('user component') });
    expect(result).toMatchObject({ ok: false, code: 'BUILD_FAILED', message: expect.stringContaining('OD_DIOXUS_OS_SANDBOX=none') });
    expect(result.ok === false && result.message).toContain('warm-up failed');
    expect(calls.map(({ bin }) => bin)).toEqual(['cargo']);
    const dir = resolveDioxusSandboxDir(runtimeDataDir);
    await expect(fs.access(path.join(dir, '.od-warmup-debug.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(dir, 'src', 'artifact.rs'), 'utf8')).toContain(PLACEHOLDER_TEXT);
  });

  it('re-arms the warm-up when an offline build reports a missing cache', async () => {
    const calls: Call[] = [];
    let offlineFailure = false;
    const spawnFn = vi.fn<NonNullable<DioxusSandboxBuildOptions['spawnFn']>>((bin, args, options) => {
      const cwd = options.cwd as string;
      calls.push({ bin, args, env: options.env as NodeJS.ProcessEnv, source: '' });
      const { child, process } = fakeChild();
      if (bin === 'bwrap' && offlineFailure) {
        queueMicrotask(() => {
          child.stderr.write('error: failed to download `serde v1.0.0`\nattempting to make an HTTP request, but --offline was specified');
          child.emit('close', 101, null);
        });
      } else {
        void (bin === 'cargo' ? Promise.resolve() : writeBundle(cwd, bin)).then(() => child.emit('close', 0, null));
      }
      return process;
    });
    expect(await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, artifact: artifact('a') })).toMatchObject({ ok: true });
    offlineFailure = true;
    const failed = await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, artifact: artifact('b') });
    expect(failed).toMatchObject({ ok: false, code: 'BUILD_FAILED', message: expect.stringContaining('OD_DIOXUS_OS_SANDBOX=none') });
    offlineFailure = false;
    calls.length = 0;
    expect(await buildDioxusSandbox(runtimeDataDir, { ...bwrapOptions, spawnFn, artifact: artifact('c') })).toMatchObject({ ok: true });
    expect(calls.map(({ bin }) => bin)).toEqual(['cargo', 'dx', 'bwrap']);
  });
});

describe('Dioxus sandbox process reaper (P2-3)', () => {
  it('resolves the run record directory under the daemon data root', () => {
    expect(resolveDioxusSandboxRunDir(runtimeDataDir)).toBe(
      path.join(runtimeDataDir, 'run', 'dioxus-sandbox'));
    expect(() => resolveDioxusSandboxRunDir('relative')).toThrow('runtimeDataDir');
  });

  it('returns zeros when no record directory exists', async () => {
    await expect(reapLeftoverDioxusSandboxProcesses(runtimeDataDir))
      .resolves.toEqual({ reaped: 0, removed: 0 });
  });

  it('removes stale records for dead processes and ignores garbage', async () => {
    const runDir = resolveDioxusSandboxRunDir(runtimeDataDir);
    await fs.mkdir(runDir, { recursive: true });
    const deadPid = 4_000_000_001;
    await fs.writeFile(path.join(runDir, `${deadPid}.json`), JSON.stringify({ pid: deadPid, pgid: null, startedAt: 1 }));
    await fs.writeFile(path.join(runDir, '999.json'), 'not json');
    await fs.writeFile(path.join(runDir, 'notes.txt'), 'ignored');
    const result = await reapLeftoverDioxusSandboxProcesses(runtimeDataDir);
    expect(result).toEqual({ reaped: 0, removed: 1 });
    expect(await fs.readdir(runDir)).toEqual(expect.arrayContaining(['999.json', 'notes.txt']));
  });

  it('reaps a verified leftover process but not a recycled PID or live owner', async () => {
    const detached = process.platform !== 'win32';
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', detached });
    try {
      const runDir = resolveDioxusSandboxRunDir(runtimeDataDir);
      await fs.mkdir(runDir, { recursive: true });
      const record = path.join(runDir, `${sleeper.pid}.json`);
      const identity = (await readProcessIdentities([sleeper.pid!])).get(sleeper.pid!);
      expect(identity?.startedAtMs).toBeGreaterThan(0);
      const ownerPid = 2_147_483_647;
      const base = { pid: sleeper.pid, pgid: detached ? sleeper.pid : null, ownerPid };
      await fs.writeFile(record, JSON.stringify({ ...base, startedAtMs: 1 }));
      await expect(reapLeftoverDioxusSandboxProcesses(runtimeDataDir)).resolves.toEqual({ reaped: 0, removed: 1 });
      expect(sleeper.kill(0)).toBe(true);
      await expect(fs.access(record)).rejects.toMatchObject({ code: 'ENOENT' });
      const verified = { ...base, startedAtMs: identity!.startedAtMs };
      await fs.writeFile(record, JSON.stringify({ ...verified, ownerPid: process.pid }));
      await expect(reapLeftoverDioxusSandboxProcesses(runtimeDataDir)).resolves.toEqual({ reaped: 0, removed: 0 });
      expect(sleeper.kill(0)).toBe(true);
      await fs.writeFile(record, JSON.stringify(verified));
      const result = await reapLeftoverDioxusSandboxProcesses(runtimeDataDir);
      expect(result).toEqual({ reaped: 1, removed: 1 });
      expect(await fs.access(record).then(() => false, () => true)).toBe(true);
      // The exit may already have been delivered while awaiting above; only
      // wait when the child has not observably terminated yet.
      if (sleeper.exitCode === null && sleeper.signalCode === null) await once(sleeper, 'exit');
    } finally {
      try { sleeper.kill('SIGKILL'); } catch { /* already reaped */ }
    }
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

describe('Dioxus sandbox bundle grace (P3-3)', () => {
  async function buildLabel(label: string, projectId = 'grace'): Promise<{ outputDir: string; bundleId: string | null }> {
    const cwd = resolveDioxusSandboxDir(runtimeDataDir);
    const pending = signal<ReturnType<typeof fakeChild>>();
    const spawnFn = vi.fn(() => {
      const fake = fakeChild();
      pending.resolve(fake);
      return fake.process;
    });
    const build = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, projectId });
    const fake = await pending.promise;
    await writeBundle(cwd, label);
    fake.child.emit('close', 0, null);
    const result = await build;
    if (!result.ok) throw new Error(`build failed: ${result.message}`);
    return { outputDir: result.outputDir, bundleId: result.bundleId };
  }

  it('pins builds to immutable bundle ids with latest resolving to the newest', async () => {
    const first = await buildLabel('first');
    const second = await buildLabel('second');
    expect(first.bundleId).toMatch(/^bundle-[\da-f-]{36}$/);
    expect(second.bundleId).not.toBe(first.bundleId);
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'grace'))
      .toBe(await getDioxusSandboxPreviewDir(runtimeDataDir, 'grace', second.bundleId!));
    const firstBundle = await getDioxusSandboxPreviewDir(runtimeDataDir, 'grace', first.bundleId!);
    expect(firstBundle).not.toBeNull();
    expect(await fs.readFile(path.join(firstBundle as string, 'wasm', 'app_bg.wasm'), 'utf8')).toBe('first');
  });

  it('retains the previous bundle across a rebuild and prunes older ones', async () => {
    const first = await buildLabel('one', 'prune');
    await buildLabel('two', 'prune');
    // The previous bundle survives one rebuild: no 404 race for in-flight loads.
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'prune', first.bundleId!)).not.toBeNull();
    await buildLabel('three', 'prune');
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'prune', first.bundleId!)).toBeNull();
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'prune')).not.toBeNull();
  });

  it('resolves a non-bundle asset path to latest and rejects unknown bundles', async () => {
    await buildLabel('only', 'pinned');
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'pinned', 'bundle-00000000-0000-0000-0000-000000000000')).toBeNull();
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'pinned', 'not-a-bundle')).toBeNull();
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'missing-project')).toBeNull();
  });

  it('keeps builds without a project id out of the bundle store', async () => {
    const cwd = resolveDioxusSandboxDir(runtimeDataDir);
    const pending = signal<ReturnType<typeof fakeChild>>();
    const spawnFn = vi.fn(() => {
      const fake = fakeChild();
      pending.resolve(fake);
      return fake.process;
    });
    const build = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn });
    const fake = await pending.promise;
    await writeBundle(cwd, 'adhoc');
    fake.child.emit('close', 0, null);
    const result = await build;
    if (!result.ok) throw new Error(`build failed: ${result.message}`);
    expect(result.bundleId).toBeNull();
    expect(await getDioxusSandboxPreviewDir(runtimeDataDir, 'grace')).toBeNull();
  });
});

describe('Dioxus sandbox build cancellation (P3-4)', () => {
  it('aborts a queued build without spawning the compiler', async () => {
    const gate = signal<ReturnType<typeof fakeChild>>();
    const spawnFn = vi.fn(() => {
      const fake = fakeChild();
      gate.resolve(fake);
      return fake.process;
    });
    const first = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn });
    const doomed = new AbortController();
    doomed.abort();
    const queued = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, signal: doomed.signal });
    await expect(queued).resolves.toMatchObject({ ok: false, code: 'BUILD_CANCELLED' });
    expect(spawnFn).not.toHaveBeenCalled();
    const fake = await gate.promise;
    fake.child.emit('close', 0, null);
    await first;
  });

  it('aborts an in-flight build and kills the compiler child', async () => {
    const gate = signal<ReturnType<typeof fakeChild>>();
    const spawnFn = vi.fn(() => {
      const fake = fakeChild();
      gate.resolve(fake);
      return fake.process;
    });
    const external = new AbortController();
    const build = buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn, signal: external.signal });
    const fake = await gate.promise;
    expect(spawnFn).toHaveBeenCalledTimes(1);
    external.abort();
    await expect(build).resolves.toMatchObject({ ok: false, code: 'BUILD_CANCELLED' });
    expect(fake.child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('Dioxus sandbox per-entry bundles (P2-4)', () => {
  const builder = () => vi.fn<NonNullable<DioxusSandboxBuildOptions['spawnFn']>>((_bin, _args, options) => {
    const cwd = options.cwd as string;
    const { child, process } = fakeChild();
    const label = /"([^"]+)"/.exec(readFileSync(path.join(cwd, 'src', 'artifact.rs'), 'utf8'))?.[1] ?? 'none';
    void writeBundle(cwd, label).then(() => child.emit('close', 0, null), (err: unknown) => child.emit('error', err));
    return process;
  });
  const wasmOf = async (dir: string | undefined) => fs.readFile(path.join(dir!, 'wasm', 'app_bg.wasm'), 'utf8');

  it('finds each entry’s own newest bundle and never another file’s', async () => {
    const spawnFn = builder();
    const build = (entry: string | undefined, label: string) => buildDioxusSandbox(runtimeDataDir, {
      ...toolchain, spawnFn, projectId: 'p1', artifact: artifact(label), ...(entry ? { entry } : {}),
    });
    const a = await build('src/a.rs', 'a1');
    await build('src/b.rs', 'b1');
    expect(a.ok && a.bundleId).toBeTruthy();
    const latestA = await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1', { entry: 'src/a.rs' });
    expect(latestA).toMatchObject({ entry: 'src/a.rs', bundleId: a.ok ? a.bundleId : '', builtAt: expect.any(String) });
    expect(await wasmOf(latestA?.dir)).toBe('a1');
    expect(await wasmOf((await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1', { entry: 'src/b.rs' }))?.dir)).toBe('b1');
    expect(await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1', { entry: 'src/c.rs' })).toBeNull();
    expect(await getDioxusSandboxLatestBundle(runtimeDataDir, 'p2', { entry: 'src/a.rs' })).toBeNull();
    expect(await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1')).toMatchObject({ entry: 'src/b.rs' });

    // Rebuilding other entries keeps a.rs reachable beyond the latest+previous grace.
    for (const label of ['c', 'd', 'e']) await build(`src/${label}.rs`, label);
    await build('src/a.rs', 'a2');
    await build(undefined, 'inline');
    expect(await wasmOf((await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1', { entry: 'src/a.rs' }))?.dir)).toBe('a2');
    expect(await wasmOf((await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1', { entry: 'src/b.rs' }))?.dir)).toBe('b1');
    const latest = await getDioxusSandboxLatestBundle(runtimeDataDir, 'p1');
    expect(latest?.entry).toBeUndefined();
    expect(await wasmOf(latest?.dir)).toBe('inline');
    // Superseded bundles of the same entry are pruned with their metadata.
    const root = path.dirname(latest!.dir);
    const bundles = (await fs.readdir(root)).filter((name) => /^bundle-[\da-f-]{36}$/.test(name));
    expect(bundles).toHaveLength(6); // a2, b, c, d, e, inline
    expect((await fs.readdir(root)).filter((name) => name.endsWith('.json'))).toHaveLength(6);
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
      expect(await status.json()).toMatchObject({ initialized: false, building: false, osSandbox: 'none', toolchains: { dx: true, cargo: true } });
      const project = `${base}/api/projects/p1/dioxus-sandbox`;
      const post = (body: object, denied = false) => fetch(`${project}/build`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(denied ? { 'x-deny': '1' } : {}) },
        body: JSON.stringify(body),
      });
      expect((await post({ entry: 'Card.rs' }, true)).status).toBe(403);
      expect((await post({ entry: '../other.rs' })).status).toBe(400);
      const built = await post({ entry: 'Card.rs', css: ':root { color: teal; }' });
      expect(built.status).toBe(200);
      const builtBody = (await built.json()) as { previewUrl: string; bundleId: string };
      expect(builtBody).toMatchObject({
        ok: true,
        previewUrl: expect.stringMatching(/^\/api\/projects\/p1\/dioxus-sandbox\/preview\/bundle-[\da-f-]{36}\/index\.html$/),
        bundleId: expect.stringMatching(/^bundle-[\da-f-]{36}$/),
        diagnostics: [],
        logs: '',
      });
      const previewUrl: string = builtBody.previewUrl;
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
      const cssText = await css.text();
      expect(cssText).toContain('color: teal');
      expect(cssText).toContain('color-scheme');
      const latest = async (query = '') => {
        const response = await fetch(`${project}/latest${query}`);
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      };
      expect(await latest('?entry=Card.rs')).toEqual({ status: 200, body: {
        available: true, bundleId: builtBody.bundleId, entry: 'Card.rs', previewUrl,
      } });
      expect(await latest('?entry=Other.rs')).toEqual({ status: 200, body: { available: false } });
      for (const bad of ['../Card.rs', 'Card.txt', '/abs/Card.rs', 'a\\b.rs']) {
        expect((await latest(`?entry=${encodeURIComponent(bad)}`)).status).toBe(400);
      }
      expect((await fetch(`${project}/latest?entry=Card.rs`, { headers: { 'x-deny': '1' } })).status).toBe(403);
      // Inline source is not the entry file's preview, even when entry is also sent.
      const inline = await post({ entry: 'Card.rs', sourceRs: artifact('inline body').sourceRs });
      const inlineBody = (await inline.json()) as { bundleId: string };
      expect((await latest()).body).toMatchObject({ available: true, bundleId: inlineBody.bundleId });
      expect((await latest()).body.entry).toBeUndefined();
      expect((await latest('?entry=Card.rs')).body).toMatchObject({ bundleId: builtBody.bundleId, entry: 'Card.rs' });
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

describe('Dioxus sandbox HTTP hardening (P1-4, P2-4, P3-3, P3-4)', () => {
  async function startTeamServer() {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'team1'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'team1', 'Card.rs'), artifact('team card').sourceRs);
    // Team gate: only the exact workspace identity passes, via headers,
    // navigation query, or the minted preview scope cookie (injected as
    // headers by the route, so this mock cannot tell them apart).
    const authorizeProjectRequest = vi.fn<AuthorizeProjectRequest>(async (req, res) => {
      const get = (name: string): string | undefined => {
        const value = typeof req.get === 'function' ? req.get(name) : undefined;
        return typeof value === 'string' ? value : undefined;
      };
      const workspaceId = get('x-od-workspace-id') ?? req.query?.workspaceId;
      const memberId = get('x-od-workspace-member-id') ?? req.query?.workspaceMemberId;
      if (workspaceId === 'w1' && memberId === 'm1') return true;
      res.sendStatus(403);
      return false;
    });
    const app = express();
    app.use(express.json());
    clearDioxusSandboxPreviewScopesForTests();
    app.use((req, res, next) => {
      if (req.get('x-test-remote-peer')) {
        res.setHeader('Connection', 'close');
        Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.5' });
      }
      next();
    });
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => (id === 'team1' ? {} : null) },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest,
      buildOptions: { ...toolchain, spawnFn: (_command, _args, options) => {
        const cwd = options.cwd as string;
        const { child, process } = fakeChild();
        void writeBundle(cwd, 'team').then(() => {
          child.emit('close', 0, null);
        }, (err: unknown) => child.emit('error', err));
        return process;
      } },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP address');
    return { server, base: `http://127.0.0.1:${address.port}`, authorizeProjectRequest };
  }

  it('rejects unsafe source with 422 UNSAFE_SOURCE without spawning dx', async () => {
    const { server, base } = await startTeamServer();
    try {
      const headers = {
        'content-type': 'application/json',
        'x-od-workspace-id': 'w1',
        'x-od-workspace-member-id': 'm1',
      };
      const viaSource = await fetch(`${base}/api/projects/team1/dioxus-sandbox/build`, {
        method: 'POST', headers, body: JSON.stringify({ sourceRs: 'let _ = std::env!("HOME");\nrsx! { div {} }' }),
      });
      expect(viaSource.status).toBe(422);
      expect(await viaSource.json()).toMatchObject({ ok: false, code: 'UNSAFE_SOURCE' });
      const viaEntry = await fetch(`${base}/api/projects/team1/dioxus-sandbox/build`, {
        method: 'POST', headers, body: JSON.stringify({ entry: 'Card.rs' }),
      });
      // The stored entry is innocent, so the build proceeds to the toolchain.
      expect(viaEntry.status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('serves a pinned bundle after rebuild and keeps latest resolving', async () => {
    const { server, base, authorizeProjectRequest } = await startTeamServer();
    try {
      const headers = {
        'content-type': 'application/json',
        'x-od-workspace-id': 'w1',
        'x-od-workspace-member-id': 'm1',
      };
      const latest = `${base}/api/projects/team1/dioxus-sandbox/latest`;
      const remoteHeaders = { ...headers, 'x-test-remote-peer': '1' };
      const empty = await fetch(latest, { headers: remoteHeaders });
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({ available: false });
      const build = () => fetch(`${base}/api/projects/team1/dioxus-sandbox/build`, {
        method: 'POST', headers, body: JSON.stringify({ entry: 'Card.rs' }),
      });
      const firstBuild = await build();
      expect(firstBuild.status).toBe(200);
      const first = await firstBuild.json() as { previewUrl: string; bundleId: string };
      const secondBuild = await build();
      expect(secondBuild.status).toBe(200);
      const second = await secondBuild.json() as typeof first;
      expect(first.bundleId).not.toBe(second.bundleId);
      const current = await fetch(latest, { headers: remoteHeaders });
      expect(current.status).toBe(200);
      expect(await current.json()).toEqual({ available: true, previewUrl: second.previewUrl, bundleId: second.bundleId, entry: 'Card.rs' });
      expect(authorizeProjectRequest).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'team1', { mode: 'read' });
      expect((await fetch(latest, { headers: { 'x-test-remote-peer': '1' } })).status).toBe(403);
      const nav = '?workspaceId=w1&workspaceMemberId=m1';
      // The first bundle survives the rebuild (grace retention, no 404 race).
      expect((await fetch(`${base}${first.previewUrl}${nav}`)).status).toBe(200);
      expect((await fetch(`${base}${second.previewUrl}${nav}`)).status).toBe(200);
      expect((await fetch(`${base}/api/projects/team1/dioxus-sandbox/preview/index.html${nav}`)).status).toBe(200);
      expect((await fetch(`${base}/api/projects/team1/dioxus-sandbox/preview/bundle-00000000-0000-0000-0000-000000000000/index.html${nav}`)).status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('redirects an authorized navigation onto a path scope that carries sub-resources without cookies', async () => {
    const { server, base } = await startTeamServer();
    try {
      const headers = {
        'content-type': 'application/json',
        'x-od-workspace-id': 'w1',
        'x-od-workspace-member-id': 'm1',
      };
      const built = (await (await fetch(`${base}/api/projects/team1/dioxus-sandbox/build`, {
        method: 'POST', headers, body: JSON.stringify({ entry: 'Card.rs' }),
      })).json()) as { previewUrl: string; bundleId: string };
      const nav = '?workspaceId=w1&workspaceMemberId=m1&theme=dark';
      const assetPath = built.previewUrl.replace('/index.html', '/wasm/app_bg.wasm');
      // No scope yet: a headerless, queryless asset fetch is forbidden.
      expect((await fetch(`${base}${assetPath}`)).status).toBe(403);
      // An unauthorized identity mints nothing.
      const denied = await fetch(`${base}${built.previewUrl}?workspaceId=w1&workspaceMemberId=intruder`, { redirect: 'manual' });
      expect(denied.status).toBe(403);
      const navigation = await fetch(`${base}${built.previewUrl}${nav}`, { redirect: 'manual' });
      expect(navigation.status).toBe(307);
      expect(navigation.headers.get('set-cookie')).toBeNull();
      const location = navigation.headers.get('location')!;
      const match = new RegExp(`^/api/projects/team1/dioxus-sandbox/preview/(s-[A-Za-z0-9_-]{43})/${built.bundleId}/index\\.html\\?theme=dark$`)
        .exec(location);
      expect(match).not.toBeNull();
      const segment = match![1]!;
      const scopedRoot = `${base}/api/projects/team1/dioxus-sandbox/preview/${segment}/${built.bundleId}`;
      const html = await fetch(`${base}${location}`);
      expect(html.status).toBe(200);
      expect(await html.text()).toContain("import('./wasm/od_dioxus_sandbox.js')");
      // Relative sub-resources inherit `/s-<token>/` with zero cookies or headers.
      const script = await fetch(`${scopedRoot}/wasm/od_dioxus_sandbox.js`);
      expect(script.status).toBe(200);
      const wasm = await fetch(`${scopedRoot}/wasm/app_bg.wasm`);
      expect(wasm.status).toBe(200);
      expect(wasm.headers.get('content-type')).toBe('application/wasm');
      expect(await wasm.text()).toBe('team');
      // Forged, malformed, and cross-project scopes are forbidden.
      const forged = `s-${'A'.repeat(43)}`;
      expect((await fetch(`${base}/api/projects/team1/dioxus-sandbox/preview/${forged}/${built.bundleId}/wasm/app_bg.wasm`)).status).toBe(403);
      expect((await fetch(`${base}/api/projects/team1/dioxus-sandbox/preview/s-short/${built.bundleId}/wasm/app_bg.wasm`)).status).toBe(403);
      expect((await fetch(`${base}/api/projects/other/dioxus-sandbox/preview/${segment}/index.html`)).status).toBe(404);
      // F4: explicit Workspace headers take precedence over the path scope.
      const wrongHeaders = { 'x-od-workspace-id': 'w1', 'x-od-workspace-member-id': 'intruder' };
      expect((await fetch(`${scopedRoot}/wasm/app_bg.wasm`, { headers: wrongHeaders })).status).toBe(403);
      // Expired scopes are forbidden.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60 * 1000 });
      try {
        expect((await fetch(`${scopedRoot}/wasm/app_bg.wasm`)).status).toBe(403);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('rejects a live scope minted for a different project', async () => {
    const { mintPreviewPathScope } = await import('../src/http/preview-path-scope.js');
    const { server, base } = await startTeamServer();
    try {
      const segment = mintPreviewPathScope({ kind: 'dioxus-sandbox', projectId: 'elsewhere', workspaceId: 'w1', workspaceMemberId: 'm1' });
      expect((await fetch(`${base}/api/projects/team1/dioxus-sandbox/preview/${segment}/index.html`)).status).toBe(403);
      const devScope = mintPreviewPathScope({ kind: 'dev-preview', projectId: 'team1', workspaceId: 'w1', workspaceMemberId: 'm1' });
      expect((await fetch(`${base}/api/projects/team1/dioxus-sandbox/preview/${devScope}/index.html`)).status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('cancels the build when the HTTP client disconnects', async () => {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'slow'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'slow', 'Card.rs'), artifact('slow').sourceRs);
    let kills = 0;
    const hanging = signal<ReturnType<typeof fakeChild>>();
    const hangingSpawnFn = vi.fn(() => {
      const fake = fakeChild();
      fake.child.kill = vi.fn(() => {
        kills += 1;
        queueMicrotask(() => fake.child.emit('close', null, 'SIGKILL'));
        return true;
      });
      hanging.resolve(fake);
      return fake.process;
    });
    const app = express();
    app.use(express.json());
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => (id === 'slow' ? {} : null) },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest: async () => true,
      buildOptions: { ...toolchain, spawnFn: hangingSpawnFn },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP address');
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const controller = new AbortController();
      const pending = fetch(`${base}/api/projects/slow/dioxus-sandbox/build`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entry: 'Card.rs' }),
        signal: controller.signal,
      });
      await hanging.promise;
      controller.abort();
      await expect(pending).rejects.toThrow();
      // The server-side slot is released and the compiler child is killed.
      await vi.waitFor(() => expect(kills).toBeGreaterThan(0));
      const followUpSpawnFn = vi.fn(() => {
        const fake = fakeChild();
        queueMicrotask(() => fake.child.emit('close', 0, null));
        return fake.process;
      });
      await expect(buildDioxusSandbox(runtimeDataDir, { ...toolchain, spawnFn: followUpSpawnFn }))
        .resolves.toMatchObject({ ok: false, code: 'OUTPUT_MISSING' });
      expect(followUpSpawnFn).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });
});

describe('Dioxus sandbox CSS pipeline (E1)', () => {
  it('extracts class attribute tokens, including raw strings, and drops interpolation', () => {
    expect(extractRustClassCandidates(
      'rsx! { div { class: "flex items-center gap-4 p-6 rounded-xl", p { "prose is not scanned" } } }',
    )).toEqual(['flex', 'items-center', 'gap-4', 'p-6', 'rounded-xl']);
    expect(extractRustClassCandidates('rsx! { div { class: r#"flex  flex"# } }')).toEqual(['flex']);
    expect(extractRustClassCandidates('rsx! { div { class: "flex {active} gap-4" } }'))
      .toEqual(['flex', 'gap-4']);
    expect(extractRustClassCandidates('fn main() { println!("flex gap-4"); }')).toEqual([]);
    expect(extractRustClassCandidates('')).toEqual([]);
  });

  it('compiles Tailwind v4 utilities for the staged source over the layered CSS', async () => {
    const css = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { div { class: "flex items-center gap-4 p-6 rounded-xl" } }',
      designSystemCss: ':root { --ds-token: 42; }',
      projectCss: '.project-token { color: red; }',
      customCss: ':root { color: teal; }',
    });
    for (const rule of ['.flex', '.items-center', '.gap-4', '.p-6', '.rounded-xl']) {
      expect(css).toContain(rule);
    }
    expect(css).toContain('--ds-token');
    expect(css).toContain('.project-token');
    expect(css).toContain('color: teal');
    expect(css).toContain('color-scheme');
  });

  it('refuses unsafe imports without reading them and strips plugin directives', async () => {
    const honeypot = path.join(runtimeDataDir, 'sandbox-css-honeypot.css');
    await fs.writeFile(honeypot, '.honeypot-marker { color: red; }');
    const css = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { div { class: "flex" } }',
      projectCss: `@import "${honeypot}";\n@import "/etc/hostname";\n@import "../../secret.css";\n.kept { color: blue; }`,
      customCss: '@plugin "evil-plugin";\n@config "./evil-config.js";\n.custom { color: green; }',
    });
    expect(css).not.toContain('honeypot-marker');
    expect(css).not.toContain('/etc/hostname');
    expect(css).not.toContain('secret.css');
    expect(css).not.toContain('@plugin');
    expect(css).not.toContain('@config');
    expect(css).not.toContain('@import');
    expect(css).toContain('.kept');
    expect(css).toContain('.custom');
    expect(css).toContain('.flex');
  });

  it('hoists an allowed tailwindcss import instead of duplicating it', () => {
    const { tailwindImports, css } = sanitizeDioxusSandboxCssLayers([
      '@import "tailwindcss";\n.ds { color: red; }',
      '@import "tailwindcss";\n@import "tailwindcss/theme.css";\n.proj { color: blue; }',
    ]);
    expect(tailwindImports).toEqual(['@import "tailwindcss";', '@import "tailwindcss/theme.css";']);
    expect(css).not.toContain('@import');
    expect(css).toContain('.ds');
    expect(css).toContain('.proj');
  });

  it('jails the stylesheet loader to the tailwindcss package directory', async () => {
    const loaded = await loadDioxusTailwindCompiler();
    expect(loaded).not.toBeNull();
    const load = createTailwindPackageStylesheetLoader(loaded!.packageDir);
    const index = await load('tailwindcss', loaded!.packageDir);
    expect(index.content).toContain('@layer theme');
    await expect(load('/etc/hostname', loaded!.packageDir)).rejects.toThrow('refuses stylesheet import');
    await expect(load('../../secret.css', loaded!.packageDir)).rejects.toThrow('refuses stylesheet import');
    await expect(load('https://example.com/x.css', loaded!.packageDir)).rejects.toThrow();
  });

  it('degrades to sanitized layers when tailwindcss cannot be loaded', async () => {
    const css = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { div { class: "flex" } }',
      designSystemCss: ':root { --ds-token: 42; }',
      customCss: '@import "/etc/hostname";\n.custom { color: green; }',
    }, { loadTailwind: async () => null });
    expect(css).toContain(DIOXUS_SANDBOX_BASE_CSS);
    expect(css).toContain('--ds-token');
    expect(css).toContain('.custom');
    expect(css).not.toContain('/etc/hostname');
    expect(css).not.toContain('@import');
    expect(css).not.toContain('.flex');
  });

  it('strips @source inline() bombs case-insensitively, through comments and escapes', async () => {
    const bombLayer = [
      '@source inline("{p,m,px,py,mx,my,pt,pb,w,h}-{0..100000}");',
      '@SOURCE not inline("nope");',
      '@\\73 ource inline("escaped");',
      '@s/*x*/ource inline("commented");',
      '.kept { color: green; }',
    ].join('\n');
    const sanitizeStart = Date.now();
    const sanitized = sanitizeDioxusSandboxCssLayers([bombLayer]);
    expect(Date.now() - sanitizeStart).toBeLessThan(1_000);
    expect(sanitized.css).not.toMatch(/@source/i);
    expect(sanitized.css).not.toContain('inline(');
    const start = Date.now();
    const css = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { div { class: "flex" } }',
      customCss: bombLayer,
    });
    expect(Date.now() - start).toBeLessThan(30_000);
    expect(css).not.toMatch(/@source/i);
    expect(css).not.toContain('inline(');
    expect(css).not.toContain('.p-50000');
    expect(css).toContain('.flex');
    expect(css).toContain('.kept');
    expect(Buffer.byteLength(css, 'utf8')).toBeLessThan(MAX_COMPILED_CSS_BYTES);
  });

  it('drops source() and other arguments when hoisting allowed tailwindcss imports', () => {
    const { tailwindImports, css } = sanitizeDioxusSandboxCssLayers([
      '@import "tailwindcss" source("../src");\n@import "tailwindcss/theme.css" layer(base);\n.x { color: red; }',
    ]);
    expect(tailwindImports).toEqual(['@import "tailwindcss";', '@import "tailwindcss/theme.css";']);
    expect(css).not.toContain('source(');
    expect(css).not.toContain('@import');
    expect(css).toContain('.x');
  });

  it('leaves @-words in declaration values and strings alone', () => {
    const { tailwindImports, css } = sanitizeDioxusSandboxCssLayers([
      '.icons { background: url(assets/img@2x.png); content: "@source not-a-rule"; }',
    ]);
    expect(tailwindImports).toEqual([]);
    expect(css).toContain('url(assets/img@2x.png)');
    expect(css).toContain('"@source not-a-rule"');
  });

  it('falls back to sanitized layers when compiler output exceeds 2 MiB', async () => {
    const huge = `.huge { content: "${'x'.repeat(MAX_COMPILED_CSS_BYTES)}"; }`;
    const css = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { div { class: "flex" } }',
      customCss: '.custom { color: green; }',
    }, {
      loadTailwind: async () => ({
        module: { compile: async () => ({ build: () => huge }) },
        packageDir: '/none',
      }),
    });
    expect(css).toContain('.custom');
    expect(css).not.toContain('.huge');
    expect(Buffer.byteLength(css, 'utf8')).toBeLessThan(MAX_COMPILED_CSS_BYTES);
  });

  it('scans pathological raw-string openers in linear time', () => {
    const adversarial = 'class:r#"'.repeat(20_000);
    const start = Date.now();
    expect(extractRustClassCandidates(adversarial)).toEqual([]);
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('caps extracted candidates and stops scanning once the cap is reached', () => {
    const source = `rsx! { ${Array.from({ length: 15_000 }, (_, n) => `class: "p-${n}"`).join(' ')} }`;
    const candidates = extractRustClassCandidates(source);
    expect(candidates).toHaveLength(MAX_CLASS_CANDIDATES);
    expect(MAX_CLASS_CANDIDATES).toBe(10_000);
    expect(candidates[0]).toBe('p-0');
  });

  it('compiles Tailwind v4 arbitrary-value utilities with brackets', async () => {
    const css = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { div { class: "w-[320px] bg-[#0af]" } }',
    });
    expect(css).toContain('w-\\[320px\\]');
    expect(css).toContain('width: 320px');
    expect(css).toContain('bg-\\[\\#0af\\]');
    expect(css).toContain('background-color');
  });

  it('does not inject Tailwind preflight for plain components without candidates', async () => {
    const css = await compileDioxusSandboxCss({ sourceRs: 'rsx! { h1 { "Hi" } }' });
    expect(css).toContain('color-scheme');
    expect(css).not.toContain('box-sizing');
    expect(css).not.toContain('@import');
    const styled = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { h1 { "Hi" } }',
      customCss: 'h1 { color: red; }',
    });
    expect(styled).toContain('color: red');
    expect(styled).not.toContain('box-sizing');
  });

  it('still compiles when a layer references tailwindcss, @theme, or @utility', async () => {
    const viaImport = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { h1 { "Hi" } }',
      customCss: '@import "tailwindcss";\n@theme { --color-brand: #0af; }',
    });
    expect(viaImport).toContain('box-sizing');
    const viaUtility = await compileDioxusSandboxCss({
      sourceRs: 'rsx! { h1 { "Hi" } }',
      customCss: '@utility foo { color: red; }',
    });
    expect(viaUtility).toContain('box-sizing');
  });
});

describe('Dioxus sandbox auto styling routes (E1)', () => {
  it('bundles design-system, project, and sibling CSS with Tailwind utilities', async () => {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'styled', 'assets'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'styled', 'Card.rs'),
      'rsx! { div { class: "flex items-center", p { "styled" } } }');
    await fs.writeFile(path.join(projectsDir, 'styled', 'tokens.css'), ':root { --project-token: 7; }');
    await fs.writeFile(path.join(projectsDir, 'styled', 'assets', 'tailwind.css'),
      `@import "/etc/hostname";\n.project-tailwind { color: red; }`);
    await fs.writeFile(path.join(projectsDir, 'styled', 'Card.css'), '.card-sibling { color: blue; }');
    // Over-budget stylesheets are skipped, never truncated into broken CSS.
    await fs.writeFile(path.join(projectsDir, 'styled', 'assets', 'main.css'),
      `.over-budget-marker { color: red; }\n/* ${'x'.repeat(300 * 1024)} */`);
    const readDesignSystemCss = vi.fn(async (id: string) =>
      id === 'ds-row' ? ':root { --ds-token: 42; }' : null);
    const app = express();
    app.use(express.json());
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => id === 'styled'
        ? { designSystemId: 'ds-row', metadata: {} }
        : null },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest: async () => true,
      readDesignSystemCss,
      buildOptions: { ...toolchain, spawnFn: (_command, _args, options) => {
        const { child, process } = fakeChild();
        void writeBundle(options.cwd as string, 'styled').then(() => {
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
      const built = await fetch(`${base}/api/projects/styled/dioxus-sandbox/build`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entry: 'Card.rs' }),
      });
      expect(built.status).toBe(200);
      expect(readDesignSystemCss).toHaveBeenCalledWith('ds-row', null);
      const css = await fetch(`${base}/api/projects/styled/dioxus-sandbox/preview/assets/od-sandbox.css`);
      expect(css.status).toBe(200);
      const text = await css.text();
      expect(text).toContain('--ds-token');
      expect(text).toContain('--project-token');
      expect(text).toContain('.project-tailwind');
      expect(text).toContain('.card-sibling');
      expect(text).toContain('.flex');
      expect(text).toContain('.items-center');
      expect(text).not.toContain('/etc/hostname');
      expect(text).not.toContain('over-budget-marker');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('reads the design-system id from project metadata when the row field is absent', async () => {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'meta'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'meta', 'Card.rs'), artifact('meta card').sourceRs);
    const readDesignSystemCss = vi.fn(async () => ':root { --ds-meta-token: 1; }');
    const app = express();
    app.use(express.json());
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => id === 'meta'
        ? { metadata: { designSystemId: 'ds-meta' } }
        : null },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest: async () => true,
      readDesignSystemCss,
      buildOptions: { ...toolchain, spawnFn: (_command, _args, options) => {
        const { child, process } = fakeChild();
        void writeBundle(options.cwd as string, 'meta').then(() => {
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
      const built = await fetch(`${base}/api/projects/meta/dioxus-sandbox/build`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entry: 'Card.rs' }),
      });
      expect(built.status).toBe(200);
      expect(readDesignSystemCss).toHaveBeenCalledWith('ds-meta', null);
      const css = await fetch(`${base}/api/projects/meta/dioxus-sandbox/preview/assets/od-sandbox.css`);
      expect(await css.text()).toContain('--ds-meta-token');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('scopes design-system reads to the request workspace and validates ids', async () => {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'scoped'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'scoped', 'Card.rs'), artifact('scoped card').sourceRs);
    const readDesignSystemCss = vi.fn(async () => ':root { --ds-scoped-token: 1; }');
    const validateDesignSystemId = vi.fn(async (id: unknown) =>
      (id === 'ds-bad' ? { ok: false } : { ok: true, id }));
    const app = express();
    app.use(express.json());
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => id === 'scoped'
        ? { designSystemId: 'ds-bad', metadata: { designSystemId: 'ds-good' } }
        : null },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest: async () => true,
      readDesignSystemCss,
      validateDesignSystemId,
      buildOptions: { ...toolchain, spawnFn: (_command, _args, options) => {
        const { child, process } = fakeChild();
        void writeBundle(options.cwd as string, 'scoped').then(() => {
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
      const built = await fetch(`${base}/api/projects/scoped/dioxus-sandbox/build`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-od-workspace-id': 'ws-1',
          'x-od-workspace-member-id': 'member-1',
        },
        body: JSON.stringify({ entry: 'Card.rs' }),
      });
      expect(built.status).toBe(200);
      const scope = { workspaceId: 'ws-1', workspaceMemberId: 'member-1' };
      // The invalid row id falls through to the validated metadata fallback.
      expect(validateDesignSystemId).toHaveBeenCalledWith('ds-bad', scope);
      expect(validateDesignSystemId).toHaveBeenCalledWith('ds-good', scope);
      expect(readDesignSystemCss).toHaveBeenCalledWith('ds-good', scope);
      const css = await fetch(`${base}/api/projects/scoped/dioxus-sandbox/preview/assets/od-sandbox.css`);
      expect(await css.text()).toContain('--ds-scoped-token');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('builds without design-system CSS when no reader is wired', async () => {
    const projectsDir = path.join(runtimeDataDir, 'projects');
    await fs.mkdir(path.join(projectsDir, 'plain'), { recursive: true });
    await fs.writeFile(path.join(projectsDir, 'plain', 'Card.rs'), artifact('plain card').sourceRs);
    const app = express();
    app.use(express.json());
    registerDioxusSandboxRoutes(app, {
      db: null,
      paths: { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR: projectsDir },
      projectStore: { getProject: (_db, id) => id === 'plain'
        ? { designSystemId: 'ds-unread', metadata: {} }
        : null },
      projectFiles: { resolveProjectFilePath },
      authorizeProjectRequest: async () => true,
      buildOptions: { ...toolchain, spawnFn: (_command, _args, options) => {
        const { child, process } = fakeChild();
        void writeBundle(options.cwd as string, 'plain').then(() => {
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
      const built = await fetch(`${base}/api/projects/plain/dioxus-sandbox/build`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entry: 'Card.rs' }),
      });
      expect(built.status).toBe(200);
      const css = await fetch(`${base}/api/projects/plain/dioxus-sandbox/preview/assets/od-sandbox.css`);
      expect(await css.text()).toContain('color-scheme');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });
});

describe('Dioxus sandbox Seatbelt hardening (E1 item #7)', () => {
  it.skipIf(process.platform === 'win32')('grants toolchain lookups while keeping HOME and cargo secrets denied', async () => {
    const root = await fs.realpath(runtimeDataDir);
    const home = path.join(root, 'home');
    const cargo = path.join(home, '.cargo');
    const dxDir = path.join(home, 'dx-bin');
    const dir = path.join(root, 'sandbox');
    await Promise.all([cargo, dxDir, dir].map((p) => fs.mkdir(p, { recursive: true })));
    await fs.writeFile(path.join(dxDir, 'dx'), '', { mode: 0o755 });
    for (const secret of ['credentials.toml', 'config.toml']) await fs.writeFile(path.join(cargo, secret), 'token = "secret"');
    const env = { HOME: home, CARGO_HOME: cargo, PATH: dxDir };
    const { args } = await buildOsSandboxedSpawn('dx', ['build'], dir, env, { osSandbox: 'sandbox-exec' });
    const profile = args[1]!;
    expect(profile).toContain('(deny default)');
    expect(profile).toContain('(allow mach-lookup (global-name-prefix "com.apple.system.")');
    expect(profile).toContain('(global-name "com.apple.SecurityServer")');
    expect(profile).not.toContain('(allow mach-lookup)');
    expect(profile).toContain('(allow file-read-metadata (subpath');
    expect(profile).not.toContain('(allow file-read-metadata)');
    expect(profile).toContain('(subpath "/private/var/db")');
    expect(profile).toContain('(subpath "/private/etc")');
    expect(profile).toContain('(literal "/dev/random")');
    // One merged file-read* rule: no duplicated device literals.
    expect(profile.match(/\(allow file-read\*/g)).toHaveLength(1);
    expect(profile.match(/\(literal "\/dev\/urandom"\)/g)).toHaveLength(1);
    expect(profile).not.toContain(`(subpath ${JSON.stringify(home)})`);
    expect(profile).not.toContain(`(subpath ${JSON.stringify(cargo)})`);
    expect(profile).not.toContain('credentials.toml');
    expect(profile).not.toContain('config.toml');
  });
});
