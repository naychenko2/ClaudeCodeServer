// Тема AI Home для экрана @jsvision (CLI-TUI-16): светлая и тёмная, значения — ровно
// токены frontend/src/lib/theme.css (те же, что держит design.ts; здесь не новая палитра).
// Схема одна — «AI Home» из разбора макета ide-jv-b: роли разведены по смыслу Turbo Vision,
// цвета — наши. Переключение — на стороне владельца: app.setTheme(aiHomeThemes.dark) меняет
// карту без пересоздания дерева; сам экран literal-цветов не рисует (feed-view.ts берёт
// роли из ctx.role()).
//
// CLI-W2-4 добавил явные роли статусов и выбора: statusSuccessText/statusWorkingText/
// statusWarningText/statusErrorText (library не имеет текстовых ролей success/working, а
// warningText/dangerText оставлены на тех же значениях — путь Text severity и путь ленты
// 'error' не разъезжаются), активный выбор (listFocused/listSelected/gridSelectedRow/
// tabActive/tabInactive/button*) и служебные метки (menuBar/statusBar/menuSelected/
// statusSelected/input*). Значения и порога контраста — в docs/mockups/cli-tui-proto/
// jsvision-analysis.md («Контраст — фактические пары CLI-темы»).

import { createTheme, type Color, type Theme, type ThemeRole } from '@jsvision/core';
import type { DrawContext } from '@jsvision/ui';

// --c-* обеих тем theme.css; имена — как в токенах, чтобы сверка была построчной.
type Tokens = {
  bgMain: Color;
  bgCard: Color;
  bgInset: Color;
  bgSelected: Color;
  textHeading: Color;
  textPrimary: Color;
  textSecondary: Color;
  textMuted: Color;
  accent: Color;
  accentLight: Color;
  accentSoft: Color;
  accentMuted: Color;
  border: Color;
  borderLight: Color;
  warning: Color;
  onWarning: Color;
  navInk: Color;
  onNavInk: Color;
  // Статусные тексты и «рабочий» цвет хода (CLI-W2-4). statusError в светлой теме —
  // не --c-danger-text (#B4452F: 5,17 на bgCard — ровно ниже порога 5,2), а более
  // тёмный красный той же семантической пары «минус» — --c-diff-rem-text (6,20);
  // в тёмной — штатный --c-danger-text (5,78). statusSuccess — та же логика:
  // --c-diff-add-text (7,42) / --c-success-text (7,45). statusWarning — штатный
  // --c-warning-text обеих тем (7,84 в тёмной); в светлой #8A6A28 даёт 4,75: более
  // тёмного янтарного значения в существующих токенах нет, а новая палитра
  // запрещена — исключение зафиксировано в jsvision-analysis.md и в тесте
  // (AA пройдена; смысл строки несут маркер '· '/'! ' и текст, цвет —
  // дополнительный сигнал). statusWorking — --c-plan-text:
  // accent и info как текст светлой карточки дают 2,95/4,27 — фирменный оранжевый
  // мелким текстом не рисуют (README макетов), индиго серии «процесс» — единственный
  // спокойный цвет палитры, проходящий порог в обеих темах (7,86/6,31).
  successText: Color;
  warningText: Color;
  dangerText: Color;
  planText: Color;
};

const lightTokens: Tokens = {
  bgMain: '#F4F0E8', // --c-bg-main
  bgCard: '#FBF8F2', // --c-bg-card
  bgInset: '#E7E0D2', // --c-bg-inset
  bgSelected: '#E8E1D4', // --c-bg-selected
  textHeading: '#2A251F', // --c-text-heading
  textPrimary: '#39332B', // --c-text-primary
  textSecondary: '#756B5E', // --c-text-secondary
  textMuted: '#9A8F7E', // --c-text-muted
  accent: '#D97757', // --c-accent
  accentLight: '#F4ECE1', // --c-accent-light
  accentSoft: '#E8A990', // --c-accent-soft
  accentMuted: '#EAD3C5', // --c-accent-muted
  border: '#E0D7C8', // --c-border
  borderLight: '#E8E1D4', // --c-border-light
  warning: '#C9923E', // --c-warning
  onWarning: '#201C18', // --c-on-warning
  navInk: '#2A251F', // --c-nav-ink
  onNavInk: '#F4ECE1', // --c-on-nav-ink
  successText: '#1B5E20', // --c-diff-add-text (--c-success-text #3F7A4F даёт 4,82 — ниже порога)
  warningText: '#8A6A28', // --c-warning-text (4,75 — самое тёмное янтарное, см. комментарий выше)
  dangerText: '#B71C1C', // --c-diff-rem-text (--c-danger-text #B4452F даёт 5,17 — ниже порога)
  planText: '#4E4196', // --c-plan-text
};

