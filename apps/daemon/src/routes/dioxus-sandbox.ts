import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Express, Response } from 'express';
import { pathContains } from '@open-design/platform';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import {
  buildDioxusSandbox,
  getDioxusSandboxPreviewDir,
  getDioxusSandboxStatus,
  resolveDioxusSandboxDir,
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

    const { entry, sourceRs, css, release } = req.body ?? {};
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

    if (deps.isDaemonShuttingDown?.()) {
      return res.status(503).json({
        ok: false, code: 'BUILD_CANCELLED', message: 'Dioxus sandbox is shutting down',
        durationMs: 0, diagnostics: [], logs: '',
      });
    }
    const result = await buildDioxusSandbox(runtimeDataDir, {
      ...deps.buildOptions,
      projectId,
      release: release === true,
      artifact: { sourceRs: source, ...(css === undefined ? {} : { css }) },
    });
    if (!result.ok) {
      const status = result.code === 'TOOLCHAIN_MISSING' || result.code === 'BUILD_CANCELLED' ? 503
        : result.code === 'BUILD_TIMEOUT' ? 504 : 422;
      return res.status(status).json(result);
    }
    return res.json({
      ok: true,
      previewUrl: `/api/projects/${encodeURIComponent(projectId)}/dioxus-sandbox/preview/index.html`,
      durationMs: result.durationMs, diagnostics: result.diagnostics, logs: result.logs,
    });
  });

  app.get(/^\/api\/projects\/([^/]+)\/dioxus-sandbox\/preview\/(.+)$/u, async (req, res, next) => {
    const projectId = req.params[0] ?? '';
    const asset = req.params[1] ?? '';
    if (!getProject(deps.db, projectId)) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    if (!await authorizeProjectRequest(req, res, projectId, { mode: 'read', allowNavigationQuery: true })) return;
    if (!isRelativeFile(asset) || asset.split('/').some((segment) => segment.startsWith('.'))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'invalid preview asset path');
    }
    const bundle = await getDioxusSandboxPreviewDir(runtimeDataDir, projectId);
    if (!bundle) return sendApiError(res, 404, 'FILE_NOT_FOUND', 'no Dioxus preview has been built');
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
