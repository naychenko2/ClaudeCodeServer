import { useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { C, R, FONT, FS, SP, TB } from '../lib/design';
import { collapsedBranchHint, collapsedSignal, formatGroupCount, type ChatTreeRowData, type CollapsedSignal } from '../lib/chatTree';
import type { Session } from '../types';
import { useChatDrag } from './useChatDrag';
import { ROW_GAP, ROW_R } from './ChatCard';

// === Строка дерева чатов: отступ + connector-линии + chevron вокруг ChatCard ===
// Линии и контрол рисуются здесь, а НЕ в карточке: у ChatCard overflow:hidden,
// он обрезал бы вертикали. Сама карточка передаётся как children без изменений.
// Геометрия — docs/design/mockups/chat-list-tree-spec.md: одна формула оси spineX на всех
// уровнях, глубина отступа клампится на 6.
//
// Строка одновременно источник и цель перетаскивания (ручная группировка —
// ChatGroupingDnd). Вне DnD-провайдера useChatDrag отдаёт нейтральное состояние,
// поэтому строка рендерится и без него.

const STEP = 14;
const MAX_DEPTH = 6;
// Зазор между карточками — marginBottom у ChatCard: по нему обрезается рамка
// подсветки drop-цели, иначе она вылезает на соседнюю строку. Берём саму
// константу карточки, а не копию числа
const CARD_GAP = ROW_GAP;
// Отдельной колонки слева у строки больше нет: карточка корня стоит вплотную к краю
// списка, как в плоском виде. Ось связи проходит ПО карточке, в SPINE_INSET от её
// левого края — там же, в шве, сидит контрол ветки. Инсет меньше внутреннего отступа
// карточки (12/16), поэтому ось и контрол ложатся на её поле, а не на текст.
const SPINE_INSET = 8;
const SPINE_INSET_MOBILE = 10;
// Контрол ветки (треугольник / счётчик свёрнутого) — круг такого диаметра с центром
// на оси. Карточка освобождает под него место слева: CONTROL_INSET у развёрнутой
// ветки, у свёрнутой больше — там пилюля с числом, и она шире.
const CONTROL = 16;
const CONTROL_MOBILE = 20;
const CONTROL_INSET = 8;
const CONTROL_INSET_COLLAPSED = 14;

// === Геометрия режима кармана (primitives.md, «Левый карман») ===
// В кармане строка — не карточка с линиями связей, а плоский переход: корень 56
// (TB.heightMobile), ветка 48 с отступом 48 (SP.xxxl) на уровень глубины, а
// раскрытие — ОТДЕЛЬНАЯ цель 40 (TB.iconHitMobile) справа от строки, а не контрол
// 20 в шве слева, как у бокового дерева.
const POCKET_ROW_H = TB.heightMobile;
const POCKET_BRANCH_H = 48;
const POCKET_INDENT = SP.xxxl;
const POCKET_TOGGLE = TB.iconHitMobile;

// Цвет пилюли свёрнутой ветки по её главному сигналу. «Ждёт ответа» — медовый, как
// визуал waiting у карточки, и потому не путается с accent «работает». Ошибка — сплошная
// заливка: бледный dangerBg с текстом dangerText на маленькой пилюле не отличался от
// оранжевого «работает». Текст поверх сплошного danger — onAccent, как у кнопки danger
// (bgWhite в тёмной теме сам тёмный)
const SIGNAL_STYLE: Record<CollapsedSignal, { bg: string; fg: string }> = {
  error:   { bg: C.danger,      fg: C.onAccent },
  waiting: { bg: C.warningBg,   fg: C.warningText },
  running: { bg: C.accentLight, fg: C.accent },
  unread:  { bg: C.infoBg,      fg: C.info },
  none:    { bg: C.bgSelected,  fg: C.textMuted },
};

/**
 * Насколько сдвинуть содержимое карточки вправо, чтобы контрол ветки не лёг на
 * название (проп leadingInset у ChatCard). Строка без детей контрола не несёт.
 */
export function treeLeadingInset(row: ChatTreeRowData): number {
  if (!row.hasChildren) return 0;
  return row.collapsed ? CONTROL_INSET_COLLAPSED : CONTROL_INSET;
}

interface Props {
  row: ChatTreeRowData;
  isMobile: boolean;
  // collapsedNow — что ветка показывает сейчас (свёрнутость бывает и по умолчанию)
  onToggleCollapse: (id: string, collapsedNow: boolean) => void;
  // Режим левого кармана (primitives.md, «Левый карман»): плоские строки без линий
  // связей и перетаскивания, раскрытие — цель 40 справа (см. POCKET_*).
  pocket?: boolean;
  children: React.ReactNode;
}

export function ChatTreeRow({ row, isMobile, onToggleCollapse, pocket, children }: Props) {
  const [chevronHover, setChevronHover] = useState(false);

  const { draggingId, isValidTarget } = useChatDrag();
  const chatId = row.chat.id;
  // attributes от dnd-kit намеренно не применяем: они вешают на обёртку role="button"
  // и второй таб-стоп поверх кнопок карточки. Клавиатурный сенсор не подключён.
  const { setNodeRef: setDragRef, listeners, transform, isDragging } = useDraggable({ id: chatId });
  // Потомок перетаскиваемого чата целью быть не может — вложение замкнуло бы кольцо
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: chatId,
    disabled: draggingId !== null && !isValidTarget(chatId),
  });
  const setRefs = (node: HTMLElement | null) => { setDragRef(node); setDropRef(node); };
  // В кармане DnD не применяется (см. ветку pocket ниже) — там обычный domRef,
  // без связи с дроп-зоной dnd-kit
  const pocketRef = useRef<HTMLDivElement>(null);
  // Наведение на самого себя означает «вынести из группы» — рамкой «вложить сюда» не мигаем
  const highlight = isOver && !isDragging;

  const inset = isMobile ? SPINE_INSET_MOBILE : SPINE_INSET;
  const control = isMobile ? CONTROL_MOBILE : CONTROL;
  const elbowY = isMobile ? 23 : 20;
  // Левый край карточки уровня d — он же отступ строки: у корня ноль
  const offset = (d: number) => Math.min(d, MAX_DEPTH) * STEP;
  const spineX = (d: number) => offset(d) + inset;

  const { depth, isLast, hasChildren, collapsed, groupCount } = row;
  // Ключевой чат при свёрнутой ветке родителя (исключение, решение владельца 12.12):
  // строка рисуется, остальные дети скрыты — шеврон ветки на оси родителя разворачивает
  // ветку целиком. const — для сужения типа в замыкании onClick.
  const pinnedParentId = row.pinnedParentId;
  const signal = collapsedSignal(row);
  const collapsedHint = collapsedBranchHint(row);
  const lineColor = (accent: boolean) => (accent ? C.accent : C.divider);

  // Режим кармана: без вертикалей, elbow и DnD — строка и отдельная цель раскрытия
  // 40 справа. Хуки dnd-kit выше вызваны безусловно (вне провайдера нейтральны),
  // но в кармане ни listeners, ни подсветки дропа не применяется.
  if (pocket) {
    return (
      <div
        ref={pocketRef}
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          height: depth === 0 ? POCKET_ROW_H : POCKET_BRANCH_H,
          paddingLeft: depth === 0 ? 0 : depth * POCKET_INDENT,
        }}
      >
        {children}
        {hasChildren && (
          <button
            type="button"
            data-testid="pocket-branch-toggle"
            onClick={e => { e.stopPropagation(); onToggleCollapse(row.chat.id, collapsed); }}
            // Раскрытие — не переход в чат: нажатие гасим до сенсоров, как в боковом дереве
            onMouseDown={e => e.stopPropagation()}
            onTouchStart={e => e.stopPropagation()}
            title={collapsed ? 'Показать ветки' : 'Свернуть ветки'}
            aria-label={collapsed ? 'Показать ветки' : 'Свернуть ветки'}
            aria-expanded={!collapsed}
            style={{
              position: 'absolute', right: 0, top: '50%', transform: 'translateY(-50%)',
              width: POCKET_TOGGLE, height: POCKET_TOGGLE,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              border: 'none', background: 'transparent', cursor: 'pointer',
              color: C.textMuted, zIndex: 2, padding: 0,
            }}
          >
            {collapsed
              ? <ChevronRight size={14} strokeWidth={2.2} />
              : <ChevronDown size={14} strokeWidth={2.2} />}
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      ref={setRefs}
      {...listeners}
      style={{
        position: 'relative',
        // flex-колонка, чтобы marginBottom карточки не схлопывался наружу —
        // иначе вертикали рвались бы в зазорах между строками
        display: 'flex',
        flexDirection: 'column',
        paddingLeft: offset(depth),
        // Карточка едет за курсором сама, без DragOverlay: строка уже позиционирована
        // относительно списка, дублировать её в портале незачем
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        opacity: isDragging ? 0.5 : 1,
        zIndex: isDragging ? 1 : undefined,
        // Палец на строке = long-press-перетаскивание (TouchSensor), но вертикальный
        // скролл списка должен оставаться за браузером
        touchAction: 'pan-y',
      }}
    >
      {/* Подсветка цели: рамка ровно по карточке, а не по всей строке со ступенькой.
          Радиус и нижний отступ повторяют ChatCard (радиус на мобиле шире, зазор
          между карточками — её marginBottom), иначе виден двойной контур. */}
      {highlight && (
        <div aria-hidden style={{
          position: 'absolute', left: offset(depth), right: 0, top: 0, bottom: CARD_GAP,
          border: `2px solid ${C.accent}`, borderRadius: ROW_R,
          pointerEvents: 'none', zIndex: 3,
        }} />
      )}

      {/* Сквозные вертикали предковых уровней (у предка есть следующие сиблинги) */}
      {row.ancestors.map((a, lvl) => a.show && (
        <div key={lvl} aria-hidden style={{
          position: 'absolute', left: spineX(lvl), top: 0, bottom: 0,
          width: 1, background: lineColor(a.accent),
        }} />
      ))}

      {/* Вертикаль-связь к родителю; у последнего ребёнка — только до elbow */}
      {depth >= 1 && (
        <div aria-hidden style={{
          position: 'absolute', left: spineX(depth - 1), top: 0,
          ...(isLast ? { height: elbowY } : { bottom: 0 }),
          width: 1, background: lineColor(row.segAccent),
        }} />
      )}

      {/* Горизонталь-ввод в левый край карточки по центру её первой строки */}
      {depth >= 1 && (
        <div aria-hidden style={{
          position: 'absolute', left: spineX(depth - 1), top: elbowY,
          width: offset(depth) - spineX(depth - 1), height: 1,
          background: lineColor(row.elbowAccent),
        }} />
      )}

      {/* Вертикаль под своим контролом ветки — вниз к развёрнутым детям. Идёт по
          карточке, но рисуется ДО неё: непрозрачная карточка её закрывает, и линия
          выходит наружу уже в зазоре под собой, у строк потомков. */}
      {hasChildren && !collapsed && (
        <div aria-hidden style={{
          position: 'absolute', left: spineX(depth), top: elbowY + 7, bottom: 0,
          width: 1, background: lineColor(row.stubAccent),
        }} />
      )}

      {/* Шеврон свёрнутой ветки у строки-ключевого чата (исключение из свёртки,
          решение владельца 12.12): стоит НА ОСИ РОДИТЕЛЯ — под его контролом, —
          поэтому видно, что строка часть свёрнутой ветки и остальные её дети скрыты.
          Клик разворачивает ветку целиком (то же состояние, что у пилюли родителя);
          при hasChildren у самой строки свой контрол стоит правее (spineX(depth)) —
          не конфликтует. В кармане (pocket) keyChatIds тоже передаётся (8283d92f):
          строка-исключение монтируется и там, но без шеврона — рядом виден
          собственный контрол раскрытия родителя (pocket-branch-toggle). */}
      {pinnedParentId && (
        <button
          type="button"
          onClick={e => { e.stopPropagation(); onToggleCollapse(pinnedParentId, true); }}
          onMouseDown={e => e.stopPropagation()}
          onTouchStart={e => e.stopPropagation()}
          onMouseEnter={() => setChevronHover(true)}
          onMouseLeave={() => setChevronHover(false)}
          title="Ветка свёрнута — развернуть: остальные чаты скрыты"
          aria-label="Развернуть ветку: остальные чаты скрыты"
          style={{
            position: 'absolute',
            // Та же вертикаль, что у контроля родителя: центр высоты карточки
            // строки (CARD_GAP — её marginBottom, см. контрол ниже)
            top: `calc(50% - ${CARD_GAP / 2}px)`,
            transform: 'translateY(-50%)',
            left: spineX(depth - 1) - control / 2,
            minWidth: control, height: control, padding: 0,
            boxSizing: 'border-box', zIndex: 2,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            border: 'none', borderRadius: R.max, cursor: 'pointer',
            background: 'none',
            color: chevronHover ? C.textSecondary : C.textMuted,
          }}
        >
          <ChevronRight size={12} strokeWidth={2.2} />
        </button>
      )}

      {children}

      {/* Контрол ветки — в шве на левом крае карточки, по центру её первой строки.
          Отдельной колонки под него нет: карточка сама освобождает место отступом
          leadingInset (CONTROL_INSET), поэтому контрол лежит на её поле, а не на
          названии. Кромка состояния под ним видна выше и ниже — она во всю высоту.
          Развёрнутая ветка — треугольник, свёрнутая — счётчик спрятанных чатов:
          два состояния одного места, поэтому отдельного бейджа-числа больше нет.
          Что творится внутри, несёт цвет (самый важный сигнал — collapsedSignal),
          а не второе число: пилюля растёт вправо, и «99+/99+» накрыла бы заголовок.
          Все цифры остаются в подсказке. */}
      {hasChildren && (
        <button
          onClick={e => { e.stopPropagation(); onToggleCollapse(row.chat.id, collapsed); }}
          // Сворачивание — не перетаскивание: гасим нажатие до сенсоров dnd-kit,
          // иначе тяга за контрол уносила бы всю ветку
          onMouseDown={e => e.stopPropagation()}
          onTouchStart={e => e.stopPropagation()}
          onMouseEnter={() => setChevronHover(true)}
          onMouseLeave={() => setChevronHover(false)}
          title={collapsed ? collapsedHint : 'Свернуть вложенные чаты'}
          aria-label={collapsed ? collapsedHint : 'Свернуть вложенные чаты'}
          style={{
            position: 'absolute',
            // Вертикаль — по центру ВЫСОТЫ карточки, а не первой строки: контрол
            // единственный на ветке и должен стоять ровно. Строка — flex-колонка из
            // одной карточки, её высота = карточка + marginBottom(CARD_GAP); поэтому
            // 50% высоты строки сдвинуты на CARD_GAP/2 ниже центра карточки — убираем.
            top: `calc(50% - ${CARD_GAP / 2}px)`,
            transform: 'translateY(-50%)',
            // Горизонталь — единая для обоих состояний: треугольник развёрнутой и
            // пилюля свёрнутой стоят на одной X, контрол не прыгает при тоггле.
            // Сдвинуты чуть правее оси (в центр пустой зоны между кромкой состояния
            // и текстом). Контент карточки не двигается: место резервирует leadingInset.
            left: spineX(depth) - control / 2 + (isMobile ? 6 : 5),
            minWidth: control, height: control, padding: collapsed ? '0 3px' : 0,
            boxSizing: 'border-box', zIndex: 2,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            border: 'none', borderRadius: R.max, cursor: 'pointer',
            // Подложка только у свёрнутой: у неё внутри число, и без неё оно
            // читалось бы как часть карточки. Развёрнутая — голый треугольник
            background: collapsed ? SIGNAL_STYLE[signal].bg : 'none',
            color: collapsed && signal !== 'none'
              ? SIGNAL_STYLE[signal].fg
              : row.onActivePath ? C.accent : chevronHover ? C.textSecondary : C.textMuted,
            // Цифры — sans с табличными цифрами: в mono на этом кегле «10» читалось как «18»
            fontFamily: FONT.sans, fontVariantNumeric: 'tabular-nums',
            fontSize: FS.xs, fontWeight: 600, lineHeight: 1,
            whiteSpace: 'nowrap',
          }}
        >
          {collapsed ? formatGroupCount(groupCount) : (
            <ChevronRight
              size={12} strokeWidth={2.2}
              style={{ transform: 'rotate(90deg)', transition: 'transform 0.15s' }}
            />
          )}
        </button>
      )}
    </div>
  );
}

