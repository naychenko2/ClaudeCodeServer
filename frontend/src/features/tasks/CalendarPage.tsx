// Раздел «Календарь» хаба: все задачи пользователя по всем проектам.
// Виды Месяц / Неделя / Агенда, фильтр по группам проектов, «+ Задача».

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Plus, Users } from 'lucide-react';
import type { AuthState, Project, ProjectGroup, Task } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { navPush, navReplace, parseHash, type NavSnapshot } from '../../lib/nav';
import { HubHeader } from '../../components/HubHeader';
import { PillSwitch } from '../../components/Toolbar';
import { C, FONT, ISLAND, SHADOW, CONTENT_MAX_W } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button, Island } from '../../components/ui';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { api } from '../../lib/api';
import { addDaysIso, DEFAULT_BOARD_COLUMNS, ensureTasksLoaded, expandRecurringTasks, tasksLoaded, todayIso, toIsoDate, useTasks } from '../../lib/tasks';
import { useIsMobile } from '../../lib/breakpoints';
import { AgendaIcon, BoardIcon, IconViewSwitcher, ListIcon, MonthIcon, SHARED_TASK_LABEL, WeekIcon } from './bits';
import { TasksHubList } from './TasksHubList';
import { TaskDetailsModal } from './TaskDetailsModal';
import { TaskDetailsPane } from './TaskDetailsPane';
import { openChatById } from '../../lib/openChat';
import { CalendarMonth } from './CalendarMonth';
import { CalendarWeek } from './CalendarWeek';
import { CalendarAgenda } from './CalendarAgenda';
import { TaskBoard } from './board/TaskBoard';
import { NewTaskDialog } from './NewTaskDialog';
import { filterCalendarTasks, hasSharedTasks, SHARED_FILTER_KEY } from './calendarFilter';

interface Props {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
  // Открыть задачу в воркспейсе её проекта (вкладка «Задачи»)
  onOpenTask: (project: Project, taskId: string) => void;
}

type CalView = 'list' | 'month' | 'week' | 'agenda' | 'board';
const VIEW_KEY = 'cc_cal_view';

// Р-1: разбор сохранённого вида по платформе. На мобиле валидны list|board|month:
// «Список» — вид по умолчанию; старые week|agenda ведут в «Календарь» (месяц);
// 'list' с мобилы на десктопе маппится в месяц (ключ хранилища один на браузер).
// Десктоп не тронут: month|week|agenda|board, чистый профиль — месяц.
export function resolveSavedView(v: string | null, isMobile: boolean): CalView {
  if (v === 'list') return isMobile ? 'list' : 'month';
  if (v === 'week' || v === 'agenda') return isMobile ? 'month' : v;
  if (v === 'board' || v === 'month') return v;
  return isMobile ? 'list' : 'month';
}

// Горизонт проекции повторов для агенды (у неё нет верхней границы навигации)
const AGENDA_HORIZON_DAYS = 90;

// Видимое окно дат для текущего вида — в него разворачиваем будущие повторы
function visibleRange(view: CalView, navDate: string): { from: string; to: string } {
  if (view === 'agenda') {
    const today = todayIso();
    return { from: today, to: addDaysIso(today, AGENDA_HORIZON_DAYS) };
  }
  if (view === 'week') {
    const [y, m, d] = navDate.split('-').map(Number);
    const offset = (new Date(y, m - 1, d).getDay() + 6) % 7;   // Пн = 0
    const start = addDaysIso(navDate, -offset);
    return { from: start, to: addDaysIso(start, 6) };
  }
  // month: та же сетка 6 недель, что и в CalendarMonth.monthCells
  const [y, m] = [Number(navDate.slice(0, 4)), Number(navDate.slice(5, 7)) - 1];
  const first = new Date(y, m, 1);
  const start = toIsoDate(new Date(y, m, 1 - ((first.getDay() + 6) % 7)));
  return { from: start, to: addDaysIso(start, 41) };
}

// Иконки видов — общие для мобильного и десктопного переключателей (bits.tsx)
function ViewIcon({ view, size = 16 }: { view: CalView; size?: number }) {
  if (view === 'list') return <ListIcon size={size} />;
  if (view === 'month') return <MonthIcon size={size} />;
  if (view === 'week') return <WeekIcon size={size} />;
  if (view === 'board') return <BoardIcon size={size} />;
  return <AgendaIcon size={size} />;
}

