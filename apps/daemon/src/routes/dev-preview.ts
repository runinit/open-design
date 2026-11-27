import { ServerResponse, STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { AuthorizeProjectRequest } from '../collab/project-request-authority.js';
import { requestWithWorkspaceNavigationScope, workspaceResourceContextFromRequest } from '../collab/workspace-resource-mutation.js';
import {
  isDevPreviewTemplate, proxyHttpRequest, proxyWebSocketUpgrade, setDevPreviewIsolationHeaders,
  type DevPreviewProxyService,
} from '../dev-preview-proxy.js';
import { sendApiError } from '../http/api-errors.js';
import { requireLocalDaemonRequest } from '../http/local-daemon-request.js';
import { projectPoweredPreviewHostname, projectPoweredPreviewOriginDecision } from '../http/powered-preview-origin.js';
import {
  hasExplicitWorkspaceHeaders, mintPreviewPathScope, parsePreviewPathScopeSegment, resolvePreviewPathScope,
  withPreviewPathScopeHeaders,
} from '../http/preview-path-scope.js';

const ROOT = '/api/projects/:id/dev-preview';
const APP = /^\/api\/projects\/([^/]+)\/dev-preview\/app(\/.*)?$/u;
const PRIVATE_QUERY_PARAMS = new Set(['workspaceId', 'workspaceMemberId', 'odPreviewBridge', 'odMotionPreview']);
const WORKSPACE_QUERY_PARAMS = new Set(['workspaceId', 'workspaceMemberId']);
const NAVIGATION_READ = { mode: 'read', allowNavigationQuery: true } as const;

/**
 * F5: proxied app requests must reach the dev server byte-for-byte, so the
 * daemon-wide JSON parser must not consume them. Wrap a body parser so it
 * skips `/api/projects/:id/dev-preview/app/...`.
 */
export function skipDevPreviewAppBodies(parser: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (APP.test(req.path)) return next();
    return parser(req, res, next);
  };
}

type AppTarget = NonNullable<ReturnType<typeof parseAppRequest>>;

/**
 * F3/F4: resolve the request the project read gate should see. Explicit
 * Workspace headers always win; a navigation query is next; otherwise a
 * `/s-<token>/` path scope presents its verified-at-mint identity. A scope
 * segment that is malformed, expired, or minted for another project or
 * session is refused outright rather than falling through to the gate.
 */
function scopedReadRequest<T extends { get(name: string): string | undefined; headers: IncomingMessage['headers'] }>(
  req: T, target: AppTarget, signal: AbortSignal | undefined,
): T | 'forbidden' {
  if (!target.scopeSegment || hasExplicitWorkspaceHeaders(req.headers)) return req;
  const scope = resolvePreviewPathScope('dev-preview', target.projectId,
    parsePreviewPathScopeSegment(target.scopeSegment));
  if (!scope || (signal && scope.signal !== signal)) return 'forbidden';
  const params = new URLSearchParams(target.query);
  if (params.has('workspaceId') || params.has('workspaceMemberId')) return req;
  return withPreviewPathScopeHeaders(req, scope);
}

function hasLivePathScope(target: AppTarget): boolean {
  return Boolean(target.scopeSegment && resolvePreviewPathScope('dev-preview', target.projectId,
    parsePreviewPathScopeSegment(target.scopeSegment)));
}

/** Drop only the identity parameters, keeping every other part byte-for-byte. */
function publicQuery(query: string): string {
  const rest = query.split('&').filter((part) => {
    const key = part ? new URLSearchParams(part).keys().next().value : undefined;
    return key !== undefined && !WORKSPACE_QUERY_PARAMS.has(key);
  }).join('&');
  return rest ? '?' + rest : '';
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
    // Optional leading `/s-<token>` path scope (F3), stripped before upstream.
    let local = match[2];
    let scopeSegment: string | undefined;
    const first = local?.split('/')[1];
    if (first?.startsWith('s-')) {
      scopeSegment = first;
      local = local!.slice(first.length + 1) || undefined;
    }
    return {
      path, query, projectId, scopeSegment, needsSlash: local === undefined, local: local ?? '/',
      upstreamPath: (local ?? '/') + (upstreamQuery ? '?' + upstreamQuery : ''),
    };
  } catch {
    return null;
  }
}

function previewDecision(req: IncomingMessage, path: string, deps: DevPreviewUpgradeHandlerDeps) {
  return projectPoweredPreviewOriginDecision({ method: req.method ?? '', path, headers: req.headers }, deps.getDaemonPort());
}

function refererScope(req: IncomingMessage, target: AppTarget, port: number | null | undefined, signal: AbortSignal | undefined) {
  if (!port || !signal || signal.aborted || target.scopeSegment || hasExplicitWorkspaceHeaders(req.headers)) return null;
  const params = new URLSearchParams(target.query);
  if ([...WORKSPACE_QUERY_PARAMS].some((key) => params.has(key))) return null;
  const referer = req.headers.referer;
  if (typeof referer !== 'string') return null;
  const url = URL.parse(referer);
  const expectedOrigin = new URL(`http://${projectPoweredPreviewHostname(target.projectId)}:${port}`).origin;
  if (!url || url.origin !== expectedOrigin || url.username || url.password) return null;
  const source = parseAppRequest(url.pathname);
  if (!source || source.projectId !== target.projectId || source.needsSlash || !source.scopeSegment) return null;
  const scope = resolvePreviewPathScope('dev-preview', target.projectId, parsePreviewPathScopeSegment(source.scopeSegment));
  return scope?.signal === signal ? { scope, segment: source.scopeSegment } : null;
}

