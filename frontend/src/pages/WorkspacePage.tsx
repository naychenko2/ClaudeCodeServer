import { useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect, useReducer, type ReactNode } from 'react';
import { anchorFor, nextFileTaskAnchor, type FileTaskAnchor } from '../lib/featureOpenFile';
import { Plus, MessageCircle, Network, Puzzle, GitCompare, BookOpen, DraftingCompass, ListChecks, Plug, Settings, Lightbulb, TriangleAlert, WifiOff, Search, LayoutGrid, type LucideIcon } from 'lucide-react';
import type { Project, ProjectSubject, Session, SkillsData, SkillInfo, AuthState, Task, ProjectService, SessionContextEntry, ChildSurface, Persona } from '../types';
import { displayNameOf } from '../types';
import { DeviceAgentGate } from '../components/DeviceAgentGate';
import { ProjectFeature } from '../types';
import { useProjectFeature, projectPanelKeysAllowed } from '../lib/projectCapabilities';
import { SessionList } from '../components/SessionList';
import { FileExplorer } from '../components/FileExplorer';
import { ChatPanel } from '../components/ChatPanel';
import { ReturnToChatChip } from '../components/chat/ReturnToChatChip';
import { FileViewer } from '../components/FileViewer';
import { GitCommitView, MobileCommitScreen } from '../components/GitCommitView';
import { MobileDiffScreen } from '../components/DiffView';
import { GitChangesRail } from '../components/GitChangesRail';
import { VideoPanel } from '../features/video/VideoPanel';
import { useVideoPlaying, useVideoCenter } from '../lib/videoStage';
import { keyAllowed, pluginPanelKey, isPluginPanelKey, workspaceKeysFor, childWorkspaceKeys, type PanelKey, type RailBadgeInfo } from './workspace/panelCatalog';
import { getPanelSheet, setPanelSheet } from '../lib/panelSheetState';
// M2-S0 (разрез 63897123 §2): мобильный шов — резолвер разрешённых панелей (K1),
// реестр мобильных тел (K2) и шторка без привязки к области (K3)
import { resolveMobilePanels, mobileRailKeys, resolveSheetPanel, setMobileSheetHost, SESSION_PANEL_KEYS, MOBILE_MODAL_KEYS, type MobilePanelDeps, type MobilePanelEntry } from './workspace/mobilePanels';
import { MOBILE_BODIES, pluginBody, type MobileBodyCtx } from './workspace/mobilePanelBodies';
import { MobilePanelSheet } from './workspace/MobilePanelSheet';
import { CountBadge } from '../components/ui/CountBadge';
import { InlineSegmented } from '../components/ui/InlineSegmented';
import { ProjectIcon } from '../features/projects/ProjectIcon';
import { useFeaturesIndex } from '../lib/featuresIndex';
import type { FeatureIndexFeature } from '../types/featureIndex';
import { ProgressBar } from '../components/ui/ProgressBar';
import { KnowledgePanel } from '../components/KnowledgePanel';
import { ModelsSpendModal } from '../features/modelsSpend/ModelsSpendModal';
import { PaymentReminderBar } from '../features/modelsSpend/PaymentReminderBar';
import { ProjectIntroCard } from '../features/projects/ProjectIntroCard';
import { LeadCard } from '../features/projects/LeadCard';
import { IntroDoneStrip } from '../features/projects/IntroDoneStrip';
import { hasPendingOpen, subscribeModelProvidersNav } from '../lib/modelProvidersNav';
import { joinProject, leaveProject, onMessage, onReconnected } from '../lib/signalr';
import { readStoredUserId } from '../lib/offline';
import { beginSelfNav } from '../lib/selfNav';
import { loadWorkspaceState, saveWorkspaceState, loadFileFullscreenPref, saveFileFullscreenPref, isLeftTab, LEFT_TABS, type LeftTab } from '../lib/workspaceState';
import { api, type PluginInfo, type PluginPanelView } from '../lib/api';
import { chatNeighborForArchive } from '../lib/chatUpdate';
import { SUBSYSTEMS, useActiveSubsystemKeys, useSubsystem, isSubsystemEnabled } from '../lib/subsystems';
import { REVEAL_PANEL_EVENT, SLOT_WORKSPACE_PANEL_DEF, useSlot, useSlotItem, type RevealPanelDetail } from '../lib/subsystems/registry';
import { markGenPanelDismissed } from '../lib/genPanelDismissed';
import { ContextPanelHost } from '../components/generation/ContextPanelHost';
import type { WorkspacePanelDefApi, WorkspacePanelDefCtx, WorkspacePanelNotesCtx, WorkspacePanelArchCtx, WorkspaceCenterDocCtx } from '../lib/subsystems/registryCore';
import { isArchivedChat, matchChatFilter, loadChatFilters } from '../lib/chatFilters';
import { markChatRead } from '../lib/chatReadState';
import { refreshProjectActivity } from '../lib/projectActivity';
import { useWatchdogPresence } from '../lib/watchdogPresence';
import { acceptDraftReplyInWorkspace } from '../lib/draftReply';
import { C, FONT, FS, R, SHADOW, SP, Z } from '../lib/design';
import { MOBILE_MAX, MOBILE_QUERY, TABLET_MAX } from '../lib/breakpoints';
import { PillSwitch } from '../components/Toolbar';
import { ToolbarOverflowMenu, type OverflowItem } from '../components/ToolbarOverflowMenu';
import type { HubTabValue } from '../components/HubTabs';
import { HubHeader } from '../components/HubHeader';
import { getLocalModelEngineStats, useLocalModelWatcher } from '../features/localModel/useLocalModelWatcher';
import { menuStatus, triggerDot, triggerTitleFor } from '../features/localModel/format';
// «Гигиена диска» (S5): хук-сторож кормит стор снимка (точка рельса горит и при
// закрытой панели), форматтеры — тон и текст точки/статуса меню
import { useHygieneSnapshot, getHygieneSnapshot } from '../features/projectHygiene/useHygieneSnapshot';
import { hygieneDot, hygieneMenuStatus } from '../features/projectHygiene/format';
import { PluginFrame, PluginPanelsSwitcher, useHasInstalledPlugins, useInstalledPlugins, panelDisplayName, pluginIconFor } from '../features/plugins';
import { BackButton, Button, IconButton, Modal } from '../components/ui';
import { PressableArea } from '../components/ui/PressableArea';
import { Menu, MenuItem } from '../components/ui/Menu';
import { LogOut, User } from 'lucide-react';
import { PageCanvas } from '../components/ui/PageCanvas';
import { ICON_SIZE, ICON_STROKE } from '../components/ui/icons';
import { showToast } from '../lib/toast';
import { showArchivedToast } from '../lib/archiveToast';
import { navPush, navReplace, parseHash, getNav, navDirection, noteNavPop, type NavSnapshot } from '../lib/nav';
import { findReturnTicket } from '../lib/chatReturn';
import { BUCKET_COLOR, BUCKET_WORD, FeatureCenter, ProjectFeaturesSegment } from '../components/feature/FeatureCenter';
import { ProjectChatsSegment } from '../components/ProjectChatsSegment';
import type { FeaturePageBackTarget } from '../components/feature/FeaturePage';
import { recordBackNav, clearBackNav, getBackNav } from '../lib/featureBackNav';
import { focusFeatureStage, setFeaturePageTab, requestFeatureTitleFocus } from '../lib/featurePage';
import { centerFingerprint as computeCenterFingerprint } from '../lib/centerOccupancy';
import type { CenterOccupancy } from '../lib/centerOccupancy';
import { useFeature, FLAGS } from '../lib/featureFlags';
import { EditDialog } from '../features/projects/dialogs/EditDialog';
import { ProjectSettingsScreen } from '../features/projects/ProjectSettingsScreen';
import { OwnerSettingsNotice } from '../features/projects/members/OwnerSettingsNotice';
import { isParticipant } from '../features/projects/members/participantGate';
import { TasksPanel } from '../features/tasks/TasksPanel';
import { useTaskFilters, useTaskGroupTab } from '../lib/taskFilters';
import { TaskDetailsPane } from '../features/tasks/TaskDetailsPane';
import { TaskBoard } from '../features/tasks/board/TaskBoard';
import { BoardColumnsDialog } from '../features/tasks/board/BoardColumnsDialog';
import { resolveColumns, taskColumnKey, ensureTasksLoaded, getTaskById } from '../lib/tasks';
import type { BoardColumn } from '../types';
import { useTasks } from '../lib/tasks';
import { useGitState, ensureGit, loadGitBranches, loadUnpushedLog, setActiveSessionForChangedBy } from '../lib/git';
import { useExternalPreviewLinksState, ensureExternalPreviewLinks } from '../hooks/useExternalPreviewLinks';
import { plural } from '../lib/plural';
import { applyContextUpdated, loadChatContext, setActiveChatForContext } from '../lib/chatContext';
import { ensurePersonasLoaded, setPersonasChildMode, usePersonas } from '../lib/personas';
import { isGlobalPersona, isProjectTeam } from '../lib/personaZone';
import { useSessionArtifacts } from '../hooks/useSessionArtifacts';
import { noteCompanionSwitchIn } from '../hooks/useSession';
import { createChatWithContextPersona, type ProjectChatContext } from '../lib/defaultPersona';
// Выбор движка при создании (H5F): область черновика владелец/проект, single-flight и
// сверка позднего ответа; контрол — components/chat/HarnessPicker
import { harnessScopeKey, isHarnessScopeCurrent, pickHarnessRequestKey, singleFlightCreate } from '../lib/harnessChoice';
import { HarnessPicker } from '../components/chat/HarnessPicker';
import { chatToRestore, createLatestGuard, encodePendingChat, parsePendingChat } from '../lib/pendingProjectChat';
import { afterChatSwitcherClosed } from '../features/home/chatSwitcherHistory';
import { ProjectPersonasPanel, ProjectPersonaPane } from '../features/personas/ProjectPersonasPanel';
import type { PersonaView } from '../features/personas/PersonaToolbar';
import { TeamCommandCenter } from '../features/personas/TeamCommandCenter';
import { ToolsSidebar } from '../components/tools/ToolsSidebar';
import { TerminalView } from '../components/terminal/TerminalView';
import { PreviewView } from '../components/preview/PreviewView';
import * as terminalApi from '../lib/terminalSignalr';
import { DesktopWorkspace, pageYieldsCenterToFile } from './workspace/DesktopWorkspace';
import { useProjectTerminals } from '../hooks/useProjectTerminals';
import { useProjectServices } from '../hooks/useProjectServices';
import { TerminalPanelContent, PreviewPanelContent } from './workspace/panels';
import { DocsPanel, DocMobileScreen } from './workspace/DocsPanel';
import { DossierHistoryPanel, DossierMobileScreen } from './workspace/DossierHistoryPanel';
import { wsPanels } from './workspace/panelStackState';
import { computeTabsFit } from './workspace/mobileTabsFit';
import { CodeGraphPanel } from '../features/codegraph/CodeGraphPanel';
import { SkillsPanel } from '../components/SkillsPanel';
// П7: мобильные экраны из «Все панели» — граф списком, архитектура деревом,
// инструменты (MCP) и сервисы строками
import { useSkillMuted } from '../lib/skillsMute';
import { CodeGraphDocument } from '../features/codegraph/CodeGraphDocument';
import { buildCodeGraph } from '../lib/codeGraph';
import { useReaderPanel } from './workspace/reader/useReaderPanel';
import { ReaderMobileScreen } from './workspace/reader/ReaderMobileScreen';
import { ChatContextBar } from '../features/chatContext/ChatContextBar';
import { useHasChatContext } from '../lib/chatContext';
import { listProjectSessions } from '../lib/sessionsList';
// Детская поверхность (Ф1f, ADR-041 ред. 8): слоты ребёнка живут в этом экране —
// разбор снимка, опрос времени, предметы, плашка, заставка, стоп-сигнал, ворота правил.
import { useChildSurface } from '../features/childMode/useChildSurface';
import { useChildStatus } from '../features/childMode/useChildStatus';
import { childApi, type ChildSubjectWithViewers } from '../features/childMode/api';
import { ChildTimeBadge } from '../features/childMode/ChildTimeBadge';
import { ChildTimeUpScreen } from '../features/childMode/ChildTimeUpScreen';
import { ChildHintsPanel } from '../features/childMode/ChildHintsPanel';
import { ChildRulesOnboarding, type ChildRulesBrief } from '../features/childMode/ChildRulesOnboarding';
import type { ChildWorkspaceProps } from '../features/childMode/types';
import { ChildCenterEmpty } from '../features/childMode/ChildCenterEmpty';
import { ChildLessonsPanel } from '../features/childMode/ChildLessonsPanel';
import type { ChildRulesBlockReason, ChildStatus } from '../features/childMode/types';
import type { ChildLessonHeaderData } from '../features/childMode/ChildLessonHeader';
import { Island, IslandHeader } from '../components/ui/Island';
import { EmptyState } from '../components/ui/EmptyState';

// Читателям списка чатов, которым не нужна секундная свежесть (сторожа, проверка восстановленного
// чата, переход из карточки задачи), хватает результата не старше этого: опрос SessionList держит
// его свежим, а лишний запрос на каждый переход не нужен. Устаревший список без нужного чата не годится
// (mustContain) — идём на сервер.
const FRESH_LIST_MS = 10_000;

// Секции проекта под шапкой 56 (П1 волны мобильного редизайна): смена на месте,
// стек не растёт. leftTab синхронизируется: «Чаты» → 'sessions', «Задачи» → 'tasks'.
type ProjectSection = 'overview' | 'chats' | 'features' | 'tasks';

interface Props {
  project: Project;
  // Секция настроек сохранила поле проекта — свежий DTO открытому проекту приложения
  onProjectUpdated?: (updated: Project) => void;
  // M2-B3д-5 (блокер 2): ответ replace реестра тем — ТОЛЬКО реестр и id проекта.
  // Полный DTO моментa клика сюда не приходит: между кликом и ответом он мог быть
  // заменён владельцем (догоняющая иконка, personas_changed/default), и spread
  // откатил бы имя/иконку/персону. Владелец (App) сливает реестр с текущим
  // состоянием функциональным setProject
  onSubjectsChanged?: (projectId: string, fresh: ProjectSubject[]) => void;
  onGoToProjects: () => void;
  // Переключение раздела хаба «Чаты | Проекты» из верхней шапки проекта
  onSwitchHub: (t: HubTabValue) => void;
  auth: AuthState;
  onLogout: () => void;
  // Детская поверхность (Ф1f, ADR-041 ред. 8, решение 76): детский маршрут App передаёт
  // поле childSurface из me-ответа как есть, включая null (поля нет → «нет связи»).
  // undefined = не детский маршрут: экран взрослый, как раньше.
  childSurface?: ChildSurface | null;
  // Детский док (решение 84): открыть предмет = открыть его проект-предмета.
  // Переключением проекта владеет App — здесь только передача.
  onOpenSubjectProject?: (subject: ChildSubjectWithViewers) => void;
}

// LeftTab живёт в lib/workspaceState — там же, где список для восстановления из
// localStorage: держать union в двух местах уже приводило к потерянным вкладкам

// Иконки вкладок проекта для мобильного компакт-режима (Feather-стиль, как HubTabs)
const leftTabSvg = (children: React.ReactNode) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{children}</svg>
);
const LEFT_TAB_ICONS: Record<LeftTab, React.ReactNode> = {
  sessions: leftTabSvg(<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />),
  files: leftTabSvg(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />),
  // Та же иконка, что у панели «Изменения» в рельсе (panelMeta): на мобиле
  // рельсы нет, и вкладка — единственный путь к git
  changes: <GitCompare size={18} strokeWidth={2} />,
  // База знаний проекта — иконка панели knowledge из того же реестра
  knowledge: <BookOpen size={18} strokeWidth={2} />,
  tasks: leftTabSvg(<><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></>),
  personas: leftTabSvg(<><circle cx="12" cy="8" r="4" /><path d="M4 20c0-4 3.6-6 8-6s8 2 8 6" /></>),
  // Пазл — та же метафора, что у панели «Навыки» в рельсе (panelMeta)
  skills: <Puzzle size={18} strokeWidth={2} />,
  tools: leftTabSvg(<><polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" /></>),
  // Панели плагинов: на мобиле рельсы нет, вкладка — единственный путь (как skills/tools)
  plugins: <Plug size={18} strokeWidth={2} />,
};

function useWindowWidth() {
  const [width, setWidth] = useState(window.innerWidth);
  useEffect(() => {
    const handler = () => setWidth(window.innerWidth);
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }, []);
  return width;
}

// Высота ВИДИМОЙ области (над клавиатурой). При открытии мобильной клавиатуры
// visualViewport ужимается — привязав к нему высоту контейнера, прижимаем композер
// к низу видимой части и убираем прокрутку поля ввода за экран.
function useViewportHeight() {
  const [h, setH] = useState(() => window.visualViewport?.height ?? window.innerHeight);
  useEffect(() => {
    const vv = window.visualViewport;
    const update = () => setH(vv?.height ?? window.innerHeight);
    update();
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  return h;
}

// Контентная зона «Инструменты» (терминал/preview). ВЫНЕСЕНА из WorkspacePage на
// module-level: если определять её внутри компонента, каждый ре-рендер WorkspacePage
// (терминал шлёт activity/output → setState) создаёт новый тип компонента и React
// ремонтирует всё поддерево — xterm пересоздаётся, экран чернеет, ввод/вывод теряются.
function ToolsPaneView({
  projectId, toolsTab, terminals, activeTerminalId, activeTerminalName, terminalBusy,
  onTerminalActivity, previewServices, activePreviewId, onStopPreview, onClosePreview, onBack,
}: {
  projectId: string
  toolsTab: 'terminal' | 'preview'
  terminals: terminalApi.TerminalInfo[]
  activeTerminalId: string | null
  activeTerminalName?: string
  terminalBusy: boolean
  onTerminalActivity: (busy: boolean) => void
  previewServices: ProjectService[]
  activePreviewId: string | null
  onStopPreview: (id: string) => void
  onClosePreview: () => void
  onBack?: () => void
}) {
  const activePreview = previewServices.find(s => s.id === activePreviewId);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Хедер контентной зоны — как у других панелей */}
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center',
        height: 52, padding: '0 14px',
        borderBottom: `1px solid ${C.divider}`, background: C.bgMain,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
          {/* Мобилка: «назад» к сайдбару инструментов (двухуровневая навигация) */}
          {onBack && (
            <button onClick={onBack} title="К инструментам" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, marginLeft: -6, border: 'none', background: 'transparent', cursor: 'pointer', color: C.textSecondary, borderRadius: 8, flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
            </button>
          )}
          {toolsTab === 'terminal' ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.textHeading}
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.textHeading}
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2" ry="2" /><line x1="8" y1="21" x2="16" y2="21" />
            </svg>
          )}
          <span style={{ fontSize: 14, fontWeight: 600, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {toolsTab === 'terminal' ? (activeTerminalName ?? 'Терминал') : 'Сервисы'}
          </span>
          {/* Индикатор активности терминала */}
          {toolsTab === 'terminal' && activeTerminalId && (
            <span style={{
              fontSize: 11, color: terminalBusy ? C.warning : C.success,
              display: 'flex', alignItems: 'center', gap: 4, marginLeft: 8,
            }}>
              <span style={{
                width: 6, height: 6, borderRadius: '50%',
                background: terminalBusy ? C.warning : C.success,
              }} />
              {terminalBusy ? 'выполняется…' : 'готов'}
            </span>
          )}
        </div>
      </div>
      {/* Контент — flex-колонка, чтобы TerminalView/PreviewView (flex:1) растянулись на всю высоту */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {toolsTab === 'terminal' ? (
          terminals.length > 0 ? (
            // Каждый терминал — отдельный смонтированный xterm; неактивные скрыты (не размонтированы),
            // поэтому сохраняют буфер и продолжают копить вывод в фоне.
            terminals.map(t => (
              <div key={t.id} style={{
                flex: 1, minHeight: 0, flexDirection: 'column',
                display: t.id === activeTerminalId ? 'flex' : 'none',
              }}>
                <TerminalView
                  terminalId={t.id}
                  visible={t.id === activeTerminalId}
                  onActivity={t.id === activeTerminalId ? onTerminalActivity : undefined}
                />
              </div>
            ))
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: C.textMuted, fontSize: 14 }}>
              Выберите или создайте терминал
            </div>
          )
        ) : toolsTab === 'preview' && activePreview ? (
          <PreviewView
            service={activePreview}
            projectId={projectId}
            onStop={onStopPreview}
            onClose={onClosePreview}
            services={previewServices}
          />
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: C.textMuted, fontSize: 14 }}>
            Запустите dev-сервер
          </div>
        )}
      </div>
    </div>
  );
}

// ── История открытых файлов (back/forward в тулбаре FileViewer) ──
// Запись — полный контекст открытия: путь + якорь/строка для скролла + режим diff/stage,
// чтобы навигация туда-обратно восстанавливала вид, в котором файл открывали.
interface FileHistoryEntry {
  path: string;
  anchor?: string;        // слаг раздела md («foo.md#раздел»)
  line?: number;          // строка кода (из графа / ссылок на строку)
  diffMode?: boolean;     // открытие на вкладке Diff
  gitStagePath?: string | null;  // unstaged-файл для зернистого stage
}

interface FileHistoryState { entries: FileHistoryEntry[]; cursor: number }

type FileHistoryAction =
  | { type: 'push'; entry: FileHistoryEntry }
  | { type: 'back' }
  | { type: 'forward' };

// Дедуп: подряд тот же путь в том же виде — не дублируем (двойной клик по той же ссылке,
// повторное открытие из дерева). Якорь/строка/diff/stage должны совпасть тоже.
function sameHistEntry(a: FileHistoryEntry, b: FileHistoryEntry): boolean {
  return a.path === b.path
    && (a.anchor ?? null) === (b.anchor ?? null)
    && (a.line ?? null) === (b.line ?? null)
    && !!a.diffMode === !!b.diffMode
    && (a.gitStagePath ?? null) === (b.gitStagePath ?? null);
}

function histReducer(s: FileHistoryState, a: FileHistoryAction): FileHistoryState {
  switch (a.type) {
    case 'push': {
      const cur = s.cursor >= 0 ? s.entries[s.cursor] : undefined;
      if (cur && sameHistEntry(cur, a.entry)) return s;
      // Обрезаем «форвард» после курсора — как в браузере: новая навигация
      // аннулирует всё, что было прокручено вперёд кнопкой «назад»
      const trimmed = s.entries.slice(0, s.cursor + 1);
      return { entries: [...trimmed, a.entry], cursor: trimmed.length };
    }
    case 'back':
      return s.cursor > 0 ? { ...s, cursor: s.cursor - 1 } : s;
    case 'forward':
      return s.cursor < s.entries.length - 1 ? { ...s, cursor: s.cursor + 1 } : s;
  }
}

// Контекст проекта для хелпера создания чата (W4-FB1, дефект b505fa3d): литерал ОБЯЗАН нести myRole —
// без него резолвер не видит, что проект общий, и чат общего проекта молча падает на личную
// персону (бэк отказывает личную персону в общем чате — global_persona_in_shared).
// liveDefaultPersonaId — значение из ref: project из localStorage может не знать свежего дефолта
// (см. блок projectDefaultId в компоненте). Оба колбэка создания чата собирают контекст здесь.
export function projectChatContextFor(
  project: Project,
  liveDefaultPersonaId?: string | null,
): ProjectChatContext {
  return {
    id: project.id,
    defaultPersonaId: liveDefaultPersonaId ?? null,
    ownerId: project.ownerId ?? null,
    myRole: project.myRole,
  };
}

// Скиллы для «/»-команд композера (П7, хвост R-П7): глобальные + workflow-скрипты +
// плагины (вызываются той же командой /имя) минус выключенные в мобильном списке
// «Навыки». Пометка у переключателя должна быть настоящей: выключенный навык не
// подсказывается в «/»-командах чатов проекта, иначе она врала бы про поведение ходов.
// Чистая функция вынесена ради теста (фильтр по mutedSkills иначе не проверяется —
// паттерн projectChatContextFor).
export function composerSkillsFor(skillsData: SkillsData | null, muted: Set<string>): SkillInfo[] {
  return [...(skillsData?.skills ?? []), ...(skillsData?.workflows ?? []), ...(skillsData?.plugins ?? [])]
    .filter(s => !muted.has(s.name));
}

// Единственное пространство детского режима (ADR-041): опрос времени и heartbeat — под ним.
const CHILD_SPACE = 'lessons';
// Ширина панели «Как мы учимся» — та же спека, что у прежней оболочки (PANEL_W макета): 300
const HINTS_PANEL_W = 300;

// Слои детской раскладки — один источник порядка (Г21, дефект 188ec9ad). Оверлеи состояний
// ребёнка («время вышло», отказ ворота) и панель подсказок держали 800/801 литералами в
// пяти местах; меню аватара — единственный выход ребёнка с экрана — стояло на слое карточки
// Menu (Z.dropdown+1 = 51) и под оверлеем было неклибельно: карточка открывается из шапки
// ВНИЗ, в тело экрана, то есть в зону оверлея. Порядок держится так: оверлей состояния
// (блокирует центр) < панель подсказок < карточка меню аватара; модалки (Z.modal = 1000)
// по-прежнему выше всех трёх.
const CHILD_OVERLAY_Z = 800;
const CHILD_HINTS_Z = 801;
const CHILD_MENU_Z = 802;

// Детский опрос времени (Ф1f): useChildStatus монтируется только ребёнку — взрослому этот
// опрос был бы пустым 403-запросом. Мостик не рисует ничего: он поднимает снимок владельца
// экрана, а экран сам решает по нему — плашка, заставка «время вышло», ворота правил.
function ChildStatusBridge({ onSnapshot }: { onSnapshot: (snap: { status: ChildStatus | null }) => void }) {
  const { status } = useChildStatus(CHILD_SPACE);
  useEffect(() => { onSnapshot({ status }); }, [status, onSnapshot]);
  return null;
}

// Причина, держущая ворота закрытыми сверх отсутствия согласия (Г27, контракт Г24):
// или старшая причина статуса (rulesBlockedBy — та же цепь И3 без rules_pending), или
// мёртвый маршрут профиля (routeUnavailable === true). Порядок — И3: настоящая причина
// раньше маршрута; «не проверено» (null/отсутствие поля) причиной не считается.
type ChildRulesBlockKind = ChildRulesBlockReason | 'route_unavailable';

// Заглавие конца дня (out_of_window / budget_exhausted). Формулировка та же, что у HEADLINES
// ChildTimeUpScreen: у одного состояния в продукте одно заглавие (минор ревью Р-Г27) — экран
// 409 той же причины берёт эти строки, а не свои. Сторож — тест WorkspacePage.child.test.tsx:
// смена одной стороны без другой красит его.
const END_OF_DAY_TITLE = 'Уроки отдыхают';

// Что сказать про мёртвый маршрут. Своего текста трём состояниям И3 здесь нет намеренно:
// их уже говорит ChildTimeUpScreen (тот же спокойный конец дня, что при открытом
// состоянии) — второй формулировки того же состояния продукт не заводит. Маршрута ни в
// одном словаре не было: тон тот же, что у заставки, — без «ошибки» и технических слов.
const ROUTE_UNAVAILABLE_TEXT = {
  title: 'Помощник пока не может начать',
  lead: 'Ему не на чем работать. Попроси взрослого заглянуть в настройки.',
} as const;

// Общий текст ворот: когда причины нет (сбой сети, 5xx без тела) или снимок несёт фронт
// не знает (контрактное нарушение: причина вне цепи И3 — напр. rules_pending в
// rulesBlockedBy). Фронт причин не считает и не додумывает (ADR-041): чего назвать не
// может — говорит как есть, спокойную просьбу позвать взрослого, а не тишину.
const GATE_GENERIC_TEXT = {
  title: 'Правила пока не открываются',
  lead: 'Попроси взрослого помочь.',
} as const;

