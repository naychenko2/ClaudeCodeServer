import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import type { AuthState, Persona, Project, Session } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { HubHeader } from '../../components/HubHeader';
import { C, FONT, FS, R, SP, PANEL_ANIM, CONTENT_MAX_W, FAB_CLEAR_PAD } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { AGENT_COLORS } from '../../components/AgentSelector';
import { api } from '../../lib/api';
import { usePersonas, ensurePersonasLoaded, bumpPersonas, personaLabel } from '../../lib/personas';
import { useMe, refreshMe } from '../../lib/defaultPersona';
import { OPEN_INTRO_EVENT } from '../onboarding/OnboardingPage';
import { navPush, navReplace, getNav, parseHash, type NavSnapshot } from '../../lib/nav';
import { showToast } from '../../lib/toast';
import { Button, ConfirmDialog, IntroDot, IslandScaffold } from '../../components/ui';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { PersonaAvatar } from './PersonaAvatar';
import { useIsMobile } from '../../lib/breakpoints';
import { PanelZone } from '../../pages/workspace/PanelZone';
import { personasPanels } from '../../pages/workspace/panelStackState';
import { PERSONAS_KEYS } from '../../pages/workspace/panelCatalog';
import { PersonaList, type PersonaListMode } from './PersonaList';
import { PersonaForm, type PersonaFormHandle, type PersonaFormStatus } from './PersonaForm';
import { PersonaToolbar, type PersonaView } from './PersonaToolbar';
import { PersonaEditFab } from './PersonaEditFab';
import { PersonaPreview } from './PersonaPreview';
import { PersonaMemoryPanel } from './PersonaMemoryPanel';
import { PersonaBindingsPanel } from './PersonaBindingsPanel';
import { PersonaTasksPanel } from './PersonaTasksPanel';
import { PersonaAutomationPanel } from './PersonaAutomationPanel';
import { PersonaWizard } from './PersonaWizard';
import { PersonasHub } from './PersonasHub';
import { PersonaActivityFeed } from './PersonaActivityFeed';
import { usePersonasActivity } from './personasActivity';
import { DeletePersonaDialog } from './DeletePersonaDialog';
import { isProjectPersona, isSpherePersona, zoneLabel as zoneLabelOf } from '../../lib/personaZone';
import { personaRole, canPersona } from './personaRights';
import { useSpheres } from '../../lib/useSpheres';
import { useFeature, FLAGS } from '../../lib/featureFlags';

