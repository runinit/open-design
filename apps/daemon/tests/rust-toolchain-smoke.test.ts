import { spawnSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  buildDioxusSandbox, buildOsSandboxedSpawn, detectDioxusOsSandbox, resolveDioxusSandboxDir, validateDioxusArtifactSource,
} from '../src/dioxus-sandbox.js';

const commandOptions = { encoding: 'utf8', timeout: 15_000 } as const;

function hasBinary(name: string): boolean {
  // A broken or misconfigured executable should fail the smoke test, not skip it.
  const { error } = spawnSync(name, ['--version'], commandOptions);
  return !error || !('code' in error) || error.code !== 'ENOENT';
}

const hasRustc = hasBinary('rustc');

function run(name: string, args: string[], cwd?: string) {
  return spawnSync(name, args, { ...commandOptions, cwd });
}

function expectCleanExit(result: ReturnType<typeof run>) {
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
}

async function withFixture(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'od-rust-smoke-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function compileLibrary(source: string) {
  await withFixture(async (dir) => {
    await writeFile(join(dir, 'fixture.rs'), source);
    expectCleanExit(run('rustc', [
      '--edition', '2021', '--crate-type', 'lib', '-D', 'warnings', '--out-dir', dir, 'fixture.rs',
    ], dir));
  });
}

// Dependency-free slices of the exports: test the Rust data model without
// claiming to type-check Dioxus procedural macros or link a renderer.
const dioxusTokens = [
  'pub const ACCENT: &str = "var(--color-accent)";',
  'pub const ACCENT_DARK: &str = "var(--color-accent-dark)";',
  '#[derive(Clone, PartialEq)]',
  'pub struct ButtonProps { pub label: String, pub disabled: bool }',
  'impl ButtonProps {',
  '    pub fn class(&self) -> &str {',
  '        if self.disabled { "button button-disabled" } else { "button" }',
  '    }',
  '}',
  'pub fn accent(dark: bool) -> &\'static str {',
  '    if dark { ACCENT_DARK } else { ACCENT }',
  '}',
].join('\n');

const rustUiTheme = [
  '#[derive(Clone, Copy)]',
  'pub struct Palette { pub surface: [u8; 3], pub text: [u8; 3] }',
  '#[derive(Clone, Copy)]',
  'pub struct Theme { pub palette: Palette, pub spacing: u16, pub radius: u16 }',
  'pub const LIGHT: Theme = Theme {',
  '    palette: Palette { surface: [253, 253, 253], text: [23, 23, 23] },',
  '    spacing: 8,',
  '    radius: 4,',
  '};',
  'pub struct Card { pub title: String, pub theme: Theme }',
  'impl Card {',
  '    pub fn padding(&self) -> u16 { self.theme.spacing * 2 }',
  '}',
].join('\n');

describe.skipIf(!hasRustc)('standalone Rust UI exports', () => {
  it.each([
    { name: 'Dioxus semantic tokens and component props', source: dioxusTokens },
    { name: 'Rust UI native palette and themed component', source: rustUiTheme },
  ])('compiles $name without warnings', ({ source }) => compileLibrary(source));

  it('rejects local macro definitions even when rustc accepts the component label', async () => {
    const source = [
      'macro_rules! label { () => { "Ready" }; }',
      'pub fn badge_label() -> &\'static str { label!() }',
    ].join('\n');
    await compileLibrary(source);
    expect(validateDioxusArtifactSource(source)).toMatchObject({ ok: false });
  });
});

// F1 PoCs: each compiles under real rustc and reads a host file at compile
// time, so the pre-stage validator must reject every one of them.
const hostReadPocs = [
  {
    name: 'an aliased include macro (use std::include_str as inc)',
    files: { 'secret.txt': 'TOPSECRET' },
    source: 'use std::include_str as inc;\npub const S: &str = inc!("secret.txt");\n',
  },
  {
    name: 'a raw byte string ending in a backslash (br"\\"")',
    files: { 'secret.txt': 'TOPSECRET' },
    // Raw strings have no escapes: `br"\"` closes at its second quote, so a
    // scanner that honors `\"` would hide the include_str! that follows.
    source: 'pub const B: &[u8] = br"\\"; pub const S: &str = include_str!("secret.txt"); // "\n',
  },
  {
    name: 'a raw-identifier path attribute (#[r#path = ...])',
    files: { 'other.rs': 'pub const X: u8 = 7;\n' },
    source: '#[r#path = "other.rs"]\npub mod m;\n',
  },
];

