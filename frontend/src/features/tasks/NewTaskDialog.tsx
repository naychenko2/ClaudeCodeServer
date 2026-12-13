// Диалог быстрого создания задачи: название, проект, срок, приоритет, исполнитель.
// Остальные поля задаются позже в редактировании.
//
// Дефекты (волна 2): сегмент «Задача | Дефект» в шапке формы и три поля воспроизведения
// (Steps обязателен у дефекта; Expected/Actual опциональны). Steps шлётся целиком —
// бэк заменяет объект Repro, частичный апдейт потерял бы соседние поля (см. CreateTaskDto).

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { DefectRepro, Persona, Project, Task, TaskAssignee, TaskKind, TaskPriority } from '../../types';
import type { FeatureIndexFeature } from '../../types/featureIndex';
import { C, FONT, R } from '../../lib/design';
import { Button, Chip, Field, FieldLabel, Modal, SegmentedControl, TextArea, TextField } from '../../components/ui';
import { api } from '../../lib/api';
import {
  NO_PROJECT_COLOR, NO_PROJECT_LABEL, PRIORITY_LABEL, PRIORITY_ORDER,
  addDaysIso, createTask, projectColor, todayIso,
} from '../../lib/tasks';
import { showToast } from '../../lib/toast';
import { getMeSnapshot } from '../../lib/defaultPersona';
import { useIsMobile } from '../../lib/breakpoints';
import { personaLabel } from '../../lib/personaDisplay';
import { PriorityFlag } from './bits';
import { ExecutorPicker } from './ExecutorPicker';
import { DueDatePicker } from './DueDatePicker';

// Срок чипами мобильной шторки (макет project.html#newtask): сегодня/завтра/
// на неделе/без срока. «На неделе» — +7 дней: у задачи один срок, а не диапазон.
const MOBILE_DUE_PRESETS: { key: string; label: string; date: () => string | null }[] = [
  { key: 'today', label: 'Сегодня', date: () => todayIso() },
  { key: 'tomorrow', label: 'Завтра', date: () => addDaysIso(todayIso(), 1) },
  { key: 'week', label: 'На неделе', date: () => addDaysIso(todayIso(), 7) },
  { key: 'none', label: 'Без срока', date: () => null },
];

