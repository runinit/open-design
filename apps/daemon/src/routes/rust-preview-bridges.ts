import type { Express, Request, Response } from 'express';
import type { AuthorizeProjectRequest, AuthorizeProjectRequestOptions } from '../collab/project-request-authority.js';
import { requireLocalDaemonRequest } from '../http/local-daemon-request.js';
import type { RouteDeps } from '../server-context.js';
import {
  captureNativeRustPreviewSnapshot,
  detectRustPreviewCapabilities,
  listNativeRustSnapshots,
  readNativeRustSnapshot,
  validateNativeRustSnapshotFilename,
  validateNativeRustSnapshotRequest,
  type CaptureNativeRustSnapshotOptions,
  type NativeRustSnapshotRequest,
} from '../rust-preview-bridges.js';

export interface RegisterRustPreviewBridgeRoutesDeps extends RouteDeps<'db' | 'projectStore' | 'projectFiles'> {
  http: Pick<RouteDeps<'http'>['http'], 'sendApiError'>;
  paths: Pick<RouteDeps<'paths'>['paths'], 'PROJECTS_DIR'>;
  authorizeProjectRequest: AuthorizeProjectRequest;
  captureOptions?: Pick<CaptureNativeRustSnapshotOptions, 'spawnFn' | 'timeoutMs' | 'daemonAllowNativeSnapshot'>;
}

export function registerRustPreviewBridgeRoutes(app: Express, deps: RegisterRustPreviewBridgeRoutesDeps): void {
  const { sendApiError } = deps.http;
  const base = '/api/projects/:id/rust-previews';

  async function authorizedProjectDir(
    req: Request<{ id: string }>,
    res: Response,
    authority: AuthorizeProjectRequestOptions,
  ): Promise<string | null> {
    const project = deps.projectStore.getProject(deps.db, req.params.id);
    if (!project) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
      return null;
    }
    if (!await deps.authorizeProjectRequest(req, res, req.params.id, authority)) return null;
    return deps.projectFiles.resolveProjectDir(deps.paths.PROJECTS_DIR, project.id, project.metadata);
  }

  app.get(`${base}/detect`, async (req: Request<{ id: string }>, res) => {
    const projectDir = await authorizedProjectDir(req, res, { mode: 'read' });
    if (projectDir) res.json(await detectRustPreviewCapabilities(projectDir));
  });

  app.get(`${base}/snapshots`, async (req: Request<{ id: string }>, res) => {
    const projectDir = await authorizedProjectDir(req, res, { mode: 'read' });
    if (projectDir) res.json({ snapshots: await listNativeRustSnapshots(projectDir) });
  });

  app.get(`${base}/snapshots/:name`, async (req: Request<{ id: string; name: string }>, res) => {
    const projectDir = await authorizedProjectDir(req, res, { mode: 'read', allowNavigationQuery: true });
    if (!projectDir) return;
    const { name } = req.params;
    if (!validateNativeRustSnapshotFilename(name)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'Invalid snapshot PNG filename');
    }
    const png = await readNativeRustSnapshot(projectDir, name);
    if (!png) return sendApiError(res, 404, 'SNAPSHOT_NOT_FOUND', 'snapshot not found');
    res.set({
      'Content-Type': 'image/png',
      'Content-Length': String(png.sizeBytes),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    }).end(png.bytes);
  });

  // This is a local toolchain action, not permission for a remote workspace
  // member to run the daemon user's Rust compiler on arbitrary input.
  app.post(`${base}/snapshots/capture`, requireLocalDaemonRequest, async (req: Request<{ id: string }>, res) => {
    const projectDir = await authorizedProjectDir(req, res, { mode: 'write', capability: 'writeFiles' });
    if (!projectDir) return;
    let request: NativeRustSnapshotRequest;
    try {
      request = validateNativeRustSnapshotRequest(req.body);
    } catch (err) {
      return sendApiError(res, 400, 'BAD_REQUEST', err instanceof Error ? err.message : String(err));
    }
    if (res.destroyed) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const result = await captureNativeRustPreviewSnapshot(projectDir, {
        ...deps.captureOptions, ...request, signal: controller.signal,
      });
      if (res.destroyed) return;
      if (result.ok) return res.json(result);
      const status = result.code === 'SNAPSHOT_DISABLED' ? 403
        : result.code === 'BAD_REQUEST' ? 400
        : result.code === 'SNAPSHOT_TIMEOUT' ? 504
        : 500;
      return sendApiError(res, status, result.code, result.message,
        result.logs ? { details: { logs: result.logs } } : undefined);
    } finally {
      res.off('close', abort);
    }
  });
}