// === Рекурсивный рендер дерева с анимацией collapse/expand ===
//
// buildChatTreeRows отдаёт строки плоским DFS-массивом (удобно для метрик и
// секционирования по корням). Для анимации высоты при сворачивании ветки этого
// мало: нужен DOM-контейнер, оборачивающий ТОЛЬКО детей узла, — его и схлопываем.
// Поэтому плоский массив на стороне рендера собирается обратно в дерево (по depth),
// а дети узла рисуются под grid-контейнером 0fr↔1fr: свёрнут — 0fr (высота 0,
// overflow:hidden обрезает строки), развёрнут — 1fr.
// С D1 (окно монтажа) дети свёрнутой ветки НЕ монтируются: скрытых карточек нет в
// DOM (в большом проекте они и были основной его частью). Контейнер при этом
// остаётся: его grid-строка хранит начальное значение 0fr, и при раскрытии высота
// анимируется плавно (дети монтируются тем же коммитом, но трек растёт с 0).
// При сворачивании содержимое уходит сразу, а пустой трек доезжает до 0 плавно.
// Поддержка grid-rows transition — все современные браузеры; где её нет, ветка
// просто скачет без анимации (функционально ок).

export interface ChatTreeNode {
  row: ChatTreeRowData;
  children: ChatTreeNode[];
}

