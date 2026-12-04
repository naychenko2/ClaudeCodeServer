// Цвет проекта как оформительский тон: рамки и подпалы карточек чата, тон заголовка шапки.
//
// Формула одна на весь продукт — та же, что у ProjectIcon: цвет из палитры
// (project.icon.color), иначе детерминированный projectColor(id). Отдельный
// модуль нужен, чтобы «цвет проекта» не считался по-своему в каждом месте.
import { useMemo, useSyncExternalStore } from 'react';
import type { Project } from '../types';
import { agentDotColor } from '../components/AgentSelector';
import { C } from './design';
import { projectColor } from './tasks';
import { getEffectiveTheme, subscribeThemeMode, type EffectiveTheme } from './themeMode';

export function projectTone(project?: Project | null): string | null {
  if (!project) return null;
  return project.icon?.color ? agentDotColor(project.icon.color) : projectColor(project.id).main;
}

// Тот же цвет с прозрачностью. Палитровые цвета — hex (альфа приклеивается
// суффиксом), фолбэк может быть CSS-переменной, к которой альфу не приклеить —
// для неё color-mix (приём из цветовой вуали персон).
export function fadeTone(color: string, alpha: number): string {
  return /^#[0-9a-f]{6}$/i.test(color)
    ? color + Math.round(alpha * 255).toString(16).padStart(2, '0')
    : `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
}

// Подпал цветом проекта под верхом карточки чата: подкрашивает шапку и тает к
// ленте. Мягкий (active) — у той карточки, в которой сейчас работают.
export function projectTopWash(project: Project | null | undefined, active = true): string | undefined {
  const tone = projectTone(project);
  if (!tone) return undefined;
  return `linear-gradient(180deg, ${fadeTone(tone, active ? 0.16 : 0.07)} 0, transparent 96px)`;
}

// === Тон заголовка шапки (V5+, Д6) ===

const HEX = /^#[0-9a-f]{6}$/i;
const toRgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
// Относительная яркость WCAG — та же формула, что в проверке макета v5.spec.mjs
const luminance = (rgb: number[]) => rgb.reduce((sum, c, i) => {
  const s = c / 255;
  return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
}, 0);
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

// Сколько цвета заголовка подмешать к тону проекта, чтобы тон дал 4,5:1 на фоне
// (все три — фактические hex). null — исходный тон допустим, менять нечего;
// 100 — до порога не дойти, тон — целиком цвет заголовка. Порог один для обеих
// ширин: телефонный заголовок 16 px не считается крупным текстом (Д6).
export function toneMixPercent(tone: string, heading: string, background: string): number | null {
  if (!HEX.test(tone) || !HEX.test(heading) || !HEX.test(background)) return null;
  const bgL = luminance(toRgb(background));
  const base = toRgb(tone);
  const head = toRgb(heading);
  if (contrast(luminance(base), bgL) >= 4.5) return null;
  for (let mix = 5; mix < 100; mix += 5) {
    const mixed = base.map((c, i) => c + (head[i] - c) * mix / 100);
    if (contrast(luminance(mixed), bgL) >= 4.5) return mix;
  }
  return 100;
}

// Фактическое значение токена темы ('var(--c-…)') из computed-стиля — и только когда
// документ держит данную эффективную тему: applyTheme() опережает emit() (themeMode),
// поэтому при перерисовке dataset.theme уже новый; если документ отстаёт от
// эффективной темы — основания для расчёта нет, чтение считается отсутствующим.
// В SSR и в тестовой среде computed-значения нет: globalThis.document может быть подменён
// тестом, поэтому опираемся на getComputedStyle — его нет ровно там, где нет и
// вычисленных значений; вызывающий получает C.textHeading (цвет без риска).
function readThemeColor(token: string, theme: EffectiveTheme): string {
  const m = /^var\((--[^),\s]+)\)$/.exec(token.trim());
  if (!m || typeof getComputedStyle !== 'function') return '';
  try {
    if (document.documentElement?.dataset?.theme !== theme) return '';
    return getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim();
  } catch {
    return '';
  }
}

// Тон заголовка чата: цвет проекта, доведённый подмешиванием C.textHeading до
// 4,5:1 на фактическом фоне шапки (в светлой — затемняется, в тёмной — осветляется).
// Без проекта — C.textHeading. Значение пересчитывается при смене темы — по
// эффективной теме (подписка на getEffectiveTheme), а не по сохранённому режиму:
// в 'system' смена темы ОС меняет снимок и перерисовывает вызывающего без
// перезагрузки (возврат R-Ф1; прежний useThemeMode отдавал тот же снимок 'system').
//
// toneOverride (Ф2/Д6): явный цвет-источник для заголовка — тон проекта фичи в
// ключевом чате. Палитры проекта фичи у фронта нет (Project объекта нет в шапке
// чата вне проекта) — источник projectColor(id).main; доводка до 4,5:1 та же.
export function useTitleTone(project?: Project | null, toneOverride?: string | null): string {
  const theme = useSyncExternalStore(subscribeThemeMode, getEffectiveTheme, getEffectiveTheme);
  const tone = toneOverride ?? projectTone(project);
  return useMemo(() => {
    if (!tone) return C.textHeading;
    // Тон может быть var (agentDotColor отдаёт C.textMuted для неизвестного
    // цвета) — резолвим и его; без вычисленных значений (SSR) считаем нечего
    const toneHex = HEX.test(tone) ? tone : readThemeColor(tone, theme);
    const heading = readThemeColor(C.textHeading, theme);
    const bg = readThemeColor(C.bgMain, theme);
    if (!HEX.test(toneHex) || !HEX.test(heading) || !HEX.test(bg)) return C.textHeading;
    const mix = toneMixPercent(toneHex, heading, bg);
    // Исходный цвет допустим — он и остаётся (Д6: допустимый исходный не меняется)
    if (mix === null) return tone;
    if (mix >= 100) return C.textHeading;
    return `color-mix(in srgb, ${tone} ${100 - mix}%, ${C.textHeading})`;
  }, [tone, theme]);
}
