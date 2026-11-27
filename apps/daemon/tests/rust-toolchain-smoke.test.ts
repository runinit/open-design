import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { validateDioxusArtifactSource } from '../src/dioxus-sandbox.js';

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
