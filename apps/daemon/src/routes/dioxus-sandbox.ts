import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Express, Response } from 'express';
import type { DioxusSandboxBuildRequest, DioxusSandboxBuildResponse, DioxusSandboxLatestResponse } from '@open-design/contracts';
import { pathContains } from '@open-design/platform';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import { workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import { compileDioxusSandboxCss } from '../dioxus-sandbox-css.js';
import {
  buildDioxusSandbox,
  getDioxusSandboxLatestBundle,
  getDioxusSandboxPreviewDir,
  getDioxusSandboxStatus,
  isDioxusSandboxBundleName,
  resolveDioxusSandboxDir,
  validateDioxusArtifactSource,
  type DioxusSandboxBuildOptions,
} from '../dioxus-sandbox.js';
import { sendApiError } from '../http/api-errors.js';
import { requireLocalDaemonRequest } from '../http/local-daemon-request.js';
import {
  clearPreviewPathScopesForTests, hasExplicitWorkspaceHeaders, mintPreviewPathScope, parsePreviewPathScopeSegment,
  resolvePreviewPathScope, withPreviewPathScopeHeaders,
} from '../http/preview-path-scope.js';
import type { PathDeps, RouteDeps } from '../server-context.js';
import { rewriteWasmBundleAssetUrlsForPreview } from '../wasm-preview.js';

const MAX_ARTIFACT_BYTES = 1024 * 1024;

/** Workspace scope of the authorized request, for team/personal design-system resolution. */
export interface DioxusDesignSystemScope {
  workspaceId: string;
  workspaceMemberId: string;
}

export interface RegisterDioxusSandboxRoutesDeps extends RouteDeps<'db'> {
  paths: Pick<PathDeps, 'RUNTIME_DATA_DIR' | 'PROJECTS_DIR'>;
  projectStore: { getProject: (db: RouteDeps<'db'>['db'], projectId: string) => { metadata?: unknown; designSystemId?: unknown } | null | undefined };
  projectFiles: {
    /** Use the project resolver, including imported-folder visibility and realpath checks. */
    resolveProjectFilePath: (projectsRoot: string, projectId: string, entry: string, metadata?: unknown) => Promise<{ filePath: string; size?: number }>;
  };
  authorizeProjectRequest: AuthorizeProjectRequest;
  isDaemonShuttingDown?: () => boolean;
  buildOptions?: Omit<DioxusSandboxBuildOptions, 'artifact' | 'projectId' | 'release' | 'entry'>;
  /** Active design-system stylesheet (`tokens.css` + `tailwind-v4.css`); wired by Wave 2 E4. */
  readDesignSystemCss?: (designSystemId: string, scope: DioxusDesignSystemScope | null) => Promise<string | null>;
  /** Catalog validator for the project's design-system id (row field first, metadata fallback). */
  validateDesignSystemId?: (id: unknown, scope: DioxusDesignSystemScope | null) => Promise<{ ok: boolean; id?: unknown }>;
}

function isRelativeFile(file: string): boolean {
  return !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file)
    && !/[:\\\0]/.test(file)
    && file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isRustEntry(entry: unknown): entry is string {
  return typeof entry === 'string' && isRelativeFile(entry) && /\.rs$/i.test(entry);
}

function failureStatus(error: unknown): 400 | 404 | 413 {
  switch ((error as NodeJS.ErrnoException).code) {
    case 'ENOENT': return 404;
    case 'EFBIG': return 413;
    default: return 400;
  }
}

async function readBoundedTextFile(filePath: string, maxBytes: number, tooLargeMessage: string): Promise<string> {
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('expected a regular file');
    if (stat.size > maxBytes) throw Object.assign(new Error(tooLargeMessage), { code: 'EFBIG' });
    const bytes = Buffer.alloc(maxBytes + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead: n } = await handle.read(bytes, read, bytes.length - read, null);
      if (n === 0) break;
      read += n;
    }
    if (read > maxBytes) throw Object.assign(new Error(tooLargeMessage), { code: 'EFBIG' });
    return bytes.toString('utf8', 0, read);
  } finally {
    await handle.close();
  }
}

async function readRustSource(filePath: string): Promise<string> {
  try {
    return await readBoundedTextFile(filePath, MAX_ARTIFACT_BYTES, 'Rust source is too large');
  } catch (err) {
    if (err instanceof Error && err.message === 'expected a regular file') {
      throw new Error('entry must be a regular Rust source file');
    }
    throw err;
  }
}

/** Project stylesheets auto-bundled into the sandbox preview, in order. */
const PROJECT_CSS_CANDIDATES = [
  'tokens.css',
  'assets/tokens.css',
  'assets/tailwind.css',
  'assets/main.css',
  'assets/dx-components-theme.css',
];
const MAX_PROJECT_CSS_BYTES = 256 * 1024;

function siblingCssForEntry(entry: unknown): string | null {
  if (typeof entry !== 'string' || !/\.rs$/i.test(entry)) return null;
  return `${entry.slice(0, -3)}.css`;
}

