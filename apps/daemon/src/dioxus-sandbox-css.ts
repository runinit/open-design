/**
 * Dioxus sandbox CSS pipeline: Tailwind v4 utility compilation layered over
 * the base reset, the active design system's CSS, auto-discovered project
 * stylesheets, and an explicit caller override.
 *
 * Security posture: the compiler input is untrusted (project files, inline
 * source), but the `tailwindcss` package itself is trusted build tooling —
 * a pinned daemon dependency resolved strictly via `createRequire` and
 * refused outside the daemon workspace root. `@source` (Tailwind's
 * automatic content-detection / inline-candidate vector), `@plugin`, and
 * `@config` are stripped case-insensitively by a comment- and escape-aware
 * scanner, unsafe `@import` specifiers are stripped before compilation
 * (allowed `tailwindcss` imports are re-emitted bare so `source(...)`,
 * `layer(...)`, and `supports(...)` arguments can never survive), the
 * `compile()` resolvers only ever serve files contained in the resolved
 * `tailwindcss` package directory — zero arbitrary host reads, zero
 * network — and `build()` output is capped at 2 MiB. When `tailwindcss`
 * cannot be resolved or compilation throws, the pipeline degrades to the
 * sanitized concatenated layers.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pathContains } from '@open-design/platform';

/** Base reset: the lowest-precedence layer of every sandbox stylesheet. */
export const DIOXUS_SANDBOX_BASE_CSS =
  ':root { color-scheme: light dark; font-family: system-ui, sans-serif; }\nbody { margin: 0; }\n';

/** Upper bound on extracted utility candidates so a hostile source cannot stall `build()`. */
export const MAX_CLASS_CANDIDATES = 10_000;
const MAX_CANDIDATE_LENGTH = 256;
/** Upper bound on `compiler.build()` output; oversized output degrades to the sanitized layers. */
export const MAX_COMPILED_CSS_BYTES = 2 * 1024 * 1024;
/** Upper bound on the bytes scanned for `class:` attributes. */
const MAX_CLASS_SCAN_BYTES = 4 * 1024 * 1024;
/** Maximum `#` run in a scanned raw-string opener; longer runs are never real `class:` literals. */
const MAX_RAW_HASHES = 32;

/**
 * Tokens carrying interpolation or CSS-string metacharacters are never real
 * utilities. `[` and `]` are deliberately allowed: Tailwind v4 arbitrary
 * values (`w-[320px]`, `bg-[#0af]`, `grid-cols-[1fr_2fr]`) need them.
 */
const UNSAFE_CANDIDATE_CHARS = /[{}"'`;\\]/;

/** `class: "..."` in rsx! (normal string with escapes). Linear: the two branches are disjoint. */
const CLASS_STRING_PATTERN = /class\s*:\s*"((?:[^"\\]|\\.)*)"/g;

function isClassSpace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

/**
 * Linear raw-string scan for `class: r"..."` / `class: r#"..."#` /
 * `class: br"..."` (and the `c`/`cr` spellings). The previous regex used a
 * lazy `[\s\S]*?` with a backreference, which is quadratic on inputs full of
 * unterminated openers (`'class:r#\"'.repeat(20_000)`). This scanner finds
 * each opener with `indexOf`, then jumps straight to its `"#*` terminator
 * with a second `indexOf`; a failed terminator search proves every later
 * same-terminator search dead, so total work stays O(n).
 *
 * `collect` returns false once the candidate cap is reached; the scan stops
 * immediately instead of walking the rest of the source.
 */
