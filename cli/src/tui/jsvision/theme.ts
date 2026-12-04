// Тема AI Home для экрана @jsvision: «Turbo Vision — Синяя классика» (CLI-W4-THEME).
// Значения — синяя колонка таблицы «Turbo Vision — Синяя классика» в
// docs/mockups/cli-tui-proto/w4-turbovision.md; визуальный образец —
// docs/mockups/cli-tui-proto/w4-borland.html (палитра «dark» = «Синяя · классика»).
// Решение владельца: для CLI берётся синяя классическая схема; серая тема макета —
// только сравнение в HTML, в продукт не вводится. Палитра «Поля» (прежний вариант
// этого шага) не внедрена.
//
// Это одна схема на 16 базовых цветах: обе темы карты (light и dark) держат её —
// переключатель тем остаётся в API (потребители не тронуты), но различает не
// палитру. Значения — канонические RGB этих ANSI-цветов: nearest16 из JSVision 1.7.1
// отображает их ровно в blue/brightBlack/brightWhite/black/cyan/brightCyan/red,
// nearest256 — в индексы таблицы 19/248/15/0/37/87/124 (проверка —
// test/tui-jsvision-theme.test.ts). На 16 цветах оттенок задаёт терминал, имена
// точны; минимальный текстовый контраст схемы — 5,72:1 в RGB и 5,45:1 в 256.
//
// Схема: синее поле #0000AA с белым текстом; меню, диалоги, кнопки и полоса
// клавиш — светло-серые #AAAAAA с чёрным текстом; бирюзовый #00AAAA отмечает
// работу и плашки клавиш, ярко-бирюзовый #55FFFF с «>» — фокус; выбор в меню,
// статусе и default-кнопке — инверсия чёрным по белому (заливка без знака,
// popup.js:112-115), «●»/«▸» в списках — выбранное; красный #AA0000 оставлен
// для ошибки и опасного режима.
//
// Фактические сочетания потребителей (проверены по их коду, R-CLI-W4-THEME major 2):
// - лента и живая строка состояния берут статусную роль парой целиком
//   (feed-view.ts toneFace, app.ts LiveText): error #FFFFFF на #AA0000 — 7,75
//   (белая ошибка на красном, row таблицы и строка «error» образца), working
//   #55FFFF на #0000AA — 10,84; bg 'working'/'success' равен фону окна — рабочая
//   строка не меняет подложку ленты; маркер «новые сообщения» берёт пару
//   'working' целиком (feed-view.ts) — её bg обязан быть фоном окна;
// - warningText/dangerText рисует библиотека через Text severity парой целиком
//   (controls/text.js:75-78): белый на красном / красный на белом — как в таблице;
// - statusSuccessText: синяя колонка не даёт цвета успеха (в классической схеме
//   «готово» — обычный текст). Роль держит пару основного текста; смысл строки
//   несёт маркер '✓ ' — цвет не единственный носитель (инвариант ленты).
//
// Композер: синяя колонка даёт отдельный фон поля — чёрный (строка
// «inputNormal, memoNormal #55FFFF/#000000» эталона, 17,13 → 87/0 17,23; в
// образце — пара «input»: brightCyan на black). Чёрная подложка отделяет поле
// от ленты: поле не тонет в синем окне.
//
// Роли и экспортируемые помощники (statusRole/visualRole/userMessageRole/
// chatSettingsBarRole, *_ROLE_KEY) — прежние (CLI-W2-4/CLI-W3-5/CLI-W3-7).

import { createTheme, type Color, type Theme, type ThemeRole } from '@jsvision/core';
import type { DrawContext } from '@jsvision/ui';

// «Синяя классика»: значения — ровно синяя колонка таблицы и палитра «dark»
// образца w4-borland.html. Имена — по назначению в схеме.
type Palette = {
  /** Основной текст на синем поле: окно, лента, списки, заголовки рамок. */
  ink: Color;
  /** Синее поле: desktop, окно, фон статуса. */
  blue: Color;
  /** Вторичный текст на синем: неактивное окно, неактивная вкладка. */
  dim: Color;
  /** Светло-серые поверхности: меню, статус-строка, диалог, кнопки. */
  gray: Color;
  /** Чёрный текст на серых поверхностях. */
  onGray: Color;
  /** Бирюзовый: плашка клавиши, строка идущего хода и её знак ◐. */
  cyan: Color;
  /** Ярко-бирюзовый: фокус («>») и текст «в ожидании»/активности. */
  brightCyan: Color;
  /** Реплика человека: серебристый текст на чёрной плашке. */
  userInk: Color;
  userBg: Color;
  /** Красный: ошибка и опасный режим. */
  red: Color;
  /** Графика: двойные рамки окон (белым по синему). */
  line: Color;
};