type ProjectFileResolver = RegisterDioxusSandboxRoutesDeps['projectFiles']['resolveProjectFilePath'];

/**
 * Concatenate the project's stylesheets (plus the entry sibling's CSS)
 * through the symlink-aware resolver. Missing or unreadable files are
 * skipped and the total is bounded; styling must never fail a preview.
 */
async function readAutoProjectCss(
  resolveProjectFilePath: ProjectFileResolver,
  projectsRoot: string,
  projectId: string,
  metadata: unknown,
  entry: unknown,
): Promise<string | null> {
  const names = [...PROJECT_CSS_CANDIDATES];
  const sibling = siblingCssForEntry(entry);
  if (sibling && !names.includes(sibling)) names.push(sibling);
  const layers: string[] = [];
  let remaining = MAX_PROJECT_CSS_BYTES;
  for (const name of names) {
    if (remaining <= 0) break;
    let file: { filePath: string; size?: number };
    try {
      file = await resolveProjectFilePath(projectsRoot, projectId, name, metadata);
    } catch {
      continue;
    }
    if (typeof file.size === 'number' && file.size > remaining) continue;
    try {
      const css = await readBoundedTextFile(file.filePath, remaining, 'project CSS budget exceeded');
      if (css.trim()) {
        layers.push(css);
        remaining -= Buffer.byteLength(css);
      }
    } catch {
      continue;
    }
  }
  return layers.length ? layers.join('\n') : null;
}

/**
 * The project's design-system id: the row field first, the metadata fallback
 * second, each validated against the locally reconciled catalog when a
 * validator is wired. An invalid row id falls through to the metadata id
 * instead of failing the build; styling degrades, never breaks.
 */
async function resolveActiveDesignSystemId(
  project: { metadata?: unknown; designSystemId?: unknown },
  scope: DioxusDesignSystemScope | null,
  validate?: RegisterDioxusSandboxRoutesDeps['validateDesignSystemId'],
): Promise<string | null> {
  const rowId = typeof project.designSystemId === 'string' && project.designSystemId.trim()
    ? project.designSystemId : null;
  const metadata = project.metadata as { designSystemId?: unknown } | null | undefined;
  const metaId = metadata && typeof metadata.designSystemId === 'string' && metadata.designSystemId.trim()
    ? metadata.designSystemId : null;
  for (const candidate of [rowId, metaId]) {
    if (!candidate) continue;
    if (!validate) return candidate;
    const verdict = await validate(candidate, scope).catch(() => null);
    if (verdict?.ok && typeof verdict.id === 'string' && verdict.id) return verdict.id;
  }
  return null;
}

/** Workspace scope claimed by the authorized request, or null when unclaimed/partial. */
function designSystemScopeFromRequest(req: { headers?: unknown; query?: unknown }): DioxusDesignSystemScope | null {
  const claimed = workspaceResourceContextFromRequest(req);
  if (!claimed || claimed === 'missing') return null;
  return { workspaceId: claimed.workspaceId, workspaceMemberId: claimed.workspaceMemberId };
}

/** Test seam: drop all minted preview scopes. */
export function clearDioxusSandboxPreviewScopesForTests(): void {
  clearPreviewPathScopesForTests();
}

const PRIVATE_NAVIGATION_PARAMS = new Set(['workspaceId', 'workspaceMemberId']);

