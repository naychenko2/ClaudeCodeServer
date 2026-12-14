// Студия персон: оболочка с тремя областями (Глобальные · Команда · Специальности)
// и экраны «Глобальные персоны» и «Команда проекта».
//
// Что здесь есть и чего нет:
// • оболочка, рейл-каталог, оба хаба и визитка персоны — новые, по макету
//   docs/mockups/personas-canvas/index.html;
// • глубокие редакторы НЕ переписаны: специальности, процессы фичи, сферы, модели,
//   расходы, MCP, плагины, заметки и память открываются там, где уже живут;
//   «Разделы персоны» визитки — вкладки студии
//   (tabs/PersonaStudioTabs) с действующими панелями: умений/привязок, памяти,
//   задач, проактивности, прав; обзор моделей и цепочек — секция на визитке
//   (tabs/PersonaModelsTab, серверное превью);
// • правка карточки — действующая инлайн-форма PersonaForm («Открыть студию
//   персоны», «Настроить» в обзоре; вердикт 2b2205d7, п.1);
// • третья область «Специальности» — переход в собственный раздел хаба: реальный
//   переключает хост-экран (onOpenSpecialties), студия лишь просит об этом.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Users } from 'lucide-react';
import type { Persona, Project, Session } from '../../types';
import { C, FONT, FS, ISLAND, R, SP } from '../../lib/design';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { Island } from '../../components/ui/Island';
import { IslandScaffold } from '../../components/ui/IslandScaffold';
import { PanelZone } from '../workspace/PanelZone';
import { PERSONAS_KEYS } from '../workspace/panelCatalog';
import { personasPanels } from '../workspace/panelStackState';
import { Button } from '../../components/ui/Button';
import { IconButton } from '../../components/ui/IconButton';
import { Modal } from '../../components/ui/Modal';
import { PillSwitch } from '../../components/ui/PillSwitch';
import { EmptyState } from '../../components/ui/EmptyState';
import { ICON_STROKE } from '../../components/ui/icons';
import { useIsMobile, useWindowWidth, TABLET_WIDE_MIN } from '../../lib/breakpoints';
import { ensurePersonasLoaded, usePersonas, bumpPersonas } from '../../lib/personas';
import { useMe } from '../../lib/defaultPersona';
import { personaLabel } from '../../lib/personaDisplay';
import { useAllProjects } from '../../features/projects/useAllProjects';
import { useSpecialtyCatalog } from '../../lib/specialties';
import { canPersona, personaRole } from '../../features/personas/personaRights';
import { PersonaForm } from '../../features/personas/PersonaForm';
import { AGENT_COLORS } from '../../components/AgentSelector';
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
import { getNav, navPush } from '../../lib/nav';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { PersonasRail, PersonasRailPanel } from './shell/PersonasRail';
import { PersonaProfile, type PersonaTab } from './shell/PersonaProfile';
import {
  catalogGroups, defaultAssistant, globalPersonas, personaNumbers, teamCatalog, teamLead, teamPersonas,
  type GlobalListMode, type GlobalTab, type StudioArea, type TeamTab,
} from './shell/studioModel';
import { talkToPersona, openPersonaSession } from './shell/chatNavigation';
import { GlobalHub } from './global/GlobalHub';
import { TeamHub } from './team/TeamHub';
import { TeamMemoryView } from './team/TeamMemoryView';
import { PersonaStudioTabs } from './tabs/PersonaStudioTabs';
import { buildStudioRights, studioProject, type StudioTabId } from './tabs/studioTabsModel';

export type { StudioArea, GlobalTab, TeamTab, GlobalListMode };

// Вкладки студии персоны из «Разделов персоны» визитки (порядок — как в списке):
// умений/привязок, проактивность, память, задачи, права. Обзор моделей и цепочек
// ('models') живёт секцией на самой визитке, в стрип не входит. 'rights' —
// effective-права персоны (вердикт 2b2205d7, п.1: у студии не было ни моделей,
// ни прав).
const SECTION_TABS: StudioTabId[] = ['bindings', 'automation', 'memory', 'tasks', 'rights'];

