import { useCallback, useEffect, useRef, useState } from 'react';
import type { Persona, Project, Session } from '../../types';
import { api } from '../../lib/api';
import { usePersonas, ensurePersonasLoaded, bumpPersonas, personaTitleLines, reloadPersonas } from '../../lib/personas';
import { AGENT_COLORS } from '../../components/AgentSelector';
import { C, FONT, R } from '../../lib/design';
import { showToast } from '../../lib/toast';
import { ConfirmDialog } from '../../components/ui';
import { PersonaList } from './PersonaList';
import { PersonaForm, type PersonaFormHandle, type PersonaFormStatus } from './PersonaForm';
import { PersonaToolbar, type PersonaView } from './PersonaToolbar';
import { PersonaEditFab } from './PersonaEditFab';
import { PersonaPreview } from './PersonaPreview';
import { PersonaMemoryPanel } from './PersonaMemoryPanel';
import { PersonaBindingsPanel } from './PersonaBindingsPanel';
import { PersonaTasksPanel } from './PersonaTasksPanel';
import { PersonaAutomationPanel } from './PersonaAutomationPanel';
import { PersonaWizard } from './PersonaWizard';
import { DeletePersonaDialog } from './DeletePersonaDialog';
import { useIsMobile } from '../../lib/breakpoints';
import { visibleIn, isGlobalPersona } from '../../lib/personaZone';
import { useSphereOf } from '../../lib/useSphereOf';
import { personaRole, canPersona } from './personaRights';
// Мобильный экран «Команда» из «Все панели» (П7): строки 72 и группа «Не хватает»
import { Users } from 'lucide-react';
import { FS, SP } from '../../lib/design';
import { EmptyState } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { PersonaAvatar } from './PersonaAvatar';
import { useSpecialtyCatalog, ANY_SPECIALTY, specialtyOf } from '../../lib/specialties';
import { SkeletonRows, ScreenErrorTile, ListCaption } from '../../pages/workspace/sheetScreenKit';

// Проектная вкладка «Команда»: САЙДБАРНЫЙ СПИСОК персон этого проекта.
// Форма редактирования/создания живёт отдельно — в центральной зоне (ProjectPersonaPane).
// Выбор синхронизируется через контролируемые props (состояние поднято в WorkspacePage).
export function ProjectPersonasPanel({ project, selectedId, onSelect, onNew, onShowTeam, teamActive }: {
  project: Project;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  // Показать командный центр (сбросить выбор персоны) — кнопка вверху сайдбара, всегда достижима
  onShowTeam?: () => void;
  teamActive?: boolean;
}) {
  const personas = usePersonas();
  const sphereOf = useSphereOf();
  useEffect(() => { void ensurePersonasLoaded(); }, []);

  // Только персоны этого проекта (глобальные живут в хабе «Персоны»)
  const projectPersonas = personas.filter(p => visibleIn(p, project.id, sphereOf) && !isGlobalPersona(p));

  // W3-F1c: роль этого человека в проекте — только через personaRights (матрица §2
  // разреза shared-projects-personas-cut-2026-11). Создание персоны — по createPersona
  // (WriteContent, как в TeamCommandCenter): читателю бэк откажет, поэтому и кнопки
  // «Новая персона» в панели нет.
  const mayCreate = canPersona(personaRole({ projectId: project.id }, [project]), 'createPersona', project);

  return (
    // Фон прозрачный: подложку даёт контентная зона карточки панели (белая)
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <PersonaList
        personas={projectPersonas}
        selectedId={selectedId}
        onSelect={onSelect}
        onNew={mayCreate ? onNew : undefined}
        teamCenter={onShowTeam ? { active: !!teamActive, onClick: onShowTeam } : undefined}
      />
    </div>
  );
}

