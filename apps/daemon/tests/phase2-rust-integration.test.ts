import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importLocalDesignSystemProject, type LocalDesignSystemImportResult } from '../src/design-systems/import.js';
import { readDesignSystemPackageInfo } from '../src/design-systems/index.js';
import { importRustUiDesignSystemProject, type RustUiFetch } from '../src/design-systems/rustui-import.js';
import { validateDesignTokenOutputs } from '../src/design-systems/token-contract.js';
import { runBuildTest, writeBuildTestReport, type BuildTestRunOptions } from '../src/plugins/atoms/build-test.js';
import { runCodeImport } from '../src/plugins/atoms/code-import.js';
import { runDesignExtract } from '../src/plugins/atoms/design-extract.js';
import { runRewritePlan } from '../src/plugins/atoms/rewrite-plan.js';

let root: string;
let repo: string;
let cwd: string;
let systems: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'od-phase2-rust-'));
  repo = path.join(root, 'repo');
  cwd = path.join(root, 'migration');
  systems = path.join(root, 'design-systems');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeFixture(files: Record<string, string>) {
  await Promise.all(Object.entries(files).map(async ([relative, contents]) => {
    const file = path.join(repo, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
}

function readText(dir: string, file: string) {
  return readFile(path.join(dir, file), 'utf8');
}

async function readJson(dir: string, file: string) {
  return JSON.parse(await readText(dir, file));
}

async function runMigration(expected: { build: string; probes: string[][] }) {
  const index = await runCodeImport({ cwd, repoPath: repo });
  const tokens = await runDesignExtract({ cwd, repoPath: repo });
  const plan = await runRewritePlan({ cwd });
  const hasBinaryFn = vi.fn(async (bin: string) => bin === 'dx');
  type Spawn = NonNullable<BuildTestRunOptions['spawnFn']>;
  const spawnFn = vi.fn<Spawn>(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0, null));
    return child as ReturnType<Spawn>;
  });
  const report = await runBuildTest({ cwd: repo, spawnFn, hasBinaryFn });
  await writeBuildTestReport({ cwd, report });

  expect(hasBinaryFn.mock.calls).toEqual(expected.probes);
  expect(spawnFn.mock.calls.map(([command, args, options]) => [command, ...args, options.cwd])).toEqual([
    ['sh', '-c', expected.build, repo],
    ['sh', '-c', 'cargo test', repo],
  ]);
  expect(await readJson(cwd, 'code/index.json')).toEqual(index);
  expect(await readJson(cwd, 'code/tokens.json')).toEqual(tokens);
  expect(await readJson(cwd, 'plan/ownership.json')).toEqual(plan.ownership);
  expect(await readJson(cwd, 'plan/steps.json')).toEqual(plan.steps);
  expect(await readJson(cwd, 'critique/build-test.json')).toMatchObject({
    build: { status: 'passing', exitCode: 0 },
    tests: { status: 'passing', exitCode: 0 },
    commandsRun: [expected.build, 'cargo test'],
    failures: [],
    signals: { 'build.passing': true, 'tests.passing': true },
  });
  return { index, tokens, plan };
}

async function expectDesignSystem(
  result: LocalDesignSystemImportResult,
  source: { type: 'local' | 'rust-ui'; reference?: string },
  colors: Array<{ role: string; value: string; sourceName: string; sources: string[] }>,
) {
  expect(await readDesignSystemPackageInfo(systems, result.id)).toMatchObject({
    manifest: {
      schemaVersion: 'od-design-system-project/v1',
      id: result.id,
      source,
      files: {
        design: 'DESIGN.md', tokens: 'tokens.css', designTokens: 'design-tokens.json',
        tailwind: 'tailwind-v4.css', components: 'components.html',
      },
      componentsManifest: 'components.manifest.json',
    },
    sourceEvidence: { tokenContract: { selfCheckOk: true } },
  });
  expect(await readJson(result.dir, 'components.manifest.json')).toMatchObject({ schemaVersion: 1, brandId: result.id });
  const tokensCss = await readText(result.dir, 'tokens.css');
  const fixtureHtml = await readText(result.dir, 'components.html');
  const tailwind = await readText(result.dir, 'tailwind-v4.css');
  expect(validateDesignTokenOutputs({ tokensCss, fixtureHtml })).toMatchObject({ ok: true, errors: [] });
  expect(tailwind).toContain('@import "./tokens.css";');
  expect(tailwind).toContain('@theme {');
  const derived = await readJson(result.dir, 'design-tokens.json') as { format: string; tokens: Array<{ name: string }> };
  expect(derived.format).toBe('od-design-tokens/v1');
  for (const { role, ...color } of colors) {
    const name = `--${role}`;
    expect(tokensCss).toContain(`${name}: ${color.value};`);
    expect(tailwind).toContain(`--color-${role}: var(${name});`);
    expect(derived.tokens.find((token) => token.name === name)).toMatchObject({
      ...color, type: 'color', confidence: 'medium',
    });
  }
}

describe('Phase 2 Rust UI integration', () => {
  it('migrates Dioxus and gives authored CSS precedence over Rust color evidence', async () => {
    await writeFixture({
      'Cargo.toml': '[package]\nname = "dashboard"\n[dependencies]\ndioxus = "0.7"\ndioxus-router = "0.7"',
      'Dioxus.toml': '[application]\ntailwind_input = "assets/main.css"',
      'assets/main.css': '@import "tailwindcss";\n:root { --primary: #3b82f6; --app-background-dark: #101820; }',
      'src/main.rs': 'use dioxus::prelude::*;\nfn main() {}',
      'src/theme.rs': 'pub const BACKGROUND: Rgba = rgb(0x0f172a);\npub const SURFACE: Rgba = rgb(0x213547);',
      'src/views/dashboard.rs': 'pub fn Dashboard() {}',
      'src/components/metric_card.rs': 'pub fn MetricCard() {}',
      'src/shared/state.rs': 'pub struct State;',
      'target/debug/huge.rs': 'pub const ACCENT: Rgba = rgb(0xabcdef);',
    });
    const { index, tokens, plan } = await runMigration({ build: 'dx check', probes: [['dx']] });
    expect(index).toMatchObject({
      framework: 'dioxus', packageManager: 'cargo', styleSystem: 'tailwind', routes: { kind: 'dioxus-router' },
      skipped: expect.arrayContaining([{ path: 'target', reason: 'directory-skiplist' }]),
    });
    expect(index.files.some((file) => file.path.startsWith('target/'))).toBe(false);
    expect(tokens.colors).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '--primary', value: '#3b82f6', sources: ['assets/main.css:2'] }),
      expect.objectContaining({ name: 'SURFACE', value: '#213547', sources: ['src/theme.rs:2'] }),
    ]));
    expect(tokens.colors.map(({ value }) => value)).not.toContain('#abcdef');
    expect(Object.fromEntries(plan.ownership.map(({ file, layer }) => [file, layer]))).toMatchObject({
      'Cargo.toml': 'shell', 'Dioxus.toml': 'shell', 'src/main.rs': 'shell', 'src/theme.rs': 'shell',
      'src/views/dashboard.rs': 'route', 'src/components/metric_card.rs': 'leaf', 'src/shared/state.rs': 'shared',
    });
    expect(plan.steps).toContainEqual(expect.objectContaining({
      id: 'tokens-alignment', files: ['assets/main.css', 'src/theme.rs'],
    }));

    const result = await importLocalDesignSystemProject(repo, systems);
    expect(await readJson(result.dir, 'source/tokens.source.json')).toMatchObject({
      tokens: [
        { name: '--primary', source: 'assets/main.css' },
        { name: '--app-background-dark', source: 'assets/main.css' },
        { name: '--rust-background', source: 'src/theme.rs', line: 1 },
        { name: '--rust-surface', source: 'src/theme.rs', line: 2 },
      ],
    });
    await expectDesignSystem(result, { type: 'local' }, [
      { role: 'accent', value: '#3b82f6', sourceName: '--primary', sources: ['assets/main.css:2'] },
      { role: 'bg', value: '#101820', sourceName: '--app-background-dark', sources: ['assets/main.css:2'] },
      { role: 'surface', value: '#213547', sourceName: '--rust-surface', sources: ['src/theme.rs:2'] },
    ]);
  });

  it.each([
    { framework: 'gpui', theme: 'src/theme.rs', component: 'src/components/button.rs', colorSource: [
      'pub const BACKGROUND: Rgba = rgb(0x0f172a);',
      'pub const ACCENT: Hsla = hsla(0.60, 0.85, 0.58, 1.0);',
      'mod dark { const ACCENT: Hsla = hsla(0.60, 0.85, 0.58, 1.0); }',
      'fn swatch() { rgb(0x654321); rgb(0x654321); }',
    ].join('\n'), accent: '#3982ef' },
    { framework: 'iced', theme: 'src/theme.rs', component: 'src/components/button.rs', colorSource:
      'const ACCENT: Color = iced::Color::from_rgb8(17, 34, 51);', accent: '#112233' },
    { framework: 'egui', theme: 'src/theme.rs', component: 'src/components/button.rs', colorSource:
      'const ACCENT: Color32 = egui::Color32::from_rgb(17, 34, 51);', accent: '#112233' },
    { framework: 'slint', theme: 'ui/theme.slint', component: 'ui/components/button.slint', colorSource:
      'export global Theme { out property <color> accent: #112233; }', accent: '#112233' },
  ])('migrates and imports a CSS-less $framework design system', async ({ framework, theme, component, colorSource, accent }) => {
    await writeFixture({
      'Cargo.toml': `[package]\nname = "native-${framework}"\n[dependencies]\n${framework} = "1"`,
      'src/main.rs': 'fn main() {}',
      [theme]: colorSource,
      [component]: framework === 'slint' ? 'export component Button {}' : 'pub fn button() {}',
    });
    const { index, tokens, plan } = await runMigration({ build: 'cargo check --all-targets', probes: [] });
    const accentLine = framework === 'gpui' ? 2 : 1;
    expect(index).toMatchObject({ framework, packageManager: 'cargo', styleSystem: 'native-theme' });
    expect(index.files.some((file) => file.language === 'css')).toBe(false);
    expect(tokens.colors).toContainEqual(expect.objectContaining({ value: accent, sources: expect.arrayContaining([`${theme}:${accentLine}`]) }));
    expect(plan.ownership).toContainEqual({ file: component, layer: 'leaf' });
    expect(plan.steps).toContainEqual(expect.objectContaining({ files: [component], risk: 'low' }));

    const result = await importLocalDesignSystemProject(repo, systems);
    const colors = [{ role: 'accent', value: accent, sourceName: '--rust-accent', sources: [`${theme}:${accentLine}`] }];
    if (framework === 'gpui') {
      expect(tokens.colors).toContainEqual(expect.objectContaining({ value: '#0f172a', sources: [`${theme}:1`] }));
      colors.push({ role: 'bg', value: '#0f172a', sourceName: '--rust-background', sources: [`${theme}:1`] });
      expect(await readJson(result.dir, 'source/tokens.source.json')).toMatchObject({
        strategy: ['rust-colors'],
        tokens: [
          { name: '--rust-background', value: '#0f172a', source: theme, line: 1 },
          { name: '--rust-accent', value: accent, source: theme, line: 2 },
          { name: '--rust-color-1', value: '#654321', source: theme, line: 4 },
        ],
      });
    }
    await expectDesignSystem(result, { type: 'local' }, colors);
    const design = await readText(result.dir, 'DESIGN.md');
    for (const { sourceName, value } of colors) {
      expect(design).toContain(`\`${sourceName}: ${value}\` from \`${theme}\``);
    }
    expect(design).toContain(`Button: \`${component}\``);
  });

  it('uses only the remaining evidence budget for synthetic Rust tokens', async () => {
    const css = Array.from({ length: 79 }, (_, i) => `--size-${i}: ${i}px;`).join('\n');
    await writeFixture({
      'assets/main.css': `:root {\n${css}\n}`,
      'src/theme.rs': 'const ACCENT: Rgba = rgb(0x123456);\nconst BACKGROUND: Rgba = rgb(0x0f172a);',
    });
    const result = await importLocalDesignSystemProject(repo, systems);
    const evidence = await readJson(result.dir, 'source/tokens.source.json');
    expect(evidence.tokenCount).toBe(80);
    expect(evidence.tokens).toHaveLength(80);
    expect(evidence.tokens[78]).toMatchObject({ name: '--size-78', source: 'assets/main.css' });
    expect(evidence.tokens[79]).toMatchObject({ name: '--rust-accent', source: 'src/theme.rs', line: 1 });
  });

  it('imports a Rust UI registry kit with source-backed colors and a Rust component', async () => {
    const reference = 'https://registry.example/native-button.json';
    const content = 'const ACCENT: Color32 = egui::Color32::from_rgb(18, 52, 86);\npub fn button() {}';
    const fetchImpl = vi.fn<RustUiFetch>(async () => Response.json({
      name: 'native-button', files: [{ path: 'src/components/button.rs', content }],
    }));
    const result = await importRustUiDesignSystemProject(reference, root, systems, { fetchImpl });

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([reference]);
    await expectDesignSystem(result, { type: 'rust-ui', reference }, [{
      role: 'accent', value: '#123456', sourceName: '--rust-accent', sources: ['rust-ui-files/components/button.rs:1'],
    }]);
    expect(await readText(result.dir, 'DESIGN.md')).toContain('Button: `rust-ui-files/components/button.rs`');
    expect(await readText(result.dir, 'source/snippets/button.rs')).toBe(content);
  });
});
