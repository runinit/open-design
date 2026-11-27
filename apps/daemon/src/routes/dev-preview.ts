import { ServerResponse, STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Express, Request, Response } from 'express';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import {
  isDevPreviewTemplate, proxyHttpRequest, proxyWebSocketUpgrade, setDevPreviewIsolationHeaders, type DevPreviewProxyService,
} from '../dev-preview-proxy.js';
import { sendApiError } from '../http/api-errors.js';
import { projectPoweredPreviewOriginDecision } from '../http/powered-preview-origin.js';

const ROOT = '/api/projects/:id/dev-preview';
const APP = /^\/api\/projects\/([^/]+)\/dev-preview\/app(\/.*)?$/u;
const PRIVATE_QUERY_PARAMS = new Set(['workspaceId', 'workspaceMemberId', 'odPreviewBridge', 'odMotionPreview']);
const NAVIGATION_READ = { mode: 'read', allowNavigationQuery: true } as const;

export interface DevPreviewUpgradeHandlerDeps {
  devPreviewProxy: DevPreviewProxyService;
  /** Return null for a missing project; use the daemon's canonical project-directory resolver. */
  getProjectDir: (projectId: string) => string | null;
  getDaemonPort: () => number | null | undefined;
  authorizeProjectRequest: AuthorizeProjectRequest;
  /** Upgrades bypass Express, including the daemon-wide API token middleware. */
  hasDaemonApiAccess?: (req: IncomingMessage) => boolean;
}

export interface RegisterDevPreviewRoutesDeps extends DevPreviewUpgradeHandlerDeps {
  applyPreviewBridge?: (html: string, mime: string, req: Request) => string | Buffer;
}

function parseAppRequest(target: string) {
  const queryStart = target.indexOf('?');
  const path = queryStart === -1 ? target : target.slice(0, queryStart);
  const query = queryStart === -1 ? '' : target.slice(queryStart + 1);
  const match = APP.exec(path);
  if (!match) return null;
  try {
    const projectId = decodeURIComponent(match[1]!);
    const upstreamQuery = query.split('&').filter((part) => {
      const key = new URLSearchParams(part).keys().next().value;
      return key === undefined || !PRIVATE_QUERY_PARAMS.has(key);
    }).join('&');
    return {
      path, query, projectId, needsSlash: match[2] === undefined,
      upstreamPath: (match[2] ?? '/') + (upstreamQuery ? '?' + upstreamQuery : ''),
    };
  } catch {
    return null;
  }
}

function previewDecision(req: IncomingMessage, path: string, deps: DevPreviewUpgradeHandlerDeps) {
  return projectPoweredPreviewOriginDecision({ method: req.method ?? '', path, headers: req.headers }, deps.getDaemonPort());
}

