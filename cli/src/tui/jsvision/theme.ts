// Тема AI Home для экрана @jsvision: светлая и тёмная палитры «Поля» (CLI-W4-THEME).
// Значения — таблица «Поля» в docs/mockups/cli-tui-proto/w4-turbovision.md; визуальный
// образец — docs/mockups/cli-tui-proto/w4-margins.html (обе темы, RGB и xterm-256).
// Это своя CLI-палитра: она больше не повторяет токены frontend/src/lib/theme.css,
// и веб-тема этим шагом не меняется. Все текстовые пары таблицы ≥5,2:1 и в RGB,
// и после downsampling nearest256/rgb256 установленного JSVision 1.7.1 (проверка —
// test/tui-jsvision-theme.test.ts).
//
// Схема ролей прежняя (CLI-W2-4 / CLI-W3-5 / CLI-W3-7): статусные текстовые роли
// (statusSuccessText/statusWorkingText/statusWarningText/statusErrorText), активный
// выбор (listFocused/listSelected/gridSelectedRow/tabActive/tabInactive/button*),
// служебные метки (menuBar/statusBar/menuSelected/statusSelected/input*), визуальный
// язык навигатора и строк чатов (navProjectsHeading/navChatsHeading/navSectionDivider/
// chatWorkingRow/chatWorkingMark/tabFocused/statusKeycap), реплика человека
// (userMessage) и строка настроек (chatSettingsBar). Имена и помощники для
// потребителей не изменились — изменились только значения.
//
// Отличия «Полей» от прежней карты по смыслу таблицы:
// - фон окна = основной бумажный (не «карточный»): лента и lists живут на paper;
// - диалог и кнопки — на своей тёплой подложке dialogBg, текст в диалоге — основной;
// - warningText/statusWarningText измерены на фоне диалога (единственный статусный
//   текст, который в диалоге и есть); живой статусный текст consumers рисуют fg на
//   фоне окна — эти сочетания тоже в проверке;
// - secondary-текст (windowInactive/tabInactive/label) остаётся ≥5,2:1 без исключений;
// - placeholder — та же читаемая пара поля, отличие по слову и позиции, не по
//   низкому контрасту (сноска ¹ таблицы);
// - акселератор совпадает с цветом своей пары, дополнительный сигнал — подчёркивание
//   (сноска ¹ таблицы); отдельных акцентных тонов у «Полей» нет;
// - графические линии (navSectionDivider, рамки) — цветом карты, в порог не входят.

import { createTheme, type Color, type Theme, type ThemeRole } from '@jsvision/core';
import type { DrawContext } from '@jsvision/ui';

// Палитра «Поля»: имена — по назначению в макете, значения — ровно таблица.
type Palette = {
  /** Основной текст: окно, лента, списки, текст в диалоге, заголовки поверхностей. */
  ink: Color;
  /** Основной фон: desktop, окно, поля статуса. */
  paper: Color;
  /** Вторичный текст: неактивное окно, неактивная вкладка, label. */
  inkDim: Color;
  /** Локальный фон навигатора (в таблице — «listNormal в навигаторе»; рисующего
   * места у него в этой волне нет, значение держится для CLI-W4-LAYOUT). */
  navField: Color;
  /** Плашка служебных полос: шапки секций, меню, статус-строка, строка настроек. */
  barInk: Color;
  barBg: Color;
  /** Выбор (открытый пункт, активная вкладка, default-кнопка) и плашка клавиши. */
  selInk: Color;
  selBg: Color;
  /** Фокус (фокусная строка/вкладка/кнопка). */
  focusInk: Color;
  focusBg: Color;
  /** Строка идущего хода и её знак ◐; знак «в ожидании» на фоне окна. */
  workInk: Color;
  workBg: Color;
  /** Диалог и кнопки: своя тёплая подложка, текст — основной. */
  dialogBg: Color;
  /** Статусные тексты: warning — на фоне диалога, error/success — на фоне окна. */
  warnInk: Color;
  errInk: Color;
  okInk: Color;
  /** Реплика человека в ленте. */
  userBg: Color;
  /** Поля ввода и memo. */
  inputBg: Color;
  /** Графика: рамки и разделители (не текстовая пара). */
  line: Color;
};

