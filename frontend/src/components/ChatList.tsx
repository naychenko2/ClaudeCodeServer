import { useMemo, useState } from 'react';
import { FilterX, MessageCircle, Plus, Archive } from 'lucide-react';
import type { Session } from '../types';
import { api } from '../lib/api';
import { saveArchiveSessionAsNote } from '../api/chats';
import { useOnline } from '../hooks/useOnline';
import { C, ISLAND, MODAL_W, SP } from '../lib/design';
import { Modal, ModalActions, Button, PanelShell, useHasPanelHeader } from './ui';
import { groupChats } from '../lib/chatGroups';
import { useReadStateVersion } from '../lib/chatReadState';
import { usePersonas, usePersonasVersion } from '../lib/personas';
import { ChatFilterResetActions } from './FilterBar';
import { ChatListToolbar } from './ChatListToolbar';
import { EmptyState } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { useChatFilters, useSanitizePersonaFilter, matchChatFilter, isDefaultFilters, defaultChatFiltersKeepingView, buildHiddenReason, isArchivedChat, ARCHIVE_EMPTY_TITLE, ARCHIVE_EMPTY_SUBTITLE, type ChatGroupBy } from '../lib/chatFilters';
import { buildChatTreeRows, splitChatTreeByRoots, rootChatForSection, useTreeCollapse } from '../lib/chatTree';
import { useBgWorkPresence } from '../lib/agentsPresence';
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
import { PERSONAL_SCOPE, type SearchScope } from '../features/chat/search';
import { ChatSearchResults, type ScopeChoice } from './ChatSearchResults';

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
}

// Режимы группировки глобального списка: реестра тегов у него нет — только Дни/Без
const GROUP_BY_OPTIONS: ChatGroupBy[] = ['days', 'none'];

// Тестовый шов (аналог __builds в SessionList): счётчики построения мемоизированных
// производных. Тест мемоизации (components/__tests__/ChatList.memo.test.ts) мерит
// ими точное число пересчётов на каждую смену зависимости.
export const __builds = { filtered: 0, scoped: 0 };

export function ChatList({ chats, activeId, onSelect, onNew, creating, onEdited, onDeleted, onArchive, isMobile = false, workflowRunningFor, bare = false }: Props) {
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
      const t = buildChatTreeRows(chats, { isVisible, collapsedIds, expandedIds, activeId, sortOrder, bgWorkIds });
      performance.mark('cpw2:group-tree:end');
      performance.measure('cpw2:group-tree', 'cpw2:group-tree:start', 'cpw2:group-tree:end');
      return t;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chats, sortOrder, collapsedIds, expandedIds, activeId, filters, bgWorkIds, readVersion],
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

  // leadingInset — место под контрол ветки дерева
  const renderCard = (chat: Session, leadingInset = 0) => (
    <ChatCard
      key={chat.id}
      session={chat}
      leadingInset={leadingInset}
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
        {searchOpen ? searchArea : scrollArea}
      </PanelShell>
      {dialogs}
    </>
  );
}