// Р-1: подписи мобильных сегментов «Список · Доска · Календарь» — месяц в сегменте
// зовётся «Календарь» (экран и есть календарь), десктопный PillSwitch остаётся «Месяц»
const MOBILE_VIEW_LABEL: Record<'list' | 'board' | 'month', string> = { list: 'Список', board: 'Доска', month: 'Календарь' };

export function CalendarPage({ auth, onLogout, onHubTab, onOpenTask }: Props) {
  const isMobile = useIsMobile();
  const allTasks = useTasks();
  const [view, setView] = useState<CalView>(() => {
    // Диплинк #/calendar/board восстанавливает доску; иначе — сохранённый вид,
    // разобранный по платформе (Р-1: на мобиле дефолт «Список», week/agenda — «Календарь»)
    const t = parseHash();
    if (t?.screen === 'calendar' && t.board) return 'board';
    return resolveSavedView(localStorage.getItem(VIEW_KEY), isMobile);
  });
  // Х4 → Р-1: resolveSavedView уже платформенно-зависим (на мобиле валидны только
  // list|board|month), поэтому raw-вид всегда отображаемому и равен
  const effectiveView: CalView = view;
  // Последний НЕ-доска вид — куда вернуться по «назад» из доски
  const lastNonBoardView = useRef<CalView>(view === 'board' ? (isMobile ? 'list' : 'month') : view);
  // R-Р1х минор 1: платформенный перерезолв (ресайз сессии) — не пользовательский
  // выбор. Флаг ставит эффект ресайза ниже, когда вид сменился именно перерезолвом;
  // эффект записи в сторадж по нему пропускает такую запись — иначе полный цикл
  // платформ (десктоп → мобила → десктоп) затирал бы сохранённый вид (week → month).
  const reResolvedRef = useRef(false);
  const prevIsMobileRef = useRef(isMobile);
  // R-Р1хд (дельта-ревью 0cf3acd6): запись в сторадж вида — только по пользовательскому
  // изменению view. Флаг ставит ИСТОЧНИК изменения (тап по сегменту, браузерные
  // «назад/вперёд»), а не номер прогона эффекта: под StrictMode (main.tsx:14) цикл
  // setup→cleanup→setup прогоняется дважды, и булев флаг «первый прогон» пропустил бы
  // только первый setup — второй записал бы в cc_cal_view результат монтирования
  // (десктопный week → монтирование на 360 → в сторадж уезжал month). Платформенный
  // перерезолв помечен reResolvedRef — он тоже не пишет.
  const userChangedRef = useRef(false);

  // Выбор вида пользователем (тап по сегменту): помечаем источник — эффект записи
  // пишет в сторадж только по этому флагу
  const setViewByUser = (v: CalView) => { userChangedRef.current = true; setView(v); };

  useEffect(() => {
    if (reResolvedRef.current) {
      reResolvedRef.current = false;
    } else if (userChangedRef.current) {
      userChangedRef.current = false;
      localStorage.setItem(VIEW_KEY, view);
    } else {
      // Монтирование (включая повторный setup под StrictMode): view — результат
      // resolveSavedView, а не пользовательский выбор, в сторадж не пишем
      return;
    }
    if (view !== 'board') lastNonBoardView.current = view;
  }, [view]);

  // Ресайз/поворот сессии: валидность вида зависит от платформы — «Список» есть
  // только на мобиле (у десктопного PillSwitch опции «Список» нет: сегмент остался
  // бы без активного), «Неделя»/«Агенда» — только на десктопе. Перерезолв — по тем
  // же правилам, что и сохранённый вид (resolveSavedView идемпотентен для валидных
  // пар), месяц — общий знаменатель обеих платформ.
  // R-Р1х минор 1 (принят исход): полный цикл внутри ОДНОЙ сессии (десктопный week →
  // мобила → десктоп) оседает на month — общем знаменателе. Зеркальное поведение
  // (мобильный list → десктоп → мобила, месяц остаётся) закреплено тестом Р-1
  // (tasksHubList.test.tsx, «мобила → десктоп при виде «Список»»), поэтому вариант
  // «запоминать последний валидный вид каждой платформы» потребовал бы инвертировать
  // этот асерт — изменение поведения за рамками минора. Сохранённый вид в сторадже
  // при этом не затирается перерезолвом и монтированием: эффект записи пишет в
  // cc_cal_view только по флагу источника userChangedRef (тап по сегменту, браузерные
  // «назад/вперёд»), а платформенный перерезолв помечен reResolvedRef (R-Р1хд):
  // между сессиями десктоп вернёт исходный week, а не month.
  useEffect(() => {
    if (prevIsMobileRef.current === isMobile) return; // смена платформы, не вида
    prevIsMobileRef.current = isMobile;
    const r = resolveSavedView(view, isMobile);
    if (r === view) return; // вид валиден на новой платформе — перерезолвлять нечего
    reResolvedRef.current = true;
    // Платформенный перерезолв вида при ресайзе сессии: валидность вида зависит от
    // платформы, setView — единственный способ синхронизировать вид с новой платформой
    // (тот же паттерн, что синхронизация matchMedia в breakpoints.ts).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setView(r);
  }, [isMobile, view]);

  // Браузерная навигация: доска — отдельная запись истории (#/calendar/board).
  // Монтирование пропускаем — историю экрана сидирует App (иначе гонка перетрёт URL).
  const didMountNav = useRef(false);
  useEffect(() => {
    if (!didMountNav.current) { didMountNav.current = true; return; }
    if (view === 'board') navPush({ screen: 'calendar', board: true });
    else navReplace({ screen: 'calendar' });
  }, [view]);
  // Кнопки «назад/вперёд»: восстанавливаем вид доски из снимка истории
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen !== 'calendar') return;
      // Браузерные «назад/вперёд» — пользовательское действие: вид пишется в сторадж
      // (поведение прежнее R-Р1хд сохранено — флаг ставит источник, а не прогон)
      userChangedRef.current = true;
      setView(s.board ? 'board' : lastNonBoardView.current);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const [navDate, setNavDate] = useState(todayIso());
  const [projects, setProjects] = useState<Project[]>([]);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  // Один активный фильтр (radio): 'all' | groupId | 'none' | 'shared' — выбор «Общие» снимает группу и наоборот
  const [groupFilter, setGroupFilter] = useState<string>('all');
  // Диалог создания: null — закрыт; date — предзаполненный срок (быстрое создание на день)
  const [createDialog, setCreateDialog] = useState<null | { date?: string }>(null);
  // Личная задача, открытая в модале (id — чтобы карточка жила и обновлялась из стора)
  const [personalTaskId, setPersonalTaskId] = useState<string | null>(null);
  // Открыть модал сразу в редактировании (после «Создать и настроить»)
  const [personalEdit, setPersonalEdit] = useState(false);

  useEffect(() => {
    // Загрузка задач — эффектом ниже (Р-1): с обработкой ошибки для «Повторить»
    api.projects.list().then(setProjects).catch(() => {});
    api.projectGroups.list().then(setGroups).catch(() => {});
    // Диплинк #/calendar/task/{id} (из тоста/push) — открываем модал личной задачи.
    // Проверяем при монтировании и по событию cc-pending-task (клик по тосту,
    // когда календарь уже на экране)
    const consumePendingTask = () => {
      const pending = sessionStorage.getItem('cc_pending_calendar_task');
      if (pending) {
        sessionStorage.removeItem('cc_pending_calendar_task');
        setPersonalEdit(false);
        setPersonalTaskId(pending);
      }
    };
    consumePendingTask();
    window.addEventListener('cc-pending-task', consumePendingTask);
    return () => window.removeEventListener('cc-pending-task', consumePendingTask);
  }, []);

  const projectsById = useMemo(() => new Map(projects.map(p => [p.id, p])), [projects]);

  const tasks = useMemo(() => filterCalendarTasks(allTasks, groupFilter, projectsById), [allTasks, groupFilter, projectsById]);

  // Чип «Общие» виден, только если есть мои задачи в чужих общих проектах
  const hasShared = hasSharedTasks(allTasks, projectsById);

  const hasUngrouped = projects.some(p => !p.groupId);

  // Задачи для календарных видов: реальные + вычисленные будущие повторы (virtual)
  // в видимом окне. «Список» окно не использует — рисует реальные задачи.
  const calendarTasks = useMemo(() => {
    if (effectiveView === 'list') return [];
    const { from, to } = visibleRange(effectiveView, navDate);
    return expandRecurringTasks(tasks, from, to);
  }, [tasks, effectiveView, navDate]);

  // Р-1: состояние загрузки/ошибки списка задач — для состояний TasksHubList
  // (скелеты и «Повторить»). ensureTasksLoaded идемпотентна: повтор — тот же промис
  // либо новая загрузка после падения (_loading сброшен, _loaded=false)
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [listReload, setListReload] = useState(0);
  useEffect(() => {
    let alive = true;
    setListError(false);
    // Повтор («Повторить») — снова в загрузку: иначе между отказом и ответом
    // доска/список на кадр показывают пустое состояние вместо ожидания
    setListLoading(true);
    ensureTasksLoaded()
      .then(() => { if (alive) setListLoading(false); })
      .catch(() => { if (alive) { setListLoading(false); setListError(true); } });
    return () => { alive = false; };
  }, [listReload]);

  // Пустая локальная копия не доказывает пустую доску: офлайн-гидрация стора без
  // сети завершается разрешением промиса, но стор из сети не загружен
  // (tasksLoaded()===false, tasks.ts reloadTasks) — серверные задачи могут существовать.
  // Для доски это отказ: ошибка с повтором, а не «Доска пуста».
  // Пустота считается по ПОКАЗАННОМУ срезу (tasks — срез выбранной группы), а не по
  // всему кэшу: офлайн в кэше задачи другого проекта/группы — срез доски всё равно
  // не доказан, и «Доска пуста» без повтора было бы ложью (вердикт 1a5a0e5a, п.1).
  // Задачи среза из кэша не прячем: срез непустой — доска показывает его, даже пока
  // tasksLoaded()===false.
  const boardUnprovenEmpty = !listLoading && tasks.length === 0 && !tasksLoaded();

  const handleOpenTask = (task: Task) => {
    // Клик по виртуальному повтору открывает единственный реальный экземпляр серии
    const realId = task.occurrenceOf ?? task.id;
    const real = allTasks.find(t => t.id === realId) ?? task;
    // Личная задача — детали в модале поверх календаря (воркспейса у неё нет)
    if (!real.projectId) {
      setPersonalEdit(false);
      setPersonalTaskId(realId);
      return;
    }
    const project = projectsById.get(real.projectId);
    if (project) onOpenTask(project, realId);
  };

  // «Создать и настроить» из календаря: личная — модал в редактировании,
  // проектная — переход в проект с открытым редактором (флаг через sessionStorage)
  const handleCreated = (task: Task, configure: boolean) => {
    setCreateDialog(null);
    if (!configure) return;
    if (!task.projectId) {
      setPersonalEdit(true);
      setPersonalTaskId(task.id);
      return;
    }
    const project = projectsById.get(task.projectId);
    if (project) {
      sessionStorage.setItem('cc_pending_task_edit', '1');
      onOpenTask(project, task.id);
    }
  };

  const personalTask = personalTaskId
    ? allTasks.find(t => t.id === personalTaskId) ?? null
    : null;

  // Х4: мобила — карточка задачи вложенным экраном; «назад» возвращает в календарь
  const closePersonalTask = () => { setPersonalTaskId(null); setPersonalEdit(false); };
  // Чат исполнителя — тот же хелпер, что у TaskDetailsModal: после состоявшегося
  // перехода экран закрываем, иначе он остался бы под открытым чатом
  const handleOpenSession = async (sessionId: string) => {
    const opened = await openChatById(sessionId, {
      missingTitle: 'Чат задачи',
      missingBody: 'Чат не найден — возможно, он удалён',
    });
    if (opened) closePersonalTask();
  };

  const filterChip = (key: string, label: string, dot?: string, icon?: ReactNode) => {
    const active = groupFilter === key;
    return (
      <button
        key={key}
        onClick={() => setGroupFilter(key)}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 7, flexShrink: 0,
          padding: '6px 13px', minHeight: 40, cursor: 'pointer',
          border: `1px solid ${active ? C.accent : C.border}`,
          borderRadius: 999,
          background: active ? C.accentLight : C.bgWhite,
          fontFamily: FONT.sans, fontSize: 12.5, fontWeight: active ? 700 : 500,
          color: C.textPrimary, whiteSpace: 'nowrap',
          transition: 'border-color 0.12s, background 0.12s',
        }}
      >
        {icon ?? <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot ?? C.textMuted, flexShrink: 0 }} />}
        {label}
      </button>
    );
  };

  const filters = (
    <div className="cc-hide-scrollbar" style={{
      display: 'flex', alignItems: 'center', gap: 8,
      overflowX: 'auto', paddingBottom: 2,
    }}>
      {!isMobile && (
        <span style={{
          fontFamily: FONT.sans, fontSize: 10.5, fontWeight: 700, color: C.textMuted,
          textTransform: 'uppercase', letterSpacing: '0.07em', flexShrink: 0, marginRight: 2,
        }}>
          Фильтр
        </span>
      )}
      {filterChip('all', 'Все')}
      {groups.map(g => filterChip(g.id, g.name, g.color))}
      {hasUngrouped && groups.length > 0 && filterChip('none', 'Без группы')}
      {hasShared && filterChip(SHARED_FILTER_KEY, SHARED_TASK_LABEL, undefined,
        <Users size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.info }} />)}
    </div>
  );

  const currentView = effectiveView === 'board' ? (
    // Флаги состояния — те же, что у списка хаба (TasksHubList): доска раньше
    // обходила их и при первом отказе показывала «Доска пуста»
    <TaskBoard
      tasks={tasks}
      columns={DEFAULT_BOARD_COLUMNS}
      projectsById={projectsById}
      onOpenTask={handleOpenTask}
      isMobile={isMobile}
      loading={listLoading}
      error={listError || boardUnprovenEmpty}
      onRetry={() => setListReload(n => n + 1)}
    />
  ) : effectiveView === 'month' ? (
    <CalendarMonth tasks={calendarTasks} projectsById={projectsById} navDate={navDate} onNavigate={setNavDate} onOpenTask={handleOpenTask} onQuickCreate={iso => setCreateDialog({ date: iso })} isMobile={isMobile} />
  ) : effectiveView === 'list' ? (
    <TasksHubList
      tasks={tasks}
      total={allTasks.length}
      loading={listLoading}
      error={listError}
      projectsById={projectsById}
      onOpenTask={handleOpenTask}
      onCreate={() => setCreateDialog({})}
      onRetry={() => setListReload(n => n + 1)}
      onResetFilter={() => setGroupFilter('all')}
    />
  ) : effectiveView === 'week' ? (
    <CalendarWeek tasks={calendarTasks} projectsById={projectsById} navDate={navDate} onNavigate={setNavDate} onOpenTask={handleOpenTask} isMobile={isMobile} />
  ) : (
    <CalendarAgenda tasks={calendarTasks} projectsById={projectsById} onOpenTask={handleOpenTask} isMobile={isMobile} />
  );

  return (
    <PageCanvas>
      <HubHeader value="calendar" onTab={onHubTab} auth={auth} onLogout={onLogout} />

      {/* M2-W2T: ветка календаря при открытой карточке НЕ размонтируется, а скрывается
          (display: contents/none) — день, фильтр, прокрутка списка, выбранный день
          месяца и колонка доски живут в состоянии своих компонентов и переживают
          вложенный экран: возврат из карточки возвращает экран как был
          (screens-hub.md «tasks»: «Вернуть день, фильтр, прокрутку»). Раньше
          ternary уничтожал ветку — скролл-узел и selectedDay CalendarMonth
          пересоздавались с нуля, и человек терял контекст календаря. */}
      <div style={{ display: isMobile && personalTask ? 'none' : 'contents' }}>
        <>
          {/* Мобила: переключатель вида и фильтры закреплены над скролл-областью */}
          {isMobile && (
            <div style={{ flexShrink: 0, padding: '12px 16px 10px', borderBottom: `1px solid ${C.borderLight}` }}>
              <div style={{ marginBottom: 12 }}>
                {/* Р-1 (screens-hub.md «tasks»): сегменты «Список · Доска · Календарь» —
                    «Список» по умолчанию; отдельных «Агенды» и «Недели» на мобиле нет
                    (CalendarWeek — десктопный вид, повестка дня живёт внутри месяца) */}
                <IconViewSwitcher<CalView>
                  value={effectiveView}
                  options={(['list', 'board', 'month'] as const).map(v => ({
                    value: v as CalView, label: MOBILE_VIEW_LABEL[v], icon: <ViewIcon view={v as CalView} />,
                  }))}
                  onChange={setViewByUser}
                />
              </div>
              {filters}
            </div>
          )}

          {isMobile ? (
            <div data-testid="cal-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              {/* Предел здесь — страховка для широкого планшета; на телефоне он не достигается,
                  поэтому боковой padding на том же элементе безвреден */}
              <div style={{ maxWidth: CONTENT_MAX_W, margin: '0 auto', padding: '0 16px', boxSizing: 'border-box' }}>
                {currentView}
              </div>
            </div>
          ) : (
        // Десктоп (Islands): шапка раздела — на холсте, текущий вид — остров
        // со своим внутренним скроллом (раньше шапка и вид скроллились вместе)
        // Боковые отступы — на внешнем контейнере, полотно несёт только нижний:
        // при border-box padding на самом полотне сузил бы его видимую ширину
        // и увёл календарь от соседних разделов (см. CONTENT_MAX_W в design.ts)
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: '0 32px', boxSizing: 'border-box' }}>
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', maxWidth: CONTENT_MAX_W, width: '100%', margin: '0 auto', paddingBottom: ISLAND.pad, boxSizing: 'border-box' }}>
          {/* Заголовок + переключатель вида + «Задача» */}
          <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 14, margin: '20px 0 14px' }}>
            <h1 style={{ margin: 0, fontFamily: FONT.serif, fontSize: 28, fontWeight: 500, color: C.textHeading, flex: 1 }}>
              Календарь
            </h1>
            <PillSwitch<CalView>
              value={view}
              options={[
                { value: 'month', label: 'Месяц', icon: <MonthIcon /> },
                { value: 'week', label: 'Неделя', icon: <WeekIcon /> },
                { value: 'agenda', label: 'Агенда', icon: <AgendaIcon /> },
                { value: 'board' as const, label: 'Доска', icon: <BoardIcon /> },
              ]}
              onChange={setViewByUser}
            />
            {/* Общий Button — той же высоты, что «Проект» в разделе проектов */}
            <Button variant="primary" size="md" glow onClick={() => setCreateDialog({})}
              leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}>
              Задача
            </Button>
          </div>
          <div style={{ flexShrink: 0, marginBottom: 12 }}>{filters}</div>
          <Island bg={C.bgWhite} style={{ flex: 1, minHeight: 0 }}>
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px 20px' }}>
              {currentView}
            </div>
          </Island>
        </div>
        </div>
          )}
        </>
      </div>

      {isMobile && personalTask && (
        /* Х4: карточка задачи — вложенный экран, а не модалка (screens-hub.md `task`);
           календарь под ней скрыт, но жив (см. display: contents выше). TaskDetailsModal — только десктоп */
        <div style={{ flex: 1, minHeight: 0 }}>
          <TaskDetailsPane
            key={personalTask.id}
            task={personalTask}
            isMobile
            startInEdit={personalEdit}
            onBack={closePersonalTask}
            onOpenSession={handleOpenSession}
            onDeleted={closePersonalTask}
          />
        </div>
      )}

      {/* Мобила: FAB «+». ЛЕВЫЙ нижний угол — правый занят глобальным AiLauncher (⌘/Ctrl+K),
          иначе кнопки наложились бы (как и у PersonaEditFab). При открытом вложенном
          экране (карточка задачи) не показываем — он заменяет календарь целиком. */}
      {isMobile && !personalTask && (
        <button
          onClick={() => setCreateDialog({})}
          title="Новая задача"
          style={{
            position: 'fixed', left: 18, bottom: 'calc(20px + env(safe-area-inset-bottom))', zIndex: 20,
            width: 54, height: 54, borderRadius: 18,
            background: C.accent, border: 'none', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: SHADOW.fab,
          }}
        >
          <Plus size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} color={C.onAccent} />
        </button>
      )}

      {createDialog && (
        <NewTaskDialog
          configureLabel="Подробнее"
          defaultDueDate={createDialog.date}
          onCreated={handleCreated}
          onClose={() => setCreateDialog(null)}
        />
      )}

      {/* Х4: TaskDetailsModal — только десктоп; на мобиле карточка открыта
          вложенным экраном выше (c3: модалки в DOM нет) */}
      {!isMobile && personalTask && (
        <TaskDetailsModal
          task={personalTask}
          isMobile={isMobile}
          startInEdit={personalEdit}
          onClose={closePersonalTask}
        />
      )}
    </PageCanvas>
  );
}