const lightPalette: Palette = {
  ink: '#292017',
  paper: '#fff9ee',
  inkDim: '#534333',
  navField: '#f4ebd9',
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
};

const darkPalette: Palette = {
  ink: '#fff3e3',
  paper: '#251e19',
  inkDim: '#d1bfae',
  navField: '#2d2520',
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
};

// Статусные имена карты темы (CLI-W2-4): roleOverrides мержит их построчно, как любой
// другой роль — карта остаётся plain data, а consumer'ы читают одно имя на статус.
export type StatusRoleName = 'success' | 'working' | 'warning' | 'error';
export const STATUS_ROLE_KEYS: Record<StatusRoleName, 'statusSuccessText' | 'statusWorkingText' | 'statusErrorText' | 'statusWarningText'> = {
  success: 'statusSuccessText',
  working: 'statusWorkingText',
  warning: 'statusWarningText',
  error: 'statusErrorText',
};
/** Имя роли реплики человека в ленте (CLI-W3-3) — вне STATUS_ROLE_KEYS: это не статус. */
export const USER_MESSAGE_ROLE_KEY = 'userMessage';
/** Имя роли строки настроек под вкладками (CLI-W3-5) — тоже вне STATUS_ROLE_KEYS: это не статус. */
export const CHAT_SETTINGS_BAR_ROLE_KEY = 'chatSettingsBar';
// Роли визуального языка навигатора и строк чатов (CLI-W3-7): это не статусы хода —
// это постоянные признаки секций, строки и знака. Имена — ровно имена спецификации шага.
/** Шапка «Проекты»: плашка служебной полосы (тот же знак навигации, что у меню). */
export const NAV_PROJECTS_HEADING_ROLE_KEY = 'navProjectsHeading';
/** Шапка «Чаты · <проект>»: та же плашка с заголовочным текстом. */
export const NAV_CHATS_HEADING_ROLE_KEY = 'navChatsHeading';
/** Графическая граница секций (без текста): цвет линии — line палитры. */
export const NAV_SECTION_DIVIDER_ROLE_KEY = 'navSectionDivider';
/** Текст и фон строки идущего хода в списке чатов. */
export const CHAT_WORKING_ROW_ROLE_KEY = 'chatWorkingRow';
/** Знак ◐ на фоне строки хода (на другой заливке знак наследует её цвет — см. app.ts). */
export const CHAT_WORKING_MARK_ROLE_KEY = 'chatWorkingMark';
/** Фокус на неактивной вкладке; признак выбранной вкладки (плашка + ▸) не перекрывает. */
export const TAB_FOCUSED_ROLE_KEY = 'tabFocused';
/** Плашка клавиши в нижней полосе подсказок. */
export const STATUS_KEYCAP_ROLE_KEY = 'statusKeycap';
export type ExtraRoleKey =
  | typeof CHAT_SETTINGS_BAR_ROLE_KEY
  | typeof NAV_PROJECTS_HEADING_ROLE_KEY
  | typeof NAV_CHATS_HEADING_ROLE_KEY
  | typeof NAV_SECTION_DIVIDER_ROLE_KEY
  | typeof CHAT_WORKING_ROW_ROLE_KEY
  | typeof CHAT_WORKING_MARK_ROLE_KEY
  | typeof TAB_FOCUSED_ROLE_KEY
  | typeof STATUS_KEYCAP_ROLE_KEY;
export type AiHomeTheme = Theme & Record<(typeof STATUS_ROLE_KEYS)[StatusRoleName] | typeof USER_MESSAGE_ROLE_KEY | ExtraRoleKey, ThemeRole>;