export interface PersonasStudioProps {
  // Проект, если студия открыта из проектной области: даёт команду, руководителя,
  // память и процессы фичи. Без проекта вкладка «Команда» показывает пустое состояние.
  project?: Project | null;
  initialArea?: StudioArea;
  initialPersonaId?: string | null;
  // Раздел студии персоны, открытый при монтировании/команде выбора:
  // 'bindings' | 'automation' | 'memory' | 'tasks' (визитка — null)
  initialSection?: PersonaTab | null;
  // Штамп команд внешнего выбора: хост-экран увеличивает его при каждом потреблении
  // канала (бэйдж, диплинк, popstate) — студия перечитывает initialPersonaId/initialSection,
  // даже когда id персоны не сменился (вердикт 072bcdb3, п.4: выбор обязан применяться)
  selectStamp?: number;
  // Открыть раздел хаба «Специальности»: реальный переключатель раздела (onHubTab)
  // делает хост-экран — голый navPush лишь переписал бы адрес (вердикт 072bcdb3, п.1).
  // Ключ роли (опционально) хост дописывает в адрес после переключения.
  onOpenSpecialties?: (key?: string | null) => void;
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
  initialSection = null, selectStamp = 0, onOpenSpecialties,
  onOpenSession, onAssembleTeam, isMobile: isMobileProp, onClose, embedded = false,
}: PersonasStudioProps) {
  const isMobileDetected = useIsMobile();
  const isMobile = isMobileProp ?? isMobileDetected;
  const width = useWindowWidth();
  // Нижняя граница полноценной двухколоночной работы (боковая колонка в потоке) —
  // токен TABLET_WIDE_MIN из breakpoints: у студии нет собственного порога
  // (значение не изменилось, было 1000 — хардкод сведён к токену).
  const wide = !isMobile && width >= TABLET_WIDE_MIN;

  const allPersonas = usePersonas();
  const me = useMe();
  const projects = useAllProjects();
  // Каталог специальностей — счётчик пункта «Специальности» в меню чипа
  // областей (шаг F): стор уже общий с разделом хаба, новых запросов нет
  const specialtyCatalog = useSpecialtyCatalog();

  const [area, setArea] = useState<StudioArea>(() => initialArea ?? (project ? 'team' : 'global'));
  const [listMode, setListMode] = useState<GlobalListMode>('global');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initialPersonaId);
  // На мобиле рейл и содержимое — два экрана: detail вытесняет список.
  const [detail, setDetail] = useState<boolean>(!!initialPersonaId);
  // Раздел визитки персоны: null — визитка, иначе вкладка «Разделов персоны»
  const [section, setSection] = useState<PersonaTab | null>(initialSection);
  // Правка карточки (PersonaForm): открывается «Открыть студию персоны» и
  // «Настроить» в обзоре цепочек (вердикт 2b2205d7, п.1)
  const [editing, setEditing] = useState(false);
  const [globalTab, setGlobalTab] = useState<GlobalTab>('overview');
  const [teamTab, setTeamTab] = useState<TeamTab>('overview');
  const [ready, setReady] = useState(false);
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
  // Счётчики областей для меню SectionChip чипа рельса (М1)
  const areaCounts = useMemo(() => ({
    global: assistants.length,
    team: team.length,
    specialties: specialtyCatalog?.length ?? 0,
  }), [assistants, team, specialtyCatalog]);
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
    setSection(null);
    setEditing(false);
    if (p.scope === 'global') setArea('global');
    else if (project && p.projectId === project.id) setArea('team');
    // Выбор пишется в адрес: refresh и возврат в раздел сохраняют его, «назад»
    // шагает по выборам (вердикт 072bcdb3, п.5; образец — selectPersona PersonasPage).
    // Повторный клик по уже выбранной записи истории не дублируем.
    if (getNav()?.persona !== p.id) navPush({ screen: 'personas', persona: p.id });
  }, [project]);

  // Команда внешнего выбора (бэйдж/диплинк/popstate): хост-экран потребляет канал
  // и поднимает штамп — выбор из initialPersonaId/initialSection применяется ВСЕГДА,
  // даже когда id совпадает с текущим (вердикт 072bcdb3, п.4). Адрес пишет канал, не студия.
  useEffect(() => {
    if (!selectStamp || !initialPersonaId) return;
    setSelectedId(initialPersonaId);
    setDetail(true);
    setSection(initialSection);
    setEditing(false);
    const p = allPersonas.find(x => x.id === initialPersonaId);
    if (p) {
      if (p.scope === 'global') setArea('global');
      else if (project && p.projectId === project.id) setArea('team');
    }
    // Эффект — по штампу: при перемонтировании по key начальные состояния применены
    // инициализаторами, здесь только новые команды хоста
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectStamp]);

  const openHome = useCallback(() => {
    setSelectedId(null); setDetail(true); setSection(null); setEditing(false);
  }, []);

  const talk = useCallback((p: Persona) => { void talkToPersona(p, nav); }, [nav]);
  const openSession = useCallback((s: Session) => { openPersonaSession(s, nav); }, [nav]);

  // «Открыть студию персоны» / «Настроить» в обзоре: открыть ПРАВКУ выбранной
  // персоны (вердикт 2b2205d7, п.1: раньше кнопка лишь переписывала тот же адрес
  // в history и оставляла визитку — правки в студии не было вовсе)
  const openStudio = useCallback(() => {
    setSection(null);
    setEditing(true);
  }, []);

  // Переход к разделу визитки (строки «Разделы персоны» и стрип вкладок):
  // видимое действие + адрес следует за разделом (вердикты 072bcdb3 п.2 и
  // 2b2205d7 п.3): суффикс '/automation' — только у проактивности; у остальных
  // разделов адрес голый, поэтому refresh открывает ту же панель, а не чужую.
  const gotoSection = useCallback((p: Persona, tab: PersonaTab) => {
    setEditing(false);
    if (p.id !== selectedId) {
      setSelectedId(p.id);
      setDetail(true);
      if (p.scope === 'global') setArea('global');
      else if (project && p.projectId === project.id) setArea('team');
    }
    setSection(tab);
    const view = tab === 'automation' ? 'automation' as const : undefined;
    const cur = getNav();
    const sameId = cur?.screen === 'personas' && cur.persona === p.id;
    if (!sameId || view !== cur?.personaView) {
      navPush({ screen: 'personas', persona: p.id, ...(view ? { personaView: view } : {}) });
    }
  }, [project, selectedId]);
  const openTab = gotoSection;

  // «Специальности» — свой раздел хаба: реальный переключает хост (onHubTab),
  // студия лишь просит (вердикт 072bcdb3, п.1; образец — openSpecialties PersonasPage)
  const openSpecialty = useCallback((key: string) => {
    const k = key && key !== 'none' ? key : null;
    if (onOpenSpecialties) onOpenSpecialties(k);
    else navPush(k ? { screen: 'specialties', specialty: k } : { screen: 'specialties' });
  }, [onOpenSpecialties]);

  const openSpecialties = useCallback(() => {
    if (onOpenSpecialties) onOpenSpecialties(null);
    else navPush({ screen: 'specialties' });
  }, [onOpenSpecialties]);

  // Выбор области — один обработчик для чипа на рельсе (шаг F, М1) и пилюли
  // мобильной шапки: «Специальности» — не область студии, а переход в свой
  // раздел хаба (реальный переключатель — хост, onOpenSpecialties)
  const pickArea = useCallback((v: StudioArea | 'specialties') => {
    if (v === 'specialties') { openSpecialties(); return; }
    setArea(v);
    setSelectedId(null);
    setDetail(!isMobile);
  }, [openSpecialties, isMobile]);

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
      {/* В разделе визитки или в правке — возврат к карточке персоны (на мобиле эта
          роль у кнопки «Назад к списку»: повторный вход сам сбрасывает раздел) */}
      {!isMobile && selected && (section || editing) && (
        <IconButton size="sm" ariaLabel="К визитке персоны" title="К визитке" variant="ghost"
          onClick={() => { setSection(null); setEditing(false); }}>
          <ArrowLeft size={16} strokeWidth={ICON_STROKE} color={C.textSecondary} />
        </IconButton>
      )}
      {/* «Закрыть» (шаг F): десктопный ряд шапки студии ушёл — кнопка живёт
          в тулбаре центра (когда onClose передал встраивающий экран) */}
      {!isMobile && onClose && (
        <div style={{ marginLeft: 'auto' }}>
          <Button variant="ghost" size="xs" onClick={onClose}>Закрыть</Button>
        </div>
      )}
    </div>
  );

  const centerBody = () => {
    if (!ready && allPersonas.length === 0) {
      return <div style={{ padding: SP.xxl }}><EmptyState icon={<Users size={22} strokeWidth={ICON_STROKE} />}
        title="Загружаю персон…" subtitle="Список придёт из раздела персон." inline isMobile={isMobile} /></div>;
    }
    if (selected) {
      // Права и карта прав студии — по матрице personaRights (единая точка):
      // роль зрителя в проекте персоны, контекст — проект персоны
      const selRole = personaRole(selected, projects);
      const selProject = studioProject(selected, projects);
      const canEditCard = canPersona(selRole, 'editCard', selProject);
      // Правка карточки: действующая инлайн-форма PersonaForm (как в прежней
      // студии персоны); сохранение перезаписывает стор персон
      if (editing) {
        return (
          <PersonaForm
            key={selected.id}
            persona={selected}
            projects={projects}
            onSaved={() => { setEditing(false); void bumpPersonas(); }}
            onCancelEdit={() => setEditing(false)}
          />
        );
      }
      // Раздел визитки — вкладки студии с действующими панелями (умения/привязки,
      // проактивность, память, задачи, права); без раздела — визитка
      if (section) {
        return (
          <PersonaStudioTabs
            persona={selected}
            accent={AGENT_COLORS[selected.avatar?.color ?? ''] ?? C.accent}
            projects={projects}
            role={selRole}
            isMobile={isMobile}
            tabs={SECTION_TABS}
            activeTab={section}
            // Стрип показывает только SECTION_TABS — приходящий id всегда PersonaTab.
            // Переход по стрипу пишет адрес (вердикт 2b2205d7, п.3): раньше клик
            // менял только локальное состояние, и адрес расходился с панелью
            onActiveTab={id => gotoSection(selected, id as PersonaTab)}
          />
        );
      }
      return (
        <PersonaProfile
          persona={selected}
          projects={projects}
          number={numbers.get(selected.id)}
          badge={selected.id === boss?.id ? 'Ассистент по умолчанию'
            : selected.id === lead?.id ? 'Руководитель проекта' : null}
          wide={wide}
          canChat={!project || selected.scope === 'global' || canChatTeam}
          canEdit={canEditCard}
          isMobile={isMobile}
          modelsRights={buildStudioRights(selRole, selProject)}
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

  // Одно описание каталога на обе ветки: мобильный остров (старый PersonasRail)
  // и десктопную панель (PersonasRailPanel, М1)
  const railCatalog = {
    area, project, groups, query,
    onQueryChange: setQuery,
    mode: listMode,
    onModeChange: setListMode,
    selectedId,
    homeActive: !selected,
    onOpenHome: openHome,
    onOpenPersona: openPersona,
    onNew: () => setNewScope(area === 'team' && !project ? 'global' : area === 'team' ? 'project' : 'global'),
    canCreate: area === 'global' || canCreateTeam,
    numbers,
  };

  /* Центр — на холсте с орнаментом (волна 3, шаг C): прозрачный, без заливки,
     рамки и тени. Шаг F это не меняет: рельс — остров панели, центр — прозрачный */
  const centerIsland = (
    <Island bg="transparent" borderColor="transparent" shadow="none" style={{ flex: 1, minWidth: 0 }}>
      {toolbar}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xl}px ${wide ? SP.xxl : SP.lg}px ${SP.xxxl}px` }}>
        <div style={{ maxWidth: 1020, margin: '0 auto' }}>
          {centerBody()}
        </div>
      </div>
    </Island>
  );

  const shell = (
    <>
      {/* Мобильная шапка 56 (десктопный ряд шаг F убрал: области — чип панели,
          «Закрыть» — тулбар центра). Мобильную ветку забирает шаг H (М2) */}
      {isMobile && (
        <header style={{
          height: 56, flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.md,
          padding: `0 ${SP.lg}px`,
        }}>
          <PillSwitch<StudioArea | 'specialties'>
            value={area}
            options={[
              { value: 'global', label: 'Глобальные' },
              { value: 'team', label: 'Команда' },
              { value: 'specialties', label: 'Специальности' },
            ]}
            onChange={pickArea}
            isMobile={isMobile}
          />
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: SP.sm }}>
            {onClose && (
              <Button variant="ghost" size="xs" onClick={onClose}>Закрыть</Button>
            )}
          </div>
        </header>
      )}

      {isMobile ? (
        /* Мобильная ветка без изменений до шага H: список — отдельный экран */
        <div style={{
          flex: 1, minHeight: 0, display: 'flex', gap: ISLAND.gap,
          padding: `${ISLAND.gap}px ${ISLAND.pad}px ${ISLAND.pad}px`,
        }}>
          {railVisible && (
            <Island bg={C.bgPanel} style={{ width: '100%', flexShrink: 0 }}>
              <PersonasRail {...railCatalog} isMobile />
            </Island>
          )}
          {centerVisible && centerIsland}
        </div>
      ) : (
        /* Десктоп (шаг F, М1): список персон — панель `personasList` на рельсе
           PanelZone (как «Знания»); открытость панели — в сторе personasPanels */
        <IslandScaffold
          centerBare
          left={(
            <PanelZone
              side="left"
              panelStack={personasPanels}
              allowedKeys={PERSONAS_KEYS}
              panels={{
                personasList: (
                  <PersonasRailPanel
                    {...railCatalog}
                    projects={projects}
                    counts={areaCounts}
                    onAreaPick={pickArea}
                  />
                ),
              }}
            />
          )}
          center={centerIsland}
        />
      )}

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