describe.skipIf(!hasRustc)('host-read PoCs rejected before compilation (F1)', () => {
  it.each(hostReadPocs)('rustc accepts $name, the validator rejects it', async ({ source, files }) => {
    await withFixture(async (dir) => {
      for (const [name, contents] of Object.entries(files)) await writeFile(join(dir, name), contents);
      await writeFile(join(dir, 'fixture.rs'), source);
      expectCleanExit(run('rustc', [
        '--edition', '2021', '--crate-type', 'lib', '-D', 'warnings', '--out-dir', dir, 'fixture.rs',
      ], dir));
    });
    expect(validateDioxusArtifactSource(source)).toMatchObject({ ok: false });
  });
});

describe.skipIf(!hasBinary('cargo') || !hasRustc)('Cargo offline smoke', () => {
  it('checks a standalone themed Rust UI library without dependencies', async () => {
    await withFixture(async (dir) => {
      await writeFile(join(dir, 'Cargo.toml'), [
        '[package]', 'name = "rust_ui_smoke"', 'version = "0.0.0"', 'edition = "2021"',
        '[lib]', 'path = "theme.rs"',
      ].join('\n'));
      await writeFile(join(dir, 'theme.rs'), rustUiTheme);
      expectCleanExit(run('cargo', ['check', '--offline', '--quiet', '--target-dir', join(dir, 'target')], dir));
    });
  });
});

it('accepts legitimate Dioxus component source before sandbox compilation', () => {
  expect(validateDioxusArtifactSource([
    'use dioxus::prelude::*;',
    '#[component]',
    'pub fn StatusBadge(label: String) -> Element {',
    '    rsx! { span { class: "status-badge", "{label}" } }',
    '}',
  ].join('\n'))).toEqual({ ok: true });
});

describe.skipIf(!hasBinary('bwrap'))('bubblewrap filesystem isolation', () => {
  it('exposes the bound work directory but not its sibling sentinel', async (context) => {
    const probe = run('bwrap', ['--ro-bind', '/', '/', 'true']);
    expect(probe.error).toBeUndefined();
    context.skip(probe.status !== 0, 'bubblewrap capability probe failed: ' + probe.stderr.trim());

    await withFixture(async (dir) => {
      const work = join(dir, 'work');
      const sentinel = join(dir, 'outside.txt');
      await mkdir(work);
      await writeFile(join(work, 'inside.txt'), 'inside');
      await writeFile(sentinel, 'outside');
      expect(await readFile(sentinel, 'utf8')).toBe('outside');

      expectCleanExit(run('bwrap', [
        '--die-with-parent', '--unshare-net',
        '--ro-bind', '/usr', '/usr', '--ro-bind-try', '/bin', '/bin',
        '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
        '--ro-bind', work, '/work', '--chdir', '/work',
        '--', '/bin/sh', '-eu', '-c', 'test -r inside.txt && test ! -e "$1"', 'sh', sentinel,
      ]));
    });
  });
});

