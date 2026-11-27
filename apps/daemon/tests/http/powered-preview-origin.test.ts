import { describe, expect, it } from 'vitest';
import {
  projectPoweredPreviewHostname,
  projectPoweredPreviewOriginDecision,
} from '../../src/http/powered-preview-origin.js';

const port = 17456;
const hostname = projectPoweredPreviewHostname('project-a');
const host = `${hostname}:${port}`;
const origin = `http://${host}`;
const path = '/api/projects/project-a/powered/nested/worker.js';
const request = {
  method: 'GET',
  path,
  headers: { host, referer: `${origin}/api/projects/project-a/powered/index.html`, 'sec-fetch-site': 'same-origin' },
};

describe('project powered preview origins', () => {
  it('uses the same stable SHA256 hostname as the browser', () => {
    expect(hostname).toBe('od-0e3ffbf31db2e5b45f9fe42abf9ae60d.localhost');
    expect(projectPoweredPreviewHostname('project-b')).not.toBe(hostname);
  });

  it('permits navigation from the app and same-project worker/resource reads', () => {
    expect(projectPoweredPreviewOriginDecision(request, port)).toBe('allow');
    expect(projectPoweredPreviewOriginDecision({ ...request, headers: { host, origin } }, port)).toBe('allow');
    expect(projectPoweredPreviewOriginDecision({
      ...request,
      headers: { host, referer: 'http://127.0.0.1:3000/', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' },
    }, port)).toBe('allow');
  });

  it.each(['/app', '/app/', '/app/wasm/app_bg.wasm', '/app/_dioxus'])(
    'permits same-project dev-preview GET %s, including upgrade targets',
    (suffix) => {
      expect(projectPoweredPreviewOriginDecision({
        ...request,
        path: '/api/projects/project-a/dev-preview' + suffix,
        headers: { host, origin, 'sec-fetch-site': 'same-origin' },
      }, port)).toBe('allow');
    },
  );

  it.each([
    'index.html',
    'assets/nested/app_bg.wasm',
  ])('permits same-project Dioxus sandbox preview GET %s', (asset) => {
    expect(projectPoweredPreviewOriginDecision({
      ...request,
      path: `/api/projects/project-a/dioxus-sandbox/preview/${asset}`,
    }, port)).toBe('allow');
  });

  it('permits path-scoped (F3) Dioxus navigations and sub-resources, pinned to the project host', () => {
    const scoped = `/api/projects/project-a/dioxus-sandbox/preview/s-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bundle-1/index.html`;
    // Cross-site iframe navigation from the app, then same-origin sub-resources.
    expect(projectPoweredPreviewOriginDecision({
      method: 'GET', path: scoped,
      headers: { host, referer: 'http://127.0.0.1:3000/', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' },
    }, port)).toBe('allow');
    expect(projectPoweredPreviewOriginDecision({
      method: 'GET', path: scoped.replace('index.html', 'wasm/app_bg.wasm'),
      headers: { host, referer: origin + scoped, 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' },
    }, port)).toBe('allow');
    expect(projectPoweredPreviewOriginDecision({ method: 'POST', path: scoped, headers: { host, origin } }, port)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision({
      method: 'GET', path: scoped.replace('project-a', 'project-b'), headers: { host, origin },
    }, port)).toBe('reject');
  });

  it('permits path-scoped (F3) dev-preview GET and same-origin POST on the project host only', () => {
    const scoped = `/api/projects/project-a/dev-preview/app/s-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/api/save`;
    expect(projectPoweredPreviewOriginDecision({
      method: 'POST', path: scoped, headers: { host, origin, 'sec-fetch-site': 'same-origin' },
    }, port)).toBe('allow');
    expect(projectPoweredPreviewOriginDecision({
      method: 'POST', path: scoped, headers: { host, origin: 'https://foreign.example', 'sec-fetch-site': 'cross-site' },
    }, port)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision({
      method: 'GET', path: scoped, headers: { host: projectPoweredPreviewHostname('project-b') + ':' + port, origin },
    }, port)).toBe('reject');
  });

  it.each([
    { method: 'POST', path },
    { method: 'OPTIONS', path },
    { method: 'GET', path: '/api/projects/project-b/powered/index.html' },
    { method: 'GET', path: '/api/projects/project-a/raw/index.html' },
    { method: 'GET', path: '/api/projects/project-b/dev-preview/app/' },
    { method: 'GET', path: '/api/projects/project-a/dev-preview/application/' },
    { method: 'GET', path: '/api/projects/project-a/dev-preview/status' },
    { method: 'POST', path: '/api/projects/project-a/dev-preview/start' },
    { method: 'POST', path: '/api/projects/project-a/dev-preview/stop' },
    { method: 'HEAD', path: '/api/projects/project-a/dev-preview/app/' },
    { method: 'PUT', path: '/api/projects/project-a/dev-preview/app/' },
    { method: 'POST', path: '/api/projects/project-b/dev-preview/app/' },
    { method: 'GET', path: '/api/projects/project-b/dioxus-sandbox/preview/index.html' },
    { method: 'HEAD', path: '/api/projects/project-a/dioxus-sandbox/preview/index.html' },
    { method: 'GET', path: '/api/projects/project-a/dioxus-sandbox/preview/' },
    { method: 'GET', path: '/api/projects/project-a/dioxus-sandbox/build' },
    { method: 'POST', path: '/api/projects/project-a/dioxus-sandbox/build' },
    { method: 'GET', path: '/api/dioxus-sandbox/status' },
    { method: 'GET', path: '/api/projects' },
    { method: 'GET', path: '/api/health' },
    { method: 'GET', path: '/api/live-artifacts/artifact/preview' },
    { method: 'GET', path: '/api/library/clipper-probe' },
    { method: 'GET', path: '/api/projects/%zz/powered/index.html' },
    { method: 'GET', path: '/artifacts/private.png' },
    { method: 'GET', path: '/frames/index.html' },
    { method: 'GET', path: '/projects/project-a/powered/index.html' },
    { method: 'GET', path: '/' },
  ])('rejects $method $path on the reserved project host', (route) => {
    expect(projectPoweredPreviewOriginDecision({ ...request, ...route }, port)).toBe('reject');
  });

  it('allows a same-origin server function POST only on the app path', () => {
    const post = { method: 'POST', path: '/api/projects/project-a/dev-preview/app/api/save',
      headers: { host, origin, 'sec-fetch-site': 'same-origin' } };
    expect(projectPoweredPreviewOriginDecision(post, port)).toBe('allow');
    expect(projectPoweredPreviewOriginDecision({ ...post, headers: { host } }, port)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision({ ...post, headers: {
      host, origin: 'https://foreign.example', 'sec-fetch-site': 'cross-site',
    } }, port)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision({ ...post, headers: {
      host, 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document',
    } }, port)).toBe('reject');
  });

  it('rejects malformed project hosts, a wrong port, and unresolved server identity', () => {
    expect(projectPoweredPreviewOriginDecision({ ...request, headers: { host: `od-unknown.localhost:${port}` } }, port)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision(request, port + 1)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision(request, null)).toBe('reject');
  });

  it.each([
    { origin: 'null' },
    { origin: 'https://foreign.example' },
    { origin: 'http://127.0.0.1:17456' },
    { origin: `http://${projectPoweredPreviewHostname('project-b')}:${port}` },
    { referer: `http://${projectPoweredPreviewHostname('project-b')}:${port}/api/projects/project-b/powered/index.html` },
    { referer: 'https://foreign.example/', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'script' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty' },
  ])('rejects wrong-origin subresources %#', (source) => {
    expect(projectPoweredPreviewOriginDecision({ ...request, headers: { host, ...source } }, port)).toBe('reject');
  });

  it('rejects preview API reads through the normal daemon host with or without Origin', () => {
    expect(projectPoweredPreviewOriginDecision({ method: 'GET', path: '/api/projects', headers: { host: `127.0.0.1:${port}`, origin } }, port)).toBe('reject');
    expect(projectPoweredPreviewOriginDecision({ ...request, path: '/api/projects', headers: { ...request.headers, host: `127.0.0.1:${port}` } }, port)).toBe('reject');
  });

  it('leaves the normal and legacy loopback origins to their existing guard', () => {
    expect(projectPoweredPreviewOriginDecision({ ...request, headers: { host: `127.0.0.1:${port}` } }, port)).toBeNull();
    expect(projectPoweredPreviewOriginDecision({ ...request, headers: { host: `localhost:${port}`, referer: `http://localhost:${port}/api/projects/project-a/powered/index.html` } }, port)).toBeNull();
  });
});