function scanRawStringClassValues(source: string, collect: (value: string) => boolean): void {
  const deadTerminators = new Map<string, number>();
  let pos = 0;
  while (pos < source.length) {
    const key = source.indexOf('class', pos);
    if (key === -1) return;
    const restart = key + 5;
    let j = restart;
    while (isClassSpace(source[j])) j += 1;
    if (source[j] !== ':') { pos = restart; continue; }
    j += 1;
    while (isClassSpace(source[j])) j += 1;
    let k = j;
    if (source[k] === 'b' || source[k] === 'c') k += 1;
    if (source[k] !== 'r') { pos = restart; continue; }
    k += 1;
    const hashStart = k;
    while (source[k] === '#') k += 1;
    if (k - hashStart > MAX_RAW_HASHES || source[k] !== '"') { pos = restart; continue; }
    const bodyStart = k + 1;
    const terminator = `"${'#'.repeat(k - hashStart)}`;
    const deadFrom = deadTerminators.get(terminator);
    if (deadFrom !== undefined && bodyStart >= deadFrom) { pos = restart; continue; }
    // The old pattern's `(?!\w)`: a terminator abutting a word char does not
    // close the literal (e.g. `"#` inside `"#foo` keeps scanning).
    let from = bodyStart;
    let matchEnd = -1;
    for (;;) {
      const close = source.indexOf(terminator, from);
      if (close === -1) {
        deadTerminators.set(terminator, bodyStart);
        break;
      }
      const after = source[close + terminator.length];
      if (after !== undefined && /\w/.test(after)) { from = close + 1; continue; }
      matchEnd = close + terminator.length;
      break;
    }
    if (matchEnd === -1) { pos = restart; continue; }
    if (!collect(source.slice(bodyStart, matchEnd - terminator.length))) return;
    pos = matchEnd;
  }
}

/**
 * Extract Tailwind utility candidates from `class:` attributes in Rust
 * source. False positives are harmless (unknown candidates generate
 * nothing); only `class:`-attributed strings are scanned so prose in other
 * literals cannot bloat the stylesheet. The cap is enforced before every
 * push and the outer loops break as soon as it is reached.
 */
export function extractRustClassCandidates(sourceRs: string): string[] {
  if (typeof sourceRs !== 'string' || !sourceRs.includes('class')) return [];
  const source = sourceRs.length > MAX_CLASS_SCAN_BYTES ? sourceRs.slice(0, MAX_CLASS_SCAN_BYTES) : sourceRs;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const collect = (value: string): boolean => {
    for (const token of value.split(/\s+/)) {
      if (candidates.length >= MAX_CLASS_CANDIDATES) return false;
      if (!token || token.length > MAX_CANDIDATE_LENGTH || UNSAFE_CANDIDATE_CHARS.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      candidates.push(token);
    }
    return candidates.length < MAX_CLASS_CANDIDATES;
  };
  for (const match of source.matchAll(CLASS_STRING_PATTERN)) {
    if (!collect(match[1] ?? '')) return candidates;
  }
  if (candidates.length < MAX_CLASS_CANDIDATES) {
    scanRawStringClassValues(source, collect);
  }
  return candidates;
}

/** At-rules that can never reach the Tailwind compiler (matched case-insensitively). */
const STRIPPED_CSS_AT_RULES = new Set(['source', 'plugin', 'config']);

/** Decode one CSS escape (`\XX ` hex or `\<char>`) at `css[i] === '\\'`. */
function decodeCssEscape(css: string, i: number): { char: string; end: number } {
  const next = css[i + 1];
  if (next === undefined) return { char: '�', end: i + 1 };
  if (next === '\n' || next === '\f') return { char: '', end: i + 2 };
  if (next === '\r') return { char: '', end: css[i + 2] === '\n' ? i + 3 : i + 2 };
  if (/[0-9A-Fa-f]/.test(next)) {
    let j = i + 1;
    let hex = '';
    while (j < css.length && hex.length < 6 && /[0-9A-Fa-f]/.test(css[j]!)) { hex += css[j]!; j += 1; }
    if (css[j] === '\r' && css[j + 1] === '\n') j += 2;
    else if (css[j] !== undefined && /\s/.test(css[j]!)) j += 1;
    const code = Number.parseInt(hex, 16);
    const char = code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)
      ? '�'
      : String.fromCodePoint(code);
    return { char, end: j };
  }
  return { char: next, end: i + 2 };
}

function decodeCssEscapes(value: string): string {
  if (!value.includes('\\')) return value;
  let out = '';
  let i = 0;
  while (i < value.length) {
    if (value[i] === '\\') {
      const decoded = decodeCssEscape(value, i);
      out += decoded.char;
      i = decoded.end;
    } else {
      out += value[i]!;
      i += 1;
    }
  }
  return out;
}

/** Index just past the string at `css[i]` (a quote char); unterminated strings end at newline/EOF. */
function skipCssString(css: string, i: number): number {
  const quote = css[i]!;
  let j = i + 1;
  while (j < css.length) {
    const ch = css[j]!;
    if (ch === '\\') { j += 2; continue; }
    if (ch === quote) return j + 1;
    if (ch === '\n' || ch === '\r' || ch === '\f') return j;
    j += 1;
  }
  return j;
}

