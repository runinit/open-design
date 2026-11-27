import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DESIGN_SYSTEMS_USAGE } from '../src/cli-help/design-systems-cli-help.js';
import { closeDatabase, getWorkspaceResource, openDatabase } from '../src/db.js';
import { importLocalDesignSystemProject } from '../src/design-systems/import.js';
import { listDesignSystems } from '../src/design-systems/index.js';
import { importRustUiDesignSystemProject, parseRustUiReference } from '../src/design-systems/rustui-import.js';
import type { RustUiFetch } from '../src/design-systems/rustui-import.js';
import { createValidatingLookup, registryAddressesAllowed } from '../src/design-systems/rustui-import.js';
import { isLocalSameOrigin } from '../src/origin-validation.js';
import {
  registerStaticResourceRoutes, rustUiForbiddenLoopbackPorts, type RegisterStaticResourceRoutesDeps,
} from '../src/routes/static-resource.js';

const REGISTRY = 'https://registry.example/components/';
const ITEM = REGISTRY + 'button.json';
const INDEX = REGISTRY + 'registry.json';
const NOW = new Date('2026-02-03T04:05:06Z');
const BAD_REQUEST = { name: 'LocalDesignSystemImportError', code: 'BAD_REQUEST' };

function registry(documents: Record<string, unknown>) {
  return vi.fn<RustUiFetch>(async (url) => {
    const response = documents[url];
    if (response instanceof Response) return response;
    if (response === undefined) return new Response(null, { status: 404 });
    return new Response(typeof response === 'string' ? response : JSON.stringify(response));
  });
}

