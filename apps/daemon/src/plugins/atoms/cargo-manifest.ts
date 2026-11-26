import { promises as fsp } from 'node:fs';
import path from 'node:path';

export interface CargoManifestSummary {
  name?: string;
  version?: string;
  description?: string;
  workspaceMembers?: string[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  workspaceDependencies?: Record<string, string>;
}

export type RustUiFramework =
  | 'dioxus' | 'leptos' | 'slint' | 'iced' | 'gpui' | 'egui' | 'freya' | 'makepad' | 'ratatui';

export type RustStyleSystem = 'tailwind' | 'css' | 'native-theme';

const MAX_WORKSPACE_MEMBERS = 24;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_STYLE_DIRECTORIES = 128;
const WORKSPACE_INHERITANCE = 'workspace';
const TOML_TOKEN = /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\r?\n|[^\s.#"'\[\]{},=]+|[^\s]/g;

// Cargo metadata only: keep strings opaque when grouping statements and
// ignore unrelated TOML values/tables instead of constructing a general AST.
function* statements(raw: string): Generator<string[]> {
  let tokens: string[] = [];
  let depth = 0;
  for (const [token] of raw.matchAll(TOML_TOKEN)) {
    if (token.startsWith('#')) continue;
    if (token.endsWith('\n')) {
      if (depth === 0 && tokens.length) {
        yield tokens;
        tokens = [];
      }
      continue;
    }
    if (token === '[' || token === '{') depth++;
    if (token === ']' || token === '}') depth = Math.max(0, depth - 1);
    tokens.push(token);
  }
  if (tokens.length) yield tokens;
}

function stringValue(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const quote = token[0];
  if (quote !== '"' && quote !== "'") return undefined;
  const multiline = token.startsWith(quote.repeat(3));
  const width = multiline ? 3 : 1;
  if (token.length < 2 * width || !token.endsWith(quote.repeat(width))) return undefined;
  let value = token.slice(width, -width);
  if (multiline) value = value.replace(/^\r?\n/, '');
  if (quote === "'") return value;
  return value.replace(/\\(?:[ \t]*\r?\n\s*|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([btnfr"\\]))/g, (escape, short, long, char) => {
    if (short || long) {
      const codePoint = Number.parseInt(short ?? long, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : escape;
    }
    return char ? ({ b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' } as Record<string, string>)[char]! : '';
  });
}

function keyPath(tokens: string[]): string[] {
  if (tokens.length % 2 === 0) return [];
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (i % 2 === 1) {
      if (token !== '.') return [];
    } else {
      const key = stringValue(token) ?? (/^[\w-]+$/.test(token) ? token : undefined);
      if (key === undefined) return [];
      parts.push(key);
    }
  }
  return parts;
}

function* commaSeparated(tokens: string[]): Generator<string[]> {
  let start = 0;
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === '[' || token === '{') depth++;
    if (token === ']' || token === '}') depth--;
    if (token === ',' && depth === 0) {
      yield tokens.slice(start, index);
      start = index + 1;
    }
  }
  if (start < tokens.length) yield tokens.slice(start);
}

function stringArray(tokens: string[]): string[] | undefined {
  if (tokens[0] !== '[' || tokens.at(-1) !== ']') return undefined;
  const values: string[] = [];
  for (const entry of commaSeparated(tokens.slice(1, -1))) {
    const value = entry.length === 1 ? stringValue(entry[0]) : undefined;
    if (value !== undefined) values.push(value);
  }
  return values;
}

function dependencySpec(fields: Map<string, string>): string {
  if (fields.has('version')) return fields.get('version')!;
  if (fields.get('workspace') === 'true') return WORKSPACE_INHERITANCE;
  if (fields.has('git')) return 'git:' + fields.get('git');
  if (fields.has('path')) return 'path:' + fields.get('path');
  return '*';
}

type DependencyTable = Map<string, { name: string; targeted: boolean; fields: Map<string, string> }>;

function parseManifest(raw: string): { summary: CargoManifestSummary; excludes: string[] } {
  const summary: CargoManifestSummary = { dependencies: {}, devDependencies: {} };
  const tables = {
    dependencies: new Map() as DependencyTable,
    'dev-dependencies': new Map() as DependencyTable,
    'build-dependencies': new Map() as DependencyTable,
    'workspace.dependencies': new Map() as DependencyTable,
  };
  let excludes: string[] = [];
  let section: string[] = [];
  for (const tokens of statements(raw)) {
    if (tokens[0] === '[') {
      section = tokens[1] === '[' ? ['[[array-table]]'] : keyPath(tokens.slice(1, -1));
      continue;
    }
    const eq = tokens.indexOf('=');
    if (eq < 1) continue;
    const key = keyPath(tokens.slice(0, eq));
    if (!key.length) continue;
    const fullKey = [...section, ...key];
    const value = tokens.slice(eq + 1);
    const field = fullKey[1];
    if (fullKey[0] === 'package' && fullKey.length === 2 &&
        (field === 'name' || field === 'version' || field === 'description')) {
      const str = value.length === 1 ? stringValue(value[0]) : undefined;
      if (str !== undefined) summary[field] = str;
      continue;
    }
    if (fullKey[0] === 'workspace' && fullKey.length === 2) {
      if (field === 'members') {
        const members = stringArray(value);
        if (members) summary.workspaceMembers = members;
      }
      if (field === 'exclude') excludes = stringArray(value) ?? [];
      continue;
    }

    const offset = fullKey[0] === 'target' ? 2 : fullKey[0] === 'workspace' ? 1 : 0;
    const tableName = offset === 1 ? 'workspace.' + fullKey[offset] : fullKey[offset];
    const name = fullKey[offset + 1];
    if (!tableName || !name || !Object.hasOwn(tables, tableName)) continue;
    const table = tables[tableName as keyof typeof tables];
    // A platform-specific declaration must not replace an unconditional one.
    const targeted = offset === 2;
    const tableKey = JSON.stringify(fullKey.slice(0, offset + 2));
    const fields = table.get(tableKey)?.fields ?? new Map<string, string>();
    table.set(tableKey, { name, targeted, fields });
    const setField = (field: string, tokens: string[]) => {
      if (tokens.length === 1) fields.set(field, stringValue(tokens[0]) ?? tokens[0]!);
    };
    if (fullKey.length === offset + 3) {
      setField(fullKey[offset + 2]!, value);
    } else if (fullKey.length === offset + 2) {
      if (value[0] === '{' && value.at(-1) === '}') {
        for (const pair of commaSeparated(value.slice(1, -1))) {
          if (pair[1] === '=') setField(stringValue(pair[0]) ?? pair[0]!, pair.slice(2));
        }
      } else {
        setField('version', value);
      }
    }
  }

  const toRecord = (table: DependencyTable): Record<string, string> => {
    const result = new Map<string, string>();
    for (const { name, targeted, fields } of table.values()) {
      // A renamed dependency still indicates the underlying UI crate.
      const crate = fields.get('package') ?? name;
      if (!targeted || !result.has(crate)) result.set(crate, dependencySpec(fields));
    }
    return Object.fromEntries(result);
  };
  summary.dependencies = { ...toRecord(tables['build-dependencies']), ...toRecord(tables.dependencies) };
  summary.devDependencies = toRecord(tables['dev-dependencies']);
  if (tables['workspace.dependencies'].size) {
    summary.workspaceDependencies = toRecord(tables['workspace.dependencies']);
  }
  return { summary, excludes };
}

export function parseCargoToml(raw: string): CargoManifestSummary {
  return parseManifest(raw).summary;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function resolveInside(root: string, candidate: string): Promise<string | undefined> {
  if (!inside(root, candidate)) return undefined;
  const real = await fsp.realpath(candidate).catch(() => undefined);
  return real && inside(root, real) ? real : undefined;
}

async function readMetadata(root: string, candidate: string): Promise<string | undefined> {
  const real = await resolveInside(root, candidate);
  if (!real) return undefined;
  const stat = await fsp.stat(real).catch(() => undefined);
  if (!stat?.isFile() || stat.size > MAX_METADATA_BYTES) return undefined;
  return fsp.readFile(real, 'utf8').catch(() => undefined);
}

// Expand at most one "*" within a path segment, never a recursive glob.
async function* memberPaths(root: string, member: string): AsyncGenerator<string> {
  if (!member || path.isAbsolute(member) || path.win32.isAbsolute(member)) return;
  const parts = member.split(/[/\\]/);
  if (parts.includes('..') || /[?\[\]]/.test(member)) return;
  const index = parts.findIndex((part) => part.includes('*'));
  if (index < 0) {
    yield path.join(root, ...parts);
    return;
  }
  if (member.indexOf('*') !== member.lastIndexOf('*')) return;
  const parent = await resolveInside(root, path.join(root, ...parts.slice(0, index)));
  if (!parent) return;
  const [prefix = '', suffix = ''] = parts[index]!.split('*');
  const entries = await fsp.readdir(parent, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !entry.name.endsWith(suffix) ||
        entry.name.length < prefix.length + suffix.length) continue;
    yield path.join(parent, entry.name, ...parts.slice(index + 1));
  }
}

function mergeDependencies(
  target: Record<string, string>,
  dependencies: Record<string, string>,
  workspaceDependencies: Record<string, string> | undefined,
): void {
  for (const [name, spec] of Object.entries(dependencies)) {
    const inherited = spec === WORKSPACE_INHERITANCE && workspaceDependencies &&
      Object.hasOwn(workspaceDependencies, name) ? workspaceDependencies[name]! : spec;
    if (Object.hasOwn(target, name) && target[name] !== WORKSPACE_INHERITANCE) continue;
    Object.defineProperty(target, name, { value: inherited, enumerable: true, writable: true, configurable: true });
  }
}

export async function readCargoManifest(repoPath: string): Promise<CargoManifestSummary | undefined> {
  const root = await fsp.realpath(repoPath).catch(() => undefined);
  if (!root) return undefined;
  const raw = await readMetadata(root, path.join(root, 'Cargo.toml'));
  if (raw === undefined) return undefined;
  const { summary, excludes } = parseManifest(raw);
  const excludedPaths = excludes.map((exclude) => path.resolve(root, exclude));
  const visited = new Set([root]);
  let remaining = MAX_WORKSPACE_MEMBERS;
  mergeDependencies(summary.dependencies, summary.dependencies, summary.workspaceDependencies);
  mergeDependencies(summary.devDependencies, summary.devDependencies, summary.workspaceDependencies);
  for (const member of summary.workspaceMembers ?? []) {
    for await (const dir of memberPaths(root, member)) {
      if (visited.has(dir) || excludedPaths.some((exclude) => inside(exclude, dir))) continue;
      visited.add(dir);
      const memberRaw = await readMetadata(root, path.join(dir, 'Cargo.toml'));
      if (memberRaw !== undefined) {
        const { dependencies, devDependencies } = parseCargoToml(memberRaw);
        mergeDependencies(summary.dependencies, dependencies, summary.workspaceDependencies);
        mergeDependencies(summary.devDependencies, devDependencies, summary.workspaceDependencies);
      }
      if (--remaining === 0) return summary;
    }
  }
  return summary;
}

const RUST_UI_FRAMEWORKS: ReadonlyArray<readonly [RustUiFramework, string[]]> = [
  ['dioxus', ['dioxus', 'dioxus-web', 'dioxus-desktop', 'dioxus-fullstack']],
  ['leptos', ['leptos']],
  ['slint', ['slint']],
  ['iced', ['iced']],
  ['gpui', ['gpui']],
  ['egui', ['eframe', 'egui']],
  ['freya', ['freya']],
  ['makepad', ['makepad-widgets', 'makepad_widgets']],
  ['ratatui', ['ratatui']],
];

export function detectRustUiFramework(cargo: CargoManifestSummary | undefined): RustUiFramework | undefined {
  if (!cargo) return undefined;
  const tables = [cargo.dependencies, cargo.devDependencies, cargo.workspaceDependencies];
  return RUST_UI_FRAMEWORKS.find(([, crates]) => crates.some(
    (crate) => tables.some((table) => table && Object.hasOwn(table, crate)),
  ))?.[0];
}

export async function detectRustStyleSystem(
  repoPath: string,
  cargo: CargoManifestSummary | undefined,
  pkgTailwind: boolean,
): Promise<RustStyleSystem | undefined> {
  if (pkgTailwind) return 'tailwind';
  const framework = detectRustUiFramework(cargo);
  const root = await fsp.realpath(repoPath).catch(() => undefined);
  let hasCss = false;
  if (root) {
    // Probe root, assets and other source dirs, including workspace layouts.
    // This is evidence discovery, not a second unbounded code-import walk.
    const dirs = [root];
    const ignored = new Set(['target', 'node_modules', 'dist', 'build', 'out', 'coverage', 'vendor']);
    for (let i = 0; i < dirs.length; i++) {
      const dir = dirs[i]!;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        if (entry.isDirectory() && dirs.length < MAX_STYLE_DIRECTORIES && !entry.name.startsWith('.') && !ignored.has(entry.name)) {
          dirs.push(path.join(dir, entry.name));
        }
        if (!entry.isFile()) continue;
        if (/^tailwind\.config\./i.test(entry.name)) return 'tailwind';
        if (/\.css$/i.test(entry.name)) hasCss = true;
        if (/^(?:input|tailwind)\.css$/i.test(entry.name)) {
          const css = await readMetadata(root, path.join(dir, entry.name));
          if (css && /@import\s*(['"])tailwindcss\1/.test(css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ''))) return 'tailwind';
        }
        if (entry.name === 'Dioxus.toml') {
          const config = await readMetadata(root, path.join(dir, entry.name));
          for (const tokens of statements(config ?? '')) {
            if (tokens.some((token) => /^tailwind(?:[_-]|$)/i.test(token) || /\btailwind\b/i.test(stringValue(token) ?? ''))) {
              return 'tailwind';
            }
          }
        }
      }
    }
  }
  if (framework === 'dioxus' || framework === 'leptos') return hasCss ? 'css' : undefined;
  return framework ? 'native-theme' : undefined;
}
