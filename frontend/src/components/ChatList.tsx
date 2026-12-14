import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChatsHubViewSwitch, FeatureChatGroups, ProjectChatGroups } from './ChatsHubViews';
import { loadChatsHubView, persistChatsHubView, type ChatsHubView } from './hubTabsModel';
import { AlertTriangle, FilterX, MessageCircle, Plus, Archive, SearchX } from 'lucide-react';
import type { Session } from '../types';
import { api } from '../lib/api';
import { saveArchiveSessionAsNote } from '../api/chats';
import { useOnline } from '../hooks/useOnline';
import { C, ISLAND, MODAL_W, R, SP } from '../lib/design';
import { Modal, ModalActions, Button, PanelShell, useHasPanelHeader } from './ui';
import { groupChats } from '../lib/chatGroups';
import { useReadStateVersion, hasUnread } from '../lib/chatReadState';
import { usePersonas, usePersonasVersion } from '../lib/personas';
import { ChatFilterResetActions } from './FilterBar';
import { ChatListToolbar } from './ChatListToolbar';
import { HarnessPicker } from './chat/HarnessPicker';
import { useHarnessPickVisible } from '../lib/harnessChoice';
import { EmptyState } from './ui';
import { Chip } from './ui';
import { SkeletonRow } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { useChatFilters, useSanitizePersonaFilter, matchChatFilter, isDefaultFilters, defaultChatFiltersKeepingView, buildHiddenReason, isArchivedChat, chatStatusOf, sortKeyOf, ARCHIVE_EMPTY_TITLE, ARCHIVE_EMPTY_SUBTITLE, type ChatGroupBy } from '../lib/chatFilters';
import { buildChatTreeRows, splitChatTreeByRoots, rootChatForSection, useTreeCollapse } from '../lib/chatTree';
import { useBgWorkPresence } from '../lib/agentsPresence';
import { useFeaturesIndex } from '../lib/featuresIndex';
import { useLastMechanicVersion } from '../lib/lastMechanic';
import { ChatCard } from './ChatCard';
import { useHoverWarm } from '../hooks/useSession';
import { ChatTreeBranch, nestTreeRows } from './ChatTreeRow';
import { ChatGroupingDnd } from './ChatGroupingDnd';
import { ListDateDivider } from './ListDateDivider';
import { showToast } from '../lib/toast';
import { useSubsystem } from '../lib/subsystems';
import { useListAutoFocus } from '../lib/listAutoFocus';
import { useChatSearch } from '../features/chat/useChatSearch';
import { togglePinned } from '../features/chat/pinToggle';
import {
  PERSONAL_SCOPE, SEARCH_DEBOUNCE_MS, SEARCH_FALLBACK_TEXT, SEARCH_LIMIT,
  archivedAxisOf, dedupeByChatId, matchSearchItem, shouldRunRemote,
  type ChatSearchItem, type SearchScope,
} from '../features/chat/search';
import { ChatSearchResults, ChatSearchField, ChatSearchResult, type ScopeChoice } from './ChatSearchResults';

interface Props {
  chats: Session[];
  activeId: string | null;
  onSelect: (chat: Session) => void;
  onNew: () => void;
  creating?: boolean;
  // Чат отредактирован/закреплён — обновить в списке
  onEdited: (updated: Session) => void;
  // Чат удалён — убрать из списка
  onDeleted: (id: string) => void;
  onArchive: (chat: Session, archived: boolean) => void;
  isMobile?: boolean;
  // Чат с активным workflow — плашка «WF» на его карточке
  workflowRunningFor?: string;
  // bare=true — рендерит только контент (toolbar + список), БЕЗ обёртки PanelShell.
  // Используется когда ChatList встроен в другую панель, которая сама несёт
  // PanelShell (напр. LeftPanelStack). Иначе двойной PanelShell = два заголовка.
  bare?: boolean;
  // Состояние загрузки списка (мобильная ветка хаба Г, Х1): loading — 6 скелетов
  // строки 72, error — плитка с «Повторить». Не задано — список готов.
  status?: 'loading' | 'ready' | 'error';
  // «Повторить» из плитки ошибки (мобильная ветка): перезапуск загрузки владельца
  onRetry?: () => void;
  // Р-7: первый элемент потока мобильного списка — карточка приглашения
  // знакомства. Рендерится внутри скролл-контейнера: уезжает вместе со списком
  // и не занимает постоянный низ экрана. Десктопные ветки не касается.
  scrollHeader?: ReactNode;
  // X-Chats-Truncated: сервер отдал не весь список (потолок) — короткая пометка
  // над списком мобильного хаба. Поле есть только при обрезке, иначе тихо.
  truncated?: boolean;
}

// Ряд чипов мобильной ветки (Х1): порядок — по спеке screens-hub.md:113.
// Выбор одиночный, «Все» — умолчание. Чипа «Фичи» больше нет: отдельный фильтр
// по фичам дублировал бы список, а вход в фичу и так есть — строкой фичи в чате
// и на странице проекта.
type MobileChip = 'all' | 'wait' | 'unread';
const CHIP_ROWS: { key: MobileChip; label: string }[] = [
  { key: 'all', label: 'Все' },
  { key: 'wait', label: 'Ждут вас' },
  { key: 'unread', label: 'Непрочитанные' },
];

