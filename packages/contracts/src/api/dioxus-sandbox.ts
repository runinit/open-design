/**
 * Dioxus component sandbox contracts.
 *
 * Single source of truth for the daemon's Dioxus sandbox build/status/latest
 * HTTP surface and the web `dioxus-component` viewer that drives it.
 * Web stays presentation-only: it POSTs a build and renders the returned
 * `previewUrl` in an iframe, never touching Cargo or the filesystem.
 */

export type DioxusSandboxBuildErrorCode =
  | 'TOOLCHAIN_MISSING'
  | 'BUILD_FAILED'
  | 'BUILD_TIMEOUT'
  | 'BUILD_CANCELLED'
  | 'OUTPUT_MISSING'
  | 'UNSAFE_SOURCE';

export interface DioxusSandboxToolchains {
  dx: boolean;
  cargo: boolean;
}

export type DioxusOsSandbox = 'bwrap' | 'sandbox-exec' | 'none';

export interface DioxusSandboxStatusResponse {
  sandboxDir: string;
  initialized: boolean;
  toolchains: DioxusSandboxToolchains;
  building: boolean;
  osSandbox: DioxusOsSandbox;
}

/**
 * `GET /api/projects/:id/dioxus-sandbox/latest[?entry=<relative .rs path>]`.
 * Without `entry` it reports the project's most recent bundle. With `entry`
 * it reports a bundle only when one was built from exactly that entry, so a
 * viewer for `a.rs` never renders the bundle built from `b.rs`.
 */
export type DioxusSandboxLatestResponse =
  | { available: false }
  | { available: true; bundleId: string; previewUrl: string; entry?: string };

export interface DioxusSandboxLatestQuery {
  /** Project-relative `.rs` entry the bundle must have been built from. */
  entry?: string;
}

export interface DioxusSandboxBuildRequest {
  /** Project-relative `.rs` entry resolved through the project file resolver. */
  entry?: string;
  /** Inline Rust source; takes precedence over `entry` when both are sent. */
  sourceRs?: string;
  /** Stylesheet staged next to the artifact; defaults to the sandbox base CSS. */
  css?: string;
  /** Passed as `dx build --release` when true. */
  release?: boolean;
}

export type DioxusSandboxBuildResponse =
  | {
      ok: true;
      /**
       * Origin-relative preview path; embeds the immutable `bundleId` when
       * known. Clients must load it from the project's powered preview origin
       * (`od-<hash>.localhost` on the daemon port): served from the normal
       * daemon/web origin it carries `CSP: sandbox` and cannot run WASM.
       */
      previewUrl: string;
      bundleId: string | null;
      durationMs: number;
      diagnostics: string[];
      logs: string;
    }
  | {
      ok: false;
      code: DioxusSandboxBuildErrorCode;
      message: string;
      durationMs: number;
      diagnostics: string[];
      logs: string;
    };
