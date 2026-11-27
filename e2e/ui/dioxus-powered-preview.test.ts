import { createHash, randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';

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

async function seedPreview(page: Page, daemonOrigin: string) {
  const projectId = 'wasm-preview-' + randomUUID();
  const path = '/api/projects/' + projectId;
  const created = await page.request.post(new URL('/api/projects', daemonOrigin).href, {
    data: {
      id: projectId,
      name: 'WASM powered preview',
      skillId: null,
      designSystemId: null,
      metadata: { kind: 'prototype' },
    },
    timeout: T.medium,
  });
  await expect(created).toBeOK();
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
  const hash = createHash('sha256').update(projectId).digest('hex').slice(0, 32);
  powered.hostname = 'od-' + hash + '.localhost';
  return { projectId, powered };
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
