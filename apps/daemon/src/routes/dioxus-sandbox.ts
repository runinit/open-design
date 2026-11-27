import { constants } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Express, Response } from 'express';
import type { DioxusSandboxBuildRequest, DioxusSandboxBuildResponse } from '@open-design/contracts';
import { pathContains } from '@open-design/platform';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import {
  buildDioxusSandbox,
  getDioxusSandboxPreviewDir,
  getDioxusSandboxStatus,
  isDioxusSandboxBundleName,
  resolveDioxusSandboxDir,
  validateDioxusArtifactSource,
  type DioxusSandboxBuildOptions,
} from '../dioxus-sandbox.js';
import { sendApiError } from '../http/api-errors.js';
import { requireLocalDaemonRequest } from '../http/local-daemon-request.js';
import type { PathDeps, RouteDeps } from '../server-context.js';
import { rewriteWasmBundleAssetUrlsForPreview } from '../wasm-preview.js';

const MAX_ARTIFACT_BYTES = 1024 * 1024;

export interface RegisterDioxusSandboxRoutesDeps extends RouteDeps<'db'> {
  paths: Pick<PathDeps, 'RUNTIME_DATA_DIR' | 'PROJECTS_DIR'>;
  projectStore: { getProject: (db: RouteDeps<'db'>['db'], projectId: string) => { metadata?: unknown } | null | undefined };
  projectFiles: {
    /** Use the project resolver, including imported-folder visibility and realpath checks. */
    resolveProjectFilePath: (projectsRoot: string, projectId: string, entry: string, metadata?: unknown) => Promise<{ filePath: string }>;
  };
  authorizeProjectRequest: AuthorizeProjectRequest;
  isDaemonShuttingDown?: () => boolean;
  buildOptions?: Omit<DioxusSandboxBuildOptions, 'artifact' | 'projectId' | 'release'>;
}

function isRelativeFile(file: string): boolean {
  return !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file)
    && !/[:\\\0]/.test(file)
    && file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function failureStatus(error: unknown): 400 | 404 | 413 {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT': return 404;
    case 'EFBIG': return 413;
    default: return 400;
  }
}

async function readRustSource(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('entry must be a regular Rust source file');
    if (stat.size > MAX_ARTIFACT_BYTES) throw Object.assign(new Error('Rust source is too large'), { code: 'EFBIG' });
    const bytes = Buffer.alloc(MAX_ARTIFACT_BYTES + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead: n } = await handle.read(bytes, read, bytes.length - read, null);
      if (n === 0) break;
      read += n;
    }
    if (read > MAX_ARTIFACT_BYTES) throw Object.assign(new Error('Rust source is too large'), { code: 'EFBIG' });
    return bytes.toString('utf8', 0, read);
  } finally {
    await handle.close();
  }
}

/**
 * Team-workspace sub-resource scope (P2-4). `iframe`/`<script>`/WASM
 * sub-requests cannot attach Workspace headers, and query strings do not
 * propagate to them. After an authorized navigation carries
 * `workspaceId`/`workspaceMemberId`, mint an opaque short-lived in-memory
 * scope token and set it as an `HttpOnly; SameSite=Lax` cookie scoped to
 * this project's preview path. Later asset requests presenting the token
 * have the verified-at-mint identity injected for the read gate, which
 * re-verifies membership fresh on every request. Tokens are random and
 * carry no workspace meaning on their own; the stored identities were
 * verified by `authorizeProjectRequest` at mint time.
 */
interface DioxusPreviewScope {
  projectId: string;
  workspaceId: string;
  workspaceMemberId: string;
  expiresAt: number;
}

const PREVIEW_SCOPE_TTL_MS = 10 * 60 * 1000;
const PREVIEW_SCOPE_MAX_ENTRIES = 1000;
const previewScopes = new Map<string, DioxusPreviewScope>();

function previewScopeCookieName(projectId: string): string {
  return `od_dx_scope_${createHash('sha256').update(projectId).digest('hex').slice(0, 16)}`;
}

