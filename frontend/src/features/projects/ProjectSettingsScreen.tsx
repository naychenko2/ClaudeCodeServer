// Настройки проекта экраном (П8, screens-project.md `psettings`, `pmodels`, `pusage`, `pick`):
// модалка EditDialog на телефоне становится экраном со своим «назад». Состав по макету
// project.html: поля «Название» (44) и «Папка» (только чтение), строки «ключ — значение»
// (значок, группа/сфера, промпт), переключатели поведения, входы в модели и расход и
// последним, красным, «Удалить проект» с диалогом. Секции — существующие: ProjectIconSection
// (шторкой), ProjectMapSection и ProjectSyncToggle (в потоке). Четыре состояния: данные,
// пусто (локальный проект), загрузка, ошибка с «Повторить».
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { BarChart3, Check, ChevronRight, Cpu, Settings, Trash2, Workflow } from 'lucide-react';
import { ProjectFeature, type Project, type ProjectGroup } from '../../types';
import { api } from '../../lib/api';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button, EmptyState, Field, Modal, SegmentedControl, TextArea, TextField, Toggle } from '../../components/ui';
import { MobileSheet } from '../../components/ui/MobileSheet';
import { MobileToolbarHeader } from '../../components/Toolbar';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { useOnline } from '../../hooks/useOnline';
import { isLocalProject, useProjectFeature } from '../../lib/projectCapabilities';
import { FLAGS, useFeature } from '../../lib/featureFlags';
import { showToast } from '../../lib/toast';
import { useMe } from '../../lib/defaultPersona';
import { ProjectModelsScreen } from '../../components/ModelTierPicker';
import { WorkflowTemplatesEditor } from '../workflowTemplates/WorkflowTemplatesEditor';
import { canWriteProjectTemplates } from '../workflowTemplates/workflowEditorLogic';
import { ProjectIconSection } from './ProjectIconSection';
import { ProjectMapSection } from './dialogs/ProjectMapSection';
import { ProjectSyncToggle } from '../../components/ProjectSyncToggle';
import { DeleteDialog } from './dialogs/DeleteDialog';
import { invalidateProjectsCache } from './useAllProjects';
import { SpendTilesMobile } from '../spend/SpendTilesMobile';
import { SPEND_PERIODS, fmtTok, nodeName, periodRange } from '../spend/spendModel';
import { spendQuery } from '../../lib/spendContract';
import type { SpendOverviewResponse } from '../spend/types';
import { useSpendTokenMode } from 'aihome_shell/kit';

// Подпись-капс секции (как .cap макета project.html)
function Cap({ children }: { children: string }) {
  return (
    <div style={{
      fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em',
      textTransform: 'uppercase', fontFamily: FONT.sans,
    }}>{children}</div>
  );
}

// Строка-карточка списка: разделители вместо отдельных карточек (приём EditDialog)
function ListCard({ children }: { children: ReactNode }) {
  return (
    <div style={{ background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, overflow: 'hidden' }}>
      {children}
    </div>
  );
}

const rowBase: CSSProperties = {
  width: '100%', display: 'flex', alignItems: 'center', gap: SP.md,
  padding: `0 ${SP.lg}px`, border: 'none', background: 'transparent',
  fontFamily: FONT.sans, textAlign: 'left', boxSizing: 'border-box',
};

type View = 'main' | 'models' | 'usage' | 'prompt';

export function ProjectSettingsScreen({ project, onClose, onProjectUpdated, onDeleted }: {
  project: Project;
  onClose: () => void;
  onProjectUpdated: (updated: Project) => void;
  // Удаление подтверждено: воркспейс закрывает экран и уходит из проекта
  onDeleted: () => void;
}) {
  const [view, setView] = useState<View>('main');
  return (
    <div style={{
      position: 'absolute', inset: 0, zIndex: 800, background: C.bgMain,
      display: 'flex', flexDirection: 'column',
    }}>
      {view === 'models'
        ? <ProjectModelsScreen onBack={() => setView('main')} />
        : view === 'usage'
          ? <SettingsUsage project={project} onBack={() => setView('main')} onClose={onClose} />
          : view === 'prompt'
            ? <SettingsPrompt project={project} onBack={() => setView('main')} onProjectUpdated={onProjectUpdated} />
            : (
              <SettingsMain
                project={project}
                onClose={onClose}
                onProjectUpdated={onProjectUpdated}
                onDeleted={onDeleted}
                onOpenModels={() => setView('models')}
                onOpenUsage={() => setView('usage')}
                onOpenPrompt={() => setView('prompt')}
              />
            )}
    </div>
  );
}

