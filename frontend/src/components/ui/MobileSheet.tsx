import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, ReactNode } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { C, FONT, FS, ISLAND, R, SHEET, SHADOW, SP, Z } from '../../lib/design';
import { getPopupDepth } from '../../lib/popupEscape';
import { handleEscapeTop, pushLayer, releaseLayer } from '../../lib/layerStack';
import { IconButton } from './IconButton';
import { ICON_SIZE, ICON_STROKE } from './icons';

export type SheetDetent = 'full' | 'half';

interface MobileSheetProps {
  onClose: () => void;
  // id слоя в стеке Esc (layerStack): не задан — генерируется per-instance.
  // Два открытых оверлея — два слоя: Esc снимает верхний (LIFO).
  layerId?: string;
  closeOnBackdrop?: boolean;
  hideCloseButton?: boolean;
  // Два потолка высоты каркаса Г (primitives.md «Шторка»): почти весь экран
  // (topFull = SP.xxl) или до половины (halfTop = 45%). Потолок живёт В шторке;
  // ручка его переключает, смена панели рельсы — нет. Карточка растёт от низа по
  // контенту до потолка (см. стиль листа ниже).
  defaultHeight?: SheetDetent;
  // Режим заполнения (Р-2а): лист имеет ВЫСОТУ потолка детента, а не только
  // потолок — короткая панель рельса («Файлы» с тремя строками) занимает почти
  // весь экран, а не «довольствуется» половиной. Низкие шторки (выбор модели,
  // «Вид», «Переместить в…», меню) его не задают и остаются по контенту.
  // Верх — в обоих режимах с тач-целями ≥40 (Q0д, порог задачи M2): ручка 40
  // и строка закрытия/шапка 40; рельса 40 и высоту не меняет.
  fillHeight?: boolean;
  // Сообщение наружу о смене высоты ручкой (П1: панель-шторка запоминает высоту по проекту)
  onHeightChange?: (h: SheetDetent) => void;
  // Слот рельсы: горизонтальный ряд иконок панелей (иконки 40, бейджи) — собирает
  // вызывающий (П5: пять иконок и крестик по макету). Смена панели высоту не меняет.
  rail?: ReactNode;
  // Шапка 48: заголовок PT Serif FS.xl слева, крестик 40 справа. Не задан — ряда нет.
  title?: ReactNode;
  subtitle?: ReactNode;
  // «Назад» в ОБЩЕЙ шапке шторки (экраны каталога «Все панели»): одна шапка на панель —
  // своя шапка с «назад» внутри тела давала бы «окно в окне». Кнопка идёт перед заголовком.
  onBack?: () => void;
  backLabel?: string;
  // Вне скролла под шапкой: инлайн-поиск, фильтры. Паддинги задаёт вызывающий.
  headerSlot?: ReactNode;
  footer?: ReactNode;
  cardStyle?: CSSProperties;
  ariaLabel?: string;
  // data-testid карточки: протащен из Modal (тесты хоста, S10) — на мобиле
  // карточку рисует шторка, поэтому тест-ид живёт здесь
  dataTestId?: string;
  // Тело шторки — в скролл-контейнере; паддинги задаёт вызывающий.
  children?: ReactNode;
}