const darkTokens: Tokens = {
  bgMain: '#201C18', // --c-bg-main (:root[data-theme="dark"])
  bgCard: '#2E2A25', // --c-bg-card
  bgInset: '#1B1815', // --c-bg-inset
  bgSelected: '#38332D', // --c-bg-selected
  textHeading: '#F2ECE1', // --c-text-heading
  textPrimary: '#EDE6DB', // --c-text-primary
  textSecondary: '#B3A897', // --c-text-secondary
  textMuted: '#8A8072', // --c-text-muted
  accent: '#E38A6A', // --c-accent
  accentLight: '#3A2E27', // --c-accent-light
  accentSoft: '#9A5E48', // --c-accent-soft
  accentMuted: '#4A362C', // --c-accent-muted
  border: '#3D3830', // --c-border
  borderLight: '#34302A', // --c-border-light
  warning: '#E0AC5A', // --c-warning
  onWarning: '#201C18', // --c-on-warning
  navInk: '#EDE6DB', // --c-nav-ink
  onNavInk: '#201C18', // --c-on-nav-ink
  successText: '#8FCB79', // --c-success-text
  warningText: '#E7B96E', // --c-warning-text
  dangerText: '#EE8A72', // --c-danger-text
  planText: '#B0A4E6', // --c-plan-text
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
export type AiHomeTheme = Theme & Record<(typeof STATUS_ROLE_KEYS)[StatusRoleName] | typeof USER_MESSAGE_ROLE_KEY | typeof CHAT_SETTINGS_BAR_ROLE_KEY, ThemeRole>;

// Роль-патчи обеих тем: известные роли библиотеки (меню, окна, выбор, кнопки, поля) —
// явными значениями вместо производных от accent; статусные тексты — своими именами.
// Форма патча — та же, что у неэкспортируемого RoleOverrides библиотеки: роль опциональна,
// поле внутри роли — опционально; extra-поля window/desktop сохраняются через Theme[K].
type RolePatches = { readonly [K in keyof Theme]?: Partial<Theme[K]> };
type AiRoleOverrides = RolePatches & Record<(typeof STATUS_ROLE_KEYS)[StatusRoleName] | typeof USER_MESSAGE_ROLE_KEY | typeof CHAT_SETTINGS_BAR_ROLE_KEY, ThemeRole>;

function aiRoleOverrides(mode: 'light' | 'dark', t: Tokens): AiRoleOverrides {
  // Хоткей глобальных плашек — тёплый accent-тон, читаемый на самой плашке:
  // светлая — accentSoft на черниле (7,60), тёмная — accentMuted на светлом
  // черниле (9,13); accentSoft в тёмной дал бы 4,16. На accent-плашках выбора
  // отдельного цвета хоткея, проходящего порог, нет ни в одной теме (лучший
  // тёплый кандидат 1,99–2,75) — там знак акселератора держат текст плашки и
  // подчёркивание reveal-механизма библиотеки (accentStyle: bold+underline).
  const chromeHotkey = mode === 'light' ? t.accentSoft : t.accentMuted;
  return {
    // Меню-бар и статус — плашка navInk с текстом onNavInk (в тёмной теме пара
    // токенов переворачивается сама, как в макете).
    menuBar: { fg: t.onNavInk, bg: t.navInk, hotkey: chromeHotkey },
    statusBar: { fg: t.onNavInk, bg: t.navInk, hotkey: chromeHotkey },
    // Отклик нажатия той же плашки — accent-плашка выбора (5,42/6,54).
    menuSelected: { fg: t.onWarning, bg: t.accent, hotkey: t.onWarning },
    statusSelected: { fg: t.onWarning, bg: t.accent, hotkey: t.onWarning },
    // Active окно — рамка accent, фон bgCard; неактивное — приглушённая рамка.
    window: { fg: t.textPrimary, bg: t.bgCard, border: t.accent, title: t.textHeading, icon: t.accent },
    windowInactive: { fg: t.textSecondary, bg: t.bgCard, border: t.border, title: t.textMuted, icon: t.border },
    // Desktop — ровный bgMain без узора (в макете desktop однотонный).
    desktop: { fg: t.textMuted, bg: t.bgMain, pattern: ' ' },

    // Выбор в списках и GRID — явные роли вместо производных (тот же разделитель
    // фокуса и выбора, что у макета и статуса: '>' — фокус на warning-плашке
    // (6,18/8,24), открытый пункт — на accent-плашке (5,42/6,54); выбранный без
    // фокуса ряд — accentLight с основным текстом (10,66/10,59)).
    listFocused: { fg: t.onWarning, bg: t.warning },
    listSelected: { fg: t.onWarning, bg: t.accent },
    gridSelectedRow: { fg: t.textPrimary, bg: t.accentLight },
    // Вкладки: активная — accent-плашка (тот же знак выбора), неактивная —
    // приглушённая accent-плотность с текстом heading (10,57/9,63).
    tabActive: { fg: t.onWarning, bg: t.accent, hotkey: t.onWarning },
    tabInactive: { fg: t.textHeading, bg: t.accentMuted, hotkey: t.textHeading },
    // Кнопки: обычная — bgSelected с текстом heading (11,68/10,63, как в макете),
    // фокусная — warning-плашка (тот же знак фокуса, что у списка: 6,18/8,24),
    // основная (default) — accent-плашка выбора (5,42/6,54).
    button: { fg: t.textHeading, bg: t.bgSelected },
    buttonFocused: { fg: t.onWarning, bg: t.warning },
    buttonDefault: { fg: t.onWarning, bg: t.accent },
    // Хоткей обычной кнопки рисуется на её же плашке (bg берётся из face роли
    // только у tab/status; у Button — прямая роль) — держим пару face'а.
    buttonShortcut: { fg: t.textHeading, bg: t.bgSelected },
    // Композер и фильтр — утопленное поле bgInset с основным текстом (9,50/14,26);
    // placeholder — приглушённый текст поля.
    inputNormal: { fg: t.textPrimary, bg: t.bgInset },
    inputSelected: { fg: t.textPrimary, bg: t.bgInset },
    inputPlaceholder: { fg: t.textMuted, bg: t.bgInset },

    // Статусные текстовые роли (CLI-W2-4): текст на карточном фоне bgCard, смысл
    // несёт маркер и текст ('! ', '✓ ', '· ', '› '), цвет — дополнительная
    // серьёзность. warningText/dangerText библиотеки — на тех же значениях, что
    // наши statusWarningText/statusErrorText: Text severity и путь ленты не
    // разъезжаются.
    warningText: { fg: t.warningText, bg: t.bgCard },
    statusSuccessText: { fg: t.successText, bg: t.bgCard },
    statusWorkingText: { fg: t.planText, bg: t.bgCard },
    statusWarningText: { fg: t.warningText, bg: t.bgCard },
    statusErrorText: { fg: t.dangerText, bg: t.bgCard },

    // Строка настроек под вкладками (CLI-W3-5): панель bgSelected с текстом primary —
    // та же плашка панели, что у реплики человека и кнопок (9,60/10,09): строка кликабельна
    // и постоянна, но это не кнопка и не статус — своя роль, чтобы её фон не следовал за
    // чужим состоянием. Тёплая пара (фирменный тон строки) уточняется в CLI-W3-7.
    chatSettingsBar: { fg: t.textPrimary, bg: t.bgSelected },

    // Реплика человека в ленте (CLI-W3-3): выделяется плашкой — bgSelected (та же
    // плашка панели, что у кнопок: текст primary на ней 9,60/10,09) с основным текстом
    // окна. Роль вне статусных: это не серьёзность, а принадлежность строки; знак
    // строке не добавляется — различимость держит метка «Вы: » (userMessageLabel),
    // фон и цвет — только носитель, никогда не единственный.
    userMessage: { fg: t.textPrimary, bg: t.bgSelected },
  };
}

function aiHomeTheme(mode: 'light' | 'dark', t: Tokens): AiHomeTheme {
  return createTheme({
    mode,
    accent: t.accent,
    // neutral — тёплая база: неперечисленные производные ramp'а остаются в тёплом
    // ряду палитры, а не становятся холодным серым.
    neutral: mode === 'light' ? t.bgInset : t.bgCard,
    // Сигнальные сиды — статусные тексты темы (их роли разведены ниже явно; сиды
    // держат ту же карту, чтобы ни одна производная роль не выглянула чужим цветом).
    // accelerator — solid warning: знак акселератора в диалогах (подчёркнутый, как
    // в макете); на плашках кнопок он остаётся тоном самой плашки (механизм
    // accentStyle), отдельного контраста не требует.
    danger: t.dangerText,
    warning: t.warningText,
    success: t.successText,
    info: t.planText,
    accelerator: t.warning,
    overrides: {
      foreground: t.textPrimary,
      foregroundMuted: t.textSecondary,
      foregroundDisabled: t.textMuted,
      // текст на accent-подложке — тёмный/светлый край нашей же пары (onWarning в обе стороны).
      foregroundOnAccent: t.onWarning,
      background: t.bgMain,
      backgroundRaised: t.bgCard,
      backgroundSunken: t.bgInset,
      backgroundSelected: t.accentLight,
      accentMuted: t.accentSoft,
      border: t.border,
      borderMuted: t.borderLight,
      menuAccelerator: t.accentSoft,
    },
    roleOverrides: aiRoleOverrides(mode, t),
  }) as AiHomeTheme;
}

export const aiHomeThemes: { light: AiHomeTheme; dark: AiHomeTheme } = {
  light: aiHomeTheme('light', lightTokens),
  dark: aiHomeTheme('dark', darkTokens),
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