// Обе темы держат одну синюю схему (решение владельца): light и dark — одинаковые
// значения; переключатель тем остаётся в API без различия палитры.
const classic: Palette = {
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
};

// Статусные имена карты темы (CLI-W2-4): roleOverrides мержит их построчно, как любой
// другой роль — карта остаётся plain data, а consumer'ы читают одно имя на статус.
export type StatusRoleName = 'success' | 'working' | 'warning' | 'error';
export const STATUS_ROLE_KEYS: Record<StatusRoleName, 'statusSuccessText' | 'statusWorkingText' | 'statusWarningText' | 'statusErrorText'> = {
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
/** Шапка «Проекты»: белым по синему (тот же знак, что у рамки и заголовка окна). */
export const NAV_PROJECTS_HEADING_ROLE_KEY = 'navProjectsHeading';
/** Шапка «Чаты · <проект>»: та же пара. */
export const NAV_CHATS_HEADING_ROLE_KEY = 'navChatsHeading';
/** Графическая граница секций (без текста): белая линия по синему (row «рамка окна»). */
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

// Роль-патчи: известные роли библиотеки (меню, окна, диалоги, выбор, кнопки, поля) —
// явными значениями синей колонки; статусные тексты — своими именами.
// Форма патча — та же, что у неэкспортируемого RoleOverrides библиотеки: роль
// опциональна, поле внутри роли — опционально; extra-поля window/desktop сохраняются
// через Theme[K].
type RolePatches = { readonly [K in keyof Theme]?: Partial<Theme[K]> };
type AiRoleOverrides = RolePatches & Record<(typeof STATUS_ROLE_KEYS)[StatusRoleName] | typeof USER_MESSAGE_ROLE_KEY | ExtraRoleKey, ThemeRole>;

function aiRoleOverrides(p: Palette): AiRoleOverrides {
  return {
    // Меню-бар и статус-строка — светло-серые полосы с чёрным текстом (row
    // «menuBar, statusBar, dialog»): серый — часть синей схемы, не отдельная тема.
    // Акселератор — цвет самой пары; сигнал — подчёркивание (механизм accentStyle).
    menuBar: { fg: p.onGray, bg: p.gray, hotkey: p.onGray },
    statusBar: { fg: p.onGray, bg: p.gray, hotkey: p.onGray },
    // Выбор и отклик нажатия — инверсия полосы: чёрным по белому (21,00:1 в RGB
    // и xterm-256). Библиотека рисует фокус попапа только заливкой строки, без
    // знака (popup.js:112-115), а открытый заголовок бара — той же плашкой
    // (menubar.js:79-80): отличить выбор от полосы можно только цветом пары,
    // поэтому она не может совпадать с ней. Белый фон держит читаемой и гашеную
    // строку: popup.js:81 рисует её shadow.fg (чёрным) на selected.bg.
    menuSelected: { fg: p.onGray, bg: p.ink, hotkey: p.onGray },
    statusSelected: { fg: p.onGray, bg: p.ink, hotkey: p.onGray },
    // Активное окно — синее поле, белая двойная рамка и белый заголовок
    // (row «рамка и заголовок окна» — та же пара, что и фон рамки).
    // Неактивное — вторичный текст на том же синем, рамка приглушена.
    window: { fg: p.ink, bg: p.blue, border: p.line, title: p.ink, icon: p.line },
    windowInactive: { fg: p.dim, bg: p.blue, border: p.dim, title: p.dim, icon: p.dim },
    // Диалог — светло-серый с чёрным текстом и чёрной рамкой (row «dialog»).
    dialog: { fg: p.onGray, bg: p.gray, border: p.onGray, title: p.onGray, icon: p.onGray },
    // Desktop — синее поле с крапинкой: узор светлым по синему (row «desktop
    // (крапинка)»; per-scope снятие узора на 40 — рисующий, не карта).
    desktop: { fg: p.dim, bg: p.blue, pattern: '░' },
    // Тень окна — чёрная (row «shadow» образца: black на black).
    shadow: { fg: p.onGray, bg: p.onGray },

    // Статический текст и обычный ряд списка — основной текст на синем (row
    // «window, staticText, listNormal вне диалога»): явные, чтобы ни одна
    // производная роль не выглянулась чужим тоном.
    staticText: { fg: p.ink, bg: p.blue },
    listNormal: { fg: p.ink, bg: p.blue },
    // Подписи полей живут в диалоге — чёрным по серому (пара диалога).
    label: { fg: p.onGray, bg: p.gray },

    // Выбор — инверсия открытого пункта: чёрным по серому (row «listSelected,
    // tabActive»); знак «●»/«▸» несёт форму, не цвет. Фокус — ярко-бирюзовая
    // плашка с «>» (row «listFocused, tabFocused, buttonFocused»). Выбранный ряд
    // таблицы — та же плашка выбора.
    listSelected: { fg: p.onGray, bg: p.gray },
    listFocused: { fg: p.onGray, bg: p.brightCyan },
    gridSelectedRow: { fg: p.onGray, bg: p.gray },
    // Вкладки: активная — серая плашка с ▸; неактивная — вторичный текст на синем.
    tabActive: { fg: p.onGray, bg: p.gray, hotkey: p.onGray },
    tabInactive: { fg: p.dim, bg: p.blue, hotkey: p.dim },
    // Кнопки — серые, как диалог (row «dialog, button»): фокусная —
    // ярко-бирюзовой плашкой фокуса, основная (default) — белой плашкой выбора
    // (тот же корень, что у меню: совпадающая с обычной плашка делает default
    // неразличимой — button.js:112-114 меняет только роль, без знака).
    button: { fg: p.onGray, bg: p.gray },
    buttonFocused: { fg: p.onGray, bg: p.brightCyan },
    buttonDefault: { fg: p.onGray, bg: p.ink },
    // Хоткей обычной кнопки рисуется на её же плашке — держим пару face'а.
    buttonShortcut: { fg: p.onGray, bg: p.gray },
    // Композер и memo: поле — своей чёрной подложкой (тот же чёрный, что плашка
    // реплики), текст — ярко-бирюзовый: строка «inputNormal, memoNormal
    // #55FFFF/#000000» эталона (17,13 → 87/0 17,23), в образце — пара «input».
    // Подложка отличается от фона окна — поле визуально отделено от ленты.
    // Placeholder — та же читаемая пара поля: отличие словом и позицией, не
    // контрастом. Выделение текста в поле — инверсия основной пары.
    inputNormal: { fg: p.brightCyan, bg: p.userBg },
    inputSelected: { fg: p.brightCyan, bg: p.userBg },
    inputPlaceholder: { fg: p.brightCyan, bg: p.userBg },
    inputSelection: { fg: p.blue, bg: p.ink },
    memoNormal: { fg: p.brightCyan, bg: p.userBg },
    memoSelected: { fg: p.blue, bg: p.ink },

    // Статусные текстовые роли (фактические пути проверены по коду потребителей):
    // error — белым по красному (row «statusErrorText, dangerText»): в ленте и
    // живой строке consumers берут fg на фоне окна (13,29), в диалоге Text
    // severity рисует пару целиком; working — ярко-бирюзовым по синему (row
    // «statusWorkingText», 10,84) — та же пара, что у активности в контексте;
    // warning — красным по белому (row «statusWarningText, warningText»): его
    // рисует Text severity парой целиком, statusRole('warning') в ленте нет;
    // success — синяя колонка не даёт цвета успеха: роль держит пару основного
    // текста, смысл строки несёт маркер '✓ ' (цвет не единственный носитель).
    // dangerText — явный (row таблицы «statusErrorText, dangerText»): Text
    // severity рисует им ошибку парой целиком; производный от signal-сида дал бы
    // красный текст на синем фоне (1,71) — нечитаемо.
    warningText: { fg: p.red, bg: p.ink },
    dangerText: { fg: p.ink, bg: p.red },
    statusWarningText: { fg: p.red, bg: p.ink },
    statusErrorText: { fg: p.ink, bg: p.red },
    statusWorkingText: { fg: p.brightCyan, bg: p.blue },
    statusSuccessText: { fg: p.ink, bg: p.blue },

    // Строка настроек под вкладками (CLI-W3-5): белым по синему (row
    // «chatSettingsBar») — та же пара, что у шапок секций и рамки окна.
    chatSettingsBar: { fg: p.ink, bg: p.blue },

    // Визуальный язык навигатора и строк чатов (CLI-W3-7): шапки секций — белым
    // по синему (row «navProjectsHeading, navChatsHeading»), разделитель —
    // графическая белая линия по синему (не текст), строка хода и её знак ◐ —
    // чёрным по бирюзовому (row «statusKeycap, chatWorkingRow, chatWorkingMark»);
    // на чужой заливке (фокус/выбор) знак наследует её текст — это решает
    // рисующий (app.ts), здесь только пары.
    [NAV_PROJECTS_HEADING_ROLE_KEY]: { fg: p.ink, bg: p.blue },
    [NAV_CHATS_HEADING_ROLE_KEY]: { fg: p.ink, bg: p.blue },
    [NAV_SECTION_DIVIDER_ROLE_KEY]: { fg: p.line, bg: p.blue },
    [CHAT_WORKING_ROW_ROLE_KEY]: { fg: p.onGray, bg: p.cyan },
    [CHAT_WORKING_MARK_ROLE_KEY]: { fg: p.onGray, bg: p.cyan },
    // Фокус на неактивной вкладке — ярко-бирюзовая плашка (тот же знак фокуса,
    // что у списка); выбранная вкладка остаётся на своей серой плашке с ▸ —
    // per-tab focus в модели библиотеки нет (←/→ сразу меняют активную), роль
    // держит пару для рисующего.
    [TAB_FOCUSED_ROLE_KEY]: { fg: p.onGray, bg: p.brightCyan },
    // Клавиша нижней полосы — чёрная плашка на бирюзовом (row «statusKeycap»):
    // знак клавиши отделён от подписи плашкой, а не тоном текста (свой draw —
    // StatusItemView в commands.ts).
    [STATUS_KEYCAP_ROLE_KEY]: { fg: p.onGray, bg: p.cyan },

    // Реплика человека в ленте (CLI-W3-3): серебристый текст на чёрной плашке
    // (row «userMessage»). Роль вне статусных: это не серьёзность, а
    // принадлежность строки; знак строке не добавляется — различимость держит
    // метка «Вы: » (userMessageLabel), фон и цвет — только носитель.
    userMessage: { fg: p.userInk, bg: p.userBg },
  };
}

function aiHomeTheme(mode: 'light' | 'dark'): AiHomeTheme {
  return createTheme({
    mode,
    // Синяя классика не знает отдельного акцента: accent/neutral/signal-сиды
    // ставятся по своей же карте — неперечисленные производные роли остаются в
    // синей схеме и не могут выглянуть чужим цветом.
    accent: classic.cyan,
    neutral: classic.blue,
    danger: classic.red,
    warning: classic.red,
    success: classic.ink,
    info: classic.brightCyan,
    // Знак акселератора совпадает с цветом своей пары; отдельного акцентного
    // тона в схеме нет — сид держит серый цвет служебных полос.
    accelerator: classic.gray,
    overrides: {
      foreground: classic.ink,
      foregroundMuted: classic.dim,
      foregroundDisabled: classic.dim,
      // текст на светлой серой плашке — чёрный край той же пары.
      foregroundOnAccent: classic.onGray,
      background: classic.blue,
      backgroundRaised: classic.gray,
      backgroundSunken: classic.blue,
      backgroundSelected: classic.gray,
      accentMuted: classic.gray,
      border: classic.line,
      borderMuted: classic.dim,
      menuAccelerator: classic.onGray,
    },
    roleOverrides: aiRoleOverrides(classic),
  }) as AiHomeTheme;
}

export const aiHomeThemes: { light: AiHomeTheme; dark: AiHomeTheme } = {
  light: aiHomeTheme('light'),
  dark: aiHomeTheme('dark'),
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