/** Плоский DFS-массив строк → дерево по depth (инвариант: строки идут DFS-порядком). */
export function nestTreeRows(rows: ChatTreeRowData[]): ChatTreeNode[] {
  const roots: ChatTreeNode[] = [];
  const stack: ChatTreeNode[] = [];
  for (const row of rows) {
    // Выходим из веток, чья глубина не меньше текущей: братья (та же depth) и
    // возврат к меньшей глубины — всё корректно для DFS-порядка от emit()
    while (stack.length && stack[stack.length - 1].row.depth >= row.depth) stack.pop();
    const node: ChatTreeNode = { row, children: [] };
    (stack.length ? stack[stack.length - 1].children : roots).push(node);
    stack.push(node);
  }
  return roots;
}

const EXPAND_MS = 200;

interface BranchProps {
  node: ChatTreeNode;
  isMobile: boolean;
  onToggleCollapse: (id: string, collapsedNow: boolean) => void;
  // Третий аргумент — метка роли чата в фиче для строки-исключения (pinnedParentId):
  // «ключевой» из design-чипа карточки. Потребители с двумя параметрами её игнорируют.
  renderCard: (chat: Session, leadingInset: number, featureRole?: string) => React.ReactNode;
  // Режим кармана — прокидывается в каждую строку дерева (см. ChatTreeRow.pocket)
  pocket?: boolean;
}