// Центральная зона проектных персон: тулбар (аватар + подпись + Удалить/Поговорить/Сохранить)
// над широкой двухколоночной формой профиля. personaId=null — создание.
export function ProjectPersonaPane({ project, personaId, creating, initialView, onOpenChat, onSelectPersona, onCleared, onBack, onClose }: {
  project: Project;
  personaId: string | null;
  creating: boolean;
  // Вкладка, на которую нужно сразу открыться (бэйдж автоматизации в чате)
  initialView?: PersonaView | null;
  // Открыть созданный «Поговорить» чат на месте (переключить на «Чаты» и выбрать сессию)
  onOpenChat: (session: Session) => void;
  // Родитель выбирает персону (после создания переключаемся с «создания» на «редактирование»)
  onSelectPersona: (id: string) => void;
  // Сброс выбора/создания (после удаления или «Отмена»)
  onCleared: () => void;
  onBack?: () => void;
  // Десктопный центр воркспейса: крестик закрытия справа (вместо левой стрелки)
  onClose?: () => void;
}) {
  const personas = usePersonas();
  const persona = personaId ? personas.find(p => p.id === personaId) ?? null : null;
  const isMobile = useIsMobile();

  // W3-F1c: гейт по роли в этом проекте (матрица §2 разреза shared-projects-personas-cut-2026-11
  // §3.4): закрытое прячется целиком — тулбар и визитка не обещают того, что бэк откажет
  // участнику. Роль — только через personaRights; проект здесь в пропсах, и каждая его
  // персона принадлежит этому же проекту (projectId = project.id), поэтому роль одна
  // на всю зону. Нет myRole (обычный проект / старый бэк) — всё открыто, как раньше.
  // Роль решает не всё: проект-предмет (project.childSubjectId) даёт куратору правку
  // карточки репетитора (ADR-041 ред. 7, решение 72); delete/makeLead закрыты и там
  // (бэк 409 child_subject_persona).
  const role = personaRole({ projectId: project.id }, [project]);
  const mayChat = canPersona(role, 'chat', project);
  const mayEdit = canPersona(role, 'editCard', project);
  const mayDelete = canPersona(role, 'delete', project);
  const mayLead = canPersona(role, 'makeLead', project);

  // Активный вид (для существующей персоны): профиль (дефолт), умения, память, задачи.
  // Смена персоны в списке сбрасывает вид обратно на профиль (или на initialView, если задан).
  const [view, setView] = useState<PersonaView>(initialView ?? 'preview');
  // Развёрнута ли форма правки профиля (внутри вида «Профиль»)
  const [editing, setEditing] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс вида при смене персоны
  useEffect(() => { setView(initialView ?? 'preview'); setEditing(false); }, [personaId, initialView]);

  const [talking, setTalking] = useState(false);
  const formRef = useRef<PersonaFormHandle>(null);
  const [status, setStatus] = useState<PersonaFormStatus>({ canSave: false, saving: false, dirty: false });
  // Стабильный колбэк + защита от лишних апдейтов (иначе цикл ре-рендеров формы)
  const onStatus = useCallback((s: PersonaFormStatus) => {
    setStatus(prev => (prev.canSave === s.canSave && prev.saving === s.saving && prev.dirty === s.dirty ? prev : s));
  }, []);
  // Навигация между вкладками: если правим и есть несохранённое — сначала спросить
  const goView = (v: PersonaView) => {
    if (editing && status.dirty) { setConfirmDiscard(() => () => { setEditing(false); setView(v); }); return; }
    setEditing(false);
    setView(v);
  };
  // Живой цвет из формы — мгновенная перекраска акцентной полосы/тулбара
  const [liveColor, setLiveColor] = useState<string | undefined>(undefined);
  // Подтверждение отмены несохранённых изменений — через ConfirmDialog вместо window.confirm
  const [confirmDiscard, setConfirmDiscard] = useState<null | (() => void)>(null);

  // Удаление в два шага: запрос подтверждения (диалог) → само удаление.
  // DeletePersonaDialog сам обрабатывает 400 «нужен преемник» у руководителя проекта.
  const [deleteTarget, setDeleteTarget] = useState<Persona | null>(null);
  const onDelete = (p: Persona) => setDeleteTarget(p);

  // «Поговорить»: чат от лица персоны — сессия создаётся в этом проекте
  // (projectId кладёт в проект и чат глобальной персоны, позванной из «Команды»).
  // Мы уже внутри нужного проекта, поэтому открываем её напрямую (без cc_pending_session).
  const talk = async (p: Persona) => {
    if (talking) return;
    setTalking(true);
    try {
      const session = await api.personas.createChat(p.id, { projectId: project.id });
      onOpenChat(session);
    } catch (e) {
      showToast('Персоны', e instanceof Error ? e.message : 'Не удалось создать чат');
    } finally {
      setTalking(false);
    }
  };

  const accent = AGENT_COLORS[liveColor ?? persona?.avatar?.color ?? ''] ?? C.accent;

  // Смена руководителя проекта: проектную персону можно назначить дефолтом проекта
  // из меню тулбара. Локальный снимок дефолта — project из пропсов не обновляется
  // по broadcast'у.
  const [projectDefaultId, setProjectDefaultId] = useState<string | null>(project.defaultPersonaId ?? null);
  useEffect(() => { setProjectDefaultId(project.defaultPersonaId ?? null); }, [project.id, project.defaultPersonaId]);
  const isDefault = !!persona && projectDefaultId === persona.id;
  // Кандидат на руководителя, ждущий подтверждения: смена СУЩЕСТВУЮЩЕГО дефолта —
  // только через диалог (страховка от случайного клика); первое назначение — сразу.
  const [confirmLead, setConfirmLead] = useState<Persona | null>(null);
  const currentLead = projectDefaultId ? personas.find(p => p.id === projectDefaultId) : undefined;
  const makeDefault = async (p: Persona) => {
    try {
      await api.personas.makeDefault(p.id);
      setProjectDefaultId(p.id);
      showToast('Персоны', `«${personaTitleLines(p).primary}» — теперь руководитель проекта.`);
    } catch (e) {
      showToast('Персоны', e instanceof Error ? e.message : 'Не удалось назначить руководителя проекта.');
    }
  };
  const requestMakeDefault = (p: Persona) => {
    if (projectDefaultId && projectDefaultId !== p.id) setConfirmLead(p);
    else void makeDefault(p);
  };

  // Создание — пошаговый мастер целиком (тулбар внутри компонента).
  // После успеха родитель выбирает созданную персону → откроется её редактор.
  if (!persona && creating) {
    return (
      <PersonaWizard
        scope="project"
        projectId={project.id}
        projects={[project]}
        onOpenStudio={p => onSelectPersona(p.id)}
        onStartChat={talk}
        onCancel={onCleared}
        onBack={onBack}
        isMobile={isMobile}
      />
    );
  }

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {persona ? (
        <PersonaToolbar
          mode="edit"
          persona={persona}
          accent={accent}
          zoneLabel={`Проект · ${project.name}`}
          view={view}
          onView={goView}
          editing={editing}
          onEdit={mayEdit ? () => setEditing(true) : undefined}
          onCancelEdit={() => { if (status.dirty) setConfirmDiscard(() => () => setEditing(false)); else setEditing(false); }}
          status={status}
          onDelete={mayDelete ? () => onDelete(persona) : undefined}
          isDefault={isDefault}
          onMakeDefault={mayLead ? () => requestMakeDefault(persona) : undefined}
          onSave={() => void formRef.current?.save()}
          onBack={onBack}
          onClose={onClose}
          isMobile={isMobile}
        />
      ) : (
        <PersonaToolbar
          mode="create"
          accent={accent}
          status={status}
          onSave={() => void formRef.current?.save()}
          onCancel={onCleared}
          onBack={onBack}
          isMobile={isMobile}
        />
      )}
      {/* Тонкая акцентная полоса персоны */}
      <div style={{ flex: 'none', height: 2, background: `${accent}55` }} />
      <div style={{ flex: 1, minHeight: 0 }}>
        {persona ? (
          view === 'memory' ? (
            // Роль — из personaRole выше (хвост ревью 7efb03bd): без неё панель считает
            // роль null и показывает читателю все кнопки записи.
            <PersonaMemoryPanel persona={persona} isMobile={isMobile} embedded role={role} project={project} />
          ) : view === 'tasks' ? (
            <PersonaTasksPanel persona={persona} isMobile={isMobile} />
          ) : view === 'knowledge' ? (
            // Знания — привязки источников и правил (фича persona-bindings)
            <PersonaBindingsPanel persona={persona} projects={[project]} accent={accent} isMobile={isMobile} />
          ) : view === 'automation' ? (
            // Проактивность — правила «событие → действие» (событийно-управляемая автоматизация)
            <PersonaAutomationPanel persona={persona} projects={[project]} accent={accent} isMobile={isMobile} />
          ) : editing ? (
            // Профиль в режиме правки — форма; успешное сохранение возвращает к визитке
            <PersonaForm
              ref={formRef}
              key={persona.id}
              persona={persona}
              projects={[project]}
              onStatus={onStatus}
              onColorChange={setLiveColor}
              onOpenMemory={() => goView('memory')}
              onOpenKnowledge={() => goView('knowledge')}
              // «Отменить» футера формы — тот же выход из правки, что кнопка тулбара выше
              onCancelEdit={() => { if (status.dirty) setConfirmDiscard(() => () => setEditing(false)); else setEditing(false); }}
              onSaved={() => setEditing(false)}
              onDelete={mayDelete ? () => onDelete(persona) : undefined}
            />
          ) : (
            // Профиль — read-only визитка; чаты проектной персоны открываются на месте
            <PersonaPreview
              persona={persona}
              accent={accent}
              zoneLabel={`Проект · ${project.name}`}
              talking={talking}
              onTalk={mayChat ? () => talk(persona) : undefined}
              onOpenSession={onOpenChat}
              onEditProfile={mayEdit ? () => setEditing(true) : undefined}
              onOpenKnowledge={() => goView('knowledge')}
              onOpenTasks={() => goView('tasks')}
              onOpenAutomation={() => goView('automation')}
              onOpenMemory={() => goView('memory')}
              isMobile={isMobile}
            />
          )
        ) : null}
      </div>
      {/* Плавающая «Редактировать» на мобиле — вместо карандаша в тулбаре; правка карточки
          закрыта роли (editCard) — кнопки нет (W3-F1c) */}
      {isMobile && persona && view === 'preview' && !editing && mayEdit && (
        <PersonaEditFab accent={accent} onClick={() => setEditing(true)} />
      )}
      {deleteTarget && (
        <DeletePersonaDialog
          persona={deleteTarget}
          onDeleted={() => { bumpPersonas(); onCleared(); setDeleteTarget(null); }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
      {confirmDiscard && (
        <ConfirmDialog
          title="Отменить изменения?"
          subtitle="Несохранённые изменения профиля будут потеряны."
          confirmLabel="Отменить изменения"
          confirmVariant="danger"
          onConfirm={() => { const act = confirmDiscard; setConfirmDiscard(null); act?.(); }}
          onCancel={() => setConfirmDiscard(null)}
        />
      )}
      {confirmLead && (
        <ConfirmDialog
          title="Сменить руководителя проекта?"
          subtitle={<>Сейчас проект ведёт <b>{currentLead ? personaTitleLines(currentLead).primary : '—'}</b>. Руководителем станет <b>{personaTitleLines(confirmLead).primary}</b> — прежняя останется в команде проекта.</>}
          confirmLabel="Сменить"
          onConfirm={() => { const p = confirmLead; setConfirmLead(null); void makeDefault(p); }}
          onCancel={() => setConfirmLead(null)}
        />
      )}
    </div>
  );
}

// Пустое состояние центральной зоны, когда персона не выбрана
export function ProjectPersonaEmpty({ hasPersonas, onNew }: { hasPersonas: boolean; onNew: () => void }) {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24, textAlign: 'center' }}>
      <div style={{ color: C.textMuted, fontSize: 14, fontFamily: FONT.sans, maxWidth: 320, lineHeight: 1.5 }}>
        {hasPersonas ? 'Выберите персону слева или создайте новую' : 'В этом проекте пока нет персон. Создайте первую — задайте роль, характер и аватар.'}
      </div>
      <button onClick={onNew} style={btnPrimary}>Новая персона</button>
    </div>
  );
}

