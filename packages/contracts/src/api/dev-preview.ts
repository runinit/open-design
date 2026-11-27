export type DevPreviewTemplate = 'dx' | 'trunk' | 'leptos';

export type DevPreviewSessionStatus = 'starting' | 'running' | 'stopped' | 'error';

export interface DevPreviewSessionInfo {
  projectId: string;
  template: DevPreviewTemplate;
  status: DevPreviewSessionStatus;
  upstreamPort: number;
  proxyBasePath: string;
  /** Unix time in milliseconds. */
  startedAt: number;
  /** Unix time in milliseconds. */
  lastActivityAt: number;
  idleTimeoutMs: number;
  exitCode: number | null;
  error?: string;
  recentLogs: string[];
}

export interface DevPreviewStartRequest {
  template?: DevPreviewTemplate;
  idleTimeoutMs?: number;
}

export interface DevPreviewStatusResponse {
  active: boolean;
  detectedTemplate: DevPreviewTemplate | null;
  session: DevPreviewSessionInfo | null;
}
