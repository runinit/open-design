import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input, Select } from '@open-design/components';
import type {
  CreateTerminalResponse,
  DevPreviewStatusResponse,
  RustPreviewCapabilities,
  RustPreviewSnapshotCaptureRequest,
  RustPreviewSnapshotEntry,
  WorkspaceCollabContext,
} from '@open-design/contracts';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { workspaceProjectHeaders, workspaceResourceUrl } from '../../collab/workspace-identity';
import { useT } from '../../i18n';
import { resolvePoweredPreviewUrl } from '../../runtime/powered-preview';
import { POWERED_PREVIEW_ALLOW, POWERED_PREVIEW_SANDBOX } from '../FileViewer';

interface Props {
  projectId: string;
  workspaceContext?: WorkspaceCollabContext | null;
  viewerOnly?: boolean;
  onClose: () => void;
  onOpenTerminalTab: (sessionId: string) => void;
  /**
   * Open the running dev preview as a full-canvas workspace tab. Called with
   * the session's proxy base path; the dialog closes right after.
   */
  onOpenLivePreviewTab?: (previewPath: string) => void;
}

class RustPreviewRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

const STATUS_REFRESH_MS = 2_000;
const actions: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 };
const statusNotice: CSSProperties = {
  padding: 12, background: 'var(--bg-panel)', border: '1px solid var(--border-soft)',
  borderRadius: 'var(--radius)', color: 'var(--text-muted)', overflowWrap: 'anywhere',
};

