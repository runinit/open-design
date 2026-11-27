import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPreviewPathScopesForTests, hasValidPreviewPathScope, mintPreviewPathScope, parsePreviewPathScopeSegment,
  resolvePreviewPathScope,
} from '../../src/http/preview-path-scope.js';

afterEach(() => {
  vi.useRealTimers();
  clearPreviewPathScopesForTests();
});

describe('preview path scopes (F3)', () => {
  it('admits only live, project-bound, kind-bound tokens through the API-token gate', () => {
    const dx = mintPreviewPathScope({ kind: 'dioxus-sandbox', projectId: 'p 1', workspaceId: 'w', workspaceMemberId: 'm' });
    const dev = mintPreviewPathScope({ kind: 'dev-preview', projectId: 'p 1', workspaceId: 'w', workspaceMemberId: 'm' });
    expect(dx).toMatch(/^s-[A-Za-z0-9_-]{43}$/);
    expect(hasValidPreviewPathScope(`/api/projects/p%201/dioxus-sandbox/preview/${dx}/index.html`)).toBe(true);
    expect(hasValidPreviewPathScope(`/api/projects/p%201/dev-preview/app/${dev}/`)).toBe(true);
    expect(hasValidPreviewPathScope(`/api/projects/p%201/dev-preview/app/${dev}`)).toBe(true);
    // Wrong kind, wrong project, forged, or unscoped paths are refused.
    expect(hasValidPreviewPathScope(`/api/projects/p%201/dev-preview/app/${dx}/`)).toBe(false);
    expect(hasValidPreviewPathScope(`/api/projects/other/dioxus-sandbox/preview/${dx}/index.html`)).toBe(false);
    expect(hasValidPreviewPathScope(`/api/projects/p%201/dioxus-sandbox/preview/s-${'x'.repeat(43)}/index.html`)).toBe(false);
    expect(hasValidPreviewPathScope('/api/projects/p%201/dioxus-sandbox/preview/index.html')).toBe(false);
    expect(hasValidPreviewPathScope(`/api/projects/p%201/files/${dx}`)).toBe(false);
  });

  it('expires by TTL and dies with its bound session', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const session = new AbortController();
    const segment = mintPreviewPathScope({
      kind: 'dev-preview', projectId: 'p', workspaceId: 'w', workspaceMemberId: 'm', signal: session.signal, ttlMs: 1000,
    });
    const token = parsePreviewPathScopeSegment(segment);
    expect(resolvePreviewPathScope('dev-preview', 'p', token)).toMatchObject({ workspaceId: 'w', workspaceMemberId: 'm' });
    session.abort();
    expect(resolvePreviewPathScope('dev-preview', 'p', token)).toBeNull();
    const other = parsePreviewPathScopeSegment(mintPreviewPathScope({
      kind: 'dev-preview', projectId: 'p', workspaceId: 'w', workspaceMemberId: 'm', ttlMs: 1000,
    }));
    vi.advanceTimersByTime(1000);
    expect(resolvePreviewPathScope('dev-preview', 'p', other)).toBeNull();
  });
});
