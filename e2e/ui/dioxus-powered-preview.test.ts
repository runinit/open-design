import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page, Response } from '@playwright/test';

import { ACTIVE_ARTIFACT_PREVIEW_SELECTOR } from '@/playwright/artifact-preview';
import { applyStandardMocks } from '@/playwright/mock-factory';
import { expect, test } from '@/playwright/suite';
import { T } from '@/timeouts';

// (module (func (export "add") (param i32 i32) (result i32)
//   local.get 0 local.get 1 i32.add))
const WASM = Buffer.from(
  '0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b',
  'hex',
);
const HTML = [
  '<!doctype html><meta charset="utf-8"><title>WASM preview</title>',
  '<p role="status">Loading WASM</p>',
  // Make the companion WASM asset visible to Studio's powered-preview scan.
  '<script type="module" src="./boot.js" data-wasm="./app.wasm"></script>',
].join('\n');
const BOOT = [
  'const status = document.querySelector("[role=status]");',
  'try {',
  '  const { instance } = await WebAssembly.instantiateStreaming(fetch("./app.wasm"));',
  '  status.textContent = "WASM_OK:" + instance.exports.add(19, 23) + ":COI=" + window.crossOriginIsolated;',
  '} catch (error) {',
  '  status.textContent = "WASM_ERROR:" + error;',
  '}',
].join('\n');

function poweredHostname(projectId: string): string {
  return 'od-' + createHash('sha256').update(projectId).digest('hex').slice(0, 32) + '.localhost';
}

async function createProject(page: Page, daemonOrigin: string, prefix: string, name: string) {
  const projectId = prefix + randomUUID();
  const created = await page.request.post(new URL('/api/projects', daemonOrigin).href, {
    data: { id: projectId, name, skillId: null, designSystemId: null, metadata: { kind: 'prototype' } },
    timeout: T.medium,
  });
  await expect(created).toBeOK();
  return projectId;
}

async function seedPreview(page: Page, daemonOrigin: string) {
  const projectId = await createProject(page, daemonOrigin, 'wasm-preview-', 'WASM powered preview');
  const path = '/api/projects/' + projectId;
  for (const data of [
    { name: 'index.html', content: HTML, artifactManifest: {
      version: 1, kind: 'html', title: 'WASM preview', entry: 'index.html',
      renderer: 'html', exports: ['html'],
    } },
    { name: 'boot.js', content: BOOT },
    { name: 'app.wasm', content: WASM.toString('base64'), encoding: 'base64' },
  ]) {
    const uploaded = await page.request.post(new URL(path + '/files', daemonOrigin).href, {
      data,
      timeout: T.medium,
    });
    await expect(uploaded).toBeOK();
  }

  const powered = new URL(path + '/powered/index.html', daemonOrigin);
  powered.hostname = poweredHostname(projectId);
  return { projectId, powered };
}

const DIOXUS_HTML = [
  '<!doctype html><meta charset="utf-8"><title>Dioxus sandbox</title>',
  '<link rel="stylesheet" href="./assets/od-sandbox.css">',
  '<p role="status">Loading Dioxus WASM</p>',
  '<script type="module" src="./wasm/od_dioxus_sandbox.js"></script>',
].join('\n');
const DIOXUS_BOOT = [
  'const status = document.querySelector("[role=status]");',
  'try {',
  '  const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL("./app_bg.wasm", import.meta.url)));',
  '  status.textContent = "DIOXUS_OK:" + instance.exports.add(40, 2) + ":COI=" + window.crossOriginIsolated;',
  '} catch (error) {',
  '  status.textContent = "DIOXUS_ERROR:" + error;',
  '}',
].join('\n');

/**
 * A real build needs a Rust/dx toolchain the e2e runners do not carry, so
 * this seeds the published-bundle layout `dx build` + `publishBundle` write
 * under the worker's daemon data root (`OD_DATA_DIR`). Everything after this
 * — redirect, scope minting, authorization and asset serving — is the
 * production HTTP path.
 */
async function seedDioxusBundle(page: Page, daemonOrigin: string, dataDir: string) {
  const projectId = await createProject(page, daemonOrigin, 'dioxus-scope-', 'Dioxus scoped preview');
  const bundleId = 'bundle-' + randomUUID();
  const root = join(dataDir, 'cache', 'dioxus-sandbox', 'previews', createHash('sha256').update(projectId).digest('hex'));
  const bundle = join(root, bundleId);
  await mkdir(join(bundle, 'wasm'), { recursive: true });
  await mkdir(join(bundle, 'assets'), { recursive: true });
  await writeFile(join(bundle, 'index.html'), DIOXUS_HTML);
  await writeFile(join(bundle, 'assets', 'od-sandbox.css'), 'body { margin: 0; }\n');
  await writeFile(join(bundle, 'wasm', 'od_dioxus_sandbox.js'), DIOXUS_BOOT);
  await writeFile(join(bundle, 'wasm', 'app_bg.wasm'), WASM);
  await writeFile(join(root, bundleId + '.json'), JSON.stringify({ entry: 'src/Card.rs', bundleId, builtAt: new Date().toISOString() }));
  await writeFile(join(root, 'latest'), bundleId);
  const entry = new URL('/api/projects/' + encodeURIComponent(projectId) + '/dioxus-sandbox/preview/' + bundleId + '/index.html', daemonOrigin);
  entry.hostname = poweredHostname(projectId);
  return { projectId, bundleId, entry };
}

async function expectNoCookies(response: Response, label: string) {
  expect(await response.request().headerValue('cookie'), label + ' sent cookies').toBeNull();
  expect(await response.headerValue('set-cookie'), label + ' set cookies').toBeNull();
}