// Роль-патчи обеих тем: известные роли библиотеки (меню, окна, диалоги, выбор,
// кнопки, поля) — явными значениями палитры; статусные тексты — своими именами.
// Форма патча — та же, что у неэкспортируемого RoleOverrides библиотеки: роль
// опциональна, поле внутри роли — опционально; extra-поля window/desktop сохраняются
// через Theme[K].
type RolePatches = { readonly [K in keyof Theme]?: Partial<Theme[K]> };
type AiRoleOverrides = RolePatches & Record<(typeof STATUS_ROLE_KEYS)[StatusRoleName] | typeof USER_MESSAGE_ROLE_KEY | ExtraRoleKey, ThemeRole>;

function aiRoleOverrides(p: Palette): AiRoleOverrides {
  return {
    // Меню-бар и статус-строка — одна служебная плашка (та же пара, что у шапок
    // секций и строки настроек): «Поли» не различают их цветом, различает место.
    // Акселератор — цвет самой пары (сноска ¹ таблицы), сигнал — подчёркивание.
    menuBar: { fg: p.barInk, bg: p.barBg, hotkey: p.barInk },
    statusBar: { fg: p.barInk, bg: p.barBg, hotkey: p.barInk },
    // Отклик нажатия — плашка выбора.
    menuSelected: { fg: p.selInk, bg: p.selBg, hotkey: p.selInk },
    statusSelected: { fg: p.selInk, bg: p.selBg, hotkey: p.selInk },
    // Активное окно: рамка и заголовок — графика/текст поверхности, не декоративный
    // акцент (сноска ¹: заголовок берёт пару поверхности). Неактивное — вторичный
    // текст на том же бумажном фоне.
    window: { fg: p.ink, bg: p.paper, border: p.line, title: p.ink, icon: p.ink },
    windowInactive: { fg: p.inkDim, bg: p.paper, border: p.line, title: p.inkDim, icon: p.line },
    // Диалог — своя тёплая подложка (в «Полях» он выделен шапкой и фоном, без тени
    // и двойного контура); текст и заголовок — основные.
    dialog: { fg: p.ink, bg: p.dialogBg, border: p.line, title: p.ink, icon: p.ink },
    // Desktop — ровный paper без узора.
    desktop: { fg: p.ink, bg: p.paper, pattern: ' ' },

    // Статический текст и подписи — пары поверхности (строки таблицы «основной
    // текст» и «вторичный текст»): явные, чтобы ни одна производная роль не
    // выглянулась чужим тоном.
    staticText: { fg: p.ink, bg: p.paper },
    label: { fg: p.inkDim, bg: p.paper },

    // Обычная строка списка — основной текст на бумажном фоне окна (строка таблицы
    // «listNormal»): явная, чтобы производный фон raised (диалог) не подменял поле
    // списка — consumers рисуют список через ctx.color('listNormal') (app.ts, search.ts).
    // Выбор в списках и GRID — открытая плашка выбора; фокус — своей plum-плашкой
    // (открытый/выбранный и фокусный пункты различаются и без цвета: «▸»/«●» против
    // «>»). Выбранный ряд таблицы — та же плашка выбора.
    listNormal: { fg: p.ink, bg: p.paper },
    listFocused: { fg: p.focusInk, bg: p.focusBg },
    listSelected: { fg: p.selInk, bg: p.selBg },
    gridSelectedRow: { fg: p.selInk, bg: p.selBg },
    // Вкладки: активная — плашка выбора с ▸; неактивная — вторичный текст на фоне
    // окна (в «Полях» полоса вкладок не красится, активность несёт ▸ и плашка).
    tabActive: { fg: p.selInk, bg: p.selBg, hotkey: p.selInk },
    tabInactive: { fg: p.inkDim, bg: p.paper, hotkey: p.inkDim },
    // Кнопки — на подложке диалога (в таблице группа «dialog, button, buttonShortcut»):
    // фокусная — plum-плашкой фокуса, основная (default) — плашкой выбора.
    button: { fg: p.ink, bg: p.dialogBg },
    buttonFocused: { fg: p.focusInk, bg: p.focusBg },
    buttonDefault: { fg: p.selInk, bg: p.selBg },
    // Хоткей обычной кнопки рисуется на её же плашке — держим пару face'а.
    buttonShortcut: { fg: p.ink, bg: p.dialogBg },
    // Композер, фильтр и memo — поле inputBg с основным текстом; placeholder —
    // та же читаемая пара поля (сноска ¹: отличие словом и позицией, не контрастом).
    // Выделение текста в поле берёт пару выбора (сноска ¹: фон поля не подменяет
    // выделение).
    inputNormal: { fg: p.ink, bg: p.inputBg },
    inputSelected: { fg: p.ink, bg: p.inputBg },
    inputPlaceholder: { fg: p.ink, bg: p.inputBg },
    inputSelection: { fg: p.selInk, bg: p.selBg },
    memoNormal: { fg: p.ink, bg: p.inputBg },
    memoSelected: { fg: p.selInk, bg: p.selBg },

    // Статусные текстовые роли: warning — на фоне диалога (единственный статусный
    // текст, который рисуется в диалоге: путь Text severity); error/success/working —
    // на фоне окна (там их рисуют consumers: statusLine и лента берут fg, а маркер
    // «новые сообщения» — пару 'working' целиком на фоне ленты = фон окна).
    // Живые сочетания статусных текстов на фоне окна — тоже в проверке теста.
    warningText: { fg: p.warnInk, bg: p.dialogBg },
    statusWarningText: { fg: p.warnInk, bg: p.dialogBg },
    statusSuccessText: { fg: p.okInk, bg: p.paper },
    statusWorkingText: { fg: p.workInk, bg: p.paper },
    statusErrorText: { fg: p.errInk, bg: p.paper },

    // Строка настроек под вкладками (CLI-W3-5): служебная плашка — тот же знак,
    // что у шапок секций и полосы статуса; своя роль, чтобы её фон не следовал за
    // чужим состоянием.
    chatSettingsBar: { fg: p.barInk, bg: p.barBg },

    // Визуальный язык навигатора и строк чатов (CLI-W3-7): шапки секций разводят
    // списки плашкой, разделитель — графическая граница без текста, строка хода —
    // спокойная сливочная подложка с основным текстом, ◐ на ней — workInk; на чужой
    // заливке (фокус/выбор) знак наследует её текст — это решает рисующий (app.ts),
    // здесь только пары.
    [NAV_PROJECTS_HEADING_ROLE_KEY]: { fg: p.barInk, bg: p.barBg },
    [NAV_CHATS_HEADING_ROLE_KEY]: { fg: p.barInk, bg: p.barBg },
    [NAV_SECTION_DIVIDER_ROLE_KEY]: { fg: p.line, bg: p.paper },
    [CHAT_WORKING_ROW_ROLE_KEY]: { fg: p.ink, bg: p.workBg },
    [CHAT_WORKING_MARK_ROLE_KEY]: { fg: p.workInk, bg: p.workBg },
    // Фокус на неактивной вкладке — plum-плашка (тот же знак фокуса, что у списка);
    // выбранная вкладка остаётся на своей плашке выбора с ▸ — per-tab focus в модели
    // библиотеки нет (←/→ сразу меняют активную), роль держит пару для рисующего.
    [TAB_FOCUSED_ROLE_KEY]: { fg: p.focusInk, bg: p.focusBg },
    // Клавиша нижней полосы — тёмная плашка на служебной полосе: знак клавиши
    // отделён от подписи плашкой, а не тоном текста (свой draw — StatusItemView в commands.ts).
    [STATUS_KEYCAP_ROLE_KEY]: { fg: p.selInk, bg: p.selBg },

    // Реплика человека в ленте (CLI-W3-3): своя тёплая подложка с основным текстом
    // окна. Роль вне статусных: это не серьёзность, а принадлежность строки; знак
    // строке не добавляется — различимость держит метка «Вы: » (userMessageLabel),
    // фон и цвет — только носитель, никогда не единственный.
    userMessage: { fg: p.ink, bg: p.userBg },
  };
}

