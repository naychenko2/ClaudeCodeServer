// CLI-W4-THEME: палитра «Turbo Vision — Синяя классика» темы @jsvision и её контраст.
//
// Что проверяет файл:
// 1. фактические текстовые пары карты темы — пары синей колонки — ≥5,2:1 в RGB
//    и после downsampling в xterm-256 реальными nearest256/rgb256 установленного
//    JSVision 1.7.1;
// 2. значения карты — ровно синяя колонка таблицы «Turbo Vision — Синяя классика»
//    (docs/mockups/cli-tui-proto/w4-turbovision.md; образец — w4-borland.html,
//    палитра «dark»). Обе темы карты держат одну схему (решение владельца: серая
//    тема — сравнение в HTML, палитра «Поля» не внедрена) — их значения равны
//    построчно;
// 3. значения палитры — канонические RGB 16 базовых цветов: nearest16 той же
//    библиотеки отображает их ровно в имена blue/brightBlack/brightWhite/black/
//    cyan/brightCyan/red — на 16 цветах имена точны, оттенок задаёт терминал;
// 4. живые сочетания статусного текста: лента и живая строка берут статусную роль
//    парой целиком (R-CLI-W4-THEME, major 2: feed-view.ts toneFace, app.ts LiveText) —
//    белая ошибка на красном фоне своей роли; каждая статусная пара ≥5,2:1 в RGB и
//    256; bg 'working'/'success' = фон окна (рабочая строка не меняет подложку ленты);
//    маркер «↓ новые сообщения» берёт пару 'working' целиком (feed-view.ts).
//    warningText/dangerText рисует библиотека через Text severity парой целиком
//    (controls/text.js:75-78) — их declared-пары и есть реальные. statusSuccessText:
//    синяя колонка не даёт цвета успеха — роль держит пару основного текста, смысл
//    несёт маркер '✓ ' (исключение зафиксировано здесь и в комментарии темы);
// 5. статусные роли с своим цветом (working/error/warning) различимы между собой
//    и с основным текстом; warningText/dangerText держат значения статусных ролей;
// 6. статусная строка ленты сохраняет текстовый маркер ('! ', '✓ ', '· ') — цвет
//    никогда не единственный носитель;
// 7. графические линии (рамки, разделитель, тень) — не текстовая пара: проверка —
//    существование роли и её цвет, контраст не применяется;
// 8. выбор и отклик нажатия (menuSelected/statusSelected/buttonDefault) — пара,
//    отличная от полосы/обычной кнопки: библиотека рисует их только заливкой,
//    без знака (B1 возврата финала aa77854d; рендер-доказательство —
//    tui-jsvision-app.test.ts, кадр 80×24, F10 → ↓).
//
// Знак ◐ на выбранной/фокусной строке наследует fg её заливки (app.ts:478) — эти
// пары (listSelected/listFocused) уже в списке.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ANSI16_ORDER, contrastRatio, nearest16, nearest256, rgb256, toRgb, type Color } from '@jsvision/core';

import type { SessionSnapshot } from '../src/session/snapshot.ts';
import { feedRowText, feedRows } from '../src/tui/jsvision/feed-view.ts';
import { STATUS_ROLE_KEYS, aiHomeThemes } from '../src/tui/jsvision/theme.ts';

const WCAG_MIN = 5.2;

// «Синяя классика»: значения — ровно синяя колонка таблицы и палитра «dark»
// образца w4-borland.html. Одна схема на обе темы карты.
const PALETTE = {
  ink: '#FFFFFF',
  blue: '#0000AA',
  dim: '#AAAAAA',
  gray: '#AAAAAA',
  onGray: '#000000',
  cyan: '#00AAAA',
  brightCyan: '#55FFFF',
  userInk: '#AAAAAA',
  userBg: '#000000',
  red: '#AA0000',
  line: '#FFFFFF',
} as const satisfies Record<string, Color>;

type PaletteKey = keyof typeof PALETTE;

// Канонические имена 16 базовых цветов для значений палитры (ANSI16_ORDER библиотеки).
const ANSI16_NAMES: Partial<Record<PaletteKey, string>> = {
  ink: 'brightWhite',
  blue: 'blue',
  dim: 'brightBlack',
  onGray: 'black',
  cyan: 'cyan',
  brightCyan: 'brightCyan',
  red: 'red',
};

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

