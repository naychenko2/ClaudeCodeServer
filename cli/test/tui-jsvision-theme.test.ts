// CLI-W2-4 + CLI-W3-7: цветовые роли и контраст темы @jsvision (AI Home).
//
// Что проверяет файл:
// 1. каждое значение карты ролей — ровно существующий токен --c-* theme.css
//    соответствующей темы (новой палитры нет);
// 2. каждая используемая текстовая пара ≥5,2:1 в light и dark — за исключением двух
//    зафиксированных в docs/mockups/cli-tui-proto/jsvision-analysis.md: statusWarningText
//    светлой темы (янтарного текста ≥5,2 на карточном фоне в существующих токенах нет —
//    AA пройдена, смысл несёт маркер) и приглушённых текстов (muted-строка ленты и
//    placeholder поля — служебные, не статусные, всегда дублированы текстом/позицией).
//    Для новых пар CLI-W3-7 (visual-language.md) исключений нет: все ≥5,2:1 в обеих
//    темах, включая знак ◐ на выбранной/фокусной строке — он наследует цвет текста
//    своей заливки, а это пары listSelected/listFocused, уже в таблице;
// 3. статусные роли различимы между собой и с основным текстом, а warningText/dangerText
//    библиотеки держат те же значения, что наши статусные роли (путь Text severity и
//    путь ленты не разъезжаются);
// 4. статусная строка ленты сохраняет текстовый маркер ('! ', '✓ ', '· ') — цвет никогда
//    не единственный носитель;
// 5. графический разделитель секций (navSectionDivider) — в карте и не текстовая пара:
//    его проверка — существование роли, контраст к нему не применяется.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import type { SessionSnapshot } from '../src/session/snapshot.ts';
import { feedRowText, feedRows } from '../src/tui/jsvision/feed-view.ts';
import { STATUS_ROLE_KEYS, aiHomeThemes } from '../src/tui/jsvision/theme.ts';

const WCAG_WEIGHTS = [0.2126, 0.7152, 0.0722];

