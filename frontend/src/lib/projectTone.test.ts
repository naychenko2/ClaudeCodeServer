// В5+ (Д6): тон заголовка чата — цвет проекта, доведённый подмешиванием C.textHeading
// до 4,5:1 на фактическом фоне. Проверяются оба звена: чистая формула toneMixPercent
// (по hex обеих тем из theme.css — реальных значений, не копий в тесте) и хук
// useTitleTone (без проекта и без вычисленных значений темы — C.textHeading; с
// проектом — тон из палитры, исходный цвет не меняется, когда он допустим; тон
// считается по эффективной теме, а не по значениям документа — возврат R-Ф1).
// Живой замер контраста на стенде — e2e/qa/chat-header-v5-layout.qa.spec.ts.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { toneMixPercent, useTitleTone } from './projectTone';
import { C } from './design';
import { projectColor } from './tasks';
import { getEffectiveTheme, setThemeMode } from './themeMode';
import { agentDotColor } from '../components/AgentSelector';
import type { Project } from '../types';

// Значения обеих тем — из theme.css (источник правды), regex по блокам :root и
// :root[data-theme="dark"]
const css = readFileSync(fileURLToPath(new URL('./theme.css', import.meta.url)), 'utf8');
const themeValues = (marker: string) => {
  const block = css.slice(css.indexOf(marker));
  const hex = (name: string) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1] ?? '';
  return { bg: hex('c-bg-main'), heading: hex('c-text-heading') };
};
// Маркеры — с открывающей скобкой: упоминания селекторов есть и в комментарии файла
const THEMES = { light: themeValues(':root {'), dark: themeValues(':root[data-theme="dark"] {') };

// Та же яркость/контраст, что в формуле (WCAG) — независимая проверка результата
const lum = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
  .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
// Линейная смесь sRGB — то же, что делает color-mix(in srgb, …)
const mixHex = (a: string, b: string, pct: number) =>
  '#' + [1, 3, 5].map(i => Math.round(parseInt(a.slice(i, i + 2), 16) + (parseInt(b.slice(i, i + 2), 16) - parseInt(a.slice(i, i + 2), 16)) * pct / 100).toString(16).padStart(2, '0')).join('');

// Все цвета резервной палитры — перебором id до восьми различных projectColor:
// тест держит фактическую палитру, а не её копию
const paletteColors = () => {
  const seen = new Set<string>();
  for (let i = 0; seen.size < 8 && i < 2000; i++) seen.add(projectColor(`probe-${i}`).main);
  return [...seen];
};

