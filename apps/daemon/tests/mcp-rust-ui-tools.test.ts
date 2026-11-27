import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMcpDaemonTarget, handleMcpToolCall, localMcpToolDefinitions } from '../src/mcp.js';
import { _resetMcpWorkspaceContextCacheForTests } from '../src/mcp-workspace-context.js';

const PROJECT = { id: 'rust/demo', name: 'Rust Demo' };
const PROJECT_PATH = '/api/projects/rust%2Fdemo';
const WORKSPACE_LIST = '/api/workspaces/rust-workspace/projects';
const DIRECTORY = {
  items: [{
    workspaceId: 'rust-workspace',
    workspaceMemberId: 'member',
    workspaceType: 'personal',
    memberStatus: 'active',
    lifecycleState: 'active',
  }],
  activeWorkspaceId: 'rust-workspace',
};

const SNAPSHOT = { name: 'window.png', framework: 'iced', sizeBytes: 123 };
const CASES = [
  {
    name: 'dev_preview_status', path: `${PROJECT_PATH}/dev-preview/status`,
    result: { active: false, detectedTemplate: 'dx', session: null },
  },
  {
    name: 'dev_preview_start', path: `${PROJECT_PATH}/dev-preview/start`,
    body: { template: 'trunk', idleTimeoutMs: 45_000 },
    result: { session: { status: 'starting', template: 'trunk' } },
  },
  {
    name: 'dev_preview_stop', path: `${PROJECT_PATH}/dev-preview/stop`,
    body: {}, result: { ok: true },
  },
  {
    name: 'dioxus_sandbox_status', path: '/api/dioxus-sandbox/status',
    result: { building: false, toolchains: { dx: true, cargo: true } },
  },
  {
    name: 'dioxus_sandbox_build', path: `${PROJECT_PATH}/dioxus-sandbox/build`,
    body: { entry: 'src/component.rs', sourceRs: 'fn app() {}', css: '', release: false },
    result: { ok: true, bundleId: 'bundle', previewUrl: `${PROJECT_PATH}/dioxus-sandbox/preview/bundle/index.html` },
  },
  {
    name: 'rust_previews_detect', path: `${PROJECT_PATH}/rust-previews/detect`,
    result: { mode: 'native-snapshot', framework: 'iced', bins: [], examples: ['window'], snapshots: [] },
  },
  {
    name: 'rust_previews_snapshots', path: `${PROJECT_PATH}/rust-previews/snapshots`,
    result: { snapshots: [SNAPSHOT] },
  },
  {
    name: 'rust_previews_capture', path: `${PROJECT_PATH}/rust-previews/snapshots/capture`,
    body: { mode: 'example', target: 'window', outputName: 'window.png', label: 'Main window', allowNativeSnapshot: true },
    required: ['mode', 'target', 'outputName'],
    result: { ok: true, snapshot: SNAPSHOT, durationMs: 50, logs: '' },
  },
  {
    name: 'import_rust_ui_design_system', path: '/api/design-systems/import/rust-ui',
    body: { reference: 'rust-ui:button', name: 'Rust Buttons', importMode: 'hybrid', craftApplies: ['interaction'] },
    required: ['reference'],
    result: { designSystem: { id: 'user:rust-buttons', name: 'Rust Buttons' } },
  },
];

interface RequestRecord {
  method: string | undefined;
  path: string | undefined;
  headers: Record<string, unknown>;
  body: unknown;
}

