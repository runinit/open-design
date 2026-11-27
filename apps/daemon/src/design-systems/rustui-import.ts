import { lookup } from 'node:dns';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import path from 'node:path';

import { Agent } from 'undici';

import {
  importLocalDesignSystemProject,
  LocalDesignSystemImportError,
  type LocalDesignSystemImportOptions,
  type LocalDesignSystemImportResult,
} from './import.js';
import { wrapShadcnColorValue, type ShadcnFetchResponse } from './shadcn-import.js';

const FETCH_TIMEOUT_MS = 15_000;
const OVERALL_TIMEOUT_MS = 60_000;
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 100;
const MAX_TOTAL_FETCHES = 200;
const REGISTRY_DOCUMENTS = ['registry.json', 'components.json', 'rust-ui.json'];

export type ParsedRustUiReference =
  | { kind: 'url'; url: string; item?: string }
  | { kind: 'github'; owner: string; repo: string; item: string; ref?: string };

export type RustUiFetch = (
  url: string,
  init: { signal: AbortSignal; redirect: 'error' },
) => Promise<ShadcnFetchResponse>;

export type RustUiDesignSystemImportOptions = Pick<
  LocalDesignSystemImportOptions,
  'craftApplies' | 'importMode' | 'name' | 'now' | 'reservedIds'
> & {
  fetchImpl?: RustUiFetch;
  /**
   * Refuse loopback registry fetches aimed at this port (the daemon's own
   * HTTP server). Set by the route layer from the resolved listen port so
   * loopback imports cannot read the daemon's own GET API.
   */
  forbiddenLoopbackPort?: number;
  /**
   * Every loopback port a registry fetch may not target: the daemon API and
   * the web runtime that proxies `/api` to it (`OD_WEB_PORT`). Combined with
   * `forbiddenLoopbackPort`.
   */
  forbiddenLoopbackPorts?: Iterable<number>;
};

type RegistryDocument = Record<string, unknown>;
type ResolvedKit = {
  item: RegistryDocument;
  itemName: string;
  baseUrl: URL;
  registryUrl?: string;
  homepage: string | undefined;
  library: 'dioxus-components' | 'rust-ui';
};

export function parseRustUiReference(input: string): ParsedRustUiReference {
  const reference = input.trim();
  if (reference.startsWith('rust-ui:')) {
    const item = reference.slice('rust-ui:'.length);
    if (!isSegment(item)) throw badRequest('invalid rust-ui component or kit name');
    return { kind: 'github', owner: 'DioxusLabs', repo: 'dioxus-components', item };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(reference)) {
    const url = parseFetchableUrl(reference);
    if (!url.pathname.toLowerCase().endsWith('.json')) {
      throw badRequest('Rust UI registry URLs must point to a JSON document');
    }
    let item: string | undefined;
    if (url.hash) {
      try {
        item = decodeURIComponent(url.hash.slice(1));
      } catch {
        throw badRequest('invalid Rust UI registry URL fragment');
      }
      if (!isSegment(item)) throw badRequest('invalid Rust UI registry item name');
    }
    url.hash = '';
    return { kind: 'url', url: url.href, ...(item ? { item } : {}) };
  }
  const [repoPath, ref, ...extra] = reference.split('#');
  const [owner, repo, item, ...rest] = (repoPath ?? '').split('/');
  if (extra.length || rest.length || !isSegment(owner) || !isSegment(repo) || !isSegment(item)
      || (ref !== undefined && !ref.split('/').every(isSegment))) {
    throw badRequest('use rust-ui:<item>, <owner>/<repo>/<item>[#<ref>], or an https registry JSON URL');
  }
  return { kind: 'github', owner, repo, item, ...(ref ? { ref } : {}) };
}

