// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DevPreviewStatusResponse, RustPreviewCapabilities, RustPreviewSnapshotEntry } from '@open-design/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesignSystemsSection } from '../src/components/DesignSystemsSection';
import { FileViewer } from '../src/components/FileViewer';
import { FileWorkspace } from '../src/components/FileWorkspace';
import { RustPreviewPanel } from '../src/components/workspace/RustPreviewPanel';
import { I18nProvider } from '../src/i18n';
import { __resetDioxusPreviewCache } from '../src/runtime/dioxus-preview';
import { __resetPreviewIsolationCache } from '../src/runtime/powered-preview';
import type { AppConfig, ProjectFile } from '../src/types';

vi.mock('../src/components/workspace/TerminalViewer', () => ({
  TerminalViewer: ({ terminalId }: { terminalId: string }) => <div>Attached to {terminalId}</div>,
}));

const projectId = 'rust-demo';
const root = `/api/projects/${projectId}`;
const isolation = { supported: true, projectOrigins: true, baseOrigin: 'http://127.0.0.1:17456' };
const previewUrl = `${root}/dioxus-sandbox/preview/bundle-1/index.html`;
const stopped: DevPreviewStatusResponse = { active: false, detectedTemplate: null, session: null };
const noTargets = { bins: [], examples: [], snapshots: [] };
const json = (value: unknown, status = 200) => Response.json(value, { status });

function mockFetch(handler: (path: string, init?: RequestInit) => Response) {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => handler(path, init));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('crypto', webcrypto);
  return fetch;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetDioxusPreviewCache();
  __resetPreviewIsolationCache();
});

function panel(onOpenTerminalTab = vi.fn()) {
  return <RustPreviewPanel projectId={projectId} onClose={vi.fn()} onOpenTerminalTab={onOpenTerminalTab} />;
}

