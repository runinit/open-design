// Shared contracts for Rust live previews: Dioxus/Leptos wasm dev servers,
// Ratatui PTY sessions, and opt-in native snapshot captures.
// Pure types only: no Node.js, DOM, or daemon imports.

export type RustPreviewMode = 'wasm-dev-server' | 'ratatui-pty' | 'native-snapshot' | 'none';

export type RustPreviewFramework =
  | 'dioxus'
  | 'leptos'
  | 'slint'
  | 'iced'
  | 'gpui'
  | 'egui'
  | 'freya'
  | 'makepad'
  | 'ratatui';

export interface RustPreviewSnapshotEntry {
  name: string;
  label?: string;
  framework: RustPreviewFramework | null;
  /** ISO-8601 capture timestamp. */
  capturedAt: string;
  width?: number;
  height?: number;
  sizeBytes: number;
}

export interface RustPreviewCapabilities {
  mode: RustPreviewMode;
  framework: RustPreviewFramework | null;
  bins: string[];
  examples: string[];
  snapshots: RustPreviewSnapshotEntry[];
}

export interface RustPreviewSnapshotCaptureRequest {
  mode: 'example' | 'test';
  target: string;
  outputName: string;
  label?: string;
  /** Per-request confirmation; the daemon must also opt in independently. */
  allowNativeSnapshot?: boolean;
}

export type RustPreviewSnapshotFailure =
  | 'BAD_REQUEST'
  | 'SNAPSHOT_DISABLED'
  | 'SNAPSHOT_FAILED'
  | 'SNAPSHOT_TIMEOUT'
  | 'INVALID_SNAPSHOT';

export type RustPreviewSnapshotCaptureResponse =
  | { ok: true; snapshot: RustPreviewSnapshotEntry; durationMs: number; logs: string }
  | { ok: false; code: RustPreviewSnapshotFailure; message: string; logs?: string };