export function registerDevPreviewRoutes(app: Express, deps: RegisterDevPreviewRoutesDeps): void {
  const { devPreviewProxy, getProjectDir, authorizeProjectRequest, applyPreviewBridge } = deps;

  app.get<{ id: string }>(ROOT + '/status', async (req, res) => {
    if (previewDecision(req, req.path, deps) === 'reject') return rejectPreviewOrigin(res);
    const projectId = req.params.id;
    const projectDir = getProjectDir(projectId);
    if (projectDir === null) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    if (!await authorizeProjectRequest(req, res, projectId, { mode: 'read' })) return;
    res.setHeader('Cache-Control', 'no-store');
    res.json(await devPreviewProxy.status(projectId, projectDir));
  });

  app.post<{ id: string }>(ROOT + '/start', async (req, res) => {
    if (previewDecision(req, req.path, deps) === 'reject') return rejectPreviewOrigin(res);
    const projectId = req.params.id;
    if (!await authorizeProjectRequest(req, res, projectId, { mode: 'write', capability: 'writeFiles' })) return;
    // Re-read after the async gate: project deletion may have already queued its stop.
    const projectDir = getProjectDir(projectId);
    if (projectDir === null) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    const body: unknown = req.body === undefined ? {} : req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'template' && key !== 'idleTimeoutMs')) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'Expected template and/or idleTimeoutMs');
    }
    const { template, idleTimeoutMs } = body as { template?: unknown; idleTimeoutMs?: unknown };
    if (template !== undefined && !isDevPreviewTemplate(template)) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'template must be dx, trunk, or leptos');
    }
    if (idleTimeoutMs !== undefined && (typeof idleTimeoutMs !== 'number' || !Number.isFinite(idleTimeoutMs))) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'idleTimeoutMs must be a finite number');
    }
    try {
      const session = await devPreviewProxy.start({
        projectId, projectDir, ...(template === undefined ? {} : { template }),
        ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
      });
      res.json({ session });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof TypeError) return sendApiError(res, 400, 'BAD_REQUEST', message);
      return sendApiError(res, 500, 'INTERNAL_ERROR', message);
    }
  });

  app.post<{ id: string }>(ROOT + '/stop', async (req, res) => {
    if (previewDecision(req, req.path, deps) === 'reject') return rejectPreviewOrigin(res);
    const projectId = req.params.id;
    if (getProjectDir(projectId) === null) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    if (!await authorizeProjectRequest(req, res, projectId, { mode: 'write', capability: 'writeFiles' })) return;
    try {
      await devPreviewProxy.stop(projectId);
      res.json({ ok: true });
    } catch (error) {
      return sendApiError(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  });

  // Express maps HEAD to GET handlers. The reserved host still only accepts
  // GET; HEAD is available on the normal daemon host with no executable body.
  app.get(APP, async (req, res) => {
    const target = parseAppRequest(req.originalUrl);
    if (!target) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid dev preview path');
    const decision = previewDecision(req, target.path, deps);
    if (decision === 'reject' || (req.method === 'GET' && decision !== 'allow')) return rejectPreviewOrigin(res);
    setDevPreviewIsolationHeaders(res);
    if (getProjectDir(target.projectId) === null) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    if (!await authorizeProjectRequest(req, res, target.projectId, NAVIGATION_READ)) return;
    const session = devPreviewProxy.getRunningSession(target.projectId);
    if (!session) return sendApiError(res, 409, 'CONFLICT', 'dev preview is not running');
    if (req.method === 'GET' && target.needsSlash) {
      // A slash is needed for generated relative JS imports and other assets.
      res.redirect(307, session.proxyBasePath + (target.query ? '?' + target.query : ''));
      return;
    }
    proxyHttpRequest(session, target.upstreamPath, req, res, applyPreviewBridge
      ? { applyPreviewBridge: (html, mime) => applyPreviewBridge(html, mime, req) } : {});
  });
}

function rejectPreviewOrigin(res: Response) {
  return sendApiError(res, 403, 'FORBIDDEN', 'Dev preview origin cannot access this route');
}

function rejectUpgrade(socket: Duplex, status: number) {
  if (!socket.destroyed) socket.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status]
    + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

function upgradeReadRequest(req: IncomingMessage, query: string) {
  const params = new URLSearchParams(query);
  return {
    method: req.method, headers: req.headers, query: {
      workspaceId: params.getAll('workspaceId').length === 1 ? params.get('workspaceId') : undefined,
      workspaceMemberId: params.getAll('workspaceMemberId').length === 1 ? params.get('workspaceMemberId') : undefined,
    },
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    },
  };
}

export function createDevPreviewUpgradeHandler(deps: DevPreviewUpgradeHandlerDeps):
  (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const target = parseAppRequest(req.url ?? '');
    if (!target) return rejectUpgrade(socket, 404);
    if (deps.hasDaemonApiAccess && !deps.hasDaemonApiAccess(req)) return rejectUpgrade(socket, 403);
    socket.pause();
    void Promise.resolve().then(async () => {
      if (previewDecision(req, target.path, deps) !== 'allow') return rejectUpgrade(socket, 403);
      if (deps.getProjectDir(target.projectId) === null) return rejectUpgrade(socket, 404);
      // Upgrades bypass Express. Reuse the project read gate, but capture its
      // status on an unattached response so it cannot write onto this socket.
      const outgoing = new ServerResponse(req);
      const gateResponse = Object.assign(outgoing, {
        status(code: number) { outgoing.statusCode = code; return this; },
        json() { return this; },
      }) as unknown as Response;
      const readRequest = upgradeReadRequest(req, target.query);
      if (!await deps.authorizeProjectRequest(readRequest, gateResponse, target.projectId, NAVIGATION_READ)) {
        rejectUpgrade(socket, gateResponse.statusCode >= 400 ? gateResponse.statusCode : 403);
        return;
      }
      if (socket.destroyed || socket.writableEnded) return;
      const session = deps.devPreviewProxy.getRunningSession(target.projectId);
      if (!session) return rejectUpgrade(socket, 409);
      proxyWebSocketUpgrade(session, target.upstreamPath, req, socket, head);
    }).catch(() => rejectUpgrade(socket, 500));
  };
}
