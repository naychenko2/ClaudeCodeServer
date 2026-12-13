import { useState, useEffect, useRef, useCallback, lazy, Suspense, createElement } from 'react'
import type { Project, ProjectSubject, AuthState, ChildSurface } from './types'
import { C } from './lib/design'
import { mergeSubjectRegistry } from './lib/chatSubjects'
import { ChildSubjectPicker } from './features/childMode/ChildSubjectPicker'
import { LoginPage } from './pages/LoginPage'
import { ProjectListPage } from './pages/ProjectListPage'
import { ChatsPage } from './pages/ChatsPage'
import { MorePage } from './pages/MorePage'
import { MobileTabBar } from './components/MobileTabBar'
import { shouldHideTabbar } from './lib/tabStack'
import { stackDestForTab, syncTabStackFromHash } from './lib/tabStackNav'
import { WorkspacePage } from './pages/WorkspacePage'
import type { ChildSubjectWithViewers } from './features/childMode/api'
import type { HubTabValue } from './components/HubTabs'
import { moduleIdOf, subsystemKeyOf, subsystemTabValue } from './components/HubTabs'
import { ModuleScreen } from './components/modules/ModuleScreen'
import { loadModules } from './lib/modules'
import { loadSubsystemRemotes } from './lib/subsystems/registry'
import { VideoFloat } from './features/video/VideoFloat'
import { VideoStageFrame } from './features/video/VideoStageFrame'
import { useVideoStage } from './lib/videoStage'
import { UpdatePrompt } from './components/UpdatePrompt'
import { showToast } from './lib/toast'
import { NotificationToasts } from './components/NotificationToasts'
import { DeployHost } from './components/DeployHost'
import { ProductHistory } from './components/ProductHistory'
import { GlobalSearch } from './components/GlobalSearch'
import { AiLauncher } from './components/ai/AiLauncher'
import { OPEN_GLOBAL_SEARCH_EVENT } from './lib/ai/actions'
import { resetAiAwaiting } from './lib/ai/awaiting'
import { PRODUCT_HISTORY_EVENT, productHistorySeenKey } from './components/HubHeader'
import { initConnectivity, invalidateTokenCache, readStoredToken, readStoredUserId } from './lib/offline'
import { installSelectionScopes } from './lib/selectionScope'
import { LoadingScreen } from './components/ui/LoadingScreen'
import { SubsystemDisabledState } from './components/SubsystemDisabledState'
import { recordRecentProject } from './lib/pinnedProjects'
import { useOnline } from './hooks/useOnline'
import { useThemeColor } from './hooks/useThemeColor'
import { projectMainColor } from './features/projects/projectUtil'
import { runOfflineSnapshot, syncProjectFiles, drainOfflineQueues } from './lib/sync'
import { onFilesChanged, onMessage, onProjectAccessRevoked, resetConnection } from './lib/signalr'
import { resetTerminalConnection } from './lib/terminalSignalr'
import { resetAgentHubs } from './lib/agentHub'
import { dropProjectFromCache, onProjectIconBackfilled } from './features/projects/useAllProjects'
import { loadWorkspaceState } from './lib/workspaceState'
import { navPush, navReplace, parseHash, getNav, nextNavIdx, NAV_CHANGE_EVENT, type NavSnapshot } from './lib/nav'
import { pendingChatOnPop, encodePendingChat } from './lib/pendingProjectChat'
import { beginSelfNav, consumeSelfNav } from './lib/selfNav'
import { requestOpenModelsSpend } from './lib/modelProvidersNav'
import { api } from './lib/api'
import { notificationTargetUrl } from './swPush'
import { idbClear } from './lib/idb'
import { resetChatContextMemory } from './lib/chatContext/forget'
import { runLogoutResets } from './lib/logoutReset'
import { setAllFlags, useFeatureFlagsRefresh } from './lib/featureFlags'
import { SUBSYSTEMS, isSubsystemEnabled, setAllSubsystems, useSubsystem } from './lib/subsystems'
import { getSubsystem, getSubsystemTab } from './lib/subsystems/registry'
import { setMeFromServer, clearMe, useMe } from './lib/defaultPersona'
import { wireTabOwnerGuard } from './lib/tabOwnerGuard'
import { IntroChatPage, ProjectIntroChatPage, OPEN_INTRO_EVENT } from './features/onboarding/OnboardingPage'
import { getWallReturn, isWallActive, setWallActive, setWallReturn } from './lib/wallMode'
import { setPersonasChildMode } from './lib/personas'
import { useWallFocusProject, resetWallOwner } from './features/wall/wallStore'
import { setCtxThresholdsFromServer } from './lib/contextPrefs'
import { resetCacheWarnOnLogout, setCacheWarnThresholdsFromServer } from './lib/cacheWarnPrefs'
import { resetSpendTokenMode, setSpendTokenModeFromServer } from './features/spend/spendTokenMode'
import { resetFeaturesIndexOwner } from './lib/featuresIndex'
import { useIsMobile } from './lib/breakpoints'
import { loadModels } from './lib/models'
import { CalendarPage } from './features/tasks/CalendarPage'
// Раздел «Заметки» приходит из реестра подсистем (manifest.tab, ленивый компонент):
// прямой импорт страницы здесь больше не нужен — каркас резолвит его по ключу
// раздела. См. lib/subsystems/registry.
import { PersonasStudioScreen } from './pages/personas/PersonasStudioScreen'
import { ensureNotificationsSubscribed } from './lib/notifications'
import { KnowledgePage } from './features/knowledge/KnowledgePage'
import { SpecialtiesStudioScreen } from './pages/specialties/SpecialtiesStudioScreen'
import { NotificationsPage } from './features/notifications/NotificationsPage'
import { HomePage } from './pages/HomePage'
import { WallPage } from './pages/WallPage'
import { ModulesPage } from './pages/ModulesPage'
import { TelemetryPage } from './features/telemetry/TelemetryPage'
import { setPendingIncident, INCIDENT_OPEN_EVENT } from './features/telemetry/incidentLink'
import { OPEN_SPEND_EVENT } from './lib/spendContract'
import { useUiInspector, setUiInspectorAdmin, wireUiInspectorHotkey } from './lib/uiInspector'
import { UiInspectorOverlay } from './features/inspector/UiInspectorOverlay'

const OPEN_PROJECT_KEY = 'cc_open_project'
// Потолок ожидания MF-remote подсистем на старте (см. вызов loadSubsystemRemotes):
// раздел подсистемы должен быть зарегистрирован до первого рендера, но недоступный
// remote не имеет права задерживать вход в оболочку дольше этого срока.
const SUBSYSTEM_REMOTES_WAIT_MS = 2_000

const HUB_TAB_KEY = 'cc_hub_tab'
// Значение вкладки подсистемы «Заметки» — динамическое (`subsystem:notes`), оно не
// входит в union HubTab, а вставляется в таббар из реестра по manifest.order. Экранный
// ключ навигации остаётся 'notes': деплинки #/notes и событие cc-open-note не меняются.
const NOTES_TAB: HubTabValue = subsystemTabValue('notes')
const SPEND_TAB: HubTabValue = subsystemTabValue('spend')

// Витрина дизайн-системы — dev-only. Открывается по #/ui-kit, в обход авторизации
// и обычной навигации. import.meta.env.DEV → Vite DCE вычищает и компонент, и роут
// из production-бандла (в prod здесь просто null).
const UiKitPage = import.meta.env.DEV
  ? lazy(() => import('./dev/UiKitPage').then(m => ({ default: m.UiKitPage })))
  : null;

// Симуляция паузы планирования (индикатор «Команда готовит план…») — тоже dev-only
const TeamPlanSimPage = import.meta.env.DEV
  ? lazy(() => import('./dev/TeamPlanSimPage').then(m => ({ default: m.TeamPlanSimPage })))
  : null;

function isDevUiKitHash(): boolean {
  return window.location.hash === '#/ui-kit';
}

function isDevTeamPlanSimHash(): boolean {
  return window.location.hash === '#/team-plan-sim';
}

// Ревью ee2959e0 (возврат QA-2): соответствует ли снимок текущему адресу. Внешняя
// смена hash (вставка адреса в строку, кликовая ссылка) в браузере порождает
// popstate РАНЬШЕ hashchange (порядок ["popstate","hashchange"]), но запись
// истории при этом НЕ новая: браузер переиспользует текущую, и её снимок
// принадлежит СТАРОМУ адресу. Настоящий обход истории («назад/вперёд») —
// обратный случай: снимок записан в ту же запись, что и её hash (navPush/
// navReplace пишут их вместе через toHash), поэтому поля совпадают.
// Без этой сверки гейт обхода глушил ВНЕШНИЙ hashchange целиком: ветки
// глубоких адресов (чат, фича, специальности) видели маркер и выходили —
// раздел не открывался вовсе.
function snapshotMatchesHash(s: NavSnapshot | null, hash: string): boolean {
  const t = parseHash(hash);
  if (!s || !t || s.screen !== t.screen) return false;
  if (s.screen === 'project') {
    // Адрес несёт только id проекта: полное совпадение снимка невозможно,
    // сверяем глубокие поля, которые toHash кладёт сегментами. Приоритет
    // сегментов у toHash: task > file > board > feature > chatId — chatId
    // попадает в адрес, только когда ни одно из полей выше не задано.
    // Страница фичи из чата несёт в снимке {feature, chatId} (navPush
    // WorkspacePage), а в адресе — лишь /feature/{fid}: сверять chatId,
    // которого в адресе нет, значит НИКОГДА не совпадать со своей же
    // записью — настоящий обход истории к такой записи не ставил бы маркер
    // обхода, гейт пропускал бы cc-open-url, и страница повторо-открывалась
    // бы (дубль записи, стёртый указатель «← К чату»). Поэтому chatId
    // сверяем только когда toHash его действительно кладёт в адрес.
    const chatIdInHash = !s.task && !s.file && !s.board && !s.feature;
    return (chatIdInHash ? (s.chatId ?? null) === (t.chatId ?? null) : true)
      && (s.task ?? null) === (t.taskId ?? null)
      && (s.file ?? null) === (t.file ?? null)
      && (s.board ?? false) === (t.board ?? false)
      && (s.feature ?? null) === (t.featureId ?? null)
      && (s.persona ?? null) === (t.personaId ?? null);
  }
  if (s.screen === 'specialties') {
    return (s.specialty ?? null) === (t.specialtyKey ?? null)
      && !!s.specialtyEdit === !!t.specialtyEdit
      && !!s.specialtyCreate === !!t.specialtyCreate;
  }
  return true;
}

// Dev-only витрины служебных экранов, которые иначе видно лишь при стечении
// обстоятельств: #/boom роняет рендер намеренно (заглушка ErrorBoundary),
// #/boot показывает заставку старта (обычно она мелькает доли секунды и лишь
// на медленной загрузке). Признак снимается ЗДЕСЬ, при загрузке модуля:
// навигация ниже приводит незнакомый hash к известному экрану ещё до первого
// рендера, и проверка внутри компонента его уже не увидела бы.
// В prod обе ветки вырезаются вместе с DEV.
const devBoom = import.meta.env.DEV && window.location.hash === '#/boom';
const devBoot = import.meta.env.DEV && window.location.hash === '#/boot';

// Диплинк из hash-URL (#/calendar, #/project/{id}/task/{tid}…) — читаем один раз
// при загрузке страницы, до первого рендера (WorkspacePage заберёт pending-значения)
const initialHash = parseHash()
if (initialHash?.screen === 'project' && initialHash.projectId) {
  // Формат «projectId|taskId» — WorkspacePage чужого проекта не заберёт значение
  if (initialHash.taskId) sessionStorage.setItem('cc_pending_task', `${initialHash.projectId}|${initialHash.taskId}`)
  if (initialHash.file) sessionStorage.setItem('cc_pending_file', `${initialHash.projectId}|${initialHash.file}`)
  // Диплинк на чат внутри проекта: #/project/{id}/chat/{chatId}
  if (initialHash.chatId) sessionStorage.setItem('cc_pending_project_chat', `${initialHash.projectId}|${initialHash.chatId}`)
}
// Диплинк #/models — «Модели и расход» на вкладке «Расход» (уведомление об обновлении
// claude CLI). Пендинг ставим до первого рендера: хост модалки (HubHeader/WorkspacePage)
// подхватит его при маунте, а эффекты детей идут раньше эффектов App
if (initialHash?.modelsSpend) requestOpenModelsSpend('quotas')
// Диплинк #/calendar/task/{id} — личная задача, модал деталей поверх календаря
if (initialHash?.screen === 'calendar' && initialHash.taskId) {
  sessionStorage.setItem('cc_pending_calendar_task', initialHash.taskId)
}
// Диплинк #/chats/{id} — конкретный чат: ChatsPage читает активный чат
// из nav-снимка или localStorage при монтировании
if (initialHash?.screen === 'chats' && initialHash.chatId) {
  localStorage.setItem('cc_open_chat', initialHash.chatId)
}
// Диплинк #/telemetry/incident/{fingerprint} — карточка инцидента из уведомления
// об алерте: TelemetryPage забирает отпечаток при монтировании
if (initialHash?.screen === 'telemetry' && initialHash.incidentFingerprint) {
  setPendingIncident(initialHash.incidentFingerprint)
}