export function RustPreviewPanel({ projectId, workspaceContext, viewerOnly, onClose, onOpenTerminalTab, onOpenLivePreviewTab }: Props) {
  const t = useT();
  const root = `/api/projects/${encodeURIComponent(projectId)}`;
  const [capabilities, setCapabilities] = useState<RustPreviewCapabilities>();
  const [dev, setDev] = useState<DevPreviewStatusResponse>();
  const [snapshots, setSnapshots] = useState<RustPreviewSnapshotEntry[]>([]);
  const [terminalTarget, setTerminalTarget] = useState('');
  const [captureMode, setCaptureMode] = useState<RustPreviewSnapshotCaptureRequest['mode']>('example');
  const [captureTarget, setCaptureTarget] = useState('');
  const [outputName, setOutputName] = useState('');
  const [captureOptIn, setCaptureOptIn] = useState(false);
  const [frameOrigin, setFrameOrigin] = useState<string | null>();
  const [loadError, setLoadError] = useState<string>();
  const [statusError, setStatusError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const mutation = useRef<AbortController | null>(null);

  const request = useCallback(async <T,>(path: string, signal: AbortSignal, payload?: object): Promise<T> => {
    const scope = workspaceContext ? workspaceProjectHeaders(workspaceContext) : {};
    const post = payload !== undefined;
    const response = await fetch(root + path, {
      cache: 'no-store', signal,
      headers: post ? { ...scope, 'Content-Type': 'application/json' } : scope,
      ...(post ? { method: 'POST', body: JSON.stringify(payload) } : {}),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body === null) {
      throw new RustPreviewRequestError(body?.error?.message || t('fileViewer.previewUnavailable'),
        response.status, body?.error?.code);
    }
    return body as T;
  }, [root, workspaceContext, t]);

  const wasm = capabilities?.mode === 'wasm-dev-server' || Boolean(dev?.detectedTemplate || dev?.session);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void request<RustPreviewCapabilities>('/rust-previews/detect', signal).then(async (detected) => {
      if (signal.aborted) return;
      setCapabilities(detected);
      setSnapshots(detected.snapshots);
      if (detected.mode === 'native-snapshot') {
        const result = await request<{ snapshots: RustPreviewSnapshotEntry[] }>('/rust-previews/snapshots', signal);
        if (!signal.aborted) setSnapshots(result.snapshots);
      }
    }).catch((error: Error) => {
      if (!signal.aborted) setLoadError(error.message);
    });
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    async function refreshStatus() {
      try {
        const status = await request<DevPreviewStatusResponse>('/dev-preview/status', signal);
        if (signal.aborted) return;
        setDev(status);
        setStatusError(undefined);
        if (status.active) timeout = setTimeout(() => void refreshStatus(), STATUS_REFRESH_MS);
      } catch (error) {
        if (signal.aborted) return;
        setStatusError((error as Error).message);
      }
    }
    void refreshStatus();
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [request, busy]);

  useEffect(() => {
    if (dev?.session?.status !== 'running') return;
    let cancelled = false;
    // Resolve the project-isolated origin using the normal powered preview
    // probe; the live app uses its own path instead of the static file URL.
    void resolvePoweredPreviewUrl(projectId, 'index.html').then((url) => {
      if (!cancelled) setFrameOrigin(url ? new URL(url).origin : null);
    });
    return () => { cancelled = true; };
  }, [projectId, dev?.session?.status]);

  useEffect(() => () => mutation.current?.abort(), []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (viewerOnly || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setActionError(undefined);
    try {
      await action(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      setActionError(error instanceof RustPreviewRequestError && error.status === 403 && error.code === 'SNAPSHOT_DISABLED'
        ? t('rustPreview.snapshotDisabled') : (error as Error).message);
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function capture(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!captureOptIn || !captureTarget.trim() || !outputName.trim()) return;
    const input: RustPreviewSnapshotCaptureRequest = {
      mode: captureMode, target: captureTarget.trim(), outputName: outputName.trim(), allowNativeSnapshot: true,
    };
    void run(async (signal) => {
      await request('/rust-previews/snapshots/capture', signal, input);
      const result = await request<{ snapshots: RustPreviewSnapshotEntry[] }>('/rust-previews/snapshots', signal);
      if (!signal.aborted) {
        setSnapshots(result.snapshots);
        setCaptureOptIn(false);
      }
    });
  }

  const session = dev?.session;
  const template = session?.template ?? dev?.detectedTemplate;
  const running = session?.status === 'running';
  const frameUrl = running && frameOrigin
    ? workspaceResourceUrl(`${frameOrigin}${root}/dev-preview/app/`, workspaceContext) : undefined;
  const title = t('rustPreview.title');

  return (
    <Dialog ariaLabel={title} layout="sectioned" onClose={onClose} closeOnEscape={!busy} closeOnBackdrop={!busy}>
      <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
      <DialogBody>
        <div style={{ ...stack, maxBlockSize: '68dvh', overflow: 'auto', padding: 'var(--spacing-4, 4px)' }}>
          {!capabilities && !loadError ? <p role="status">{t('common.loading')}</p> : null}
          {loadError ? <p role="alert" style={statusNotice}>{loadError}</p> : null}
          {statusError && (wasm || capabilities?.mode === 'none')
            ? <p role="alert" style={statusNotice}>{statusError}</p> : null}
          {actionError ? <p role="alert" style={statusNotice}>{actionError}</p> : null}
          {busy ? <p role="status">{t('common.loading')}</p> : null}
          {wasm ? (
            <section style={stack}>
              <h3>{t('rustPreview.devTitle')}</h3>
              <div style={actions}>
                {template ? <code style={statusNotice}>{template}</code> : null}
                <span role="status">{t(`rustPreview.status.${session?.status ?? 'stopped'}`)}</span>
                {!viewerOnly ? (
                  <Button
                    disabled={busy || !dev || (!dev.active && !template)}
                    onClick={() => void run(async (signal) => {
                      await request(dev?.active ? '/dev-preview/stop' : '/dev-preview/start', signal,
                        dev?.active ? {} : { template });
                    })}
                  >
                    {t(dev?.active ? 'rustPreview.stop' : 'rustPreview.start')}
                  </Button>
                ) : null}
                {running && session && onOpenLivePreviewTab ? (
                  <Button
                    onClick={() => {
                      onOpenLivePreviewTab(session.proxyBasePath);
                      onClose();
                    }}
                  >
                    {t('rustPreview.openInCanvas')}
                  </Button>
                ) : null}
              </div>
              {session?.error ? <p role="alert" style={statusNotice}>{session.error}</p> : null}
              {session?.recentLogs.length ? (
                <details>
                  <summary>{t('rustPreview.logs')}</summary>
                  <pre dir="ltr" style={{ ...statusNotice, maxHeight: '12rem', overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                    {session.recentLogs.join('\n')}
                  </pre>
                </details>
              ) : null}
              {frameUrl ? (
                <iframe title={t('rustPreview.devTitle')} src={frameUrl}
                  sandbox={POWERED_PREVIEW_SANDBOX} allow={POWERED_PREVIEW_ALLOW}
                  style={{ display: 'block', width: '100%', height: 'min(55dvh, 32rem)', border: '1px solid var(--border)' }} />
              ) : running && frameOrigin === null ? (
                <p role="status" style={statusNotice}>{t('rustPreview.poweredOriginRequired')}</p>
              ) : null}
            </section>
          ) : null}
          {capabilities?.mode === 'ratatui-pty' ? (
            <section style={stack}>
              <h3>Ratatui</h3>
              {!viewerOnly ? (
                <div style={actions}>
                  <label>
                    {t('rustPreview.target')}{' '}
                    <Select value={terminalTarget} disabled={busy} onChange={(event) => setTerminalTarget(event.target.value)}>
                      <option value="">{t('common.default')}</option>
                      {capabilities.bins.map((bin) => <option key={bin} value={`bin:${bin}`}>bin: {bin}</option>)}
                      {capabilities.examples.map((example) =>
                        <option key={example} value={`example:${example}`}>{t('rustPreview.example')}: {example}</option>)}
                    </Select>
                  </label>
                  <Button disabled={busy} onClick={() => void run(async (signal) => {
                    const [kind, target] = terminalTarget.split(':');
                    const { terminal } = await request<CreateTerminalResponse>('/terminals', signal, {
                      preset: { kind: 'ratatui-preview', ...(kind === 'bin' ? { bin: target }
                        : kind === 'example' ? { example: target } : {}) },
                    });
                    if (!signal.aborted) onOpenTerminalTab(terminal.id);
                  })}>{t('rustPreview.launchRatatui')}</Button>
                </div>
              ) : <p>{t('rustPreview.readOnly')}</p>}
            </section>
          ) : null}
          {capabilities?.mode === 'native-snapshot' || snapshots.length > 0 ? (
            <section style={stack}>
              <h3>{t('rustPreview.snapshots')}</h3>
              {snapshots.length === 0 ? <p>{t('rustPreview.noSnapshots')}</p> : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))', gap: 12 }}>
                  {snapshots.map((snapshot) => {
                    const url = workspaceResourceUrl(`${root}/rust-previews/snapshots/${encodeURIComponent(snapshot.name)}`, workspaceContext);
                    return (
                      <a key={snapshot.name} href={url} target="_blank" rel="noreferrer" style={{ overflowWrap: 'anywhere' }}>
                        <img key={snapshot.capturedAt} src={`${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(snapshot.capturedAt)}`}
                          alt="" loading="lazy" style={{ width: '100%', maxHeight: '12rem', objectFit: 'contain', background: 'var(--bg-panel)' }} />
                        {snapshot.label || snapshot.name}
                      </a>
                    );
                  })}
                </div>
              )}
              {capabilities?.mode === 'native-snapshot' && !viewerOnly ? (
                <form onSubmit={capture} style={stack}>
                  <div style={actions}>
                    <Select aria-label={t('rustPreview.captureMode')} value={captureMode} disabled={busy}
                      onChange={(event) => setCaptureMode(event.target.value === 'test' ? 'test' : 'example')}>
                      <option value="example">{t('rustPreview.example')}</option>
                      <option value="test">{t('rustPreview.test')}</option>
                    </Select>
                    <Input aria-label={t('rustPreview.target')} placeholder={t('rustPreview.target')} value={captureTarget}
                      required disabled={busy} onChange={(event) => setCaptureTarget(event.target.value)} />
                    <Input aria-label={t('rustPreview.outputName')} placeholder="snapshot.png" value={outputName}
                      required disabled={busy} onChange={(event) => setOutputName(event.target.value)} />
                  </div>
                  <label style={actions}>
                    <input type="checkbox" checked={captureOptIn} disabled={busy}
                      onChange={(event) => setCaptureOptIn(event.target.checked)} />
                    <span style={{ flex: 1, minWidth: 0 }}>{t('rustPreview.captureOptIn')}</span>
                  </label>
                  <div><Button type="submit" disabled={busy || !captureOptIn}>{t('rustPreview.capture')}</Button></div>
                </form>
              ) : null}
            </section>
          ) : null}
          {capabilities?.mode === 'none' && dev && !wasm && snapshots.length === 0
            ? <p>{t('rustPreview.noMode')}</p> : null}
        </div>
      </DialogBody>
      <DialogFooter><Button onClick={onClose} disabled={busy}>{t('common.close')}</Button></DialogFooter>
    </Dialog>
  );
}
