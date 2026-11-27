/**
 * Dioxus component sandbox contracts.
 *
 * Single source of truth for the daemon's Dioxus sandbox build/status/preview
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

export interface DioxusSandboxStatusResponse {
  sandboxDir: string;
  initialized: boolean;
  toolchains: DioxusSandboxToolchains;
  building: boolean;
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
      /** Same-origin preview URL; embeds the immutable `bundleId` when known. */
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