// Текстовые пары карты: порядок строк = порядок синей колонки таблицы
// (поле/окно/вторичный/шапки-меню-полосы/клавиши-ход/выбор/фокус/реплика/поля/
// диалог-кнопки/статусы).
const ROLE_PAIRS: RolePair[] = [
  { role: 'window', fg: 'ink', bg: 'blue' },
  { role: 'staticText', fg: 'ink', bg: 'blue' },
  { role: 'listNormal', fg: 'ink', bg: 'blue' },
  { role: 'windowInactive', fg: 'dim', bg: 'blue' },
  { role: 'tabInactive', fg: 'dim', bg: 'blue' },
  { role: 'navProjectsHeading', fg: 'ink', bg: 'blue' },
  { role: 'navChatsHeading', fg: 'ink', bg: 'blue' },
  { role: 'chatSettingsBar', fg: 'ink', bg: 'blue' },
  { role: 'menuBar', fg: 'onGray', bg: 'gray' },
  { role: 'statusBar', fg: 'onGray', bg: 'gray' },
  // Выбор и отклик нажатия — инверсия полосы чёрным по белому: библиотека
  // рисует фокус попапа только заливкой без знака (popup.js:112-115), поэтому
  // его пара не может совпадать с полосой (B1 возврата финала aa77854d).
  { role: 'menuSelected', fg: 'onGray', bg: 'ink' },
  { role: 'statusSelected', fg: 'onGray', bg: 'ink' },
  { role: 'statusKeycap', fg: 'onGray', bg: 'cyan' },
  { role: 'chatWorkingRow', fg: 'onGray', bg: 'cyan' },
  { role: 'chatWorkingMark', fg: 'onGray', bg: 'cyan' },
  { role: 'listSelected', fg: 'onGray', bg: 'gray' },
  { role: 'tabActive', fg: 'onGray', bg: 'gray' },
  { role: 'gridSelectedRow', fg: 'onGray', bg: 'gray' },
  { role: 'buttonDefault', fg: 'onGray', bg: 'ink' },
  { role: 'listFocused', fg: 'onGray', bg: 'brightCyan' },
  { role: 'tabFocused', fg: 'onGray', bg: 'brightCyan' },
  { role: 'buttonFocused', fg: 'onGray', bg: 'brightCyan' },
  { role: 'userMessage', fg: 'userInk', bg: 'userBg' },
  // Поле — своей чёрной подложкой (row «inputNormal, memoNormal #55FFFF/#000000»,
  // в образце — пара «input»): тот же чёрный, что плашка реплики.
  { role: 'inputNormal', fg: 'brightCyan', bg: 'userBg' },
  { role: 'inputSelected', fg: 'brightCyan', bg: 'userBg' },
  { role: 'inputPlaceholder', fg: 'brightCyan', bg: 'userBg' },
  { role: 'memoNormal', fg: 'brightCyan', bg: 'userBg' },
  { role: 'inputSelection', fg: 'blue', bg: 'ink' },
  { role: 'memoSelected', fg: 'blue', bg: 'ink' },
  { role: 'dialog', fg: 'onGray', bg: 'gray' },
  { role: 'label', fg: 'onGray', bg: 'gray' },
  { role: 'button', fg: 'onGray', bg: 'gray' },
  { role: 'buttonShortcut', fg: 'onGray', bg: 'gray' },
  { role: 'statusWarningText', fg: 'red', bg: 'ink' },
  { role: 'warningText', fg: 'red', bg: 'ink' },
  { role: 'statusErrorText', fg: 'ink', bg: 'red' },
  { role: 'dangerText', fg: 'ink', bg: 'red' },
  { role: 'statusWorkingText', fg: 'brightCyan', bg: 'blue' },
  // success: синяя колонка не даёт цвета успеха — роль держит пару основного
  // текста (смысл несёт маркер '✓ '); пара = окно, проверена как текстовая.
  { role: 'statusSuccessText', fg: 'ink', bg: 'blue' },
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

  test(`${mode}: значения карты — ровно синяя колонка; обе темы держат одну схему`, () => {
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    for (const pair of ROLE_PAIRS) {
      const role = roleOf(theme, pair.role);
      assert.equal(role.fg, PALETTE[pair.fg], `${mode}: ${pair.role}.fg должен быть ${pair.fg} (${PALETTE[pair.fg]})`);
      assert.equal(role.bg, PALETTE[pair.bg], `${mode}: ${pair.role}.bg должен быть ${pair.bg} (${PALETTE[pair.bg]})`);
    }
    // Одна синяя схема на обе темы: значения light и dark равны построчно —
    // серая тема макета и палитра «Поля» в карту не входили.
    const other = aiHomeThemes[mode === 'light' ? 'dark' : 'light'] as unknown as Record<string, ThemeRoleView>;
    for (const pair of ROLE_PAIRS) {
      assert.deepEqual(roleOf(theme, pair.role), roleOf(other, pair.role), `${mode}: ${pair.role} разъезжается с другой темой`);
    }
    // Desktop — синее поле с крапинкой светлым по синему (row «desktop (крапинка)»).
    const desktop = roleOf(theme, 'desktop');
    assert.equal(desktop.bg, PALETTE.blue, `${mode}: desktop.bg должен быть blue`);
    assert.equal(desktop.fg, PALETTE.dim, `${mode}: узор крапинки должен быть dim`);
    assert.equal(desktop.pattern, '░', `${mode}: desktop обязан быть с крапинкой`);
    assert.ok(contrastRatio(desktop.fg, desktop.bg) >= WCAG_MIN, `${mode}: крапинка desktop ниже ${WCAG_MIN}`);
    // Заголовки в рамках — по той же паре, что и фон рамки (сноска таблицы).
    const winTitle = roleOf(theme, 'window').title!;
    const dlgTitle = roleOf(theme, 'dialog').title!;
    assert.equal(winTitle, PALETTE.ink, `${mode}: window.title должен быть парой рамки`);
    assert.ok(contrastRatio(winTitle, PALETTE.blue) >= WCAG_MIN, `${mode}: window.title на blue ниже ${WCAG_MIN}`);
    assert.equal(dlgTitle, PALETTE.onGray, `${mode}: dialog.title должен быть парой диалога`);
    assert.ok(contrastRatio(dlgTitle, PALETTE.gray) >= WCAG_MIN, `${mode}: dialog.title на gray ниже ${WCAG_MIN}`);
    // Акселератор — цвет своей пары; отдельного акцентного тона схема не даёт.
    assert.equal(roleOf(theme, 'menuBar').hotkey, PALETTE.onGray, `${mode}: hotkey menuBar должен быть цветом пары`);
    assert.equal(roleOf(theme, 'statusBar').hotkey, PALETTE.onGray, `${mode}: hotkey statusBar должен быть цветом пары`);
    // Выбор отличим от полосы: пары menuSelected/statusSelected/buttonDefault —
    // не пары полосы/обычной кнопки (библиотека различает их только заливкой:
    // popup.js:112-115, menubar.js:79-80, button.js:112-114 — знака нет).
    assert.notEqual(roleOf(theme, 'menuSelected').bg, roleOf(theme, 'menuBar').bg, `${mode}: фон выбранной строки попапа совпадает с фоном меню-бара`);
    assert.notEqual(roleOf(theme, 'statusSelected').bg, roleOf(theme, 'statusBar').bg, `${mode}: фон нажатого пункта статуса совпадает с фоном полосы`);
    assert.notEqual(roleOf(theme, 'buttonDefault').bg, roleOf(theme, 'button').bg, `${mode}: плашка default-кнопки совпадает с обычной кнопкой`);
    // Placeholder — та же читаемая пара поля: отличие словом и позицией.
    assert.equal(roleOf(theme, 'inputPlaceholder').fg, roleOf(theme, 'inputNormal').fg, `${mode}: placeholder не пара поля`);
    assert.equal(roleOf(theme, 'inputPlaceholder').bg, roleOf(theme, 'inputNormal').bg, `${mode}: placeholder не фон поля`);
    // Инвариант эталона: поле визуально отделено от ленты своей подложкой —
    // bg поля не может быть фоном окна (row «#55FFFF/#000000», в образце — «input»).
    assert.notEqual(roleOf(theme, 'inputNormal').bg, roleOf(theme, 'window').bg, `${mode}: фон поля совпадает с фоном окна`);
    // Графические линии — не текстовая пара: цвет и существование, контраст не меряем.
    assert.equal(roleOf(theme, 'navSectionDivider').fg, PALETTE.line, `${mode}: navSectionDivider должен быть белой линией (row «рамка окна»)`);
    assert.equal(roleOf(theme, 'window').border, PALETTE.line, `${mode}: window.border должен быть line`);
    assert.equal(roleOf(theme, 'dialog').border, PALETTE.onGray, `${mode}: dialog.border должен быть чёрным (row «рамка диалога»)`);
    assert.equal(roleOf(theme, 'shadow').fg, PALETTE.onGray, `${mode}: тень окна должна быть чёрной (row «shadow» образца)`);
  });

  test(`${mode}: значения палитры — канонические имена 16 базовых цветов`, () => {
    for (const [key, hex] of Object.entries(PALETTE) as Array<[PaletteKey, Color]>) {
      const want = ANSI16_NAMES[key];
      if (want === undefined) continue;
      const rgb = toRgb(hex);
      assert.ok(rgb !== null, `${hex} не разлагается в RGB`);
      const name = ANSI16_ORDER[nearest16(rgb)];
      assert.equal(name, want, `${key} (${hex}) на 16 цветах должен быть ${want}, а не ${name}`);
    }
  });

  test(`${mode}: живые сочетания статусных текстов — свои пары целиком, ≥${WCAG_MIN}:1`, () => {
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    // Лента и живая строка состояния рисуют статусную роль парой целиком
    // (R-CLI-W4-THEME, major 2: feed-view.ts toneFace, app.ts LiveText): строка
    // ошибки — белым на красном фоне своей роли (фактический фон ошибки), а не
    // fg на фоне окна. Каждая статусная пара — ≥WCAG_MIN и в RGB, и в 256.
    // 'working' и 'success' держат фон окна (bg этих ролей = фон окна): рабочая
    // строка не меняет подложку ленты. Маркер «новые сообщения» берёт пару
    // 'working' целиком (feed-view.ts) — её bg обязан быть фоном окна, иначе
    // живая пара разъедется с declared. warning в ленте нет (FeedTone не
    // содержит 'warning'); его реальный путь — Text severity парой целиком
    // (проверен declared-парой выше).
    for (const kind of ['error', 'success', 'working'] as const) {
      const role = roleOf(theme, STATUS_ROLE_KEYS[kind]);
      const rgbRatio = contrastRatio(role.fg, role.bg);
      assert.ok(rgbRatio >= WCAG_MIN, `${mode}: статусная пара ${kind} ${role.fg}/${role.bg} = ${rgbRatio.toFixed(2)} < ${WCAG_MIN}`);
      const xtermRatio = contrastRatio(as256(role.fg), as256(role.bg));
      assert.ok(xtermRatio >= WCAG_MIN, `${mode}: статусная пара ${kind} в xterm-256 = ${xtermRatio.toFixed(2)} < ${WCAG_MIN}`);
    }
    assert.equal(roleOf(theme, STATUS_ROLE_KEYS.error).bg, PALETTE.red, `${mode}: фон ошибки не красный (row «statusErrorText, dangerText»)`);
    assert.equal(roleOf(theme, STATUS_ROLE_KEYS.working).bg, roleOf(theme, 'window').bg, `${mode}: bg 'working' разъезжается с фоном ленты`);
  });
}

