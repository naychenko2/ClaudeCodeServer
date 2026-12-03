// CLI-W4-THEME: палитра «Поля» темы @jsvision (светлая и тёмная) и её контраст.
//
// Что проверяет файл:
// 1. фактические текстовые пары карты темы — пары палитры «Поля» — ≥5,2:1 в RGB
//    и после downsampling в xterm-256 реальными nearest256/rgb256 установленного
//    JSVision 1.7.1; исключений нет ни в одной теме;
// 2. значения карты — ровно перечисленные цвета палитры «Поля» (таблица
//    «Поля» в docs/mockups/cli-tui-proto/w4-turbovision.md; визуальный образец —
//    docs/mockups/cli-tui-proto/w4-margins.html). CLI-палитра своя и больше не
//    повторяет токены веб-темы (frontend/src/lib/theme.css) — веб-тема этим шагом
//    не меняется, и равенство ей больше не диктует значения CLI;
// 3. живые сочетания статусного текста: статусные строки ленты и живая строка
//    состояния берут fg статусной роли, а фон — фона окна (feed-view.ts:211-212,
//    app.ts:295-296); маркер «↓ новые сообщения» берёт пару 'working' целиком на
//    фоне ленты = фон окна (feed-view.ts:264-265). Каждый статусный fg на фоне
//    окна — тоже ≥5,2:1 в обеих темах и в 256;
// 4. статусные роли различимы между собой и с основным текстом, а
//    warningText/dangerText библиотеки держат значения statusWarningText/
//    statusErrorText (путь Text severity и путь ленты не разъезжаются);
// 5. статусная строка ленты сохраняет текстовый маркер ('! ', '✓ ', '· ') — цвет
//    никогда не единственный носитель;
// 6. графические линии (navSectionDivider, рамки) — цвет line палитры, не текстовая
//    пара: их проверка — существование роли, контраст к ним не применяется.
//
// Знак ◐ на выбранной/фокусной строке наследует fg её заливки (app.ts:478) — эти
// пары (listSelected/listFocused) уже в списке. Акселератор совпадает с цветом
// своей пары (сноска ¹ таблицы), отдельный акцентный тон не проверяется.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { contrastRatio, nearest256, rgb256, toRgb, type Color } from '@jsvision/core';

import type { SessionSnapshot } from '../src/session/snapshot.ts';
import { feedRowText, feedRows } from '../src/tui/jsvision/feed-view.ts';
import { STATUS_ROLE_KEYS, aiHomeThemes } from '../src/tui/jsvision/theme.ts';

const WCAG_MIN = 5.2;

// Палитра «Поля»: значения — ровно таблица «Поля» (w4-turbovision.md), имена —
// по назначению в макете. Это ожидающая сторона контракта: карта темы обязана
// держать ровно эти цвета; свои значения темы измеряются здесь, а не берутся из неё.
const PALETTE = {
  light: {
    ink: '#292017',
    paper: '#fff9ee',
    inkDim: '#534333',
    barInk: '#422c28',
    barBg: '#fff5e6',
    selInk: '#534033',
    selBg: '#fff5e5',
    focusInk: '#fff5e6',
    focusBg: '#663153',
    workInk: '#643054',
    workBg: '#eed9ed',
    dialogBg: '#f8efe0',
    warnInk: '#713509',
    errInk: '#8e2423',
    okInk: '#245330',
    userBg: '#f5e7d9',
    inputBg: '#efe4d1',
    line: '#a49480',
  },
  dark: {
    ink: '#fff3e3',
    paper: '#251e19',
    inkDim: '#d1bfae',
    barInk: '#f6dfcc',
    barBg: '#3a2b29',
    selInk: '#ffd5b4',
    selBg: '#392424',
    focusInk: '#2b1d19',
    focusBg: '#e0acce',
    workInk: '#e5b9db',
    workBg: '#433346',
    dialogBg: '#342a22',
    warnInk: '#ffc187',
    errInk: '#ffb4ac',
    okInk: '#b8dfa4',
    userBg: '#3d302a',
    inputBg: '#3a2f29',
    line: '#816d5e',
  },
} as const satisfies Record<'light' | 'dark', Record<string, Color>>;

type PaletteKey = keyof (typeof PALETTE)['light'];

/**
 * Стояно-цветной стенд значения в эталонной палитре xterm-256: nearest256 →
 * rgb256 → hex. Те же функции библиотеки, что использует рендер, — не приближение
 * по цветам браузера.
 */
