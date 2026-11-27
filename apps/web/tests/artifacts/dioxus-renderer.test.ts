import { describe, expect, it } from 'vitest';
import { inferLegacyManifest, parseArtifactManifest } from '../../src/artifacts/manifest';
import { artifactRendererRegistry, DioxusComponentRenderer } from '../../src/artifacts/renderer-registry';

const manifestRecord = {
  version: 1,
  kind: 'dioxus-component',
  renderer: 'dioxus-component',
  title: 'Card',
  entry: 'Card.rs',
  exports: ['rs', 'zip'],
};
const rustFile = { name: 'Card.rs', kind: 'code', mime: 'text/plain', size: 1, mtime: 1 } as const;

describe('Dioxus component artifacts', () => {
  it('parses an explicit Dioxus manifest with a Rust export', () => {
    expect(parseArtifactManifest(JSON.stringify(manifestRecord))).toMatchObject({
      ...manifestRecord, status: 'complete',
    });
  });

  it.each([{}, { kind: 'react-component' }, { renderer: 'code' }])(
    'selects the non-streaming renderer from an explicit Dioxus kind or renderer (%j)', (overrides) => {
      const artifactManifest = parseArtifactManifest(JSON.stringify({ ...manifestRecord, ...overrides }));
      const match = artifactRendererRegistry.resolve({
        file: { ...rustFile, artifactManifest: artifactManifest ?? undefined }, isDeckHint: false,
      });
      expect(match?.renderer).toBe(DioxusComponentRenderer);
      expect(match?.renderer.supportsStreaming).toBe(false);
    },
  );

  it('leaves a plain .rs file on the existing file-viewer path', () => {
    expect(inferLegacyManifest({ entry: rustFile.name })).toBeNull();
    expect(artifactRendererRegistry.resolve({ file: rustFile, isDeckHint: false })).toBeNull();
  });
});
