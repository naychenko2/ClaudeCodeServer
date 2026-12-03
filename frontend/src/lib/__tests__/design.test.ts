import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { C, FONT, GROUP_COLORS } from '../design';

// Санити-проверки дизайн-токенов. С появлением тёмной темы значения C — ссылки
// на CSS-переменные (var(--c-*)), конкретные hex обеих тем живут в theme.css.

const HEX = /^#[0-9A-Fa-f]{6}$/;
const CSS_VAR = /^var\(--[a-z0-9-]+\)$/;

describe('дизайн-токены', () => {
  it('акцентный цвет — ссылка на переменную темы', () => {
    expect(C.accent).toBe('var(--c-accent)');
  });

  it('все цвета C — ссылки на CSS-переменные (переключаются темой)', () => {
    for (const [key, value] of Object.entries(C)) {
      expect(value, `C.${key}`).toMatch(CSS_VAR);
    }
  });

  it('палитра групп GROUP_COLORS — hex-цвета без дублей', () => {
    for (const color of GROUP_COLORS) {
      expect(color).toMatch(HEX);
    }
    expect(new Set(GROUP_COLORS).size).toBe(GROUP_COLORS.length);
  });

  it('семейства шрифтов заданы и содержат фирменные шрифты', () => {
    expect(FONT.sans).toContain('Hanken Grotesk');
    expect(FONT.serif).toContain('PT Serif');
    expect(FONT.mono).toContain('JetBrains Mono');
  });
});

// Guard focus-кольца (решение 85257ab5): --shadow-focus в обеих темах — двухслойное
// (непрозрачное ядро 2 px + мягкий ореол), ядро — hex того же акцентного тона, а его
// контраст к карточному фону ≥3:1 (WCAG, как меряла Вера в e42e39e6). Значения читаются
// из theme.css — ровно те, что применяет браузер. Наружный радиус ≤4 px: при 5 px
// кольцо упиралось бы в overflow-предки экрана фичи (замер e42e39e6).
function channelLum(c8: number): number {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function lum(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channelLum((n >> 16) & 255) + 0.7152 * channelLum((n >> 8) & 255) + 0.0722 * channelLum(n & 255);
}
function contrast(a: string, b: string): number {
  const la = lum(a), lb = lum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('focus-ring (--shadow-focus)', () => {
  const css = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
  // Маркер — начало селектора тёмной темы (строка 8 файла упоминает его в комментарии).
  const darkStart = css.search(/^:root\[data-theme="dark"\] \{$/m);
  const blocks: Array<[string, string]> = [
    ['светлая', css.slice(0, darkStart)],
    ['тёмная', css.slice(darkStart)],
  ];
  for (const [name, block] of blocks) {
    it(`${name}: кольцо двухслойное, ядро — сплошной цвет, контраст ядра к карточке ≥3:1`, () => {
      const m = block.match(/--shadow-focus:\s*0 0 0 2px (#[0-9A-Fa-f]{6}),\s*0 0 0 (\d+)px ([^;]+);/);
      expect(m, `${name}: ядро кольца — сплошной hex, за ним — ореол`).not.toBeNull();
      const core = m![1];
      const outer = Number(m![2]);
      expect(outer, `${name}: наружный радиус кольца`).toBeLessThanOrEqual(4);
      for (const bgName of ['--c-bg-card', '--c-bg-white']) {
        const bg = block.match(new RegExp(`${bgName}:\\s*(#[0-9A-Fa-f]{6})`))?.[1];
        expect(bg, `${name}: фон карточки ${bgName}`).toBeTruthy();
        const ratio = contrast(core, bg!);
        expect(ratio, `${name}: контраст ядра ${core} к ${bgName} ${bg}`).toBeGreaterThanOrEqual(3);
      }
    });

    // Кольцо на accent-заполненном контроле (включённый Toggle, замер e9f3f875):
    // обычное ядро на своём accent-фоне — 1.00 (тёмная) / 1.59 (светлая). На accent-фоне
    // ядро — один из фонов темы (карточки/«белого» поля), его контраст к accent ≥3:1.
    it(`${name}: кольцо на accent-фоне — ядро цветом фона темы, контраст к accent ≥3:1`, () => {
      const m = block.match(/--shadow-focus-on-accent:\s*0 0 0 2px (#[0-9A-Fa-f]{6}),\s*0 0 0 (\d+)px ([^;]+);/);
      expect(m, `${name}: accent-вариант кольца — сплошное ядро + ореол`).not.toBeNull();
      const core = m![1];
      const outer = Number(m![2]);
      expect(outer, `${name}: наружный радиус accent-кольца`).toBeLessThanOrEqual(4);
      const bgs = ['--c-bg-card', '--c-bg-white'].map((n) => block.match(new RegExp(`${n}:\\s*(#[0-9A-Fa-f]{6})`))?.[1]);
      const accent = block.match(/--c-accent:\s*(#[0-9A-Fa-f]{6})/)?.[1];
      expect(bgs.every(Boolean) && accent, `${name}: фоны и accent темы`).toBeTruthy();
      expect(bgs, `${name}: ядро accent-кольца — фон темы (карточки/белого поля)`).toContain(core);
      const ratio = contrast(core, accent!);
      expect(ratio, `${name}: контраст ядра ${core} к accent ${accent}`).toBeGreaterThanOrEqual(3);
    });
  }
});
