// Список задач проекта в левой панели воркспейса.
// Подвкладки «Список» (группировка по статусу) и «По дате» (готовые скрыты).

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ListTodo, Plus, SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Project, Task, TaskStatus } from '../../types';
import { C, FONT, R, SHADOW, TB } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { api } from '../../lib/api';
import { EmptyState } from '../../components/EmptyState';
import { Button } from '../../components/ui/Button';
import { Chip, IconSegmented, PanelHeaderSlot, useHasPanelHeader } from '../../components/ui';
import {
  STATUS_DOT, STATUS_LABEL, boardCardSort, columnColor, daysFromToday, ensureTasksLoaded,
  resolveColumns, taskColumnKey, tasksLoaded, useTasks,
} from '../../lib/tasks';
import type { BoardGroupBy } from '../../lib/tasks';
import { useMe } from '../../lib/defaultPersona';
import { TaskCard } from './TaskCard';
import { NewTaskDialog } from './NewTaskDialog';
import { TaskBoard } from './board/TaskBoard';
import { BoardToolbar } from './board/BoardToolbar';
import { BoardIcon, ByDateIcon, ListIcon, PillViewSwitcher } from './bits';
import { useProjectPeople } from './TaskUserBadge';
import { canWriteTasks, TASK_WRITE_DENIED } from '../projects/members/participantGate';
import {
  TasksListFilterButton, applyTaskFilters, isOwnerProjectView, isSharedProjectView,
  memberOptionName, EMPTY_TASK_FILTERS, type AssigneePersonOption, type TaskListFilters,
} from './TasksListFilter';

// Группировки доски внутри проекта (без «по проекту»)
const PROJECT_GROUP_OPTIONS: BoardGroupBy[] = ['none', 'priority', 'assignee', 'due'];

interface Props {
  project: Project;
  selectedTaskId: string | null;
  // autoEdit — открыть карточку сразу в редактировании (свежесозданная задача)
  onSelect: (task: Task, autoEdit?: boolean) => void;
  isMobile?: boolean;
  // Режим доски: доска рендерится в основной области воркспейса (за флагом task-board)
  boardMode?: boolean;
  onBoardMode?: (on: boolean) => void;
  onEditColumns?: () => void;   // открыть редактор колонок (десктоп-тулбар в сайдбаре)
  // Управляемая группировка списка (когда вид задач влияет на центральную область —
  // воркспейс). Без пропа — панель держит состояние сама (мобила).
  groupTab?: GroupTab;
  onGroupTab?: (t: GroupTab) => void;
  // Фильтры списка (Статус/Исполнитель/Приоритет/Срок). Поднимаются в WorkspacePage,
  // чтобы переживать пересборку панели при смене раскладки. Без пропа — панель
  // держит состояние сама.
  filters?: TaskListFilters;
  onFilters?: (f: TaskListFilters) => void;
}

type GroupTab = 'status' | 'date';
type PanelTab = GroupTab | 'board';

interface Group { key: string; label: string; dot?: string; category?: string; tasks: Task[] }

// Чипы фильтра мобильного списка (Х3, screens-project.md «ptasks»): «Все» — без
// фильтра, «Мои» — исполнитель «я», «Ждут вас» — мои незавершённые. В модели задач
// статуса «ждёт вас» нет (это конвейер фич/чатов), ближайшее честное отображение —
// задачи на мне вне «Готово». Чип активен, когда фильтры совпадают с пресетом.
const MOBILE_FILTER_CHIPS: { key: string; label: string; filters: TaskListFilters }[] = [
  { key: 'all', label: 'Все', filters: EMPTY_TASK_FILTERS },
  { key: 'me', label: 'Мои', filters: { ...EMPTY_TASK_FILTERS, assignee: 'me' } },
  { key: 'wait', label: 'Ждут вас', filters: { ...EMPTY_TASK_FILTERS, assignee: 'me', status: ['todo', 'inProgress'] } },
];