function luminance(hex: string): number {
  let sum = 0;
  [1, 3, 5].forEach((offset, i) => {
    const v = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    sum += (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * WCAG_WEIGHTS[i]!;
  });
  return sum;
}

function contrast(fg: string, bg: string): number {
  const values = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (values[0]! + 0.05) / (values[1]! + 0.05);
}

/** --c-* токены соответствующего блока theme.css — источник значений карты ролей. */
function cssTokens(mode: 'light' | 'dark'): Map<string, string> {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '../../frontend/src/lib/theme.css'), 'utf8');
  const start = mode === 'dark' ? source.indexOf(':root[data-theme="dark"] {') : source.indexOf(':root {');
  assert.ok(start >= 0, `theme.css: блок ${mode} не найден`);
  const end = source.indexOf('\n}', start);
  return new Map([...source.slice(start, end).matchAll(/--(c-[\w-]+):\s*(#[\dA-Fa-f]{6});/g)].map((m) => [m[1]!, m[2]!]));
}

/** Проект role-объекта карты, каким его видит тест (поля интересующие нас). */
type ThemeRoleView = { fg: string; bg: string; hotkey?: string; title?: string };

function roleOf(theme: Record<string, ThemeRoleView>, name: string): ThemeRoleView {
  const role = theme[name];
  assert.ok(role !== undefined, `роль ${name} отсутствует в карте`);
  return role;
}

type RolePair = {
  /** Роль карты темы. */
  role: string;
  /** Имя токена theme.css для fg. */
  fg: string;
  /** Имя токена theme.css для bg. */
  bg: string;
  /** Минимальный контраст пары. */
  min: number;
  /** Основание сниженного минимума (для исключений). */
  why?: string;
};

// Пары обеих тем: текст на своей поверхности. Порядок строк = порядок карты макета
// (окно/выбор/вкладки/кнопки/поля/плашки/статусы) — сверка с jsvision-analysis.md построчная.
const PAIRS: Record<'light' | 'dark', RolePair[]> = {
  light: [
    { role: 'window', fg: 'c-text-primary', bg: 'c-bg-card', min: 5.2 },
    { role: 'windowInactive', fg: 'c-text-secondary', bg: 'c-bg-card', min: 4.5, why: 'приглушённая строка ленты: служебный текст, не статус; дублируется маркером и позицией' },
    { role: 'listFocused', fg: 'c-on-warning', bg: 'c-warning', min: 5.2 },
    { role: 'listSelected', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'gridSelectedRow', fg: 'c-text-primary', bg: 'c-accent-light', min: 5.2 },
    { role: 'tabActive', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'tabInactive', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'button', fg: 'c-text-heading', bg: 'c-bg-selected', min: 5.2 },
    { role: 'buttonFocused', fg: 'c-on-warning', bg: 'c-warning', min: 5.2 },
    { role: 'buttonDefault', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'buttonShortcut', fg: 'c-text-heading', bg: 'c-bg-selected', min: 5.2 },
    { role: 'inputNormal', fg: 'c-text-primary', bg: 'c-bg-inset', min: 5.2 },
    { role: 'inputSelected', fg: 'c-text-primary', bg: 'c-bg-inset', min: 5.2 },
    { role: 'inputPlaceholder', fg: 'c-text-muted', bg: 'c-bg-inset', min: 2.0, why: 'placeholder намеренно приглушён (не значение поля); дублируется пустотой ввода' },
    { role: 'menuBar', fg: 'c-on-nav-ink', bg: 'c-nav-ink', min: 5.2 },
    { role: 'statusBar', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'menuSelected', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'statusSelected', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'statusErrorText', fg: 'c-diff-rem-text', bg: 'c-bg-card', min: 5.2 },
    { role: 'statusSuccessText', fg: 'c-diff-add-text', bg: 'c-bg-card', min: 5.2 },
    { role: 'chatSettingsBar', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'userMessage', fg: 'c-text-primary', bg: 'c-bg-selected', min: 5.2 },
    { role: 'statusWarningText', fg: 'c-warning-text', bg: 'c-bg-card', min: 4.5, why: 'янтарного текста ≥5,2 на светлом карточном фоне в существующих токенах нет; смысл несёт маркер' },
    { role: 'statusWorkingText', fg: 'c-plan-text', bg: 'c-bg-card', min: 5.2 },
    // CLI-W3-7: визуальный язык навигатора и строк чатов (visual-language.md).
    // Знак ◐ на выбранной/фокусной строке наследует fg этих ролей — их пары уже выше.
    { role: 'navProjectsHeading', fg: 'c-on-nav-ink', bg: 'c-nav-ink', min: 5.2 },
    { role: 'navChatsHeading', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'chatWorkingRow', fg: 'c-text-primary', bg: 'c-plan-light', min: 5.2 },
    { role: 'chatWorkingMark', fg: 'c-plan-text', bg: 'c-plan-light', min: 5.2 },
    { role: 'tabFocused', fg: 'c-on-warning', bg: 'c-warning', min: 5.2 },
    { role: 'statusKeycap', fg: 'c-on-nav-ink', bg: 'c-nav-ink', min: 5.2 },
  ],
  dark: [
    { role: 'window', fg: 'c-text-primary', bg: 'c-bg-card', min: 5.2 },
    { role: 'windowInactive', fg: 'c-text-secondary', bg: 'c-bg-card', min: 5.2 },
    { role: 'listFocused', fg: 'c-on-warning', bg: 'c-warning', min: 5.2 },
    { role: 'listSelected', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'gridSelectedRow', fg: 'c-text-primary', bg: 'c-accent-light', min: 5.2 },
    { role: 'tabActive', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'tabInactive', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'button', fg: 'c-text-heading', bg: 'c-bg-selected', min: 5.2 },
    { role: 'buttonFocused', fg: 'c-on-warning', bg: 'c-warning', min: 5.2 },
    { role: 'buttonDefault', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'buttonShortcut', fg: 'c-text-heading', bg: 'c-bg-selected', min: 5.2 },
    { role: 'inputNormal', fg: 'c-text-primary', bg: 'c-bg-inset', min: 5.2 },
    { role: 'inputSelected', fg: 'c-text-primary', bg: 'c-bg-inset', min: 5.2 },
    { role: 'inputPlaceholder', fg: 'c-text-muted', bg: 'c-bg-inset', min: 4.5, why: 'placeholder намеренно приглушён (не значение поля)' },
    { role: 'menuBar', fg: 'c-on-nav-ink', bg: 'c-nav-ink', min: 5.2 },
    { role: 'statusBar', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'menuSelected', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'statusSelected', fg: 'c-on-warning', bg: 'c-accent', min: 5.2 },
    { role: 'statusErrorText', fg: 'c-danger-text', bg: 'c-bg-card', min: 5.2 },
    { role: 'statusSuccessText', fg: 'c-success-text', bg: 'c-bg-card', min: 5.2 },
    { role: 'chatSettingsBar', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'userMessage', fg: 'c-text-primary', bg: 'c-bg-selected', min: 5.2 },
    { role: 'statusWarningText', fg: 'c-warning-text', bg: 'c-bg-card', min: 5.2 },
    { role: 'statusWorkingText', fg: 'c-plan-text', bg: 'c-bg-card', min: 5.2 },
    // CLI-W3-7: те же роли тёмной темы (см. светлую часть таблицы).
    { role: 'navProjectsHeading', fg: 'c-on-nav-ink', bg: 'c-nav-ink', min: 5.2 },
    { role: 'navChatsHeading', fg: 'c-text-heading', bg: 'c-accent-muted', min: 5.2 },
    { role: 'chatWorkingRow', fg: 'c-text-primary', bg: 'c-plan-light', min: 5.2 },
    { role: 'chatWorkingMark', fg: 'c-plan-text', bg: 'c-plan-light', min: 5.2 },
    { role: 'tabFocused', fg: 'c-on-warning', bg: 'c-warning', min: 5.2 },
    { role: 'statusKeycap', fg: 'c-on-nav-ink', bg: 'c-nav-ink', min: 5.2 },
  ],
};

// Хоткей глобальных плашек — отдельная пара (accent-тон на самой плашке, по теме).
const CHROME_HOTKEY: Record<'light' | 'dark', { fg: string; bg: string }> = {
  light: { fg: 'c-accent-soft', bg: 'c-nav-ink' },
  dark: { fg: 'c-accent-muted', bg: 'c-nav-ink' },
};

for (const mode of ['light', 'dark'] as const) {
  test(`${mode}: значения ролей — токены theme.css, текстовые пары — порога контраста`, () => {
    const css = cssTokens(mode);
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    for (const pair of PAIRS[mode]) {
      const role = roleOf(theme, pair.role);
      assert.equal(role.fg, css.get(pair.fg), `${mode}: ${pair.role}.fg должен быть --${pair.fg}`);
      assert.equal(role.bg, css.get(pair.bg), `${mode}: ${pair.role}.bg должен быть --${pair.bg}`);
      const ratio = contrast(role.fg, role.bg);
      assert.ok(ratio >= pair.min, `${mode}: ${pair.role} ${pair.fg} на ${pair.bg} = ${ratio.toFixed(2)} < ${pair.min}${pair.why ? ` (${pair.why})` : ''}`);
    }
    // Графический разделитель секций (CLI-W3-7): роль в карте есть, это линия --c-border,
    // а не текст — текстовая пара к нему не применяется (спецификация шага).
    const divider = roleOf(theme, 'navSectionDivider');
    assert.equal(divider.fg, css.get('c-border'), `${mode}: navSectionDivider.fg должен быть --c-border`);
    // Заголовок окна — тоже используемая текстовая пара (его рисует рамка).
    const title = roleOf(theme, 'window').title!;
    assert.equal(title, css.get('c-text-heading'), `${mode}: window.title должен быть --c-text-heading`);
    assert.ok(contrast(title, css.get('c-bg-card')!) >= 5.2, `${mode}: window.title ниже 5,2`);
    // Отдельный акцентный тон клавиш остаётся у меню-бара. У статус-строки (CLI-W3-7)
    // его нет: её клавиши рисуются чернильными плашками statusKeycap, а не тоном текста.
    for (const chrome of ['menuBar']) {
      const hot = roleOf(theme, chrome).hotkey!;
      const expected = CHROME_HOTKEY[mode];
      assert.equal(hot, css.get(expected.fg), `${mode}: hotkey ${chrome} должен быть --${expected.fg}`);
      const ratio = contrast(hot, css.get(expected.bg)!);
      assert.ok(ratio >= 5.2, `${mode}: hotkey ${chrome} = ${ratio.toFixed(2)} < 5.2`);
    }
    // У тёплой статус-строки (CLI-W3-7) безплашечный ключ = текст самой плашки:
    // производный accent-тон чужой тёплой полосе не берётся.
    assert.equal(roleOf(theme, 'statusBar').hotkey, css.get('c-text-heading'), `${mode}: hotkey statusBar должен быть --c-text-heading`);
  });
}

test('статусные роли различимы между собой и с основным текстом', () => {
  for (const mode of ['light', 'dark'] as const) {
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    const statusFg = (Object.keys(STATUS_ROLE_KEYS) as Array<keyof typeof STATUS_ROLE_KEYS>).map((k) => roleOf(theme, STATUS_ROLE_KEYS[k]).fg);
    assert.equal(new Set(statusFg).size, statusFg.length, `${mode}: статусные роли совпадают цветом между собой`);
    for (const fg of statusFg) {
      assert.notEqual(fg, roleOf(theme, 'window').fg, `${mode}: статусная роль совпадает с основным текстом`);
      assert.notEqual(fg, roleOf(theme, 'windowInactive').fg, `${mode}: статусная роль совпадает с приглушённым текстом`);
    }
    // Путь severity библиотеки и наш путь ленты держат одни значения.
    assert.equal(roleOf(theme, 'warningText').fg, roleOf(theme, 'statusWarningText').fg, `${mode}: warningText разъезжается с statusWarningText`);
    assert.equal(roleOf(theme, 'dangerText').fg, roleOf(theme, 'statusErrorText').fg, `${mode}: dangerText разъезжается с statusErrorText`);
  }
});

function snapshotOf(feed: SessionSnapshot['feed']): SessionSnapshot {
  return {
    sessionId: 't', revision: 1, epoch: 0, feed, streaming: false, streamTail: '',
    pending: [], permissionCount: 0, permission: null, model: null, mode: null, personaId: null, activity: null,
  };
}

test('статус ленты дублирован маркером: цвет никогда не единственный носитель', () => {
  const rows = feedRows(snapshotOf([
    { kind: 'print', text: 'упал', style: 'error' },
    { kind: 'print', text: 'готово', style: 'success' },
    { kind: 'print', text: 'обычная', style: 'plain' },
    { kind: 'status', text: 'обрыв связи', style: 'error', event: true },
    { kind: 'status', text: 'итог хода', style: 'muted', event: true },
    { kind: 'error', text: 'отказ' },
  ]), 40);
  const marked = rows.map((row) => ({ text: feedRowText(row), tone: row.tone }));
  // CLI-W3-3: рядовая строка — без маркера (запасной «› » убран); служебные знаки ровно те.
  const expect: Array<{ prefix: string; tone: string }> = [
    { prefix: '! ', tone: 'error' },
    { prefix: '✓ ', tone: 'success' },
    { prefix: '', tone: 'primary' },
    { prefix: '· ', tone: 'error' },
    { prefix: '· ', tone: 'muted' },
    { prefix: '! ', tone: 'error' },
  ];
  assert.equal(marked.length, expect.length, 'строк ленты больше/меньше ожидаемых');
  marked.forEach((row, i) => {
    const want = expect[i]!;
    assert.ok(row.text.startsWith(want.prefix), `строка ${i}: маркер не «${want.prefix}» — ${JSON.stringify(row.text)}`);
    assert.equal(row.tone, want.tone, `строка ${i}: тон не ${want.tone}`);
  });
  // Рядовая строка — ровно свой текст, без какого бы то ни было префикса (CLI-W3-3).
  assert.equal(marked[2]!.text, 'обычная', 'рядовая строка получила префикс');
});

test('CLI-W3-3: рендер ленты не рисует цветовых литералов — цвета только из ролей темы', () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '../src/tui/jsvision/feed-view.ts'), 'utf8');
  assert.ok(!/['"`]#[0-9A-Fa-f]{3,8}['"`]/.test(source), 'в feed-view.ts найден цветовой литерал');
});
