// Список хаба «Задачи» (Р-1, screens-hub.md «tasks»): все задачи по всем проектам
// группами «Просрочено / Сегодня / На неделе / Позже / Без срока / Готово».
// Р-1 называет три группы («Сегодня / На неделе / Готово») — они здесь есть; «Просрочено»,
// «Позже» и «Без срока» добавлены, чтобы ни одна задача не терялась из вида (инвариант
// «все задачи пользователя»): семантика повторяет датную группировку TasksPanel.
//
// Состояния: данные, пусто («Задач нет» + «Новая задача»), загрузка (скелеты), ошибка
// (EmptyState error + «Повторить») и пустой фильтр (компактный EmptyState с сбросом).

import { memo, useCallback, useMemo, useState } from 'react';
import { ListTodo, SearchX, WifiOff } from 'lucide-react';
import type { Project, Task } from '../../types';
import { C, FONT } from '../../lib/design';
import { ICON_STROKE } from '../../components/ui/icons';
import { EmptyState } from '../../components/ui/EmptyState';
import { Button } from '../../components/ui/Button';
import { SkeletonRows } from '../../pages/workspace/sheetScreenKit';
import { daysFromToday } from '../../lib/tasks';
import { TaskCard } from './TaskCard';
import { isSharedTask } from './bits';

// Порция «Готово» — тот же приём, что DONE_PAGE_SIZE в TasksPanel: завершённых
// задач по всем проектам бывают сотни, рисуем окном
const DONE_PAGE_SIZE = 50;

// «На неделе» = срок в пределах 6 дней вперёд (1..6), как dateGroupKey в TasksPanel
const WEEK_HORIZON = 7;

interface HubGroup { key: string; label: string; dot?: string; tasks: Task[] }

// Группировка списка хаба: чистая функция — тестируется независимо от рендера.
// Пустые группы не возвращаются.
export function hubListGroups(tasks: Task[]): HubGroup[] {
  const g = {
    overdue: [] as Task[],
    today: [] as Task[],
    week: [] as Task[],
    later: [] as Task[],
    nodate: [] as Task[],
    done: [] as Task[],
  };
  for (const t of tasks) {
    if (t.status === 'done') { g.done.push(t); continue; }
    if (!t.dueDate) { g.nodate.push(t); continue; }
    const diff = daysFromToday(t.dueDate);
    if (diff < 0) g.overdue.push(t);
    else if (diff === 0) g.today.push(t);
    else if (diff < WEEK_HORIZON) g.week.push(t);
    else g.later.push(t);
  }
  // Просроченные — самые старые просрочки первыми (dueDate asc, затем order)
  const byDue = (a: Task, b: Task) =>
    a.dueDate! < b.dueDate! ? -1 : a.dueDate! > b.dueDate! ? 1 : a.order - b.order;
  g.overdue.sort(byDue);
  g.today.sort(byDue);
  g.week.sort(byDue);
  g.later.sort((a, b) => a.order - b.order);
  g.nodate.sort((a, b) => a.order - b.order);
  // «Готово» — недавно завершённые сверху (как done-группа TasksPanel)
  const finishedAt = (t: Task) => t.completedAt ?? t.updatedAt ?? t.createdAt;
  g.done.sort((a, b) => {
    const at = finishedAt(a), bt = finishedAt(b);
    return at < bt ? 1 : at > bt ? -1 : 0;
  });
  return [
    { key: 'overdue', label: 'Просрочено', dot: C.danger, tasks: g.overdue },
    { key: 'today', label: 'Сегодня', dot: C.accent, tasks: g.today },
    { key: 'week', label: 'На неделе', dot: C.warning, tasks: g.week },
    { key: 'later', label: 'Позже', dot: C.textMuted, tasks: g.later },
    { key: 'nodate', label: 'Без срока', dot: C.textMuted, tasks: g.nodate },
    { key: 'done', label: 'Готово', dot: C.success, tasks: g.done },
  ].filter(gr => gr.tasks.length > 0);
}

// Строка списка — TaskCard с именем проекта (кросс-проектный контекст хаба) и чипом
// «Общие» для задач чужих общих проектов (как в остальных видах хаба). Стабильный
// onClick через ref-хелпер вызывающего + memo TaskCard.
// Высота строки 56 минимум (screens-hub.md «tasks»: «строки задачи 56»); карточка
// с чипами выше и растёт по контенту, голая — не ниже 56.
const HubRow = memo(function HubRow({ task, projectsById, onOpen }: {
  task: Task;
  projectsById: Map<string, Project>;
  onOpen: (task: Task) => void;
}) {
  const onClick = useCallback(() => onOpen(task), [onOpen, task]);
  return (
    <TaskCard
      task={task}
      onClick={onClick}
      minHeight={56}
      projectName={task.projectId ? projectsById.get(task.projectId)?.name : undefined}
      shared={isSharedTask(task, projectsById)}
    />
  );
});

