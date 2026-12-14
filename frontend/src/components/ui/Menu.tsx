import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, HTMLAttributes, MouseEvent, ReactNode } from 'react';
import { useIsMobile } from '../../lib/breakpoints';
import { C, R, FONT, FS, SHADOW, Z } from '../../lib/design';
import { incPopupDepth } from '../../lib/popupEscape';
import { IconButton } from './IconButton';
import { MobileSheet } from './MobileSheet';

// Единое выпадающее меню: карточка + подложка для закрытия по клику вне.
// Два режима позиционирования:
//  - обычный: absolute внутри родителя position:relative; bottom (если задан) вместо
//    top — карточка растёт ВВЕРХ (для триггеров у нижнего края панели);
//  - anchor: fixed по DOMRect триггера — для меню внутри скролл-контейнеров
//    (overflow списка обрезал бы absolute). Направление — от maxHeight: вверх,
//    если под якорем не хватает места; по горизонтали клампится в окно.
//    Рисуется порталом в body: position:fixed отсчитывается от viewport, только
//    пока НИ У ОДНОГО предка нет transform/filter/perspective — а карточка
//    PanelShell держит transform ради анимации появления, и меню внутри панели
//    уезжало на её смещение и обрезалось overflow острова.
// Escape закрывает меню само и возвращает фокус на то, что его держало до открытия (якорь).
// Пока меню открыто, оно числится попапом (popupEscape): в модалке первый Escape закрывает
// меню, а не саму модалку. Закрытие по скроллу в anchor-режиме — на вызывающей стороне.
// Чистая часть обработчика вынесена ради теста в окружении node.
export function handleMenuEscape(e: { key: string; defaultPrevented: boolean; preventDefault: () => void }, onClose: () => void, restoreFocus: () => void): boolean {
  if (e.key !== 'Escape' || e.defaultPrevented) return false;
  e.preventDefault();
  onClose();
  restoreFocus();
  return true;
}

// Решение Menu «я шторка» для пунктов внутри: MenuItem не знает о детекте экрана, а
// передавать isMobile параметром в каждом из сотен мест вызова — значит получить
// десктопные 37 px в мобильной шторке везде, где его забыли (дефект 48f310bf).
// Вне Menu (и в десктопной карточке) — false: десктопный пункт не меняется.
const MenuMobileContext = createContext(false);

// Режим «шторка/карточка» для ВСЕХ Menu поддерева, когда у хозяина свой порог мобильности
// (шапка чата: планшетная полоса MOBILE_MAX+1 … TABLET_WIDE_MIN−1 — шторка, kit знает
// только MOBILE_MAX; порог шапки — TABLET_WIDE_MIN, breakpoints.ts). Явный isMobile у
// Menu главнее, без провайдера (undefined) работает детект экрана. Приоритет:
// isMobile → контекст → детект kit.
// Чипы строки контекста живут ВНЕ шапки, провайдера у них нет: на планшетной полосе
// их меню открываются карточкой — осознанно (другая поверхность), не «чинить». Так
// меню шапки не зависят от того, что кто-то забыл пробросить проп
// (R-МОБ-6-д2: «Теги чата» — третий такой случай).
export const MenuModeContext = createContext<boolean | undefined>(undefined);

// Высота строки пункта в мобильной шторке (тач-цель, primitives.md «Селект»)
export const MENU_ITEM_MOBILE_MIN_HEIGHT = 44;

// Горизонтальные рамки, в которых держится попап: обычно карточка панели, из шапки
// которой его открыли (usePanelElement)
export interface MenuBoundary { left: number; right: number }

// Левый край попапа шириной width: желаемая позиция, зажатая в рамки boundary (если
// заданы) и в окно с полями по 8 px. Попап шире рамок встаёт у их левого края; окно
// важнее рамок — за кромку экрана не уезжает ни при каких рамках.
export function clampPopupLeft(desired: number, width: number, viewportWidth: number, boundary?: MenuBoundary | null): number {
  let left = desired;
  if (boundary) left = Math.max(boundary.left, Math.min(left, boundary.right - width));
  return Math.max(8, Math.min(left, viewportWidth - width - 8));
}

