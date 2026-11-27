import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { listDesignSystems } from '../src/design-systems/index.js';
import {
  extractRustColors,
  hslUnitToHex,
  premultipliedRgbaBytesToHex,
  rgbBytesToHex,
  rgbUnitToHex,
  u32HexToRgbHex,
  type RustColorFramework,
} from '../src/design-systems/rust-colors.js';
import { createDesignTokenEvidenceCollector } from '../src/design-systems/token-evidence.js';

describe('Rust palette color conversions', () => {
  it('clamps and rounds unit and byte RGB channels', () => {
    expect(rgbUnitToHex(-0.1, 0.5, 1.1)).toBe('#0080ff');
    expect(rgbBytesToHex(300, -10, 1.6)).toBe('#ff0002');
  });

  it('uses HSL lightness, not HSV brightness, and accepts hue as a unit fraction', () => {
    expect(hslUnitToHex(0.5, 0.5, 0.5)).toBe('#40bfbf');
    expect(hslUnitToHex(240 / 360, 1, 0.5)).toBe('#0000ff');
    expect(hslUnitToHex(0, 0, 0.5)).toBe('#808080');
    expect(hslUnitToHex(1, 1, 0.5)).toBe('#ff0000');
  });

  it('normalizes packed RGB and RGBA hex and rejects malformed values', () => {
    expect(u32HexToRgbHex('0x1E_1E_2E')).toBe('#1e1e2e');
    expect(u32HexToRgbHex('0x533a_fdff_u32')).toBe('#533afd');
    expect(u32HexToRgbHex('0x1234567')).toBeNull();
    expect(u32HexToRgbHex('0x123z56')).toBeNull();
  });
});