async function withMockDaemon(
  path: string,
  status: number,
  payload: unknown,
  run: (baseUrl: string, requests: RequestRecord[]) => Promise<void>,
) {
  const requests: RequestRecord[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({ method: req.method, path: req.url, headers: req.headers,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined });
    const routes = new Map([
      ['/api/workspace/directory', { status: 200, body: DIRECTORY }],
      [WORKSPACE_LIST, { status: 200, body: { projects: [PROJECT] } }],
      [path, { status, body: payload }],
    ]);
    const response = routes.get(req.url ?? '') ?? { status: 404, body: { unexpected: req.url } };
    res.writeHead(response.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(response.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP mock daemon');
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(_resetMcpWorkspaceContextCacheForTests);

describe('Rust UI MCP tools', () => {
  it.each(CASES)('lists the schema and annotations for $name', ({ name, path, body, required }) => {
    const projectScoped = path.startsWith(PROJECT_PATH);
    const tools = localMcpToolDefinitions().filter((tool) => tool.name === name);
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual([
      ...(projectScoped ? ['project'] : []), ...Object.keys(body ?? {}),
    ].sort());
    expect(tool.inputSchema.required ?? []).toEqual([...(projectScoped ? ['project'] : []), ...(required ?? [])]);
    expect(tool.annotations).toMatchObject({ readOnlyHint: !body, idempotentHint: !body });
  });

  it.each(CASES)('proxies $name with the expected request and returns daemon data', async ({ name, path, body, result }) => {
    await withMockDaemon(path, name === 'import_rust_ui_design_system' ? 201 : 200, result, async (baseUrl, requests) => {
      const projectScoped = path.startsWith(PROJECT_PATH);
      const project = projectScoped ? { project: 'Rust' } : {};
      const response = await handleMcpToolCall(baseUrl, name, { ...project, ...body });
      expect(response.isError).not.toBe(true);
      expect(response.structuredContent).toEqual({ ...result, ...(projectScoped ? { resolvedProject: PROJECT } : {}) });
      expect(response.content).toEqual([{ type: 'text', text: expect.any(String) }]);
      expect(response.content[0]!.text.length).toBeGreaterThan(0);
      expect(requests.map((request) => request.path)).toEqual([
        ...(name === 'dioxus_sandbox_status' ? [] : ['/api/workspace/directory']),
        ...(projectScoped ? [WORKSPACE_LIST] : []),
        path,
      ]);
      const request = requests.at(-1)!;
      expect(request.method).toBe(body ? 'POST' : 'GET');
      expect(request.body).toEqual(body);
      for (const scoped of [requests.find((entry) => entry.path === WORKSPACE_LIST), request]) {
        if (scoped && name !== 'dioxus_sandbox_status') {
          expect(scoped.headers).toMatchObject({ 'x-od-workspace-id': 'rust-workspace', 'x-od-workspace-member-id': 'member' });
        }
      }
    });
  });

  it.each(CASES)('formats the $name daemon failure as an MCP error', async ({ name, path, body }) => {
    const build = name === 'dioxus_sandbox_build';
    const capture = name === 'rust_previews_capture';
    const status = build ? 422 : capture ? 403 : 404;
    const code = build ? 'UNSAFE_SOURCE' : capture ? 'SNAPSHOT_DISABLED' : 'NOT_FOUND';
    const message = 'Not available for this request';
    const payload = build ? { ok: false, code, message, diagnostics: [], logs: '' } : { error: { code, message } };
    await withMockDaemon(path, status, payload, async (baseUrl) => {
      const project = path.startsWith(PROJECT_PATH) ? { project: PROJECT.id } : {};
      expect(await handleMcpToolCall(baseUrl, name, { ...project, ...body })).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: `daemon ${status} on ${baseUrl}${path}: ${code}: ${message}` }],
      });
    });
  });

  it.each([
    ['dev_preview_status', {}, 'project is required'],
    ['dev_preview_start', { project: 'Rust', template: 'custom' }, 'template is not an allowed value'],
    ['dev_preview_stop', { project: 'Rust', command: 'custom' }, 'command is unsupported'],
    ['dioxus_sandbox_status', { project: 'Rust' }, 'project is unsupported'],
    ['dioxus_sandbox_build', { project: 'Rust', release: 'true' }, 'release must be a boolean'],
    ['dioxus_sandbox_build', { project: 'Rust' }, 'entry or sourceRs is required'],
    ['rust_previews_detect', { project: 42 }, 'project must be a string'],
    ['rust_previews_snapshots', {}, 'project is required'],
    ['rust_previews_capture', { project: 'Rust', mode: 'test', target: 'window' }, 'outputName is required'],
    ['import_rust_ui_design_system', { reference: 'rust-ui:button', craftApplies: [42] }, 'craftApplies[0] must be a string'],
  ] as const)('rejects invalid %s arguments before calling HTTP (%j)', async (name, args, message) => {
    await withMockDaemon('/unexpected', 200, {}, async (baseUrl, requests) => {
      expect(await handleMcpToolCall(baseUrl, name, { ...args })).toMatchObject({
        isError: true, content: [{ type: 'text', text: expect.stringContaining(message) }],
      });
      expect(requests).toEqual([]);
    });
  });

  it('does not call the tool route when the project cannot be resolved', async () => {
    await withMockDaemon(`${PROJECT_PATH}/dev-preview/start`, 200, {}, async (baseUrl, requests) => {
      expect(await handleMcpToolCall(baseUrl, 'dev_preview_start', { project: 'missing' })).toMatchObject({
        isError: true, content: [{ text: 'no project matches "missing"' }],
      });
      expect(requests.map((request) => request.path)).toEqual(['/api/workspace/directory', WORKSPACE_LIST]);
    });
  });

  describe('dioxus_sandbox_latest', () => {
    const latestPath = `${PROJECT_PATH}/dioxus-sandbox/latest`;
    const bundle = { available: true, bundleId: 'bundle-1', entry: 'src/a.rs', previewUrl: `${PROJECT_PATH}/dioxus-sandbox/preview/bundle-1/index.html` };

    it('advertises a read-only project tool with an optional entry', () => {
      const tool = localMcpToolDefinitions().find((entry) => entry.name === 'dioxus_sandbox_latest');
      expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required: ['project'] });
      expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(['entry', 'project']);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    });

    it.each([
      [{}, latestPath, { available: false }],
      [{ entry: 'src/a.rs' }, `${latestPath}?entry=src%2Fa.rs`, bundle],
    ] as const)('GETs the latest bundle with %j as query parameters', async (args, path, result) => {
      await withMockDaemon(path, 200, result, async (baseUrl, requests) => {
        const response = await handleMcpToolCall(baseUrl, 'dioxus_sandbox_latest', { project: 'Rust', ...args });
        expect(response.isError).not.toBe(true);
        expect(response.structuredContent).toEqual({ ...result, resolvedProject: PROJECT });
        const request = requests.at(-1)!;
        expect(request).toMatchObject({ method: 'GET', path, body: undefined });
        expect(request.headers).toMatchObject({ 'x-od-workspace-id': 'rust-workspace', 'x-od-workspace-member-id': 'member' });
      });
    });

    it('rejects a non-string entry before calling HTTP', async () => {
      await withMockDaemon('/unexpected', 200, {}, async (baseUrl, requests) => {
        expect(await handleMcpToolCall(baseUrl, 'dioxus_sandbox_latest', { project: 'Rust', entry: 42 })).toMatchObject({
          isError: true, content: [{ type: 'text', text: expect.stringContaining('entry must be a string') }],
        });
        expect(requests).toEqual([]);
      });
    });

    it('formats an invalid entry daemon failure as an MCP error', async () => {
      const path = `${latestPath}?entry=..%2Fx.rs`;
      await withMockDaemon(path, 400, { error: { code: 'BAD_REQUEST', message: 'entry must be a relative .rs path' } }, async (baseUrl) => {
        expect(await handleMcpToolCall(baseUrl, 'dioxus_sandbox_latest', { project: 'Rust', entry: '../x.rs' })).toMatchObject({
          isError: true,
          content: [{ type: 'text', text: `daemon 400 on ${baseUrl}${path}: BAD_REQUEST: entry must be a relative .rs path` }],
        });
      });
    });

    it('retries after daemon recovery because it is read-only', async () => {
      const lost = { isError: true, content: [{ type: 'text' as const, text: 'cannot reach the OpenDesign daemon' }] };
      const recovered = { content: [{ type: 'text' as const, text: 'recovered' }] };
      const handler = vi.fn().mockResolvedValueOnce(lost).mockResolvedValueOnce(recovered);
      const daemon = createMcpDaemonTarget({
        daemonUrl: 'http://127.0.0.1:9999',
        resolveDaemonUrl: vi.fn().mockResolvedValueOnce('http://127.0.0.1:9999').mockResolvedValueOnce('http://127.0.0.1:9998'),
      });
      expect(await daemon.call('dioxus_sandbox_latest', { project: 'Rust' }, handler)).toEqual(recovered);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(handler).toHaveBeenLastCalledWith('http://127.0.0.1:9998');
    });
  });

  it.each(CASES)('retries $name after daemon recovery only if it is read-only', async ({ name, body }) => {
    const lost = { isError: true, content: [{ type: 'text' as const, text: 'cannot reach the OpenDesign daemon' }] };
    const recovered = { content: [{ type: 'text' as const, text: 'recovered' }] };
    const handler = vi.fn().mockResolvedValueOnce(lost).mockResolvedValueOnce(recovered);
    const daemon = createMcpDaemonTarget({
      daemonUrl: 'http://127.0.0.1:9999',
      resolveDaemonUrl: vi.fn().mockResolvedValueOnce('http://127.0.0.1:9999').mockResolvedValueOnce('http://127.0.0.1:9998'),
    });
    const result = await daemon.call(name, {}, handler);
    expect(handler).toHaveBeenCalledTimes(body ? 1 : 2);
    if (!body) {
      expect(handler).toHaveBeenLastCalledWith('http://127.0.0.1:9998');
      expect(result).toEqual(recovered);
    } else {
      expect(result.isError).toBe(true);
    }
  });
});