function previewScopePath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/dioxus-sandbox/preview/`;
}

function prunePreviewScopes(now: number): void {
  if (previewScopes.size <= PREVIEW_SCOPE_MAX_ENTRIES) {
    for (const [token, scope] of previewScopes) {
      if (scope.expiresAt < now) previewScopes.delete(token);
    }
    return;
  }
  const entries = [...previewScopes.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [token] of entries.slice(0, previewScopes.size - PREVIEW_SCOPE_MAX_ENTRIES)) previewScopes.delete(token);
}

function parseRequestCookies(req: { headers?: { cookie?: string } }): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (req.headers?.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    try {
      cookies.set(name, decodeURIComponent(part.slice(index + 1).trim()));
    } catch {
      cookies.set(name, part.slice(index + 1).trim());
    }
  }
  return cookies;
}

function previewScopeForRequest(req: any, projectId: string): DioxusPreviewScope | null {
  const token = parseRequestCookies(req).get(previewScopeCookieName(projectId));
  if (!token) return null;
  const scope = previewScopes.get(token);
  if (!scope || scope.projectId !== projectId || scope.expiresAt < Date.now()) {
    if (scope) previewScopes.delete(token);
    return null;
  }
  return scope;
}

/** Test seam: drop all minted preview scopes. */
export function clearDioxusSandboxPreviewScopesForTests(): void {
  previewScopes.clear();
}

/** Present a scoped identity to the read gate when only the cookie carries it. */
function withPreviewScopeHeaders(req: any, scope: DioxusPreviewScope): any {
  const scoped = Object.create(req);
  scoped.get = (name: string) => {
    const normalized = name.toLowerCase();
    if (normalized === 'x-od-workspace-id') return scope.workspaceId;
    if (normalized === 'x-od-workspace-member-id') return scope.workspaceMemberId;
    return req.get(name);
  };
  return scoped;
}

function setPoweredPreviewHeaders(res: Response): void {
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Document-Isolation-Policy': 'isolate-and-credentialless',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  // Only the project-specific origin middleware can grant executable preview.
  // Direct daemon/web-origin navigation may fetch the bytes, never run them.
  if (res.locals.projectPoweredPreview === true) res.removeHeader('Content-Security-Policy');
  else res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
}

export function registerDioxusSandboxRoutes(app: Express, deps: RegisterDioxusSandboxRoutesDeps): void {
  const { RUNTIME_DATA_DIR: runtimeDataDir, PROJECTS_DIR } = deps.paths;
  const sandboxDir = resolveDioxusSandboxDir(runtimeDataDir);
  const { getProject } = deps.projectStore;
  const { resolveProjectFilePath } = deps.projectFiles;
  const { authorizeProjectRequest } = deps;

  app.get('/api/dioxus-sandbox/status', requireLocalDaemonRequest, async (_req, res) => {
    const status = await getDioxusSandboxStatus(runtimeDataDir, deps.buildOptions);
    res.json(status);
  });

  // This is a local toolchain action, not permission for a remote workspace
  // member to run the daemon user's Rust compiler on arbitrary input.
  app.post('/api/projects/:id/dioxus-sandbox/build', requireLocalDaemonRequest, async (req, res) => {
    const projectId = req.params.id;
    if (typeof projectId !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'project id is required');
    const project = getProject(deps.db, projectId);
    if (!project) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    if (!await authorizeProjectRequest(req, res, projectId, { mode: 'write', capability: 'writeFiles' })) return;

    const { entry, sourceRs, css, release }: DioxusSandboxBuildRequest = req.body ?? {};
    if (entry !== undefined && (typeof entry !== 'string' || !isRelativeFile(entry) || !/\.rs$/i.test(entry))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'entry must be a relative .rs path');
    }
    if (sourceRs !== undefined && (typeof sourceRs !== 'string' || !sourceRs.trim())) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'sourceRs must be a non-empty string');
    }
    if (css !== undefined && typeof css !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'css must be a string');
    if (release !== undefined && typeof release !== 'boolean') return sendApiError(res, 400, 'BAD_REQUEST', 'release must be a boolean');
    if ((sourceRs && Buffer.byteLength(sourceRs) > MAX_ARTIFACT_BYTES) || (css && Buffer.byteLength(css) > MAX_ARTIFACT_BYTES)) {
      return sendApiError(res, 413, 'BAD_REQUEST', 'Rust source or CSS is too large');
    }

    let source = sourceRs as string | undefined;
    if (source === undefined) {
      if (typeof entry !== 'string') return sendApiError(res, 400, 'BAD_REQUEST', 'entry or sourceRs is required');
      try {
        const file = await resolveProjectFilePath(PROJECTS_DIR, projectId, entry, project.metadata);
        source = await readRustSource(file.filePath);
      } catch (err) {
        const status = failureStatus(err);
        return sendApiError(res, status, status === 404 ? 'FILE_NOT_FOUND' : 'BAD_REQUEST',
          status === 413 ? 'Rust source is too large' : 'Cannot read the requested Rust source file');
      }
      if (!source.trim()) return sendApiError(res, 400, 'BAD_REQUEST', 'Rust source is empty');
    }

    // P1-4: fail closed before the compiler ever sees the source or a
    // queue slot is consumed. `buildDioxusSandbox` re-checks defensively.
    const verdict = validateDioxusArtifactSource(source);
    if (!verdict.ok) {
      return res.status(422).json({
        ok: false, code: 'UNSAFE_SOURCE', message: verdict.message,
        durationMs: 0, diagnostics: [verdict.message], logs: '',
      });
    }
    if (deps.isDaemonShuttingDown?.()) {
      return res.status(503).json({
        ok: false, code: 'BUILD_CANCELLED', message: 'Dioxus sandbox is shutting down',
        durationMs: 0, diagnostics: [], logs: '',
      });
    }
    // P3-4: a disconnected HTTP client releases its queue slot and kills
    // the in-flight `dx` child instead of compiling for nobody.
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    const result = await buildDioxusSandbox(runtimeDataDir, {
      ...deps.buildOptions,
      projectId,
      release: release === true,
      artifact: { sourceRs: source, ...(css === undefined ? {} : { css }) },
      signal: disconnect.signal,
    });
    if (disconnect.signal.aborted && !res.writableEnded) return;
    if (!result.ok) {
      const status = result.code === 'TOOLCHAIN_MISSING' || result.code === 'BUILD_CANCELLED' ? 503
        : result.code === 'BUILD_TIMEOUT' ? 504 : 422;
      return res.status(status).json(result);
    }
    // P3-3: pin the preview URL to the immutable bundle so an in-flight
    // rebuild cannot swap the bytes out from under a loaded iframe.
    const previewPath = result.bundleId
      ? `/api/projects/${encodeURIComponent(projectId)}/dioxus-sandbox/preview/${result.bundleId}/index.html`
      : `/api/projects/${encodeURIComponent(projectId)}/dioxus-sandbox/preview/index.html`;
    return res.json({
      ok: true,
      previewUrl: previewPath,
      bundleId: result.bundleId,
      durationMs: result.durationMs, diagnostics: result.diagnostics, logs: result.logs,
    } satisfies DioxusSandboxBuildResponse);
  });

  // P2-6/P3-3: the first path segment may pin an immutable bundle
  // (`/preview/<bundleId>/...`); without it the request resolves to latest.
  app.get(/^\/api\/projects\/([^/]+)\/dioxus-sandbox\/preview\/(.+)$/u, async (req, res, next) => {
    const projectId = req.params[0] ?? '';
    const rawAsset = req.params[1] ?? '';
    let bundleId: string | undefined;
    let asset = rawAsset;
    const firstSegment = rawAsset.split('/')[0];
    if (firstSegment && isDioxusSandboxBundleName(firstSegment)) {
      bundleId = firstSegment;
      asset = rawAsset.slice(firstSegment.length + 1);
    }
    if (!getProject(deps.db, projectId)) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    // P2-4: sub-resource fetches (scripts, WASM, styles) carry neither
    // Workspace headers nor the navigation query, so honor a previously
    // minted preview scope cookie for the read gate.
    const scope = previewScopeForRequest(req, projectId);
    const readRequest = scope && typeof req.query?.workspaceId !== 'string' ? withPreviewScopeHeaders(req, scope) : req;
    if (!await authorizeProjectRequest(readRequest, res, projectId, { mode: 'read', allowNavigationQuery: true })) return;
    // The navigation that carried the workspace identity mints the scope
    // for this project's later sub-resource loads.
    const navigationWorkspaceId = typeof req.query?.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    const navigationMemberId = typeof req.query?.workspaceMemberId === 'string' ? req.query.workspaceMemberId.trim() : '';
    if (navigationWorkspaceId && navigationMemberId) {
      const token = randomUUID().replace(/-/g, '');
      previewScopes.set(token, {
        projectId,
        workspaceId: navigationWorkspaceId,
        workspaceMemberId: navigationMemberId,
        expiresAt: Date.now() + PREVIEW_SCOPE_TTL_MS,
      });
      prunePreviewScopes(Date.now());
      res.cookie(previewScopeCookieName(projectId), token, {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: PREVIEW_SCOPE_TTL_MS,
        path: previewScopePath(projectId),
      });
    }
    if (!isRelativeFile(asset) || asset.split('/').some((segment) => segment.startsWith('.'))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid preview asset path');
    }
    const bundle = await getDioxusSandboxPreviewDir(runtimeDataDir, projectId, bundleId);
    if (!bundle) {
      return sendApiError(res, 404, 'FILE_NOT_FOUND', bundleId
        ? 'Dioxus preview bundle has been pruned; rebuild to get a fresh preview URL'
        : 'no Dioxus preview has been built');
    }
    const target = path.resolve(bundle, asset);
    if (!pathContains(bundle, target)) return sendApiError(res, 403, 'FORBIDDEN', 'preview asset escaped bundle');
    let realBundle: string;
    let realTarget: string;
    try {
      const realSandbox = await fs.realpath(sandboxDir);
      realBundle = await fs.realpath(bundle);
      realTarget = await fs.realpath(target);
      if (!pathContains(realSandbox, realBundle) || !pathContains(realBundle, realTarget)) {
        return sendApiError(res, 403, 'FORBIDDEN', 'preview asset escaped bundle');
      }
      if (!(await fs.stat(realTarget)).isFile()) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'preview asset not found');
    } catch (err) {
      if (failureStatus(err) === 404) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'preview asset not found');
      return next(err);
    }
    setPoweredPreviewHeaders(res);
    if (asset === 'index.html') {
      const html = await fs.readFile(realTarget, 'utf8');
      return res.type('html').send(rewriteWasmBundleAssetUrlsForPreview(html));
    }
    if (path.extname(asset).toLowerCase() === '.wasm') res.type('application/wasm');
    return res.sendFile(path.relative(realBundle, realTarget), { root: realBundle, dotfiles: 'deny', cacheControl: false });
  });
}
