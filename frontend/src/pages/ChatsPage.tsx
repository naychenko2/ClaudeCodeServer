import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MessageCircle, Plus } from 'lucide-react';
import type { AuthState, Session, SkillInfo } from '../types';
import { api } from '../lib/api';
import type { ChatsListScope } from '../features/chat/api';
import { forgetChatContextOnDeleted } from '../lib/chatContext/forget';
import { archiveApi } from '../api/chats';
import { chatNeighborForArchive } from '../lib/chatUpdate';
import { joinUser, onMessage, onReconnected } from '../lib/signalr';
import { startVisiblePoll, throttleRefetch } from '../lib/visiblePoll';
import { navPush, navReplace, getNav, NAV_CHANGE_EVENT, type NavSnapshot } from '../lib/nav';
import { showToast } from '../lib/toast';
import { showArchivedToast } from '../lib/archiveToast';
import { C, FONT, CHAT_COLUMN_W, SPLASH_W, SP } from '../lib/design';
import { useIsMobile, useWindowWidth, MOBILE_MAX, TABLET_MAX } from '../lib/breakpoints';
import { Button, Island, IslandScaffold, Modal } from '../components/ui';
import { PageCanvas } from '../components/ui/PageCanvas';
import { ICON_SIZE } from '../components/ui/icons';
import type { HubTabValue } from '../components/HubTabs';
import { HubHeader } from '../components/HubHeader';
import { useLocalModelWatcher } from '../features/localModel/useLocalModelWatcher';
import { ChatList } from '../components/ChatList';
import { ChatPanel } from '../components/ChatPanel';
import { PanelZone } from './workspace/PanelZone';
import { VideoPanel } from '../features/video/VideoPanel';
import { VideoCenter } from '../features/video/VideoCenter';
import { useVideoCenter, useVideoCenterSplit, useVideoPlaying, VIDEO_PANEL_EVENT } from '../lib/videoStage';
import { useCenterSplit } from '../hooks/useCenterSplit';
import { IslandSplitter } from '../components/ui/IslandSplitter';
import { useSessionPanels } from './workspace/useSessionPanels';
import { chatPanels } from './workspace/panelStackState';
import { CHAT_KEYS, CHAT_RIGHT_KEYS, chatPanelDefAllowed, keyAllowed, type PanelKey } from './workspace/panelCatalog';
// M2-E1: мобильная шторка личной области (K1/K3/K4/K6) и билет возврата (K5)
import { MobilePanelSheet } from './workspace/MobilePanelSheet';
import {
  resolveMobilePanels, mobileRailKeys, resolveSheetPanel, setMobileSheetHost,
  SESSION_PANEL_KEYS, type MobilePanelDeps,
} from './workspace/mobilePanels';
import { getPersonalPanelSheet, setPersonalPanelSheet } from '../lib/panelSheetState';
import { issueReturnTicket } from '../lib/chatReturn';
import { isSubsystemEnabled } from '../lib/subsystems';
import { ContextPanelHost } from '../components/generation/ContextPanelHost';
import { PersonalFilesPanel } from '../features/files/PersonalFilesPanel';
// Швы W1C/W1L (M2-W3): сессионные тела и личные адаптеры — вход K2 для hosts
import { sessionPanelBody } from './workspace/mobileBodies/session';
import { personalFilesBody, personalSoundBody } from './workspace/mobileBodies/personal';
import { useSessionArtifacts } from '../hooks/useSessionArtifacts';
import { noteCompanionSwitchIn } from '../hooks/useSession';
import { isGlobalPersona } from '../lib/personaZone';
import { REVEAL_PANEL_EVENT, SLOT_WORKSPACE_PANEL_DEF, useSlot } from '../lib/subsystems/registry';
import type { RevealPanelDetail, WorkspacePanelDefApi, WorkspacePanelDefCtx } from '../lib/subsystems/registryCore';
import { isGenPanelKey, markGenPanelDismissed } from '../lib/genPanelDismissed';
import { plural } from '../lib/plural';
import { ensurePersonasLoaded, usePersonas } from '../lib/personas';
import { createChatWithContextPersona, useMe } from '../lib/defaultPersona';
// Выбор движка при создании (H5F): ключ черновика области, single-flight и сверка
// позднего ответа — lib/harnessChoice; контрол — components/chat/HarnessPicker
import { harnessScopeKey, isHarnessScopeCurrent, pickHarnessRequestKey, singleFlightCreate } from '../lib/harnessChoice';
import { HarnessPicker } from '../components/chat/HarnessPicker';
import { OPEN_INTRO_EVENT } from '../features/onboarding/OnboardingPage';
import { IntroInviteCard } from '../features/onboarding/IntroInviteCard';
import { ensureTasksLoaded } from '../lib/tasks';
import { markChatRead, useUnreadChatCount } from '../lib/chatReadState';
import { isArchivedChat, matchChatFilter, loadChatFilters } from '../lib/chatFilters';
import { setFabObstacle } from '../lib/ai/fabObstacle';
import { useWatchdogPresence } from '../lib/watchdogPresence';
import { acceptDraftReplyByChat } from '../lib/draftReply';
import { takeChatBackOrigin } from '../lib/chatBackOrigin';

const OPEN_CHAT_KEY = 'cc_open_chat';

interface Props {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}