export default function App() {
  // Авторизация — из localStorage (постоянно) или sessionStorage (saveKey=false)
  const [auth, setAuth] = useState<AuthState | null>(() => {
    const token = readStoredToken()
    if (!token) return null
    const url = localStorage.getItem('cc_server_url') || window.location.origin
    const username = localStorage.getItem('cc_username') || ''
    const displayName = localStorage.getItem('cc_display_name') || undefined
    const role = sessionStorage.getItem('cc_role') || localStorage.getItem('cc_role') || undefined
    const id = readStoredUserId() ?? undefined
    return { serverUrl: url, token, username, displayName, role, id }
  })
  // Если токен восстановлен из localStorage — ждём ответа сервера перед показом контента,
  // чтобы не было flash рабочего экрана с последующим переключением на пустой фон.
  // Что показывают вне панели: плавающее окно рисуем здесь, центр — сами страницы
  const floatingVideo = useVideoStage()

  const [authChecking, setAuthChecking] = useState<boolean>(() => {
    return !!readStoredToken()
  })
  // Открытый проект — восстанавливаем из localStorage, чтобы рефреш возвращал туда, где был.
  // Состояние внутри проекта (активный чат/файл/панели) восстанавливает сама WorkspacePage.
  const [project, setProject] = useState<Project | null>(() => {
    try {
      const raw = localStorage.getItem(OPEN_PROJECT_KEY)
      return raw ? (JSON.parse(raw) as Project) : null
    } catch {
      return null
    }
  })
  // Доступ к открытому проекту отозван (QA-1): сообщение для списка проектов — его рисует
  // ProjectListPage по этому снимку. Снимок гасится любым переходом в проект или раздел:
  // он объясняет внезапный выход, а не постоянная плашка.
  const [accessNotice, setAccessNotice] = useState<{ projectId: string; ownerDisplayName?: string | null } | null>(null)
  // Детская поверхность (Ф1f, ADR-041 ред. 8, решение 76): копия поля childSurface из me-ответа.
  // Живёт только в детском маршруте: undefined = не ребёнок (взрослый экран как раньше);
  // null = детский профиль без снимка — WorkspacePage рисует «нет связи», а не взрослый набор.
  const [childSurface, setChildSurface] = useState<ChildSurface | null | undefined>(undefined)
  // Г20: тап по плитке пикера, у которой нет проекта-предмета (его удалили из воркспейса),
  // раньше молчал — ребёнок жмёт и ничего не происходит. Снимок id предмета, который не
  // открылся: его рисует пикер спокойной плашкой («попроси взрослого»). Гасится самим
  // следующим тапом — новый тап обязан дать свой исход, а не чужой прошлый.
  const [subjectMiss, setSubjectMiss] = useState<string | null>(null)

  // Активная вкладка хаба — вне открытого проекта. Стартовый экран — дашборд «Домой»:
  // hash-диплинк приоритетнее, а без hash всегда открывается 'home'. Ключ HUB_TAB_KEY
  // теперь write-only (старт его НЕ читает) — записи по коду оставлены как навигационная
  // память для будущего, но на выбор стартового экрана не влияют.
  // Гейт подсистемы «Заметки»: при выключенной notes (диплинк #/notes/#/notes/{id})
  // ведём в «Чаты» — старый URL был открыт, когда подсистема ещё работала, и без
  // fallback человек пришёл бы на пустую страницу с ошибкой. Стор к моменту
  // useState обычно уже сидирован ответом /api/auth/me, но если нет (холодный старт
  // без авторизации или первый кадр до резолва) — isSubsystemEnabled вернёт false
  // по умолчанию, и это та же безопасная ветка.
  // Плюс проверка регистрации в бандле: ключ с бэка приходит независимо от наличия
  // фичи, и без неё диплинк #/notes после удаления features/notes вёл бы на пустоту.
  const notesRegistered = getSubsystem('notes') !== undefined
  const notesOnInit = isSubsystemEnabled(SUBSYSTEMS.notes) && notesRegistered
  const [hubTab, setHubTab] = useState<HubTabValue>(() => {
    if (initialHash?.screen === 'home') return 'home'
    if (initialHash?.screen === 'calendar') return 'calendar'
    if (initialHash?.screen === 'chats') return 'chats'
    if (initialHash?.screen === 'wall') return 'wall'
    if (initialHash?.screen === 'modules') return 'modules'
    if (initialHash?.screen === 'notes') return notesOnInit ? NOTES_TAB : 'chats'
    if (initialHash?.screen === 'personas') return 'personas'
    if (initialHash?.screen === 'specialties') return 'specialties'
    if (initialHash?.screen === 'knowledge') return 'knowledge'
    if (initialHash?.screen === 'spend') return SPEND_TAB
    if (initialHash?.screen === 'telemetry') return 'telemetry'
    if (initialHash?.screen === 'more') return 'more'
    if (initialHash?.screen === 'notifications') return 'notifications'
    if (initialHash?.screen === 'module' && initialHash.moduleId) return `module:${initialHash.moduleId}` as HubTabValue
    if (initialHash?.screen === 'projects' || initialHash?.screen === 'project') return 'projects'
    return 'home'
  })
  // Реактивный гейт подсистемы «Заметки»: подписка на стор ловит отключение
  // админом на лету и уводит с раздела. Используется в seed-снимке, hashchange
  // и switchHubTab ниже — единая точка правды, чтобы все три пути вели в «Чаты»
  // одинаково. Регистрация в бандле (notesRegistered) — чтобы при удалённой фиче
  // не осталось пилюли/раздела на пустой экран.
  const notesOn = useSubsystem(SUBSYSTEMS.notes) && notesRegistered
  const fallbackIfNotesOff = (t: HubTabValue): HubTabValue =>
    (t === NOTES_TAB && !notesOn) ? 'chats' : t
  const effectiveHubTab: HubTabValue = fallbackIfNotesOff(hubTab)
  // Активный раздел-подсистема: если effectiveHubTab — подсистемная вкладка
  // (`subsystem:{key}`), компонент берём из реестра ПО КЛЮЧУ (не только для Notes).
  // Регистрация статична, читаем в рендере: undefined — раздел не зарегистрирован,
  // ветка отрисует пустоту.
  const activeSubsystemKey = subsystemKeyOf(effectiveHubTab)
  const ActiveSubsystemTab = activeSubsystemKey ? getSubsystemTab(activeSubsystemKey) : undefined

  // Цвет титлбара окна (Chromium: meta[name=theme-color]): внутри открытого
  // проекта — фирменный цвет проекта, вне — акцент текущей темы. «Спящий»
  // проект (уход в «Чаты»/«Заметки» без выхода) НЕ красит: красим только когда
  // WorkspacePage реально на экране, т.е. вкладка хаба — 'projects'.
  // На «Стене» шапка идёт за ФОКУСНОЙ колонкой (её проект); внепроектный чат в
  // фокусе — акцент, как и везде вне проекта. Хук зовём отсюда, а не из WallPage:
  // meta один на документ, второй useThemeColor за него дрался бы (эффекты детей
  // отрабатывают раньше родителя, и App затирал бы цвет стены).
  const inProjectScreen = effectiveHubTab === 'projects' && !!project;
  const wallFocusProject = useWallFocusProject();
  const wallProject = effectiveHubTab === 'wall' ? wallFocusProject : null;
  useThemeColor(
    inProjectScreen ? projectMainColor(project!)
      : wallProject ? projectMainColor(wallProject)
        : C.accent
  );

  // Витрина дизайн-системы #/ui-kit — переключается по hash без перезагрузки,
  // работает без авторизации (на экране входа тоже). В prod UiKitPage === null,
  // условие всегда ложно и режим не активируется.
  const [uiKitMode, setUiKitMode] = useState(() => isDevUiKitHash())
  const [teamPlanSimMode, setTeamPlanSimMode] = useState(() => isDevTeamPlanSimHash())

  // Демо экрана ошибки #/boom (dev). Начальное значение — из константы модуля:
  // на старте hash успевают нормализовать до первого рендера. Обратно режим не
  // выключается: из упавшего дерева возвращают кнопки самой заглушки.
  const [boomMode, setBoomMode] = useState(devBoom)

  // Демо заставки старта #/boot (dev). В отличие от #/boom выключается сам при
  // смене hash: заставка своих кнопок не имеет, и выходом служит любая навигация
  // (клик по ней, «назад» браузера).
  const [bootMode, setBootMode] = useState(devBoot)

  // «Что нового» — продуктовая история по всем проектам. Overlay на верхнем уровне,
  // открывается из HubHeader (событие) из любого раздела.
  const [historyOpen, setHistoryOpen] = useState(false)
  // Защита от повторного клика «✕»: history.back() асинхронен — до прихода popstate второй
  // клик видит тот же снимок с historyOverlay и уводит историю ещё на шаг назад (двойной
  // клик обязан давать ровно ОДИН шаг). Тот же страж, что у знакомства (introClosingRef).
  // Флаг ставится на первый back(), сбрасывается по popstate (обход завершён — своего
  // back() «в пути» больше нет) и при новом открытии overlay.
  const historyClosingRef = useRef(false)
  useEffect(() => {
    const open = () => {
      setHistoryOpen(true)
      historyClosingRef.current = false
      // Вписываем открытие в browser history (#/history поверх текущего снимка с флагом):
      // Back закрывает overlay и возвращает на исходную страницу, «вперёд» — открывает снова.
      // Индекс записи (Z-1д) штампует nextNavIdx: запись — новая позиция, а не унаследованный
      // индекс позиции под ней, иначе «назад» с overlay читался бы как «тот же индекс»
      if (!(window.history.state as { historyOverlay?: boolean } | null)?.historyOverlay) {
        window.history.pushState({ ...(window.history.state ?? {}), navIdx: nextNavIdx(), historyOverlay: true }, '', '#/history')
      }
      // Фиксируем момент просмотра — от него отсчитывается бейдж новых изменений.
      // Ключ per-user (актуальный id на момент открытия), чтобы на одном устройстве
      // у разных аккаунтов была своя отметка.
      try {
        const uid = readStoredUserId() ?? undefined
        localStorage.setItem(productHistorySeenKey(uid), new Date().toISOString())
      } catch { /* ignore */ }
    }
    window.addEventListener(PRODUCT_HISTORY_EVENT, open)
    // Диплинк #/history при полной загрузке страницы — открываем overlay штатным путём
    if (initialHash?.history) open()
    return () => window.removeEventListener(PRODUCT_HISTORY_EVENT, open)
  }, [])

  // Синхронизация overlay «Что нового» с кнопками «назад/вперёд»: состояние открытости
  // повторяет флаг historyOverlay в снимке истории (Back — закрыть, Forward — открыть)
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      setHistoryOpen(!!(e.state as { historyOverlay?: boolean } | null)?.historyOverlay)
      // Обход завершён — своего back() «в пути» больше нет: флаг сбрасываем, чтобы
      // overlay закрывался снова (в т.ч. если «вперёд» открыл его заново)
      historyClosingRef.current = false
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // Знакомство — overlay поверх обычной навигации, план §4, п.4.5. Без projectId —
  // личное, с { projectId } в detail — проектное (в паре с 4.3 это единственный способ
  // показать интервью: гейта, который его открывал бы автоматически, больше нет —
  // только приглашение, волна 5).
  // Защита от повторного клика «Позже»: history.back() асинхронен — до прихода popstate
  // второй клик видит тот же снимок с introOverlay и уводит историю ещё на шаг назад
  // (двойной клик обязан давать ровно ОДИН шаг). Флаг «уходим» ставится на первый back(),
  // сбрасывается, когда popstate действительно закрыл overlay, и при новом открытии.
  const introClosingRef = useRef(false)
  const [introCtx, setIntroCtx] = useState<{ projectId?: string } | null>(null)
  useEffect(() => {
    const open = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId?: string }>).detail ?? {}
      setIntroCtx(detail)
      introClosingRef.current = false
      if (!(window.history.state as { introOverlay?: boolean } | null)?.introOverlay) {
        // Индекс записи штампует nextNavIdx — тот же принцип, что у «Что нового» (Z-1д)
        window.history.pushState({ ...(window.history.state ?? {}), navIdx: nextNavIdx(), introOverlay: true }, '', '#/intro')
      }
    }
    window.addEventListener(OPEN_INTRO_EVENT, open)
    if (initialHash?.intro) open(new Event(OPEN_INTRO_EVENT))
    return () => window.removeEventListener(OPEN_INTRO_EVENT, open)
  }, [])

  // Синхронизация overlay знакомства с кнопками «назад/вперёд» — тот же приём, что у «Что нового»
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      if (!(e.state as { introOverlay?: boolean } | null)?.introOverlay) {
        setIntroCtx(null)
        introClosingRef.current = false
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const closeIntro = () => {
    // M2-E2д-3: собственный обход — маркер: popstate не должен отменять незавершённый вход
    if ((window.history.state as { introOverlay?: boolean } | null)?.introOverlay) {
      // back() уже в пути (повторный клик до popstate) — второго шага не даём
      if (introClosingRef.current) return
      introClosingRef.current = true
      beginSelfNav(window.location.hash)
      window.history.back()
    } else {
      setIntroCtx(null)
    }
  }

  // Уход в раздел из «глубокого» места (открытый проект, заметка, файл, задача, персона,
  // база знаний, чат) добавляет запись в историю, а не затирает текущую: иначе снимок того, откуда
  // ушли, пропадает и Back уводит мимо. Латеральные переходы с плоского экрана — replace.
  const navToSection = (dest: NavSnapshot) => {
    const cur = getNav()
    const deep = !!cur && (cur.screen === 'project' || !!cur.note || !!cur.file || !!cur.task || !!cur.persona || !!cur.knowledge || !!cur.chatId)
    if (deep) navPush(dest)
    else navReplace(dest)
  }

  // Раздел «Аналитика токенов» — полноценная вкладка хаба (вход через меню аватара,
  // как «Знания»). Контекст открытия (фильтр/день/паспорт хода) заложит openSpend()
  // в stash (spendContract.stashSpendContext), а SpendScreen заберёт его при монтировании.
  // Хост слушает событие только ради переключения активной вкладки.
  useEffect(() => {
    const open = () => {
      localStorage.setItem(HUB_TAB_KEY, SPEND_TAB)
      setHubTab(SPEND_TAB)
      navToSection({ screen: 'spend' })
    }
    window.addEventListener(OPEN_SPEND_EVENT, open)
    return () => window.removeEventListener(OPEN_SPEND_EVENT, open)
  }, [])

  // Единый поиск, открытый из AI-палитры (App-уровневый оверлей, независимый от шапки)
  const [aiSearchOpen, setAiSearchOpen] = useState(false)
  useEffect(() => {
    const open = () => setAiSearchOpen(true)
    window.addEventListener(OPEN_GLOBAL_SEARCH_EVENT, open)
    return () => window.removeEventListener(OPEN_GLOBAL_SEARCH_EVENT, open)
  }, [])

  // Переход в раздел «Заметки» по клику на [[wikilink]] из файлов/чата.
  // Целевая заметка передаётся через sessionStorage (cc_pending_note_title),
  // NotesPage подхватывает её при монтировании и по тому же событию.
  useEffect(() => {
    const open = () => { localStorage.setItem(HUB_TAB_KEY, NOTES_TAB); setHubTab(NOTES_TAB); navToSection({ screen: 'notes' }) }
    window.addEventListener('cc-open-note', open)
    return () => window.removeEventListener('cc-open-note', open)
  }, [])

  // Открытие внепроектного чата по id: переключаем раздел на «Чаты» и кладём id в
  // cc_open_chat — ChatsPage подхватит при монтировании. Канал общий с форком чата
  // (cc-open-chat) и уведомлениями проактивных персон.
  // Объявлено ДО эффекта-слушателя ниже: обращение к функции выше её объявления не даёт
  // эффекту видеть свежее значение (react-hooks/immutability).
  const openChatById = (chatId: string) => {
    localStorage.setItem('cc_open_chat', chatId)
    localStorage.setItem(HUB_TAB_KEY, 'chats')
    setHubTab('chats')
    // Раздел «Чаты» уже на экране — запись чата кладёт сам ChatsPage (тот же cc-open-chat):
    // вторая запись отсюда перезаписала бы прежний чат, и «назад» проскакивал бы его
    if (getNav()?.screen !== 'chats') navToSection({ screen: 'chats', chatId })
  }

  // Форк чата от лица другой персоны (кнопка «Сменить персону» в чате) для глобальной
  // персоны: переключаемся в раздел «Чаты», где ChatsPage откроет новый чат по id.
  // Канал общий с уведомлениями проактивных персон (#/chats/{id}) — все они зовут
  // openChatById с одним и тем же контрактом.
  useEffect(() => {
    const open = (e: Event) => {
      const chatId = (e as CustomEvent<{ chatId?: string }>).detail?.chatId
      if (chatId) openChatById(chatId)
    }
    window.addEventListener('cc-open-chat', open)
    return () => window.removeEventListener('cc-open-chat', open)
  }, [])

  // Диплинк #/project/{id}/chat/{chatId} при полной загрузке страницы (клик по пушу
  // из service worker), когда нужный проект УЖЕ восстановлен из localStorage: WorkspacePage
  // смонтирован, сам он ничего не перечитает — будим его событием, чат лежит в sessionStorage.
  // Если проект другой или не открыт, его грузит и пушит в историю эффект диплинка ниже
  // (он ждёт авторизации и кладёт chatId в снимок) — здесь этого делать НЕ надо, иначе
  // получаются два api.projects.list() и две записи истории на один диплинк.
  useEffect(() => {
    if (!initialHash || initialHash.screen !== 'project' || !initialHash.chatId) return;
    if (initialHash.projectId && project?.id === initialHash.projectId) {
      window.dispatchEvent(new Event('cc-pending-project-chat'));
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Переход к чату проектной персоны из раздела «Персоны»: открываем её проект.
  // Стартовую сессию студия персон кладёт в sessionStorage (cc_pending_session) — её
  // подхватывает WorkspacePage при монтировании.
  useEffect(() => {
    const open = (e: Event) => {
      const p = (e as CustomEvent<{ project?: Project }>).detail?.project
      if (!p) return
      localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(p))
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      navPush({ screen: 'project', project: p, view: 'sidebar', file: null })
      setProject(p)
      setHubTab('projects')
    }
    window.addEventListener('cc-open-session', open)
    return () => window.removeEventListener('cc-open-session', open)
  }, [])
  const isMobileView = useIsMobile()

  // Таббар каркаса Г (Ф3): по маршруту решает tabStack (HIDE_TABBAR). Слушаем nav-событие
  // (navPush/navReplace его шлют сами) и popstate (назад/вперёд браузера): так таббар
  // скрывается сразу при открытии чата (navPush из ChatsPage) и возвращается на списке.
  const [hideTabbar, setHideTabbar] = useState(() => shouldHideTabbar(window.location.hash))
  useEffect(() => {
    const sync = () => setHideTabbar(shouldHideTabbar(window.location.hash))
    window.addEventListener(NAV_CHANGE_EVENT, sync)
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener(NAV_CHANGE_EVENT, sync)
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [])
  // Стор дефолт-персоны/онбординга (фича default-personas-onboarding): обязательного
  // гейта первого входа больше нет (знакомство — приглашение из раздела «Персоны»,
  // см. п.5), но стор нужен ниже — оверлей знакомства (п.4.5) ждёт me.loaded.
  const me = useMe()
  // Взрослые побочные эффекты (список проектов, диплинки, уведомления, синхронизация) стартуют
  // только когда /me получен и профиль не детский: гейт стоит ДО эффектов, а не после них
  const adultBlocked = !!auth && (authChecking || me.isChild)

  const online = useOnline()
  const onlineRef = useRef(online)
  useEffect(() => { onlineRef.current = online }, [online])
  const useOnlineRef = useRef(() => onlineRef.current)
  // Текущий проект — приоритет для снапшота при выходе из офлайна (без ре-триггера при смене проекта)
  const projectIdRef = useRef<string | undefined>(undefined)
  useEffect(() => { projectIdRef.current = project?.id }, [project?.id])
  // Id проекта, чей воркспейс реально на экране: тот же гейт, что у useThemeColor
  // (inProjectScreen выше), плюс сам id. Нужен слушателю project_access_revoked:
  // уход к списку допустим только когда человек видит этот проект; «спящий» проект
  // (человек в другом разделе — switchHubTab его не сбрасывает) снимается тихо.
  const projectOnScreenRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    projectOnScreenRef.current = effectiveHubTab === 'projects' && project ? project.id : undefined
  }, [effectiveHubTab, project])

  // Инвалидация DTO открытого проекта при смене дефолт-персоны: бэк шлёт
  // personas_changed action='default' из PersonasController.MakeDefault — и при
  // онбординге проекта (любой путь: из сессии и «из разговора»), и при смене
  // руководителя в настройках. Перечитываем проект, иначе defaultPersonaId в
  // клиентском стейте протухает и «Новый чат» требует перезагрузку страницы.
  useEffect(() => onMessage(msg => {
    if (msg.type !== 'personas_changed' || msg.action !== 'default') return
    const pid = projectIdRef.current
    if (!pid) return
    api.projects.list()
      .then(list => {
        const fresh = list.find(p => p.id === pid)
        if (!fresh) return
        localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(fresh))
        setProject(fresh)
      })
      .catch(() => { /* офлайн — доосвежится эффектом сверки по project.id */ })
  }), [])

  // Догоняющая генерация дорисовала иконку открытого проекта — подменяем DTO, иначе
  // рабочее пространство держит инициалы до перезагрузки (в списке это делает ProjectListPage)
  useEffect(() => onProjectIconBackfilled(fresh => {
    if (fresh.id !== projectIdRef.current) return
    localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(fresh))
    setProject(fresh)
  }), [])

  // Секция настроек открытого проекта сохранила своё поле (тумблер рук, MCP, устройство):
  // realtime у проектов нет, поэтому свежий DTO несём сюда сами. Иначе чаты держат прежний
  // объект до перезагрузки — так включённые в открытом чате руки не доходили до чата
  const handleOpenProjectUpdated = useCallback((fresh: Project) => {
    if (fresh.id !== projectIdRef.current) return
    localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(fresh))
    setProject(fresh)
  }, [])

  // M2-B3д-5 (блокер 2): ответ replace реестра тем (блокер 1 — проводка у всех
  // трёх входов: список, шапка, сегмент) — слияние ТОЛЬКО реестра и с ТЕКУЩИМ
  // состоянием (функциональный setProject): DTO момента клика к приходу ответа мог
  // быть заменён владельцем (догоняющая иконка, personas_changed/default), и
  // размазывание его полей откатило бы имя/иконку/персону в UI
  const handleSubjectsChanged = useCallback((pid: string, fresh: ProjectSubject[]) => {
    setProject(prev => (prev && prev.id === pid ? mergeSubjectRegistry(prev, fresh) : prev))
    // Снапшот офлайн-возобновления: все владельцы DTO пишут его синхронно, поэтому
    // текущее содержимое — свежая копия; сливаем реестр и в ней. До чужого проекта
    // (или без снапшота) — не трогаем
    const raw = localStorage.getItem(OPEN_PROJECT_KEY)
    if (!raw) return
    try {
      const cur = JSON.parse(raw) as Project
      if (cur.id === pid) localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(mergeSubjectRegistry(cur, fresh)))
    } catch { /* снапшот не разбирается — не обновляем */ }
  }, [])

  // Связь: возврат offline → online теперь тихий. Маркер у аватарки
  // (useConnectionDisplayState) сам показывает состояние с гистерезисом
  // ~3с, об офлайне уже сообщает заглушка композера. Тост «Связь восстановлена»
  // убран — на нестабильном WiFi он вылетал на каждый блип и раздражал.
  useEffect(() => { initConnectivity() }, [])

  // UI-инспектор (admin-only): хоткей Ctrl+Alt+I регистрируется один раз, admin-флаг
  // стора следует за ролью (logout гасит и флаг, и включённый режим)
  const uiInspectorOn = useUiInspector()
  useEffect(() => { wireUiInspectorHotkey() }, [])
  useEffect(() => { setUiInspectorAdmin(auth?.role === 'admin') }, [auth?.role])
  // Освежение фич-флагов для всех потребителей useFeature: возврат фокуса, с дросселем
  useFeatureFlagsRefresh(!!auth)

  // Ctrl+A/Ctrl+C по «активному документу» (файл, заметка, последний ответ в чате)
  useEffect(() => installSelectionScopes(), [])

  // При наличии сохранённых credentials — немедленно зондируем сервер, чтобы _online
  // выставился правильно ещё до первого рендера страниц (navigator.onLine ≠ «сервер доступен»)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- одноразовый зонд доступности сервера по сохранённым credentials
    if (!auth) { setAuthChecking(false); return }
    // Таймера-«отпускалки» нет намеренно (KM-F10): пока /me не получен, неизвестно, ребёнок
    // это или нет, поэтому ни взрослый экран, ни взрослые запросы не стартуют. Нейтральную
    // загрузку закрывает сам запрос: ответом или отказом (офлайн/таймаут запроса).
    api.auth.me()
      .then(me => {
        if (me?.featureFlags) setAllFlags(me.featureFlags)
        // Стор подсистем — вход в раздел «Заметки» и панель проекта гейтятся
        // useSubsystem('notes') (см. HubTabs, WorkspacePage). До прихода me
        // стор пуст и useSubsystem возвращает false (fail-closed по умолчанию).
        if (me.subsystems) setAllSubsystems(me.subsystems)
        setCtxThresholdsFromServer(me?.contextThresholds)
        // Личные пороги предупреждения об остывании кэша (F-3) — тем же ответом /me:
        // при смене пользователя старый набор перезаписывается, а null — сброс.
        setCacheWarnThresholdsFromServer(me?.cacheWarnThresholds)
        // Режим учёта веса токенов в аналитике (Ф1) — тем же ответом /me: без поля
        // сервер отдаёт 'full', смена пользователя перезаписывает режим.
        setSpendTokenModeFromServer(me?.spendTokenMode)
        // Стор дефолт-персоны/онбординга — от него живут приглашение первого входа
        // и резолвер аватаров
        if (me) setMeFromServer(me)
        // Детский профиль: дальше только детская поверхность — взрослые загрузки (модели, модули,
        // таймзона, MF-remote подсистем) ребёнку не нужны и вне allow-list ADR-041. Снимок
        // поверхности прикладывается тем же ответом (решение 76) — его несёт детский WorkspacePage
        if (me?.isChild) {
          setChildSurface(me.childSurface ?? null)
          return
        }
        // Имя могли поправить в профиле после логина — подхватываем без перевхода
        const fresh = me?.displayName?.trim() || undefined
        setAuth(prev => (prev && prev.displayName !== fresh ? { ...prev, displayName: fresh } : prev))
        if (fresh) localStorage.setItem('cc_display_name', fresh)
        else localStorage.removeItem('cc_display_name')
        // Каталог моделей + резолвнутые назначения агентных мест (за ними стоит пункт
        // «По умолчанию» в пикерах) — одним запросом, fire-and-forget, есть fallback
        loadModels()
        void loadModules() // список внешних модулей платформы для вкладок оболочки (R6)
        // Таймзона устройства — серверу для напоминаний (fire-and-forget)
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        if (tz) api.auth.setTimeZone(tz).catch(() => {})
        // MF-remote подсистем (пилот: notes) — ДОЖИДАЕМСЯ до первого рендера оболочки.
        // Регистрация раздела асинхронная, а стартовый таб и диплинк считаются один раз
        // в useState: без ожидания заход по #/notes и F5 в разделе «Заметки» уводили в
        // «Чаты» (гейт notesRegistered ещё false), и вкладка появлялась лишь после
        // следующего ре-рендера по чужой причине — реестр слотов подписок не имеет.
        // Потолок ожидания: модуль не отвечает — стартуем без него (честная деградация),
        // оболочка не должна висеть на недоступном remote.
        return Promise.race([
          loadSubsystemRemotes(),
          new Promise<void>(resolve => setTimeout(resolve, SUBSYSTEM_REMOTES_WAIT_MS)),
        ]).then(() => {
          // Догоняем диплинк: стартовый таб считается в useState при монтировании,
          // когда MF-remote ещё не зарегистрирован, и #/notes уходит в fallback «Чаты».
          // Ждать регистрацию там нельзя (useState синхронен), поэтому восстанавливаем
          // раздел здесь — но только если человек с fallback-таба никуда не ушёл сам.
          if (initialHash?.screen !== 'notes') return
          if (!isSubsystemEnabled(SUBSYSTEMS.notes) || getSubsystem('notes') === undefined) return
          setHubTab(prev => (prev === 'chats' ? NOTES_TAB : prev))
        })
      })
      .catch(() => { /* результат отразится в _online */ })
      .finally(() => {
        setAuthChecking(false)
      })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth?.serverUrl])

  // Сервер отверг API-ключ (401) → разлогиниваем и уводим на экран входа
  useEffect(() => {
    const onUnauthorized = () => {
      localStorage.removeItem('cc_token')
      localStorage.removeItem('cc_username')
    localStorage.removeItem('cc_display_name')
      localStorage.removeItem('cc_server_url')
      localStorage.removeItem('cc_role')
      localStorage.removeItem('cc_user_id')
      localStorage.removeItem(OPEN_PROJECT_KEY)
      sessionStorage.removeItem('cc_token')
      sessionStorage.removeItem('cc_role')
      sessionStorage.removeItem('cc_user_id')
      invalidateTokenCache()
      idbClear() // чистим кэш, чтобы данные не утекли к следующей сессии
      clearMe()
      // Личные пороги остывания кэша (F-3r2) — тоже состояние владельца: без сброса
      // следующий вход поднял бы пороги прежнего до ответа нового /me
      resetCacheWarnOnLogout()
      // Режим токенов прежнего владельца — тоже состояние профиля (см. комментарий выше)
      resetSpendTokenMode()
      resetWallOwner()
      setPersonasChildMode(false) // детская оболочка могла не успеть размонтироваться
      setChildSurface(undefined) // снимок поверхности прежнего ребёнка не должен течь следующему входу
      resetChatContextMemory() // контекст чатов и память чипов прежнего пользователя
      runLogoutResets() // сторы модулей (персонажи «Картинок» и др.) прежнего пользователя
      resetAiAwaiting() // имена ждущих чатов прежнего пользователя не живут в памяти вкладки (Х-6)
      resetFeaturesIndexOwner() // срез индекса фич прежнего владельца (FI-3)
      // Раздел сбрасываем вместе с адресом: initialHash читается один раз при загрузке
      // модуля, поэтому вход без перезагрузки страницы оставил бы hubTab прошлого
      // пользователя — при смене аккаунта человек видел бы чужой раздел
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      setHubTab('projects')
      navReplace({ screen: 'projects' })
      setProject(null)
      // Хабы прежнего пользователя гасим до setAuth: иначе соединения доживут под старым токеном
      void resetConnection(); void resetTerminalConnection(); void resetAgentHubs()
      setAuth(null)
    }
    window.addEventListener('cc-unauthorized', onUnauthorized)
    return () => window.removeEventListener('cc-unauthorized', onUnauthorized)
  }, [])

  // Вкладка принадлежит одному владельцу: смена входа в соседней вкладке — перезагрузка
  // или выход (lib/tabOwnerGuard.ts). Пока никто не вошёл, сторожить нечего.
  const signedIn = !!auth
  useEffect(() => (signedIn ? wireTabOwnerGuard() : undefined), [signedIn])

  // Сидируем стек истории под восстановленное состояние, чтобы кнопки «назад/вперёд»
  // работали и после перезагрузки/диплинка (а не выкидывали из приложения сразу).
  useEffect(() => {
    // Витрина дизайн-системы #/ui-kit живёт вне навигации хаба: её parseHash() === null,
    // поэтому стандартный seed ниже сбросил бы URL на дефолт (#/home) → hashchange listener
    // погасил бы uiKitMode, и витрина закрылась бы сразу после открытия.
    if (isDevUiKitHash()) return;
    if (isDevTeamPlanSimHash()) return;
    const seed: NavSnapshot = { screen: effectiveHubTab === 'home' ? 'home' : effectiveHubTab === 'chats' ? 'chats' : effectiveHubTab === 'wall' ? 'wall' : effectiveHubTab === 'modules' ? 'modules' : effectiveHubTab === 'calendar' ? 'calendar' : effectiveHubTab === NOTES_TAB ? 'notes' : effectiveHubTab === SPEND_TAB ? 'spend' : effectiveHubTab === 'personas' ? 'personas' : effectiveHubTab === 'specialties' ? 'specialties' : effectiveHubTab === 'knowledge' ? 'knowledge' : effectiveHubTab === 'telemetry' ? 'telemetry' : effectiveHubTab === 'notifications' ? 'notifications' : effectiveHubTab === 'more' ? 'more' : 'projects' }
    // Диплинк #/notes/{id}: сохраняем заметку в снимок, иначе сид затрёт id в URL
    if (seed.screen === 'notes' && initialHash?.screen === 'notes') seed.note = initialHash.noteId ?? null
    // Диплинк #/personas/{id}: сохраняем персону в снимок, иначе сид затрёт id в URL
    if (seed.screen === 'personas' && initialHash?.screen === 'personas') seed.persona = initialHash.personaId ?? null
    // Диплинк #/knowledge/{id}: сохраняем базу знаний в снимок, иначе сид затрёт id в URL
    if (seed.screen === 'knowledge' && initialHash?.screen === 'knowledge') seed.knowledge = initialHash.knowledgeId ?? null
    // Диплинк #/personas/{id}/automation: вкладка студии персоны едет в снимок
    if (seed.screen === 'personas' && initialHash?.screen === 'personas' && initialHash.personaView) seed.personaView = initialHash.personaView
    // Диплинк #/specialties/{roleKey}[/edit]: под-адрес раздела живёт прямо в снимке,
    // иначе сид обрезал бы URL до #/specialties
    if (seed.screen === 'specialties' && initialHash?.screen === 'specialties') {
      seed.specialty = initialHash.specialtyKey ?? null
      seed.specialtyEdit = !!initialHash.specialtyEdit
      // #/specialties/new — создание записи реестра (F2b): без переноса в снимок
      // сид схлопнул бы адрес до #/specialties и форма не открылась бы по ссылке
      seed.specialtyCreate = !!initialHash.specialtyCreate
    }
    // Диплинк #/calendar/board: сохраняем доску, чтобы URL пережил перезагрузку
    if (seed.screen === 'calendar' && initialHash?.screen === 'calendar' && initialHash.board) seed.board = true
    // Диплинк #/chats/{id}: сохраняем чат в снимок, иначе сид затрёт id в URL
    // (присваиваем ДО navReplace — иначе снимок уже записан и адрес схлопывается в #/chats)
    if (seed.screen === 'chats' && initialHash?.screen === 'chats' && initialHash.chatId) seed.chatId = initialHash.chatId
    // Диплинк #/history: сид не должен затирать открытый overlay «Что нового» —
    // иначе адрес уезжает на #/home, а страница остаётся открытой
    if (!initialHash?.history) navReplace(seed)
    // Запись уровня проекта пушим только когда активен именно раздел «Проекты» с открытым
    // проектом — при hubTab==='chats' проект «спит» и в истории не отражается.
    // Если hash-диплинк указывает на ДРУГОЙ проект — восстановленный не пушим,
    // его откроет эффект диплинка (иначе гонка перетирает URL).
    const hashOtherProject = initialHash?.screen === 'project'
      && !!initialHash.projectId && initialHash.projectId !== project?.id
    if (hubTab === 'projects' && project && !hashOtherProject) {
      const chatFromHash = initialHash?.screen === 'project' && initialHash.chatId ? initialHash.chatId : undefined
      // Диплинк #/project/{id}/feature/{fid}: сохраняем страницу фичи в снимке, иначе сид
      // схлопнул бы адрес, и WorkspacePage не открыл бы страницу при первом монтировании.
      const featureFromHash = initialHash?.screen === 'project' && initialHash.featureId ? initialHash.featureId : null
      // М-3 (диплинк #/project/{id}/file/{path}): файл едет в снимке — иначе сид схлопывает
      // адрес в #/project/{id}: на экране файла виден мобильный таббар (shouldHideTabbar
      // гасит его по hash, FILE_HASH_SEGMENT в tabStack.ts), а системный «назад» ведёт себя
      // иначе, чем при входе из шторки
      const fileFromHash = initialHash?.screen === 'project' ? initialHash.file ?? null : null
      navPush({ screen: 'project', project, view: chatFromHash ? undefined : 'sidebar', file: fileFromHash, chatId: chatFromHash, feature: featureFromHash })
      const ws = loadWorkspaceState(project.id)
      // Файл диплинка уже в снимке: восстановленный файл воркспейса перезаписал бы адрес
      // своим путём (вторая запись истории)
      if (ws?.openFile && !chatFromHash && !fileFromHash) navPush({ screen: 'project', project, view: 'sidebar', file: ws.openFile })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // QA-D2b (вторая половина дефекта e18f03f2): маркер собственного обхода истории «назад/вперёд».
  // В обходе истории браузер диспатчит popstate и hashchange по порядку — снимок восстанавливает
  // popstate, и обработчик hashchange ниже должен пропустить ровно этот случай. Прежний гейт по
  // наличию снимка глушил любую внешнюю смену hash внутри приложения (вставка адреса, клик по
  // ссылке на чат): адрес меняется, экран остаётся. Маркер гасится нулевым таймером: обход без
  // hashchange (тот же hash, другое состояние) не должен оставлять его «навсегда».
  const historyTraversalRef = useRef(false)

  // Кнопки «назад/вперёд» браузера: восстанавливаем уровень проекта из снимка истории.
  // Вложенную навигацию (sidebar/chat/file) обрабатывает WorkspacePage из того же popstate.
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      // QA-D2b: наш обход истории — hashchange того же цикла событий относится к нему.
      // Ревью ee2959e0: маркер ставится, ТОЛЬКО когда снимок в записи соответствует
      // текущему адресу (snapshotMatchesHash): внешний hashchange тоже приносит
      // popstate, но снимок в переиспользованной записи — от старого адреса, и без
      // сверки гейт глушил внешнюю смену целиком
      const s = e.state as NavSnapshot | null
      historyTraversalRef.current = snapshotMatchesHash(s, window.location.hash)
      setTimeout(() => { historyTraversalRef.current = false }, 0)
      // R-M2-BASE: обход истории в окне полёта списка проектов отменяет незавершённый
      // вход (projectEntryRace): «назад» побеждает запоздалый ответ. Без отмены .then
      // применил бы setHubTab+openProject+navPush поверх обхода — уводил пользователя
      // в отменённый чат и оставлял лишнюю запись истории. Указатель пары снимается
      // (повторный тап той же пары возможен); снимается и её билет pending — иначе
      // он был бы потребован при следующем монтаже воркспейса проекта и воскресил
      // отменённый переход. Билет чужой пары (перезаписанный другим писателем) не
      // трогаем: это более свежее намерение.
      // M2-E2д-3 (R-M2-E2д): отмена срабатывает только на обход ПОЛЬЗОВАТЕЛЯ.
      // Собственный history.back() приложения (закрытие страницы фичи, размонтирование
      // DocsPanel/GitCommitView/диалога, overlay «Что нового»/знакомства) тоже
      // приносит popstate — отменять на них вход значило бы молча проглатывать клик,
      // начавший вход (контракт lib/openChat.ts:9-11). Собственный обход помечен до
      // вызова (beginSelfNav с адресом, который покидает), popstate потребляется
      // сверкой текущего адреса (consumeSelfNav): пришедший на том же адресе —
      // не свой обход (M2-E2д-5, см. lib/selfNav.ts) — остальная часть onPop
      // (восстановление снимка) не тронута, пользовательский «назад» и дальше
      // побеждает.
      const selfNav = consumeSelfNav(window.location.hash)
      const entry = projectChatEntryRef.current
      if (entry && !selfNav) {
        projectChatEntryRef.current = null
        if (sessionStorage.getItem('cc_pending_project_chat') === `${entry.pid}|${entry.chatId}`) {
          sessionStorage.removeItem('cc_pending_project_chat')
        }
      }
      // M2-E2д-2: тот же класс дефекта в соседнем канале — обход истории отменяет
      // и полёт асинхронной ссылки #/chats/{id} (chatLinkIntentRef): запоздалый
      // ответ chats.get не пройдёт сверку актуальности в openNotificationUrl и не
      // применит routeProjectChat/cc_open_chat/switchHubTab поверх обхода. От
      // канала пары сюда не требуется снимать билет: cc_open_chat и pending-запись
      // пишутся в .then УЖЕ после сверки, снятия указателя достаточно. Каналы не
      // мешают друг другу — каждый снимает только свой указатель; повтор того же
      // id после отмены возможен (намерение очищено, дедуп полёта не блокирует).
      chatLinkIntentRef.current = null
      // Уход из зоны проектов кнопкой «назад» — та же память режима, что при клике
      // по пилюле (switchHubTab): клик «Проекты» из другого раздела вернёт туда,
      // где были до ухода. Внутренняя навигация зоны ('project'/'projects') не считается
      if (s && s.screen !== 'project' && s.screen !== 'projects' && (hubTab === 'projects' || hubTab === 'wall')) {
        setWallReturn(hubTab === 'wall' ? 'wall' : project ? 'workspace' : 'list')
      }
      if (s?.screen === 'project' && s.project) {
        // Возврат в открытый проект. WorkspacePage смонтируется заново (другой проект или
        // проект «спал» в другом разделе) и снимок истории не увидит: его popstate уже
        // прошёл. Чат снимка передаём через pending — его заберёт монтирование, а запись
        // с тем же chatId перезапишется, а не продублируется (consumePendingProjectChat)
        const pendingChat = pendingChatOnPop(s, project?.id, hubTab)
        if (pendingChat) sessionStorage.setItem('cc_pending_project_chat', pendingChat)
        if (project?.id !== s.project.id) {
          localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(s.project))
          setProject(s.project)
        }
        if (hubTab !== 'projects') { localStorage.setItem(HUB_TAB_KEY, 'projects'); setHubTab('projects') }
      } else if (s?.screen === 'home') {
        // Дашборд «Домой» — проект «спит»
        if (hubTab !== 'home') { localStorage.setItem(HUB_TAB_KEY, 'home'); setHubTab('home') }
      } else if (s?.screen === 'chats') {
        // Раздел «Чаты» — открытый проект «спит», его не сбрасываем (навигационная память)
        if (hubTab !== 'chats') { localStorage.setItem(HUB_TAB_KEY, 'chats'); setHubTab('chats') }
      } else if (s?.screen === 'wall') {
        // «Стена» — проект «спит», как в остальных разделах хаба
        if (hubTab !== 'wall') { localStorage.setItem(HUB_TAB_KEY, 'wall'); setHubTab('wall') }
      } else if (s?.screen === 'modules') {
        // Раздел «Модули» — проект «спит», как в остальных разделах хаба
        if (hubTab !== 'modules') { localStorage.setItem(HUB_TAB_KEY, 'modules'); setHubTab('modules') }
      } else if (s?.screen === 'calendar') {
        // Раздел «Календарь» — проект тоже «спит»
        if (hubTab !== 'calendar') { localStorage.setItem(HUB_TAB_KEY, 'calendar'); setHubTab('calendar') }
      } else if (s?.screen === 'notes') {
        // Раздел «Заметки» — проект «спит». Гейт подсистемы: при выключенной notes
        // возвращаемся на «Чаты», чтобы Back не приводил на пустую страницу
        if (!notesOn) {
          localStorage.setItem(HUB_TAB_KEY, 'chats')
          setHubTab('chats')
        } else if (hubTab !== NOTES_TAB) {
          localStorage.setItem(HUB_TAB_KEY, NOTES_TAB)
          setHubTab(NOTES_TAB)
        }
      } else if (s?.screen === 'personas') {
        // Раздел «Персоны» — проект «спит»
        if (hubTab !== 'personas') { localStorage.setItem(HUB_TAB_KEY, 'personas'); setHubTab('personas') }
      } else if (s?.screen === 'specialties') {
        // Раздел «Специальности» — проект «спит»
        if (hubTab !== 'specialties') { localStorage.setItem(HUB_TAB_KEY, 'specialties'); setHubTab('specialties') }
      } else if (s?.screen === 'knowledge') {
        // Раздел «Знания» — проект «спит»
        if (hubTab !== 'knowledge') { localStorage.setItem(HUB_TAB_KEY, 'knowledge'); setHubTab('knowledge') }
      } else if (s?.screen === 'spend') {
        // Раздел «Аналитика токенов» — проект «спит»
        if (hubTab !== SPEND_TAB) { localStorage.setItem(HUB_TAB_KEY, SPEND_TAB); setHubTab(SPEND_TAB) }
      } else if (s?.screen === 'telemetry') {
        // Раздел «Телеметрия» — проект «спит»
        if (hubTab !== 'telemetry') { localStorage.setItem(HUB_TAB_KEY, 'telemetry'); setHubTab('telemetry') }
      } else if (s?.screen === 'notifications') {
        // Раздел «Уведомления» — проект «спит»
        if (hubTab !== 'notifications') { localStorage.setItem(HUB_TAB_KEY, 'notifications'); setHubTab('notifications') }
      } else if (s?.screen === 'more') {
        // Раздел «Ещё» — проект «спит»
        if (hubTab !== 'more') { localStorage.setItem(HUB_TAB_KEY, 'more'); setHubTab('more') }
      } else if (s?.screen === 'module' && s.moduleId) {
        // Раздел внешнего модуля — проект «спит»
        const tab = `module:${s.moduleId}` as HubTabValue
        if (hubTab !== tab) { localStorage.setItem(HUB_TAB_KEY, tab); setHubTab(tab) }
      } else if (s?.screen === 'projects') {
        // Список проектов — явный выход из проекта
        if (project) { localStorage.removeItem(OPEN_PROJECT_KEY); setProject(null) }
        if (hubTab !== 'projects') { localStorage.setItem(HUB_TAB_KEY, 'projects'); setHubTab('projects') }
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [project, hubTab])

  // Диплинк #/project/{id}: открываем указанный проект после авторизации
  // (если он отличается от восстановленного из localStorage)
  useEffect(() => {
    if (!auth || adultBlocked || initialHash?.screen !== 'project' || !initialHash.projectId) return
    if (project?.id === initialHash.projectId) return
    api.projects.list()
      .then(list => {
        const p = list.find(x => x.id === initialHash.projectId)
        if (p) {
          localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(p))
          setProject(p)
          // Пишем проект из диплинка в историю (сид его пропустил из-за расхождения).
          // featureId из хэша кладём в снимок (и view как в сиде): инициализатор openFeatureId
          // WorkspacePage берёт getNav()?.feature, и без него адрес схлопывается в #/project/{pid}
          // ещё до прихода /me — страница не открывается в свежем браузере / из другого проекта.
          // М-3: file из хэша — тем же каналом, иначе адрес схлопывается в #/project/{pid}
          // и таббар не гасится (shouldHideTabbar читает hash).
          navPush({ screen: 'project', project: p, view: initialHash.chatId ? undefined : 'sidebar', file: initialHash.file ?? null, chatId: initialHash.chatId || undefined, feature: initialHash.featureId ?? null })
        }
      })
      .catch(() => { /* офлайн/нет доступа — остаёмся на восстановленном состоянии */ })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth?.serverUrl, adultBlocked])

  // Снэпшот/drain — только при устойчивом онлайне. На мобиле связь часто «мигает»
  // (online → offline → online за секунды), и каждое возвращение дёргать полную
  // синхронизацию — перегружать канал и снова ронять связь. Задержка 5с + потолок
  // раз в минуту оставляют только осмысленные возвраты.
  const lastHeavySyncRef = useRef(0)
  const stableOnlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (stableOnlineTimerRef.current !== null) {
      clearTimeout(stableOnlineTimerRef.current)
      stableOnlineTimerRef.current = null
    }
    if (!auth || adultBlocked || !online) return
    const now = Date.now()
    const sinceLast = now - lastHeavySyncRef.current
    if (lastHeavySyncRef.current > 0 && sinceLast < 60_000) return
    stableOnlineTimerRef.current = setTimeout(() => {
      stableOnlineTimerRef.current = null
      // Проверяем, что за 5с нас не унесло обратно в офлайн.
      if (!useOnlineRef.current()) return
      lastHeavySyncRef.current = Date.now()
      void drainOfflineQueues()
      runOfflineSnapshot(projectIdRef.current)
    }, 5_000)
    return () => {
      if (stableOnlineTimerRef.current !== null) {
        clearTimeout(stableOnlineTimerRef.current)
        stableOnlineTimerRef.current = null
      }
    }
  }, [auth, online, adultBlocked])

  // Восстановленный из localStorage проект мог быть удалён на сервере (или список очищен).
  // Сверяемся со списком проектов и, если «призрака» там нет, выходим к списку.
  // Только онлайн: офлайн полагаемся на кэш и не выкидываем пользователя.
  useEffect(() => {
    if (!auth || adultBlocked || !online || !project) return
    let cancelled = false
    api.projects.list()
      .then(list => {
        if (cancelled) return
        const fresh = list.find(p => p.id === project.id)
        if (!fresh) {
          localStorage.removeItem(OPEN_PROJECT_KEY)
          navReplace({ screen: 'projects' })
          setProject(null)
          return
        }
        // Освежаем объект проекта серверными данными (в т.ч. boardColumns) — кэш мог устареть
        localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(fresh))
        setProject(fresh)
      })
      .catch(() => { /* сервер недоступен — остаёмся в проекте, не трогаем состояние */ })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- реагируем на смену id, а не объекта: эффект сам зовёт setProject(fresh), включение project дало бы цикл перезапросов
  }, [auth, online, project?.id, adultBlocked])

  // Детские проекты (Ф1f, решение 84): ребёнок идёт в штатный маршрут проекта-предмета.
  // Предмет выбирает САМ ребёнок: без открытого проекта — экран ChildSubjectPicker (Г6,
  // находка P2 аудита 21.11: на телефоне не было выбора произвольного предмета, а «назад»
  // из проекта тут же возвращало первый — авто-выбор list[0] убран). Эффект только сверяет
  // ОТКРЫТЫЙ проект со списком (та же модель, что у взрослой сверки выше): в списке —
  // освежить данные сервера (boardColumns и пр.); предмет выключили или проект удалили —
  // снять проект, ребёнок возвращается к выбору предмета.
  useEffect(() => {
    if (!auth || authChecking || !me.isChild || !online) return
    if (!project) return // выбор предмета — за ребёнком: пикер живёт при project == null
    let cancelled = false
    api.projects.list()
      .then(list => {
        if (cancelled) return
        const fresh = list.find(p => p.id === project.id)
        if (fresh) {
          localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(fresh))
          setProject(fresh)
        } else {
          // Предмет выключен или проект удалён: назад к выбору, первый проект НЕ открываем
          localStorage.removeItem(OPEN_PROJECT_KEY)
          setProject(null)
        }
      })
      .catch(() => { /* сервер недоступен — остаёмся на том, что есть в хранилище */ })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- та же модель, что у взрослой сверки: по смене id, а не объекта
  }, [auth, authChecking, me.isChild, online, project?.id])

  // Watcher: сервер уведомил об изменении файлов проекта → инкрементальный ре-синк офлайн-кэша
  useEffect(() => onFilesChanged(({ projectId }) => { syncProjectFiles(projectId) }), [])

  // Подписка на уведомления через SignalR (даже если раздел ещё не открыт)
  useEffect(() => { if (!adultBlocked) ensureNotificationsSubscribed(); }, [adultBlocked]);

  // Dev-витрина #/ui-kit — переключение hash (вход/выход из режима) без перезагрузки.
  // Тем же слушателем ловим #/boom: иначе демо экрана ошибки открывалось бы только
  // с полной перезагрузкой, а вписанный в адресную строку hash ничего не делал.
  useEffect(() => {
    const onHash = () => {
      setUiKitMode(isDevUiKitHash());
      if (import.meta.env.DEV && window.location.hash === '#/boom') setBoomMode(true);
      if (import.meta.env.DEV) setBootMode(window.location.hash === '#/boot');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Dev-симуляция паузы планирования #/team-plan-sim — тот же механизм
  useEffect(() => {
    const onHash = () => setTeamPlanSimMode(isDevTeamPlanSimHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Зеркала навигационных функций, объявленных НИЖЕ этого эффекта: обращение к ним прямо
  // из обработчика читало бы переменную выше её объявления и не давало эффекту видеть
  // свежую версию (react-hooks/immutability). Переносить сами функции сюда нельзя — они
  // тянут за собой openProject и navPush/navReplace. Приём тот же, что у openUrlRef ниже.
  const openProjectFromHomeRef = useRef<((p: Project) => void) | null>(null)
  const switchHubTabRef = useRef<((t: HubTabValue) => void) | null>(null)
  // Зеркало выхода к списку проектов — для эффекта подписки ниже (тот же приём, что выше)
  const goToProjectsRef = useRef<(() => void) | null>(null)

  // Синхронизация раздела с URL при внешней смене hash. Внутренняя навигация (navPush/
  // navReplace) идёт через pushState/replaceState и сама НЕ диспатчит hashchange → рекурсии
  // нет. Этот обработчик ловит остальные источники смены URL — ручную вставку hash в
  // адресную строку, location.hash = '…' из консоли, клик по якорной ссылке (#/personas и
  // т.п.). Без него hubTab остаётся прежним и React продолжает рендерить предыдущий раздел
  // даже после смены URL (находка N2/F8 — на 390 помогал только клик через меню «Ещё»).
  useEffect(() => {
    const onHash = () => {
      const target = parseHash()
      if (!target) return
      // Overlay'ы (#/history, #/intro) — собственная логика выше в onPop
      if (target.history || target.intro) return
      // #/models — модалка поверх текущего экрана, раздел не меняем
      if (target.modelsSpend) { requestOpenModelsSpend('quotas'); return }
      if (target.screen === 'project' && target.projectId && target.chatId) {
        // Чат проекта — тем же каналом, что диплинк уведомления (openNotificationUrl):
        // он кладёт pending и открывает сам чат, а не список чатов проекта.
        // QA-D2b: пропускаем ровно наш обход истории «назад/вперёд» — маркер ставит popstate
        // того же обхода, он уже восстановил снимок. Внешняя смена hash внутри приложения
        // (вставка адреса, клик по ссылке на чат) идёт тем же каналом: открывается именно чат
        // из адреса, как при перезагрузке. Прежний гейт по одному наличию снимка глушил ровно
        // этот случай: адрес меняется, экран — нет.
        if (getNav() && historyTraversalRef.current) return
        window.dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: window.location.hash } }))
        return
      }
      if (target.screen === 'project' && target.projectId && target.featureId) {
        // Диплинк на страницу фичи (#/project/{pid}/feature/{fid}) из внешнего источника
        // (вставка адреса, внешняя ссылка) — тем же каналом, что чат: без этой ветки следующая
        // открывала бы сайдбар проекта и теряла featureId из адреса — сама страница фичи не
        // открывалась (дефект bc99a48f: карточка «шаблон изменился» не показана на экране фичи —
        // её не было видно именно потому, что экран не открылся). Обход истории пропускается
        // тем же маркером, что у чата: снимок с feature уже восстановил popstate.
        if (getNav() && historyTraversalRef.current) return
        window.dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: window.location.hash } }))
        return
      }
      if (target.screen === 'project' && target.projectId) {
        // Диплинк на проект из внешнего источника (вставка URL в адресную строку).
        // Уже открытый этот же проект — выходим, чтобы не гонять api.projects.list.
        if (project?.id !== target.projectId) {
          api.projects.list()
            .then(list => {
              const p = list.find(x => x.id === target.projectId)
              if (p) openProjectFromHomeRef.current?.(p)
            })
            .catch(() => { /* офлайн/нет доступа — оставляем текущий экран */ })
        }
        return
      }
      if (target.screen === 'projects') {
        // #/projects — закрыть открытый проект и уйти к списку (та же логика, что
        // у switchHubTab('projects') при повторном клике по активной пилюле «Проекты»).
        if (hubTab !== 'projects' || project) switchHubTabRef.current?.('projects')
        return
      }
      if (target.screen === 'specialties') {
        // Диплинк раздела «Специальности» с под-адресом: #/specialties/{key} — профиль роли,
        // .../{key}/edit — форма настройки, /new — создание (ee2959e0). Под-адрес обязан
        // ехать в снимке: switchHubTab пишет голый {screen:'specialties'} и схлопывает
        // адрес до #/specialties ЕЩЁ до монтирования студии — экран читал бы уже обрезанный
        // hash, и /edit с /new не открывались бы. Смена таба — switchHubTab (он же пишет
        // свой снимок), поверх него перетираем запись полным под-адресом; navReplace,
        // потому что запись создал сам браузер (внешняя смена hash), а не наш navPush.
        // Обход истории пропускаем: снимок с под-адресом восстановил popstate.
        if (historyTraversalRef.current) return
        if (hubTab !== 'specialties') switchHubTabRef.current?.('specialties')
        navReplace({
          screen: 'specialties',
          specialty: target.specialtyKey ?? null,
          specialtyEdit: !!target.specialtyEdit,
          specialtyCreate: !!target.specialtyCreate,
        })
        return
      }
      // Маппинг экранов хаба → HubTabValue.
      let next: HubTabValue | null = null
      switch (target.screen) {
        case 'home': next = 'home'; break
        case 'chats': next = 'chats'; break
        case 'wall': next = 'wall'; break
        case 'modules': next = 'modules'; break
        case 'calendar': next = 'calendar'; break
        case 'notes': next = notesOn ? NOTES_TAB : 'chats'; break
        case 'personas': next = 'personas'; break
        case 'knowledge': next = 'knowledge'; break
        case 'spend': next = SPEND_TAB; break
        case 'telemetry': next = 'telemetry'; break
        case 'notifications': next = 'notifications'; break
        case 'module':
          if (target.moduleId) next = `module:${target.moduleId}` as HubTabValue
          break
      }
      if (next && next !== hubTab) switchHubTabRef.current?.(next)
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // Свежие hubTab/project нужны при срабатывании, поэтому они в зависимостях;
    // switchHubTab/openProjectFromHome зовутся через зеркала-рефы и сюда не попадают
  }, [hubTab, project]);

  // chatId — сразу запись чата, а не списка проекта: переход в чат чужого проекта кладёт
  // в историю одну запись, и «назад» из него возвращает в прежний чат
  const openProject = (p: Project, chatId?: string, featureId?: string | null) => {
    // Открыли другой проект — сообщение об отзыве больше не к месту
    setAccessNotice(null)
    recordRecentProject(p.id)
    localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(p))
    // featureId — в тот же снимок, что chatId: инициализатор openFeatureId WorkspacePage берёт
    // getNav()?.feature, и без него диплинк на фичу схлопывался бы в #/project/{pid}
    // (тот же M1-механизм, что у эффекта initialHash при первой загрузке).
    navPush(chatId
      ? { screen: 'project', project: p, view: 'chat', file: null, chatId }
      : { screen: 'project', project: p, view: 'sidebar', file: null, ...(featureId ? { feature: featureId } : {}) })
    setProject(p)
  }

  // ===== M2-E2 (№7/№15, единственный владелец): вход в проектный чат =====
  // Общая точка всех каналов на #/project/{pid}/chat/{chatId} и #/chats/{id}
  // с проектным чатом: тап из списка хаба, внешний cc-open-url, холодный
  // диплинк, повтор адреса. Гонка projectEntryRace:
  // — два тапа и одновременный приход адреса для ОДНОЙ пары «проект/чат» дают
  //   ОДИН переход: пока пара в работе, повторный запрос по ней — no-op;
  //   повторный тап после применения тоже no-op (сверка состояния ниже);
  // — запоздалый ответ СТАРОЙ пары не меняет НОВУЮ: перед применением маршрута
  //   сверяется актуальность пары (projectChatEntryRef);
  // — отказ (офлайн, проекта нет в списке — отзыв прав) ссылку не сжигает:
  //   указатель снимается, повтор возможен; ввод (черновики) не очищается;
  // — «назад/вперёд» в окне полёта списка отменяет вход: popstate снимает
  //   указатель и билет пары, запоздалый ответ отбрасывается (R-M2-BASE).
  const projectChatEntryRef = useRef<{ pid: string; chatId: string } | null>(null)
  // Намерение асинхронной ссылки #/chats/{id} — тот же приём projectEntryRace,
  // другой канал: до прихода api.chats.get пара «проект/чат» ещё неизвестна,
  // поэтому хранится последний ЗАПРОШЕННЫЙ id. Клик по другому уведомлению
  // заменяет намерение; запоздалый ответ старого id перед применением
  // отбрасывается (побеждает последний клик); повтор того же id в полёте — no-op;
  // popstate в окне полёта снимает намерение — «назад» отменяет запоздалый
  // ответ (та же механика, что у пары R-M2-BASE; M2-E2д-2, см. onPop)
  const chatLinkIntentRef = useRef<string | null>(null)
  // Счётчик поколений полётов (M2-E2д-4): один и тот же id порождает новый
  // полёт после отмены (повторный тап), а сверки id намерения мало — она не
  // различает старый и новый полёт: запоздалый ответ СТАРОГО полёта (особенно
  // REJECT) проходил сверку «X === X», гасил свежее намерение и уводил в раздел.
  // Каждый полёт берёт своё поколение при старте и сверяет его в .then и .catch
  const chatLinkFlightRef = useRef(0)
  const routeProjectChat = (pid: string, chatId: string) => {
    // Чат уже открыт этим владельцем (повтор адреса / «вперёд»): второй переход
    // не кладётся — история не растёт, чат не переоткрывается
    if (effectiveHubTab === 'projects' && project?.id === pid && getNav()?.chatId === chatId) return
    // Та же пара в работе (двойной тап, адрес одновременно с тапом) — один переход
    const cur = projectChatEntryRef.current
    if (cur && cur.pid === pid && cur.chatId === chatId) return
    projectChatEntryRef.current = { pid, chatId }
    // Канал разрешения — штатный pending: единственный потребитель WorkspacePage
    // проверяет, что чат ЕСТЬ в списке чатов проекта (несовпадение id — отказ,
    // чужую историю не занимаем), и гасит запись однократно
    sessionStorage.setItem('cc_pending_project_chat', `${pid}|${chatId}`)
    if (effectiveHubTab === 'projects' && project?.id === pid) {
      window.dispatchEvent(new Event('cc-pending-project-chat'))
      projectChatEntryRef.current = null
      return
    }
    if (project?.id === pid) {
      // Проект «спит» в другой вкладке — возврат в «Проекты» смонтирует воркспейс
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      setHubTab('projects')
      projectChatEntryRef.current = null
      return
    }
    api.projects.list()
      .then(list => {
        // Актуальность ПЕРЕД применением (projectEntryRace): пока список летел,
        // пришла новая пара — запоздалый ответ старой пары молча отбрасывается
        if (projectChatEntryRef.current?.pid !== pid || projectChatEntryRef.current?.chatId !== chatId) return
        const p = list.find(x => x.id === pid)
        // Подтверждённого проекта нет (удалён, отзыв прав, чужой id) — безопасный
        // список: без личной подмены, без записи истории и чужой плашки. Повтор возможен
        if (!p) { projectChatEntryRef.current = null; return }
        localStorage.setItem(HUB_TAB_KEY, 'projects')
        setHubTab('projects')
        // chatId — в ту же запись: иначе «назад» из чата проходит лишний шаг через сайдбар
        openProject(p, chatId)
        projectChatEntryRef.current = null
      })
      .catch(() => {
        // Офлайн/сбой списка — указатель пары снят: повтор возможен, ввод не тронут
        projectChatEntryRef.current = null
      })
  }

  // Открыть проект с дашборда «Домой»: переключаем раздел на «Проекты» + открываем проект.
  // Снимок дашборда в истории не подменяем — Back с проекта вернёт на дашборд.
  const openProjectFromHome = (p: Project) => {
    localStorage.setItem(HUB_TAB_KEY, 'projects')
    setHubTab('projects')
    openProject(p)
  }
  // Детский док (Ф1f, решение 84): открыть предмет = открыть его проект-предмета. Список —
  // детский (Б21: только свои включённые предметы), поиск по ключу предмета; проекта в списке
  // нет (предмет выключили или удалили из профиля) — док никуда не ведёт.
  const openSubjectProject = (subject: ChildSubjectWithViewers) => {
    // Г20: прошлый промах снимается до запроса — тап не должен оставлять на экране чужую
    // прошлую плашку, пока идёт новый поиск
    setSubjectMiss(null)
    api.projects.list()
      .then(list => {
        const p = list.find(x => x.childSubjectId === subject.id)
        if (p) { openProject(p); return }
        // Проекта нет (предмет выключили или удалили из профиля) — док не ведёт никуда,
        // но промах назван: пикер по этому снимку объясняет его ребёнку (Г20)
        setSubjectMiss(subject.id)
      })
      .catch(() => { /* офлайн — док никуда не ведёт */ })
  }
  // Явный выход из открытого проекта к списку проектов (кнопка «К проектам» в сайдбаре)
  const goToProjects = () => {
    localStorage.removeItem(OPEN_PROJECT_KEY)
    localStorage.setItem(HUB_TAB_KEY, 'projects')
    setHubTab('projects')
    navReplace({ screen: 'projects' })
    setProject(null)
  }
  // Доступ к проекту отозван (дефект QA-1): после выкидывания всех групп этого человека
  // сервер шлёт личное событие в его группу user_{id}. Клиент убирает проект из общего
  // кэша списка (зона шапки и палитра перерисовываются). Если это открытый проект:
  // — его воркспейс на экране — закрываем и уходим к списку: загруженные чаты без доступа
  //   не должны оставаться на экране, а причину объясняет Notice (снимок accessNotice);
  // — проект «спит» (человек в другом разделе) — состояние снимается тихо, без навигации
  //   и без Notice: выкинуть человека из «Чатов» на список из-за проекта, которого он
  //   сейчас не видит, — потерять открытый чат и ввод без объяснимой причины (ревью S1-F8).
  // Событие про другой проект текущий экран не трогает.
  useEffect(() => onProjectAccessRevoked(({ projectId, ownerDisplayName }) => {
    dropProjectFromCache(projectId)
    if (projectId !== projectIdRef.current) return
    if (projectOnScreenRef.current === projectId) {
      setAccessNotice({ projectId, ownerDisplayName })
      goToProjectsRef.current?.()
      return
    }
    localStorage.removeItem(OPEN_PROJECT_KEY)
    setProject(null)
  }), [])
  // Переключатель раздела «Чаты | Проекты». НЕ сбрасывает открытый проект — он «спит»
  // при уходе в «Чаты» и восстанавливается при возврате в «Проекты» (навигационная память).
  const switchHubTab = (t: HubTabValue, opts?: { toRoot?: boolean }) => {
    // Ушли в другой раздел — сообщение об отзыве доступа гасится (объяснить — его дело,
    // но только сразу после увода, а не постоянной плашкой на списке)
    setAccessNotice(null)
    // Гейт подсистемной вкладки: если подсистема не зарегистрирована в бандле или
    // выключена пользователю — ведём в «Чаты». Точка одна, покрывает все вызывающие
    // (пилюлю, диплинк из уведомления, программный switchHubTabRef/hashchange).
    // Обобщение прежнего жёсткого гейта notes: работает для любой подсистемы.
    const subKey = subsystemKeyOf(t)
    if (subKey && !(getSubsystem(subKey) !== undefined && isSubsystemEnabled(subKey))) t = 'chats'
    // Уход ИЗ зоны проектов (стена/воркспейс/список — все три живут на пилюле
    // «Проекты») в другой раздел — запоминаем режим: клик «Проекты» из другого
    // раздела вернёт именно туда, где были до ухода. Пишем до всех early-return
    // ниже, чтобы покрыть каждый путь ухода.
    if (t !== 'projects' && (hubTab === 'projects' || hubTab === 'wall')) {
      setWallReturn(hubTab === 'wall' ? 'wall' : project ? 'workspace' : 'list')
    }
    // Вход НА стену с дашборда оставил бы wallReturn пустым, а ветка «Проекты при активной
    // стене» ниже трактует пустоту как «вернуть на стену» — и пилюля уводила бы
    // туда человека, который в зоне проектов вообще не был. Пишем то же, что
    // записал бы уход с дашборда в любой другой раздел.
    if (t === 'wall' && hubTab === 'home') setWallReturn(project ? 'workspace' : 'list')
    // Уход в раздел закрывает overlay «Что нового» ЗАМЕНОЙ записи #/history, а не Back'ом:
    // history.back() асинхронен, и его popstate прилетел бы уже ПОСЛЕ смены раздела, вернув
    // hubTab на снимок, из которого overlay открывали (клик по «Персонам» кидал в «Проекты»).
    // Снимаем флаг с текущей записи — дальше switchHubTab работает от чистого снимка.
    if (historyOpen) {
      setHistoryOpen(false)
      const st = window.history.state as (NavSnapshot & { historyOverlay?: boolean }) | null
      if (st?.historyOverlay) {
        const rest: NavSnapshot & { historyOverlay?: boolean } = { ...st }
        delete rest.historyOverlay
        navReplace(rest)
      }
    }
    // Тот же приём для overlay знакомства: клик по разделу хаба закрывает его тоже
    // (HubHeader интервью зовёт onHubTab тем же switchHubTab) — навигация и есть выход.
    if (introCtx) {
      setIntroCtx(null)
      const st = window.history.state as (NavSnapshot & { introOverlay?: boolean }) | null
      if (st?.introOverlay) {
        const rest: NavSnapshot & { introOverlay?: boolean } = { ...st }
        delete rest.introOverlay
        navReplace(rest)
      }
    }
    // Клик по «Проектам» с самой стены (там эта пилюля подсвечена как активная) —
    // явный выход из режима стены к списку проектов: тот же жест, что повторный
    // клик по активному разделу с открытым проектом ниже
    if (t === 'projects' && hubTab === 'wall') {
      setWallActive(false)
      localStorage.removeItem(OPEN_PROJECT_KEY)
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      setProject(null)
      setHubTab('projects')
      navPush({ screen: 'projects' })
      return
    }
    // Возврат в зону проектов из другого раздела: пока стена «активна», пилюля
    // «Проекты» возвращает в режим, где были до ухода, — на стену, если уходили
    // с неё, либо в «спящий» воркспейс/список, если уходили из них, но по пути
    // заглянули на стену (клик по проекту в доке стены уходит в воркспейс, не
    // гася режим). Явный выход из режима — «К проектам» на самой стене или
    // повторный клик по подсвеченным «Проектам» прямо со стены.
    if (t === 'projects' && hubTab !== 'wall' && isWallActive()) {
      const ret = getWallReturn()
      if (ret === 'workspace' && project) {
        localStorage.setItem(HUB_TAB_KEY, 'projects')
        setHubTab('projects')
        navPush({ screen: 'project', project, view: 'sidebar', file: null })
        return
      }
      if (ret === 'list') {
        localStorage.removeItem(OPEN_PROJECT_KEY)
        localStorage.setItem(HUB_TAB_KEY, 'projects')
        setProject(null)
        setHubTab('projects')
        navPush({ screen: 'projects' })
        return
      }
      localStorage.setItem(HUB_TAB_KEY, 'wall')
      setHubTab('wall')
      navPush({ screen: 'wall' })
      return
    }
    // Повторный клик по активному разделу «Проекты» с открытым проектом — выход к списку.
    if (t === 'projects' && hubTab === 'projects' && project) {
      localStorage.removeItem(OPEN_PROJECT_KEY)
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      setProject(null)
      setHubTab('projects')
      navPush({ screen: 'projects' })
      return
    }
    // Ф3д: при смене таба стека — вершина стека целевого таба; повторный тап (toRoot)
    // — к корню раздела [stack[0]] (детали — tabStackNav.ts).
    const stack = stackDestForTab(t, hubTab, !!opts?.toRoot)
    if (stack) t = stack.tab
    localStorage.setItem(HUB_TAB_KEY, t)
    setHubTab(t)
    const moduleId = moduleIdOf(t)
    let dest: NavSnapshot = moduleId
      ? { screen: 'module', moduleId }
      : ({ screen: t === 'home' ? 'home' : t === 'chats' ? 'chats' : t === 'wall' ? 'wall' : t === 'modules' ? 'modules' : t === 'calendar' ? 'calendar' : t === NOTES_TAB ? 'notes' : t === SPEND_TAB ? 'spend' : t === 'personas' ? 'personas' : t === 'specialties' ? 'specialties' : t === 'knowledge' ? 'knowledge' : t === 'telemetry' ? 'telemetry' : t === 'notifications' ? 'notifications' : t === 'more' ? 'more' : 'projects' } as NavSnapshot)
    // Если на текущем табе открыто «глубокое» состояние (заметка/файл/задача/персона/база/чат) — уходя,
    // сохраняем его в истории (navPush), чтобы Back вернул именно к нему. Уход С дашборда
    // «Домой» — тоже push: дашборд — хаб-центр, Back с любого раздела возвращает на него.
    // Остальные латеральные переключения табов — replace (без разрастания истории).
    if (stack) dest = stack.dest
    const cur = getNav()
    if (cur && (cur.note || cur.file || cur.task || cur.persona || cur.knowledge || cur.chatId)) navPush(dest)
    else if (cur?.screen === 'home' && t !== 'home') navPush(dest)
    else navReplace(dest)
  }
  // Заправка зеркал для эффекта hashchange выше — без зависимостей, на каждый рендер:
  // обработчик там живёт дольше рендера и обязан звать свежие версии
  useEffect(() => { openProjectFromHomeRef.current = openProjectFromHome })
  useEffect(() => { switchHubTabRef.current = switchHubTab })
  useEffect(() => { goToProjectsRef.current = goToProjects })

  // Ф3д: зеркало стека таба по адресу. navPush/navReplace диспатчат NAV_CHANGE_EVENT,
  // браузерные «назад/вперёд» — popstate/hashchange; во всех случаях таб определяет
  // сам hash (syncTabStackFromHash), а не текущий раздел: событие приходит раньше
  // перерисовки смены таба. Стек текущего таба поддерживается равным пути экранов:
  // push глубины, reset на корне таба, pop при «навигации вверх» (правила — syncTabStack).
  // Единая точка для всех страниц: страницы продолжают писать nav-снимки как раньше,
  // стек ведёт только App. Проекты — без стека: их память (wallReturn/OPEN_PROJECT_KEY)
  // не пересекается со стеком.
  useEffect(() => {
    const sync = () => syncTabStackFromHash(window.location.hash)
    window.addEventListener(NAV_CHANGE_EVENT, sync)
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener(NAV_CHANGE_EVENT, sync)
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [])

  // Чип «← к фиче» в разделе «Чаты» (воркспейса нет, cc-open-feature никто не принял):
  // открываем проект фичи сразу со страницей фичи — снимок с feature читает WorkspacePage
  // при монтировании (тот же приём, что у диплинка #/project/{id}/feature/{fid}).
  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<{ projectId: string; featureId: string; chatId?: string }>).detail
      if (!d?.projectId || !d.featureId) return
      api.projects.list()
        .then(list => {
          const p = list.find(x => x.id === d.projectId)
          if (!p) { showToast('Фича', 'Проект фичи недоступен — возможно, он удалён.'); return }
          // minor (ревью Ф9b-д4, зам. 1): чат запасного перехода выбирается тем же каналом,
          // что и диплинк: WorkspacePage читает cc_pending_project_chat при монтировании.
          if (d.chatId) sessionStorage.setItem('cc_pending_project_chat', encodePendingChat(d.projectId, d.chatId, undefined, true))
          recordRecentProject(p.id)
          localStorage.setItem(OPEN_PROJECT_KEY, JSON.stringify(p))
          localStorage.setItem(HUB_TAB_KEY, 'projects')
          navPush({ screen: 'project', project: p, view: d.chatId ? undefined : 'chat', file: null, chatId: d.chatId, feature: d.featureId })
          setProject(p)
          setHubTab('projects')
        })
        .catch(() => { showToast('Фича', 'Не удалось открыть проект фичи.') })
    }
    window.addEventListener('cc-open-project-feature', onOpen)
    return () => window.removeEventListener('cc-open-project-feature', onOpen)
  }, [])

  // Из календаря: открыть задачу во вкладке «Задачи» её проекта.
  // Задача передаётся через sessionStorage — WorkspacePage подхватывает при монтировании.
  const openTaskInProject = (p: Project, taskId: string) => {
    sessionStorage.setItem('cc_pending_task', `${p.id}|${taskId}`)
    localStorage.setItem(HUB_TAB_KEY, 'projects')
    setHubTab('projects')
    openProject(p)
  }
  // Клик по тосту уведомления: SPA-переход по hash-диплинку без перезагрузки страницы.
  // Пишем pending в sessionStorage (тот же канал, что и диплинк при загрузке) и либо
  // переключаем экран (страница заберёт pending при монтировании), либо — если целевой
  // экран уже смонтирован — будим его событием cc-pending-task.
  const openNotificationUrl = (url: string) => {
    // Отправители шлют диплинки в двух видах: «#/notes/x» и относительный «/chats/x»
    // (без решётки) — нормализуем к hash-виду и разбираем одним parseHash
    const hashIdx = url.indexOf('#')
    const hash = hashIdx !== -1 ? url.slice(hashIdx) : (url.startsWith('/') ? '#' + url : null)
    const target = hash ? parseHash(hash) : null
    if (target?.screen === 'calendar' && target.taskId) {
      sessionStorage.setItem('cc_pending_calendar_task', target.taskId)
      if (effectiveHubTab === 'calendar') window.dispatchEvent(new Event('cc-pending-task'))
      else switchHubTab('calendar')
      return
    }
    // Диплинк на конкретный чат (#/chats/{id}) — уведомления проактивных персон.
    // E2 (№15): адрес не различает личный и проектный чат — область берётся из
    // СЕССИИ (chat.projectId), не из адреса. Проектный чат направляется
    // единственному владельцу; личному прежний канал (cc-open-chat +
    // localStorage для монтирования). Чата нет или список упал — безопасный
    // список без личной подмены: без cc_open_chat и без записей обещленного чата
    if (target?.screen === 'chats' && target.chatId) {
      const chatId = target.chatId
      // Повтор того же id в полёте — no-op: один полёт, один переход
      if (chatLinkIntentRef.current === chatId) return
      // Намерение = последний запрошенный id (projectEntryRace): клик по другому
      // уведомлению заменяет его, пока первый запрос ещё летит
      chatLinkIntentRef.current = chatId
      // Поколение этого полёта: повторный тап того же id (после отмены) заводит
      // НОВЫЙ полёт — старый больше не применяет ни ответ, ни отказ (M2-E2д-4)
      const flight = ++chatLinkFlightRef.current
      api.chats.get(chatId)
        .then(chat => {
          // Сначала поколение (M2-E2д-4): ответ СТАРОГО полёта того же id
          // (отмена → повтор) не гасит свежее намерение нового полёта
          if (chatLinkFlightRef.current !== flight) return
          // Актуальность ПЕРЕД применением (projectEntryRace): пока chats.get летел,
          // пришёл клик по другому чату — запоздалый ответ отбрасывается,
          // побеждает последнее намерение
          if (chatLinkIntentRef.current !== chatId) return
          chatLinkIntentRef.current = null
          if (chat?.projectId) { routeProjectChat(chat.projectId, chat.id); return }
          localStorage.setItem('cc_open_chat', chatId)
          if (effectiveHubTab === 'chats') {
            window.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId } }))
          } else {
            switchHubTab('chats')
          }
        })
        .catch(() => {
          // Отказ тоже сверяется по поколению (M2-E2д-4): запоздалый REJECT
          // СТАРОГО полёта (отмена → повторный тап того же id) не гасит свежее
          // намерение и не уводит человека в раздел «Чаты»
          if (chatLinkFlightRef.current !== flight) return
          // Провал запроса СТАРОГО id не тревожит новое намерение
          if (chatLinkIntentRef.current !== chatId) return
          chatLinkIntentRef.current = null
          // Чат не найден (удалён) или запрос упал — переход в безопасный список
          // раздела: чат не обещаем, личную подмену не делаем
          switchHubTab('chats')
        })
      return
    }
    if (target?.screen === 'project' && target.projectId && target.taskId) {
      const pid = target.projectId
      sessionStorage.setItem('cc_pending_task', `${pid}|${target.taskId}`)
      if (effectiveHubTab === 'projects' && project?.id === pid) {
        // WorkspacePage этого проекта уже на экране
        window.dispatchEvent(new Event('cc-pending-task'))
      } else if (project?.id === pid) {
        // Проект «спит» в другой вкладке — возврат в «Проекты» смонтирует WorkspacePage
        localStorage.setItem(HUB_TAB_KEY, 'projects')
        setHubTab('projects')
      } else {
        api.projects.list()
          .then(list => {
            const p = list.find(x => x.id === pid)
            if (p) {
              localStorage.setItem(HUB_TAB_KEY, 'projects')
              setHubTab('projects')
              openProject(p)
            }
          })
          .catch(() => {})
      }
      return
    }
    // Диплинк на конкретный чат внутри проекта (#/project/{id}/chat/{chatId}) —
    // уведомления проактивных персон в проектных чатах. E2 (№7/№15): тот же
    // вход единственного владельца, что и у тапа из списка — с гонкой
    // projectEntryRace; несовпадение чата с проектом и отзыв прав отсекает
    // потребитель pending-канала (WorkspacePage), чужую историю не занимаем
    if (target?.screen === 'project' && target.projectId && target.chatId) {
      routeProjectChat(target.projectId, target.chatId)
      return
    }
    // Диплинк на страницу фичи (#/project/{id}/feature/{fid}) — внешняя ссылка на фичу,
    // вставка адреса. Тот же канал, что у чата/задачи: открываем страницу фичи, а не только
    // проект (дефект bc99a48f: без этой ветки onHash вёл в сайдбар, featureId терялся).
    if (target?.screen === 'project' && target.projectId && target.featureId) {
      const pid = target.projectId
      if (effectiveHubTab === 'projects' && project?.id === pid) {
        // WorkspacePage этого проекта на экране: открываем страницу тем же каналом,
        // что клик по телу группы в списке (fromChat=false: крошка ведёт в список, не в чат)
        window.dispatchEvent(new CustomEvent('cc-open-feature', { detail: { featureId: target.featureId, fromChatId: null, fromChat: false } }))
      } else if (project?.id === pid) {
        // Проект «спит» в другой вкладке: возврат в «Проекты» смонтирует WorkspacePage —
        // его openFeatureId прочитает фичу из снимка/хэша при монтировании (тот же M1-канал)
        localStorage.setItem(HUB_TAB_KEY, 'projects')
        setHubTab('projects')
      } else {
        api.projects.list()
          .then(list => {
            const p = list.find(x => x.id === pid)
            if (p) {
              localStorage.setItem(HUB_TAB_KEY, 'projects')
              setHubTab('projects')
              // featureId — в ту же запись истории, что chatId у чата: иначе navPush
              // схлопнет адрес в #/project/{pid} до монтирования WorkspacePage
              openProject(p, undefined, target.featureId)
            }
          })
          .catch(() => {})
      }
      return;
    }
    // Диплинк на персону внутри проекта (#/project/{id}/persona/{personaId}) — бэйдж
    // автоматизации в чате проектной персоны. Тот же канал, что у задачи (cc_pending_task).
    if (target?.screen === 'project' && target.projectId && target.personaId) {
      const pid = target.projectId
      sessionStorage.setItem('cc_pending_persona', `${pid}|${target.personaId}`)
      if (target.personaView) sessionStorage.setItem('cc_pending_persona_view', target.personaView)
      else sessionStorage.removeItem('cc_pending_persona_view')
      if (effectiveHubTab === 'projects' && project?.id === pid) {
        window.dispatchEvent(new Event('cc-pending-persona'))
      } else if (project?.id === pid) {
        localStorage.setItem(HUB_TAB_KEY, 'projects')
        setHubTab('projects')
      } else {
        api.projects.list()
          .then(list => {
            const p = list.find(x => x.id === pid)
            if (p) {
              localStorage.setItem(HUB_TAB_KEY, 'projects')
              setHubTab('projects')
              openProject(p)
            }
          })
          .catch(() => {})
      }
      return
    }
    // Диплинк на конкретную персону в глобальном разделе «Персоны» (#/personas/{id}) —
    // бэйдж автоматизации в чате глобальной персоны. Тот же канал, что у заметок ниже.
    if (target?.screen === 'personas' && target.personaId) {
      sessionStorage.setItem('cc_pending_persona_id', target.personaId)
      if (target.personaView) sessionStorage.setItem('cc_pending_persona_view', target.personaView)
      else sessionStorage.removeItem('cc_pending_persona_view')
      if (effectiveHubTab === 'personas') window.dispatchEvent(new Event('cc-open-persona'))
      else switchHubTab('personas')
      return
    }
    // Диплинк на заметку (#/notes/{id}) — бриф дня, итог сессии.
    // Тот же канал, что у «открыть в заметках» из чата: cc_pending_note_id + cc-open-note.
    if (target?.screen === 'notes' && target.noteId) {
      sessionStorage.setItem('cc_pending_note_id', target.noteId)
      if (effectiveHubTab === NOTES_TAB) window.dispatchEvent(new Event('cc-open-note'))
      else switchHubTab(NOTES_TAB)
      return
    }
    // Диплинк на базу знаний (#/knowledge/{id}) — событие knowledge_changed в ленте
    // активности командного центра. Канал cc_pending_knowledge + cc-open-knowledge.
    if (target?.screen === 'knowledge' && target.knowledgeId) {
      sessionStorage.setItem('cc_pending_knowledge', target.knowledgeId)
      if (effectiveHubTab === 'knowledge') window.dispatchEvent(new Event('cc-open-knowledge'))
      else switchHubTab('knowledge')
      return
    }
    // Диплинк в раздел «Телеметрия»: карточка инцидента (#/telemetry/incident/{fp}) или
    // просто вкладка «Инциденты» (#/telemetry/incidents — сводное уведомление о лавине).
    // Раздел может быть УЖЕ открыт: switchHubTab его не перемонтирует, поэтому там, где
    // соседи шлют событие, шлём и мы — иначе тап по уведомлению не делал бы ничего.
    if (target?.screen === 'telemetry' && (target.incidentFingerprint || target.telemetryIncidents)) {
      if (target.incidentFingerprint) setPendingIncident(target.incidentFingerprint)
      if (effectiveHubTab === 'telemetry') window.dispatchEvent(new Event(INCIDENT_OPEN_EVENT))
      else switchHubTab('telemetry')
      return
    }
    // Диплинк #/history — это overlay «Что нового», а не раздел: parseHash отдаёт его как
    // screen:'home' с флагом history, и без этой ветки ссылка внутри приложения молча
    // уводила на дашборд (overlay открывался только при полной загрузке страницы)
    if (target?.history) {
      window.dispatchEvent(new Event(PRODUCT_HISTORY_EVENT))
      return
    }
    // Диплинк #/models — модалка «Модели и расход» поверх текущего экрана. Ветка обязана
    // стоять до общей «раздел без глубокой цели»: parseHash отдаёт её как screen:'home'
    if (target?.modelsSpend) {
      requestOpenModelsSpend('quotas')
      return
    }
    // Диплинк на СПИСОК проектов (#/projects) — явный выход из открытого проекта к списку.
    // Просто switchHubTab сбрасывает проект лишь когда мы уже в разделе «Проекты»; с
    // дашборда проект бы остался и показался его воркспейс вместо списка.
    if (target?.screen === 'projects') {
      localStorage.removeItem(OPEN_PROJECT_KEY)
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      setProject(null)
      setHubTab('projects')
      navPush({ screen: 'projects' })
      return
    }
    // Диплинк на раздел без глубокой цели — просто переключаемся на него
    if (target) {
      const dest: HubTabValue = target.screen === 'project' ? 'projects'
        : target.screen === 'module' ? `module:${target.moduleId ?? ''}` as HubTabValue
        // Экранный ключ подсистемы 'notes' → динамическое значение вкладки из реестра
        : target.screen === 'notes' ? NOTES_TAB
        : target.screen === 'spend' ? SPEND_TAB
        : target.screen
      switchHubTab(dest)
      return
    }
    // Не диплинк (абсолютный URL) — полная загрузка, но только в свой origin: чужой адрес
    // или javascript: ведут в корень приложения (то же правило, что у клика по push)
    window.location.assign(notificationTargetUrl({ url }, window.location.origin))
  }
  // Переход из карточки инцидента в затронутый чат. Каналы разные, и подменять их
  // нельзя: раздел «Чаты» показывает ТОЛЬКО внепроектные (ChatsController.GetAll →
  // GetProjectlessChats), поэтому проектный чат, открытый через него, просто не нашёлся
  // бы в списке и экран остался бы пустым. Проектный идём открывать штатным каналом
  // диплинка #/project/{id}/chat/{chatId}.
  const openChatFromIncident = (chatId: string, projectId?: string | null) => {
    if (!projectId) {
      localStorage.setItem('cc_open_chat', chatId)
      if (effectiveHubTab === 'chats') {
        window.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId } }))
      } else {
        switchHubTab('chats')
      }
      return
    }
    sessionStorage.setItem('cc_pending_project_chat', `${projectId}|${chatId}`)
    if (effectiveHubTab === 'projects' && project?.id === projectId) {
      window.dispatchEvent(new Event('cc-pending-project-chat'))
    } else if (project?.id === projectId) {
      localStorage.setItem(HUB_TAB_KEY, 'projects')
      setHubTab('projects')
    } else {
      api.projects.list()
        .then(list => {
          const p = list.find(x => x.id === projectId)
          if (p) {
            localStorage.setItem(HUB_TAB_KEY, 'projects')
            setHubTab('projects')
            // chatId — в ту же запись: иначе «назад» из чата проходит лишний шаг через сайдбар
            openProject(p, chatId)
          }
        })
        .catch(() => {})
    }
  }
  // Открытие задачи по её hash-URL из любого раздела (вкладка «Задачи» персоны и т.п.) —
  // переиспуем ту же навигацию, что у кликов по уведомлениям (календарь/проект, монтированный или нет).
  // Listener ставится один раз; свежее замыкание openNotificationUrl — через ref.
  const openUrlRef = useRef(openNotificationUrl)
  useEffect(() => { openUrlRef.current = openNotificationUrl })
  useEffect(() => {
    const onOpenUrl = (e: Event) => {
      const url = (e as CustomEvent<{ url: string }>).detail?.url
      if (url) openUrlRef.current(url)
    }
    window.addEventListener('cc-open-url', onOpenUrl as EventListener)
    return () => window.removeEventListener('cc-open-url', onOpenUrl as EventListener)
  }, [])
  const logout = () => {
    localStorage.removeItem('cc_token')
    localStorage.removeItem('cc_username')
    localStorage.removeItem('cc_display_name')
    localStorage.removeItem('cc_server_url')
    localStorage.removeItem('cc_role')
    localStorage.removeItem('cc_user_id')
    localStorage.removeItem(OPEN_PROJECT_KEY)
    sessionStorage.removeItem('cc_token')
    sessionStorage.removeItem('cc_role')
    sessionStorage.removeItem('cc_user_id')
    invalidateTokenCache()
    idbClear() // чистим кэш при смене аккаунта/сервера
    clearMe()
    resetCacheWarnOnLogout() // пороги кэша прежнего владельца — см. cc-unauthorized выше
    resetSpendTokenMode() // режим токенов прежнего владельца — см. cc-unauthorized выше
    resetWallOwner()
    setPersonasChildMode(false)
    setChildSurface(undefined) // см. cc-unauthorized выше: снимок прежнего ребёнка не течёт следующему входу
    resetChatContextMemory() // контекст чатов и память чипов прежнего пользователя
    runLogoutResets() // сторы модулей (персонажи «Картинок» и др.) прежнего пользователя
    resetAiAwaiting() // имена ждущих чатов прежнего пользователя не живут в памяти вкладки
    resetFeaturesIndexOwner() // срез индекса фич прежнего владельца — см. cc-unauthorized выше
    // Раздел сбрасываем вместе с адресом — см. тот же комментарий в обработчике
    // cc-unauthorized: иначе следующий вход поднимет раздел прошлого пользователя
    localStorage.setItem(HUB_TAB_KEY, 'projects')
    setHubTab('projects')
    navReplace({ screen: 'projects' })
    setProject(null)
    void resetConnection(); void resetTerminalConnection(); void resetAgentHubs()
    setAuth(null)
  }

  // Намеренное падение для просмотра экрана ошибки (см. devBoom выше)
  if (boomMode) throw new Error('Демо экрана ошибки: #/boom в dev-режиме');

  // Заставка старта напоказ (см. devBoot выше). display:contents у обёртки —
  // чтобы клик-выход не добавлял лишний бокс поверх раскладки заставки
  if (bootMode) {
    return (
      <div style={{ display: 'contents' }} onClick={() => { window.location.hash = ''; }}>
        {/* С hint — в демо ждать некуда, и строку состояния надо показать */}
        <LoadingScreen hint="Проверяю вход" />
      </div>
    );
  }

  // Early-return в режиме #/ui-kit: показываем витрину раньше UpdatePrompt/authChecking.
  // В prod UiKitPage === null → ветка недостижима и вырезается компилятором.
  if (uiKitMode && UiKitPage) {
    return (
      <Suspense fallback={<LoadingScreen hint="Загружаю витрину" />}>
        <UiKitPage />
      </Suspense>
    );
  }

  // Early-return в режиме #/team-plan-sim — та же механика, что у витрины UI-кита
  if (teamPlanSimMode && TeamPlanSimPage) {
    return (
      <Suspense fallback={<div style={{ minHeight: '100vh', background: C.bgMain }} />}>
        <TeamPlanSimPage />
      </Suspense>
    );
  }

  // Детский режим (Ф1f, ADR-041 ред. 8): ребёнок идёт в штатный маршрут WorkspacePage
  // проекта-предмета — отдельной детской оболочки больше нет. Взрослые экраны, уведомления,
  // поиск и плавающие слои не монтируются вовсе (KM-F10, гейт isChild до эффектов App).
  // Без открытого проекта — выбор предмета за ребёнком: экран ChildSubjectPicker (Г6) —
  // на телефоне док предметов не живёт, и раньше ребёнок не мог выбрать второй предмет
  // (находка P2 аудита 21.11).
  if (auth && !authChecking && me.isChild) {
    return (
      <>
        <UpdatePrompt />
        {project ? (
          <WorkspacePage key={project.id} project={project} onProjectUpdated={handleOpenProjectUpdated} onSubjectsChanged={handleSubjectsChanged} onGoToProjects={goToProjects} onSwitchHub={switchHubTab} auth={auth} onLogout={logout} childSurface={childSurface} onOpenSubjectProject={openSubjectProject} />
        ) : (
          <ChildSubjectPicker onPick={openSubjectProject} missSubjectId={subjectMiss} />
        )}
      </>
    )
  }

  return (
    <>
      <UpdatePrompt />
      {auth && !authChecking && <NotificationToasts onNavigate={openNotificationUrl} />}
      {/* Окно выкатки на бой — тоже над страницами: слежение за выкаткой переживает переход
          между разделами, а после перезагрузки идущая выкатка подхватывается плашкой в углу */}
      {auth?.role === 'admin' && !authChecking && <DeployHost />}
      {/* Плавающее окно с видео живёт НАД страницами: только так кадр переживает
          переход между проектами и разделами — панель и центр этого не умеют,
          они часть страницы и размонтируются вместе с ней. */}
      {auth && floatingVideo?.mode === 'float' && <VideoFloat stage={floatingVideo} />}
      {/* Кадр панели и центрального острова — тоже НАД страницами: сами панель и
          остров отдают ему только место, а iframe живёт здесь и переживает
          перемонтаж страницы при смене проекта. */}
      {auth && <VideoStageFrame />}
      {/* Слои подсистем НАД страницами (редактор картинок): уход с проекта должен спросить
          про несохранённые варианты, а не молча размонтировать слой вместе с деревом файлов */}
      {authChecking
        ? <LoadingScreen hint="Проверяю вход" />
        : !auth
          ? <LoginPage onConnect={a => { setAuthChecking(true); setAuth(a) }} />
          // Обёртка-колонка каркаса Г (Ф3): страница занимает оставшееся место, таббар —
          // внизу. Страницы (PageCanvas height:100dvh) сжимаются flex-shrink'ом, контент
          // под таббар не уезжает; при скрытом таббаре (чат) страница занимает всё.
          : (
      <div style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {effectiveHubTab === 'more'
            ? <MorePage auth={auth} onLogout={logout} onHubTab={switchHubTab} />
          : effectiveHubTab === 'home'
            ? <HomePage auth={auth} onLogout={logout} onHubTab={switchHubTab} onOpenProject={openProjectFromHome} />
          : effectiveHubTab === 'chats'
            ? <ChatsPage auth={auth} onLogout={logout} onHubTab={switchHubTab} />
          : effectiveHubTab === 'wall'
            ? <WallPage auth={auth} onLogout={logout} onHubTab={switchHubTab} />
          : effectiveHubTab === 'modules'
            ? <ModulesPage auth={auth} onLogout={logout} onHubTab={switchHubTab} />
            : effectiveHubTab === 'calendar'
              ? <CalendarPage auth={auth} onLogout={logout} onHubTab={switchHubTab} onOpenTask={openTaskInProject} />
            : activeSubsystemKey
              ? <Suspense fallback={<div style={{ minHeight: '100vh', background: C.bgMain }} />}>
                  {/* createElement, а не JSX: компонент не создаётся в рендере, а берётся
                      из реестра — ленивый экземпляр живёт в манифесте и стабилен.
                      S2b-3c: сюда попадает вкладка, поставленная мимо гейта switchHubTab
                      (начальный хэш #/spend ставит SPEND_TAB без гейта), при выключенной
                      или незарегистрированной подсистеме — вместо пустоты заглушка
                      с именем раздела из манифеста */}
                  {ActiveSubsystemTab && isSubsystemEnabled(activeSubsystemKey)
                    ? createElement(ActiveSubsystemTab, { auth, onLogout: logout, onHubTab: switchHubTab })
                    : <SubsystemDisabledState title={getSubsystem(activeSubsystemKey)?.title} />}
                </Suspense>
            : effectiveHubTab === 'personas'
              ? <PersonasStudioScreen auth={auth} onLogout={logout} onHubTab={switchHubTab} project={project} />
            : effectiveHubTab === 'specialties'
              ? <SpecialtiesStudioScreen auth={auth} onLogout={logout} onHubTab={switchHubTab} />
            : effectiveHubTab === 'knowledge'
              ? <KnowledgePage auth={auth} onLogout={logout} onHubTab={switchHubTab} />
            : effectiveHubTab === 'telemetry'
              ? <TelemetryPage auth={auth} onLogout={logout} onHubTab={switchHubTab} onClose={() => switchHubTab('home')} onOpenChat={openChatFromIncident} />
              : effectiveHubTab === 'notifications'
                ? <NotificationsPage auth={auth} onLogout={logout} onHubTab={switchHubTab} />
              : moduleIdOf(effectiveHubTab)
                // Внешний модуль платформы (generic module-screen, ТЗ R6)
                ? <ModuleScreen key={effectiveHubTab} moduleId={moduleIdOf(effectiveHubTab)!} auth={auth} onLogout={logout} onHubTab={switchHubTab} />
              : project
                // key: прямой переход проект→проект (back/forward) обязан перемонтировать
                // WorkspacePage — иначе useState-инициализаторы не перечитают состояние
                // нового проекта и на экране остаётся чат/файл/вкладка старого
                ? <WorkspacePage key={project.id} project={project} onProjectUpdated={handleOpenProjectUpdated} onSubjectsChanged={handleSubjectsChanged} onGoToProjects={goToProjects} onSwitchHub={switchHubTab} auth={auth} onLogout={logout} />
                : <ProjectListPage onOpen={openProject} onLogout={logout} auth={auth} onHubTab={switchHubTab} accessNotice={accessNotice} />
          }
      </div>
      {!hideTabbar && isMobileView && (
        <MobileTabBar value={effectiveHubTab} onTab={switchHubTab} />
      )}
      </div>
          )}
      {auth && historyOpen && (
        <ProductHistory
          isMobile={isMobileView}
          auth={auth}
          onLogout={logout}
          onHubTab={switchHubTab}
          // Overlay вписан в history — закрытие крестиком идёт через Back, чтобы не копить
          // запись #/history (иначе следующий Back открыл бы overlay заново)
          onClose={() => {
            // M2-E2д-3: собственный обход — маркер: popstate не должен отменять незавершённый вход
            if ((window.history.state as { historyOverlay?: boolean } | null)?.historyOverlay) {
              // back() уже в пути (повторный клик до popstate) — второго шага не даём
              if (historyClosingRef.current) return
              historyClosingRef.current = true
              beginSelfNav(window.location.hash)
              window.history.back()
            } else setHistoryOpen(false)
          }}
        />
      )}
      {/* Overlay знакомства (план §4, п.4.5) — проектное только когда introCtx.projectId
          совпадает с открытым проектом: событие всегда шлётся со страницы этого же
          проекта (настройки/«Команда»), другого объекта тут взять негде. */}
      {auth && !authChecking && me.loaded && introCtx && (
        introCtx.projectId
          ? (project && project.id === introCtx.projectId && (
              <ProjectIntroChatPage project={project} auth={auth} onLogout={logout} onHubTab={switchHubTab} onDone={closeIntro} />
            ))
          : <IntroChatPage auth={auth} onLogout={logout} onHubTab={switchHubTab} onDone={closeIntro} />
      )}
      {/* В разделе «Телеметрия» iframe SigNoz занимает весь экран, и плавающая
          AI-кнопка перекрывала бы его контролы в правом нижнем углу — прячем её там */}
      {/* AI-хаб: на десктопе/планшете — плавающая кнопка (на «Телеметрии» спрятана:
          iframe SigNoz перекрывала бы её контролы), на мобиле — только слушатель
          'cc-open-ai' для кнопки таббара: сам круг Ф4 внутрь AiLauncher по isMobile
          не рендерит («AiLauncher 36 → 48, больше не плавает»), в чате AI-кнопки нет
          вовсе — там таббара нет. Примитив «AI-кнопка и палитра». */}
      {auth && !authChecking && (isMobileView || effectiveHubTab !== 'telemetry') && <AiLauncher />}
      {auth && aiSearchOpen && <GlobalSearch onClose={() => setAiSearchOpen(false)} />}
      {/* Оверлей UI-инспектора — в общем хвосте, ПОСЛЕ ранних return'ов (#/ui-kit,
          #/boot, #/boom, #/team-plan-sim): на dev-витринах режим осознанно не работает */}
      {uiInspectorOn && <UiInspectorOverlay />}
    </>
  )
}