async function writeFixture(root: string, files: Record<string, string>) {
  await Promise.all(Object.entries(files).map(async ([rel, contents]) => {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
}

async function readJson(root: string, relative: string) {
  return JSON.parse(await readFile(path.join(root, relative), 'utf8'));
}

describe('parseRustUiReference', () => {
  it('expands shorthand to the official Dioxus repository', () => {
    expect(parseRustUiReference(' rust-ui:button ')).toEqual({
      kind: 'github', owner: 'DioxusLabs', repo: 'dioxus-components', item: 'button',
    });
  });

  it('preserves a GitHub ref and supports slashed refs', () => {
    expect(parseRustUiReference('DioxusLabs/components/button#main')).toEqual({
      kind: 'github', owner: 'DioxusLabs', repo: 'components', item: 'button', ref: 'main',
    });
    expect(parseRustUiReference('owner/repo/button#release/next')).toMatchObject({ ref: 'release/next' });
  });

  it('parses item URLs and decodes index fragments without sending them', () => {
    expect(parseRustUiReference(ITEM)).toEqual({ kind: 'url', url: ITEM });
    expect(parseRustUiReference(INDEX + '?v=1#%62utton')).toEqual({ kind: 'url', url: INDEX + '?v=1', item: 'button' });
  });

  it.each(['127.0.0.1', 'localhost', '[::1]'])('permits HTTP for explicit loopback host %s', (host) => {
    const url = `http://${host}:54321/button.json`;
    expect(parseRustUiReference(url)).toEqual({ kind: 'url', url });
  });

  it.each([
    '', 'rust-ui:', 'owner/repo', 'owner//repo/item', 'owner/repo/item#../main',
    'https://', 'https://registry.example/not-json', ITEM + '#%E0%A4%A',
    'file:///tmp/item.json', 'https://user:pass@registry.example/button.json',
    'http://registry.example/button.json', 'http://127.0.0.2/button.json',
    'https://10.0.1.2/button.json', 'https://169.254.1.1/button.json',
    'https://[fc00::1]/button.json', 'https://[::ffff:7f00:1]/button.json',
    'https://192.0.2.1/button.json', 'https://[ff02::1]/button.json',
  ])('rejects malformed or prohibited reference %s', (reference) => {
    expect(() => parseRustUiReference(reference)).toThrow(expect.objectContaining(BAD_REQUEST));
  });
});

describe('Rust UI design-system import', () => {
  let root: string;
  let output: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-rustui-test-'));
    output = path.join(root, 'systems');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });

  it('produces the full design-system package with tokens, provenance, and Rust snippets', async () => {
    const fetchImpl = registry({
      [ITEM]: {
        name: 'button-kit',
        title: 'Buttons and Cards',
        description: 'A Dioxus UI kit with shared tokens.',
        homepage: 'https://example.com/kit',
        cssVars: {
          theme: { background: '#000', radius: '0.5rem' },
          light: { background: '#ffffff', primary: '262 83% 58%' },
          dark: { background: 'oklch(0.2 0 0)' },
        },
        files: [
          { path: 'src/components/button/mod.rs', content: 'pub fn Button() {}' },
          { path: 'src/components/card/mod.rs', content: 'pub fn Card() {}' },
          { path: 'style.css' },
        ],
      },
      [REGISTRY + 'style.css']: ':root { --foreground: #1d1d1d; --primary-color-400: #9933ff; }',
    });
    const result = await importRustUiDesignSystemProject(ITEM, root, output, {
      fetchImpl, now: NOW, reservedIds: ['buttons-and-cards'], importMode: 'verbatim', craftApplies: ['color'],
    });

    expect(result.id).toBe('buttons-and-cards-2');
    expect(result.files).toEqual(expect.arrayContaining([
      'DESIGN.md', 'USAGE.md', 'tokens.css', 'design-tokens.json', 'tailwind-v4.css', 'components.manifest.json', 'manifest.json',
    ]));
    expect(await readJson(result.dir, 'manifest.json')).toMatchObject({
      schemaVersion: 'od-design-system-project/v1',
      name: 'Buttons and Cards', description: 'A Dioxus UI kit with shared tokens.',
      importMode: 'verbatim', craft: { applies: ['color'] },
      source: {
        type: 'rust-ui', reference: ITEM, registryUrl: ITEM, item: 'button-kit',
        homepage: 'https://example.com/kit', importedAt: NOW.toISOString(),
      },
    });
    const css = await readFile(path.join(result.dir, 'tokens.css'), 'utf8');
    expect(css).toContain('--accent: hsl(262 83% 58%);');
    expect(css).toContain('--bg: #ffffff;');
    expect(css).toContain('--fg: #1d1d1d;');
    expect(await readJson(result.dir, 'design-tokens.json')).toMatchObject({
      format: 'od-design-tokens/v1',
      tokens: expect.arrayContaining([expect.objectContaining({ name: '--accent', value: 'hsl(262 83% 58%)' })]),
    });
    expect(await readFile(path.join(result.dir, 'tailwind-v4.css'), 'utf8')).toContain('@theme {');
    expect(await readJson(result.dir, 'components.manifest.json')).toMatchObject({ schemaVersion: 1, brandId: result.id });
    const { tokens } = await readJson(result.dir, 'source/tokens.source.json');
    expect(tokens).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '--background', value: 'oklch(0.2 0 0)' }),
      expect.objectContaining({ name: '--primary-color-400', source: 'rust-ui-files/style.css' }),
    ]));
    expect(await readFile(path.join(result.dir, 'USAGE.md'), 'utf8')).toContain('Detected stack: dioxus, rust-ui');
    expect(await readFile(path.join(result.dir, 'source/snippets/button.rs'), 'utf8')).toBe('pub fn Button() {}');
    expect(await readFile(path.join(result.dir, 'source/snippets/card.rs'), 'utf8')).toBe('pub fn Card() {}');
    expect(await readdir(path.join(root, 'rustui-design-system-imports'))).toEqual([]);
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.redirect])).toEqual([
      [ITEM, 'error'], [REGISTRY + 'style.css', 'error'],
    ]);
  });

  it('selects an index kit by name in one request', async () => {
    const fetchImpl = registry({ [INDEX]: { items: [
      { name: 'other', cssVars: { light: { primary: '#999999' } } },
      { name: 'tabs', cssVars: { light: { primary: '#234abc' } }, files: [{ path: 'mod.rs', content: 'pub fn Tabs() {}' }] },
    ] } });
    const result = await importRustUiDesignSystemProject(INDEX + '#tabs', root, output, { fetchImpl });
    expect(await readJson(result.dir, 'manifest.json')).toMatchObject({ source: { item: 'tabs', registryUrl: INDEX } });
    expect(await readFile(path.join(result.dir, 'tokens.css'), 'utf8')).toContain('--accent: #234abc;');
    expect(await readFile(path.join(result.dir, 'source/snippets/tabs.rs'), 'utf8')).toBe('pub fn Tabs() {}');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('looks for alternate GitHub manifests and resolves paths at the declaring document', async () => {
    const base = 'https://raw.githubusercontent.com/acme/kit/release/v1/';
    const fetchImpl = registry({
      [base + 'components.json']: { include: ['kits/registry.json'] },
      [base + 'kits/registry.json']: { items: [{ name: 'dialog', files: [{ path: 'dialog.rs' }] }] },
      [base + 'kits/dialog.rs']: 'pub fn Dialog() {}',
    });
    const result = await importRustUiDesignSystemProject('acme/kit/dialog#release/v1', root, output, { fetchImpl });
    expect(await readFile(path.join(result.dir, 'source/snippets/dialog.rs'), 'utf8')).toBe('pub fn Dialog() {}');
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      base + 'registry.json', base + 'components.json', base + 'kits/registry.json', base + 'kits/dialog.rs',
    ]);
  });

  it.each([
    ['DioxusLabs/components/button#main', 'DioxusLabs/dioxus-components', 'preview/src/components/button/mod.rs', 'preview/assets/dx-components-theme.css', 'dioxus-primitives'],
    ['rust-ui/ui/button#main', 'rust-ui/ui', 'app_crates/registry/src/ui/button.rs', 'tailwind.css', 'rust-ui'],
    ['DioxusLabs/dioxus-primitives/dialog#main', 'DioxusLabs/dioxus-components', 'primitives/src/dialog.rs', 'tokens.css', 'dioxus-primitives'],
  ])('falls back to upstream Rust layout %s', async (reference, repo, source, theme, dependency) => {
    const base = `https://raw.githubusercontent.com/${repo}/main/`;
    const fetchImpl = registry({
      [base + source]: 'pub fn component() {}',
      [base + theme]: ':root { --background: #f0f0f0; }',
    });
    const result = await importRustUiDesignSystemProject(reference, root, output, { fetchImpl });
    expect(await readFile(path.join(result.dir, `source/snippets/${result.id}.rs`), 'utf8')).toBe('pub fn component() {}');
    expect(await readFile(path.join(result.dir, 'tokens.css'), 'utf8')).toContain('--bg: #f0f0f0;');
    expect(await readFile(path.join(result.dir, 'USAGE.md'), 'utf8')).toContain(`Detected stack: dioxus, ${dependency}`);
  });

  it.each(['../../etc/passwd', '..\\..\\button.rs', '/button.rs', 'C:/button.rs', 'button.rs:stream'])(
    'rejects unsafe registry target %s and cleans staging', async (target) => {
      const fetchImpl = registry({ [ITEM]: { files: [{ path: 'button.rs', target }] } });
      await expect(importRustUiDesignSystemProject(ITEM, root, output, { fetchImpl })).rejects.toMatchObject(BAD_REQUEST);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(await readdir(path.join(root, 'rustui-design-system-imports'))).toEqual([]);
      await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('does not bind active HTML or remote URLs from source CSS', async () => {
    const fetchImpl = registry({ [ITEM]: { files: [{ path: 'theme.css',
      content: ':root { --accent: </style><script>alert(1)</script>; --font-body: url(https://example.com/resource); --background: #fefefe; }',
    }] } });
    const result = await importRustUiDesignSystemProject(ITEM, root, output, { fetchImpl });
    const fixture = await readFile(path.join(result.dir, 'components.html'), 'utf8');
    expect(fixture).not.toContain('<script>');
    expect(fixture).not.toContain('https://example.com/resource');
    expect(fixture).toContain('--bg: #fefefe;');
  });

  it('blocks a public index from pivoting to loopback', async () => {
    const fetchImpl = registry({ [INDEX]: { include: ['http://localhost:1234/button.json'] } });
    await expect(importRustUiDesignSystemProject(INDEX + '#button', root, output, { fetchImpl })).rejects.toMatchObject(BAD_REQUEST);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses loopback fetches aimed at the daemon port but allows other loopback ports (P3-7)', async () => {
    const fetchImpl = registry({ [ITEM]: { name: 'button', cssVars: { light: { primary: '#123456' } } } });
    await expect(importRustUiDesignSystemProject('http://127.0.0.1:9/button.json', root, output, {
      fetchImpl, forbiddenLoopbackPort: 9,
    })).rejects.toMatchObject({ ...BAD_REQUEST, message: expect.stringContaining('daemon loopback port') });
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(importRustUiDesignSystemProject('http://127.0.0.1:9/button.json', root, output, {
      fetchImpl,
    })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses loopback fetches aimed at either the daemon port or the web runtime port (F7)', async () => {
    const fetchImpl = registry({});
    for (const port of [9, 17573]) {
      await expect(importRustUiDesignSystemProject(`http://127.0.0.1:${port}/button.json`, root, output, {
        fetchImpl, forbiddenLoopbackPorts: rustUiForbiddenLoopbackPorts(9, '17573'),
      })).rejects.toMatchObject({ ...BAD_REQUEST, message: expect.stringContaining('daemon loopback port') });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(rustUiForbiddenLoopbackPorts(9, undefined)).toEqual([9]);
    expect(rustUiForbiddenLoopbackPorts(9, 'not-a-port')).toEqual([9]);
    expect(rustUiForbiddenLoopbackPorts(null, '70000')).toEqual([]);
    expect(rustUiForbiddenLoopbackPorts(9, ' 3000 ')).toEqual([9, 3000]);
  });

  it.each([
    ['http://127.0.0.1:80/button.json', 80],
    ['https://[::1]:443/button.json', 443],
  ] as const)('blocks a registry on the daemon port after URL default-port normalization (%s)', async (url, port) => {
    const fetchImpl = registry({});
    await expect(importRustUiDesignSystemProject(url, root, output, { fetchImpl, forbiddenLoopbackPort: port }))
      .rejects.toMatchObject({ ...BAD_REQUEST, message: expect.stringContaining('daemon loopback port') });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fetches an explicitly selected loopback registry but does not follow redirects', async () => {
    const visited: string[] = [];
    const server = createServer((req, res) => {
      visited.push(req.url ?? '');
      if (req.url === '/button.json') {
        res.end(JSON.stringify({ name: 'button', cssVars: { light: { primary: '#123456' } } }));
      } else {
        res.writeHead(302, { location: '/button.json' }).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      await expect(importRustUiDesignSystemProject(baseUrl + '/button.json', root, output)).resolves.toMatchObject({ id: 'button' });
      await expect(importRustUiDesignSystemProject(baseUrl + '/redirect.json', root, output)).rejects.toMatchObject(BAD_REQUEST);
      expect(visited).toEqual(['/button.json', '/redirect.json']);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('imports via the CLI and HTTP route with origin gating, workspace claiming, and daemon staging', async () => {
    const app = express();
    app.use(express.json());
    const registryFixture = vi.fn();
    const daemonFixture = vi.fn();
    app.get('/registry-fixture.json', (_req, res) => {
      daemonFixture();
      res.json({ name: 'must-not-be-fetched' });
    });
    const registryServer = createServer((_req, res) => {
      registryFixture();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ name: 'button', cssVars: { light: { background: '#f1f2f3' } } }));
    });
    const dataDir = path.join(root, 'data');
    const db = openDatabase(path.join(root, 'projects'), { dataDir });
    const server = createServer(app);
    const getPort = () => (server.address() as { port: number }).port;
    let activePreviewPorts: number[] = [];
    registerStaticResourceRoutes(app, {
      db,
      getDevPreviewActivePorts: () => activePreviewPorts,
      paths: {
        PROJECT_ROOT: root, RUNTIME_DATA_DIR: dataDir, USER_DESIGN_SYSTEMS_DIR: output,
      } as RegisterStaticResourceRoutesDeps['paths'],
      http: {
        isLocalSameOrigin,
        resolvedPortRef: { get current() { return getPort(); } },
        sendApiError: (res, status, code, message) => res.status(status).json({ code, message }),
      } as RegisterStaticResourceRoutesDeps['http'],
      resources: {
        listAllDesignSystems: () => listDesignSystems(output, { idPrefix: 'user:', source: 'user', isEditable: true }),
      } as RegisterStaticResourceRoutesDeps['resources'],
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      await new Promise<void>((resolve) => registryServer.listen(0, '127.0.0.1', resolve));
      const daemonUrl = `http://127.0.0.1:${getPort()}`;
      const samePort = await fetch(daemonUrl + '/api/design-systems/import/rust-ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: daemonUrl + '/registry-fixture.json' }),
      });
      expect(samePort.status).toBe(400);
      expect(await samePort.json()).toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('daemon loopback port') });
      expect(daemonFixture).not.toHaveBeenCalled();
      const registryPort = (registryServer.address() as { port: number }).port;
      const reference = `http://127.0.0.1:${registryPort}/registry-fixture.json`;
      activePreviewPorts = [registryPort];
      const activePreview = await fetch(daemonUrl + '/api/design-systems/import/rust-ui', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference }),
      });
      expect(activePreview.status).toBe(400);
      expect(await activePreview.json()).toMatchObject({ code: 'BAD_REQUEST' });
      expect(registryFixture).not.toHaveBeenCalled();
      activePreviewPorts = [];
      const blocked = await fetch(daemonUrl + '/api/design-systems/import/rust-ui', {
        method: 'POST',
        headers: { Origin: 'https://other.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference }),
      });
      expect(blocked.status).toBe(403);
      await blocked.json();
      expect(registryFixture).not.toHaveBeenCalled();

      const { stdout } = await promisify(execFile)(process.execPath, [
        path.resolve(import.meta.dirname, '../../../node_modules/tsx/dist/cli.mjs'),
        path.resolve(import.meta.dirname, '../src/cli.ts'),
        'design-systems', 'import-rust-ui', reference, '--name', 'Rust UI Route',
        '--import-mode', 'normalized', '--craft', 'color', '--json', '--daemon-url', daemonUrl,
        '--workspace', 'fixture-workspace', '--workspace-member', 'fixture-member',
      ], { timeout: 15_000 });
      const id = 'user:rust-ui-route';
      expect(JSON.parse(stdout)).toMatchObject({ designSystem: { id, title: 'Rust UI Route' } });
      expect(registryFixture).toHaveBeenCalledTimes(1);
      expect(getWorkspaceResource(db, 'design_system', 'fixture-workspace', id))
        .toMatchObject({ createdByWorkspaceMemberId: 'fixture-member' });
      expect(await readJson(output, 'rust-ui-route/manifest.json')).toMatchObject({
        importMode: 'normalized', craft: { applies: ['color'] }, source: { type: 'rust-ui' },
      });
      expect(await readdir(path.join(dataDir, 'tmp', 'rustui-design-system-imports'))).toEqual([]);
    } finally {
      try {
        await Promise.all([server, registryServer].filter((entry) => entry.listening).map((entry) =>
          new Promise<void>((resolve, reject) => entry.close((err) => err ? reject(err) : resolve()))));
      } finally {
        closeDatabase();
      }
    }
  });

  it('limits documents and files by bytes, not characters', async () => {
    const fetchImpl = registry({
      [ITEM]: { files: [{ path: 'button.rs' }] },
      [REGISTRY + 'button.rs']: 'é'.repeat(128 * 1024 + 1),
    });
    await expect(importRustUiDesignSystemProject(ITEM, root, output, { fetchImpl })).rejects.toMatchObject({
      ...BAD_REQUEST, message: expect.stringContaining('262144-byte limit'),
    });
    await expect(importRustUiDesignSystemProject(ITEM, root, output, {
      fetchImpl: registry({ [ITEM]: 'a'.repeat(2 * 1024 * 1024 + 1) }),
    })).rejects.toMatchObject({ ...BAD_REQUEST, message: expect.stringContaining('2097152-byte limit') });
  });

  it('rejects more than 100 declared files before fetching them', async () => {
    const fetchImpl = registry({ [ITEM]: { files: Array.from({ length: 101 }, (_, i) => ({ path: `file${i}.rs` })) } });
    await expect(importRustUiDesignSystemProject(ITEM, root, output, { fetchImpl })).rejects.toMatchObject(BAD_REQUEST);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('shares one request count across registry includes', async () => {
    const includes = (first: number) => Array.from({ length: 100 }, (_, i) => `r${first + i}.json`);
    const fetchImpl = vi.fn<RustUiFetch>(async (url) => Response.json(url === INDEX
      ? { include: includes(0) }
      : url === REGISTRY + 'r0.json' ? { include: includes(100) } : { items: [] }));
    await expect(importRustUiDesignSystemProject(INDEX + '#button', root, output, { fetchImpl })).rejects.toMatchObject({
      ...BAD_REQUEST, message: expect.stringContaining('200-request budget'),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(200);
  });

  it('times out when a registry body stalls after headers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetchImpl = registry({ [ITEM]: new Response(new ReadableStream({ start() {} })) });
    const result = importRustUiDesignSystemProject(ITEM, root, output, { fetchImpl });
    const failure = expect(result).rejects.toMatchObject({ ...BAD_REQUEST, message: expect.stringContaining('timed out') });
    await vi.advanceTimersByTimeAsync(15_000);
    await failure;
    expect(fetchImpl.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it('keeps the 60-second ceiling when the last fetch begins within the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetchImpl = vi.fn<RustUiFetch>(async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 14_000));
      const i = Number(/item(\d)/.exec(url)?.[1] ?? 0);
      return Response.json({ include: [`item${i + 1}.json`] });
    });
    const result = importRustUiDesignSystemProject(INDEX + '#button', root, output, { fetchImpl });
    const failure = expect(result).rejects.toMatchObject({ ...BAD_REQUEST, message: expect.stringContaining('overall time budget') });
    await vi.advanceTimersByTimeAsync(60_000);
    await failure;
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('scans Cargo metadata and case-insensitive .rs/.slint names', async () => {
    const source = path.join(root, 'local');
    await writeFixture(source, {
      'Cargo.toml': [
        '[package]', 'name = "studio-ui"', "description = 'A Dioxus project #1.' # metadata",
        '[dependencies]', 'dioxus = { version = "0.7", features = ["web"] }',
        'widgets = { version = "0.1", package = "dioxus-primitives" }',
        '[workspace.dependencies]', 'slint = "1"',
        "[target.'cfg(unix)'.dependencies.iced]", 'version = "0.14"', '',
      ].join('\n'),
      'package.json': JSON.stringify({ name: ' ', dependencies: { tailwindcss: '4' } }),
      'assets/theme.css': ':root { --primary: #aa00ee; }',
      'src/components/button.rs': 'pub fn Button() {}',
      'src/components/feature_card.rs': 'pub fn Card() {}',
      'src/components/NavBar.rs': 'pub fn Navbar() {}',
      'src/components/badge/mod.rs': 'pub fn Badge() {}',
      'src/components/confirm_dialog.slint': 'export component ConfirmDialog {}',
      'target/sidebar.rs': 'pub fn Sidebar() {}',
    });
    const result = await importLocalDesignSystemProject(source, output);
    const design = await readFile(path.join(result.dir, 'DESIGN.md'), 'utf8');
    expect(result.id).toBe('studio-ui');
    expect(design).toContain('A Dioxus project #1.');
    expect(design).toContain('Detected stack: `tailwindcss`, `dioxus`, `dioxus-primitives`, `slint`, `iced`');
    expect(design).toContain('`--primary: #aa00ee`');
    expect(design).toContain('Button: `src/components/button.rs`');
    expect(design).toContain('Card: `src/components/feature_card.rs`');
    expect(design).toContain('Navbar: `src/components/NavBar.rs`');
    expect(design).toContain('Badge: `src/components/badge/mod.rs`');
    expect(design).toContain('Dialog: `src/components/confirm_dialog.slint`');
    expect(design).not.toContain('Sidebar:');
    expect(await readJson(result.dir, 'source/scanned-files.json')).toMatchObject({
      files: expect.arrayContaining([expect.objectContaining({ path: 'Cargo.toml', kind: 'package' })]),
    });
  });

  it('keeps JS component signals on the original name set while Rust files gain Dialog/Badge (P3-6)', async () => {
    const source = path.join(root, 'js-app');
    await writeFixture(source, {
      'package.json': JSON.stringify({ name: 'js-app' }),
      'src/components/Button.tsx': 'export const Button = () => null;',
      'src/components/Nav.tsx': 'export const Nav = () => null;',
      'src/components/Sidebar.tsx': 'export const Sidebar = () => null;',
      'src/components/Dialog.tsx': 'export const Dialog = () => null;',
      'src/components/Badge.tsx': 'export const Badge = () => null;',
      'src/components/feature_card.rs': 'pub fn Card() {}',
      'src/components/confirm_dialog.slint': 'export component ConfirmDialog {}',
    });
    const result = await importLocalDesignSystemProject(source, output);
    const design = await readFile(path.join(result.dir, 'DESIGN.md'), 'utf8');
    for (const name of ['Button', 'Nav', 'Sidebar', 'Card']) {
      expect(design).toContain(`${name}:`);
    }
    expect(design).toContain('Dialog: `src/components/confirm_dialog.slint`');
    expect(design).not.toContain('Dialog: `src/components/Dialog.tsx`');
    expect(design).not.toContain('Badge: `src/components/Badge.tsx`');
  });
});

describe('Rust UI DNS-level SSRF gate (P3-9)', () => {
  it.each([
    '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254',
    '0.0.0.0', '127.0.0.1', '224.0.0.1', '192.0.2.1',
  ])('blocks private/reserved IPv4 %s', (address) => {
    expect(registryAddressesAllowed('registry.example', [{ address }])).toBe(false);
  });

  it.each([
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', '::ffff:0.0.0.0',
  ])('blocks IPv4-mapped IPv6 %s', (address) => {
    expect(registryAddressesAllowed('registry.example', [{ address }])).toBe(false);
  });

  it.each(['fc00::1', 'fd00::1', 'fe80::1', '::1', '2001:db8::1', 'ff02::1'])(
    'blocks non-global IPv6 %s', (address) => {
      expect(registryAddressesAllowed('registry.example', [{ address }])).toBe(false);
    });

  it('blocks mixed answer sets when any address is private', () => {
    expect(registryAddressesAllowed('registry.example', [
      { address: '8.8.8.8' }, { address: '10.0.0.1' },
    ])).toBe(false);
    expect(registryAddressesAllowed('registry.example', [])).toBe(false);
  });

  it('permits exclusively public answers', () => {
    expect(registryAddressesAllowed('registry.example', [
      { address: '8.8.8.8' }, { address: '1.1.1.1' },
    ])).toBe(true);
    expect(registryAddressesAllowed('registry.example', [{ address: '2606:4700:4700::1111' }])).toBe(true);
  });

  it('restricts localhost to loopback answers', () => {
    expect(registryAddressesAllowed('localhost', [{ address: '127.0.0.1' }])).toBe(true);
    expect(registryAddressesAllowed('localhost', [{ address: '::1' }])).toBe(true);
    expect(registryAddressesAllowed('localhost', [{ address: '93.184.216.34' }])).toBe(false);
    expect(registryAddressesAllowed('localhost', [{ address: '10.0.0.1' }])).toBe(false);
  });

  it('validatingLookup rejects prohibited resolutions and passes public ones through', async () => {
    const resolve = (addresses: Array<{ address: string; family: number }>) =>
      vi.fn((_hostname: string, _options: unknown, callback: (err: null, addresses: unknown) => void) => {
        callback(null, addresses);
      });
    const lookupPrivate = createValidatingLookup(resolve([{ address: '10.0.0.1', family: 4 }]) as never);
    await expect(new Promise((_, reject) => lookupPrivate(
      'registry.example', { all: true } as never, ((err: unknown) => err ? reject(err) : undefined) as never,
    ))).rejects.toThrow('prohibited address');

    const publicAddresses = [{ address: '8.8.8.8', family: 4 }];
    const lookupPublic = createValidatingLookup(resolve(publicAddresses) as never);
    const all = await new Promise<unknown>((resolvePromise, reject) => lookupPublic(
      'registry.example',
      { all: true } as never,
      ((err: unknown, addresses: unknown) => err ? reject(err) : resolvePromise(addresses)) as never,
    ));
    expect(all).toEqual(publicAddresses);
    const first = await new Promise<unknown>((resolvePromise, reject) => lookupPublic(
      'registry.example',
      {} as never,
      ((err: unknown, address: unknown) => err ? reject(err) : resolvePromise(address)) as never,
    ));
    expect(first).toBe('8.8.8.8');
  });
});

it('advertises the Rust UI importer in od design-systems help', () => {
  expect(DESIGN_SYSTEMS_USAGE).toContain('od design-systems import-rust-ui <reference>');
});