// Потолок ширины попапа, стоящего с левым краем left: не дальше правой кромки окна (с
// полем 8 px) и правой кромки рамок — карточка растёт по содержимому, и без рамок
// длинный пункт выводил её за правый край панели
export function popupMaxWidth(left: number, maxWidth: number, viewportWidth: number, boundary?: MenuBoundary | null): number {
  const right = Math.min(viewportWidth - 8, boundary ? boundary.right : Infinity);
  return Math.min(maxWidth, right - left);
}

// innerScroll (наш) + boundary (origin): оба пропса живут вместе — внутренний скролл
// карточки и горизонтальные рамки попапа
export function Menu({ onClose, align = 'right', top = 30, bottom, minWidth = 200, maxWidth = 380, anchor, boundary, maxHeight = 300, gap = 6, anchorSide, anchorAlign = 'end', preferUp, inertBackdrop, fullWidth, innerScroll, header, isMobile, children }: {
  onClose: () => void;
  align?: 'left' | 'right';
  top?: number;
  bottom?: number;
  minWidth?: number;
  // Предел ширины: карточка растёт по содержимому, и длинный путь или заголовок
  // внутри уводил её за кромку окна. Пункты обрезаются многоточием сами
  maxWidth?: number;
  // rect кнопки-триггера; задан — режим fixed (align/top/bottom игнорируются)
  anchor?: DOMRect;
  // Рамки по горизонтали для anchor-режима (кроме anchorSide): карточка не выходит за
  // них, даже если у якоря справа её правый край тянет влево. Меню из шапки узкой
  // панели иначе свисало за её левую кромку. Правая кромка рамок ограничивает и
  // потолок ширины. При fullWidth рамки игнорируются, как align/minWidth/maxWidth
  boundary?: MenuBoundary | null;
  // высота меню для выбора направления в anchor-режиме (вверх, если снизу не влезает)
  maxHeight?: number;
  // зазор между якорем и карточкой в anchor-режиме; меньше — попап липнет к триггеру
  gap?: number;
  // Карточка встаёт СБОКУ от якоря, а не под ним: сторона — та, с которой у якоря
  // есть место (для кнопки в левой рельсе это 'left' — попап уезжает вправо).
  // Нужно кнопкам, прижатым к кромке окна: под ними места нет, а обычный расчёт
  // прижал бы карточку к тому же краю поверх самой рельсы. Низ карточки
  // выравнивается по низу якоря.
  anchorSide?: 'left' | 'right';
  // По горизонтали в anchor-режиме: end — правый край карточки у правого края якоря
  // (прежнее поведение), start — левый край у левого края якоря: меню, открытое из
  // сегмента полосы, не свисает влево за остров
  anchorAlign?: 'start' | 'end';
  // В anchor-режиме открываться вверх, когда сверху хватает места (меню над полосой
  // композера), а не только когда не влезает снизу
  preferUp?: boolean;
  // Подложка перестаёт ловить события. Нужно, когда из меню ЧТО-ТО ПЕРЕТАСКИВАЮТ:
  // подложка накрывает весь экран и первой перехватывает dragover, так что до
  // мест дропа под ней события не доходят вовсе. Закрыть меню на старте
  // перетаскивания нельзя — исчезнувший источник не дождётся dragend.
  inertBackdrop?: boolean;
  // Во всю ширину: в обычном режиме — по ширине родителя, в anchor-режиме — окна с
  // полями по 8 px; minWidth/maxWidth/align не действуют, направление по вертикали
  // прежнее. Для телефона 360, где меню встаёт над полосой, а не узкой карточкой у
  // триггера. С anchorSide не сочетается и игнорируется
  fullWidth?: boolean;
  // Прокрутку организует содержимое (середина скроллится, подвал стоит): карточка сама не прокручивается
  innerScroll?: boolean;
  // Шапка над списком ВНЕ прокрутки (поиск, фильтры): в anchor-режиме прокручиваются только
  // пункты. Липкая шапка внутри скролла не годится — внутренний отступ карточки идёт выше
  // неё, и над полем поиска просвечивала строка списка.
  // Только anchor-режим: в обычном карточка высоту не ограничивает и не прокручивается,
  // так что шапка там просто первая строка. Пример — витрина UI-кита, раздел оверлеев
  header?: ReactNode;
  // Тач-ветка каркаса Г (primitives.md «Селект»): меню открывается шторкой MobileSheet
  // в половину экрана, а не карточкой-попапом. position-пропы (anchor/align/top/…)
  // при этом игнорируются. Не задан — Menu решает сам через useIsMobile (тот же порог,
  // что у Select): явный проп главнее.
  isMobile?: boolean;
  children: ReactNode;
}) {
  // Проверка на truthy, как в Modal: header={cond && <X/>} при ложном cond даёт false
  const hasHeader = Boolean(header);
  // Мобильная ветка по образцу Select: хук зовётся безусловно (правило hooks),
  // явный проп главнее — без пропа берётся детект экрана (тот же хук/порог,
  // lib/breakpoints).
  const detected = useIsMobile();
  const ctxMode = useContext(MenuModeContext);
  const mobile = isMobile ?? ctxMode ?? detected;
  const opener = useRef<Element | null>(typeof document !== 'undefined' ? document.activeElement : null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    // На мобиле меню открывается шторкой MobileSheet — слой layerStack снимает Esc сам,
    // а поднятый счётчик попапов здесь вреден: getPopupDepth() > 0 гас бы Esc-обработчик
    // шторки. Десктопное меню остаётся попапом (Modal ждёт его первым).
    if (mobile) return;
    const release = incPopupDepth();
    const handler = (e: KeyboardEvent) => {
      handleMenuEscape(e, () => onCloseRef.current(), () => {
        const el = opener.current;
        if (el instanceof HTMLElement && el.isConnected && el !== document.body) el.focus();
      });
    };
    document.addEventListener('keydown', handler);
    return () => { document.removeEventListener('keydown', handler); release(); };
  }, [mobile]);

  // Тач-ветка: шторка MobileSheet в половину экрана (primitives.md «Селект»: список
  // строками 48, шторка на 10+ пунктах). Закрываясь, возвращает фокус на триггер —
  // как десктопное меню (handleMenuEscape).
  if (mobile) {
    return (
      <MobileSheet
        defaultHeight="half"
        onClose={() => {
          onCloseRef.current();
          const el = opener.current;
          if (el instanceof HTMLElement && el.isConnected && el !== document.body) el.focus();
        }}
        headerSlot={hasHeader ? <div className="cc-menu-header" style={{ padding: '8px 16px' }}>{header}</div> : undefined}
        ariaLabel="Меню"
      >
        <MenuMobileContext.Provider value>{children}</MenuMobileContext.Provider>
      </MobileSheet>
    );
  }

  let pos: CSSProperties;
  if (anchor && anchorSide) {
    // Сбоку от якоря: по горизонтали — от его кромки. По вертикали карточка растёт
    // ВВЕРХ от низа якоря (кнопки у нижнего края рельсы), а если сверху не хватает
    // места — вниз от его верха, прижимаясь к нижней кромке окна.
    const room = anchor.bottom >= maxHeight + 8;
    pos = {
      position: 'fixed',
      ...(anchorSide === 'left' ? { left: anchor.right + gap } : { right: window.innerWidth - anchor.left + gap }),
      ...(room
        ? { bottom: window.innerHeight - anchor.bottom }
        : { top: Math.max(8, Math.min(anchor.top, window.innerHeight - maxHeight - 8)) }),
    };
  } else if (anchor) {
    const roomUp = anchor.top > maxHeight;
    const openUp = roomUp && (preferUp || anchor.bottom + gap + maxHeight > window.innerHeight);
    const left = clampPopupLeft(anchorAlign === 'start' ? anchor.left : anchor.right - minWidth, minWidth, window.innerWidth, boundary);
    pos = {
      position: 'fixed', left,
      // Потолок ширины считаем ОТ ЛЕВОГО КРАЯ карточки: позиция выбрана по minWidth, а
      // растёт карточка по содержимому — длинный пункт уводил её правый край за окно
      maxWidth: popupMaxWidth(left, maxWidth, window.innerWidth, boundary),
      ...(openUp ? { bottom: window.innerHeight - anchor.top + gap } : { top: anchor.bottom + gap }),
    };
  } else {
    pos = { position: 'absolute', ...(bottom != null ? { bottom } : { top }), [align]: 0 };
  }
  if (fullWidth && !anchorSide) {
    const edge = anchor ? 8 : 0;
    pos = { ...pos, left: edge, right: edge, minWidth: 0, maxWidth: 'none' };
  }
  // Слой: обычное меню живёт внутри своего родителя и обходится Z.dropdown, а меню
  // в anchor-режиме уходит ПОРТАЛОМ в body — то есть наружу контекста наложения того,
  // из чего его открыли. Открытое из модалки, на слое dropdown оно оказывалось ПОД ней
  // (модалка — Z.modal): попап был кликабелен, но не виден
  const layer = anchor ? Z.modal + 1 : Z.dropdown;
  const card = (
    <>
      <div
        style={{ position: 'fixed', inset: 0, zIndex: layer, pointerEvents: inertBackdrop ? 'none' : undefined }}
        onClick={onClose}
      />
      <div style={{
        zIndex: layer + 1,
        background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
        boxShadow: SHADOW.dropdown, padding: 5, minWidth, display: 'flex', flexDirection: 'column',
        // Общий потолок ширины: карточка растёт по содержимому, и длинная строка внутри
        // (путь к папке, заголовок документа) уводила её за кромку окна. Пункты
        // обрезаются многоточием сами — им нужен только предел. В anchor-режиме pos
        // ниже перебивает его точным расчётом от левого края карточки
        maxWidth: `min(${maxWidth}px, calc(100vw - 16px))`,
        ...pos,
        // В боковом режиме карточка встаёт от кромки окна и расти ей некуда: высоту
        // ограничиваем, а прокрутку содержимое организует само (так у него остаётся
        // возможность держать прилипший футер вне скролла). В обычном anchor-режиме
        // maxHeight участвует только в расчёте openUp выше — без явного ограничения
        // здесь высокое содержимое (длинный список этапов плана) вылезало за экран,
        // а не обрезалось/скроллилось.
        ...(anchorSide ? { maxHeight, overflow: 'hidden' } : anchor ? { maxHeight, overflow: innerScroll || hasHeader ? 'hidden' : 'auto' } : null),
      }}>
        {!hasHeader ? children : (
          <>
            <div className="cc-menu-header" style={{ flexShrink: 0 }}>{header}</div>
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>{children}</div>
          </>
        )}
      </div>
    </>
  );
  // Обычный режим остаётся на месте: он позиционируется absolute относительно
  // своего родителя, и портал оторвал бы его от точки отсчёта
  return anchor ? createPortal(card, document.body) : card;
}