// Строка задачи 56 (каркас Г, screens-project.md «ptasks»): точка статуса, название
// и слово-метка состояния. Вся строка — одна цель; состояние — словом, не только цветом.
const TaskMobileRow = memo(function TaskMobileRow({ task, selected, onSelect }: {
  task: Task;
  selected: boolean;
  onSelect: (task: Task) => void;
}) {
  const onClick = useCallback(() => onSelect(task), [onSelect, task]);
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, width: '100%', minHeight: 56,
        padding: '8px 12px', boxSizing: 'border-box', textAlign: 'left', cursor: 'pointer',
        background: selected ? C.accentLight : C.bgWhite,
        border: `1px solid ${selected ? C.accent : C.borderLight}`,
        borderRadius: R.lg,
        transition: 'border-color 0.12s, background 0.12s',
      }}
    >
      <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[task.status], flexShrink: 0 }} />
      <span style={{
        flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: 13.5, fontWeight: 600,
        color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {task.title}
      </span>
      <span style={{ fontFamily: FONT.sans, fontSize: 11.5, fontWeight: 600, color: C.textSecondary, flexShrink: 0 }}>
        {STATUS_LABEL[task.status]}
      </span>
    </button>
  );
});

// Окно группы «Готово»: завершённых в проекте тысячи, рисуем порциями
export const DONE_PAGE_SIZE = 50;

// Строка списка: стабильный onClick (через id/ссылку задачи) + memo — при task_changed
// перерисовывается только строка изменившейся задачи, остальные отсекает memo
const TaskRow = memo(function TaskRow({ task, selected, compact, onSelect }: {
  task: Task;
  selected: boolean;
  compact: boolean;
  onSelect: (task: Task) => void;
}) {
  const onClick = useCallback(() => onSelect(task), [onSelect, task]);
  return <TaskCard task={task} selected={selected} onClick={onClick} compact={compact} />;
});

const STATUS_GROUP_ORDER: TaskStatus[] = ['inProgress', 'todo', 'done'];

function groupByStatus(tasks: Task[]): Group[] {
  return STATUS_GROUP_ORDER
    .map(s => {
      let groupTasks = tasks.filter(t => t.status === s);
      // «Готово» — недавно завершённые сверху: обратный хронологический порядок
      // по completedAt (фолбэк updatedAt/createdAt для старых задач без completedAt)
      if (s === 'done') {
        groupTasks = [...groupTasks].sort((a, b) => {
          const at = a.completedAt ?? a.updatedAt ?? a.createdAt;
          const bt = b.completedAt ?? b.updatedAt ?? b.createdAt;
          return at < bt ? 1 : at > bt ? -1 : 0;
        });
      }
      return { key: s, label: STATUS_LABEL[s], dot: STATUS_DOT[s], tasks: groupTasks };
    })
    .filter(g => g.tasks.length > 0);
}

function dateGroupKey(t: Task): string {
  if (!t.dueDate) return 'none';
  const diff = daysFromToday(t.dueDate);
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  if (diff < 7) return 'week';
  return 'later';
}

const DATE_GROUPS: { key: string; label: string; dot?: string }[] = [
  { key: 'overdue', label: 'Просрочено', dot: C.danger },
  { key: 'today',   label: 'Сегодня',    dot: C.accent },
  { key: 'week',    label: 'Эта неделя', dot: C.warning },
  { key: 'later',   label: 'Позже',      dot: C.textMuted },
  { key: 'none',    label: 'Без срока',  dot: C.textMuted },
];

// «По дате»: готовые задачи скрыты (как в макете)
function groupByDate(tasks: Task[]): Group[] {
  const active = tasks.filter(t => t.status !== 'done');
  return DATE_GROUPS
    .map(g => ({ ...g, tasks: active.filter(t => dateGroupKey(t) === g.key) }))
    .filter(g => g.tasks.length > 0);
}

