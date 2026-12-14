import { useRef, useState, type ReactNode } from 'react';
import { MoreVertical } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { TOUCH_CALLOUT_GUARD, useCanHover } from '../../lib/pointer';
import { ICON_SIZE, ICON_STROKE } from './icons';
import { IconButton } from './IconButton';
import { handlePressableKey } from './PressableArea';
import {
  FOCUS_CLASS, ROW_ACTIONS_RIGHT, ROW_ACTION_BOX, ROW_ACTION_TOUCH, ROW_ACTIVE_BAR,
  ROW_GAP, ROW_MENU_ZONE, ROW_MENU_ZONE_MOBILE, ROW_MIN_H_MOBILE, ROW_MIN_TWO_LINES,
  ROW_PAD_LEFT, ROW_PAD_LEFT_MOBILE, ROW_PAD_Y, ROW_PAD_Y_MOBILE, ROW_R,
} from './listRowGeometry';

// Строка списка по М1 (docs/mockups/personas-rail/proposal.md): аватар 32, две
// строки (имя FS.base/600 C.textHeading, подпись FS.sm C.textMuted), состояния
// покой / наведение / выбрана / фокус / readOnly / editing / скелетон. Геометрия —
// из ui/listRowGeometry (единый источник с ChatCard). Меню действий: «⋮» (24, на
// мобиле 40), правый клик, Shift+F10 и долгое нажатие зовут ОДИН onMenuOpen
// с якорем-DOMRect — приём и подавление клика после долгого нажатия с ChatCard.

// Долгое нажатие — 500 мс и допуск смещения 10 px (те же пороги, что у ChatCard:
// жест не должен срабатывать на прокрутке списка).
const LONG_PRESS_MS = 500;
const LP_SLOP = 10;

export interface ListRowProps {
  /** Слот аватара (32, кружок/квадрат по М1) — узел собирает потребитель */
  avatar?: ReactNode;
  /** Строка 1 — имя */
  name: ReactNode;
  /** Строка 2 — подпись (роль, статус) */
  subtitle?: ReactNode;
  /** Слот меток после имени (например, «руководитель») */
  badge?: ReactNode;
  /** Выбрана: C.accentMuted + акцентная полоса 4 px слева */
  selected?: boolean;
  /** Меню действий открыто: строка подсвечена, «⋮» видна */
  menuOpen?: boolean;
  /** Только чтение: «⋮» не рисуется, триггеры меню (ПКМ, Shift+F10, долгое) выключены */
  readOnly?: boolean;
  /** Правка: editSlot встаёт на месте имени */
  editing?: boolean;
  /** Поле правки — слот вместо имени в состоянии editing */
  editSlot?: ReactNode;
  /** Скелетон загрузки: блок 42 C.bgSelected R.md, без интерактива */
  skeleton?: boolean;
  /** Мобильная раскладка: строка 56, «⋮» 40 (тач-цель каркаса Г) */
  isMobile?: boolean;
  /** Имя строки для скринридера (ReactNode из name читается не бывает) */
  ariaLabel?: string;
  /** Клик/Enter/Space по строке */
  onOpen?: () => void;
  /** Триггер меню действий: «⋮», правый клик, Shift+F10, долгое нажатие */
  onMenuOpen?: (anchor: DOMRect) => void;
}

