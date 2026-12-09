import type { CSSProperties, ReactNode, MouseEvent, KeyboardEvent, RefCallback } from 'react';
import { C, FONT, FS, TB, SP } from '../lib/design';
import { BackButton } from './ui/BackButton';
import { IconButton } from './ui/IconButton';

// PillSwitch переехал в ui/PillSwitch.tsx (вошёл в design-kit для внешних модулей);
// реэкспорт сохраняет прежний путь импорта для существующих потребителей.
export { PillSwitch } from './ui/PillSwitch';

// Компактные текстовые кнопки тулбара (выравниваются по 32px-линии icon-кнопок)
export const tbBtnPrimary: CSSProperties = {
  border: 'none', background: C.accent, color: C.onAccent,
  borderRadius: 8, padding: '0 14px', height: 32, fontSize: 13, fontWeight: 600,
  cursor: 'pointer', fontFamily: 'inherit', display: 'flex', alignItems: 'center', flexShrink: 0,
};
export const tbBtnGhost: CSSProperties = {
  background: 'none', border: `1px solid ${C.border}`, color: C.textSecondary,
  borderRadius: 8, padding: '0 12px', height: 32, fontSize: 13, fontWeight: 600,
  cursor: 'pointer', fontFamily: 'inherit', display: 'flex', alignItems: 'center', flexShrink: 0,
};

// === Контейнер тулбара: единая высота, фон, бордер ===
// Содержимое ПЕРЕНОСИТСЯ (flexWrap): в зажатом панелями контейнере одна строка
// выдавливает крайние элементы за правый край — вместо этого они уходят на вторую
// строку. Отсюда же minHeight вместо фиксированной height и вертикальный padding:
// в одну строку высота прежняя (32px контрол + 16 паддинга < TB.height), в две —
// тулбар честно вырастает.
export function Toolbar({ isMobile, noBorder, bg, children, style, onContextMenu, rootRef }: {
  isMobile?: boolean;
  noBorder?: boolean;
  bg?: string;
  children: ReactNode;
  style?: CSSProperties;
  onContextMenu?: (e: React.MouseEvent) => void;
  // Ref на корень — для замера ширины КОНТЕЙНЕРА (useContainerWidth), когда
  // раскладка тулбара зависит от места, а не от ширины окна
  rootRef?: RefCallback<HTMLDivElement>;
}) {
  return (
    <div ref={rootRef} onContextMenu={onContextMenu} style={{
      display: 'flex', alignItems: 'center', gap: TB.gap,
      flexWrap: 'wrap', rowGap: SP.sm,
      minHeight: isMobile ? TB.heightMobile : TB.heightDesktop,
      padding: `${SP.sm}px ${isMobile ? TB.padXMobile : TB.padX}px`,
      background: bg ?? TB.bg,
      borderBottom: noBorder ? 'none' : TB.borderBottom,
      boxSizing: 'border-box', flexShrink: 0,
      ...style,
    }}>
      {children}
    </div>
  );
}

// === Icon-кнопка тулбара — тонкая обёртка над общим ui/IconButton ===
// Сохранена для обратной совместимости API (isMobile → размер тач-таргета).
// Кнопки рельсы — круглые (borderRadius 32), дефолт задаётся здесь, а не в
// каждом вызове через style. Если нужен override — передать style (мержится).
export function ToolbarIconButton({ onClick, title, ariaLabel, isMobile, color, disabled, active, style, className, children }: {
  onClick?: (e: MouseEvent) => void;
  title?: string;
  // Имя без нативного тултипа — когда подсказку рисует кто-то другой (см. IconButton)
  ariaLabel?: string;
  isMobile?: boolean;
  color?: string;
  disabled?: boolean;
  active?: boolean;
  style?: CSSProperties;
  className?: string;
  children: ReactNode;
}) {
  return (
    <IconButton
      onClick={onClick} title={title} ariaLabel={ariaLabel} disabled={disabled} active={active} color={color}
      size={isMobile ? 'lg' : 'md'} style={style} className={className}
    >
      {children}
    </IconButton>
  );
}

// === Мобильная шапка 56 каркаса Г (primitives.md «Шапка 56») ===
// onBack — вид «вложенный»: BackButton 40×40, заголовок FS.md 600, подзаголовок FS.xs;
// без onBack — вид «раздел»: заголовок PT Serif FS.h1, поле слева SP.lg (kit.html .hdr.large
// — прозрачный фон без линии), цели справа (≤3 — держит вызывающий, экраны).
// Действие мобильной шапки — «назад» ведёт туда, откуда пришли (стек приложения).
// Чат-вид (аватар, чип расхода, панели с бейджем) — отдельно на экране чата, не здесь.
export function MobileToolbarHeader({ title, subtitle, onBack, backLabel, actions }: {
  title: ReactNode;
  // Подзаголовок вложенного вида (FS.xs, под заголовком)
  subtitle?: ReactNode;
  // Задан — вид «вложенный» (BackButton слева)
  onBack?: (e: MouseEvent | KeyboardEvent) => void;
  // Полное имя «назад» для скринридера (видимая — только стрелка)
  backLabel?: string;
  // Цели справа (IconButton isMobile ≥40 или текстовые кнопки ≥40), до трёх
  actions?: ReactNode;
}) {
  const nested = !!onBack;
  return (
    <div
      // Точка замера ui_probe (приёмка Ф1): селектор [data-mobile-toolbar] —
      // обе мобильные шапки (раздел и вложенный) несут атрибут на корне
      data-mobile-toolbar="true"
      style={{
        height: TB.heightMobile, flexShrink: 0,
        display: 'flex', alignItems: 'center', gap: SP.xxs,
        padding: nested ? `0 ${SP.xs}px` : `0 ${SP.xs}px 0 ${SP.lg}px`,
        background: nested ? C.bgCard : 'transparent',
        borderBottom: nested ? TB.borderBottom : 'none',
        boxSizing: 'border-box', minWidth: 0,
      }}
    >
      {nested && <BackButton isMobile onClick={onBack} ariaLabel={backLabel} />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{
          fontFamily: nested ? undefined : FONT.serif,
          fontSize: nested ? FS.md : FS.h1,
          fontWeight: nested ? 600 : 700,
          color: C.textHeading,
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>{title}</div>
        {nested && subtitle && (
          <div style={{
            fontSize: FS.xs, color: C.textMuted,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{subtitle}</div>
        )}
      </div>
      {actions && (
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.xxs, flexShrink: 0 }}>
          {actions}
        </div>
      )}
    </div>
  );
}
