// Extract literal palette colors from Rust UI source and Slint markup. This is
// a text scan (also suitable for snippets in DESIGN.md), not a Rust evaluator.

export type RustColorFramework = 'gpui' | 'iced' | 'egui' | 'slint';

export interface RustColorToken {
  name: string;
  hex: string;
  framework: RustColorFramework;
  line: number;
}

const CALL_HEAD = [
  /(?:(?<gpuiPath>gpui\s*::\s*)?(?<gpui>rgba?|hsla))/,
  /(?:iced\s*::\s*)?Color\s*::\s*(?<iced>from_rgba?8?)/,
  /(?<icedMacro>(?:iced\s*::\s*)?color\s*!)/,
  /(?:(?:egui|epaint)\s*::\s*)?Color32\s*::\s*(?<egui>from_rgb|from_rgba_(?:unmultiplied|premultiplied)|from_hex|from_gray)/,
  /(?:Colors|Palette)\s*::\s*rgb/,
].map((pattern) => pattern.source).join('|');
const SLINT_HEX_BINDING = /(?<slintField>[A-Za-z_][\w-]{0,127})[ \t]*:[ \t]*(?<slintHex>#[0-9a-fA-F]{3,8})(?=[ \t]*;)/;
const COLOR_START_RE = new RegExp(
  '(?<![\\w:.-])(?:(?:' + CALL_HEAD + ')\\s*\\(|' + SLINT_HEX_BINDING.source + ')',
  'gu',
);

function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

function byteHex(value: number): string {
  return Math.round(clamp(value, 255)).toString(16).padStart(2, '0');
}

/** Build #rrggbb from RGB byte values (0..255). */
export function rgbBytesToHex(r: number, g: number, b: number): string {
  return '#' + byteHex(r) + byteHex(g) + byteHex(b);
}

/** Build #rrggbb from RGB unit values (0..1). */
export function rgbUnitToHex(r: number, g: number, b: number): string {
  return rgbBytesToHex(r * 255, g * 255, b * 255);
}

/** Convert GPUI's unit HSL (lightness, not brightness/value) to #rrggbb. */
export function hslUnitToHex(h: number, s: number, l: number): string {
  const hue = ((h % 1) + 1) % 1 * 12;
  const lightness = clamp(l, 1);
  const amplitude = clamp(s, 1) * Math.min(lightness, 1 - lightness);
  function channel(offset: number): number {
    const k = (hue + offset) % 12;
    return lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  }
  return rgbUnitToHex(channel(0), channel(8), channel(4));
}

function packedHexDigits(literal: string): string | undefined {
  return /^0x([0-9a-f_]+)(?:u32)?$/i.exec(literal.trim())?.[1]?.replace(/_/g, '').toLowerCase();
}

/** Read a packed Rust hex literal in RRGGBB or RRGGBBAA order, dropping alpha. */
export function u32HexToRgbHex(hexLiteral: string): string | null {
  const digits = packedHexDigits(hexLiteral);
  return digits?.length === 6 || digits?.length === 8 ? '#' + digits.slice(0, 6) : null;
}

/**
 * Un-premultiply `Color32::from_rgba_premultiplied` bytes back to straight
 * RGB. Channels are stored as `round(c * a / 255)`, so the inverse is
 * `round(c * 255 / a)` clamped to a byte. A zero alpha carries no color
 * information and maps to black; a full alpha needs no rescaling.
 */
export function premultipliedRgbaBytesToHex(r: number, g: number, b: number, a: number): string {
  if (!(a > 0)) return rgbBytesToHex(0, 0, 0);
  if (a >= 255) return rgbBytesToHex(r, g, b);
  const unpremultiply = (channel: number): number => Math.min(255, Math.round((channel * 255) / a));
  return rgbBytesToHex(unpremultiply(r), unpremultiply(g), unpremultiply(b));
}

function hashHexToRgbHex(literal: string): string | null {
  const digits = literal.slice(1).toLowerCase();
  if (digits.length === 6 || digits.length === 8) return '#' + digits.slice(0, 6);
  if (digits.length === 3 || digits.length === 4) {
    return '#' + [...digits.slice(0, 3)].map((digit) => digit.repeat(2)).join('');
  }
  return null;
}

function parseNumber(literal: string): number {
  const text = literal.trim().replace(/\s+as\s+f(?:32|64)$/, '');
  const integer = text.replace(/_?[ui](?:8|16|32|64|128|size)$/, '');
  if (/^[+-]?0x[0-9a-f_]+$/i.test(integer)) {
    return Number.parseInt(integer.replace(/_/g, ''), 16);
  }
  const decimal = text.replace(/_?(?:f32|f64|[ui](?:8|16|32|64|128|size))$/, '');
  if (!/^[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?$/.test(decimal)) {
    return Number.NaN;
  }
  return Number(decimal.replace(/_/g, ''));
}

/** Read a numeric literal or one division, e.g. 0xF4 as f32 / 255.0. */
function numericArgs(args: string[], count: number): number[] | null {
  if (args.length !== count) return null;
  const values = args.map((arg) => {
    const parts = arg.split('/');
    const numerator = parseNumber(parts[0]!);
    if (parts.length === 1) return numerator;
    const denominator = parts.length === 2 ? parseNumber(parts[1]!) : Number.NaN;
    return Number.isFinite(denominator) ? numerator / denominator : Number.NaN;
  });
  return values.every(Number.isFinite) ? values : null;
}

function rgbArgs(args: string[], count: number, convert: typeof rgbUnitToHex): string | null {
  const values = numericArgs(args, count);
  return values ? convert(values[0]!, values[1]!, values[2]!) : null;
}

type Binding = { name: string; slintProperty?: boolean };

function skipSpacesBack(source: string, i: number): number {
  while (i >= 0 && (source[i] === ' ' || source[i] === '\t')) i--;
  return i;
}

function skipSpacesForward(source: string, j: number): number {
  while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j++;
  return j;
}

/** Read an identifier (letters, digits, `_`, `-`) backward ending at `i`. */
function readIdentBack(source: string, i: number): { name: string; next: number } {
  const end = i;
  while (i >= 0) {
    const code = source.charCodeAt(i);
    const ident = (code >= 48 && code <= 57) || (code >= 65 && code <= 90)
      || code === 95 || (code >= 97 && code <= 122) || code === 45;
    if (!ident) break;
    i--;
  }
  return { name: source.slice(i + 1, end + 1), next: i };
}

/** Read an ASCII-word (letters, `_`) backward ending at `i`. */
function readWordBack(source: string, i: number): { word: string; next: number } {
  const end = i;
  while (i >= 0) {
    const code = source.charCodeAt(i);
    if (!((code >= 65 && code <= 90) || code === 95 || (code >= 97 && code <= 122))) break;
    i--;
  }
  return { word: source.slice(i + 1, end + 1), next: i };
}

function parseDeclarationAt(source: string, j: number): string | null {
  j = skipSpacesForward(source, j);
  if (source.startsWith('mut', j) && !/[\w]/.test(source[j + 3] ?? '')) {
    j = skipSpacesForward(source, j + 3);
  }
  const first = source[j] ?? '';
  if (!/[A-Za-z_]/.test(first)) return null;
  let k = j + 1;
  while (k < source.length && /[\w]/.test(source[k]!)) k++;
  const name = source.slice(j, k);
  k = skipSpacesForward(source, k);
  if (source[k] === '=') return k === source.length - 1 ? name : null;
  if (source[k] !== ':') return null;
  // Typed declaration (`const NAME: Type =`): the old grammar allowed any
  // `[^=;{}]+` type, so scan forward to the trailing `=` with the same bar.
  const typeText = source.slice(k + 1, source.length - 1);
  if (!typeText || /[=;{}]/.test(typeText)) return null;
  return name;
}

/** Parse `const`/`static`/`let` NAME (`: Type`)? `=` ending at the window end. */
function declarationName(source: string): string | null {
  // Collect every whole-word keyword occurrence, latest first, so an earlier
  // `let` in a dead statement cannot shadow the binding nearest the call.
  const starts: number[] = [];
  for (const keyword of ['const', 'static', 'let']) {
    let from = source.length;
    while (from >= 0) {
      const at = source.lastIndexOf(keyword, from);
      if (at < 0) break;
      from = at - 1;
      const before = at > 0 ? source[at - 1]! : '';
      const after = at + keyword.length < source.length ? source[at + keyword.length]! : '';
      if (/[\w]/.test(before) || /[\w]/.test(after)) continue;
      starts.push(at + keyword.length);
    }
  }
  starts.sort((a, b) => b - a);
  for (const start of starts) {
    const name = parseDeclarationAt(source, start);
    if (name !== null) return name;
  }
  return null;
}

/** Parse `property <color|brush> NAME :` ending at the window end. */
function slintPropertyName(source: string): string | null {
  let i = skipSpacesBack(source, source.length - 2);
  const ident = readIdentBack(source, i);
  if (!/^[A-Za-z_][\w-]*$/.test(ident.name)) return null;
  i = skipSpacesBack(source, ident.next);
  if (source[i] !== '>') return null;
  i = skipSpacesBack(source, i - 1);
  const kind = readWordBack(source, i);
  if (kind.word !== 'color' && kind.word !== 'brush') return null;
  i = skipSpacesBack(source, kind.next);
  if (source[i] !== '<') return null;
  i = skipSpacesBack(source, i - 1);
  const property = readWordBack(source, i);
  if (property.word !== 'property') return null;
  if (property.next >= 0 && /[\w]/.test(source[property.next]!)) return null;
  return ident.name;
}

/** Parse a trailing `NAME :` field binding (struct literal or Slint element). */
function fieldName(source: string): string {
  const i = skipSpacesBack(source, source.length - 2);
  const ident = readIdentBack(source, i);
  if (!/^[A-Za-z_][\w-]*$/.test(ident.name)) return '';
  // A `:` (the `::` path separator) directly before the name is not a field.
  if (ident.next >= 0 && /[:\w-]/.test(source[ident.next]!)) return '';
  return ident.name;
}

function bindingBefore(prefix: string): Binding {
  // Linear backward scan over the caller-bounded, same-line window: find a
  // trailing `=`/`:` and walk back to the bound identifier. No nested
  // quantifiers, so long modifier or annotation runs stay linear.
  const source = prefix.replace(/[\x60 \t]+$/, '');
  if (!source) return { name: '' };
  const ender = source[source.length - 1]!;
  if (ender !== '=' && ender !== ':') return { name: '' };
  if (source.length > 1) {
    const before = source[source.length - 2]!;
    // `==`, `=>`, `>=`, `<=`, `!=`, `:=`, `::` never bind a color name.
    if (ender === '=' && (before === '=' || before === '>' || before === '<' || before === '!' || before === ':')) {
      return { name: '' };
    }
    if (ender === ':' && before === ':') return { name: '' };
  }
  if (ender === '=') {
    const name = declarationName(source);
    return { name: name ?? '' };
  }
  const property = slintPropertyName(source);
  if (property !== null) return { name: property, slintProperty: true };
  return { name: fieldName(source) };
}

function parseCall(
  call: Record<string, string>,
  args: string[],
  binding: Binding,
): Pick<RustColorToken, 'framework' | 'hex'> | null {
  let framework: RustColorFramework;
  let hex: string | null;
  if (call.gpui) {
    if (call.gpui === 'rgb' && !call.gpuiPath && binding.slintProperty && args.length === 3) {
      framework = 'slint';
      hex = rgbArgs(args, 3, rgbBytesToHex);
    } else {
      framework = 'gpui';
      if (call.gpui === 'hsla') {
        hex = rgbArgs(args, 4, hslUnitToHex);
      } else {
        const digits = args.length === 1 ? packedHexDigits(args[0]!) : undefined;
        hex = digits?.length === (call.gpui === 'rgb' ? 6 : 8) ? '#' + digits.slice(0, 6) : null;
      }
    }
  } else if (call.icedMacro) {
    framework = 'iced';
    // `iced::color!` only accepts 6-hex RGB literals (0xRRGGBB). An 8-hex
    // literal (0xRRGGBBAA) is a compile error upstream, so never claim it.
    const digits = args.length === 1 ? packedHexDigits(args[0]!) : undefined;
    hex = digits?.length === 6 ? '#' + digits : null;
  } else if (call.iced) {
    framework = 'iced';
    hex = rgbArgs(
      args,
      call.iced.startsWith('from_rgba') ? 4 : 3,
      call.iced.endsWith('8') ? rgbBytesToHex : rgbUnitToHex,
    );
  } else if (call.egui) {
    framework = 'egui';
    if (call.egui === 'from_hex') {
      const literal = args.length === 1 ? /^"(#[0-9a-f]{6}(?:[0-9a-f]{2})?)"$/i.exec(args[0]!)?.[1] : undefined;
      hex = literal ? hashHexToRgbHex(literal) : null;
    } else if (call.egui === 'from_gray') {
      const gray = numericArgs(args, 1)?.[0];
      hex = gray === undefined ? null : rgbBytesToHex(gray, gray, gray);
    } else if (call.egui === 'from_rgba_premultiplied') {
      const values = numericArgs(args, 4);
      hex = values ? premultipliedRgbaBytesToHex(values[0]!, values[1]!, values[2]!, values[3]!) : null;
    } else {
      hex = rgbArgs(args, call.egui === 'from_rgb' ? 3 : 4, rgbBytesToHex);
    }
  } else {
    framework = 'slint';
    hex = rgbArgs(args, 3, rgbBytesToHex);
  }
  return hex ? { hex, framework } : null;
}

/**
 * Find literal palette colors, preserving source order and the 1-based line
 * where each constructor or Slint binding starts. Anonymous colors have an
 * empty name. Optional match spans let evidence collection avoid counting a
 * parsed constructor's inner CSS-like literals a second time.
 */
export function extractRustColors(
  raw: string,
  onMatch?: (start: number, end: number) => void,
): RustColorToken[] {
  // Fixed constructor heads and bounded argument/name windows prevent the
  // global scan from retrying an unbounded prefix at each candidate.
  const argsRe = /([^()]{0,512})\)/y;
  const tokens: RustColorToken[] = [];
  let line = 1;
  let lineStart = 0;
  let nextNewline = raw.indexOf('\n');

  for (const match of raw.matchAll(COLOR_START_RE)) {
    while (nextNewline !== -1 && nextNewline < match.index) {
      line += 1;
      lineStart = nextNewline + 1;
      nextNewline = raw.indexOf('\n', lineStart);
    }
    const call = match.groups!;
    const headEnd = match.index + match[0].length;
    if (call.slintHex) {
      const hex = hashHexToRgbHex(call.slintHex);
      if (!hex) continue;
      tokens.push({ name: call.slintField!, framework: 'slint', hex, line });
      onMatch?.(match.index, headEnd);
      continue;
    }
    argsRe.lastIndex = headEnd;
    const argMatch = argsRe.exec(raw);
    if (!argMatch) continue;
    const binding = bindingBefore(raw.slice(Math.max(lineStart, match.index - 512), match.index));
    const args = argMatch[1]!.replace(/,\s*$/, '').split(',').map((arg) => arg.trim());
    const color = parseCall(call, args, binding);
    if (!color) continue;
    tokens.push({ name: binding.name, ...color, line });
    onMatch?.(match.index, argsRe.lastIndex);
  }
  return tokens;
}
