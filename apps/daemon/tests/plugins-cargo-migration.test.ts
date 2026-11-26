import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBuildTest, type BuildTestRunOptions } from '../src/plugins/atoms/build-test.js';
import { detectRustStyleSystem, detectRustUiFramework, parseCargoToml, readCargoManifest } from '../src/plugins/atoms/cargo-manifest.js';
import { runCodeImport } from '../src/plugins/atoms/code-import.js';
import { runDesignExtract } from '../src/plugins/atoms/design-extract.js';
import { runRewritePlan } from '../src/plugins/atoms/rewrite-plan.js';

let tmp: string;
let repo: string;
let cwd: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'od-cargo-migration-'));
  repo = path.join(tmp, 'repo');
  cwd = path.join(tmp, 'project');
  await mkdir(repo);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

async function fixture(relative: string, contents: string): Promise<void> {
  const file = path.join(repo, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
}

describe('Cargo metadata', () => {
  it('summarizes inline, dotted, target and workspace dependencies without treating quoted # as comments', () => {
    const cargo = parseCargoToml([
      '[package]',
      'name = "fixture" # app name',
      "version = '0.3.0'",
      'description = """',
      'UI # fixture with an escaped \\"quote\\".',
      'Second line."""',
      '[workspace]',
      'members = [ "crates/app", # local crate',
      "  'crates/widgets', 'tools/#codegen',",
      ']',
      '[workspace.dependencies]',
      'slint = { version = "1.8", features = ["renderer-software", "std"] }',
      '[workspace.dependencies.serde]',
      'version = "1"',
      '[dependencies]',
      'slint.workspace = true',
      'local = { path = "../source#1" }',
      'remote = { git = "https://example.com/repo#ref", rev = "ref" }',
      '__proto__ = "1"',
      '[dependencies.leptos]',
      'version = "0.7"',
      '[dev-dependencies]',
      'insta = "1"',
      '[build-dependencies]',
      '"slint-build".version = "1.8"',
      '[target.\'cfg(target_os = "linux")\'.dependencies]',
      'leptos = "0.8"',
      'terminal = { package = "ratatui", version = "0.29" }',
      '[[bin]]',
      'name = "ignored-binary"',
    ].join('\n'));
    expect(cargo).toEqual({
      name: 'fixture',
      version: '0.3.0',
      description: 'UI # fixture with an escaped "quote".\nSecond line.',
      workspaceMembers: ['crates/app', 'crates/widgets', 'tools/#codegen'],
      dependencies: {
        'slint-build': '1.8',
        slint: 'workspace',
        local: 'path:../source#1',
        remote: 'git:https://example.com/repo#ref',
        ['__proto__']: '1',
        leptos: '0.7',
        ratatui: '0.29',
      },
      devDependencies: { insta: '1' },
      workspaceDependencies: { slint: '1.8', serde: '1' },
    });
    expect(detectRustUiFramework(cargo)).toBe('leptos');
  });

  it('resolves inherited dependencies and skips missing, excluded, and out-of-tree members', async () => {
    const outside = path.join(tmp, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'Cargo.toml'), '[dependencies]\ndioxus = "0.7"');
    await fixture('Cargo.toml', [
      '[workspace]',
      'members = ["crates/app-*", "missing", "../outside", "external", "linked-manifest"]',
      'exclude = ["crates/app-excluded"]',
      '[workspace.dependencies]',
      'serde = "1"',
      'gpui = { git = "https://example.com/gpui" }',
    ].join('\n'));
    await fixture('crates/app-main/Cargo.toml', [
      '[dependencies]', 'gpui = { workspace = true }',
      '[dev-dependencies.serde]', 'workspace = true',
    ].join('\n'));
    await fixture('crates/app-excluded/Cargo.toml', '[dependencies]\nleptos = "0.8"');
    await mkdir(path.join(repo, 'linked-manifest'));
    await symlink(outside, path.join(repo, 'external'), 'junction');
    await symlink(path.join(outside, 'Cargo.toml'), path.join(repo, 'linked-manifest', 'Cargo.toml'), 'file');

    const cargo = await readCargoManifest(repo);
    expect(cargo?.dependencies).toEqual({ gpui: 'git:https://example.com/gpui' });
    expect(cargo?.devDependencies).toEqual({ serde: '1' });
    expect(detectRustUiFramework(cargo)).toBe('gpui');
  });

  it('bounds workspace manifest reads to the first 24 glob candidates in sort order', async () => {
    await fixture('Cargo.toml', '[workspace]\nmembers = ["crates/*"]');
    for (let index = 25; index >= 1; index--) {
      await fixture('crates/app-' + String(index).padStart(2, '0') + '/Cargo.toml',
        '[dependencies]\ndep-' + index + ' = "1"');
    }
    const cargo = await readCargoManifest(repo);
    expect(Object.keys(cargo?.dependencies ?? {})).toHaveLength(24);
    expect(cargo?.dependencies).toHaveProperty('dep-24', '1');
    expect(cargo?.dependencies).not.toHaveProperty('dep-25');
  });

  it.each([
    ['tailwind.config.mjs', 'export default {};'],
    ['assets/input.css', '/* v4 entry */\n@import "tailwindcss";'],
    ['Dioxus.toml', '[application]\ntailwind_input = "assets/source.css"'],
  ])('finds Tailwind using %s without a JS package', async (file, text) => {
    await fixture(file, text);
    const cargo = parseCargoToml('[dependencies]\ndioxus = "0.7"');
    await expect(detectRustStyleSystem(repo, cargo, false)).resolves.toBe('tailwind');
  });

  it('ignores commented Tailwind imports and config fields', async () => {
    await fixture('input.css', '/* @import "tailwindcss"; */');
    await fixture('Dioxus.toml', '[application]\n# tailwind_input = "input.css"');
    const cargo = parseCargoToml('[dependencies]\ndioxus = "0.7"');
    await expect(detectRustStyleSystem(repo, cargo, false)).resolves.toBe('css');
  });
});

