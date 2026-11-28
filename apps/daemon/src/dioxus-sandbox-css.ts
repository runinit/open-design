/**
 * Dioxus sandbox CSS pipeline: Tailwind v4 utility compilation layered over
 * the base reset, the active design system's CSS, auto-discovered project
 * stylesheets, and an explicit caller override.
 *
 * Security posture: the compiler input is untrusted (project files, inline
 * source), but the `tailwindcss` package itself is trusted build tooling.
 * Unsafe `@import` specifiers are stripped before compilation, `@plugin` and
 * `@config` are stripped (the sandbox never executes CSS-referenced JS), and
 * the `compile()` resolvers only ever serve files contained in the resolved
 * `tailwindcss` package directory — zero arbitrary host reads, zero network.
 * When `tailwindcss` cannot be resolved (stripped runtime) or compilation
 * throws, the pipeline degrades to the sanitized concatenated layers.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Base reset: the lowest-precedence layer of every sandbox stylesheet. */
export const DIOXUS_SANDBOX_BASE_CSS =
  ':root { color-scheme: light dark; font-family: system-ui, sans-serif; }\nbody { margin: 0; }\n';

/** Upper bound on extracted utility candidates so a hostile source cannot stall `build()`. */
const MAX_CLASS_CANDIDATES = 10_000;
const MAX_CANDIDATE_LENGTH = 256;

/** Tokens carrying interpolation or CSS-string metacharacters are never real utilities. */
const UNSAFE_CANDIDATE_CHARS = /[{}\]"'`;\\]/;

/** `class: "..."` in rsx! (normal string with escapes). */
const CLASS_STRING_PATTERN = /class\s*:\s*"((?:[^"\\]|\\.)*)"/g;
/** `class: r"..."`, `class: r#"..."#`, `class: br"..."` (raw strings). */
const CLASS_RAW_STRING_PATTERN = /class\s*:\s*(?:b|c)?r(#+)?"([\s\S]*?)"\1(?!\w)/g;

/**
 * Extract Tailwind utility candidates from `class:` attributes in Rust
 * source. False positives are harmless (unknown candidates generate
 * nothing); only `class:`-attributed strings are scanned so prose in other
 * literals cannot bloat the stylesheet.
 */
export function extractRustClassCandidates(sourceRs: string): string[] {
  if (typeof sourceRs !== 'string' || !sourceRs.includes('class')) return [];
  const candidates: string[] = [];
  const seen = new Set<string>();
  const collect = (value: string): void => {
    for (const token of value.split(/\s+/)) {
      if (!token || token.length > MAX_CANDIDATE_LENGTH || UNSAFE_CANDIDATE_CHARS.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      candidates.push(token);
      if (candidates.length >= MAX_CLASS_CANDIDATES) return;
    }
  };
  for (const match of sourceRs.matchAll(CLASS_STRING_PATTERN)) collect(match[1] ?? '');
  if (candidates.length < MAX_CLASS_CANDIDATES) {
    for (const match of sourceRs.matchAll(CLASS_RAW_STRING_PATTERN)) collect(match[2] ?? '');
  }
  return candidates;
}

const IMPORT_PATTERN = /@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])\s*[^;]*;/g;
const PLUGIN_PATTERN = /@(?:plugin|config)\s+[^;]+;/g;

/** Only the `tailwindcss` package's own stylesheets may be imported. */
function isAllowedImportSpecifier(specifier: string): boolean {
  if (specifier === 'tailwindcss') return true;
  if (!specifier.startsWith('tailwindcss/')) return false;
  const subpath = specifier.slice('tailwindcss/'.length);
  return subpath.length > 0 && !subpath.includes('..') && !subpath.includes('\\')
    && !subpath.includes('\0') && !path.isAbsolute(subpath);
}

export interface SanitizedSandboxCss {
  /** Allowed `tailwindcss` imports, deduped, to hoist above all other rules. */
  tailwindImports: string[];
  /** Layers with every `@import`, `@plugin`, and `@config` removed. */
  css: string;
}