export function TasksPanel({ project, selectedTaskId, onSelect, isMobile, boardMode, onBoardMode, onEditColumns, groupTab: groupTabProp, onGroupTab, filters: filtersProp, onFilters: onFiltersProp }: Props) {
  const allTasks = useTasks();
  const [loading, setLoading] = useState(true);
  // Детская доска (дефект a6ba38a0, Б20d): задачи живого проекта-предмета живут локальным состоянием
  // панели — глобальный стор держит взрослый список GET /api/tasks, а ребёнку он закрыт (403), и
  // страница его ребёнку не загружает (WorkspacePage.tsx:893). null — ещё не загружено, [] — пусто.
  const [childTasks, setChildTasks] = useState<Task[] | null>(null);
  // Отказ детской ручки: пустая доска без сигнала хуже понятной ошибки; счётчик — «Повторить»
  const [childError, setChildError] = useState(false);
  const [childReload, setChildReload] = useState(0);
  // Отказ взрослой ветки (ensureTasksLoaded): раньше промис обёрнутым .finally
  // проглатывался, и первый отказ без сохранённых задач неотличим от пустого проекта
  const [loadError, setLoadError] = useState(false);
  const [adultReload, setAdultReload] = useState(0);
  // Группировка списка: управляемая сверху (cc-panels) или локальная (старый сайдбар)
  const [localGroupTab, setLocalGroupTab] = useState<GroupTab>('status');
  const groupTab = groupTabProp ?? localGroupTab;
  const setGroupTab = onGroupTab ?? setLocalGroupTab;
  const [showCreate, setShowCreate] = useState(false);
  // Фильтры списка: управляемые сверху (WorkspacePage) или локальные
  const [localFilters, setLocalFilters] = useState<TaskListFilters>(EMPTY_TASK_FILTERS);
  const filters = filtersProp ?? localFilters;
  const onFilters = onFiltersProp ?? setLocalFilters;

  // Общий проект (S2b-F5): список участников для «Участников» в фильтре и на тулбаре
  // доски; контекст взгляда для «Я» (assigneeUserId = я, старый Me — только у владельца).
  const me = useMe();
  const shared = isSharedProjectView(project);
  // Право править задачи (F2-Q3, разрез CONSULT-TASK-RIGHTS): в общем проекте читатель
  // только смотрит — входы создания (и в шапке, и на мобиле) скрыты вовсе, как в панели
  // чатов (SessionList.hideNew). Владелец, редактор и личный проект (myRole нет) — как раньше.
  const canCreate = canWriteTasks(project);
  const { view } = useProjectPeople(project.id, shared);
  const people = useMemo<AssigneePersonOption[]>(
    () => view ? view.members.map(m => ({ userId: m.userId, name: memberOptionName(m) })) : [],
    [view],
  );
  const filterCtx = useMemo(
    () => ({ currentUserId: me.userId, isOwner: isOwnerProjectView(project, me.userId) }),
    [me.userId, project],
  );

  // Панель в карточке с шапкой — контролы уезжают туда (компактный ряд иконок);
  // без шапки (мобила) остаётся полноразмерная строка действий в теле панели.
  const inHeader = useHasPanelHeader();

  // === Мобильная раскладка (Х3, screens-project.md «ptasks»/«pboard») ===
  // Сегменты «Список · Доска» меняют вид НА МЕСТЕ: доска живёт внутри панели,
  // стек таба не растёт (родительский boardMode не дёргается — иначе воркспейс
  // уводил бы мобильную сессию в отдельный экран ProjectBoardArea).
  const mobileLayout = !!isMobile && !inHeader;
  const [localSeg, setLocalSeg] = useState<'status' | 'board'>('status');
  const mobileSeg: 'status' | 'board' = boardMode ? 'board' : localSeg;
  const onMobileSeg = (v: 'status' | 'board') => {
    if (v === 'board') { setLocalSeg('board'); return; }
    setLocalSeg('status');
    // Выход из родительской доски (диплинк #/project/…/board): вид — списку
    if (boardMode) onBoardMode?.(false);
  };

  // Значение переключателя: доска или одна из группировок списка
  const panelTab: PanelTab = boardMode ? 'board' : groupTab;
  const onPanelTab = (v: PanelTab) => {
    if (v === 'board') { onBoardMode?.(true); return; }
    onBoardMode?.(false);
    setGroupTab(v);
  };
  const tabOptions = (base: { value: PanelTab; label: string; icon: ReactNode }[]) => base;

  useEffect(() => {
    let alive = true;
    if (me.isChild) {
      // Ребёнок: только разрешённая детская ручка GET /api/projects/{id}/tasks ([ChildAllowed],
      // TasksController.cs:65-93); взрослая GET /api/tasks ребёнку закрыта гейтом И1 → 403
      // (дефект a6ba38a0). Ответ — обёртка { tasks, viewers }: панель берёт только tasks,
      // «Эту доску видят» — не её строка (несёт детская шапка урока, ChildLessonHeader).
      setChildError(false);
      api.tasks.listByProjectForChild(project.id)
        .then(r => { if (alive) setChildTasks(r.tasks); })
        .catch(() => { if (alive) { setChildTasks([]); setChildError(true); } });
      return () => { alive = false; };
    }
    ensureTasksLoaded()
      .then(() => { if (alive) { setLoading(false); setLoadError(false); } })
      .catch(() => { if (alive) { setLoading(false); setLoadError(true); } });
    return () => { alive = false; };
  }, [me.isChild, project.id, childReload, adultReload]);

  // «Повторить» после отказа: детская ветка перечитывает свою ручку (childTasks=null —
  // снова загрузка), взрослая — стор заново (после падения ensureTasksLoaded
  // идемпотентна: _loaded=false, промис новый)
  const retryLoad = useCallback(() => {
    if (me.isChild) { setChildTasks(null); setChildReload(n => n + 1); }
    else { setLoading(true); setLoadError(false); setAdultReload(n => n + 1); }
  }, [me.isChild]);

  // Детский список — из локального состояния панели, взрослый — из общего стора; проекция по
  // проекту и группировка после этого — общие для обеих веток
  const tasks = useMemo(
    () => (me.isChild ? childTasks ?? [] : allTasks).filter(t => t.projectId === project.id),
    [me.isChild, childTasks, allTasks, project.id],
  );
  // «Загрузка…» у ребёнка живёт по своему запросу: взрослый флаг loading в детской ветке не ставится
  const isLoading = me.isChild ? childTasks === null : loading;
  // Отказ загрузки панели: детская ветка — childError, взрослая — loadError или
  // «недоказанная пустота». Офлайн-гидрация стора без сети завершается разрешением
  // промиса, но стор из сети не загружен (tasksLoaded()===false): пустая локальная
  // копия не доказывает, что у проекта нет задач — это отказ, а не «Задач пока нет».
  // Пустота считается по срезу панели (tasks — срез ЭТОГО проекта), а не по всему
  // кэшу: офлайн в сторе задачи другого проекта — срез панели всё равно не доказан
  // (вердикт 1a5a0e5a, п.1). Задачи среза из кэша не прячем: срез непустой —
  // панель показывает его, даже пока tasksLoaded()===false.
  const unprovenEmpty = !isLoading && tasks.length === 0 && !tasksLoaded();
  const panelError = me.isChild ? childError : (loadError || unprovenEmpty);
  // Фильтры применяются ДО группировки (работают в обеих — «Список» и «По дате»).
  // В режиме доски не применяются: там свой BoardToolbar.
  const filteredTasks = useMemo(
    () => boardMode ? tasks : applyTaskFilters(tasks, filters, filterCtx),
    [tasks, filters, boardMode, filterCtx],
  );

  // Мобильный список: группы по колонкам доски (контракт Х3: «группы — по колонкам
  // доски»). Колонки — из проекта (tasks_board_columns), без них — дефолтные 3.
  const mobileColumns = useMemo(() => resolveColumns(project.boardColumns), [project.boardColumns]);
  const mobileProjectsById = useMemo(() => new Map([[project.id, project]]), [project]);
  const columnGroups = useMemo<Group[]>(
    () => mobileColumns
      .map(col => ({
        key: col.id, label: col.name, dot: columnColor(col), category: col.category,
        tasks: filteredTasks.filter(t => taskColumnKey(t, mobileColumns) === col.id).sort(boardCardSort),
      }))
      .filter(g => g.tasks.length > 0),
    [filteredTasks, mobileColumns],
  );
  // Активный чип: фильтры списка совпадают с пресетом чипа
  const activeChipKey = MOBILE_FILTER_CHIPS.find(
    p => JSON.stringify(p.filters) === JSON.stringify(filters),
  )?.key ?? null;

  const groups = useMemo(
    () => groupTab === 'status' ? groupByStatus(filteredTasks) : groupByDate(filteredTasks),
    [groupTab, filteredTasks],
  );

  // Окно группы «Готово» — только на отрисовку; фильтры и счётчики считаются по всем задачам
  const [doneLimit, setDoneLimit] = useState(DONE_PAGE_SIZE);
  // Смена фильтров/проекта начинает список заново: окно «Готово» сбрасывается к первой
  // странице (сброс состояния при смене входа — прямо в рендере, без эффекта)
  const [doneWindowKey, setDoneWindowKey] = useState({ filters, projectId: project.id });
  if (doneWindowKey.filters !== filters || doneWindowKey.projectId !== project.id) {
    setDoneWindowKey({ filters, projectId: project.id });
    setDoneLimit(DONE_PAGE_SIZE);
  }

  // Стабильный обработчик выбора: актуальный onSelect читаем из ref, чтобы смена
  // функции у родителя не ломала memo строк
  const onSelectRef = useRef(onSelect);
  useLayoutEffect(() => { onSelectRef.current = onSelect; });
  const handleSelect = useCallback((t: Task) => onSelectRef.current(t), []);

  // Тело списка — общие состояния (загрузка, детская ошибка, пусто, фильтр без
  // результата, группы) для мобильной и десктопной веток. Мобила — строки 56,
  // сгруппированные по колонкам доски; десктоп — карточки по статусу/дате.
  const isDoneGroup = (g: Group) => mobileLayout
    ? g.category === 'done'
    : g.key === 'done' && groupTab === 'status';
  const listBody = isLoading ? (
    <div style={{ padding: 24, textAlign: 'center', color: C.textMuted, fontFamily: FONT.sans, fontSize: 13 }}>
      Загрузка…
    </div>
  ) : panelError ? (
    // Ручка загрузки отказала (у ребёнка — своя ручка, у взрослого — стор):
    // не молчаливая пустая доска, а понятная ошибка с повтором
    <EmptyState
      compact
      icon={<SearchX size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
      title="Не удалось загрузить задачи"
      subtitle="Проверьте соединение и попробуйте ещё раз."
      action={<Button variant="secondary" size="sm" onClick={retryLoad}>Повторить</Button>}
    />
  ) : tasks.length === 0 ? (
    // Задач в проекте нет вовсе — тот же примитив пустого состояния, что у
    // остальных панелей (чаты, документы). Кнопки создания тут нет — «Новая
    // задача» живёт в шапке панели (на мобиле — FAB 48), дублировать её в empty
    // незачем. Читателю (canCreate=false) вместо подсказки «поставьте» — та же
    // строка, что в панели деталей: он задачу не поставит (F2-Q3)
    <EmptyState
      compact
      icon={<ListTodo size={20} strokeWidth={ICON_STROKE} />}
      title="Задач пока нет"
      subtitle={canCreate ? 'Поставьте первую задачу по проекту.' : TASK_WRITE_DENIED}
    />
  ) : filteredTasks.length === 0 ? (
    // Фильтры отсеяли всё — предлагаем сбросить (стандартный EmptyState)
    <EmptyState
      icon={<SearchX size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
      title="По фильтрам ничего не найдено"
      action={<Button variant="secondary" size="sm" onClick={() => onFilters(EMPTY_TASK_FILTERS)}>Сбросить фильтры</Button>}
    />
  ) : (
    <>
      {(mobileLayout ? columnGroups : groups).map(group => (
        <div key={group.key} style={{ marginBottom: 10 }}>
          {/* Заголовок группы: точка + название + счётчик */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 4px 7px' }}>
            {group.dot && <span style={{ width: 7, height: 7, borderRadius: '50%', background: group.dot, flexShrink: 0 }} />}
            <span style={{
              fontFamily: FONT.sans, fontSize: 11, fontWeight: 700, color: C.textSecondary,
              textTransform: 'uppercase', letterSpacing: '0.06em',
            }}>
              {group.label}
            </span>
            <span style={{ fontFamily: FONT.sans, fontSize: 11, color: C.textMuted }}>{group.tasks.length}</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {(isDoneGroup(group) ? group.tasks.slice(0, doneLimit) : group.tasks).map(task => (
              mobileLayout ? (
                <TaskMobileRow key={task.id} task={task} selected={task.id === selectedTaskId} onSelect={handleSelect} />
              ) : (
                <TaskRow key={task.id} task={task} selected={task.id === selectedTaskId} onSelect={handleSelect} compact={!isMobile} />
              )
            ))}
            {isDoneGroup(group) && group.tasks.length > doneLimit && (
              <Button variant="secondary" size="sm" fullWidth onClick={() => setDoneLimit(n => n + DONE_PAGE_SIZE)}>
                Показать ещё {Math.min(DONE_PAGE_SIZE, group.tasks.length - doneLimit)}
              </Button>
            )}
          </div>
        </div>
      ))}
    </>
  );

  return (
    // flex:1 + minHeight:0 — шапка (переключатель и кнопка) закреплена, скроллится только список:
    // процентная высота во вложенных flex-колонках может резолвиться в auto, и тогда ехал весь блок
    <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, height: '100%', overflow: 'hidden' }}>
      {/* Контролы в шапке карточки: [фильтр] [вид] [+ новая задача].
          Создание — последним и залитым accent: это главное действие панели,
          и в ряду нейтральных иконок оно должно читаться первым. Funnel скрыт
          в режиме «Доска» (там свой BoardToolbar). Кнопка создания живёт в
          закреплённом слоте (pinned) — она видна всегда, а нейтральные иконки
          по-прежнему проявляются по наведению на карточку. */}
      {inHeader && (
        <>
        <PanelHeaderSlot>
          {panelTab !== 'board' && (
            <TasksListFilterButton
              variant="icon"
              filters={filters}
              onFilters={onFilters}
              total={tasks.length}
              found={filteredTasks.length}
              people={people}
            />
          )}
          <IconSegmented<PanelTab>
            value={panelTab}
            options={tabOptions([
              { value: 'status', label: 'Список', icon: <ListIcon size={14} /> },
              { value: 'date', label: 'По дате', icon: <ByDateIcon size={14} /> },
              { value: 'board', label: 'Доска', icon: <BoardIcon size={14} /> },
            ])}
            onChange={onPanelTab}
          />
        </PanelHeaderSlot>
        {canCreate && (
          <PanelHeaderSlot pinned>
            <Button
              variant="primary" size="xs" title="Новая задача"
              leftIcon={<Plus size={13} strokeWidth={ICON_STROKE} />}
              onClick={() => setShowCreate(true)}
            >
              Задача
            </Button>
          </PanelHeaderSlot>
        )}
        </>
      )}

      {/* Мобила (Х3, screens-project.md «ptasks»/«pboard»): сегменты «Список ·
          Доска» + чипы фильтра. Вид меняется на месте, стек таба не растёт. */}
      {mobileLayout && (
        <>
          <div style={{ padding: '10px 14px 6px', flexShrink: 0 }}>
            <PillViewSwitcher<'status' | 'board'>
              value={mobileSeg}
              options={[
                { value: 'status', label: 'Список', icon: <ListIcon size={16} /> },
                { value: 'board', label: 'Доска', icon: <BoardIcon size={16} /> },
              ]}
              onChange={onMobileSeg}
            />
          </div>
          {mobileSeg === 'status' && (
            <div className="cc-hide-scrollbar" style={{
              display: 'flex', gap: 8, overflowX: 'auto',
              padding: '2px 14px 8px', flexShrink: 0,
            }}>
              {MOBILE_FILTER_CHIPS.map(chip => (
                <span key={chip.key} style={{ flexShrink: 0, display: 'inline-flex' }}>
                  <Chip
                    touch
                    isMobile
                    selected={activeChipKey === chip.key}
                    onClick={() => onFilters(chip.filters)}
                  >
                    {chip.label}
                  </Chip>
                </span>
              ))}
            </div>
          )}
        </>
      )}

      {/* Десктоп без шапки панели: та же тройка контролов, но полноразмерная —
          кнопка «Новая задача» на всю ширину, под ней переключатель видов пилюлей. */}
      {!inHeader && !isMobile && (
        <>
          {/* Строка действий: «Новая задача» (flex:1) + «Фильтр» (Funnel) — НАД
              переключателем видов (правка пользователя к макету А). Funnel скрыт
              в режиме доски (там свой BoardToolbar); Plus виден во всех режимах
              кроме читателя общего проекта (canCreate=false, F2-Q3) — тогда строка
              остаётся только под фильтр и не рисуется вовсе в режиме доски. */}
          {(canCreate || !boardMode) && (
            <div style={{ padding: isMobile ? '8px 12px 4px' : '8px 12px 4px', display: 'flex', gap: 7, alignItems: 'stretch', flexShrink: 0 }}>
              {canCreate && (
                <button
                  onClick={() => setShowCreate(true)}
                  style={{
                    flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                    padding: isMobile ? '9px 12px' : '8px 12px',
                    border: `1px solid ${C.border}`, borderRadius: R.lg,
                    background: C.bgWhite, color: C.accent,
                    fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                  }}
                >
                  <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  Новая задача
                </button>
              )}
              {!boardMode && (
                <TasksListFilterButton
                  variant="sidebar"
                  filters={filters}
                  onFilters={onFilters}
                  total={tasks.length}
                  found={filteredTasks.length}
                  isMobile={isMobile}
                  people={people}
                />
              )}
            </div>
          )}

          <div style={{ padding: isMobile ? '4px 14px 4px' : '0 16px 4px', flexShrink: 0 }}>
            <PillViewSwitcher<PanelTab>
              value={panelTab}
              options={tabOptions([
                { value: 'status', label: 'Список', icon: <ListIcon size={16} /> },
                { value: 'date', label: 'По дате', icon: <ByDateIcon size={16} /> },
                { value: 'board', label: 'Доска', icon: <BoardIcon size={16} /> },
              ])}
              onChange={onPanelTab}
            />
          </div>
        </>
      )}

      {/* Список (в режиме доски скрыт — доска рендерится в основной области;
          мобильная доска, Х3, живёт ВНУТРИ панели — стек таба не растёт) */}
      <div style={{ flex: 1, overflowY: 'auto', padding: isMobile ? '4px 14px 16px' : '4px 12px 16px' }}>
        {mobileLayout && mobileSeg === 'board' ? (
          <TaskBoard
            tasks={tasks}
            columns={mobileColumns}
            projectsById={mobileProjectsById}
            onOpenTask={handleSelect}
            isMobile
            quickAddProjectId={project.id}
            scope="project"
            inlineToolbar={false}
            /* M2-W2T: настройка колонок на мобиле — тап по кнопке в ленте чипов
               (проп шёл в панель от воркспейса, но на мобиле не использовался) */
            onEditColumns={onEditColumns}
            // Состояние загрузки: доска раньше обходила listBody с этими флагами
            // и при первом отказе показывала «Доска пуста»
            loading={isLoading}
            error={panelError}
            onRetry={retryLoad}
          />
        ) : boardMode ? (
          isMobile ? (
            <div style={{ padding: '28px 8px 8px', textAlign: 'center', fontFamily: FONT.sans, fontSize: 13, color: C.textMuted, lineHeight: 1.5 }}>
              Доска задач открыта.<br />Перетаскивайте карточки между колонками.
              <button
                onClick={() => onBoardMode?.(true)}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 16, padding: '9px 16px', cursor: 'pointer',
                  border: 'none', borderRadius: R.lg, background: C.accent, color: C.onAccent,
                  fontFamily: FONT.sans, fontSize: 13.5, fontWeight: 700,
                }}
              >
                Открыть доску
                <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </button>
            </div>
          ) : (
            // Десктоп: управление доской (группировка/фильтры/поиск/колонки) — в сайдбаре
            <div style={{ padding: '10px 2px' }}>
              <BoardToolbar layout="sidebar" groupOptions={PROJECT_GROUP_OPTIONS} onEditColumns={onEditColumns} people={people} />
            </div>
          )
        ) : (
          listBody
        )}
      </div>

      {/* «+ Задача» 48 над таббаром (Х3): открывает шторку «Новая задача». FAB —
          тот же приём, что в хабе (CalendarPage): левый нижний угол над таббаром.
          Читателю общего проекта (canCreate=false, F2-Q3) — скрыт. */}
      {mobileLayout && canCreate && (
        <button
          type="button"
          onClick={() => setShowCreate(true)}
          title="Новая задача"
          aria-label="Новая задача"
          style={{
            position: 'fixed', left: 18,
            bottom: `calc(${TB.tabbarMobile}px + 12px + env(safe-area-inset-bottom))`,
            width: 48, height: 48, borderRadius: R.xl,
            background: C.accent, border: 'none', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: SHADOW.fab, zIndex: 20,
          }}
        >
          <Plus size={20} strokeWidth={ICON_STROKE} color={C.onAccent} />
        </button>
      )}

      {showCreate && (
        <NewTaskDialog
          defaultProjectId={project.id}
          onCreated={(task, configure) => {
            setShowCreate(false);
            // Детская доска живёт локальным списком, а createTask кладёт задачу в глобальный стор —
            // добавляем созданную сразу (без дубля по id), иначе её видно только после перемонтирования
            if (me.isChild) setChildTasks(prev => prev?.some(t => t.id === task.id) ? prev : [...(prev ?? []), task]);
            // «Создать и настроить» — открыть карточку сразу в редактировании;
            // просто «Создать» — остаёмся на месте, задача появляется в списке
            if (configure) onSelect(task, true);
          }}
          onClose={() => setShowCreate(false)}
        />
      )}
    </div>
  );
}