/** For the optional daemon-wide API-token gate. The route still checks project authority. */
export function hasDevPreviewRefererScope(
  req: IncomingMessage & { originalUrl?: string },
  deps: Pick<DevPreviewUpgradeHandlerDeps, 'getDaemonPort' | 'devPreviewProxy'>,
): boolean {
  const target = parseAppRequest(req.originalUrl ?? req.url ?? '');
  const port = deps.getDaemonPort();
  if (!target || projectPoweredPreviewOriginDecision({ method: req.method ?? '', path: target.path, headers: req.headers }, port) !== 'allow') {
    return false;
  }
  return refererScope(req, target, port, deps.devPreviewProxy.getRunningSession(target.projectId)?.signal) !== null;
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
    if (target.scopeSegment && decision !== 'allow') return rejectPreviewOrigin(res);
    // Wasm runtimes may request an app asset without the scope prefix. Only
    // recover identity from a scoped document on this exact powered origin.
    const inherited = decision === 'allow' ? refererScope(req, target, deps.getDaemonPort(), session?.signal) : null;
    const scopedReq = inherited ? withPreviewPathScopeHeaders(req, inherited.scope) : scopedReadRequest(req, target, session?.signal);
    if (scopedReq === 'forbidden') return sendApiError(res, 403, 'FORBIDDEN', 'Dev preview scope is invalid or expired');
    if (!await authorizeProjectRequest(scopedReq, res, target.projectId, NAVIGATION_READ)) return;
    if (!session || session.signal.aborted) return sendApiError(res, 409, 'CONFLICT', 'dev preview is not running');
    const scopeSegment = target.scopeSegment ?? inherited?.segment;
    const publicBasePath = session.proxyBasePath + (scopeSegment ? scopeSegment + '/' : '');
    if (req.method === 'GET' && decision === 'allow' && !scopeSegment && !hasExplicitWorkspaceHeaders(req.headers)) {
      // The authorized navigation that carried the workspace identity mints a
      // session-bound path scope and moves the document under it; relative
      // and rebased sub-resources (HTTP and WebSocket) then inherit it.
      const scoped = requestWithWorkspaceNavigationScope(req);
      const context = scoped === 'conflict' ? null : workspaceResourceContextFromRequest(scoped);
      if (context && context !== 'missing') {
        const segment = mintPreviewPathScope({
          kind: 'dev-preview', projectId: target.projectId, signal: session.signal,
          workspaceId: context.workspaceId, workspaceMemberId: context.workspaceMemberId,
        });
        res.redirect(307, session.proxyBasePath + segment + target.local + publicQuery(target.query));
        return;
      }
    }
    if (req.method === 'GET' && target.needsSlash) {
      // A slash is needed for generated relative JS imports and other assets.
      res.redirect(307, publicBasePath + (target.query ? '?' + target.query : ''));
      return;
    }
    if (req.method === 'POST' && req.readableEnded) {
      // A body parser consumed the stream; re-encoding it would not be byte-exact.
      return sendApiError(res, 500, 'INTERNAL_ERROR', 'dev preview request body was consumed before proxying');
    }
    proxyHttpRequest(session, target.upstreamPath, req, res, {
      publicBasePath,
      ...(applyPreviewBridge ? { applyPreviewBridge: (html, mime) => applyPreviewBridge(html, mime, req) } : {}),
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

/**
 * Returns whether this handler claimed the upgrade (F6). Unclaimed sockets are
 * left untouched so the caller can route them elsewhere or reject them.
 */
export function createDevPreviewUpgradeHandler(deps: DevPreviewUpgradeHandlerDeps):
  (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean {
  return (req, socket, head) => {
    const target = parseAppRequest(req.url ?? '');
    if (!target) {
      // A malformed escape on an otherwise owned path is still our request.
      if (APP.test((req.url ?? '').split('?')[0]!)) {
        socket.on('error', () => socket.destroy());
        rejectUpgrade(socket, 400);
        return true;
      }
      return false;
    }
    socket.on('error', () => socket.destroy());
    // A live path scope stands in for daemon API credentials, exactly as it
    // does for the HTTP sub-resources of the same preview document.
    if (deps.hasDaemonApiAccess && !deps.hasDaemonApiAccess(req) && !hasLivePathScope(target)) {
      rejectUpgrade(socket, 403);
      return true;
    }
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
      const readRequest = scopedReadRequest(upgradeReadRequest(req, target.query), target, session?.signal);
      if (readRequest === 'forbidden') return rejectUpgrade(socket, 403);
      if (!await deps.authorizeProjectRequest(readRequest, gateResponse, target.projectId, NAVIGATION_READ)) {
        rejectUpgrade(socket, gateResponse.statusCode >= 400 ? gateResponse.statusCode : 403);
        return;
      }
      if (socket.destroyed || socket.writableEnded) return;
      if (!session || session.signal.aborted) return rejectUpgrade(socket, 409);
      proxyWebSocketUpgrade(session, target.upstreamPath, req, socket, head);
    }).catch(() => rejectUpgrade(socket, 500));
    return true;
  };
}

/** F6: answer any upgrade no handler claimed, instead of leaving the socket open. */
export function rejectUnclaimedUpgrade(socket: Duplex): void {
  socket.on('error', () => socket.destroy());
  rejectUpgrade(socket, 404);
}