async function observePreviewLoads(page: Page, entry: URL) {
  async function observeAsset(asset: string) {
    const expected = new URL(asset, entry);
    const response = await page.waitForResponse((candidate) => {
      const actual = new URL(candidate.url());
      const request = candidate.request();
      return request.method() === 'GET'
        && (asset !== 'index.html' || request.isNavigationRequest())
        && actual.origin === expected.origin && actual.pathname === expected.pathname;
    }, { timeout: T.long });
    expect(response.status(), asset + ' HTTP status').toBe(200);
    expect(await response.headerValue('document-isolation-policy'), asset).toBe('isolate-and-credentialless');
    if (asset === 'app.wasm') {
      expect(await response.headerValue('content-type')).toBe('application/wasm');
    }
    expect(await response.request().headerValue('cookie'), asset + ' sent cookies').toBeNull();
    expect(await response.headerValue('set-cookie'), asset + ' set cookies').toBeNull();
    return response;
  }
  const [documentResponse] = await Promise.all([
    observeAsset('index.html'), observeAsset('boot.js'), observeAsset('app.wasm'),
  ]);
  return documentResponse;
}

test.describe.configure({ timeout: T.xlong });

test('[P1] powered preview streams real WASM in an isolated Chromium document', async ({ page, toolsDev }) => {
  const { powered } = await seedPreview(page, toolsDev.url.daemon());
  await Promise.all([observePreviewLoads(page, powered), page.goto(powered.href)]);
  await expect(page.getByRole('status')).toHaveText('WASM_OK:42:COI=true', { timeout: T.medium });
});

test('[P1] the cross-site Studio preview iframe streams relative WASM without cookies', async ({ page, toolsDev }) => {
  await applyStandardMocks(page);
  const { projectId, powered } = await seedPreview(page, toolsDev.url.daemon());
  const [documentResponse] = await Promise.all([
    observePreviewLoads(page, powered),
    page.goto('/projects/' + projectId + '/files/index.html', { waitUntil: 'domcontentloaded' }),
  ]);
  expect(documentResponse.frame().parentFrame()).toBe(page.mainFrame());
  expect(new URL(page.url()).hostname).not.toBe(powered.hostname);
  const preview = page.locator(ACTIVE_ARTIFACT_PREVIEW_SELECTOR).first();
  await expect(preview).toHaveAttribute('data-od-powered', 'true');
  await expect(preview.contentFrame().getByRole('status')).toHaveText('WASM_OK:42:COI=true', {
    timeout: T.medium,
  });
  expect(await page.context().cookies(powered.href)).toEqual([]);
});

test('[P1] a /s-<token>/ scoped Dioxus preview streams relative JS and WASM with zero cookies', async ({ page, toolsDev }) => {
  const { projectId, bundleId, entry } = await seedDioxusBundle(page, toolsDev.url.daemon(), toolsDev.dataDir);
  // Navigation is the only request that can carry the workspace identity; the
  // daemon answers it by minting a path scope and moving the document under it.
  const navigation = new URL(entry);
  navigation.searchParams.set('workspaceId', 'e2e-workspace-' + randomUUID());
  navigation.searchParams.set('workspaceMemberId', 'e2e-member-' + randomUUID());
  const previewPrefix = '/api/projects/' + projectId + '/dioxus-sandbox/preview/';
  const scoped = new RegExp('^' + previewPrefix + '(s-[A-Za-z0-9_-]{43})/' + bundleId + '/');
  const isScopedAsset = (response: Response, asset: string) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.origin === entry.origin
      && scoped.test(url.pathname) && url.pathname.endsWith('/' + asset);
  };
  const [redirect, documentResponse, script, wasm, css] = await Promise.all([
    page.waitForResponse((response) => response.status() === 307
      && new URL(response.url()).pathname === entry.pathname, { timeout: T.long }),
    page.waitForResponse((response) => isScopedAsset(response, 'index.html') && response.request().isNavigationRequest(), { timeout: T.long }),
    page.waitForResponse((response) => isScopedAsset(response, 'wasm/od_dioxus_sandbox.js'), { timeout: T.long }),
    page.waitForResponse((response) => isScopedAsset(response, 'wasm/app_bg.wasm'), { timeout: T.long }),
    page.waitForResponse((response) => isScopedAsset(response, 'assets/od-sandbox.css'), { timeout: T.long }),
    page.goto(navigation.href),
  ]);
  await expectNoCookies(redirect, 'redirect');
  const location = new URL(await redirect.headerValue('location') ?? '', entry);
  const token = scoped.exec(location.pathname)?.[1];
  expect(token, 'redirect target carries a path scope').toBeTruthy();
  // Identity never stays in the URL the document and its sub-resources inherit.
  expect(location.searchParams.has('workspaceId')).toBe(false);
  expect(location.searchParams.has('workspaceMemberId')).toBe(false);
  for (const [label, response] of [['index.html', documentResponse], ['script', script], ['wasm', wasm], ['css', css]] as const) {
    expect(response.status(), label + ' HTTP status').toBe(200);
    expect(new URL(response.url()).pathname, label + ' inherits the scope').toContain('/' + token + '/');
    expect(await response.headerValue('document-isolation-policy'), label).toBe('isolate-and-credentialless');
    await expectNoCookies(response, label);
  }
  expect(await wasm.headerValue('content-type')).toBe('application/wasm');
  await expect(page.getByRole('status')).toHaveText('DIOXUS_OK:42:COI=true', { timeout: T.medium });
  expect(await page.context().cookies(entry.href)).toEqual([]);
});
