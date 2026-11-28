import type { HighlighterGeneric } from 'shiki';

let highlighterPromise: Promise<HighlighterGeneric<any, any>> | null = null;

const cache = new Map<string, string>();
const CACHE_MAX = 128;

const WANTED_LANGS = [
  'javascript', 'typescript', 'tsx', 'jsx', 'html', 'css', 'json',
  'python', 'bash', 'shell', 'markdown', 'yaml', 'sql', 'rust',
  'go', 'java', 'c', 'cpp', 'swift', 'ruby', 'php', 'diff',
  'toml', 'xml', 'graphql', 'dockerfile', 'wgsl',
];

// Closest loaded grammar for languages outside `shiki/bundle/web`, so every
// documented alias highlights instead of throwing at highlighter creation or
// degrading to unhighlighted output. Each target must be a grammar the web
// bundle ships (or the special plain `text`); the suite pins this.
const LANG_FALLBACKS: Record<string, string> = {
  diff: 'text',
  dockerfile: 'bash',
  go: 'c',
  ruby: 'python',
  rust: 'cpp',
  slint: 'css',
  swift: 'cpp',
  toml: 'yaml',
};

export function resolveHighlightLanguage(lang: string): string {
  return LANG_FALLBACKS[lang] ?? lang;
}

function getHighlighter(): Promise<HighlighterGeneric<any, any>> {
  if (!highlighterPromise) {
    highlighterPromise = import('shiki/bundle/web').then(({ bundledLanguages, createHighlighter }) =>
      createHighlighter({
        themes: ['github-light-default', 'github-dark-default'],
        // `createHighlighter` throws for any name outside the bundle, so only
        // request grammars the web bundle actually ships; the rest resolve
        // through LANG_FALLBACKS (or degrade to unhighlighted output).
        langs: WANTED_LANGS.filter((lang) => lang in bundledLanguages),
      }),
    );
  }
  return highlighterPromise;
}

function isDarkMode(): boolean {
  if (typeof document === 'undefined') return false;
  const theme = document.documentElement.getAttribute('data-theme');
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export async function highlightCode(code: string, lang: string): Promise<string> {
  const resolved = resolveHighlightLanguage(lang);
  const dark = isDarkMode();
  const cacheKey = `${dark ? 'd' : 'l'}:${resolved}:${code}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const highlighter = await getHighlighter();
  const loadedLangs = highlighter.getLoadedLanguages();
  // The special plain `text` needs no grammar; anything else must be loaded.
  if (resolved !== 'text' && !loadedLangs.includes(resolved as any)) {
    return '';
  }

  let html: string;
  try {
    html = highlighter.codeToHtml(code, {
      lang: resolved,
      theme: dark ? 'github-dark-default' : 'github-light-default',
    });
  } catch {
    return '';
  }

  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(cacheKey, html);
  return html;
}