test('статусные роли различимы парами; success и error в ленте несут смысл маркером', () => {
  for (const mode of ['light', 'dark'] as const) {
    const theme = aiHomeThemes[mode] as unknown as Record<string, ThemeRoleView>;
    // Различимость меряется парой (fg+bg), а не только fg: в синей схеме error —
    // белый текст на красном (красный несёт bg пути Text severity), а в ленте
    // его различит маркер '! ' — цвет там не носитель. working/warning имеют
    // свои fg; success исключён осознанно: синяя колонка не даёт цвета успеха,
    // роль держит пару основного текста, смысл несёт маркер '✓ '.
    const pairOf = (name: string) => `${roleOf(theme, name).fg}/${roleOf(theme, name).bg}`;
    const statusPairs = (['working', 'warning', 'error'] as const).map((k) => pairOf(STATUS_ROLE_KEYS[k]));
    assert.equal(new Set(statusPairs).size, statusPairs.length, `${mode}: статусные пары совпадают между собой`);
    for (const p of statusPairs) {
      assert.notEqual(p, pairOf('window'), `${mode}: статусная пара совпадает с окном`);
      assert.notEqual(p, pairOf('windowInactive'), `${mode}: статусная пара совпадает с приглушённым текстом`);
    }
    assert.notEqual(roleOf(theme, STATUS_ROLE_KEYS.warning).fg, roleOf(theme, 'window').fg, `${mode}: warning должен иметь свой fg`);
    assert.notEqual(roleOf(theme, STATUS_ROLE_KEYS.working).fg, roleOf(theme, 'window').fg, `${mode}: working должен иметь свой fg`);
    assert.equal(pairOf(STATUS_ROLE_KEYS.success), pairOf('window'), `${mode}: success должен быть парой окна (в схеме цвета успеха нет)`);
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