export function ListRow({
  avatar, name, subtitle, badge, selected, menuOpen, readOnly, editing, editSlot,
  skeleton, isMobile, ariaLabel, onOpen, onMenuOpen,
}: ListRowProps) {
  // «⋮» скрыта до наведения только там, где наведение возможно: на тач-устройстве
  // эмулированный mouseenter залипает бы на строке (см. lib/pointer.ts)
  const canHover = useCanHover();
  const [hover, setHover] = useState(false);
  // Фокус-стоп корня: подсказка состояния по :focus-visible (паттерн ChatCard M1)
  const [focused, setFocused] = useState(false);
  // Фокус на самой «⋮» (не на строке): шторка действий каталога возвращает фокус
  // на неё при Esc/крестике (CatalogDrawer.closeSheet, дефект 3165961c). Указатель
  // с наведением гасит строку без hover/focused — и disabled, на который браузер
  // только что вернул фокус, сбрасывает его в body. Фокус-зона держит кнопку
  // включённой и видимой, пока фокус внутри неё.
  const [menuFocused, setMenuFocused] = useState(false);
  const lpTimer = useRef<number | null>(null);
  const lpFired = useRef(false);
  const lpStart = useRef<{ x: number; y: number } | null>(null);

  // Триггеры меню доступны, когда есть колбэк и строка не в режимных состояниях
  const menuAllowed = !!onMenuOpen && !readOnly && !editing && !skeleton;
  const menuBox = isMobile ? ROW_ACTION_TOUCH : ROW_ACTION_BOX;

  const killLongPress = () => {
    if (lpTimer.current != null) { clearTimeout(lpTimer.current); lpTimer.current = null; }
  };

  // Якорь долгого нажатия и Shift+F10 — правый край, где стоит «⋮»: меню встанет
  // как от кнопки (тот же расчёт, что у долгого нажатия ChatCard)
  const menuAnchor = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return new DOMRect(r.right - ROW_ACTIONS_RIGHT - menuBox, r.top + (r.height - menuBox) / 2, menuBox, menuBox);
  };

  // Скелетон — неинтерактивный блок загрузки: те же 42, C.bgSelected, R.md
  if (skeleton) {
    return (
      <div
        data-testid="list-row-skeleton"
        aria-hidden
        style={{
          height: isMobile ? ROW_MIN_H_MOBILE : ROW_MIN_TWO_LINES,
          borderRadius: ROW_R,
          background: C.bgSelected,
          marginBottom: isMobile ? 0 : ROW_GAP,
        }}
      />
    );
  }

  // Подсветка строки: у выбранного — accentMuted, под курсором (или при открытом
  // меню) — bgSelected; в покое заливки нет вовсе
  const hovered = canHover && (hover || !!menuOpen);
  const bg = selected ? C.accentMuted : hovered ? C.bgSelected : 'transparent';
  const showMenuBtn = menuAllowed && (!!menuOpen || !canHover || hover || focused || menuFocused);

  return (
    <div
      data-testid="list-row"
      className={FOCUS_CLASS}
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      aria-label={ariaLabel}
      aria-current={selected ? 'true' : undefined}
      onClick={() => {
        // Долгое нажатие открыло меню — тап после него строку не выбирает
        // (тот же гейт, что у openChat в ChatCard)
        if (lpFired.current) { lpFired.current = false; return; }
        // В правке клик ставит курсор в поле, а не выбирает строку
        if (editing) return;
        onOpen?.();
      }}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return;
        // Shift+F10 — то же меню, что у «⋮» (клавиатурная доступность)
        if (e.key === 'F10' && e.shiftKey) {
          if (!menuAllowed) return;
          e.preventDefault();
          onMenuOpen?.(menuAnchor(e.currentTarget));
          return;
        }
        handlePressableKey(e, () => onOpen?.());
      }}
      onFocus={e => {
        // Кольцо :focus-visible — подсказка «строка в фокусе»; клик мышью фокуса
        // не рисует (гейт по matches, как у карточки чата M1)
        if (e.target === e.currentTarget && e.currentTarget.matches(':focus-visible')) setFocused(true);
      }}
      onBlur={e => {
        // Подсказку фокуса гасим, только когда фокус покинул строку ЦЕЛИКОМ.
        // Tab со строки на «⋮» даёт focusout с relatedTarget внутри строки:
        // без этой проверки disabled лёг бы на кнопку, только что получившую
        // фокус, и ронял фокус в body (клавиатурный пользователь выпадал бы
        // из списка). Всплывающий focusout от потомков (кнопка, поле правки)
        // проверяется тем же условием: ушёл наружу — гасим
        const rt = e.relatedTarget as Node | null;
        if (!rt || !e.currentTarget.contains(rt)) setFocused(false);
      }}
      // Правый клик — меню прямо у курсора (zero-size rect, ui/Menu раскроется под ней)
      onContextMenu={menuAllowed ? e => {
        e.preventDefault();
        e.stopPropagation();
        onMenuOpen?.(new DOMRect(e.clientX, e.clientY, 0, 0));
      } : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onTouchStart={menuAllowed ? e => {
        // Обработчик висит на touch-событиях — вызвать его может только палец,
        // отдельный гейт по признаку устройства не нужен (приём ChatCard)
        const el = e.currentTarget;
        const t = e.touches[0];
        lpStart.current = { x: t.clientX, y: t.clientY };
        lpFired.current = false;
        killLongPress();
        lpTimer.current = window.setTimeout(() => {
          lpFired.current = true;
          onMenuOpen?.(menuAnchor(el));
        }, LONG_PRESS_MS);
      } : undefined}
      onTouchMove={menuAllowed ? e => {
        if (!lpStart.current) return;
        const t = e.touches[0];
        // Ось жеста ещё не решена: при движении больше допуска долгое нажатие гаснет
        if (Math.abs(t.clientX - lpStart.current.x) > LP_SLOP || Math.abs(t.clientY - lpStart.current.y) > LP_SLOP) {
          killLongPress();
        }
      } : undefined}
      onTouchEnd={menuAllowed ? killLongPress : undefined}
      onTouchCancel={menuAllowed ? killLongPress : undefined}
      style={{
        position: 'relative',
        display: 'flex', alignItems: 'center', gap: SP.sm,
        minHeight: isMobile ? ROW_MIN_H_MOBILE : ROW_MIN_TWO_LINES,
        padding: isMobile
          ? `${ROW_PAD_Y_MOBILE}px ${ROW_MENU_ZONE_MOBILE}px ${ROW_PAD_Y_MOBILE}px ${ROW_PAD_LEFT_MOBILE}px`
          : `${ROW_PAD_Y}px ${ROW_MENU_ZONE}px ${ROW_PAD_Y}px ${ROW_PAD_LEFT}px`,
        borderRadius: ROW_R,
        background: bg,
        marginBottom: isMobile ? 0 : ROW_GAP,
        cursor: onOpen && !editing ? 'pointer' : 'default',
        transition: 'background 0.12s',
        // Щит от нативного long-press браузера — обязателен, когда висит долгое
        // нажатие (lib/pointer.ts: без него Chrome/iOS показывали бы своё меню
        // поверх нашего)
        ...(menuAllowed ? TOUCH_CALLOUT_GUARD : null),
      }}
    >
      {/* Акцентная полоса слева — маркер выбранной строки: правые углы R.sm,
          отступ 8 сверху и снизу (макет М1, .row.sel:before) */}
      {selected && (
        <div
          data-testid="list-row-bar"
          aria-hidden
          style={{
            position: 'absolute', left: 0, top: SP.sm, bottom: SP.sm, width: ROW_ACTIVE_BAR,
            borderRadius: `0 ${R.sm} ${R.sm} 0`, background: C.accent,
          }}
        />
      )}

      {avatar}

      {/* Текстовая колонка: имя + метки, подпись */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.xs, minWidth: 0 }}>
          {editing && editSlot != null ? (
            // Поле правки встаёт РОВНО на место имени: строка не перестраивается
            <div data-testid="list-row-edit" style={{ flex: 1, minWidth: 0 }}>{editSlot}</div>
          ) : (
            <span style={{
              fontSize: isMobile ? FS.md : FS.base, fontWeight: 600, lineHeight: 1.35,
              color: C.textHeading, fontFamily: FONT.sans,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0,
            }}>{name}</span>
          )}
          {badge}
        </div>
        {subtitle != null && (
          <span style={{
            fontSize: FS.sm, lineHeight: 1.35, color: C.textMuted, fontFamily: FONT.sans,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{subtitle}</span>
        )}
      </div>

      {/* «⋮» — постоянное место действий строки. В покое скрыта (opacity 0,
          место держит), видна при наведении/фокусе/открытом меню; на тач-устройстве
          видна всегда. На мобиле цель тач 40 (isMobile у IconButton).
          Скрытая кнопка — не фокус-стоп: disabled выводит её из Tab-порядка,
          Enter/Space с неё не зовут меню, скринридер не видит фантомного фокуса
          (aria-hidden на фокусируемом элементе — дефект доступности). Tab со
          строки на «⋮» при этом не роняется в body: подсказка фокуса гасится
          в onBlur, только когда focus ушёл из строки целиком (relatedTarget
          снаружи), — см. комментарий у onBlur. Shift+F10 по строке-фокус-стопу
          (onKeyDown выше) — альтернативный клавиатурный путь в меню */}
      {menuAllowed && (
        <div
          data-testid="list-row-menu"
          aria-hidden={!showMenuBtn}
          // Фокус внутри зоны (программный focus() шторки или Tab с строки):
          // кнопка остаётся видимой и включённой — disabled на фокусированной
          // кнопке роняет фокус в body (дефект 3165961c). Гасим, только когда
          // фокус ушёл из зоны ЦЕЛИКОМ (relatedTarget снаружи)
          onFocus={() => setMenuFocused(true)}
          onBlur={e => {
            const rt = e.relatedTarget as Node | null;
            if (!rt || !e.currentTarget.contains(rt)) setMenuFocused(false);
          }}
          style={{
            position: 'absolute', right: ROW_ACTIONS_RIGHT, top: '50%',
            transform: 'translateY(-50%)', display: 'flex',
            opacity: showMenuBtn ? 1 : 0,
            pointerEvents: showMenuBtn ? 'auto' : 'none',
            transition: 'opacity 0.12s',
          }}
        >
          <IconButton
            size={isMobile ? 'lg' : 'xs'}
            isMobile={isMobile}
            title="Действия со строкой"
            ariaLabel="Действия со строкой"
            active={!!menuOpen}
            // гард К1: скрытая «⋮» не фокус-стоп
            disabled={!showMenuBtn}
            onClick={e => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              onMenuOpen?.(r);
            }}
          >
            <MoreVertical size={isMobile ? ICON_SIZE.sm : ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </div>
      )}
    </div>
  );
}