export function ChatsPage({ auth, onLogout, onHubTab }: Props) {
  const [chats, setChats] = useState<Session[]>([]);
  // Состояние списка для мобильной ветки (Х1): первичная загрузка — 6 скелетов 72,
  // отказ — плитка с «Повторить». Поллинг показанный список в ошибку не роняет
  const [listStatus, setListStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  // X-Chats-Truncated: сервер отдал первые N чатов (потолок scope=all). В теле поля
  // нет — признак приходит заголовком, поэтому его приносит колбэк onHeaders.
  const [truncated, setTruncated] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(() => {
    const nav = getNav();
    return nav?.chatId ?? localStorage.getItem(OPEN_CHAT_KEY);
  });
  const [creating, setCreating] = useState(false);
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const isMobile = useIsMobile();
  // FAB «+ Новый чат» — нижнее препятствие для мобильной строки тоста (слот 'fab'
  // fabObstacle): тост садится над кнопкой, а не перекрывает её (дефект d5b40e33).
  // ref-колбэк, как у таббара (MobileTabBar): публикация при монтировании, снятие — при
  // размонтировании (уход списка из 'ready' — загрузка/ошибка — FAB исчезает вместе со
  // слотом, и тост возвращается к таббару/композеру).
  const fabReleaseRef = useRef<(() => void) | null>(null);
  const fabObstacleRef = useCallback((el: HTMLDivElement | null) => {
    fabReleaseRef.current?.();
    fabReleaseRef.current = el ? setFabObstacle(el, 'fab') : null;
  }, []);
  // Сторож configured локальной модели (опрос + подписка страницы), см. хук
  useLocalModelWatcher(auth.role === 'admin');
  // Планшет (601–1199): боковые зоны уходят в компакт-режим drawer'ов поверх ленты,
  // как в проектном воркспейсе. Формула та же, что в ChatHeaderBar: флаг зависит от
  // ширины окна, иначе переход мобил↔десктоп через ресайз пропустил бы его.
  const ww = useWindowWidth();
  const isTablet = !isMobile && ww > MOBILE_MAX && ww <= TABLET_MAX;

  // Область списка: мобильный хаб показывает ВСЕ чаты владельца (scope=all) — иначе
  // виды «По проектам» и «По фичам» были бы пусты по проектам. Десктопная ветка
  // остаётся на прежнем scope=mine (только чаты вне проекта): её список не меняется.
  // Ref — чтобы обработчики с пустыми зависимостями (cc-open-chat) видели актуальную
  // область, а перечитывание по смене раскладки запускал эффект ниже.
  const listScope: ChatsListScope = isMobile ? 'all' : 'mine';
  const listScopeRef = useRef<ChatsListScope>(listScope);
  listScopeRef.current = listScope;

  // Глобальные скиллы для кнопки «/» в композере. Чаты здесь вне проекта,
  // поэтому берём глобальные скиллы (~/.claude/skills), без агентов (они per-project).
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  useEffect(() => {
    api.skills.listGlobal().then(setSkills).catch(() => {});
  }, []);

  // Стор персон — чтобы ChatList показал аватар/имя персоны у её чатов
  useEffect(() => { void ensurePersonasLoaded(); }, []);
  // Карточка-приглашение знакомства (В2, screens-onboarding.md «Первый вход · Чаты»):
  // у новичка корень «Чатов» на мобиле — до раздела «Персоны» не дойти, приглашение
  // стоит над списком. Гейт — производная одного состояния (me.needsOnboarding),
  // никакого localStorage: «Позже»/завершение гасят карточку перечитыванием /me.
  const me = useMe();
  const personas = usePersonas();
  const defaultPersona = me.defaultPersonaId
    ? personas.find(p => p.id === me.defaultPersonaId)
    : undefined;
  const showIntroInvite = me.loaded && me.needsOnboarding && !!defaultPersona;
  // Стор задач — для резолва контекста «в рамках какой задачи» (ChatOriginBadge/артефакты)
  useEffect(() => { void ensureTasksLoaded(); }, []);

  // Вложения относятся к конкретному чату — сбрасываем при смене активного
  // eslint-disable-next-line react-hooks/set-state-in-effect -- очистка вложений при смене активного чата
  useEffect(() => { setAttachedFiles([]); }, [activeId]);

  // Видимость и ширина панели чатов целиком на LeftPanelStack (стор
  // chatPanels: рельса RAIL_W + панель с ресайзом). Прежние
  // sidebarMode/useSidebarDrag удалены — они больше ничем не управляли.

  // Артефакты сессии живут в правой рельсе (RightPanelStack в режиме sessionOnly):
  // открытие панелей и их ширина хранятся в собственном инстансе стора (cc_chat_panels_*),
  // поэтому отдельного состояния здесь больше нет.

  // Активный workflow текущего чата — для плашки «WF» на карточке в списке
  const [workflowRunningFor, setWorkflowRunningFor] = useState<string | null>(null);
  const handleWorkflowRunning = useCallback((active: boolean, sessionId: string) => {
    setWorkflowRunningFor(prev => (active ? sessionId : prev === sessionId ? null : prev));
  }, []);

  // Множество id чатов, загруженных на этом экране — для плашки «Ветка от …»:
  // если оригинал не в нём, плашка в ChatItemView деградирует в обычный текст.
  // Список и так сидит в chats для рендера ChatList; Set считаем из него
  const availableChatIds = useMemo(() => new Set(chats.map(c => c.id)), [chats]);

  // Замер L1 (базовый снимок волны 2, разрез §6.4): первичная загрузка помечена
  // performance.mark/measure — поведение не меняется. Поллинг и refetch не мерятся:
  // замеряется только первое открытие.
  const refresh = (initial = false) => {
    if (initial) performance.mark('cpw2:sessions-request-start');
    return api.chats.list(listScopeRef.current, h => setTruncated(h.get('X-Chats-Truncated') === 'true')).then((list) => {
      if (initial) {
        performance.mark('cpw2:sessions-fresh-applied');
        performance.measure('cpw2:sessions-fresh', 'cpw2:sessions-request-start', 'cpw2:sessions-fresh-applied');
      }
      setChats(list);
      setListStatus('ready');
    }).catch(() => {
      // Ошибка — только пока списка на экране нет: показанный список поллинг
      // не роняет в плитку ошибки (данные у человека уже есть)
      setListStatus(prev => (prev === 'ready' ? prev : 'error'));
    });
  };

  // «Повторить» из плитки ошибки мобильной ветки: перечитываем список
  const retryList = () => {
    setListStatus('loading');
    refresh(true);
  };

  // Первичная загрузка + поллинг + realtime-обновление статусов через user-группу
  useEffect(() => {
    refresh(true);
    // Пауза на скрытой вкладке + догон: час фоновых агентов не должен жечь сеть опросом
    const stop = startVisiblePoll(refresh, 5000);
    if (auth.id) joinUser(auth.id).catch(() => {});
    // Пачка status_changed/task_changed — один fetch, а не по одному на событие
    const [refreshThrottled, disposeThrottle] = throttleRefetch(refresh, 1000);
    const off = onMessage(msg => {
      if (msg.type === 'status_changed') refreshThrottled();
      // Смена статуса задачи меняет признак «Готово» её чата (taskDone в HomeSessionDto).
      // Перечитываем список — иначе фильтр «Готово» обновится только на следующем тике поллинга.
      if (msg.type === 'task_changed') refreshThrottled();
      // Чат удалён на сервере (в т.ч. авто-удаление временного) — убираем из списка,
      // открытый чат закрываем. Side-эффекты в апдейтере идемпотентны.
      if (msg.type === 'chat_deleted') {
        forgetChatContextOnDeleted(msg);
        setChats(prev => prev.filter(c => c.id !== msg.sessionId));
        setActiveId(prev => {
          if (prev !== msg.sessionId) return prev;
          localStorage.removeItem(OPEN_CHAT_KEY);
          if (getNav()?.chatId) navReplace({ screen: 'chats' });
          return null;
        });
      }
      // Авто-заголовок уточнён локальной моделью — обновляем имя в списке на лету
      if (msg.type === 'chat_renamed') {
        // Событие несёт и тему: она меняется тем же ходом, что уточняет заголовок
        setChats(prev => prev.map(c => c.id === msg.sessionId
          ? { ...c, name: msg.name, topic: msg.topic ?? c.topic }
          : c));
      }
      // Чат убран/возвращён из архива на другом клиенте/устройстве: сервер шлёт
      // chat_archived, мы рефетчим конкретный чат и кладём обновление в список —
      // иначе archived-флаг залежался бы до следующего тика поллинга (5с).
      // Локальная мутация из ChatCard.handleArchive идёт через handleArchive и
      // СИЛЬНЕЕ этого refetch (обновляет state синхронно, до прихода события).
      // Паттерн взят из wallStore.ts:147 — единая форма внешней синхронизации.
      // Возврат из архива (msg.archived === false) тем же каналом: archived-флаг
      // мог уже стать true, и без рефетча карточка пряталась бы от фильтра,
      // пока человек ждёт поллинга
      if (msg.type === 'chat_archived' && msg.sessionId) {
        api.chats.get(msg.sessionId)
          .then(updated => setChats(prev => prev.map(c => c.id === updated.id ? { ...c, ...updated } : c)))
          .catch(() => { /* чат ушёл из набора или офлайн — ignore */ });
      }
    });
    // Реалтай списка после восстановления связи: при разрыве сервер забывает группу
    // user_{id} — подписку надо обновить (тот же паттерн, что NotificationToasts:93),
    // и один раз перечитать список: status_changed/task_changed, прошедшие за время дыры,
    // до нас не дошли, а без перечитки статусы чинились бы только поллингом (5 с).
    // Отписка в cleanup обязательна: подписка живёт ровно столько, сколько экран.
    const offReconnected = onReconnected(() => {
      if (auth.id) joinUser(auth.id).catch(() => {});
      refresh();
    });
    return () => {
      stop();
      off();
      offReconnected();
      disposeThrottle();
      // Группу user_{id} НЕ покидаем: она сессионная и общая (её держат
      // NotificationToasts и стор задач). Ранний LeaveUser выкидывал всё
      // соединение из группы → task_changed переставал доходить в проектном чате.
    };
    // isMobile в зависимостях — область списка (mine/all): смена раскладки
    // перечитывает свой набор, а не дожидается следующего тика поллинга
  }, [auth.id, isMobile]);

  // Чат, открытый из памяти (OPEN_CHAT_KEY: вход в раздел пилюлей, диплинком), — в снимок
  // текущей записи. Без chatId запись обещает список: «назад» на неё закрывал бы чат,
  // а шторка чатов, открытая из него, теряла выбранный переход вместе с шапкой
  useEffect(() => {
    const nav = getNav();
    if (activeId && nav?.screen === 'chats' && !nav.chatId) navReplace({ ...nav, chatId: activeId });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- только на монтировании: дальше снимок пишут сами переходы (selectChat, cc-open-chat, popstate)
  }, []);

  // Back/forward браузера внутри вкладки «Чаты» — синхронизируем активный чат из истории
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen === 'chats') {
        setActiveId(s.chatId ?? null);
        if (s.chatId) localStorage.setItem(OPEN_CHAT_KEY, s.chatId);
        else localStorage.removeItem(OPEN_CHAT_KEY);
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Ф3д: та же синхронизация по nav-событию (NAV_CHANGE_EVENT): switchHubTab при
  // возврате на таб и повторном тапе восстанавливает экран через nav-снимок
  // (вершина стека таба, см. tabStackNav.ts) — ChatsPage догоняет снимок, когда
  // перемонтирования нет (тот же раздел остаётся на экране).
  useEffect(() => {
    const sync = () => {
      const s = getNav();
      if (s?.screen !== 'chats') return;
      setActiveId(s.chatId ?? null);
      if (s.chatId) localStorage.setItem(OPEN_CHAT_KEY, s.chatId);
      else localStorage.removeItem(OPEN_CHAT_KEY);
    };
    window.addEventListener(NAV_CHANGE_EVENT, sync);
    return () => window.removeEventListener(NAV_CHANGE_EVENT, sync);
  }, []);

  // E2 (№7, единственный владелец): проектный чат из хаба НЕ открывается в хосте —
  // он направляется штатным диплинком владельца (App: подтверждение проекта списком,
  // запись pending, openProject с chatId). Область берётся из СЕССИИ (projectId),
  // не из вида списка: строки всех трёх видов (список/по проектам/по фичам) и
  // карман зовут selectChat — одна развилка; быстрый «ключевой чат» вида фич
  // идёт через lib/openChat.openChatById — тот же адрес владельца. Гонку
  // двойного тапа и одновременного прихода адреса гасит App (пары «проект/чат» —
  // один переход); здесь повторный тап по тому же чату отсекается hubRace-
  // проверкой выше. false — чат личный, ветка не сработала
  const openProjectChatInWorkspace = (chat: Session): boolean => {
    if (chat.projectId == null) return false;
    window.dispatchEvent(new CustomEvent('cc-open-url', {
      detail: { url: `#/project/${encodeURIComponent(chat.projectId)}/chat/${encodeURIComponent(chat.id)}` },
    }));
    return true;
  };

  // Форк «Сменить персону» из открытого чата: App переключает сюда, а мы открываем
  // новый чат по id (список перечитываем, чтобы плашка нового чата появилась сразу).
  useEffect(() => {
    const open = (e: Event) => {
      const chatId = (e as CustomEvent<{ chatId?: string }>).detail?.chatId;
      if (!chatId) return;
      // hubRace: повторный канал по тому же чату — no-op: один переход по ключу
      // чата, история не растёт (двойной диспатч уведомления и тапа)
      if (activeIdRef.current === chatId) return;
      // E2 (№15, внешний cc-open-chat): проектный чат в хосте не открывается —
      // область берётся из сессии в загруженном списке и направляется владельцу
      const known = chatsRef.current.find(c => c.id === chatId);
      if (known && openProjectChatInWorkspace(known)) return;
      // K5: смена чата по внешнему каналу — тот же билет ухода, что у selectChat
      issuePersonalReturn();
      setActiveId(chatId);
      localStorage.setItem(OPEN_CHAT_KEY, chatId);
      navPush({ screen: 'chats', chatId });
      refresh();
    };
    window.addEventListener('cc-open-chat', open);
    return () => window.removeEventListener('cc-open-chat', open);
  }, []);

  // «Править»/«Попросить агента исправить» из карточки черновика в ленте: готовая реплика
  // → поле ввода ТОГО чата, в чьей ленте нарисована карточка (cc-compose-prefill), не
  // отправляется сама. Событие несёт chatId карточки; принимаем, только если chatId = id
  // активного чата. Проект не сравниваем: черновик может быть из проекта, а чат — вне
  // проекта (сравнение проектов роняло реплику в чате вне проекта). Ref — чтобы handler
  // видел свежий activeId без перерегистрации слушателя на каждом обновлении списка.
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;
  useEffect(() => {
    const onDraftReply = (e: Event) => {
      const { chatId, reply } = (e as CustomEvent<{ chatId?: unknown; reply?: string }>).detail ?? {};
      if (!acceptDraftReplyByChat(chatId, activeIdRef.current, reply)) return;
      sessionStorage.setItem('cc_pending_chat_prompt', reply!);
      window.dispatchEvent(new Event('cc-compose-prefill'));
    };
    window.addEventListener('cc-draft-reply', onDraftReply);
    return () => window.removeEventListener('cc-draft-reply', onDraftReply);
  }, []);

  // ===== M2-E1 (K5): билет возврата личного чата при уходе =====
  // Зеркало списка для колбэка ухода: issuePersonalReturn вызывается из
  // обработчиков с фиксированными deps и читает актуальные chats через ref.
  const chatsRef = useRef<Session[]>(chats);
  chatsRef.current = chats;
  // Уход из личного чата (назад к списку или переключение на другой чат) выдаёт
  // ОДИН билет: источник hub, область personal (берётся из сессии: у чата с
  // проектом личной области нет — она принадлежит проектной вертикали, E2),
  // фильтр списка, якорь и смещение ленты. Текст в билете не хранится — черновик
  // живёт только в drafts.ts. Погашение и восстановление позиции — потребитель
  // (hooks/useChatScroll, K5/S1): билет гасится однократно, позднее применение
  // отсекается поколением.
  const mobileChatBoxRef = useRef<HTMLDivElement | null>(null);
  // Блокер 1 (вердикт 5da70ed9): билет возврата выдаётся ТОЛЬКО на мобильном
  // экране. Замер ленты опирается на mobileChatBoxRef, который прикреплён лишь
  // в мобильной ветке: на десктопе замер пуст, и потребитель (useChatScroll
  // applyReturn с fire=true при монтировании) ставил бы ленту в НОЛЬ и гасил
  // билет — возврат «назад» (popstate, билет не перезаписывается) после ухода
  // в другой чат открывал бы чат в НАЧАЛЕ ленты. Десктопные зоны не двигаются.
  // Зеркало нужно, потому что слушатель cc-open-chat зарегистрирован с пустыми
  // deps и держит closure первого рендера.
  const isMobileHostRef = useRef(isMobile);
  isMobileHostRef.current = isMobile;
  // Замер ленты по образцу ChatPanel.issueReturnRef: якорь — верхний видимый
  // [data-feed-index], смещение — scrollTop ленты. Сбой измерения не роняет уход:
  // билет без якоря — при возвращении чат просто откроется в конце ленты.
  // Обход через querySelectorAll('div')+фильтр, а не '[data-feed-index]': у
  // фейкового DOM тестов attribute-селектор в querySelectorAll не поддерживается,
  // а записи ленты — всегда div'ы (ChatPanel размечает их с data-feed-index).
  const measurePersonalFeed = (): { anchor?: string; offset?: number } => {
    const box = mobileChatBoxRef.current;
    if (!box) return {};
    try {
      const scroller = box.querySelector('[data-selection-scope="chat"]');
      if (!scroller) return {};
      let anchor: string | undefined;
      const rootTop = scroller.getBoundingClientRect().top;
      const nodes = Array.from(scroller.querySelectorAll('div'))
        .filter(n => n.getAttribute('data-feed-index') != null);
      for (const n of nodes) {
        if (n.getBoundingClientRect().top >= rootTop - 1) {
          anchor = n.getAttribute('data-feed-index') ?? undefined;
          break;
        }
      }
      return { anchor, offset: (scroller as HTMLElement).scrollTop };
    } catch { return {}; }
  };
  const issuePersonalReturn = () => {
    // Гейт мобильности (Блокер 1, вердикт 5da70ed9): на десктопе замер пуст
    // (mobileChatBoxRef не прикреплён), и билет без якоря и смещения уводил бы
    // ленту чата в ноль при возврате. Десктопу билет не нужен вовсе.
    if (!isMobileHostRef.current) return;
    const chat = chatsRef.current.find(c => c.id === activeIdRef.current);
    // Только личная область: неразрешённый проект личным чатом не считается —
    // билет чата с проектом принадлежит проектной области (source project, E2)
    if (!chat || chat.projectId != null) return;
    const { anchor, offset } = measurePersonalFeed();
    // Фильтр источника — поиск глобального списка (персистентная копия, тот же
    // scope 'global', что читает ChatList): «возврат без сброса поиска»
    issueReturnTicket({
      sessionId: chat.id,
      scope: 'personal',
      source: 'hub',
      listFilter: loadChatFilters('global').search || undefined,
      anchorMessageId: anchor,
      scrollOffset: offset,
    });
  };

  const selectChat = (chat: Session) => {
    // hubRace: двойной тап по тому же чату — no-op: один переход по ключу чата,
    // второй билет не выдаётся и история не растёт
    if (activeIdRef.current === chat.id) return;
    // K5: уход из текущего личного чата — билет возврата (замер по СТАРОМУ чату,
    // до переключения activeId)
    issuePersonalReturn();
    // E2 (№7): проектный чат из любого вида списка и кармана — не открывается
    // в хосте, направляется единственному владельцу (область из сессии)
    if (openProjectChatInWorkspace(chat)) return;
    // Эфир трогать не надо: развёрнутый кадр занимает центр вместо ленты, но
    // выбор чата его не гасит — кадр сворачивают сами, кнопкой или крестиком,
    // а насильный возврат прервал бы просмотр на полуслове.
    setActiveId(chat.id);
    localStorage.setItem(OPEN_CHAT_KEY, chat.id);
    navPush({ screen: 'chats', chatId: chat.id });
    // Отмечаем чат как прочитанный — бейдж непрочитанных пересчитается
    markChatRead(chat.id);
  };

  // Возврат из открытого чата к списку (мобилка). Детерминированно, не полагаясь на history.back():
  // снимаем активный чат и откатываем запись истории с chatId к списку.
  // Исключение (Х7, screens-hub.md persona): чат, открытый «Написать» в профиле
  // персоны, — «назад» ведёт в профиль: адрес-источник уходит в App диплинком
  // (тот же канал cc-open-url, что у уведомлений), App смонтирует «Персоны».
  const backToList = () => {
    // K5: уход личного чата к списку — билет возврата (один на уход; повторный
    // тап «назад» при уже снятом activeId билета не выдаёт)
    issuePersonalReturn();
    const originUrl = takeChatBackOrigin(activeId ?? '');
    setActiveId(null);
    localStorage.removeItem(OPEN_CHAT_KEY);
    if (getNav()?.chatId) navReplace({ screen: 'chats' });
    if (originUrl) window.dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: originUrl } }));
  };

  const newChat = async () => {
    if (creating) return;
    setCreating(true);
    // Область черновика выбора движка (H5F): владелец / чаты вне проекта. Двойной клик —
    // один запрос (singleFlightCreate); поздний ответ другой области фокус не перетягивает
    const scopeKey = harnessScopeKey(null);
    try {
      // Чат создаётся от лица личной дефолт-персоны; движок (H5F) — выбранный черновик,
      // отдельная ось от модели, только при включённом флаге (иначе ключа в opts нет —
      // форма вызова прежняя, образец W4-FB1)
      const harnessKey = pickHarnessRequestKey(null);
      const chat = await singleFlightCreate(scopeKey, () =>
        createChatWithContextPersona(null, harnessKey ? { harnessKey } : {}));
      if (!isHarnessScopeCurrent(scopeKey)) return;
      setChats(prev => [chat, ...prev]);
      selectChat(chat);
    } catch (e) {
      // Сбой (в т.ч. отказ сервера в пилотном ключе) — текст на тост, выбор не теряется:
      // черновик не трогаем, недоступный выбор эталонным молча не заменяем
      showToast('Чат', e instanceof Error ? e.message : 'Не удалось создать чат');
    } finally {
      setCreating(false);
    }
  };

  const activeChat = chats.find(c => c.id === activeId) ?? null;

  // Открытый чат заархивировали ИЗВНЕ этого экрана (другое окно/устройство) — события
  // архивации бэкенд не шлёт, поллинг привозит archivedAt в fresh-списке. Ловим только
  // ПЕРЕХОД «не архивен → архивен» у ТОГО ЖЕ чата: чат, открытый из архивного вида,
  // архивен ещё до выбора, и выкидывать его из центра нельзя
  const activeChatArchived = !!activeChat && isArchivedChat(activeChat);
  const prevActiveRef = useRef({ id: activeChat?.id ?? null, archived: false });
  useEffect(() => {
    const prev = prevActiveRef.current;
    const cur = { id: activeChat?.id ?? null, archived: activeChatArchived };
    prevActiveRef.current = cur;
    if (!cur.id || !cur.archived) return;
    if (prev.id !== cur.id || prev.archived) return; // выбор архивного — не переход
    // Сосед — только видимый под фильтрами списка: скрытый фильтром чат в списке
    // нет, центр открыл бы ещё одного призрака поверх только что архивированного.
    // Фильтры живут в ChatList (scope 'global') — читаем ту же персистентную копию
    const neighbor = chatNeighborForArchive(chats, cur.id, matchChatFilter(loadChatFilters('global')));
    if (neighbor) {
      setActiveId(neighbor.id);
      localStorage.setItem(OPEN_CHAT_KEY, neighbor.id);
      markChatRead(neighbor.id);
      navReplace({ screen: 'chats', chatId: neighbor.id });
    } else {
      backToList();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChat?.id, activeChatArchived]);

  // Бейдж непрочитанных на иконке рельсы — реактивен к markChatRead. Считаем по
  // СЫРОМУ массиву (без filter()) — matchChatFilter в ChatList прячет архивные,
  // и без ручного отсечения бейдж рельсы показывал бы «1» от скрытого архивного
  // чата, пока пользователь не откроет раздел «Архив». Фильтр архивных — узкий
  // type guard isArchivedChat из chatFilters (готовый bool с сервера).
  const unreadCount = useUnreadChatCount(chats.filter(c => !isArchivedChat(c)));
  // Сторожа чатов: пересечение множества ждущих чатов со списком раздела — /chats
  // отдаёт только чаты вне проекта, фильтровать нечего. Архивные не считаем: в списке
  // их не видно, и точка от скрытого чата вела бы в пустоту. Числовой кружок занят
  // непрочитанными — сторожа живут точкой и hint
  const watchdogs = useWatchdogPresence();
  const watchdogCount =
    [...watchdogs.sessions].filter(id => chats.some(c => c.id === id && !isArchivedChat(c))).length;
  const chatsHint: { text: string }[] = [
    ...(unreadCount > 0 ? [{ text: `${unreadCount} ${plural(unreadCount, 'непрочитанное', 'непрочитанных', 'непрочитанных')}` }] : []),
    ...(watchdogCount > 0 ? [{ text: `${watchdogCount} ${plural(watchdogCount, 'сторож ждёт', 'сторожа ждут', 'сторожей ждут')}` }] : []),
  ];
  // Идёт ли эфир: по нему рельса ставит точку на кнопке «Видео»
  const videoPlaying = useVideoPlaying();
  // Кадр в центре стоит рядом с лентой или занимает её место целиком
  const videoSplit = useVideoCenterSplit();
  const split = useCenterSplit();

  // Панели активного чата (План/Агенты/Персона). Проекта здесь нет — артефакты
  // берутся по одной сессии.
  const sessionPanels = useSessionPanels(activeChat);
  // Кто занимает центральный остров, кроме ленты: кадр или каталог каналов
  const videoCenter = useVideoCenter();
  // Кадр рядом с лентой: только сам КАДР (каталог всегда во всю ширину — там выбирают
  // по обложкам) и только на широком экране. На планшете центр отдан одному режиму
  // целиком: две половины по 200px не дадут ни читаемой ленты, ни смотрибельного кадра
  const videoSplitCenter = videoCenter === 'player' && videoSplit && !isTablet;

  // Эксклюзив боковых сторон на планшете: гейт флагом exclusive в сторе chatPanels —
  // зеркально DesktopWorkspace. При входе в планшет активной становится левая
  // («Чаты»), её stash разворачивается, правая compact чистится эффектом в PanelZone.
  // При выходе/unmount флаг снимается — на мобильной ветке compact передаётся
  // безусловно, и isTablet там всегда false, так что эксклюзив десктопной веткой
  // не поднимается впустую.
  const { setExclusive, markActive, closeCompactStack, reveal, close: closePanelKey } = chatPanels.use();
  // Панели подсистем в правой зоне личного чата (слот workspace-panel-def): проекта
  // здесь нет, поэтому projectId = null — проектные вклады («Персонажи») отказываются
  // сами. «Локальные модели» — сервер, а не проект: ключ живёт в chatRight, но в
  // личном чате панель показываем только админу (chatPanelDefAllowed) — у не-админа
  // нового значка в своей рельсе нет. Без вкладов контента нет, и рельса кнопок
  // не показывает
  const panelDefs = useSlot<WorkspacePanelDefCtx, WorkspacePanelDefApi>(SLOT_WORKSPACE_PANEL_DEF);
  const chatRight = CHAT_RIGHT_KEYS;
  // Точка состояния на значке «Локальных моделей» (Ф6): тот же геттер фичи, что в
  // воркспейсе (состояние — из лёгкого опроса useLocalModelWatcher, вызван в начале
  // компонента; его подписка перерисовывает страницу при смене состояния)
  const localModelBadge = panelDefs.find(d => d.name === 'localModel')?.action?.indicator?.() ?? null;
  // Канал выбрали в КАТАЛОГЕ — эфир идёт в боковой панели, а та могла быть закрыта
  // или лежать в ящике рельсы. Раскладка — епархия страницы, поэтому являет панель
  // она, а стор только просит об этом событием.
  useEffect(() => {
    const show = () => reveal('video');
    window.addEventListener(VIDEO_PANEL_EVENT, show);
    return () => window.removeEventListener(VIDEO_PANEL_EVENT, show);
  }, [reveal]);
  // ===== M2-E1 (K1/K3/K4/K6): шторка панелей ЛИЧНОЙ области на мобиле =====
  // Состав набора — единственный резолвер (resolveMobilePanels, scope personal):
  // CHAT_RIGHT_KEYS ∩ chatPanelDefAllowed ∩ доступность вкладов слота ∩ наличие
  // тела. Проектных ключей у личной области нет по построению; «Локальные модели»
  // — только админу. Неразрешённый проект личным чатом не считается: шторка
  // доступна чату без projectId (маршрут проектного чата из хаба — E2).
  // Состояние панели/высоты — panelSheetState под личным ключом: проектная
  // запись шторки не перетирается и не подсматривается.
  const isAdminChat = auth.role === 'admin';
  const personalPanelDeps = useMemo<MobilePanelDeps>(() => ({
    isSubsystemEnabled: k => isSubsystemEnabled(k),
    // Вклад слота (workspace-panel-def): вклад есть и isAvailable истинна
    // (образец WorkspacePage:927 — у личного projectId null, это сервер)
    defAvailable: (key: string) => {
      const d = panelDefs.find(x => x.name === key);
      return d?.action?.isAvailable?.(null) ?? true;
    },
  }), [panelDefs]);
  const personalEntries = useMemo(() => resolveMobilePanels(
    { kind: 'personal', session: activeChat, isAdmin: isAdminChat },
    personalPanelDeps,
  ), [activeChat, isAdminChat, personalPanelDeps]);
  // Сессионные тела W1C (План/Агенты/Персона): артефакты личного чата —
  // подписка ХОСТА (у тела второй подписки нет, контракт mobileBodies/session).
  // Личный чат: projectId не передаётся — лента едет через api.chats
  const personalArtifacts = useSessionArtifacts(activeChat?.id ?? null, undefined, '', null);
  // Зеркала набора и чата для колбэков: ensurePersonalPanel зовётся из слушателя
  // события с фиксированными deps, актуальные значения читает через ref
  // (образец WorkspacePage sheetEntriesRef/mobileRevealRef)
  const personalEntriesRef = useRef(personalEntries);
  personalEntriesRef.current = personalEntries;
  const activeChatRef = useRef(activeChat);
  activeChatRef.current = activeChat;

  const [personalSheetOpen, setPersonalSheetOpen] = useState(false);
  const [personalSheetMode, setPersonalSheetMode] = useState<'panel' | 'all'>('panel');
  const [personalSheetPanel, setPersonalSheetPanel] = useState(() => getPersonalPanelSheet().panel);
  // «Локальные модели» из каталога шторки — модалка (K2: presentation modal),
  // та же, что в воркспейсе («Ферма»), а не тело шторки
  const [localModelSheetOpen, setLocalModelSheetOpen] = useState(false);
  const localModelDef = panelDefs.find(x => x.name === 'localModel');
  // Шторка привязана к чату: смена/удаление чата закрывает её — панель принадлежит
  // прежнему чату (K4: сессионная панель в другом чате не восстанавливается)
  useEffect(() => {
    setPersonalSheetOpen(false);
    setLocalModelSheetOpen(false);
  }, [activeId]);

  // K6: пока мобильный личный хост смонтирован, показ ведёт его шторка —
  // ContextSheet своих слушателей REVEAL не обрабатывает (иначе два слушателя
  // дают двойное открытие; разрез §2 K6). Десктопные зоны флагом не закрыты.
  // E2 (регресс ревью E1): флаг поднимается ТОЛЬКО пока активный чат личный —
  // у чата с projectId в хабе нет личного host- шторки (ensurePersonalPanel
  // проект отвергает), и флаг закрывал бы слушатель ContextSheet, оставляя
  // REVEAL без хозяина. Смена чата (личный ↔ проектный) снимает и поднимает
  // флаг тем же эффектом — очистка по зависимостям.
  const k6PersonalHost = isMobile && activeChat?.projectId == null;
  useEffect(() => {
    if (!k6PersonalHost) return;
    setMobileSheetHost(true);
    return () => setMobileSheetHost(false);
  }, [k6PersonalHost]);

  // E2 (№15, холодная загрузка и восстановление): cc_open_chat / #/chats/{id} /
  // popstate на снимке могут помнить ПРОЕКТНЫЙ чат — хост его не держит. Пока
  // список не загружен (activeChat null), проверять нечего; после — чат
  // направляется владельцу тем же каналом, что тап по списку. Эффект стоит
  // ПОСЛЕ эффекта K6: в том же коммите флаг хоста уже опущен для проектного
  // чата — передача не застаёт хост с поднятым флагом. Запись хоста
  // сворачивается в список (navReplace без chatId): адрес, обещавший чат, не
  // остаётся под проектной записью — «назад» возвращает в безопасный список,
  // а не в чат, который хост не открывает (иначе возврат зацикливался бы
  // с повторным направлением)
  useEffect(() => {
    const chat = chats.find(c => c.id === activeId);
    if (!chat || chat.projectId == null) return;
    setActiveId(null);
    localStorage.removeItem(OPEN_CHAT_KEY);
    if (getNav()?.chatId) navReplace({ screen: 'chats' });
    openProjectChatInWorkspace(chat);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openProjectChatInWorkspace чистая:
    // триггеры — загрузка списка и смена активного чата
  }, [chats, activeId]);

  // Кнопка «Панели» (onOpenPanels): шторка с сохранённой панелью. K4: сохранённый
  // ключ открывается, только если он в РАЗРЕШЁННОМ наборе; сессионная панель —
  // только в том же чате; недействительный ключ откатывается на первый разрешённый.
  // Пустой набор — слой не открывается. Пустой чат (0 сообщений) — как и чат
  // после ответа: гейта по messageCount у мобильной шторки нет (десктопная
  // правая зона скрыта для пустого чата — это её правило, не общее).
  const openPersonalPanelSheet = () => {
    const chat = activeChatRef.current;
    if (!chat || chat.projectId != null) return;
    const entries = personalEntriesRef.current;
    if (entries.length === 0) return;
    const saved = getPersonalPanelSheet();
    const panel = resolveSheetPanel(saved.panel, saved.sessionId, entries, chat.id);
    const sessionId = SESSION_PANEL_KEYS.includes(panel) ? chat.id : null;
    if (panel !== saved.panel || sessionId !== saved.sessionId) setPersonalPanelSheet({ panel, sessionId });
    setPersonalSheetMode('panel');
    setPersonalSheetPanel(panel);
    setPersonalSheetOpen(true);
  };
  const closePersonalPanelSheet = () => setPersonalSheetOpen(false);

  // Внешний показ панели (REVEAL_PANEL_EVENT, путь 9/10 разреза) на мобиле ведёт
  // шторка — ЕДИНСТВЕННАЯ точка входа. Инварианты (hubGate): ключа нет в
  // разрешённом наборе — 0 открытий и 0 запросов тел; запрос с сессией другого
  // чата отбрасывается; неразрешённый проект личным чатом не считается.
  const ensurePersonalPanel = (key: string, reqSessionId: string | null) => {
    const chat = activeChatRef.current;
    if (!chat || chat.projectId != null) return;
    if (reqSessionId && reqSessionId !== chat.id) return;
    const entry = personalEntriesRef.current.find(e => e.key === key);
    // Инвариант «только разрешённое»: ключа нет в наборе — ничего не делаем
    if (!entry) return;
    if (entry?.presentation === 'modal') {
      if (key === 'localModel') setLocalModelSheetOpen(true);
      return;
    }
    setPersonalSheetMode('panel');
    setPersonalSheetPanel(key);
    setPersonalPanelSheet({ panel: key, sessionId: SESSION_PANEL_KEYS.includes(key) ? chat.id : null });
    setPersonalSheetOpen(true);
  };
  const ensurePersonalPanelRef = useRef(ensurePersonalPanel);
  ensurePersonalPanelRef.current = ensurePersonalPanel;

  // Тела мобильных панелей личной области (швы W1C/W1L подключены):
  //  • «Мои файлы» — тело адаптера personalFilesBody (папка «Личного», isMobile);
  //  • «Контекст» — ContextPanelHost в мобильной раскладке (оболочка вклада нет);
  //  • «План»/«Агенты»/«Персона» (W1C) — тот же вход sessionPanelBody, что у
  //    реестра K2, но область ЛИЧНАЯ; допуск sessionGate внутри тела — прямой
  //    переход из сохранённой раскладки его не обходит;
  //  • «Звук из Личного» (W1L) — листовое тело вклада audioEditor (layout='sheet').
  // Свой заголовок тела не рисуют — его даёт общая шапка шторки.
  const renderPersonalSheetBody = (key: string): ReactNode => {
    const chat = activeChatRef.current;
    if (!chat) return null;
    if (key === 'files') return personalFilesBody(chat.id);
    if (key === 'chatContext') return <ContextPanelHost session={chat} project={null} isMobile embedded layout="column" />;
    if (key === 'plan' || key === 'agents' || key === 'context') {
      return sessionPanelBody(key, {
        area: { kind: 'personal' },
        session: chat,
        artifacts: personalArtifacts,
        // Собеседники личного чата — глобальные персоны (контракт W1C)
        personas: personas.filter(isGlobalPersona),
        // Выбор собеседника применяет хозяин тем же обновлением, что и ChatPanel
        onSessionUpdated: handleChatEdited,
        // Разделитель смены и заморозка автора прежних live-реплик (M2-W3д,
        // пункт 3): тот же вызов, что у ChatPanel.handleCompanionChange
        onCompanionSwitch: (label, prevPersonaId) => {
          noteCompanionSwitchIn(chat.id, label, prevPersonaId);
        },
        requestReturn: closePersonalPanelSheet,
        // Тап без перехода (onGoToTurn хост не даёт) — шторка закрывается
        closeSheet: closePersonalPanelSheet,
      });
    }
    if (key === 'personal-sound') {
      return personalSoundBody({
        projectId: null, sessionId: chat.id, isMobile: true,
        onClose: closePersonalPanelSheet,
      });
    }
    return null;
  };

  // Показ панели правой зоны по просьбе подсистемы (revealWorkspacePanel): чужие
  // ключи — проектные панели вроде «Персонажей» — здесь пропускаются. Вкладку
  // detail.tab панель разбирает сама.
  // Правая зона пустого чата скрыта (см. right ниже), но запрошенная панель генерации
  // обязана появиться и в нём («＋» → Звук/Картинка в новом чате): запрос держит
  // зону на экране до смены чата
  const [genZoneFor, setGenZoneFor] = useState<string | null>(null);
  // K6: зеркало флага хоста для слушателя — присваивается при рендере, читается
  // в момент события. Мобила — показ ведёт личная шторка (один слушатель,
  // десктопные зоны не двигаются), десктоп — правая зона как прежде.
  const mobileHostRef = useRef(false);
  mobileHostRef.current = isMobile;
  useEffect(() => {
    const onReveal = (e: Event) => {
      const d = (e as CustomEvent<Partial<RevealPanelDetail>>).detail;
      const key = d?.key;
      if (!key) return;
      if (mobileHostRef.current) {
        ensurePersonalPanelRef.current(key, d?.sessionId ?? null);
        return;
      }
      const pk = key as PanelKey;
      if (!keyAllowed(pk, chatRight)) return;
      if (isGenPanelKey(pk)) setGenZoneFor(activeId);
      reveal(pk);
    };
    window.addEventListener(REVEAL_PANEL_EVENT, onReveal);
    return () => window.removeEventListener(REVEAL_PANEL_EVENT, onReveal);
  }, [reveal, activeId, chatRight]);

  useEffect(() => {
    setExclusive(isTablet);
    if (isTablet) markActive('left');
    return () => setExclusive(false);
    // setExclusive/markActive стабильны (useCallback в сторе) — в deps не нужны
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTablet]);

  // Планшет: смена активного чата закрывает открытые tablet-дроверы обеих зон —
  // после навигации пользователю нужен чат, а не список поверх него. Триггер —
  // ЛЮБОЙ источник смены id (список, уведомление, диплинк). Зеркально
  // DesktopWorkspace: тот же сигнал closeCompactStack в сторе, обе PanelZone
  // слушают его и чистят свой локальный tabletPanels.
  useEffect(() => {
    if (!isTablet) return;
    closeCompactStack();
    // closeCompactStack стабилен (useCallback в сторе) — в deps не нужен
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTablet, activeId]);

  // Открытый чат всегда прочитан: пока он на экране, приходящие в него сообщения
  // не должны копить бейдж. Следим и за updatedAt, а не только за сменой чата.
  const activeChatId = activeChat?.id;
  const activeChatUpdatedAt = activeChat?.updatedAt;
  useEffect(() => {
    if (activeChatId) markChatRead(activeChatId);
  }, [activeChatId, activeChatUpdatedAt]);

  // ЕДИНСТВЕННАЯ точка реакции на обновление чата: обновляем список и —
  // если только что ушёл в архив АКТИВНЫЙ чат — уводим центр на соседа и
  // показываем тост с «Отменить». Сюда стекаются оба пути архивации:
  //   • ChatCard.handleArchive → handleArchive → archiveApi → handleChatEdited
  //   • ChatHeaderBar.handleArchive → ChatPanel.onSessionUpdated → handleChatEdited
  // Гейт по `!isArchivedChat(prev)`: повторный апдейт уже-архивного чата
  // (realtime `chat_archived` от другой вкладки) реакцию не запускает —
  // уводить центр и тостить второй раз бессмысленно.
  const handleChatEdited = (updated: Session) => {
    setChats(prev => prev.map(c => c.id === updated.id ? { ...c, ...updated } : c));
    if (updated.id !== activeId) return;
    if (!isArchivedChat(updated)) return;
    const prev = chats.find(c => c.id === updated.id);
    if (!prev || isArchivedChat(prev)) return;
    // Центр покидает архивированный чат и встаёт на соседа: «предыдущего» по порядку
    // списка и только ВИДИМОГО под фильтрами (скрытого фильтром чата в списке нет —
    // центр открыл бы призрака). Нет соседа — возврат к списку.
    const neighbor = chatNeighborForArchive(chats, updated.id, matchChatFilter(loadChatFilters('global')));
    if (neighbor) {
      queueMicrotask(() => {
        setActiveId(neighbor.id);
        localStorage.setItem(OPEN_CHAT_KEY, neighbor.id);
        markChatRead(neighbor.id);
        navReplace({ screen: 'chats', chatId: neighbor.id });
      });
    } else {
      queueMicrotask(() => backToList());
    }
    showArchivedToast(updated, handleChatEdited);
  };

  // Чат удалён — убрать из списка; если был активным — вернуться к списку
  const handleChatDeleted = (id: string) => {
    setChats(prev => prev.filter(c => c.id !== id));
    if (activeId === id) {
      // Зеркало списка синхронно: backToList выдаёт билет ухода, а удалённому
      // чату билета не будет — в списке его уже нет
      chatsRef.current = chatsRef.current.filter(c => c.id !== id);
      backToList();
    }
  };

  // Убрать чат в архив или вернуть из архива (пункт меню карточки и кнопка в шапке).
  // Реакция на сам факт архивации активного чата — единая в handleChatEdited:
  // здесь только сетевой запрос и прокидывание обновления туда же, куда оно
  // приходит от ChatHeaderBar (onSessionUpdated). 409 «в чате идёт ход» ловим
  // и показываем тостом серверный текст.
  const handleArchive = async (chat: Session, archived: boolean) => {
    try {
      const updated = await archiveApi.setArchived(chat.id, archived);
      handleChatEdited(updated);
    } catch (e) {
      showToast('Архив чата', e instanceof Error ? e.message : 'Не удалось изменить архив');
    }
  };

  // Сайдбар: ChatList в режиме bare — без своей PanelShell (LeftPanelStack
  // оборачивает в свой PanelShell). Иначе двойной заголовок/обёртка.
  // chats.length === 0 → sidebar=null: IslandScaffold тогда не рендерит сайдбар,
  // центральная область занимает всю ширину.
  const sidebar = chats.length > 0 ? (
    <ChatList bare chats={chats} activeId={activeId} onSelect={selectChat} onNew={newChat} creating={creating} onEdited={handleChatEdited} onDeleted={handleChatDeleted} onArchive={handleArchive} workflowRunningFor={workflowRunningFor ?? undefined} />
  ) : null;

  // === Мобильная раскладка: список ИЛИ полноэкранный чат (не две панели) ===
  if (isMobile) {
    return (
      // Дудл-фон и на мобиле: виден под лентой чата и в пустых состояниях
      <PageCanvas>
        {activeChat ? (
          <div ref={mobileChatBoxRef} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
            <ChatPanel
              key={activeChat.id}
              session={activeChat}
              onChatDeleted={handleChatDeleted}
              isMobile
              onBack={backToList}
              skills={skills}
              attachedFiles={attachedFiles}
              onAttachedFilesChange={setAttachedFiles}
              onSessionUpdated={handleChatEdited}
              onWorkflowRunning={handleWorkflowRunning}
              availableChatIds={availableChatIds}
              // M2-E1: «Панели» — вход в шторку ЛИЧНОЙ области (K1/K3). Неразрешённый
              // проект личным чатом не считается: у чата с projectId кнопки нет —
              // проектный маршрут из хаба даёт E2
              onOpenPanels={activeChat.projectId == null ? openPersonalPanelSheet : undefined}
              // Ч1: карман по тапу на название — роль прежней шторки «Недавние»
              // (ChatSwitcherSheet). В хабе проекта нет: имя кармана — «Чаты», дерево
              // — весь список хаба, «Все чаты» уводит на список (вершина стека таба)
              pocket={{
                projectName: 'Чаты',
                projectId: 'chats',
                sessions: chats,
                onSelectChat: selectChat,
                onNewChat: newChat,
                onAllChats: backToList,
              }}
            />
            {/* M2-E1 (K3): шторка панелей личной области — тот же компонент, что у
                проекта, но набор из personal-резолвера (K1), состояние — из личного
                ключа panelSheetState (K4), тела — личные (K2). Один слой на чат. */}
            {personalSheetOpen && activeChat.projectId == null && (
              <MobilePanelSheet
                entries={personalEntries}
                railKeys={mobileRailKeys({ kind: 'personal', session: activeChat, isAdmin: isAdminChat }, personalEntries)}
                mode={personalSheetMode}
                onMode={setPersonalSheetMode}
                panel={personalSheetPanel}
                onPanel={k => {
                  const entry = personalEntries.find(e => e.key === k);
                  // K2: модалка каталога («Локальные модели») ведёт В ту же модалку,
                  // а не в тело шторки — как в воркспейсе
                  if (entry?.presentation === 'modal') {
                    if (k === 'localModel') setLocalModelSheetOpen(true);
                    return;
                  }
                  setPersonalPanelSheet({ panel: k, sessionId: SESSION_PANEL_KEYS.includes(k) ? activeChat.id : null });
                  setPersonalSheetPanel(k);
                }}
                onClose={closePersonalPanelSheet}
                badges={{}}
                defaultHeight={getPersonalPanelSheet().height}
                onHeightChange={h => setPersonalPanelSheet({ height: h })}
                renderBody={renderPersonalSheetBody}
                ariaLabel="Панели"
              />
            )}
            {/* «Локальные модели» — модалка из каталога шторки (только админ:
                chatPanelDefAllowed), тело — вклад слота, projectId null (сервер) */}
            {localModelSheetOpen && activeChat.projectId == null && localModelDef?.render && (
              <Modal title="Ферма" onClose={() => setLocalModelSheetOpen(false)}>
                {localModelDef.render({ projectId: null, sessionId: activeChat.id, isMobile: true, onClose: () => setLocalModelSheetOpen(false) })}
              </Modal>
            )}
          </div>
        ) : (
          <>
            <HubHeader value="chats" onTab={onHubTab} auth={auth} onLogout={onLogout} />
            {/* Р-8: внешних полей у списка нет — строки идут во всю ширину холста
                (свои поля сохраняют шапка, поиск и чипы внутри ChatList) */}
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
              {/* Р-7: приглашение знакомства (В2) переехало в поток мобильного
                  списка (scrollHeader) — раньше оно висело отдельным блоком над
                  списком и навсегда съедало ~230 px низа. «Познакомиться»
                  открывает оверлей #/intro (OPEN_INTRO_EVENT слушает App),
                  «Выбрать другого ассистента» — раздел «Персоны» (пикер не
                  поднимаем: удалённый шаг-пикер не должен вернуться через
                  заднюю дверь). */}
              <ChatList chats={chats} activeId={activeId} onSelect={selectChat} onNew={newChat} creating={creating} onEdited={handleChatEdited} onDeleted={handleChatDeleted} onArchive={handleArchive} isMobile workflowRunningFor={workflowRunningFor ?? undefined} status={listStatus} onRetry={retryList} truncated={truncated}
                scrollHeader={showIntroInvite && defaultPersona ? (
                  <div style={{ marginBottom: SP.md }}>
                    <IntroInviteCard
                      persona={defaultPersona}
                      isMobile={isMobile}
                      going={!!me.onboardingSessionId}
                      onStart={() => window.dispatchEvent(new CustomEvent(OPEN_INTRO_EVENT))}
                      onPickAnother={() => onHubTab('personas')}
                    />
                  </div>
                ) : undefined} />
              {/* Главная «+ Новый чат» 48 над таббаром (Х1, screens-hub.md:113):
                  висит над концом списка; в состояниях загрузки/ошибки скрыта —
                  создавать из пустого экрана смысла нет. Обёртка с position — она же
                  публикуется в слот 'fab' реестра препятствий: мобильная строка тоста
                  меряет её и садится выше кнопки (дефект d5b40e33). */}
              {listStatus === 'ready' && (
                <div ref={fabObstacleRef} style={{ position: 'absolute', right: 16, bottom: 14, zIndex: 2 }}>
                  <Button
                    variant="primary" size="lg" isMobile glow loading={creating}
                    onClick={newChat}
                    leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
                  >
                    Новый чат
                  </Button>
                </div>
              )}
            </div>
          </>
        )}
      </PageCanvas>
    );
  }

  // Центр раздела: лента активного чата или заставка. Функцией, а не готовым узлом,
  // чтобы не считать её, когда центр занят видео.
  const chatCenter = (headerIsland = true) => activeChat ? (
    <ChatPanel
      key={activeChat.id}
      session={activeChat}
      onChatDeleted={handleChatDeleted}
      headerIsland={headerIsland}
      skills={skills}
      attachedFiles={attachedFiles}
      onAttachedFilesChange={setAttachedFiles}
      onSessionUpdated={handleChatEdited}
      onWorkflowRunning={handleWorkflowRunning}
      availableChatIds={availableChatIds}
    />
  ) : (
    <>
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', maxWidth: 400, gap: 10 }}>
          {/* Иконка раздела */}
          <div style={{ width: 56, height: 56, borderRadius: 16, background: C.bgPanel, color: C.accent, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 4 }}>
            <MessageCircle size={ICON_SIZE.xl} strokeWidth={2} />
          </div>
          <div style={{ fontFamily: FONT.serif, fontWeight: 500, fontSize: 22, color: C.textHeading, letterSpacing: '-0.01em' }}>
            О чём поговорим?
          </div>
          <div style={{ fontSize: 13.5, color: C.textSecondary, lineHeight: 1.55, maxWidth: 360 }}>
            Обсуждайте любые темы, ищите нужную информацию, генерируйте тексты и изображения — просто начните разговор.
          </div>
          <Button
            variant="primary" size="md" glow loading={creating}
            onClick={newChat} style={{ marginTop: 10 }}
            leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
          >
            Новый чат
          </Button>
          {/* Выбор движка (H5F): отдельная ось от модели, под кнопкой создания — виден
              ДО создания, применяется к следующему новому чату. Без флага — null */}
          <HarnessPicker />
        </div>
      </div>
    </>
  );

  return (
    <PageCanvas>
      <HubHeader value="chats" onTab={onHubTab} auth={auth} onLogout={onLogout} />

      {/* Тело: левая рельса + центральный остров (+ остров артефактов) на холсте */}
      <div style={{ flex: 1, minHeight: 0 }}>
        <IslandScaffold
          left={
            <PanelZone
              side="left"
              allowedKeys={CHAT_KEYS}
              hideWhenEmpty
              // Планшет: левая рельса сжимается, панель чатов уходит в drawer
              // (mirror DesktopWorkspace:311-317). На широком планшете ≥1000px
              // порог PANEL_INLINE_MAX_SHARE переключит стек обратно в поток.
              compact={isTablet}
              panelStack={chatPanels}
              panels={{
                chats: sidebar,
                video: <VideoPanel />,
              }}
              railBadges={{
                // Непрочитанные — числовой кружок; сторожа — точка и строка hint
                // рядом: тот же знак, что у «эфир идёт»
                chats: {
                  primary: unreadCount || undefined,
                  dot: watchdogCount > 0 ? 'accent' : undefined,
                  hint: chatsHint.length > 0 ? chatsHint : undefined,
                },
                // Точка на кнопке «Видео», пока идёт эфир: панель можно закрыть, а звук
                // остаётся — без метки он шёл бы из ниоткуда и гасить его было бы нечем
                video: videoPlaying ? { dot: 'accent', hint: 'эфир идёт' } : undefined,
              }}
              sessionPanels={sessionPanels}
            />
          }
          centerBare
          // Лента и композер держатся середины окна, даже когда список чатов
          // открыт слева, а сессионная рельса справа — узкая. Ширина — полная
          // потребность ленты (CHAT_COLUMN_W: колонка + полоса + отступ), иначе
          // компенсация съест место, которое ленте ещё нужно. Пока чат не выбран,
          // в центре стоит заставка вдвое уже — её потребность SPLASH_W, и завышать
          // её до ленты нельзя: на узком окне запаса не останется и заставку перекосит
// Рядом с эфиром компенсировать нечего: центр делят два резиновых острова
          centerContentWidth={videoCenter ? undefined : (activeChat ? CHAT_COLUMN_W : SPLASH_W)}
          center={videoSplitCenter ? (
            // Split чат|видео — ДВА острова, ресайз в зазоре между ними: тот же приём
            // и тот же сплиттер, что у файла в проекте. Смотреть, не бросая разговор, —
            // то, ради чего кадр в центр и уводят; вторым нажатием он разворачивается
            // во всю ширину (тумблер в шапке).
            <div ref={split.containerRef} style={{ flex: 1, display: 'flex', overflow: 'hidden', minWidth: 0 }}>
              <Island bg={C.bgMain} style={{ flex: split.flex, minWidth: split.min }}>
                <div style={{ flex: 1, overflow: 'hidden' }}>{chatCenter(false)}</div>
              </Island>
              <IslandSplitter orientation="v" active={split.dragging} onMouseDown={split.handleDrag} />
              <Island bg={C.bgMain} style={{ flex: 1, minWidth: split.min }}><VideoCenter /></Island>
            </div>
          ) : videoCenter ? (
            // Во всю ширину идут каталог (в половине от него остаётся один столбец
            // карточек) и кадр, развёрнутый тумблером
            <Island bg={C.bgMain} style={{ flex: 1, minWidth: 0 }}><VideoCenter /></Island>
          ) : (activeChat ? (
            <ChatPanel
              key={activeChat.id}
              session={activeChat}
              onChatDeleted={handleChatDeleted}
              headerIsland
              skills={skills}
              attachedFiles={attachedFiles}
              onAttachedFilesChange={setAttachedFiles}
              onSessionUpdated={handleChatEdited}
              onWorkflowRunning={handleWorkflowRunning}
              availableChatIds={availableChatIds}
            />
          ) : (
            <>
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', maxWidth: 400, gap: 10 }}>
                  {/* Иконка раздела */}
                  <div style={{ width: 56, height: 56, borderRadius: 16, background: C.bgPanel, color: C.accent, display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 4 }}>
                    <MessageCircle size={ICON_SIZE.xl} strokeWidth={2} />
                  </div>
                  <div style={{ fontFamily: FONT.serif, fontWeight: 500, fontSize: 22, color: C.textHeading, letterSpacing: '-0.01em' }}>
                    О чём поговорим?
                  </div>
                  <div style={{ fontSize: 13.5, color: C.textSecondary, lineHeight: 1.55, maxWidth: 360 }}>
                    Обсуждайте любые темы, ищите нужную информацию, генерируйте тексты и изображения — просто начните разговор.
                  </div>
                  <Button
                    variant="primary" size="md" glow loading={creating}
                    onClick={newChat} style={{ marginTop: 10 }}
                    leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
                  >
                    Новый чат
                  </Button>
                  {/* Выбор движка (H5F) — в пустой заставке центра (эта заставка вызывается
                      из video-split-раскладки, не из мобильной ветки): ось отдельно от
                      модели, без флага контрола нет. Мобильный хаб и сайдбар чатов дают
                      тот же выбор рядом с тулбаром — ChatList (ряд под тулбаром) */}
                  <HarnessPicker />
                </div>
              </div>
            </>
          ))}
          // Сессионная рельса (План/Агенты/Персона) — только когда в чате есть
          // сообщения (есть что показать в артефактах). Для нового пустого чата
          // рельса не нужна — это держит центральную область симметричной:
          // IslandScaffold видит right=undefined и применяет авто-компенсацию.
          // Правой зоне доступны панели сессии, генерации и «Локальных моделей»
          // (это сервер, а не проект): список чатов рисует левая (контент есть лишь у
          // неё), и уехавшая сюда панель «Чаты» пропадала бы с экрана целиком. Набор
          // ключей это запрещает — и заодно чинит раскладку, сохранённую до правила.
          // Вклад подсистемы проходит ещё и через chatPanelDefAllowed: «Локальные
          // модели» в личном чате — только админу (их значок здесь — новый для
          // не-админа, и он ему не нужен).
          right={activeChat && (activeChat.messageCount > 0 || genZoneFor === activeChat.id) ? (
            <PanelZone
              side="right" allowedKeys={chatRight} hideWhenEmpty panelStack={chatPanels}
              onUserClose={k => markGenPanelDismissed(activeChat.id, k)}
              panels={{
                ...Object.fromEntries(panelDefs.flatMap(d => (
                  d.name && keyAllowed(d.name as PanelKey, chatRight) && d.render && d.name !== 'chatContext'
                    && (d.action?.isAvailable?.(null) ?? true) && chatPanelDefAllowed(d.name as PanelKey, auth.role === 'admin')
                    ? [[d.name, d.render({ projectId: null, sessionId: activeChat.id, isMobile: false, onClose: () => { markGenPanelDismissed(activeChat.id, d.name!); closePanelKey(d.name as PanelKey); } })]]
                    : []
                ))),
                chatContext: <ContextPanelHost session={activeChat} project={null}
                  onClose={() => { markGenPanelDismissed(activeChat.id, 'chatContext'); closePanelKey('chatContext'); }} />,
                files: <PersonalFilesPanel sessionId={activeChat.id} />,
              }}
              // Точка «Локальных моделей» — та же, что в рельсе проекта (Ф6): у
              // не-админа геттер молчит (он не спрашивает состояние второй дорожки),
              // и значка с точкой здесь нет вовсе
              railBadges={localModelBadge ? { localModel: localModelBadge } : undefined}
              sessionPanels={sessionPanels} compact={isTablet}
            />
          ) : undefined}
        />
      </div>
    </PageCanvas>
  );
}
