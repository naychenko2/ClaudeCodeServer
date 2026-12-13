import type { CSSProperties, ReactNode, MouseEvent } from 'react';
import { C, R, SHADOW, FONT } from '../../lib/design';
import { useIsMobile } from '../../lib/breakpoints';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'ghostAccent' | 'ghostFilled' | 'danger' | 'dashed';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

const SIZE: Record<ButtonSize, CSSProperties> = {
  // xs — для шапки панели (ISLAND.headerH = 40): кнопка с подписью в один ряд
  // с иконками-контролами. Высота ровно 24 (как IconButton xs и IconSegmented),
  // поэтому height, а не minHeight: ряд обязан читаться одной линией.
  xs: { padding: '0 9px', fontSize: 12, lineHeight: 1, borderRadius: R.md, height: 24, minHeight: 24 },
  // sm — ряд шапки страницы фичи (ряд одной высоты): height, а не только minHeight —
  // иначе рамка варианта (ghost/ghostFilled/dashed/ghostAccent) налезает сверх 32
  // и ряд читается кнопками 34/32. box-sizing border-box (index.css), поэтому height
  // включает рамку: все варианты sm ровно 32. Текст одной строки (13px) не обрезается:
  // overflow у кнопки не hidden, flex-центрирование; padding 7px 13px сохранён.
  sm: { padding: '7px 13px', fontSize: 13, borderRadius: R.lg, height: 32, minHeight: 32 },
  md: { padding: '11px 16px', fontSize: 14, borderRadius: R.xl, minHeight: 40 },
  lg: { padding: '0 16px', fontSize: 16, borderRadius: R.xxl, minHeight: 52 },
};

function variantStyle(variant: ButtonVariant, loading: boolean): CSSProperties {
  switch (variant) {
    case 'primary':
      return { background: loading ? C.accentSoft : C.accent, color: C.onAccent, border: 'none' };
    case 'secondary':
      return { background: C.bgPanel, color: C.textSecondary, border: 'none' };
    case 'ghost':
      return { background: 'transparent', color: C.textSecondary, border: `1px solid ${C.border}` };
    case 'ghostAccent':
      return { background: 'transparent', color: C.accent, border: `1.5px solid ${C.accent}` };
    case 'ghostFilled':
      return { background: C.bgWhite, color: C.textSecondary, border: `1px solid ${C.border}` };
    case 'danger':
      return { background: C.danger, color: C.onAccent, border: 'none' };
    case 'dashed':
      return { background: 'transparent', color: C.accent, border: `1.5px dashed ${C.dashed}` };
  }
}

function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span style={{
      width: size, height: size, flexShrink: 0, display: 'inline-block',
      border: '2.5px solid currentColor', borderTopColor: 'transparent',
      borderRadius: '50%', opacity: 0.9, animation: 'cc-spin 0.8s linear infinite',
    }} />
  );
}

interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  loading?: boolean;
  disabled?: boolean;
  // Недоступна, но остаётся в фокусе и показывает подсказку (title): aria-disabled вместо
  // нативного disabled, клик гасится.
  ariaDisabled?: boolean;
  glow?: boolean;            // свечение под основной кнопкой (логин)
  pill?: boolean;            // pill-форма (полное скругление), независимо от size
  leftIcon?: ReactNode;
  onClick?: (e: MouseEvent) => void;
  type?: 'button' | 'submit';
  title?: string;
  // Доступное имя для скринридера (aria-label): переопределяет текстовое содержимое.
  // Для кнопки, у которой видимая подпись не несёт полного контекста (напр. «Ответить»
  // без указания, какой фичи). Не задан — aria-label не выставляется.
  ariaLabel?: string;
  // Disclosure (aria-expanded): раскрывающая кнопка (напр. «Архивные · N»). Не задан —
  // aria-expanded не выставляется.
  ariaExpanded?: boolean;
  // id управляемого региона (aria-controls): пара к ariaExpanded у кнопки, открывающей шторку
  // или панель. Не задан — aria-controls не выставляется.
  ariaControls?: string;
  // Toggle (aria-pressed): переключатель (напр. чип-фильтр «все/в работе/…»). Не задан —
  // aria-pressed не выставляется.
  ariaPressed?: boolean;
  // Мобильная ветка каркаса Г: обычные кнопки ≥40 (TB.iconHitMobile), главная (lg) 48.
  // Не задан — кнопка решает сама через useIsMobile; явный false держит десктоп-вид.
  isMobile?: boolean;
  style?: CSSProperties;
  // Тестовый идентификатор (data-testid) — для рендер-тестов (findNodeByAttr).
  dataTestId?: string;
  // Автофокус при открытии (диалог каркаса Г: фокус сразу на «Отмене», чтобы Enter
  // и Esc не сработали опасным действием). Не задан — атрибута нет.
  autoFocus?: boolean;
  // Задан — вместо <button> рендерится честная <a> в новой вкладке: работает средний клик
  // и «открыть в новой вкладке». Ссылки на внешние ресурсы — только через этот путь.
  href?: string;
  children: ReactNode;
}

export function Button({
  variant = 'primary', size = 'md', fullWidth, loading = false,
  disabled, ariaDisabled, glow, pill, leftIcon, onClick, type = 'button', title, ariaLabel, ariaExpanded, ariaControls, ariaPressed, isMobile, style, dataTestId, href, autoFocus, children,
}: ButtonProps) {
  const isDisabled = disabled || loading;
  const detected = useIsMobile();
  const mobile = isMobile ?? detected;
  // Мобильные высоты каркаса Г (primitives.md «Кнопки»): обычные ≥40, главная 48.
  // xs/sm поднимаются до цели с сохранением height (рамка варианта не налезает), lg — 48.
  const sizeStyle: CSSProperties = mobile
    ? {
        ...SIZE[size],
        minHeight: size === 'lg' ? 48 : 40,
        ...(SIZE[size].height !== undefined ? { height: size === 'lg' ? 48 : 40 } : null),
      }
    : SIZE[size];
  const baseStyle: CSSProperties = {
    ...sizeStyle,
    ...variantStyle(variant, loading),
    ...(pill ? { borderRadius: R.max } : {}),
    width: fullWidth ? '100%' : undefined,
    fontWeight: 600,
    fontFamily: FONT.sans,
    cursor: isDisabled || ariaDisabled ? 'not-allowed' : 'pointer',
    opacity: (disabled || ariaDisabled) && !loading ? 0.7 : 1,
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
    textDecoration: 'none',
    boxShadow: glow && variant === 'primary' ? SHADOW.button : 'none',
    transition: 'background 0.15s, color 0.15s, opacity 0.15s',
    ...style,
  };
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={title}
        aria-label={ariaLabel}
        aria-expanded={ariaExpanded}
        aria-controls={ariaControls}
        aria-pressed={ariaPressed}
        data-testid={dataTestId}
        aria-busy={loading || undefined}
        onClick={onClick}
        style={baseStyle}
      >
        {loading ? <Spinner /> : leftIcon}
        {children}
      </a>
    );
  }
  return (
    <button
      type={type}
      title={title}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      aria-pressed={ariaPressed}
      data-testid={dataTestId}
      autoFocus={autoFocus}
      disabled={isDisabled}
      // Состояние загрузки видно из DOM (ревью 8686bf6c, п.1): спиннер —
      // графика, aria-busy — её текстовый признак для тестов и ассистивных
      // технологий
      aria-busy={loading || undefined}
      aria-disabled={ariaDisabled || undefined}
      onClick={ariaDisabled ? undefined : onClick}
      style={baseStyle}
    >
      {loading ? <Spinner /> : leftIcon}
      {children}
    </button>
  );
}
