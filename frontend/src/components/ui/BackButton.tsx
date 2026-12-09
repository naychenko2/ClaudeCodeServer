import type { ReactNode, CSSProperties, MouseEvent, KeyboardEvent } from 'react';
import { ChevronLeft } from 'lucide-react';
import { C, R, TB } from '../../lib/design';
import { useIsMobile } from '../../lib/breakpoints';
import { PressableArea } from './PressableArea';

// Единая кнопка «назад» для тулбаров: chevron-влево + кликабельный текст.
// Клик по всей кнопке (стрелка + текст) выполняет возврат — одинаково во всех шапках.
// Рендерится нажимаемой областью (PressableArea), а не <button>: в children бывают
// собственные кнопки (стек участников группового чата в мобильной шапке).
// На мобиле — ЕДИНСТВЕННАЯ «назад» каркаса Г (primitives.md «Шапка 56»): цель 40×40,
// иконка в центре. Текст компонент НЕ снимает: если вызывающий передал children, они
// показываются (центрируются). «Без текста» — свойство вызова шапки каркаса Г, которая
// children не передаёт (вид «вложенный» рисует только стрелку); решение зафиксировано
// в хвостах 46b2e5b6 п.13: инвариант относится к шапке, а не к компоненту.
export function BackButton({ onClick, title, ariaLabel, children, iconColor = C.textSecondary, iconSize = 16, isMobile, style }: {
  onClick: (e: MouseEvent | KeyboardEvent) => void;
  title?: string;
  // Полный текст для скринридеров (видимая подпись может быть короткой, «Чат»/«К списку»).
  ariaLabel?: string;
  children?: ReactNode;
  iconColor?: string;
  iconSize?: number;
  // Цель 40×40 каркаса Г. Не задан — решает useIsMobile; явный false — десктоп-вид.
  isMobile?: boolean;
  style?: CSSProperties;
}) {
  const detected = useIsMobile();
  const mobile = isMobile ?? detected;
  return (
    <PressableArea
      onPress={onClick}
      title={title ?? 'Назад'}
      aria-label={ariaLabel}
      style={{
        display: 'flex', alignItems: 'center',
        justifyContent: mobile ? 'center' : undefined,
        gap: 7,
        background: 'none', border: 'none', cursor: 'pointer',
        padding: 0, minWidth: mobile ? TB.iconHitMobile : 0,
        minHeight: mobile ? TB.iconHitMobile : undefined,
        fontFamily: 'inherit', textAlign: mobile ? 'center' : 'left',
        borderRadius: R.md, flexShrink: 0, ...style,
      }}
    >
      <ChevronLeft size={iconSize} strokeWidth={2} color={iconColor} style={{ flexShrink: 0 }} />
      {children}
    </PressableArea>
  );
}
