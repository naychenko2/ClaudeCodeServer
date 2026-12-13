// Тело нового интерфейса проекта «как десктопный Claude Code» (флаг workspace-cc-panels,
// только десктоп ≥1200): слева — панель ТОЛЬКО с чатами проекта, в центре — чат
// (или файл/задача/персона/доска/коммит), справа — рельса рабочих инструментов
// со стеком панелей (RightPanelStack): План, Файлы, Задачи, Команда, Терминал, Preview.
// WorkspacePage остаётся владельцем состояния и обработчиков — сюда всё приходит
// пропсами (контент панелек тоже собирается там); HubHeader и диалоги тоже там.
import { useState, useRef, useEffect, type ReactNode, type PointerEvent as ReactPointerEvent } from 'react';
import { Plus, MessageCircle } from 'lucide-react';
import type { Project, ProjectSubject, Session, Task, SkillInfo, AgentInfo, ChangedBySession, SessionContextEntry } from '../../types';
import { C, FONT, ISLAND, SP, R, CHAT_COLUMN_W, SPLASH_W } from '../../lib/design';
import { useCenterOffset } from '../../lib/centerOffset';
import { Button, Island } from '../../components/ui';
import { ICON_SIZE } from '../../components/ui/icons';
import { IslandSplitter } from '../../components/ui/IslandSplitter';
import { SessionList } from '../../components/SessionList';
import { ChatPanel } from '../../components/ChatPanel';
import { showToast } from '../../lib/toast';
import { addChatSafe } from '../../features/wall/wallStore';
import { WallDock } from '../../features/wall/WallDock';
import { FileViewer } from '../../components/FileViewer';
import { GitCommitView } from '../../components/GitCommitView';
import { TaskDetailsPane } from '../../features/tasks/TaskDetailsPane';
import { ProjectPersonaPane } from '../../features/personas/ProjectPersonasPanel';
import { ProjectRail } from '../../features/projects/ProjectRail';
import { PanelZone } from './PanelZone';
import { TocPanel } from './TocPanel';
import { useSessionPanels } from './useSessionPanels';
import type { DocToc } from '../../hooks/useHeadings';
import { startPointerDrag } from '../../lib/pointerDrag';
import type { PanelKey, RailBadgeInfo } from './panelCatalog';
import { ReaderHeaderBar } from './reader/ReaderHeaderBar';
import { ReaderBody } from './reader/ReaderBody';
import type { ReaderPanelActions, ReaderPanelState } from './reader/useReaderPanel';
import { wsPanels } from './panelStackState';
import { VideoCenter } from '../../features/video/VideoCenter';
import { setVideoCenterBlocked, useVideoCenter, useVideoCenterSplit, VIDEO_PANEL_EVENT } from '../../lib/videoStage';
import { ChatContextBar, type ContextTarget } from '../../features/chatContext/ChatContextBar';
import { useHasChatContext } from '../../lib/chatContext';
import { getTaskById } from '../../lib/tasks';
import { canSplitCenter, CHAT_SPLIT_MIN_PX, SPLIT_SIDE_MIN_PX } from './splitLayout';
import { FeatureCenter } from '../../components/feature/FeatureCenter';
import { centerOccupiedByOther, type CenterOccupancy } from '../../lib/centerOccupancy';
import type { ChildWorkspaceProps } from '../../features/childMode/types';
import { ChildCenterEmpty } from '../../features/childMode/ChildCenterEmpty';
import { ChildLessonsPanel } from '../../features/childMode/ChildLessonsPanel';

// Минимумы колонок разделённого центра — в splitLayout.ts; на узком центре соседка (минимум 200) всё равно
// остаётся, поэтому минимум ленты — это то, что остаётся от неё
const CHAT_SPLIT_MIN = `min(${CHAT_SPLIT_MIN_PX}px, calc(100% - ${SPLIT_SIDE_MIN_PX}px))`;

export type SidebarMode = 'pinned' | 'collapsed';

