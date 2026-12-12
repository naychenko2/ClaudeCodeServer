// Студия персон: оболочка с тремя областями (Глобальные · Команда · Специальности)
// и экраны «Глобальные персоны» и «Команда проекта».
//
// Что здесь есть и чего нет:
// • оболочка, рейл-каталог, оба хаба и визитка персоны — новые, по макету
//   docs/mockups/personas-canvas/index.html;
// • глубокие редакторы НЕ переписаны: специальности, процессы фичи, сферы, модели,
//   расходы, MCP, плагины, заметки и память открываются там, где уже живут
//   (см. shell/relatedScreens.ts); умения/память/задачи/проактивность и мастер
//   персоны — действующие компоненты features/personas;
// • третья область «Специальности» — переход в собственный раздел, а не экран студии.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Layers, Users } from 'lucide-react';
import type { Persona, Project, Session } from '../../types';
import { C, FONT, FS, ISLAND, R, SP } from '../../lib/design';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { Island } from '../../components/ui/Island';
import { Button } from '../../components/ui/Button';
import { IconButton } from '../../components/ui/IconButton';
import { Modal } from '../../components/ui/Modal';
import { PillSwitch } from '../../components/ui/PillSwitch';
import { EmptyState } from '../../components/ui/EmptyState';
import { ICON_STROKE } from '../../components/ui/icons';
import { useIsMobile, useWindowWidth } from '../../lib/breakpoints';
import { ensurePersonasLoaded, usePersonas, bumpPersonas } from '../../lib/personas';
import { useMe } from '../../lib/defaultPersona';
import { personaLabel } from '../../lib/personaDisplay';
import { useAllProjects } from '../../features/projects/useAllProjects';
import { canPersona } from '../../features/personas/personaRights';
import { PersonaActivityFeed } from '../../features/personas/PersonaActivityFeed';
import { PersonaWizard } from './wizard';
import { makeLead } from '../../features/personas/TeamCommandCenter';
import { usePersonasActivity } from '../../features/personas/personasActivity';
import { WorkflowTemplatesEditor } from '../../features/workflowTemplates/WorkflowTemplatesEditor';
import { canWriteProjectTemplates } from '../../features/workflowTemplates/workflowEditorLogic';
import { NewTaskDialog } from '../../features/tasks/NewTaskDialog';
import { OPEN_INTRO_EVENT } from '../../features/onboarding/OnboardingPage';
import { api } from '../../lib/api';
import { showToast } from '../../lib/toast';
import { navPush } from '../../lib/nav';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { PersonasRail } from './shell/PersonasRail';
import { PersonaProfile, type PersonaTab } from './shell/PersonaProfile';
import { RelatedScreensDialog } from './shell/RelatedScreensDialog';
import { relatedScreens } from './shell/relatedScreens';
import {
  catalogGroups, defaultAssistant, globalPersonas, personaNumbers, teamCatalog, teamLead, teamPersonas,
  type GlobalListMode, type GlobalTab, type StudioArea, type TeamTab,
} from './shell/studioModel';
import { talkToPersona, openPersonaSession } from './shell/chatNavigation';
import { GlobalHub } from './global/GlobalHub';
import { TeamHub } from './team/TeamHub';
import { TeamMemoryView } from './team/TeamMemoryView';

export type { StudioArea, GlobalTab, TeamTab, GlobalListMode };

export interface PersonasStudioProps {
  // Проект, если студия открыта из проектной области: даёт команду, руководителя,
  // память и процессы фичи. Без проекта вкладка «Команда» показывает пустое состояние.
  project?: Project | null;
  initialArea?: StudioArea;
  initialPersonaId?: string | null;
  // Хинт «Новая персона» (дэшборд «Домой»): сразу открыть мастер создания
  // в заданной зоне. Хост-экран гасит хинт при потреблении.
  initialCreate?: Persona['scope'] | null;
  // Интеграция в рабочей области: открыть созданную/выбранную сессию сама.
  onOpenSession?: (session: Session) => void;
  // ИИ-подбор команды — действующий механизм командного центра. Без обработчика
  // кнопку не показываем: обещать несуществующий переход нельзя.
  onAssembleTeam?: () => void;
  isMobile?: boolean;
  onClose?: () => void;
  // Холст (PageCanvas с дудл-фоном) рисует хост: экран хаба ставит студдию
  // под свою шапку. По умолчанию студия — самостоятельная страница.
  embedded?: boolean;
}

