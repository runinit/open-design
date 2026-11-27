import { describe, expect, it } from 'vitest';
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
  // Boundary cast: the contracts `ArtifactKind`/`ArtifactRendererId` unions
  // do not list `dioxus-component` yet (contracts completion owns that
  // union), so the web-parsed manifest crosses into the strict context here.
  // The context itself stays fully typed — no partials, no `any`.
  const artifactManifest = parsed as unknown as ProjectFile['artifactManifest'];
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