interface Props {
  // Планшет (601–1199): файл всегда fullscreen, правая зона — упрощённый solo
  isTablet?: boolean;
  project: Project;
  // Имя проекта в шапке панели чатов — из projectForEdit (обновляется после настроек)
  projectForEdit: Project;
  onOpenProjectSettings: () => void;
  // Сессии
  activeSession: Session | null;
  onSelectSession: (s: Session, firstMessage?: string, autoSelect?: boolean) => void;
  onSessionUpdated: (s: Session) => void;
  // Освежение DTO проекта после действий карточки каркаса (D2) — до ChatPanel
  onProjectUpdated?: (p: Project) => void;
  // M2-B3д-5 (блокер 1): ответ replace реестра тем — до списка чатов и шапки.
  // Владелец (WorkspacePage) ведёт его в prop проекта: реестр у обоих входов
  // десктопа не отстаёт, и следующий PUT не перестроит серверный реестр
  // без темы, созданной в списке
  onSubjectsChanged?: (fresh: ProjectSubject[]) => void;
  // Полный список сессий проекта → WorkspacePage (N1): тот же колбэк, что у мобильной
  // раскладки. Без него на десктопе sessions пуст.
  onSessionsListChanged?: (sessions: Session[]) => void;
  // Создание чата по клику (кнопка в пустом состоянии центра) + сброс при удалении последнего
  onCreateSession: () => void;
  onClearSession: () => void;
  creatingSession?: boolean;
  workflowRunningFor?: string;
  // Бандл ChatPanel
  pendingMessage?: string;
  onPendingMessageSent: () => void;
  onWorkflowRunning: (active: boolean, sessionId: string) => void;
  skills?: SkillInfo[];
  agents?: AgentInfo[];
  attachedFiles: string[];
  onAttachedFilesChange: (files: string[]) => void;
  // Центр: файл/коммит/задача, открытые из чата или диплинка
  openFile: string | null;
  openFileDiffMode: boolean;
  gitStagePath?: string | null;
  fileFullscreen: boolean;
  onToggleFullscreen: () => void;
  openCommitSha: string | null;
  openCommitFile?: string | null;
  onCloseCommit: () => void;
  onOpenFileFromChat: (path: string, sessionId?: string) => void;
  // Чат, из ленты которого открыт файл: FileViewer читает его из дерева задачи этого чата
  openFileSessionId?: string;
  openFileTaskId?: string;
  // ветка материала задачи; вьюер покажет её в FS-F1g
  openFileBranch?: string;
  onOpenFileFromFeature: (path: string, opts?: { taskId?: string; branch?: string }) => void;
  onCloseFile: () => void;
  // Ридер ссылок — открывается по кнопке-компаньону у внешней ссылки в чате, живёт
  // в центре как просмотр файла: split с чатом либо на всю контентную зону
  // («Развернуть»/«Свернуть» в собственной шапке — см. ReaderHeaderBar). Открытие
  // ридера и открытие файла взаимно вытесняют друг друга — состояние обоих
  // держит WorkspacePage.
  readerState: ReaderPanelState;
  readerActions: ReaderPanelActions;
  selectedTask: Task | null;
  // Задача открыта ИЗ ЛЕНТЫ чата (карточка доклада о выполнении): она встаёт не на всю
  // центральную зону, а split'ом СПРАВА от чата — разговор остаётся перед глазами.
  // Владелец состояния — WorkspacePage (asideTaskId), сюда приходит готовым признаком.
  taskAside?: boolean;
  onOpenTaskAside?: (task: Task) => void;
  autoEditTaskId: string | null;
  onOpenTaskSession: (sessionId: string) => void;
  onOpenFileFromTree: (path: string, line?: number) => void;
  // Переход по md-ссылке из FileViewer (клик в открытом md) — открыть файл на месте,
  // не меняя режим просмотра. anchor — слаг раздела для скролла к заголовку.
  onOpenDocLink?: (path: string, anchor?: string) => void;
  scrollToAnchor?: string | null;
  // Back/Forward по истории открытых файлов (кнопки в тулбаре FileViewer)
  onFileBack?: () => void;
  onFileForward?: () => void;
  canFileBack?: boolean;
  canFileForward?: boolean;
  // Путь git status → чужие чаты, менявшие файл — строка «Также меняли» в шапке диффа
  // открытого файла (тот же источник, что бейдж панели «Изменения»)
  changedBy?: Map<string, ChangedBySession[]>;
  onCloseTask: () => void;
  // Персона из панельки «Команда» — студия в центре (приоритет ниже задачи, выше доски)
  selectedPersonaId: string | null;
  personaCreating: boolean;
  onOpenPersonaChat: (session: Session) => void;
  onPersonaSelectAfterCreate: (id: string) => void;
  onPersonaCleared: () => void;
  // Командный центр (кнопка «Команда» в панельке персон) — в центре, ниже персоны
  teamCenterOpen: boolean;
  onCloseTeamCenter: () => void;
  teamCenterArea: ReactNode;
  // Доска задач: включается вкладкой «Доска» в панельке задач, рендерится в центре
  boardOpen: boolean;
  boardArea: ReactNode;
  // Превью dev-сервиса: выбирается в панельке «Preview», окно живёт в центре
  previewOpen: boolean;
  previewArea: ReactNode;
  onClosePreview: () => void;
  // Документ «Граф зависимостей»: открывается из панельки «Граф», живёт в центре
  graphOpen: boolean;
  graphArea: ReactNode;
  // Панели проекта: готовый контент панелек. Контент общий для обеих зон — панель
  // рисует та зона, в которой она лежит.
  panels: Partial<Record<PanelKey, ReactNode>>;
  // Набор ключей, разрешённых рельсе (S2b-2c): объявляет страница — с панелями
  // выключенных подсистем из него убрано (workspaceKeysFor в panelCatalog); зона
  // этого сама не решает и без пропа остаётся на общем WORKSPACE_KEYS.
  allowedKeys?: readonly PanelKey[];
  // Открыть URL в панели «Чтение» — из кнопки-компаньона у внешней ссылки в чате
  onOpenReader?: (url: string) => void;
  // Кружки-индикаторы на кнопках проекта в рельсе (changes/tasks/terminal/preview):
  // primary (основной), secondary (серый; незапушенные), hint (расшифровка в тултипе)
  railBadges?: Partial<Record<PanelKey, RailBadgeInfo>>;
  // Открыть режим «Стена» (док стены под доком проектов; вкладки в таббаре у стены нет)
  onOpenWall?: () => void;
  // Множество id чатов проекта, уже загруженных SessionList (через WorkspacePage).
  // Нужно ChatPanel для плашки «Ветка от …» — определять, жив ли оригинал ветки.
  // Не задано — fallback к ссылке (старое поведение)
  availableChatIds?: Set<string>;
  // Человек закрыл панель (крестик или рельса) — для признака автооткрытия генерации
  onPanelUserClose?: (k: PanelKey) => void;
  // Страница фичи (Ф2.3/C1): открыта (fid ≠ null) — центр прячется display:none,
  // страница рисуется соседом (FeatureCenter). Исполнитель «← назад» — от WorkspacePage.
  openFeatureId: string | null;
  onFeatureBack: (t: import('../../components/feature/FeaturePage').FeaturePageBackTarget) => void;
  // seq события «открыли страницу фичи» (монотонный счётчик WorkspacePage): 0 — страница
  // не открыта. Порядок «кто выигрывает центр» — по seq, см. centerWinner.
  featureOpenedAt: number;
  // seq события «открыли файл» (тот же счётчик): 0 — файл не открыт (холодный старт:
  // файл «восстановлен» из сохранённого состояния, а не открыт действием).
  fileOpenedAt: number;
  // Итерация 2: мета панелей плагинов (заголовок + иконка) — пропсом в PanelZone.
  pluginPanelMeta?: Record<import('./panelCatalog').PluginPanelKey, { title: string; Icon: import('lucide-react').LucideIcon }>;
  // Детская проводка (Ф1j, ADR-041 ред. 8, решения 76–84): один проп-объект вместо
  // четырёх разрозненных. Экран — только проводник: он ничего не решает по нему и
  // отдаёт части своим компонентам — features/feedKinds/header в ChatPanel (тот —
  // Composer'у), dock в ProjectRail. Источник — useChildSurface владельца (WorkspacePage, Ф1f).
  // Без child — взрослый экран без изменений: ни один детский проп не передаётся.
  child?: ChildWorkspaceProps;
}

