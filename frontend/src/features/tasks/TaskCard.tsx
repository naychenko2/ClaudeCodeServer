// Карточка задачи в списках (сайдбар проекта, агенда, список дня в календаре)
//
// Дефекты (волна 2): рядом с флагом приоритета показываем иконку Bug, а в нижней строке
// чипов — плашку «Закрыт без проверки», когда задача закрыта через Outcome=closedWithoutCheck
// (внутренний путь без отдельной Verification). Этим путём обычно снимаются
// дефекты волной командной реализации или авто-правилом заметок.

import { memo, useState } from 'react';
import type { Task } from '../../types';
// Иконки: Bug — дефект (волна 2 фичи карточек дефектов),
// Check/SquareStack — контекстное меню «В контекст чата» (фича chat-context).
// Объединяем импорты обеих веток.
import { Bug, Check, Repeat, SquareStack, Unplug, type LucideIcon } from 'lucide-react';
import { C, FONT, FS, SHADOW } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Badge, Menu, MenuItem } from '../../components/ui';
import { useLongPress } from '../../hooks/useLongPress';
import { deviceWaitDuration, executorStopVisual, isDeviceWaiting, isTerminalStop, projectColor } from '../../lib/tasks';
import { useContextButton } from '../chatContext/useContextButton';
import { AssigneeBadge, DueChip, LabelChip, PriorityFlag, SharedTaskChip, SubtaskCheck } from './bits';
import { TaskPersonaBadge } from './TaskPersonaBadge';
import { TaskUserBadge } from './TaskUserBadge';

interface Props {
  task: Task;
  selected?: boolean;
  onClick: () => void;
  // compact — узкий сайдбар планшета/десктопа: только чип срока в нижней строке
  compact?: boolean;
  // Имя проекта — показывается в кросс-проектных контекстах (календарь)
  projectName?: string;
  // Задача чужого общего проекта — чип «Общие» (календарь)
  shared?: boolean;
  // Имя устройства локального проекта — в плашке «ждёт устройство» (ADR-016)
  deviceName?: string;
  // Минимальная высота строки: мобильные списки строк 56 (screens-hub.md «tasks»).
  // Дефолт — без минимума: десктопные списки остаются как были.
  minHeight?: number;
}

// Плашка состояния исполнителя: тон warning — «стоит и ждёт», danger — «встал насовсем».
// Тон, текст и глиф для терминальной остановки приходят из executorStopVisual (W4-HOLD-F5)
// — здесь только рендер триплета. Глиф по умолчанию Unplug — «связь не поднята», он
// уместен для ожидания устройства; для остановки его явный передаёт функция.
function StateChip({
  tone,
  title,
  icon = Unplug,
  children,
}: {
  tone: 'warning' | 'danger';
  title?: string;
  icon?: LucideIcon;
  children: React.ReactNode;
}) {
  const Icon = icon;
  return (
    <Badge tone={tone} size="xs" title={title} icon={<Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />}>
      {children}
    </Badge>
  );
}

