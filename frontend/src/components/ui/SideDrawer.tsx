import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { C, FONT, FS, R, SHADOW, SP, TB, Z } from '../../lib/design';
import { useWindowWidth } from '../../lib/breakpoints';
import { getPopupDepth } from '../../lib/popupEscape';
import { handleEscapeTop, pushLayer, releaseLayer } from '../../lib/layerStack';
import { IconButton } from './IconButton';
import { ICON_SIZE, ICON_STROKE } from './icons';

// Боковой ящик поверх контента (primitives.md «Левый карман», макет
// docs/mockups/personas-rail/proposal.md М2): ширина «экран − 48», правые углы
// R.sheet, затемнение C.overlay — тап по полоске закрывает. Esc работает через
// стек слоёв (Ф2): одно нажатие снимает только верхний слой, id слоя — у каждого
// экземпляра свой (useId), два открытых ящика закрываются по очереди.
// Механика вынесена из ChatPocket без изменений — карман чатов сам стал
// потребителем примитива.

// Полоска, которую ящик оставляет открытой слева (primitives.md: «Ширина =
// экран − 48»): тап по ней закрывает ящик
const STRIP = 48;

interface Props {
  /** Заголовок в шапке 56 (PT Serif FS.xl 700) */
  title: ReactNode;
  /** aria-label диалога (якорные тексты макета: «Каталог персон» и т.п.) */
  ariaLabel: string;
  onClose: () => void;
  /** Имя крестика для скринридера (у кармана — «Закрыть карман») */
  closeLabel?: string;
  /** data-testid панели и затемнения (потребительские: «pocket» у кармана) */
  panelTestId?: string;
  backdropTestId?: string;
  children?: ReactNode;
}

export function SideDrawer({
  title, ariaLabel, onClose, closeLabel = 'Закрыть', panelTestId, backdropTestId, children,
}: Props) {
  const windowWidth = useWindowWidth();
  // id слоя в стеке Esc — свой у каждого экземпляра: два открытых ящика
  // не затирают друг друга, Esc снимает только верхний
  const layerId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Слой стека Esc (Ф2): capture-обработчик на document, как у MobileSheet —
  // Esc снимает верхний слой и не пускает событие к нижним
  useEffect(() => {
    pushLayer(layerId, () => onCloseRef.current());
    const handler = (e: KeyboardEvent) => {
      if (getPopupDepth() > 0) return;
      if (handleEscapeTop(e, layerId)) e.stopPropagation();
    };
    document.addEventListener('keydown', handler, true);
    return () => {
      // Снятие ровно один раз на экземпляр: размонтирование без закрытия чистит
      // стек без исключений, соседей не трогает
      releaseLayer(layerId);
      document.removeEventListener('keydown', handler, true);
    };
  }, [layerId]);

  return createPortal(
    <div
      data-testid={backdropTestId ?? 'side-drawer-backdrop'}
      // Тап по полоске контента (затемнение слева от ящика) закрывает ящик
      onPointerDown={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: C.overlay, zIndex: Z.modal }}
    >
      <div
        role="dialog"
        aria-label={ariaLabel}
        data-testid={panelTestId ?? 'side-drawer'}
        style={{
          position: 'fixed', left: 0, top: 0, bottom: 0,
          width: Math.max(0, windowWidth - STRIP),
          background: C.bgCard,
          borderTopRightRadius: R.sheet, borderBottomRightRadius: R.sheet,
          boxShadow: SHADOW.modal,
          display: 'flex', flexDirection: 'column', overflow: 'hidden', boxSizing: 'border-box',
        }}
      >
        {/* Шапка 56: заголовок и крестик 40 (тач-цель каркаса Г) */}
        <div style={{
          height: TB.heightMobile, flexShrink: 0,
          display: 'flex', alignItems: 'center', gap: SP.sm,
          padding: `0 ${SP.xs}px 0 ${SP.lg}px`,
        }}>
          <span style={{
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontFamily: FONT.serif, fontWeight: 700, fontSize: FS.xl, color: C.textHeading,
          }}>
            {title}
          </span>
          <IconButton size="md" isMobile tone="muted" ariaLabel={closeLabel} onClick={onClose}>
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </IconButton>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}