/** Strip unsafe imports and JS-executing directives from untrusted CSS layers. */
export function sanitizeDioxusSandboxCssLayers(layers: Array<string | null | undefined>): SanitizedSandboxCss {
  const tailwindImports: string[] = [];
  const seen = new Set<string>();
  const cleaned = layers
    .filter((layer): layer is string => typeof layer === 'string' && layer.length > 0)
    .map((layer) => layer
      .replace(IMPORT_PATTERN, (_statement, urlSpecifier: string | undefined, quotedSpecifier: string | undefined) => {
        const specifier = (urlSpecifier ?? quotedSpecifier ?? '').trim();
        if (isAllowedImportSpecifier(specifier) && !seen.has(specifier)) {
          seen.add(specifier);
          tailwindImports.push(`@import ${JSON.stringify(specifier)};`);
        }
        return '';
      })
      .replace(PLUGIN_PATTERN, ''))
    .join('\n');
  return { tailwindImports, css: cleaned };
}

/** Minimal structural shape of `tailwindcss`' programmatic API (no type dependency). */
export interface DioxusTailwindCompiler {
  build(candidates: string[]): string;
}

export interface DioxusTailwindModule {
  compile(css: string, opts: {
    base?: string;
    loadModule?: (id: string, base: string, resourceHint: 'plugin' | 'config') => Promise<never>;
    loadStylesheet?: (id: string, base: string) => Promise<{ path: string; base: string; content: string }>;
  }): Promise<DioxusTailwindCompiler>;
}

export interface LoadDioxusTailwindResult {
  module: DioxusTailwindModule;
  /** Resolved `tailwindcss` package directory; the stylesheet resolver is jailed here. */
  packageDir: string;
}

function asTailwindModule(value: unknown): DioxusTailwindModule | null {
  const candidate = value as { compile?: unknown; default?: { compile?: unknown } } | null;
  const compile = candidate?.compile ?? candidate?.default?.compile;
  return typeof compile === 'function' ? { compile: compile as DioxusTailwindModule['compile'] } : null;
}

/** Highest `tailwindcss@<semver>` entry in a pnpm store, if any. */
async function findPnpmTailwindPackageDir(storeDir: string): Promise<string | null> {
  const names = await fs.readdir(storeDir).catch(() => [] as string[]);
  let best: { version: number[]; dir: string } | null = null;
  for (const name of names) {
    const match = /^tailwindcss@(\d+)\.(\d+)\.(\d+)(?:[-.](.+))?$/.exec(name);
    if (!match) continue;
    const dir = path.join(storeDir, name, 'node_modules', 'tailwindcss');
    if (!await fs.stat(path.join(dir, 'package.json')).then((st) => st.isFile()).catch(() => false)) continue;
    const version = [Number(match[1]), Number(match[2]), Number(match[3])];
    let newer = !best;
    if (best) {
      for (let index = 0; index < version.length; index += 1) {
        if (version[index] === best.version[index]) continue;
        newer = (version[index] ?? 0) > (best.version[index] ?? 0);
        break;
      }
    }
    if (newer) best = { version, dir };
  }
  return best?.dir ?? null;
}