describe('Rust Preview panel', () => {
  it('starts the detected dev server, polls until ready, loads a powered iframe, and stops', async () => {
    vi.useFakeTimers();
    let status: DevPreviewStatusResponse = { ...stopped, detectedTemplate: 'trunk' };
    const room = `${root}/dev-preview`;
    const fetch = mockFetch((path) => {
      switch (path) {
        case `${root}/rust-previews/detect`:
          return json({ mode: 'wasm-dev-server', framework: null, ...noTargets } satisfies RustPreviewCapabilities);
        case `${room}/status`: return json(status);
        case `${room}/start`:
          status = { active: true, detectedTemplate: 'trunk', session: {
            projectId, template: 'trunk', status: 'starting', proxyBasePath: `${room}/app/`,
            startedAt: 1, lastActivityAt: 1, idleTimeoutMs: 200, exitCode: null, recentLogs: ['Compiling app'],
          } };
          return json({ session: status.session });
        case `${room}/stop`:
          status = { ...stopped, detectedTemplate: 'trunk' };
          return json({ ok: true });
        case '/api/preview/isolation': return json(isolation);
        default: throw new Error(`Unexpected request: ${path}`);
      }
    });
    await act(async () => { render(panel()); });
    expect(screen.getByText('trunk')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start Preview' })); });
    expect(fetch).toHaveBeenCalledWith(`${room}/start`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ template: 'trunk' }),
    }));
    expect(screen.getByText('Starting')).toBeTruthy();
    expect(screen.queryByTitle('Live Dev Preview')).toBeNull();
    status = { ...status, session: { ...status.session!, status: 'running', recentLogs: ['Listening'] } };
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(screen.getByText('Starting')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText('Running')).toBeTruthy();
    // The real Web Crypto digest is asynchronous independently of the fake clock.
    vi.useRealTimers();
    const frame = await screen.findByTitle('Live Dev Preview');
    expect(frame.getAttribute('src')).toMatch(/^http:\/\/od-[a-f0-9]{32}\.localhost:17456\/api\/projects\/rust-demo\/dev-preview\/app\/$/);
    expect(frame.getAttribute('sandbox')).toContain('allow-same-origin');
    expect(frame.getAttribute('allow')).toContain('cross-origin-isolated');
    expect(screen.getByText('Listening')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop Preview' }));
    await screen.findByText('Stopped');
    expect(fetch).toHaveBeenCalledWith(`${room}/stop`, expect.objectContaining({ method: 'POST' }));
    expect(screen.queryByTitle('Live Dev Preview')).toBeNull();
  });

  it.each([['', {}], ['bin:dashboard', { bin: 'dashboard' }], ['example:layout', { example: 'layout' }]])(
    'launches the selected Ratatui target %j in a new terminal', async (target, selected) => {
      const fetch = mockFetch((path) => {
        if (path === `${root}/rust-previews/detect`) {
          return json({ ...noTargets, mode: 'ratatui-pty', framework: 'ratatui', bins: ['dashboard'], examples: ['layout'] });
        }
        if (path === `${root}/dev-preview/status`) return json(stopped);
        if (path === `${root}/terminals`) return json({ terminal: { id: 'term-7' } });
        throw new Error(`Unexpected request: ${path}`);
      });
      const onTerminal = vi.fn();
      render(panel(onTerminal));
      fireEvent.change(await screen.findByRole('combobox', { name: 'Target' }), { target: { value: target } });
      fireEvent.click(screen.getByRole('button', { name: 'Launch Ratatui in Terminal' }));
      await waitFor(() => expect(onTerminal).toHaveBeenCalledWith('term-7'));
      expect(fetch).toHaveBeenCalledWith(`${root}/terminals`, expect.objectContaining({
        method: 'POST', body: JSON.stringify({ preset: { kind: 'ratatui-preview', ...selected } }),
      }));
    },
  );

  it('lists native snapshots, requires opt-in, and recovers from SNAPSHOT_DISABLED', async () => {
    const snapshots: RustPreviewSnapshotEntry[] = [{
      name: 'first.png', label: 'First Capture', framework: 'slint', capturedAt: '2026-01-01T00:00:00Z', sizeBytes: 24,
    }];
    let captureAllowed = false;
    const url = `${root}/rust-previews/snapshots`;
    const fetch = mockFetch((path) => {
      if (path === `${root}/rust-previews/detect`) return json({ ...noTargets, mode: 'native-snapshot', framework: 'slint' });
      if (path === `${root}/dev-preview/status`) return json(stopped);
      if (path === url) return json({ snapshots });
      if (path === `${url}/capture`) {
        if (!captureAllowed) return json({ error: { code: 'SNAPSHOT_DISABLED', message: 'No permission' } }, 403);
        const snapshot = { ...snapshots[0]!, name: 'second.png', label: 'Second Capture' };
        snapshots.push(snapshot);
        return json({ ok: true, snapshot });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    render(panel());
    const entry = await screen.findByRole('link', { name: 'First Capture' });
    expect(entry.getAttribute('href')).toBe(`${url}/first.png`);
    expect(entry.querySelector('img')?.getAttribute('src')).toContain(`${url}/first.png`);
    fireEvent.change(screen.getByRole('textbox', { name: 'Target' }), { target: { value: 'compose' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'PNG file name' }), { target: { value: 'second.png' } });
    const capture = screen.getByRole<HTMLButtonElement>('button', { name: 'Capture Snapshot' });
    expect(capture.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /trusted local Rust target/ }));
    fireEvent.click(capture);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent',
      'Snapshot capture is disabled on this daemon. Ask the daemon owner to enable it.');
    expect(fetch).toHaveBeenCalledWith(`${url}/capture`, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ mode: 'example', target: 'compose', outputName: 'second.png', allowNativeSnapshot: true }),
    }));
    captureAllowed = true;
    fireEvent.click(capture);
    await screen.findByRole('link', { name: 'Second Capture' });
    expect(capture.disabled).toBe(true);
  });
});

