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

function bindingBefore(prefix: string): Binding {
  // Start at const/static/let rather than scanning for leading modifiers. The
  // caller supplies a bounded, same-line window even for typed declarations.
  const source = prefix.replace(/[\x60 \t]+$/, '');
  const declaration = /\b(?:const|static|let)[ \t]+(?:mut[ \t]+)?([A-Za-z_]\w*)[ \t]*(?::[^=;{}]+)?=[ \t]*$/.exec(source);
  if (declaration) return { name: declaration[1]! };
  const property = /\bproperty[ \t]*<[ \t]*(?:color|brush)[ \t]*>[ \t]+([A-Za-z_][\w-]*)[ \t]*:[ \t]*$/.exec(source);
  if (property) return { name: property[1]!, slintProperty: true };
  const field = /(?<![\w:-])([A-Za-z_][\w-]*)[ \t]*:[ \t]*$/.exec(source);
  return { name: field?.[1] ?? '' };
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
    hex = args.length === 1 ? u32HexToRgbHex(args[0]!) : null;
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