describe('Rust migration artifacts', () => {
  it('extracts color evidence from Rust and Slint and records both files', async () => {
    await fixture('src/theme.rs', 'pub const ACCENT: &str = "#102030";');
    await fixture('ui/theme.slint', 'export global Theme { out property <color> accent: #aabbcc; }');
    await fixture('Cargo.toml', '[dependencies]\nslint = "1"');
    await runCodeImport({ cwd, repoPath: repo });
    const report = await runDesignExtract({ cwd, repoPath: repo });
    expect(report.scannedFiles.sort()).toEqual(['src/theme.rs', 'ui/theme.slint']);
    expect(report.colors).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: '#102030', sources: expect.arrayContaining(['src/theme.rs:1']) }),
      expect.objectContaining({ value: '#aabbcc', sources: expect.arrayContaining(['ui/theme.slint:1']) }),
    ]));
    const saved = JSON.parse(await readFile(path.join(cwd, 'code', 'tokens.json'), 'utf8')) as typeof report;
    expect(saved.scannedFiles.sort()).toEqual(report.scannedFiles);
    expect(saved.colors).toEqual(report.colors);
  });

  it('classifies Rust UI ownership and produces low-risk rewrite steps for both source languages', async () => {
    const ownership = {
      'Cargo.toml': 'shell',
      'Dioxus.toml': 'shell',
      'Trunk.toml': 'shell',
      'src/app.rs': 'shell',
      'src/lib.rs': 'shell',
      'src/main.rs': 'shell',
      'src/theme.rs': 'shell',
      'src/views/home.rs': 'route',
      'ui/screens/settings.slint': 'route',
      'src/views/components/button.rs': 'leaf',
      'ui/components/card.slint': 'leaf',
      'src/lib/state.rs': 'shared',
      'ui/app.slint': 'shell',
      'ui/main.slint': 'shell',
      'ui/theme.slint': 'shell',
    };
    for (const file of Object.keys(ownership)) await fixture(file, '');
    await runCodeImport({ cwd, repoPath: repo });
    const plan = await runRewritePlan({ cwd });
    expect(Object.fromEntries(plan.ownership.map(({ file, layer }) => [file, layer]))).toEqual(ownership);
    expect(plan.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'rewrite-button', files: ['src/views/components/button.rs'], risk: 'low' }),
      expect.objectContaining({ id: 'rewrite-card', files: ['ui/components/card.slint'], risk: 'low' }),
      expect.objectContaining({ id: 'shared-and-route-touchups', risk: 'medium' }),
    ]));
  });
});