/** Drop only the identity parameters, keeping every other part byte-for-byte. */
function publicQuery(originalUrl: string): string {
  const index = originalUrl.indexOf('?');
  if (index === -1) return '';
  const rest = originalUrl.slice(index + 1).split('&').filter((part) => {
    const key = part ? new URLSearchParams(part).keys().next().value : undefined;
    return key !== undefined && !PRIVATE_NAVIGATION_PARAMS.has(key);
  }).join('&');
  return rest ? '?' + rest : '';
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

function pinnedBundleUrl(projectId: string, bundleId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/dioxus-sandbox/preview/${bundleId}/index.html`;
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

  app.get('/api/projects/:id/dioxus-sandbox/latest', async (req, res) => {
    const projectId = req.params.id;
    if (!getProject(deps.db, projectId)) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    if (!await authorizeProjectRequest(req, res, projectId, { mode: 'read' })) return;
    const entry = req.query?.entry;
    if (entry !== undefined && !isRustEntry(entry)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'entry must be a relative .rs path');
    }
    res.setHeader('Cache-Control', 'no-store');
    // P2-4: with `entry`, only a bundle built from exactly that file counts,
    // so one file's viewer never renders another file's preview.
    const bundle = await getDioxusSandboxLatestBundle(runtimeDataDir, projectId, entry === undefined ? {} : { entry });
    if (bundle) {
      const [realSandbox, realBundle, index] = await Promise.all([
        fs.realpath(sandboxDir), fs.realpath(bundle.dir), fs.lstat(path.join(bundle.dir, 'index.html')),
      ]).catch(() => []);
      if (realSandbox && realBundle && index?.isFile() && pathContains(realSandbox, realBundle)) {
        const { bundleId } = bundle;
        return res.json({
          available: true, bundleId, previewUrl: pinnedBundleUrl(projectId, bundleId),
          ...(bundle.entry === undefined ? {} : { entry: bundle.entry }),
        } satisfies DioxusSandboxLatestResponse);
      }
    }
    return res.json({ available: false } satisfies DioxusSandboxLatestResponse);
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
    if (entry !== undefined && !isRustEntry(entry)) {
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
    // Auto styling: design-system tokens + project stylesheets + Tailwind v4
    // utilities for the staged source, compiled into one sandbox stylesheet.
    // A styling failure degrades to plain layers inside the compiler; a
    // design-system read failure degrades to no design-system layer.
    const designSystemScope = designSystemScopeFromRequest(req);
    const designSystemId = await resolveActiveDesignSystemId(project, designSystemScope, deps.validateDesignSystemId);
    const designSystemCss = designSystemId && deps.readDesignSystemCss
      ? await deps.readDesignSystemCss(designSystemId, designSystemScope).catch(() => null)
      : null;
    const projectCss = await readAutoProjectCss(resolveProjectFilePath, PROJECTS_DIR, projectId, project.metadata, entry);
    const compiledCss = await compileDioxusSandboxCss({
      sourceRs: source,
      designSystemCss,
      projectCss,
      customCss: css ?? null,
    });
    const result = await buildDioxusSandbox(runtimeDataDir, {
      ...deps.buildOptions,
      projectId,
      release: release === true,
      artifact: { sourceRs: source, css: compiledCss },
      // Only a bundle compiled from the file itself is that entry's preview.
      ...(sourceRs === undefined && entry !== undefined ? { entry } : {}),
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
      ? pinnedBundleUrl(projectId, result.bundleId)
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
  // F3: an optional leading `/s-<token>/` segment carries a team-workspace
  // scope so cross-site iframe sub-resources need no cookies or headers.
  app.get(/^\/api\/projects\/([^/]+)\/dioxus-sandbox\/preview\/(.+)$/u, async (req, res, next) => {
    const projectId = req.params[0] ?? '';
    let rawAsset = req.params[1] ?? '';
    let scopeSegment: string | undefined;
    let scopeToken: string | null = null;
    if (rawAsset.startsWith('s-')) {
      scopeSegment = rawAsset.split('/')[0]!;
      scopeToken = parsePreviewPathScopeSegment(scopeSegment);
      if (!scopeToken) return sendApiError(res, 403, 'FORBIDDEN', 'Dioxus preview scope is invalid or expired');
      rawAsset = rawAsset.slice(scopeSegment.length + 1);
    }
    let bundleId: string | undefined;
    let asset = rawAsset;
    const firstSegment = rawAsset.split('/')[0];
    if (firstSegment && isDioxusSandboxBundleName(firstSegment)) {
      bundleId = firstSegment;
      asset = rawAsset.slice(firstSegment.length + 1);
    }
    if (!getProject(deps.db, projectId)) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    const navigationWorkspaceId = typeof req.query?.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    const navigationMemberId = typeof req.query?.workspaceMemberId === 'string' ? req.query.workspaceMemberId.trim() : '';
    const navigationScoped = Boolean(navigationWorkspaceId || navigationMemberId);
    // F4: explicit Workspace headers always take precedence over a path scope.
    const explicitHeaders = hasExplicitWorkspaceHeaders(req.headers);
    let readRequest: typeof req = req;
    if (scopeSegment && !explicitHeaders) {
      const scope = resolvePreviewPathScope('dioxus-sandbox', projectId, scopeToken);
      if (!scope) return sendApiError(res, 403, 'FORBIDDEN', 'Dioxus preview scope is invalid or expired');
      if (!navigationScoped) readRequest = withPreviewPathScopeHeaders(req, scope);
    }
    if (!await authorizeProjectRequest(readRequest, res, projectId, { mode: 'read', allowNavigationQuery: true })) return;
    if (!isRelativeFile(asset) || asset.split('/').some((segment) => segment.startsWith('.'))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid preview asset path');
    }
    // The authorized navigation that carried the workspace identity mints a
    // path scope and moves the document under it; its relative script, WASM
    // and style loads then inherit `/s-<token>/`.
    if (!scopeSegment && !explicitHeaders && navigationWorkspaceId && navigationMemberId) {
      const segment = mintPreviewPathScope({
        kind: 'dioxus-sandbox', projectId, workspaceId: navigationWorkspaceId, workspaceMemberId: navigationMemberId,
      });
      res.set('Cache-Control', 'no-store');
      return res.redirect(307, `/api/projects/${encodeURIComponent(projectId)}/dioxus-sandbox/preview/${segment}/`
        + `${rawAsset.split('/').map(encodeURIComponent).join('/')}${publicQuery(req.originalUrl)}`);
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