export async function importRustUiDesignSystemProject(
  reference: string,
  tmpRoot: string,
  userDesignSystemsRoot: string,
  options: RustUiDesignSystemImportOptions = {},
): Promise<LocalDesignSystemImportResult> {
  const parsed = parseRustUiReference(reference);
  const directUrl = parsed.kind === 'url' ? new URL(parsed.url) : undefined;
  const fetchText = withFetchBudget(options.fetchImpl ?? defaultFetch,
    directUrl && isLoopbackHost(directUrl.hostname) ? directUrl.origin : undefined,
    new Set([
      ...(options.forbiddenLoopbackPort === undefined ? [] : [options.forbiddenLoopbackPort]),
      ...(options.forbiddenLoopbackPorts ?? []),
    ]));
  const kit = await resolveKit(parsed, fetchText);
  const now = options.now ?? new Date();
  const displayName = cleanText(kit.item.title) ?? kit.itemName.replace(/[-_]+/g, ' ');
  const description = cleanText(kit.item.description) ?? `Imported the ${displayName} component kit for Dioxus.`;

  const materializeRoot = path.join(tmpRoot, 'rustui-design-system-imports');
  await mkdir(materializeRoot, { recursive: true });
  const tempDir = await mkdtemp(path.join(materializeRoot, 'kit-'));
  try {
    await materializeKit(kit, tempDir, displayName, description, fetchText);
    return await importLocalDesignSystemProject(tempDir, userDesignSystemsRoot, {
      name: options.name ?? displayName,
      ...(options.reservedIds ? { reservedIds: options.reservedIds } : {}),
      ...(options.importMode ? { importMode: options.importMode } : {}),
      ...(options.craftApplies ? { craftApplies: options.craftApplies } : {}),
      now,
      source: {
        type: 'rust-ui',
        reference: reference.trim(),
        item: kit.itemName,
        importedAt: now.toISOString(),
        ...(kit.registryUrl ? { registryUrl: kit.registryUrl } : {}),
        ...(kit.homepage ? { homepage: kit.homepage } : {}),
      },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

type FetchText = (url: URL, limit: number, allowMissing?: boolean) => Promise<string | undefined>;

async function resolveKit(parsed: ParsedRustUiReference, fetchText: FetchText): Promise<ResolvedKit> {
  if (parsed.kind === 'url') {
    const url = new URL(parsed.url);
    const match = await findRegistryItem(url, parsed.item, fetchText);
    if (!match) throw badRequest(parsed.item
      ? `Rust UI registry has no usable item named "${parsed.item}"`
      : 'URL did not return a usable Rust UI registry item');
    return { ...match, library: 'rust-ui' };
  }

  const owner = parsed.owner;
  const officialDioxus = owner.toLowerCase() === 'dioxuslabs'
    && ['components', 'dioxus-components', 'dioxus-primitives'].includes(parsed.repo.toLowerCase());
  // The upstream components repository was renamed. Use its canonical name
  // for raw fetches rather than allowing a redirect.
  const repo = officialDioxus ? 'dioxus-components' : parsed.repo;
  const primitivesOnly = officialDioxus && parsed.repo.toLowerCase() === 'dioxus-primitives';
  const isRustUi = `${owner}/${repo}`.toLowerCase() === 'rust-ui/ui';
  const library = isRustUi ? 'rust-ui' : 'dioxus-components';
  const homepage = `https://github.com/${owner}/${repo}`;
  for (const ref of parsed.ref ? [parsed.ref] : ['main', 'master']) {
    const baseUrl = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/`);
    for (const file of REGISTRY_DOCUMENTS) {
      const match = await findRegistryItem(new URL(file, baseUrl), parsed.item, fetchText, true);
      if (match) return { ...match, library, homepage: match.homepage ?? homepage };
    }
    const files = await readRepoLayout(baseUrl, parsed.item, fetchText, { officialDioxus, primitivesOnly, isRustUi });
    if (files) return { item: { files }, itemName: parsed.item, baseUrl, library, homepage };
  }
  throw badRequest(`could not find Rust UI item "${parsed.item}" in ${owner}/${parsed.repo}`);
}

type RegistryMatch = Omit<ResolvedKit, 'library'>;

async function findRegistryItem(
  url: URL,
  itemName: string | undefined,
  fetchText: FetchText,
  allowMissing = false,
  visited = new Set<string>(),
  depth = 0,
): Promise<RegistryMatch | undefined> {
  if (depth > 4 || visited.has(url.href)) return undefined;
  visited.add(url.href);
  const raw = await fetchText(url, MAX_DOCUMENT_BYTES, allowMissing);
  if (raw === undefined) return undefined;
  const doc = parseDocument(raw, url);
  const entries = doc.items ?? doc.components;
  if (Array.isArray(entries) || Array.isArray(doc.include)) {
    if (!itemName) throw badRequest('append "#<item>" to select an item from this Rust UI registry index');
    const item = Array.isArray(entries)
      ? entries.find((entry: unknown) => isRecord(entry) && entry.name === itemName)
      : undefined;
    if (isRecord(item)) {
      if (isKit(item)) return registryMatch(item, itemName, url, doc.homepage);
      if (typeof item.url === 'string') {
        const match = await findRegistryItem(parseFetchableUrl(item.url, url), itemName, fetchText, false, visited, depth + 1);
        if (match) return { ...match, registryUrl: url.href, homepage: match.homepage ?? safeHomepage(doc.homepage) };
      }
    }
    if (Array.isArray(doc.include)) {
      if (doc.include.length > MAX_FILES) throw badRequest('Rust UI registry exceeds the include limit');
      for (const include of doc.include) {
        if (typeof include !== 'string' || !include) throw badRequest('invalid Rust UI registry include');
        const match = await findRegistryItem(parseFetchableUrl(include, url), itemName, fetchText, false, visited, depth + 1);
        if (match) return { ...match, registryUrl: url.href, homepage: match.homepage ?? safeHomepage(doc.homepage) };
      }
    }
    return undefined;
  }

  if (!isKit(doc) || (itemName && doc.name !== undefined && doc.name !== itemName)) return undefined;
  const name = itemName ?? (isSegment(doc.name) ? doc.name : path.posix.basename(url.pathname, '.json'));
  return registryMatch(doc, isSegment(name) ? name : 'rust-ui-kit', url);
}

function registryMatch(item: RegistryDocument, itemName: string, url: URL, homepage?: unknown): RegistryMatch {
  return { item, itemName, baseUrl: url, registryUrl: url.href, homepage: safeHomepage(item.homepage) ?? safeHomepage(homepage) };
}

function isKit(item: RegistryDocument): boolean {
  return isRecord(item.cssVars) || (Array.isArray(item.files) && item.files.length > 0);
}

async function readRepoLayout(
  baseUrl: URL,
  item: string,
  fetchText: FetchText,
  layout: { officialDioxus: boolean; primitivesOnly: boolean; isRustUi: boolean },
): Promise<Array<{ path: string; target?: string; content: string }> | undefined> {
  const moduleName = item.toLowerCase().replace(/-/g, '_');
  const componentPaths = layout.isRustUi
    ? [`app_crates/registry/src/ui/${moduleName}.rs`]
    : layout.primitivesOnly
      ? [`primitives/src/${moduleName}.rs`, `primitives/src/${moduleName}/mod.rs`]
      : [
          ...(layout.officialDioxus ? [`preview/src/components/${moduleName}/mod.rs`] : []),
          `src/components/${moduleName}/mod.rs`,
          `src/components/${moduleName}.rs`,
        ];
  for (const file of componentPaths) {
    const content = await fetchText(new URL(file, baseUrl), MAX_FILE_BYTES, true);
    if (content === undefined) continue;
    const dir = path.posix.dirname(file);
    const files: Array<{ path: string; target?: string; content: string }> = [{
      path: file,
      target: file.endsWith('/mod.rs') ? `${moduleName}/mod.rs` : `${moduleName}.rs`,
      content,
    }];
    const themes = layout.isRustUi
      ? ['tailwind.css']
      : [
          ...(layout.officialDioxus && !layout.primitivesOnly ? ['preview/assets/dx-components-theme.css'] : []),
          'theme.css', 'tokens.css', 'dx-components-theme.css', 'assets/dx-components-theme.css',
          'assets/theme.css', 'style.css', 'main.css', `${dir}/style.css`,
        ];
    for (const theme of new Set(themes)) {
      const css = await fetchText(new URL(theme, baseUrl), MAX_FILE_BYTES, true);
      if (css !== undefined) files.push({ path: theme, content: css });
    }
    return files;
  }
  return undefined;
}

async function materializeKit(
  kit: ResolvedKit, tempDir: string, displayName: string, description: string, fetchText: FetchText,
): Promise<void> {
  const files = kit.item.files ?? [];
  if (!Array.isArray(files) || files.length > MAX_FILES) {
    throw badRequest(`Rust UI registry files must be an array of at most ${MAX_FILES} entries`);
  }
  const used = new Set<string>();
  const sources = files.flatMap((file: unknown) => {
    if (!isRecord(file)) throw badRequest('invalid Rust UI registry file entry');
    const from = file.path === undefined ? undefined : safeRelativePath(file.path);
    const destination = safeRelativePath(file.target === '' ? from : (file.target ?? from));
    const ext = path.posix.extname(destination).toLowerCase();
    // No remote binary/JS assets: only Rust/Slint and CSS are inputs here.
    if (!['.rs', '.slint', '.css'].includes(ext)) return [];
    const componentPath = destination.replace(/^(?:src\/)?components\//, '');
    const componentModule = componentPath.toLowerCase() === 'mod.rs'
      ? `${safeRelativePath(kit.itemName)}/${componentPath}`
      : componentPath;
    const target = ext === '.css' ? destination : `components/${componentModule}`;
    const key = target.toLowerCase();
    if ([...used].some((other) => other === key || other.startsWith(key + '/') || key.startsWith(other + '/'))) {
      throw badRequest(`conflicting Rust UI registry file destination: ${target}`);
    }
    used.add(key);
    const content = typeof file.content === 'string' ? file.content : undefined;
    if (content === undefined && !from) throw badRequest(`Rust UI registry file ${target} has no source`);
    return [{ from, target, content }];
  });
  const css = renderSourceCss(kit.item.cssVars);
  if (!css && sources.length === 0) throw badRequest('Rust UI registry item has no supported source files or CSS variables');
  if (css) {
    assertSize(css, MAX_FILE_BYTES, 'Rust UI generated tokens.css');
    await writeFile(path.join(tempDir, 'tokens.css'), css, 'utf8');
  }
  for (const { from, target, content } of sources) {
    const text = content ?? await fetchText(new URL(from!.split('/').map(encodeURIComponent).join('/'), kit.baseUrl), MAX_FILE_BYTES);
    if (text === undefined) throw badRequest(`Rust UI registry file ${target} was not found`);
    assertSize(text, MAX_FILE_BYTES, `Rust UI registry file ${target}`);
    const destination = path.join(tempDir, 'rust-ui-files', target);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, text, { encoding: 'utf8', flag: 'wx' });
  }

  const deps = kit.library === 'rust-ui' ? ['dioxus', 'rust-ui'] : ['dioxus', 'dioxus-primitives'];
  // Metadata for the local scanner only; Cargo is never invoked.
  const crateName = kit.itemName.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const cargo = ['[package]', `name = ${JSON.stringify(crateName)}`, `description = ${JSON.stringify(description)}`,
    '', '[dependencies]', ...deps.map((dep) => `${dep} = "*"`), ''].join('\n');
  const readme = [`# ${displayName}`, '', description, '',
    `Use with Dioxus and ${kit.library} components. Preserve the component styles and theme tokens.`,
    'The source snippets are evidence, not a standalone Rust crate.', ''].join('\n');
  await Promise.all([
    writeFile(path.join(tempDir, 'README.md'), readme, 'utf8'),
    writeFile(path.join(tempDir, 'Cargo.toml'), cargo, 'utf8'),
  ]);
}

function renderSourceCss(cssVars: unknown): string {
  if (cssVars === undefined) return '';
  if (!isRecord(cssVars)) throw badRequest('Rust UI cssVars must be an object');
  const declarations = (names: string[]) => {
    const values = new Map<string, string>();
    for (const group of names) {
      const vars = cssVars[group];
      if (vars === undefined) continue;
      if (!isRecord(vars)) throw badRequest(`Rust UI cssVars.${group} must be an object`);
      for (const [key, value] of Object.entries(vars)) {
        const name = `--${key.replace(/^--/, '')}`;
        if (!/^--[a-z0-9_-]+$/i.test(name) || !['string', 'number'].includes(typeof value)
            || /[;{}<>\r\n\\]|\/\*/.test(String(value))) {
          throw badRequest('invalid Rust UI CSS variable declaration');
        }
        values.set(name, wrapShadcnColorValue(String(value)));
      }
    }
    return [...values].map(([name, value]) => `  ${name}: ${value};`).join('\n');
  };
  const light = declarations(['theme', 'light']);
  const dark = declarations(['dark']);
  return [light && `:root {\n${light}\n}\n`, dark && `.dark {\n${dark}\n}\n`].filter(Boolean).join('\n');
}

function safeRelativePath(value: unknown): string {
  // Use the same rules on every platform: no absolute paths, parent traversal,
  // drive letters, NTFS alternate streams or Windows reserved device names.
  if (typeof value !== 'string' || value.length > 240
      || !value.split('/').every((part) => isSegment(part) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    throw badRequest('Rust UI registry file has an unsafe or missing path');
  }
  return value;
}

function isSegment(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(value) && !value.endsWith('.');
}

function withFetchBudget(fetchImpl: RustUiFetch, loopbackOrigin: string | undefined, forbiddenLoopbackPorts: ReadonlySet<number>): FetchText {
  const deadline = performance.now() + OVERALL_TIMEOUT_MS;
  let requests = 0;
  return async (url, limit, allowMissing) => {
    const safeUrl = parseFetchableUrl(url.href);
    if (isLoopbackHost(safeUrl.hostname) && safeUrl.origin !== loopbackOrigin) {
      throw badRequest('a registry may not fetch a different loopback origin');
    }
    const port = safeUrl.port ? Number(safeUrl.port) : safeUrl.protocol === 'https:' ? 443 : 80;
    if (forbiddenLoopbackPorts.has(port) && isLoopbackHost(safeUrl.hostname)) {
      throw badRequest('a registry may not fetch the daemon loopback port');
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw badRequest('Rust UI import exceeded its overall time budget');
    if (++requests > MAX_TOTAL_FETCHES) throw badRequest(`Rust UI import exceeded its ${MAX_TOTAL_FETCHES}-request budget`);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(badRequest(remaining <= FETCH_TIMEOUT_MS
          ? 'Rust UI import exceeded its overall time budget'
          : `timed out fetching ${safeUrl.href}`));
        controller.abort();
      }, Math.min(remaining, FETCH_TIMEOUT_MS));
    });
    try {
      return await Promise.race([timeout, (async () => {
        const response = await fetchImpl(safeUrl.href, { signal: controller.signal, redirect: 'error' });
        if (response.status === 404 && allowMissing) return undefined;
        if (!response.ok) throw badRequest(`could not fetch ${safeUrl.href}: HTTP ${response.status}`);
        return await readBounded(response, limit, safeUrl.href, controller.signal);
      })()]);
    } catch (err) {
      if (err instanceof LocalDesignSystemImportError) throw err;
      throw badRequest(`could not fetch ${safeUrl.href}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}

async function readBounded(
  response: ShadcnFetchResponse, limit: number, label: string, signal: AbortSignal,
): Promise<string> {
  if (Number(response.headers?.get('content-length')) > limit) throw sizeError(label, limit);
  if (!response.body) {
    const text = await response.text();
    assertSize(text, limit, label);
    return text;
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size).toString('utf8');
      size += value.byteLength;
      if (size > limit) {
        cancel();
        throw sizeError(label, limit);
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function assertSize(text: string, limit: number, label: string): void {
  if (Buffer.byteLength(text) > limit) throw sizeError(label, limit);
}

function sizeError(label: string, limit: number): LocalDesignSystemImportError {
  return badRequest(`${label} exceeds the ${limit}-byte limit`);
}

const blockedV4 = new BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blockedV4.addSubnet(subnet, prefix, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [subnet, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) blockedV6.addSubnet(subnet, prefix, 'ipv6');

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function isPublicIp(ip: string): boolean {
  switch (isIP(ip)) {
    case 4: return !blockedV4.check(ip, 'ipv4');
    case 6: return globalV6.check(ip, 'ipv6') && !blockedV6.check(ip, 'ipv6');
    default: return false;
  }
}

function parseFetchableUrl(raw: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw badRequest('invalid Rust UI registry URL');
  }
  if (url.username || url.password) throw badRequest('Rust UI registry URLs cannot contain credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:' && isLoopbackHost(host)) return url;
  if (url.protocol !== 'https:') throw badRequest('Rust UI registry URLs require HTTPS except for loopback');
  if (isIP(host) && !isLoopbackHost(host) && !isPublicIp(host)) {
    throw badRequest('Rust UI registry URL points at a non-public IP address');
  }
  return url;
}

/**
 * DNS-level SSRF gate: every address a registry hostname resolves to must be
 * permitted. `localhost` may only resolve to loopback; any other hostname
 * must resolve exclusively to public IPs (no private IPv4, IPv4-mapped IPv6,
 * ULA/link-local, documentation, or multicast ranges).
 */
export function registryAddressesAllowed(
  hostname: string,
  addresses: ReadonlyArray<{ address: string }>,
): boolean {
  if (addresses.length === 0) return false;
  const permitted = hostname === 'localhost' ? isLoopbackHost : isPublicIp;
  return addresses.every(({ address }) => permitted(address));
}

export function createValidatingLookup(dnsLookup: typeof lookup = lookup): LookupFunction {
  // Validate the exact address passed on to the socket, not a separate DNS
  // preflight. The only local hostname admitted here is explicitly selected by
  // the caller, and it must resolve to loopback.
  const validatingLookup: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 0);
      if (!registryAddressesAllowed(hostname, addresses)) {
        return callback(new Error('Rust UI registry host resolved to a prohibited address'), '', 0);
      }
      const first = addresses[0]!;
      if (options.all) return callback(null, addresses);
      return callback(null, first.address, first.family);
    });
  };
  return validatingLookup;
}
const validatingLookup = createValidatingLookup();
const dispatcher = new Agent({ connect: { lookup: validatingLookup } });

const defaultFetch: RustUiFetch = (url, init) => {
  // The Undici version used by global fetch and the workspace dependency
  // disagree on the extension's TypeScript type, not its runtime shape.
  const request: RequestInit = { ...init };
  (request as { dispatcher?: unknown }).dispatcher = dispatcher;
  return fetch(url, request);
};

function parseDocument(raw: string, url: URL): RegistryDocument {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw badRequest(`Rust UI registry document at ${url.href} is not valid JSON`);
  }
  if (!isRecord(value)) throw badRequest(`Rust UI registry document at ${url.href} must be an object`);
  return value;
}

function safeHomepage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return parseFetchableUrl(value).href;
  } catch {
    return undefined;
  }
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[<>]/g, '').trim().slice(0, 500) || undefined;
}

function isRecord(value: unknown): value is RegistryDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badRequest(message: string): LocalDesignSystemImportError {
  return new LocalDesignSystemImportError('BAD_REQUEST', message);
}
