import { randomBytes } from 'node:crypto';
import { ServerResponse, STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import { requestWithWorkspaceNavigationScope, workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import {
  isDevPreviewTemplate, proxyHttpRequest, proxyWebSocketUpgrade, setDevPreviewIsolationHeaders,
  type DevPreviewProxyService, type DevPreviewProxyTarget,
} from '../dev-preview-proxy.js';
import { sendApiError } from '../http/api-errors.js';
import { requireLocalDaemonRequest } from '../http/local-daemon-request.js';
import { projectPoweredPreviewOriginDecision } from '../http/powered-preview-origin.js';

const ROOT = '/api/projects/:id/dev-preview';
const APP = /^\/api\/projects\/([^/]+)\/dev-preview\/app(\/.*)?$/u;
const PRIVATE_QUERY_PARAMS = new Set(['workspaceId', 'workspaceMemberId', 'odPreviewBridge', 'odMotionPreview']);
const NAVIGATION_READ = { mode: 'read', allowNavigationQuery: true } as const;
const SCOPE_COOKIE = 'odDevPreviewScope';
const SCOPE_TTL_SECONDS = 300;
const MAX_SESSION_SCOPES = 64;
type Scope = { workspaceId: string; workspaceMemberId: string; expiresAt: number };
// The same signal identifies this exact running session in both HTTP and WS.
const sessionScopes = new WeakMap<AbortSignal, Map<string, Scope>>();
const WORKSPACE_ID = 'x-od-workspace-id';
const MEMBER_ID = 'x-od-workspace-member-id';

function withPreviewScope<T extends { get(name: string): string | undefined; headers: IncomingMessage['headers'] }>(
  req: T, query: string, session: DevPreviewProxyTarget | null,
): T {
  if (!session || req.headers[WORKSPACE_ID] !== undefined || req.headers[MEMBER_ID] !== undefined) return req;
  const params = new URLSearchParams(query);
  if (params.has('workspaceId') || params.has('workspaceMemberId')) return req;
  const cookies = (req.headers.cookie ?? '').split(';').map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(SCOPE_COOKIE + '='));
  if (cookies.length !== 1) return req;
  const scope = sessionScopes.get(session.signal)?.get(cookies[0]!.slice(SCOPE_COOKIE.length + 1));
  if (!scope || scope.expiresAt <= Date.now()) return req;
  // Recheck the normal project read gate (revocation, deletion, etc.), using
  // only the workspace pair authorized when this session minted the cookie.
  return Object.assign(Object.create(req) as T, {
    get(name: string) {
      if (name.toLowerCase() === WORKSPACE_ID) return scope.workspaceId;
      if (name.toLowerCase() === MEMBER_ID) return scope.workspaceMemberId;
      return req.get(name);
    },
  });
}

function setPreviewScopeCookie(req: Request, res: Response, session: DevPreviewProxyTarget) {
  const scoped = requestWithWorkspaceNavigationScope(req);
  const context = scoped === 'conflict' ? null : workspaceResourceContextFromRequest(scoped);
  if (!context || context === 'missing' || session.signal.aborted) return;
  let scopes = sessionScopes.get(session.signal);
  if (!scopes) sessionScopes.set(session.signal, scopes = new Map());
  const now = Date.now();
  for (const [token, scope] of scopes) if (scope.expiresAt <= now) scopes.delete(token);
  while (scopes.size >= MAX_SESSION_SCOPES) scopes.delete(scopes.keys().next().value!);
  const token = randomBytes(32).toString('base64url');
  scopes.set(token, { workspaceId: context.workspaceId, workspaceMemberId: context.workspaceMemberId,
    expiresAt: now + SCOPE_TTL_SECONDS * 1000 });
  res.append('Set-Cookie', SCOPE_COOKIE + '=' + token + '; HttpOnly; SameSite=Lax; Max-Age=' + SCOPE_TTL_SECONDS
    + '; Path=' + session.proxyBasePath);
}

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

  // Starting or stopping Cargo executes or controls the daemon user's local
  // toolchain. A remote workspace write grant alone does not permit that.
  app.post<{ id: string }>(ROOT + '/start', requireLocalDaemonRequest, async (req, res) => {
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

  app.post<{ id: string }>(ROOT + '/stop', requireLocalDaemonRequest, async (req, res) => {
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

  // Express maps HEAD to GET handlers. HEAD is available only on the normal
  // daemon host, with no executable body or preview scope cookie.
  const proxyApp: RequestHandler = async (req, res) => {
    const target = parseAppRequest(req.originalUrl);
    if (!target) return sendApiError(res, 400, 'BAD_REQUEST', 'invalid dev preview path');
    const decision = previewDecision(req, target.path, deps);
    if (decision === 'reject' || (req.method !== 'HEAD' && decision !== 'allow')) return rejectPreviewOrigin(res);
    setDevPreviewIsolationHeaders(res);
    if (getProjectDir(target.projectId) === null) return sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'project not found');
    const session = devPreviewProxy.getRunningSession(target.projectId);
    const scopedReq = withPreviewScope(req, target.query, decision === 'allow' ? session : null);
    if (!await authorizeProjectRequest(scopedReq, res, target.projectId, NAVIGATION_READ)) return;
    if (!session || session.signal.aborted) return sendApiError(res, 409, 'CONFLICT', 'dev preview is not running');
    if (req.method === 'GET' && target.needsSlash) {
      // A slash is needed for generated relative JS imports and other assets.
      res.redirect(307, session.proxyBasePath + (target.query ? '?' + target.query : ''));
      return;
    }
    // Existing daemon call sites install express.json before this route.
    // Re-encode only a parsed JSON body; form/binary bodies stream as-is.
    const parsedBody = req.method === 'POST' && req.readableEnded && req.body !== undefined
      ? Buffer.from(JSON.stringify(req.body)) : undefined;
    proxyHttpRequest(session, target.upstreamPath, req, res, {
      ...(parsedBody ? { parsedBody } : {}),
      ...(applyPreviewBridge ? { applyPreviewBridge: (html, mime) => applyPreviewBridge(html, mime, req) } : {}),
      ...(req.method === 'GET' && decision === 'allow'
        ? { onHtmlResponse: () => setPreviewScopeCookie(req, res, session) } : {}),
    });
  };
  app.get(APP, proxyApp);
  app.post(APP, proxyApp);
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
    const target = parseAppRequest(req.url ?? '');
    if (!target) {
      // A malformed escape on an otherwise owned path is still our request.
      if (APP.test((req.url ?? '').split('?')[0]!)) {
        socket.on('error', () => socket.destroy());
        rejectUpgrade(socket, 400);
      }
      return;
    }
    socket.on('error', () => socket.destroy());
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
      const session = deps.devPreviewProxy.getRunningSession(target.projectId);
      const readRequest = withPreviewScope(upgradeReadRequest(req, target.query), target.query, session);
      if (!await deps.authorizeProjectRequest(readRequest, gateResponse, target.projectId, NAVIGATION_READ)) {
        rejectUpgrade(socket, gateResponse.statusCode >= 400 ? gateResponse.statusCode : 403);
        return;
      }
      if (socket.destroyed || socket.writableEnded) return;
      if (!session || session.signal.aborted) return rejectUpgrade(socket, 409);
      proxyWebSocketUpgrade(session, target.upstreamPath, req, socket, head);
    }).catch(() => rejectUpgrade(socket, 500));
  };
}