describe.skipIf(process.platform !== 'linux' || !hasBinary('bwrap'))('production bwrap spawn spec', () => {
  it('hides HOME and CARGO_HOME secrets while the sandbox directory stays writable', async (context) => {
    const osSandbox = await detectDioxusOsSandbox({ osSandbox: 'bwrap' });
    context.skip(osSandbox !== 'bwrap', 'bubblewrap isolation probe failed on this host');

    await withFixture(async (fixture) => {
      const root = await realpath(fixture);
      const home = join(root, 'home');
      const cargo = join(home, '.cargo');
      const sandbox = join(root, 'sandbox');
      await Promise.all(['bin', 'registry', 'git'].map((child) => mkdir(join(cargo, child), { recursive: true })));
      await mkdir(sandbox);
      await writeFile(join(cargo, 'credentials.toml'), '[registry]\ntoken = "cio-secret"\n');
      await writeFile(join(cargo, 'config.toml'), '[build]\nrustc-wrapper = "/bin/false"\n');
      await writeFile(join(cargo, 'registry', 'index-marker'), 'cached');
      await writeFile(join(home, 'secret.txt'), 'home secret');
      const env = { HOME: home, CARGO_HOME: cargo, RUSTUP_HOME: join(home, '.rustup'), PATH: '/usr/bin:/bin' };
      const script = [
        'test ! -e "$1/secret.txt"',
        'test ! -e "$2/credentials.toml"',
        'test ! -e "$2/config.toml"',
        'test -r "$2/registry/index-marker"',
        '! (echo x > "$2/registry/written") 2>/dev/null',
        'test "$HOME" = "$3"',
        'test "$CARGO_NET_OFFLINE" = true',
        'echo inside > "$3/written.txt"',
      ].join(' && ');
      const spec = await buildOsSandboxedSpawn('/bin/sh', ['-eu', '-c', script, 'sh', home, cargo, sandbox], sandbox, env, { osSandbox });
      expect(spec.bin).toBe('bwrap');
      const result = spawnSync(spec.bin, spec.args, { ...commandOptions, cwd: spec.cwd, env: spec.env });
      expectCleanExit(result);
      expect(await readFile(join(sandbox, 'written.txt'), 'utf8')).toBe('inside\n');
      await expect(access(join(cargo, 'registry', 'written'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });
});

const OFFLINE_HOST = /offline|failed to download|could not download|network|resolve host|Couldn't resolve|timed out/i;

describe.skipIf(process.platform !== 'linux' || !hasBinary('bwrap') || !hasBinary('dx') || !hasBinary('cargo'))(
  'Dioxus bwrap build smoke',
  () => {
    it('warms the template once, then builds a component fully offline inside bwrap', { timeout: 30 * 60_000 }, async (context) => {
      const osSandbox = await detectDioxusOsSandbox({ osSandbox: 'bwrap' });
      context.skip(osSandbox !== 'bwrap', 'bubblewrap isolation probe failed on this host');
      // Reuse a warmed cache across runs (or a preseeded one) so only the first run downloads.
      const dataDir = process.env.OD_DIOXUS_SMOKE_DATA_DIR ?? join(tmpdir(), 'od-dioxus-bwrap-smoke');
      await mkdir(dataDir, { recursive: true });
      const build = (label: string) => buildDioxusSandbox(dataDir, {
        osSandbox: 'bwrap', projectId: 'bwrap-smoke', entry: 'src/Card.rs', timeoutMs: 20 * 60_000,
        artifact: { sourceRs: `rsx! { p { class: "card", "${label}" } }` },
      });
      const first = await build('first sandboxed build');
      if (!first.ok && first.message.includes('warm-up failed') && OFFLINE_HOST.test(first.logs)) {
        context.skip(true, 'template warm-up needs network access to crates.io and GitHub on first run');
      }
      expect(first.ok, first.ok ? '' : `${first.message}\n${first.logs}`).toBe(true);
      const sandboxDir = resolveDioxusSandboxDir(dataDir);
      expect(JSON.parse(await readFile(join(sandboxDir, '.od-warmup-debug.json'), 'utf8'))).toMatchObject({ key: expect.any(String) });
      const second = await build('second sandboxed build');
      expect(second.ok, second.ok ? '' : `${second.message}\n${second.logs}`).toBe(true);
      if (!second.ok) return;
      expect(second.logs).not.toContain('warm-up');
      expect(await readFile(join(second.outputDir, 'index.html'), 'utf8')).toContain('<');
      expect((await readdir(join(second.outputDir, 'wasm'))).some((name) => name.endsWith('.wasm'))).toBe(true);
      expect(await readFile(join(sandboxDir, 'src', 'artifact.rs'), 'utf8')).toContain('second sandboxed build');
    });
  },
);
