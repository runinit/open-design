import { randomBytes } from 'node:crypto';

/**
 * Path-embedded opaque scope tokens for team-workspace previews (F3/F4).
 *
 * Project previews run on a cross-site `od-<hash>.localhost` origin inside an
 * iframe, where browsers drop `SameSite=Lax` cookies, and sub-resource
 * requests (scripts, WASM, styles, WebSockets) never carry Workspace headers
 * or the navigation query. After an authorized navigation presents
 * `workspaceId`/`workspaceMemberId`, the route mints a random short-lived
 * token bound to that project and redirects to a `/s-<token>/` path; relative
 * sub-resources inherit the segment with zero cookies. The token carries no
 * workspace meaning on its own: the identity stored here was verified by the
 * project read gate at mint time and is re-verified on every request.
 */
export type PreviewPathScopeKind = 'dioxus-sandbox' | 'dev-preview';

export interface PreviewPathScope {
  kind: PreviewPathScopeKind;
  projectId: string;
  workspaceId: string;
  workspaceMemberId: string;
  expiresAt: number;
  /** Bound session; the scope dies with it. */
  signal?: AbortSignal;
}

export const PREVIEW_PATH_SCOPE_TTL_MS = 10 * 60 * 1000;
const MAX_SCOPES = 1000;
const TOKEN_SEGMENT = /^s-([A-Za-z0-9_-]{43})$/;
const scopes = new Map<string, PreviewPathScope>();

function prune(now: number): void {
  for (const [token, scope] of scopes) {
    if (scope.expiresAt <= now || scope.signal?.aborted) scopes.delete(token);
  }
  while (scopes.size >= MAX_SCOPES) scopes.delete(scopes.keys().next().value!);
}

/** Returns the `s-<token>` path segment. */
export function mintPreviewPathScope(scope: Omit<PreviewPathScope, 'expiresAt'> & { ttlMs?: number }): string {
  const now = Date.now();
  prune(now);
  const token = randomBytes(32).toString('base64url');
  const { ttlMs, ...rest } = scope;
  scopes.set(token, { ...rest, expiresAt: now + (ttlMs ?? PREVIEW_PATH_SCOPE_TTL_MS) });
  return 's-' + token;
}

/** Recognizes a well-formed scope segment (`s-<43 base64url chars>`); does not validate it. */
export function parsePreviewPathScopeSegment(segment: string | undefined): string | null {
  return segment ? TOKEN_SEGMENT.exec(segment)?.[1] ?? null : null;
}

/** A live scope for exactly this project and preview kind, or null. */
export function resolvePreviewPathScope(
  kind: PreviewPathScopeKind, projectId: string, token: string | null | undefined,
): PreviewPathScope | null {
  if (!token) return null;
  const scope = scopes.get(token);
  if (!scope) return null;
  if (scope.expiresAt <= Date.now() || scope.signal?.aborted) {
    scopes.delete(token);
    return null;
  }
  return scope.kind === kind && scope.projectId === projectId ? scope : null;
}

const SCOPED_PREVIEW_PATH = /^\/api\/projects\/([^/]+)\/(?:dioxus-sandbox\/preview|dev-preview\/app)\/(s-[^/?#]+)(?:[/?#]|$)/u;

/** For the daemon-wide API-token gate: does this `/api/...` path carry a live preview scope? */
export function hasValidPreviewPathScope(pathname: string): boolean {
  const match = SCOPED_PREVIEW_PATH.exec(pathname);
  if (!match) return false;
  let projectId: string;
  try {
    projectId = decodeURIComponent(match[1]!);
  } catch {
    return false;
  }
  const token = parsePreviewPathScopeSegment(match[2]);
  const kind: PreviewPathScopeKind = pathname.includes('/dioxus-sandbox/preview/') ? 'dioxus-sandbox' : 'dev-preview';
  return resolvePreviewPathScope(kind, projectId, token) !== null;
}

const WORKSPACE_ID = 'x-od-workspace-id';
const MEMBER_ID = 'x-od-workspace-member-id';

/** Explicit Workspace headers always win over a path scope (F4). */
export function hasExplicitWorkspaceHeaders(headers: Record<string, unknown> | undefined): boolean {
  return headers?.[WORKSPACE_ID] !== undefined || headers?.[MEMBER_ID] !== undefined;
}

/** Present the scope's verified-at-mint identity to the project read gate. */
export function withPreviewPathScopeHeaders<T extends { get(name: string): string | undefined }>(
  req: T, scope: PreviewPathScope,
): T {
  return Object.assign(Object.create(req) as T, {
    get(name: string) {
      const normalized = name.toLowerCase();
      if (normalized === WORKSPACE_ID) return scope.workspaceId;
      if (normalized === MEMBER_ID) return scope.workspaceMemberId;
      return req.get(name);
    },
  });
}

/** Test seam. */
export function clearPreviewPathScopesForTests(): void {
  scopes.clear();
}