const artifact: ProjectFile = {
  name: 'Card.rs', kind: 'code', mime: 'text/plain', size: 25, mtime: 1,
  artifactManifest: {
    version: 1, kind: 'dioxus-component', renderer: 'dioxus-component', entry: 'Card.rs', title: 'Card', exports: ['rs'],
  },
};

it('only exposes Rust Preview for Rust projects and opens the returned TerminalViewer tab', async () => {
  const fetch = mockFetch((path) => {
    if (path === `${root}/rust-previews/detect`) return json({ ...noTargets, mode: 'ratatui-pty', framework: 'ratatui' });
    if (path === `${root}/dev-preview/status`) return json(stopped);
    if (path === `${root}/terminals`) return json({ terminal: { id: 'term-tab' } });
    return json({ folders: [] });
  });
  const onTabsStateChange = vi.fn();
  const workspace = (files: ProjectFile[]) => (
    <FileWorkspace projectId={projectId} projectKind="prototype" files={files} liveArtifacts={[]}
      isDeck={false} onRefreshFiles={vi.fn()} tabsState={{ tabs: [], active: null }}
      onTabsStateChange={onTabsStateChange}
    />
  );
  const view = render(workspace([]));
  expect(screen.queryByRole('button', { name: 'Rust Preview' })).toBeNull();
  view.rerender(workspace([{ name: 'subcrate/Cargo.toml', kind: 'code', mime: 'text/plain', size: 25, mtime: 1 }]));
  expect(fetch.mock.calls.some(([path]) => path.endsWith('/rust-previews/detect'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Rust Preview' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Launch Ratatui in Terminal' }));
  expect(await screen.findByText('Attached to term-tab')).toBeTruthy();
  expect(onTabsStateChange).toHaveBeenCalledWith(expect.objectContaining({
    active: 'terminal:term-tab', tabs: ['terminal:term-tab'],
  }));
});