// Кто выигрывает центр: страница фичи или файл — тот, чьё событие «открыли»
// ПОЗЖЕ (больший seq монотонного счётчика WorkspacePage). 0 = не открыто:
// восстановленный файл при холодном старте и закрытая страница. Чистая функция —
// порядок определяется в момент действия, а не выводом из сравнения значений.
export function centerWinner(featureOpenedAt: number, fileOpenedAt: number): 'page' | 'file' {
  return fileOpenedAt > featureOpenedAt ? 'file' : 'page';
}

// Страница фичи уступает центр файлу: файл открыт и событие «открыли» у него позже.
// Общий предикат десктопной и мобильной веток (не разъезжаются при правке правила).
export function pageYieldsCenterToFile(openFile: unknown, featureOpenedAt: number, fileOpenedAt: number): boolean {
  return !!openFile && centerWinner(featureOpenedAt, fileOpenedAt) === 'file';
}

export function DesktopWorkspace(p: Props) {
  // Подсветка активного сплиттера: сайдбар или split чат|файл
  const [dragging, setDragging] = useState<'sidebar' | 'split' | null>(null);

  // Панели текущей сессии (План/Агенты/Персона). Раньше их собирала правая зона
  // внутри себя — и потому они были прибиты к ней; теперь это часть общего набора,
  // и они переносятся между рельсами наравне с остальными.
  const sessionPanels = useSessionPanels(p.activeSession, p.project.id, p.project.rootPath);

  // Оглавление документа, открытого в центре: его отдаёт сам FileViewer (см. DocToc),
  // а панель «Оглавление» только показывает. null — оглавления сейчас нет: панель
  // исчезает вместе со своей кнопкой, но МЕСТО В РАСКЛАДКЕ за собой сохраняет — этим
  // и держится нужное поведение: открытая панель возвращается сама на следующем md,
  // а закрытая пользователем остаётся закрытой (см. keyAvailable в PanelZone).
  const [toc, setToc] = useState<DocToc | null>(null);

  // Пропорция чат/файл в split-режиме (как chatFlex в старой ветке; не персистится)
  const [chatFlex, setChatFlex] = useState(1);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  // Ширина центра под файл: замеряется на обёртке, которая живёт при любой раскладке файла, — иначе переключение
  // «рядом ↔ во весь центр» теряло бы замер и раскладка мигала
  const fileHostRef = useRef<HTMLDivElement>(null);
  const [fileHostW, setFileHostW] = useState(0);
  const fileOpen = !!p.openFile;
  useEffect(() => {
    const el = fileHostRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setFileHostW(Math.round(el.getBoundingClientRect().width)));
    ro.observe(el);
    setFileHostW(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, [fileOpen]);

  // Эксклюзив боковых сторон на планшете: гейтит режим флагом exclusive в сторе
  // (его читают обе PanelZone + reveal из FileViewer/GitBar). При входе в планшет
  // активной становится левая («Чаты») — её stash разворачивается, правая compact
  // чистится эффектом в PanelZone. При выходе/unmount флаг снимается. Сейчас
  // его поднимают проектный воркспейс (этот файл) и раздел «Чаты» (ChatsPage) —
  // у обоих есть PanelZone с compact={isTablet}. WallPage и остальные разделы
  // хаба compact не передают, и эксклюзив у них не действует.
  const { setExclusive, markActive, closeCompactStack, reveal, zones } = wsPanels.use();
  // Плашка предмета (SubjectPlate) по макету kids-project-screen (.fly) стоит только
  // при закрытых панелях и не на планшете: при открытой панели «Чаты» (у ребёнка она
  // открыта по умолчанию) fixed-плашка с left=RAIL_W закрывала её заголовок и «Новый
  // урок» (L1 аудита 21.11, дефект 36e0160d). Решает владелец поверхности: знание о
  // панелях — в сторе, который читает этот экран.
  const childPlateVisible = !p.isTablet
    && zones.left.layout.length === 0 && zones.right.layout.length === 0;
  // Канал выбрали в КАТАЛОГЕ — эфир идёт в боковой панели, а та могла быть закрыта
  // или лежать в ящике рельсы. Раскладка — епархия страницы, поэтому являет панель
  // она, а стор только просит об этом событием.
  useEffect(() => {
    const show = () => reveal('video');
    window.addEventListener(VIDEO_PANEL_EVENT, show);
    return () => window.removeEventListener(VIDEO_PANEL_EVENT, show);
  }, [reveal]);

  useEffect(() => {
    setExclusive(!!p.isTablet);
    if (p.isTablet) markActive('left');
    return () => setExclusive(false);
    // setExclusive/markActive стабильны (useCallback в сторе) — в deps не нужны
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.isTablet]);

  // Планшет: смена активной сессии закрывает открытые tablet-дроверы обеих зон —
  // после навигации пользователю нужен чат, а не список поверх него. Триггер —
  // ЛЮБОЙ источник смены id (список, уведомление, диплинк), не отдельные клики:
  // навигация ВНУТРИ контентных панелей («открыть файл») дровер не закрывает,
  // а вот смена активного чата — закрывает. closeCompactStack в сторе — счётчик,
  // обе PanelZone слушают его и чистят свой локальный tabletPanels.
  // Г5-д1 (дефект 68812ebd): маунт — не «смена сессии». Раньше эффект бил
  // closeCompactStack уже на первом кадре и стирал дефолтную панель дровера
  // (defaultCompactPanel='chats' у ребёнка) раньше, чем она добиралась до экрана.
  // Сравнение по ref: сигнал уходит только при реальной смене id.
  // Г15 (дельта Р-Г5-д1, minor): смена isTablet — тоже сигнал, но не маунт:
  // при сужении 1280→768 открытые дроверы закрываются (тот же стоп-сигнал,
  // что и смена чата). Маунт (ref при маунте = текущее) — не смена: дефолт
  // ребёнка не стёрся бы. Перенос взрослой раскладки в дровер снят (Г15-д1,
  // продуктовое решение): на узком экране панель закрыта, её открытость
  // живёт в раскладке стора и вернётся при расширении — оверлей сам собой,
  // без клика, никто не просил.
  const seenSessionRef = useRef(p.activeSession?.id);
  const seenTabletRef = useRef(!!p.isTablet);
  useEffect(() => {
    // ref обновляем и вне планшета: иначе выход из планшета (768→1280) его не
    // снимет, и повторный вход (1280→768) не сошёлся бы с переходом
    const tabletChanged = seenTabletRef.current !== !!p.isTablet;
    seenTabletRef.current = !!p.isTablet;
    if (!p.isTablet) return;
    const sessionChanged = seenSessionRef.current !== p.activeSession?.id;
    seenSessionRef.current = p.activeSession?.id;
    if (!tabletChanged && !sessionChanged) return;
    closeCompactStack();
    // closeCompactStack стабилен (useCallback в сторе) — в deps не нужен
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.isTablet, p.activeSession?.id]);

  // «Последнее действие выигрывает» (продуктовое правило, Софья): центр показывает
  // то, что открыто ПОСЛЕДНИМ — страницу фичи или файл. Порядок — по seq событий
  // «открыли» (монотонный счётчик WorkspacePage, ставится в момент действия — повторное
  // открытие того же файла/той же фичи тоже событие, а не вывод из сравнения значений):
  // страница уступает центр файлу, открытому ПОСЛЕ неё (свой макет или любой другой:
  // «Открыть макет», панель «Файлы», ссылка из чата, карточка задачи), а открытие
  // страницы — вкл. повторное «Фича →» на ту же фичу — возвращает её поверх ранее
  // открытого файла. Файл не сбрасывается при закрытии страницы: остаётся в состоянии
  // и вернётся. Мобильная раскладка не меняется (там yielded не передаётся, FileViewer
  // вне центра).
  const yielded = pageYieldsCenterToFile(p.openFile, p.featureOpenedAt, p.fileOpenedAt);

  // Split чат|файл: пересчёт пропорции из пиксельных ширин (копия handleSplitterMouseDown)
  const handleSplitDrag = (e: ReactPointerEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    setDragging('split');
    startPointerDrag(
      ev => {
        const chatW = Math.max(Math.min(CHAT_SPLIT_MIN_PX, rect.width - SPLIT_SIDE_MIN_PX), Math.min(rect.width - SPLIT_SIDE_MIN_PX, ev.clientX - rect.left));
        setChatFlex(chatW / (rect.width - chatW));
      },
      { onEnd: () => setDragging(null) },
    );
  };

  // Явный выбор чата в списке закрывает открытые в центре студию персоны,
  // командный центр и превью сервиса
  const handleSelectSession = (s: Session, firstMessage?: string, autoSelect?: boolean) => {
    if (!autoSelect) {
      if (p.selectedPersonaId || p.personaCreating) p.onPersonaCleared();
      if (p.teamCenterOpen) p.onCloseTeamCenter();
      if (p.previewOpen) p.onClosePreview();
    }
    // Эфир трогать не надо: развёрнутый кадр занимает центр вместо ленты, но
    // выбор чата его не гасит — кадр сворачивают сами, кнопкой или крестиком,
    // а насильный возврат прервал бы просмотр на полуслове.
    p.onSelectSession(s, firstMessage, autoSelect);
  };

  // Файл рядом с чатом — только если колонке чата остаётся не меньше порога; иначе файл идёт во весь центр
  const fileSplit = !p.fileFullscreen && !p.isTablet && canSplitCenter(fileHostW - 2 * ISLAND.centerGap);

  const personaOpen = !!p.selectedPersonaId || p.personaCreating;

  // Задача рядом с чатом: тот же split, что у файла и «Чтения». На планшете сплита нет —
  // там задача, как и раньше, занимает центр целиком.
  const taskSplit = !!p.selectedTask && !!p.taskAside && !p.isTablet
    && !p.openFile && !p.readerState.open && !p.openCommitSha;

  // «Стена»: док и пункт меню карточек чата. Планшету она доступна (колонок туда
  // влезает одна-две), отсекается только телефон — но мобильной ветки тут и нет.
  // Ребёнку стены нет вовсе: она — взрослый хаб (у детского экрана хаб-разделов нет),
  // а сам док при маунте поднимает взрослые опросы: снимок сторожей GET /api/watchdogs
  // и состав стены GET /api/me/wall (обе без [ChildAllowed] → ребёнку 403, Х-W4-34).
  // Признак — тот же p.child, что гасит док проектов ниже и берёт детские панели:
  // ни хук, ни стор его не выдумывают, его знает вызывающий.
  const wallOn = !!p.onOpenWall && !p.child;
  const handleAddToWall = (s: Session) => {
    void addChatSafe(s).then(() => showToast('Стена', `«${s.name?.trim() || 'Чат'}» на стене`));
  };

  // Контент панели «Чаты» левой рельсы. Заголовок панели рисует PanelShell, поэтому
  // здесь только содержимое — список чатов на белом фоне контентной зоны, как у
  // панелей правой рельсы. Переключатель проектов жил сначала шапкой внутри этой
  // панели, потом отдельной панелью «Проекты»; теперь это док второй левой рельсы.
  // Панель есть ВСЕГДА, даже когда чатов ноль: иначе её кнопка пропадала из рельсы
  // (нет контента → keyAvailable=false), край рельсы дёргался и вход в чаты терялся.
  // Пустой список сам показывает empty-state с кнопкой «Новый чат» (см. SessionList).
  // Ребёнку вместо штатного списка — детская панель уроков (Х-W4-78, дефект fab7e418):
  // тулбар и действия карточек штатного списка ребёнку закрыты И11 (I1 п.1), в панели
  // только «открыть урок» и «Новый урок» — та же точка создания урока, что в доке.
  const chatsPanel = p.child ? (
    <ChildLessonsPanel
      projectId={p.project.id}
      subjectId={p.child.dock?.activeSubjectId ?? null}
      viewers={p.child.header?.viewers}
      activeSession={p.activeSession}
      onSelectSession={handleSelectSession}
      onLessonCreated={(id) => p.child?.dock?.onLessonCreated?.(id)}
      isMobile={false}
    />
  ) : (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
      <SessionList project={p.project} activeSession={p.activeSession} onSelect={handleSelectSession} onSessionUpdated={p.onSessionUpdated} onSessionsListChanged={p.onSessionsListChanged} onCleared={p.onClearSession} isMobile={false} workflowRunningFor={p.workflowRunningFor} onAddToWall={wallOn ? handleAddToWall : undefined} onSubjectsChanged={p.onSubjectsChanged} />
    </div>
  );

  // ОБЩИЙ набор контента панелей: обе зоны получают его целиком и рисуют только
  // те панели, что лежат именно в них. Чаты собираются здесь, инструменты проекта
  // приходят из WorkspacePage, панели сессии — из useSessionPanels.
  const zonePanels: Partial<Record<PanelKey, ReactNode>> = {
    chats: chatsPanel,
    ...p.panels,
    // Оглавление живёт ровно столько, сколько открытый в центре md: контент null —
    // и панель с кнопкой уходят с экрана сами
    toc: toc ? <TocPanel toc={toc} /> : undefined,
  };

  const videoCenter = useVideoCenter();

  // === Контекст чата (флаг chat-context) ===
  // Полоса — тонкий слой НАД существующей маршрутизацией: клик по материалу ведёт
  // ровно тем же путём, что клик по нему в панели (open-file из ленты, ридер,
  // задача-aside). Своей маршрутизации у неё нет.
  const hasContext = useHasChatContext(p.activeSession?.id ?? null);
  const contextVisible = !!p.activeSession && hasContext;
  const openContextEntry = (e: SessionContextEntry) => {
    if (e.type === 'file') { p.onOpenFileFromChat(e.id); return; }
    if (e.type === 'url') { p.onOpenReader?.(e.id); return; }
    // Задача открывается объектом, а не id: он уже загружен общим стором задач
    const task = getTaskById(e.id);
    if (task) p.onOpenTaskAside?.(task);
    else showToast('Контекст чата', 'Задача не найдена в этом проекте');
  };
  // Активная вкладка ВЫЧИСЛЯЕТСЯ из состояния центра — отдельного «что выбрано»
  // у полосы нет: оно разошлось бы с настоящим при любом открытии мимо неё
  const contextActive: ContextTarget | null = p.openFile ? { type: 'file', id: p.openFile }
    : p.readerState.open && p.readerState.url ? { type: 'url', id: p.readerState.url }
    : p.selectedTask ? { type: 'task', id: p.selectedTask.id }
    : null;
  // Вкладки — отдельной строкой сверху правого острова, над собственной шапкой
  // вьювера. Обёртку (фон, высоту, скругление под остров) рисуем здесь: пустой
  // контекст не должен оставлять от полосы даже отступа
  const contextTabs = contextVisible ? (
    <div style={{
      flexShrink: 0, display: 'flex', alignItems: 'center',
      padding: `${SP.xs}px ${SP.sm}px`, background: ISLAND.headerBg,
      borderBottom: `1px solid ${C.border}`,
      borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl,
    }}>
      <ChatContextBar
        projectId={p.project.id} sessionId={p.activeSession!.id} variant="tabs"
        active={contextActive} onOpen={openContextEntry}
        // Читатель общего проекта: только чтение (M2-W2M)
        readOnly={p.project.myRole === 'reader'}
      />
    </div>
  ) : null;

  // Фабрика центра-чата: одиночный режим — чат без рамки с шапкой-островом
  // (headerIsland), в split рядом с файлом — обычный вид внутри своего острова.
  // Чипы контекста — в шапке чата и ТОЛЬКО когда правой половины нет: при открытом
  // сплите полоса живёт вкладками над вьювером (см. contextTabs), и два ряда одних
  // и тех же материалов на экране были бы дублем. headerIsland здесь и есть признак
  // «чат занимает центр один» — сплит зовёт фабрику с false
  const contextChips = contextVisible ? (
    <ChatContextBar
      projectId={p.project.id} sessionId={p.activeSession!.id} variant="chips"
      onOpen={openContextEntry} isTablet={p.isTablet}
      // Читатель общего проекта: только чтение (M2-W2M)
      readOnly={p.project.myRole === 'reader'}
    />
  ) : null;

  const chatPanel = (headerIsland: boolean) => p.activeSession ? (
    <ChatPanel
      contextBar={headerIsland ? contextChips : undefined}
      session={p.activeSession} project={p.project} onOpenFile={p.onOpenFileFromChat} onOpenReader={p.onOpenReader}
      // Задача рядом с лентой — только там, где для split'а есть ширина: на планшете
      // центр отдан одному режиму целиком, и карточка доклада откроет детали модалкой
      onOpenTaskAside={p.isTablet ? undefined : p.onOpenTaskAside}
      pendingMessage={p.pendingMessage} onPendingMessageSent={p.onPendingMessageSent}
      onSessionUpdated={p.onSessionUpdated} onProjectUpdated={p.onProjectUpdated} onSubjectsChanged={p.onSubjectsChanged} isMobile={false} onWorkflowRunning={p.onWorkflowRunning}
      skills={p.skills} agents={p.agents}
      attachedFiles={p.attachedFiles} onAttachedFilesChange={p.onAttachedFilesChange}
      headerIsland={headerIsland}
      // Действия чата из шапки, которыми владеет экран: набор стены и уход из
      // удалённого чата (тот же колбэк, что чистит выбор после удаления в списке)
      onAddToWall={wallOn ? () => handleAddToWall(p.activeSession!) : undefined}
      onChatDeleted={p.onClearSession}
      availableChatIds={p.availableChatIds}
      // Детская проводка (Ф1j): части одного объекта — по своим местам; без child
      // все три undefined, т.е. взрослый чат как раньше
      childFeatures={p.child?.features}
      childFeedKinds={p.child?.feedKinds}
      childHeader={p.child?.header}
    />
  ) : p.child ? (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <ChildCenterEmpty dock={p.child.dock} />
    </div>
  ) : (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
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
            variant="primary" size="md" glow loading={p.creatingSession}
            onClick={p.onCreateSession} style={{ marginTop: 10 }}
            leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
          >
            Новый чат
          </Button>
        </div>
      </div>
    </div>
  );

  // В центре одиночный чат — единственный режим с колонкой фиксированной ширины,
  // поэтому только ему нужна компенсация перекоса зон (файл, доска, граф и превью
  // резиновые: им положено занимать всю колонку целиком).
  // Ширина — CHAT_COLUMN_W, а не CHAT_MAX_W: компенсации отдаётся только то, что
  // остаётся сверх ПОЛНОЙ потребности ленты (колонка + полоса прокрутки + отступ).
  // Но ленты может и не быть: пока чат не выбран, в центре стоит заставка вдвое уже,
  // и её потребность — SPLASH_W. Дашь тут CHAT_COLUMN_W — на окне ноутбука запаса
  // не останется вовсе, компенсация выродится в ноль и заставку перекосит.
  // «Центр занят другим окном» — ОДИН источник (lib/centerOccupancy), общий со
  // WorkspacePage (otherCenterOpen/автоскрытие страницы фичи): новое окно центра
  // добавляется одним полем, а не в два расходящихся перечня. Видео-центр —
  // «потребитель» свободного центра, а не его блокировщик: для centerFree его поле
  // гасим (иначе videoInCenter = videoCenter && centerFree было бы противоречием).
  const centerOccupancy: CenterOccupancy = {
    file: !!p.openFile,
    commit: !!p.openCommitSha,
    task: !!p.selectedTask,
    graph: p.graphOpen,
    reader: p.readerState.open,
    persona: personaOpen,
    teamCenter: p.teamCenterOpen,
    board: p.boardOpen,
    preview: p.previewOpen,
    terminalMobile: false,
    videoCenter: videoCenter != null,
  };
  const centerFree = !centerOccupiedByOther({ ...centerOccupancy, videoCenter: false });
  // Эфир и каталог занимают тот же остров, что файл и задача, — значит уступают им.
  // Уступка живёт ОДНИМ эффектом, а не колбэком в каждом из девяти открывателей
  // центра: те раскиданы по WorkspacePage, и один забытый вызов дал бы два острова
  // в одном месте раскладки.
  const videoInCenter = !!videoCenter && centerFree;
  // Кадр рядом с лентой (split) — как файл: сам КАДР и только на широком экране.
  // Каталог всегда во всю ширину: в половине от него остаётся один столбец обложек,
  // а выбирают канал именно глазами. На планшете центр отдан одному режиму целиком.
  const videoSplit = useVideoCenterSplit() && videoCenter === 'player' && !p.isTablet;
  const videoSplitCenter = videoInCenter && videoSplit;
  const chatOnly = centerFree && !videoInCenter;
  const centerContentW = chatOnly ? (p.activeSession ? CHAT_COLUMN_W : SPLASH_W) : undefined;
  const { rootRef: offsetRootRef, centerRef: offsetCenterRef } = useCenterOffset(centerContentW);

  // Занятость центра публикуем в стор видео: он и освободит остров от эфира, и
  // погасит кнопки «развернуть в центре», пока место занято. Гасить эфир прямо
  // отсюда было мало — центр, занятый ЗАРАНЕЕ, признак не менял, эффект молчал,
  // а кадр, отправленный в такой центр, исчезал и с экрана, и из панели.
  useEffect(() => {
    setVideoCenterBlocked(!centerFree);
    // Уходя со страницы, запрет снимаем: в «Чатах» центр видео доступен всегда
    return () => setVideoCenterBlocked(false);
  }, [centerFree]);

  // Центральный остров: карточка на холсте, внутри — оригинальная обёртка режима
  // (flex:1 в колонке острова растягивает её на всю высоту). По бокам — доп. воздух
  // (ISLAND.centerGap сверх зазора-сплиттера), чтобы карточка не липла к соседям
  const centerIsland = (children: ReactNode) => (
    <Island bg={C.bgMain} style={{ flex: 1, minWidth: 0, margin: `0 ${ISLAND.centerGap}px` }}>
      {children}
    </Island>
  );

  return (
    // Холст Islands: собственный relative-контекст (fullscreen-панель и планшетный
    // drawer RightPanelStack позиционируются absolute от него). Справа padding нет —
    // рельса инструментов прижата к краю окна.
    <div ref={offsetRootRef} style={{
      flex: 1, minWidth: 0, display: 'flex', position: 'relative',
      // Снизу — просторный pad, сверху — узкий gap под шапкой; по бокам 0 —
      // обе рельсы прижаты к краям окна.
      // Фон прозрачный: дудл-холст (CanvasBackdrop) рисует корень WorkspacePage
      padding: `${ISLAND.gap}px 0 ${ISLAND.pad}px 0`,
    }}>
      {/* === Слева: рельса иконок + её панели, под рельсой — док проектов ===
          Обе зоны получают ОДИН набор контента: панель рисует та зона, в которой
          она сейчас лежит, поэтому её можно перетащить с одной стороны на другую.
          Открытие/сворачивание — иконкой рельсы, ширина тянется её сплиттером.
          Док проектов в раскладке не участвует: он вторая капсула у края окна и
          переключает проект, не уводя из воркспейса. */}
      <PanelZone
        side="left"
        // Планшет: левая рельса тоже уходит в компакт-режим, иначе панель чатов шириной
        // ~300px на 768px окна съедает 39% ленты и ломает чтение. Гейт drawer'а по
        // windowWidth × PANEL_INLINE_MAX_SHARE (см. PanelZone), на широком планшете
        // (≥1000px) стек встаёт inline, как у правой зоны (строка 459).
        compact={p.isTablet}
        // Г5-д1 (дефект 68812ebd): у ребёнка список уроков — «всегда виден» экраном
        // (360 — постоянный сайдбар мобильной раскладки, 1280 — постоянная колонка
        // рельсы), а на 768 дровер компактной зоны стартовал пустым и ребёнок не мог
        // открыть существующий урок вовсе. Дефолтная панель дровера только ему;
        // взрослому undefined — раскладка как раньше.
        defaultCompactPanel={p.child ? 'chats' : undefined}
        // Г11 (дефект 034360be): ребёнку кнопки рельсы — 40px (тач-цель), взрослому
        // как было. Тот же p.child, что берёт детские панели и док предметов.
        railItemSize={p.child ? 'lg' : undefined}
        panels={zonePanels}
        allowedKeys={p.allowedKeys}
        railBadges={p.railBadges}
        sessionPanels={sessionPanels}
        onUserClose={p.onPanelUserClose}
        pluginPanelMeta={p.pluginPanelMeta}
        railFooter={
          // Вертикаль капсул у края окна: док проектов, под ним — док стены (вход в
          // режим «Стена»: клик или дроп карточки чата из панели «Чаты»)
          // flex: 1 — по высоте этой обёртки док проектов считает число видимых
          // иконок; без неё они все уезжали бы под лупу «ещё N»
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            {/* Детский ряд предметов вместо дока проектов (Ф1e/Ф1j): без child — взрослый док.
                childPlateVisible — плашка предмета только при закрытых панелях (L1, дефект
                36e0160d): при открытой панели «Чаты» fixed-плашка закрывала её заголовок */}
            <ProjectRail project={p.projectForEdit} onOpenSettings={p.onOpenProjectSettings} child={p.child?.dock} childPlateVisible={childPlateVisible} />
            {wallOn && <WallDock onOpenWall={p.onOpenWall!} />}
          </div>
        }
      />

      {/* === Центр: коммит → задача → персона → доска → файл/ридер (split/fullscreen) → чат ===
          Страница фичи (Ф2.3/C1) — СОСЕД центра: при открытой (openFeatureId) весь центр
          прячется display:none (не размонтируется), страница рисуется рядом. FeatureCenter —
          общий паттерн с мобильной веткой.
          «Последнее действие выигрывает»: страница уступает центр файлу, открытому ПОСЛЕ неё
          (свой макет или любой другой), а открытие страницы (вкл. смена фичи) возвращает её
          поверх ранее открытого файла. Страница остаётся смонтированной (display:none):
          закрыл файл — вернулась с прежним состоянием; файл при закрытии страницы не сбрасывается. */}
      <FeatureCenter open={!!p.openFeatureId} featureId={p.openFeatureId} projectId={p.project.id} projectOwnerId={p.project.ownerId ?? null} isMobile={false} onBack={p.onFeatureBack} onOpenFile={p.onOpenFileFromFeature} yielded={yielded}>
      {!p.openFile && !p.readerState.open && p.openCommitSha && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden', display: 'flex' }}>
          <GitCommitView project={p.project} sha={p.openCommitSha} initialPath={p.openCommitFile} onClose={p.onCloseCommit} />
        </div>
      )}

      {!p.openFile && !p.readerState.open && !p.openCommitSha && p.selectedTask && !taskSplit && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <TaskDetailsPane key={p.selectedTask.id} task={p.selectedTask} project={p.project} startInEdit={p.selectedTask.id === p.autoEditTaskId} onOpenSession={p.onOpenTaskSession} onOpenFile={p.onOpenFileFromTree} onClose={p.onCloseTask} onDeleted={p.onCloseTask} />
        </div>
      )}

      {/* Split чат|задача — задача открыта из карточки доклада в ленте: разговор остаётся
          слева, детали встают справа (тот же приём и тот же сплиттер, что у файла и ридера) */}
      {taskSplit && (
        <div ref={splitContainerRef} style={{ flex: 1, display: 'flex', overflow: 'hidden', minWidth: 0, margin: `0 ${ISLAND.centerGap}px` }}>
          <Island bg={C.bgMain} style={{ flex: chatFlex, minWidth: CHAT_SPLIT_MIN }}>
            <div style={{ flex: 1, overflow: 'hidden' }}>
              {chatPanel(false)}
            </div>
          </Island>
          <IslandSplitter orientation="v" active={dragging === 'split'} onMouseDown={handleSplitDrag} />
          <Island bg={C.bgMain} style={{ flex: 1, minWidth: 200 }}>
            {contextTabs}
            <div style={{ flex: 1, overflow: 'hidden' }}>
              <TaskDetailsPane key={p.selectedTask!.id} task={p.selectedTask!} project={p.project} onOpenSession={p.onOpenTaskSession} onOpenFile={p.onOpenFileFromTree} onClose={p.onCloseTask} onDeleted={p.onCloseTask} />
            </div>
          </Island>
        </div>
      )}

      {/* Студия персоны из панельки «Команда»: закрытие — крестиком справа
          (левой стрелки «назад» на десктопе нет) */}
      {!p.openFile && !p.readerState.open && !p.openCommitSha && !p.selectedTask && personaOpen && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <ProjectPersonaPane project={p.project} personaId={p.personaCreating ? null : p.selectedPersonaId} creating={p.personaCreating} onOpenChat={p.onOpenPersonaChat} onSelectPersona={p.onPersonaSelectAfterCreate} onCleared={p.onPersonaCleared} onClose={p.onPersonaCleared} />
        </div>
      )}

      {/* Командный центр (кнопка «Команда» в панельке персон) */}
      {!p.openFile && !p.readerState.open && !p.openCommitSha && !p.selectedTask && !personaOpen && p.teamCenterOpen && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden' }}>
          {p.teamCenterArea}
        </div>
      )}

      {/* Доска задач (вкладка «Доска» в панельке задач) */}
      {!p.openFile && !p.readerState.open && !p.openCommitSha && !p.selectedTask && !personaOpen && !p.teamCenterOpen && p.boardOpen && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden' }}>
          {p.boardArea}
        </div>
      )}

      {/* Превью dev-сервиса (выбран в панельке «Preview») */}
      {!p.openFile && !p.readerState.open && !p.openCommitSha && !p.selectedTask && !personaOpen && !p.teamCenterOpen && !p.boardOpen && p.previewOpen && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          {p.previewArea}
        </div>
      )}

      {/* Документ «Граф зависимостей» (открыт из панельки «Граф») */}
      {!p.openFile && !p.readerState.open && !p.openCommitSha && !p.selectedTask && !personaOpen && !p.teamCenterOpen && !p.boardOpen && !p.previewOpen && p.graphOpen && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          {p.graphArea}
        </div>
      )}

      {/* Во всю ширину центра идут каталог (в половине от него остаётся один столбец
          обложек) и кадр, развёрнутый тумблером в шапке. По умолчанию кадр стоит
          рядом с лентой — см. ветку split ниже. */}
      {videoInCenter && !videoSplitCenter && centerIsland(<VideoCenter />)}

      {/* Split чат|видео — те же два острова и тот же сплиттер, что у файла и задачи:
          смотреть, не бросая разговор, — то, ради чего кадр в центр и уводят */}
      {videoSplitCenter && (
        <div ref={splitContainerRef} style={{ flex: 1, display: 'flex', overflow: 'hidden', minWidth: 0, margin: `0 ${ISLAND.centerGap}px` }}>
          <Island bg={C.bgMain} style={{ flex: chatFlex, minWidth: CHAT_SPLIT_MIN }}>
            <div style={{ flex: 1, overflow: 'hidden' }}>
              {chatPanel(false)}
            </div>
          </Island>
          <IslandSplitter orientation="v" active={dragging === 'split'} onMouseDown={handleSplitDrag} />
          <Island bg={C.bgMain} style={{ flex: 1, minWidth: 200 }}>
            <VideoCenter />
          </Island>
        </div>
      )}

      {/* Одиночный чат — без рамки на холсте, в остров выделена только его шапка.
          overflow visible: композер стоит на нижней кромке зоны, и hidden срезал бы
          его тень (у ленты свой скролл, вылезать наружу нечему). Так же устроена
          обёртка centerBare в IslandScaffold, где чат живёт на холсте */}
      {chatOnly && (
        <div ref={offsetCenterRef} style={{ flex: 1, overflow: 'visible', minWidth: 0 }}>
          {chatPanel(true)}
        </div>
      )}

      {/* Split чат|файл — ДВА острова, ресайз живёт в зазоре между ними */}
      {p.openFile && (
      <div ref={fileHostRef} style={{ flex: 1, display: 'flex', minWidth: 0 }}>
      {fileSplit && (
        <div ref={splitContainerRef} style={{ flex: 1, display: 'flex', overflow: 'hidden', minWidth: 0, margin: `0 ${ISLAND.centerGap}px` }}>
          <Island bg={C.bgMain} style={{ flex: chatFlex, minWidth: CHAT_SPLIT_MIN }}>
            <div style={{ flex: 1, overflow: 'hidden' }}>
              {chatPanel(false)}
            </div>
          </Island>
          <IslandSplitter orientation="v" active={dragging === 'split'} onMouseDown={handleSplitDrag} />
          <Island bg={C.bgMain} style={{ flex: 1, minWidth: 200 }}>
            {contextTabs}
            <div style={{ flex: 1, overflow: 'hidden' }}>
              <FileViewer project={p.project} filePath={p.openFile} onClose={p.onCloseFile} onToggleFullscreen={p.onToggleFullscreen} initialTab={p.openFileDiffMode ? 'diff' : undefined} gitStagePath={p.gitStagePath ?? undefined} onOpenFile={p.onOpenDocLink} scrollToAnchor={p.scrollToAnchor} onFileBack={p.onFileBack} onFileForward={p.onFileForward} canFileBack={p.canFileBack} canFileForward={p.canFileForward} onTocChange={setToc} changedBy={p.changedBy?.get(p.openFile ?? '')} onOpenChat={p.onOpenTaskSession} sessionId={p.openFileSessionId} taskId={p.openFileTaskId} branch={p.openFileBranch} />
            </div>
          </Island>
        </div>
      )}

      {!fileSplit && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden' }}>
          {/* На планшете и на узком центре сплита нет — тумблер режима не показываем */}
          <FileViewer project={p.project} filePath={p.openFile} onClose={p.onCloseFile} onToggleFullscreen={p.isTablet || !p.fileFullscreen ? undefined : p.onToggleFullscreen} fullscreen={p.fileFullscreen} initialTab={p.openFileDiffMode ? 'diff' : undefined} gitStagePath={p.gitStagePath ?? undefined} onOpenFile={p.onOpenDocLink} scrollToAnchor={p.scrollToAnchor} onFileBack={p.onFileBack} onFileForward={p.onFileForward} canFileBack={p.canFileBack} canFileForward={p.canFileForward} onTocChange={setToc} changedBy={p.changedBy?.get(p.openFile ?? '')} onOpenChat={p.onOpenTaskSession} sessionId={p.openFileSessionId} taskId={p.openFileTaskId} branch={p.openFileBranch} />
        </div>
      )}
      </div>
      )}

      {/* Split чат|ридер — тот же приём, что у файла: два острова, общий сплиттер
          (файл и ридер взаимно вытесняют друг друга — одновременно не бывают) */}
      {!p.openFile && p.readerState.open && !p.readerState.expanded && !p.isTablet && (
        <div ref={splitContainerRef} style={{ flex: 1, display: 'flex', overflow: 'hidden', minWidth: 0, margin: `0 ${ISLAND.centerGap}px` }}>
          <Island bg={C.bgMain} style={{ flex: chatFlex, minWidth: CHAT_SPLIT_MIN }}>
            <div style={{ flex: 1, overflow: 'hidden' }}>
              {chatPanel(false)}
            </div>
          </Island>
          <IslandSplitter orientation="v" active={dragging === 'split'} onMouseDown={handleSplitDrag} />
          <Island bg={C.bgMain} style={{ flex: 1, minWidth: 200 }}>
            {contextTabs}
            <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              <ReaderHeaderBar state={p.readerState} actions={p.readerActions} onClose={p.readerActions.closeReader} />
              <ReaderBody state={p.readerState} actions={p.readerActions} onClose={p.readerActions.closeReader} />
            </div>
          </Island>
        </div>
      )}

      {!p.openFile && p.readerState.open && (p.readerState.expanded || p.isTablet) && centerIsland(
        <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          {/* На планшете и на узком центре сплита нет — тумблер режима не показываем */}
          <ReaderHeaderBar state={p.readerState} actions={p.readerActions} onClose={p.readerActions.closeReader} isTablet={p.isTablet} />
          <ReaderBody state={p.readerState} actions={p.readerActions} onClose={p.readerActions.closeReader} />
        </div>
      )}
      </FeatureCenter>

      {/* === Справа: стек рабочих панелей + рельса иконок === */}
      <PanelZone
        side="right"
        compact={p.isTablet}
        // Г11: та же детская тач-цель, что левой зоне (см. левый PanelZone)
        railItemSize={p.child ? 'lg' : undefined}
        panels={zonePanels}
        allowedKeys={p.allowedKeys}
        railBadges={p.railBadges}
        sessionPanels={sessionPanels}
        onUserClose={p.onPanelUserClose}
        centerFileOpen={!!p.openFile}
        pluginPanelMeta={p.pluginPanelMeta}
      />
    </div>
  );
}