// Скелет строки 72 (Х1): аватар 44 + две полосы. Состояние загрузки — шесть таких
// (спека screens-hub.md:113: «Загрузка — 6 скелетов 72»)
function ChatRowSkeleton() {
  return (
    <div data-testid="chat-row-skeleton" style={{
      display: 'flex', alignItems: 'center', gap: 12, minHeight: 72,
      padding: '0 12px', boxSizing: 'border-box',
    }}>
      <div style={{ width: 44, height: 44, borderRadius: R.full, background: C.bgSelected, flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <SkeletonRow lines={2} isMobile />
      </div>
    </div>
  );
}

// Режимы группировки глобального списка: реестра тегов у него нет — только Дни/Без
const GROUP_BY_OPTIONS: ChatGroupBy[] = ['days', 'none'];

// Тестовый шов (аналог __builds в SessionList): счётчики построения мемоизированных
// производных. Тест мемоизации (components/__tests__/ChatList.memo.test.ts) мерит
// ими точное число пересчётов на каждую смену зависимости.
export const __builds = { filtered: 0, scoped: 0 };

export function ChatList({ chats, activeId, onSelect, onNew, creating, onEdited, onDeleted, onArchive, isMobile = false, workflowRunningFor, bare = false, status = 'ready', onRetry, scrollHeader, truncated = false }: Props) {
  const online = useOnline();
  // «Сохранить в заметки» — только при включённой подсистеме заметок (см. SessionList)
  const notesOn = useSubsystem('notes');
  // История чата под курсором едет до клика — открытие обходится без спиннера
  const warmHover = useHoverWarm();
  // Подписка на стор персон — перерисоваться, когда список подгрузится (аватары чатов персон)
  usePersonasVersion();
  // Подписка на стор механик — перерисовать список при запуске новой механики
  useLastMechanicVersion();
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  // Карточка под курсором — на ней показываем действия (на тач-устройствах hover нет, там действия видны всегда)
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // Раскрытая свайпом карточка (мобильная раскладка): максимум одна; открытие
  // другой закрывает предыдущую. null — все закрыты
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);

  // === Фильтры и оси списка чатов ===
  // Фильтры + оси вида (groupBy/sortOrder) — единый state, персистится в localStorage
  // отдельно от проектных списков (scope 'global'). Список всегда деревом: ось
  // hierarchy в сторе осталась ради совместимости записей и здесь не читается
  const { filters, patch } = useChatFilters('global');
  const { sortOrder } = filters;
  // groupBy из хранилища может быть недоступен глобальному списку ('tags',
  // напр., мигрирован из legacy cc_chat_view:global) — клампим к опциям, иначе
  // ни одна ветка рендера не сработает: пустой лист без empty-state. Хранилище
  // не перезаписываем — первый же явный выбор пользователя всё починит сам.
  const groupBy: ChatGroupBy = GROUP_BY_OPTIONS.includes(filters.groupBy) ? filters.groupBy : 'days';
  // Память свёрнутых веток дерева; удалённые чаты из неё вычищаются по полному списку
  const { collapsedIds, expandedIds, toggleCollapse } = useTreeCollapse('global', { scope: 'global', ids: chats.map(c => c.id) });
  // Чаты с живой фоновой работой (агенты или команда в фоне) — считаются работающими
  // в счётчике свёрнутой ветки, как и в переливе самой карточки
  const bgWorkIds = useBgWorkPresence();

  // Ключевые чаты индекса (GLOBAL-срез, тот же, что у «По фичам» в хабе —
  // ChatsHubViews, без нового запроса): исключение из свёртки родительской ветки
  // (решение владельца 12.12). Опознаватель — ТОЛЬКО индекс (feature.keySessionId).
  const globalFeatureIndex = useFeaturesIndex(null);
  const keyChatIds = useMemo(() => {
    const ids = new Set<string>();
    // «?? []» — стор не валидирует ответ api: тестовые заглушки отдают не-индекс
    for (const f of globalFeatureIndex.features ?? []) if (f.keySessionId) ids.add(f.keySessionId);
    return ids;
  }, [globalFeatureIndex]);

  // Список лежит в карточке с шапкой — контролы уедут туда сами (PanelHeaderSlot),
  // и собственная полоса тулбара в теле не нужна
  const inHeader = useHasPanelHeader();

  const personas = usePersonas();

  // === Поиск по чатам (принятый макет chat-search, вариант Б) ===
  // Открыт — на месте списка. q остаётся у фильтров области (их и owner), здесь только
  // состояние зоны и её охват: личные чаты (дефолт) или явно все проекты — своего
  // проекта у этого списка нет. Открытие по тапу не поднимает клавиатуру (гейт A1).
  const [searchOpen, setSearchOpen] = useState(false);
  const [scopeChoice, setScopeChoice] = useState<ScopeChoice>('personal');
  const searchScope: SearchScope = scopeChoice === 'global' ? { global: true } : PERSONAL_SCOPE;
  const { state: searchState, retry: retrySearch } = useChatSearch({
    q: filters.search, scope: searchScope, filters, active: searchOpen,
  });
  const canAutoFocus = useListAutoFocus();
  // Крестик и повторный тап по лупе закрывают поиск и снимают запрос: закрытая зона
  // не должна оставлять за собой фильтрованный список (человек видит обычный список).
  const closeSearch = () => {
    setSearchOpen(false);
    if (filters.search) patch({ search: '' });
  };

  // === Мобильная ветка хаба Г (Х1, screens-hub.md «Чаты») ===
  // Чипы быстрого фильтра (одиночный выбор) и переключатели шторки «Вид», живущие
  // вне фильтров области: «Только непрочитанные» и «Превью реплики» — решение вида,
  // не персистентный ключ фильтров (контракт Х1: «новых ключей нет»).
  const [chip, setChip] = useState<MobileChip>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [showPreview, setShowPreview] = useState(true);

  // Вид мобильного хаба (список · по проектам · по фичам). Выбор персистентный и
  // отдельный от фильтров: смена вида не сбрасывает поиск/чипы/архив — это «как
  // разложить», а не «что показать». Прокрутку сохраняем руками: контейнер тот же,
  // но высота групп меняется, и браузер иначе подрежет scrollTop (условие карточки).
  const [hubView, setHubView] = useState<ChatsHubView>(() => loadChatsHubView());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const changeHubView = (v: ChatsHubView) => {
    if (v === hubView) return;
    pendingScrollRef.current = scrollRef.current?.scrollTop ?? null;
    persistChatsHubView(v);
    setHubView(v);
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pendingScrollRef.current != null) {
      el.scrollTop = pendingScrollRef.current;
      pendingScrollRef.current = null;
    }
  }, [hubView]);

  // Инлайн-поиск мобильной ветки: серверный, со сверкой ключа запроса. Ключ — сам
  // запрос: поздний ответ старого q не имеет права перетереть новый. Запросы при
  // смене q НЕ отменяются — устаревание решает только сверка ключа (мутация
  // контракта «без сверки ключа» обязана краснеть тестом гонки).
  const [mobileSearch, setMobileSearch] = useState<ChatSearchItem[] | null>(null);
  const [mobileSearchError, setMobileSearchError] = useState(false);
  const [mobileSearchAttempt, setMobileSearchAttempt] = useState(0);
  const mobileSearchKeyRef = useRef(0);
  // Фильтры читаются в ответе через ref: остальные оси (статусы, персона) применяются
  // к ответу и не должны перезапускать запрос
  const mobileFiltersRef = useRef(filters);
  mobileFiltersRef.current = filters;
  const mobileQ = filters.search;
  const mobileSearching = shouldRunRemote(mobileQ);
  useEffect(() => {
    if (!isMobile) return;
    if (!mobileSearching) {
      setMobileSearch(null);
      setMobileSearchError(false);
      return;
    }
    // Пока ждём debounce и ответ — загрузка, а не старый результат
    setMobileSearch(null);
    setMobileSearchError(false);
    const myKey = ++mobileSearchKeyRef.current;
    const timer = setTimeout(() => {
      // Охват мобильного поиска — тот же, что у списка (ChatsPage грузит scope=all):
      // личные + все доступные проекты. Личный охват искал бы Уже, чем видно на экране,
      // и чат проекта, лежащий прямо в списке, давал бы «Ничего не найдено».
      api.chats.search({
        q: mobileQ, scope: { global: true },
        archived: archivedAxisOf(mobileFiltersRef.current), limit: SEARCH_LIMIT,
      }).then(res => {
        // Поздний ответ старого запроса: новый уже начат — ему не место под текущим q
        if (mobileSearchKeyRef.current !== myKey) return;
        setMobileSearch(dedupeByChatId(res.items).filter(matchSearchItem(mobileFiltersRef.current)));
      }).catch(() => {
        if (mobileSearchKeyRef.current !== myKey) return;
        setMobileSearchError(true);
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // Исходные данные запроса — q, признак активности и ОСЬ АРХИВА: чип «Архив» —
    // это серверный параметр (archivedAxisOf), и без оси в ключе чип подсвечивался бы,
    // а показанная выдача оставалась прежней. Прочие оси (статусы, персона) читаются
    // из ref на ответе и запрос не перезапускают. «Повторить» — тот же запрос.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, mobileQ, mobileSearching, mobileSearchAttempt, filters.archivedOnly]);

  // Персоны в списке (для селектора фильтра)
  const personaIdsInList = [...new Set(chats.filter(c => c.personaId).map(c => c.personaId!))];
  useSanitizePersonaFilter(filters, patch, personaIdsInList, chats.length > 0);

  // Применение фильтров (единый предикат — общий с проектным списком чатов)
  const isVisible = matchChatFilter(filters);
  // Мемоизировано (L3), как в SessionList: производные пересобираются по смене
  // своих исходных данных (chats/filters), а не на каждый рендер. isVisible —
  // новое замыкание каждый рендер, его исходные данные покрывает зависимость filters.
  const filteredChats = useMemo(
    () => {
      __builds.filtered++;
      return chats.filter(isVisible);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- исходные данные предиката — filters
    [chats, filters],
  );
  // Фильтр применяется ко всем узлам дерева (не только к корням) — множество видимых
  // чатов совпадает с плоским списком. Сборка леса мемоизирована — hover по карточке
  // (hoveredId) не пересобирает дерево; isVisible пересоздаётся каждый рендер, его
  // исходные данные покрывает зависимость filters
  // readVersion — пересчёт счётчика непрочитанных свёрнутых веток при отметке прочтения
  const readVersion = useReadStateVersion();
  const tree = useMemo(
    () => {
      // Замер L1 (разрез §6.4): сборка дерева и сортировка глобального списка —
      // фаза «группировка+сортировка» обычного режима (тот же маркер, что в SessionList)
      performance.mark('cpw2:group-tree:start');
      const t = buildChatTreeRows(chats, { isVisible, collapsedIds, expandedIds, activeId, sortOrder, bgWorkIds, keyChatIds });
      performance.mark('cpw2:group-tree:end');
      performance.measure('cpw2:group-tree', 'cpw2:group-tree:start', 'cpw2:group-tree:end');
      return t;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chats, sortOrder, collapsedIds, expandedIds, activeId, filters, bgWorkIds, readVersion, keyChatIds],
  );
  // Чаты ТЕКУЩЕЙ оси: обычный список — неархивные, режим «Архивные» — архивные.
  // Всё, что считается «скрыто фильтрами» и «чатов нет», меряется по этому
  // подмножеству: в режиме архива бейдж иначе врал бы на весь список,
  // а в обычном — записывал в «скрытые фильтрами» убранные в архив чаты, которые
  // сбросом фильтров не возвращаются.
  const scoped = useMemo(
    () => {
      __builds.scoped++;
      return chats.filter(c => isArchivedChat(c) === filters.archivedOnly);
    },
    [chats, filters.archivedOnly],
  );
  // Скрыто фильтрами — одинаково для плоского и дерева: множество видимых чатов одно
  const hiddenCount = scoped.length - filteredChats.length;

  // Возврат чата из архива: выходим из архивного вида и открываем этот чат. Человек
  // достаёт чат из архива, чтобы продолжить в нём работу, — оставлять его после этого
  // в списке архива (где чат к тому же тут же исчезает из вида) было бы тупиком
  const leaveArchiveAndOpen = (chat: Session) => {
    if (filters.archivedOnly) patch({ archivedOnly: false });
    setOpenSwipeId(null);
    onSelect(chat);
  };

  const togglePin = async (chat: Session) => {
    // Единый путь (Ф1): личная отметка user-state; тост и single-flight — внутри
    const updated = await togglePinned(chat);
    if (updated) onEdited(updated);
  };

  // Переименование из карточки списка: ответ бэкенда отдаём владельцу — у активного
  // чата от него же обновляется шапка панели
  const renameChat = async (chat: Session, name: string) => {
    const updated = await api.chats.update(chat.id, { name });
    onEdited(updated);
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.chats.delete(deleteTarget.id);
    } catch {
      setDeleteTarget(null);
      return;
    }
    onDeleted(deleteTarget.id);
    setDeleteTarget(null);
  };

  // «Сохранить в заметки» — заметка создаётся и кладётся в vault.
  const handleSaveAsNote = async (chat: Session) => {
    try {
      await saveArchiveSessionAsNote(chat.id);
      showToast('Сохранение в заметки', 'Заметка создана', 'info');
      const fresh = await api.chats.get(chat.id).catch(() => null);
      if (fresh) onEdited(fresh);
    } catch (e) {
      showToast('Сохранение в заметки', e instanceof Error ? e.message : 'Не удалось сохранить в заметки', 'info');
    }
  };


  // === Мобильный список (Х1): плоский, строки 72 ===
  // Оси фильтра области + чипы + «Только непрочитанные». readVersion — пересчёт
  // при отметке прочтения: точка непрочитанности и чип реактивны к markChatRead.
  const mobileVisible = useMemo(() => {
    let list = chats.filter(matchChatFilter(filters));
    const isUnread = (c: Session) => hasUnread(c.updatedAt, c.id, c.lastReadAt);
    if (chip === 'wait') list = list.filter(c => chatStatusOf(c) === 'waiting' || isUnread(c));
    else if (chip === 'unread') list = list.filter(isUnread);
    if (unreadOnly) list = list.filter(isUnread);
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- исходные данные предиката — filters
  }, [chats, filters, chip, unreadOnly, readVersion]);
  // Группировка по дням (подписи-капсы ListDateDivider plain) либо плоский список
  // по оси порядка. Сортировка дней — внутри groupChats.
  const mobileGroups = useMemo(
    () => (groupBy === 'days' ? groupChats(mobileVisible, sortOrder) : null),
    [mobileVisible, groupBy, sortOrder],
  );
  const mobileFlat = useMemo(() => {
    if (groupBy === 'days') return [] as Session[];
    const { field, dir } = sortKeyOf(sortOrder);
    const ts = (c: Session) => new Date(c[field]).getTime();
    return [...mobileVisible].sort((a, b) => dir * (ts(a) - ts(b)));
  }, [mobileVisible, groupBy, sortOrder]);

  // Карточка мобильной строки: без свайп-механики (её заменяет «⋮» 40),
  // с переключателем превью из шторки «Вид».
  // isLast — последняя строка списка/группы: линия-разделитель снизу не рисуется
  // (макет .row + .row: линия только между соседями, R-Р8х 1)
  const renderMobileCard = (chat: Session, isLast = false) => (
    <ChatCard
      key={chat.id}
      session={chat}
      mobileRow
      isLastRow={isLast}
      showPreview={showPreview}
      isActive={chat.id === activeId}
      isMobile
      fallbackName="Новый чат"
      online={online}
      hovered={false}
      workflowRunning={workflowRunningFor === chat.id}
      onSelect={() => onSelect(chat)}
      onHover={() => {}}
      onDelete={() => setDeleteTarget(chat)}
      onTogglePin={() => togglePin(chat)}
      onRename={online ? name => renameChat(chat, name) : undefined}
      onEdited={onEdited}
      onArchive={online ? (archived) => {
        onArchive(chat, archived);
        // Возврат из архива: выходим из архивного вида и открываем чат
        if (!archived) leaveArchiveAndOpen(chat);
      } : undefined}
      onSaveAsNote={online && notesOn ? () => handleSaveAsNote(chat) : undefined}
    />
  );

  // === Композиция списка по осям (groupBy × sortOrder) ===
  // groupBy уже клампнут к GROUP_BY_OPTIONS выше — ветка 'tags' сюда не доходит.
  // Сегменты дерева — как в SessionList: при сортировке по активности корень
  // секционируется по maxActivity поддерева, при сортировке по созданию подмена даты
  // сломала бы секции — там едет настоящая сессия корня с её createdAt.
  const treeSegments = useMemo(
    () => splitChatTreeByRoots(tree.rows).map(seg => ({ seg, rootChat: rootChatForSection(seg, sortOrder) })),
    [tree, sortOrder],
  );
  const segByRootId = useMemo(
    () => new Map(treeSegments.map(x => [x.seg[0].chat.id, x.seg])),
    [treeSegments],
  );

  const dayGroups = groupBy === 'days' ? groupChats(treeSegments.map(x => x.rootChat), sortOrder) : [];

  // leadingInset — место под контрол ветки дерева; featureRole — метка роли в фиче
  // для строки-исключения свёртки («ключевой», передаёт ChatTreeBranch)
  const renderCard = (chat: Session, leadingInset = 0, featureRole?: string) => (
    <ChatCard
      key={chat.id}
      session={chat}
      leadingInset={leadingInset}
      featureRole={featureRole}
      isActive={chat.id === activeId}
      isMobile={isMobile}
      fallbackName="Новый чат"
      online={online}
      hovered={hoveredId === chat.id}
      workflowRunning={workflowRunningFor === chat.id}
      onSelect={() => { setOpenSwipeId(null); onSelect(chat); }}
      onHover={h => { setHoveredId(h ? chat.id : null); warmHover(h && online ? chat : null); }}
      onDelete={() => setDeleteTarget(chat)}
      onTogglePin={() => togglePin(chat)}
      onRename={online ? name => renameChat(chat, name) : undefined}
      onEdited={onEdited}
      onArchive={online ? (archived) => {
        onArchive(chat, archived);
        // Возврат из архива: выходим из архивного вида и открываем чат — он для того
        // и достаётся. Сеть при этом остаётся у владельца списка (onArchive выше).
        if (!archived) leaveArchiveAndOpen(chat);
      } : undefined}
      onSaveAsNote={online && notesOn ? () => handleSaveAsNote(chat) : undefined}
      swipeOpen={openSwipeId === chat.id}
      onSwipeToggle={open => setOpenSwipeId(open ? chat.id : null)}
    />
  );

  // === Выбор движка (H5F, «Сменные харнессы CCS») ===
  // Ряд под тулбаром — симметрично SessionList: тест-пользователь с флагом видит
  // ось движка и в глобальном хабе (сайдбар, PanelShell, мобильная ветка), без
  // флага — null во всех трёх вставках. Хук до ранних return (isMobile, 656)
  const harnessPickVisible = useHarnessPickVisible();
  const harnessRow = harnessPickVisible ? (
    <div style={{ flexShrink: 0, padding: '4px 10px 0' }}>
      <HarnessPicker />
    </div>
  ) : null;

  // === Общие части обоих режимов (bare и PanelShell) ===
  // Собраны по одному разу: иначе тулбар, список и модалки пришлось бы держать
  // продублированными в двух ветках return.
  const toolbar = (
    <ChatListToolbar
      onNew={onNew}
      creating={creating}
      sessions={chats}
      filters={{ ...filters, groupBy }}
      patch={patch}
      allPersonas={personas}
      hiddenCount={hiddenCount}
      isMobile={isMobile}
      groupByOptions={GROUP_BY_OPTIONS}
      searchOpen={searchOpen}
      onToggleSearch={() => { if (searchOpen) closeSearch(); else setSearchOpen(true); }}
    />
  );


  // Содержимое списка. Пустой список — приглашение создать первый чат; если чаты
  // есть, но фильтры всё скрыли — подсказка со сбросом.
  const listContent = (
    <>
      {/* Все чаты области лежат в архиве: chats.length > 0, так что empty «здесь будут
          чаты» не срабатывает, а viewTotal === 0 гасит и «Ничего не нашлось» — без этого
          состояния панель оставалась бы белой дырой. В отличие от «пусто», здесь
          человек должен вспомнить про архив, а не про создание */}
      {!filters.archivedOnly && chats.length > 0 && scoped.length === 0 && (
        <div style={{ minHeight: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center', boxSizing: 'border-box' }}>
          <EmptyState
            compact={!isMobile}
            icon={<Archive size={isMobile ? ICON_SIZE.xl : ICON_SIZE.lg} strokeWidth={2} />}
            title="Все чаты в архиве"
            subtitle="Список пуст: живых чатов нет, архив не считается."
            action={
              <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', justifyContent: 'center' }}>
                <Button variant="ghost" size="md" style={{ whiteSpace: 'nowrap' }} onClick={() => patch({ archivedOnly: true })}>
                  Открыть архив
                </Button>
                <Button
                  variant="primary" size="md" loading={creating}
                  onClick={onNew}
                  leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
                >
                  Создать первый чат
                </Button>
              </div>
            }
          />
        </div>
      )}
      {/* Режим архива, а убранных чатов нет. Условие по scoped, а не по chats:
          живые чаты в scoped не попадают, и при пяти живых с пустым архивом
          проверка chats.length === 0 не срабатывала бы — панель оставалась пустой */}
      {filters.archivedOnly && scoped.length === 0 && (
        <EmptyState
          compact={!isMobile}
          icon={<Archive size={isMobile ? ICON_SIZE.xl : ICON_SIZE.lg} strokeWidth={2} />}
          title={ARCHIVE_EMPTY_TITLE}
          subtitle={ARCHIVE_EMPTY_SUBTITLE}
        />
      )}
      {/* Чатов нет вовсе — приглашение создать первый */}
      {!filters.archivedOnly && chats.length === 0 && (
        <EmptyState
          compact={!isMobile}
          icon={<MessageCircle size={isMobile ? ICON_SIZE.xl : ICON_SIZE.lg} strokeWidth={2} />}
          title="Здесь будут ваши чаты"
          subtitle="Создавайте чаты с AI и персонами для личных тем, идей и задач."
          action={
            <Button
              variant="primary" size="md" loading={creating}
              onClick={onNew}
              leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
            >
              Создать первый чат
            </Button>
          }
        />
      )}
      {tree.rows.length === 0 && scoped.length > 0 && (
        <EmptyState
          compact
          icon={<FilterX size={20} strokeWidth={2} />}
          title="Ничего не нашлось"
          subtitle={buildHiddenReason(scoped.length, filters.search)}
          action={
            <ChatFilterResetActions
              search={filters.search}
              hasNonSearchFilters={!isDefaultFilters({ ...filters, search: '' })}
              onResetSearch={() => patch({ search: '' })}
              onResetAll={() => patch(defaultChatFiltersKeepingView(filters))}
            />
          }
        />
      )}
      <ChatGroupingDnd chats={chats} isMobile={isMobile} onEdited={onEdited}>
        {groupBy === 'none' ? (
          treeSegments.map(({ seg }) => nestTreeRows(seg).map(node => (
            <ChatTreeBranch key={node.row.chat.id} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
          )))
        ) : (
          dayGroups.map(g => (
            <div key={g.title} style={{ marginBottom: 6, display: 'flow-root' }}>
              <ListDateDivider title={g.title} plain />
              {g.items.map(root => nestTreeRows(segByRootId.get(root.id) ?? []).map(node => (
                <ChatTreeBranch key={node.row.chat.id} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
              )))}
            </div>
          ))
        )}
      </ChatGroupingDnd>
    </>
  );

  // Модалка удаления — общая для обоих режимов. Прочие свойства чата правятся не
  // отсюда: имя — пунктом «Переименовать» в карточке, модель и усилие — в композере
  // (срок хранения и уведомления есть в меню карточки — пункты рисует сам ChatCard)
  const dialogs = (
    <>
      {deleteTarget && (
        <Modal
          title="Удалить чат?"
          width={MODAL_W.confirm}
          onClose={() => setDeleteTarget(null)}
          subtitle={
            <>
              Чат «<strong style={{ color: C.textPrimary, fontWeight: 600 }}>{deleteTarget.name ?? 'Новый чат'}</strong>» будет удалён без возможности восстановления.
            </>
          }
          footer={
            <ModalActions
              confirmLabel="Удалить"
              confirmVariant="danger"
              onConfirm={handleDelete}
              onCancel={() => setDeleteTarget(null)}
            />
          }
        />
      )}
    </>
  );

  // Скроллящаяся зона списка. Отступ тот же, что у списка чатов проекта
  // (SessionList): один и тот же ChatCard в двух местах должен стоять одинаково,
  // а раньше здесь карточки шли вплотную к краям панели. Padding заодно решает
  // задачу прежнего отрицательного margin — тени и ховер больше не срезаются
  // краем скролл-контейнера.
  const scrollArea = (
    // Сверху отступ ужимается только под разделитель группы («Сегодня»): свой
    // верхний padding у него есть, и вместе с общим набегало 18px пустоты под
    // шапкой. Без группировки список начинается сразу карточкой — ей нужен
    // обычный отступ, иначе она липнет к заголовку.
    <div
      // Скролл списка закрывает раскрытую свайпом карточку: жест и прокрутка —
      // разные намерения, держать раскрытие во время прокрутки мешает обзору
      onScroll={() => { if (openSwipeId !== null) setOpenSwipeId(null); }}
      // Фон задан явно, хотя тело панели и так белое: строки чатов рамок не имеют
      // и в покое прозрачны, а липкая подпись группы закрашена тем же bgWhite —
      // оба приёма ломаются, если список поставить на чужой фон (мобильная
      // раскладка воркспейса своего фона колонке не задаёт)
      style={{ flex: 1, minHeight: 0, overflowY: 'auto', background: C.bgWhite, padding: `${groupBy === 'none' ? 8 : 2}px 8px 8px` }}>
      {listContent}
    </div>
  );

  // Зона поиска открыта — она занимает место списка целиком: поле и охват зафиксированы
  // под шапкой, выдача скроллится вместо ленты. Обычный список остаётся доступен зоне
  // как title-only (пустой ввод и отказ поиска), поэтому он отдаётся renderFallback'ом.
  const searchArea = (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
      <ChatSearchResults
        state={searchState}
        q={filters.search}
        scope={searchScope}
        scopeChoice={scopeChoice}
        scopeOptions={['personal', 'global']}
        projectName={null}
        personas={personas}
        isMobile={isMobile}
        autoFocusField={canAutoFocus}
        onQ={(v) => patch({ search: v })}
        onClose={closeSearch}
        onScope={setScopeChoice}
        onOpenChat={(chat) => { setOpenSwipeId(null); onSelect(chat); }}
        onClearQuery={() => patch({ search: '' })}
        onRetry={retrySearch}
        renderFallback={() => listContent}
      />
    </div>
  );

  // === Мобильная ветка хаба Г (Х1, screens-hub.md, строки `chats` и `view`) ===
  // Ряд «инлайн-поиск + Вид», ряд чипов, список строк 72. Четыре состояния:
  // данные, пусто, 6 скелетов 72, ошибка с «Повторить». Главная кнопка «+ Новый
  // чат» над таббаром — на странице (ChatsPage), не здесь.
  if (isMobile) {
    return (
      // Р-8: список стоит на холсте (фон красит PageCanvas), а не в белом
      // острове: строки чатов прозрачны и идут во всю ширину вьюпорта
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'transparent' }}>
        {/* Верхний ряд: инлайн-поиск фильтрует список на месте, «Архив» — фильтр,
            «Вид» — шторка. Архив — фильтр, а не режим в общем списке: по умолчанию
            выключен, включённый показывает ТОЛЬКО архивные (ось filters.archivedOnly —
            та же, что у десктопного переключателя и шторки). */}
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, padding: '8px 12px 4px', flexShrink: 0 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <ChatSearchField
              inline
              q={filters.search}
              onQ={v => patch({ search: v })}
              onClose={() => { if (filters.search) patch({ search: '' }); }}
              isMobile
              autoFocus={false}
            />
          </div>
          <Chip
            isMobile
            selected={filters.archivedOnly}
            onClick={() => patch({ archivedOnly: !filters.archivedOnly })}
            leading={<Archive size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          >
            Архив
          </Chip>
          <ChatListToolbar
            hubMobile
            isMobile
            onNew={onNew}
            creating={creating}
            sessions={chats}
            filters={{ ...filters, groupBy }}
            patch={patch}
            allPersonas={personas}
            hiddenCount={hiddenCount}
            groupByOptions={GROUP_BY_OPTIONS}
            unreadOnly={unreadOnly}
            onUnreadOnly={setUnreadOnly}
            showPreview={showPreview}
            onShowPreview={setShowPreview}
          />
        </div>
        {/* Выбор движка (H5F): ряд под верхним тулбаром — единственный вход в ось
            на телефоне (FAB «Новый чат» на странице, пикера в заставке нет) */}
        {harnessPickVisible && (
          <div style={{ flexShrink: 0, padding: '2px 12px 6px' }}>
            <HarnessPicker />
          </div>
        )}
        {/* Вид списка: три сегмента на всю ширину — на 360 видны без прокрутки.
            Смена вида не трогает фильтры (поиск, чипы, архив) и сохраняет прокрутку. */}
        <div style={{ padding: '0 12px 4px', flexShrink: 0 }}>
          <ChatsHubViewSwitch value={hubView} onChange={changeHubView} />
        </div>
        {/* Ряд чипов: порядок — по спеке screens-hub.md:113 */}
        <div
          className="cc-no-scrollbar"
          style={{ display: 'flex', gap: 2, padding: '0 8px 4px', overflowX: 'auto', flexShrink: 0 }}
        >
          {CHIP_ROWS.map(c => (
            <Chip key={c.key} isMobile selected={chip === c.key} onClick={() => setChip(c.key)}>
              {c.label}
            </Chip>
          ))}
        </div>
        {/* Область списка. Р-8: боковые поля 0 — строки во всю ширину вьюпорта
            (внутренний текстовый отступ строки 16 живёт в самой ChatCard);
            Р-7: scrollHeader — первый элемент потока, уезжает вместе со списком */}
        <div ref={scrollRef} data-testid="chats-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 0 8px' }}>
          {scrollHeader}
          {/* Список обрезан серверным потолком (X-Chats-Truncated) — говорим об этом
              коротко и один раз; заголовка нет в обычном ответе, и тогда ничего нет */}
          {truncated && (
            <div data-testid="chats-truncated-note" style={{ padding: '4px 12px 6px', fontSize: 12.5, color: C.textSecondary }}>
              Показаны не все чаты
            </div>
          )}
          {status === 'loading' ? (
            <div data-testid="chats-loading" role="status" aria-label="Список чатов загружается">
              {Array.from({ length: 6 }, (_, i) => <ChatRowSkeleton key={i} />)}
            </div>
          ) : status === 'error' ? (
            <EmptyState
              isMobile
              error
              icon={<AlertTriangle size={ICON_SIZE.lg} strokeWidth={2} />}
              title="Список чатов не загрузился"
              subtitle="Проверьте соединение и попробуйте ещё раз."
              onRetry={onRetry}
            />
          ) : mobileSearching ? (
            // Инлайн-поиск: выдача на месте списка (запрос с проверкой ключа — выше)
            mobileSearchError ? (
              <EmptyState
                isMobile
                error
                icon={<AlertTriangle size={ICON_SIZE.lg} strokeWidth={2} />}
                title="Поиск не выполнен"
                subtitle={SEARCH_FALLBACK_TEXT}
                onRetry={() => setMobileSearchAttempt(a => a + 1)}
              />
            ) : mobileSearch === null ? (
              <div role="status" aria-label="Ищем по чатам" style={{ padding: '8px 0' }}>
                {[0, 1, 2].map(i => <SkeletonRow key={i} isMobile />)}
              </div>
            ) : mobileSearch.length === 0 ? (
              <EmptyState
                compact
                isMobile
                icon={<SearchX size={20} strokeWidth={2} />}
                title="Ничего не найдено"
                subtitle={`По запросу «${mobileQ.trim()}» совпадений нет. Попробуйте другую фразу.`}
              />
            ) : (
              <div role="listbox" aria-label="Результаты поиска">
                {mobileSearch.map(item => (
                  <ChatSearchResult
                    key={item.chat.id}
                    item={item}
                    q={mobileQ}
                    selected={false}
                    isMobile
                    showProject={false}
                    persona={personas.find(p => p.id === item.chat.personaId)}
                    onOpen={onSelect}
                    onHover={() => {}}
                  />
                ))}
              </div>
            )
          ) : mobileVisible.length === 0 ? (
            // Пусто: чатов нет вовсе — приглашение создать; скрыты фильтрами/чипами —
            // компактный EmptyState со сбросом
            !filters.archivedOnly && chats.length === 0 ? (
              <EmptyState
                isMobile
                icon={<MessageCircle size={ICON_SIZE.xl} strokeWidth={2} />}
                title="Чатов пока нет"
                subtitle="Создавайте чаты с AI и персонами для личных тем, идей и задач."
                action={
                  <Button
                    variant="primary" size="md" loading={creating}
                    onClick={onNew}
                    leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}
                  >
                    Создать первый чат
                  </Button>
                }
              />
            ) : (
              <EmptyState
                compact
                isMobile
                icon={<FilterX size={20} strokeWidth={2} />}
                title="Ничего не нашлось"
                subtitle={buildHiddenReason(
                  chats.filter(c => isArchivedChat(c) === filters.archivedOnly).length,
                  filters.search,
                )}
                action={
                  <ChatFilterResetActions
                    search={filters.search}
                    hasNonSearchFilters={!isDefaultFilters({ ...filters, search: '' })}
                    onResetSearch={() => patch({ search: '' })}
                    onResetAll={() => patch(defaultChatFiltersKeepingView(filters))}
                  />
                }
              />
            )
          ) : hubView === 'projects' ? (
            // «По проектам»: группы по названию проекта (внепроектные — «Без проекта»),
            // внутри по дате; пустых групп нет по построению
            <ProjectChatGroups chats={mobileVisible} sortOrder={sortOrder} renderChat={renderMobileCard} />
          ) : hubView === 'features' ? (
            // «По фичам»: заголовок фичи со стадией, под ним её чаты; «Без фичи» — в конце
            <FeatureChatGroups chats={mobileVisible} sortOrder={sortOrder} renderChat={renderMobileCard} />
          ) : mobileGroups ? (
            // Группировка по дням: подпись-капс (ListDateDivider plain) над строками
            mobileGroups.map(g => (
              <div key={g.title} style={{ marginBottom: 6, display: 'flow-root' }}>
                <ListDateDivider title={g.title} plain />
                {/* Линия — только между соседями группы: у последней строки дня
                    её нет, группу отделяет подпись-капс (R-Р8х 1) */}
                {g.items.map((chat, i) => renderMobileCard(chat, i === g.items.length - 1))}
              </div>
            ))
          ) : (
            mobileFlat.map((chat, i) => renderMobileCard(chat, i === mobileFlat.length - 1))
          )}
        </div>
        {dialogs}
      </div>
    );
  }

  // bare=true — только контент (тулбар + список), без своей PanelShell:
  // оболочку несёт вызывающая панель (напр. LeftPanelStack), иначе вышел бы
  // остров в острове с двумя заголовками. Оформление тулбара повторяет
  // PanelShell.toolbar, чтобы оба режима выглядели одинаково.
  if (bare) {
    return (
      <>
        {/* Полоса тулбара нужна, только когда контролы остались в теле. В карточке
            с шапкой они уезжают туда порталом, и обёртка стала бы пустой серой
            полосой под заголовком. */}
        {inHeader ? toolbar : (
          <div style={{
            flexShrink: 0,
            padding: '8px 10px 9px',
            borderBottom: `1px solid ${C.border}`,
            background: ISLAND.bg,
            display: 'flex', flexDirection: 'column', gap: 8,
          }}>
            {toolbar}
          </div>
        )}
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
          {/* Ряд движка виден и в inHeader-раскладке (тулбар там порталом в шапке),
              поэтому стоит в теле, а не в полосе тулбара */}
          {harnessRow}
          {searchOpen ? searchArea : scrollArea}
        </div>
        {dialogs}
      </>
    );
  }

  return (
    <>
      <PanelShell
        icon={
          <MessageCircle
            size={ICON_SIZE.sm}
            strokeWidth={ICON_STROKE}
            color={C.textSecondary}
            style={{ flexShrink: 0 }}
          />
        }
        title="Чаты"
        badge={chats.length > 0 ? String(chats.length) : null}
        // fill=false: панель занимает по контенту, не растягивается на всю
        // высоту сайдбара — если чатов мало, низ остаётся свободным.
        fill={false}
      >
        {/* Тулбар — обычным ребёнком, а не через toolbar: контролы внутри шапки
            уедут порталом сами, и полоса под заголовком не останется пустой.
            Мобильная ступень порталу не подлежит и рисуется здесь же, в теле. */}
        {toolbar}
        {harnessRow}
        {searchOpen ? searchArea : scrollArea}
      </PanelShell>
      {dialogs}
    </>
  );
}