// === Главный экран настроек ===
function SettingsMain({ project, onClose, onProjectUpdated, onDeleted, onOpenModels, onOpenUsage, onOpenPrompt }: {
  project: Project;
  onClose: () => void;
  onProjectUpdated: (updated: Project) => void;
  onDeleted: () => void;
  onOpenModels: () => void;
  onOpenUsage: () => void;
  onOpenPrompt: () => void;
}) {
  const online = useOnline();
  const spheresOn = useFeature(FLAGS.spheres);
  const mapAvail = useProjectFeature(project, ProjectFeature.MapHygiene);
  const me = useMe();
  // «Процессы» — полноэкранная модалка с редактором шаблонов проекта
  // (задача 98ae1ccf): на телефоне в настройках секции процессов не было вовсе
  const [processesOpen, setProcessesOpen] = useState(false);
  const [groupsStatus, setGroupsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [name, setName] = useState(project.name);
  const [groupId, setGroupId] = useState(project.groupId ?? '');
  const [iconColor, setIconColor] = useState<string | null>(project.icon?.color ?? null);
  const [showHiddenFiles, setShowHiddenFiles] = useState(project.showHiddenFiles ?? false);
  const [autoImportDossiers, setAutoImportDossiers] = useState(project.autoImportDossiers ?? false);
  const [iconSheetOpen, setIconSheetOpen] = useState(false);
  const [groupSheetOpen, setGroupSheetOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [saveErr, setSaveErr] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);

  const loadGroups = useCallback(async () => {
    setGroupsStatus('loading');
    try {
      const list = await api.projectGroups.list();
      setGroups(list);
      setGroupsStatus('ready');
    } catch {
      setGroupsStatus('error');
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- список групп при открытии экрана
  useEffect(() => { void loadGroups(); }, [loadGroups]);

  // «Сохранить» пишет имя и цвет значка (как десктопный EditDialog). Промпт здесь НЕ
  // дублируется: он живёт во вложенном экране «Системный промпт» (кнопка «Применить»),
  // а замороженное при монтировании значение стёрло бы правку, сделанную вложенным экраном
  // (П8д). Тумблеры и группа пишутся сразу через patch.
  const save = async () => {
    setSaveBusy(true);
    setSaveErr('');
    try {
      const updated = await api.projects.update(project.id, { name: name.trim(), color: iconColor ?? '' });
      invalidateProjectsCache();
      onProjectUpdated(updated);
      showToast('Сохранено', 'Настройки проекта записаны.', 'info');
    } catch (e: unknown) {
      setSaveErr(e instanceof Error ? e.message : 'Не удалось сохранить');
    } finally {
      setSaveBusy(false);
    }
  };

  // Точечная запись (тумблеры, группа): оптимистично, при отказе — откат и тост.
  // Тип — DTO update (не Partial<Project>: у проекта mcpServersOn допускает null, DTO — нет)
  const patch = async (data: Parameters<typeof api.projects.update>[1], undo: () => void) => {
    try {
      const updated = await api.projects.update(project.id, data);
      invalidateProjectsCache();
      onProjectUpdated(updated);
    } catch {
      undo();
      showToast('Не сохранено', 'Настройка не записалась на сервере — прежнее значение вернулось.', 'error');
    }
  };

  const groupName = groups.find(g => g.id === groupId)?.name ?? '';

  const toggleRow = (label: string, hint: string, checked: boolean, set: (v: boolean) => void, data: Parameters<typeof api.projects.update>[1], last?: boolean) => (
    <div style={{
      ...rowBase, justifyContent: 'space-between', minHeight: 56, padding: `${SP.sm}px ${SP.lg}px`,
      borderBottom: last ? 'none' : `1px solid ${C.borderLight}`,
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: FS.sm, color: C.textPrimary }}>{label}</div>
        <div style={{ fontSize: FS.xs, color: C.textMuted, marginTop: 2 }}>{hint}</div>
      </div>
      <Toggle checked={checked} ariaLabel={label} onChange={v => { set(v); void patch(data, () => set(!v)); }} />
    </div>
  );

  const kvRow = (label: string, value: string, onClick?: () => void, last?: boolean) => {
    const inner = (
      <>
        <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textHeading, flexShrink: 0 }}>{label}</span>
        <span style={{
          flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textSecondary, textAlign: 'right',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{value}</span>
        {onClick && <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />}
      </>
    );
    const style: CSSProperties = {
      ...rowBase, minHeight: 48,
      borderBottom: last ? 'none' : `1px solid ${C.borderLight}`,
      cursor: onClick ? 'pointer' : 'default',
    };
    return onClick
      ? <button key={label} type="button" onClick={onClick} style={style}>{inner}</button>
      : <div key={label} style={style}>{inner}</div>;
  };

  const entryRow = (icon: ReactNode, label: string, onClick: () => void, danger?: boolean, last?: boolean) => (
    <button
      key={label}
      type="button"
      onClick={onClick}
      style={{
        ...rowBase, minHeight: 48, cursor: 'pointer',
        color: danger ? C.dangerText : C.textPrimary,
        borderBottom: last ? 'none' : `1px solid ${C.borderLight}`,
      }}
    >
      {icon}
      <span style={{ flex: 1, minWidth: 0, fontSize: FS.sm, fontWeight: danger ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      {!danger && <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />}
    </button>
  );

  const shell = (body: ReactNode) => (
    <>
      <MobileToolbarHeader title="Настройки проекта" onBack={onClose} backLabel="К проекту" />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.lg, display: 'flex', flexDirection: 'column', gap: SP.md }}>
        {body}
      </div>
    </>
  );

  if (isLocalProject(project)) {
    return shell(
      <EmptyState isMobile icon={<Settings size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Настроек нет" subtitle="У локального проекта настройки живут на устройстве — откройте их там." />,
    );
  }
  if (groupsStatus === 'loading') {
    return shell(
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        {[0, 1, 2, 3, 4, 5].map(i => (
          <div key={i} aria-hidden className="cc-skeleton"
            style={{ height: 48, borderRadius: R.lg, background: C.bgSelected }} />
        ))}
      </div>
    );
  }
  if (groupsStatus === 'error') {
    return shell(
      <EmptyState isMobile error icon={<Settings size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Не удалось загрузить" subtitle="Настройки не загрузились. Проверьте связь и повторите."
        onRetry={loadGroups} />,
    );
  }

  return shell(
    <>
      <Field label="Название">
        <TextField value={name} onChange={setName} isMobile ariaLabel="Название проекта" />
      </Field>
      <Field label="Папка" hint="Папку меняют только на компьютере.">
        <TextField value={project.rootPath} onChange={() => {}} disabled mono isMobile ariaLabel="Папка проекта" />
      </Field>
      {saveErr && <div style={{ color: C.dangerText, fontSize: FS.sm }}>{saveErr}</div>}
      <Button variant="primary" size="md" fullWidth loading={saveBusy} onClick={() => void save()}>
        Сохранить
      </Button>

      <Cap>Свойства</Cap>
      <ListCard>
        {kvRow('Значок', project.icon?.kind === 'image' ? 'картинка' : project.icon?.glyph ? 'глиф' : 'буквы', () => setIconSheetOpen(true))}
        {kvRow(spheresOn ? 'Сфера' : 'Группа', groupName || '—', () => setGroupSheetOpen(true))}
        {kvRow('Промпт', project.systemPrompt ? project.systemPrompt : 'не задан', onOpenPrompt, true)}
      </ListCard>

      <Cap>Поведение</Cap>
      <ListCard>
        {toggleRow('Скрытые файлы и папки', 'Показывать файлы, начинающиеся с точки', showHiddenFiles, setShowHiddenFiles, { showHiddenFiles })}
        {toggleRow('История решений из репозитория', 'Новые записи из ветки ccs/dossiers/v1 появятся сами после git pull', autoImportDossiers, setAutoImportDossiers, { autoImportDossiers }, true)}
      </ListCard>

      {/* Шаблоны процесса фичи: на десктопе секция живёт в карточке EditDialog,
          на телефоне — эта строка с полноэкранной модалкой (задача 98ae1ccf) */}
      <ListCard>
        {entryRow(<Workflow size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />, 'Процессы', () => setProcessesOpen(true), false, true)}
      </ListCard>

      {mapAvail && <ProjectMapSection project={project} />}
      <ProjectSyncToggle projectId={project.id} online={online} />

      <Cap>Модели и расход</Cap>
      <ListCard>
        {entryRow(<Cpu size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />, 'Модели проекта', onOpenModels)}
        {entryRow(<BarChart3 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />, 'Расход проекта', onOpenUsage, false, true)}
      </ListCard>

      <ListCard>
        {entryRow(<Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.dangerText }} />, 'Удалить проект', () => setDelOpen(true), true, true)}
      </ListCard>

      {iconSheetOpen && (
        <MobileSheet onClose={() => setIconSheetOpen(false)} defaultHeight="half" title="Значок" ariaLabel="Выбор значка проекта">
          <div style={{ padding: `${SP.sm}px ${SP.lg}px ${SP.lg}px` }}>
            <ProjectIconSection
              project={project}
              name={name}
              onNameChange={setName}
              color={iconColor}
              onColorChange={setIconColor}
              onIconUpdated={updated => { setIconColor(updated.icon?.color ?? null); onProjectUpdated(updated); }}
            />
          </div>
        </MobileSheet>
      )}
      {groupSheetOpen && (
        <MobileSheet onClose={() => setGroupSheetOpen(false)} defaultHeight="half"
          title={spheresOn ? 'Сфера' : 'Группа'} ariaLabel={spheresOn ? 'Выбор сферы' : 'Выбор группы'}>
          <div style={{ padding: `${SP.sm}px ${SP.lg}px ${SP.lg}px`, display: 'flex', flexDirection: 'column' }}>
            {[{ id: '', name: spheresOn ? 'Без сферы' : 'Без группы' }, ...groups].map((g, i, arr) => {
              const active = (groupId ?? '') === g.id;
              return (
                <button
                  key={g.id || '·'}
                  type="button"
                  data-testid="group-pick-row"
                  onClick={() => {
                    setGroupSheetOpen(false);
                    setGroupId(g.id);
                    void patch({ groupId: g.id }, () => setGroupId(project.groupId ?? ''));
                  }}
                  style={{ ...rowBase, minHeight: 48, cursor: 'pointer', borderBottom: i < arr.length - 1 ? `1px solid ${C.borderLight}` : 'none' }}
                >
                  <span style={{ flex: 1, minWidth: 0, fontSize: FS.sm, color: active ? C.textHeading : C.textPrimary, fontWeight: active ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.name}</span>
                  {active && <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.accent }} />}
                </button>
              );
            })}
          </div>
        </MobileSheet>
      )}
      {delOpen && (
        <DeleteDialog
          project={project}
          onSuccess={onDeleted}
          onClose={() => setDelOpen(false)}
        />
      )}
      {/* Редактор шаблонов во весь экран (MobileSheet тесен для стопки
          список+этапы): тот же монтаж, что в карточке EditDialog, только
          fullscreen; правка шаблона не меняет параметры проекта */}
      {processesOpen && (
        <Modal
          size="fullscreen"
          title={`Процессы · ${project.name}`}
          onClose={() => setProcessesOpen(false)}
        >
          <div style={{ padding: SP.lg }}>
            <WorkflowTemplatesEditor
              projectId={project.id}
              projectName={project.name}
              canWrite={canWriteProjectTemplates(project.ownerId, me.userId)}
              isAdmin={me.role === 'admin'}
              mcpChoices={project.mcpServersOn ?? []}
            />
          </div>
        </Modal>
      )}
    </>
  );
}

// === Вложенный экран «Системный промпт» ===
function SettingsPrompt({ project, onBack, onProjectUpdated }: {
  project: Project;
  onBack: () => void;
  onProjectUpdated: (updated: Project) => void;
}) {
  const [draft, setDraft] = useState(project.systemPrompt ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const apply = async () => {
    setBusy(true);
    setErr('');
    try {
      const updated = await api.projects.update(project.id, { systemPrompt: draft });
      invalidateProjectsCache();
      onProjectUpdated(updated);
      showToast('Сохранено', 'Системный промпт записан.', 'info');
      onBack();
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Не удалось сохранить');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <MobileToolbarHeader title="Системный промпт" onBack={onBack} backLabel="К настройкам" />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.lg, display: 'flex', flexDirection: 'column', gap: SP.md }}>
        {project.builtInSystemPrompt && (
          <div style={{
            padding: SP.md, background: C.bgPanel, border: `1px dashed ${C.border}`, borderRadius: R.xl,
            fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, lineHeight: 1.6,
            whiteSpace: 'pre-wrap', maxHeight: 160, overflowY: 'auto',
          }}>
            {project.builtInSystemPrompt}
          </div>
        )}
        <Field label="Ваши инструкции" hint="Добавляется к встроенному промпту проекта.">
          <TextArea value={draft} onChange={setDraft} minHeight={160} placeholder="Контекст проекта, правила, предпочтения…" />
        </Field>
        {err && <div style={{ color: C.dangerText, fontSize: FS.sm }}>{err}</div>}
        <Button variant="primary" size="md" fullWidth loading={busy} onClick={() => void apply()}>Применить</Button>
      </div>
    </>
  );
}

// === Вложенный экран «Расход проекта» (pusage) ===
// Тот же язык, что «Расход» хаба, но в разрезе проекта: период сегментами, плитки 2×2
// (Х8), столбики по дням, «По чатам» строками 48. Запрос — overview с фильтром проекта.
function SettingsUsage({ project, onBack, onClose }: {
  project: Project;
  onBack: () => void;
  onClose: () => void;
}) {
  const tokenMode = useSpendTokenMode();
  const [period, setPeriod] = useState('month');
  const range = useMemo(() => periodRange(period), [period]);
  const query = useMemo(() => spendQuery({
    from: range.from,
    to: range.to,
    scope: 'mine',
    tokens: tokenMode,
    filters: [{ dim: 'project', val: project.id, label: project.name }],
  }), [range.from, range.to, tokenMode, project.id, project.name]);

  const [loaded, setLoaded] = useState<{ query: string; data: SpendOverviewResponse } | null>(null);
  const [err, setErr] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс ошибки перед запросом
    setErr(false);
    api.spend.overview(query)
      .then(d => { if (!cancelled) setLoaded({ query, data: d }); })
      .catch(() => { if (!cancelled) setErr(true); });
    return () => { cancelled = true; };
  }, [query, tick]);
  const data = loaded?.query === query ? loaded.data : null;

  // Чат → чат: канал выбора чата проекта + событие для воркспейса под экраном
  const openChat = (chatId: string) => {
    sessionStorage.setItem('cc_pending_project_chat', `${project.id}|${chatId}`);
    onClose();
    window.dispatchEvent(new Event('cc-pending-project-chat'));
  };

  const empty = !!data && data.totals.total === 0 && data.turns === 0 && data.falGenerations === 0;
  const chats = data?.cards.chats ?? [];
  const dayMax = data ? Math.max(1, ...data.byDay.map(d => d.total)) : 1;

  let body: ReactNode;
  if (err) {
    body = (
      <EmptyState isMobile error icon={<BarChart3 size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Не удалось загрузить" subtitle="Расход не посчитался. Проверьте связь и повторите."
        onRetry={() => setTick(t => t + 1)} />
    );
  } else if (!data) {
    body = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        {[0, 1, 2].map(i => (
          <div key={i} aria-hidden className="cc-skeleton"
            style={{ height: 96, borderRadius: R.xl, background: C.bgSelected }} />
        ))}
      </div>
    );
  } else if (empty) {
    body = (
      <EmptyState isMobile icon={<BarChart3 size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Расхода пока нет" subtitle="Цифры появятся после первого хода в проекте." />
    );
  } else {
    body = (
      <>
        <SpendTilesMobile data={data} />
        <div style={{
          background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
          padding: `${SP.md}px ${SP.lg}px`,
        }}>
          <Cap>По дням</Cap>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 96, marginTop: SP.sm }}>
            {data.byDay.map(d => (
              <div
                key={d.date}
                title={`${d.date} · ${fmtTok(d.total)}`}
                style={{
                  flex: 1, minWidth: 3, borderRadius: '2px 2px 0 0',
                  height: d.total === 0 ? 2 : Math.max(4, Math.round((d.total / dayMax) * 96)),
                  background: d.total === 0 ? C.track : C.accent,
                  opacity: d.aggregated ? 0.4 : 1,
                }}
              />
            ))}
          </div>
        </div>
        {chats.length > 0 && (
          <>
            <Cap>По чатам</Cap>
            <ListCard>
              {chats.slice(0, 10).map((r, i, arr) => (
                <button
                  key={r.key}
                  type="button"
                  onClick={() => openChat(r.key)}
                  style={{
                    ...rowBase, minHeight: 48, cursor: 'pointer',
                    borderBottom: i < arr.length - 1 ? `1px solid ${C.borderLight}` : 'none',
                  }}
                >
                  <span style={{
                    flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textHeading,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{nodeName('chat', r.key, r.name)}</span>
                  <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.mono }}>
                    {fmtTok(r.tokens.total)}
                  </span>
                </button>
              ))}
            </ListCard>
          </>
        )}
      </>
    );
  }

  return (
    <>
      <MobileToolbarHeader title="Расход проекта" onBack={onBack} backLabel="К настройкам" />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.lg, display: 'flex', flexDirection: 'column', gap: SP.md }}>
        <SegmentedControl
          value={period}
          options={SPEND_PERIODS.map(p => ({ value: p.key, label: p.key === 'q' ? '90 д' : p.label }))}
          onChange={setPeriod}
          isMobile
        />
        {body}
      </div>
    </>
  );
}