// Экран причины (Г27): под закрытыми воротами работы с уроком нет, и отказ не должен быть
// ни тишиной, ни общим текстом ворот (инвариант шага): экран называет то, что закрыло их.
// Исключение — причина, которой фронт не знает: назвать её нечем, и это общий текст ворот,
// а не пустой оверлей (минор ревью Р-Г27: прежде ChildTimeUpScreen при чужом состоянии
// молчал, и ребёнку оставался пустой экран).
function ChildRulesBlocked({ status, reason }: { status: ChildStatus; reason: ChildRulesBlockKind }) {
  if (reason === 'time_up' || reason === 'out_of_window' || reason === 'budget_exhausted') {
    // Время и бюджет — тот же экран конца дня, что при открытом состоянии: меняем только
    // state (данные экран берёт из того же снимка; своего состояния у него нет).
    return <ChildTimeUpScreen status={{ ...status, state: reason }} minutesToday={status.minutesToday} />;
  }
  const text = reason === 'route_unavailable' ? ROUTE_UNAVAILABLE_TEXT : GATE_GENERIC_TEXT;
  return (
    <EmptyState
      icon={<TriangleAlert size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
      title={text.title}
      subtitle={text.lead}
    />
  );
}

// Заглавия отказа по 409 (Г23): короткие, по коду причины. Сама причина — message бэка
// ниже, как есть (ADR-041 §«Тело ошибки {code, message}: message — текст для ребёнка,
// фронт показывает его как есть»): фронт причин не считает и не додумывает их.
// Неизвестный code остаётся без заглавия-причины — сообщение при этом показывается.
// Заглавия конца дня — те же строки, что у заставки состояния (END_OF_DAY_TITLE): одно
// состояние, одна формулировка (минор ревью Р-Г27).
// chat_mismatch — нейтральное (доработка финала 6e62cc21): под этим кодом бэк отвечает
// по-разному — «Тьютор ещё отвечает…» при живом ходе и «Занятие пока недоступно…» иначе
// (ChildRulesController.cs:161-163); заглавие не выбирает из них причину и не утверждает
// несовпадение с настройками — причину называет message бэка ниже, как есть (ADR-041).
const RULES_REFUSAL_TITLES: Record<string, string> = {
  route_unavailable: ROUTE_UNAVAILABLE_TEXT.title,
  out_of_window: END_OF_DAY_TITLE,
  time_up: 'На сегодня с уроками всё',
  budget_exhausted: END_OF_DAY_TITLE,
  rules_already_agreed: 'Правила уже договорены',
  chat_mismatch: 'Разговор о правилах сейчас не выходит',
};

// Отказ, при котором «Попробовать ещё раз» не имеет смысла (минор ревью Р-Г27): причина —
// само состояние, а не временный сбой. rules_already_agreed — согласие уже стоит, повтор
// вернёт тот же отказ; time_up — день кончился, его не начать заново. Прочие коды и отказ
// без тела (сеть, 5xx) — там повтор выход есть, кнопка остаётся.
const NO_RETRY_REFUSAL_CODES = ['rules_already_agreed', 'time_up'];

// Отказ ворота по ответу 409 (доработка ревью 1f80483c): спокойный экран вместо работы с
// уроком — тот же слот, что у «время вышло». Г27: текст — по code/message отказа, не общий
// на все причины. Тон прежней оболочки (ChildWorkspace.startRules): без слова «ошибка»,
// единственное действие — «Попробовать ещё раз» — только там, где оно может увенчаться
// (отказ мог быть временным: сеть, 503); под NO_RETRY_REFUSAL_CODES кнопки нет (Р-Г27).
function ChildRulesError({ info, busy, onRetry }: { info: { code: string | null; message: string | null } | null; busy: boolean; onRetry: () => void }) {
  const code = info?.code ?? null;
  const title = (code && RULES_REFUSAL_TITLES[code]) || GATE_GENERIC_TEXT.title;
  const canRetry = !code || !NO_RETRY_REFUSAL_CODES.includes(code);
  return (
    <EmptyState
      icon={<ListChecks size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
      title={title}
      // message бэка — основной текст; своего нет только когда тела у отказа нет (сбой сети)
      subtitle={info?.message || GATE_GENERIC_TEXT.lead}
      // disabled на время полёта: второй клик не шлёт второй запрос (тот же гейт, что starting у startLesson)
      action={canRetry ? <Button variant="secondary" size="md" disabled={busy} onClick={onRetry}>Попробовать ещё раз</Button> : undefined}
    />
  );
}

export function WorkspacePage({ project, onProjectUpdated, onSubjectsChanged, onGoToProjects, onSwitchHub, auth, onLogout, childSurface: childSurfaceProp, onOpenSubjectProject }: Props) {
  // ── Детская поверхность (Ф1f, ADR-041 ред. 8, решения 76–84) ──────────────────
  // Ребёнок работает в этом же экране проекта-предмета. Разбор снимка — здесь,
  // default-deny: поле передано, но снимка нет → экран «нет связи» вместо взрослого
  // набора; снимок есть → этот же экран, но с детским набором панелей и детскими
  // слотами. Источник — me-ответ, который прикладывает детский маршрут App.
  const childState = useChildSurface(childSurfaceProp === undefined ? undefined : { isChild: true, childSurface: childSurfaceProp });
  const childSurface = childState.kind === 'child' ? childState.surface : null;
  const isChildScreen = childState.kind !== 'adult';
  // Флаг детского режима для общих сторов (KM-F10): ставится синхронно, до эффектов
  // детских чат-компонентов — они зовут ensurePersonasLoaded (взрослая ручка → 403).
  // После выхода ребёнка взрослый грузит персоны как обычно.
  if (isChildScreen) setPersonasChildMode(true);
  useEffect(() => {
    if (!isChildScreen) return;
    setPersonasChildMode(true); // true повторно — для StrictMode
    return () => setPersonasChildMode(false);
  }, [isChildScreen]);
  // Состояние времени ребёнка: useChildStatus монтируется только ребёнку — взрослому
  // этот опрос был бы пустым 403-запросом. Мостик поднимает снимок вверх; экран сам
  // решает по нему: заставка «время вышло», плашка, ворота правил.
  const [childSnap, setChildSnap] = useState<{ status: ChildStatus | null } | null>(null);
  // Предметы для дока и шапки урока — GET /api/child/subjects: единственная детская
  // ручка, которая называет предметы ребёнка (список проектов их не описывает).
  const [childSubjects, setChildSubjects] = useState<ChildSubjectWithViewers[] | null>(null);
  // Согласие снимает rules_pending сразу, не дожидаясь следующего опроса статуса (как в прежней оболочке)
  const [agreedLocal, setAgreedLocal] = useState(false);
  const [rulesBrief, setRulesBrief] = useState<ChildRulesBrief | null>(null);
  // Г21 (дефект 8b747dfe): «Отмена» окна правил — отказ ребёнка на весь вход в экран.
  // Прежде закрытое без согласия окно поднималось со следующим тиком статуса (прежний
  // смысл ворота): окно было незакрываемым, а POST rules/start уходил на каждый тик
  // (замерено 9 за ~30 с). Снимается отказ только новым входом на экран: смена статуса
  // его не снимает.
  const [rulesDeclined, setRulesDeclined] = useState(false);
  // Номер запроса ворота: ответ ушедшего start не должен открыть окно после отказа или
  // согласия (тот же приём, что reqRef в ChildRulesOnboarding).
  const rulesReqRef = useRef(0);
  // Доработка ревью 1f80483c: rulesStarting — флаг «запрос в полёте», эффект его читает,
  // но на него не подписан (ни в deps). Раньше флаг стоял в зависимостях и снимался в
  // .finally(): отказ → флаг снят → эффект прогнан заново → новый POST, по кругу (офлайн —
  // плотный цикл). Теперь после отказа эффект сам не перезапускается: следующая попытка —
  // со следующим тиком статуса (прежний смысл ворота) или немедленно по кнопке.
  // rulesStartInfo — спокойный текст ребёнку (child-rules-error), пока согласия нет.
  // Г27: вместо флага «был отказ» — сам отказ: code и message 409 (body бэка как есть);
  // null — когда тела у ответа не было (сбой сети, 5xx без тела): тогда общий текст.
  const [rulesStarting, setRulesStarting] = useState(false);
  const [rulesStartInfo, setRulesStartInfo] = useState<{ code: string | null; message: string | null } | null>(null);
  // Панель «Как мы учимся» (лесенка подсказок и «Мне неприятно»): открыта ли.
  // Шаг лесенки в новой ленте не считает никто (его мерил удаляемый ChildLessonChat) —
  // панель стоит на 0, сигнал работает: это предмет следующих шагов, здесь честно 0.
  const [childPanelOpen, setChildPanelOpen] = useState(false);
  // Меню аватара ребёнка: единственный выход из детского экрана (в прежней оболочке его
  // держал ChildHeader; хаб-шапки ребёнку не показываем — хаб-разделов для него нет)
  const [childMenuOpen, setChildMenuOpen] = useState(false);

  const childEff: ChildStatus | null = useMemo(() => {
    const s = childSnap?.status;
    if (!s) return null;
    return agreedLocal && s.state === 'rules_pending'
      ? { ...s, state: 'ok', rulesAgreedAt: new Date().toISOString() }
      : s;
  }, [childSnap?.status, agreedLocal]);
  const childTimeUp = !!childEff && (childEff.state === 'time_up' || childEff.state === 'out_of_window' || childEff.state === 'budget_exhausted');
  // Причина, закрывшая ворота сверх отсутствия согласия (Г27, контракт Г24): её называет
  // статус, экран её показывает. Порядок — И3, а не порядок полей: сначала настоящая
  // причина (rulesBlockedBy), мёртвый маршрут — после неё. «Не проверено» (null или
  // отсутствие поля в старом снимке) причиной не считается: запрет держит бэк.
  let childRulesBlocked: ChildRulesBlockKind | null = null;
  if (childEff && childEff.state === 'rules_pending' && !agreedLocal) {
    if (childEff.rulesBlockedBy) childRulesBlocked = childEff.rulesBlockedBy;
    else if (childEff.routeUnavailable === true) childRulesBlocked = 'route_unavailable';
  }
  // Ворота правил (решение 84 + Г27): rules_pending открывает их только когда ничего
  // старшего нет: ни причины статуса, ни мёртвого маршрута. Иначе — экран причины.
  const childRulesGate = !!childSurface && !!childEff && childEff.state === 'rules_pending' && !agreedLocal && childRulesBlocked === null;

  useEffect(() => {
    if (!childSurface) return;
    const ac = new AbortController();
    childApi.getSubjects({ signal: ac.signal })
      .then(setChildSubjects)
      .catch(() => { /* офлайн: док и шапка соберутся, когда список придёт */ });
    return () => ac.abort();
  }, [childSurface]);

  // Запрос ворота — одна функция на эффект и на кнопку «Попробовать ещё раз» (доработка
  // ревью 1f80483c: прежде у отказа не было лица, и тот же путь порождал кольцо запросов).
  const requestRulesStart = useCallback(() => {
    const st = childSnap?.status;
    if (!st) return;
    // Номер запроса: отказ/согласие снимают его одним инкрементом — поздний ответ
    // ушедшего start не откроет окно и не поднимет «отказ» после них.
    const id = (rulesReqRef.current += 1);
    setRulesStarting(true);
    childApi.rulesStart()
      .then(r => {
        if (rulesReqRef.current !== id) return;
        setRulesBrief({
          childName: displayNameOf(auth),
          dailyMinutes: st.dailyMinutes,
          windows: st.windows,
          warnMinutes: st.warnMinutes,
          sessionId: r.sessionId,
          agreedAt: st.rulesAgreedAt,
        });
        setRulesStartInfo(null);
      })
      .catch((e) => {
        if (rulesReqRef.current !== id) return;
        // Г27: отказ назван, а не сведён к флагу «был отказ». 409 первого тела — {code,
        // message} (Г23): их показываем как есть (ADR-041: message — текст для ребёнка).
        // Сбой сети и 5xx без тела — причины нет: экран остаётся со своим общим текстом.
        const err = e as { status?: number; body?: { code?: string; message?: string } } | null;
        // Причина может и не быть названной (сбой сети, 5xx без тела) — экран при этом
        // остаётся: без причины у него свой общий спокойный текст (дефект 1f80483c).
        setRulesStartInfo({
          code: err?.status === 409 ? err.body?.code ?? null : null,
          message: err?.body?.message ?? null,
        });
      })
      .finally(() => { if (rulesReqRef.current === id) setRulesStarting(false); });
  }, [childSnap?.status, auth]);

  // Ворота правил до первого входа (решение 84): rules_pending — открыть чат правил
  // (POST rules/start, идемпотентный) и показать ChildRulesOnboarding вместо работы
  // с уроком. Доработка ревью 1f80483c: rulesStarting убрана из зависимостей — она флаг,
  // а не сигнал: снятый в .finally() отказ перечуровивал эффект и шлёл новый POST без
  // конца. После отказа эффект не перезапускается сам: следующая попытка — со следующим
  // тиком статуса или немедленно по кнопке спокойного текста child-rules-error.
  // Г21 (дефект 8b747dfe): «Отмена» окна (rulesDeclined) гасит авто-старт до конца входа
  // в экран. Прежний смысл «закрытые без согласия ворота открываются со следующим тиком»
  // делал окно незакрываемым: на каждый тик — новый POST (замерено 9 за ~30 с).
  useEffect(() => {
    if (!childRulesGate || rulesBrief || rulesStarting || rulesDeclined) return;
    if (!childSnap?.status) return;
    requestRulesStart();
  }, [childRulesGate, rulesBrief, rulesDeclined, requestRulesStart]);

  // Г27 (конкурентность): ответ принадлежит своему поколению запроса. Причина, названная
  // статусом (Г24), снимает его тем же инкрементом, что согласие и отказ, — иначе поздний
  // «успех» ушедшего start открыл бы окно договорённости за закрытыми воротами и затёр бы
  // экран причины. Здесь именно эффект, а не рендер: вызов requestRulesStart в рендре
  // послал бы новый POST, а под закрытыми воротами запроса быть не должно.
  useEffect(() => { if (childRulesBlocked) rulesReqRef.current += 1; }, [childRulesBlocked]);

  // Живой предмет открытого проекта-предмета: ключ — маркер проекта, список — живая
  // проекция профиля. До ответа списка — null: шапка и плашка предмета живут без него
  // (тот же разбор, что activeSubject в прежней оболочке).
  const activeSubject = childSurface && project.childSubjectId
    ? childSubjects?.find(s => s.id === project.childSubjectId) ?? null
    : null;
  // Имена кураторов — из subject.viewers (подзадача ревью Ф1h): их несёт та же запись
  // предмета, что и док; отдельного поля нет — иначе строка «Уроки видит…» молча исчезнет.
  // Урок создан (кнопка «Новый урок» дока или детской панели уже позвала свою ручку):
  // открыть его в этом проекте штатным pending-каналом (тот же, что у диплинков;
  // единственный потребитель — эффект канала ниже, он работает и ребёнку).
  const openCreatedLesson = (sessionId: string) => {
    sessionStorage.setItem('cc_pending_project_chat', encodePendingChat(project.id, sessionId));
    window.dispatchEvent(new Event('cc-pending-project-chat'));
  };
  const childHeaderData: ChildLessonHeaderData = { subject: activeSubject, viewers: activeSubject?.viewers, time: childEff ?? undefined };
  const childProps: ChildWorkspaceProps | undefined = childSurface ? {
    features: childSurface.composerFeatures,
    feedKinds: childSurface.feedKinds,
    header: childHeaderData,
    dock: {
      subjects: childSubjects ?? [],
      activeSubjectId: project.childSubjectId ?? null,
      onOpenSubject: (s) => onOpenSubjectProject?.(s),
      // Урок создан (доковая кнопка «Новый урок» уже позвала свою ручку): тот же
      // openCreatedLesson, что у детской панели уроков
      onLessonCreated: openCreatedLesson,
    },
  } : undefined;

  // Сторож configured локальной модели (опрос + подписка страницы), см. хук
  useLocalModelWatcher(auth.role === 'admin');
  // Сторож «Гигиены диска» (S5): тот же приём — лёгкий хук на странице кормит
  // стор снимка и подписывает страницу на его смену, чтобы геттер indicator
  // манифеста перечитывался и точка рельса не залипала. Не-админ не опрашивает.
  useHygieneSnapshot(auth.role === 'admin');
  // Гейт подсистемы «Заметки»: при выключенной notes панель «notes» (notes/ репы)
  // не должна появляться в рельсе панелей и принимать клики. Рельсу собирает
  // PanelZone из `allowedKeys` и `panels`: если ключ есть в wsAllowedKeys, но
  // контента нет — keyAvailable возвращает false и кнопка скрыта. Так что
  // достаточно не передавать `notes` в panels (см. блок ниже). Здесь же
  // подписка на стор подсистем нужна — она же читается гейтом.
  const notesEnabled = useSubsystem(SUBSYSTEMS.notes)
  const activeSubs = useActiveSubsystemKeys()
  const wsAllowedKeys = useMemo(() => workspaceKeysFor(k => activeSubs.includes(k)), [activeSubs])
  // Детская рельса (решение 76, разрез §14): набор экрана ∩ матрица проекта ∩ снимок
  // поверхности. Порядок — входящих ключей (порядок рельсы), а не снимка: снимок —
  // множество разрешённого, а не раскладка. Взрослый экран — без изменения: тот же
  // wsAllowedKeys.
  const allowedKeys = useMemo(
    () => (childSurface ? childWorkspaceKeys(projectPanelKeysAllowed(project, wsAllowedKeys), childSurface) : wsAllowedKeys),
    [childSurface, project, wsAllowedKeys],
  )
  // Панели плагинов (ADR-031, гейт V5): слот появляется, только когда у проекта есть
  // хотя бы один установленный плагин. M4: список грузим здесь (а не только в секции
  // настроек) — иначе стор пуст до первого открытия настроек, и слот «не виден сразу».
  // Гейт: флаг plugins-mvp + локальность (ProjectCapabilities.Plugins).
  const pluginsMvp = useFeature(FLAGS.pluginsMvp)
  const pluginsAvail = useProjectFeature(project, ProjectFeature.Plugins)
  const { plugins: installedPlugins } = useInstalledPlugins(project.id, pluginsMvp && pluginsAvail)
  const hasPlugins = useHasInstalledPlugins(project.id)
  // S5: у каждой панели плагина — своя карточка в рельсе. Плоский список (плагин,
  // панель) у ВКЛЮЧЕННЫХ плагинов с ОБЪЯВЛЕННЫМИ панелями: из него строим мету
  // карточки (panels) и мобильный переключатель.
  // Выключенный не монтирует панели (бэк — 409), панель может не быть (404).
  const pluginPanelTargets = useMemo(() => {
    const out: { plugin: PluginInfo; panel: PluginPanelView }[] = [];
    for (const p of installedPlugins) {
      if (!p.enabled) continue;
      for (const panel of p.contributes?.panels ?? []) out.push({ plugin: p, panel });
    }
    return out;
  }, [installedPlugins]);
  // Мета карточек: заголовок — единый вывод (title из манифеста, иначе имя плагина),
  // иконка — детерминированно из id плагина (манифест иконки не несёт) — разные
  // плагины в рельсе различимы, а не все с одной Plug.
  // Итерация 2: вместо побочного эффекта в useMemo — чистый
  // объект, передаваемый пропсом в DesktopWorkspace → PanelZone.
  const pluginPanelMeta = useMemo<Record<import('./workspace/panelCatalog').PluginPanelKey, { title: string; Icon: LucideIcon }> | undefined>(() => {
    if (pluginPanelTargets.length === 0) return undefined;
    const meta: Record<string, { title: string; Icon: LucideIcon }> = {};
    for (const t of pluginPanelTargets) {
      meta[pluginPanelKey(t.plugin.id, t.panel.id)] = {
        title: panelDisplayName(t.plugin, t.panel),
        Icon: pluginIconFor(t.plugin.id),
      };
    }
    return meta as Record<import('./workspace/panelCatalog').PluginPanelKey, { title: string; Icon: LucideIcon }>;
  }, [pluginPanelTargets]);
  // Карточки панелей плагинов для десктопного panels: ключ plugin:{...} → PluginFrame.
  // На мобиле (вкладка «Плагины») их не строим — там PluginPanelsSwitcher.
  const pluginPanelEntries = useMemo(() => {
    const out: Record<string, ReactNode> = {};
    for (const t of pluginPanelTargets) {
      const k = pluginPanelKey(t.plugin.id, t.panel.id);
      out[k] = (
        <PluginFrame
          key={k}
          project={project}
          plugin={t.plugin}
          panel={t.panel}
          onOpenPlugins={() => setEditProjectOpen(true)}
        />
      );
    }
    return out;
  }, [project, pluginPanelTargets]);
  // Панель «Заметки проекта» — вклад слота workspace-panel (ноль прямых импортов фичи).
  const notesPanel = useSlotItem<WorkspacePanelNotesCtx>('workspace-panel', 'project-notes')
  // Панели подсистем (слот workspace-panel-def, например «Персонажи» редактора картинок):
  // ключ зарезервирован в panelCatalog, тело рисует подсистема. Выключенная подсистема
  // вкладов не отдаёт — контента нет, и keyAvailable прячет кнопку в рельсе
  const panelDefs = useSlot<WorkspacePanelDefCtx, WorkspacePanelDefApi>(SLOT_WORKSPACE_PANEL_DEF)
  // Панель «Локальные модели» (подсистема, слот workspace-panel-def): на мобиле в
  // таб-баре её нет — триггер живёт в меню «Ещё», а сама панель открывается шторкой
  // (Modal = bottom-sheet на мобиле). Видимость — тот же гейт, что у значка в рельсе:
  // флаг + admin + configured (isAvailable); не открыт — ни пункта в «Ещё», ни шторки.
  const [localModelOpen, setLocalModelOpen] = useState(false);
  const localModelDef = panelDefs.find(d => d.name === 'localModel');
  const localModelAction = localModelDef?.action;
  const localModelRender = localModelDef?.render;
  const localModelVisible = !!localModelAction?.isAvailable?.(project.id);
  // Точка состояния на значке «Локальных моделей» (Ф6): тон и подсказка из геттера
  // фичи, состояние — из лёгкого опроса useLocalModelWatcher (смонтирован выше).
  // Смена состояния будит подписку сторожа → страница перерисовывается → рельса
  // перечитывает геттер. В railBadges значение подмешивается в месте передачи
  // (ниже), а не в useMemo: базовые счётчики не должны пересобираться на каждый
  // 15-с тик опроса.
  const localModelBadge = localModelVisible ? localModelAction?.indicator?.() ?? null : null;
  // Короткий статус того же состояния в мобильном меню «⋯» (макет §4, колонка
  // «меню «⋯»»): тот же снимок лёгкого опроса и тот же standDot-тон, что у точки
  // рельса — два индикатора не могут разойтись. У не-админа снимка нет (он не
  // опрашивает вторую дорожку) — статуса нет, как и точки.
  const localModelMenu = localModelVisible ? menuStatus(getLocalModelEngineStats()) : null;
  // Точка на самой кнопке «⋯» (Ф9, макет renderPhone): тот же снимок и тот же тон, что у
  // точки рельса и статуса пункта (triggerDot = tone у menuStatus = standDot) — сигнал
  // виден до открытия меню. Гейт как у точки рельса: видимый пункт (флаг+admin+configured)
  // и снимок (его опрос живёт только у админа с флагом) — в норме и без данных точки нет.
  const localModelTriggerDot = localModelVisible ? triggerDot(getLocalModelEngineStats()) : null;
  // Имя кнопки (title/aria) называет то же состояние, что точка (Ф9, доработка по
  // ревью): на мобиле панель — только в этом меню, состояние читалось бы одним
  // цветом 8-px точки. В норме и без снимка — прежнее «Ещё».
  const localModelTriggerTitle = localModelVisible ? triggerTitleFor(getLocalModelEngineStats()) : 'Ещё';

  // «Гигиена диска» (S5): панель-окно подсистемы, только админ (гейт — isAvailable
  // манифеста). Точка рельса — из геттера фичи (последний снимок S4 в сторе;
  // кормит его хук-сторож выше). Подсказка — строкой с тоном точки: тон кружка
  // в тултипе повторяет цвет точки на иконке (макет §4).
  const [hygieneOpen, setHygieneOpen] = useState(false);
  const hygieneDef = panelDefs.find(d => d.name === 'hygiene');
  const hygieneAction = hygieneDef?.action;
  const hygieneRender = hygieneDef?.render;
  const hygieneVisible = !!hygieneAction?.isAvailable?.(project.id);
  const hygieneIndicator = hygieneVisible ? hygieneAction?.indicator?.() ?? null : null;
  const hygieneBadge = hygieneIndicator
    ? { dot: hygieneIndicator.dot, hint: hygieneIndicator.hint ? [{ text: hygieneIndicator.hint, tone: hygieneIndicator.dot }] : undefined }
    : null;
  // Короткий статус пункта мобильного меню «⋯ Ещё» и точка на самой кнопке:
  // тот же снимок и тот же тон, что у точки рельса — индикаторы не разойдутся
  const hygieneMenu = hygieneVisible ? hygieneMenuStatus(getHygieneSnapshot()) : null;
  const hygieneTriggerDot = hygieneVisible ? hygieneDot(getHygieneSnapshot()) : null;
  // Тон точки на кнопке «⋯»: красный (гигиена — мало места) важнее жёлтого
  // (ферма — состояние дежурства) и серого; серьёзный сигнал побеждает
  const overflowTriggerTone: 'danger' | 'warning' | 'muted' | null =
    hygieneTriggerDot === 'danger' ? 'danger'
      : hygieneTriggerDot === 'warning' || localModelTriggerDot === 'warning' ? 'warning'
        : localModelTriggerDot === 'muted' ? 'muted' : null;

  // Восстанавливаем состояние окна для этого проекта (компонент перемонтируется при входе в проект)
  const [leftTab, setLeftTab] = useState<LeftTab>(() => {
    const savedRaw = loadWorkspaceState(project.id)?.leftTab;
    // Сохранённое 'agents' — ключ до переименования вкладки персон
    const saved = (savedRaw as string) === 'agents' ? 'personas' : savedRaw;
    if (!isLeftTab(saved)) return 'sessions';
    return saved;
  });
  // QA-D2 (дефект e18f03f2): chatId из адреса (#/project/{P}/chat/{chatId}) приоритетнее
  // сохранённого «последнего чата». Pending-канал разрешается асинхронно (ждёт список чатов),
  // и до этого центр показывал сохранённый: набранное сообщение уходило в него, а не в чат
  // из адреса (риск общий ↔ приватный). Если адрес называет ДРУГОЙ чат этого проекта —
  // сохранённый не восстанавливаем, а автовыбор списка молчит (перехват в handleSelectSession),
  // пока чат из адреса не разрешится (или не окажется недоступным).
  const pendingDeepLinkRef = useRef<string | null>(null);
  const [activeSession, setActiveSession] = useState<Session | null>(() => {
    // Стартовая сессия от «Поговорить» проектной персоны (раздел «Персоны»): проект уже
    // открыт App-ом, сессию выбираем здесь — SessionList не перебьёт её авто-выбором list[0].
    try {
      const raw = sessionStorage.getItem('cc_pending_session');
      if (raw) {
        const s = JSON.parse(raw) as Session;
        if (s.projectId === project.id) { sessionStorage.removeItem('cc_pending_session'); return s; }
      }
    } catch { /* битый json — игнорируем */ }
    const saved = loadWorkspaceState(project.id)?.activeSession ?? null;
    // Х-W4-80 (факт 3(б)): начальный читатель канала — у ребёнка тот же, что у взрослого.
    // Адрес, называющий ДРУГОЙ чат, гасит сохранённый до разрешения: набранное сообщение
    // не должно уйти в сохранённый (тот же риск QA-D2, что у взрослого). Детский урок
    // восстанавливается сохранённым состоянием только когда адрес его не называет; а
    // созданный «Новым уроком» открывает слушатель эффекта ниже — он пишет канал уже
    // после монтирования.
    const rawPending = sessionStorage.getItem('cc_pending_project_chat');
    if (rawPending) {
      const { pid, chatId, keepFeature } = parsePendingChat(rawPending, project.id);
      // Pending с меткой keepFeature (запасный переход «← к фиче», «назад/вперёд» на снимок
      // с фичей) — чат выбирается ПОД открытой страницей, его прежний путь не меняем.
      if (pid === project.id && !keepFeature) {
        pendingDeepLinkRef.current = chatId;
        // Тот же чат, что сохранён, — восстанавливаем его (обычная перезагрузка в том же чате)
        if (chatId !== saved?.id) return null;
      }
    }
    return saved;
  });
  // Полный список сессий проекта — нужен ChatPanel для плашки «Ветка от …» (проверка,
  // жив ли оригинал). Источник — SessionList ниже через callback onSessionsListChanged:
  // он уже грузит api.sessions.list и сам обновляется, дублировать запрос запрещено
  // (явный запрет постановки задачи). Set считается через useMemo — список маленький,
  // но так быстрее по .has(id) при рендере длинных лент с ветками
  const [sessions, setSessions] = useState<Session[]>([]);
  const handleSessionsListChanged = useCallback((list: Session[]) => setSessions(list), []);
  const availableSessionIds = useMemo(() => new Set(sessions.map(s => s.id)), [sessions]);
  const [pendingMessage, setPendingMessage] = useState<string | undefined>();
  // «Попросить агента исправить» из настроек проекта (PluginsProjectSection → EditDialog) и из
  // карточки черновика в ленте: готовая реплика кладётся в ПОЛЕ ВВОДА активного чата (префилл),
  // а не отправляется (документация: «кладёт готовую просьбу в поле ввода, но не отправляет её
  // за вас»). Префилл — тем же механизмом, что ChatsPage: cc_pending_chat_prompt +
  // cc-compose-prefill (Composer.setText), а не setPendingMessage → ChatPanel.send (автосабмит).
  //
  // Два источника события: (1) карточка черновика в ленте — несёт chatId чата, в чьей ленте она
  // нарисована; принимаем, только если chatId = активный чат этого воркспейса (activeSession) —
  // проект НЕ сравниваем (черновик может быть из проекта, а чат — вне проекта). (2) настройки
  // проекта — несут project; принимаем, если project = этот проект (прежний путь). Ref — чтобы
  // handler видел свежий activeSession без перерегистрации слушателя.
  useEffect(() => {
    const onDraftReply = (e: Event) => {
      const { chatId, project: p, reply } = (e as CustomEvent<{ chatId?: unknown; project?: { id?: string }; reply?: string }>).detail ?? {};
      // Решение (MAJOR-3) — в чистой функции: приём по chatId (активный чат) или по проекту
      // (настройки проекта). Реплика кладётся в поле ввода (префилл), а не отправляется.
      if (!acceptDraftReplyInWorkspace(chatId, activeSessionRef.current?.id, reply, p?.id, project.id)) return;
      sessionStorage.setItem('cc_pending_chat_prompt', reply!);
      window.dispatchEvent(new Event('cc-compose-prefill'));
    };
    window.addEventListener('cc-draft-reply', onDraftReply);
    return () => window.removeEventListener('cc-draft-reply', onDraftReply);
  }, [project.id]);
  // ===== M2-S0 (K1): разрешённые мобильные панели — один источник правды для
  // кнопки «Панели», рельса шторки, каталога «Все панели» и внешнего REVEAL
  // (разрез 63897123 §2). Десктоп не трогаем: allowedKeys выше остаётся прежним
  // (мемо по useActiveSubsystemKeys — сторож workspaceRevealPanelGate).
  const mobilePanelDeps = useMemo<MobilePanelDeps>(() => ({
    // Предикат — ТОТ ЖЕ стор-геттер, что у прежнего каталога шторки
    // (projectPanelCatalogKeys(isSubsystemEnabled)): каталог и рельса могут
    // расходиться, и это осознанно — сторож workspaceRevealPanelGate держит
    // набор DESKTOP-reveal по составу рендера, мобильный каталог — по составу
    // стора. Пересчёт при смене подсистем (дефект разреза §6 «useMemo([project.id])
    // не пересчитывается»): сигнал — activeSubs, в живом приложении обновляется
    // синхронно со стором
    isSubsystemEnabled: k => isSubsystemEnabled(k),
    // Вклад слота (workspace-panel-def): вклад есть и isAvailable истинна
    // (образец ChatsPage:784 — у личного projectId null, это сервер)
    defAvailable: (key: string, projectId: string | null) => {
      const d = panelDefs.find(x => x.name === key);
      if (!d) return false;
      return d.action?.isAvailable?.(projectId) ?? true;
    },
    // По строке на каждую установленную и разрешённую панель плагина (K1)
    pluginPanels: pluginPanelTargets.map(t => ({
      key: pluginPanelKey(t.plugin.id, t.panel.id),
      title: panelDisplayName(t.plugin, t.panel),
    })),
  }), [activeSubs, panelDefs, pluginPanelTargets]);
  // Два варианта набора: из проекта (рельса …·Команда) и из чата (…·Контекст
  // плюс сессионные plan/agents/context)
  const mobileProjectEntries = useMemo(() => resolveMobilePanels(
    { kind: 'project', project, session: activeSession, fromChat: false, childSurface },
    mobilePanelDeps,
  ), [project, activeSession, childSurface, mobilePanelDeps]);
  const mobileChatEntries = useMemo(() => resolveMobilePanels(
    { kind: 'project', project, session: activeSession, fromChat: true, childSurface },
    mobilePanelDeps,
  ), [project, activeSession, childSurface, mobilePanelDeps]);
  // Сессионные тела W1C (План/Агенты/Персона в реестре K2): данные ХОСТА —
  // артефакты подписки и собеседники явного выбора (у тела второй подписки
  // нет, контракт mobileBodies/session.tsx). Тот же useSession, что у
  // ChatPanel: сессия одна, подписки делятся (useSession.ts:864).
  const sessionArtifacts = useSessionArtifacts(activeSession?.id ?? null, project.id, project.rootPath, null);
  // Собеседники «Персоны»: команда проекта + глобальные персоны (контракт W1C)
  const allPersonas = usePersonas();
  const sessionPersonas = useMemo(
    () => allPersonas.filter(p => isProjectTeam(p, project.id) || isGlobalPersona(p)),
    [allPersonas, project.id],
  );
  // Зеркало наборов для колбэков: openPanelSheet — useCallback([project.id]),
  // актуальные наборы читает через ref (тот же приём, что у tabSwitchRef)
  const sheetEntriesRef = useRef<{ project: MobilePanelEntry[]; chat: MobilePanelEntry[] }>({ project: [], chat: [] });
  sheetEntriesRef.current = { project: mobileProjectEntries, chat: mobileChatEntries };

  const [openFile, setOpenFile] = useState<string | null>(() => loadWorkspaceState(project.id)?.openFile ?? null);
  // Чат, из ленты которого открыт файл: пара привязана к пути, любой другой openFile её гасит сам
  const [openFileChat, setOpenFileChat] = useState<{ path: string; sessionId: string } | null>(null);
  const openFileSessionId = openFileChat && openFileChat.path === openFile ? openFileChat.sessionId : undefined;
  // Q0д (дефект 3): функция выдачи билета возврата из ChatPanel (issueReturnRef).
  // Присваивается самим ChatPanel при рендере (проп issueReturnSink); путь
  // «шторка → файл» выдаёт билет через неё — тот же замер ленты (якорь,
  // смещение), без нового механизма
  const chatIssueReturnRef = useRef<(() => void) | null>(null);
  // Материал задачи со страницы фичи (FS-F1c): якорь чтения — дерево задачи; взаимоисключается с openFileChat
  const [openFileTask, setOpenFileTask] = useState<FileTaskAnchor | null>(null);
  const { taskId: openFileTaskId, branch: openFileBranch } = anchorFor(openFileTask, openFile);
  // Монотонный счётчик событий «открыли» (страница фичи / файл) — владелец порядка
  // «последнее действие выигрывает». Счётчик — ref (не состояние): порядок определяется
  // в МОМЕНТ действия (повторное открытие того же файла/той же фичи — тоже событие),
  // а не выводом из сравнения текущих и предыдущих значений.
  const openSeqRef = useRef(0);
  // seq события «открыли страницу фичи»: ставится в момент открытия (из любого
  // источника, вкл. повторное открытие той же фичи) и обнуляется при закрытии.
  // 0 — страница не открыта (холодный старт: файл «восстановлен», а не открыт).
  const [featureOpenedAt, setFeatureOpenedAt] = useState(0);
  // seq события «открыли файл»: та же модель, что featureOpenedAt.
  const [fileOpenedAt, setFileOpenedAt] = useState(0);
  // Бамп счётчика и возврат новой seq — вызывается в момент действия «открыли».
  const bumpOpenSeq = () => ++openSeqRef.current;
  // Файл открыт из git-панели «Изменения» → FileViewer стартует на вкладке Diff
  const [openFileDiffMode, setOpenFileDiffMode] = useState(false);
  // Путь unstaged-файла из git-«Изменений» — включает зернистый stage хунков в diff-вкладке
  const [gitStagePath, setGitStagePath] = useState<string | null>(null);
  // Номер строки для скролла при открытии файла (из графа) — сбрасывается после применения
  const [scrollToLine, setScrollToLine] = useState<number | undefined>(undefined);
  // Слаг раздела для скролла при открытии md по ссылке с якорем («foo.md#раздел»).
  // null — якоря нет; FileViewer сбрасывает потребление через ref, здесь только источник
  const [scrollToAnchor, setScrollToAnchor] = useState<string | null>(null);
  // История открытых файлов для back/forward. cursor = -1 — история пуста (файл ещё не открыт).
  const [hist, histDispatch] = useReducer(histReducer, { entries: [], cursor: -1 });
  const canFileBack = hist.cursor > 0;
  const canFileForward = hist.cursor >= 0 && hist.cursor < hist.entries.length - 1;
  // Коммит открыт из git-панели «История» → просмотр в контентной области
  const [openCommitSha, setOpenCommitSha] = useState<string | null>(null);
  // Файл коммита, на котором сразу открыть diff (клик по файлу в стеке «Изменения»); null — первый
  const [openCommitFile, setOpenCommitFile] = useState<string | null>(null);
  // Документ «Граф зависимостей» открыт в центре — та же модель «документ поверх чата»,
  // что и openFile: крестик возвращает центр к чату, открытие любого другого документа
  // (файл/задача/чат) закрывает граф. Открывается из панели «Граф» в рельсе.
  // Тем же местом живёт документ «Архитектура» (панель arch): документ
  // центра один, поэтому состояние общее — setGraphOpen(false) у всех открывателей
  // центра закрывает любой из двух, а открытие одного вытесняет другой.
  const [centerDoc, setCenterDoc] = useState<'graph' | 'arch' | null>(null);
  const graphOpen = centerDoc === 'graph';
  const archOpen = centerDoc === 'arch';
  const setGraphOpen = useCallback((open: boolean) => setCenterDoc(open ? 'graph' : null), []);
  // Страница фичи в центральной области (волна 2 «Обзор фич», Ф2.3): id эпика или null.
  // Сосед ChatPanel'а, а не новая ветка тернарника: центр прячется display:none, чтобы
  // стрим хода и черновик композера пережили переход (и возврат) на страницу.
  // Инициализация из nav-снимка/хэша (диплинк #/project/{pid}/feature/{fid} и
  // перезагрузка вкладки): первый рендер — history.state ещё не сидирован (null), берём
  // из хэша; после смены проекта — из снимка. БЕЗ гейта по флагу: инициализатор работает
  // на первом рендере, когда флаги ещё не пришли из /me, и гейт здесь терял бы featureId
  // диплинка. Показ страницы гейтится отдельно (featurePageOpen), а адрес при выключенном
  // флаге приводит к проекту эффект «один раз» ниже.
  // Монтаж под явный выбор чата (канал cc_pending_project_chat этого проекта БЕЗ метки
  // keepFeature: уведомление, «ждёт ответа», старт чата, диплинк на чат) страницу из
  // снимка/хэша не поднимает: иначе она всплывает сама и закрывается только выбором чата.
  // Метку несут восстановления страницы («← к фиче», «назад/вперёд») — там страница остаётся.
  const [openFeatureId, setOpenFeatureId] = useState<string | null>(() => {
    const raw = sessionStorage.getItem('cc_pending_project_chat');
    if (raw) {
      const pending = parsePendingChat(raw, project.id);
      if (pending.pid === project.id && !pending.keepFeature) return null;
    }
    return getNav()?.feature ?? parseHash(window.location.hash)?.featureId ?? null;
  });
  // Холодный старт: страница открыта при монтировании из хэша/снимка (диплинк) — её seq
  // ставится при монтировании. Восстановленный файл (openFile из workspaceState) событием
  // «открыли» не является (fileOpenedAt = 0), поэтому страница выигрывает.
  useEffect(() => {
    if (openFeatureId != null) setFeatureOpenedAt(bumpOpenSeq());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- исполняется только при монтировании
  }, []);
  // «Архитектура» — MF-remote (modules/architecture): панель рельсы и документ центра
  // приходят вкладами слотов, ноль прямых импортов фичи. Гейт — только наличие ОБОИХ
  // вкладов (remote не загрузился / подсистема выключена — раздела нет целиком);
  // фич-флага у раздела нет, включение — конфигом модуля.
  const archPanel = useSlotItem<WorkspacePanelArchCtx>('workspace-panel', 'architecture');
  const archDoc = useSlotItem<WorkspaceCenterDocCtx>('workspace-center-doc', 'arch');
  const archEnabled = !!archPanel && !!archDoc;
  // Ридер ссылок: живёт как просмотр файла — сплит с чатом либо на всю контентную
  // зону (см. DesktopWorkspace). Один экземпляр состояния на страницу.
  const reader = useReaderPanel();
  // «История решений»: реветь панель по клику на файл в файловом менеджере — той
  // же точкой входа, что «Открыть изменения» у ProjectGitBar и тумблер «Оглавление»
  // у FileViewer (правим раскладку напрямую через стор зон)
  const { reveal: revealPanelKey, close: closePanelKey } = wsPanels.use();
  // Показ панели по просьбе подсистемы (пунктирный чип «Персонаж» в полосе «Картинки»,
  // автооткрытие панели генерации). Вкладку detail.tab панель разбирает сама.
  // K6 (M2-S0): слушатель ОДИН на страницу — мобильная ветка отдаёт показ
  // шторке через mobileRevealRef (ensureMobilePanel ниже), десктопная — стору зон.
  const mobileRevealRef = useRef<((key: string, sessionId: string | null) => void) | null>(null);
  useEffect(() => {
    const onReveal = (e: Event) => {
      const d = (e as CustomEvent<Partial<RevealPanelDetail>>).detail;
      const key = d?.key as PanelKey | undefined;
      if (!key) return;
      // Мобильная ветка: набор и допуск — у резолвера (K1), чужая сессия
      // отбрасывается внутри ensureMobilePanel. Условие читается в момент события
      // (isMobileRef объявлен ниже, но колбэк зовётся позже — тот же приём, что у
      // обработчика «Открыть в „Плагинах“»)
      if (isMobileRef.current) { mobileRevealRef.current?.(String(key), d?.sessionId ?? null); return; }
      // Набор один — тот же мемоизированный, что у рельсы (allowedKeys, выше):
      // обработчик не строит своих копий набора на каждый событие и не может
      // разойтись с тем, что рельса показывает в этот же момент (R-S2b-2c, п. 3).
      // Для ребёнка это же пересечение с детской поверхностью: подсистема не может
      // открыть панель, которой ребёнку нет (И11).
      if (!keyAllowed(key, allowedKeys)) return;
      revealPanelKey(key);
    };
    window.addEventListener(REVEAL_PANEL_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_PANEL_EVENT, onReveal);
  }, [revealPanelKey, allowedKeys]);
  // Режим просмотра файла — из ГЛОБАЛЬНОГО предпочтения (одно на все проекты), а не
  // из per-project стора: тумблер в шапке файла пишет предпочтение, точки открытия
  // его читают. См. loadFileFullscreenPref в lib/workspaceState.
  const [fileFullscreen, setFileFullscreen] = useState(loadFileFullscreenPref);
  const [workflowRunningFor, setWorkflowRunningFor] = useState<string | null>(null);
  // «Модели и расход» — единый раздел вместо прежних «Использование»/«Поставщики моделей»:
  // из мобильного меню «⋯» проекта и по диплинку «Подробная статистика» бейджа fal.ai
  const [showModelsSpend, setShowModelsSpend] = useState(false);
  useEffect(() => {
    const open = () => setShowModelsSpend(true);
    window.addEventListener('open-fal-stats', open);
    return () => window.removeEventListener('open-fal-stats', open);
  }, []);
  // Открыть только что созданную сессию этого проекта (групповой чат из ChatPanel):
  // проект уже открыт, событие приходит без ремоунта страницы
  useEffect(() => {
    const open = (e: Event) => {
      const s = (e as CustomEvent<{ session?: Session }>).detail?.session;
      if (s && s.projectId === project.id) setActiveSession(s);
    };
    window.addEventListener('cc-open-project-session', open);
    return () => window.removeEventListener('cc-open-project-session', open);
  }, [project.id]);

  // Плашка «Изменения сохранены» в чате (док-режим) → открыть просмотр коммита хода.
  // Сам обработчик — ниже (после объявления isMobile), эффект-подписка тоже там.

  const [editProjectOpen, setEditProjectOpen] = useState(false);
  // Диалог открыт по стопке аватаров / пункту «Участники»: секция раскрыта сразу
  const [editMembersOpen, setEditMembersOpen] = useState(false);
  const openProjectSettings = () => { setEditMembersOpen(false); setEditProjectOpen(true); };
  const openMembersSettings = () => { setEditMembersOpen(true); setEditProjectOpen(true); };
  const closeProjectSettings = () => { setEditProjectOpen(false); setEditMembersOpen(false); };
  // Доступ участника отозван, пока проект открыт: проекта больше нет в его списке
  const [accessRevoked, setAccessRevoked] = useState(false);
  const [projectForEdit, setProjectForEdit] = useState(project);
  // «Открыть в «Плагинах»» (карточка черновика в ленте/настройках): существующий способ —
  // раскрыть диалог настроек проекта, где секция плагинов (тот же приём, что onOpenPlugins у PluginFrame).
  // На мобиле секции плагинов в экране настроек нет — не открываем тупик (M1). Условие
  // читается в момент события через ref (isMobileRef объявлен ниже, но колбэк зовётся позже).
  useEffect(() => {
    const open = () => { if (isMobileRef.current) return; setEditProjectOpen(true); };
    window.addEventListener('cc-open-plugins', open);
    return () => window.removeEventListener('cc-open-plugins', open);
  }, []);
  // Сохранение секции настроек (тумблер рук, MCP, устройство) — и диалогу, и проекту, который
  // видят чаты: иначе они держат прежний объект до перезагрузки страницы
  const handleProjectUpdated = useCallback((updated: Project) => {
    setProjectForEdit(updated);
    onProjectUpdated?.(updated);
  }, [onProjectUpdated]);
  // M2-B3д-5 (блокер 2): ответ replace реестра тем владельцу — только реестр и id
  // проекта. Prop проекта в ответ не берётся: копия момента клика к приходу ответа
  // могла устареть (догоняющая иконка, personas_changed/default), и размазывание
  // её полей откатило бы имя/иконку/персону в UI и в снапшот localStorage
  const pushSubjectsChanged = useCallback((fresh: ProjectSubject[]) => {
    onSubjectsChanged?.(project.id, fresh);
  }, [onSubjectsChanged, project.id]);
  type ToolsTab = 'terminal' | 'preview';
  const [toolsTab, setToolsTab] = useState<ToolsTab>('terminal');
  const [terminalBusy, setTerminalBusy] = useState(false);

  // Терминалы и сервисы — общие хуки (их же зовёт «Стена»); воркспейсная навигация
  // осталась здесь: старт сервиса переключает вкладку инструментов (onStarted)
  // Ребёнку терминалы выключены: панели «Терминал» нет в снимке, а хаб /hubs/terminal
  // без [ChildAllowed] → 403 (Х-W4-34); признак — тот же isChildScreen, что у эффектов страницы.
  const {
    terminals, activeTerminalId, setActiveTerminalId,
    create: handleCreateTerminal, stop: handleStopTerminal, rename: handleRenameTerminal,
  } = useProjectTerminals(project.id, { disabled: isChildScreen });
  const activeTerminalName = terminals.find(t => t.id === activeTerminalId)?.name;

  const onServiceStarted = useCallback(() => setToolsTab('preview'), []);
  const {
    services: previewServices, activePreviewId, setActivePreviewId, activate: activatePreview,
    refresh: refreshServices, start: startService, stop: stopService,
    loading: servicesLoading, error: servicesError,
  } = useProjectServices(project.id, { onStarted: onServiceStarted });

  // Зеркало активной сессии для колбэков эффектов (реконнект SignalR читает свежее значение)
  const activeSessionRef = useRef<Session | null>(null);
  useEffect(() => { activeSessionRef.current = activeSession; }, [activeSession]);

  // Стор персон — чтобы SessionList показал аватар/имя персоны у её сессий,
  // а вкладка «Команда» знала, есть ли персоны у проекта (для пустого стейта)
  useEffect(() => { void ensurePersonasLoaded(); }, []);
  // Нужно для резолва контекста «в рамках какой задачи» в ArtifactsPanel/бэйджах чата
  // (плашка в ChatOriginBadge полагается на getTaskById из уже загруженного стора).
  // Ребёнку запрос не уходит: page-level GET /api/tasks — взрослая ручка ([ChildAllowed] нет,
  // гейт И1 → 403). Детскую доску наполняет панель «Задачи» сама (Б20d), а не этот вызов.
  useEffect(() => { if (isChildScreen) return; void ensureTasksLoaded(); }, [isChildScreen]);

  // Вкладка «Команда»: список персон — в сайдбаре, форма — в центральной зоне.
  // Состояние выбора поднято сюда, чтобы синхронизировать список ↔ форму.
  const personasMode = leftTab === 'personas';
  const [selectedPersonaId, setSelectedPersonaId] = useState<string | null>(null);
  const [personaCreating, setPersonaCreating] = useState(false);
  // Командный центр в центре нового режима (workspace-cc-panels): открывается
  // кнопкой «Команда» в панельке персон; в старом режиме не используется
  const [teamCenterOpen, setTeamCenterOpen] = useState(false);
  // Вкладка студии персоны, на которую нужно сразу открыться (бэйдж автоматизации в чате) —
  // одноразовая, сбрасывается любым обычным выбором персоны
  const [pendingPersonaView, setPendingPersonaView] = useState<PersonaView | null>(null);
  const handlePersonaSelect = (id: string) => {
    setSelectedPersonaId(id);
    setPersonaCreating(false);
    setPendingPersonaView(null);
    navPush({ screen: 'project', project, view: isMobile ? 'chat' : 'sidebar', file: null, task: null, persona: id });
    if (isMobile) setMobileView('chat');
  };
  const handlePersonaNew = () => {
    setSelectedPersonaId(null);
    setPersonaCreating(true);
    if (isMobile) setMobileView('chat');
  };
  const handlePersonaCleared = () => {
    setSelectedPersonaId(null);
    setPersonaCreating(false);
    if (isMobile) setMobileView('sidebar');
  };
  // Командный центр — сбросить выбор персоны и показать центр команды (①-L1)
  const handleShowTeam = () => {
    setSelectedPersonaId(null);
    setPersonaCreating(false);
    // MINOR-4: командный центр — окно центра, ставим флаг, чтобы страница уступила
    // (на мобиле центр команды показывается по leftTab='personas' без персоны, но
    // признак «занят» читает именно teamCenterOpen).
    setTeamCenterOpen(true);
    navPush({ screen: 'project', project, view: isMobile ? 'chat' : 'sidebar', file: null, task: null, persona: null });
    if (isMobile) setMobileView('chat');
  };
  // После создания новой персоны переключаемся с «создания» на её редактирование
  const handlePersonaSelectAfterCreate = (id: string) => {
    setSelectedPersonaId(id);
    setPersonaCreating(false);
  };

  const handleWorkflowRunning = useCallback((active: boolean, sessionId: string) => {
    setWorkflowRunningFor(prev => {
      if (active) return sessionId;
      return prev === sessionId ? null : prev;
    });
  }, []);
  const [indexedFileNames, setIndexedFileNames] = useState<Set<string>>(new Set());
  const [knowledgeDocMap, setKnowledgeDocMap] = useState<Map<string, string>>(new Map()); // filename → docId
  const [indexingFiles, setIndexingFiles] = useState<Set<string>>(new Set());
  const [indexingFolders, setIndexingFolders] = useState<Set<string>>(new Set());
  const [skillsData, setSkillsData] = useState<SkillsData | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const handleAttachToChat = useCallback((path: string) => {
    setAttachedFiles(prev => prev.includes(path) ? prev : [...prev, path]);
  }, []);

  // Ключуем по ПОЛНОМУ пути (doc.name = относительный путь файла): basename давал коллизии
  // одноимённых файлов в разных папках
  const loadKnowledgeStatus = useCallback(() => {
    api.knowledge.getStatus(project.id).then(s => {
      const names = new Set<string>();
      const docMap = new Map<string, string>();
      for (const d of s.documents) {
        names.add(d.name);
        docMap.set(d.name, d.id);
      }
      setIndexedFileNames(names);
      setKnowledgeDocMap(docMap);
    }).catch(() => {});
  }, [project.id]);

  useEffect(() => { loadKnowledgeStatus(); }, [loadKnowledgeStatus]);

  // Синк знаний на бэке (правка/удаление/перенос файла) шлёт knowledge_changed — обновляем пометки
  useEffect(() => onMessage(msg => {
    if (msg.type === 'knowledge_changed') loadKnowledgeStatus();
  }), [loadKnowledgeStatus]);

  useEffect(() => {
    // Навыки закрыты ребёнку (решение 77: «/» и навыки вне детского хода) — запроса нет
    if (isChildScreen) return;
    api.skills.list(project.id).then(setSkillsData).catch(() => {});
  }, [project.id, isChildScreen]);
  // Скиллы для «/» композера: сборка и mute-фильтр — в composerSkillsFor (см. выше)
  const mutedSkills = useSkillMuted(project.id);
  const composerSkills = useMemo(
    () => composerSkillsFor(skillsData, mutedSkills),
    [skillsData, mutedSkills]);
  // мобайл: показываем либо sidebar, либо chat. Диплинк/перезагрузка на страницу фичи
  // (#/project/{pid}/feature/{fid}): на мобиле страница живёт в виде chat (сосед центра),
  // поэтому при feature-сегменте В АДРЕСЕ стартуем в chat — иначе адрес обещает страницу,
  // а на экране список (M1-360). Читаем ТОЛЬКО адрес (не снимок): в тёплом браузере
  // feature может жить в снимке, пока пользователь в списке (m7) — там mobileView=sidebar.
  const [mobileView, setMobileView] = useState<'sidebar' | 'chat'>(() => {
    return parseHash(window.location.hash)?.featureId != null ? 'chat' : 'sidebar';
  });

  // ===== П1 волны мобильного редизайна: секции проекта и шторка панелей =====
  // Секции под шапкой («Обзор · Чаты · Фичи · Задачи», screens-project.md): смена на
  // месте, стек не растёт. leftTab остаётся источником для ребёнка и для кода,
  // завязанного на него (tasksMode, центральные режимы): взрослые секции синхронизируют
  // его, чтобы центр/задачи/чат продолжали работать (сегмент «Задачи» → leftTab='tasks').
  const [projectSection, setProjectSection] = useState<ProjectSection>(() => {
    // Чат в адресе (диплинк на страницу фичи) — стартуем с «Чатов»: возврат из чата
    // ведёт туда, откуда пришли, а чат открывается из «Чатов» и «Обзора»
    return parseHash(window.location.hash)?.featureId != null ? 'chats' : 'overview';
  });
  // Шторка панелей открыта. Содержимое (панель/высота/папка) живёт в panelSheetState
  // по projectId: «назад» с экрана содержимого возвращает шторку туда же (спека,
  // «Правила переходов», п. 1). mode 'all' — каталог «Все панели», в состояние стора
  // не пишется: закрыв шторку, вернёмся на панель, с которой уходили в каталог.
  const [panelSheetOpen, setPanelSheetOpen] = useState(false);
  const [sheetMode, setSheetMode] = useState<'panel' | 'all'>('panel');
  // Ч4: шторка открыта из чата — рельса чата (Контекст вместо Команды), см. openPanelSheet
  const [sheetFromChat, setSheetFromChat] = useState(false);
  // Зеркало панели стора в стейте (стор модульный, рендер не подписывает): меняется
  // тапом по рельсе/каталогу, при открытии шторки перечитывается из panelSheetState
  const [sheetPanel, setSheetPanel] = useState(() => getPanelSheet(project.id).panel);
  // Возврат из экрана содержимого (файл/коммит) — шторка открывается заново на своём
  // состоянии (панель/высота/папка из panelSheetState)
  const [panelSheetReturn, setPanelSheetReturn] = useState(false);
  // М-1 (screens-project.md «Правила переходов» п.1): зеркало для popstate-обработчика
  // (подписка на весь жизненный цикл, deps []): системный «назад» с экрана содержимого
  // возвращает шторку туда же. Шторка — не запись истории, без зеркала обработчик
  // не видит флаг возврата (кнопки «назад» экранов видят состояние напрямую)
  const panelSheetReturnRef = useRef(false);
  useEffect(() => { panelSheetReturnRef.current = panelSheetReturn; }, [panelSheetReturn]);
  // П5: мобильные экраны «Изменений» — дифф файла и форма коммита. Открываются из
  // панели «Изменения» в шторке (шторка закрывается, возврат ставится); закрытие —
  // возвращает шторку на ту же панель (приём closeCommitView/backFromFile)
  const [mobileDiff, setMobileDiff] = useState<{ path: string; staged: boolean; statusLabel: string } | null>(null);
  const [mobileCommit, setMobileCommit] = useState(false);
  // Ч4: fromChat — шторка открыта из чата («Панели» в шапке чата): рельса чата
  // (Файлы · Задачи · Изменения · Контекст · «Все панели») вместо проектной.
  // M2-S0 (K4): сохранённый ключ открывается, только если он в РАЗРЕШЁННОМ наборе
  // области; сессионная панель (plan/agents/context/chatContext) — только в том
  // же чате. Недействительный ключ откатывается на первый разрешённый; пустой
  // набор — слой не открывается (разрез §2 K2).
  const openPanelSheet = useCallback((opts?: { all?: boolean; fromChat?: boolean }) => {
    const entries = opts?.fromChat ? sheetEntriesRef.current.chat : sheetEntriesRef.current.project;
    if (entries.length === 0) return;
    setSheetMode(opts?.all ? 'all' : 'panel');
    setSheetFromChat(!!opts?.fromChat);
    const saved = getPanelSheet(project.id);
    let panel = saved.panel;
    // Ч4: сохранённая панель «Команда» на рельсе чата не светится — переносим на «Файлы»
    if (opts?.fromChat && panel === 'team') panel = 'files';
    panel = resolveSheetPanel(panel, saved.sessionId, entries, activeSessionRef.current?.id ?? null);
    const sessionId = SESSION_PANEL_KEYS.includes(panel) ? activeSessionRef.current?.id ?? null : null;
    if (panel !== saved.panel || sessionId !== saved.sessionId) setPanelSheet(project.id, { panel, sessionId });
    setSheetPanel(panel);
    setPanelSheetOpen(true);
  }, [project.id]);
  const closePanelSheet = useCallback(() => {
    setPanelSheetOpen(false);
    setSheetFromChat(false);
    setPanelSheetReturn(false);
  }, []);

  // П6: мобильные экраны «Документ» и «История решений» — оверлеи контентной зоны
  // (тот же приём, что у графа/архитектуры ниже). Ключ документа — существующий путь.
  const [mobileDoc, setMobileDoc] = useState<string | null>(null);
  const [dossierScreen, setDossierScreen] = useState<{ file: string | null } | null>(null);

  // П6: «История решений» и документ — ЭКРАНЫ, а не панели в шторке (спека П6):
  // шторку закрываем и ставим возврат — «назад» вернёт её на ту же панель/высоту
  const openDossierScreen = (file: string | null) => {
    setPanelSheetOpen(false);
    setPanelSheetReturn(true);
    setDossierScreen({ file });
  };
  // «Назад» с экрана паспортов: из документа — в документ (он под оверлеем,
  // mobileDoc уже этот путь), из шторки/обзора — шторка на своё состояние
  const closeDossierScreen = () => {
    const file = dossierScreen?.file ?? null;
    setDossierScreen(null);
    if (file) { setMobileDoc(file); return; }
    if (panelSheetReturn) {
      setPanelSheetReturn(false);
      setPanelSheetOpen(true);
    }
  };
  const openDocScreen = (path: string) => {
    setPanelSheetOpen(false);
    setPanelSheetReturn(true);
    setMobileDoc(path);
  };
  const closeDocScreen = () => {
    setMobileDoc(null);
    if (panelSheetReturn) {
      setPanelSheetReturn(false);
      setPanelSheetOpen(true);
    }
  };

  // ===== M2-S0 (K6): внешний показ панели (REVEAL_PANEL_EVENT) на мобиле ведёт
  // шторка. Одна точка входа — ensureMobilePanel; десктопный слушатель выше
  // отдаёт сюда через mobileRevealRef. Конкурентность: сессионная панель чужого
  // чата (поздний ответ ушедшей области) отбрасывается; ключ не из разрешённых —
  // данные не запрашивает и слой не открывает; два показа подряд — тот же слой.
  const ensureMobilePanel = (key: string, sessionId: string | null) => {
    if (SESSION_PANEL_KEYS.includes(key) && sessionId != null && sessionId !== (activeSession?.id ?? null)) return;
    const entries = activeSession && mobileChatEntries.some(e => e.key === key) ? mobileChatEntries : mobileProjectEntries;
    const entry = entries.find(e => e.key === key);
    // Инвариант «только разрешённое»: ключа нет в наборе — ничего не делаем
    if (!entry) return;
    // Модалки (Ферма/Гигиена) — те же модалки меню «⋯ Ещё» с тем же гейтом (путь 11)
    if (entry.presentation === 'modal') {
      if (key === 'localModel' && localModelVisible) setLocalModelOpen(true);
      else if (key === 'hygiene' && hygieneVisible) setHygieneOpen(true);
      return;
    }
    // «История решений» — экран-оверлей, не панель шторки (спека П6)
    if (key === 'dossiers') { openDossierScreen(null); return; }
    setSheetMode('panel');
    setSheetFromChat(true);
    setPanelSheet(project.id, { panel: key, sessionId: SESSION_PANEL_KEYS.includes(key) ? activeSession?.id ?? null : null });
    setSheetPanel(key);
    setPanelSheetOpen(true);
  };
  mobileRevealRef.current = ensureMobilePanel;
const windowWidth = useWindowWidth();
  const viewportH = useViewportHeight();
  const isMobile = windowWidth <= MOBILE_MAX;
  // K6 (M2-S0): пока мобильная ветка воркспейса смонтирована, показ панелей
  // держит её шторка — ContextSheet своих слушателей REVEAL не обрабатывает
  // (иначе два слушателя дают двойное открытие; разрез §2 K6)
  useEffect(() => {
    if (!isMobile) return;
    setMobileSheetHost(true);
    return () => setMobileSheetHost(false);
  }, [isMobile]);
  // Запросы навигации в «Модели и расход» («Собрать цепочку…» из PresetOptions, диплинк
  // #/models из уведомления) открываем здесь только на мобиле: там HubHeader не смонтирован.
  // На десктопе проекта модалку открывает его HubHeader — вторая подписка давала две
  // модалки друг на друге. Условие читается в момент события (ref), а не вокруг хука.
  const isMobileRef = useRef(isMobile);
  useEffect(() => { isMobileRef.current = isMobile; });
  useEffect(() => {
    const open = () => { if (isMobileRef.current) setShowModelsSpend(true); };
    if (hasPendingOpen()) open();
    return subscribeModelProvidersNav(open);
  }, []);
  const isTablet = windowWidth > MOBILE_MAX && windowWidth <= TABLET_MAX;

  // из git-панели «История»/«Изменения» → просмотр коммита в контентной области;
  // filePath — открыть diff сразу на этом файле (клик по файлу коммита), иначе первый
  const handleOpenCommit = useCallback((sha: string, filePath?: string) => {
    setOpenFile(null);
    setFileOpenedAt(0);
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(false);
    setOpenCommitFile(filePath ?? null);
    setOpenCommitSha(sha);
    setGraphOpen(false);
    if (isMobile) setMobileView('chat');
  }, [isMobile]);

  // Плашка «Изменения сохранены» в чате (док-режим) → открыть просмотр коммита хода
  useEffect(() => {
    const openCommit = (e: Event) => {
      const d = (e as CustomEvent<{ projectId?: string; sha?: string }>).detail;
      if (d?.sha && d.projectId === project.id) handleOpenCommit(d.sha);
    };
    window.addEventListener('cc-open-commit', openCommit);
    return () => window.removeEventListener('cc-open-commit', openCommit);
  }, [project.id, handleOpenCommit]);
  // Выбранный в панельке «Сервисы» сервис — его окно живёт в центре нового режима
  const ccActivePreview = previewServices.find(s => s.id === activePreviewId) ?? null;

  // Задачи (за фич-флагом): вкладка «Задачи» в сайдбаре + карточка задачи в центре.
  // Открытая задача ведёт себя как открытый файл: переключение вкладок сайдбара
  // основную зону не трогает — карточка открывается кликом и закрывается крестиком.
  const allTasks = useTasks();
  // Числа-кружки на кнопках проекта в рельсе (changes/tasks/terminal/preview).
  // Все источники — уже подписанные сторы/стейт; git тянем тем же глобальным стором
  // (ensureGit — идемпотентная первичная загрузка, чтобы кружок был виден до открытия панели).
  const gitState = useGitState(project.id);

  // ===== П1: данные шапки 56 и «Обзора» =====
  // Текущая ветка git для шапки 56 (имя и ветка): первая current из списка веток.
  const sheetBranch = useMemo(
    () => (gitState.branches ?? []).find(b => b.current)?.name ?? null,
    [gitState.branches]);
  // Р-6 (ветка в шапке проекта): вторая строка шапки 56 рисует текущую ветку
  // (sheetBranch), но на мобильном обзоре loadGitBranches не зовёт никто — список
  // веток стора пуст, второй строки нет. Запрос — ОДИН на проект: guard по id (ref),
  // повторные рендеры, смена секции и patch стора (status приходит раньше веток)
  // запрос не дублируют. Не-git проект: бэкенд отвечает 200 пустым списком
  // (GitService.BranchesAsync: !IsGitRepo → []), флаг ставится — запрос остаётся
  // один на проект, второй строки нет. Сетевой отказ флаг не ставит: следующий
  // маунт повторит попытку (хвост R-Р6 — отказ не запечатлевает шапку без ветки
  // до смены проекта). Смену ветки через шторку «Где» и меню веток панели
  // перечитывает force (хвост R-Р6х), мутации через UI — gitCheckout (force).
  const branchesLoadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (isChildScreen || !isMobile) return;
    if (branchesLoadedForRef.current === project.id) return;
    branchesLoadedForRef.current = project.id;
    ensureGit(project.id);
    void loadGitBranches(project.id);
  });
  // Кнопка «Панели» с бейджем изменений (счётчик незафиксированных файлов git —
  // тот же источник, что у рельсы десктопа)
  const sheetChangesCount = useMemo(() => {
    if (!gitState.status) return 0;
    return new Set([...gitState.status.staged, ...gitState.status.unstaged, ...gitState.status.untracked].map(f => f.path)).size;
  }, [gitState.status]);

  // «Идущая фича» и список фич для сегмента «Фичи»: срез индекса проекта.
  const featureIndex = useFeaturesIndex(project.id);
  // «Ждёт вас» — чаты проекта со статусом 'waiting'. Предикат НЕ как у сегмента
  // «Ждут вас» в ChatList (там chatStatusOf==='waiting' || isUnread): здесь сырой
  // статус — без isUnread и без taskDone-исключения chatStatusOf (taskDone-чат со
  // status='waiting' сюда попадёт, хотя ChatList считает его «Готово»). Список
  // недавних чатов из обзора убран (для чатов есть сегмент «Чаты»); из прежнего
  // запроса остаётся только срез ожидающих — новых ручек нет.
  const [overviewWaitingChats, setOverviewWaitingChats] = useState<Session[]>([]);
  useEffect(() => {
    let cancelled = false;
    listProjectSessions(project.id).then(list => {
      if (!cancelled) setOverviewWaitingChats(list.filter(s => s.status === 'waiting').slice(0, 3));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [project.id]);
  // «Ждёт вас»: задачи проекта со стопом исполнителя, явным ожиданием человека или
  // ожиданием устройства — тот же предикат, что «исполнитель ждёт человека» в карточках.
  // Дефекты (kind='defect') сюда НЕ берём: их рисует overviewDefects ниже, а бэк ставит
  // ожидание любой задаче без фильтра по kind (MarkExecutorStopped, tasks_update
  // awaitingHuman) — без отсева дефект задвоится в блоке и в заголовке (хвост 4bf29dbf).
  const overviewWaitingTasks = useMemo(() => allTasks
    .filter(t => t.projectId === project.id
      && t.kind !== 'defect'
      && t.status !== 'done'
      && (t.awaitingHumanSince != null || t.executorStoppedAt != null || t.deviceWaitSince != null))
    .slice(0, 2), [allTasks, project.id]);
  // «Ждёт вас»: открытые дефекты проекта (kind='defect', не done) — тоже ждут разбора.
  const overviewDefects = useMemo(() => allTasks
    .filter(t => t.projectId === project.id && t.kind === 'defect' && t.status !== 'done')
    .slice(0, 3), [allTasks, project.id]);

  // Переключение секции взрослого: сегмент меняет содержимое на месте (стек не растёт).
  // leftTab синхронизируется: «Чаты» → 'sessions', «Задачи» → 'tasks' — центр
  // (tasksMode = leftTab === 'tasks') и чат продолжают работать.
  const handleSectionSwitch = useCallback((s: ProjectSection) => {
    setProjectSection(s);
    if (s === 'chats') setLeftTab('sessions');
    if (s === 'tasks') setLeftTab('tasks');
  }, []);
  // Поиск в шапке 56: сегмент «Чаты» — там инлайн-поиск чатов SessionList'а.
  const handleHeaderSearch = useCallback(() => handleSectionSwitch('chats'), [handleSectionSwitch]);

  // Содержимое секций взрослого на телефоне: обзор / чаты / фичи / задачи.
  // «Чаты» и «Задачи» — те же панели, что у ребёнка (leftTab синхронизируется).
  const renderSectionContent = () => {
    switch (projectSection) {
      case 'overview': return (
        <ProjectOverviewMobile
          waitingChats={overviewWaitingChats}
          waitingTasks={overviewWaitingTasks}
          defects={overviewDefects}
          features={featureIndex.features}
          branch={sheetBranch}
          changesCount={sheetChangesCount}
          onOpenTask={t => { setLeftTab('tasks'); handleSelectTask(t); }}
          // На страницу фичи без роста стека: setOpenFeatureId + navReplace — адрес с featureId
          onOpenFeature={fid => { setOpenFeatureId(fid); navReplace({ screen: 'project', project, view: isMobile ? 'chat' : 'sidebar', file: null, task: null, feature: fid }); }}
          onOpenChat={s => handleSelectSession(s)}
          onSection={handleSectionSwitch}
          onPanel={k => {
            // П6: «История решений» — экран, а не панель шторки
            if (k === 'dossiers') { openDossierScreen(null); return; }
            setSheetPanel(k); setPanelSheet(project.id, { panel: k }); setSheetMode('panel'); setPanelSheetOpen(true);
          }}
          onAllPanels={() => openPanelSheet({ all: true })}
          // Р-7: карточки онбординга — первые блоки содержимого обзора (макет pstart):
          // скроллятся вместе с обзором, а не занимают фиксированный низ. Гейт прежний
          // (взрослый флоу, sidebar-режим); isChildScreen не нужен — renderSectionContent
          // зовётся только для взрослого
          intro={(!openFile && mobileView === 'sidebar') ? (
            <>
              <ProjectIntroCard
                projectId={project.id}
                projectName={project.name}
                projectOwnerId={project.ownerId}
                defaultPersonaId={projectDefaultId}
                presetKey={project.presetKey}
                introState={project.introState}
                isMobile={isMobile}
                onProjectUpdated={handleProjectUpdated}
              />
              {/* В4 (слияние с master): карточка назначения руководителя — ветка
                  «нет руководителя» (знакомство отклонено сервером). Гейт — внутри
                  LeadCard. Карточка «Руководитель готов» не показывается никогда
                  (решение Андрея 10.12): подсказку оставляет IntroDoneStrip. */}
              <LeadCard
                projectId={project.id}
                projectOwnerId={project.ownerId}
                defaultPersonaId={projectDefaultId}
                presetKey={project.presetKey}
                introState={project.introState}
                isMobile={isMobile}
              />
              {/* Строка-итог «Проект готов к работе» (Ф2) — тот же гейт (взрослый
                  флоу, sidebar-режим). На мобиле — без «Открыть команду» */}
              <IntroDoneStrip project={project} isMobile onOpenTeam={handleShowTeam} />
            </>
          ) : null}
        />
      );
      // onSubjectsChanged (M2-B3д-5, блокер 2): ответ replace реестра тем — только
      // реестр; слияние с текущим состоянием делает владелец (App). Размазывание
      // prop проекта момента клика откатило бы поля, заменённые между кликом
      // и ответом (догоняющая иконка, personas_changed/default)
      case 'chats': return <ProjectChatsSegment projectId={project.id} project={project} features={featureIndex.features} currentSessionId={activeSession?.id ?? null} createChat={() => createChatWithContextPersona(projectChatContextFor(project, projectDefaultIdRef.current))} onSelectChat={handleSelectSession} onSessionsListChanged={handleSessionsListChanged} onSubjectsChanged={pushSubjectsChanged} />;
      case 'features': return <ProjectFeaturesSegment projectId={project.id} features={featureIndex.features} onOpenFeature={fid => { setOpenFeatureId(fid); navReplace({ screen: 'project', project, view: 'sidebar', file: null, task: null, feature: fid }); }} />;
      case 'tasks': return <TasksPanel project={project} selectedTaskId={selectedTaskId} onSelect={handleSelectTask} isMobile={isMobile} boardMode={projectBoard} onBoardMode={handleProjectBoard} onEditColumns={openColumnsEditor} groupTab={projectGroupTab} onGroupTab={setProjectGroupTab} filters={taskListFilters} onFilters={setTaskListFilters} />;
      default: return null;
    }
  };

  // П1 + M2-S0 (K2): тело панели в мобильной шторке — реестр мобильных тел
  // (mobilePanelBodies.tsx) ВМЕСТО прежнего switch. Хост собирает MobileBodyCtx
  // — область, сессию и колбэки хозяина; открытие содержимого
  // (файл/дифф/коммит/задача) закрывает шторку и ставит возврат (ctx.requestReturn):
  // «назад» вернёт шторку на ту же панель/высоту/папку. Заглушки «Панель на
  // компьютере» больше нет: резолвер не выдаёт ключ без тела. Неизвестный ключ
  // недостижим (откат в resolveSheetPanel) — render не доходит до null-ветки.
  const renderSlotDef = (key: string): ReactNode => {
    const d = panelDefs.find(x => x.name === key);
    if (!d?.render) return null;
    return (d.render as (c: WorkspacePanelDefCtx) => ReactNode)({
      projectId: project.id, sessionId: activeSession?.id ?? null, isMobile: true,
      onClose: () => setPanelSheetOpen(false),
    });
  };
  const renderSheetPanelBody = (key: string): ReactNode => {
    const ctx: MobileBodyCtx = {
      project, session: activeSession, auth,
      // Сессионные тела (W1C): данные ХОСТА — артефакты и собеседники; выбор
      // собеседника применяет хозяин тем же обновлением, что и ChatPanel.
      // onGoToTurn не передаётся: у ChatPanel нет публичного API прокрутки к
      // ходу агента, а менять его задачей запрещено — тап по агенту закрывает
      // шторку и оставляет пользователя в чате (closeSheet внутри тела, БЕЗ
      // флага возврата: перехода не было — M2-W3д, пункт 1)
      sessionArtifacts, sessionPersonas,
      onSessionUpdated: handleSessionUpdated,
      // Разделитель смены и заморозка автора при выборе собеседника из панели
      // (M2-W3д, пункт 3): тот же стор, что читает лента ChatPanel
      onCompanionSwitch: (label, prevPersonaId) => {
        if (activeSession) noteCompanionSwitchIn(activeSession.id, label, prevPersonaId);
      },
      openFile, openCommitFile, fileFullscreen, isTablet,
      indexedFileNames, indexingFiles, indexingFolders,
      selectedTaskId, projectBoard, projectGroupTab, setProjectGroupTab,
      taskListFilters, setTaskListFilters, openColumnsEditor, onBoardMode: handleProjectBoard,
      terminals, activeTerminalId, setTerminalBusy,
      previewServices, servicesLoading, servicesError,
      startService, stopService, refreshServices, setSkillsData,
      pluginFrames: pluginPanelEntries,
      defRender: renderSlotDef,
      openFileFromTree: handleOpenFileFromTree,
      addFileToKnowledge: handleAddToKnowledge,
      addFolderToKnowledge: handleAddFolderToKnowledge,
      removeFromKnowledge: handleRemoveFromKnowledge,
      attachToChat: handleAttachToChat,
      selectTask: handleSelectTask,
      teamOpenChat: handleTeamOpenChat,
      personaNew: handlePersonaNew,
      openDocScreen,
      openDossierScreen,
      openDiff: (path, staged, statusLabel) => setMobileDiff({ path, staged, statusLabel }),
      openCommitForm: () => setMobileCommit(true),
      openCommitView: handleOpenCommit,
      openTaskSession: handleOpenTaskSession,
      openDossierTask: handleOpenDossierTask,
      selectTerminal: handleSelectTerminal,
      createTerminal: handleCreateTerminal,
      stopTerminal: handleStopTerminal,
      selectPreview: handleSelectPreview,
      requestReturn: () => {
        setPanelSheetOpen(false);
        setPanelSheetReturn(true);
        // Q0д (дефект 3): уход из шторки в экран, когда за ней виден чат, — билет
        // возврата тому же чату, что и при уходе из ленты (через ChatPanel.issueReturnRef —
        // тот же замер якоря/смещения, без нового механизма). Из обзора (чата за шторкой
        // нет) билета нет: «назад» с экрана файла вернёт обзор (см. backFromFile)
        if (sheetFromChat || mobileView === 'chat') chatIssueReturnRef.current?.();
      },
      closeSheet: () => setPanelSheetOpen(false),
      enterTools: () => setLeftTab('tools'),
    };
    const body = MOBILE_BODIES[key];
    if (body) return body(ctx);
    // Динамические ключи плагинов (plugin:*): карточки собрал хост (PluginFrame)
    if (isPluginPanelKey(key)) return pluginBody(ctx, key);
    return null;
  };
  // Открытые наружу дев-серверы — второй кружок «Сервисов». Список сквозной по проектам
  // владельца (тот же, что в блоке «Открыто наружу» внутри панели): забытая витрина
  // соседнего проекта — ровно то, ради чего индикатор и нужен, и прятать её за
  // «не тот проект» значило бы гасить единственное напоминание о ней.
  const extLinks = useExternalPreviewLinksState();
  useEffect(() => {
    // Кружок обязан гореть ДО первого открытия панели — иначе о забытом доступе
    // узнаёшь, только заглянув туда, куда без повода не заглядывают.
    // Ребёнку запросов нет: «Открыто наружу» и «Изменения» вне детской поверхности
    // (решение 77: git у проекта-предмета выключен, GitController без [ChildAllowed]),
    // сами ручки взрослые → 403.
    if (isChildScreen) return;
    ensureExternalPreviewLinks();
    ensureGit(project.id);
    // Стек незапушенных коммитов нужен второму (серому) кружку «Изменений» ДО открытия
    // панели: ensureGit грузит только статус. Realtime и focus-обработчик стора
    // держат стек свежим дальше — здесь лишь первая подтяжка
    void loadUnpushedLog(project.id);
  }, [project.id, isChildScreen]);
  // Идёт ли эфир: по нему рельса ставит точку на кнопке «Видео»
  const videoPlaying = useVideoPlaying();
  // Сторожа чатов: пока у чата проекта на сервере жив сторож, сам чат спит (ход
  // давно завершён) — без метки ожидание было бы невидимым до открытия списка.
  // Точка без числа: «сколько ждут» расшифровывает hint.
  // Ребёнку стор отключён: бейджа «Чаты» в детском наборе нет, а первичный снимок
  // GET /api/watchdogs — взрослая ручка без [ChildAllowed] → 403 (Х-W4-34).
  const watchdogs = useWatchdogPresence({ disabled: isChildScreen });
  const [watchdogChats, setWatchdogChats] = useState<string[]>([]);
  useEffect(() => {
    // Ребёнку бейдж «Чаты» не показан (панель вне снимка): потребителя у пересечения нет.
    if (isChildScreen) return;
    if (!watchdogs.projects.has(project.id)) { setWatchdogChats([]); return; }
    let cancelled = false;
    // Своего списка чатов у воркспейса нет (его держит SessionList), а стор знает
    // только id — пересечение добирает запросом и лишь пока в проекте есть сторожа
    listProjectSessions(project.id, { maxAgeMs: FRESH_LIST_MS }).then(list => {
      if (!cancelled) setWatchdogChats(list.map(s => s.id).filter(id => watchdogs.sessions.has(id)));
    }).catch(() => { /* офлайн — рельса живёт на событиях watchdogs_changed */ });
    return () => { cancelled = true; };
  }, [watchdogs, project.id, isChildScreen]);
  const watchdogCount = watchdogChats.length;
  const railBadges = useMemo<Partial<Record<PanelKey, RailBadgeInfo>>>(() => {
    // «Изменения»: основной кружок — незафиксированные файлы (дедуп по пути), второй
    // (серый) — незапушенные коммиты. hint расшифровывает оба в тултипе кнопки
    const changesFiles = gitState.status
      ? new Set([...gitState.status.staged, ...gitState.status.unstaged, ...gitState.status.untracked].map(f => f.path)).size
      : 0;
    const unpushed = gitState.unpushed.length;
    // Цвета инвертированы: незафиксированные файлы — серые (норма, рабочее состояние),
    // неопубликованные коммиты — оранжевые/accent (требуют пуша, главное внимание).
    // Порядок строк в тултипе сохранён (сначала незафиксированные, потом неопубликованные),
    // меняется только цвет точек
    const changesHint: { text: string; tone: 'accent' | 'muted' }[] = [];
    if (changesFiles > 0) changesHint.push({ text: `${changesFiles} ${plural(changesFiles, 'незафиксированный', 'незафиксированных', 'незафиксированных')}`, tone: 'muted' });
    if (unpushed > 0) changesHint.push({ text: `${unpushed} ${plural(unpushed, 'неопубликованный', 'неопубликованных', 'неопубликованных')}`, tone: 'accent' });
    const activeTasks = allTasks.filter(t => t.projectId === project.id && t.status !== 'done').length;
    const startedPreviews = previewServices.filter(s => s.status === 'started').length;
    // Доступ наружу: жёлтый — не «посмотри», а «ты, кажется, забыл это закрыть».
    // Считаем ВСЕ ссылки владельца, в тултипе разделяя свои и чужие: число из
    // соседнего проекта иначе выглядело бы ошибкой счётчика. Выключенный рубильник
    // обнуляет счёт — выданные до него ссылки в сторе сервера остаются, но доступа
    // по ним уже нет (так же гейтит свой блок и сама панель)
    const shared = extLinks.enabled ? extLinks.links : [];
    const sharedHere = shared.filter(l => l.projectId === project.id).length;
    const sharedElsewhere = shared.length - sharedHere;
    const previewHint: { text: string; tone: 'accent' | 'muted' | 'warning' }[] = [];
    if (startedPreviews > 0) previewHint.push({ text: `${startedPreviews} ${plural(startedPreviews, 'запущенный', 'запущенных', 'запущенных')}`, tone: 'accent' });
    if (sharedHere > 0) previewHint.push({ text: `${sharedHere} ${plural(sharedHere, 'открыт', 'открыты', 'открыто')} наружу`, tone: 'warning' });
    if (sharedElsewhere > 0) previewHint.push({ text: `${sharedElsewhere} наружу в других проектах`, tone: 'warning' });
    return {
      changes: {
        primary: changesFiles || undefined,
        primaryTone: 'muted',
        secondary: unpushed || undefined,
        secondaryTone: 'accent',
        hint: changesHint.length > 0 ? changesHint : undefined,
      },
      tasks: {
        primary: activeTasks || undefined,
        hint: activeTasks > 0 ? `${activeTasks} ${plural(activeTasks, 'активная', 'активных', 'активных')}` : undefined,
      },
      terminal: {
        primary: terminals.length || undefined,
        hint: terminals.length > 0 ? `${terminals.length} ${plural(terminals.length, 'запущенный', 'запущенных', 'запущенных')}` : undefined,
      },
      preview: {
        primary: startedPreviews || undefined,
        secondary: shared.length || undefined,
        secondaryTone: 'warning',
        hint: previewHint.length > 0 ? previewHint : undefined,
      },
      // Точка на кнопке «Чаты», пока у чатов проекта ждут сторожа: тот же знак, что
      // у эфира — «что-то идёт прямо сейчас», считать нечего, расшифровка в hint
      chats: watchdogCount > 0
        ? { dot: 'accent', hint: `${watchdogCount} ${plural(watchdogCount, 'сторож ждёт', 'сторожа ждут', 'сторожей ждут')}` }
        : undefined,
      // Точка на кнопке «Видео», пока идёт эфир: панель можно закрыть, а звук остаётся —
      // без метки он шёл бы из ниоткуда и гасить его было бы нечем
      video: videoPlaying ? { dot: 'accent', hint: 'эфир идёт' } : undefined,
    };
  }, [gitState.status, gitState.unpushed, allTasks, project.id, terminals, previewServices, extLinks, videoPlaying, watchdogCount]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  // Свежесозданная задача — её карточка открывается сразу в режиме редактирования
  const [autoEditTaskId, setAutoEditTaskId] = useState<string | null>(null);
  // Задача, открытая ИЗ ЛЕНТЫ чата (карточка доклада о выполнении): она встаёт справа от
  // чата, а не на всю центральную зону. Хранится ИМЕННО id, а не флаг: любой другой путь
  // выбора задачи (панель, доска, диплинк, история) меняет selectedTaskId — и признак
  // гаснет сам, без синхронизации двух состояний.
  const [asideTaskId, setAsideTaskId] = useState<string | null>(null);
  const tasksMode = leftTab === 'tasks';
  const selectedTask = selectedTaskId
    ? allTasks.find(t => t.id === selectedTaskId && t.projectId === project.id) ?? null
    : null;
  const taskAside = !!selectedTask && selectedTask.id === asideTaskId;

  // Режим доски задач проекта: доска рендерится в основной области.
  const [projectBoard, setProjectBoard] = useState<boolean>(() => {
    const t = parseHash();
    if (t && t.screen === 'project' && t.projectId === project.id && t.board) return true;
    try { return localStorage.getItem(`cc_proj_board_${project.id}`) === '1'; } catch { return false; }
  });

  const showProjectBoard = tasksMode && projectBoard && !selectedTask;

  // Страница фичи — СОСЕД центра: при открытой она прячет центр (чат) display:none.
  // Автоскрытие (дефект 20.10): страница должна вести себя как открытый файл — уступать
  // центр ЛЮБОМУ другому окну (файл/задача/граф/коммит/ридер/персона/командный центр/
  // доска/превью/терминал/видео-центр). Единый источник: один вычисляемый признак
  // «центр занят другим окном» (lib/centerOccupancy) — новое окно центра в будущем
  // добавляется одним полем, а не в россыпь обработчиков. Чат — базовый режим (не
  // «другое окно»), его выбор закрывает страницу отдельно (closeFeaturePage в
  // handleSelectSession). Тот же предикат (centerFree) использует DesktopWorkspace для
  // видео-центра — один источник, не два расходящихся перечня.
  const videoCenter = useVideoCenter();
  const centerOccupancy: CenterOccupancy = {
    file: !!openFile,
    commit: !!openCommitSha,
    task: !!selectedTaskId,
    graph: centerDoc != null,
    reader: reader.state.open,
    persona: !!selectedPersonaId || personaCreating,
    teamCenter: teamCenterOpen,
    // Доска: ВИДИМОЕ состояние на ОБЕИХ раскладках. Мобила: только в режиме «Задачи»
    // (showProjectBoard, MAJOR-2). Десктоп: доска рисуется по projectBoard (DesktopWorkspace)
    // независимо от вкладки слева — панель «Задачи» открывает панельный стор, не трогая
    // leftTab, поэтому showProjectBoard (требует tasksMode) на десктопе была всегда false (M2).
    board: isMobile ? showProjectBoard : (projectBoard && !selectedTask),
    preview: !!ccActivePreview,
    // Терминал — в центре только на мобиле (leftTab 'tools'); на десктопе он в правой
    // рельсе и центр не занимает. Превью (ccActivePreview) — в центре на обеих раскладках.
    terminalMobile: isMobile && leftTab === 'tools' && !!activeTerminalId,
    // Видео-центр (MAJOR-1): кадр/каталог в центральном острове — окно центра.
    videoCenter: videoCenter != null,
  };
  // Показ страницы гейтится ТОЛЬКО по флагу (openFeatureId ставится из хэша/снимка без
  // гейта — инициализатор выше). Гейта «центр не занят» НЕТ (M1/M2): побеждает ПОСЛЕДНЕЕ
  // открытое. Открытие окна центра забирает страницу через переходный эффект (ниже,
  // настоящее закрытие), а явное открытие страницы рисует её ПОВЕРХ любого окна (центр
  // display:none, чат в DOM); Esc/«Закрыть» возвращают к тому, что было под ней.
  const featurePageOpen = openFeatureId != null;
  // Мобила: «последнее действие выигрывает» (как на десктопе, DesktopWorkspace.yielded) —
  // файл, открытый ПОСЛЕ страницы, вытесняет её (страница остаётся смонтированной, display:none).
  const pageYieldsToFile = featurePageOpen && pageYieldsCenterToFile(openFile, featureOpenedAt, fileOpenedAt);
  const pageOnTop = featurePageOpen && !pageYieldsToFile;

  // Единая точка закрытия страницы фичи при ЯВНОМ выборе чата (handleSelectSession): чат —
  // базовый режим, не «другое окно», поэтому вычисляемым otherCenterOpen его выбор не
  // покрывается. Указатель возврата (featureBackNav) здесь НЕ гасим: переход «чат» из шторки/
  // попапа фичи записал его ровно перед выбором чата, и чип «← к фиче» живёт именно им.
  // Протухший указатель (на другой чат) гасит handleSelectSession; осознанный уход из фичи
  // (кнопка закрытия страницы, автоскрытие) чистит его сам.
  const closeFeaturePage = useCallback(() => {
    setOpenFeatureId(null);
  }, []);
  // Страница не показана (флаг выключен), но openFeatureId ещё задан — указатель возврата
  // (chat → фича) не должен вести на невидимую страницу: сбрасываем. Явное закрытие
  // (closeFeaturePage/«Закрыть») и автоскрытие (переходный эффект ниже) уже чистят его.
  useEffect(() => {
    if (openFeatureId != null && !featurePageOpen) clearBackNav();
  }, [openFeatureId, featurePageOpen]);

  // Автоскрытие = настоящее закрытие (M1/M2): побеждает ПОСЛЕДНЕЕ открытое. Ребра булева
  // otherCenterOpen (false→true) не хватает: центр, занятый ДО явного открытия страницы,
  // при СМЕНЕ окна (файл уступил задаче) флаг не меняет → страница оставалась (проба Глеба,
  // M1). Поэтому детект САМОГО факта открытия/смены окна — монотонные штампы: общий счётчик,
  // каждое открытие/смена окна центра И каждое явное открытие страницы получают возрастающий
  // штамп. Сравнивая их, решаем, кто «позже»: окно позже страницы → настоящее закрытие
  // (сброс openFeatureId, адрес без /feature/ (navReplace), featureBackNav сброшен); страница
  // позже окна → остаётся ПОВЕРХ (M2, центр display:none, чат в DOM); Esc/«Закрыть»
  // возвращают к тому, что было под ней.
  const stampCounterRef = useRef(0);
  const windowStampRef = useRef(0); // штамп последнего открытия/смены окна центра
  const pageStampRef = useRef(0);   // штамп последнего явного открытия страницы
  // Отпечаток занятости центра: «тип:идентичность» каждого занятого окна (lib/centerOccupancy).
  // Идентичность (путь/id/sha/url/…) отличает СМЕНУ окна того же типа («файл → другой файл»,
  // «задача → другая задача», «коммит → другой коммит») от простого «окно открыто»: набор
  // типов (старый отпечаток) при такой смене не менялся → автоскрытие страницы не срабатывало
  // (проба Глеба, MAJOR). Окна без пер-экземплярной идентичности (teamCenter/board) — пустая
  // строка: для них отпечаток меняется только при открытии/закрытии (булев).
  const windowIdentity: Record<keyof CenterOccupancy, string> = {
    file: openFile ?? '',
    commit: openCommitSha ?? '',
    task: selectedTaskId ?? '',
    graph: centerDoc ?? '',
    reader: reader.state.url ?? '',
    persona: selectedPersonaId ?? (personaCreating ? 'creating' : ''),
    teamCenter: '',
    board: '',
    preview: activePreviewId ?? '',
    terminalMobile: activeTerminalId ?? '',
    videoCenter: videoCenter ?? '',
  };
  // Отпечаток занятости БЕЗ файла: арбитраж «страница ↔ файл» ведёт волна 3 по seq событий
  // «открыли» (файл открыт позже страницы → файл поверх, страница остаётся смонтированной
  // и уступает центр — см. DesktopWorkspace.centerWinner, fileOpenedAt/featureOpenedAt).
  // Остальные окна (задача/коммит/граф/доска/превью/персона/…) закрывают страницу
  // по-настоящему — их смена окна видна по этому отпечатку.
  const centerFingerprintNoFile = computeCenterFingerprint({ ...centerOccupancy, file: false }, windowIdentity);
  const prevFingerprintRef = useRef(centerFingerprintNoFile);
  const prevOpenFeatureIdRef = useRef(openFeatureId);
  // Окно открылось/сменилось (отпечаток изменился и теперь не пуст) → штамп окна.
  useEffect(() => {
    const prev = prevFingerprintRef.current;
    prevFingerprintRef.current = centerFingerprintNoFile;
    if (centerFingerprintNoFile !== prev && centerFingerprintNoFile !== '') {
      stampCounterRef.current += 1;
      windowStampRef.current = stampCounterRef.current;
    }
  }, [centerFingerprintNoFile]);
  // Страница открылась/сменилась (openFeatureId null→id или id→другой id) → штамп страницы.
  useEffect(() => {
    const prev = prevOpenFeatureIdRef.current;
    prevOpenFeatureIdRef.current = openFeatureId;
    if (openFeatureId != null && openFeatureId !== prev) {
      stampCounterRef.current += 1;
      pageStampRef.current = stampCounterRef.current;
    }
  }, [openFeatureId]);
  useEffect(() => {
    // Страница не открыта — не чиним.
    if (openFeatureId == null) return;
    // Окно НЕ позже страницы (штамп окна ≤ штампа страницы) → страница ПОВЕРХ (M2), не чиним.
    if (windowStampRef.current <= pageStampRef.current) return;
    setOpenFeatureId(null);
    // Гасим только указатель «чат → страница фичи» (его цель закрыта). Указатель
    // «фича → задача/чат» — возврат ИЗ фичи: цель на экране, чип ведёт на страницу.
    if (getBackNav()?.fromKind === 'chat') clearBackNav();
    const view = isMobile ? 'chat' : 'sidebar';
    // Автоскрытие убирает ТОЛЬКО сегмент feature: адрес нового окна (file/task/commit/doc/
    // board…) берём из текущего снимка, а не затираем null (m2: navReplace писал
    // file:null/task:null, и перезагрузка теряла только что открытое окно).
    const nav = getNav();
    navReplace({
      screen: 'project', project, view,
      file: nav?.file ?? null, task: nav?.task ?? null, board: nav?.board,
      chatId: nav?.chatId ?? activeSessionId ?? undefined, feature: null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- срабатывает только на
    // «окно позже страницы»; project/mobileView/activeSessionId в замыкании — текущие,
    // deps плодили бы лишние записи истории
  }, [openFeatureId, centerFingerprintNoFile]);

  // Мобила (MAJOR-2): уход в список/сайдбар (mobileView='sidebar') при открытой странице
  // закрывает её ПО-НАСТОЯЩЕМУ (сброс openFeatureId, адрес без /feature/), а не гасит
  // молча: на мобиле страница живёт в центре (chat), а sidebar = список — «висящая в
  // воздухе» невидимая страница (адрес /feature/) противоречила бы «закрывается настоящим
  // закрытием».
  useEffect(() => {
    if (!isMobile || mobileView !== 'sidebar' || openFeatureId == null) return;
    setOpenFeatureId(null);
    clearBackNav();
    navReplace({
      screen: 'project', project, view: 'sidebar', file: null, task: null,
      chatId: activeSessionId ?? undefined, feature: null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- срабатывает только на уход
    // в список при открытой странице; project/activeSessionId в замыкании — текущие
  }, [mobileView, openFeatureId]);

  const handleProjectBoard = (on: boolean) => {
    setProjectBoard(on);
    try { localStorage.setItem(`cc_proj_board_${project.id}`, on ? '1' : '0'); } catch { /* ignore */ }
    if (on) setSelectedTaskId(null);
    // Запись истории: браузерные «назад/вперёд» входят/выходят из доски.
    // На мобиле доска живёт в основной области — переходим туда из сайдбара.
    const view: 'sidebar' | 'chat' = on && isMobile ? 'chat' : isMobile ? 'sidebar' : mobileView;
    if (on && isMobile) setMobileView('chat');
    navPush({ screen: 'project', project, view, file: null, task: null, board: on });
  };
  // Группировка списка задач («Список»/«По дате») и фильтры подняты сюда: вид
  // задач управляет и центральной областью (доска), и переживает пересборку
  // панели при смене раскладки. Контролы рисует сама TasksPanel — в шапке своей
  // карточки (PanelHeaderSlot) либо в теле, если шапки нет.
  const { tab: projectGroupTab, setTab: setProjectGroupTab } = useTaskGroupTab(project.id);
  const { filters: taskListFilters, setFilters: setTaskListFilters } = useTaskFilters(project.id);

  const projectTasks = useMemo(
    () => allTasks.filter(t => t.projectId === project.id),
    [allTasks, project.id],
  );
  const projectBoardById = useMemo(() => new Map([[project.id, project]]), [project]);
  // Кастомные колонки доски проекта (правятся в редакторе, обновляются локально после сохранения)
  const [boardColumns, setBoardColumns] = useState<BoardColumn[] | undefined>(project.boardColumns);
  const [columnsDialog, setColumnsDialog] = useState(false);
  // Проект мог освежиться серверными данными (App refetch) — подхватываем колонки из пропа
  // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация колонок доски с данными проекта
  useEffect(() => { setBoardColumns(project.boardColumns); }, [project]);
  const projectColumns = useMemo(() => resolveColumns(boardColumns), [boardColumns]);
  // Число задач в каждой колонке — для предупреждения при удалении непустой колонки
  const columnTaskCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    projectColumns.forEach(c => { counts[c.id] = 0; });
    projectTasks.forEach(t => {
      if (t.virtual) return;
      const key = taskColumnKey(t, projectColumns);
      counts[key] = (counts[key] ?? 0) + 1;
    });
    return counts;
  }, [projectTasks, projectColumns]);
  const openColumnsEditor = () => setColumnsDialog(true);
  const columnsDialogEl = columnsDialog && (
    <BoardColumnsDialog
      projectId={project.id}
      columns={projectColumns}
      taskCounts={columnTaskCounts}
      onSaved={p => { setBoardColumns(p.boardColumns); setColumnsDialog(false); }}
      onClose={() => setColumnsDialog(false)}
    />
  );
  const handleSelectTask = (task: Task, autoEdit?: boolean) => {
    setSelectedTaskId(task.id);
    setAutoEditTaskId(autoEdit ? task.id : null);
    // Открытый файл и граф уступают место карточке задачи
    setOpenFile(null);
    setFileOpenedAt(0);
    setGraphOpen(false);
    if (isMobile) {
      setMobileView('chat');
      navPush({ screen: 'project', project, view: 'chat', file: null, task: task.id });
    } else {
      navPush({ screen: 'project', project, view: mobileView, file: null, task: task.id });
    }
  };

  // «Открыть задачу» из карточки доклада в ленте: тот же выбор задачи, что из панели,
  // но карточка встаёт СПРАВА от чата — результат смотрят, не теряя разговор из виду
  // (критерий 4 docs/features/task-completion-report.md).
  const handleOpenTaskAside = (task: Task) => {
    setAsideTaskId(task.id);
    handleSelectTask(task);
  };

  // «Открыть задачу» из записи истории решений: панель знает только id, карточка
  // задачи хочет объект целиком — ищем в уже загруженном списке задач проекта
  const handleOpenDossierTask = (taskId: string) => {
    const t = allTasks.find(x => x.id === taskId);
    if (t) handleSelectTask(t);
  };

  const ProjectBoardArea = (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {isMobile && (
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: `1px solid ${C.border}`, background: C.bgPanel }}>
          <IconButton size="md" variant="soft" onClick={() => { handleProjectBoard(false); if (isMobile) setMobileView('sidebar'); }} title="К списку задач">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
          </IconButton>
          <span style={{ fontFamily: FONT.sans, fontWeight: 700, fontSize: 15, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Доска · {project.name}
          </span>
        </div>
      )}
      <div style={{ flex: 1, overflowY: 'auto', boxSizing: 'border-box', padding: isMobile ? '12px 14px 20px' : '16px 22px 20px' }}>
        <TaskBoard
          tasks={projectTasks}
          columns={projectColumns}
          projectsById={projectBoardById}
          onOpenTask={t => handleSelectTask(t)}
          isMobile={isMobile}
          quickAddProjectId={project.id}
          scope="project"
          inlineToolbar={isMobile}
          onEditColumns={openColumnsEditor}
        />
      </div>
    </div>
  );

  // Переход из карточки задачи в связанный диалог — объявлен ниже, после handleSelectSession

  // Гейт табов по матрице (ADR-016 §3.4). Файлы, изменения, навыки и инструменты НЕ
  // прячем: у локального проекта с офлайн-устройством вкладка остаётся и открывает ту же
  // плашку с причиной, что панель на десктопе (панели гейтят себя сами, с другого
  // устройства — ретранслятор). Пропавшая молча вкладка выглядит поломкой. Прячем только
  // то, чего у проекта нет в принципе. Панели/табы НЕ спрашивают project.deviceId руками
  const tasksAvail = useProjectFeature(project, ProjectFeature.Tasks);
  const knowledgeAvail = useProjectFeature(project, ProjectFeature.Knowledge);
  const personasAvail = useProjectFeature(project, ProjectFeature.Personas);

  // Мобильный словарь: каждая вкладка таббара и каждый пункт «⋯» — та же панель
  // реестра, открытая на весь экран вместо карточки в рельсе (на мобиле рельсы
  // панелей нет, и без этого перевода она была бы недоступна вовсе). Это перевод
  // между словарями, а не разрешение: что из переведённого открыто ребёнку, решает
  // ровно тот же childWorkspaceKeys, что и десктопная allowedKeys выше — второй
  // копии детской поверхности здесь нет.
  const TAB_PANEL_KEY: Record<LeftTab, PanelKey> = {
    sessions: 'chats', files: 'files', changes: 'changes', tasks: 'tasks',
    knowledge: 'knowledge', personas: 'team', skills: 'skills',
    // «Инструменты» — объединяющая вкладка Терминала и Сервисов (на десктопе это
    // две панели): пересечение по первому ключу группы, в детском снимке нет ни одного
    tools: 'terminal', plugins: 'pluginPanels',
  };
  // Тот же источник признака, что у allowedKeys: пересечение порядка вкладок с
  // детским снимком. Взрослый экран — без изменения: childSurface у него null.
  const childTabKeys = childSurface
    ? new Set(childWorkspaceKeys(LEFT_TABS.map(t => TAB_PANEL_KEY[t]), childSurface))
    : null;

  const allTabOptions: { value: LeftTab; label: string; icon?: ReactNode }[] = [
    { value: 'sessions', label: 'Чаты', icon: LEFT_TAB_ICONS.sessions },
    { value: 'files', label: 'Файлы', icon: LEFT_TAB_ICONS.files },
    { value: 'changes', label: 'Изменения', icon: LEFT_TAB_ICONS.changes },
    ...(tasksAvail ? [{ value: 'tasks' as const, label: 'Задачи', icon: LEFT_TAB_ICONS.tasks }] : []),
    ...(knowledgeAvail ? [{ value: 'knowledge' as const, label: 'Знания', icon: LEFT_TAB_ICONS.knowledge }] : []),
    ...(personasAvail ? [{ value: 'personas' as const, label: 'Команда', icon: LEFT_TAB_ICONS.personas }] : []),
    // На десктопе навыки живут панелью в рельсе; на мобиле рельсы панелей проекта нет,
    // поэтому им нужна своя вкладка — иначе доступ к ним с телефона пропадает совсем
    { value: 'skills', label: 'Навыки', icon: LEFT_TAB_ICONS.skills },
    // На мобиле рельсы панелей проекта нет, и ящик рельсы не работает — поэтому
    // Терминал/Сервисы доступны только через эту вкладку (на десктопе они панелями)
    { value: 'tools', label: 'Инструменты', icon: LEFT_TAB_ICONS.tools },
    // Панели плагинов: на мобиле рельсы нет, вкладка — единственный путь (как skills/tools)
    ...(hasPlugins ? [{ value: 'plugins' as const, label: 'Плагины', icon: LEFT_TAB_ICONS.plugins }] : []),
  ];
  // Ребёнку остаётся только то, что проходит тот же childWorkspaceKeys, что и
  // десктопная рельса: взрослая вкладка не монтируется вовсе, а не плашкой
  // «недоступно» по клику. Отфильтрованный список — и источник отката ниже
  // (restore leftTab из ws:<id> может быть взрослым — он уйдёт на «Чаты»).
  const leftTabOptions = childTabKeys
    ? allTabOptions.filter(o => childTabKeys.has(TAB_PANEL_KEY[o.value]))
    : allTabOptions;

  // Если текущий таб внезапно пропал (capabilities обновились) — откатываемся на «Чаты»,
  // чтобы не застрять в пустой вкладке
  useEffect(() => {
    if (leftTab !== 'sessions' && !leftTabOptions.some(o => o.value === leftTab)) {
      setLeftTab('sessions');
    }
  }, [leftTab, leftTabOptions]);

  // Мобильный таббар проекта: показываем столько вкладок, сколько влезает по ширине
  // шапки, остальное + «Использование» — в «⋯» (как «⋯ Разделы» в HubHeader). Количество
  // определяем динамически: скрытый эталон compact-пилюль (projectTabsProbeRef) мерим
  // относительно шапки (projectTabsHeaderRef), резервируя место под кнопку проекта и «⋯».
  const projectTabsHeaderRef = useRef<HTMLDivElement>(null);
  const projectTabsProbeRef = useRef<HTMLDivElement>(null);
  const projectTabsMoreRef = useRef<HTMLDivElement>(null);
  const [projectVisibleCount, setProjectVisibleCount] = useState(leftTabOptions.length);
  // Детские слоты шапки: плашка времени и кнопка меню — тоже потребители бюджета
  // пилюль (L3 аудита 21.11, дефект 36e0160d): прежний расчёт их не резервировал,
  // PillSwitch не сжимается (flexShrink:0), и при переполнении ряда правые элементы
  // шапки выдавливало за край. Место под них резервируем тем же способом, что и под
  // «Ещё», — реальной шириной обёрток (mobileTabsFit.ts).
  const projectChildBadgeRef = useRef<HTMLSpanElement>(null);
  const projectChildMenuRef = useRef<HTMLDivElement>(null);
  // Плашка времени живёт не всегда: появление/исчезновение меняет состав шапки при
  // той же её ширине — ResizeObserver за шапкой этого не видит, пересчёт перезапускается
  // признаком присутствия детских слотов.
  const hasChildHeaderSlots = isChildScreen && !!childEff && !childTimeUp && !childRulesGate;
  useLayoutEffect(() => {
    if (!isMobile) return;
    const header = projectTabsHeaderRef.current;
    const probe = projectTabsProbeRef.current;
    if (!header || !probe) return;
    const compute = () => {
      const pills = Array.from(probe.children) as HTMLElement[];
      if (!pills.length) return;
      const cs = getComputedStyle(header);
      const avail = header.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const moreW = projectTabsMoreRef.current?.offsetWidth ?? 40;
      // Детские слоты — тоже потребители бюджета: их место резервируем реальной
      // шириной обёрток, как у «Ещё» (L3, дефект 36e0160d)
      const badgeW = projectChildBadgeRef.current?.offsetWidth ?? 0;
      const menuW = projectChildMenuRef.current?.offsetWidth ?? 0;
      // Каждый детский слот стоит после пилюль — перед ним зазор шапки (gap 10)
      const childReserve = (badgeW ? badgeW + 10 : 0) + (menuW ? menuW + 10 : 0);
      setProjectVisibleCount(computeTabsFit({ avail, pillWidths: pills.map(p => p.offsetWidth), moreW, childReserve }));
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(header);
    // Ширина плашки времени меняется со временем («около 35 мин» → «5 минут»),
    // ширина шапки при этом не меняется — за шапкой такой пересчёт не придёт
    if (projectChildBadgeRef.current) ro.observe(projectChildBadgeRef.current);
    if (projectChildMenuRef.current) ro.observe(projectChildMenuRef.current);
    return () => ro.disconnect();
  }, [isMobile, leftTabOptions.length, leftTab, hasChildHeaderSlots]);

  // Видимые вкладки — первые projectVisibleCount; активную спрятанную подставляем
  // последней, чтобы подсветка была верной. Остальные + «Модели и расход» — в «⋯».
  const activeLeftIdx = leftTabOptions.findIndex(o => o.value === leftTab);
  const mobileLeftTabOptions = activeLeftIdx >= projectVisibleCount
    ? [...leftTabOptions.slice(0, Math.max(0, projectVisibleCount - 1)), leftTabOptions[activeLeftIdx]]
    : leftTabOptions.slice(0, projectVisibleCount);
  const mobileVisibleValues = new Set(mobileLeftTabOptions.map(o => o.value));
  const overflowTabItems: OverflowItem[] = leftTabOptions
    .filter(o => !mobileVisibleValues.has(o.value))
    .map(o => ({ key: o.value, icon: o.icon, label: o.label, onClick: () => handleTabSwitch(o.value) }));
  // Порядок как у групп рельсы (RAIL_GROUPS): содержимое проекта с «Графом» →
  // инструменты запуска, первой в которых идёт «Архитектура». Поэтому граф встаёт
  // перед «Инструментами», а архитектура — первой в их группе, не в хвост списка
  const toolsIdx = overflowTabItems.findIndex(i => i.key === 'tools');
  const splitAt = toolsIdx === -1 ? overflowTabItems.length : toolsIdx;
  // Пункты без своей панели в реестре («Участники», «Настройки проекта», «Модели и
  // расход») и панели вне снимка («Граф», «Архитектура») — взрослый уход: ребёнку ни
  // того, ни другого (время и выход — его «Меню»), и ни 403 на экране, ни падения
  // ErrorBoundary. localModel остаётся своим гейтом (admin + configured).
  const projectOverflowItems: OverflowItem[] = [
    ...overflowTabItems.slice(0, splitAt),
    ...(!childTabKeys ? [{
      key: 'graph', label: 'Граф',
      icon: <Network size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />,
      onClick: () => ensureGraphOpen(),
    }] : []),
    // «Архитектура» — взрослый уход, как «Граф»: у ребёнка её нет ни в рельсе, ни в
    // шторке. Без гейта ребёнок на 360 открывал документ и получал 403 child_mode
    // (в вертикали Architecture нет [ChildAllowed]) — разрыв с десктопом, где
    // ребёнку «Архитектуру» не дают.
    ...(!childTabKeys && archEnabled ? [{
      key: 'arch', label: 'Архитектура',
      icon: <DraftingCompass size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />,
      onClick: () => ensureArchOpen(),
    }] : []),
    // «Локальные модели» — панель подсистемы: пункт есть, только когда гейт (флаг +
    // admin + configured) открыт; клик открывает её шторкой, а не вкладкой.
    // Справа — короткий статус и точка по макету §4 (тот же тон, что у точки рельса).
    // Свой ReactNode, а не OverflowItem.dot: её точка всегда accent, а accent на
    // рельсе занят «что-то идёт прямо сейчас» (макет §4). В норме — ни текста, ни точки.
    ...(localModelVisible && localModelAction ? [{
      key: 'localModel', label: localModelAction.title,
      icon: localModelAction.icon,
      value: localModelMenu ? (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: C.textMuted }}>
          {localModelMenu.text}
          <span style={{
            width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
            background: localModelMenu.tone === 'warning' ? C.warning : C.textMuted,
          }} />
        </span>
      ) : undefined,
      onClick: () => setLocalModelOpen(true),
    }] : []),
    // «Гигиена диска» (S5) — панель подсистемы: пункт только админу (гейт —
    // isAvailable манифеста), клик открывает окно во весь экран. Справа — короткий
    // статус и точка того же тона, что у точки рельса (макет §4, колонка
    // «меню «⋯»»). В норме — ни текста, ни точки.
    ...(hygieneVisible && hygieneAction ? [{
      key: 'hygiene', label: 'Гигиена диска',
      icon: hygieneAction.icon,
      value: hygieneMenu ? (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: C.textMuted }}>
          {hygieneMenu.text}
          <span style={{
            width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
            background: hygieneMenu.tone === 'danger' ? C.danger : C.warning,
          }} />
        </span>
      ) : undefined,
      onClick: () => setHygieneOpen(true),
    }] : []),
    ...overflowTabItems.slice(splitAt),
    ...(!childTabKeys ? [
      // Шестерёнка из крошки HubHeader на телефоне не рисуется (шапки там нет) — вход в
      // настройки проекта живёт здесь, тем же колбэком, что и на десктопе.
      // Пункт «Участники» с мобилы убран: секции участников в экране настроек нет, и вход
      // вёл в тупик (M1) — вернём вместе с секциями отдельной волной.
      {
        key: 'project-settings', label: 'Настройки проекта',
        icon: <Settings size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />,
        onClick: openProjectSettings,
      },
      {
        key: 'models-spend', label: 'Модели и расход',
        icon: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></svg>,
        onClick: () => setShowModelsSpend(true),
      },
    ] : []),
  ];

  // «Поговорить» из проектной вкладки «Команда»: сессия персоны создаётся в этом
  // проекте — открываем её на месте (переключаемся на «Чаты» и выбираем).
  // Обработчик объявлен ниже, после handleSelectSession.

  // Диплинк файла: App положил «projectId|путь» в sessionStorage.
  // Значение чужого проекта не трогаем — его заберёт WorkspacePage нужного проекта.
  useEffect(() => {
    const raw = sessionStorage.getItem('cc_pending_file');
    if (!raw) return;
    const sep = raw.indexOf('|');
    const [pid, path] = sep === -1 ? [project.id, raw] : [raw.slice(0, sep), raw.slice(sep + 1)];
    if (pid !== project.id) return;
    sessionStorage.removeItem('cc_pending_file');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- одноразовое потребление диплинка из sessionStorage
    setOpenFile(path);
    setFileOpenedAt(bumpOpenSeq());
    setFileFullscreen(loadFileFullscreenPref());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Переход из календаря / диплинк задачи: App положил «projectId|taskId» в sessionStorage.
  // Забираем при монтировании и по событию cc-pending-task (клик по тосту уведомления,
  // когда проект уже открыт — ремонта страницы не происходит).
  useEffect(() => {
    const consumePendingTask = () => {
      const raw = sessionStorage.getItem('cc_pending_task');
      if (!raw) return;
      const sep = raw.indexOf('|');
      const [pid, pending] = sep === -1 ? [project.id, raw] : [raw.slice(0, sep), raw.slice(sep + 1)];
      if (pid !== project.id) return;
      sessionStorage.removeItem('cc_pending_task');
      // Флаг «сразу в редактирование» (свежесозданная из календаря)
      const edit = sessionStorage.getItem('cc_pending_task_edit') === '1';
      sessionStorage.removeItem('cc_pending_task_edit');
      setLeftTab('tasks');
      setSelectedTaskId(pending);
      if (edit) setAutoEditTaskId(pending);
      // Открытый файл уступает место карточке задачи
      setOpenFile(null);
      setFileOpenedAt(0);
      // Пишем запись истории с задачей — hash-URL сохраняет /task/… и после перезагрузки
      if (window.matchMedia(MOBILE_QUERY).matches) {
        setMobileView('chat');
        navPush({ screen: 'project', project, view: 'chat', file: null, task: pending });
      } else {
        navPush({ screen: 'project', project, view: 'sidebar', file: null, task: pending });
      }
    };
    consumePendingTask();
    window.addEventListener('cc-pending-task', consumePendingTask);
    return () => window.removeEventListener('cc-pending-task', consumePendingTask);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Диплинк на персону вкладки «Команда»: App положил «projectId|personaId» в sessionStorage
  // (бэйдж автоматизации в чате проектной персоны — см. lib/chatOrigin.ts).
  useEffect(() => {
    const consumePendingPersona = () => {
      const raw = sessionStorage.getItem('cc_pending_persona');
      if (!raw) return;
      const sep = raw.indexOf('|');
      const [pid, pending] = sep === -1 ? [project.id, raw] : [raw.slice(0, sep), raw.slice(sep + 1)];
      if (pid !== project.id) return;
      sessionStorage.removeItem('cc_pending_persona');
      const view = sessionStorage.getItem('cc_pending_persona_view');
      sessionStorage.removeItem('cc_pending_persona_view');
      setLeftTab('personas');
      setSelectedPersonaId(pending);
      setPersonaCreating(false);
      setPendingPersonaView(view === 'automation' ? 'automation' : null);
      setOpenFile(null);
      setFileOpenedAt(0);
      if (window.matchMedia(MOBILE_QUERY).matches) {
        setMobileView('chat');
        navPush({ screen: 'project', project, view: 'chat', file: null, task: null, persona: pending });
      } else {
        navPush({ screen: 'project', project, view: 'sidebar', file: null, task: null, persona: pending });
      }
    };
    consumePendingPersona();
    window.addEventListener('cc-pending-persona', consumePendingPersona);
    return () => window.removeEventListener('cc-pending-persona', consumePendingPersona);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Диплинк на командный центр проекта (фича default-personas-onboarding, п.5.3):
  // «Назначить руководителя» в настройках проекта кладёт id проекта в sessionStorage —
  // тот же приём, что и pending-персона выше. teamCenterOpen — флаг центрального
  // оверлея в новом режиме панелей; leftTab='personas' без выбранной персоны даёт тот
  // же экран в одноколоночном режиме (mobile/tablet).
  useEffect(() => {
    const consumePendingTeam = () => {
      const pid = sessionStorage.getItem('cc_pending_team_center');
      if (pid !== project.id) return;
      sessionStorage.removeItem('cc_pending_team_center');
      setSelectedPersonaId(null);
      setPersonaCreating(false);
      setLeftTab('personas');
      setTeamCenterOpen(true);
      if (isMobile) setMobileView('chat');
    };
    consumePendingTeam();
    window.addEventListener('cc-pending-team-center', consumePendingTeam);
    return () => window.removeEventListener('cc-pending-team-center', consumePendingTeam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Диплинк проектного чата (#/project/{id}/chat/{chatId}) из уведомления проактивности.
  // Эффект-подписка объявлена ниже, после handleSelectSession.
  // Сайдбар, его ширина и сплиттеры жили здесь, пока десктоп рисовался этим
  // компонентом. Теперь десктоп и планшет — DesktopWorkspace с рельсами панелей
  // (ширина и сворачивание в состоянии зон), а мобильная ветка сайдбара не имеет.

  // Документ «Граф»: крестик → центр к чату
  const handleGraphClose = useCallback(() => {
    setGraphOpen(false);
    if (isMobile) setMobileView('sidebar');
  }, [isMobile]);

  // Открыть документ «Граф» в центре (из панели «Граф»: смена режима при закрытом
  // документе открывает его снова). Как и при открытии файла/задачи — закрываем
  // остальные документы центра, граф остаётся единственным поверх чата.
  const ensureGraphOpen = useCallback(() => {
    setGraphOpen(true);
    setOpenFile(null);
    setFileOpenedAt(0);
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setOpenCommitSha(null);
    setOpenCommitFile(null);
    setSelectedTaskId(null);
    setActivePreviewId(null);
    if (isMobile) setMobileView('chat');
  }, [isMobile, setActivePreviewId, setGraphOpen]);

  // Документ «Архитектура» — то же место и те же правила, что у «Графа»
  const ensureArchOpen = useCallback(() => {
    ensureGraphOpen();
    setCenterDoc('arch');
  }, [ensureGraphOpen]);

  // «Построить граф» (empty-state документа и панели): явный POST-build на бэке,
  // стор сам переходит в 'building' и дожидается готовности polling'ом.
  const handleGraphBuild = useCallback(() => {
    void buildCodeGraph(project.id);
  }, [project.id]);

  // replaceNav — перезаписать текущую запись истории вместо новой: её уже положил переход
  // в проект с chatId (openProject из диплинка), вторая запись сломала бы «назад»
  // keepFeaturePage — выбор по pending-каналу под открытой страницей фичи (запасный переход
  // «чип ← к фиче»): гасит ТОЛЬКО закрытие страницы; мобильный показ чата и запись истории
  // (с feature из снимка) выполняются как при явном выборе
  const handleSelectSession = (session: Session, firstMessage?: string, autoSelect?: boolean, replaceNav?: boolean, keepFeaturePage?: boolean) => {
    // QA-D2: пока чат из адреса не разрешён, автовыбор списка молчит: иначе его первый
    // (обычно и есть сохранённый «последний») открылся бы раньше адреса, и его запросы
    // (joinSession, история) ушли бы не туда. Сам чат из адреса выбирается pending-эффектом
    // с autoSelect=false — его этот перехват не касается.
    if (autoSelect && pendingDeepLinkRef.current) return;
    // Явный выбор пользователя кончает держание адреса: с этого момента центр там, где
    // позвал человек, и автовыбор после ухода из этого чата (архивация/удаление) должен
    // работать обычно.
    if (!autoSelect) pendingDeepLinkRef.current = null;
    // Стартовый автовыбор первого чата (activeSession ещё null: холодный вход/диплинк)
    // страницу НЕ закрывает: она только что открыта по диплинку (M1, регрессия c3ae97728 —
    // вызов closeFeaturePage вынесли из-под if (!autoSelect) ради MAJOR-3, и стартовый
    // автовыбор SessionList её закрывал). Автовыбор ПОСЛЕ ухода из чата (архивация/
    // удаление активного, activeSession ≠ null) — закрывает (MAJOR-3).
    const coldAutoSelect = (!!autoSelect && activeSession == null) || !!keepFeaturePage;
    setActiveSession(session);
    setPendingMessage(firstMessage);
    // Открытый чат — прочитанный. Отмечаем и при autoSelect (восстановление чата
    // после перезагрузки): он тоже показан на экране. Без этого в проектных
    // списках метка непрочитанности не гасла никогда — markChatRead звался
    // только в глобальном ChatsPage
    markChatRead(session.id);
    // Явный выбор чата закрывает страницу фичи (автоскрытие, дефект 20.10): чат —
    // базовый режим, otherCenterOpen его не покрывает, поэтому единая точка closeFeaturePage.
    // Вне if (!autoSelect) (MAJOR-3): leaveActiveChat (архивация активного чата) зовёт
    // с autoSelect=true, и без этого страница осталась бы поверх нового соседнего чата.
    // Исключение — холодный старт (coldAutoSelect): диплинк открыл страницу, и первый
    // чат выбирается под ней, а не вместо неё.
    if (!coldAutoSelect) {
      closeFeaturePage();
      // Обычный выбор чата гасит указатель возврата («← назад», «← к фиче»), если он ведёт
      // в ДРУГОЙ чат: иначе протухший чип всплывёт позже. Возврат, записанный для
      // ВЫБИРАЕМОГО чата (переход из плашки/шторки фичи пишет его прямо перед выбором),
      // не трогаем — чип «← к фиче» живёт именно им.
      const back = getBackNav();
      if (back && !(back.to.kind === 'chat' && back.to.id === session.id)) clearBackNav();
    }
    if (!autoSelect) {
      // Файл, открытый В СПЛИТЕ, смену чата переживает: там чат и файл стоят рядом
      // двумя островами и друг другу не мешают — закрывать нечего. Так же ведёт себя
      // сосед по месту в центре, ридер (его этот обработчик не трогает вовсе).
      // Полноэкранный файл — наоборот, чат собой закрывает, и выбор чата его убирает;
      // на мобиле и планшете сплита нет вовсе (см. DesktopWorkspace), значит и там
      // файл уходит.
      const keepSplitFile = !isMobile && !isTablet && !!openFile && !fileFullscreen;
      // явный выбор — закрываем файл (кроме сплита), просмотр коммита, открытую задачу
      // и граф, показываем чат во весь экран
      if (!keepSplitFile) {
        setOpenFile(null);
        setFileOpenedAt(0);
        setOpenFileDiffMode(false);
      }
      setOpenCommitSha(null);
      setOpenCommitFile(null);
      setSelectedTaskId(null);
      setGraphOpen(false);
      // Пишем запись истории с chatId — для URL #/project/{id}/chat/{chatId}
      // и кнопки «назад/вперёд» браузера. Оставленный в сплите файл несём в том же
      // снимке: popstate восстанавливает file и chatId независимо, иначе «назад»
      // вернул бы чат без файла, который с экрана не уходил.
      const file = keepSplitFile ? openFile : null;
      const nav = replaceNav ? navReplace : navPush;
      // Под сохранённой страницей фичи запись несёт feature: без него адрес потерял бы страницу
      const feature = keepFeaturePage ? getNav()?.feature ?? null : null;
      if (isMobile) {
        setMobileView('chat');
        nav({ screen: 'project', project, view: 'chat', file, chatId: session.id, feature });
      } else {
        nav({ screen: 'project', project, view: 'sidebar', file, chatId: session.id, feature });
      }
    }
  };

  // Открытый чат ушёл (архив, удаление) — центр и запись истории переводим на соседа,
  // null — в пустое состояние. Открытая шторка чатов лежит в истории своей записью
  // поверх записи этого чата: navReplace затёр бы её флаг, и запись ушедшего чата
  // осталась бы под соседом. Сперва снимаем запись шторки, перезаписываем — ту, что
  // под ней. Соседа выбираем тоже после: popstate снятия видит в снимке ушедший чат,
  // и при уже выбранном соседе кинулся бы его восстанавливать (а удалённого нет —
  // увёл бы на список проекта)
  const leaveActiveChat = (neighbor: Session | null) => {
    afterChatSwitcherClosed(() => {
      if (neighbor) {
        handleSelectSession(neighbor, undefined, true);
        navReplace({ screen: 'project', project, view: isMobile ? 'chat' : 'sidebar', file: null, task: null, chatId: neighbor.id });
      } else {
        handleClearSession();
        if (isMobile) setMobileView('sidebar');
        navReplace({ screen: 'project', project, view: 'sidebar', file: null, task: null });
      }
    });
  };

  // ЕДИНСТВЕННАЯ точка реакции на обновление сессии: обновляем activeSession и —
  // если только что ушёл в архив АКТИВНЫЙ чат — уводим центр на соседа и
  // показываем тост с «Отменить». Сюда стекаются оба пути архивации:
  //   • ChatHeaderBar.handleArchive → ChatPanel.onSessionUpdated → handleSessionUpdated
  //   • ChatCard.handleArchive (в SessionList) → SessionList.handleSessionUpdated
  //     → прокидывает сюда через onSessionUpdated, если id совпал с активной
  // Гейт по `!isArchivedChat(prev)`: повторный апдейт уже-архивного чата
  // (realtime `chat_archived` от другой вкладки) реакцию не запускает —
  // уводить центр и тостить второй раз бессмысленно. Соседа ищем через
  // api.sessions.list: своего списка у воркспейса нет (чаты держит SessionList),
  // локальный запрос дешёвый и не требует поднимать новое состояние наверх.
  const handleSessionUpdated = (updated: Session) => {
    setActiveSession(prev => (prev?.id === updated.id ? updated : prev));
    if (updated.id !== activeSession?.id) return;
    // Ребёнку реакция та же, что взрослому (X-W4-30, п.3): сосед ищется списком чатов,
    // а GET sessions своего предмета — [ChildAllowed] (e7021183e). Местной архивации у
    // ребёнка нет (шапка — ChildLessonHeader вместо ChatHeaderBar, ChatPanel.tsx:2754-2760),
    // и слушателя chat_archived на детском экране тоже нет (SessionList вне детского
    // набора панелей) — сюда архив приводит onSessionUpdated ChatPanel'а, если ответ
    // сервера принёс уже архивированный чат. Сам апдейт активной сессии — выше.
    if (!isArchivedChat(updated)) return;
    const prev = activeSession;
    if (prev && !isArchivedChat(prev)) {
      // Реакция асинхронная: сосед берётся из полного списка сессий проекта,
      // без него найти первого неархивного чата воркспейс не может (свой стейт
      // чатов не ведёт). 409 от бэка — в тост как есть; сам факт сетевой
      // ошибки пользователю важнее, чем наша обёртка.
      void listProjectSessions(project.id).then(list => {
        // Сосед — «предыдущий» по порядку списка и только ВИДИМЫЙ под фильтрами проекта:
        // скрытый фильтром чат (напр., выполненная задача под чипом «Готово») на экране
        // отсутствует, и центр открыл бы ещё одного призрака. Фильтры живут в SessionList
        // (scope project.id) — читаем ту же персистентную копию.
        const neighbor = chatNeighborForArchive(list, updated.id, matchChatFilter(loadChatFilters(project.id)));
        leaveActiveChat(neighbor ?? null);
        showArchivedToast(updated, handleSessionUpdated);
      }).catch(() => { /* офлайн — без соседа, без тоста; карточка в SessionList подтянется */ });
    }
  };

  // Дефолт-персона проекта (руководитель): рабочее пространство она не гейтует
  // (знакомство — приглашение из «Персон»/настроек проекта, волна 5), но актуальное
  // значение нужно колбэкам создания чата. Свежий дефолт проверяем с сервера:
  // project из localStorage может не знать о поле defaultPersonaId.
  const [projectDefaultId, setProjectDefaultId] = useState<string | null | undefined>(project.defaultPersonaId);
  // Актуальное значение для колбэков создания чата: у них deps осознанно сужены,
  // и без ref они держат дефолт на момент монтирования
  const projectDefaultIdRef = useRef(projectDefaultId);
  useLayoutEffect(() => { projectDefaultIdRef.current = projectDefaultId; }, [projectDefaultId]);
  useEffect(() => {
    if (project.defaultPersonaId !== undefined) setProjectDefaultId(project.defaultPersonaId);
  }, [project.defaultPersonaId]);
  useEffect(() => {
    // Ребёнку опрос не нужен: он существует только для взрослого онбординга —
    // дефолт-персона (ProjectIntroCard, создание чата) и плашка «доступ отозван»;
    // ни того, ни другого ребёнку не показывают.
    if (isChildScreen) return;
    let cancelled = false;
    api.projects.list()
      .then(list => {
        if (cancelled) return;
        const fresh = list.find(p => p.id === project.id);
        if (!fresh) { if (isParticipant(project)) setAccessRevoked(true); return; }
        setProjectDefaultId(fresh.defaultPersonaId ?? null);
      })
      .catch(() => { /* офлайн — работаем с тем, что знаем */ });
    return () => { cancelled = true; };
  }, [project.id, isChildScreen]);

  // Диплинк проектного чата (#/project/{id}/chat/{chatId}) из уведомления проактивности.
  // Этот эффект — ЕДИНСТВЕННЫЙ потребитель канала cc-pending-project-chat, а его
  // производитель — и детский тоже: док «Новый урок» (onLessonCreated выше) пишет канал
  // штатным образом. Ребёнку эффект не закрыт: разрешение канала стоит на
  // GET /api/projects/{id}/sessions, а он помечен [ChildAllowed] для своего
  // проекта-предмета (SessionsController.cs, CurrentOwnerIsChild/IsOwnSubjectProject, e7021183e)
  // — и детский WorkspacePage всегда свой предмет (X-W4-30, п.1 вердикта ревью).
  // Х-W4-80 (факт 3(б)): здесь же разрешается и детский холодный диплинк из адреса:
  // начальный читатель канала общий с взрослым (инициализатор выше), проверка «чат есть
  // в списке» — по ответу своего предмета, отказ — детским текстом ниже.
  useEffect(() => {
    // Список чатов грузится асинхронно: ответ на устаревшее событие или пришедший после
    // размонтирования (переход в другой проект) не должен ни открывать чат, ни писать историю
    const guard = createLatestGuard();
    // Диплинк, чей список чатов ещё летит, — его возвращаем на размонтировании (ниже)
    let inFlight: string | null = null;
    const consumePendingProjectChat = async () => {
      const raw = sessionStorage.getItem('cc_pending_project_chat');
      if (!raw) return;
      const { pid, chatId, view, keepFeature } = parsePendingChat(raw, project.id);
      if (pid !== project.id) return;
      sessionStorage.removeItem('cc_pending_project_chat');
      const gen = guard.next();
      inFlight = raw;
      try {
        const sessions = await listProjectSessions(project.id);
        if (!guard.isCurrent(gen)) return;
        inFlight = null;
        const s = sessions.find(x => x.id === chatId);
        if (!s) {
          // QA-D2: чата из адреса нет (удалён, нет доступа) — внятный отказ вместо молчания:
          // другой чат не открываем, запись истории его не обещает
          pendingDeepLinkRef.current = null;
          // QA-D2b: если центр держал ровно этот чат (адрес назвал сохранённый — его вернул
          // инициализатор на строке «тот же чат, что сохранён») — сбрасываем: удалённый чат
          // не должен висеть в центре рядом с отказом. Другой открытый чат не трогаем:
          // отказ про названный чат, а не про него.
          setActiveSession(cur => (cur && cur.id === chatId ? null : cur));
          // Х-W4-80: ребёнку — детский текст отказа (тон ADR-041: без слова «ошибка», с тем
          // действием, что есть на экране); взрослый отказ — без изменений.
          if (isChildScreen) showToast('Урок недоступен', 'Этого урока не нашлось. Выбери другой из списка или начни новый.');
          else showToast('Чат недоступен', 'Чат из ссылки не найден — возможно, он удалён или доступ к нему отозван');
          setMobileView('sidebar');
          navReplace({ screen: 'project', project, view: 'sidebar', file: null, task: null });
        } else {
          setLeftTab('sessions');
          // Переход из чужого проекта уже положил запись с этим chatId (openProject) —
          // перезаписываем её. Диплинк внутри того же проекта пишет новую, «назад» вернёт в прежний чат
          const replace = getNav()?.chatId === s.id;
          // Запасный переход «← к фиче»: страница пришла из снимка, чат выбирается под ней —
          // coldAutoSelect, иначе closeFeaturePage закрыл бы страницу сразу за выбором
          // (регрессия c84677f3c). Намерение несёт сам канал (метка keepFeature), а не запись
          // истории: та хранит feature при любом выборе чата из открытой фичи, и «ждёт ответа»,
          // уведомление или инцидент оставляли бы страницу поверх чата. Без метки страница закрывается.
          const keepFeaturePage = keepFeature;
          handleSelectSession(s, undefined, false, replace, keepFeaturePage);
          // Адрес разрешён — НО перехват остаётся на названном чате, пока он не стал
          // активным по-настоящему (см. эффект снятия ниже): ответ списка и разрешение
          // канала — продолжения одной сети, и если канал выигрывает, холодный автовыбор
          // списка приходит ПОЗЖЕ и читает ещё старое ref-зеркало активного чата —
          // открыл бы свой первый чат вместо названного (дефект 61a9f94f).
          pendingDeepLinkRef.current = s.id;
          if (view) {
            // «Назад» на снимок (с перемонтажом или внутри проекта): файл и задача — из
            // снимка, а не из сохранённого состояния проекта или замыкания первого рендера.
            // Запись, только что записанную выбором чата, перезаписываем — новой не кладём.
            // Снимок «чат + файл» бывает только из сплита — полноэкранный файл снимаем всегда
            setOpenFile(view.file);
            if (view.file) setFileOpenedAt(bumpOpenSeq()); else setFileOpenedAt(0);
            setOpenFileDiffMode(false);
            setFileFullscreen(false);
            setSelectedTaskId(view.task);
            // Страницу фичи из снимка запись несёт дальше (метка канала), иначе адрес потерял бы /feature/
            navReplace({ screen: 'project', project, view: isMobile ? 'chat' : 'sidebar', file: view.file, task: view.task, chatId: s.id, feature: keepFeature ? getNav()?.feature ?? null : null });
          }
        }
      } catch {
        // офлайн — остаёмся как есть; перехват автовыбора всё равно снимаем:
        // без ответа списка он не должен остаться вечным
        pendingDeepLinkRef.current = null;
        if (guard.isCurrent(gen)) inFlight = null;
      }
    };
    consumePendingProjectChat();
    window.addEventListener('cc-pending-project-chat', consumePendingProjectChat);
    return () => {
      guard.dispose();
      window.removeEventListener('cc-pending-project-chat', consumePendingProjectChat);
      // Перемонтаж StrictMode снимает эффект посреди запроса — незавершённый диплинк
      // возвращаем, его заберёт повторный прогон тут же. При настоящем уходе из проекта
      // его никто не заберёт — гасим через тик, чтобы не всплыл при следующем входе
      const raw = inFlight;
      if (raw && !sessionStorage.getItem('cc_pending_project_chat')) {
        sessionStorage.setItem('cc_pending_project_chat', raw);
        setTimeout(() => {
          if (sessionStorage.getItem('cc_pending_project_chat') === raw) sessionStorage.removeItem('cc_pending_project_chat');
        }, 0);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleSelectSession немемоизирован: включение переустанавливало бы подписку каждый рендер. Обработчик держит замыкание первого рендера (openFile, isMobile, fileFullscreen — устаревшие), поэтому вид снимка приезжает в pending и дотягивается веткой view
  }, [project.id]);

  // Снятие перехвата разрешённого адреса — ПОСЛЕ того, как названный чат действительно
  // стал активным (снимок состояния дошёл до рендера). Пока он не дошёл, ref-зеркало
  // активного чата у SessionList старое, и его поздний холодный автовыбор (тот, что
  // идёт по ответу списка, когда «активного ещё нет») перебил бы разрешённый диплинк:
  // активным становился самый свежий чат списка (дефект 61a9f94f, QA-фикстуры 0e77ab13).
  // Снимается по совпадению id: свой же чат страница держит и до разрешения адреса.
  useEffect(() => {
    const held = pendingDeepLinkRef.current;
    if (held && activeSession?.id === held) pendingDeepLinkRef.current = null;
  }, [activeSession]);

  // Переход из карточки задачи в связанный диалог
  const handleOpenTaskSession = async (sessionId: string) => {
    // Ребёнку чат задачи не открываем: этот путь не входил в вердикт X-W4-30 (п.3 назвал
    // три), и прежний повод «403» больше не держится — список разрешён своему предмету
    // (e7021183e). Открыть ли его ребёнку — отдельное решение, не здесь.
    if (isChildScreen) return;
    try {
      const sessions = await listProjectSessions(project.id, { maxAgeMs: FRESH_LIST_MS, mustContain: sessionId });
      const s = sessions.find(x => x.id === sessionId);
      if (!s) return;
      if (!isMobile) navPush({ screen: 'project', project, view: 'sidebar', file: null, task: null });
      setLeftTab('sessions');
      handleSelectSession(s);
    } catch { /* офлайн — остаёмся на задаче */ }
  };

  // «Поговорить» из проектной вкладки «Команда»: сессия персоны создаётся в этом
  // проекте — открываем её на месте (переключаемся на «Чаты» и выбираем).
  const handleOpenPersonaChat = (session: Session) => {
    setLeftTab('sessions');
    handleSelectSession(session);
  };

  // П7: тап по персоне на мобильном экране «Команда» — чат с ней создаётся в этом
  // проекте (тот же вызов, что у ProjectPersonaPane) и открывается на месте
  const handleTeamOpenChat = async (persona: Persona) => {
    try {
      const session = await api.personas.createChat(persona.id, { projectId: project.id });
      handleOpenPersonaChat(session);
    } catch (e) {
      showToast('Чат', e instanceof Error ? e.message : 'Не удалось создать чат');
    }
  };

  // Пока чат открыт, приходящие в него сообщения не копят непрочитанность —
  // следим за updatedAt, а не только за смену чата (приём из ChatsPage)
  const activeSessionId = activeSession?.id;
  const activeSessionUpdatedAt = activeSession?.updatedAt;
  useEffect(() => {
    if (activeSessionId) markChatRead(activeSessionId);
  }, [activeSessionId, activeSessionUpdatedAt]);

  // Активный чат — для фильтра «Также меняли»/бейджа changedBy: сам открытый чат
  // не должен появляться в собственном списке «другие чаты» (см. lib/git.ts).
  // Worktree-чат передаём как null: его правки индекс пропускает, и с id активного
  // чата myChangedPaths стал бы пустым Set → тумблер «только файлы чата» виден и
  // прячет ВСЕ строки. Гейт по getGitSessionContext здесь не спасает — контекст
  // выставляет только смонтированный не-embedded ChatPanel, а в центре может быть
  // открыт файл или дифф.
  const activeSessionWorktree = activeSession?.worktreePath ?? null;
  useEffect(() => {
    setActiveSessionForChangedBy(project.id, activeSessionWorktree ? null : activeSessionId ?? null);
  }, [project.id, activeSessionId, activeSessionWorktree]);

  // Открытый чат — кнопкам «в контекст чата» (флаг chat-context): они стоят далеко
  // от владельца сессии (строка дерева файлов, шапка просмотрщика, карточка задачи)
  // и берут его из того же стора, что и состав контекста. Состав грузим сразу:
  // без него кнопка не отличит «уже приложено» от «ещё нет»
  useEffect(() => {
    if (!activeSessionId) { setActiveChatForContext(null); return; }
    setActiveChatForContext({ projectId: project.id, sessionId: activeSessionId });
    void loadChatContext(project.id, activeSessionId);
    return () => setActiveChatForContext(null);
  }, [project.id, activeSessionId]);

  // activeSession.updatedAt при ходе агента НЕ обновляется (status_changed несёт
  // только status, user_message/exited не трогают activeSession вовсе) — поэтому
  // эффект выше не срабатывает на новом ходе, и карточка помечалась непрочитанной,
  // хотя юзер прямо в этом чате. Гасим напрямую: любое событие хода в активном
  // чате → он прочитан. Переподписка при смене чата — нормально
  useEffect(() => {
    if (!activeSessionId) return;
    return onMessage(msg => {
      if (msg.sessionId !== activeSessionId) return;
      if (msg.type === 'user_message' || msg.type === 'exited' || msg.type === 'status_changed') {
        markChatRead(activeSessionId);
      }
    });
  }, [activeSessionId]);

  // Создание чата только по клику (кнопка в центре пустого состояния и «Новый чат»
  // в сайдбаре) — авто-создание при заходе убрано. Открываем созданный чат сразу;
  // SessionList подхватит его в список через activeSession.
  const [creatingSession, setCreatingSession] = useState(false);
  // Реф текущего проекта (H5F, ChoiceRace): поздний ответ создания после переключения
  // на другой проект не должен открывать чат чужого проекта
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;
  const handleCreateSession = useCallback(async () => {
    if (creatingSession) return;
    setCreatingSession(true);
    // Область черновика выбора движка (H5F): владелец/проект. Двойной клик — один запрос
    const scopeKey = harnessScopeKey(project.id);
    try {
      // Чат создаётся от лица дефолт-персоны проекта; ownerId и myRole обязательны: без них
      // участник общего проекта молча получил бы личный чат вне проекта (W3-F2a, W4-FB1).
      // Движок (H5F) — ось отдельно от модели: выбранный черновик, только при включённом
      // флаге 'alternate-harnesses' (иначе ключа в opts нет — форма вызова прежняя)
      const harnessKey = pickHarnessRequestKey(project.id);
      const s = await singleFlightCreate(scopeKey, () =>
        createChatWithContextPersona(
          projectChatContextFor(project, projectDefaultIdRef.current),
          harnessKey ? { harnessKey } : {}));
      // Сверка черновика на ответ: после старта создания в другой области (проект) —
      // чат не открываем. Сбой при этом не теряем: catch ниже покажет текст отказа
      if (!isHarnessScopeCurrent(scopeKey) || projectIdRef.current !== project.id) return;
      handleSelectSession(s);
    } catch (e) {
      // Отказ (в т.ч. «пилот не допущен» от сервера) — тост с текстом; выбор не теряется
      showToast('Чат', e instanceof Error ? e.message : 'Не удалось создать чат');
    } finally {
      setCreatingSession(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, creatingSession]);

  // Делегировать фиксацию изменений чату: в текущем чате или в новом (панель «Изменения»)
  const handleCommitVia = useCallback((where: 'chat' | 'newChat') => {
    const msg = 'Зафиксируй (сделай git commit) текущие изменения в проекте. Сам придумай осмысленное сообщение коммита по сути изменений.';
    void (async () => {
      try {
        if (where === 'chat' && activeSession) { handleSelectSession(activeSession, msg); return; }
        // Чат создаётся от лица дефолт-персоны проекта; ownerId и myRole обязательны — см. handleCreateSession
        const s = await createChatWithContextPersona(
          projectChatContextFor(project, projectDefaultIdRef.current));
        handleSelectSession(s, msg);
      } catch (e) {
        showToast('Чат', e instanceof Error ? e.message : 'Не удалось открыть чат');
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, activeSession]);

  // Список чатов опустел (удалён последний) — сбрасываем активную сессию в пустое состояние
  const handleClearSession = useCallback(() => {
    setActiveSession(null);
    setPendingMessage(undefined);
  }, []);

  // Возобновление прерванного (orphaned) чата живёт внутри ChatPanel: обычный ход
  // «Продолжи» в ту же сессию (--resume на бэкенде). Прежний путь «создать новый чат
  // с resumeSessionId + удалить старый» терял имя, связь с задачей-родителем и стирал
  // history.json общего ClaudeSessionId — чат выглядел только что созданным.

  // Запоминаем состояние окна (активный чат/файл, панели) для проекта
  useEffect(() => {
    saveWorkspaceState(project.id, { activeSession, openFile, leftTab });
  }, [project.id, activeSession, openFile, leftTab]);

  // Чат-призрак: localStorage хранит id чата, который удалён на сервере (например,
  // авто-чистка временных чатов). Без проверки UI показывает пустой заголовок/ленту,
  // а JoinSession падает с «Доступ запрещён». Валидируем восстановленный activeSession
  // один раз на маунт проекта; если id нет в списке — сбрасываем в null, saveWorkspaceState
  // сверху сам зачистит запись в localStorage.
  //
  // Не валидируем активную сессию из sessionStorage (cc_pending_session) — она пришла
  // из только что выбранного/созданного чата, гонок там нет: сравнение restored.id ===
  // activeSession?.id различает источники.
  //
  // ВАЖНО — гонка: сбрасываем ТОЛЬКО после успешно полученного списка. Если сбрасывать
  // по факту «списка ещё нет» или по любой ошибке загрузки, офлайн и медленная сеть
  // начнут молча терять открытый чат — это хуже исходного бага. Поэтому catch здесь
  // молчит, а reset идёт только в .then по факту «id нет в ответе».
  useEffect(() => {
    // Ребёнку валидация есть: список чатов своего предмета — [ChildAllowed] (e7021183e),
    // а «призрак» возможен и у детского чата — его может удалить или архивировать куратор
    // с другого устройства (X-W4-30, п.3 вердикта ревью).
    const stored = loadWorkspaceState(project.id);
    const restored = stored?.activeSession;
    if (!restored || restored.id !== activeSession?.id) return;
    let cancelled = false;
    listProjectSessions(project.id, { maxAgeMs: FRESH_LIST_MS, mustContain: restored.id }).then(sessions => {
      if (cancelled) return;
      // Пока запрос летал, пользователь мог переключиться на другой чат —
      // тогда трогать активную сессию нельзя.
      if (activeSessionRef.current?.id !== restored.id) return;
      if (!sessions.some(s => s.id === restored.id)) {
        setActiveSession(null);
      }
    }).catch(() => { /* офлайн / ошибка сети — оставляем как есть */ });
    return () => { cancelled = true; };
    // Намеренно один раз на маунт проекта: это валидация localStorage, не реакция на
    // каждую смену activeSession. Перезапускать на каждый клик по чату бессмысленно —
    // пользовательский выбор идёт через handleSelectSession с уже валидным объектом.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Членство в project-группе на всё время открытия проекта (для статусов и watcher'а файлов).
  // Владелец — WorkspacePage (не SessionList, который размонтируется при переходе на «Файлы»).
  useEffect(() => {
    joinProject(project.id).catch(() => {});
    // onReconnected возвращает cleanup — иначе при смене проекта старый callback остаётся
    // навсегда и продолжает трогать уже закрытый проект при каждом реконнекте
    const unsub = onReconnected(async () => {
      // Повторного входа в группу здесь нет: signalr.ts держит её счётчиком и сам
      // перезаходит в держимые группы после реконнекта. Повторный joinProject отсюда
      // только надул бы счётчик — и выход воркспейса перестал бы покидать группу.
      // Сервер не шлёт status_changed при рестарте — рефетчим статус активной сессии
      // чтобы session.status в ChatPanel не застрял в 'working' после убийства процесса
      const sess = activeSessionRef.current;
      // Тот же путь разрешён и ребёнку: список чатов своего предмета — [ChildAllowed]
      // (e7021183e); без перечита status в детской ленте застрянет 'working' после
      // убийства процесса (X-W4-30, п.3 вердикта ревью).
      if (!sess) return;
      try {
        const sessions = await listProjectSessions(project.id);
        const fresh = sessions.find(s => s.id === sess.id);
        if (fresh && fresh.status !== sess.status) {
          setActiveSession(prev => prev?.id === fresh.id ? { ...prev, status: fresh.status } : prev);
        }
      } catch { /* офлайн — оставляем как есть */ }
    });
    return () => { leaveProject(project.id).catch(() => {}); unsub(); };
  }, [project.id]);

  // Обновляем статус activeSession при status_changed — иначе session.status в ChatPanel frozen
  useEffect(() => {
    return onMessage(msg => {
      if (msg.type === 'status_changed') {
        setActiveSession(prev =>
          prev?.id === msg.sessionId
            ? { ...prev, status: msg.status as Session['status'] }
            : prev
        );
      }
      // Имя (и значок) чата уточнила модель — авто-заголовок нового чата или
      // «Обновить название» из AI-хаба. Обновляем открытый чат на лету: иначе
      // activeSession держит старое имя до переключения чата, и шапка врёт
      if (msg.type === 'chat_renamed') {
        setActiveSession(prev =>
          prev?.id === msg.sessionId
            ? { ...prev, name: msg.name, topic: msg.topic ?? prev.topic }
            : prev
        );
      }
      // Чат стал приватным (S2d-F2): открыт MY чат — обновляем значок тумблера и здесь
      // (в другой вкладке/устройке тумблер щёлкнули там, шапка этой не должна отставать
      // от списка). Чужой чат сюда не трогается: его убирает из списка и закрывает
      // SessionList (своего списка у воркспейса нет).
      if (msg.type === 'chat_visibility_changed' && msg.private) {
        const me = readStoredUserId();
        if (!me) return;
        setActiveSession(prev =>
          prev?.id === msg.sessionId && prev.createdByUserId === me
            ? { ...prev, privateToUserId: me }
            : prev
        );
      }
      // Статусы и сообщения проектных чатов не доходят до агрегата точек (он в
      // user-группе, те — в session/project). Мы в project-группе и видим события —
      // пнём точку, иначе она догонит только поллингом через 15с. status_changed —
      // смена состояния (waiting/working/...), user_message/exited — новый ход, а
      // значит возможный unread у непрочитанного чата проекта
      if (msg.type === 'status_changed' || msg.type === 'user_message' || msg.type === 'exited') {
        refreshProjectActivity();
      }
      // Контекст чата заменили (в этом или другом окне) — кладём свежий состав в кеш
      // chatContext; полоса контекста и кнопки «в контекст» читают его оттуда
      if (msg.type === 'context_updated') applyContextUpdated(msg);
    });
  }, []);

  // Кнопки «назад/вперёд» браузера внутри проекта: восстанавливаем вид (sidebar/chat),
  // открытый файл, задачу, чат и доску из снимка истории. Уровень проекта обрабатывает App
  // из того же popstate.
  useEffect(() => {
    // Z-1д: зафиксировать индекс позиции при маунте — при перемонтировании после
    // «назад/вперёд» на запись проекта history.state и есть текущая запись; без
    // синхронизации позиция осталась бы устаревшей (обходы, пока WorkspacePage не
    // был смонтирован, невидимы), и направление считалось бы неверно
    noteNavPop(getNav());
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      // Z-1д: направление — сравнение индекса записи с позицией; считается ДО
      // noteNavPop, сдвигающего позицию. Шторка поднимается только на уверенный
      // «назад» (М-1): «вперёд» на снимок без файла шторку оставляет закрытой —
      // на нём она была закрыта (блокер-кандидат 1, вердикт e6307829)
      const dir = navDirection(s);
      noteNavPop(s);
      if (s?.screen !== 'project') return; // выход из проекта — обработает App
      // Снимок другого проекта: App сменит project и WorkspacePage перемонтируется
      // (key={project.id}) — текущий инстанс не должен применять чужой снимок
      if (s.project && s.project.id !== project.id) return;
      setMobileView(s.view ?? 'sidebar');
      const f = s.file ?? null;
      setOpenFile(f);
      if (f === null) setFileFullscreen(false);
      if (f && s.revealInTree) revealPanelKey('files');
      // М-1 (screens-project.md «Правила переходов» п.1): системный «назад» с экрана
      // содержимого (файл/задача/коммит, открытые из шторки панелей) возвращает шторку
      // туда же — та же панель, та же папка (panelSheetState по projectId). Кнопки
      // «назад» экранов (backFromFile/backFromTask/closeCommitView) делают это сами;
      // шторка — не запись истории, popstate без флага возврата её не вернул бы.
      // Z-1д: подъём — только на движении НАЗАД (направление — по индексу записей,
      // не по наличию файла): «вперёд» на снимок без файла шторку не поднимает —
      // на том снимке она была закрыта; повтор той же записи ('same') — тоже нет
      if (f === null && panelSheetReturnRef.current && dir !== 'forward' && dir !== 'same') {
        setPanelSheetReturn(false);
        // двойной обход в одном тике: эффект-зеркало (state → ref) ещё не отработал —
        // гасим флаг напрямую, чтобы второй popstate не поднял шторку повторно
        panelSheetReturnRef.current = false;
        setPanelSheetOpen(true);
      } else if (f !== null) {
        // Z-1 (R-М134 minor 1): видимость шторки зеркалит направление навигации —
        // «вперёд» на снимок С файлом закрывает её, иначе файл остаётся открытым
        // ПОД шторкой (её поднял предыдущий «назад» на снимок без файла)
        setPanelSheetOpen(false);
      }
      setSelectedTaskId(s.task ?? null);
      setProjectBoard(!!s.board);   // режим доски проекта из снимка истории
      // Страница фичи из снимка: «назад/вперёд» открывает/закрывает её (чат под ней
      // остаётся смонтированным, центр лишь переключает, что видно).
      setOpenFeatureId(s.feature ?? null);
      // seq событий «открыли»: страница ПЕРВЫМ, файл ПОСЛЕ — если снимок несёт оба,
      // файл выигрывает (как раньше: на снимке с обоими файл показывался поверх страницы).
      if (s.feature) setFeatureOpenedAt(bumpOpenSeq()); else setFeatureOpenedAt(0);
      if (f) setFileOpenedAt(bumpOpenSeq()); else setFileOpenedAt(0);
      // Персона / командный центр (вкладка «Команда») — восстанавливаем, если снимок несёт
      if (s.persona !== undefined) {
        setLeftTab('personas');
        setSelectedPersonaId(s.persona ?? null);
        setPersonaCreating(false);
        setPendingPersonaView(null);
      }
      // Активный чат — восстанавливаем через существующий механизм pending (sessionStorage + событие).
      // Снимок с уже открытым чатом пропускаем: так «назад» снимает запись шторки чатов,
      // и восстановление гонялось бы с переходом, который шторка запускает следом.
      // Файл и задача снимка едут вместе с чатом: обработчик pending держит замыкание
      // первого рендера, и выбор чата там закрыл бы файл, восстановленный выше.
      // Метка keepFeature — из снимка: страница фичи, восстановленная выше, переживёт выбор чата
      const restoreChatId = chatToRestore(s.chatId, activeSessionRef.current?.id);
      if (restoreChatId) {
        sessionStorage.setItem('cc_pending_project_chat', encodePendingChat(project.id, restoreChatId, { file: f, task: s.task ?? null }, !!s.feature));
        window.dispatchEvent(new Event('cc-pending-project-chat'));
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- WorkspacePage перемонтируется на смену проекта (key={project.id} в App), подписка на весь жизненный цикл инстанса
  }, []);

  // Предыдущая запись истории ДО открытия страницы фичи (m5): крошка «К списку» делает
  // history.back() (а не navReplace), если предыдущая запись — список ЭТОГО проекта, иначе
  // первый системное «назад» был бы пустым шагом (navReplace давал [список, список]).
  const featurePrevStateRef = useRef<NavSnapshot | null>(null);
  // Страница фичи (Ф2.3): «Фича →» в плашке чата (fromChat=true) и тело группы в
  // списке (fromChat=false) шлют cc-open-feature. Указатель возврата (крошка «← К чату
  // «…»») записывается ТОЛЬКО при входе из чата: при входе из списка крошка ведёт в
  // список (m4: «К списку»/«Назад», в одно место с системным «назад»), а записанный из
  // чата указатель мажём, чтобы не вёл в чат, которого пользователь не открывал.
  // Показ страницы и запись истории — общие.
  useEffect(() => {
    const onOpenFeature = (e: Event) => {
      const d = (e as CustomEvent<{ featureId: string; fromChatId: string | null; fromChat?: boolean; stage?: string; handled?: boolean }>).detail;
      if (!d?.featureId) return;
      // Сигнал отправителю «страницу открыл воркспейс»: иначе чип возврата вне проекта
      // (нет WorkspacePage) уйдёт запасным путём через App.
      d.handled = true;
      if (d.fromChat && d.fromChatId) recordBackNav(d.fromChatId, { kind: 'feature', id: d.featureId });
      else if (!d.fromChat) clearBackNav();
      setOpenFeatureId(d.featureId);
      // Якорь этапа (Ф-pl-b, M4): клик по точке на плашке чата открывает «Хронологию»,
      // раскрытую/прокрученную на этом этапе. Вкладка ставится ЯВНО: setPage(fid) сбрасывает
      // _tab только при смене fid, а страница, уже открытая на другой вкладке (например
      // «Чатах»), от повторного клика по точке её бы не сменила. One-shot: вкладка прочитает
      // якорь и сбросит (clearFeatureStageFocus) — следующее открытие без stage старый
      // этап не раскроет.
      if (d.stage) {
        setFeaturePageTab('timeline');
        focusFeatureStage(d.stage);
      }
      // Ф2 (Д4): открыли страницу из чата (ссылки шапки или «К фиче») — фокус на её
      // заголовке; применяет FeaturePageHero (one-shot, гасится при чтении).
      if (d.fromChat) requestFeatureTitleFocus();
      // «Открыли» — в момент действия, даже повторное открытие той же фичи (seq, не вывод
      // из сравнения id): повторный «Фича →» возвращает страницу поверх ранее открытого файла.
      setFeatureOpenedAt(bumpOpenSeq());
      if (isMobileRef.current) setMobileView('chat');
      // Снимок ДО navPush = предыдущая запись (список/чат, с которого открыли страницу)
      featurePrevStateRef.current = getNav();
      navPush({ screen: 'project', project, view: 'chat', file: null, task: null, feature: d.featureId, chatId: d.fromChatId ?? undefined });
    };
    window.addEventListener('cc-open-feature', onOpenFeature);
    return () => window.removeEventListener('cc-open-feature', onOpenFeature);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- подписка на весь жизненный цикл инстанса (перемонтируется на смену проекта); isMobile — через ref
  }, []);

  // Смена проекта: WorkspacePage перемонтируется (key={project.id} в App), но указатель
  // «← назад» (featureBackNav) — module-level и живёт до конца вкладки. Сбрасываем только
  // указатели fromKind === 'chat': «чат → чат» локален для проекта и не должен
  // перескакивать через границу проекта (MINOR). Возврат из фичи (fromKind='feature')
  // остаётся — сузено по решению Александра (шов 2д-2): переход «фича → чат другого
  // проекта» настоящий, чип сверяет to.id с id чата (id — GUID, между проектами не
  // совпадут), без projectId чип не рисуется (FeatureBackChip.tsx:21), а протухший
  // указатель гасит следующий обычный выбор чата (handleSelectSession, :1440).
  useEffect(() => {
    if (getBackNav()?.fromKind === 'chat') clearBackNav();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- по key={project.id} эффект
    // исполняется ровно на перемонтировании (смену проекта); [project.id] дублирует это
  }, []);

  // «← назад» со страницы фичи: закрываем страницу и ведём в target. Исходный чат
  // (kind 'chat') и есть активный (плашка была в нём) — центр просто показываем;
  // ключевой чат — переход, список — режим sidebar.
  const handleFeatureBack = (target: FeaturePageBackTarget) => {
    // m5: исходный чат и есть текущий (перешли из него, чат не переключали) — history.back()
    // снимает запись страницы и возвращает в исходный чат: без дубля в истории, и первое
    // системное «назад» — не «пустой шаг». navReplace здесь давал [чат, {feature, чат}] →
    // [чат, чат]: два одинаковых, и первый «назад» ничего не менял. popstate-обработчик
    // восстановит снимок (feature: null) — setOpenFeatureId(null) дублирует его синхронно.
    if (target.kind === 'chat' && target.chatId === activeSessionRef.current?.id) {
      setOpenFeatureId(null);
      setFeatureOpenedAt(0);
      beginSelfNav(window.location.hash); // M2-E2д-3: собственный обход — popstate не отменяет незавершённый вход
      window.history.back();
      return;
    }
    // m5 (ветка «список»): предыдущая запись — список ЭТОГО проекта (вход из списка) —
    // history.back() снимает запись страницы: без дубля [список, список], и первое
    // системное «назад» ведёт в осмысленное предыдущее место, а не в тот же список.
    // popstate-обработчик восстановит снимок (feature: null, view: sidebar) синхронно.
    if (target.kind === 'list') {
      const prev = featurePrevStateRef.current;
      if (prev && prev.screen === 'project' && prev.project?.id === project.id && !prev.feature) {
        setOpenFeatureId(null);
        setFeatureOpenedAt(0);
        beginSelfNav(window.location.hash); // M2-E2д-3: собственный обход — popstate не отменяет незавершённый вход
        window.history.back();
        return;
      }
    }
    setOpenFeatureId(null);
    setFeatureOpenedAt(0);
    // Синхронизация URL с состоянием (крошка и история — в одно место, разрез §4): крошка
    // закрывала страницу, но URL #/project/{pid}/feature/{fid} оставался — системное
    // «назад» (popstate) уводило не туда. navReplace на снимок БЕЗ feature: адрес схлопывается
    // к чату/списку, и «назад» ведёт туда же, куда и крошка.
    const chatId = target.kind === 'chat' ? target.chatId : undefined;
    const restore = target.kind === 'chat' ? chatToRestore(chatId, activeSessionRef.current?.id) : null;
    const view = target.kind === 'list' ? 'sidebar' : (restore ? 'chat' : mobileView);
    navReplace({ screen: 'project', project, view, file: null, task: null, chatId, feature: null });
    if (target.kind === 'list') setMobileView('sidebar');
    else if (target.kind === 'chat' && restore) {
      // Исходный чат ≠ текущий (редкий): переключаем через штатный pending (как popstate).
      sessionStorage.setItem('cc_pending_project_chat', encodePendingChat(project.id, restore, { file: null, task: null }));
      window.dispatchEvent(new Event('cc-pending-project-chat'));
    }
  };

  // Командный центр активен → фиксируем в истории (persona: null), чтобы «назад» из
  // любого диплинка (задача/чат/персона) возвращал именно в командный центр
  useEffect(() => {
    if (leftTab === 'personas' && !selectedPersonaId && !personaCreating) {
      navReplace({ screen: 'project', project, view: isMobile ? mobileView : 'sidebar', file: null, task: null, persona: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- срабатывание только на ВХОД в командный центр; зависимости от project/mobileView плодили бы лишние записи истории при каждом переключении вида
  }, [leftTab, selectedPersonaId, personaCreating]);

  // из дерева файлов → режим по глобальному предпочтению; опциональная строка для скролла
  const handleOpenFileFromTree = (filePath: string, line?: number) => {
    setOpenFileChat(null);
    setOpenFileTask(null);
    reader.actions.closeReader();
    setOpenCommitSha(null);
    setOpenFile(filePath);
    setFileOpenedAt(bumpOpenSeq());
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(loadFileFullscreenPref());
    setGraphOpen(false);
    setScrollToLine(line);
    navPush({ screen: 'project', project, view: mobileView, file: filePath });
    histDispatch({ type: 'push', entry: { path: filePath, line } });
  };

  // Со страницы фичи (FS-F1c): тот же путь открытия, что из дерева, плюс якорь дерева задачи.
  // Без opts — ровно открытие из дерева (taskId/branch сброшены, вьюер читает корень проекта).
  const handleOpenFileFromFeature = (filePath: string, opts?: { taskId?: string; branch?: string }) => {
    handleOpenFileFromTree(filePath);
    setOpenFileTask(nextFileTaskAnchor(filePath, opts));
  };

  // «История решений» из файлового менеджера: открываем файл (панель фильтрует
  // список по activeFilePath) и являем панель в её домашней зоне
  const handleOpenDossiers = (filePath: string) => {
    handleOpenFileFromTree(filePath);
    revealPanelKey('dossiers');
  };

  // Переход по md-ссылке из центрального FileViewer (клик по ссылке в открытом md).
  // В отличие от дерева, НЕ переключает режим просмотра (сплит/полный экран остаётся
  // прежним) — читатель остаётся в том же виде, где был. anchor — слаг раздела для скролла.
  const handleOpenDocLink = (filePath: string, anchor?: string) => {
    reader.actions.closeReader();
    setOpenCommitSha(null);
    setOpenFile(filePath);
    setFileOpenedAt(bumpOpenSeq());
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setGraphOpen(false);
    setScrollToLine(undefined);
    setScrollToAnchor(anchor ?? null);
    navPush({ screen: 'project', project, view: mobileView, file: filePath });
    histDispatch({ type: 'push', entry: { path: filePath, anchor } });
  };

  // из чата → на десктопе режим по глобальному предпочтению; на планшете/мобайле
  // сплита нет — всегда fullscreen
  const handleOpenFileFromChat = (filePath: string, sessionId?: string) => {
    setOpenFileChat(sessionId ? { path: filePath, sessionId } : null);
    setOpenFileTask(null);
    reader.actions.closeReader();
    setOpenCommitSha(null);
    setOpenFile(filePath);
    setFileOpenedAt(bumpOpenSeq());
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(isMobile || isTablet ? true : loadFileFullscreenPref());
    setGraphOpen(false);
    navPush({ screen: 'project', project, view: mobileView, file: filePath });
    histDispatch({ type: 'push', entry: { path: filePath } });
  };

  // из git-панели «Изменения» → тот же FileViewer, но сразу на вкладке Diff;
  // для unstaged-диффа включаем зернистый stage хунков/строк
  const handleOpenGitDiff = (filePath: string, staged?: boolean) => {
    reader.actions.closeReader();
    setOpenCommitSha(null);
    setOpenFile(filePath);
    setFileOpenedAt(bumpOpenSeq());
    setOpenFileDiffMode(true);
    setGitStagePath(staged ? null : filePath);
    setFileFullscreen(true);
    setGraphOpen(false);
    navPush({ screen: 'project', project, view: mobileView, file: filePath });
    histDispatch({ type: 'push', entry: { path: filePath, diffMode: true, gitStagePath: staged ? null : filePath } });
  };

  // Back/Forward по истории открытых файлов. Восстанавливают контекст записи
  // (путь + режим diff/stage + скролл), НЕ трогая режима просмотра (split/fullscreen),
  // граф и читалку — это переключение файла, а не новое открытие. push при этом не идёт,
  // иначе каждая навигация плодила бы копии и кнопка «вперёд» обрезалась бы.
  const applyHistEntry = (e: FileHistoryEntry) => {
    setOpenFile(e.path);
    setFileOpenedAt(bumpOpenSeq());
    setOpenFileDiffMode(!!e.diffMode);
    setGitStagePath(e.gitStagePath ?? null);
    setScrollToLine(e.line);
    setScrollToAnchor(e.anchor ?? null);
    navPush({ screen: 'project', project, view: mobileView, file: e.path });
  };
  const handleFileBack = () => {
    if (hist.cursor <= 0) return;
    const entry = hist.entries[hist.cursor - 1];
    histDispatch({ type: 'back' });
    applyHistEntry(entry);
  };
  const handleFileForward = () => {
    if (hist.cursor < 0 || hist.cursor >= hist.entries.length - 1) return;
    const entry = hist.entries[hist.cursor + 1];
    histDispatch({ type: 'forward' });
    applyHistEntry(entry);
  };

  // Открыть URL в ридере (кнопка-компаньон у внешней ссылки в чате) — как открытие
  // файла: вытесняет открытый файл, ридер занимает то же место в центре
  const handleOpenReader = (url: string) => {
    setOpenFile(null);
    setFileOpenedAt(0);
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(false);
    // Z-1 (R-М134 minor 2): не-навигационный выход из «файла, открытого из шторки» —
    // снимаем флаг возврата, иначе он переживает экран и следующий системный «назад»
    // где-то ещё поднимет шторку из ниоткуда (класс дефекта В3)
    setPanelSheetReturn(false);
    reader.actions.openUrl(url);
  };

  // из git-панели «История»/«Изменения» → просмотр коммита в контентной области —
  // сам обработчик объявлен выше (useCallback handleOpenCommit), здесь только закрытие
  const closeCommitView = () => {
    setOpenCommitSha(null);
    if (isMobile) setMobileView('sidebar');
    // П1: коммит был открыт из панели шторки — «назад» возвращает шторку туда же
    if (isMobile && panelSheetReturn) {
      setPanelSheetReturn(false);
      setPanelSheetOpen(true);
    }
  };

  // Смена git-скоупа/коммита в панели «Изменения» — центральную область сбрасываем
  // к чату: убираем открытый файл, просмотр коммита и открытую задачу (если что-то показано)
  const clearCenterToChat = () => {
    if (!openFile && !openCommitSha && !selectedTaskId) return;  // уже чат — ничего не делаем
    setOpenFile(null);
    setFileOpenedAt(0);
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(false);
    setOpenCommitSha(null);
    setOpenCommitFile(null);
    setSelectedTaskId(null);
    // Z-1 (R-М134 minor 2): то же снятие флага в handleOpenReader — выход из
    // «файла/коммита, открытого из шторки» к чату не должен оставлять возврат
    setPanelSheetReturn(false);
    if (isMobile) setMobileView('chat');
    navReplace({ screen: 'project', project, view: isMobile ? 'chat' : 'sidebar', file: null, task: null });
  };

  // Тулбар-«назад»: ДЕТЕРМИНИРОВАННЫЙ подъём к списку текущей вкладки внутри проекта.
  // НЕ history.back — при открытии приложения сразу на глубоком месте (восстановление/диплинк)
  // история браузера пуста, и history.back() ничего не делает. Всегда ведём на уровень выше.
  const backFromFile = () => {
    setOpenFile(null);
    setFileOpenedAt(0);
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(false);
    // Q0д (дефект 1): «назад» возвращает в ТОТ ЖЕ чат, если уход был из него, —
    // раньше mobileView безусловно ставился в 'sidebar', и чат прятался обзором
    // проекта. Сигнал ухода из чата — пара-источник (openFileChat: путь из ленты,
    // handleOpenFileFromChat) или живой билет возврата текущего чата (путь
    // «шторка → файл» выдаёт его в ctx.requestReturn; билет гасит useChatScroll
    // уже после восстановления позиции, на момент «назад» он ещё жив).
    // Без сигнала — обзор проекта, как прежде
    const cameFromChat = openFileChat != null
      || (activeSession != null && findReturnTicket(activeSession.id) != null);
    if (isMobile) setMobileView(cameFromChat ? 'chat' : 'sidebar');
    // П1: файл был открыт из панели шторки — «назад» возвращает шторку туда же:
    // та же панель, та же высота, та же папка (panelSheetState по projectId)
    if (isMobile && panelSheetReturn) {
      setPanelSheetReturn(false);
      setPanelSheetOpen(true);
    }
    // feature: openFeatureId — файл, открытый СО СТРАНИЦЫ ФИЧИ, при закрытии возвращает
    // адрес к сегменту фичи (иначе navReplace схлопнул бы его и «назад» вёл мимо).
    // Вне страницы фичи openFeatureId=null — поведение не меняется.
    navReplace({ screen: 'project', project, view: isMobile && cameFromChat ? 'chat' : 'sidebar', file: null, task: selectedTaskId ?? null, feature: openFeatureId ?? null });
  };
  // Q0д (дефект 2): плашка «Вернуться в чат» на экране файла — возврат В ЧАТ
  // напрямую, мимо шторки: panelSheetReturn гасится (шторка не часть пути
  // «вернуться в чат»), позицию восстановит useChatScroll по билету. Десктоп
  // плашки не рисует — ветка для полноты ведёт на прежний backFromFile
  const returnToChatFromScreen = () => {
    setOpenFile(null);
    setFileOpenedAt(0);
    setOpenFileDiffMode(false);
    setGitStagePath(null);
    setFileFullscreen(false);
    if (isMobile) {
      setPanelSheetReturn(false);
      setMobileView('chat');
      navReplace({ screen: 'project', project, view: 'chat', file: null, task: selectedTaskId ?? null, feature: openFeatureId ?? null });
    } else {
      backFromFile();
    }
  };
  const backFromTask = () => {
    setSelectedTaskId(null);
    if (isMobile) setMobileView('sidebar');
    // П1д (R-П1 major 1): задача была открыта из панели шторки — «назад» возвращает
    // шторку туда же (тот же приём, что у файла и коммита)
    if (isMobile && panelSheetReturn) {
      setPanelSheetReturn(false);
      setPanelSheetOpen(true);
    }
    navReplace({ screen: 'project', project, view: 'sidebar', file: null, task: null });
  };
  const backFromChat = () => {
    if (isMobile) setMobileView('sidebar');
    // П1д (R-П1 major 1): чат был открыт из панели шторки — «назад» возвращает
    // шторку туда же (тот же приём, что у файла и коммита)
    if (isMobile && panelSheetReturn) {
      setPanelSheetReturn(false);
      setPanelSheetOpen(true);
    }
    navReplace({ screen: 'project', project, view: 'sidebar', file: null, task: null });
  };
  // «Закрыть» у ридера на мобиле — назад к чату: ридер открыт из контекста чата,
  // контентная зона возвращается тому, кто её отдал (механика та же, что у файла)
  const closeReaderMobile = () => {
    reader.actions.closeReader();
    navReplace({ screen: 'project', project, view: 'chat', file: null, task: null });
  };
  // Инструменты (терминал/preview): выбор в сайдбаре → на мобиле уходим в контент;
  // «назад» в шапке контента вернёт к сайдбару инструментов (двухуровневая навигация).
  const handleSelectTerminal = (id: string | null) => { setActiveTerminalId(id); if (isMobile && id) setMobileView('chat'); };
  const handleSelectPreview = async (id: string | null) => {
    setToolsTab('preview');
    // activate сам назначает сервис активным на бэкенде и лишь потом открывает окно
    await activatePreview(id);
    if (isMobile && id) setMobileView('chat');
  };

  // Тумблер в шапке файла — теперь это выбор ГЛОБАЛЬНОГО предпочтения: меняем не только
  // текущий вид, но и запоминаем его для всех последующих открытий (см. saveFileFullscreenPref)
  const handleToggleFileFullscreen = () => setFileFullscreen(v => {
    const next = !v;
    saveFileFullscreenPref(next);
    return next;
  });

  // Пропорция split-режима «чат | файл» и её сплиттер живут в DesktopWorkspace —
  // мобильная ветка split не показывает

  const handleTabSwitch = (tab: LeftTab) => {
    setLeftTab(tab);
    if (isMobile) setMobileView('sidebar');
    // Синхронизируем историю с активной вкладкой. Уходя с «Команды», убираем persona из
    // записи — иначе «назад» (например из открытого файла) по устаревшей записи с
    // persona:null восстановит командный центр вместо возврата к списку вкладки.
    if (tab !== 'personas') {
      navReplace({ screen: 'project', project, view: 'sidebar', file: openFile ?? null, task: null });
    }
  };

  // «Показать изменения» из меню ветки в строке контекста: на мобиле рельсы панелей нет,
  // поэтому открываем вкладку «Изменения». Через ref — подписка не пересоздаётся на каждый рендер
  const tabSwitchRef = useRef(handleTabSwitch);
  tabSwitchRef.current = handleTabSwitch;
  useEffect(() => {
    const open = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId !== project.id) return;
      // M2-S0 (путь 14): на мобиле рельс панелей нет — «Изменения» открывает
      // шторка на панели changes (тот же билет возврата: панель хранится по
      // области, panelSheetState); десктопный путь — вкладка сайдбара — не тронут
      if (isMobileRef.current) { mobileRevealRef.current?.('changes', null); return; }
      tabSwitchRef.current('changes');
    };
    window.addEventListener('cc-open-changes-tab', open);
    return () => window.removeEventListener('cc-open-changes-tab', open);
  }, [project.id]);

  const handleAddToKnowledge = useCallback(async (relativePath: string) => {
    setIndexingFiles(prev => new Set([...prev, relativePath]));
    try {
      const result = await api.knowledge.indexFile(project.id, relativePath);
      setIndexedFileNames(prev => new Set([...prev, result.document.name]));
      setKnowledgeDocMap(prev => new Map(prev).set(result.document.name, result.document.id));
    } catch {
      // KnowledgePanel сразу показывает актуальный статус
    } finally {
      setIndexingFiles(prev => { const next = new Set(prev); next.delete(relativePath); return next; });
    }
  }, [project.id]);

  const handleAddFolderToKnowledge = useCallback(async (relativePath: string) => {
    setIndexingFolders(prev => new Set([...prev, relativePath]));
    try {
      const result = await api.knowledge.indexFolder(project.id, relativePath);
      setIndexedFileNames(prev => {
        const next = new Set(prev);
        for (const doc of result.documents) next.add((doc as { name: string }).name);
        return next;
      });
      setKnowledgeDocMap(prev => {
        const next = new Map(prev);
        for (const doc of result.documents) {
          const d = doc as { id: string; name: string };
          next.set(d.name, d.id);
        }
        return next;
      });
    } catch {
      // ignore — Dify может быть не настроен
    } finally {
      setIndexingFolders(prev => { const next = new Set(prev); next.delete(relativePath); return next; });
    }
  }, [project.id]);

  const handleRemoveFromKnowledge = useCallback(async (relativePath: string) => {
    const docId = knowledgeDocMap.get(relativePath);
    if (!docId) return;
    try {
      await api.knowledge.deleteDocument(project.id, docId);
      setIndexedFileNames(prev => { const n = new Set(prev); n.delete(relativePath); return n; });
      setKnowledgeDocMap(prev => { const n = new Map(prev); n.delete(relativePath); return n; });
    } catch {
      // игнорируем
    }
  }, [project.id, knowledgeDocMap]);

  // Пропсы для вынесенного ToolsPaneView (стабильный module-level компонент)
  const toolsPaneProps = {
    projectId: project.id, toolsTab, terminals, activeTerminalId, activeTerminalName, terminalBusy,
    onTerminalActivity: setTerminalBusy, previewServices, activePreviewId,
    onStopPreview: stopService,
    onClosePreview: () => setActivePreviewId(null),
  };


  // Пустое состояние центра (нет активного чата) — единый вид для мобилки и десктопа.
  // Создание чата только по клику: авто-создание при заходе убрано.
  const NoSession = isChildScreen ? <ChildCenterEmpty dock={childProps?.dock} /> : (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', maxWidth: 400, gap: 10 }}>
        <div style={{ width: 56, height: 56, borderRadius: 16, background: C.bgPanel, color: C.accent, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 4 }}>
          <MessageCircle size={ICON_SIZE.xl} strokeWidth={2} />
        </div>
        <div style={{ fontFamily: FONT.serif, fontWeight: 500, fontSize: 22, color: C.textHeading, letterSpacing: '-0.01em' }}>
          С чего начнём?
        </div>
        <div style={{ fontSize: 13.5, color: C.textSecondary, lineHeight: 1.55, maxWidth: 360 }}>
          Начните новый чат по этому проекту.
        </div>
        <Button
          variant="primary" size="md" glow loading={creatingSession}
          onClick={handleCreateSession} style={{ marginTop: 10 }}
          leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
        >
          Новый чат
        </Button>
        {/* Выбор движка (H5F): отдельная ось от модели, под кнопкой создания этого
            проекта. Без флага 'alternate-harnesses' контрола нет (компонент — null) */}
        <HarnessPicker projectId={project.id} />
      </div>
    </div>
  );

  // === Контекст чата на мобиле (фича chat-context, хвост B3) ===
  // Чипы в шапке чата — тот же ChatContextBar variant='chips', что у планшета в
  // DesktopWorkspace, но с тач-габаритом 40 (isMobile). Сплита на телефоне нет,
  // поэтому клик по чипу ведёт штатным полноэкранным путём: файл — FileViewer
  // fullscreen, ссылка — ридер на всю контентную зону, задача — карточка в центре.
  const hasContext = useHasChatContext(activeSession?.id ?? null);
  const contextVisibleMobile = !!activeSession && hasContext;
  const openContextEntryMobile = (e: SessionContextEntry) => {
    if (e.type === 'file') { handleOpenFileFromChat(e.id); return; }
    if (e.type === 'url') { handleOpenReader(e.id); return; }
    // Задача открывается объектом из общего стора: карточка встаёт в центр,
    // а вкладка уводится на «Задачи», чтобы «назад» возвращал к списку
    const task = getTaskById(e.id);
    if (task) { setLeftTab('tasks'); handleSelectTask(task); }
    else showToast('Контекст чата', 'Задача не найдена в этом проекте');
  };
  const contextChipsMobile = contextVisibleMobile ? (
    <ChatContextBar
      projectId={project.id} sessionId={activeSession!.id} variant="chips"
      onOpen={openContextEntryMobile} isMobile
      // Читатель общего проекта: материалы видит и открывает, контролы записи скрыты (M2-W2M)
      readOnly={project.myRole === 'reader'}
    />
  ) : null;
  // Ридер на мобиле — на всю контентную зону, как открытый файл (сплита нет).
  // Переключатель режима не нужен: разворачивать некуда — он и у планшета скрыт.
  const readerOpenMobile = !openFile && !openCommitSha && reader.state.open;

  // Ребёнок без снимка поверхности (default-deny, решение 76): вместо взрослого набора —
  // спокойный «нет связи». Ребёнку не на чем угадывать состав: показывать нечего,
  // просить не о чем (детские ручки не зовутся — мостика статуса здесь нет).
  if (childState.kind === 'child-no-surface') {
    return (
      <PageCanvas project={project}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: SP.xl }}>
          <EmptyState icon={<WifiOff size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />} title="Нет связи с сервером" subtitle="Попробуй позже." />
        </div>
      </PageCanvas>
    );
  }

  if (isMobile) {
    return (
      // Дудл-фон и на мобиле: виден под лентой чата и в пустых состояниях.
      // Высота — измеренная viewportH, а не 100dvh: см. комментарий при viewportH
      <PageCanvas project={project} style={{ height: viewportH }}>
        {/* Верхняя шапка — только в режиме списка (sidebar). В режиме чата своя
            самодостаточная шапка ChatHeaderBar с кнопкой «назад»; у файла — шапка FileViewer */}
        {!openFile && mobileView === 'sidebar' && (
          <div ref={projectTabsHeaderRef} data-testid="mobile-header" style={{ position: 'relative', padding: 0, borderBottom: `1px solid ${C.border}`, background: C.bgPanel, display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
            {isChildScreen ? (
            <div style={{ position: 'relative', padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10 }}>
            {/* Скрытый эталон: compact-пилюли всех вкладок — по ним меряем, сколько влезает */}
            <div ref={projectTabsProbeRef} aria-hidden style={{ position: 'absolute', visibility: 'hidden', pointerEvents: 'none', top: 0, left: 0, display: 'flex', gap: 3, whiteSpace: 'nowrap' }}>
              {leftTabOptions.map((opt, i) => (
                <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, boxSizing: 'border-box', minHeight: 40, padding: opt.value === leftTab ? '0 12px' : '0 11px', fontSize: 12, fontWeight: 600 }}>
                  {opt.value === leftTab ? opt.label : opt.icon}
                </span>
              ))}
            </div>
            <BackButton onClick={onGoToProjects} title={project.name} style={{ flex: 1, minHeight: 40 }}>
              <span style={{ fontWeight: 700, fontSize: 15, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.name}</span>
            </BackButton>
            <PillSwitch<LeftTab>
              value={leftTab}
              options={mobileLeftTabOptions}
              onChange={handleTabSwitch}
              isMobile
              compact
            />
            {/* Не поместившиеся вкладки + «Использование» — в «⋯» (как «⋯ Разделы» в HubHeader).
                Точка состояния на самой кнопке (Ф9, макет renderPhone): свой ReactNode через
                indicator — тон по состоянию дежурства (muted/warning), не accent у dotBadge;
                обводка — фон шапки, чтобы точка читалась на ней, как на рельсе */}
            {/* Ребёнку в шапке — время (компактная плашка, как в прежней оболочке на телефоне)
                и выход. При «время вышло» и воротах правил плашки нет: эти состояния
                говорят свои экраны (ChildTimeBadge сам молчит вне ok/warn). */}
            {hasChildHeaderSlots && (
              <span ref={projectChildBadgeRef} style={{ display: 'inline-flex', flexShrink: 0 }}>
                <ChildTimeBadge status={childEff} totalMinutes={childEff.dailyMinutes} compact />
              </span>
            )}
            {/* Шторка живёт только когда есть что показать: у ребёнка в неё могут
                попасть его собственные вкладки, не влезшие в ряд (панели вне его
                снимка отфильтрованы выше) — пустого «Ещё» ни у кого нет */}
            {projectOverflowItems.length > 0 && (
              <div ref={projectTabsMoreRef} style={{ flexShrink: 0, display: 'inline-flex' }}>
                <ToolbarOverflowMenu
                  isMobile title="Ещё" items={projectOverflowItems}
                  triggerTitle={localModelTriggerTitle}
                  indicator={overflowTriggerTone ? (
                    <span style={{
                      position: 'absolute', top: 0, right: 0, width: 8, height: 8, borderRadius: '50%',
                      background: overflowTriggerTone === 'danger' ? C.danger
                        : overflowTriggerTone === 'warning' ? C.warning : C.textMuted,
                      border: `2px solid ${C.bgPanel}`, pointerEvents: 'none',
                    }} />
                  ) : undefined}
                />
              </div>
            )}
            {isChildScreen && (
              // Слой выше оверлеев состояния (CHILD_MENU_Z): карточка «Выйти» остаётся
              // кликабельной при открытом оверлее (дефект 188ec9ad)
              <div ref={projectChildMenuRef} style={{ position: 'relative', flexShrink: 0, zIndex: CHILD_MENU_Z }}>
                {/* Тач-цель 40px (L5 аудита 21.11, макет kids-project-screen.html:345-348):
                    IconButton по умолчанию md=32 — ребёнку мало. */}
                <IconButton size="lg" ariaLabel="Меню" onClick={() => setChildMenuOpen(v => !v)}>
                  <User size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
                </IconButton>
                {childMenuOpen && (
                  <Menu onClose={() => setChildMenuOpen(false)} minWidth={160}>
                    <MenuItem icon={<LogOut size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />} label="Выйти" onClick={() => { setChildMenuOpen(false); onLogout(); }} isMobile />
                  </Menu>
                )}
              </div>
            )}
            </div>
            ) : (
              <ProjectMobileHeader
                project={project}
                branch={sheetBranch}
                section={projectSection}
                onSection={handleSectionSwitch}
                onBack={onGoToProjects}
                onSearch={handleHeaderSearch}
                onPanels={() => openPanelSheet()}
                changesCount={sheetChangesCount}
              />
            )}
          </div>
        )}
        {/* Полоса-напоминание об оплате (макет spend-payment-reminder.md §2): на телефоне
            HubHeader не монтируется — своя точка вставки между шапкой и контентной зоной.
            Гейт роли снаружи: не-админу компонент не монтируется, запрос не делает */}
        {auth.role === 'admin' && <PaymentReminderBar />}
        {/* Контентная зона телефона — общий контейнер с position:relative (тот же каркас,
            что тело десктопа): экраны состояния ребёнка (ниже) — дети этой зоны, а не
            центра: на 360 ребёнок входит в «сайдбар», центр display:none, и оверлей внутри
            центра был невидим нулевым боксом (Г27-д2, дефект f501452f). Шапка остаётся
            снаружи: «Меню» ребёнка (CHILD_MENU_Z) читается поверх оверлея, как на 1280/768.
            data-testid шапки и этой зоны — точки опоры сторожа Г27-хвост3 (WorkspacePage.child.test.tsx):
            оверлей состояния — дитя зоны и ниже шапки, а не сосед зоны на уровне PageCanvas */}
        <div data-testid="mobile-content-zone" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
        {/* Sidebar — ВСЕГДА в DOM: FileExplorer не теряет текущий путь при смене вида.
            Ридер, как и файл, занимает контентную зону целиком — сайдбар уступает */}
        <div style={{ flex: 1, display: !openFile && !readerOpenMobile && mobileView === 'sidebar' ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
            {isChildScreen ? (leftTab === 'sessions'
              // Ребёнку — детская панель уроков (Х-W4-78, дефект fab7e418): в штатном
              // SessionList ребёнку нечем действовать (тулбар фильтров и действия карточек
              // закрыты И11), а «Новый урок» — та же детская точка создания, что в доке
              ? isChildScreen
              ? <ChildLessonsPanel projectId={project.id} subjectId={project.childSubjectId ?? null} viewers={activeSubject?.viewers} activeSession={activeSession} onSelectSession={handleSelectSession} onLessonCreated={openCreatedLesson} isMobile />
              : <SessionList project={project} activeSession={activeSession} onSelect={handleSelectSession} onSessionUpdated={handleSessionUpdated} onSessionsListChanged={handleSessionsListChanged} onCleared={handleClearSession} onActiveDeleted={leaveActiveChat} isMobile={isMobile} workflowRunningFor={workflowRunningFor ?? undefined} />
              : leftTab === 'changes'
              // onScopeChange не передаём: в одноколоночной раскладке он уводил бы
              // экран в чат на каждую смену скоупа
              ? <GitChangesRail project={project} onOpenDiff={handleOpenGitDiff} onOpenFile={handleOpenFileFromTree} onOpenCommit={handleOpenCommit} activeFilePath={openFile ?? openCommitFile} activeCommitSha={openCommitSha} onCommit={handleCommitVia} changedBy={gitState.changedBy} />
              : leftTab === 'tasks'
              ? <TasksPanel project={project} selectedTaskId={selectedTaskId} onSelect={handleSelectTask} isMobile={isMobile} boardMode={projectBoard} onBoardMode={handleProjectBoard} onEditColumns={openColumnsEditor} groupTab={projectGroupTab} onGroupTab={setProjectGroupTab} filters={taskListFilters} onFilters={setTaskListFilters} />
              : leftTab === 'personas'
              ? <ProjectPersonasPanel project={project} selectedId={personaCreating ? null : selectedPersonaId} onSelect={handlePersonaSelect} onNew={handlePersonaNew} onShowTeam={handleShowTeam} teamActive={!selectedPersonaId && !personaCreating} />
              : leftTab === 'skills'
              ? <SkillsPanel projectId={project.id} project={project} onChanged={setSkillsData} />
              : leftTab === 'tools'
              ? <ToolsSidebar projectId={project.id} project={project} activeTab={toolsTab} onTabChange={setToolsTab}
                  terminals={terminals} onCreateTerminal={handleCreateTerminal}
                  onStopTerminal={handleStopTerminal} onRenameTerminal={handleRenameTerminal}
                  activeTerminalId={activeTerminalId} onSelectTerminal={handleSelectTerminal}
                  activePreviewId={activePreviewId} previewServices={previewServices}
                  onRefreshServices={refreshServices} onStartService={startService}
                  onStopService={stopService} onSelectPreview={handleSelectPreview}
                  terminalBusy={terminalBusy} />
              : leftTab === 'plugins'
              // M4/S5: одна вкладка «Плагины», внутри — переключатель, какую панель плагина
              // показать (на мобиле вкладка на каждую панель — каша). На десктопе у каждой
              // панели плагина своя карточка в рельсе (pluginPanelEntries).
              ? <PluginPanelsSwitcher project={project} plugins={installedPlugins} onOpenPlugins={() => setEditProjectOpen(true)} onClose={() => setLeftTab('sessions')} />
              : leftTab === 'knowledge'
              ? <KnowledgePanel project={project} isMobile={isMobile} alwaysShowIcons={isTablet} />
              : (
                <div style={{ flex: 1, overflow: 'hidden' }}>
                  {/* onOpenDossiers не передаём: «История решений» на телефоне недоступна
                      совсем (как «Документация») — панелей рельсы здесь нет, пункт
                      меню вёл бы в никуда */}
                  <FileExplorer project={project} activeFilePath={openFile} isMobile={isMobile} alwaysShowIcons={isTablet} onOpenFile={handleOpenFileFromTree} onAddToKnowledge={handleAddToKnowledge} onAddFolderToKnowledge={handleAddFolderToKnowledge} onRemoveFromKnowledge={handleRemoveFromKnowledge} indexedFileNames={indexedFileNames} indexingFiles={indexingFiles} indexingFolders={indexingFolders} onAttachToChat={activeSession && !fileFullscreen ? handleAttachToChat : undefined} />
                </div>
              )
            ) : renderSectionContent()}
          </div>
        </div>
        {/* Мягкое приглашение к знакомству с проектом (фича default-personas-onboarding).
            На мобиле появляется только в режиме sidebar (как headerBar выше); не гейт —
            workspace остаётся полностью доступным. Ребёнку — никогда (доработка ревью
            1f80483c): «Разложить проект по полочкам?» и плашка участника — взрослый
            флоу, у экрана-предмета ему не место (тот же гейт, что в десктопной ветке). */}
        {!isChildScreen && !openFile && mobileView === 'sidebar' && (
          <OwnerSettingsNotice project={projectForEdit} revoked={accessRevoked} onGoHome={() => onSwitchHub('home')} />
        )}
        {/* Р-7: карточки онбординга (ProjectIntroCard, LeadCard, IntroDoneStrip) переехали
            внутрь прокручиваемого обзора — первыми блоками ProjectOverviewMobile (макет
            pstart): раньше они стояли братьями под контентной зоной и отнимали место обзору */}
        {/* Чат (или карточка задачи в режиме «Задачи») — ВСЕГДА в DOM; ридер,
            как и файл, вытесняет его из контентной зоны */}
        {/* Видимость контейнера — по featurePageOpen (MAJOR-2): когда открыта страница, центр
            виден (FeatureCenter внутри прячет сам центр display:none и рисует страницу); при
            openFile/readerOpenMobile/mobileView='sidebar' контейнер был display:none → страница
            в DOM, но невидима (проба 360px: страница над файлом). Без страницы — прежние правила. */}
        <div data-testid="workspace-center-container" style={{ flex: 1, display: pageOnTop || (!openFile && !readerOpenMobile && mobileView !== 'sidebar') ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
          {/* Ребёнку над чатом — «Как мы учимся» (тот же вход, что в прежней оболочке на
              узком экране): панель «Как мы учимся» с лесенкой и «Мне неприятно» открывается
              шторкой. На десктопе она та же панель оверлеем справа. */}
          {isChildScreen && activeSession && !childTimeUp && !childRulesBlocked && !featurePageOpen && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', padding: `${SP.xs}px ${SP.lg}px 0`, flexShrink: 0 }}>
              <Button size="xs" variant="ghost" leftIcon={<Lightbulb size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={() => setChildPanelOpen(true)}>
                Как мы учимся
              </Button>
            </div>
          )}
          {/* Центр (чат/задача/…) — СОСЕД страницы фичи, а не новая ветка тернарника:
              при открытой странице прячется display:none, чтобы ChatPanel (стрим хода
              и черновик композера) пережил переход и возврат (Ф2.3). Общий паттерн
              с десктопом — FeatureCenter (не копипаста). */}
          <FeatureCenter open={featurePageOpen} featureId={openFeatureId} projectId={project.id} projectOwnerId={project.ownerId ?? null} isMobile={isMobile} onBack={handleFeatureBack} onOpenFile={handleOpenFileFromFeature} yielded={pageYieldsToFile}>
            {leftTab === 'tools'
              ? <ToolsPaneView {...toolsPaneProps} onBack={() => setMobileView('sidebar')} />
              : personasMode
              ? ((selectedPersonaId || personaCreating)
                  ? <ProjectPersonaPane project={project} personaId={personaCreating ? null : selectedPersonaId} creating={personaCreating} initialView={pendingPersonaView} onOpenChat={handleOpenPersonaChat} onSelectPersona={handlePersonaSelectAfterCreate} onCleared={handlePersonaCleared} onBack={handlePersonaCleared} />
                  : <TeamCommandCenter project={project} onOpenPersona={handlePersonaSelect} onNewPersona={handlePersonaNew} onOpenSession={handleOpenPersonaChat} onOpenSessionById={handleOpenTaskSession} />)
              : tasksMode
              ? (selectedTask
                  ? <TaskDetailsPane key={selectedTask.id} task={selectedTask} project={project} isMobile startInEdit={selectedTask.id === autoEditTaskId} onBack={backFromTask} onOpenSession={handleOpenTaskSession} onOpenFile={handleOpenFileFromTree} onDeleted={backFromTask} />
                  : showProjectBoard
                  ? ProjectBoardArea
                  : <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: C.textMuted, fontSize: 14 }}>Выберите задачу</div>)
              : activeSession
              ? (
                // Детская проводка (Ф1f): те же пропы, что десктопу через DesktopWorkspace, —
                // мобильная ветка рисует ChatPanel сама (точка названа в отчёте Ф1j)
                // onOpenTaskAside — как у десктопа: строка «Фича» в поповере бейджа штаба
                // (B3D2) открывает эпик и на мобильной ширине (стек задач, TaskDetailsPane)
                <ChatPanel session={activeSession} project={project} onOpenFile={handleOpenFileFromChat} onOpenReader={handleOpenReader} onOpenTaskAside={handleOpenTaskAside} pendingMessage={pendingMessage} onPendingMessageSent={() => setPendingMessage(undefined)} onSessionUpdated={handleSessionUpdated} onProjectUpdated={handleProjectUpdated} onSubjectsChanged={pushSubjectsChanged} isMobile={isMobile} onBack={backFromChat} onWorkflowRunning={handleWorkflowRunning} skills={composerSkills} agents={skillsData?.agents} attachedFiles={attachedFiles} onAttachedFilesChange={setAttachedFiles} onChatDeleted={handleClearSession} contextBar={contextChipsMobile} availableChatIds={availableSessionIds} childFeatures={childProps?.features} childFeedKinds={childProps?.feedKinds} childHeader={childProps?.header} issueReturnSink={chatIssueReturnRef}
                  // Ч1: карман проекта по тапу на название, «Панели» с бейджем изменений —
                  // та же шторка П1 (openPanelSheet), счётчик тот же, что у рельсы
                  pocket={{ projectName: project.name, projectId: project.id, sessions, features: featureIndex.features, onSelectChat: handleSelectSession }}
                  // Ч4: из чата — рельса чата (Контекст вместо Команды)
                  onOpenPanels={() => openPanelSheet({ fromChat: true })}
                  panelsBadge={sheetChangesCount}
                />
              )
              : NoSession
            }
          </FeatureCenter>
        </div>
        {/* Ребёнку «время вышло» (Г27-д2: тот же уровень, что в десктопной ветке — контентная
            зона, а не центр): заставка на всю контентную зону под шапкой — ни чата, ни панели
            уроков под ней быть не должно; на 360 при виде «сайдбар» центр скрыт, и оверлей
            внутри центра был невидим вовсе */}
        {isChildScreen && childTimeUp && childEff && (
          <div data-testid="child-timeup-overlay" style={{ position: 'absolute', inset: 0, zIndex: CHILD_OVERLAY_Z, display: 'flex', overflowY: 'auto', background: C.bgMain }}>
            <ChildTimeUpScreen status={childEff} minutesToday={childEff.minutesToday} />
          </div>
        )}
        {/* Экран причины (Г27): ворота закрыты не отсутствием согласия, а тем, что
            называет статус — общего текста ворот здесь нет */}
        {isChildScreen && childRulesBlocked && childEff && (
          <div data-testid="child-rules-blocked" style={{ position: 'absolute', inset: 0, zIndex: CHILD_OVERLAY_Z, display: 'flex', overflowY: 'auto', background: C.bgMain }}>
            <ChildRulesBlocked status={childEff} reason={childRulesBlocked} />
          </div>
        )}
        {/* Отказ ворота правил (доработка ревью 1f80483c): тот же слот — под закрытыми
            воротами работы с уроком нет, и отказ не должен быть тишиной. Г27: текст —
            причина из 409 (code/message), не общий на все причины */}
        {isChildScreen && childRulesGate && rulesStartInfo && (
          <div data-testid="child-rules-error" style={{ position: 'absolute', inset: 0, zIndex: CHILD_OVERLAY_Z, display: 'flex', overflowY: 'auto', background: C.bgMain }}>
            <ChildRulesError info={rulesStartInfo} busy={rulesStarting} onRetry={requestRulesStart} />
          </div>
        )}
        {/* Просмотр файла — FileViewer имеет свою шапку. Файл/ридер — СОСЕДЫ контейнера
            центра (не его дети): при открытой странице прячутся display:none (без
            размонтирования — состояние файла/ридера сохраняется для Esc), иначе на 360
            страница и файл делили экран 50/50 (MAJOR-2). */}
        {openFile && (
          <div style={{ flex: 1, overflow: 'hidden', display: pageOnTop ? 'none' : 'block', position: 'relative' }}>
            <FileViewer project={project} filePath={openFile} isMobile onClose={backFromFile} initialTab={openFileDiffMode ? 'diff' : undefined} gitStagePath={gitStagePath ?? undefined} scrollToLine={scrollToLine} onOpenFile={handleOpenDocLink} scrollToAnchor={scrollToAnchor} onFileBack={handleFileBack} onFileForward={handleFileForward} canFileBack={canFileBack} canFileForward={canFileForward} changedBy={gitState.changedBy.get(openFile ?? '')} onOpenChat={handleOpenTaskSession} sessionId={openFileSessionId} taskId={openFileTaskId} branch={openFileBranch} backLabel={pageYieldsToFile ? 'К фиче' : undefined} />
            {/* Q0д (дефект 2): плашка «Вернуться в чат» внизу экрана файла. Монтируется
                всегда, но рисуется только при живом билете возврата этого чата
                (findReturnTicket внутри ReturnToChatChip): прямой ссылкой на файл без
                чата плашки нет. Тап — возврат В ЧАТ напрямую (returnToChatFromScreen),
                позиция читателя восстановится useChatScroll по билету */}
            <div style={{ position: 'absolute', left: 0, right: 0, bottom: SP.lg, display: 'flex', justifyContent: 'center', zIndex: Z.floatWindow, pointerEvents: 'none' }}>
              <div style={{ pointerEvents: 'auto' }}>
                <ReturnToChatChip sessionId={openFileSessionId ?? activeSession?.id ?? ''} onReturn={returnToChatFromScreen} />
              </div>
            </div>
          </div>
        )}
        {/* Ридер ссылок из контекста чата (П6) — экран во весь телефон: шапка 56
            с доменом и временем чтения, «размер текста», следующая ссылка строкой 48.
            Таббара нет: маршрут #/reader/{url} в HIDE_TABBAR (инвариант Ф3) */}
        {readerOpenMobile && (
          <div style={{ flex: 1, overflow: 'hidden', display: featurePageOpen ? 'none' : 'flex', flexDirection: 'column' }}>
            <ReaderMobileScreen state={reader.state} actions={reader.actions} onClose={closeReaderMobile} />
          </div>
        )}
        {/* Конец контентной зоны: экраны состояния ребёнка — её дети (Г27-д2) */}
        </div>
        {/* Просмотр коммита из git-«Истории» */}
        {!openFile && openCommitSha && mobileView === 'chat' && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 800, display: 'flex' }}>
            <GitCommitView project={project} sha={openCommitSha} initialPath={openCommitFile} onClose={closeCommitView} isMobile />
          </div>
        )}
        {/* Документ «Граф зависимостей» — на весь экран, как открытый файл/коммит */}
        {!openFile && graphOpen && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 800, display: 'flex', background: C.bgMain }}>
            <CodeGraphDocument projectId={project.id} isMobile onClose={handleGraphClose} onOpenFile={handleOpenFileFromTree} onBuild={handleGraphBuild} />
          </div>
        )}
        {/* Документ «Архитектура» — там же и так же, как граф */}
        {!openFile && archOpen && archEnabled && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 800, display: 'flex', background: C.bgMain }}>
            {archDoc?.render?.({ projectId: project.id, projectName: project.name, isMobile: true, onClose: handleGraphClose, onShowFile: handleOpenFileFromTree })}
          </div>
        )}
        {/* П6: документ и «История решений» — экраны-оверлеи контентной зоны (как граф).
            Таббара у документа нет по маршруту #/doc/{path} в HIDE_TABBAR (инвариант Ф3);
            у паспортов таббар остаётся (спека П6: «dossier» — с таббаром) */}
        {mobileDoc && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 800, display: 'flex', background: C.bgMain }}>
            <DocMobileScreen
              project={project}
              path={mobileDoc}
              onBack={closeDocScreen}
              onOpenDossiers={p => openDossierScreen(p)}
              onOpenFile={p => { setMobileDoc(null); handleOpenFileFromTree(p); }}
              onNavigate={p => setMobileDoc(p)}
              // «В чат (вложением)»: тот же обработчик, что десктопной панели
              // (вызов docs ниже) — без пропа пункт меню не рисуется вовсе
              onAttachToChat={handleAttachToChat}
            />
          </div>
        )}
        {dossierScreen && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 800, display: 'flex', background: C.bgMain }}>
            <DossierMobileScreen
              project={project} auth={auth}
              activeFilePath={dossierScreen.file}
              chatExcludedFromDossiers={!!activeSession?.excludeFromDossiers}
              onBack={closeDossierScreen}
              // Уход из досье снимает и документ под оверлеем: досье могло открыться
              // ПОВЕРХ документа (кнопка шапки «История решений по файлу»), и без
              // setMobileDoc(null) непрозрачный doc-оверлей (zIndex 800) остаётся
              // поверх чата/задачи/коммита (R-П6 major 2). «Назад» (closeDossierScreen)
              // возвращает в документ — там это намеренно
              onOpenChat={s => { setDossierScreen(null); setMobileDoc(null); handleOpenTaskSession(s); }}
              onOpenTask={id => { setDossierScreen(null); setMobileDoc(null); handleOpenDossierTask(id); }}
              onOpenCommit={(sha, path) => { setDossierScreen(null); setMobileDoc(null); handleOpenCommit(sha, path); }}
            />
          </div>
        )}
        {columnsDialogEl}
        {showModelsSpend && <ModelsSpendModal onClose={() => setShowModelsSpend(false)} />}
        {/* «Локальные модели» — шторка (Modal = bottom-sheet на мобиле): открывается
            из меню «Ещё»; панель сама рисует переключатель «LLM · Медиа» в теле */}
        {localModelOpen && localModelVisible && localModelRender && (
          <Modal title="Ферма" onClose={() => setLocalModelOpen(false)}>
            {localModelRender({ projectId: project.id, sessionId: activeSessionId ?? null, isMobile: true, onClose: () => setLocalModelOpen(false) })}
          </Modal>
        )}
        {/* «Гигиена диска» (S5) — окно во весь экран из меню «Ещё»: на мобиле
            рельсы нет, этот пункт — единственный вход. Тело окна само рисует
            шапку (fullscreen-модалка), внешней обёртки Modal здесь нет */}
        {hygieneOpen && hygieneVisible && hygieneRender && (
          hygieneRender({ projectId: project.id, sessionId: activeSessionId ?? null, isMobile: true, onClose: () => setHygieneOpen(false) })
        )}
        {/* П8: на телефоне настройки — экран со своим «назад» (screens-project.md `psettings`).
            Десктопная модалка EditDialog рендерится в десктопной ветке ниже; ветка !isMobile
            здесь была мёртвой (дубль) — убрана (хвост M1). */}
        {editProjectOpen && isMobile && (
          <ProjectSettingsScreen
            project={projectForEdit}
            onClose={closeProjectSettings}
            onProjectUpdated={handleProjectUpdated}
            onDeleted={() => { closeProjectSettings(); onGoToProjects(); }}
          />
        )}
        {/* П1 + M2-S0 (K3): шторка панелей — MobilePanelSheet с набором резолвера
            (K1) и телами реестра (K2). Панель/высота/папка помнятся по области
            (panelSheetState: project:{id}); из чата — рельса чата (Ч4) */}
        {panelSheetOpen && (
          <MobilePanelSheet
            entries={sheetFromChat ? mobileChatEntries : mobileProjectEntries}
            railKeys={mobileRailKeys(
              { kind: 'project', project, session: activeSession, fromChat: sheetFromChat, childSurface },
              sheetFromChat ? mobileChatEntries : mobileProjectEntries,
            )}
            mode={sheetMode}
            onMode={setSheetMode}
            panel={sheetPanel}
            onPanel={k => {
              // П6: «История решений» из каталога «Все панели» — экран, а не панель
              if (k === 'dossiers') { openDossierScreen(null); return; }
              // K2 (путь 11): модалки каталога (Ферма/Гигиена) ведут В ту же модалку
              // меню «⋯ Ещё» — тем же гейтом isAvailable, а не в тело шторки
              if (MOBILE_MODAL_KEYS.includes(k)) {
                if (k === 'localModel' && localModelVisible) setLocalModelOpen(true);
                else if (k === 'hygiene' && hygieneVisible) setHygieneOpen(true);
                return;
              }
              // K4: сессионная панель пишется с чатом — в другом чате не восстановится
              setPanelSheet(project.id, { panel: k, sessionId: SESSION_PANEL_KEYS.includes(k) ? activeSession?.id ?? null : null });
              setSheetPanel(k);
            }}
            onClose={closePanelSheet}
            badges={railBadges}
            defaultHeight={getPanelSheet(project.id).height}
            onHeightChange={h => setPanelSheet(project.id, { height: h })}
            renderBody={renderSheetPanelBody}
          />
        )}
        {/* П5: мобильные экраны «Изменений» — дифф файла и форма коммита (без таббара:
            маршруты #/diff и #/commit в HIDE_TABBAR). Закрытие возвращает шторку на ту же
            панель (механика panelSheetReturn, как у closeCommitView/backFromFile) */}
        {mobileDiff && (
          <MobileDiffScreen
            projectId={project.id}
            path={mobileDiff.path}
            staged={mobileDiff.staged}
            statusLabel={mobileDiff.statusLabel}
            onClose={() => {
              setMobileDiff(null);
              if (panelSheetReturn) { setPanelSheetReturn(false); setPanelSheetOpen(true); }
            }}
          />
        )}
        {mobileCommit && (
          <MobileCommitScreen
            project={project}
            onClose={() => {
              setMobileCommit(false);
              if (panelSheetReturn) { setPanelSheetReturn(false); setPanelSheetOpen(true); }
            }}
          />
        )}
        {/* Детские слоты мобильной ветки: опрос времени (мостик без графики), панель
            «Как мы учимся» шторкой, ворота правил до первого входа */}
        {isChildScreen && <ChildStatusBridge onSnapshot={setChildSnap} />}
        {isChildScreen && childPanelOpen && activeSession && (
          <Modal title="Как мы учимся" onClose={() => setChildPanelOpen(false)}>
            <ChildHintsPanel step={0} sessionId={activeSession.id} />
          </Modal>
        )}
        {rulesBrief && (
          <ChildRulesOnboarding
            open
            mode="agree"
            rules={rulesBrief}
            onAgreed={() => { rulesReqRef.current += 1; setAgreedLocal(true); setRulesBrief(null); }}
            onClose={() => { rulesReqRef.current += 1; setRulesDeclined(true); setRulesBrief(null); }}
          />
        )}
      </PageCanvas>
    );
  }

  return (
    <PageCanvas project={project}>
      {isChildScreen ? (
        /* Ребёнку хаб-хедер не показываем: хаб-разделов у него нет (все — 403), а его
           слоты — время и выход — держит эта полоса (как ChildHeader прежней оболочки).
           При «время вышло» и воротах правил плашки нет: состояния говорят свои экраны. */
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: SP.sm, padding: `${SP.sm}px ${SP.xl}px`, flexShrink: 0 }}>
          {childEff && !childTimeUp && !childRulesGate && (
            <ChildTimeBadge status={childEff} totalMinutes={childEff.dailyMinutes} />
          )}
          {activeSession && !childTimeUp && !childRulesGate && !childRulesBlocked && (
            <Button size="xs" variant="ghost" leftIcon={<Lightbulb size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={() => setChildPanelOpen(v => !v)}>
              Как мы учимся
            </Button>
          )}
          {/* Слой выше оверлеев состояния (CHILD_MENU_Z): карточка «Выйти» остаётся
              кликабельной при открытом оверлее (дефект 188ec9ad) */}
          <div style={{ position: 'relative', flexShrink: 0, zIndex: CHILD_MENU_Z }}>
            {/* Тач-цель 40px и здесь (L5 аудита 21.11 → Г11, дефект 034360be): раньше
                size='lg' был только в мобильной «Меню» (выше), на 768/1280 кнопка
                оставалась md=32 — та же ошибка в десктопной/планшетной ветке */}
            <IconButton size="lg" ariaLabel="Меню" onClick={() => setChildMenuOpen(v => !v)}>
              <User size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </IconButton>
            {childMenuOpen && (
              <Menu onClose={() => setChildMenuOpen(false)} minWidth={160}>
                <MenuItem icon={<LogOut size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />} label="Выйти" onClick={() => { setChildMenuOpen(false); onLogout(); }} />
              </Menu>
            )}
          </div>
        </div>
      ) : (
        /* Единый верхний хаб-хедер на всю ширину (симметрия с разделом «Чаты») */
        <HubHeader value="projects" onTab={onSwitchHub} auth={auth} onLogout={onLogout} project={projectForEdit} onOpenProjectSettings={openProjectSettings} onOpenMembers={openMembersSettings} />
      )}

      {/* Мягкое приглашение к знакомству с проектом (фича default-personas-onboarding).
          Появляется между HubHeader и DesktopWorkspace как горизонтальная полоска,
          DesktopWorkspace под ней получает оставшуюся высоту через flex:1.
          Ребёнку — никогда (доработка ревью 1f80483c): «Разложить проект по полочкам?»
          и плашка участника — взрослый флоу, у экрана-предмета ему не место. */}
      {!isChildScreen && (
        <>
          <OwnerSettingsNotice project={projectForEdit} revoked={accessRevoked} onGoHome={() => onSwitchHub('home')} />
          <ProjectIntroCard
            projectId={project.id}
            projectName={project.name}
            projectOwnerId={project.ownerId}
            defaultPersonaId={projectDefaultId}
            presetKey={project.presetKey}
            introState={project.introState}
            isMobile={isMobile}
            onProjectUpdated={handleProjectUpdated}
          />
          {/* В4 (слияние с master): карточка назначения руководителя — ветка
              «нет руководителя» (знакомство отклонено сервером). Гейт — внутри
              LeadCard. Карточка «Руководитель готов» не показывается никогда
              (решение Андрея 10.12): подсказку оставляет IntroDoneStrip. */}
          <LeadCard
            projectId={project.id}
            projectOwnerId={project.ownerId}
            defaultPersonaId={projectDefaultId}
            presetKey={project.presetKey}
            introState={project.introState}
            isMobile={isMobile}
          />
          {/* Строка-итог «Проект готов к работе» (Ф2) — рядом с баннером знакомства */}
          <IntroDoneStrip project={project} isMobile={isMobile} onOpenTeam={handleShowTeam} />
        </>
      )}

      {/* Тело: сайдбар + контент. position:relative — чтобы drawer/overlay легли под хедер.
          overflow — clip с запасом, а не hidden: тени островов и попапа-превью панели
          выходят за верхнюю кромку тела, и hidden срезал их ровной полосой под шапкой.
          Запас берёт только тени: сам контент по-прежнему обрезается по границе.
          40px — по модальной тени попапа (разлёт 60 при сдвиге 24 → вверх ~36). */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'clip', overflowClipMargin: 40, position: 'relative' }}>

      {/* Тело десктопа и планшета: рельсы панелей по краям, центр между ними */}
        <DesktopWorkspace
          isTablet={isTablet}
          onProjectUpdated={handleProjectUpdated}
          onSubjectsChanged={pushSubjectsChanged}
          // Показ страницы гейтится по флагу: при выключенном передаём null (open=false),
          // чтобы DesktopWorkspace/FeatureCenter не рисовали страницу (dark launch).
          openFeatureId={featurePageOpen ? openFeatureId : null}
          // seq событий «открыли» (монотонный счётчик этой страницы): центр показывает
          // то, что открыто последним — страницу фичи или файл (DesktopWorkspace).
          featureOpenedAt={featureOpenedAt}
          fileOpenedAt={fileOpenedAt}
          onFeatureBack={handleFeatureBack}
          project={project}
          projectForEdit={projectForEdit}
          onOpenWall={() => onSwitchHub('wall')}
          railBadges={(() => {
            // Точки подсистем подмешиваются в месте передачи (не в useMemo
            // railBadges): базовые счётчики не должны пересобираться на каждый
            // тик опроса. «Гигиена» (S5) — с тоном точки в строке подсказки
            let rb = railBadges;
            if (hygieneBadge) rb = { ...rb, hygiene: hygieneBadge };
            if (localModelBadge) rb = { ...rb, localModel: localModelBadge };
            return rb;
          })()}
          allowedKeys={allowedKeys}
          // Детская проводка (Ф1j): один проп-объект — его части доходят до композера,
          // ленты, шапки и дока. Без него (взрослый экран) — undefined, поведение как раньше.
          child={childProps}
          onOpenProjectSettings={openProjectSettings}
          activeSession={activeSession}
          onSelectSession={handleSelectSession}
          onSessionUpdated={handleSessionUpdated}
          // N1: тот же колбэк, что у мобильной раскладки (SessionList:2030) — иначе на
          // десктопе sessions пуст.
          onSessionsListChanged={handleSessionsListChanged}
          onCreateSession={handleCreateSession}
          onClearSession={handleClearSession}
          creatingSession={creatingSession}
          workflowRunningFor={workflowRunningFor ?? undefined}
          pendingMessage={pendingMessage}
          onPendingMessageSent={() => setPendingMessage(undefined)}
          onWorkflowRunning={handleWorkflowRunning}
          skills={composerSkills}
          agents={skillsData?.agents}
          attachedFiles={attachedFiles}
          onAttachedFilesChange={setAttachedFiles}
          openFile={openFile}
          openFileSessionId={openFileSessionId}
          openFileTaskId={openFileTaskId}
          openFileBranch={openFileBranch}
          onOpenFileFromFeature={handleOpenFileFromFeature}
          openFileDiffMode={openFileDiffMode}
          gitStagePath={gitStagePath}
          fileFullscreen={fileFullscreen}
          onToggleFullscreen={handleToggleFileFullscreen}
          onOpenDocLink={handleOpenDocLink}
          scrollToAnchor={scrollToAnchor}
          onFileBack={handleFileBack}
          onFileForward={handleFileForward}
          canFileBack={canFileBack}
          canFileForward={canFileForward}
          changedBy={gitState.changedBy}
          openCommitSha={openCommitSha}
          openCommitFile={openCommitFile}
          onCloseCommit={closeCommitView}
          onOpenFileFromChat={handleOpenFileFromChat}
          onCloseFile={backFromFile}
          readerState={reader.state}
          readerActions={reader.actions}
          selectedTask={selectedTask}
          taskAside={taskAside}
          onOpenTaskAside={handleOpenTaskAside}
          autoEditTaskId={autoEditTaskId}
          onOpenTaskSession={handleOpenTaskSession}
          onOpenFileFromTree={handleOpenFileFromTree}
          onCloseTask={backFromTask}
          selectedPersonaId={selectedPersonaId}
          personaCreating={personaCreating}
          onOpenPersonaChat={handleOpenPersonaChat}
          availableChatIds={availableSessionIds}
          onPanelUserClose={k => markGenPanelDismissed(activeSessionId, k)}
          pluginPanelMeta={pluginPanelMeta}
          onPersonaSelectAfterCreate={handlePersonaSelectAfterCreate}
          onPersonaCleared={handlePersonaCleared}
          teamCenterOpen={teamCenterOpen}
          onCloseTeamCenter={() => setTeamCenterOpen(false)}
          teamCenterArea={<TeamCommandCenter project={project} onOpenPersona={handlePersonaSelect} onNewPersona={handlePersonaNew} onOpenSession={handleOpenPersonaChat} onOpenSessionById={handleOpenTaskSession} onClose={() => setTeamCenterOpen(false)} />}
          boardOpen={projectBoard}
          boardArea={ProjectBoardArea}
          previewOpen={!!ccActivePreview}
          previewArea={ccActivePreview ? <PreviewView service={ccActivePreview} projectId={project.id} onStop={stopService} onClose={() => setActivePreviewId(null)} services={previewServices} /> : null}
          onClosePreview={() => setActivePreviewId(null)}
          graphOpen={graphOpen || (archOpen && archEnabled)}
          graphArea={archOpen && archEnabled
            ? archDoc?.render?.({ projectId: project.id, projectName: project.name, isMobile: false, onClose: handleGraphClose, onShowFile: handleOpenFileFromTree })
            : <CodeGraphDocument projectId={project.id} isMobile={false} onClose={handleGraphClose} onOpenFile={handleOpenFileFromTree} onBuild={handleGraphBuild} />}
          onOpenReader={handleOpenReader}
          panels={{
            files: <FileExplorer project={project} activeFilePath={openFile} isMobile={false} onOpenFile={handleOpenFileFromTree} onAddToKnowledge={handleAddToKnowledge} onAddFolderToKnowledge={handleAddFolderToKnowledge} onRemoveFromKnowledge={handleRemoveFromKnowledge} indexedFileNames={indexedFileNames} indexingFiles={indexingFiles} indexingFolders={indexingFolders} onAttachToChat={activeSession && !fileFullscreen ? handleAttachToChat : undefined} onOpenDossiers={handleOpenDossiers} />,
            knowledge: <KnowledgePanel project={project} isMobile={false} />,
            // Документация проекта: превью и навигация — в панели, крупное чтение —
            // «развернуть» тем же путём, что открываются остальные файлы
            docs: <DocsPanel project={project} onOpenFile={handleOpenFileFromTree} onAttachToChat={handleAttachToChat} activeFilePath={openFile} onCloseFile={backFromFile} />,
            // Заметки ТЕКУЩЕГО проекта (notes/ репы) — клик открывает в центре тем же
            // путём, что файлы (FileViewer для notes/**.md рендерит NoteView).
            // Гейт подсистемы: при выключенной notes контент не передаём — PanelZone
            // по keyAvailable вернёт false и кнопка в рельсе не появится (см.
            // useSubsystem в начале компонента).
            ...(notesEnabled && notesPanel ? {
              notes: notesPanel.render?.({ projectId: project.id, activeFilePath: openFile, onOpenFile: handleOpenFileFromTree }),
            } : {}),
            // «История решений» (change-dossiers, этап 1): гейт по флагу — внутри самой
            // панели (мокап требует видимый вход даже при выключенной фиче — она сама
            // показывает empty-state с кнопкой «Открыть настройки»)
            dossiers: <DossierHistoryPanel project={project} auth={auth} activeFilePath={openFile ?? openCommitFile} chatExcludedFromDossiers={!!activeSession?.excludeFromDossiers} onOpenChat={handleOpenTaskSession} onOpenTask={handleOpenDossierTask} onOpenCommit={handleOpenCommit} />,
            changes: <GitChangesRail project={project} onOpenDiff={handleOpenGitDiff} onOpenFile={handleOpenFileFromTree} onOpenCommit={handleOpenCommit} activeFilePath={openFile ?? openCommitFile} activeCommitSha={openCommitSha} onCommit={handleCommitVia} onScopeChange={clearCenterToChat} changedBy={gitState.changedBy} />,
            tasks: <TasksPanel project={project} selectedTaskId={selectedTaskId} onSelect={handleSelectTask} isMobile={false} boardMode={projectBoard} onBoardMode={handleProjectBoard} onEditColumns={openColumnsEditor} groupTab={projectGroupTab} onGroupTab={setProjectGroupTab} filters={taskListFilters} onFilters={setTaskListFilters} />,
            team: <ProjectPersonasPanel project={project} selectedId={personaCreating ? null : selectedPersonaId} onSelect={handlePersonaSelect} onNew={handlePersonaNew} onShowTeam={() => { handlePersonaCleared(); setTeamCenterOpen(true); }} teamActive={teamCenterOpen && !selectedPersonaId && !personaCreating} />,
            graph: <CodeGraphPanel projectId={project.id} graphOpen={graphOpen} onEnsureGraphOpen={ensureGraphOpen} onCollapseGraph={handleGraphClose} onOpenFile={handleOpenFileFromTree} onBuild={handleGraphBuild} />,
            // «Архитектура» за флагом: без контента кнопки в рельсе нет (keyAvailable)
            ...(archEnabled ? {
              arch: archPanel?.render?.({ projectId: project.id, archOpen, onEnsureOpen: ensureArchOpen, onCollapse: handleGraphClose }),
            } : {}),
            // Навыки и агенты рабочей папки. onChanged кладёт свежий состав в тот же
            // skillsData, откуда композер берёт «/»-команды: установка навыка в панели
            // видна в подсказке сразу, без перезагрузки страницы
            skills: <SkillsPanel projectId={project.id} project={project} onChanged={setSkillsData} />,
            // Терминал и сервисы локального проекта — у агента устройства: до его ответа гейт
            // показывает состояние связи (серверному проекту гейт прозрачен)
            terminal: <DeviceAgentGate project={project}><TerminalPanelContent terminals={terminals} activeTerminalId={activeTerminalId} onSelect={handleSelectTerminal} onCreate={handleCreateTerminal} onStop={handleStopTerminal} onActivity={setTerminalBusy} /></DeviceAgentGate>,
            preview: <DeviceAgentGate project={project}><PreviewPanelContent projectId={project.id} project={project} services={previewServices} activePreviewId={activePreviewId} onSelect={handleSelectPreview} onStart={startService} onStop={stopService} onRefresh={refreshServices} /></DeviceAgentGate>,
            video: <VideoPanel />,
            // S5: у каждой панели плагина — СВОЯ карточка (ключ plugin:{...}), а не один
            // общий слот pluginPanels. Карточки строятся в pluginPanelTargets (выше):
            // пустой список плагинов — ни одной карточки (гейт V5: нет плагинов — нет панелей).
            ...(pluginPanelEntries as Partial<Record<PanelKey, ReactNode>>),
            ...(activeSession ? {
              chatContext: <ContextPanelHost session={activeSession} project={project}
                onClose={() => { markGenPanelDismissed(activeSessionId, 'chatContext'); closePanelKey('chatContext'); }} />,
            } : {}),
            ...Object.fromEntries(panelDefs.flatMap(d => (
              d.name && keyAllowed(d.name as PanelKey, allowedKeys) && d.render && (d.action?.isAvailable?.(project.id) ?? true)
                ? [[d.name, d.render({ projectId: project.id, sessionId: activeSessionId ?? null, isMobile: false, onClose: () => { markGenPanelDismissed(activeSessionId, d.name!); closePanelKey(d.name as PanelKey); } })]]
                : []
            ))),
          }}
        />

        {/* Ребёнку «время вышло» (слот центра прежней оболочки): заставка на всё тело экрана —
            ни чата, ни панелей под ней быть не должно; рельсы остаются в DOM под заставкой */}
        {isChildScreen && childTimeUp && childEff && (
          <div data-testid="child-timeup-overlay" style={{ position: 'absolute', inset: 0, zIndex: CHILD_OVERLAY_Z, display: 'flex', overflowY: 'auto', background: C.bgMain }}>
            <div style={{ flex: 1, minWidth: 0, display: 'flex' }}>
              <ChildTimeUpScreen status={childEff} minutesToday={childEff.minutesToday} />
            </div>
          </div>
        )}
        {/* Экран причины (Г27): тот же слот, что у «время вышло» — под закрытыми воротами
            работы с уроком нет, и причина называется, а не сводится к общему тексту */}
        {isChildScreen && childRulesBlocked && childEff && (
          <div data-testid="child-rules-blocked" style={{ position: 'absolute', inset: 0, zIndex: CHILD_OVERLAY_Z, display: 'flex', overflowY: 'auto', background: C.bgMain }}>
            <div style={{ flex: 1, minWidth: 0, display: 'flex' }}>
              <ChildRulesBlocked status={childEff} reason={childRulesBlocked} />
            </div>
          </div>
        )}
        {/* Отказ ворота правил (доработка ревью 1f80483c): тот же слот, что у «время вышло» —
            под закрытыми воротами работы с уроком нет, и отказ не должен быть тишиной.
            Г27: текст — причина из 409 (code/message), не общий на все причины */}
        {isChildScreen && childRulesGate && rulesStartInfo && (
          <div data-testid="child-rules-error" style={{ position: 'absolute', inset: 0, zIndex: CHILD_OVERLAY_Z, display: 'flex', overflowY: 'auto', background: C.bgMain }}>
            <div style={{ flex: 1, minWidth: 0, display: 'flex' }}>
              <ChildRulesError info={rulesStartInfo} busy={rulesStarting} onRetry={requestRulesStart} />
            </div>
          </div>
        )}
        {/* «Как мы учимся» (прежний оверейл-панель оболочки, та же ширина 300): лесенка
            подсказок и «Мне неприятно». На планшете и телефоне — та же панель шторкой Modal */}
        {isChildScreen && childPanelOpen && activeSession && !isTablet && !childTimeUp && (
          <div style={{ position: 'absolute', top: 0, right: 0, bottom: 0, width: HINTS_PANEL_W, zIndex: CHILD_HINTS_Z }}>
            <Island style={{ height: '100%', boxShadow: SHADOW.peek }}>
              <IslandHeader title="Как мы учимся" icon={<Lightbulb size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />} />
              <div style={{ overflowY: 'auto' }}>
                <ChildHintsPanel step={0} sessionId={activeSession.id} />
              </div>
            </Island>
          </div>
        )}
      </div>

      {columnsDialogEl}
      {showModelsSpend && <ModelsSpendModal onClose={() => setShowModelsSpend(false)} />}
      {editProjectOpen && (
        <EditDialog
          project={projectForEdit}
          onSuccess={updated => { setProjectForEdit(updated); closeProjectSettings(); }}
          onIconUpdated={setProjectForEdit}
          onProjectUpdated={handleProjectUpdated}
          openMembers={editMembersOpen}
          onClose={closeProjectSettings}
        />
      )}
      {/* Детские слоты десктопной ветки: опрос времени (мостик без графики), панель
          «Как мы учимся» на планшете — шторкой, ворота правил до первого входа */}
      {isChildScreen && <ChildStatusBridge onSnapshot={setChildSnap} />}
      {isChildScreen && childPanelOpen && activeSession && isTablet && !childTimeUp && (
        <Modal title="Как мы учимся" onClose={() => setChildPanelOpen(false)}>
          <ChildHintsPanel step={0} sessionId={activeSession.id} />
        </Modal>
      )}
      {rulesBrief && (
        <ChildRulesOnboarding
          open
          mode="agree"
          rules={rulesBrief}
          onAgreed={() => { rulesReqRef.current += 1; setAgreedLocal(true); setRulesBrief(null); }}
          onClose={() => { rulesReqRef.current += 1; setRulesDeclined(true); setRulesBrief(null); }}
        />
      )}
    </PageCanvas>
  );
}

// ===== П1 волны мобильного редизайна: внутренние компоненты проекта =====

// Шапка 56 (screens-project.md, экран «Обзор»): назад, значок, имя и ветка, поиск,
// «Панели» с бейджем изменений. Пилюли вкладок ушли — имя получает всю ширину:
// «qa3…» короткого имени больше не режется (ellipsis остаётся для физически
// не влезающего длинного имени).
function ProjectMobileHeader({ project, branch, section, onSection, onBack, onSearch, onPanels, changesCount }: {
  project: Project;
  branch: string | null;
  section: ProjectSection;
  onSection: (s: ProjectSection) => void;
  onBack: () => void;
  onSearch: () => void;
  onPanels: () => void;
  changesCount: number;
}) {
  return (
    <>
      <div style={{ height: 56, display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px 0 4px' }}>
        <BackButton isMobile onClick={onBack} title={project.name} ariaLabel="К проектам" />
        <ProjectIcon project={project} size={32} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: FS.md, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.2 }}>{project.name}</div>
          {branch && <div style={{ fontSize: FS.xs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.3 }}>{branch}</div>}
        </div>
        <IconButton isMobile size="md" tone="muted" ariaLabel="Поиск" onClick={onSearch}>
          <Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </IconButton>
        <span style={{ position: 'relative', flexShrink: 0 }}>
          <IconButton isMobile size="md" tone="muted" ariaLabel="Панели" onClick={onPanels}>
            <LayoutGrid size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </IconButton>
          {changesCount > 0 && <CountBadge value={changesCount} tone="muted" />}
        </span>
      </div>
      {/* Сегменты «Обзор · Чаты · Фичи · Задачи»: смена на месте, стек не растёт */}
      <div style={{ padding: '2px 12px 10px', borderTop: `1px solid ${C.borderLight}` }}>
        <InlineSegmented<ProjectSection> full isMobile value={section} onChange={onSection} options={[
          { value: 'overview', label: 'Обзор', title: 'Обзор' },
          { value: 'chats', label: 'Чаты', title: 'Чаты' },
          { value: 'features', label: 'Фичи', title: 'Фичи' },
          { value: 'tasks', label: 'Задачи', title: 'Задачи' },
        ]} />
      </div>
    </>
  );
}

// Строка 56 «Обзора» (макет .row.r56): точка-статус, название, подпись справа/снизу.
function ProjectOverviewRow({ dot, title, subtitle, badge, onClick }: {
  dot?: string;
  title: string;
  subtitle?: string | null;
  badge?: string;
  onClick: () => void;
}) {
  return (
    <PressableArea onPress={onClick} style={{
      display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 56, padding: '8px 10px',
      borderRadius: R.lg, width: '100%',
    }}>
      {dot && <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot, flexShrink: 0 }} />}
      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
        <span style={{ fontSize: FS.md, color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{title}</span>
        {subtitle && <span style={{ fontSize: FS.xs, color: C.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{subtitle}</span>}
      </span>
      {badge && <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.warning, flexShrink: 0 }}>{badge}</span>}
    </PressableArea>
  );
}

// Карточка-секция «Обзора» (макет .card): заголовок-капс + строки.
function ProjectOverviewCard({ title, more, children }: {
  title: string;
  more?: { label: string; onClick: () => void };
  children: ReactNode;
}) {
  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
      padding: SP.sm, display: 'flex', flexDirection: 'column', gap: 2,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, padding: '2px 10px 6px' }}>
        <span style={{ fontSize: FS.xs, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary, flex: 1, textAlign: 'left' }}>{title}</span>
        {more && (
          // Цель 40 и по ширине: короткое «Все» само по себе уже 40 (ui_probe 360/390)
          <Button size="xs" variant="ghost" onClick={more.onClick} style={{ minWidth: 40 }}>{more.label}</Button>
        )}
      </div>
      {children}
    </div>
    );
}

// Обзор проекта (screens-project.md, экран «project»): сводка «что происходит» —
// «Ждёт вас» (чаты, ждущие ответа человека; задачи, где нужен человек; открытые
// дефекты), последние фичи со стадией и прогрессом шагов, ветка с состоянием, вход
// в панели. Список недавних чатов убран: для чатов есть сегмент «Чаты» (решение
// Андрея 10.12). Пустые блоки не рисуются рамками: «Ждёт вас» при пустоте — короткая
// строка «Всё под контролем», фичи и ветка при пустоте скрыты. Порядок: знакомство →
// «Ждёт вас» → фичи → ветка → панели.
function ProjectOverviewMobile({ waitingChats, waitingTasks, defects, features, branch, changesCount, onOpenTask, onOpenFeature, onOpenChat, onSection, onPanel, onAllPanels, intro }: {
  waitingChats: Session[];
  waitingTasks: Task[];
  defects: Task[];
  features: FeatureIndexFeature[];
  branch: string | null;
  changesCount: number;
  onOpenTask: (t: Task) => void;
  onOpenFeature: (featureId: string) => void;
  onOpenChat: (s: Session) => void;
  onSection: (s: ProjectSection) => void;
  onPanel: (k: string) => void;
  onAllPanels: () => void;
  // Р-7: карточки онбординга — первые блоки прокручиваемого содержимого (макет pstart)
  intro?: ReactNode;
}) {
  // «Ждёт вас»: чаты, ждущие ответа человека, + задачи с ожиданием + открытые дефекты
  const waitingTotal = waitingChats.length + waitingTasks.length + defects.length;
  // Последние фичи: открытые (bucket ≠ closed), свежие по активности, топ-5
  const recentFeatures = useMemo(() => features
    .filter(f => f.bucket !== 'closed')
    .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
    .slice(0, 5), [features]);
  const featureProgress = (f: FeatureIndexFeature): { done: number; total: number } => {
    const rail = f.rail ?? [];
    const done = rail.filter(s => s.state === 'done').length;
    return { done, total: rail.length || 8 };
  };
  return (
    <div data-testid="project-overview-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', display: 'flex', flexDirection: 'column', gap: SP.sm, padding: `${SP.sm}px ${SP.md}px ${SP.xl}px` }}>
      {/* Р-7: карточки онбординга — первые блоки обзора (макет pstart): скроллятся
          вместе с обзором; в секциях «Чаты»/«Задачи»/«Фичи» сюда не попадают вовсе */}
      {intro}
      {/* «Ждёт вас»: ожидающие чаты (тап — в чат), задачи с ожиданием и открытые
          дефекты (тап — в задачу); пусто — короткая строка без карточки-рамки */}
      {waitingTotal === 0 ? (
        <div data-testid="overview-all-clear" style={{ padding: '2px 10px', fontSize: FS.sm, color: C.textMuted }}>Всё под контролем</div>
      ) : (
        <ProjectOverviewCard title={`Ждёт вас · ${waitingTotal}`}>
          {waitingChats.map(s => (
            <ProjectOverviewRow
              key={s.id}
              dot={C.warning}
              title={s.name ?? 'Без названия'}
              subtitle={s.lastMessage ?? null}
              badge="ждёт ответа"
              onClick={() => onOpenChat(s)}
            />
          ))}
          {waitingTasks.map(t => (
            <ProjectOverviewRow
              key={t.id}
              dot={C.warning}
              title={t.title}
              subtitle={t.awaitingHumanReason ?? t.executorStopReason ?? t.deviceWaitReason ?? null}
              badge="ждёт вас"
              onClick={() => onOpenTask(t)}
            />
          ))}
          {defects.map(t => (
            <ProjectOverviewRow
              key={t.id}
              dot={C.dangerText}
              title={t.title}
              badge="дефект"
              onClick={() => onOpenTask(t)}
            />
          ))}
        </ProjectOverviewCard>
      )}
      {/* Фичи: последние открытые со стадией (словарь bucket — общий с сегментом
          «Фичи») и прогрессом шагов; тап — страница фичи; «Все» — сегмент «Фичи» */}
      {recentFeatures.length > 0 && (
        <ProjectOverviewCard title={`Фичи · ${recentFeatures.length}`} more={{ label: 'Все', onClick: () => onSection('features') }}>
          {recentFeatures.map(f => {
            const { done, total } = featureProgress(f);
            return (
              <PressableArea key={f.featureId} onPress={() => onOpenFeature(f.featureId)} style={{
                display: 'flex', flexDirection: 'column', gap: 6, minHeight: 56, padding: '10px 12px',
                borderRadius: R.lg, width: '100%', alignItems: 'stretch',
              }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left', fontSize: FS.md, color: C.textHeading, fontWeight: 600 }}>{f.title}</span>
                  <span style={{ fontSize: FS.xs, fontWeight: 600, color: BUCKET_COLOR[f.bucket], flexShrink: 0 }}>{BUCKET_WORD[f.bucket]}</span>
                </span>
                <ProgressBar value={total ? done / total : 0} style={{ height: 4 }} />
                <span style={{ fontSize: FS.xs, color: C.textMuted, textAlign: 'left' }}>{done} из {total} {plural(total, 'стадия', 'стадии', 'стадий')}</span>
              </PressableArea>
            );
          })}
        </ProjectOverviewCard>
      )}
      {/* Ветка и состояние: только если git-стор уже есть (новых запросов нет);
          тап — панель «Изменения» */}
      {branch != null && (
        <ProjectOverviewCard title="Ветка и состояние">
          <ProjectOverviewRow
            title={branch}
            subtitle={changesCount > 0 ? `${changesCount} ${plural(changesCount, 'файл', 'файла', 'файлов')} не закоммичено` : 'нет незакоммиченных изменений'}
            onClick={() => onPanel('changes')}
          />
        </ProjectOverviewCard>
      )}
      {/* Панели проекта: строки 48 — Изменения (N), Файлы, Документы, История решений.
          П1д (R-П1 minor): выключенная подсистема из карточки пропадает — тот же предикат
          состава, что у каталога шторки (workspaceKeysFor) */}
      <ProjectOverviewCard title="Панели проекта" more={{ label: 'Все', onClick: onAllPanels }}>
        {[
          { k: 'changes', label: 'Изменения', sub: changesCount > 0 ? `${changesCount} ${plural(changesCount, 'файл', 'файла', 'файлов')}` : null, dot: changesCount > 0 ? C.warning : undefined },
          { k: 'files', label: 'Файлы' },
          { k: 'docs', label: 'Документы' },
          { k: 'dossiers', label: 'История решений' },
        ].filter(({ k }) => workspaceKeysFor(isSubsystemEnabled).includes(k as PanelKey)).map(({ k, label, sub, dot }) => (
          <ProjectOverviewRow key={k} dot={dot} title={label} subtitle={sub} onClick={() => onPanel(k)} />
        ))}
      </ProjectOverviewCard>
    </div>
  );
}

// Рельса быстрых мест, кнопки и каталог «Все панели» вынесены в MobilePanelSheet
// (M2-S0, K3): шторка больше не привязана к области и получает готовый набор
// из резолвера (mobilePanels.ts K1).