describe('extractRustColors', () => {
  const constructors: [RustColorFramework, string, string][] = [
    ['gpui', 'rgb(0x1e1e2e)', '#1e1e2e'],
    ['gpui', 'gpui::rgb(0x1e_1e_2e)', '#1e1e2e'],
    ['gpui', 'rgba(0x533afdff)', '#533afd'],
    ['gpui', 'gpui::rgba(0x1e1e2e80)', '#1e1e2e'],
    ['gpui', 'hsla(0.5, 0.5, 0.5, 1.0)', '#40bfbf'],
    ['gpui', 'gpui::hsla(240.0 / 360.0, 1.0, 0.5, 1.0)', '#0000ff'],
    ['iced', 'Color::from_rgb(1.0, 0.0, 0.5)', '#ff0080'],
    ['iced', 'Color::from_rgba(0.0, 1.0, 0.0, 0.8)', '#00ff00'],
    ['iced', 'iced::Color::from_rgb(0xF4 as f32 / 255.0, 0.5_f32, 1e0)', '#f480ff'],
    ['iced', 'Color::from_rgb8(83, 58, 253)', '#533afd'],
    ['iced', 'Color::from_rgba8(30, 30, 46, 1.0)', '#1e1e2e'],
    ['iced', 'color!(0x0f172a)', '#0f172a'],
    ['iced', 'iced::color!(0x0f_17_2a)', '#0f172a'],
    ['egui', 'Color32::from_rgb(15u8, 23, 42)', '#0f172a'],
    ['egui', 'egui::Color32::from_rgba_unmultiplied(255, 128, 0, 200)', '#ff8000'],
    ['egui', 'Color32::from_rgba_premultiplied(64, 32, 0, 128)', '#804000'],
    ['egui', 'Color32::from_hex("#3b82f6")', '#3b82f6'],
    ['egui', 'Color32::from_gray(128)', '#808080'],
    ['slint', 'Colors::rgb(30, 30, 46)', '#1e1e2e'],
  ];

  it.each(constructors)('parses %s %s as %s', (framework, source, hex) => {
    expect(extractRustColors(source)).toEqual([{ name: '', hex, framework, line: 1 }]);
  });

  it('captures same-line Rust bindings, with CRLF, multiline arguments and trailing commas', () => {
    const source = [
      'pub const BACKGROUND: Rgba = rgb(0x0b0f19);',
      '',
      'pub(crate) const ACCENT = Color::from_rgb8(',
      '  83, 58,',
      '  253,',
      ');',
      'let mut bg = gpui::rgb(0x1e_1e_2e);',
      'Theme { accent: Color32::from_rgb(99, 102, 241), muted: Color32::from_gray(128) }',
    ].join('\r\n');

    expect(extractRustColors(source)).toEqual([
      { name: 'BACKGROUND', hex: '#0b0f19', framework: 'gpui', line: 1 },
      { name: 'ACCENT', hex: '#533afd', framework: 'iced', line: 3 },
      { name: 'bg', hex: '#1e1e2e', framework: 'gpui', line: 7 },
      { name: 'accent', hex: '#6366f1', framework: 'egui', line: 8 },
      { name: 'muted', hex: '#808080', framework: 'egui', line: 8 },
    ]);
  });

  it('captures Slint palette properties and element bindings in source order', () => {
    const source = [
      'export global Palette {',
      '  out property <color> surface: #0F172A;',
      '  in-out property <brush> accent: #3b82f6; out property <color> ink: rgb(30, 30, 46);',
      '  property <color> border-color: Colors::rgb(99, 102, 241);',
      '}',
      'Rectangle { background: #ABC8; }',
    ].join('\n');

    expect(extractRustColors(source)).toEqual([
      { name: 'surface', hex: '#0f172a', framework: 'slint', line: 2 },
      { name: 'accent', hex: '#3b82f6', framework: 'slint', line: 3 },
      { name: 'ink', hex: '#1e1e2e', framework: 'slint', line: 3 },
      { name: 'border-color', hex: '#6366f1', framework: 'slint', line: 4 },
      { name: 'background', hex: '#aabbcc', framework: 'slint', line: 6 },
    ]);
  });

  it('ignores dynamic components, wrong arities, unsupported calls and malformed literals', () => {
    const source = [
      'rgb(some_var); Color::from_rgb(r, g, b);',
      'hsla(1.0 / 0.0, 0.5, 0.5, 1.0);',
      'Color::from_rgba(0.1, 0.2, 0.3, alpha());',
      'Color::from_rgba8(83, 58, 253, theme_alpha);',
      'Color::from_rgb8(83, 58, 253, 0);',
      'Color32::from_hex(concat!("#", value));',
      'Color32::from_hex("#oops"); rgb(0xzzzzzz);',
      'my_rgb(0x123456); palette.rgb(0x123456); other::rgb(0x123456);',
      'rgb(1, 2, 3); property <color> bg: Colors::rgb(dynamic, 2, 3);',
      'property <color> bad: #1234567; property <color> mixed: #123456.brighter(0.1);',
    ].join('\n');
    expect(extractRustColors(source)).toEqual([]);
  });

  it('continues past long modifier runs and malformed candidate arguments', () => {
    const source = 'pub '.repeat(20_000)
      + 'not_a_declaration;\n'
      + 'rgb(' + '1'.repeat(80_000) + ';\n'
      + 'pub const ACCENT: Rgba = rgb(0x533afd);';
    expect(extractRustColors(source)).toEqual([
      { name: 'ACCENT', hex: '#533afd', framework: 'gpui', line: 3 },
    ]);
  });

  it('un-premultiplies premultiplied RGBA channels (P3-5)', () => {
    // Stored as round(c * a / 255): 64/32/0 at a=128 invert to 128/64/0.
    expect(premultipliedRgbaBytesToHex(64, 32, 0, 128)).toBe('#804000');
    // Full alpha needs no rescaling; zero alpha carries no color.
    expect(premultipliedRgbaBytesToHex(255, 128, 0, 255)).toBe('#ff8000');
    expect(premultipliedRgbaBytesToHex(200, 100, 50, 0)).toBe('#000000');
    expect(extractRustColors('Color32::from_rgba_premultiplied(255, 128, 0, 255)'))
      .toEqual([{ name: '', hex: '#ff8000', framework: 'egui', line: 1 }]);
    expect(extractRustColors('Color32::from_rgba_premultiplied(200, 100, 50, 0)'))
      .toEqual([{ name: '', hex: '#000000', framework: 'egui', line: 1 }]);
  });

  it('rejects 8-hex literals in iced::color! (P3-5)', () => {
    expect(extractRustColors('color!(0x0f172aff)')).toEqual([]);
    expect(extractRustColors('iced::color!(0x0f172A_FF)')).toEqual([]);
    expect(extractRustColors('color!(0x0f172a)'))
      .toEqual([{ name: '', hex: '#0f172a', framework: 'iced', line: 1 }]);
    expect(extractRustColors('iced::color!(0x0f_17_2a)'))
      .toEqual([{ name: '', hex: '#0f172a', framework: 'iced', line: 1 }]);
  });

  it('resolves bindings on lines crowded with operators in linear time (P3-5)', () => {
    const noise = 'let a = 1; '.repeat(20_000);
    const source = noise + 'pub const ACCENT: Rgba = rgb(0x533afd);';
    expect(extractRustColors(source)).toEqual([
      { name: 'ACCENT', hex: '#533afd', framework: 'gpui', line: 1 },
    ]);
    const comparisons = 'x == y; f(a, b); m[key]: v; '.repeat(20_000)
      + 'Theme { accent: Color32::from_rgb(99, 102, 241) }';
    expect(extractRustColors(comparisons)).toEqual([
      { name: 'accent', hex: '#6366f1', framework: 'egui', line: 1 },
    ]);
  });
});

