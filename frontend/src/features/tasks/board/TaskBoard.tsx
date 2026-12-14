// Вид «Доска» (Kanban): произвольные колонки (кастомные проекта или дефолтные 3),
// drag & drop (смена колонки/категории + ручной порядок), дорожки (swimlanes),
// фильтры (общий стор boardControls), быстрое добавление и WIP-лимиты. Данные — из
// стора задач (реальные, без виртуальных повторов). Тулбар: инлайн (хаб/мобайл) или
// в сайдбаре (десктоп-проект, тогда inlineToolbar=false — тулбар рендерит WorkspacePage).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, DragOverlay, MouseSensor, TouchSensor, useSensor, useSensors,
  closestCorners, type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { ChevronRight, SlidersHorizontal, WifiOff } from 'lucide-react';
import type { BoardColumn as BoardColumnType, Project, Task, TaskAssignee, TaskPriority, UpdateTaskDto } from '../../../types';
import { C, FONT, R, SHADOW } from '../../../lib/design';
import {
  boardCardSort, boardLanes, columnColor, computeOrder, createTask, isOpenDefect, reloadTasks,
  taskColumnKey, updateTask, upsertTaskLocal, type BoardGroupBy,
} from '../../../lib/tasks';
import { api } from '../../../lib/api';
import { showToast } from '../../../lib/toast';
import { reportBoardScope, useBoardControls, setGroupBy } from '../../../lib/boardControls';
import { DRAG_MOUSE_ACTIVATION, DRAG_TOUCH_ACTIVATION } from '../../../lib/dnd';
import { OfflineError } from '../../../lib/offline';
import { useWindowWidth, TABLET_MAX } from '../../../lib/breakpoints';
import { useMe } from '../../../lib/defaultPersona';
import { EmptyState } from '../../../components/EmptyState';
import { ICON_STROKE } from '../../../components/ui/icons';
import { SkeletonRows } from '../../../pages/workspace/sheetScreenKit';
import { TaskCard } from '../TaskCard';
import { useProjectPeople } from '../TaskUserBadge';
import { BoardIcon } from '../bits';
import {
  isOwnerProjectView, isSharedProjectView, matchTaskAssignee, memberOptionName,
  type AssigneePersonOption,
} from '../TasksListFilter';
import { canWriteTasks } from '../../projects/members/participantGate';
import { BoardCell, ColumnHeader } from './BoardColumn';
import { BoardToolbar, useDefectsOnly } from './BoardToolbar';

// Геометрия доски: гэп между колонками и зазор справа под бегунок 6px (см. скролл-контейнер
// ниже). Колонка живёт в диапазоне [COL_MIN, COL_MAX] — конкретная ширина считается от
// фактической ширины контейнера, см. colMin.
// Опции сенсоров — константы модуля: новый объект на каждый рендер пересоздаёт активаторы
// dnd-kit, меняет его внутренний контекст и перерисовывает все карточки (memo не спасает)
const MOUSE_SENSOR_OPTIONS = { activationConstraint: DRAG_MOUSE_ACTIVATION };
const TOUCH_SENSOR_OPTIONS = { activationConstraint: DRAG_TOUCH_ACTIVATION };

const BOARD_GAP = 14;
const BOARD_PAD_RIGHT = 12;
const COL_MIN = 200;
const COL_MAX = 280;

interface Props {
  tasks: Task[];                              // реальные задачи (уже отфильтрованы по группе проектов)
  columns: BoardColumnType[];                 // колонки доски (проектные кастомные или дефолтные 3)
  projectsById: Map<string, Project>;
  onOpenTask: (task: Task) => void;
  isMobile: boolean;
  // Проект для быстрого добавления карточки (null = личная задача). Хаб — null, проект — его id.
  quickAddProjectId?: string | null;
  // 'project' — доска внутри проекта: пишем columnId, убираем группировку «по проекту»
  scope?: 'hub' | 'project';
  inlineToolbar?: boolean;                    // рендерить тулбар над сеткой (иначе он в сайдбаре)
  onEditColumns?: () => void;                 // открыть редактор колонок (проектная доска)
  // Состояние загрузки стора задач — передаёт вызывающий (хаб: CalendarPage, панель:
  // TasksPanel). По данным задач доска не может проверить, что она пуста: пока стор
  // не ответил, показывать загрузку, а при отказе — ошибку с «Повторить» (как список
  // хаба, TasksHubList). Иначе сбой загрузки неотличим от пустой доски: «Доска пуста»
  // при провале запроса и пустая офлайн-копия стора (пустота не доказана —
  // tasksLoaded()===false).
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
}

