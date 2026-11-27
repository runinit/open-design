import { describe, expect, it, vi } from 'vitest';
import { inferLegacyManifest, parseArtifactManifest } from '../../src/artifacts/manifest';
import { artifactRendererRegistry, DioxusComponentRenderer, type ArtifactRendererContext } from '../../src/artifacts/renderer-registry';
import type { ProjectFile } from '../../src/types';

const manifestRecord = {
  version: 1,
  kind: 'dioxus-component',
  renderer: 'dioxus-component',
  title: 'Card',
  entry: 'Card.rs',
  exports: ['rs', 'zip'],
};
// Strictly typed: the registry context carries a full `ProjectFile`, so the
// fixture satisfies every required field with mutable properties — no
// `as const` partials.
const rustFile: ProjectFile = { name: 'Card.rs', kind: 'code', mime: 'text/plain', size: 1, mtime: 1 };

function dioxusContext(overrides: Record<string, unknown>): ArtifactRendererContext {
  const parsed = parseArtifactManifest(JSON.stringify({ ...manifestRecord, ...overrides }));
  if (!parsed) throw new Error('fixture manifest must parse');
  // The renderer fixture has no metadata; the web parser also accepts
  // client-local metadata whose type is wider than the persisted contract.
  const { metadata: _metadata, ...artifactManifest } = parsed;
  return { file: { ...rustFile, artifactManifest }, isDeckHint: false };
}

describe('Dioxus component artifacts', () => {
  it('parses an explicit Dioxus manifest with a Rust export', () => {
    expect(parseArtifactManifest(JSON.stringify(manifestRecord))).toMatchObject({
      ...manifestRecord, status: 'complete',
    });
  });

  it.each([{}, { kind: 'react-component' }, { renderer: 'code' }])(
    'selects the non-streaming renderer from an explicit Dioxus kind or renderer (%j)', (overrides) => {
      const match = artifactRendererRegistry.resolve(dioxusContext(overrides));
      expect(match?.renderer).toBe(DioxusComponentRenderer);
      expect(match?.renderer.supportsStreaming).toBe(false);
    },
  );

  it('resolves through the strict ProjectFile context type', () => {
    const ctx: ArtifactRendererContext = dioxusContext({});
    const file: ProjectFile = ctx.file;
    expect(file.name).toBe('Card.rs');
    expect(artifactRendererRegistry.resolve(ctx)?.manifest?.kind).toBe('dioxus-component');
  });

  it('leaves a plain .rs file on the existing file-viewer path', () => {
    expect(inferLegacyManifest({ entry: rustFile.name })).toBeNull();
    expect(artifactRendererRegistry.resolve({ file: rustFile, isDeckHint: false })).toBeNull();
  });
});

describe('Dioxus sandbox preview frame (F2)', () => {
  it('rebases the preview path onto the project powered origin', async () => {
    const { __resetPreviewIsolationCache } = await import('../../src/runtime/powered-preview');
    const { resolveDioxusPreviewFrameUrl } = await import('../../src/runtime/dioxus-preview');
    __resetPreviewIsolationCache();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      supported: true, projectOrigins: true, baseOrigin: 'http://127.0.0.1:17456',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const url = await resolveDioxusPreviewFrameUrl('project-a', '/api/projects/project-a/dioxus-sandbox/preview/bundle-1/index.html');
      expect(url).toBe('http://od-0e3ffbf31db2e5b45f9fe42abf9ae60d.localhost:17456/api/projects/project-a/dioxus-sandbox/preview/bundle-1/index.html');
      expect(await resolveDioxusPreviewFrameUrl('project-a', 'https://evil.example/x')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      __resetPreviewIsolationCache();
    }
  });

  it('returns null when powered origins are unavailable', async () => {
    const { __resetPreviewIsolationCache } = await import('../../src/runtime/powered-preview');
    const { resolveDioxusPreviewFrameUrl } = await import('../../src/runtime/dioxus-preview');
    __resetPreviewIsolationCache();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ supported: false }), { status: 200 })));
    try {
      expect(await resolveDioxusPreviewFrameUrl('project-a', '/api/projects/project-a/dioxus-sandbox/preview/index.html')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      __resetPreviewIsolationCache();
    }
  });

  it('caches a build per file version and identity', async () => {
    const { __resetDioxusPreviewCache, dioxusPreviewCacheKey, getCachedDioxusPreview, setCachedDioxusPreview } =
      await import('../../src/runtime/dioxus-preview');
    __resetDioxusPreviewCache();
    const key = dioxusPreviewCacheKey({ projectId: 'p', fileName: 'Card.rs', mtime: 1, size: 10 });
    setCachedDioxusPreview(key, '/api/projects/p/dioxus-sandbox/preview/bundle-1/index.html');
    expect(getCachedDioxusPreview(key)).toBe('/api/projects/p/dioxus-sandbox/preview/bundle-1/index.html');
    expect(getCachedDioxusPreview(dioxusPreviewCacheKey({ projectId: 'p', fileName: 'Card.rs', mtime: 2, size: 10 }))).toBeUndefined();
    expect(getCachedDioxusPreview(dioxusPreviewCacheKey({
      projectId: 'p', fileName: 'Card.rs', mtime: 1, size: 10, workspaceId: 'w', workspaceMemberId: 'm',
    }))).toBeUndefined();
    for (let i = 0; i < 70; i += 1) setCachedDioxusPreview(`k${i}`, `/u${i}`);
    expect(getCachedDioxusPreview(key)).toBeUndefined();
    expect(getCachedDioxusPreview('k69')).toBe('/u69');
  });
});
