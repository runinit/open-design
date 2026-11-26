import type http from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readProjectFile } from '../src/projects.js';
import { startServer } from '../src/server.js';
import {
  isTrunkSourceHtmlEntry,
  maybeResolveWasmPreviewHtml,
  rewriteWasmBundleAssetUrlsForPreview,
} from '../src/wasm-preview.js';

const trunkSourceHtml = '<!doctype html><link data-trunk rel="rust" />';
const trunkBuiltHtml = [
  '<!doctype html><link rel="stylesheet" href="/index-abc.css">',
  '<link rel="preload" href="/app_bg.wasm" as="fetch" type="application/wasm">',
  '<script type="module">',
  "import init from '/app-abc.js';",
  "await init({ module_or_path: '/app_bg.wasm' });",
  '</script>',
].join('\n');
const dioxusBuiltHtml = [
  '<!doctype html><link href="/assets/main.css" rel="stylesheet">',
  '<link rel="preload" href="/./wasm/app_bg.wasm" as="fetch" type="application/wasm">',
  '<script type="module">',
  'const glue = await import("/./wasm/app.js");',
  'await glue.default("/wasm/app_bg.wasm");',
  '</script>',
].join('\n');
// Header + version of a valid, empty WebAssembly module.
const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);

describe('static WASM bundle HTML', () => {
  it('recognizes real Trunk link directives, not ordinary markup or comments', () => {
    expect(isTrunkSourceHtmlEntry(trunkSourceHtml)).toBe(true);
    expect(isTrunkSourceHtmlEntry('<LINK rel="rust" DATA-TRUNK="">')).toBe(true);
    expect(isTrunkSourceHtmlEntry('<link rel="stylesheet" href="/assets/main.css">')).toBe(false);
    expect(isTrunkSourceHtmlEntry('<!-- <link data-trunk rel="rust"> -->')).toBe(false);
    expect(isTrunkSourceHtmlEntry('<link data-trunk-other rel="rust">')).toBe(false);
  });

  it.each(['', 'dist/'])('rebases bundle references with the %j prefix', (prefix) => {
    const unrelatedScript = [
      '// fetch("/wasm/comment.wasm")',
      'await fetch("/api/projects/some-project");',
      'await import("https://cdn.example.com/wasm/app.js");',
      '</script>',
    ];
    const unrelatedMarkup = [
      '<link href="https://cdn.example.com/assets/foo.css">',
      '<img src="//cdn.example.com/assets/logo.svg">',
      '<!-- <img src="/assets/comment.svg"> -->',
      '<script type="application/json">{"url":"/assets/config.json"}</script>',
    ];
    const input = [
      '<link href="/./assets/tailwind.css?v=1#styles">',
      "<script type='module' src='/wasm/app.js'></script>",
      '<img src=/assets/logo.svg>',
      '<script type="module">',
      'const app = await import("/wasm/app.js");',
      'await fetch("/./wasm/app_bg.wasm");',
      "const css = '/assets/theme.css';",
      ...unrelatedScript,
      ...unrelatedMarkup,
    ];
    const expected = [
      `<link href="${prefix}assets/tailwind.css?v=1#styles">`,
      `<script type='module' src='${prefix}wasm/app.js'></script>`,
      `<img src=${prefix}assets/logo.svg>`,
      '<script type="module">',
      `const app = await import("./${prefix}wasm/app.js");`,
      `await fetch("./${prefix}wasm/app_bg.wasm");`,
      `const css = './${prefix}assets/theme.css';`,
      ...unrelatedScript,
      ...unrelatedMarkup,
    ];
    expect(rewriteWasmBundleAssetUrlsForPreview(input.join('\n'), prefix)).toBe(expected.join('\n'));
  });

  it('resolves a nested Trunk entry through project reads and rewrites real flat build paths', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-wasm-preview-'));
    try {
      const projectId = 'wasm-bundle';
      const projectsRoot = path.join(root, 'projects');
      const dist = path.join(projectsRoot, projectId, 'crate', 'dist');
      await mkdir(dist, { recursive: true });
      await Promise.all([
        writeFile(path.join(dist, '..', 'index.html'), trunkSourceHtml),
        writeFile(path.join(dist, 'index.html'), trunkBuiltHtml + '<script src="./relative.js"></script>'),
        writeFile(path.join(dist, 'app_bg.wasm'), wasm),
      ]);
      const relPath = 'crate/index.html';
      const file = await readProjectFile(projectsRoot, projectId, relPath);
      const html = await maybeResolveWasmPreviewHtml({ file, projectId, relPath, projectsRoot, readProjectFile });
      expect(html).toContain('href="dist/index-abc.css"');
      expect(html).toContain('href="dist/app_bg.wasm"');
      expect(html).toContain("import init from './dist/app-abc.js';");
      expect(html).toContain("module_or_path: './dist/app_bg.wasm'");
      expect(html).toContain('src="dist/relative.js"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the source when dist is missing or resolves outside the project', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-wasm-preview-'));
    try {
      const projectId = 'wasm-bundle';
      const projectsRoot = path.join(root, 'projects');
      const project = path.join(projectsRoot, projectId);
      await mkdir(project, { recursive: true });
      const relPath = 'index.html';
      await writeFile(path.join(project, relPath), trunkSourceHtml);
      const file = await readProjectFile(projectsRoot, projectId, relPath);
      const options = { file, projectId, relPath, projectsRoot, readProjectFile };
      expect(await maybeResolveWasmPreviewHtml(options)).toBe(file.buffer);

      const outside = path.join(root, 'outside');
      await mkdir(outside);
      await writeFile(path.join(outside, 'index.html'), trunkBuiltHtml);
      await symlink(outside, path.join(project, 'dist'), 'junction');
      expect(await maybeResolveWasmPreviewHtml(options)).toBe(file.buffer);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rebases a Dioxus public entry in place and does not touch non-WASM HTML', async () => {
    const resolve = (html: string) => maybeResolveWasmPreviewHtml({
      file: { mime: 'text/html; charset=utf-8', buffer: Buffer.from(html) },
      projectId: 'wasm-bundle',
      relPath: 'web/public/index.html',
      projectsRoot: '',
      readProjectFile: async () => { throw new Error('unexpected bundle lookup'); },
    });
    const dioxus = await resolve(dioxusBuiltHtml);
    expect(dioxus).toContain('href="assets/main.css"');
    expect(dioxus).toContain('import("./wasm/app.js")');
    expect(dioxus).toContain('glue.default("./wasm/app_bg.wasm")');
    const ordinary = '<link href="/assets/style.css" rel="stylesheet">';
    expect((await resolve(ordinary)).toString()).toBe(ordinary);
  });
});

it('serves Trunk and Dioxus bundle assets from the powered route with streaming WASM headers', async () => {
  const { url, server } = (await startServer({ port: 0, returnServer: true })) as {
    url: string;
    server: http.Server;
  };
  try {
    const projectId = 'wasm-preview-test';
    const created = await fetch(`${url}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: projectId, name: 'WASM preview fixture' }),
    });
    expect(created.status).toBe(200);
    await created.json();

    const projectDir = path.join(process.env.OD_DATA_DIR!, 'projects', projectId);
    const trunkDir = 'trunk';
    const dioxusDir = 'target/dx/app/release/web/public';
    await mkdir(path.join(projectDir, trunkDir, 'dist'), { recursive: true });
    await mkdir(path.join(projectDir, dioxusDir, 'wasm'), { recursive: true });
    await Promise.all([
      writeFile(path.join(projectDir, trunkDir, 'index.html'), trunkSourceHtml),
      writeFile(path.join(projectDir, trunkDir, 'dist/index.html'), trunkBuiltHtml),
      writeFile(path.join(projectDir, trunkDir, 'dist/app_bg.wasm'), wasm),
      writeFile(path.join(projectDir, dioxusDir, 'index.html'), dioxusBuiltHtml),
      writeFile(path.join(projectDir, dioxusDir, 'wasm/app_bg.wasm'), wasm),
    ]);

    const powered = `${url}/api/projects/${projectId}/powered/`;
    // The daemon test tsconfig omits the DOM lib that declares this Node 24 API.
    const wasmRuntime = (globalThis as typeof globalThis & {
      WebAssembly: { compileStreaming(response: Response): Promise<WebAssembly.Module> };
    }).WebAssembly;
    for (const [directory, wasmPath] of [[trunkDir, 'dist/app_bg.wasm'], [dioxusDir, 'wasm/app_bg.wasm']]) {
      const entry = await fetch(`${powered}${directory}/index.html`);
      expect(entry.status).toBe(200);
      const html = await entry.text();
      const preload = /<link rel="preload" href="([^"]+)"/.exec(html)?.[1];
      expect(preload).toBe(wasmPath);
      const asset = await fetch(new URL(preload!, entry.url));
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toBe('application/wasm');
      expect(asset.headers.get('document-isolation-policy')).toBe('isolate-and-credentialless');
      await wasmRuntime.compileStreaming(asset);
    }

    const rawTrunk = await fetch(`${url}/api/projects/${projectId}/raw/${trunkDir}/index.html`);
    expect(rawTrunk.status).toBe(200);
    expect(await rawTrunk.text()).toContain('href="dist/app_bg.wasm"');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
