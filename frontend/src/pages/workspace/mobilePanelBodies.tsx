// K2 (M2-S0, разрез 63897123 §2): реестр мобильных тел панелей — Record<ключ,
// тело> ВМЕСТО switch в renderSheetPanelBody WorkspacePage. Хост (страница)
// собирает MobileBodyCtx — область, сессию, проект и колбэки хозяина; тело
// рисует по ключу. Вклады слота (characters/voices) рендерятся через
// ctx.defRender — тот же путь, что у ContextSheet.LibrarySheet. Заглушки «Панель
// на компьютере» в реестре НЕТ: резолвер (mobilePanels.ts) не выдаёт ключ без
// тела, а хост не доходит до render у неизвестного ключа.
//
// Тела перенесены из WorkspacePage один в один (ветки прежнего switch): открытие
// содержимого (файл/дифф/коммит/задача) закрывает шторку и ставит возврат —
// ctx.requestReturn(); «назад» вернёт шторку на ту же панель/высоту/папку.
//
// M2-W3: подключены швы W1 — notes (W1P: projectLibraryBody, единый вход
// каталога и REVEAL), video (W1V: BroadcastBody, один живой кадр через общий
// оверлей), сессионные plan/agents/context (W1C: sessionPanelBody, одно тело
// на обе области) и «Звук из Личного» (W1L: personalSoundBody, вклад слота).
import type { ReactNode } from 'react';
import type { AuthState, Persona, Project, ProjectService, Session, SkillsData, Task } from '../../types';
import type { TerminalInfo } from '../../lib/terminalSignalr';
import type { TaskListFilters } from '../../features/tasks/TasksListFilter';
import { FileExplorer } from '../../components/FileExplorer';
import { TasksPanel } from '../../features/tasks/TasksPanel';
import { ChangesPanelMobile } from '../../components/GitCommitView';
import { SkillsMobileList } from '../../components/SkillsPanel';
import { CodeGraphMobileList } from '../../features/codegraph/CodeGraphPanel';
import { ArchitectureMobileTree } from '../../features/architecture/ArchitecturePanel';
import { KnowledgePanel } from '../../components/KnowledgePanel';
import { DocsMobileList } from './DocsPanel';
import { DossierMobileScreen } from './DossierHistoryPanel';
import { ContextPanelHost } from '../../components/generation/ContextPanelHost';
import { DeviceAgentGate } from '../../components/DeviceAgentGate';
import { TerminalPanelContent } from './panels';
import { ServicesMobileList } from '../../components/preview/PreviewView';
import { ToolsMobilePanel } from '../../components/tools/ToolsSidebar';
import { SheetBody } from './sheetScreenKit';
import { buildCodeGraph } from '../../lib/codeGraph';
import { C } from '../../lib/design';
import { PROJECT_SHEET_TOOLS } from './panelCatalog';
// Швы W1 (M2-W3): подключение экспортов — тела правки не получают
import { projectLibraryBody } from './mobileBodies/project';
import { BroadcastBody } from './mobileBodies/broadcast';
import { sessionPanelBody, type SessionPanelBodyKey } from './mobileBodies/session';
import { personalSoundBody } from './mobileBodies/personal';
// J (фича b2655510, возврат доступа): тело «Обзора проекта» — шов mobileBodies
import { ProjectOverviewBody, type OverviewNav } from './mobileBodies/overview';
import { isSubsystemEnabled } from '../../lib/subsystems';
import type { SessionArtifacts } from '../../hooks/useSessionArtifacts';