export function PersonasPage({ auth, onLogout, onHubTab }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}) {
  const isMobile = useIsMobile();
  // Раздел живёт на рельсе панелей: ширина, сворачивание и раскладка — в состоянии
  // зон (прежние sidebarMode и общая на все разделы ширина больше не нужны)
  // Раздел показывает глобальных персон, а по переключателю — вообще всех, вместе с
  // проектными. Дефолт «Глобальные»: у кого много проектных персон, список иначе
  // распухает и глобальные в нём тонут. Выбор запоминается на устройстве.
  const allPersonas = usePersonas();
  const [listMode, setListMode] = useState<PersonaListMode>(() =>
    localStorage.getItem('cc_personas_list_mode') === 'all' ? 'all' : 'global');
  useEffect(() => { localStorage.setItem('cc_personas_list_mode', listMode); }, [listMode]);
  const personas = useMemo(
    () => listMode === 'all' ? allPersonas : allPersonas.filter(p => p.scope === 'global'),
    [allPersonas, listMode]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Вкладка студии, на которую нужно сразу открыться (бэйдж автоматизации в чате) —
  // одноразовая, сбрасывается любым обычным выбором персоны из списка
  const [pendingView, setPendingView] = useState<PersonaView | null>(null);
  const [mobileView, setMobileView] = useState<'list' | 'card'>('list');
  // Режим создания новой персоны: мастер прямо в контентной зоне
  const [creating, setCreating] = useState(false);
  // Проекты — чтобы показать имя/зону проектной персоны и открыть её проект в «Поговорить»
  const [projects, setProjects] = useState<Project[]>([]);
  // Идёт создание чата по кнопке «Поговорить»
  const [talking, setTalking] = useState(false);

  // Карточка-приглашение «знакомство» на мобиле (п.5.1.2) — PersonasHub в мобильную
  // ветку не попадает вовсе, без этой точки рендера знакомство на мобиле необнаружимо.
  // Живёт над списком, а не внутри PersonaList — список переиспользуется панелью
  // «Команда» проекта, где личное приглашение не к месту.
  const me = useMe();
  const defaultPersona = me.defaultPersonaId ? allPersonas.find(p => p.id === me.defaultPersonaId) : undefined;
  const showMobileInvite = isMobile && me.loaded && me.needsOnboarding && !!defaultPersona;
  // Отклик на тап «Выбрать другого ассистента» (Д-3): scrollIntoView контейнера здесь
  // бесполезен — прокрутка живёт внутри самого PersonaList, а контейнер и так во вьюпорте,
  // поэтому браузер ничего не делал, и тап выглядел мёртвой кнопкой. Короткая рамка C.accent
  // (~400мс) честнее по смыслу «вот он, список»: видна всегда, даже когда список прокручен.
  const [listHighlight, setListHighlight] = useState(false);
  const highlightTimer = useRef<number | undefined>(undefined);
  const focusMobileList = () => {
    setListHighlight(true);
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setListHighlight(false), 400);
  };
  useEffect(() => () => window.clearTimeout(highlightTimer.current), []);

  useEffect(() => { void ensurePersonasLoaded(); }, []);
  useEffect(() => { api.projects.list().then(setProjects).catch(() => {}); }, []);

  // Зеркало списка персон для обработчика диплинка: подписка одна на монтирование,
  // а персоны могли ещё не догрузиться к моменту события
  const allPersonasRef = useRef(allPersonas);
  useEffect(() => { allPersonasRef.current = allPersonas; }, [allPersonas]);

  // Диплинк #/personas/{id} (старый #/agents/{id} парсится как алиас) — прямой заход/обновление
  // страницы. Плюс pending-канал cc_pending_persona_id + событие cc-open-persona — навигация
  // изнутри приложения (бэйдж автоматизации в чате глобальной персоны, см. lib/chatOrigin.ts),
  // когда раздел «Персоны» уже смонтирован и hash просто переключился на «#/personas» без id.
  useEffect(() => {
    const consume = () => {
      // Хинт с дашборда «Домой» (кнопка «Новая персона») — сразу открыть мастер создания
      if (sessionStorage.getItem('cc_pending_persona_create')) {
        sessionStorage.removeItem('cc_pending_persona_create');
        setSelectedId(null); setCreating(true); setMobileView('card');
        return;
      }
      const pending = sessionStorage.getItem('cc_pending_persona_id');
      if (pending) {
        sessionStorage.removeItem('cc_pending_persona_id');
        const view = sessionStorage.getItem('cc_pending_persona_view');
        sessionStorage.removeItem('cc_pending_persona_view');
        setSelectedId(pending); setMobileView('card');
        setPendingView(view === 'automation' ? 'automation' : null);
        // Диплинк на проектную персону — в дефолтном «Глобальные» её нет в списке, переключаем
        const target = allPersonasRef.current.find(p => p.id === pending);
        if (target && target.scope !== 'global') setListMode('all');
        navPush({ screen: 'personas', persona: pending });
        return;
      }
      const t = parseHash();
      if (t?.screen === 'personas' && t.personaId) {
        setSelectedId(t.personaId); setMobileView('card');
        setPendingView(t.personaView === 'automation' ? 'automation' : null);
        const target = allPersonasRef.current.find(p => p.id === t.personaId);
        if (target && target.scope !== 'global') setListMode('all');
      }
    };
    consume();
    window.addEventListener('cc-open-persona', consume);
    return () => window.removeEventListener('cc-open-persona', consume);
  }, []);

  // Back/forward браузера внутри раздела «Персоны»: восстанавливаем выбор персоны.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen !== 'personas') return;
      setCreating(false);
      setSelectedId(s.persona ?? null);
      setMobileView(s.persona ? 'card' : 'list');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const selected = personas.find(p => p.id === selectedId) ?? null;

  // Диплинк/выбор указывает на проектную персону — в глобальном разделе её нет, сбрасываем выбор
  useEffect(() => {
    if (selectedId && allPersonas.some(p => p.id === selectedId) && !personas.some(p => p.id === selectedId)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс выбора, если персоны диплинка нет в проекте
      setSelectedId(null); setMobileView('list');
      if (getNav()?.persona) navReplace({ screen: 'personas' });
    }
  }, [selectedId, allPersonas, personas]);

  // «Специальности» — свой раздел хаба (#/specialties), вход из меню аватара.
  // Отсюда в него уводит мостик со специальностью в карточке персоны.
  const openSpecialties = () => onHubTab('specialties');

  // view — опционально сразу открыть конкретную вкладку студии (бэйдж автоматизации
  // в чате, клик по событию памяти в ленте активности хаба и т.п.)
  const selectPersona = (id: string, view?: PersonaView) => {
    setCreating(false);
    setSelectedId(id); setMobileView('card'); setPendingView(view ?? null);
    // Переход к проектной/не-глобальной персоне: в дефолтном «Глобальные» её нет в
    // списке, страж ниже молча сбросил бы выбор. Переключаем listMode на 'all',
    // чтобы персону стало видно. В диплинк-ветке выше это уже сделано в consume().
    const target = allPersonas.find(p => p.id === id);
    if (target && target.scope !== 'global') setListMode('all');
    navPush({ screen: 'personas', persona: id });
  };
  const clearSelection = () => {
    setCreating(false);
    setSelectedId(null); setMobileView('list'); setPendingView(null);
    if (getNav()?.persona) navReplace({ screen: 'personas' });
  };
  // Кнопка «Новая персона» — мастер создания в контентной зоне
  const startCreate = () => {
    setSelectedId(null); setCreating(true); setMobileView('card');
    if (getNav()?.persona) navReplace({ screen: 'personas' });
  };

  // Удаление в два шага: запрос подтверждения (диалог) → само удаление.
  // DeletePersonaDialog сам обрабатывает 400 «нужен преемник» у дефолт-персоны.
  const [deleteTarget, setDeleteTarget] = useState<Persona | null>(null);
  const onDelete = (p: Persona) => setDeleteTarget(p);

  // «Поговорить»: создаём чат от лица персоны и уводим пользователя в раздел разговоров.
  // Глобальная персона → чат вне проекта (таб «Чаты»). Проектная → её проект и стартовая сессия.
  const talk = async (p: Persona) => {
    if (talking) return;
    setTalking(true);
    try {
      const session = await api.personas.createChat(p.id, {});
      if (session.projectId) {
        const proj = projects.find(x => x.id === session.projectId);
        if (!proj) { showToast('Персоны', 'Проект персоны недоступен.'); return; }
        // Стартовую сессию отдаём проекту через sessionStorage — её подхватит WorkspacePage
        sessionStorage.setItem('cc_pending_session', JSON.stringify(session));
        window.dispatchEvent(new CustomEvent('cc-open-session', { detail: { project: proj } }));
      } else {
        // Глобальная персона: её чат живёт среди обычных чатов. Активный чат ChatsPage
        // читает из localStorage (ключ cc_open_chat) при монтировании.
        localStorage.setItem('cc_open_chat', session.id);
        onHubTab('chats');
      }
    } catch (e) {
      showToast('Персоны', e instanceof Error ? e.message : 'Не удалось создать чат');
    } finally {
      setTalking(false);
    }
  };

  // Открыть СУЩЕСТВУЮЩИЙ чат персоны (из «Недавних разговоров» обзора) —
  // та же навигация, что у talk(), но без создания новой сессии.
  const openSession = (session: Session) => {
    if (session.projectId) {
      const proj = projects.find(x => x.id === session.projectId);
      if (!proj) { showToast('Персоны', 'Проект чата недоступен.'); return; }
      sessionStorage.setItem('cc_pending_session', JSON.stringify(session));
      window.dispatchEvent(new CustomEvent('cc-open-session', { detail: { project: proj } }));
    } else {
      localStorage.setItem('cc_open_chat', session.id);
      onHubTab('chats');
    }
  };

  const sidebar = (
    <>
      <PersonaList personas={personas} selectedId={selectedId} onSelect={selectPersona} onNew={startCreate}
        mode={listMode} onModeChange={setListMode} projects={projects} />
    </>
  );

  // Панель рельсы «Персоны» — тот же список; заголовок рисует PanelShell
  const zonePanels = {
    personasList: (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
        {sidebar}
      </div>
    ),
  };

  const centerPane = creating
    ? <PersonaCreatePane
        projects={projects}
        onOpenStudio={p => selectPersona(p.id)}
        onStartChat={p => void talk(p)}
        onCancel={clearSelection}
        onBack={isMobile ? clearSelection : undefined} />
    : selected
    ? <PersonaStudio
        key={selected.id}
        persona={selected}
        projects={projects}
        talking={talking}
        initialView={pendingView}
        onDelete={() => onDelete(selected)}
        onTalk={() => talk(selected)}
        onOpenSession={openSession}
        onOpenSpecialties={openSpecialties}
        onBack={clearSelection}
        hero={!isMobile}
        isMobile={isMobile} />
    : <PersonasHub
        personas={personas}
        talking={talking}
        onTalk={talk}
        onOpenSession={openSession}
        onNew={startCreate}
        onOpenPersonaView={selectPersona} />;

  const hasContent = creating || !!selected;

  // «Активность» на мобиле (QA Fold 8 round 2, F2): PersonasHub в мобильную ветку не
  // попадает, и лента активности там пропадала совсем. Рисуем её отдельной карточкой
  // под витриной (на мобиле витрина — сам список персон), во всю ширину и со своим
  // потолком прокрутки: без потолка лента вытесняет список за нижнюю кромку экрана.
  // Хук зовём всегда (правило хуков), фетч дешёвый и общий с хабом.
  const { items: mobileActivityItems, loading: mobileActivityLoading } = usePersonasActivity(personas);
  const [mobileActivityOpen, setMobileActivityOpen] = useState(false);

  const body = isMobile ? (
    (mobileView === 'card' && hasContent)
      ? (
        <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: C.bgPanel }}>
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto' }}>
            {centerPane}
          </div>
        </div>
      )
      : (
        <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: C.bgPanel }}>
          {showMobileInvite && defaultPersona && (
            <div style={mobileInviteCard}>
              <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
                <div style={{ position: 'relative', flex: 'none' }}>
                  <PersonaAvatar persona={defaultPersona} size={32} />
                  <IntroDot size={6} />
                </div>
                <div style={mobileInviteTitle}>Ваш ассистент пока стандартный</div>
              </div>
              <div style={mobileInviteText}>Познакомьтесь — он получит имя, характер и будет помнить, чем вы занимаетесь. Пара минут разговора.</div>
              <Button variant="primary" size="md" fullWidth leftIcon={<Sparkles size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
                onClick={() => window.dispatchEvent(new CustomEvent(OPEN_INTRO_EVENT))}>
                Познакомиться
              </Button>
              <Button variant="ghost" size="md" fullWidth onClick={focusMobileList}>Выбрать другого ассистента</Button>
            </div>
          )}
          {!mobileActivityOpen && (
            <div style={{
              flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column',
              // Рамка всегда 2px (outline не двигает layout), анимируется только её цвет —
              // переход берём из PANEL_ANIM, новых значений в шкалы не заводим
              outline: `2px solid ${listHighlight ? C.accent : 'transparent'}`,
              outlineOffset: -2,
              transition: `outline-color ${PANEL_ANIM}`,
            }}>{sidebar}</div>
          )}
          <div style={mobileActivityOpen ? mobileActivityCardOpen : mobileActivityCard}>
            <PersonaActivityFeed
              personas={personas}
              items={mobileActivityItems}
              loading={mobileActivityLoading}
              expanded={mobileActivityOpen}
              onToggleExpanded={() => setMobileActivityOpen(v => !v)}
              onOpenSession={openSession}
              onOpenPersonaView={selectPersona}
              scrollMaxHeight={mobileActivityOpen ? undefined : MOBILE_ACTIVITY_FEED_H}
            />
          </div>
        </div>
      )
  ) : (
    // Десктоп: рельса панелей по краям | центр на холсте (hero-стиль: студия сама
    // рисует тулбар на холсте + контент-остров; хаб — на холсте)
    <IslandScaffold
      left={<PanelZone side="left" panelStack={personasPanels} allowedKeys={PERSONAS_KEYS} panels={zonePanels} />}
      right={<PanelZone side="right" panelStack={personasPanels} allowedKeys={PERSONAS_KEYS} panels={zonePanels} />}
      centerBare
      // Компенсация перекоса зон — только для хаба: его сетка ограничена
      // CONTENT_MAX_W и без компенсации съезжает вслед за центром, стоит открыть
      // панель с одной стороны. Студия и создание персоны резиновые — им нечего
      // компенсировать, ширина не передаётся.
      centerContentWidth={hasContent ? undefined : CONTENT_MAX_W}
      center={
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {centerPane}
        </div>
      }
    />
  );

  return (
    <PageCanvas>
      <HubHeader value="personas" onTab={onHubTab} auth={auth} onLogout={onLogout} />
      <div style={{ flex: 1, minHeight: 0 }}>{body}</div>
      {deleteTarget && (
        <DeletePersonaDialog
          persona={deleteTarget}
          onDeleted={() => { bumpPersonas(); clearSelection(); setDeleteTarget(null); }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </PageCanvas>
  );
}

// Панель создания новой персоны — пошаговый мастер (единая точка входа:
// по описанию / из шаблона / с нуля).
function PersonaCreatePane({ projects, onOpenStudio, onStartChat, onCancel, onBack }: {
  projects: Project[];
  onOpenStudio: (p: Persona) => void;
  onStartChat: (p: Persona) => void;
  onCancel: () => void;
  onBack?: () => void;
}) {
  const isMobile = useIsMobile();
  return (
    <PersonaWizard
      scope="global"
      projects={projects}
      onOpenStudio={onOpenStudio}
      onStartChat={onStartChat}
      onCancel={onCancel}
      onBack={onBack}
      isMobile={isMobile}
    />
  );
}

// Студия персоны: центральная область = обзор-визитка (дефолт), инлайн-форма
// профиля ИЛИ долгая память. Чата здесь нет — разговор живёт среди обычных
// чатов (кнопка «Поговорить»). Экспортирована: её гейт по роли проверяется
// PersonasPage.gate.test.ts отдельным рендером (whole-page SSR не годится:
// страница тянет за собой хаб, рельсу панелей и навигацию).
export function PersonaStudio({ persona, projects, talking, initialView, onDelete, onTalk, onOpenSession, onOpenSpecialties, onBack, isMobile, hero }: {
  persona: Persona;
  projects: Project[];
  talking: boolean;
  // Вкладка, на которую нужно сразу открыться (бэйдж автоматизации в чате) — только при монтировании
  initialView?: PersonaView | null;
  onDelete: () => void;
  onTalk: () => void;
  onOpenSession: (s: Session) => void;
  // Мостик T9 — кнопка «Специальность: … →» в PersonaPreview
  onOpenSpecialties: () => void;
  onBack?: () => void;
  isMobile: boolean;
  // Стиль Islands (десктоп): тулбар — заголовок раздела на холсте, контент — остров
  hero?: boolean;
}) {
  // Активный вид: профиль (визитка/форма), умения, память или задачи.
  // Компонент перемонтируется по key={persona.id} — смена персоны сама сбрасывает вид на профиль.
  const [view, setView] = useState<PersonaView>(initialView ?? 'preview');
  // Развёрнута ли форма правки профиля (внутри вида «Профиль»). key={persona.id}
  // перемонтирует компонент, так что смена персоны сбрасывает editing сама.
  const [editing, setEditing] = useState(false);
  // Подтверждение отмены несохранённых изменений — через ConfirmDialog вместо window.confirm
  const [confirmDiscard, setConfirmDiscard] = useState<null | (() => void)>(null);

  // Императивный доступ к форме профиля + её состояние (для кнопок тулбара)
  const formRef = useRef<PersonaFormHandle>(null);
  const [status, setStatus] = useState<PersonaFormStatus>({ canSave: false, saving: false, dirty: false });
  const onStatus = useCallback((s: PersonaFormStatus) => {
    setStatus(prev => (prev.canSave === s.canSave && prev.saving === s.saving && prev.dirty === s.dirty ? prev : s));
  }, []);

  // Навигация между вкладками: если правим и есть несохранённое — сначала спросить
  const goView = (v: PersonaView) => {
    if (editing && status.dirty) { setConfirmDiscard(() => () => { setEditing(false); setView(v); }); return; }
    setEditing(false);
    setView(v);
  };

  const isProjectScope = isProjectPersona(persona);
  const spheres = useSpheres(useFeature(FLAGS.spheres));
  // W3-F1d: гейт по роли в студии персоны (матрица §2 разреза
  // docs/research/shared-projects-personas-cut-2026-11.md §3.4): роль — только через
  // personaRole по проекту персоны; список projects здесь же, откуда берётся имя зоны.
  // Закрытое прячется целиком: тулбар и визитка не обещают того, что бэк откажет
  // участнику. Нет роли (своя персона / обычный проект / старый бэк) и владелец — всё, как раньше.
  const project = isProjectScope ? projects.find(p => p.id === persona.projectId) : undefined;
  const role = personaRole(persona, projects);
  const mayChat = canPersona(role, 'chat', project);
  const mayDelete = canPersona(role, 'delete', project);
  const mayLead = canPersona(role, 'makeLead', project);
  const zoneName = isProjectScope ? (project?.name ?? persona.projectId ?? 'Проект') : null;
  const zoneLabel = isProjectScope ? `Проект · ${zoneName}`
    : isSpherePersona(persona) ? zoneLabelOf(persona, { sphereName: id => spheres.find(x => x.id === id)?.name }, true)
    : 'Глобальный';

  // Живой цвет из формы (перекрашивает акцент мгновенно) с фолбэком на сохранённый
  const [liveColor, setLiveColor] = useState<string | undefined>(undefined);
  const accent = AGENT_COLORS[liveColor ?? persona.avatar?.color ?? ''] ?? C.accent;

  // Смена дефолта: бэковый make-default действует по области персоны (PersonasController:
  // «глобальную — личным дефолтом владельца, проектную — дефолтом её проекта»), поэтому
  // состояние и тексты здесь тоже по области: глобальная — против me.defaultPersonaId,
  // проектная — против project.defaultPersonaId (её руководитель, как в панели проекта).
  // Локальная отметка после успешного назначения держит бейдж и подтверждение честными:
  // projects родителя по broadcast не перечитывается, own-persona — обновится через refreshMe.
  const me = useMe();
  const [assignedDefaultId, setAssignedDefaultId] = useState<string | null>(null);
  const defaultOwnerId = assignedDefaultId ?? (isProjectScope ? project?.defaultPersonaId ?? null : me.defaultPersonaId);
  const isDefault = defaultOwnerId === persona.id;
  // Кандидат ждёт подтверждения: смена СУЩЕСТВУЮЩЕГО дефолта — только через диалог
  // (защита от случайного клика мимо пункта меню); первое назначение — сразу.
  const [confirmDefault, setConfirmDefault] = useState(false);
  const allPersonas = usePersonas();
  const currentDefault = defaultOwnerId ? allPersonas.find(p => p.id === defaultOwnerId) : undefined;
  const makeDefault = async () => {
    try {
      await api.personas.makeDefault(persona.id);
      await refreshMe();
      setAssignedDefaultId(persona.id);
      showToast('Персоны', isProjectScope
        ? `«${personaLabel(persona)}» — теперь руководитель проекта.`
        : `«${personaLabel(persona)}» — теперь ваша персона по умолчанию.`);
    } catch (e) {
      showToast('Персоны', e instanceof Error ? e.message : isProjectScope
        ? 'Не удалось назначить руководителя проекта.'
        : 'Не удалось назначить персону по умолчанию.');
    }
  };
  const requestMakeDefault = () => {
    if (defaultOwnerId && defaultOwnerId !== persona.id) setConfirmDefault(true);
    else void makeDefault();
  };

  const content = view === 'memory'
    // Память — под тулбаром, свой заголовок не нужен (идентичность уже в тулбаре).
    // Роль — из personaRole выше (хвост ревью 7efb03bd): без неё панель считает роль null
    // («как раньше, всё открыто») и показывает читателю все кнопки записи.
    ? <div style={{ flex: 1, minHeight: 0 }}><PersonaMemoryPanel persona={persona} isMobile={isMobile} embedded role={role} project={project ?? null} /></div>
    : view === 'tasks'
    // Задачи — отфильтрованный вид реальных задач, где персона исполнитель
    ? <div style={{ flex: 1, minHeight: 0 }}><PersonaTasksPanel persona={persona} isMobile={isMobile} /></div>
    : view === 'knowledge'
    // Знания — привязки источников и правил (фича persona-bindings)
    ? <div style={{ flex: 1, minHeight: 0 }}>
        <PersonaBindingsPanel persona={persona} projects={projects} accent={accent} isMobile={isMobile} />
      </div>
    : view === 'automation'
    // Проактивность — правила «событие → действие» (событийно-управляемая автоматизация)
    ? <div style={{ flex: 1, minHeight: 0 }}>
        <PersonaAutomationPanel persona={persona} projects={projects} accent={accent} isMobile={isMobile} />
      </div>
    : editing
    // Профиль в режиме правки — инлайн-форма (действия — в тулбаре); успешное
    // сохранение возвращает к визитке
    ? <div style={{ flex: 1, minHeight: 0 }}>
        <PersonaForm ref={formRef} persona={persona} projects={projects} onStatus={onStatus}
          onColorChange={setLiveColor} onOpenMemory={() => goView('memory')}
          onOpenKnowledge={() => goView('knowledge')}
          // «Отменить» футера формы — тот же выход из правки, что кнопка тулбара ниже
          onCancelEdit={() => { if (status.dirty) setConfirmDiscard(() => () => setEditing(false)); else setEditing(false); }}
          onSaved={() => setEditing(false)} onDelete={() => onDelete()} />
      </div>
    // Профиль — read-only визитка со сводкой и недавними разговорами
    : <div style={{ flex: 1, minHeight: 0 }}>
        <PersonaPreview persona={persona} accent={accent} talking={talking} zoneLabel={zoneLabel}
          onTalk={mayChat ? onTalk : undefined} onOpenSession={onOpenSession}
          onEditProfile={() => setEditing(true)}
          onOpenKnowledge={() => goView('knowledge')}
          onOpenTasks={() => goView('tasks')}
          onOpenAutomation={() => goView('automation')}
          onOpenMemory={() => goView('memory')}
          onOpenSpecialties={onOpenSpecialties} isMobile={isMobile} />
      </div>;

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <PersonaToolbar
        mode="edit"
        persona={persona}
        accent={accent}
        zoneLabel={zoneLabel}
        view={view}
        onView={goView}
        editing={editing}
        onEdit={() => setEditing(true)}
        onCancelEdit={() => { if (status.dirty) setConfirmDiscard(() => () => setEditing(false)); else setEditing(false); }}
        status={status}
        onDelete={mayDelete ? () => onDelete() : undefined}
        isDefault={isDefault}
        onMakeDefault={mayLead ? requestMakeDefault : undefined}
        onSave={() => void formRef.current?.save()}
        onBack={onBack}
        isMobile={isMobile}
        hero={hero}
      />
      {/* Тонкая акцентная полоса персоны — разделитель шапки и контента
          (в hero заменяет нижнюю границу тулбара, контент живёт прямо на холсте) */}
      <div style={{ flex: 'none', height: 2, background: `${accent}55` }} />
      {content}

      {/* Плавающая «Редактировать» на мобиле — вместо карандаша в тулбаре */}
      {isMobile && view === 'preview' && !editing && (
        <PersonaEditFab accent={accent} onClick={() => setEditing(true)} />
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
      {confirmDefault && (
        // Текст — по области действия: у проектной персоны это смена руководителя проекта
        // (та же формулировка, что в панели проекта ProjectPersonasPanel), у глобальной —
        // личный дефолт. Разные дела одним словом «собеседник» называть нельзя.
        <ConfirmDialog
          title={isProjectScope ? 'Сменить руководителя проекта?' : 'Сменить основного собеседника?'}
          subtitle={isProjectScope
            ? <>Сейчас проект ведёт <b>{currentDefault ? personaLabel(currentDefault) : '—'}</b>. Руководителем станет <b>{personaLabel(persona)}</b> — прежняя останется в команде проекта.</>
            : <>Сейчас это <b>{currentDefault ? personaLabel(currentDefault) : '—'}</b>. Новые чаты начнёт <b>{personaLabel(persona)}</b> — прежняя останется на месте, её можно позвать в любой момент.</>}
          confirmLabel="Сменить"
          onConfirm={() => { setConfirmDefault(false); void makeDefault(); }}
          onCancel={() => setConfirmDefault(false)}
        />
      )}
    </div>
  );
}

// Карточка-приглашение «знакомство» (мобиль, п.5.1.2 волны 5) — над списком,
// не внутри PersonaList (та переиспользуется панелью «Команда» проекта)
const mobileInviteCard: React.CSSProperties = {
  flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: SP.sm,
  background: C.accentLight, border: `1px solid ${C.border}`, borderRadius: R.xl,
  padding: SP.md, margin: `${SP.md}px ${SP.md}px 0`,
};
const mobileInviteTitle: React.CSSProperties = {
  fontFamily: FONT.serif, fontSize: FS.md, fontWeight: 600, color: C.textHeading, lineHeight: 1.3,
};
const mobileInviteText: React.CSSProperties = { fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 };

// «Активность» на мобиле (F2): своя карточка под списком персон, во всю ширину.
// Потолок ленты 220 — по спеке; выше ленты живёт её шапка с фильтрами, поэтому карточка
// сама по себе получается ощутимо выше и в поток встаёт фиксированным блоком (flex: none).
const MOBILE_ACTIVITY_FEED_H = 220;
const mobileActivityCard: React.CSSProperties = {
  flex: 'none', background: C.bgCard, border: `1px solid ${C.borderLight}`,
  borderRadius: R.xl, padding: SP.md, margin: SP.md,
};
// Раскрытая «Активность» («Показать всё») забирает пространство списка — так же, как в
// хабе разворот ленты вытесняет витрину. Прокрутка тут своя, потолок ленты снимается —
// а с ним и отступ ленты под круглешок AI, поэтому запас под кнопку (FAB_CLEAR_PAD) несёт
// сама карточка: иначе последняя строка и «Показать ещё» остаются под кнопкой
const mobileActivityCardOpen: React.CSSProperties = {
  flex: 1, minHeight: 0, overflowY: 'auto',
  background: C.bgCard, border: `1px solid ${C.borderLight}`,
  borderRadius: R.xl, padding: SP.md, margin: SP.md,
  paddingBottom: `max(${SP.md}px, ${FAB_CLEAR_PAD})`,
};
