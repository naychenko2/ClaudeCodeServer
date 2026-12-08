import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode, CSSProperties } from 'react';
import { X } from 'lucide-react';
import { C, R, FONT, SHADOW, SP, Z } from '../../lib/design';
import { getPopupDepth } from '../../lib/popupEscape';
import { IconButton } from './IconButton';
import { ICON_SIZE, ICON_STROKE } from './icons';
import { useIsMobileModal } from './useIsMobileModal';

interface ModalProps {
  width?: number;
  title?: ReactNode;
  subtitle?: ReactNode;      // опциональное описание/подзаголовок под заголовком
  footer?: ReactNode;        // зона действий (кнопки) — единообразно во всех диалогах
  onClose: () => void;
  closeOnBackdrop?: boolean;
  // Спрятать встроенный крестик — потребитель рисует свой (например, в ConfirmDialog,
  // где вся навигация живёт в футере и лишняя иконка в шапке только мешает).
  hideCloseButton?: boolean;
  children?: ReactNode;
  cardStyle?: CSSProperties;
  // fullscreen — рабочее окно во весь экран (редактор картинок): шапка и футер вне
  // скролла, тело без отступов (холст встаёт от края до края). На мобиле — без ручки
  // шторки и скругления, с safe-area сверху и снизу; на десктопе — карточка во весь
  // вьюпорт с отступом. width при этом игнорируется.
  size?: 'default' | 'fullscreen';
  // Длинное имя/путь в заголовке (моноширинный, без пробелов) рвём в произвольном месте:
  // по умолчанию выключено, чтобы не задеть все модалки (FileExplorer, EditorModal и др.).
  wrapTitle?: boolean;
  // Шапка тела ВНЕ прокрутки (поиск, фильтры длинного списка): стоит под заголовком,
  // прокручивается только children. Липкая шапка внутри скролла держалась бы на отступах
  // тела — поменяй их, и она съедет. Пара к одноимённому слоту Menu
  header?: ReactNode;
  // data-testid карточки: тестам хоста нужно отличать полноэкранную оболочку
  // от тела панели (S10). Ставится на карточку во всех трёх ветках.
  dataTestId?: string;
}