function aiHomeTheme(mode: 'light' | 'dark', p: Palette): AiHomeTheme {
  return createTheme({
    mode,
    // Палитра «Поля» не знает отдельного акцента: accent/neutral/signal-сиды
    // ставятся по своей же карте — неперечисленные производные роли остаются в
    // тёплом ряду палитры и не могут выглянуть чужим цветом.
    accent: p.barInk,
    neutral: p.paper,
    danger: p.errInk,
    warning: p.warnInk,
    success: p.okInk,
    info: p.workInk,
    // Знак акселератора совпадает с цветом своей пары (сноска ¹ таблицы);
    // отдельного акцентного тона в «Полях» нет — сид держит цвет служебной плашки.
    accelerator: p.barInk,
    overrides: {
      foreground: p.ink,
      foregroundMuted: p.inkDim,
      foregroundDisabled: p.line,
      // текст на тёмной плашке выбора/фокуса — светлый край своей же пары.
      foregroundOnAccent: p.focusInk,
      background: p.paper,
      backgroundRaised: p.dialogBg,
      backgroundSunken: p.inputBg,
      backgroundSelected: p.selBg,
      accentMuted: p.barBg,
      border: p.line,
      borderMuted: p.line,
      menuAccelerator: p.barInk,
    },
    roleOverrides: aiRoleOverrides(p),
  }) as AiHomeTheme;
}