/**
 * Ветка дерева: строка + (если есть дети) схлопывающийся контейнер с дочерними
 * ветками. Общий для ChatList и SessionList — отличается только renderCard.
 *
 * Ключевой чат свёрнутой ветки (pinnedParentId, решение владельца 12.12) монтируется
 * ВНЕ схлопывающегося контейнера: контейнер grid 0fr с overflow:hidden обрезал бы его.
 * При раскрытии контейнер монтирует всех детей как обычно — дубля нет, вне контейнера
 * при раскрытии ничего не рисуется.
 *
 * Глубина (дефект 8283d92f): закреплённый предок может быть сам спрятан другой
 * свёрнутой веткой — тогда ключевой чат не монтируется вообще. Такой потомок
 * поднимается как исключение к ЭТОМУ видимому свёрнутому узлу (hoisted), с
 * подменой pinnedParentId на его id — шеврон исключения разворачивает ту ветку,
 * которая чат и прячет.
 */
export function ChatTreeBranch({ node, isMobile, onToggleCollapse, renderCard, pocket }: BranchProps) {
  const { row, children } = node;
  const collapsed = row.collapsed;
  const pinnedChildren = collapsed ? children.filter(c => c.row.pinnedParentId) : [];
  // Ключевые чаты глубже прямых детей (внутренний рекурсивный сбор): закреплённый
  // предок прячется в скрытом поддереве, а исключения прямого ребёнка не трогаем —
  // свои исключения они рисуют внутри своей ветки.
  const hoistedChildren: ChatTreeNode[] = [];
  if (collapsed) {
    const collect = (n: ChatTreeNode) => {
      if (n.row.pinnedParentId) { hoistedChildren.push(n); return; }
      n.children.forEach(collect);
    };
    for (const c of children) if (!c.row.pinnedParentId) collect(c);
  }
  return (
    <>
      <ChatTreeRow row={row} isMobile={isMobile} onToggleCollapse={onToggleCollapse} pocket={pocket}>
        {renderCard(row.chat, treeLeadingInset(row), row.pinnedParentId ? 'ключевой' : undefined)}
      </ChatTreeRow>
      {children.length > 0 && (
        <div
          style={{
            display: 'grid',
            gridTemplateRows: collapsed ? '0fr' : '1fr',
            opacity: collapsed ? 0 : 1,
            // При сворачивании контент бледнеет чуть быстрее обрезки (не видно, как
            // строки «втягиваются»); при разворачивании — проявляется погодя, когда
            // высота уже набирается. Симметрично по ощущению.
            transition: collapsed
              ? `grid-template-rows ${EXPAND_MS}ms ease, opacity ${EXPAND_MS - 70}ms ease`
              : `grid-template-rows ${EXPAND_MS}ms ease, opacity ${EXPAND_MS}ms ease 60ms`,
          }}
        >
          {/* Внутренний слой держит overflow:hidden — grid-контейнер схлопывается
              по высоте, а этот слой обрезает торчащие строки/линии детей. */}
          <div style={{ minHeight: 0, overflow: 'hidden' }}>
            {/* Свёрнутая ветка детей не монтирует (D1): их нет в DOM. Исключение —
                ключевой чат: он рисуется ниже, вне контейнера (pinnedChildren) */}
            {!collapsed && children.map(c => (
              <ChatTreeBranch
                key={c.row.chat.id}
                node={c}
                isMobile={isMobile}
                onToggleCollapse={onToggleCollapse}
                renderCard={renderCard}
                pocket={pocket}
              />
            ))}
          </div>
        </div>
      )}
      {/* Исключения из свёртки: ключевые чаты свёрнутой ветки — видны всегда,
          на любой глубине. Поднятые потомки (hoisted) рисуются с шевроном,
          разворачивающим ЭТУ ветку: закреплённый предок спрятан внутри неё */}
      {[
        ...pinnedChildren,
        ...hoistedChildren.map(c => ({ ...c, row: { ...c.row, pinnedParentId: row.chat.id } })),
      ].map(c => (
        <ChatTreeBranch
          key={c.row.chat.id}
          node={c}
          isMobile={isMobile}
          onToggleCollapse={onToggleCollapse}
          renderCard={renderCard}
          pocket={pocket}
        />
      ))}
    </>
  );
}