// Строка «ключ — значение» мобильной шторки (Х3, screens-project.md «newtask»):
// подпись слева, значение справа, шеврон — строка раскрывает контрол выбора.
// Цель 48 (тач-цель каркаса Г).
function KvRow({ label, value, open, onToggle }: {
  label: string; value: string; open: boolean; onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      style={{
        display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48,
        padding: '10px 2px', background: 'transparent', border: 'none',
        borderBottom: `1px solid ${C.borderLight}`, cursor: 'pointer', textAlign: 'left',
      }}
    >
      <span style={{ fontFamily: FONT.sans, fontSize: 12.5, color: C.textMuted, flexShrink: 0 }}>{label}</span>
      <span style={{
        flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: 13.5, fontWeight: 600,
        color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {value}
      </span>
      <ChevronDown
        size={16}
        strokeWidth={2}
        color={C.textMuted}
        style={{ flexShrink: 0, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}
      />
    </button>
  );
}

// Стиль пункта раскрытой строки «ключ — значение» (список фич)
function kvOptionStyle(active: boolean): React.CSSProperties {
  return {
    display: 'flex', alignItems: 'center', width: '100%', minHeight: 44, padding: '8px 10px',
    borderRadius: R.md, border: 'none', textAlign: 'left', cursor: 'pointer',
    background: active ? C.accentLight : 'transparent',
    fontFamily: FONT.sans, fontSize: 13, fontWeight: 600, color: C.textHeading,
  };
}

interface Props {
  // Название по умолчанию — когда задача заводится ПО поводу (разбор инцидента
  // телеметрии): человек всё равно правит его перед созданием
  defaultTitle?: string;
  // Проект, выбранный по умолчанию (контекст воркспейса или фильтра календаря)
  defaultProjectId?: string;
  // Срок по умолчанию (быстрое создание на день из календаря)
  defaultDueDate?: string;
  // Персона-исполнитель по умолчанию (открыто из вкладки «Задачи» персоны:
  // «Поручить задачу») — предзаполняет исполнителя, assignee станет claude
  defaultPersonaId?: string;
  // Подпись кнопки «создать и открыть редактор» (в календаре — «Подробнее»)
  configureLabel?: string;
  // configure=true — открыть карточку сразу в редактировании
  onCreated: (task: Task, configure: boolean) => void;
  onClose: () => void;
}

export function NewTaskDialog({ defaultTitle, defaultProjectId, defaultDueDate, defaultPersonaId, configureLabel = 'Создать и настроить', onCreated, onClose }: Props) {
  const isMobile = useIsMobile();
  const [title, setTitle] = useState(defaultTitle ?? '');
  // Описание (мобильная шторка, Х3): в десктоп-модалке поля нет — задаётся в карточке
  const [description, setDescription] = useState('');
  // Фича (эпик), к которой относится задача: строка «ключ — значение» мобильной
  // шторки; бэк принимает FeatureId при создании (TaskManager.Create)
  const [featureId, setFeatureId] = useState<string | null>(null);
  // Раскрытая строка «ключ — значение» мобильной шторки
  const [openKv, setOpenKv] = useState<null | 'project' | 'executor' | 'feature'>(null);
  // Имена для строк «ключ — значение»: персона-исполнитель и эпик фичи
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [epics, setEpics] = useState<FeatureIndexFeature[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  // null = «Личное» (задача вне проекта) — дефолт, когда открыто не из проекта
  const [projectId, setProjectId] = useState<string | null>(defaultProjectId ?? null);
  const [priority, setPriority] = useState<TaskPriority>('medium');
  // Персона-исполнитель ⇒ assignee=claude (иначе по умолчанию «Я»)
  const [assignee, setAssignee] = useState<TaskAssignee>(defaultPersonaId ? 'claude' : 'me');
  const [personaId, setPersonaId] = useState(defaultPersonaId ?? '');
  const [dueDate, setDueDate] = useState<string | null>(defaultDueDate ?? null);
  const [dueTime, setDueTime] = useState<string | null>(null);
  // Какая из кнопок создаёт: 'plain' — просто создать, 'configure' — создать и настроить
  const [saving, setSaving] = useState<null | 'plain' | 'configure'>(null);
  const [error, setError] = useState<string | null>(null);
  // Вид карточки: обычная задача или дефект. У дефекта добавляются три поля
  // воспроизведения (Steps обязателен, Expected/Actual опциональны).
  const [kind, setKind] = useState<TaskKind>('task');
  const [steps, setSteps] = useState('');
  const [expected, setExpected] = useState('');
  const [actual, setActual] = useState('');

  useEffect(() => {
    api.projects.list().then(setProjects).catch(() => {});
  }, []);

  // Мобильная шторка: строки «Исполнитель» и «Фича» показывают значения — нужны
  // имена персоны и эпика. Догружаем только на мобиле: десктоп-модалка подписей не просит.
  useEffect(() => {
    if (!isMobile) return;
    let alive = true;
    api.personas.list({ scope: 'context', projectId: projectId ?? undefined })
      .then(list => { if (alive) setPersonas(list); })
      .catch(() => { if (alive) setPersonas([]); });
    return () => { alive = false; };
  }, [isMobile, projectId]);

  useEffect(() => {
    if (!isMobile) return;
    // Ребёнок не зовёт индекс фич: GET /api/tasks/features/index — взрослая ручка
    // без [ChildAllowed] (дефект cc43582b) — тот же гейт, что в хуке useFeaturesIndex
    if (getMeSnapshot().isChild) return;
    let alive = true;
    api.tasks.featuresIndex(projectId ?? undefined)
      .then(idx => { if (alive) setEpics(idx.features); })
      .catch(() => { if (alive) setEpics([]); });
    return () => { alive = false; };
  }, [isMobile, projectId]);

  // Проектов может быть много (10+) — чипы одной горизонтальной лентой на всех
  // размерах, проект контекста первым, выбранный подъезжает в видимую зону
  const chipsRef = useRef<HTMLDivElement>(null);
  const orderedProjects = useMemo(() => {
    if (!defaultProjectId) return projects;
    const def = projects.find((p: Project) => p.id === defaultProjectId);
    return def ? [def, ...projects.filter((p: Project) => p.id !== defaultProjectId)] : projects;
  }, [projects, defaultProjectId]);

  useEffect(() => {
    if (projects.length === 0) return;
    chipsRef.current?.querySelector('[data-active="true"]')
      ?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }, [projects.length]);

  // Шаги обязательны только у дефекта при попадании на проверку (гейт бэка), но не
  // для самого создания карточки. Завести дефект должно быть можно мгновенно —
  // иначе человек откладывает описание бага, пока соберёт шаги, и теряет контекст.
  // Подсказка под полем шагов остаётся (см. Field hint у дефектного Steps).
  const canCreate = title.trim().length > 0 && !saving;

  // Двойной тап «Создать» (конкурентность Х3): ref-блокировка синхронная — ловит
  // два тапа в одном тике, до перерендера; state-блокировка (saving) гасит кнопку
  // для пользователя. Без неё двойной тап уводил бы две одинаковые задачи.
  const submittingRef = useRef(false);
  // Шторку могли закрыть, пока создание летело: колбэк и состояние — только живому
  // компоненту («создание после закрытия шторки не открывает её снова», Х3)
  const mountedRef = useRef(true);
  // StrictMode (main.tsx): mount → cleanup → setup. Флаг обязан восстанавливаться
  // в setup-фазе: иначе после remount теряются и onCreated, и обработка ошибки —
  // кнопка «Создать» навсегда остаётся в загрузке (образец — usePaymentReminder.ts)
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const handleCreate = async (configure: boolean) => {
    if (!canCreate || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(configure ? 'configure' : 'plain');
    setError(null);
    try {
      // Repro собираем только у дефекта: пустые строки в expected/actual не шлём,
      // чтобы бэк не хранил мусорные пробелы рядом с шагами
      const repro: DefectRepro | undefined = kind === 'defect'
        ? {
            steps: steps.trim(),
            ...(expected.trim() ? { expected: expected.trim() } : {}),
            ...(actual.trim() ? { actual: actual.trim() } : {}),
          }
        : undefined;
      const task = await createTask(projectId, {
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(featureId ? { featureId } : {}),
        priority, assignee,
        // Персона-исполнитель имеет смысл только у Claude
        personaId: assignee === 'claude' && personaId ? personaId : undefined,
        dueDate: dueDate ?? undefined, dueTime: dueTime ?? undefined,
        ...(kind === 'defect' ? { kind, repro } : {}),
      });
      // Шторки уже нет — колбэк не дёргаем: задача приедет в список событием
      // task_changed, а «создать и настроить» не должно переоткрывать экраны
      if (mountedRef.current) onCreated(task, configure);
    } catch (e) {
      // Отказ (Х3): шторка остаётся, введённый текст цел; на мобиле — тост-ошибка,
      // на десктопе — строка под формой
      if (mountedRef.current) {
        if (isMobile) {
          showToast('Не удалось создать задачу', e instanceof Error ? e.message : 'Сервер отклонил создание', 'error');
        } else {
          setError(e instanceof Error ? e.message : 'Не удалось создать задачу');
        }
        setSaving(null);
      }
    } finally {
      submittingRef.current = false;
    }
  };

  // Шапка модалки сразу даёт понять, открыт расширенный диалог для дефекта
  const isDefect = kind === 'defect';

  // Чипы проектов — одна горизонтальная лента, общая для десктоп-модалки и мобильной
  // шторки (проект контекста первым, выбранный подъезжает в видимую зону)
  const projectChips = (
    <div
      ref={chipsRef}
      className="cc-hide-scrollbar"
      style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 2 }}
    >
      {/* «Личное» — нейтральная опция первой (задача вне проекта) */}
      <Button
        data-active={projectId === null}
        variant={projectId === null ? 'ghostAccent' : 'ghostFilled'}
        size="sm"
        pill
        onClick={() => setProjectId(null)}
        style={{ flexShrink: 0 }}
        leftIcon={<span style={{ width: 8, height: 8, borderRadius: '50%', background: NO_PROJECT_COLOR.main, flexShrink: 0 }} />}
      >
        {NO_PROJECT_LABEL}
      </Button>
      {orderedProjects.map((p: Project) => {
        const active = p.id === projectId;
        const color = projectColor(p.id);
        return (
          <Button
            key={p.id}
            data-active={active}
            variant={active ? 'ghostAccent' : 'ghostFilled'}
            size="sm"
            pill
            onClick={() => setProjectId(p.id)}
            style={{ flexShrink: 0 }}
            leftIcon={<span style={{ width: 8, height: 8, borderRadius: '50%', background: color.main, flexShrink: 0 }} />}
          >
            {p.name}
          </Button>
        );
      })}
    </div>
  );

  // === Мобильная шторка (Х3, screens-project.md «newtask») ===
  // Модалка создания на телефоне — шторка почти на весь экран (Modal на таче уже
  // рендерится через MobileSheet, Ф2): название, описание, срок чипами, исполнитель
  // и фича строками «ключ — значение», «Создать задачу» 48 внизу; без названия
  // кнопка неактивна.
  if (isMobile) {
    const selectedPersona = personaId ? personas.find(p => p.id === personaId) : undefined;
    const executorName = assignee === 'claude'
      ? (selectedPersona ? personaLabel(selectedPersona) : 'AI')
      : 'Я';
    const featureName = featureId
      ? epics.find(e => e.featureId === featureId)?.title ?? 'Фича'
      : 'Без фичи';
    const projectName = projectId
      ? projects.find(p => p.id === projectId)?.name ?? 'Проект'
      : NO_PROJECT_LABEL;
    return (
      <Modal
        title={isDefect ? 'Новый дефект' : 'Новая задача'}
        onClose={onClose}
        footer={
          <Button
            variant="primary" size="md" fullWidth
            disabled={!canCreate}
            loading={saving === 'plain'}
            onClick={() => handleCreate(false)}
            style={{ minHeight: 48 }}
          >
            Создать задачу
          </Button>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Название */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <FieldLabel>Название</FieldLabel>
            <TextField value={title} onChange={setTitle} placeholder="Что нужно сделать?" />
          </div>

          {/* Описание */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <FieldLabel>Описание</FieldLabel>
            <TextArea
              value={description}
              onChange={setDescription}
              placeholder="Подробности, критерии приёмки"
              autoGrow minHeight={88} maxHeight={220}
            />
          </div>

          {/* Срок — чипами вместо календаря (макет project.html#newtask) */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <FieldLabel>Срок</FieldLabel>
            <div className="cc-hide-scrollbar" style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 2 }}>
              {MOBILE_DUE_PRESETS.map(p => (
                <span key={p.key} style={{ flexShrink: 0, display: 'inline-flex' }}>
                  <Chip
                    touch
                    isMobile
                    selected={dueDate === p.date()}
                    onClick={() => { setDueDate(p.date()); setDueTime(null); }}
                  >
                    {p.label}
                  </Chip>
                </span>
              ))}
            </div>
          </div>

          {/* Строки «ключ — значение»: проект, исполнитель, фича. Проект — из хаба
              (иначе задача всегда уходила бы в «Личное»); из проекта он зафиксирован,
              но строка остаётся — видно, куда ляжет задача. */}
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <KvRow
              label="Проект" value={projectName} open={openKv === 'project'}
              onToggle={() => setOpenKv(openKv === 'project' ? null : 'project')}
            />
            {openKv === 'project' && <div style={{ padding: '10px 0 6px' }}>{projectChips}</div>}

            <KvRow
              label="Исполнитель" value={executorName} open={openKv === 'executor'}
              onToggle={() => setOpenKv(openKv === 'executor' ? null : 'executor')}
            />
            {openKv === 'executor' && (
              <div style={{ padding: '10px 0 6px' }}>
                <ExecutorPicker
                  assignee={assignee}
                  personaId={personaId || null}
                  projectId={projectId}
                  onChange={v => { setAssignee(v.assignee); setPersonaId(v.personaId ?? ''); }}
                />
              </div>
            )}

            <KvRow
              label="Фича" value={featureName} open={openKv === 'feature'}
              onToggle={() => setOpenKv(openKv === 'feature' ? null : 'feature')}
            />
            {openKv === 'feature' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '8px 0 6px' }}>
                <button type="button" onClick={() => { setFeatureId(null); setOpenKv(null); }} style={kvOptionStyle(featureId === null)}>
                  Без фичи
                </button>
                {epics.map(e => (
                  <button key={e.featureId} type="button" onClick={() => { setFeatureId(e.featureId); setOpenKv(null); }} style={kvOptionStyle(featureId === e.featureId)}>
                    {e.title}
                  </button>
                ))}
              </div>
            )}
          </div>

          {error && (
            <div style={{ fontFamily: FONT.sans, fontSize: 12.5, color: C.danger }}>{error}</div>
          )}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={isDefect ? 'Новый дефект' : 'Новая задача'}
      onClose={onClose}
      width={520}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Отмена</Button>
          <Button variant="secondary" disabled={!canCreate} loading={saving === 'configure'} onClick={() => handleCreate(true)}>
            {configureLabel}
          </Button>
          <Button variant="primary" disabled={!canCreate} loading={saving === 'plain'} onClick={() => handleCreate(false)}>
            Создать
          </Button>
        </>
      }
    >
      {/* Тип карточки: задача/дефект. Дефолт — задача, переключение раскрывает три поля ниже */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <SegmentedControl<TaskKind>
          value={kind}
          onChange={setKind}
          options={[
            { value: 'task', label: 'Задача' },
            { value: 'defect', label: 'Дефект' },
          ]}
        />
      </div>

      {/* Название */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <FieldLabel>Название</FieldLabel>
        <TextField value={title} onChange={setTitle} placeholder="Что нужно сделать?" autoFocus onEnter={() => handleCreate(false)} />
      </div>

      {/* Поля дефекта. Steps обязателен — бэк отвергнет дефект без него в ревью-колонке,
          UI гейтит кнопку через canCreate. Expected/Actual — пояснения автора/наблюдателя */}
      {isDefect && (
        <>
          <Field
            label="Шаги воспроизведения"
            hint="Необязательно при создании. Бэк попросит шаги при попадании дефекта в колонку проверки."
          >
            <TextArea
              value={steps}
              onChange={setSteps}
              placeholder="1. Открыть…&#10;2. Нажать…&#10;3. Видно:…"
              autoGrow minHeight={92} maxHeight={240}
            />
          </Field>
          <Field
            label="Ожидаемо"
            hint="Что должно было случиться. Необязательно."
          >
            <TextArea
              value={expected}
              onChange={setExpected}
              placeholder="Какое поведение считается правильным"
              autoGrow minHeight={64} maxHeight={200}
            />
          </Field>
          <Field
            label="Фактически"
            hint="Что случилось вместо этого. Необязательно."
          >
            <TextArea
              value={actual}
              onChange={setActual}
              placeholder="Чем наблюдение отличается от ожидаемого"
              autoGrow minHeight={64} maxHeight={200}
            />
          </Field>
        </>
      )}

      {/* Проект */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <FieldLabel>Проект</FieldLabel>
        {/* Одна горизонтальная лента: 10+ проектов не распирают форму.
            Чипы — через ui/Button pill-формы: цветная точка слева, активный — accent. */}
        {projectChips}
      </div>

      {/* Срок — как в редакторе: чипы + календарик с временем */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <FieldLabel>Срок</FieldLabel>
        <DueDatePicker
          dueDate={dueDate}
          dueTime={dueTime}
          onChange={(d, t) => { setDueDate(d); setDueTime(t); }}
        />
      </div>

      {/* Приоритет — четыре квадратные кнопки (контрол из ui/Button). Активный — accent */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <FieldLabel>Приоритет</FieldLabel>
        <div style={{ display: 'flex', gap: 7 }}>
          {PRIORITY_ORDER.map((p: TaskPriority) => {
            const active = p === priority;
            return (
              <Button
                key={p}
                variant={active ? 'ghostAccent' : 'ghostFilled'}
                size="sm"
                title={PRIORITY_LABEL[p]}
                onClick={() => setPriority(p)}
                style={{
                  width: 36, height: 36, padding: 0, minHeight: 36,
                  borderRadius: R.lg,
                }}
                leftIcon={<PriorityFlag priority={p} size={15} />}
              >
                {''}
              </Button>
            );
          })}
        </div>
      </div>

      {/* Исполнитель — единый пикер (Я / Claude / персона) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <FieldLabel>Исполнитель</FieldLabel>
        <ExecutorPicker
          assignee={assignee}
          personaId={personaId || null}
          projectId={projectId}
          onChange={v => { setAssignee(v.assignee); setPersonaId(v.personaId ?? ''); }}
        />
      </div>

      {error && (
        <div style={{ fontFamily: FONT.sans, fontSize: 12.5, color: C.danger }}>{error}</div>
      )}
    </Modal>
  );
}