interface Props {
  tasks: Task[];              // задачи ПОСЛЕ фильтра по группам проектов
  total: number;              // всего задач до фильтра (различает «пусто» и «фильтр пуст»)
  loading: boolean;
  error: boolean;
  projectsById: Map<string, Project>;
  onOpenTask: (task: Task) => void;
  onCreate: () => void;
  onRetry: () => void;
  onResetFilter: () => void;
}

export function TasksHubList({ tasks, total, loading, error, projectsById, onOpenTask, onCreate, onRetry, onResetFilter }: Props) {
  const groups = useMemo(() => hubListGroups(tasks), [tasks]);
  // Окно «Готово» — только на отрисовку; сброс окна при смене входа — по ключу задач
  const [doneLimit, setDoneLimit] = useState(DONE_PAGE_SIZE);
  const [doneKey, setDoneKey] = useState(tasks);
  if (doneKey !== tasks) { setDoneKey(tasks); setDoneLimit(DONE_PAGE_SIZE); }

  // Состояние загрузки — скелеты 56 (screens-hub.md «tasks»: «Загрузка — скелеты 56»);
  // SkeletonRows — «те же строки, что у списка с данными», как на шторках П7
  if (loading) {
    return (
      <div data-testid="hub-list-skeleton" style={{ padding: '8px 0' }}>
        <SkeletonRows count={5} height={56} />
      </div>
    );
  }

  // Ошибка загрузки: EmptyState error с «Повторить» — не молчаливая пустота
  if (error) {
    return (
      <div style={{ padding: '16px 0' }}>
        <EmptyState
          compact
          isMobile
          error
          icon={<WifiOff size={20} strokeWidth={ICON_STROKE} />}
          title="Не удалось загрузить задачи"
          subtitle="Проверьте соединение и попробуйте ещё раз."
          onRetry={onRetry}
        />
      </div>
    );
  }

  // Задач нет вовсе (чистый профиль или всё закрыто) — «Задач нет» + «Новая задача»
  if (total === 0) {
    return (
      <div style={{ padding: '32px 0' }}>
        <EmptyState
          isMobile
          icon={<ListTodo size={24} strokeWidth={ICON_STROKE} />}
          title="Задач нет"
          subtitle="Поставьте первую задачу себе или исполнителю."
          action={<Button variant="secondary" size="sm" onClick={onCreate}>Новая задача</Button>}
        />
      </div>
    );
  }

  // Фильтр по группам проектов отсеял всё — компактный EmptyState со сбросом фильтра
  if (tasks.length === 0) {
    return (
      <div style={{ padding: '16px 0' }}>
        <EmptyState
          compact
          isMobile
          icon={<SearchX size={20} strokeWidth={ICON_STROKE} />}
          title="По фильтру ничего не найдено"
          subtitle="Выберите другую группу проектов или снимите фильтр."
          action={<Button variant="secondary" size="sm" onClick={onResetFilter}>Сбросить фильтр</Button>}
        />
      </div>
    );
  }

  return (
    <div data-testid="hub-list" style={{ paddingTop: 8, paddingBottom: 16 }}>
      {groups.map(group => (
        <div key={group.key} data-testid={`hub-group-${group.key}`} style={{ marginBottom: 12 }}>
          {/* Заголовок группы: точка + название + счётчик (как в TasksPanel) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 4px 7px' }}>
            <span style={{ width: 7, height: 7, borderRadius: '50%', background: group.dot, flexShrink: 0 }} />
            <span style={{
              fontFamily: FONT.sans, fontSize: 11, fontWeight: 700, color: C.textSecondary,
              textTransform: 'uppercase', letterSpacing: '0.06em',
            }}>
              {group.label}
              </span>
            <span style={{ fontFamily: FONT.sans, fontSize: 11, color: C.textMuted }}>{group.tasks.length}</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {(group.key === 'done' ? group.tasks.slice(0, doneLimit) : group.tasks).map(task => (
              <HubRow key={task.id} task={task} projectsById={projectsById} onOpen={onOpenTask} />
            ))}
          </div>
          {group.key === 'done' && group.tasks.length > doneLimit && (
            <Button variant="secondary" size="sm" fullWidth onClick={() => setDoneLimit(n => n + DONE_PAGE_SIZE)}>
              Показать ещё {Math.min(DONE_PAGE_SIZE, group.tasks.length - doneLimit)}
              </Button>
          )}
        </div>
      ))}
    </div>
  );
}