function buildTestSpawner() {
  return vi.fn<NonNullable<BuildTestRunOptions['spawnFn']>>(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0, null));
    return child as ReturnType<NonNullable<BuildTestRunOptions['spawnFn']>>;
  });
}

describe('Cargo build/test commands', () => {
  it.each([
    { name: 'Dioxus with dx', cargo: '[dependencies]\ndioxus = "0.7"', tooling: true, dx: true, build: 'dx check', probe: true },
    { name: 'Dioxus without dx', cargo: '[dependencies]\ndioxus = "0.7"', dx: false, build: 'cargo check --all-targets', probe: true },
    { name: 'generic Cargo', cargo: '[package]\nname = "fixture"', dx: true, build: 'cargo check --all-targets', probe: false },
    { name: 'Dioxus.toml signal', cargo: '', config: true, dx: true, build: 'dx check', probe: true },
  ])('infers the build and test commands for $name', async ({ cargo, config, tooling, dx, build, probe }) => {
    await fixture('Cargo.toml', cargo);
    if (config) await fixture('Dioxus.toml', '[application]');
    if (tooling) await fixture('package.json', JSON.stringify({ scripts: { css: 'tailwindcss' } }));
    const hasBinaryFn = vi.fn(async () => dx);
    const spawnFn = buildTestSpawner();
    const report = await runBuildTest({ cwd: repo, hasBinaryFn, spawnFn });

    expect(hasBinaryFn.mock.calls).toEqual(probe ? [['dx']] : []);
    expect(spawnFn.mock.calls.map(([cmd, args]) => [cmd, ...args])).toEqual([
      ['sh', '-c', build],
      ['sh', '-c', 'cargo test'],
    ]);
    expect(report).toMatchObject({
      build: { command: build, status: 'passing' },
      tests: { command: 'cargo test', status: 'passing' },
      signals: { 'build.passing': true, 'tests.passing': true },
    });
  });

  it('preserves JS script precedence, including when only one script exists', async () => {
    await fixture('Cargo.toml', '[dependencies]\ndioxus = "0.7"');
    await fixture('package.json', JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', build: 'vite build' } }));
    await fixture('pnpm-lock.yaml', '');
    const hasBinaryFn = vi.fn(async () => true);
    const spawnFn = buildTestSpawner();
    const report = await runBuildTest({ cwd: repo, hasBinaryFn, spawnFn });
    expect(hasBinaryFn).not.toHaveBeenCalled();
    expect(spawnFn.mock.calls.map(([, args]) => args)).toEqual([['-c', 'pnpm run typecheck']]);
    expect(report.tests).toMatchObject({ status: 'skipped', reason: expect.stringContaining('Cargo.toml') });
  });

  it('does not probe dx when the build is explicitly skipped', async () => {
    await fixture('Cargo.toml', '[dependencies]\ndioxus = "0.7"');
    const hasBinaryFn = vi.fn(async () => true);
    const spawnFn = buildTestSpawner();
    const report = await runBuildTest({ cwd: repo, buildCommand: null, hasBinaryFn, spawnFn });
    expect(hasBinaryFn).not.toHaveBeenCalled();
    expect(report.build.status).toBe('skipped');
    expect(report.tests.command).toBe('cargo test');
  });

  it.skipIf(process.platform === 'win32')('only finds executable files in PATH', async () => {
    await fixture('Cargo.toml', '[dependencies]\ndioxus = "0.7"');
    await mkdir(path.join(repo, 'first', 'dx'), { recursive: true });
    await fixture('second/dx', '');
    vi.stubEnv('PATH', ['first', 'second'].join(path.delimiter));
    const spawnFn = buildTestSpawner();
    const withoutDx = await runBuildTest({ cwd: repo, spawnFn });
    expect(withoutDx.build.command).toBe('cargo check --all-targets');
    await mkdir(path.join(repo, 'third'));
    await writeFile(path.join(repo, 'third', 'dx'), '', { mode: 0o755 });
    vi.stubEnv('PATH', ['first', 'second', 'third'].join(path.delimiter));
    const withDx = await runBuildTest({ cwd: repo, spawnFn });
    expect(withDx.build.command).toBe('dx check');
  });
});