// Единое модальное окно.
//  • Десктоп/планшет (>=768): центрированная карточка с мягким появлением.
//  • Мобила (<768): bottom-sheet — выезжает снизу, drag-handle сверху,
//    контент скроллится, действия (footer) прижаты к низу, учтён safe-area.
// Закрытие по Escape, по клику на оверлей и по крестику в углу карточки.
// API обратно совместимо: потребители, рисующие свою шапку без крестика,
// могут спрятать встроенный через hideCloseButton.
export function Modal({
  width = 440, title, subtitle, footer, onClose,
  closeOnBackdrop = true, hideCloseButton = false, children, cardStyle, size = 'default', wrapTitle = false, header,
  dataTestId,
}: ModalProps) {
  const isMobile = useIsMobileModal();
  // Только при wrapTitle: рвём длинный заголовок/подзаголовок в произвольном месте.
  // По умолчанию {} — стили шапки остаются как в master, без overflow-wrap.
  const wrapStyle: CSSProperties = wrapTitle ? { overflowWrap: 'anywhere' } : {};
  // Проверка на truthy, а не на null: header={cond && <X/>} при ложном cond даёт false,
  // и заголовок не должен уходить в фиксированную обёртку пустой шапки
  const hasHeader = Boolean(header);

  useEffect(() => {
    // preventDefault — сигнал нижележащим слоям (оверлей «Стены» и любой будущий),
    // что Escape уже обработан: без него одно нажатие закрывало и модалку, и слой под ней.
    // Дополнительно — пока над модалкой открыт попап (RoutePicker и т. п.), Escape
    // адресуется ему: иначе первый же Escape в открытой панели закрывал бы модалку
    // целиком и стирал её черновик.
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (getPopupDepth() > 0) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  // Крестик в углу карточки. Внутри карточки (currentTarget у оверлея — другой),
  // поэтому клик по нему НЕ сработает как closeOnBackdrop, и stopPropagation не нужен.
  // Размер sm: не вылезает за кромку и не перекрывает заголовок.
  const closeButton = hideCloseButton ? null : (
    <IconButton
      size="sm"
      tone="muted"
      variant="ghost"
      ariaLabel="Закрыть"
      onClick={onClose}
      style={{ flexShrink: 0, marginTop: -4, marginRight: -4 }}
    >
      <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
    </IconButton>
  );

  // Шапка: заголовок + опциональный подзаголовок. Жмётся во flex-колонку слева,
  // крестик — справа; если заголовка нет, крестик всё равно показывается
  // (success/error-фазы диалогов скрывают заголовок, но крестик нужен).
  const titleBlock = (title || subtitle) && (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1, minWidth: 0 }}>
      {title && (
        <h2 style={{
          fontFamily: FONT.serif, fontWeight: 500, fontSize: isMobile ? 21 : 22, margin: 0,
          color: C.textHeading, letterSpacing: '-0.01em', lineHeight: 1.25, ...wrapStyle,
        }}>
          {title}
        </h2>
      )}
      {subtitle && (
        <div style={{ fontSize: 13.5, lineHeight: 1.5, color: C.textSecondary, ...wrapStyle }}>
          {subtitle}
        </div>
      )}
    </div>
  );

  // Ряд шапки. На десктопе — заголовок слева, крестик справа. На мобиле крестик
  // уже стоит в handle-row шторки, поэтому в шапке остаётся только titleBlock
  // (без крестика и без лишнего ряда из одного крестика, когда title/subtitle пусты).
  const headerRow = isMobile
    ? titleBlock
    : (titleBlock || closeButton) && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: SP.sm, flexShrink: 0 }}>
          {titleBlock}
          {closeButton}
        </div>
      );

  const overlayBase: CSSProperties = {
    position: 'fixed', inset: 0, background: C.overlay,
    display: 'flex', justifyContent: 'center', zIndex: Z.modal,
  };

  if (size === 'fullscreen') {
    // Шапка — всегда вне скролла и с крестиком: «шаг N из M» и «Готово» должны быть
    // видны постоянно, а ручки шторки нет — жеста «потяни вниз» у этого окна нет
    const fsHeader = (titleBlock || closeButton) && (
      <div style={{
        display: 'flex', alignItems: 'flex-start', gap: SP.sm, flexShrink: 0,
        padding: isMobile ? `calc(${SP.md}px + env(safe-area-inset-top)) 18px ${SP.md}px` : '20px 28px 16px',
        borderBottom: `1px solid ${C.borderLight}`,
      }}>
        {titleBlock}
        {closeButton}
      </div>
    );
    return createPortal(
      <div
        className="cc-overlay"
        style={{ ...overlayBase, alignItems: 'stretch', padding: isMobile ? 0 : SP.lg }}
        onPointerDown={(e) => { if (closeOnBackdrop && e.target === e.currentTarget) onClose(); }}
      >
        <div
          className={isMobile ? undefined : 'cc-modal-card'}
          data-testid={dataTestId}
          style={{
            background: C.bgMain, borderRadius: isMobile ? 0 : R.modal,
            width: '100%', height: isMobile ? '100dvh' : '100%',
            boxShadow: isMobile ? undefined : SHADOW.modal,
            display: 'flex', flexDirection: 'column', boxSizing: 'border-box', overflow: 'hidden',
            ...cardStyle,
          }}
        >
          {fsHeader}
          {/* Тело fullscreen без отступов — отступы шапки задаёт сам потребитель */}
          {hasHeader && <div style={{ flexShrink: 0 }}>{header}</div>}
          <div style={{
            flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column',
            WebkitOverflowScrolling: 'touch',
          }}>
            {children}
          </div>
          {footer && (
            <div style={{
              flexShrink: 0, padding: isMobile ? '12px 18px' : '16px 28px',
              paddingBottom: isMobile ? 'calc(12px + env(safe-area-inset-bottom))' : undefined,
              borderTop: `1px solid ${C.borderLight}`, background: C.bgMain,
              display: 'flex', gap: 10, justifyContent: 'flex-end',
            }}>
              {footer}
            </div>
          )}
        </div>
      </div>,
      document.body,
    );
  }

  if (isMobile) {
    return createPortal(
      <div
        className="cc-overlay"
        style={{ ...overlayBase, alignItems: 'flex-end' }}
        // closeOnBackdrop=false во время loading — клик по оверлею закрывать нельзя
        // (диалог запирает UI, иначе человек останется без ответа). Но осознанно
        // оставляем Escape и крестик рабочими даже в loading: это явное намерение
        // закрыть, и лучше снять диалог и показать ответ устаревшим, чем запереть
        // окно навсегда (так уже ловил QA: «не закрывается»).
        onPointerDown={(e) => { if (closeOnBackdrop && e.target === e.currentTarget) onClose(); }}
      >
        <div
          className="cc-sheet-card"
          data-testid={dataTestId}
          style={{
            background: C.bgMain,
            borderTopLeftRadius: R.sheet, borderTopRightRadius: R.sheet,
            width: '100%', maxHeight: '92vh',
            display: 'flex', flexDirection: 'column',
            boxShadow: SHADOW.sheet, boxSizing: 'border-box',
            ...cardStyle,
          }}
        >
          {/* Drag-handle слева + крестик справа — оба вне скролл-зоны.
              Заголовок и контент живут в скролл-блоке ниже. */}
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '10px 12px 4px 16px', flexShrink: 0,
          }}>
            <div style={{ width: 38, height: 4, borderRadius: 2, background: C.track }} />
            {closeButton}
          </div>
          {/* С шапкой тела заголовок уходит к ней, вне скролла: иначе он уезжал бы, а
              поиск под ним оставался — шапка оказалась бы над заголовком */}
          {hasHeader && (
            <div className="cc-modal-header" style={{ padding: '8px 18px 0', display: 'flex', flexDirection: 'column', gap: 16, flexShrink: 0 }}>
              {headerRow}
              {header}
            </div>
          )}
          {/* Скроллируемый контент. Класс — против сжатия детей (см. .cc-sheet-content в index.css) */}
          <div className="cc-sheet-content" style={{
            padding: '8px 18px 16px', display: 'flex', flexDirection: 'column', gap: 16,
            overflowY: 'auto', flex: 1, WebkitOverflowScrolling: 'touch',
          }}>
            {!hasHeader && headerRow}
            {children}
          </div>
          {/* Действия — прижаты к низу, учитываем safe-area iOS */}
          {footer && (
            <div style={{
              flexShrink: 0, padding: '12px 18px',
              paddingBottom: 'calc(12px + env(safe-area-inset-bottom))',
              borderTop: `1px solid ${C.borderLight}`, background: C.bgMain,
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

  // Планшет/десктоп — центрированная карточка
  return createPortal(
    <div
      className="cc-overlay"
      style={{ ...overlayBase, alignItems: 'center', padding: 16 }}
      onPointerDown={(e) => { if (closeOnBackdrop && e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="cc-modal-card"
        data-testid={dataTestId}
        style={{
          background: C.bgMain, borderRadius: R.modal,
          width, maxWidth: '100%', maxHeight: 'calc(100vh - 32px)',
          boxShadow: SHADOW.modal, display: 'flex', flexDirection: 'column',
          boxSizing: 'border-box', overflow: 'hidden',
          ...cardStyle,
        }}
      >
        {hasHeader && (
          <div className="cc-modal-header" style={{ padding: '26px 28px 0', display: 'flex', flexDirection: 'column', gap: 18, flexShrink: 0 }}>
            {headerRow}
            {header}
          </div>
        )}
        <div className="cc-modal-content" style={{
          padding: hasHeader
            ? `${SP.md}px 28px ${footer ? 20 : 28}px`
            : footer ? '26px 28px 20px' : 28,
          display: 'flex', flexDirection: 'column', gap: 18,
          // flex:1 нужен модалкам с заданной высотой карточки (cardStyle.height):
          // без него контент занимает своё, и футер повисает посередине вместо низа.
          // Карточке по контенту это ничего не меняет — расти всё равно не от чего.
          // Класс — против сжатия детей (см. .cc-modal-content в index.css).
          overflowY: 'auto', flex: 1, minHeight: 0,
        }}>
          {!hasHeader && headerRow}
          {children}
        </div>
        {footer && (
          <div style={{
            flexShrink: 0, padding: '16px 28px',
            borderTop: `1px solid ${C.borderLight}`,
            display: 'flex', gap: 10, justifyContent: 'flex-end',
          }}>
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