// Контекст тела: всё, что панель в шторке берёт у хозяина. Поля разделены на
// данные (проект/сессия/состояние) и колбэки (уходы из шторки с возвратом).
export interface MobileBodyCtx {
  project: Project;
  // Активный чат проекта (null — чат не выбран)
  session: Session | null;
  auth: AuthState;
  // ── Сессионные тела (W1C: mobileBodies/session) ──
  // Артефакты текущей сессии — подписка ХОСТА (useSessionArtifacts): тело
  // второй подписки не заводит; null — ещё не загружены
  sessionArtifacts: SessionArtifacts | null;
  // Собеседники явного выбора «Персоны» (контракт session.tsx): проектный
  // хост — команда+глобальные, личный — глобальные
  sessionPersonas: Persona[];
  // Агент → ход: штатный вызов хозяина (опционально: хост без прокрутки ленты
  // его не даёт — тап по агенту тогда только закрывает шторку)
  onGoToTurn?: (agentId: string) => void;
  // Выбор собеседника применён хозяином (штатное обновление сессии)
  onSessionUpdated?: (updated: Session) => void;
  // Разделитель смены «Теперь отвечает: …» + заморозка автора прежних live-реплик
  // (модульный noteCompanionSwitchIn из hooks/useSession) — тот же вызов, что у
  // ChatPanel.handleCompanionChange; проводка сессионным телам (M2-W3д, пункт 3)
  onCompanionSwitch?: (label: string, prevPersonaId?: string | null) => void;
  // Путь открытого файла и полноэкранный режим файла (досье/чат-исключения)
  openFile: string | null;
  openCommitFile: string | null;
  fileFullscreen: boolean;
  isTablet: boolean;
  // Индексация знаний (панель «Заметки»/FileExplorer)
  indexedFileNames: Set<string>;
  indexingFiles: Set<string>;
  indexingFolders: Set<string>;
  // Задачи
  selectedTaskId: string | null;
  projectBoard: boolean;
  projectGroupTab: 'status' | 'date';
  setProjectGroupTab: (t: 'status' | 'date') => void;
  taskListFilters: TaskListFilters;
  setTaskListFilters: (f: TaskListFilters) => void;
  openColumnsEditor: () => void;
  onBoardMode: (on: boolean) => void;
  // Терминалы и сервисы
  terminals: TerminalInfo[];
  activeTerminalId: string | null;
  setTerminalBusy: (busy: boolean) => void;
  previewServices: ProjectService[];
  servicesLoading: boolean;
  servicesError: string | null;
  startService: (svc: ProjectService) => void | Promise<unknown>;
  stopService: (id: string) => void | Promise<unknown>;
  refreshServices: () => void;
  setSkillsData: (d: SkillsData | null) => void;
  // Тело панели плагина по динамическому ключу plugin:* (собирает хост)
  pluginFrames?: Record<string, ReactNode>;
  // Выходы из панели «Обзор проекта» (J, вариант 1): колбэки хозяина — тапы
  // по чатам/задачам/фичам и смена панели в шторке. Собирает ТОЛЬКО проектный
  // хост (WorkspacePage): личный набор ключ 'overview' не выдаёт, ChatsPage
  // его не передаёт — тело без колбэков не рисуется
  overviewNav?: OverviewNav;
  // Рендер вклада слота workspace-panel-def (characters/voices): тело рисует
  // подсистема, хост передаёт контекст слота
  defRender: (key: string) => ReactNode;
  // Колбэки хозяина
  // Открыть файл из дерева (шторку закрывает сам вызывающий через requestReturn)
  openFileFromTree: (path: string, line?: number) => void;
  addFileToKnowledge: (path: string) => Promise<void>;
  addFolderToKnowledge: (path: string) => Promise<void>;
  removeFromKnowledge: (path: string) => Promise<void>;
  attachToChat: ((path: string) => void) | undefined;
  selectTask: (task: Task, autoEdit?: boolean) => void;
  openDocScreen: (path: string) => void;
  openDossierScreen: (file: string | null) => void;
  openDiff: (path: string, staged: boolean, statusLabel: string) => void;
  openCommitForm: () => void;
  openCommitView: (sha: string, path?: string) => void;
  openTaskSession: (sessionId: string) => Promise<void>;
  openDossierTask: (taskId: string) => void;
  selectTerminal: (id: string | null) => void;
  createTerminal: () => void;
  stopTerminal: (id: string) => void;
  selectPreview: (id: string | null) => Promise<void>;
  // Уйти из шторки в экран/инструмент: шторка закрывается, возврат ставится
  requestReturn: () => void;
  closeSheet: () => void;
  // Перевод левой вкладки в 'tools' — активация инструмента показывает центр
  enterTools: () => void;
}

type Body = (ctx: MobileBodyCtx) => ReactNode;

// Сессионное тело (W1C): реестр рисует ПРОЕКТНУЮ ветку — область из ctx.project;
// допуск sessionGate внутри sessionPanelBody проверяется при показе И при
// действиях (прямой переход из сохранённой раскладки его не обходит). Личный
// хост (ChatsPage) зовёт sessionPanelBody сам с area personal — вход тот же.
const sessionBodyOf = (key: SessionPanelBodyKey): Body => (ctx) =>
  sessionPanelBody(key, {
    area: { kind: 'project', project: ctx.project },
    session: ctx.session,
    artifacts: ctx.sessionArtifacts,
    personas: ctx.sessionPersonas,
    onGoToTurn: ctx.onGoToTurn,
    onSessionUpdated: ctx.onSessionUpdated,
    onCompanionSwitch: ctx.onCompanionSwitch,
    // Тап без перехода (нет onGoToTurn) закрывает шторку без флага возврата
    closeSheet: ctx.closeSheet,
    requestReturn: ctx.requestReturn,
  });