describe('Dioxus FileViewer', () => {
  it('checks latest first and renders a powered cached bundle when a build is forbidden', async () => {
    const fetch = mockFetch((path) => {
      if (path.includes('/dioxus-sandbox/latest')) return json({ available: true, bundleId: 'bundle-1', entry: 'Card.rs', previewUrl });
      if (path.endsWith('/build')) return json({ error: { code: 'FORBIDDEN' } }, 403);
      if (path === '/api/preview/isolation') return json(isolation);
      return new Response('fn app() {}');
    });
    render(<FileViewer projectId={projectId} projectKind="prototype" file={artifact} />);
    const frame = await screen.findByTestId('dioxus-component-preview-frame');
    expect(frame.getAttribute('src')).toMatch(new RegExp(`^http://od-[a-f0-9]{32}\\.localhost:17456${previewUrl}$`));
    expect(fetch.mock.calls.filter(([path]) => path.includes('/dioxus-sandbox/')).map(([path]) => path))
      .toEqual([`${root}/dioxus-sandbox/latest?entry=Card.rs`, `${root}/dioxus-sandbox/build`]);
  });

  it('does not request a build on a remote origin even when the daemon has a cached bundle', async () => {
    const dom = (globalThis as typeof globalThis & { jsdom: { reconfigure(options: { url: string }): void } }).jsdom;
    const localUrl = window.location.href;
    dom.reconfigure({ url: 'https://studio.example.test/' });
    try {
      const fetch = mockFetch((path) => {
        if (path.includes('/dioxus-sandbox/latest')) return json({ available: true, bundleId: 'bundle-1', entry: 'Card.rs', previewUrl });
        if (path === '/api/preview/isolation') return json(isolation);
        return new Response('fn app() {}');
      });
      render(<FileViewer projectId={projectId} projectKind="prototype" file={artifact} />);
      await screen.findByRole('button', { name: 'View Source' });
      expect(fetch.mock.calls.filter(([path]) => path.includes('/dioxus-sandbox/')).map(([path]) => path))
        .toEqual([`${root}/dioxus-sandbox/latest?entry=Card.rs`]);
      expect(screen.queryByTestId('dioxus-component-preview-frame')).toBeNull();
    } finally {
      dom.reconfigure({ url: localUrl });
    }
  });

  it('never renders a bundle the daemon reports for a different entry', async () => {
    const dom = (globalThis as typeof globalThis & { jsdom: { reconfigure(options: { url: string }): void } }).jsdom;
    const localUrl = window.location.href;
    dom.reconfigure({ url: 'https://studio.example.test/' });
    try {
      mockFetch((path) => {
        if (path.includes('/dioxus-sandbox/latest')) return json({ available: true, bundleId: 'bundle-1', entry: 'Other.rs', previewUrl });
        if (path === '/api/preview/isolation') return json(isolation);
        return new Response('fn app() {}');
      });
      render(<FileViewer projectId={projectId} projectKind="prototype" file={artifact} />);
      expect(await screen.findByText(/No preview has been built for this file yet/)).toBeTruthy();
      expect(screen.queryByText('Interactive WASM previews require a local powered-preview origin.')).toBeNull();
      expect(screen.queryByTestId('dioxus-component-preview-frame')).toBeNull();
    } finally {
      dom.reconfigure({ url: localUrl });
    }
  });

  it('tells a client that cannot build that no preview exists yet, in its language', async () => {
    mockFetch((path) => {
      if (path.includes('/dioxus-sandbox/latest')) return json({ available: false });
      if (path.endsWith('/build')) return json({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403);
      if (path === '/api/preview/isolation') return json(isolation);
      return new Response('fn app() {}');
    });
    render(<I18nProvider initial="de"><FileViewer projectId={projectId} projectKind="prototype" file={artifact} /></I18nProvider>);
    expect(await screen.findByText(/Für diese Datei wurde noch keine Vorschau erstellt/)).toBeTruthy();
    expect(screen.queryByTestId('dioxus-component-preview-frame')).toBeNull();
  });

  it('shows a localized source action instead of mounting an inert iframe without a powered origin', async () => {
    mockFetch((path) => {
      if (path.includes('/dioxus-sandbox/latest')) return json({ available: false });
      if (path.endsWith('/build')) return json({ ok: true, previewUrl });
      if (path === '/api/preview/isolation') return json({ supported: false });
      return new Response('fn app() {}');
    });
    render(<I18nProvider initial="zh-CN"><FileViewer projectId={projectId} projectKind="prototype" file={artifact} /></I18nProvider>);
    await screen.findByText('交互式 WASM 预览需要本地增强预览源。');
    expect(screen.queryByTestId('dioxus-component-preview-frame')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看源代码' }));
    expect(await screen.findByText('fn app() {}')).toBeTruthy();
  });
});

it('imports a rust-ui reference through the Design Systems settings form', async () => {
  const imported = {
    id: 'user:rust-button', title: 'Rust Button', category: 'Custom', summary: 'Rust UI',
    surface: 'web', source: 'user', status: 'draft', isEditable: true,
  };
  const fetch = mockFetch((path) => path === '/api/design-systems/import/rust-ui'
    ? json({ designSystem: imported }, 201) : json({ designSystems: [] }));
  const onChange = vi.fn();
  const cfg = { disabledDesignSystems: [] } as unknown as AppConfig;
  render(<DesignSystemsSection cfg={cfg} setCfg={vi.fn()} onDesignSystemsChanged={onChange} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add design system' }));
  fireEvent.click(screen.getByRole('button', { name: 'rust-ui' }));
  const reference = screen.getByRole('textbox', { name: 'rust-ui registry reference' });
  expect(reference.getAttribute('placeholder')).toContain('rust-ui:button');
  fireEvent.change(reference, { target: { value: 'rust-ui:button' } });
  fireEvent.click(screen.getByRole('button', { name: 'Import from rust-ui' }));
  await waitFor(() => expect(onChange).toHaveBeenCalledWith('user:rust-button'));
  expect(fetch).toHaveBeenCalledWith('/api/design-systems/import/rust-ui', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ reference: 'rust-ui:button', importMode: 'hybrid', craftApplies: [] }),
  }));
});