function TaskCardImpl({ task, selected, onClick, compact, projectName, shared, deviceName, minHeight }: Props) {
  const color = projectColor(task.projectId);
  const done = task.status === 'done';
  const doneSubs = task.subtasks.filter(s => s.isDone).length;
  // Дефект: верхний ряд получает Bug-метку; закрытый внутренним путём — доп. плашку
  const isDefect = task.kind === 'defect';
  const closedWithoutCheck = task.outcome === 'closedWithoutCheck';
  // Исполнитель ждёт устройство (запуска ещё не было) либо так его и не дождался
  const deviceWaiting = isDeviceWaiting(task);
  const deviceWaitExpired = !done && task.executorStopReason === 'device_wait_expired';
  // Любая другая терминальная остановка — причина на карточке, а не только в уведомлении бэка
  // (R-HOLD-J2): восстановимые обрывы (сабагент/утечки в пути) сюда не попадают.
  const executorStopped = !done && isTerminalStop(task.executorStopReason) && !deviceWaitExpired;
  // Вид плашки остановки (текст, тон, глиф) — из одной функции (W4-HOLD-F5), а не из
  // параллельных веток: и «не дождалась устройства», и «встал насовсем» берут один триплет.
  const stopVisual = (deviceWaitExpired || executorStopped)
    ? executorStopVisual(task.executorStopReason, deviceName)
    : null;

  // «В контекст чата» (фича chat-context) — контекстным меню карточки: hover-иконку
  // сюда не поставить, правый верхний угол занят значком исполнителя. Меню
  // появляется, только когда открыт чат — в календаре и на доске его не будет
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const chatContext = useContextButton('task', task.id, task.title);
  const longPress = useLongPress(chatContext.available);

  return (
    <div
      onClick={onClick}
      onContextMenu={chatContext.available ? e => {
        e.preventDefault();
        setMenu(new DOMRect(e.clientX, e.clientY, 0, 0));
      } : undefined}
      {...longPress.pressProps(task.id, pt => setMenu(new DOMRect(pt.x, pt.y, 0, 0)))}
      style={{
        display: 'flex', gap: 10,
        minHeight: minHeight ?? undefined,
        background: C.bgWhite,
        border: `1px solid ${selected ? C.accent : C.borderLight}`,
        boxShadow: selected ? `0 0 0 1px ${C.accent}` : SHADOW.card,
        borderRadius: 12,
        padding: '11px 12px',
        cursor: 'pointer',
        transition: 'border-color 0.12s, box-shadow 0.12s',
      }}
    >
      {/* Цветная полоса проекта слева */}
      <div style={{ width: 3, borderRadius: 2, background: color.main, flexShrink: 0, alignSelf: 'stretch' }} />

      <div style={{ flex: 1, minWidth: 0 }}>
        {/* Флаг приоритета + Bug у дефекта + заголовок + исполнитель */}
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 7 }}>
          <span style={{ marginTop: 2, display: 'flex' }}><PriorityFlag priority={task.priority} /></span>
          {isDefect && (
            // Жук-метка дефекта. Тон — нейтральный (textMuted), чтобы не путать с
            // цветом приоритета и не спорить с акцентом; подсказка объясняет символ
            <span
              title="Дефект"
              aria-label="Дефект"
              style={{
                marginTop: 2, display: 'inline-flex', alignItems: 'center',
                color: C.textMuted, flexShrink: 0,
              }}
            >
              <Bug size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </span>
          )}
          <span style={{
            flex: 1, minWidth: 0,
            fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, lineHeight: 1.35,
            color: done ? C.textMuted : C.textPrimary,
            textDecoration: done ? 'line-through' : 'none',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {task.title}
          </span>
          {/* Значок Claude/Я — только когда исполнитель не персона (персона
              переезжает в нижнюю строку чипов, чтобы не теснить заголовок) */}
          {!task.personaId && !task.assigneeUserId && (
            <AssigneeBadge assignee={compact && task.assignee === 'me' ? undefined : task.assignee} />
          )}
        </div>

        {/* Нижняя строка: чипы + доп. плашка «Закрыт без проверки» для дефектов,
            снятых по Outcome=closedWithoutCheck (без отдельного Verification) */}
        {(task.personaId || task.assigneeUserId || task.dueDate || closedWithoutCheck || deviceWaiting || deviceWaitExpired || executorStopped || (!compact && (task.subtasks.length > 0 || task.labels.length > 0)) || projectName || shared) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
            {shared && <SharedTaskChip />}
            {task.personaId && <TaskPersonaBadge personaId={task.personaId} />}
            {task.assigneeUserId && <TaskUserBadge projectId={task.projectId} assigneeUserId={task.assigneeUserId} />}
            {deviceWaiting && (
              <StateChip tone="warning" title={task.deviceWaitReason ?? 'Устройство проекта не в сети — задача запустится, когда оно выйдет на связь'}>
                {deviceName ? `Ждёт устройство «${deviceName}»` : 'Ждёт устройство проекта'} · {deviceWaitDuration(task.deviceWaitSince!)}
              </StateChip>
            )}
            {deviceWaitExpired && (
              <StateChip tone={stopVisual!.tone} icon={stopVisual!.icon} title={stopVisual!.text}>
                Не запускалась: устройство не в сети
              </StateChip>
            )}
            {executorStopped && (
              // Причина — сам текст плашки, а не подсказка по ховеру: фраза переносится
              // внутри чипа (Badge обрезал бы её многоточие на узкой карточке).
              // Тон, текст и глиф — из executorStopVisual: пауза фичи — предупреждение
              // и глиф Pause (W4-HOLD-F4/F5), остальное — danger и глиф по причине.
              <StateChip tone={stopVisual!.tone} icon={stopVisual!.icon}>
                <span style={{ whiteSpace: 'normal' }}>
                  {stopVisual!.text}
                </span>
              </StateChip>
            )}
            <DueChip task={task} />
            {/* Плашка «Закрыт без проверки»: тот же danger-bg, что у горящего срока,
                приглушённый (только цвет dangerText на прозрачной подложке), чтобы
                не выглядеть как «что-то сломалось» — это просто факт пути */}
            {closedWithoutCheck && (
              <span
                title={isDefect ? 'Дефект снят внутренним путём — без отдельной проверки' : 'Закрыто без проверки по явной пометке — свидетельств по критериям нет'}
                style={{
                  display: 'inline-flex', alignItems: 'center',
                  fontFamily: FONT.sans, fontSize: 11, fontWeight: 600,
                  color: C.dangerText,
                  background: C.dangerBg,
                  border: `1px solid ${C.dangerBorder}`,
                  padding: '2px 7px', borderRadius: 6, whiteSpace: 'nowrap',
                }}
              >
                {isDefect ? 'Закрыт без проверки' : 'Закрыто без проверки'}
              </span>
            )}
            {task.recurrence && (
              <Repeat size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
            )}
            {!compact && task.subtasks.length > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <SubtaskCheck done={false} size={12} />
                <span style={{ fontFamily: FONT.sans, fontSize: 11, color: C.textMuted }}>
                  {doneSubs}/{task.subtasks.length}
                </span>
              </span>
            )}
            {!compact && task.labels.map(l => <LabelChip key={l} label={l} />)}
            {projectName && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontFamily: FONT.sans, fontSize: 11, fontWeight: 600, color: C.textSecondary }}>
                <span style={{ width: 7, height: 7, borderRadius: '50%', background: color.main, flexShrink: 0 }} />
                {projectName}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Меню рисуется порталом, но React-события всплывают по ДЕРЕВУ КОМПОНЕНТОВ —
          без гашения клик по пункту доходил бы до карточки и открывал задачу */}
      {menu && (
        <span onClick={e => e.stopPropagation()}>
          <Menu anchor={menu} minWidth={200} maxHeight={120} onClose={() => setMenu(null)}>
            <MenuItem
              icon={chatContext.inContext
                ? <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                : <SquareStack size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              label={chatContext.title}
              onClick={() => { setMenu(null); chatContext.toggle(); }}
            />
          </Menu>
        </span>
      )}
    </div>
  );
}

// memo: стор задач отдаёт новый массив на каждое task_changed, но ссылки неизменённых
// задач сохраняются (upsert), поэтому карточки без изменений пропсов не перерисовываются.
// Вызывающий обязан передавать стабильный onClick (useCallback), иначе memo бесполезен.
export const TaskCard = memo(TaskCardImpl);