describe('Rust color integration', () => {
  const stamp = { warnings: [], endedAt: '2026-10-30T00:00:00.000Z' };

  it('groups named evidence case-insensitively without duplicating generic matches', () => {
    const collector = createDesignTokenEvidenceCollector();
    const file = 'src/theme.rs';
    collector.scanText({
      file,
      language: 'rs',
      text: [
        'const ACCENT: Color32 = Color32::from_hex(',
        '  "#3b82f680",',
        ');',
        'let accent = Color32::from_rgb(59, 130, 246);',
        'const BG: Hsla = hsla(0.5, 0.5, 0.5, 1.0);',
        'let css = "rgba(1, 2, 3, 0.5)";',
        'let labels = ("#ABCDEF", \'#abcdef\');',
        'rgb(0x0f172a);',
        'rgba(0x0f172aff);',
      ].join('\n'),
    });
    const { colors, scannedFiles } = collector.toReport(stamp);
    expect(scannedFiles).toEqual([file]);
    expect(colors).toHaveLength(5);
    expect(colors).toEqual(expect.arrayContaining([
      { kind: 'color', name: 'ACCENT', value: '#3b82f6', sources: [file + ':1', file + ':4'], usage: ['theme.rs'] },
      { kind: 'color', name: 'BG', value: '#40bfbf', sources: [file + ':5'], usage: ['theme.rs'] },
      { kind: 'color', value: 'rgba(1, 2, 3, 0.5)', sources: [file + ':6'], usage: ['theme.rs'] },
      { kind: 'color', value: '#ABCDEF', sources: [file + ':7'], usage: ['theme.rs'] },
      { kind: 'color', value: '#0f172a', sources: [file + ':8', file + ':9'], usage: ['theme.rs'] },
    ]));
  });

  it('keeps named Slint bindings and standalone strings as distinct evidence', () => {
    const collector = createDesignTokenEvidenceCollector();
    collector.scanText({
      file: 'ui/theme.slint',
      language: 'slint',
      text: [
        'out property <color> surface: #1e1e2e;',
        'in-out property <brush> accent: rgb(59, 130, 246);',
        'property <string> label: "#1e1e2e";',
      ].join('\n'),
    });
    const { colors } = collector.toReport(stamp);
    expect(colors).toHaveLength(3);
    expect(colors).toEqual(expect.arrayContaining([
      { kind: 'color', name: 'surface', value: '#1e1e2e', sources: ['ui/theme.slint:1'], usage: ['theme.slint'] },
      { kind: 'color', name: 'accent', value: '#3b82f6', sources: ['ui/theme.slint:2'], usage: ['theme.slint'] },
      { kind: 'color', value: '#1e1e2e', sources: ['ui/theme.slint:3'], usage: ['theme.slint'] },
    ]));
  });

  it('returns four swatches from a DESIGN.md containing only Rust palette definitions', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'od-rust-swatches-'));
    try {
      const system = path.join(root, 'rust-palette');
      await mkdir(system);
      await writeFile(path.join(system, 'DESIGN.md'), [
        '# Rust UI Palette',
        '',
        '\x60\x60\x60rust',
        'pub const BACKGROUND: Rgba = gpui::rgb(0x0b0f19);',
        'pub const BORDER: Color32 = Color32::from_gray(42);',
        'pub const FOREGROUND: Color = Color::from_rgb8(245, 246, 247);',
        'pub const ACCENT: Rgba = gpui::rgba(0x533afdff);',
        '\x60\x60\x60',
      ].join('\n'));

      const [designSystem] = await listDesignSystems(root);
      expect(designSystem?.swatches).toEqual(['#0b0f19', '#2a2a2a', '#f5f6f7', '#533afd']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