export function PersonasStudio({
  project = null, initialArea, initialPersonaId = null, initialCreate = null,
  onOpenSession, onAssembleTeam, isMobile: isMobileProp, onClose, embedded = false,
}: PersonasStudioProps) {
  const isMobileDetected = useIsMobile();
  const isMobile = isMobileProp ?? isMobileDetected;
  const width = useWindowWidth();
  // 1000 — нижняя граница полноценной двухколоночной работы (боковая колонка в потоке).
  const wide = !isMobile && width >= 1000;

  const allPersonas = usePersonas();
  const me = useMe();
  const projects = useAllProjects();

  const [area, setArea] = useState<StudioArea>(() => initialArea ?? (project ? 'team' : 'global'));
  const [listMode, setListMode] = useState<GlobalListMode>('global');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initialPersonaId);
  // На мобиле рейл и содержимое — два экрана: detail вытесняет список.
  const [detail, setDetail] = useState<boolean>(!!initialPersonaId);
  const [globalTab, setGlobalTab] = useState<GlobalTab>('overview');
  const [teamTab, setTeamTab] = useState<TeamTab>('overview');
  const [ready, setReady] = useState(false);
  const [relatedOpen, setRelatedOpen] = useState(false);
  const [newScope, setNewScope] = useState<Persona['scope'] | null>(initialCreate);
  const [processesOpen, setProcessesOpen] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [groupChatOpen, setGroupChatOpen] = useState(false);
  const [defaultPickerOpen, setDefaultPickerOpen] = useState(false);

  useEffect(() => { void ensurePersonasLoaded().finally(() => setReady(true)); }, []);

  const selected = useMemo(
    () => (selectedId ? allPersonas.find(p => p.id === selectedId) ?? null : null),
    [allPersonas, selectedId],
  );

  const numbers = useMemo(() => personaNumbers(allPersonas), [allPersonas]);
  const assistants = useMemo(() => globalPersonas(allPersonas), [allPersonas]);
  const team = useMemo(() => (project ? teamPersonas(allPersonas, project.id) : []), [allPersonas, project]);
  const boss = useMemo(() => defaultAssistant(allPersonas, me.defaultPersonaId), [allPersonas, me.defaultPersonaId]);
  const lead = useMemo(() => teamLead(team, project?.defaultPersonaId), [team, project?.defaultPersonaId]);
  // Каталог рейла следует области: команда показывает свой состав, глобальная —
  // «Глобальные/Все». Общий глобальный каталог в области команды показывал бы не тех.
  const groups = useMemo(
    () => area === 'team' ? teamCatalog(team, query) : catalogGroups(allPersonas, listMode, projects, query),
    [area, team, allPersonas, listMode, projects, query],
  );
  const scopePersonas = area === 'team' ? team : assistants;
  const { items: activity, loading: activityLoading } = usePersonasActivity(scopePersonas);
  const personaById = useCallback((id: string) => allPersonas.find(p => p.id === id), [allPersonas]);
  const nav = useMemo(() => ({ projects, onOpenSession }), [projects, onOpenSession]);

  // Права команды — только через матрицу personaRights (единая точка), без своих проверок.
  const role = project?.myRole ?? null;
  const canCreateTeam = !!project && canPersona(role, 'createPersona', project);
  const canChatTeam = !!project && canPersona(role, 'chat', project);
  const canLeadTeam = !!project && canPersona(role, 'makeLead', project);

  // ——— Действия ———
  const openPersona = useCallback((p: Persona) => {
    setSelectedId(p.id);
    setDetail(true);
    if (p.scope === 'global') setArea('global');
    else if (project && p.projectId === project.id) setArea('team');
  }, [project]);

  const openHome = useCallback(() => { setSelectedId(null); setDetail(true); }, []);

  const talk = useCallback((p: Persona) => { void talkToPersona(p, nav); }, [nav]);
  const openSession = useCallback((s: Session) => { openPersonaSession(s, nav); }, [nav]);

  const openStudio = useCallback((p: Persona) => {
    navPush({ screen: 'personas', persona: p.id });
  }, []);

  const openTab = useCallback((p: Persona, tab: PersonaTab) => {
    if (tab === 'automation') navPush({ screen: 'personas', persona: p.id, personaView: 'automation' });
    else navPush({ screen: 'personas', persona: p.id });
  }, []);

  const openSpecialty = useCallback((key: string) => {
    navPush(key && key !== 'none' ? { screen: 'specialties', specialty: key } : { screen: 'specialties' });
  }, []);

  const openSpecialties = useCallback(() => navPush({ screen: 'specialties' }), []);

  const makeDefault = useCallback(async (p: Persona) => {
    try {
      await api.personas.makeDefault(p.id);
      bumpPersonas();
      setDefaultPickerOpen(false);
      showToast('Персоны', `«${personaLabel(p, numbers.get(p.id))}» — теперь ассистент по умолчанию.`);
    } catch (e) {
      showToast('Персоны', e instanceof Error ? e.message : 'Не удалось сменить ассистента.');
    }
  }, [numbers]);

  const changeLead = useCallback((p: Persona) => {
    void makeLead(p, () => bumpPersonas());
  }, []);

  const openIntro = useCallback(() => {
    window.dispatchEvent(new Event(OPEN_INTRO_EVENT));
  }, []);

  const createGroupChat = useCallback(async (ids: string[]) => {
    const session = await api.chats.createGroup(ids);
    setGroupChatOpen(false);
    openSession(session);
  }, [openSession]);

  const related = useMemo(() => relatedScreens({
    project,
    onOpenProcesses: project ? () => setProcessesOpen(true) : undefined,
    onOpenMemory: area === 'team'
      ? () => { setSelectedId(null); setTeamTab('memory'); setDetail(true); }
      : undefined,
  }), [project, area]);

  // ——— Метрики и раскладка ———
  const railVisible = !isMobile || !detail;
  const centerVisible = !isMobile || detail;
  const scopeTabs = area === 'global'
    ? [{ value: 'overview' as const, label: 'Обзор' }, { value: 'activity' as const, label: 'Активность' }]
    : [{ value: 'overview' as const, label: 'Обзор' }, { value: 'memory' as const, label: 'Память' }, { value: 'activity' as const, label: 'Активность' }];
  const activeTab: string = area === 'global' ? globalTab : teamTab;

  const changeTab = (v: string) => {
    if (area === 'global') setGlobalTab(v as GlobalTab);
    else setTeamTab(v as TeamTab);
  };

  const toolbar = (
    <div style={{
      display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap',
      padding: `${SP.sm}px ${SP.lg}px`, borderBottom: `1px solid ${C.borderLight}`, flexShrink: 0,
    }}>
      {isMobile && detail && (
        <IconButton size="sm" ariaLabel="Назад к списку" title="Назад" variant="ghost"
          onClick={() => { setDetail(false); setSelectedId(null); }}>
          <ArrowLeft size={16} strokeWidth={ICON_STROKE} color={C.textSecondary} />
        </IconButton>
      )}
      {!selected && (
        <PillSwitch
          value={activeTab}
          options={scopeTabs}
          onChange={changeTab}
          isMobile={isMobile}
        />
      )}
      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: SP.sm }}>
        {!isMobile && (
          <Button variant="ghost" size="xs" onClick={() => setRelatedOpen(true)}
            leftIcon={<Layers size={13} strokeWidth={ICON_STROKE} />}>
            Связанные экраны
          </Button>
        )}
      </div>
    </div>
  );

  const centerBody = () => {
    if (!ready && allPersonas.length === 0) {
      return <div style={{ padding: SP.xxl }}><EmptyState icon={<Users size={22} strokeWidth={ICON_STROKE} />}
        title="Загружаю персон…" subtitle="Список придёт из раздела персон." inline isMobile={isMobile} /></div>;
    }
    if (selected) {
      return (
        <PersonaProfile
          persona={selected}
          projects={projects}
          number={numbers.get(selected.id)}
          badge={selected.id === boss?.id ? 'Ассистент по умолчанию'
            : selected.id === lead?.id ? 'Руководитель проекта' : null}
          wide={wide}
          canChat={!project || selected.scope === 'global' || canChatTeam}
          onOpenSpecialty={openSpecialty}
          onOpenStudio={openStudio}
          onOpenTab={openTab}
          onTalk={talk}
        />
      );
    }
    if (area === 'global') {
      if (globalTab === 'activity') {
        return (
          <PersonaActivityFeed
            personas={assistants}
            items={activity}
            loading={activityLoading}
            expanded={false}
            onToggleExpanded={() => {}}
            onOpenSession={openSession}
            onOpenPersonaView={id => { const p = personaById(id); if (p) openPersona(p); }}
          />
        );
      }
      return (
        <GlobalHub
          personas={assistants}
          defaultPersona={boss}
          numbers={numbers}
          canCreate
          wide={wide}
          onNew={() => setNewScope('global')}
          onOpenPersona={openPersona}
          onTalk={talk}
          onChangeDefault={() => setDefaultPickerOpen(true)}
          onIntro={openIntro}
          onOpenSpecialties={openSpecialties}
          onOpenSession={openSession}
          onOpenActivity={() => setGlobalTab('activity')}
          personaById={personaById}
          activity={activity}
          activityLoading={activityLoading}
        />
      );
    }

    if (!project) {
      return (
        <EmptyState
          icon={<Users size={22} strokeWidth={ICON_STROKE} />}
          title="Команда открывается в проекте"
          subtitle="Переключитесь на проект или создайте его в разделе «Проекты» — команда живёт рядом с ним."
          inline
          isMobile={isMobile}
          action={<Button variant="ghost" size="sm" onClick={() => navPush({ screen: 'projects' })}>К проектам</Button>}
        />
      );
    }
    if (teamTab === 'memory') {
      return <TeamMemoryView project={project} stripe={C.accent} />;
    }
    if (teamTab === 'activity') {
      return (
        <PersonaActivityFeed
          personas={team}
          items={activity}
          loading={activityLoading}
          expanded={false}
          onToggleExpanded={() => {}}
          onOpenSession={openSession}
          onOpenPersonaView={id => { const p = personaById(id); if (p) openPersona(p); }}
        />
      );
    }
    return (
      <TeamHub
        project={project}
        team={team}
        lead={lead}
        numbers={numbers}
        wide={wide}
        canCreate={canCreateTeam}
        canChat={canChatTeam}
        canAssemble={!!onAssembleTeam && canPersona(role, 'aiTeam', project)}
        canLead={canLeadTeam}
        onOpenPersona={openPersona}
        onNewPersona={() => setNewScope('project')}
        onAssemble={() => onAssembleTeam?.()}
        onGroupChat={() => setGroupChatOpen(true)}
        onChangeLead={changeLead}
        onNewTask={() => setTaskOpen(true)}
        onOpenMemory={() => setTeamTab('memory')}
        onOpenProcesses={() => setProcessesOpen(true)}
        onOpenSession={openSession}
        onOpenPersonaActivity={openPersona}
        personaById={personaById}
        activity={activity}
        activityLoading={activityLoading}
      />
    );
  };

  const shell = (
    <>
      <header style={{
        height: 56, flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.md,
        padding: `0 ${SP.lg}px`,
      }}>
        {!isMobile && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.sm, color: C.textHeading }}>
            <Users size={20} strokeWidth={ICON_STROKE} />
            <h1 style={{
              margin: 0, fontFamily: FONT.serif, fontSize: FS.h1, fontWeight: 600, lineHeight: 1,
            }}>Персоны</h1>
          </span>
        )}
        <PillSwitch<StudioArea | 'specialties'>
          value={area}
          options={[
            { value: 'global', label: 'Глобальные' },
            { value: 'team', label: 'Команда' },
            { value: 'specialties', label: 'Специальности' },
          ]}
          onChange={v => {
            if (v === 'specialties') { openSpecialties(); return; }
            setArea(v);
            setSelectedId(null);
            setDetail(!isMobile);
          }}
          isMobile={isMobile}
        />
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: SP.sm }}>
          {onClose && (
            <Button variant="ghost" size="xs" onClick={onClose}>Закрыть</Button>
          )}
        </div>
      </header>

      <div style={{
        flex: 1, minHeight: 0, display: 'flex', gap: ISLAND.gap,
        padding: `${ISLAND.gap}px ${ISLAND.pad}px ${ISLAND.pad}px`,
      }}>
        {railVisible && (
          <Island bg={C.bgPanel} style={{ width: isMobile ? '100%' : 300, flexShrink: 0 }}>
            <PersonasRail
              area={area}
              project={project}
              groups={groups}
              query={query}
              onQueryChange={setQuery}
              mode={listMode}
              onModeChange={setListMode}
              selectedId={selectedId}
              homeActive={!selected}
              onOpenHome={openHome}
              onOpenPersona={openPersona}
              onNew={() => setNewScope(area === 'team' && !project ? 'global' : area === 'team' ? 'project' : 'global')}
              canCreate={area === 'global' || canCreateTeam}
              onRelated={() => setRelatedOpen(true)}
              numbers={numbers}
              isMobile={isMobile}
            />
          </Island>
        )}
        {centerVisible && (
          <Island bg={C.bgMain} style={{ flex: 1, minWidth: 0 }}>
            {toolbar}
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xl}px ${wide ? SP.xxl : SP.lg}px ${SP.xxxl}px` }}>
              <div style={{ maxWidth: 1020, margin: '0 auto' }}>
                {centerBody()}
              </div>
            </div>
          </Island>
        )}
      </div>

      {relatedOpen && <RelatedScreensDialog screens={related} onClose={() => setRelatedOpen(false)} />}

      {newScope && (
        <Modal width={920} title="Новая персона" onClose={() => setNewScope(null)}>
          {/* Мастер студийный — девять шагов со своей прокруткой внутри: хост
              обязан дать ему высоту, иначе шаг-контент сожмётся в ноль */}
          <div style={{ height: isMobile ? '65dvh' : '70vh' }}>
            <PersonaWizard
              scope={newScope}
              projectId={newScope === 'project' ? project?.id : undefined}
              projects={projects}
              onOpenStudio={p => { setNewScope(null); openPersona(p); }}
              onStartChat={p => { setNewScope(null); talk(p); }}
              onDone={p => { setNewScope(null); openPersona(p); }}
              onExit={() => setNewScope(null)}
              isMobile={isMobile}
            />
          </div>
        </Modal>
      )}

      {processesOpen && project && (
        <Modal width={1080} title={`Процессы · ${project.name}`} onClose={() => setProcessesOpen(false)}>
          <WorkflowTemplatesEditor
            projectId={project.id}
            projectName={project.name}
            canWrite={canWriteProjectTemplates(project.ownerId, me.userId)}
            isAdmin={me.role === 'admin'}
            mcpChoices={project.mcpServersOn ?? []}
          />
        </Modal>
      )}

      {taskOpen && project && (
        <NewTaskDialog
          defaultProjectId={project.id}
          onCreated={() => setTaskOpen(false)}
          onClose={() => setTaskOpen(false)}
        />
      )}

      {groupChatOpen && project && (
        <GroupChatDialog
          team={team}
          numbers={numbers}
          onClose={() => setGroupChatOpen(false)}
          onCreate={ids => { void createGroupChat(ids); }}
        />
      )}

      {defaultPickerOpen && (
        <DefaultPersonaDialog
          personas={assistants}
          numbers={numbers}
          currentId={me.defaultPersonaId}
          onPick={p => { void makeDefault(p); }}
          onClose={() => setDefaultPickerOpen(false)}
        />
      )}
    </>
  );

  if (embedded) {
    return (
      <div style={{
        flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column',
        fontFamily: FONT.sans, color: C.textPrimary,
      }}>
        {shell}
      </div>
    );
  }
  return <PageCanvas project={project ?? undefined}>{shell}</PageCanvas>;
}

// ——— Диалоги действий (не редакторы: маленькие шаги поверх студии) ———

function DefaultPersonaDialog({ personas, numbers, currentId, onPick, onClose }: {
  personas: Persona[];
  numbers: ReadonlyMap<string, number>;
  currentId: string | null;
  onPick: (p: Persona) => void;
  onClose: () => void;
}) {
  return (
    <Modal width={460} title="Ассистент по умолчанию"
      subtitle="С ним начнётся новый чат и знакомство с продуктом." onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {personas.length === 0 && (
          <p style={{ margin: 0, fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
            Глобальных персон пока нет.
          </p>
        )}
        {personas.map(p => (
          <button key={p.id} type="button" onClick={() => onPick(p)} style={{
            display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
            padding: `${SP.sm}px`, background: p.id === currentId ? C.accentLight : 'transparent',
            border: 'none', borderRadius: R.lg, cursor: 'pointer', textAlign: 'left',
            fontFamily: FONT.sans,
          }}>
            <PersonaAvatar persona={p} size={30} />
            <span style={{ minWidth: 0, flex: 1, fontSize: FS.md, color: C.textHeading, fontWeight: 600 }}>
              {personaLabel(p, numbers.get(p.id))}
            </span>
            {p.id === currentId && (
              <span style={{ fontSize: FS.xs, color: C.accent }}>сейчас</span>
            )}
          </button>
        ))}
      </div>
    </Modal>
  );
}

function GroupChatDialog({ team, numbers, onClose, onCreate }: {
  team: Persona[];
  numbers: ReadonlyMap<string, number>;
  onClose: () => void;
  onCreate: (ids: string[]) => void;
}) {
  const [sel, setSel] = useState<string[]>(() => team.slice(0, 2).map(p => p.id));
  const toggle = (id: string) => setSel(prev =>
    prev.includes(id) ? prev.filter(x => x !== id) : prev.length < 8 ? [...prev, id] : prev);
  return (
    <Modal width={460} title="Созвать команду"
      subtitle="Выберите 2–8 участников. Первый — ведущий." onClose={onClose}
      footer={(
        <div style={{ display: 'flex', gap: SP.sm, justifyContent: 'flex-end' }}>
          <Button variant="ghost" size="sm" onClick={onClose}>Отмена</Button>
          <Button variant="primary" size="sm" disabled={sel.length < 2} onClick={() => onCreate(sel)}>
            Создать чат
          </Button>
        </div>
      )}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {team.map((p, i) => {
          const checked = sel.includes(p.id);
          return (
            <button key={p.id} type="button" onClick={() => toggle(p.id)} style={{
              display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
              padding: `${SP.sm}px`, background: 'transparent',
              border: `1px solid ${checked ? C.accent : C.borderLight}`, borderRadius: R.lg,
              cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
            }}>
              <PersonaAvatar persona={p} size={28} />
              <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column' }}>
                <b style={{ fontSize: FS.base, color: C.textHeading, fontWeight: 600 }}>
                  {personaLabel(p, numbers.get(p.id))}
                </b>
                {i === 0 && sel[0] === p.id && (
                  <small style={{ fontSize: FS.xs, color: C.accent }}>ведущий</small>
                )}
              </span>
              <span style={{
                width: 16, height: 16, borderRadius: R.full, flexShrink: 0,
                background: checked ? C.accent : 'transparent',
                border: `2px solid ${checked ? C.accent : C.border}`,
              }} />
            </button>
          );
        })}
      </div>
    </Modal>
  );
}