// Разделитель между смысловыми группами пунктов меню.
export function MenuSep() {
  return <div style={{ height: 1, background: C.borderLight, margin: '4px 6px' }} />;
}

// Кнопка-спутник строки меню: своя иконка и своё действие рядом с основным кликом.
export interface MenuItemAction { icon: ReactNode; title: string; onClick: () => void; disabled?: boolean }

// Единый пункт выпадающего меню.
export function MenuItem({ icon, iconSize = 15, iconTile, label, hint, hintWrap, onClick, danger, disabled, ariaDisabled, selected, wrapper, action, actions, isMobile: isMobileProp }: {
  icon?: ReactNode;
  // Габарит слота иконки: миниатюре картинки в меню выбора («Что править?») 15 px мало
  iconSize?: number;
  // Иконка на плитке C.bgInset размером iconSize (как .ic в макетах меню выбора):
  // у строк с миниатюрой и без неё колонка подписей одна
  iconTile?: boolean;
  label: ReactNode;
  // Вторая строка под подписью — мета пункта (длительность · кто · когда), C.textMuted.
  // Без неё мета в одной строке с именем первой уходит под многоточие на узком экране
  hint?: ReactNode;
  // Вторая строка переносится, а не режется многоточием: в ней смысл (причина,
  // отметка), а на таче подсказки title нет
  hintWrap?: boolean;
  onClick?: (e: MouseEvent) => void;
  danger?: boolean;
  disabled?: boolean;
  // Видимый, но недоступный пункт (макет М1: «Переименовать» и «Удалить» у
  // встроенной специальности): aria-disabled рядом с нативным disabled — пункт
  // остаётся объяснением «почему нельзя», а не пропадает из меню
  ariaDisabled?: boolean;
  // Атрибуты обёртки пункта: ручка перетаскивания (draggable + обработчики drag'а)
  // у строк, которые можно вытащить из меню. Как у RailIconButton — дырявить API
  // самой кнопки ради этого не стоит.
  wrapper?: HTMLAttributes<HTMLElement>;
  // Второе действие строки — кнопка-иконка справа (у своего пункта меню есть и
  // основной клик, и побочная команда). Отдельной кнопкой, а не иконкой ВНУТРИ
  // пункта: <button> в <button> вложить нельзя, поэтому строка становится
  // flex-обёрткой, а подсветка наведения переезжает на неё.
  action?: MenuItemAction;
  // Несколько кнопок-спутников в одной строке (у панели в ящике рельсы их две:
  // вернуть кнопку на рельсу и перенести её на другую сторону). Заданы обе — action
  // идёт первой: одиночный проп остаётся у десятков строк меню, переписывать их
  // ради второй кнопки в одном месте незачем.
  actions?: readonly MenuItemAction[];
  // Тач-раскладка: кнопка-спутник растёт до 40px. Меню карточки чата открывается
  // long-press'ом, строка там 44 высотой, и 24-пиксельная цель вплотную к
  // «Удалить» ловилась пальцем мимо (чек-лист гайда: тач-цель не меньше 40)
  isMobile?: boolean;
  // Выбранная опция (селекты): фон C.accentLight и подпись C.textHeading 600 —
  // состояние «текущее значение» меню выбора усилия (макет tier-effort-cell-v1)
  selected?: boolean;
}) {
  // Явный true сохраняется; явный false внутри мобильной шторки не отменяет её: строки там тач-размера всегда
  const inMobileMenu = useContext(MenuMobileContext);
  const isMobile = Boolean(isMobileProp) || inMobileMenu;
  const [hover, setHover] = useState(false);
  const acts: readonly MenuItemAction[] = [...(action ? [action] : []), ...(actions ?? [])];
  const hasAction = acts.length > 0;
  // Выключен пункт или нет — вид один (C.textMuted, без наведения), но
  // ariaDisabled дополнительно маркирует пункт атрибутом aria-disabled
  const off = disabled || !!ariaDisabled;
  const color = off ? C.textMuted : (danger ? C.danger : (selected ? C.textHeading : C.textPrimary));
  const hovered = hover && !off;
  const style: CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left',
    // При действии-спутнике фон рисует обёртка: иначе подсветка обрывалась бы
    // ровно перед кнопкой справа
    background: hovered && !hasAction ? C.bgSelected : (!hasAction && selected ? C.accentLight : 'none'),
    border: 'none', borderRadius: R.md,
    padding: '9px 10px', cursor: off ? 'default' : 'pointer', color, fontSize: 13.5, fontFamily: FONT.sans,
    ...(selected && !off ? { fontWeight: 600 } : null),
    ...(isMobile ? { minHeight: MENU_ITEM_MOBILE_MIN_HEIGHT } : null),
    ...(hasAction ? { flex: 1, minWidth: 0, paddingRight: 4 } : null),
  };
  const item = (
    <button
      onClick={onClick}
      disabled={off}
      aria-disabled={ariaDisabled ? 'true' : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={style}
    >
      {icon && (
        <span style={{
          display: 'inline-flex', alignItems: 'center', width: iconSize, height: iconSize, flexShrink: 0, color: 'inherit',
          ...(iconTile ? { justifyContent: 'center', borderRadius: R.md, background: C.bgInset, color: disabled ? 'inherit' : C.textSecondary, overflow: 'hidden' } : null),
        }}>
          {icon}
        </span>
      )}
      {/* Подпись в одну строку с многоточием: пункты бывают длинные (путь к папке,
          заголовок документа), а карточка ограничена по ширине — без обрезки они
          расползались бы на две строки и ломали ритм списка */}
      {hint == null ? (
        <span style={{
          flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {label}
        </span>
      ) : (
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
          <span style={{
            ...(hintWrap ? { overflowWrap: 'anywhere' } : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
            fontSize: FS.xs, color: off ? 'inherit' : C.textMuted,
          }}>
            {hint}
          </span>
        </span>
      )}
    </button>
  );
  const row = hasAction ? (
    <span
      role="none"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', width: '100%', minWidth: 0,
        borderRadius: R.md, paddingRight: 4,
        background: hovered ? C.bgSelected : 'none',
      }}
    >
      {item}
      {acts.map((a, i) => (
        <IconButton key={i} size={isMobile ? 'lg' : 'xs'} title={a.title} disabled={a.disabled} onClick={e => { e.stopPropagation(); if (!a.disabled) a.onClick(); }}>
          {a.icon}
        </IconButton>
      ))}
    </span>
  ) : item;
  // Обёртка только когда её просят: лишний span в разметке меню ни к чему
  return wrapper ? <span {...wrapper} style={{ display: 'flex', ...wrapper.style }}>{row}</span> : row;
}
