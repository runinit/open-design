/**
 * Browser half of the Dioxus sandbox preview (F2).
 *
 * The daemon returns a same-origin `previewUrl` path. Served from the normal
 * daemon/web origin it carries `CSP: sandbox; default-src 'none'`, so WASM
 * can never run there. Only the project's powered preview origin
 * (`od-<hash>.localhost`) may execute it, exactly like powered HTML
 * previews, so the frame URL is rebased onto that origin.
 */
import { fetchPreviewIsolation, resolvePoweredBaseOrigin } from './powered-preview';

/** Absolute frame URL on the project's powered origin, or null when powered preview is unavailable. */
export async function resolveDioxusPreviewFrameUrl(projectId: string, previewUrl: string): Promise<string | null> {
  if (!previewUrl.startsWith('/api/projects/')) return null;
  const info = await fetchPreviewIsolation();
  if (!info || !info.supported || info.projectOrigins !== true || !info.baseOrigin) return null;
  const base = await resolvePoweredBaseOrigin(info.baseOrigin, projectId);
  return base ? base + previewUrl : null;
}

/**
 * Last successful build per (project, file, content version, identity), so
 * toggling Code ⇄ Preview reuses the immutable bundle URL instead of
 * re-POSTing a full rebuild. An explicit Rebuild bypasses it.
 */
const MAX_CACHED_BUILDS = 64;
const builds = new Map<string, string>();

export function dioxusPreviewCacheKey(parts: {
  projectId: string;
  fileName: string;
  mtime: number;
  size: number;
  workspaceId?: string | null;
  workspaceMemberId?: string | null;
}): string {
  return [parts.projectId, parts.fileName, parts.mtime, parts.size, parts.workspaceId ?? '', parts.workspaceMemberId ?? '']
    .join('\u0000');
}

export function getCachedDioxusPreview(key: string): string | undefined {
  return builds.get(key);
}

export function setCachedDioxusPreview(key: string, previewUrl: string): void {
  builds.delete(key);
  builds.set(key, previewUrl);
  while (builds.size > MAX_CACHED_BUILDS) builds.delete(builds.keys().next().value!);
}

/** Test-only. */
export function __resetDioxusPreviewCache(): void {
  builds.clear();
}