describe('toneMixPercent: сколько подмешать до 4,5:1', () => {
  it('каждый цвет резервной палитры в обеих темах: допустим — без смеси, иначе смесь доводит до 4,5:1', () => {
    for (const [name, theme] of Object.entries(THEMES) as [('light' | 'dark'), { bg: string; heading: string }][]) {
      for (const color of paletteColors()) {
        const mix = toneMixPercent(color, theme.heading, theme.bg);
        if (mix === null) {
          expect(ratio(color, theme.bg), `${name} ${color}`).toBeGreaterThanOrEqual(4.5);
        } else {
          expect(mix, `${name} ${color}`).toBeGreaterThanOrEqual(5);
          expect(mix, `${name} ${color}`).toBeLessThanOrEqual(100);
          // Фактическая смесь этого процента — на пороге или выше
          expect(ratio(mixHex(color, theme.heading, mix), theme.bg), `${name} ${color} @${mix}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('недоходимо до порога даже целиком цветом заголовка — 100', () => {
    // Близкий к фону тон и слабый «заголовок»: ни одна смесь < 100 не доводит.
    // Данные теста — намеренно литеральные цвета: это вход чистой формулы, не палитра продукта
    // eslint-disable-next-line design/no-raw-color -- тестовые данные чистейшей формулы цвета
    expect(toneMixPercent('#E8E4DC', '#777777', '#F4F0E8')).toBe(100);
  });

  it('не hex — не считаем (null): вызывающий остаётся на исходном цвете', () => {
    // eslint-disable-next-line design/no-raw-color -- тестовые данные: не-входы формулы (var, rgb()) с осознанными hex-партнёрами
    expect(toneMixPercent('var(--c-accent)', '#2A251F', '#F4F0E8')).toBeNull();
    // eslint-disable-next-line design/no-raw-color -- тестовые данные: не-вход формулы (rgb()) с осознанными hex-партнёрами
    expect(toneMixPercent('#1A9DAF', 'rgb(10, 20, 30)', '#F4F0E8')).toBeNull();
  });
});

// SSR-проба: хук живёт в компоненте — проверяем через renderToStaticMarkup
function Probe({ project }: { project?: Project | null }) {
  return createElement('span', { 'data-tone': useTitleTone(project) });
}
const renderTone = (project?: Project | null) => {
  const html = renderToStaticMarkup(createElement(Probe, { project }));
  return /data-tone="([^"]*)"/.exec(html)?.[1] ?? '';
};

const mockThemeDoc = (name: 'light' | 'dark') => {
  // Состояние документа после applyTheme(): маркер темы на documentElement +
  // вычисленные значения этой темы. Отдельно от setThemeMode — чтобы тест мог
  // собрать и несогласованное состояние (документ держит чужую тему)
  const values: Record<string, string> = { '--c-bg-main': THEMES[name].bg, '--c-text-heading': THEMES[name].heading };
  (globalThis as Record<string, unknown>).document = { documentElement: { dataset: { theme: name } } };
  (globalThis as Record<string, unknown>).getComputedStyle = () => ({
    getPropertyValue: (v: string) => values[v] ?? '',
  });
};
const withTheme = (name: 'light' | 'dark') => {
  // Согласованное состояние, как в браузере после applyTheme()+emit(): setThemeMode
  // сам применяет эффективную тему к документу (applyTheme опережает emit) — после
  // него mock держит ровно ту тему, что вернёт getEffectiveTheme
  mockThemeDoc(name);
  setThemeMode(name);
};
afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
  delete (globalThis as Record<string, unknown>).getComputedStyle;
});

describe('useTitleTone: тон заголовка', () => {
  it('без проекта — C.textHeading, в том числе рядом с аватаром глобальной персоны', () => {
    withTheme('light');
    expect(renderTone(null)).toBe(C.textHeading);
    expect(renderTone(undefined)).toBe(C.textHeading);
  });

  it('нет вычисленных значений темы (node без CSS) — C.textHeading, цвета без риска', () => {
    expect(renderTone({ id: 'p1', name: 'П', rootPath: '', createdAt: '', updatedAt: '' } as Project)).toBe(C.textHeading);
  });

  it('светлая тема: цвет из палитры, не допустимый на фоне, — смесь с C.textHeading, доведённая до 4,5:1', () => {
    withTheme('light');
    const tone = agentDotColor('cyan')!; // #1A9DAF — на светлом фоне 2,8:1, обязан подмешиваться
    const out = renderTone({ id: 'p1', name: 'П', rootPath: '', createdAt: '', updatedAt: '', icon: { kind: 'initials', color: 'cyan' } } as Project);
    expect(out).toContain('color-mix(in srgb,');
    expect(out).toContain(tone);
    expect(out).toContain(C.textHeading);
    const pct = Number(/(\d+)%/.exec(out)?.[1]);
    expect(ratio(mixHex(tone, THEMES.light.heading, pct), THEMES.light.bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('тёмная тема: тот же цвет допустим — остаётся исходным, без смеси', () => {
    withTheme('dark');
    const tone = agentDotColor('cyan')!; // на тёмном фоне 5,2:1 — менять нечего
    expect(renderTone({ id: 'p1', name: 'П', rootPath: '', createdAt: '', updatedAt: '', icon: { kind: 'initials', color: 'cyan' } } as Project)).toBe(tone);
  });

  it('R-Ф1: тон считается по эффективной теме; документ с чужой темой — не основание', () => {
    const cyanProject = { id: 'p1', name: 'П', rootPath: '', createdAt: '', updatedAt: '', icon: { kind: 'initials', color: 'cyan' } } as Project;
    // Режим 'system' без тёмного сигнала ОС (matchMedia в тестовой среде нет) →
    // эффективная тема светлая. Документ подменён ПОСЛЕ setThemeMode и держит
    // тёмную тему — состояние несогласованности, которого в браузере не даёт
    // applyTheme (он опережает emit): расчёт по чужим значениям запрещён — цвет
    // без риска. Прежний код не сверял тему вовсе и считал бы по значениям документа
    setThemeMode('system');
    mockThemeDoc('dark');
    expect(getEffectiveTheme()).toBe('light');
    expect(renderTone(cyanProject)).toBe(C.textHeading);
    // Тема применена — документ и эффективная тема совпали — тон считается по
    // тёмным значениям (тот же результат, что в тесте «тёмная тема» выше)
    setThemeMode('dark');
    expect(renderTone(cyanProject)).toBe(agentDotColor('cyan')!);
  });

  it('без icon.color — резерв projectColor(id) проходит ту же границу', () => {
    for (const name of ['light', 'dark'] as const) {
      withTheme(name);
      const theme = THEMES[name];
      for (const color of paletteColors()) {
        const id = projectColorFind(color);
        const out = renderTone({ id, name: 'П', rootPath: '', createdAt: '', updatedAt: '' } as Project);
        if (toneMixPercent(color, theme.heading, theme.bg) === null) {
          expect(out, `${name} ${color}`).toBe(color);
        } else {
          const pct = Number(/(\d+)%/.exec(out)?.[1]);
          expect(ratio(mixHex(color, theme.heading, pct), theme.bg), `${name} ${color}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

// projectColor детерминирован по id — подбираем id под каждый цвет палитры
function projectColorFind(color: string): string {
  for (let i = 0; i < 2000; i++) {
    const id = `probe-${i}`;
    if (projectColor(id).main === color) return id;
  }
  throw new Error(`нет id для цвета ${color}`);
}