function as256(hex: Color): Color {
  const rgb = toRgb(hex);
  assert.ok(rgb !== null, `цвет ${hex} не разлагается в RGB`);
  const stand = rgb256(nearest256(rgb));
  return `#${[stand.r, stand.g, stand.b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Проект role-объекта карты темы, каким его видит тест (поля интересующие нас). */
type ThemeRoleView = { fg: Color; bg: Color; hotkey?: Color; title?: Color; border?: Color; pattern?: string };

function roleOf(theme: Record<string, ThemeRoleView>, name: string): ThemeRoleView {
  const role = theme[name];
  assert.ok(role !== undefined, `роль ${name} отсутствует в карте`);
  return role;
}

type RolePair = {
  /** Роль карты темы. */
  role: string;
  /** Ключ палитры для fg. */
  fg: PaletteKey;
  /** Ключ палитры для bg. */
  bg: PaletteKey;
};

// Текстовые пары обеих тем: порядок строк = порядок таблицы «Поля»
// (окно/навигатор/меню/вкладки/плашки/выбор/фокус/строка хода/реплика/поля/
// диалог-кнопки/статусы) — сверка с таблицей построчная.
const ROLE_PAIRS: RolePair[] = [
  { role: 'window', fg: 'ink', bg: 'paper' },
  { role: 'staticText', fg: 'ink', bg: 'paper' },
  { role: 'listNormal', fg: 'ink', bg: 'paper' },
  { role: 'windowInactive', fg: 'inkDim', bg: 'paper' },
  { role: 'label', fg: 'inkDim', bg: 'paper' },
  { role: 'tabInactive', fg: 'inkDim', bg: 'paper' },
  { role: 'navProjectsHeading', fg: 'barInk', bg: 'barBg' },
  { role: 'navChatsHeading', fg: 'barInk', bg: 'barBg' },
  { role: 'menuBar', fg: 'barInk', bg: 'barBg' },
  { role: 'chatSettingsBar', fg: 'barInk', bg: 'barBg' },
  { role: 'statusBar', fg: 'barInk', bg: 'barBg' },
  { role: 'statusKeycap', fg: 'selInk', bg: 'selBg' },
  { role: 'listSelected', fg: 'selInk', bg: 'selBg' },
  { role: 'tabActive', fg: 'selInk', bg: 'selBg' },
  { role: 'gridSelectedRow', fg: 'selInk', bg: 'selBg' },
  { role: 'menuSelected', fg: 'selInk', bg: 'selBg' },
  { role: 'statusSelected', fg: 'selInk', bg: 'selBg' },
  { role: 'buttonDefault', fg: 'selInk', bg: 'selBg' },
  { role: 'inputSelection', fg: 'selInk', bg: 'selBg' },
  { role: 'memoSelected', fg: 'selInk', bg: 'selBg' },
  { role: 'listFocused', fg: 'focusInk', bg: 'focusBg' },
  { role: 'tabFocused', fg: 'focusInk', bg: 'focusBg' },
  { role: 'buttonFocused', fg: 'focusInk', bg: 'focusBg' },
  { role: 'chatWorkingRow', fg: 'ink', bg: 'workBg' },
  { role: 'chatWorkingMark', fg: 'workInk', bg: 'workBg' },
  { role: 'statusWorkingText', fg: 'workInk', bg: 'paper' },
  { role: 'userMessage', fg: 'ink', bg: 'userBg' },
  { role: 'inputNormal', fg: 'ink', bg: 'inputBg' },
  { role: 'inputSelected', fg: 'ink', bg: 'inputBg' },
  { role: 'inputPlaceholder', fg: 'ink', bg: 'inputBg' },
  { role: 'memoNormal', fg: 'ink', bg: 'inputBg' },
  { role: 'dialog', fg: 'ink', bg: 'dialogBg' },
  { role: 'button', fg: 'ink', bg: 'dialogBg' },
  { role: 'buttonShortcut', fg: 'ink', bg: 'dialogBg' },
  { role: 'statusWarningText', fg: 'warnInk', bg: 'dialogBg' },
  { role: 'statusErrorText', fg: 'errInk', bg: 'paper' },
  { role: 'statusSuccessText', fg: 'okInk', bg: 'paper' },
];

for (const mode of ['light', 'dark'] as const) {
  test(`${mode}: текстовые пары карты — ≥${WCAG_MIN}:1 в RGB и после nearest256/rgb256`, () => {
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    for (const pair of ROLE_PAIRS) {
      const role = roleOf(theme, pair.role);
      // Контраст измеряется по фактическим значениям карты (не по ожидающей
      // палитре): подмена текста цветом его фона даёт 1:1 и краснит именно здесь.
      const rgbRatio = contrastRatio(role.fg, role.bg);
      assert.ok(rgbRatio >= WCAG_MIN, `${mode}: ${pair.role} ${role.fg} на ${role.bg} = ${rgbRatio.toFixed(2)} < ${WCAG_MIN}`);
      const fg256 = as256(role.fg);
      const bg256 = as256(role.bg);
      const xtermRatio = contrastRatio(fg256, bg256);
      assert.ok(xtermRatio >= WCAG_MIN, `${mode}: ${pair.role} в xterm-256 ${fg256} на ${bg256} = ${xtermRatio.toFixed(2)} < ${WCAG_MIN}`);
    }
  });

  test(`${mode}: значения карты — ровно палитра «Поля»`, () => {
    const palette = PALETTE[mode];
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    for (const pair of ROLE_PAIRS) {
      const role = roleOf(theme, pair.role);
      assert.equal(role.fg, palette[pair.fg], `${mode}: ${pair.role}.fg должен быть ${pair.fg} (${palette[pair.fg]})`);
      assert.equal(role.bg, palette[pair.bg], `${mode}: ${pair.role}.bg должен быть ${pair.bg} (${palette[pair.bg]})`);
    }
    // Desktop — ровный paper без узора (строка таблицы).
    const desktop = roleOf(theme, 'desktop');
    assert.equal(desktop.bg, palette.paper, `${mode}: desktop.bg должен быть paper`);
    assert.equal(desktop.pattern, ' ', `${mode}: desktop обязан быть ровным, без узора`);
    // Заголовок окна берёт пару поверхности, не цвет графической рамки (сноска ¹).
    const title = roleOf(theme, 'window').title!;
    assert.equal(title, palette.ink, `${mode}: window.title должен быть ink поверхности`);
    assert.ok(contrastRatio(title, palette.paper) >= WCAG_MIN, `${mode}: window.title на paper ниже ${WCAG_MIN}`);
    // Диалог — свой фон и своя шапка той же пары, без декоративного акцента.
    assert.equal(roleOf(theme, 'dialog').title, palette.ink, `${mode}: dialog.title должен быть ink`);
    // Акселератор совпадает с цветом своей пары (сноска ¹): отдельного тона нет.
    assert.equal(roleOf(theme, 'menuBar').hotkey, palette.barInk, `${mode}: hotkey menuBar должен быть цветом пары`);
    assert.equal(roleOf(theme, 'statusBar').hotkey, palette.barInk, `${mode}: hotkey statusBar должен быть цветом пары`);
    // Placeholder — та же читаемая пара поля (сноска ¹): отличие словом и позицией.
    assert.equal(roleOf(theme, 'inputPlaceholder').fg, roleOf(theme, 'inputNormal').fg, `${mode}: placeholder не пара поля`);
    assert.equal(roleOf(theme, 'inputPlaceholder').bg, roleOf(theme, 'inputNormal').bg, `${mode}: placeholder не фон поля`);
    // Графические линии — цвет line палитры; это не текстовая пара, контраст не меряем.
    assert.equal(roleOf(theme, 'navSectionDivider').fg, palette.line, `${mode}: navSectionDivider должен быть line`);
    assert.equal(roleOf(theme, 'window').border, palette.line, `${mode}: window.border должен быть line`);
  });

  test(`${mode}: живые сочетания статусных текстов на фоне окна — ≥${WCAG_MIN}:1`, () => {
    const palette = PALETTE[mode];
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    // Статусные строки ленты и живая строка состояния рисуют fg статусной роли на
    // фоне окна (feed-view.ts:211-212, app.ts:295-296); маркер «новые сообщения»
    // берёт пару 'working' целиком (feed-view.ts:264-265) — её bg обязан быть
    // фоном окна, иначе живая пара разъедется с declared.
    for (const kind of Object.keys(STATUS_ROLE_KEYS) as Array<keyof typeof STATUS_ROLE_KEYS>) {
      const role = roleOf(theme, STATUS_ROLE_KEYS[kind]);
      const rgbRatio = contrastRatio(role.fg, roleOf(theme, 'window').bg);
      assert.ok(rgbRatio >= WCAG_MIN, `${mode}: статусный текст ${kind} на фоне окна = ${rgbRatio.toFixed(2)} < ${WCAG_MIN}`);
      const xtermRatio = contrastRatio(as256(role.fg), as256(roleOf(theme, 'window').bg));
      assert.ok(xtermRatio >= WCAG_MIN, `${mode}: статусный текст ${kind} на фоне окна в xterm-256 = ${xtermRatio.toFixed(2)} < ${WCAG_MIN}`);
    }
    assert.equal(roleOf(theme, STATUS_ROLE_KEYS.working).bg, roleOf(theme, 'window').bg, `${mode}: bg 'working' разъезжается с фоном ленты`);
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