// id задач, найденных сервером по запросу (с задержкой, чтобы не слать запрос на каждую
// букву). null — запроса нет, ответ ещё не пришёл или не вышел (офлайн): тогда работает
// только локальный поиск по названию, превью и меткам.
function useServerSearchIds(query: string): Set<string> | null {
  const [found, setFound] = useState<{ q: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    const q = query.trim();
    if (!q) { setFound(null); return; }
    let alive = true;
    const timer = setTimeout(() => {
      api.tasks.search(q)
        .then(list => { if (alive) setFound({ q, ids: new Set(list.map(t => t.id)) }); })
        .catch(() => { /* офлайн/сбой — остаётся локальный поиск */ });
    }, 300);
    return () => { alive = false; clearTimeout(timer); };
  }, [query]);
  return found && found.q === query.trim() ? found.ids : null;
}

export function TaskBoard({
  tasks, columns, projectsById, onOpenTask, isMobile,
  quickAddProjectId = null, scope = 'hub', inlineToolbar = true, onEditColumns,
  loading = false, error = false, onRetry,
}: Props) {
  const { groupBy, search, priorities, assignee, assigneeUserId, wip } = useBoardControls();
  const defectsOnly = useDefectsOnly();
  const [activeId, setActiveId] = useState<string | null>(null);

  // В проекте группировка «по проекту» бессмысленна — сбрасываем на «без дорожек»
  const isProjectBoard = scope !== 'hub';
  const groupOptions: BoardGroupBy[] = isProjectBoard
    ? ['none', 'priority', 'assignee', 'due']
    : ['none', 'priority', 'assignee', 'project', 'due'];
  useEffect(() => { if (isProjectBoard && groupBy === 'project') setGroupBy('none'); }, [isProjectBoard, groupBy]);

  // Общий проект (S2b-F5): «Участники» в фильтре и дорожки по assigneeUserId — только
  // на проектной доске общего проекта. Доработка вердикта 136d1069 (п.1): стор общий
  // для всех досок, поэтому сообщаем стору контекст ЭТОЙ доски: вне общего проекта
  // (хаб, личный проект) и при смене проекта — даже между двумя общими — 'member'
  // сбрасывается в самом сторе (reportBoardScope), а не только при выходе в хаб.
  const boardProject = isProjectBoard && quickAddProjectId ? projectsById.get(quickAddProjectId) : undefined;
  const shared = boardProject ? isSharedProjectView(boardProject) : false;
  // Право править задачи (F2-Q3, разрез CONSULT-TASK-RIGHTS): в общем проекте читатель
  // только смотрит — быстрое добавление в ячейках скрыто, карточки не активируются для
  // броска (запрет на уровне dnd-активаторов, а не отказа после отпускания). Владелец,
  // редактор, личный проект (myRole нет) и хаб (проекта нет) — как раньше.
  const canWrite = canWriteTasks(boardProject);
  useEffect(() => {
    reportBoardScope(isProjectBoard ? (quickAddProjectId ?? null) : null, shared);
  }, [isProjectBoard, quickAddProjectId, shared]);
  const me = useMe();
  const { view } = useProjectPeople(quickAddProjectId ?? undefined, shared);
  const people = useMemo<AssigneePersonOption[]>(
    () => view ? view.members.map(m => ({ userId: m.userId, name: memberOptionName(m) })) : [],
    [view],
  );
  // Контекст «Я» для фильтра/дорожек: в личном проекте и хабе — его нет, поведение прежнее
  const matchCtx = useMemo(
    () => boardProject
      ? { currentUserId: me.userId, isOwner: isOwnerProjectView(boardProject, me.userId) }
      : undefined,
    [boardProject, me.userId],
  );
  // Имена дорожек «по исполнителю»: владелец первым, затем участники; ушедший/неизвестный
  // в именах не числится — попадёт в «Без исполнителя»
  const assigneePeople = useMemo(() => {
    if (!shared || !view) return undefined;
    const names = new Map<string, string>();
    if (view.owner) names.set(view.owner.userId, memberOptionName(view.owner));
    view.members.forEach(m => names.set(m.userId, memberOptionName(m)));
    return { names, ownerUserId: view.owner?.userId ?? boardProject?.ownerId ?? null };
  }, [shared, view, boardProject]);

  const sensors = useSensors(
    useSensor(MouseSensor, MOUSE_SENSOR_OPTIONS),
    useSensor(TouchSensor, TOUCH_SENSOR_OPTIONS),
  );

  // Стабильный onOpen для BoardCard: вызывающие (WorkspacePage, CalendarPage) передают
  // новую стрелку на каждый рендер, и без обёртки memo карточек не срабатывал бы никогда.
  // Актуальный onOpenTask читаем из ref, который обновляется в layout-эффекте.
  const onOpenRef = useRef(onOpenTask);
  useLayoutEffect(() => { onOpenRef.current = onOpenTask; });
  const handleOpen = useCallback((t: Task) => onOpenRef.current(t), []);

  const projectNameOf = (t: Task) => (t.projectId ? projectsById.get(t.projectId)?.name : undefined);
  // Имя устройства локального проекта — для плашки «ждёт устройство» на карточке
  const deviceNameOf = (t: Task) => (t.projectId ? projectsById.get(t.projectId)?.device?.name : undefined);
  const columnById = useMemo(() => new Map(columns.map(c => [c.id, c])), [columns]);

  // Совпадения по полному описанию — с сервера (в облегчённом списке описания нет)
  const descMatches = useServerSearchIds(search);

  // Фильтрация (клиентская, по стору)
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter(t => {
      if (t.virtual) return false;
      if (priorities.length && !priorities.includes(t.priority)) return false;
      if (!matchTaskAssignee(t, assignee, assigneeUserId, matchCtx)) return false;
      // «Только дефекты» показывает открытые карточки-дефекты: kind=defect и status≠done.
      // Закрытые дефекты сюда не попадают — для них есть фильтр по колонке.
      if (defectsOnly && !isOpenDefect(t)) return false;
      if (q) {
        // Облегчённая задача несёт только превью описания; глубже превью находит сервер
        const desc = t.listItem ? (t.descriptionPreview ?? '') : t.description;
        const hay = `${t.title} ${desc} ${t.labels.join(' ')}`.toLowerCase();
        if (!hay.includes(q) && !descMatches?.has(t.id)) return false;
      }
      return true;
    });
  }, [tasks, search, priorities, assignee, assigneeUserId, matchCtx, defectsOnly, descMatches]);

  const lanes = useMemo(
    () => boardLanes(filtered, groupBy, projectsById, assigneePeople),
    [filtered, groupBy, projectsById, assigneePeople],
  );

  // Структуры доски: ячейка(lane::column)→карточки, карточка→ячейка, тоталы по колонкам
  const { cellCards, cellByCard, columnTotals, taskById } = useMemo(() => {
    const cellCards = new Map<string, Task[]>();
    const cellByCard = new Map<string, { laneKey: string; columnId: string }>();
    const taskById = new Map<string, Task>();
    const columnTotals: Record<string, number> = {};
    columns.forEach(c => { columnTotals[c.id] = 0; });
    filtered.forEach(t => { taskById.set(t.id, t); columnTotals[taskColumnKey(t, columns)]++; });
    lanes.forEach(lane => {
      const byCol = new Map<string, Task[]>();
      lane.tasks.forEach(t => {
        const key = taskColumnKey(t, columns);
        (byCol.get(key) ?? byCol.set(key, []).get(key)!).push(t);
      });
      columns.forEach(col => {
        const cards = (byCol.get(col.id) ?? []).sort(boardCardSort);
        cellCards.set(`${lane.key}::${col.id}`, cards);
        cards.forEach(c => cellByCard.set(c.id, { laneKey: lane.key, columnId: col.id }));
      });
    });
    return { cellCards, cellByCard, columnTotals, taskById };
  }, [lanes, filtered, columns]);

  const onDragStart = (e: DragStartEvent) => setActiveId(e.active.id as string);

  const onDragEnd = (e: DragEndEvent) => {
    setActiveId(null);
    const { active, over } = e;
    if (!over || over.id === active.id) return;
    const activeTask = taskById.get(active.id as string);
    if (!activeTask) return;

    // Целевая ячейка: over — droppable ячейки (lane::columnId) или карточка
    const overId = over.id as string;
    let destLaneKey: string, destColId: string, overCardId: string | undefined;
    if (overId.includes('::')) {
      const [lk, cid] = overId.split('::');
      destLaneKey = lk; destColId = cid; overCardId = undefined;
    } else {
      const cell = cellByCard.get(overId);
      if (!cell) return;
      destLaneKey = cell.laneKey; destColId = cell.columnId; overCardId = overId;
    }
    const destCol = columnById.get(destColId);
    if (!destCol) return;

    applyBoardDrop({
      activeTask, destCol, destColId,
      sourceLaneKey: cellByCard.get(active.id as string)?.laneKey,
      destLaneKey,
      destCards: (cellCards.get(`${destLaneKey}::${destColId}`) ?? []).filter(c => c.id !== active.id),
      overCardId,
      groupBy, assigneePeople, isProjectBoard,
    });
  };

  const grouped = groupBy !== 'none';
  const minEmptyHeight = grouped ? 76 : 260;
  const activeTask = activeId ? taskById.get(activeId) : null;

  // === Мобильная доска: ОДНА колонка за раз (решение Андрея, screens-hub.md «board») ===
  // Колонки — чипы со счётчиком в ряд с прокруткой, а не горизонтальная доска (на 360
  // она не помещается и спорит с жестом «назад»). Перетаскивания нет — перенос через
  // «Переместить в…» в карточке задачи (Х4). Выбранная колонка живёт в состоянии
  // экрана по ключу проекта (хаб — 'hub'): смена проекта не тащит колонку прошлого.
  const boardKey = quickAddProjectId ?? 'hub';
  const [mobileColSel, setMobileColSel] = useState<{ key: string; colId: string } | null>(null);
  const mobileColId = useMemo(() => {
    const saved = mobileColSel?.key === boardKey ? mobileColSel.colId : null;
    if (saved && columns.some(c => c.id === saved)) return saved;
    return columns[0]?.id ?? null;
  }, [mobileColSel, boardKey, columns]);
  const selectMobileCol = useCallback((colId: string) => setMobileColSel({ key: boardKey, colId }), [boardKey]);

  // QA Fold 8 (round 2, F1): ширину колонок считаем от ФАКТИЧЕСКОЙ ширины доски, а не от
  // брейкпоинта окна. На 832 боковая панель воркспейса отъедает ~53–250px, контейнер
  // получает 726 вместо 832, и «3 × 240 + гэпы = 748» уже не влезали — третья колонка
  // обрезалась. Теперь колонка = (ширина − гэпы) / N, зажатая в [COL_MIN, COL_MAX]:
  // на 1440 это по-прежнему 280, на 832 — ~228, на телефоне упирается в 200 и работает
  // горизонтальный скролл с edge-fade.
  const windowWidth = useWindowWidth();
  const isCompact = windowWidth <= TABLET_MAX;
  const [boardWidth, setBoardWidth] = useState(0);
  const colMin = useMemo(() => {
    // До первого замера — прежнее поведение по брейкпоинту (один кадр, без прыжка)
    if (boardWidth <= 0 || columns.length === 0) return isCompact ? 240 : COL_MAX;
    const avail = boardWidth - BOARD_PAD_RIGHT - (columns.length - 1) * BOARD_GAP;
    if (avail <= 0) return COL_MIN;
    return Math.max(COL_MIN, Math.min(Math.floor(avail / columns.length), COL_MAX));
  }, [boardWidth, columns.length, isCompact]);
  // Доска — фиксированная N-колонная сетка под карточки заранее известной ширины;
  // `repeat(N, ${colMin}px)` (без `1fr`) держит колонку ровно `colMin` и на 832, и на
  // 1440 — иначе `1fr` на широком окне расползает колонку до 366px и ломает
  // исходное обещание «280px на 1440». Зазоры между колонками визуально растут.
  // Ровно N колонок и N−1 гэпов: лишний гэп в минимальной ширине давал скролл на 14px
  // даже когда колонки идеально помещались
  const gridTemplateColumns = columns.length > 0
    ? `repeat(${columns.length}, ${colMin}px)`
    : 'none';
  const gridMinWidth = columns.length > 0
    ? columns.length * colMin + (columns.length - 1) * BOARD_GAP
    : colMin;

  // Edge-fade: при горизонтальном переполнении доски показываем тонкий градиент +
  // круглую «→» у правого края, пока не доскроллили до конца. Левый — симметрично.
  // Сам градиент лежит на скролл-контейнере (position:relative), стрелка — в нём
  // абсолютно. ResizeObserver ловит ресайз окна и панелей (появление/уход скролла)
  // и заодно снимает ширину контейнера для расчёта colMin выше.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      setFadeLeft(el.scrollLeft > 1);
      setFadeRight(el.scrollLeft < max - 1);
      setBoardWidth(el.clientWidth);
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', update); ro.disconnect(); };
    // error/loading/isMobile в зависимостях — не для update, а для повторной
    // регистрации: пока идёт загрузка или ошибка, скролл-контейнер не смонтирован
    // (ветки возврата ниже), и первый проход эффекта видит el===null. Когда
    // контейнер появляется (конец загрузки, восстановление после ошибки, смена
    // платформы), эти флаги меняются — эффект перезапускается и наблюдатель
    // подключается. Без них замер ширины и индикаторы не подключались бы до
    // ресайза окна или смены числа колонок (вердикт 1a5a0e5a, п.3).
  }, [columns.length, windowWidth, error, loading, isMobile]);

  // Состояния загрузки — до рендера колонок (после всех хуков): при отказе стор
  // мог не ответить вовсе, и пустые колонки / «Доска пуста» были бы ложью.
  // Вид ошибки — тот же примитив, что у списка хаба (TasksHubList): красная плитка
  // и «Повторить» (primitives.md «EmptyState»).
  if (error) {
    return (
      <div data-testid="board-error" style={{ padding: '16px 0' }}>
        <EmptyState
          compact
          isMobile={isMobile}
          error
          icon={<WifiOff size={20} strokeWidth={ICON_STROKE} />}
          title="Не удалось загрузить задачи"
          subtitle="Проверьте соединение и попробуйте ещё раз."
          onRetry={onRetry}
        />
      </div>
    );
  }
  if (loading) {
    return (
      <div data-testid="board-loading">
        <SkeletonRows count={isMobile ? 4 : 5} height={isMobile ? 56 : 72} />
      </div>
    );
  }

  // Мобильная ветка — после всех хуков: те же фильтры стора, но без DnD, тулбара
  // и дорожек. Чипы колонок идут в порядке доски (контракт задачи Х3).
  if (isMobile) {
    return (
      <MobileBoardView
        tasks={filtered}
        columns={columns}
        columnTotals={columnTotals}
        selectedColId={mobileColId}
        onSelectCol={selectMobileCol}
        onOpen={handleOpen}
        projectNameOf={projectNameOf}
        deviceNameOf={deviceNameOf}
        onEditColumns={onEditColumns}
      />
    );
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={onDragStart} onDragEnd={onDragEnd}>
      {inlineToolbar && <BoardToolbar layout="inline" groupOptions={groupOptions} onEditColumns={onEditColumns} people={people} />}

      {/* Скролл-контейнер доски. Класс `cc-hide-scrollbar` снят (QA Fold 8): на планшете
          минимум колонки 240, и три колонки влезают без скролла; при переполнении (4+
          колонок, телефон) видна тонкая полоса и edge-fade со стрелкой. Контейнер —
          `position: relative` для абсолютных fade-плашек, paddingRight 12 оставляет
          зазор под бегунок 6px у самого края. */}
      <div ref={scrollRef} className="cc-board-scroll" style={{
        position: 'relative', overflowX: 'auto', overflowY: 'hidden',
        paddingBottom: 24, paddingRight: BOARD_PAD_RIGHT,
      }}>
        <div style={{
          display: 'grid', gridTemplateColumns,
          gap: BOARD_GAP, width: '100%', minWidth: gridMinWidth, alignItems: 'start',
        }}>
          {/* Заголовки колонок */}
          {columns.map(col => (
            <ColumnHeader
              key={`h-${col.id}`}
              name={col.name}
              color={columnColor(col)}
              count={columnTotals[col.id] ?? 0}
              wip={wip[col.id]}
              over={!!wip[col.id] && (columnTotals[col.id] ?? 0) > wip[col.id]}
              columnId={col.id}
            />
          ))}

          {/* Дорожки */}
          {lanes.map(lane => (
            <div key={lane.key} style={{ display: 'contents' }}>
              {grouped && (
                <div style={{
                  gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, margin: '4px 2px 0',
                }}>
                  {lane.color && <span style={{ width: 8, height: 8, borderRadius: '50%', background: lane.color, flexShrink: 0 }} />}
                  <span style={{ fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 700, color: C.textSecondary }}>{lane.label}</span>
                  <span style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted }}>{lane.tasks.length}</span>
                  <span style={{ flex: 1, height: 1, background: C.borderLight }} />
                </div>
              )}
              {columns.map(col => (
                <BoardCell
                  key={`${lane.key}::${col.id}`}
                  cellId={`${lane.key}::${col.id}`}
                  cards={cellCards.get(`${lane.key}::${col.id}`) ?? []}
                  windowSize={col.category === 'done' ? 50 : undefined}
                  projectNameOf={projectNameOf}
                  deviceNameOf={deviceNameOf}
                  onOpen={handleOpen}
                  onQuickAdd={grouped || !canWrite ? undefined : title => void createTask(quickAddProjectId, { title, status: col.category, columnId: isProjectBoard ? col.id : undefined })}
                  canDrag={canWrite}
                  minEmptyHeight={minEmptyHeight}
                />
              ))}
            </div>
          ))}
        </div>
        {/* Edge-fade: 28px градиент + круглая «→» 22px. Показываются пока
            соответствующая кромка скрыта за пределами вьюпорта. pointerEvents:none —
            иначе градиент ловил бы клики по колонкам у края. */}
        {fadeLeft && (
          <>
            <div aria-hidden style={{
              position: 'absolute', top: 0, bottom: 24, left: 0, width: 28,
              background: `linear-gradient(to right, ${C.bgMain}, ${C.bgMain}00)`,
              pointerEvents: 'none', transition: 'opacity 0.15s',
            }} />
            <div aria-hidden style={{
              position: 'absolute', top: '50%', left: 4, width: 22, height: 22,
              borderRadius: R.full, transform: 'translateY(-50%) rotate(180deg)',
              background: C.bgWhite, border: `1px solid ${C.border}`,
              boxShadow: SHADOW.card, color: C.textSecondary,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              pointerEvents: 'none',
            }}>
              <ChevronRight size={13} strokeWidth={2.2} />
            </div>
          </>
        )}
        {fadeRight && (
          <>
            <div aria-hidden style={{
              position: 'absolute', top: 0, bottom: 24, right: 0, width: 28,
              background: `linear-gradient(to left, ${C.bgMain}, ${C.bgMain}00)`,
              pointerEvents: 'none', transition: 'opacity 0.15s',
            }} />
            <div aria-hidden style={{
              position: 'absolute', top: '50%', right: 4, width: 22, height: 22,
              borderRadius: R.full, transform: 'translateY(-50%)',
              background: C.bgWhite, border: `1px solid ${C.border}`,
              boxShadow: SHADOW.card, color: C.textSecondary,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              pointerEvents: 'none',
            }}>
              <ChevronRight size={13} strokeWidth={2.2} />
            </div>
          </>
        )}
      </div>

      <DragOverlay dropAnimation={null}>
        {activeTask ? (
          <div style={{ cursor: 'grabbing', width: 300 }}>
            <TaskCard task={activeTask} projectName={projectNameOf(activeTask)} deviceName={deviceNameOf(activeTask)} onClick={() => {}} />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

// Обработка броска (M2-W2T boardDone): порядок в целевой ячейке → dto → оптимистичная
// запись → отправка с откатом по отказу. Вынесено из onDragEnd наружу и экспортировано
// для тестов: переход в категорию «Готово» ОБЯЗАН нести status — серверный гейт
// свидетельств приёмки (AcceptanceRules.EnsureClosable, TaskManager.cs:2371-2373)
// срабатывает на смену status, и бросок в done-колонку без status обходил бы проверку.
export interface BoardDropArgs {
  activeTask: Task;
  destCol: BoardColumnType;
  destColId: string;
  sourceLaneKey: string | undefined;
  destLaneKey: string;
  // Полный список карточек целевой ячейки БЕЗ перемещаемой — для расчёта order
  destCards: Task[];
  overCardId: string | undefined;
  groupBy: BoardGroupBy;
  assigneePeople: { names: Map<string, string>; ownerUserId: string | null } | undefined;
  isProjectBoard: boolean;
}

export function applyBoardDrop(a: BoardDropArgs): void {
  const { activeTask, destCol, destColId, sourceLaneKey, destLaneKey,
    destCards, overCardId, groupBy, assigneePeople, isProjectBoard } = a;
  // Индекс считается по ПОЛНОМУ списку ячейки, а не по видимому окну SortableContext
  // (колонка «Готово» показывает первые 50). Бросок на видимую карточку встаёт точно
  // перед ней. Бросок на саму ячейку (пустое место) — в конец полного списка: в окне
  // «Готово» такая карточка может оказаться за пределами видимых и появится после
  // «Показать ещё» — это осознанное поведение, порядок на сервере остаётся честным.
  let idx = overCardId ? destCards.findIndex(c => c.id === overCardId) : destCards.length;
  if (idx < 0) idx = destCards.length;
  const order = computeOrder(destCards[idx - 1]?.order, destCards[idx]?.order);

  const dto: UpdateTaskDto = { order };
  // Категория колонки становится статусом; проектная доска фиксирует конкретную колонку
  if (destCol.category !== activeTask.status) dto.status = destCol.category;
  if (isProjectBoard) dto.columnId = destColId;
  // Перенос между дорожками меняет поле — только priority/assignee (drag-to-change)
  if (sourceLaneKey && destLaneKey !== sourceLaneKey) {
    if (groupBy === 'priority') dto.priority = destLaneKey as TaskPriority;
    else if (groupBy === 'assignee') {
      // 'me'/'claude' (личная доска, хаб): смена исполнителя на человека/AI снимает и
      // человека-исполнителя (assigneeUserId:'' по контракту бэка, S2b-2a): иначе прежний
      // участник остаётся в записи — карточка на дорожке AI показывала бы чип человека
      // вместо значка Claude, а в общем проекте «снятие» означает владельца.
      if (destLaneKey === 'me' || destLaneKey === 'claude') {
        dto.assignee = destLaneKey as TaskAssignee;
        dto.assigneeUserId = '';
      }
      // Дорожка участника ('u:<id>', S2b-F6): бросок назначает человека (К9: 'me' + id).
      // Дорожка владельца ('u:<id владельца>', S2b-F7): бэк трактует его id как снятие
      // («Me» без id и есть владелец, TaskManager.Update), поэтому просим снятие прямо: '' —
      // тот же итог на сервере и карточка без чипа сразу, а не чип владельца до его ответа.
      // Отказ двери (не участник / читатель / личная задача) — обычный путь ошибки ниже:
      // тост с серверным текстом и reloadTasks, это откатывает оптимистичное движение.
      else if (destLaneKey.startsWith('u:')) {
        const uid = destLaneKey.slice(2);
        dto.assignee = 'me';
        dto.assigneeUserId = uid === assigneePeople?.ownerUserId ? '' : uid;
      }
      // Дорожка «Без исполнителя» ('none', S2b-F7): в общем проекте на неё падают задачи с id
      // участника, которого нет в names (ушедший/неизвестный). Смысл броска на неё — снять
      // человека ('' по контракту бэка); Assignee не трогаем: «Me без id» бэк и дорожка читают
      // как владельца. В хабе/личной доске 'none' — задачи без assignee: поля там нет, '' для
      // бэка — no-op (тот же смысл, что в 'me'/'claude'-ветке).
      else if (destLaneKey === 'none') {
        dto.assigneeUserId = '';
      }
    }
  }

  // Оптимистично двигаем карточку в сторе сразу — иначе оверлей «отлетает» назад
  const optimistic: Task = { ...activeTask, order };
  if (dto.status) optimistic.status = dto.status;
  if (isProjectBoard) optimistic.columnId = destColId;
  if (dto.priority) optimistic.priority = dto.priority;
  if (dto.assignee) optimistic.assignee = dto.assignee;
  // assigneeUserId едет и как id (назначить), и как '' (снять) — '' опустим в UI
  // (чипа участника нет, значок Claude на месте), поэтому очищаем поле карточки вместе
  if (dto.assigneeUserId !== undefined) optimistic.assigneeUserId = dto.assigneeUserId;
  upsertTaskLocal(optimistic);

  // Откат drag только на реальной ошибке. При офлайне (OfflineError / выключенный
  // флаг) не откатываем — иначе карточка отлетает назад; офлайн-путь уже сохранил её.
  // Для отказа бэка (например, дефект в Done без Verification, попадание в review без
  // Repro.steps, критерии приёмки без свидетельств) показываем тост с серверным текстом
  // и перезагружаем стор — это откатит оптимистичное перемещение и вернёт карточку на место
  void updateTask(activeTask.id, dto).catch(e => {
    if (e instanceof OfflineError) return;
    showToast('Не удалось переместить карточку',
      e instanceof Error ? e.message : 'Сервер отклонил изменение', 'error');
    void reloadTasks();
  });
}

// Мобильная доска (Х3, screens-hub.md «board» / screens-project.md «pboard»):
// чипы колонок со счётчиком — ряд с прокруткой, под ним карточки ТОЛЬКО выбранной
// колонки. Пустая колонка — компактный EmptyState, пустая доска — полный.
// data-testid="board-card" — опора тестов Х3 (счётчик карточек одной колонки).
// M2-W2T: у проектной доски (onEditColumns задан) — кнопка «Настройка колонок»
// 40×40 в конце ряда: настройка без удержания, как и перенос через шторку.
function MobileBoardView({
  tasks, columns, columnTotals, selectedColId, onSelectCol, onOpen, projectNameOf, deviceNameOf, onEditColumns,
}: {
  tasks: Task[];
  columns: BoardColumnType[];
  columnTotals: Record<string, number>;
  selectedColId: string | null;
  onSelectCol: (colId: string) => void;
  onOpen: (t: Task) => void;
  projectNameOf: (t: Task) => string | undefined;
  deviceNameOf: (t: Task) => string | undefined;
  onEditColumns?: () => void;
}) {
  const cards = useMemo(
    () => tasks.filter(t => taskColumnKey(t, columns) === selectedColId).sort(boardCardSort),
    [tasks, columns, selectedColId],
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0 }}>
      {/* Чипы колонок: точка цвета колонки, имя, счётчик. aria-pressed — активный.
          M2-W2T: кнопка «Настройка колонок» закреплена справа от ленты чипов и не
          уезжает за прокрутку — тап открывает редактор колонок (без удержания) */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
      <div
        className="cc-hide-scrollbar"
        role="group"
        aria-label="Колонки доски"
        style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 2, flex: 1, minWidth: 0 }}
      >
        {columns.map(col => {
          const active = col.id === selectedColId;
          return (
            <button
              key={col.id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelectCol(col.id)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0,
                minHeight: 40, padding: '8px 14px', cursor: 'pointer',
                border: `1px solid ${active ? C.accent : C.border}`,
                borderRadius: R.max,
                background: active ? C.accentLight : C.bgWhite,
                fontFamily: FONT.sans, fontSize: 12.5, fontWeight: active ? 700 : 500,
                color: C.textPrimary, whiteSpace: 'nowrap',
                transition: 'border-color 0.12s, background 0.12s',
              }}
            >
              <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', background: columnColor(col), flexShrink: 0 }} />
              {col.name}
              <b style={{ color: C.textMuted, fontWeight: 700 }}>{columnTotals[col.id] ?? 0}</b>
            </button>
          );
        })}
      </div>
      {onEditColumns && (
        <button
          type="button"
          onClick={onEditColumns}
          aria-label="Настройка колонок доски"
          title="Настройка колонок доски"
          data-testid="board-columns-settings"
          style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
            width: 40, height: 40, cursor: 'pointer',
            border: `1px solid ${C.border}`, borderRadius: R.max,
            background: C.bgWhite, color: C.textSecondary,
            transition: 'border-color 0.12s',
          }}
        >
          <SlidersHorizontal size={16} strokeWidth={2} />
        </button>
      )}
      </div>
      {tasks.length === 0 ? (
        <EmptyState
          icon={<BoardIcon size={20} />}
          title="Доска пуста"
          subtitle="Колонки на месте — появятся, как только будет первая задача."
        />
      ) : cards.length === 0 ? (
        <EmptyState
          compact
          icon={<BoardIcon size={20} />}
          title="В колонке пусто"
          subtitle="Задачи сюда переносятся через «Переместить в…» в карточке."
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {cards.map(t => (
            <div key={t.id} data-testid="board-card">
              <TaskCard task={t} projectName={projectNameOf(t)} deviceName={deviceNameOf(t)} onClick={() => onOpen(t)} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