export const aiHomeThemes: { light: AiHomeTheme; dark: AiHomeTheme } = {
  light: aiHomeTheme('light', lightPalette),
  dark: aiHomeTheme('dark', darkPalette),
};

/**
 * Статусная роль активного кадра (CLI-W2-4): role() библиотеки типизована по
 * keyof Theme, а статусные имена — часть нашей карты (roleOverrides мержит их в
 * рантайме); читатель один здесь, consumer'ы (feed-view) не кастуют.
 *
 * Чужая тема (тестовые стенды поднимаются на defaultTheme библиотеки) наших имён
 * не имеет — откат к severity-ролям той темы: смысл тот же, draw не падает.
 */
export function statusRole(ctx: DrawContext, kind: StatusRoleName): ThemeRole {
  const own = (ctx.role as (name: string) => ThemeRole | undefined)(STATUS_ROLE_KEYS[kind]);
  if (own !== undefined) return own;
  return kind === 'warning' ? ctx.role('warningText') : kind === 'error' ? ctx.role('dangerText') : ctx.role('staticText');
}

/**
 * Роль реплики человека в активном кадре (CLI-W3-3): та же схема читателя, что у
 * statusRole. Чужая тема (тестовые стенды на defaultTheme) её не имеет — откат к face
 * активного окна: фон тот же, что у остальных строк, и проверка фона в кадре краснеет
 * ровно когда роли нет (тест темы поднимает кадр на aiHomeThemes).
 */
export function userMessageRole(ctx: DrawContext): ThemeRole {
  const own = (ctx.role as (name: string) => ThemeRole | undefined)(USER_MESSAGE_ROLE_KEY);
  return own ?? ctx.role('window');
}

/**
 * Роль строки настроек под вкладками (CLI-W3-5): та же схема читателя, что у userMessageRole.
 * Чужая тема (тестовые стенды на defaultTheme) её не имеет — откат к face активного окна:
 * строка остаётся читаемой, а проверка фона в кадре краснеет ровно когда роли нет.
 */
export function chatSettingsBarRole(ctx: DrawContext): ThemeRole {
  const own = (ctx.role as (name: string) => ThemeRole | undefined)(CHAT_SETTINGS_BAR_ROLE_KEY);
  return own ?? ctx.role('window');
}

/**
 * Роль визуального языка (CLI-W3-7): та же схема читателя, что у statusRole/userMessageRole —
 * extra-имена есть только в нашей карте, чужая тема (defaultTheme тестов) откатывается к
 * своей базовой роли. fallback — имя базовой роли той темы, не цвета: литералов здесь нет.
 */
export function visualRole(ctx: DrawContext, name: ExtraRoleKey, fallback: 'window' | 'staticText'): ThemeRole {
  const own = (ctx.role as (name: string) => ThemeRole | undefined)(name);
  return own ?? ctx.role(fallback);
}