async function resolveTailwindPackageDir(): Promise<string | null> {
  const daemonRequire = createRequire(import.meta.url);
  try {
    return path.dirname(daemonRequire.resolve('tailwindcss/package.json'));
  } catch {
    // Not a daemon dependency (pnpm isolation): fall back to the workspace install.
  }
  // Walk ancestors so npm/yarn-hoisted and pnpm workspaces resolve without a declared dep.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 12; depth += 1) {
    try {
      const resolved = daemonRequire.resolve('tailwindcss/package.json', { paths: [dir] });
      return path.dirname(resolved);
    } catch {
      // Try the pnpm content store at this level before moving up.
    }
    const pnpmDir = await findPnpmTailwindPackageDir(path.join(dir, 'node_modules', '.pnpm'));
    if (pnpmDir) return pnpmDir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

let cachedTailwind: Promise<LoadDioxusTailwindResult | null> | null = null;

/**
 * Load the workspace's `tailwindcss` compiler, cached per process. Resolves
 * `null` (graceful degradation) when the package is unavailable.
 */
export function loadDioxusTailwindCompiler(): Promise<LoadDioxusTailwindResult | null> {
  cachedTailwind ??= (async () => {
    try {
      const packageDir = await resolveTailwindPackageDir();
      if (!packageDir) return null;
      // Self-reference resolution honors the package's own exports map.
      const packageRequire = createRequire(path.join(packageDir, 'package.json'));
      const entry = packageRequire.resolve('tailwindcss');
      const module = asTailwindModule(await import(pathToFileURL(entry).href));
      return module ? { module, packageDir } : null;
    } catch {
      return null;
    }
  })();
  return cachedTailwind;
}

/** Test seam: forget the cached compiler so resolution can be re-attempted. */
export function resetDioxusTailwindCompilerCacheForTests(): void {
  cachedTailwind = null;
}

/**
 * Stylesheet resolver jailed to the `tailwindcss` package directory. Serves
 * `@import "tailwindcss"` and its internal relative imports; every other
 * specifier — absolute host paths, parent traversal, URLs — is refused.
 */
export function createTailwindPackageStylesheetLoader(packageDir: string) {
  const root = path.resolve(packageDir);
  const cache = new Map<string, string>();
  return async (id: string, base: string): Promise<{ path: string; base: string; content: string }> => {
    let resolved: string;
    if (id === 'tailwindcss') resolved = path.join(root, 'index.css');
    else if (id.startsWith('tailwindcss/') && isAllowedImportSpecifier(id)) {
      resolved = path.join(root, id.slice('tailwindcss/'.length));
    } else {
      resolved = path.resolve(base, id);
    }
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Dioxus sandbox refuses stylesheet import outside the tailwindcss package: ${id}`);
    }
    let content = cache.get(resolved);
    if (content === undefined) {
      const stat = await fs.stat(resolved).catch(() => null);
      if (!stat?.isFile()) throw new Error(`Dioxus sandbox stylesheet not found: ${id}`);
      content = await fs.readFile(resolved, 'utf8');
      cache.set(resolved, content);
    }
    return { path: resolved, base: path.dirname(resolved), content };
  };
}

async function refuseTailwindModule(id: string): Promise<never> {
  throw new Error(`Dioxus sandbox never loads Tailwind plugins or configs: ${id}`);
}

export interface CompileDioxusSandboxCssInput {
  sourceRs: string;
  designSystemCss?: string | null;
  projectCss?: string | null;
  customCss?: string | null;
}

export interface CompileDioxusSandboxCssOptions {
  /** Override the compiler loader (tests use this to force degradation). */
  loadTailwind?: () => Promise<LoadDioxusTailwindResult | null>;
}

/**
 * Compose the sandbox stylesheet (base reset → design-system CSS →
 * project CSS → explicit custom CSS) and compile Tailwind v4 utilities for
 * the `class:` candidates in `sourceRs`. Any failure degrades to the
 * sanitized concatenation — never a broken build.
 */
export async function compileDioxusSandboxCss(
  input: CompileDioxusSandboxCssInput,
  options: CompileDioxusSandboxCssOptions = {},
): Promise<string> {
  const { css, tailwindImports } = sanitizeDioxusSandboxCssLayers([
    DIOXUS_SANDBOX_BASE_CSS,
    input.designSystemCss,
    input.projectCss,
    input.customCss,
  ]);
  const candidates = extractRustClassCandidates(input.sourceRs);
  try {
    const loaded = await (options.loadTailwind ?? loadDioxusTailwindCompiler)();
    if (!loaded) return css;
    const imports = tailwindImports.some((statement) => statement.includes('"tailwindcss"'))
      ? tailwindImports
      : [...tailwindImports, '@import "tailwindcss";'];
    const compiler = await loaded.module.compile(
      [...imports, css].join('\n'),
      {
        base: loaded.packageDir,
        loadModule: refuseTailwindModule,
        loadStylesheet: createTailwindPackageStylesheetLoader(loaded.packageDir),
      },
    );
    return compiler.build(candidates);
  } catch {
    return css;
  }
}
