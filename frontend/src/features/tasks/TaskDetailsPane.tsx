// Детали задачи: центральная колонка (чипы, markdown-описание, подзадачи,
// метки, связанная сессия, файлы) + колонка «Статус» справа (широкий контейнер),
// сегмент статуса под шапкой (узкий контейнер) или закреплённый сегмент снизу
// (мобила). Режим редактирования — инлайн, вместо деталей (TaskEditForm).

import { useEffect, useMemo, useRef, useState } from 'react';
import { Bell, ChevronRight, Check, MessageCircle, Repeat, SquarePen, SquareStack, Trash2, Unplug, X } from 'lucide-react';
import type { Project, Session, Task, TaskStatus, TaskPriority, UpdateTaskDto } from '../../types';
import { C, FONT, FS, R, SHADOW, SP } from '../../lib/design';
import { Badge, Button, ConfirmDialog, IconButton, Modal, Notice } from '../../components/ui';
import { MobileToolbarHeader } from '../../components/Toolbar';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { useNarrowContainer } from '../../hooks/useContainerWidth';
import { Toolbar } from '../../components/Toolbar';
import { MarkdownViewer } from '../../components/MarkdownViewer';
import { api } from '../../lib/api';
import { listProjectSessions } from '../../lib/sessionsList';
import { showToast } from '../../lib/toast';
import { beginAiBusy, endAiBusy } from '../../lib/ai/busy';
import {
  NO_PROJECT_COLOR, NO_PROJECT_LABEL, PRIORITY_LABEL, STATUS_DOT, STATUS_LABEL,
  deleteTask, deviceWaitDuration, dueLabel, epicNeedsCloseWithoutCheck, executorStopVisual, isDeviceWaiting, isTerminalStop, projectColor, projectInitial,
  recurrenceLabel, reloadTasks, reminderLabel, resolveColumns, taskColumnKey, updateTask, useEnsureFullTask, useTasks,
} from '../../lib/tasks';
import {
  ClaudeBadge, DueChip, ExtBadge, LabelChip, MeBadge,
  PriorityFlag, SectionLabel, SubtaskCheck,
} from './bits';
import { useContextButton } from '../chatContext/useContextButton';
import { FeatureBackChip } from '../../components/chat/FeatureBackChip';
import { getBackNav, clearBackNav } from '../../lib/featureBackNav';
import { TaskEditForm } from './TaskEditForm';
import { AcceptanceBlock } from './AcceptanceBlock';
import { MoveToColumnSheet } from './MoveToColumnSheet';
import { PregateLine } from './PregateLine';
import { TaskPersonaBadge } from './TaskPersonaBadge';
import { CreatedByLine, FormerAssigneeLine, TaskUserBadge } from './TaskUserBadge';
import { ensurePersonasLoaded, getPersonaById } from '../../lib/personas';
import { personaLabel } from '../../lib/personaDisplay';
import { canDeleteTask, taskWriteDeniedReason } from '../projects/members/participantGate';
import { getCachedProject } from '../projects/useAllProjects';
import { readStoredUserId } from '../../lib/offline';

interface Props {
  task: Task;
  // null/undefined — личная задача (вне проекта): секция файлов скрыта
  project?: Project | null;
  isMobile?: boolean;
  // Открыть сразу в режиме редактирования (свежесозданная задача).
  // Работает через key={task.id} у родителя — состояние инициализируется при монтировании.
  startInEdit?: boolean;
  onBack?: () => void;                          // мобила: ‹ назад
  onClose?: () => void;                         // модальный режим (личная задача из календаря): ✕
  onOpenSession?: (sessionId: string) => void;  // переход в связанный диалог
  onOpenFile?: (path: string) => void;
  onDeleted: () => void;
}

const STATUS_SEQUENCE: TaskStatus[] = ['todo', 'inProgress', 'done'];

// Ниже этой ширины КОНТЕЙНЕРА правый рельс «Статус» не помещается: 264px рельса плюс
// читаемая колонка текста. Панель живёт и в модалке 680px, и в боковой зоне воркспейса —
// там рельс съедал больше трети ширины, поэтому статус уезжает сегментом под шапку.
const STATUS_RAIL_MIN_WIDTH = 720;

// S2d-4b (К5): подпись маскированного чата — бэк отдаёт её в linkedChat.title
// (ChatRef.PrivateFormTitle), показываем как есть; это — запасной текст для ответа без title
const PRIVATE_CHAT_LABEL = 'Приватный чат участника';

// Сегментированный переключатель статуса: мобила (закреплён снизу) и узкий
// десктопный контейнер (полоса под шапкой) — одна и та же разметка; у читателя сегменты
// выключены и не кликаются, с подсказкой, кто меняет задачи (F2-Q3)
function StatusSegment({ status, onSelect, deniedTitle, mobile }: { status: TaskStatus; onSelect: (s: TaskStatus) => void; deniedTitle?: string | null; mobile?: boolean }) {
  const ro = !!deniedTitle;
  return (
    <div style={{ display: 'flex', gap: 3, background: C.bgSelected, borderRadius: R.lg, padding: 3 }}>
      {STATUS_SEQUENCE.map(s => {
        const active = status === s;
        return (
          <button
            key={s}
            onClick={() => onSelect(s)}
            disabled={ro}
            title={deniedTitle ?? undefined}
            style={{
              flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
              // M2-W2T: на мобиле сегмент — цель ≥40×40 (9px→12px по вертикали)
              padding: mobile ? '12px 4px' : '9px 4px', border: 'none', borderRadius: R.lg - 2, cursor: ro ? 'default' : 'pointer',
              background: active ? C.accent : 'transparent',
              color: active ? C.onAccent : C.textSecondary,
              fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 600, whiteSpace: 'nowrap',
              transition: 'background 0.15s, color 0.15s',
            }}
          >
            {s === 'done' && (
              <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            {STATUS_LABEL[s]}
          </button>
        );
      })}
    </div>
  );
}

// Чип в ряду под заголовком (белая пилюля с рамкой)
function HeaderChip({ children, urgent }: { children: React.ReactNode; urgent?: boolean }) {
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 6,
      padding: '5px 11px', borderRadius: 999,
      border: `1px solid ${urgent ? C.dangerBorder : C.border}`,
      background: urgent ? C.dangerBg : C.bgWhite,
      fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600,
      color: urgent ? C.danger : C.textPrimary, whiteSpace: 'nowrap',
    }}>
      {children}
    </span>
  );
}