// Шторка каркаса Г (primitives.md, «Шторка»): затемнение, лист с ручкой (полоса 36×4
// в цели во всю ширину × 40) и шапкой 48. Ручка ТОЛЬКО меняет высоту; затемнение,
// крестик 40 и Esc закрывают. Слои Esc снимаются по одному сверху (layerStack).
// Режим заполнения (fillHeight, Р-2а): лист имеет высоту потолка детента (не растёт
// по контенту); верх — тач-цели ≥40 в обоих режимах (Q0д): ручка 40,
// строка закрытия/шапка 40; рельса 40.
export function MobileSheet({
  onClose, layerId, closeOnBackdrop = true, hideCloseButton = false,
  defaultHeight = 'full', fillHeight = false, onHeightChange, rail, title, subtitle, onBack, backLabel = 'Назад', headerSlot, footer, cardStyle, ariaLabel, dataTestId, children,
}: MobileSheetProps) {
  const generatedId = useId();
  const resolvedLayerId = layerId ?? generatedId;
  const [detent, setDetent] = useState<SheetDetent>(defaultHeight);
  const half = detent === 'half';
  const onHeightChangeRef = useRef(onHeightChange);
  onHeightChangeRef.current = onHeightChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Слой стека Esc + capture-обработчик: срабатывает раньше bubble-обработчиков нижних
  // слоёв (Modal и др.) и своим stopPropagation не пускает к ним событие после снятия
  // верхнего. Попап поверх шторки (popupEscape) адресуется ему первым.
  useEffect(() => {
    pushLayer(resolvedLayerId, () => onCloseRef.current());
    const handler = (e: KeyboardEvent) => {
      if (getPopupDepth() > 0) return;
      if (handleEscapeTop(e, resolvedLayerId)) e.stopPropagation();
    };
    document.addEventListener('keydown', handler, true);
    return () => {
      releaseLayer(resolvedLayerId);
      document.removeEventListener('keydown', handler, true);
    };
  }, [resolvedLayerId]);

  // Крестик 40 (primitives.md «Шторка»: крестик 40). IconButton isMobile — бокс 40, R.lg.
  // Q0д: тач-цель ≥40 и в режиме заполнения — раньше здесь стоял десктоп-бокс 32
  // («компактный верх» Р-2а), порог задачи M2 выше.
  const closeButton = hideCloseButton ? null : (
    <IconButton size="md" isMobile tone="muted" ariaLabel="Закрыть" onClick={onClose} style={{ flexShrink: 0 }}>
      <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
    </IconButton>
  );

  // Шапка 48: заголовок serif FS.xl (макет .sh-title) слева + крестик справа; без
  // заголовка крестик всё равно показывается (success/error-фазы диалогов без title).
  // Режим заполнения: шапка и ряд закрытия 40 (тач-цель ≥40, Q0д); без режима
  // всё как было (48/40).
  // Одна шапка на панель: заголовок панели, «назад» (экраны каталога) и крестик — в
  // ОДНОМ ряду. Панель, рисуй она ещё и свою шапку, давала бы «окно в окне» — тела
  // панелей рельса обязаны свой заголовок не рисовать (см. ProjectPanelSheet).
  const headerRow = (title || subtitle || onBack) ? (
    <div data-testid="sheet-header" style={{
      minHeight: fillHeight ? 40 : ISLAND.headerHMobile, display: 'flex', alignItems: 'center', gap: SP.xs,
      padding: `0 8px 0 ${onBack ? 8 : 16}px`, flexShrink: 0,
    }}>
      {onBack && (
        <IconButton size="md" isMobile tone="muted" ariaLabel={backLabel} title={backLabel} onClick={onBack} style={{ flexShrink: 0 }}>
          <ArrowLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </IconButton>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
        {title && (
          <h2 style={{
            margin: 0, fontFamily: FONT.serif, fontWeight: 700, fontSize: FS.xl,
            color: C.textHeading, lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {title}
          </h2>
        )}
        {subtitle && <div style={{ fontSize: FS.sm, lineHeight: 1.4, color: C.textSecondary }}>{subtitle}</div>}
      </div>
      {closeButton}
    </div>
  ) : closeButton ? (
    <div style={{ display: 'flex', justifyContent: 'flex-end', height: 40, flexShrink: 0, padding: '0 8px' }}>
      {closeButton}
    </div>
  ) : null;

  return createPortal(
    <div
      className="cc-overlay"
      style={{
        position: 'fixed', inset: 0, background: C.overlay,
        zIndex: Z.modal, display: 'flex', justifyContent: 'center',
      }}
      onPointerDown={(e) => { if (closeOnBackdrop && e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="cc-sheet-card"
        data-testid={dataTestId}
        role="dialog"
        aria-label={ariaLabel ?? (typeof title === 'string' ? title : undefined)}
        style={{
          position: 'fixed', left: 0, right: 0, bottom: 0,
          // Лист растёт от низа по контенту до потолка детента c вычетом выреза:
          // без top карточка при bottom:0 всегда прижата к низу (пустого затемнения
          // под ней нет, как у прежней мобильной ветки Modal), а вычет
          // env(safe-area-inset-top) держит верх листа (и ручку — первую цель
          // листа) ниже выреза standalone iOS. cardStyle уважается как потолок:
          // maxHeight/height потребителя (пикер вложений — 70vh) перезаписывают
          // наш ключ и по CSS прижатая к низу карточка сжимается вверх.
          // Режим заполнения (Р-2а): height равна потолку детента (100dvh —
          // динамическая высота вьюпорта; вырез вычитается так же, как в потолке),
          // короткая панель рельса занимает почти весь экран. maxHeight остаётся
          // верхним ограничителем; cardStyle перезаписывает оба наших ключа.
          ...(fillHeight ? {
            height: `calc(100dvh - ${half ? SHEET.halfTop : `${SHEET.topFull}px`} - env(safe-area-inset-top))`,
          } : {}),
          maxHeight: `calc(100% - ${half ? SHEET.halfTop : `${SHEET.topFull}px`} - env(safe-area-inset-top))`,
          transition: 'height 0.2s ease, max-height 0.2s ease',
          background: C.bgCard,
          borderTopLeftRadius: R.sheet, borderTopRightRadius: R.sheet,
          boxShadow: SHADOW.sheet,
          display: 'flex', flexDirection: 'column', overflow: 'hidden', boxSizing: 'border-box',
          ...cardStyle,
        }}
      >
        {/* Ручка ТОЛЬКО меняет высоту (primitives.md «Шторка»): затемнение, крестик и Esc закрывают */}
        <button
          type="button"
          className="cc-sheet-grip"
          aria-label={half ? 'Развернуть почти на весь экран' : 'Опустить до половины'}
          onClick={() => setDetent(d => {
            const next: SheetDetent = d === 'half' ? 'full' : 'half';
            onHeightChangeRef.current?.(next);
            return next;
          })}
          // Q0д: цель ручки ≥40 и в режиме заполнения (было 24 — порог задачи M2)
          style={{
            width: '100%', height: 40, flexShrink: 0, padding: 0,
            border: 'none', background: 'transparent', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <span style={{ width: 36, height: 4, borderRadius: R.max, background: C.border, display: 'block' }} />
        </button>
        {/* Слот рельсы: горизонтальный ряд иконок панелей. Высоту НЕ меняет */}
        {rail && <div style={{ flexShrink: 0 }}>{rail}</div>}
        {headerRow}
        {headerSlot && <div style={{ flexShrink: 0 }}>{headerSlot}</div>}
        {/* Тело — в скролл-контейнере; класс против сжатия детей (.cc-sheet-content в index.css) */}
        <div className="cc-sheet-content" style={{
          flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch',
          display: 'flex', flexDirection: 'column',
        }}>
          {children}
        </div>
        {footer && (
          <div style={{
            flexShrink: 0, borderTop: `1px solid ${C.borderLight}`, background: C.bgMain,
            padding: '12px 16px', paddingBottom: 'calc(12px + env(safe-area-inset-bottom))',
            display: 'flex', flexDirection: 'column', gap: 10,
          }}>
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

