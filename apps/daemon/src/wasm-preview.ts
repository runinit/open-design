import path from 'node:path';
import { load } from 'cheerio';

export function isTrunkSourceHtmlEntry(html: string): boolean {
  return /\bdata-trunk\b/i.test(html) && load(html, {}, false)('link[data-trunk]').length > 0;
}

const wasmBundleFolder = /^(?:assets|wasm)\//;
const trunkFlatAsset = /^[\w.-]+\.(?:wasm|m?js|css|ico|svg|png|jpe?g|webp|woff2?|ttf)(?:[?#].*)?$/i;
const trunkBuiltSignal = /\bTrunkApplicationStarted\b/;

function rewriteAssetUrl(
  url: string,
  prefix: string,
  allowFlatAsset: boolean,
  allowRelative: boolean,
): string {
  if (url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (!url.startsWith('/') && !allowRelative) return url;
  const asset = url.replace(/^\/?(?:\.\/)?/, '');
  return wasmBundleFolder.test(asset) || (allowFlatAsset && trunkFlatAsset.test(asset))
    ? prefix + asset
    : url;
}

/** Rebase generated HTML references without reserializing the document or its scripts. */
export function rewriteWasmBundleAssetUrlsForPreview(html: string, prefix = ''): string {
  const $ = load(html, { sourceCodeLocationInfo: true }, false);
  // Trunk normally writes hashed JS/CSS and WASM at the bundle root, not under
  // assets/ or wasm/. A nonempty prefix relocates a substituted Trunk build.
  const allowFlatAsset = prefix !== '' || trunkBuiltSignal.test(html);
  const edits: { start: number; end: number; text: string }[] = [];
  function edit(start: number, end: number, rewrite: (source: string) => string) {
    const source = html.slice(start, end);
    const text = rewrite(source);
    if (text !== source) edits.push({ start, end, text });
  }

  $('[href], [src], script').each((_index, node) => {
    const location = node.sourceCodeLocation;
    if (!location?.startTag) return;
    const attributes = 'attrs' in location
      ? location.attrs as Record<string, { startOffset: number; endOffset: number }>
      : undefined;
    for (const name of ['href', 'src']) {
      const attr = attributes?.[name];
      if (!attr || node.name === 'base') continue;
      const relocate = prefix !== '' && (name === 'src' || node.name === 'link');
      edit(attr.startOffset, attr.endOffset, (source) => source.replace(
        /^([^=\s]+\s*=\s*["']?\s*)([^"'\s]+)/,
        (_match, assignment: string, url: string) =>
          assignment + rewriteAssetUrl(url, prefix, allowFlatAsset, relocate),
      ));
    }

    const type = ($(node).attr('type') ?? '').trim().toLowerCase();
    if (node.name !== 'script' || !['', 'module', 'text/javascript', 'application/javascript'].includes(type)) return;
    edit(location.startTag.endOffset, location.endTag?.startOffset ?? html.length, (source) =>
      // Match ordinary string literals in generated bootstrap code; do not
      // rewrite comments, template expressions, or non-executable script data.
      source.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/g,
        (match, literal: string | undefined) => {
          if (!literal) return match;
          const url = literal.slice(1, -1);
          // ES module specifiers, unlike HTML URLs, need a leading './'.
          const rewritten = rewriteAssetUrl(url, './' + prefix, allowFlatAsset, prefix !== '');
          return literal[0] + rewritten + literal[0];
        },
      ));
  });

  let cursor = 0;
  const chunks = [];
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    chunks.push(html.slice(cursor, start), text);
    cursor = end;
  }
  chunks.push(html.slice(cursor));
  return chunks.join('');
}

export async function maybeResolveWasmPreviewHtml({
  file,
  projectId,
  relPath,
  metadata,
  projectsRoot,
  readProjectFile,
}: {
  file: { mime: string; buffer: Buffer };
  projectId: string;
  relPath: string;
  metadata?: unknown;
  projectsRoot: string;
  readProjectFile: (projectsRoot: string, projectId: string, relPath: string, metadata?: unknown) => Promise<{ buffer: Buffer }>;
}): Promise<Buffer | string> {
  if (!/^text\/html(?:;|$)/i.test(file.mime)) return file.buffer;
  const html = file.buffer.toString('utf8');
  if (isTrunkSourceHtmlEntry(html)) {
    const distEntry = path.posix.join(path.posix.dirname(relPath.replace(/\\/g, '/')), 'dist/index.html');
    // dist/ and target/ are ignored by listing and watching, not by direct
    // project reads. Keep the existing path, realpath, and imported-folder
    // visibility checks for both this read and later preview asset requests.
    const dist = await readProjectFile(projectsRoot, projectId, distEntry, metadata).catch(() => null);
    return dist ? rewriteWasmBundleAssetUrlsForPreview(dist.buffer.toString('utf8'), 'dist/') : file.buffer;
  }
  if (!/\.wasm\b|\/(?:\.\/)?wasm\//i.test(html) && !trunkBuiltSignal.test(html)) return file.buffer;
  const rewritten = rewriteWasmBundleAssetUrlsForPreview(html);
  return rewritten === html ? file.buffer : rewritten;
}