// Реестр тел. Ключи — ровно MOBILE_BODY_KEYS резолвера (мобильный набор не
// выдаёт ключ без этой записи; сторожа а/б в mobilePanels.test.tsx сверяют
// обе стороны пары).
export const MOBILE_BODIES: Record<string, Body> = {
  files: (ctx) => (
    // display:flex обязателен: без него обёртка — block-контейнер, flex:1 у корня
    // FileExplorer игнорируется, высота растёт по контенту, внутренний скролл-див
    // (FileExplorer.tsx, overflowY:auto) не сжимается и не прокручивается — список
    // обрезается обёрткой (дефект fd450de2)
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <FileExplorer
        project={ctx.project} activeFilePath={ctx.openFile} isMobile alwaysShowIcons={ctx.isTablet} hidePanelTitle
        onOpenFile={p => { ctx.requestReturn(); ctx.openFileFromTree(p); }}
        onAddToKnowledge={ctx.addFileToKnowledge}
        onAddFolderToKnowledge={ctx.addFolderToKnowledge}
        onRemoveFromKnowledge={ctx.removeFromKnowledge}
        indexedFileNames={ctx.indexedFileNames} indexingFiles={ctx.indexingFiles} indexingFolders={ctx.indexingFolders}
        onAttachToChat={ctx.session && !ctx.fileFullscreen ? ctx.attachToChat : undefined}
      />
    </div>
  ),
  tasks: (ctx) => (
    <TasksPanel
      project={ctx.project} selectedTaskId={ctx.selectedTaskId}
      onSelect={t => { ctx.requestReturn(); ctx.selectTask(t); }}
      isMobile boardMode={ctx.projectBoard} onBoardMode={ctx.onBoardMode}
      onEditColumns={ctx.openColumnsEditor} groupTab={ctx.projectGroupTab} onGroupTab={ctx.setProjectGroupTab}
      filters={ctx.taskListFilters} onFilters={ctx.setTaskListFilters}
    />
  ),
  // П5 (screens-project.md «Панель «Изменения»»): на телефоне — упрощённая панель
  // (строка ветки → шторка «Где», файлы строками 56 → дифф, «Коммит · N файла» →
  // экран коммита). Десктоп-рельса (GitChangesRail) ниже не тронута.
  changes: (ctx) => (
    <ChangesPanelMobile
      project={ctx.project}
      onOpenDiff={(path, staged, statusLabel) => { ctx.requestReturn(); ctx.openDiff(path, staged, statusLabel); }}
      onOpenCommit={() => { ctx.requestReturn(); ctx.openCommitForm(); }}
    />
  ),
  // П7: экраны каталога — skills, codegraph, arch, tools, services.
  // E (фича b2655510, Q3): тела 'team' больше нет — «Команда» переехала в секцию
  // проекта (WorkspacePage), пара ключ-тело удалена с обеих сторон (И4).
  skills: (ctx) => (
    <SheetBody>
      <SkillsMobileList projectId={ctx.project.id} project={ctx.project} onChanged={ctx.setSkillsData} />
    </SheetBody>
  ),
  graph: (ctx) => (
    <SheetBody>
      <CodeGraphMobileList
        projectId={ctx.project.id}
        onOpenFile={(p, line) => { ctx.requestReturn(); ctx.openFileFromTree(p, line); }}
        onBuild={() => { void buildCodeGraph(ctx.project.id); }}
      />
    </SheetBody>
  ),
  arch: (ctx) => (
    <SheetBody>
      <ArchitectureMobileTree projectId={ctx.project.id} />
    </SheetBody>
  ),
  knowledge: (ctx) => <KnowledgePanel project={ctx.project} isMobile alwaysShowIcons={ctx.isTablet} />,
  // П6: панель «Документы» на телефоне — список: первой строкой «История
  // решений», документы по разделам строками 56; документ — экран без таббара
  docs: (ctx) => (
    <DocsMobileList
      project={ctx.project}
      onOpenDossiers={() => ctx.openDossierScreen(null)}
      onOpenDoc={p => ctx.openDocScreen(p)}
    />
  ),
  // П6: «История решений» — экран; в шторку ветка попадает лишь из сохранённой
  // раскладки прежних шагов — там экран рисуется телом шторки (onBack закрывает её)
  dossiers: (ctx) => (
    <DossierMobileScreen
      project={ctx.project} auth={ctx.auth}
      activeFilePath={ctx.openFile ?? ctx.openCommitFile}
      chatExcludedFromDossiers={!!ctx.session?.excludeFromDossiers}
      onBack={ctx.closeSheet}
      onOpenChat={s => { ctx.requestReturn(); void ctx.openTaskSession(s); }}
      onOpenTask={id => { ctx.requestReturn(); ctx.openDossierTask(id); }}
      onOpenCommit={(sha, path) => { ctx.requestReturn(); ctx.openCommitView(sha, path); }}
    />
  ),
  // Ч4 (screens-chat.md «Панель «Контекст»»): основной объект, референсы,
  // исполнитель и формат. Тело одно на все раскладки — тот же ContextPanelHost,
  // что и в слоте десктопа; embedded: заголовок и рамку даёт общая шапка шторки
  chatContext: (ctx) => (ctx.session
    ? <ContextPanelHost session={ctx.session} project={ctx.project} isMobile embedded layout="column" />
    : (
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.textMuted, fontSize: 14 }}>
        Контекст пуст
      </div>
    )),
  // П1д2: уход из шторки в инструмент обязан показать этот инструмент — активация
  // через существующий обработчик выбора и перевод левой вкладки в 'tools'
  terminal: (ctx) => (
    <DeviceAgentGate project={ctx.project}>
      <TerminalPanelContent
        terminals={ctx.terminals} activeTerminalId={ctx.activeTerminalId}
        onSelect={id => { if (id) { ctx.enterTools(); ctx.requestReturn(); ctx.selectTerminal(id); } }}
        onCreate={ctx.createTerminal} onStop={ctx.stopTerminal} onActivity={ctx.setTerminalBusy}
      />
    </DeviceAgentGate>
  ),
  // Ключ панели «Сервисы» остаётся preview (контракт П7): тело — мобильный список
  preview: (ctx) => (
    <SheetBody>
      <DeviceAgentGate project={ctx.project}>
        <ServicesMobileList
          services={ctx.previewServices} loading={ctx.servicesLoading} error={ctx.servicesError}
          onStart={ctx.startService} onStop={ctx.stopService} onRefresh={ctx.refreshServices}
          onOpen={id => { ctx.enterTools(); ctx.requestReturn(); void ctx.selectPreview(id); }}
        />
      </DeviceAgentGate>
    </SheetBody>
  ),
  // Вклады слота: тело рисует подсистема (def.render) — путь ContextSheet.LibrarySheet
  characters: (ctx) => ctx.defRender('characters'),
  voices: (ctx) => ctx.defRender('voices'),
  // W1P (шов mobileBodies/project): заметки ТЕКУЩЕГО проекта, единый вход каталога
  // и REVEAL; characters/voices выше — тот же шов через defRender
  notes: (ctx) => projectLibraryBody('notes', ctx),
  // W1V (шов mobileBodies/broadcast): эфир, один живой кадр общего оверлея.
  // subsystemOn — общий стор-геттер (тот же, что у хоста в deps резолвера):
  // резолвер выдаёт ключ только при включённой подсистеме, тело — только по
  // строке набора (откат resolveSheetPanel), поэтому гейт BroadcastBody
  // получает фактическое состояние, а не константу
  video: (ctx) => (
    <BroadcastBody
      subsystemOn={isSubsystemEnabled('video')}
      allowed
      scopeKey={`project:${ctx.project.id}`}
      chatId={ctx.session?.id ?? null}
      onClose={ctx.closeSheet}
    />
  ),
  // W1C (шов mobileBodies/session): сессионные панели чата — «План» (история
  // планов), «Агенты» (агент → ход) и «Персона» (явный выбор собеседника;
  // это НЕ «chatContext» генерации). Тело одно на обе области — в реестре
  // проектная ветка, личная рисуется хостом ChatsPage тем же входом
  plan: sessionBodyOf('plan'),
  agents: sessionBodyOf('agents'),
  context: sessionBodyOf('context'),
  // W1L (шов mobileBodies/personal): «Звук из Личного» — вклад audioEditor
  // (isAvailable: projectId === null), листовое тело того же рендера, что у
  // десктопа. В набор проектной области ключ не входит (его нет в WORKSPACE_KEYS)
  'personal-sound': (ctx) => personalSoundBody({
    projectId: ctx.project.id, sessionId: ctx.session?.id ?? null,
    isMobile: true, onClose: ctx.closeSheet,
  }),
  // J (фича b2655510, возврат доступа, вариант 1): «Обзор проекта» — панель
  // в шторке (п.5 не отменяем: сегментов «Обзор» нет, онбординг живёт в «Чатах»).
  // Данные подписаны самим телом (при открытии панели), выходы — ctx.overviewNav
  overview: (ctx) => <ProjectOverviewBody project={ctx.project} nav={ctx.overviewNav} />,
  // Псевдоключ «Инструменты» (PROJECT_SHEET_TOOLS): у панели нет своей записи в
  // реестре — это экран из каталога, а не панель рельса
  [PROJECT_SHEET_TOOLS]: (ctx) => (
    <SheetBody>
      <ToolsMobilePanel project={ctx.project} />
    </SheetBody>
  ),
};

// Тело динамического ключа плагина: хост собрал карточки (PluginFrame) заранее —
// реестр их не знает, берёт из контекста.
export function pluginBody(ctx: MobileBodyCtx, key: string): ReactNode {
  return ctx.pluginFrames?.[key] ?? null;
}