/**
 * Parse the at-keyword at `css[at] === '@'`, skipping comments and decoding
 * escapes inside the name (e.g. `@\73 ource`, or `@s` + comment + `ource`)
 * so obfuscated spellings of stripped rules cannot slip through. Returns
 * null when `@` starts no keyword.
 */
function parseCssAtKeyword(css: string, at: number): { name: string; end: number } | null {
  let j = at + 1;
  let name = '';
  while (j < css.length) {
    const ch = css[j]!;
    if (ch === '/' && css[j + 1] === '*') {
      const close = css.indexOf('*/', j + 2);
      j = close === -1 ? css.length : close + 2;
      continue;
    }
    if (ch === '\\') {
      const decoded = decodeCssEscape(css, j);
      name += decoded.char;
      j = decoded.end;
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(ch) || ch >= '') {
      name += ch;
      j += 1;
      continue;
    }
    break;
  }
  return name ? { name, end: j } : null;
}

/**
 * Index just past the at-rule starting after its keyword: a balanced `{...}`
 * block when one opens first, otherwise everything through the terminating
 * `;` (strings, comments, and escapes respected in both modes).
 */
function findCssRuleEnd(css: string, from: number): number {
  let j = from;
  while (j < css.length) {
    const ch = css[j]!;
    if (ch === '/' && css[j + 1] === '*') {
      const close = css.indexOf('*/', j + 2);
      j = close === -1 ? css.length : close + 2;
      continue;
    }
    if (/\s/.test(ch)) { j += 1; continue; }
    break;
  }
  if (css[j] === '{') {
    let depth = 0;
    let k = j;
    while (k < css.length) {
      const ch = css[k]!;
      if (ch === '/' && css[k + 1] === '*') {
        const close = css.indexOf('*/', k + 2);
        k = close === -1 ? css.length : close + 2;
        continue;
      }
      if (ch === '"' || ch === "'") { k = skipCssString(css, k); continue; }
      if (ch === '\\') { k += 2; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return k + 1;
      }
      k += 1;
    }
    return css.length;
  }
  let k = j;
  while (k < css.length) {
    const ch = css[k]!;
    if (ch === '/' && css[k + 1] === '*') {
      const close = css.indexOf('*/', k + 2);
      k = close === -1 ? css.length : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { k = skipCssString(css, k); continue; }
    if (ch === '\\') { k += 2; continue; }
    if (ch === ';') return k + 1;
    k += 1;
  }
  return css.length;
}

/** First `url(...)` / quoted specifier in an `@import` prelude, escapes decoded. */
function extractImportSpecifier(ruleBody: string): string | undefined {
  // Comments are insignificant inside the prelude; an unterminated comment
  // consumes the rest of the prelude per CSS.
  const prelude = ruleBody.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ');
  const urlOpen = /^\s*url\(/i.exec(prelude);
  if (urlOpen) {
    const match = /^\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^)\s]+))\s*\)?/.exec(
      prelude.slice(urlOpen[0].length),
    );
    const raw = match?.[1] ?? match?.[2] ?? match?.[3];
    if (raw === undefined) return undefined;
    return decodeCssEscapes(raw).trim() || undefined;
  }
  const match = /^\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')/.exec(prelude);
  const raw = match?.[1] ?? match?.[2];
  if (raw === undefined) return undefined;
  return decodeCssEscapes(raw).trim() || undefined;
}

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
  /** Layers with every `@import`, `@source`, `@plugin`, and `@config` removed. */
  css: string;
}

/**
 * Strip one layer. `@` starts an at-rule only at a rule boundary (start of
 * input or after `;`/`{`/`}`, ignoring whitespace and comments), so `@` in
 * declaration values such as `url(img@2x.png)` is never mistaken for one.
 * Strings and comments are copied through verbatim: directives inside them
 * are inert, and the old regexes used to corrupt e.g. `content: "@import"`.
 */