// Строка «ключ — значение» 48 (Х4, макет project.html#ptask): только чтение либо
// нажимаемая — цель вся строка. Мобильная карточка задачи собирается из таких строк
// вместо ряда чипов (screens-project.md `ptask`).
function FieldRow({ label, value, onClick, title }: {
  label: string;
  value: React.ReactNode;
  onClick?: () => void;
  title?: string;
}) {
  const rowStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 10,
    width: '100%', minHeight: 48, boxSizing: 'border-box',
    padding: '6px 4px', textAlign: 'left',
    background: 'transparent', border: 'none',
    borderBottom: `1px solid ${C.borderLight}`,
  };
  const inner = (
    <>
      <span style={{
        fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted,
        flexShrink: 0, width: 92,
      }}>{label}</span>
      <span style={{
        flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 7,
        fontFamily: FONT.sans, fontSize: FS.md, color: C.textPrimary,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{value}</span>
      {onClick && (
        <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
      )}
    </>
  );
  return onClick
    ? <button type="button" onClick={onClick} title={title} style={{ ...rowStyle, cursor: 'pointer' }}>{inner}</button>
    : <div style={rowStyle}>{inner}</div>;
}

// Критерии приёмки флажками 56 (Х4): флажок — наличие свидетельства (в макете
// «2 из 3»), цель — вся строка, а не флажок 16. Десктопу остаётся AcceptanceBlock
// с текстами «как проверено / результат».
function AcceptanceRows({ task }: { task: Task }) {
  const criteria = task.acceptance ?? [];
  const evidence = task.evidence ?? [];
  if (criteria.length === 0) return null;
  return (
    <div
      data-testid="acceptance-rows"
      style={{ background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, overflow: 'hidden' }}
    >
      {criteria.map((c, i) => {
        const hasEvidence = evidence.some(e => e.criterionId === c.id);
        return (
          <div
            key={c.id}
            data-testid="acceptance-criterion-row"
            style={{
              display: 'flex', alignItems: 'center', gap: 11,
              minHeight: 56, boxSizing: 'border-box', padding: '8px 14px',
              borderTop: i === 0 ? 'none' : `1px solid ${C.borderLight}`,
            }}
          >
            <SubtaskCheck done={hasEvidence} size={20} />
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{
                fontFamily: FONT.sans, fontSize: FS.base, color: C.textPrimary,
                lineHeight: 1.4, overflowWrap: 'anywhere',
              }}>{c.text}</span>
              {/* «Покрывает» на узком экране: те же R-бейджи, что в AcceptanceBlock,
                  неинтерактивны; ряд переносится — горизонтального переполнения нет */}
              {(c.covers?.length ?? 0) > 0 && (
                <span
                  data-testid="acceptance-rows-covers"
                  style={{
                    display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5,
                    minWidth: 0, maxWidth: '100%',
                  }}
                >
                  <span style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted, flexShrink: 0 }}>
                    Покрывает:
                  </span>
                  {c.covers!.map(id => (
                    <Badge key={id} tone="neutral" size="xs">{id}</Badge>
                  ))}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Панель всегда работает с ЖИВОЙ задачей из стора (родители WallPage/TaskDetailsModal держат
// снимок) и с ПОЛНЫМ текстом: список приходит облегчённым (без Description/ResultMarkdown),
// поэтому пока задача listItem, догружаем карточку по id и показываем заглушку.
export function TaskDetailsPane(props: Props) {
  const stored = useTasks().find(t => t.id === props.task.id);
  // Стор новее снимка; исключение — снимок уже полный, а в сторе ещё облегчённая версия
  const task = stored && (!stored.listItem || props.task.listItem) ? stored : props.task;
  const { state, retry } = useEnsureFullTask(task);
  if (state === 'ready') return <TaskDetailsPaneInner {...props} task={task} />;
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      gap: 12, height: '100%', padding: 24, boxSizing: 'border-box',
      fontFamily: FONT.sans, color: C.textMuted, fontSize: FS.sm, textAlign: 'center',
    }}>
      <div style={{ color: C.textPrimary, fontWeight: 600 }}>{task.title}</div>
      {state === 'loading'
        ? <div>Загружаю задачу…</div>
        : (
          <>
            <div>Не удалось загрузить задачу</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button variant="secondary" size="sm" onClick={retry}>Повторить</Button>
              {(props.onClose ?? props.onBack) && (
                <Button variant="ghostFilled" size="sm" onClick={(props.onClose ?? props.onBack)!}>Закрыть</Button>
              )}
            </div>
          </>
        )}
    </div>
  );
}

function TaskDetailsPaneInner({ task, project, isMobile, startInEdit, onBack, onClose, onOpenSession, onOpenFile, onDeleted }: Props) {
  // Право править задачу (F2-Q3, разрез CONSULT-TASK-RIGHTS): владелец и редактор — да;
  // карточка читателя — только для чтения, контролы выключены с подсказкой
  // taskWriteDeniedReason. Проект не под рукой (карточка с стены/календаря) — берём из
  // общего кэша (он включает и собственные проекты владельца): у своего проекта myRole нет
  // или 'owner' → canWriteTasks=true, поведение не меняется.
  const scopeProject = project ?? (task.projectId ? getCachedProject(task.projectId) : undefined);
  const deniedTitle = taskWriteDeniedReason(scopeProject);
  const ro = deniedTitle !== null;
  // Корзина (доработка F2-Q3, ревью 11716b9b): бэк разрешает удаление автору или владельцу
  // задачи (TaskDeleteDenied, TasksController.cs:243-248); корзина редактора на чужой задаче —
  // гарантированный 403 not_task_author, не обещаем её. Гейт покрывает и читателя (отказ
  // до авторства), прежний !ro здесь не нужен: canDelete ⟹ не читатель.
  const canDelete = canDeleteTask(scopeProject, task, readStoredUserId());
  // startInEdit у читателя игнорируется: форма правки не открывается ни сразу,
  // ни от скрытых здесь действий
  const [editing, setEditing] = useState(!!startInEdit && !ro);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [executing, setExecuting] = useState(false);
  const [execError, setExecError] = useState<string | null>(null);
  // AI-хаб: отложенное AI-действие, которое форма правки выполнит при монтировании
  const [pendingAi, setPendingAi] = useState<'task.description' | 'task.subtasks' | null>(null);
  // Где рисовать статус на десктопе — решает ширина самой панели, а не окна
  const [paneRef, narrowPane] = useNarrowContainer<HTMLDivElement>(STATUS_RAIL_MIN_WIDTH);
  // Х4: мобила — карточка вложенным экраном; строка «Колонка» открывает шторку
  // «Переместить в…» (замена перетаскиванию на телефоне)
  const [moveOpen, setMoveOpen] = useState(false);
  const boardColumns = useMemo(() => resolveColumns(project?.boardColumns), [project?.boardColumns]);
  const currentColumnKey = taskColumnKey(task, boardColumns);
  const currentColumnName = boardColumns.find(c => c.id === currentColumnKey)?.name ?? currentColumnKey;
  // Строка «Фича»: название эпика из стора задач (эпик — задача с role=feature);
  // эпика в сторе нет — «—»
  const allTasks = useTasks();
  const featureTitle = task.featureId ? allTasks.find(t => t.id === task.featureId)?.title ?? null : null;
  const persona = task.personaId ? getPersonaById(task.personaId) : undefined;

  // Связанная сессия (чат Claude-исполнителя): для проектных — из списка сессий проекта,
  // для личных задач — прямая загрузка по ID
  useEffect(() => {
    if (!task.linkedSessionId) return;
    if (project) {
      // Недавний список годится, если в нём уже есть чат задачи: переключение карточек не плодит запросы
      listProjectSessions(project.id, { maxAgeMs: 10_000, mustContain: task.linkedSessionId }).then(setSessions).catch(() => {});
    } else {
      api.chats.get(task.linkedSessionId).then(s => setSessions([s])).catch(() => {});
    }
  }, [project, task.linkedSessionId]);

  const linkedSession = useMemo(
    () => sessions.find(s => s.id === task.linkedSessionId) ?? null,
    [sessions, task.linkedSessionId],
  );

  // Дефект 4c4645e2: уход с задачи (закрыть или выбрать другую — панель перемонтируется
  // по key={task.id}) гасит точку возврата так же, как у чата (обычный выбор чата гасит
  // указатель в WorkspacePage.tsx:1453). Возврат чипом («← к фиче») гасит обработчик
  // cc-open-feature в WorkspacePage (ветка !fromChat), и к unmount панели указателя уже нет.
  // StrictMode (dev) сразу после монтирования гоняет cleanup и повторно ставит эффект:
  // гасим в микрозадаче и только если эффект с тем же id не переподключился.
  const mountedTaskId = useRef<string | null>(null);
  useEffect(() => {
    const id = task.id;
    mountedTaskId.current = id;
    return () => {
      mountedTaskId.current = null;
      queueMicrotask(() => {
        if (mountedTaskId.current === id) return;
        const back = getBackNav();
        if (back && back.fromKind === 'feature' && back.to.kind === 'task' && back.to.id === id) clearBackNav();
      });
    };
  }, [task.id]);

  const color = projectColor(project ? project.id : null);
  const doneSubs = task.subtasks.filter(s => s.isDone).length;

  // Эпик с незакрытыми критериями: вместо тупика с отказом — явное подтверждение
  // «Закрыть без проверки» (outcome=closedWithoutCheck); автопометки нет
  const [confirmCloseUnchecked, setConfirmCloseUnchecked] = useState(false);

  // Guard фиксации статуса (M2-W2T detailDone/taskRace): одна запись на задачу
  // и действие. ro — читатель (сегмент у него disabled, но гейт — вторая линия:
  // синтетический клик в тестах и старых сборках доходит до обработчика);
  // тот же статус — no-op (повторный тап по «Готово» не шлёт вторую запись);
  // in-flight — двойной тап до перерендера гасится. Отказ сервера (дефект в Done
  // без Verification, критерии приёмки без свидетельств) не глотается: тост с
  // серверным текстом, статус не меняется — задача не остаётся в done.
  const statusInflightRef = useRef<TaskStatus | null>(null);
  const setStatus = (status: TaskStatus) => {
    if (ro) return;
    if (status === task.status) return;
    if (statusInflightRef.current === status) return;
    if (status === 'done' && epicNeedsCloseWithoutCheck(task)) {
      setConfirmCloseUnchecked(true);
      return;
    }
    statusInflightRef.current = status;
    void updateTask(task.id, { status })
      .catch(e => {
        showToast('Не удалось изменить статус',
          e instanceof Error ? e.message : 'Сервер отклонил изменение', 'error');
        // Сверка с источником истины после отказа (как в шторке MoveToColumnSheet,
        // M2-W2Tд-2, блокер 2): если более новая акция отказала, а запоздавший
        // успех предыдущей был отбракован гейтом, стор отстаёт от сервера — при
        // потере WS-рассылки при живом REST исправить это нечем
        void reloadTasks();
      })
      .finally(() => {
        if (statusInflightRef.current === status) statusInflightRef.current = null;
      });
  };

  const toggleSubtask = (subtaskId: string) => {
    // Читатель (ro): чекбокс виден, но не кликается — менять подзадачи может редактор (ревью 47fd9dd9)
    if (ro) return;
    void updateTask(task.id, {
      subtasks: task.subtasks.map(s => s.id === subtaskId ? { ...s, isDone: !s.isDone } : s),
    }).catch(e => {
      showToast('Не удалось изменить подзадачу',
        e instanceof Error ? e.message : 'Сервер отклонил изменение', 'error');
    });
  };

  const handleSave = async (dto: UpdateTaskDto) => {
    try {
      await updateTask(task.id, dto);
      setEditing(false);
    } catch (e) {
      // На ошибке форма правки остаётся открытой с уже введёнными данными — пользователь
      // видит тост с серверным текстом и может поправить (например, добавить Verification)
      showToast('Не удалось сохранить задачу',
        e instanceof Error ? e.message : 'Сервер отклонил изменение', 'error');
      throw e;
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await deleteTask(task.id);
      onDeleted();
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  // Блок «название + мета» в шапке — как в тулбаре чата (название чата + модель/режим)
  const headerTitleBlock = (
    <div style={{ minWidth: 0, flex: 1 }}>
      <div style={{
        fontSize: 17, fontWeight: 600, color: C.textHeading,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        textDecoration: task.status === 'done' ? 'line-through' : 'none',
      }}>
        {task.title}
      </div>
      <div style={{
        fontFamily: FONT.mono, fontSize: 12, color: C.textMuted, marginTop: 2,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {project ? project.name : NO_PROJECT_LABEL} · {STATUS_LABEL[task.status]} · {PRIORITY_LABEL[task.priority]}
        {task.dueDate && ` · ${dueLabel(task.dueDate)}${task.dueTime ? ` ${task.dueTime}` : ''}`}
      </div>
    </div>
  );

  // Запуск Claude-исполнителя: сессия создаётся на бэке, стор обновится по task_changed
  const handleExecute = async () => {
    if (executing) return;
    setExecuting(true);
    setExecError(null);
    try {
      await api.tasks.execute(task.id);
    } catch (e) {
      setExecError(e instanceof Error ? e.message : 'Не удалось запустить выполнение');
    } finally {
      setExecuting(false);
    }
  };

  // Живая сессия по задаче уже идёт — не показываем кнопку повторного запуска
  // Ожидание устройства (ADR-016) — запуска ещё не было, «в работе» не показываем
  const deviceWaiting = isDeviceWaiting(task);
  const deviceName = project?.device?.name ?? null;
  // Вид терминальной остановки (текст, тон, глиф) — из одной функции, как на карточке
  // (W4-HOLD-F5): панель не собирает триплет сама, иначе у причины текст, тон и глиф
  // разъехались бы между карточкой и деталями.
  const stopVisual = task.status !== 'done' && isTerminalStop(task.executorStopReason)
    ? executorStopVisual(task.executorStopReason, deviceName)
    : null;
  // «Ход идёт сейчас» — тот же предикат, что бэк FeatureProjector.IsTurnRunning: не
  // «запускался когда-то», а идёт теперь: InProgress, есть claudeStartedAt, нет результата,
  // исполнитель не встал (executorStoppedAt) и не ждёт человека (awaitingHumanSince).
  // Без этих меток остановленный паузой фичи шаг светился бы «AI работает» (R-F7).
  const claudeRunning = task.status === 'inProgress' && !!task.claudeStartedAt && !task.claudeResult
    && !task.executorStoppedAt && !task.awaitingHumanSince && !deviceWaiting;

  // AI-хаб: контекстные действия задачи из палитры/подсказки. «Выполнить» — тот же
  // обработчик, что и кнопка (со стейтом «Запуск…»); генерация — вход в правку + авто-запуск.
  useEffect(() => {
    // У читателя панель не отзывается на AI-действия палитры (F2-Q3): они меняют задачу,
    // а её меняет редактор. Слушатель не ставится вовсе.
    if (ro) return;
    const onRun = (e: Event) => {
      const action = (e as CustomEvent<{ action?: string }>).detail?.action;
      if (action === 'task.execute') {
        if (task.assignee === 'claude' && task.status !== 'done' && !claudeRunning) void handleExecute();
      } else if (action === 'task.description' || action === 'task.subtasks') {
        setPendingAi(action);
        setEditing(true);
      } else if (action === 'task.classify') {
        void (async () => {
          beginAiBusy();
          try {
            const r = await api.tasks.aiClassify(task.title, task.description, task.projectId);
            const labels = Array.from(new Set([...(task.labels ?? []), ...r.labels]));
            const priority = (['urgent', 'high', 'medium', 'low'].includes(r.priority ?? '')
              ? r.priority : undefined) as TaskPriority | undefined;
            await api.tasks.update(task.id, { priority, labels });
            showToast('Задача оценена', `Приоритет: ${r.priority ?? '—'}; метки: ${r.labels.join(', ') || '—'}`);
          } catch { showToast('Ошибка', 'Не удалось оценить задачу'); }
          finally { endAiBusy(); }
        })();
      } else if (action === 'task.dedup') {
        void (async () => {
          beginAiBusy();
          try {
            const r = await api.tasks.aiFindDuplicate(task.title, task.description, task.projectId);
            if (r.duplicateId) showToast('Возможный дубль', r.reason ?? 'Похоже на существующую задачу');
            else showToast('Дублей не найдено', 'Похожих задач нет');
          } catch { showToast('Ошибка', 'Не удалось проверить дубли'); }
          finally { endAiBusy(); }
        })();
      }
    };
    window.addEventListener('cc-ai-run', onRun);
    return () => window.removeEventListener('cc-ai-run', onRun);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, task.assignee, task.status, claudeRunning, executing, ro]);
  // «В контекст чата» (фича chat-context) — перед главным действием карточки:
  // одна и та же иконка и та же подпись, что в шапках файла и статьи
  const chatContext = useContextButton('task', task.id, task.title);
  const chatContextButton = chatContext.available && (
    <IconButton
      size="md" onClick={chatContext.toggle} title={chatContext.title}
      color={chatContext.inContext ? C.accent : undefined}
    >
      <SquareStack size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </IconButton>
  );

  const executeButton = !ro && task.assignee === 'claude' && task.status !== 'done' && !claudeRunning && (
    <Button
      variant="primary"
      size="sm"
      loading={executing}
      onClick={handleExecute}
      title="Создать чат и поручить задачу AI"
      style={{ flexShrink: 0 }}
      leftIcon={(
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none">
          <polygon points="6 3 20 12 6 21" />
        </svg>
      )}
    >
      {executing ? 'Запуск…' : 'Выполнить с AI'}
    </Button>
  );

  const editButton = !ro && (
    <Button
      variant="ghostFilled"
      size="sm"
      onClick={() => setEditing(true)}
      style={{ flexShrink: 0 }}
      leftIcon={<SquarePen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
    >
      Изменить
    </Button>
  );

  const closeUncheckedDialog = confirmCloseUnchecked && (
    <ConfirmDialog
      title="Закрыть без проверки?"
      subtitle="По критериям приёмки нет свидетельств. Эпик закроется с пометкой «закрыто без проверки»."
      confirmLabel="Закрыть без проверки"
      confirmVariant="danger"
      onConfirm={async () => {
        try {
          await updateTask(task.id, { status: 'done', outcome: 'closedWithoutCheck' });
          setConfirmCloseUnchecked(false);
        } catch (e) {
          showToast('Не удалось закрыть эпик',
            e instanceof Error ? e.message : 'Сервер отклонил изменение', 'error');
          setConfirmCloseUnchecked(false);
        }
      }}
      onCancel={() => setConfirmCloseUnchecked(false)}
    />
  );

  const deleteConfirmModal = confirmDelete && (
    <Modal
      title="Удалить задачу?"
      subtitle={`«${task.title}» будет удалена безвозвратно.`}
      width={380}
      onClose={() => setConfirmDelete(false)}
      footer={
        <>
          <Button variant="secondary" onClick={() => setConfirmDelete(false)}>Отмена</Button>
          <Button variant="danger" loading={deleting} onClick={handleDelete}>Удалить</Button>
        </>
      }
    />
  );

  if (editing) {
    return (
      <>
        <TaskEditForm
          task={task}
          isMobile={isMobile}
          onSave={handleSave}
          onCancel={() => { setEditing(false); setPendingAi(null); }}
          // Корзина в тулбаре формы — тот же гейт canDeleteTask (доработка F2-Q3,
          // ревью 54d79690): без пропа форма не рендерит кнопку (редактор на чужой
          // задаче — бэковый 403 not_task_author, не обещаем её и в форме)
          onDelete={canDelete ? () => setConfirmDelete(true) : undefined}
          pendingAi={pendingAi}
          onPendingConsumed={() => setPendingAi(null)}
        />
        {deleteConfirmModal}{closeUncheckedDialog}
      </>
    );
  }

  // Кнопка статуса в правой колонке (десктоп) — тот же гейт читателя, что у сегмента (F2-Q3)
  const statusRailButton = (s: TaskStatus) => {
    const active = task.status === s;
    return (
      <button
        key={s}
        onClick={() => setStatus(s)}
        disabled={ro}
        title={deniedTitle ?? undefined}
        style={{
          display: 'flex', alignItems: 'center', gap: 9,
          width: '100%', boxSizing: 'border-box',
          padding: '12px 15px', cursor: ro ? 'default' : 'pointer',
          border: `1px solid ${active ? C.accent : C.border}`,
          borderRadius: R.xl,
          background: active ? C.accent : C.bgWhite,
          color: active ? C.onAccent : C.textPrimary,
          fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600,
          boxShadow: active ? SHADOW.button : 'none',
          transition: 'background 0.12s, border-color 0.12s',
        }}
      >
        {!active && <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[s], flexShrink: 0 }} />}
        {STATUS_LABEL[s]}
      </button>
    );
  };

  const content = (
    <div style={{ maxWidth: 680, padding: isMobile ? '16px 16px 32px' : '20px 32px 40px', boxSizing: 'border-box' }}>
      {/* Чип проекта (у личной задачи — нейтральная точка + «Личное») */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        {project ? (
          <div style={{
            width: 22, height: 22, borderRadius: R.md, flexShrink: 0,
            background: color.soft, color: color.main,
            fontFamily: FONT.sans, fontSize: FS.xs, fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            {projectInitial(project.name)}
          </div>
        ) : (
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: NO_PROJECT_COLOR.main, flexShrink: 0, marginLeft: 4 }} />
        )}
        <span style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textSecondary }}>
          {project ? project.name : NO_PROJECT_LABEL}
        </span>
      </div>

      {/* Заголовок */}
      <h1 style={{
        margin: '0 0 14px',
        fontFamily: FONT.serif, fontSize: isMobile ? 22 : 26, fontWeight: 500,
        color: C.textHeading, lineHeight: 1.25,
        textDecoration: task.status === 'done' ? 'line-through' : 'none',
        opacity: task.status === 'done' ? 0.65 : 1,
      }}>
        {task.title}
      </h1>

      {execError && (
        <div style={{ fontFamily: FONT.sans, fontSize: 12.5, color: C.danger, marginBottom: 12 }}>
          {execError}
        </div>
      )}

      {/* AI сейчас работает над задачей */}
      {claudeRunning && (
        <div style={{
          display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 12,
          padding: '6px 12px', borderRadius: 999,
          border: `1px solid ${C.accentMuted}`, background: C.accentLight,
          fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 600, color: C.accent,
        }}>
          <span className="tool-spinner" style={{ width: 11, height: 11, flexShrink: 0 }} />
          AI работает над задачей
        </div>
      )}

      {/* Исполнитель ждёт устройство локального проекта либо встал на терминальной причине */}
      {(deviceWaiting || stopVisual) && (
        <Notice
          // Тон и глиф — из того же триплета, что и текст (хвост R-F6): ожидание
          // устройства — не остановка (причины ещё нет), у него warning и Unplug
          tone={deviceWaiting ? 'warning' : stopVisual!.tone}
          icon={deviceWaiting ? Unplug : stopVisual!.icon}
          title={deviceWaiting
            ? <>{deviceName ? `Ждёт устройство «${deviceName}»` : 'Ждёт устройство проекта'} · {deviceWaitDuration(task.deviceWaitSince!)}</>
            : stopVisual!.text}
          style={{ marginBottom: SP.md }}
        >
          {deviceWaiting && (
            <div>
              {task.deviceWaitReason ? `${task.deviceWaitReason.replace(/[.\s]+$/, '')}. ` : ''}
              Задача запустится, когда устройство выйдет на связь; через 24 часа ожидание снимется.
            </div>
          )}
        </Notice>
      )}

      {/* Х4: на мобиле вместо ряда чипов — строки «ключ — значение» 48
          (колонка, исполнитель, приоритет, срок, фича); «Колонка» нажимаемая —
          открывает шторку «Переместить в…». Десктопу — ряд чипов, как прежде */}
      {isMobile ? (
        <div style={{ marginBottom: 18 }}>
          {project && (
            <FieldRow
              label="Колонка"
              value={currentColumnName}
              onClick={ro ? undefined : () => setMoveOpen(true)}
              title={ro ? (deniedTitle ?? undefined) : 'Переместить в…'}
            />
          )}
          <FieldRow
            label="Исполнитель"
            value={task.assigneeUserId
              ? <TaskUserBadge projectId={task.projectId} assigneeUserId={task.assigneeUserId} size={18} />
              : task.assignee === 'claude'
                ? <><ClaudeBadge size={17} />AI</>
                : task.assignee === 'me'
                  ? <><MeBadge size={17} />Я</>
                  : task.personaId
                    ? <><TaskPersonaBadge personaId={task.personaId} size={17} />{persona ? personaLabel(persona) : ''}</>
                    : 'Не назначен'}
          />
          <FieldRow
            label="Приоритет"
            value={<><PriorityFlag priority={task.priority} size={12} />{PRIORITY_LABEL[task.priority]}</>}
          />
          <FieldRow
            label="Срок"
            value={task.dueDate
              ? <>{dueLabel(task.dueDate)}{task.dueTime ? ` ${task.dueTime}` : ''}{task.reminderMinutes != null ? ` · ${reminderLabel(task.reminderMinutes)}` : ''}{task.recurrence ? ` · ${recurrenceLabel(task.recurrence)}` : ''}</>
              : 'Без срока'}
          />
          {task.featureId && <FieldRow label="Фича" value={featureTitle ?? '—'} />}
          {/* Читателю (ro) onAssign не отдаём: «Назначить» не рендерится, форма правки не откроется */}
          {task.assigneeUserId && (
            <FormerAssigneeLine projectId={task.projectId} assigneeUserId={task.assigneeUserId} onAssign={ro ? undefined : () => setEditing(true)} />
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 22 }}>
          <HeaderChip>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[task.status], flexShrink: 0 }} />
            {STATUS_LABEL[task.status]}
          </HeaderChip>
          <HeaderChip>
            <PriorityFlag priority={task.priority} size={12} />
            {PRIORITY_LABEL[task.priority]}
          </HeaderChip>
          {task.dueDate && <DueChip task={task} withTime fontSize={12.5} />}
          {task.dueDate && task.reminderMinutes != null && (
            <HeaderChip>
              <Bell size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.warning} style={{ flexShrink: 0 }} />
              {reminderLabel(task.reminderMinutes)}
            </HeaderChip>
          )}
          {task.recurrence && (
            <HeaderChip>
              <Repeat size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.info} style={{ flexShrink: 0 }} />
              {recurrenceLabel(task.recurrence)}
            </HeaderChip>
          )}
          {task.assigneeUserId && (
            <>
              <HeaderChip><TaskUserBadge projectId={task.projectId} assigneeUserId={task.assigneeUserId} size={18} /></HeaderChip>
              {/* Читателю (ro) onAssign не отдаём: «Назначить» не рендерится, форма правки не откроется */}
              <FormerAssigneeLine projectId={task.projectId} assigneeUserId={task.assigneeUserId} onAssign={ro ? undefined : () => setEditing(true)} />
            </>
          )}
          {task.assignee && !task.assigneeUserId && (
            <HeaderChip>
              {task.assignee === 'claude' ? <ClaudeBadge size={17} /> : <MeBadge size={17} />}
              {task.assignee === 'claude' ? 'AI' : 'Я'}
            </HeaderChip>
          )}
          {/* Персона-исполнитель: от чьего лица работает Claude */}
          {task.personaId && (
            <HeaderChip>
              <TaskPersonaBadge personaId={task.personaId} size={17} />
            </HeaderChip>
          )}
        </div>
      )}
      <CreatedByLine projectId={task.projectId} createdByUserId={task.createdByUserId} createdAt={task.createdAt} />

      {/* Описание */}
      {task.description && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Что нужно сделать</SectionLabel>
          <MarkdownViewer content={task.description} />
        </div>
      )}

      {/* Подзадачи */}
      {task.subtasks.length > 0 && (
        <div style={{ marginBottom: 26 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <SectionLabel>Подзадачи</SectionLabel>
            <span style={{ fontFamily: FONT.sans, fontSize: 12, color: C.textMuted, flexShrink: 0 }}>
              {doneSubs}/{task.subtasks.length}
            </span>
            <div style={{ flex: 1, height: 5, background: C.bgSelected, borderRadius: 3, overflow: 'hidden' }}>
              <div style={{
                height: '100%', width: `${(doneSubs / task.subtasks.length) * 100}%`,
                background: C.success, borderRadius: 3, transition: 'width 0.2s',
              }} />
            </div>
          </div>
          <div style={{ background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, overflow: 'hidden' }}>
            {task.subtasks.map((s, i) => (
              <div
                key={s.id}
                onClick={() => toggleSubtask(s.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 11,
                  padding: '12px 15px', cursor: ro ? 'default' : 'pointer',
                  borderBottom: i < task.subtasks.length - 1 ? `1px solid ${C.borderLight}` : 'none',
                }}
              >
                <SubtaskCheck done={s.isDone} />
                <span style={{
                  fontFamily: FONT.sans, fontSize: 14,
                  color: s.isDone ? C.textMuted : C.textPrimary,
                  textDecoration: s.isDone ? 'line-through' : 'none',
                }}>
                  {s.title}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Результат — Markdown-итог выполнения (прикрепляет исполнитель) */}
      {task.resultMarkdown && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Результат</SectionLabel>
          <div style={{
            background: C.bgWhite, border: `1px solid ${C.borderLight}`,
            borderRadius: R.xl, padding: '14px 18px',
          }}>
            <MarkdownViewer content={task.resultMarkdown} />
          </div>
        </div>
      )}

      {/* Шаги воспроизведения дефекта. Показываем только если kind=defect и есть Repro:
          переключение дефекта в обычную задачу прячет блок, данные на бэке остаются */}
      {task.kind === 'defect' && task.repro && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Шаги воспроизведения</SectionLabel>
          <div style={{
            background: C.bgWhite, border: `1px solid ${C.borderLight}`,
            borderRadius: R.xl, padding: '14px 18px', fontSize: 14,
          }}>
            <div style={{ fontFamily: FONT.sans, whiteSpace: 'pre-wrap', color: C.textPrimary, lineHeight: 1.5 }}>
              {task.repro.steps}
            </div>
            {(task.repro.expected || task.repro.actual) && (
              <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.borderLight}` }}>
                {task.repro.expected && (
                  <div style={{ marginBottom: task.repro.actual ? 10 : 0 }}>
                    <div style={{
                      fontFamily: FONT.sans, fontSize: 11, fontWeight: 700,
                      color: C.textMuted, textTransform: 'uppercase', letterSpacing: '0.06em',
                      marginBottom: 4,
                    }}>
                      Ожидалось
                    </div>
                    <div style={{
                      fontFamily: FONT.sans, fontSize: 13, color: C.textSecondary,
                      whiteSpace: 'pre-wrap', lineHeight: 1.4,
                    }}>
                      {task.repro.expected}
                    </div>
                  </div>
                )}
                {task.repro.actual && (
                  <div>
                    <div style={{
                      fontFamily: FONT.sans, fontSize: 11, fontWeight: 700,
                      color: C.textMuted, textTransform: 'uppercase', letterSpacing: '0.06em',
                      marginBottom: 4,
                    }}>
                      Получилось
                    </div>
                    <div style={{
                      fontFamily: FONT.sans, fontSize: 13, color: C.textSecondary,
                      whiteSpace: 'pre-wrap', lineHeight: 1.4,
                    }}>
                      {task.repro.actual}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Вердикт проверки дефекта. Автор — персона (PersonaId != null) либо человек.
          Без Verification блок скрыт: для закрытого дефекта он обязателен (DefectRules),
          но пока дефект в работе, вердикт может быть ещё не выставлен */}
      {task.kind === 'defect' && task.verification && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Вердикт проверки</SectionLabel>
          <DefectVerificationBlock task={task} />
        </div>
      )}

      {/* Строка «Предгейт»: только у шага/доработки (роль проверяет сам компонент) */}
      <PregateLine task={task} />

      {/* Критерии приёмки: без acceptance секции нет. Мобила — флажками 56 (Х4),
          десктоп — AcceptanceBlock с текстами свидетельств */}
      {(task.acceptance?.length ?? 0) > 0 && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Критерии приёмки</SectionLabel>
          {isMobile ? <AcceptanceRows task={task} /> : <AcceptanceBlock task={task} />}
        </div>
      )}

      {/* Метки */}
      {task.labels.length > 0 && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Метки</SectionLabel>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7 }}>
            {task.labels.map(l => <LabelChip key={l} label={l} fontSize={12} />)}
          </div>
        </div>
      )}

      {/* Связанная сессия (чат Claude-исполнителя). S2d-4b (К5): чужой приватный чат бэк
          маскирует — linkedSessionId null, рядом форма linkedChat: нейтральная подпись
          без кнопки перехода и без id (тот же блок, что и карточка видимого чата, но
          неактивный: bgPanel вместо bgWhite, без шеврона и курсора). */}
      {task.linkedSessionId ? (
        isMobile ? (
          /* Х4: мобила — главное действие экрана, кнопка 48 во всю ширину
             (screens-project.md `ptask`: «Открыть чат исполнителя») */
          <div style={{ marginBottom: 22 }}>
            <Button
              variant="ghostFilled"
              size="lg"
              fullWidth
              onClick={() => onOpenSession?.(task.linkedSessionId!)}
              leftIcon={<MessageCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            >
              Открыть чат исполнителя
            </Button>
          </div>
        ) : (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Связанная сессия</SectionLabel>
          <button
            onClick={() => onOpenSession?.(task.linkedSessionId!)}
            style={{
              display: 'flex', alignItems: 'center', gap: 11,
              width: '100%', boxSizing: 'border-box', textAlign: 'left',
              padding: '11px 14px', cursor: onOpenSession ? 'pointer' : 'default',
              background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
            }}
          >
            <div style={{
              width: 34, height: 34, borderRadius: R.lg, flexShrink: 0,
              background: C.infoBg,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <MessageCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.info} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 700, color: C.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {linkedSession?.name || 'Диалог'}
              </div>
              <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted }}>Открыть диалог</div>
            </div>
            <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
          </button>
        </div>
        )
      ) : task.linkedChat ? (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Связанная сессия</SectionLabel>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 11,
            width: '100%', boxSizing: 'border-box',
            padding: '11px 14px',
            background: C.bgPanel, border: `1px solid ${C.border}`, borderRadius: R.xl,
          }}>
            <div style={{
              width: 34, height: 34, borderRadius: R.lg, flexShrink: 0,
              background: C.bgSelected,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <MessageCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} />
            </div>
            <div style={{ flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 700, color: C.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {task.linkedChat.title || PRIVATE_CHAT_LABEL}
            </div>
          </div>
        </div>
      ) : null}

      {/* Файлы (только у проектных задач) */}
      {project && task.linkedFiles.length > 0 && (
        <div style={{ marginBottom: 26 }}>
          <SectionLabel style={{ marginBottom: 10 }}>Файлы</SectionLabel>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {task.linkedFiles.map(f => (
              <button
                key={f}
                onClick={() => onOpenFile?.(f)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  width: '100%', boxSizing: 'border-box', textAlign: 'left',
                  padding: '10px 13px', cursor: onOpenFile ? 'pointer' : 'default',
                  background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
                }}
              >
                <ExtBadge filename={f} />
                <span style={{ fontFamily: FONT.mono, fontSize: 13, color: C.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {f}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  // === Мобила: полноэкранно, статус-сегмент закреплён снизу ===
  if (isMobile) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden', background: C.bgMain }}>
        {/* Шапка каркаса Г «вложенный»: назад 40×40 + название FS.md + подзаголовок FS.xs + цели */}
        <MobileToolbarHeader
          onBack={onBack ?? (() => {})}
          backLabel="Назад к списку"
          title={
            <span style={{ textDecoration: task.status === 'done' ? 'line-through' : 'none' }}>{task.title}</span>
          }
          // Х4: шапка вложенного экрана — «назад», название, колонка (строки полей — под шапкой)
          subtitle={project
            ? `Колонка: ${currentColumnName} · ${STATUS_LABEL[task.status]}`
            : STATUS_LABEL[task.status]}
          actions={(
            <>
              {/* Дефект 4c4645e2: пришли с страницы фичи — тот же чип возврата, что в шапке чата. */}
              <FeatureBackChip taskId={task.id} projectId={project?.id ?? null} isCompact />
              {chatContextButton}
              {executeButton}
              {editButton}
              {/* M2-W2T: удаление — тап в шапке (как на десктопе), не за удержанием
                  и не только через форму правки; гейт тот же canDeleteTask */}
              {canDelete && (
                <IconButton size="md" tone="danger" onClick={() => setConfirmDelete(true)} title="Удалить задачу">
                  <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </IconButton>
              )}
            </>
          )}
        />

        <div style={{ flex: 1, overflowY: 'auto' }}>{content}</div>

        {/* Статус — закреплён снизу */}
        <div style={{
          flexShrink: 0, padding: '10px 16px',
          paddingBottom: 'calc(10px + env(safe-area-inset-bottom))',
          borderTop: `1px solid ${C.divider}`, background: C.bgMain,
        }}>
          <SectionLabel style={{ marginBottom: 8 }}>Статус задачи</SectionLabel>
          <StatusSegment status={task.status} onSelect={setStatus} deniedTitle={deniedTitle} mobile />
        </div>

        {deleteConfirmModal}{closeUncheckedDialog}

        {/* Х4: шторка «Переместить в…» в половину; выбор закрывает её и даёт тост */}
        {moveOpen && project && (
          <MoveToColumnSheet task={task} columns={boardColumns} onClose={() => setMoveOpen(false)} />
        )}
      </div>
    );
  }

  // === Десктоп/планшет: шапка-тулбар (как в чате) + центр + «Статус» ===
  // Широкая панель — рельс справа, узкая (модалка, боковая зона) — сегмент под шапкой.
  return (
    <div ref={paneRef} style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden', background: C.bgMain }}>
      {/* Шапка — как тулбар чата: название/мета слева, действия справа */}
      <Toolbar>
        {headerTitleBlock}
        {/* Дефект 4c4645e2: пришли с страницы фичи — тот же чип возврата, что в шапке чата. */}
        <FeatureBackChip taskId={task.id} projectId={project?.id ?? null} />
        {chatContextButton}
        {executeButton}
        {editButton}
        {canDelete && (
          <IconButton size="md" tone="danger" onClick={() => setConfirmDelete(true)} title="Удалить задачу">
            <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </IconButton>
        )}
        {onClose && (
          <IconButton size="md" onClick={onClose} title="Закрыть">
            <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </IconButton>
        )}
      </Toolbar>

      {/* Узкая панель: статус полосой под шапкой — рельс здесь съел бы треть ширины */}
      {narrowPane && (
        <div style={{
          flexShrink: 0, padding: `${SP.sm}px ${SP.lg}px`,
          borderBottom: `1px solid ${C.divider}`, background: C.bgMain,
        }}>
          <StatusSegment status={task.status} onSelect={setStatus} deniedTitle={deniedTitle} />
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {/* Центральная колонка */}
        <div style={{ flex: 1, minWidth: 0, overflowY: 'auto' }}>{content}</div>

        {/* Правая колонка «Статус» — только на широкой панели */}
        {!narrowPane && (
          <div style={{
            width: 264, flexShrink: 0, boxSizing: 'border-box',
            borderLeft: `1px solid ${C.borderLight}`,
            padding: '20px 22px', overflowY: 'auto',
          }}>
            <SectionLabel style={{ marginBottom: 12 }}>Статус</SectionLabel>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              {STATUS_SEQUENCE.map(statusRailButton)}
            </div>
          </div>
        )}
      </div>

      {deleteConfirmModal}{closeUncheckedDialog}
    </div>
  );
}

// Блок «Вердикт проверки» с шапкой автора: персона → аватар + подпись, человек → «Я».
// Данные вердикта присылает бэк (Verification.PersonaId из сессии проверки), карточка
// дефекта только показывает. Загружаем персону по id и через personaLabel собираем
// строку автора
function DefectVerificationBlock({ task }: { task: Task }) {
  const verification = task.verification!;
  useEffect(() => { void ensurePersonasLoaded(); }, []);
  const personaId = verification.personaId ?? null;
  const persona = personaId ? getPersonaById(personaId) : null;
  const authorLabel = persona ? personaLabel(persona) : 'Проверено человеком';
  const verifiedAtLabel = verification.verifiedAt
    ? new Date(verification.verifiedAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';
  return (
    <div style={{
      background: C.bgWhite, border: `1px solid ${C.borderLight}`,
      borderRadius: R.xl, padding: '14px 18px',
    }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, marginBottom: verification.notes ? 10 : 0,
      }}>
        {persona ? (
          <TaskPersonaBadge personaId={persona.id} size={20} />
        ) : (
          <div style={{
            width: 20, height: 20, borderRadius: '50%',
            background: C.bgPanel, border: `1px solid ${C.border}`,
            color: C.textSecondary, fontSize: FS.xs - 1, fontWeight: 700, fontFamily: FONT.sans,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}>я</div>
        )}
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{
            fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textPrimary,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {authorLabel}
          </div>
          {verifiedAtLabel && (
            <div style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted, marginTop: 1 }}>
              {verifiedAtLabel}
            </div>
          )}
        </div>
      </div>
      {verification.notes && (
        <div style={{
          fontFamily: FONT.sans, fontSize: FS.base, color: C.textPrimary,
          paddingTop: 10, borderTop: `1px solid ${C.borderLight}`,
          whiteSpace: 'pre-wrap', lineHeight: 1.45,
        }}>
          {verification.notes}
        </div>
      )}
    </div>
  );
}
