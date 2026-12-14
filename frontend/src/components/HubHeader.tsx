import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import type { ReactNode, KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { Activity, Bell, ChevronRight, ExternalLink, House, Puzzle, Settings, Users } from 'lucide-react';
import type { AuthState, Project } from '../types';
import { C, FONT, R, TB } from '../lib/design';
import { useIsMobile, useWindowWidth, MOBILE_MAX, TABLET_MAX } from '../lib/breakpoints';
import { isSubsystemEnabled } from '../lib/subsystems';
import { useModules } from '../lib/modules';
import { useRegisteredSubsystems } from '../lib/subsystems/registry';
import { IconButton } from './ui/IconButton';
import { Tooltip } from './ui/Tooltip';
import { ICON_SIZE } from './ui/icons';
import { ProjectIcon } from '../features/projects/ProjectIcon';
import { HubTabs, defaultHubTabs, subsystemTabValue, tabLabel, tabIcon, isSubsystemTab, moduleIdOf, type HubTab, type HubTabValue, isModuleTab } from './HubTabs';
import { MobileToolbarHeader } from './Toolbar';
import { NotificationsBell } from './NotificationsSheet';
import { ToolbarOverflowMenu, type OverflowItem } from './ToolbarOverflowMenu';
import { AvatarMenu } from '../features/projects/AvatarMenu';
import { gateAdminMenu, gateAvatarMenu } from './avatarMenuGates';
import { UserManagementModal } from './UserManagementModal';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { ComponentsPage } from '../pages/ComponentsPage';
import { FeatureFlagsModal } from './FeatureFlagsModal';
import { ModelsSpendModal } from '../features/modelsSpend/ModelsSpendModal';
import { PaymentReminderBar } from '../features/modelsSpend/PaymentReminderBar';
import { McpServersModal } from '../features/mcp/McpServersModal';
import { DevicesModal } from '../features/desktop/DevicesModal';
import { useDevicesMenuVisible } from '../features/desktop/deviceOptions';
import { openDeployModal } from '../lib/deployState';
import { PowerModal, type PowerServerLock } from './PowerModal';
import { RemoteCommandsModal, type RemoteServerLock } from './RemoteCommandsModal';
import { powerLockFromStatus, remoteLockFromStatus } from './serverLocks';
import { HygieneModal } from '../features/projectHygiene/HygienePanel';
import { api } from '../lib/api';
import { MembersStack } from '../features/projects/members/MembersStack';
import { isParticipant, ownerNameOf } from '../features/projects/members/participantGate';
import { hasPendingOpen, subscribeModelProvidersNav } from '../lib/modelProvidersNav';
import { getUnreadCount, subscribeToNotifications, ensureNotificationsSubscribed, ensureUnreadCountLoaded } from '../lib/notifications';
import { BADGE_EVENT, loadIncidentBadge } from '../features/telemetry/incidentBadge';

interface Props {
  value: HubTabValue;
  onTab: (t: HubTabValue) => void;
  auth: AuthState;
  onLogout: () => void;
  // Открыта страница «Что нового» (она не вкладка хаба, а overlay) — подсвечиваем
  // её кнопку в шапке, как подсвечен колокольчик в разделе уведомлений
  historyActive?: boolean;
  // «Открыть в новом окне» — иконка перед колокольчиком (раздел «Телеметрия»).
  // Задаётся только когда есть что открывать (SigNoz доступен); undefined — иконки нет.
  onOpenExternal?: () => void;
  // Активный проект воркспейса: задан — после логотипа рисуем хлебную крошку
  // «Домой › иконка + имя проекта» с кнопкой настроек. В разделах хаба (Чаты,
  // Заметки…) проекта нет — крошка не рисуется. Только десктоп.
  project?: Project;
  onOpenProjectSettings?: () => void;
  // Клик по стопке аватаров участников: настройки проекта на «Участниках»
  onOpenMembers?: () => void;
  // Мобильная шапка раздела (инвариант И3: на мобиле заголовок рисует ровно один
  // владелец): разделы-экраны второго эшелона передают сюда СВОЙ заголовок, цели
  // справа и «назад» — HubHeader подставляет их в MobileToolbarHeader. Без пропсов
  // мобильная ветка ведёт себя как раньше (заголовок таба, колокольчик и аватар).
  // Десктоп эти пропсы игнорирует.
  mobileTitle?: ReactNode;
  // Цели справа: встают ПЕРЕД колокольчиком и аватаром (порядок двух последних не менять)
  mobileActions?: ReactNode;
  // Задан — мобильная шапка становится вложенной (стрелка «назад» слева)
  mobileOnBack?: (e: ReactMouseEvent | KeyboardEvent) => void;
  // Полное имя «назад» для скринридера вложенного вида
  mobileBackLabel?: string;
}

// Событие открытия продуктовой истории — слушает App (overlay на верхнем уровне)
export const PRODUCT_HISTORY_EVENT = 'open-product-history';
// Метка «просмотрено» для бейджа — ISO-время последнего открытия истории.
// Ключ привязан к пользователю (userId), чтобы на одном устройстве у разных аккаунтов
// была своя отметка. Без userId (не залогинен) — общий базовый ключ.
const PRODUCT_HISTORY_SEEN_BASE = 'cc_product_history_seen';
// Зазоры шапки: между тремя секциями и между кнопками правой секции
const HEADER_GAP = 12;
const HEADER_RIGHT_GAP = 8;
// Планшет: минимум левой колонки — favicon-кнопка, шеврон, иконка проекта,
// шестерёнка и пара букв имени. Меньше места — таббар уходит в «3 + ⋯».
const TABLET_LEFT_MIN = 140;
// Последнее решение «полный ряд не влез» — переживает пересоздание шапки при смене
// страницы. Первый запуск — true (откат), чтобы до замера ничего не выпирало за края.
let lastCompactOverflow = true;
export const productHistorySeenKey = (userId?: string | null) =>
  userId ? `${PRODUCT_HISTORY_SEEN_BASE}_${userId}` : PRODUCT_HISTORY_SEEN_BASE;

// Верхняя шапка-хаб главной страницы: логотип слева, переключатель «Чаты | Проекты» по центру,
// аватар/меню справа. На мобилке логотип и URL-бейдж скрыты (не помещаются).
export function HubHeader({ value, onTab, auth, onLogout, historyActive, onOpenExternal, project, onOpenProjectSettings, onOpenMembers, mobileTitle, mobileActions, mobileOnBack, mobileBackLabel }: Props) {
  const isMobile = useIsMobile();
  // Планшет (601–1199): вкладки хаба занимают всю ширину центра, и текст логотипа
  // «Home AI» рядом с крошкой проекта уже не помещается — левая секция обрезается.
  // Сворачиваем логотип до одной favicon-кнопки «Домой», отдавая место главному
  // ориентиру «где я» — имени проекта. На полном десктопе места хватает обоим.
  const w = useWindowWidth();
  const isTablet = w > MOBILE_MAX && w <= TABLET_MAX;
  const [showUserMgmt, setShowUserMgmt] = useState(false);
  const [showSubsystems, setShowSubsystems] = useState(false);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [showFeatureFlags, setShowFeatureFlags] = useState(false);
  // Пендинг при маунте — холодный старт по ссылке из уведомления (#/models)
  const [showModelsSpend, setShowModelsSpend] = useState(hasPendingOpen);
  const [showMcpServers, setShowMcpServers] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  const [showPower, setShowPower] = useState(false);
  const [showRemoteCommands, setShowRemoteCommands] = useState(false);
  // «Гигиена диска» (S5): админ-панель уборки хвостов — окно во весь экран
  const [showHygiene, setShowHygiene] = useState(false);
  // «Даже компактный ряд табов не влезает в центр таббара» — на планшете
  // переключаем набор с полного (5 разделов) на сокращённый (3 primary + «⋯ Разделы»).
  // Замер делаем сами, по ПОСТОЯННОМУ скрытому эталону полного набора 5 табов —
  // эталон не зависит от того, какая ветка сейчас отрисована, поэтому цикла
  // «3 влезают → 5 не влезают → 3 влезают…» нет. Старт — с решения прошлого
  // экземпляра (lastCompactOverflow), замер — до отрисовки (useLayoutEffect).
  // Шапка своя у каждой страницы и пересоздаётся при переходе — стартуем с
  // последнего решения прошлого экземпляра, иначе ряд мигал «3 + ⋯» → 5 на каждом шаге.
  const [compactOverflow, setCompactOverflowState] = useState<boolean>(lastCompactOverflow);
  const setCompactOverflow = (v: boolean) => { lastCompactOverflow = v; setCompactOverflowState(v); };
  // Шапка целиком и её правая секция — по ним считаем ширину, доступную таббару.
  // На планшете, как и на десктопе, раскладка трёхколоночная «1fr auto 1fr»:
  // боковые секции равны, поэтому таббар стоит строго по центру окна, а не в
  // промежутке между широкой крошкой проекта и узкими иконками справа (иначе ряд
  // уезжал вправо и скакал при переходе между страницами с проектом и без).
  const headerRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const centerRef = useRef<HTMLDivElement>(null);
  // Скрытый компактный эталон полного набора — существует всегда на планшете,
  // живёт ВНУТРИ центрального контейнера (не внутри трека со скроллом, иначе
  // absolute-пробник раздувает scrollWidth трека, хоть и невидим).
  const probeFullRef = useRef<HTMLDivElement>(null);

  // «Собрать цепочку…» из панелей выбора модели и диплинк #/models — открыть единый раздел
  // «Модели и расход»
  useEffect(() => subscribeModelProvidersNav(() => setShowModelsSpend(true)), []);

  // Замер «влезают ли 5 табов» — по скрытому компактному эталону полного набора
  // (probeFull). Решение принимаем сами, не через колбэк PillSwitch: его компактный
  // эталон строится из ТЕКУЩИХ options, и в откатной ветке (3 таба) он заведомо
  // влезает → цикл. Здесь же эталон один и тот же в обеих ветках.
  // Меряем НЕ по ширине центра: он теперь по содержимому и в двух ветках разный
  // (5 табов / 3 + «⋯») — замер по нему осциллировал бы. Доступное центру место
  // считаем от шапки: ширина минус поля, зазоры и ДВЕ боковые колонки по ширине
  // большей из них (колонки равны). Правая — по её реальному содержимому, левая —
  // по минимуму TABLET_LEFT_MIN (favicon, шеврон, иконка и шестерёнка проекта;
  // имя проекта ужимается многоточием). От ветки ответ не зависит → цикла нет.
  // −24 — буфер на дребезг при протяжке ресайза.
  useLayoutEffect(() => {
    if (!isTablet) return;
    const header = headerRef.current;
    const right = rightRef.current;
    const probe = probeFullRef.current;
    if (!header || !right || !probe) return;
    const measure = () => {
      const kids = Array.from(right.children) as HTMLElement[];
      const rightContent = kids.reduce((s, el) => s + el.offsetWidth, 0) + Math.max(0, kids.length - 1) * HEADER_RIGHT_GAP;
      const side = Math.max(rightContent, TABLET_LEFT_MIN);
      const avail = header.clientWidth - 2 * TB.padXTablet - 2 * HEADER_GAP - 2 * side;
      setCompactOverflow(probe.offsetWidth > avail - 24);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(header);
    ro.observe(right);
    return () => ro.disconnect();
  }, [isTablet]);

  const isAdmin = auth.role === 'admin';
  const serverUrl = localStorage.getItem('cc_server_url') ?? '';

  // «Что нового» — продуктовая история по всем проектам (основной функционал).
  // Бейдж: число новых изменений с последнего захода. Особый случай — пользователь
  // ещё ни разу не открывал историю (нет метки): показываем точку без числа
  // («тут есть что-то новенькое, загляни»).
  const [historyBadge, setHistoryBadge] = useState(0);
  const [neverSeen, setNeverSeen] = useState(false);
  const [notifBadge, setNotifBadge] = useState(0);

  // Подписка на счётчик уведомлений. Счётчик подтягиваем и здесь: шапка живёт во всех
  // разделах, поэтому бейдж должен быть правдивым сразу, не дожидаясь захода в раздел
  // уведомлений (список грузит уже он сам).
  useEffect(() => {
    ensureNotificationsSubscribed();
    void ensureUnreadCountLoaded();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- инициализация бейджа непрочитанных уведомлений из хранилища/подписки
    setNotifBadge(getUnreadCount());
    return subscribeToNotifications(() => setNotifBadge(getUnreadCount()));
  }, []);

  // Один источник текста для тултипа и aria-label колокольчика
  const notifTip = notifBadge > 0
    ? `Уведомления (${notifBadge > 99 ? '99+' : notifBadge})`
    : 'Уведомления';
  useEffect(() => {
    let seen: string | null = null;
    try { seen = localStorage.getItem(productHistorySeenKey(auth.id)); } catch { /* ignore */ }
    if (!seen) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация флага «не видел историю» с localStorage
      setNeverSeen(true); // первый заход — точка-индикатор без числа
    } else {
      setNeverSeen(false);
      api.history.newCount(seen).then(({ count }) => setHistoryBadge(count)).catch(() => {});
    }
    // Открыли историю → гасим и точку, и число (App диспатчит это же событие)
    const reset = () => { setHistoryBadge(0); setNeverSeen(false); };
    window.addEventListener(PRODUCT_HISTORY_EVENT, reset);
    return () => window.removeEventListener(PRODUCT_HISTORY_EVENT, reset);
  }, [auth.id]);

  const openHistory = () => window.dispatchEvent(new Event(PRODUCT_HISTORY_EVENT));

  // Счётчик горящих инцидентов у пункта «Телеметрия». Опрашиваем ТОЛЬКО у админа
  // (раздел admin-only) и через кэш с TTL — шапка монтируется на каждой навигации,
  // а запрос уходит живым обращением в SigNoz
  const [incidentBadge, setIncidentBadge] = useState(0);
  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    const refresh = () => { void loadIncidentBadge().then(n => { if (alive) setIncidentBadge(n); }); };
    refresh();
    // Заглушение инцидента должно убирать цифру СРАЗУ: шапка смонтирована постоянно,
    // и без этого события она показывала бы старое значение до конца кэша (минута)
    window.addEventListener(BADGE_EVENT, refresh);
    return () => { alive = false; window.removeEventListener(BADGE_EVENT, refresh); };
  }, [isAdmin]);

  // Пункт «Устройства» — под флагом local-projects: без него подключать нечего
  const devicesMenu = useDevicesMenuVisible();

  // Доступна ли выкатка на бой. Спрашиваем только у админа: фича admin-only и вдобавок
  // выключена в конфиге по умолчанию — на машинах, где раннера нет, пункта быть не должно.
  // Эндпоинт отвечает 200 и при выключенной фиче, поэтому ошибок в консоли это не даёт.
  const [deployEnabled, setDeployEnabled] = useState(false);
  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    api.deploy.status()
      .then(s => { if (alive) setDeployEnabled(s.enabled); })
      .catch(() => { /* нет ответа — считаем, что фичи нет */ });
    return () => { alive = false; };
  }, [isAdmin]);

  // Замок управления питанием машины С ПРИЧИНОЙ. Условия те же, что у выкатки:
  // фича admin-only и выключена в конфиге по умолчанию — на чужой машине пункта
  // быть не должно. Причина нужна экрану: «рубильник выключен», «машина не
  // Windows» (available=false) и «сервер не ответил» — разные формулировки
  // отказа (хвосты ревью R-Хв, R-Хвм). Разбор статуса — в serverLocks.ts
  // (тестируется без рендера шапки). До ответа статус-эндпоинта считаем фичу
  // закрытой ('disabled'); при обрыве запроса — 'unknown': причина отказа
  // «нет ответа», а не «выключено на сервере» (хвост R-Хвм).
  const [powerLock, setPowerLock] = useState<PowerServerLock>('disabled');
  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    api.power.status()
      .then(s => {
        if (!alive) return;
        setPowerLock(powerLockFromStatus(s));
      })
      .catch(() => { if (alive) setPowerLock('unknown'); });
    return () => { alive = false; };
  }, [isAdmin]);

  // Пульт удалённых команд. Замок тот же, что у питания (админ И включённый в конфиге
  // сервера рубильник), плюс третье условие: пустой список действий — та же «фичи нет»,
  // пункт открывал бы окно ни с чем. Причина ('empty') нужна экрану для формулировки
  // отказа; при обрыве запроса — 'unknown' (хвост R-Хвм): «сервер не ответил», а не
  // «выключено на сервере». Разбор статуса — в serverLocks.ts. Статус-эндпоинт
  // отвечает 200 и при выключенном рубильнике — специально, чтобы монтирование шапки
  // не шумело ошибкой в консоли.
  const [remoteLock, setRemoteLock] = useState<RemoteServerLock>('disabled');
  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    api.remoteCommands.status()
      .then(s => {
        if (!alive) return;
        setRemoteLock(remoteLockFromStatus(s));
      })
      .catch(() => { if (alive) setRemoteLock('unknown'); });
    return () => { alive = false; };
  }, [isAdmin]);

  // Мобильная ветка шапки — шапка раздела из Ф1 (MobileToolbarHeader «раздел»):
  // заголовок текущего раздела PT Serif FS.h1, справа колокольчик и аватар.
  // Компакт-табы и «⋯ Разделы» ушли: их заменяет таббар внизу (App монтирует
  // MobileTabBar) и экран «Ещё» (#/more). Диплинк #/wall работает.


  // Полный набор таббара (фиксированные + подсистемные вкладки из реестра) — он же
  // эталон замера «5 табов влезают». Подсистемные вкладки идут по manifest.order.
  const subs = useRegisteredSubsystems();
  // Раздел подсистемы показываем, только если она объявила `tab` и включена:
  // подсистема без tab пилюли не даёт (иначе пункт меню вёл бы в пустоту).
  const activeSubs = subs.filter(m => m.tab && isSubsystemEnabled(m.key));
  const defaultTabs = defaultHubTabs(activeSubs);

  // Самая длинная подпись в полном наборе — для скрытого компактного эталона
  // планшетного замера (подпись у активного сегмента — худший случай ширины ряда).
  const longestHubLabel = defaultTabs.reduce(
    (acc, t) => (tabLabel(t).length > acc.length ? tabLabel(t) : acc),
    '',
  );

  // Планшетный откат (ступень 2): полный ряд из 5 табов не влезает — сокращённый
  // набор «3 primary + ⋯ Разделы». Это ПЛАНШЕТНАЯ ветка, не мобильная: на телефоне
  // шапка — шапка раздела из Ф1, навигация — таббар внизу (App монтирует MobileTabBar).
  const PRIMARY_MOBILE: HubTab[] = ['chats', 'projects', 'calendar'];
  // Спрятанные ФИКСИРОВАННЫЕ разделы, показываемые 4-й вкладкой при активности.
  // Подсистемные вкладки («Заметки») дописывает сам HubTabs — он знает активные ключи.
  const HIDDEN_MOBILE: HubTab[] = ['personas'];
  // Активен спрятанный фиксированный раздел — показываем его 4-й вкладкой, чтобы
  // подсветка была верной (подсистемные и модульные табы — не из HubTab)
  const mobileTabs = !isModuleTab(value) && !isSubsystemTab(value) && HIDDEN_MOBILE.includes(value as HubTab)
    ? [...PRIMARY_MOBILE, value as HubTab] : PRIMARY_MOBILE;
  // active — подсветка текущего раздела: эти пункты живут в «⋯», и без неё
  // не видно, где находишься
  const sectionItems: OverflowItem[] = [
    // «Домой» есть и на логотипе, но дублируем пунктом: у дашборда нет своей вкладки,
    // и без строки в меню не видно, что ты на нём
    { key: 'home', icon: <House size={18} strokeWidth={2} />, label: 'Домой', onClick: () => onTab('home'), active: !historyActive && value === 'home' },
    // Разделы подсистем из реестра (напр. «Заметки»): иконка/подпись — из манифеста.
    ...activeSubs.map(m => {
      const tab = subsystemTabValue(m.key);
      return {
        key: tab,
        icon: m.icon ?? <Puzzle size={18} strokeWidth={2} />,
        label: m.title,
        onClick: () => onTab(tab),
        active: !historyActive && value === tab,
      };
    }),
    { key: 'personas', icon: <Users size={18} strokeWidth={2} />, label: 'Персоны', onClick: () => onTab('personas'), active: !historyActive && value === 'personas' },
  ];

  // «Утренний бриф» и «Единый поиск» убраны из шапки — доступны через AI-палитру (⌘/Ctrl+K).

  // Логотип — кнопка «Домой»: клик открывает дашборд (стартовый раздел). Только десктоп.
  const [logoHover, setLogoHover] = useState(false);
  const logo = (
    <div
      role="button"
      aria-label="Домой"
      onClick={() => onTab('home')}
      onMouseEnter={() => setLogoHover(true)}
      onMouseLeave={() => setLogoHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: isTablet ? 0 : 8, minWidth: 0, cursor: 'pointer',
        // Плашка в тон кнопке аватара, но со скруглением hover-подложки (не пилюля).
        // Левый край выровнен с карточками списка чатов под ней (padX 16 + 9).
        // На планшете текста нет — плашка сжимается до квадратной favicon-кнопки.
        padding: isTablet ? 6 : '4px 12px 4px 7px', marginLeft: isTablet ? 0 : 9, borderRadius: 8,
        background: logoHover ? C.bgSelected : C.bgPanel, transition: 'background 0.15s',
      }}
    >
      <img src="/favicon.svg" alt="" width={26} height={26} style={{ display: 'block', flexShrink: 0 }} />
      {!isTablet && (
        <span style={{ fontFamily: FONT.serif, fontSize: 18, fontWeight: 500, color: C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          Home AI
        </span>
      )}
    </div>
  );

  // Хлебная крошка активного проекта: «Домой › иконка + имя [⚙]». Отвечает на вопрос
  // «где я»: в вертикальном доке проект узнаётся только по подсветке иконки, а имя
  // всплывает лишь по наведению. Крошка держит его на виду всегда. Настройки —
  // отдельной кнопкой в плашке (тот же диалог, что и из подписи иконки в доке).
  // Участнику шестерёнка открывает настройки проекта владельца — так и подписываем
  const settingsTitle = project && isParticipant(project) ? `Настройки проекта: ${ownerNameOf(project)}` : 'Настройки проекта';
  const projectCrumb = project && (
    <>
      <ChevronRight size={ICON_SIZE.xs} strokeWidth={2} color={C.textMuted} style={{ flexShrink: 0 }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <ProjectIcon project={project} size={22} radius={R.sm} />
        <span
          title={project.name}
          style={{ fontFamily: FONT.sans, fontSize: 15, fontWeight: 500, color: C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: isTablet ? 150 : 220 }}
        >
          {project.name}
        </span>
        {onOpenMembers && <MembersStack project={project} onOpen={onOpenMembers} />}
        {onOpenProjectSettings && (
          <IconButton size="sm" ariaLabel={settingsTitle} title={settingsTitle} onClick={onOpenProjectSettings}>
            <Settings size={ICON_SIZE.sm} strokeWidth={2} />
          </IconButton>
        )}
      </div>
    </>
  );

  // Заголовок мобильной шапки раздела: подпись раздела из табов; для внешнего модуля —
  // displayName модуля (tabLabel знает только подсистемы и фиксированные разделы).
  // Р-1: раздел calendar на мобиле подписан «Задачи» — таббар внизу уже зовёт его
  // «Задачи» (MobileTabBar), шапка раздела не должна вести в разнобой. Десктоп не
  // тронут — его шапка берёт tabLabel('calendar') = «Календарь».
  const modules = useModules();
  const modId = isModuleTab(value) ? moduleIdOf(value) : null;
  const defaultMobileTitle = modId
    ? modules.find(m => m.id === modId)?.displayName ?? tabLabel(value)
    : value === 'calendar' ? 'Задачи' : tabLabel(value);

  return (
    // Обёртка-колонка (макет spend-payment-reminder.md §2, вариант А): строка шапки +
    // под ней полоса-напоминания. headerRef остаётся на СТРОКЕ — замер ширины таббара
    // (RO выше) не меняется; модалки остаются в обёртке (они fixed-оверлеи, полосе не мешают).
    <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Мобильная ветка — шапка раздела из Ф1 (каркас Г, шапка 56 «раздел»): заголовок
          раздела PT Serif FS.h1, справа колокольчик и аватар. Таббар — внизу, его
          монтирует App. Компакт-табы и «⋯ Разделы» ушли вместе с мобильной веткой. */}
      {isMobile && (
        <MobileToolbarHeader
          // И3: заголовок/цели/«назад» из пропсов раздела (один владелец заголовка
          // на мобиле) — без пропсов дефолтная подпись таба
          title={mobileTitle ?? defaultMobileTitle}
          onBack={mobileOnBack}
          backLabel={mobileBackLabel}
          actions={
            <>
              {/* Цели раздела — перед колокольчиком и аватаром; порядок двух
                  последних зафиксирован спекой (guidelines, порядок шапки) */}
              {mobileActions}
              {/* Колокол → шторка уведомлений (Х5): бейдж и тело шторки живут в
                  NotificationsSheet; переход в раздел #/notifications на мобиле
                  заменён шторкой, раздел остаётся десктопным маршрутом */}
              <NotificationsBell />
              <AvatarMenu {...gateAdminMenu(gateAvatarMenu({
                username: auth.username,
                displayName: auth.displayName,
                isAdmin,
                serverUrl,
                onLogout,
                onShowChangePassword: () => setShowChangePassword(true),
                onShowFeatureFlags: () => setShowFeatureFlags(true),
                onShowModelsSpend: () => setShowModelsSpend(true),
                onShowMcpServers: () => setShowMcpServers(true),
                onShowDevices: devicesMenu ? () => setShowDevices(true) : undefined,
                onShowUserManagement: () => setShowUserMgmt(true),
                onShowSubsystems: isAdmin ? () => setShowSubsystems(true) : undefined,
                hideStatus: true,
                // «Настройки» — пункт мобильной шторки; на мобиле FeatureFlagsModal
                // рисуется экраном настроек (тема, переключатели, строки аккаунта)
                onShowSettings: () => setShowFeatureFlags(true),
                onOpenKnowledge: () => onTab('knowledge'),
                onOpenSpecialties: () => onTab('specialties'),
                onOpenSpend: () => onTab(subsystemTabValue('spend')),
                onShowDeploy: isAdmin && deployEnabled ? openDeployModal : undefined,
                // Питание и пульт гейтятся gateAdminMenu ниже (админ И замок сервера)
                onShowPower: () => setShowPower(true),
                onShowRemoteCommands: () => setShowRemoteCommands(true),
                // Гигиена диска (S5, из master): только админ
                onShowHygiene: isAdmin ? () => setShowHygiene(true) : undefined,
                onShowHistory: openHistory,
                historyBadge,
                historyNeverSeen: neverSeen,
                historyActive,
                onOpenNotifications: undefined,
                notifBadge: 0,
                notifActive: value === 'notifications',
              }, isSubsystemEnabled), { isAdmin, powerEnabled: powerLock === 'on', remoteEnabled: remoteLock === 'on' })} />
            </>
          }
        />
      )}
      {!isMobile && (
      <div ref={headerRef} style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: HEADER_GAP,
        height: isMobile ? TB.heightMobile : TB.heightDesktop,
        padding: `0 ${isMobile ? TB.padXMobile : isTablet ? TB.padXTablet : TB.padX}px`,
        // Десктоп: шапка сливается с холстом (Islands) — граница не нужна, острова
        // начинаются под ней с зазором. Мобилка: полноэкранные списки без островов,
        // без границы шапка повисла бы в воздухе.
        boxSizing: 'border-box', borderBottom: isMobile ? `1px solid ${C.border}` : 'none',
      }}>
      {/* Левая секция — логотип, он же вход на дашборд. На мобиле скрыт: место нужно
          вкладкам, а на дашборд там ведёт пункт «Домой» в «⋯ Разделы».
          Планшет и десктоп: боковые секции равны (`flex: 1` с нулевой базой), таббар
          по центру окна; крошка проекта ужимается через `maxWidth + ellipsis + minWidth: 0`. */}
      {!isMobile && (
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
          {logo}
          {projectCrumb}
        </div>
      )}

      {/* Центр — переключатель вкладок. На мобиле компакт-режим (иконки, подпись
          у активного); если пять разделов не влезут — таббар скроллится, не обрезается.
          Планшет: пробуем полный ряд из 5 разделов; если он не влезает даже
          компактно — откатываемся на мобильную схему (3 primary + «⋯»).
          Замер «влезают ли 5 табов» делает HubHeader сам по скрытому эталону
          полного набора (probeFull ниже — в этом же контейнере, не внутри
          скролл-трека), а не PillSwitch: его собственный эталон строится из
          текущих options и в откатной ветке заведомо влезает → цикл.
          Ступень 2 (скролл-полоса таббара) — во внутреннем треке ниже.
          «Домой» в таббар не добавляем — на планшете есть логотип-favicon. */}
      {(isMobile || isTablet) ? (
        <div
          ref={centerRef}
          // Мобила — центр забирает всё место; планшет — по содержимому между
          // равными боковыми колонками (может сжаться: трек внутри скроллится)
          style={{ flex: isMobile ? 1 : '0 1 auto', minWidth: 0, position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
        >
          <div
            className="cc-no-scrollbar"
            style={{ minWidth: 0, display: 'flex', overflowX: 'auto', overflowY: 'hidden' }}
          >
            <div style={{ flexShrink: 0, display: 'flex' }}>
              {isMobile || compactOverflow ? (
                <HubTabs
                  mobile={isMobile}
                  tablet={isTablet}
                  value={value}
                  onChange={onTab}
                  tabs={mobileTabs}
                />
              ) : (
                <HubTabs
                  tablet={isTablet}
                  value={value}
                  onChange={onTab}
                />
              )}
            </div>
          </div>
          {/* Скрытый компактный эталон полного набора — существует всегда на планшете,
              не зависит от того, какая ветка отрисована. Лежит В ЦЕНТРЕ, не в
              треке со скроллом: внутри `overflow-x: auto` absolute-пробник раздувал
              бы scrollWidth трека, хоть и невидим. Геометрия (gap 3, padding 0
              11px, fontSize 13, fontWeight 600, иконка у всех, подпись у самого
              длинного) повторяет реальные компактные кнопки PillSwitch — иначе
              замер врал бы на пару пикселей и порог «вписался/не вписался» мог
              скакать. */}
          {isTablet && (
            <div
              ref={probeFullRef}
              aria-hidden
              style={{
                position: 'absolute', visibility: 'hidden', pointerEvents: 'none',
                top: 0, left: 0, display: 'flex', gap: 3, whiteSpace: 'nowrap',
              }}
            >
              {defaultTabs.map((tab) => {
                const label = tabLabel(tab);
                const isActive = label.length === longestHubLabel.length;
                return (
                  <span
                    key={tab}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 6, boxSizing: 'border-box',
                      padding: '0 11px', fontSize: 13, fontWeight: 600,
                    }}
                  >
                    {tabIcon(tab)}
                    {isActive && label}
                  </span>
                );
              })}
            </div>
          )}
          {/* При откате на планшете — «Домой», «Заметки» и «Персоны» в «⋯»;
              когда 5 табов влезают, меню не нужно. Мобильная ветка ушла: таббар — внизу. */}
          {compactOverflow && (
            <ToolbarOverflowMenu isMobile={false} title="Разделы" items={sectionItems} />
          )}
        </div>
      ) : (
        <HubTabs value={value} onChange={onTab} />
      )}

      {/* Правая секция — меню аватара (управление пользователями — внутри меню, admin).
          Планшет и десктоп — равное деление с левой секцией, чтобы таббар стоял по
          центру окна; пустота перед колокольчиком — цена этой симметрии. */}
      <div ref={rightRef} style={{ flex: isMobile ? 'none' : 1, minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: HEADER_RIGHT_GAP }}>
        {/* «Открыть в новом окне» — только в разделе «Телеметрия» и только когда SigNoz
            доступен (иначе открылась бы вкладка с ошибкой прокси). Иконкой, как колокольчик. */}
        {onOpenExternal && (
          <button
            onClick={onOpenExternal}
            aria-label="Открыть в новом окне"
            title="Открыть в новом окне"
            style={{
              width: 32, height: 32, borderRadius: 8, border: 'none',
              background: 'none', color: C.textSecondary, cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
            }}
            onMouseEnter={e => { e.currentTarget.style.background = C.bgSelected; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
          >
            <ExternalLink size={17} strokeWidth={2} />
          </button>
        )}

        {/* «Телеметрия» — вход в раздел инцидентов, только админу. Раньше пункт жил
            в меню аватара, но тревога, спрятанная за два клика, теряет смысл: счётчик
            горящих должен быть виден с любого экрана, как непрочитанные у колокольчика.
            Бейдж красный (C.danger), а не accent — он про состояние системы, а не про
            «есть новое», и не должен спорить с акцентом главного действия. */}
        {isAdmin && (
          <button
            onClick={() => onTab('telemetry')}
            aria-label={incidentBadge > 0 ? `Телеметрия — горит инцидентов: ${incidentBadge}` : 'Телеметрия'}
            title={incidentBadge > 0 ? `Горит инцидентов: ${incidentBadge}` : 'Телеметрия'}
            style={{
              position: 'relative', width: 32, height: 32, borderRadius: 8, border: 'none',
              background: 'none', color: value === 'telemetry' ? C.accent : C.textSecondary,
              cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
            }}
            onMouseEnter={e => { e.currentTarget.style.background = C.bgSelected; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
          >
            <Activity size={17} strokeWidth={2} />
            {incidentBadge > 0 && (
              <span style={{
                position: 'absolute', top: -3, right: -5, minWidth: 15, height: 15,
                padding: '0 4px', borderRadius: 8, background: C.danger, color: C.onAccent,
                fontSize: 9.5, fontWeight: 700, lineHeight: '15px', textAlign: 'center',
                boxSizing: 'border-box', pointerEvents: 'none',
              }}>
                {incidentBadge > 99 ? '99+' : incidentBadge}
              </span>
            )}
          </button>
        )}

        {/* Колокольчик уведомлений — бейдж с числом непрочитанных.
            На планшете уходит: правая секция держит только аватар, а вход в
            уведомления — пунктом меню аватара; бейдж числом выносится на сам
            аватар (см. AvatarMenu). На мобиле и десктопе — без изменений. */}
        {!isTablet && (
          <Tooltip content={notifTip} align="end">
            <button
              onClick={() => onTab('notifications')}
              aria-label={notifTip}
              style={{
                position: 'relative', width: 32, height: 32, borderRadius: 8, border: 'none',
                background: 'none', color: value === 'notifications' ? C.accent : C.textSecondary,
                cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
              }}
              onMouseEnter={e => { e.currentTarget.style.background = C.bgSelected; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
            >
              <Bell size={17} strokeWidth={2} />
              {notifBadge > 0 && (
                <span style={{
                  position: 'absolute', top: -3, right: -5, minWidth: 15, height: 15,
                  padding: '0 4px', borderRadius: 8, background: C.accent, color: C.onAccent,
                  fontSize: 9.5, fontWeight: 700, lineHeight: '15px', textAlign: 'center',
                  boxSizing: 'border-box', pointerEvents: 'none',
                }}>
                  {notifBadge > 99 ? '99+' : notifBadge}
                </span>
              )}
            </button>
          </Tooltip>
        )}

        {/* «Единый поиск» и «Утренний бриф» убраны из шапки — теперь только через AI-палитру (⌘/Ctrl+K). */}
        {/* «Что нового» своей кнопки в шапке больше не имеет: на десктопе пункт живёт
            в меню аватара (рядом с «Настройкой знаний»), на мобилке — в «⋯ Разделы».
            Сигнал о новом виден на самом пункте меню — аватар им не обвешиваем. */}
        {/* Пункты «Знания», «Аналитика токенов», «Что нового», «Выкатить на бой»
            дополнительно гейтятся по включённости подсистем (S2b-2b): выключенный
            ключ → колбэк undefined → AvatarMenu сам прячет пункт. Карта — в
            avatarMenuGates.ts; сам AvatarMenu и его поведение по undefined не меняны. */}
        <AvatarMenu {...gateAdminMenu(gateAvatarMenu({
          username: auth.username,
          displayName: auth.displayName,
          isAdmin,
          serverUrl,
          onLogout,
          onShowChangePassword: () => setShowChangePassword(true),
          onShowFeatureFlags: () => setShowFeatureFlags(true),
          onShowModelsSpend: () => setShowModelsSpend(true),
          onShowMcpServers: () => setShowMcpServers(true),
          // Устройства — агенты локальных проектов
          onShowDevices: devicesMenu ? () => setShowDevices(true) : undefined,
          onShowUserManagement: () => setShowUserMgmt(true),
          // Панель «Компоненты» (бывш. «Подсистемы»): состав инстанса с тумблером
          // записи и использованием (шаг 2c «Внутренней оптимизации», S2c-3).
          // Пункт только для админов; роль проверяется и на ручках.
          onShowSubsystems: isAdmin ? () => setShowSubsystems(true) : undefined,
          hideStatus: isMobile || isTablet,
          // «Знания», «Специальности», «Аналитика токенов» и «Что нового» живут здесь
          // на обеих платформах: в таббар они не входят, а отдельного меню разделов нет
          onOpenKnowledge: () => onTab('knowledge'),
          onOpenSpecialties: () => onTab('specialties'),
          onOpenSpend: () => onTab(subsystemTabValue('spend')),
          // Телеметрия — только админам (проброс SigNoz под [Authorize(Roles=admin)])
          // Выкатка на бой: админ И включённая в конфиге сервера фича. Одного isAdmin мало —
          // на машине, где своего раннера нет, пункт был бы кнопкой в никуда
          onShowDeploy: isAdmin && deployEnabled ? openDeployModal : undefined,
          // Питание и пульт: замок (админ И рубильник сервера) — в gateAdminMenu ниже
          onShowPower: () => setShowPower(true),
          onShowRemoteCommands: () => setShowRemoteCommands(true),
          // Гигиена диска (S5): только админ — ручки S4 под [Authorize(Roles="admin")]
          onShowHygiene: isAdmin ? () => setShowHygiene(true) : undefined,
          onShowHistory: openHistory,
          historyBadge,
          historyNeverSeen: neverSeen,
          historyActive,
          // На планшете колокольчик ушёл из шапки: пункт «Уведомления» в меню
          // аватара, счётчик непрочитанных — на самом аватаре числом. На десктопе
          // и мобиле проп не передаётся — дубля счётчика и пункта не возникает.
          onOpenNotifications: isTablet ? () => onTab('notifications') : undefined,
          notifBadge: isTablet ? notifBadge : 0,
          notifActive: value === 'notifications',
        }, isSubsystemEnabled), { isAdmin, powerEnabled: powerLock === 'on', remoteEnabled: remoteLock === 'on' })} />
      </div>
      </div>
      )}

    {/* Полоса-напоминание об оплате (макет spend-payment-reminder.md, вариант А): после
        строки шапки, в обёртке-колонке. Гейт роли снаружи — не-админу компонент не
        монтируется и запрос не делает; сама полоса решает, показывать ли её */}
    {isAdmin && <PaymentReminderBar />}

    {/* Модалки — в обёртке (fixed-оверлеи, полосе и шапке не мешают) */}
    {showUserMgmt && <UserManagementModal currentUserId={auth.id} onClose={() => setShowUserMgmt(false)} />}
    {showSubsystems && <ComponentsPage onClose={() => setShowSubsystems(false)} />}
    {showChangePassword && <ChangePasswordDialog onClose={() => setShowChangePassword(false)} />}
    {showFeatureFlags && <FeatureFlagsModal onClose={() => setShowFeatureFlags(false)} />}
    {showModelsSpend && <ModelsSpendModal onClose={() => setShowModelsSpend(false)} />}
    {showMcpServers && <McpServersModal isAdmin={isAdmin} onClose={() => setShowMcpServers(false)} />}
    {showDevices && <DevicesModal onClose={() => setShowDevices(false)} />}
    {/* Роль И серверный рубильник передаются экранам: прямой маршрут в админский
        экран отбивается на месте (canOpenAdminScreen), не дожидаясь серверного 403 */}
    {showPower && <PowerModal isAdmin={isAdmin} serverLock={powerLock} onClose={() => setShowPower(false)} />}
    {showRemoteCommands && <RemoteCommandsModal isAdmin={isAdmin} serverLock={remoteLock} onClose={() => setShowRemoteCommands(false)} />}
    {showHygiene && <HygieneModal onClose={() => setShowHygiene(false)} />}
    </div>
  );
}