const btnPrimary: React.CSSProperties = {
  flexShrink: 0, background: C.accent, color: C.onAccent, border: 'none', borderRadius: R.lg,
  padding: '8px 17px', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: FONT.sans,
};

// === Мобильный экран «Команда» (П7, screens-project.md `team`) ===
// Персоны проекта строками 72 (аватар 44, роль, имя, метка «руководитель») и группа
// «Не хватает» — специальности каталога, которые в проекте ещё не закрыты персоной.
// Тап по персоне открывает чат с ней; «назад» в каталог рисует общая шапка шторки (MobileSheet).
export function ProjectTeamMobileList({ project, onOpenChat, onNew }: {
  project: Project;
  onOpenChat: (persona: Persona) => void;
  onNew?: () => void;
}) {
  const personas = usePersonas();
  const sphereOf = useSphereOf();
  const catalog = useSpecialtyCatalog();
  // Тот же предикат, что у сайдбарной панели: персоны этого проекта без глобальных
  const projectPersonas = personas.filter(p => visibleIn(p, project.id, sphereOf) && !isGlobalPersona(p));
  const mayCreate = canPersona(personaRole({ projectId: project.id }, [project]), 'createPersona', project);

  // Состояния экрана: стор персон ошибки не отдаёт (reloadPersonas их глотает), поэтому
  // загрузка и ошибка живут здесь — свой первый запрос с тем же reloadPersonas
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  const load = useCallback(() => {
    setState('loading');
    reloadPersonas()
      .then(() => setState('ok'))
      .catch(e => { setErrorMsg(e instanceof Error && e.message ? e.message : 'Команда не загрузилась.'); setState('error'); });
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- первичная загрузка списка
  useEffect(() => { void ensurePersonasLoaded(); load(); }, [load]);

  // Незакрытые специальности: каталог минус эффективный ключ специальности персон проекта
  // (specialtyKey записи реестра сильнее встроенной specialty)
  const covered = new Set(projectPersonas.map(specialtyOf).filter(s => s !== 'none'));
  // ANY_SPECIALTY ('any') — не специальность персоны: сравниваем как строку
  const missing = (catalog ?? []).filter(e => String(e.key) !== ANY_SPECIALTY && !covered.has(e.key));

  if (state === 'loading') return <SkeletonRows count={5} height={72} />;
  if (state === 'error') return <ScreenErrorTile message={errorMsg} onRetry={load} />;

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xs}px ${SP.sm}px ${SP.md}px` }}>
      {projectPersonas.length === 0 ? (
        <EmptyState
          icon={<Users size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
          title="Команды нет"
          subtitle="Добавьте персон проекта — руководитель раздаст им шаги фич."
          action={mayCreate && onNew ? (
            <button onClick={onNew} style={teamAddBtn}>Добавить персону</button>
          ) : undefined}
        />
      ) : (
        projectPersonas.map(p => {
          const lines = personaTitleLines(p);
          const lead = project.defaultPersonaId === p.id;
          return (
            <button
              key={p.id}
              onClick={() => onOpenChat(p)}
              style={{
                width: '100%', minHeight: 72, display: 'flex', alignItems: 'center', gap: SP.sm,
                padding: `${SP.sm}px ${SP.sm}px`, borderRadius: R.lg, border: 'none', cursor: 'pointer',
                background: 'transparent', textAlign: 'left', fontFamily: FONT.sans,
              }}
            >
              <PersonaAvatar persona={p} size={44} />
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {lines.primary}
                </span>
                {lines.secondary && (
                  <span style={{ fontSize: FS.sm, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {lines.secondary}
                  </span>
                )}
              </span>
              {lead && (
                <span style={{
                  flexShrink: 0, fontSize: FS.xs, fontWeight: 600, color: C.accent,
                  background: C.accentLight, borderRadius: R.sm, padding: '2px 8px',
                }}>
                  руководитель
                </span>
              )}
            </button>
          );
        })
      )}
      {missing.length > 0 && (
        <>
          <ListCaption>Не хватает</ListCaption>
          {missing.map(e => (
            <div
              key={e.key}
              style={{
                minHeight: 48, display: 'flex', alignItems: 'center', gap: SP.sm,
                padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg,
              }}
            >
              <span style={{ color: C.textSecondary, display: 'inline-flex', flexShrink: 0 }}>
                <Users size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </span>
              <span style={{ flex: 1, minWidth: 0, fontSize: FS.md, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {e.label}
              </span>
              <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted }}>не закрыта</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

const teamAddBtn: React.CSSProperties = {
  background: C.accent, color: C.onAccent, border: 'none', borderRadius: R.lg,
  padding: '10px 18px', fontSize: FS.md, fontWeight: 600, cursor: 'pointer', fontFamily: FONT.sans,
  minHeight: 48,
};