function sanitizeCssLayer(layer: string, tailwindImports: string[], seen: Set<string>): string {
  let out = '';
  let prevSig: string | null = null;
  let i = 0;
  while (i < layer.length) {
    const ch = layer[i]!;
    if (ch === '/' && layer[i + 1] === '*') {
      const close = layer.indexOf('*/', i + 2);
      const end = close === -1 ? layer.length : close + 2;
      out += layer.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipCssString(layer, i);
      out += layer.slice(i, end);
      prevSig = '"';
      i = end;
      continue;
    }
    if (ch === '@' && (prevSig === null || prevSig === ';' || prevSig === '{' || prevSig === '}')) {
      const keyword = parseCssAtKeyword(layer, i);
      if (keyword) {
        const name = keyword.name.toLowerCase();
        if (name === 'import' || STRIPPED_CSS_AT_RULES.has(name)) {
          const end = findCssRuleEnd(layer, keyword.end);
          if (name === 'import') {
            const specifier = extractImportSpecifier(layer.slice(keyword.end, end));
            if (specifier !== undefined && isAllowedImportSpecifier(specifier) && !seen.has(specifier)) {
              seen.add(specifier);
              tailwindImports.push(`@import ${JSON.stringify(specifier)};`);
            }
          }
          i = end;
          continue;
        }
      }
    }
    out += ch;
    if (!/\s/.test(ch)) prevSig = ch;
    i += 1;
  }
  return out;
}

/** Strip unsafe imports and JS-executing directives from untrusted CSS layers. */
export function sanitizeDioxusSandboxCssLayers(layers: Array<string | null | undefined>): SanitizedSandboxCss {
  const tailwindImports: string[] = [];
  const seen = new Set<string>();
  const cleaned = layers
    .filter((layer): layer is string => typeof layer === 'string' && layer.length > 0)
    .map((layer) => sanitizeCssLayer(layer, tailwindImports, seen))
    .join('\n');
  return { tailwindImports, css: cleaned };
}

/** Layer signals that require a real Tailwind compilation even without `class:` candidates. */
const TAILWIND_LAYER_SIGNAL_PATTERN = /tailwindcss|@theme(?![\w-])|@utility(?![\w-])/;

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

/**
 * Containment anchor for the resolved compiler: the pnpm workspace root in
 * development (the `.pnpm` content store lives there, outside the daemon
 * package), or the daemon package directory itself when no workspace marker
 * is found (packaged layout, where dependencies ship inside the bundle).
 */
async function resolveDaemonWorkspaceRoot(): Promise<string> {
  const daemonRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  let dir = daemonRoot;
  for (let depth = 0; depth < 8; depth += 1) {
    const marker = await fs.stat(path.join(dir, 'pnpm-workspace.yaml'))
      .then((stat) => stat.isFile()).catch(() => false);
    if (marker) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return daemonRoot;
}

/**
 * Resolve the pinned `tailwindcss` dependency strictly via Node's own
 * resolution from this module — no ancestor probing, no content-store
 * scans — and refuse anything that lands outside the daemon workspace
 * root (e.g. injected via `NODE_PATH`).
 */
async function resolveTailwindPackageDir(): Promise<string | null> {
  const daemonRequire = createRequire(import.meta.url);
  let packageJson: string;
  try {
    packageJson = daemonRequire.resolve('tailwindcss/package.json');
  } catch {
    return null;
  }
  const [anchor, resolved] = await Promise.all([
    fs.realpath(await resolveDaemonWorkspaceRoot()).catch(() => null),
    fs.realpath(packageJson).catch(() => null),
  ]);
  if (!anchor || !resolved) return null;
  const packageDir = path.dirname(resolved);
  return pathContains(anchor, packageDir) ? packageDir : null;
}

let cachedTailwind: Promise<LoadDioxusTailwindResult | null> | null = null;

/**
 * Load the daemon's pinned `tailwindcss` compiler, cached per process.
 * Resolves `null` (graceful degradation) when the package is unavailable.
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
 * the `class:` candidates in `sourceRs`. Tailwind compilation (and its
 * preflight reset) runs only when candidates exist or a layer references
 * `tailwindcss`/`@theme`/`@utility`, so plain non-Tailwind components keep
 * browser defaults. Oversized compiler output degrades to the sanitized
 * concatenation — never a broken build.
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
  if (candidates.length === 0 && tailwindImports.length === 0 && !TAILWIND_LAYER_SIGNAL_PATTERN.test(css)) {
    return css;
  }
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
    const built = compiler.build(candidates);
    if (Buffer.byteLength(built, 'utf8') > MAX_COMPILED_CSS_BYTES) return css;
    return built;
  } catch {
    return css;
  }
}
