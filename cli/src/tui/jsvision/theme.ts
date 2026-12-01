// Тема AI Home для экрана @jsvision (CLI-TUI-16): светлая и тёмная, значения — ровно
// токены frontend/src/lib/theme.css (те же, что держит design.ts; здесь не новая палитра).
// Схема одна — «AI Home» из разбора макета ide-jv-b: роли разведены по смыслу Turbo Vision,
// цвета — наши. Переключение — на стороне владельца: app.setTheme(aiHomeThemes.dark) меняет
// карту без пересоздания дерева; сам экран literal-цветов не рисует (feed-view.ts берёт
// роли из ctx.role()).

import { createTheme, type Color, type Theme } from '@jsvision/core';

// --c-* обеих тем theme.css; имена — как в токенах, чтобы сверка была построчной.
type Tokens = {
  bgMain: Color;
  bgCard: Color;
  bgInset: Color;
  textHeading: Color;
  textPrimary: Color;
  textSecondary: Color;
  textMuted: Color;
  accent: Color;
  accentLight: Color;
  accentSoft: Color;
  border: Color;
  borderLight: Color;
  warning: Color;
  onWarning: Color;
  navInk: Color;
  onNavInk: Color;
};

const lightTokens: Tokens = {
  bgMain: '#F4F0E8', // --c-bg-main
  bgCard: '#FBF8F2', // --c-bg-card
  bgInset: '#E7E0D2', // --c-bg-inset
  textHeading: '#2A251F', // --c-text-heading
  textPrimary: '#39332B', // --c-text-primary
  textSecondary: '#756B5E', // --c-text-secondary
  textMuted: '#9A8F7E', // --c-text-muted
  accent: '#D97757', // --c-accent
  accentLight: '#F4ECE1', // --c-accent-light
  accentSoft: '#E8A990', // --c-accent-soft
  border: '#E0D7C8', // --c-border
  borderLight: '#E8E1D4', // --c-border-light
  warning: '#C9923E', // --c-warning
  onWarning: '#201C18', // --c-on-warning
  navInk: '#2A251F', // --c-nav-ink
  onNavInk: '#F4ECE1', // --c-on-nav-ink
};

const darkTokens: Tokens = {
  bgMain: '#201C18', // --c-bg-main (:root[data-theme="dark"])
  bgCard: '#2E2A25', // --c-bg-card
  bgInset: '#1B1815', // --c-bg-inset
  textHeading: '#F2ECE1', // --c-text-heading
  textPrimary: '#EDE6DB', // --c-text-primary
  textSecondary: '#B3A897', // --c-text-secondary
  textMuted: '#8A8072', // --c-text-muted
  accent: '#E38A6A', // --c-accent
  accentLight: '#3A2E27', // --c-accent-light
  accentSoft: '#9A5E48', // --c-accent-soft
  border: '#3D3830', // --c-border
  borderLight: '#34302A', // --c-border-light
  warning: '#E0AC5A', // --c-warning
  onWarning: '#201C18', // --c-on-warning
  navInk: '#EDE6DB', // --c-nav-ink
  onNavInk: '#201C18', // --c-on-nav-ink
};

function aiHomeTheme(mode: 'light' | 'dark', t: Tokens): Theme {
  return createTheme({
    mode,
    accent: t.accent,
    // neutral — тёплая база: неперечисленные производные ramp'а остаются в тёплом
    // ряду палитры, а не становятся холодным серым.
    neutral: mode === 'light' ? t.bgInset : t.bgCard,
    // danger-сид = accent: маркер ошибки ленты — наш accent (тот же, что '! ' в REPL).
    danger: t.accent,
    warning: t.warning,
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
    roleOverrides: {
      // Меню-бар и статус — плашка navInk с текстом onNavInk (в тёмной теме пара
      // токенов переворачивается сама, как в макете).
      menuBar: { fg: t.onNavInk, bg: t.navInk, hotkey: t.accentSoft },
      menuSelected: { fg: t.navInk, bg: t.accentLight },
      // Active окно — рамка accent, фон bgCard; неактивное — приглушённая рамка.
      window: { fg: t.textPrimary, bg: t.bgCard, border: t.accent, title: t.textHeading, icon: t.accent },
      windowInactive: { fg: t.textSecondary, bg: t.bgCard, border: t.border, title: t.textMuted, icon: t.border },
      // Desktop — ровный bgMain без узора (в макете desktop однотонный).
      desktop: { fg: t.textMuted, bg: t.bgMain, pattern: ' ' },
    },
  });
}

export const aiHomeThemes: { light: Theme; dark: Theme } = {
  light: aiHomeTheme('light', lightTokens),
  dark: aiHomeTheme('dark', darkTokens),
};
