import { Fragment, useCallback, useEffect, useMemo, useState, useRef } from 'react';
import { canCreateChats, chatActionDeniedReason, isNotChatAuthorError } from '../features/projects/members/participantGate';
import { isSharedProject } from '../features/projects/members/messageAuthor';
import { FilterX, ChevronUp, ChevronDown, ChevronRight, MessageCircle, MessageSquare, Archive, CheckCircle2, Sparkles } from 'lucide-react';
import type { Project, ProjectSubject, ProjectSubjectEdit, ProjectTag, Session } from '../types';
import type { FeatureIndexFeature } from '../types/featureIndex';
import { api } from '../lib/api';
import { idbGet } from '../lib/idb';
import { passiveCacheKey, readStoredUserId } from '../lib/offline';
import { forgetChatContextOnDeleted } from '../lib/chatContext/forget';
import { archiveApi, saveArchiveSessionAsNote } from '../api/chats';
import { chatNeighborForArchive } from '../lib/chatUpdate';
import { onMessage, onReconnected } from '../lib/signalr';
import { useOnline } from '../hooks/useOnline';
import { useHoverWarm } from '../hooks/useSession';
import { C, FONT, FS, GROUP_COLORS, R, SHADOW, SP } from '../lib/design';
import { Button, IconButton } from './ui';
import { ChatDeleteDialog } from './chat/ChatDeleteDialog';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { ChatGroupHeader } from './ChatGroupHeader';
import { FeatureGroupHeader } from './FeatureGroupHeader';
import { useFeaturesIndex, useFeaturesIndexReady } from '../lib/featuresIndex';
import { LIST_FLASH_CLASS, LIST_FLASH_MS } from './ListDateDivider';
import {
  SubjectDeleteDialog, SubjectPickMenu, SubjectRenameDialog, SubjectRunBar, SubjectSectionHeader,
  subjectHint, subjectOf,
} from './ChatSubjects';
import {
  addEdits, createdSubjectOrThrow, moveEdits, needsRegistryReload, onSubjectRunFinished, overlayPendingMoves, prunePendingMoves, removeEdits, renameEdits,
  replaceSubjectsSerial, rememberSubjectRegistry, startSubjectRun, subjectRegistryWriteGen, subjectsWriteInFlight, takeFreshPoll, useSubjectRun, type PendingSubjectMove,
} from '../lib/chatSubjects';
import { usePersonas, usePersonasVersion } from '../lib/personas';
import { createChatWithContextPersona, useMe } from '../lib/defaultPersona';
// Выбор движка при создании (H5F): область черновика владелец/проект, single-flight и
// сверка позднего ответа; контрол — components/chat/HarnessPicker
import { harnessScopeKey, isHarnessScopeCurrent, pickHarnessRequestKey, singleFlightCreate, useHarnessPickVisible } from '../lib/harnessChoice';
import { HarnessPicker } from './chat/HarnessPicker';
import { showToast } from '../lib/toast';
import { useSubsystem } from '../lib/subsystems';
import { ChatFilterResetActions } from './FilterBar';
import { ChatListToolbar } from './ChatListToolbar';
import { ChatSearchResults, type ScopeChoice } from './ChatSearchResults';
import { useChatSearch } from '../features/chat/useChatSearch';
import { togglePinned } from '../features/chat/pinToggle';
import type { SearchScope } from '../features/chat/search';
import { useListAutoFocus } from '../lib/listAutoFocus';
import { EmptyState } from './ui';
import { useChatFilters, useSanitizePersonaFilter, matchChatFilter, loadChatFilters, isDefaultFilters, defaultChatFiltersKeepingView, buildHiddenReason, isArchivedChat, ARCHIVE_EMPTY_TITLE, ARCHIVE_EMPTY_SUBTITLE, type ChatGroupBy } from '../lib/chatFilters';
import { buildChatTreeRows, splitChatTreeByRoots, rootChatForSection, rootResolver, useTreeCollapse, withAncestors, type ChatTreeRowData } from '../lib/chatTree';
import { useBgWorkPresence } from '../lib/agentsPresence';
import { startVisiblePoll, throttleRefetch } from '../lib/visiblePoll';
import { listProjectSessions } from '../lib/sessionsList';
import { forgetChatRevision } from '../lib/sync';
import { ensureGit, useGitState } from '../lib/git';
import { useLastMechanicVersion } from '../lib/lastMechanic';
import { ChatCard, ROW_GAP } from './ChatCard';
import { ChatTreeBranch, nestTreeRows, type ChatTreeNode } from './ChatTreeRow';
import { ChatGroupingDnd } from './ChatGroupingDnd';
import { ListDateDivider } from './ListDateDivider';
import { groupChats, groupByTags, groupBySubjects, groupByFeatures, sortChatsFlat, chatTagsSorted, featureGroupByOptions, featureGroupChats, featureGroupTreeRows, featureRoleFor, featurePinnedChats, featureMissingKeyChat, type MissingKeyChat, NO_SUBJECT_KEY, featureListSections, type FeatureChatGroup, type FeatureGroupChats, type SubjectChatGroup, type TagChatGroup } from '../lib/chatGroups';
import { openChatById } from '../lib/openChat';
import { tagColor } from '../lib/tagRegistry';
import { dateOnly } from './chat/feature/featureTime';
import { TagAssignMenu } from './TagChip';
import { useReadStateVersion } from '../lib/chatReadState';

// Единый focus-visible ring (клавиатура) для строк-ссылок «+N чат в группе …» (F3.3):
// проектный паттерн (один инжект <style> на модуль), не inline onFocus (минор).
const FOCUS_CLASS = 'cc-sessionlist-link';
if (typeof document !== 'undefined' && !document.getElementById('cc-sessionlist-link-style')) {
  const el = document.createElement('style');
  el.id = 'cc-sessionlist-link-style';
  el.textContent = `.${FOCUS_CLASS}:focus-visible{outline:none;box-shadow:${SHADOW.focus};}`;
  document.head.appendChild(el);
}

// F3.3 (ссылка «+N чат — в группе «X»») удалена: с 24.10 (решение Андрея, вариант 1)
// мультифичевый чат рисуется в группе каждой своей фичы с пометкой «общий с …» —
// «чужой» группы, куда нужно ссылаться, больше нет.

// К1: ключевой чат фичи не входит в срез группы (архивный или чужой проект) —
// строка-ссылка по keySessionId: имя из привязки keyChat (заголовок эпика),
// метка говорит, где чат. Синтетический Session не создаётся. Клик — openChatById
// (чат пропал — тост шлёт сам openChatById). Строка не зависит от фильтров чата
// (F2: ключевой чат виден при любых фильтрах) и от свёрнутости группы.
function KeyChatLinkRow({ feature, missing, isMobile }: {
  feature: FeatureIndexFeature;
  missing: MissingKeyChat;
  isMobile: boolean;
}) {
  const name = feature.keyChat?.title ?? 'Ключевой чат';
  return (
    <button
      type="button"
      data-testid="key-chat-link"
      onClick={() => { void openChatById(missing.keySessionId); }}
      title={`Открыть ключевой чат · ${missing.label}`}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
        border: 'none', cursor: 'pointer', background: 'transparent',
        textAlign: 'left', padding: `${SP.xs}px ${SP.xs}px`,
        fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary,
        ...(isMobile ? { minHeight: 44 } : null),
      }}
    >
      <MessageSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono }}>{missing.label}</span>
    </button>
  );
}

interface Props {
  project: Project;
  activeSession: Session | null;
  onSelect: (session: Session, firstMessage?: string, autoSelect?: boolean) => void;
  onSessionUpdated?: (session: Session) => void;
  onSessionsChanged?: (count: number) => void;
  // Полный список сессий, прокинутый владельцу (WorkspacePage) — нужен для плашки
  // «Ветка от …», чтобы определить, жив ли оригинал. Не задан — старый лёгкий
  // контракт с числом продолжает работать
  onSessionsListChanged?: (sessions: Session[]) => void;
  // Список опустел (удалён последний чат) — центр показывает пустое состояние,
  // а не автосоздаёт новый чат. Владелец сбрасывает activeSession в null.
  onCleared?: () => void;
  // Открытый чат удалён на сервере (другая вкладка, авто-удаление временного) — владелец
  // сам уводит центр на соседа (null — соседа нет) и переписывает историю. Задан —
  // onSelect/onCleared на этом пути не зовутся
  onActiveDeleted?: (next: Session | null) => void;
  isMobile?: boolean;
  workflowRunningFor?: string;
  // Реестр общих тегов изменён (reorder ▲▼, создание тега из меню маркировки) —
  // владельцу (WorkspacePage) обновить project.tagRegistry. Не задан — SessionList
  // держит реестр сам (optimistic state поверх props)
  onTagsReorder?: (registry: ProjectTag[]) => void;
  // M2-B3д-5 (блокер 1): ответ replace реестра тем — владельцу. Prop проекта у
  // других входов (шапка, сегмент) обновляется тем же путём, что и у тегов: иначе
  // создание из списка оставляло шапку от устаревшего prop, и её PUT перестраивал
  // серверный реестр (ProjectManager.ReplaceSubjects) без темы, созданной в списке.
  // Не задан — владелец реестра не узнаёт (список на Стене: свой стор)
  onSubjectsChanged?: (fresh: ProjectSubject[]) => void;
  // «На стену»: пункт в меню карточки; в ПЛОСКОМ режиме карточки ещё и
  // перетаскиваются на док стены (в Иерархии нативный drag сломал бы dnd-kit вложения).
  // Не задан — механики нет (мобила, флаг выключен).
  onAddToWall?: (s: Session) => void;
}

// Режимы группировки списка проекта: «Темы» есть только здесь, у глобального списка их
// нет. «Фичи» — пятый пункт, есть всегда (см.
// featureGroupByOptions(true) в теле компонента); глобальный список его не
// получает (реестра фич у него нет).
// Зазор под секцией группы (дни, теги, темы). Нижний padding списка его вычитает
// (не больше SP.sm − ROW_GAP, иначе padding уйдёт в минус)
const GROUP_GAP = SP.xs + SP.xxs;
// Дебаунс перечитывания реестра тем по неизвестному subjectId из опроса
const SUBJECT_RELOAD_DEBOUNCE_MS = 1000;

// Опрос списка — страховка на то, что не приходит событиями (чат создан на другом устройстве,
// закрепление, теги, тема). Статусы, имена, удаления, архив и конец хода идут по SignalR.
// Список меняется редко, а ответ с ETag при отсутствии изменений — 304 без тела.
const SESSIONS_POLL_MS = 20_000;
// Не чаще одного перечитывания на события «ход закончился»: серия из нескольких чатов — один запрос
const TURN_END_REFETCH_GAP_MS = 3000;

// Окно монтажа (D1): не больше этого числа карточек на ось рисуется в первом кадре
// и добавляется кнопкой «Показать ещё». Было порцией архива, обобщено на все оси.
const ARCHIVE_PAGE = 40;

// Тестовый шов (L3, не публичное API): счётчик построений мемоизированных
// производных списка — факт пересчёта для теста мемоизации. Рендер их не читает;
// обнуляет счётчик тест.
export const __builds = { filtered: 0, scoped: 0, numbers: 0 };

// Ключ группы «Без фичи» в карте её дерева: тот же, что у div-контейнера группы
const NO_FEATURE_GROUP_KEY = 'no-feature';

// Опрос и рефетч после переподключения отдают весь список заново, обычно без изменений.
// Новый массив перерисовал бы панель целиком — оставляем прежний, если по содержимому совпало.
// Сравниваем не JSON.stringify (тяжёлый: сериализует весь объект, включая teamImplement/workLoop),
// а отпечаток полей, которые реально рисует карточка (ChatCard): имя, статус, превью, теги,
// срок, закрепление, персона, группа, тема, досье, мьют, unread, архив, происхождение.
// Порядок — позиционно: сменился порядок в списке, это уже новое состояние, а не «то же».
const sessionFingerprint = (s: Session): string => [
  s.id, s.updatedAt, s.status, s.archivedAt ?? '', s.name ?? '',
  s.personaId ?? '', (s.participants ?? []).join(','), s.topic ?? '',
  s.teamImplement ? `${s.teamImplement.stage}:${s.teamImplement.waveNumber}` : '',
  s.expiresAfterMinutes ?? '', s.isPinned ? '1' : '', s.lastMessage ?? '',
  s.lastReadAt ?? '', s.projectId ?? '', s.excludeFromDossiers ? '1' : '',
  s.notificationsMuted ? '1' : '', (s.tags ?? []).join(','), s.taskId ?? '', s.origin,
].join('|');

function keepIfSame(prev: Session[], next: Session[]): Session[] {
  if (prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    if (sessionFingerprint(prev[i]) !== sessionFingerprint(next[i])) return next;
  }
  return prev;
}

// Отказ «Нового чата» (W3-F2b, дефект 05.11): до фикса onNew лишь запускал createNew(),
// не глядя на исход — rejection createChatWithContextPersona (например no_project_persona) оставался
// необработанным, в UI тишина. Теперь — тост с текстом сервера, как в handleCreateSession
// (WorkspacePage): пользователь видит, почему чат не создался.
export function reportNewChatError(e: unknown): void {
  showToast('Новый чат', e instanceof Error ? e.message : 'Не удалось создать чат');
}

export function SessionList({ project, activeSession, onSelect, onSessionUpdated, onSessionsChanged, onSessionsListChanged, onCleared, onActiveDeleted, isMobile = false, workflowRunningFor, onTagsReorder, onAddToWall, onSubjectsChanged }: Props) {
  // «Сохранить в заметки» доступно только при включённой подсистеме заметок — иначе
  // кнопка/пункт в ChatCard уйдёт в архив не сохранённой, а карточка не получит
  // ссылку SummaryNoteId (часть пункта меню «Сохранить в заметки» в ChatCard).
  const notesOn = useSubsystem('notes');
  const online = useOnline();
  // Видимость выбора движка (H5F): per-user флаг 'alternate-harnesses' — ряд под
  // тулбаром и ключ в запросе создания появляются только у тестовых пользователей
  const harnessPickVisible = useHarnessPickVisible();
  // История чата под курсором едет до клика — открытие обходится без спиннера
  const warmHover = useHoverWarm();
  // Подписка на стор персон — перерисоваться, когда список подгрузится (аватары сессий персон)
  usePersonasVersion();
  // Подписка на стор механик — перерисовать список при запуске новой механики
  useLastMechanicVersion();
  const personas = usePersonas();
  const [sessions, setSessions] = useState<Session[]>([]);
  // Список приехал с сервера хотя бы раз. До этого о числе чатов молчим: пустой
  // стартовый массив — не «чатов нет», а «ещё не знаем», и владелец, который по
  // этому числу решает показывать ли панель, схлопнул бы её сразу после открытия
  const [loaded, setLoaded] = useState(false);
  // Для какого проекта приехал последний свежий список: при смене проекта sessions ещё
  // держат чаты старого, и память свёрнутых веток нового проекта чистилась бы по ним
  const [loadedProjectId, setLoadedProjectId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  // Удаление в полёте: спиннер кнопки и замок от двойного тапа (M2-B3 — подтверждение
  // вводом имени, запрос один на подтверждение)
  const deleteBusyRef = useRef(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // Карточка под курсором — на ней показываем действия (на тач-устройствах hover нет, там действия видны всегда)
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // Раскрытая свайпом карточка (мобильная раскладка) — как в глобальном ChatList:
  // одна максимум, закрывается скроллом/открытием другой
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  // «Новый» блокируется на время запроса (R-W4-FB3): пока идёт создание, повторный клик
  // не заводит второй чат, а кнопка в тулбаре стоит с loading. Тот же порядок, что в
  // ChatsPage (newChat): ранний выход по creating → setCreating(true) → снятие в finally
  const [creating, setCreating] = useState(false);
  const initializedRef = useRef(false);
  // Свежие activeSession/onSelect для обработчика chat_deleted (realtime-подписка живёт дольше рендера)
  const activeRef = useRef(activeSession);
  useEffect(() => { activeRef.current = activeSession; }, [activeSession]);
  const onSelectRef = useRef(onSelect);
  useEffect(() => { onSelectRef.current = onSelect; });
  const onClearedRef = useRef(onCleared);
  useEffect(() => { onClearedRef.current = onCleared; });
  const onActiveDeletedRef = useRef(onActiveDeleted);
  useEffect(() => { onActiveDeletedRef.current = onActiveDeleted; });

  // Значок «правки чата не зафиксированы в git». Стор подключаем сами: список живёт не
  // только в мастерской (WorkspacePage уже зовёт ensureGit), но и на Стене, где git
  // мог не понадобиться никому. Вызов идемпотентен — повторный ничего не грузит.
  // Ребёнок git не опрашивает: GitController без [ChildAllowed] (решение 77), а на
  // телефоне боковая панель с вкладкой «Чаты» в DOM и у ребёнка (X-W4-57) — без гейта
  // список звал /git/status при каждом открытии и получал 403. Тот же гейт и тот же
  // источник признака (Me.isChild из defaultPersona), что в useGitChip/FileExplorer (X-W4-37).
  const me = useMe();
  useEffect(() => { if (me.isChild) return; ensureGit(project.id); }, [project.id, me.isChild]);
  const { dirtySessionIds } = useGitState(project.id);
  // Признак наследуется вверх по ветке: родитель отвечает за работу потомков, иначе
  // свёрнутая (или просто длинная) ветка прятала бы незафиксированные правки. Считаем
  // по ПОЛНОМУ списку чатов, а не по отфильтрованному: предок, скрытый фильтром, всё
  // равно остаётся звеном цепочки к видимому прародителю. Работает во всех режимах
  // списка — иерархия лежит в данных и без включённого режима «Иерархия»
  const dirtyBranchIds = useMemo(
    () => (dirtySessionIds ? withAncestors(sessions, dirtySessionIds) : undefined),
    [dirtySessionIds, sessions],
  );

  // === Реестр общих тегов проекта ===
  // Optimistic state поверх project.tagRegistry: reorder/создание видны сразу, ответ
  // PUT (с нормализованным order) заменяет state; владелец может подхватить через
  // onTagsReorder и обновить project — тогда sync-эффект применит ту же правку.
  const [registry, setRegistry] = useState<ProjectTag[]>(() => project.tagRegistry ?? []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация оптимистичного реестра тегов с project.tagRegistry
  useEffect(() => { setRegistry(project.tagRegistry ?? []); }, [project.id, project.tagRegistry]);
  // Открытое меню маркировки: чат + якорь кнопки (fixed-позиция, скролл списка закрывает)
  const [tagMenu, setTagMenu] = useState<{ sessionId: string; anchor: DOMRect } | null>(null);

  const persistRegistry = (next: ProjectTag[]) => {
    const prev = registry;
    setRegistry(next);
    api.projects.updateTags(project.id, next)
      .then(p => {
        const fresh = p.tagRegistry ?? next;
        setRegistry(fresh);
        onTagsReorder?.(fresh);
      })
      .catch(() => setRegistry(prev));
  };

  // Перестановка тега в реестре кнопками ▲▼ у заголовка секции (бэк нормализует order
  // по позиции массива — достаточно переставить элементы)
  // TODO: HTML5 drag-and-drop секций (по макету — drag-handle слева от заголовка)
  const moveTag = (tag: ProjectTag, dir: -1 | 1) => {
    const i = registry.findIndex(t => t.name.toLowerCase() === tag.name.toLowerCase());
    const j = i + dir;
    if (i < 0 || j < 0 || j >= registry.length) return;
    const next = [...registry];
    [next[i], next[j]] = [next[j], next[i]];
    persistRegistry(next.map((t, idx) => ({ ...t, order: idx })));
  };

  // Записать теги чата: optimistic в список (и активную сессию владельца), PUT, откат при сбое
  const setSessionTags = (s: Session, tags: string[]) => {
    const prevTags = s.tags ?? [];
    const optimistic = { ...s, tags };
    setSessions(prev => prev.map(x => (x.id === s.id ? optimistic : x)));
    if (activeSession?.id === s.id) onSessionUpdated?.(optimistic);
    api.sessions.update(project.id, s.id, { tags })
      .then(updated => handleSessionUpdated(updated))
      .catch(() => {
        setSessions(prev => prev.map(x => (x.id === s.id ? { ...x, tags: prevTags } : x)));
      });
  };

  // Переименование из карточки списка: ответ раскладывается тем же путём, что и теги —
  // в список и (если чат открыт) владельцу, чтобы шапка панели не отстала
  const renameSession = (s: Session, name: string) =>
    api.sessions.update(project.id, s.id, { name }).then(updated => handleSessionUpdated(updated)).catch(e => {
      if (isNotChatAuthorError(e)) showToast('Переименование', (e as Error).message, 'info');
      throw e;
    });

  const toggleTag = (s: Session, name: string) => {
    const tags = s.tags ?? [];
    const has = tags.some(t => t.toLowerCase() === name.toLowerCase());
    setSessionTags(s, has ? tags.filter(t => t.toLowerCase() !== name.toLowerCase()) : [...tags, name]);
  };

  // Новый тег из меню маркировки: в реестр (цвет — следующий из палитры по кругу)
  // и сразу на чат. Пустой реестр — нормальный старт, первый тег создаётся здесь.
  const createTag = (s: Session, name: string) => {
    const color = GROUP_COLORS[registry.length % GROUP_COLORS.length];
    persistRegistry([...registry, { name, order: registry.length, color }]);
    if (!(s.tags ?? []).some(t => t.toLowerCase() === name.toLowerCase())) {
      setSessionTags(s, [...(s.tags ?? []), name]);
    }
  };

  // === Темы чатов проекта ===
  // Реестр — оптимистичный state поверх project.subjectRegistry: ответ PUT заменяет его
  // целиком. DTO проекта у владельца обновляется редко, поэтому
  // реестр перечитывается сам: при монтировании, на конце прохода разбора и когда опрос
  // принёс тему, которой в реестре нет (модель завела её фоном)
  const [subjects, setSubjects] = useState<ProjectSubject[]>(() => project.subjectRegistry ?? []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- синхронизация оптимистичного реестра тем с project.subjectRegistry
  useEffect(() => { setSubjects(project.subjectRegistry ?? []); }, [project.id, project.subjectRegistry]);
  // Поколение записей реестра: применяется только ответ последнего запроса (PUT или
  // перечитывания) — ответы, пришедшие не по порядку, не откатывают экран назад
  const subjectsGenRef = useRef(0);
  // PUT реестра в полёте: его ответ и есть свежий реестр, перечитывание ему не нужно
  const subjectsPutsRef = useRef(0);
  // Перечитывание не спорит с записью через очередь (M2-B3д-5): ответ GET, ушедший
  // до полёта PUT, старее общего источника очереди и не затирает его (remember).
  // Поколение записей снимается при отправке GET (M2-B3д-6, блокер): медленный
  // ответ, пришедший после PUT другого входа, экран обновить может, а базой
  // следующей записи — нет
  const reloadSubjects = () => {
    if (subjectsPutsRef.current > 0 || subjectsWriteInFlight(project.id)) return;
    const gen = ++subjectsGenRef.current;
    const sentGen = subjectRegistryWriteGen(project.id);
    api.projects.subjects.list(project.id)
      .then(r => {
        if (gen !== subjectsGenRef.current) return;
        setSubjects(r);
        rememberSubjectRegistry(project.id, r, sentGen);
      })
      .catch(() => {});
  };
  // Эффекты ниже живут на весь project.id — зовут свежую версию через ref
  const reloadSubjectsRef = useRef(reloadSubjects);
  useEffect(() => { reloadSubjectsRef.current = reloadSubjects; });
  // Неизвестные subjectId, по которым уже перечитывали (висячий id не гоняет петлю), и
  // таймер дебаунса: несколько поводов подряд — одно перечитывание
  const triedSubjectIdsRef = useRef(new Set<string>());
  const subjectReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const genRef = subjectsGenRef;
    const timerRef = subjectReloadTimerRef;
    triedSubjectIdsRef.current = new Set();
    reloadSubjectsRef.current();
    const off = onSubjectRunFinished(pid => { if (pid === project.id) reloadSubjectsRef.current(); });
    return () => {
      off();
      // Ответ ушедшего проекта в реестр нового не ляжет
      genRef.current++;
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    };
  }, [project.id]);
  useEffect(() => {
    if (subjectReloadTimerRef.current) return;
    if (!needsRegistryReload(sessions, subjects, triedSubjectIdsRef.current)) return;
    subjectReloadTimerRef.current = setTimeout(() => {
      subjectReloadTimerRef.current = null;
      reloadSubjectsRef.current();
    }, SUBJECT_RELOAD_DEBOUNCE_MS);
  }, [sessions, subjects]);
  // Переносы чатов, чей PUT ещё в полёте (или ответил, но опросы, ушедшие до ответа, ещё
  // не вернулись): опрос накладывает их поверх своего ответа. pollNoRef — номер последнего
  // ушедшего опроса
  const pendingMovesRef = useRef(new Map<string, PendingSubjectMove>());
  const pollNoRef = useRef(0);
  // Номер последнего ПРИМЕНЁННОГО опроса: ответ опроса, ушедшего раньше, но вернувшегося
  // позже, отбрасывается (takeFreshPoll)
  const appliedPollNoRef = useRef(0);
  const applyPoll = useCallback((pollNo: number, list: Session[]) => {
    if (!takeFreshPoll(appliedPollNoRef, pollNo)) return;
    prunePendingMoves(pendingMovesRef.current, pollNo);
    setSessions(prev => keepIfSame(prev, overlayPendingMoves(list, pendingMovesRef.current)));
  }, []);
  // Открытый выбор темы: чат + якорь (fixed-позиция, как у меню тегов)
  const [subjectMenu, setSubjectMenu] = useState<{ sessionId: string; anchor: DOMRect } | null>(null);
  const subjectTarget = subjectMenu ? sessions.find(x => x.id === subjectMenu.sessionId) : undefined;
  const [renameSubject, setRenameSubject] = useState<ProjectSubject | null>(null);
  const [deleteSubject, setDeleteSubject] = useState<ProjectSubject | null>(null);
  // Секция, принявшая чат, коротко мигает — иначе на длинном списке чат «пропадает» из-под пальца
  const [flashSubject, setFlashSubject] = useState<string | null>(null);
  const flashSection = (key: string) => {
    setFlashSubject(key);
    window.setTimeout(() => setFlashSubject(k => (k === key ? null : k)), LIST_FLASH_MS);
  };

  // Запись реестра: оптимистично, ответ PUT — правда, сбой — откат и тост. Любая ручная
  // правка темы модели переводит её в human — ✦ снимаем сразу
  // Отказ (400 «Тема не найдена», дубль) значит, что локальный реестр разошёлся с
  // сервером — после отката перечитываем его
  // PUT уходит через очередь проекта (M2-B3д-5, блокер 3): база правок строится
  // buildEdits в момент отправки по общему источнику — ответу предыдущей записи
  // через очередь (вдруг между кликом и отправкой ответил PUT другого входа).
  // localBase — локальный реестр отрисовки, для первой операции в сессии
  const persistSubjects = (optimistic: ProjectSubject[], buildEdits: (base: ProjectSubject[]) => ProjectSubjectEdit[]) => {
    const prev = subjects;
    const gen = ++subjectsGenRef.current;
    subjectsPutsRef.current++;
    setSubjects(optimistic);
    return replaceSubjectsSerial(project.id, buildEdits, subjects)
      .then(fresh => {
        subjectsPutsRef.current--;
        if (gen === subjectsGenRef.current) setSubjects(fresh);
        // M2-B3д-5 (блокер 1): ответ уходит владельцу — prop проекта обновляется у
        // всех входов (шапка, сегмент): следующий PUT не перестроит серверный
        // реестр без темы, созданной здесь из списка
        onSubjectsChanged?.(fresh);
        return fresh;
      })
      .catch((e: unknown) => {
        subjectsPutsRef.current--;
        if (gen === subjectsGenRef.current) setSubjects(prev);
        showToast('Темы', e instanceof Error ? e.message : 'Не удалось сохранить темы', 'info');
        reloadSubjects();
        throw e;
      });
  };
  const doRenameSubject = (t: ProjectSubject, name: string) =>
    persistSubjects(subjects.map(s => (s.id === t.id ? { ...s, name, createdBy: 'human' as const } : s)),
      base => renameEdits(base, t.id, name))
      .then(() => undefined);
  const doMoveSubject = (t: ProjectSubject, dir: -1 | 1) => {
    const edits = moveEdits(subjects, t.id, dir);
    if (!edits) return;
    const orderOf = new Map(edits.map(e => [e.id, e.order ?? 0]));
    persistSubjects(subjects.map(s => {
      const order = orderOf.get(s.id) ?? s.order;
      return order === s.order ? s : { ...s, order, createdBy: 'human' as const };
    }), base => {
      // База отправки могла измениться (ответ PUT другого входа): перестановка
      // считается от неё; на чужом краю перестановка невозможна — отказ с тостом
      const fresh = moveEdits(base, t.id, dir);
      if (!fresh) throw new Error('Порядок тем изменился — обновите список');
      return fresh;
    }).catch(() => {});
  };
  const doDeleteSubject = (t: ProjectSubject) =>
    persistSubjects(subjects.filter(s => s.id !== t.id), base => removeEdits(base, t.id))
      .then(() => undefined).catch(() => {});

  // Перенос чата: оптимистично в список (и владельцу), ответ — сессия с сервера. Пока PUT
  // в полёте, опрос не возвращает старую тему (pendingMovesRef); отказ (тему снесла
  // уборка прохода) — откат, тост и перечитывание реестра, чтобы тема-призрак ушла из выбора
  const moveChatSubject = (s: Session, body: { subjectId: string | null } | { release: true }) => {
    const patch: PendingSubjectMove['patch'] = 'release' in body
      ? { subjectId: null, subjectSource: null }
      : { subjectId: body.subjectId, subjectSource: 'human' };
    // Двойной тап — одна запись (M2-B3): тот же перенос того же чата уже в полёте.
    // Другой выбор не гасится: он замещает полёт, и гард own() ниже останавливает
    // ответ ушедшего заказа — его поздний ответ строку не меняет
    const prev = pendingMovesRef.current.get(s.id);
    if (prev && prev.settledAt == null
      && prev.patch.subjectId === patch.subjectId
      && prev.patch.subjectSource === patch.subjectSource) return;
    const optimistic: Session = { ...s, ...patch };
    const move: PendingSubjectMove = { patch };
    pendingMovesRef.current.set(s.id, move);
    // Завершение трогает только СВОЙ перенос: более поздний перенос того же чата остаётся
    const own = () => pendingMovesRef.current.get(s.id) === move;
    setSessions(prev => prev.map(x => (x.id === s.id ? optimistic : x)));
    flashSection(('subjectId' in body && body.subjectId) || NO_SUBJECT_KEY);
    api.projects.subjects.moveSession(project.id, s.id, body)
      // Успех: перенос держится, пока не вернётся опрос, ушедший ПОСЛЕ ответа PUT, —
      // ответ опроса, ушедшего раньше, принёс бы старую тему
      .then(updated => { if (own()) move.settledAt = pollNoRef.current; handleSessionUpdated(updated); })
      .catch((e: unknown) => {
        // Отказ: откат к исходной теме — старые опросы несут её же, держать нечего
        if (own()) pendingMovesRef.current.delete(s.id);
        setSessions(prev => prev.map(x => (x.id === s.id ? s : x)));
        showToast('Тема чата', e instanceof Error ? e.message : 'Не удалось перенести чат', 'info');
        reloadSubjects();
      });
  };
  // Новая тема из выбора: заводится и сразу принимает чат. Отказ НЕ гасим
  // (M2-B3д-2, блокер 2): промис уходит телу выбора — оно покажет тост с серверным
  // текстом и сохранит ввод; выбор закрывается только успехом (тот же контракт,
  // что у сегмента и шапки). persistSubjects при отказе сам откатывает реестр.
  // Соответствие созданной темы — по id из результата replace, не по дословному
  // имени (M2-B3д-3, блокер К4): серверный санитайзер перерисовывает имя
  // («Работа!» → «Работа»), find по имени не находил тему — чат оставался на
  // месте, а выбор закрывался «успехом»; при отсутствии соответствия
  // createdSubjectOrThrow бросает — выбор не закрывается и ввод не теряется.
  // База (M2-B3д-5, блокер 3): строится в момент отправки по общему источнику
  // очереди; соответствие созданной темы считается от ТОЙ ЖЕ базы (baseUsed),
  // а не от отрисовочной копии клика — её стёр бы ответ PUT другого входа
  const createSubjectFor = (s: Session, name: string): Promise<unknown> => {
    let baseUsed: ProjectSubject[] = subjects;
    return persistSubjects(subjects, base => { baseUsed = base; return addEdits(base, name); })
      .then(fresh => { moveChatSubject(s, { subjectId: createdSubjectOrThrow(fresh, baseUsed).id }); });
  };

  useEffect(() => { if (loaded) onSessionsChanged?.(sessions.length); }, [loaded, sessions.length, onSessionsChanged]);
  // Полный список сессий прокидывается владельцу для плашки «Ветка от …»: при любом
  // изменении списка (загрузка, удаление, realtime-обновление) ChatPanel выше должен
  // знать, жив ли оригинал ветки. До первой загрузки дёргать бессмысленно — владелец
  // сам отличит «пусто, потому что ещё не приехало» по отсутствию источника
  // (загружать отдельно api.sessions.list ради этого он не должен: явный запрет постановки)
  // eslint-disable-next-line react-hooks/set-state-in-effect -- прокидывание списка наверх, не локальный setState
  useEffect(() => { if (loaded) onSessionsListChanged?.(sessions); }, [loaded, sessions, onSessionsListChanged]);

  // «Приватный чат» (W4-FB3): выбор есть только там, где приватность имеет смысл и где
  // чат создавать можно: общий проект (isSharedProject), владелец и редактор
  // (canCreateChats). Читателю «Новый» скрыт и так (hideNew), в обычном проекте — нет
  const privateAllowed = isSharedProject(project) && canCreateChats(project);

  // Реф id текущего проекта (H5F, ChoiceRace): поздний ответ создания после переключения
  // на другой проект не должен открывать чат ушедшего проекта
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  // opts.private (W4-FB3): приватный чат общего проекта — тот же путь создания (W4-FB1),
  // тот же путь обновления списка и открытия.
  // Блок на время запроса (R-W4-FB3): повторный вызов, пока creating=true, ничего не
  // создаёт (null); ответ или отказ снимают блок в finally — текст отказа уходит
  // вызывающему через reportNewChatError. Ответ после размонтирования — setState на
  // несмонтированном дереве в React no-op, наружу ничего не летит.
  // Движок (H5F): ось отдельно от модели — выбранный черновик области, только при
  // включённом флаге 'alternate-harnesses' (иначе ключа в запросе нет вовсе)
  const createNew = async (opts?: { private?: boolean }): Promise<Session | null> => {
    if (creating) return null;
    setCreating(true);
    const scopeKey = harnessScopeKey(project.id);
    try {
      // Чат создаётся от лица дефолт-персоны проекта; режим не передаём — серверное
      // умолчание (AcceptEdits). Ключ движка (H5F) в opts попадает только когда есть:
      // без флага pickHarnessRequestKey даёт null — форма вызова прежняя (образец W4-FB1:
      // «без флага поля нет вовсе»)
      const harnessKey = pickHarnessRequestKey(project.id);
      const s = await singleFlightCreate(scopeKey, () =>
        createChatWithContextPersona(project, { private: opts?.private, ...(harnessKey ? { harnessKey } : {}) }));
      // Сверка черновика и текущего проекта: поздний ответ после переключения — отбрасываем
      if (!isHarnessScopeCurrent(scopeKey) || projectIdRef.current !== project.id) return null;
      // Чужую (глобальную) сессию в список этого проекта не добавляем — поллинг сам синхронит
      if (s.projectId === project.id) setSessions(prev => [s, ...prev]);
      onSelect(s);
      return s;
    } finally {
      setCreating(false);
    }
  };

  // Загрузка и поллинг сессий
  useEffect(() => {
    initializedRef.current = false;
    // Ответ ушедшего проекта не должен лечь в список нового
    let cancelled = false;
    let freshArrived = false;

    // Прошлый ответ из офлайн-кэша рисуем сразу, не дожидаясь сервера: иначе при входе в
    // проект список стоял с одним открытым чатом, пока свежий ответ ехал по сети. Свежий
    // список заменяет кэш целиком; empty-состояния и автовыбор ждут именно его (loaded)
    // Ключ кэша — общий с пассивным кэшем request(): offline:<owner>:<url>.
    // Без владельца кэша нет — читать нечего.
    const cacheKey = passiveCacheKey(`/projects/${project.id}/sessions`);
    const cachedPromise = cacheKey === null
      ? Promise.resolve(undefined)
      : idbGet<Session[]>(cacheKey).catch(() => undefined);
    cachedPromise.then(cached => {
      if (cancelled || freshArrived || !Array.isArray(cached?.data)) return;
      const fromCache = cached.data;
      // Чат, подложенный до кэша (открытый, в т.ч. только что созданный), не теряем
      setSessions(prev => [...prev.filter(p => !fromCache.some(c => c.id === p.id)), ...fromCache]);
      // Замер L1 (разрез §6.4): момент применения пассивного кэша — фаза cached-first
      performance.mark('cpw2:sessions-cached-applied');
    }).catch(() => { /* кэш недоступен — ждём сервер */ });

    const init = async () => {
      // Замер L1: старт первичного запроса списка (фаза list: request→apply)
      performance.mark('cpw2:sessions-request-start');
      // Офлайн без кэша — список недоступен, выходим без выбора
      const list = await listProjectSessions(project.id).catch(() => null);
      if (!list || cancelled) return;
      freshArrived = true;
      setSessions(list);
      setLoaded(true);
      setLoadedProjectId(project.id);
      // Замер L1: свежий ответ применён к состоянию списка
      performance.mark('cpw2:sessions-fresh-applied');
      performance.measure('cpw2:sessions-fresh', 'cpw2:sessions-request-start', 'cpw2:sessions-fresh-applied');
      if (!initializedRef.current) {
        initializedRef.current = true;
        // Автовыбор первого чата, если он есть. Пустой список чат НЕ создаём —
        // центр показывает пустое состояние с кнопкой «Новый чат» (создание только по клику).
        // Читаем через ref-зеркала: эффект живёт на весь project.id, пропсы за это время свежие.
        // Автовыбор — только чаты, видимые под фильтрами списка: архивные (архивация
        // не двигает UpdatedAt, и заархивированный последним стоит первым) и скрытые
        // фильтрами (напр., выполненные задачи) в списке нет — открытым в центре
        // такой чат висел бы призраком.
        const isVisible = matchChatFilter(loadChatFilters(project.id));
        const live = list.filter(s => !s.archivedAt && isVisible(s));
        if (!activeRef.current && live.length > 0) {
          onSelectRef.current(live[0], undefined, true);
        }
      }
    };

    init();
    // Пауза на скрытой вкладке + догон при возврате: час фоновых агентов не должен
    // жечь CPU/сеть опросом списка (см. lib/visiblePoll). Применяем через applyPoll:
    // дерево/свёрнутые ветки и pending-переносы origin учитываются, keepIfSame — внутри
    const refresh = () => {
      const pollNo = ++pollNoRef.current;
      listProjectSessions(project.id)
        .then(list => { if (!cancelled) applyPoll(pollNo, list); })
        .catch(() => {});
    };
    const stop = startVisiblePoll(refresh, SESSIONS_POLL_MS);
    // Конец хода двигает updatedAt (на нём стоят непрочитанность и порядок списка), а
    // status_changed его не несёт. Раньше это подбирал 5-секундный опрос; теперь опрос
    // редкий, а переход в «простой» перечитывает список сам (пачка событий — один запрос)
    const [onTurnEnd, disposeTurnEnd] = throttleRefetch(refresh, TURN_END_REFETCH_GAP_MS);
    const offTurnEnd = onMessage(msg => {
      if (msg.type !== 'status_changed') return;
      if (msg.status === 'active' || msg.status === 'error' || msg.status === 'finished' || msg.status === 'orphaned') onTurnEnd();
    });
    return () => { cancelled = true; stop(); offTurnEnd(); disposeTurnEnd(); };
  }, [project.id, applyPoll]);

  // Подписка на статусы в реальном времени. Членство в project-группе держит WorkspacePage.
  useEffect(() => {
    let mounted = true;

    // Переподключение — рефетчим статусы (могли пропустить status_changed).
    // Отписку храним и зовём в cleanup: иначе колбэк живёт после unmount (утечка)
    const offReconnected = onReconnected(() => {
      if (!mounted) return;
      const pollNo = ++pollNoRef.current;
      listProjectSessions(project.id).then(list => {
        if (mounted) applyPoll(pollNo, list);
      }).catch(() => {});
    });

    const unsub = onMessage(msg => {
      if (!mounted) return;
      // Сессия удалена на сервере (в т.ч. авто-удаление временной) — убираем из списка;
      // если была открыта — переключаемся на первую оставшуюся ВИДИМУЮ: те же фильтры,
      // что у соседа при архивации — архивный или скрытый фильтром чат открылся бы призраком
      if (msg.type === 'chat_deleted') {
        forgetChatContextOnDeleted(msg);
        // Обновитель под StrictMode вызывается дважды с тем же prev — реакцию на
        // удаление активного чата ставим в очередь один раз на событие
        let reacted = false;
        setSessions(prev => {
          const updated = prev.filter(s => s.id !== msg.sessionId);
          if (!reacted && activeRef.current?.id === msg.sessionId) {
            reacted = true;
            const handler = onActiveDeletedRef.current;
            // Удалённого в updated уже нет — chatNeighborForArchive отдаёт первый живой видимый
            const neighbor = chatNeighborForArchive(updated, msg.sessionId, matchChatFilter(loadChatFilters(project.id)));
            if (handler) queueMicrotask(() => handler(neighbor));
            else if (neighbor) queueMicrotask(() => onSelectRef.current(neighbor, undefined, true));
            // Удалён последний активный чат — сбрасываем в пустое состояние
            else queueMicrotask(() => onClearedRef.current?.());
          }
          return updated;
        });
        return;
      }
      // Смена статуса задачи (task_changed) меняет признак «Готово» у её чата-исполнителя:
      // taskDone не приходит в status_changed — обновляем по полному Task из события.
      if (msg.type === 'task_changed') {
        const t = msg.task;
        const done = msg.action !== 'deleted' && t.status === 'done';
        setSessions(prev => {
          let changed = false;
          const next = prev.map(s => {
            if (s.taskId !== t.id || s.taskDone === done) return s;
            changed = true;
            return { ...s, taskDone: done };
          });
          return changed ? next : prev;
        });
        return;
      }
      // Чат переименован моделью (авто-заголовок или «Обновить название») — правим имя
      // и значок в списке сразу, а не ждём поллинга через 5с
      if (msg.type === 'chat_renamed') {
        setSessions(prev => prev.map(s =>
          s.id === msg.sessionId
            ? { ...s, name: msg.name, topic: msg.topic ?? s.topic }
            : s
        ));
        return;
      }
      // Чат убран/возвращён из архива на другом клиенте/устройстве: рефетчим
      // конкретный чат и кладём обновление в список — иначе archived-флаг
      // залежался бы до следующего тика поллинга (5с) и карточка висела бы
      // в списке, уже уйдя в архив. Локальная мутация из ChatCard идёт через
      // handleArchive и СИЛЬНЕЕ этого refetch (обновляет state синхронно, до
      // прихода события). Форма — как в ChatsPage и wallStore
      if (msg.type === 'chat_archived' && msg.sessionId) {
        api.chats.get(msg.sessionId)
          .then(updated => setSessions(prev => prev.map(s => s.id === updated.id ? { ...s, ...updated } : s)))
          .catch(() => { /* чат ушёл из набора или офлайн — ignore */ });
        return;
      }
      // Чат стал приватным (S2d-F2): сервер снял чужие соединения с группы чата и лишь
      // потом послал это в project-группу — после события чужой клиент не получит ни
      // одного события чата. Различение — по ответу GET, он сильнее локальной копии:
      // автору чат виден (200 с privateToUserId — значок тумблера обновляется), неавтору
      // 404 — чат больше не виден ни id, ни названием: убираем из списка, открытый
      // уводим на соседа (тот же механизм, что у chat_deleted) с нейтральным сообщением.
      // Ревизия истории чата в офлайн-кеше снимается в обоих случаях: после смены
      // видимости прежняя запись незначима (см. forgetChatRevision).
      if (msg.type === 'chat_visibility_changed' && msg.sessionId) {
        void forgetChatRevision(project.id, msg.sessionId);
        api.chats.get(msg.sessionId)
          .then(updated => setSessions(prev => prev.map(s => s.id === updated.id ? { ...s, ...updated } : s)))
          .catch((e: unknown) => {
            // 404 — «чата для тебя больше нет» (он приватный): убираем. Другой сбой
            // (офлайн) — список не трогаем: на реконнекте он перечитается сам
            if ((e as { status?: number })?.status !== 404) return;
            let reacted = false;
            setSessions(prev => {
              const remaining = prev.filter(s => s.id !== msg.sessionId);
              if (!reacted && activeRef.current?.id === msg.sessionId) {
                reacted = true;
                const handler = onActiveDeletedRef.current;
                const neighbor = chatNeighborForArchive(remaining, msg.sessionId, matchChatFilter(loadChatFilters(project.id)));
                if (handler) queueMicrotask(() => handler(neighbor));
                else if (neighbor) queueMicrotask(() => onSelectRef.current(neighbor, undefined, true));
                else queueMicrotask(() => onClearedRef.current?.());
              }
              return remaining;
            });
            showToast('Видимость чата', 'Чат стал приватным — вы его больше не видите', 'info');
          });
        return;
      }
      if (msg.type !== 'status_changed') return;
      setSessions(prev => prev.map(s =>
        s.id === msg.sessionId
          ? {
              ...s,
              status: msg.status as Session['status'],
              ...(msg.lastMessage !== undefined && { lastMessage: msg.lastMessage }),
              ...(msg.messageCount !== undefined && msg.messageCount > 0 && { messageCount: msg.messageCount }),
            }
          : s
      ));
    });

    return () => {
      mounted = false;
      unsub();
      offReconnected();
    };
  }, [project.id, applyPoll]);

  // Если активную сессию отредактировали из шапки чата — подхватываем название/модель,
  // не затирая статус, который приходит по realtime. Режим — тоже: changeMode обновляет
  // activeSession напрямую, а список иначе узнал бы о нём только поллингом (5с), и быстрый
  // уход-возврат в чат откатывал бы режим в UI к прежнему (объект из списка устарел).
  // Если активной сессии ещё нет в списке
  // (создана из пустого состояния в центре, мимо SessionList) — добавляем её сразу,
  // не дожидаясь 5-секундного поллинга.
  useEffect(() => {
    if (!activeSession) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- подхват правок активной сессии в список, не дожидаясь поллинга
    setSessions(prev => {
      const cur = prev.find(s => s.id === activeSession.id);
      if (cur) {
        // Нечего подхватывать: копия в списке уже держит те же имя/модель/режим.
        // Новый массив на каждое открытие чата перечислял бы весь список —
        // производные и дерево (L3: от этого и нужны точные счётчики пересчётов).
        if (cur.name === activeSession.name && cur.model === activeSession.model && cur.mode === activeSession.mode) return prev;
        return prev.map(s =>
          s.id === activeSession.id ? { ...s, name: activeSession.name, model: activeSession.model, mode: activeSession.mode } : s
        );
      }
      // Чужую (глобальную) сессию в список этого проекта не добавляем
      return activeSession.projectId === project.id ? [activeSession, ...prev] : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- сужение до полей осознанно: эффект зовёт setSessions, и зависимость от всего объекта activeSession дала бы цикл
  }, [activeSession?.id, activeSession?.name, activeSession?.model, activeSession?.mode, project.id]);

  const handleSessionUpdated = (updated: Session) => {
    setSessions(prev => prev.map(s => s.id === updated.id ? { ...s, ...updated } : s));
    if (activeSession?.id === updated.id) onSessionUpdated?.(updated);
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    // Кнопка удаления скрыта офлайн, но сеть могла упасть между показом и кликом —
    // защищаемся от unhandled rejection и не закрываем диалог при сбое
    try {
      await api.sessions.delete(project.id, deleteTarget.id);
    } catch (e) {
      if (isNotChatAuthorError(e)) showToast('Удаление чата', (e as Error).message, 'info');
      setDeleteTarget(null);
      return;
    }
    const updated = sessions.filter(s => s.id !== deleteTarget.id);
    setSessions(updated);
    setDeleteTarget(null);
    if (activeSession?.id === deleteTarget.id) {
      if (updated.length > 0) {
        onSelect(updated[0], undefined, true);
      } else {
        // Удалён последний чат — не создаём новый автоматически, показываем
        // пустое состояние с кнопкой (создание только по клику).
        onCleared?.();
      }
    }
  };

  // === Архив чата (режим «Архивные» этого же списка) ===
  // Чат ПРЯЧЕТСЯ, а не удаляется: история и claudeSessionId целы. Признак архива
  // производный (ArchivedAt/UpdatedAt) — на клиенте его не вычисляем, кладём в
  // список ответ сервера как есть. 409 «в чате идёт ход» показываем ровно тем
  // текстом, что прислал бэкенд: он называет причину точнее нашей обёртки.
  const handleArchive = async (s: Session, archived: boolean) => {
    try {
      handleSessionUpdated(await archiveApi.setArchived(s.id, archived));
    } catch (e) {
      showToast('Архив', e instanceof Error ? e.message : 'Не удалось изменить архив', 'info');
    }
  };

  // «Сохранить в заметки» — существующий POST /api/sessions/{id}/summary. В ответе
  // приходит заметка, а SummaryNoteId сервер проставляет самой сессии: перечитываем
  // чат, иначе карточка покажет первые строки заметки только после поллинга (5с).
  const handleSaveAsNote = async (s: Session) => {
    try {
      await saveArchiveSessionAsNote(s.id);
      showToast('Сохранение в заметки', 'Заметка создана', 'info');
      const fresh = await api.chats.get(s.id).catch(() => null);
      if (fresh) handleSessionUpdated(fresh);
    } catch (e) {
      showToast('Сохранение в заметки', e instanceof Error ? e.message : 'Не удалось сохранить в заметки', 'info');
    }
  };

  // === Фильтры и оси списка чатов ===
  // Фильтры + оси вида (groupBy/sortOrder) — единый state, персистится в localStorage
  // отдельно для каждого проекта (scope = project.id). Список всегда деревом: ось
  // hierarchy в сторе осталась ради совместимости записей и здесь не читается
  const { filters, patch } = useChatFilters(project.id);
  const { sortOrder } = filters;
  // Режим «Фичи»: фасет по индексу фич.
  // Индекс фич проекта — источник правды (бэк считает bucket/порядок/членство/ключевой
  // чат), фронт только показывает
  const groupByOptions = featureGroupByOptions(true);
  // groupBy из хранилища может быть недоступен этому списку (например, 'subjects').
  // Клампим к опциям — как 'subjects' в глобальном списке
  // (ChatList.tsx) — иначе ни одна ветка рендера не сработала бы. Хранилище не
  // перезаписываем: первый явный выбор пользователя всё починит сам.
  const groupBy: ChatGroupBy = groupByOptions.includes(filters.groupBy) ? filters.groupBy : 'days';
  const subjectsMode = groupBy === 'subjects';
  const subjectRun = useSubjectRun(project.id, subjectsMode);
  const featuresMode = groupBy === 'features';
  const featuresIndex = useFeaturesIndex(project.id);
  // Готов ли срез проекта (живой или из кэша последнего ответа): «фич нет» отличается
  // от «ещё не загружено». До готовности экран рисует строку загрузки, а не «Без фичи».
  const featuresReady = useFeaturesIndexReady(project.id);
  // Ключевые чаты индекса (feature.keySessionId) — исключение из свёртки родительской
  // ветки (решение владельца 12.12): ключевой чат виден и при свёрнутой ветке.
  // Опознаватель — ТОЛЬКО индекс: не имя, не порядок, не закрепление.
  const keyChatIds = useMemo(() => {
    const ids = new Set<string>();
    // «?? []» — стор не валидирует ответ api: тестовые заглушки отдают не-индекс
    for (const f of featuresIndex.features ?? []) if (f.keySessionId) ids.add(f.keySessionId);
    return ids;
  }, [featuresIndex]);
  // Раскрытые группы фич (по featureId). Пусто = все свёрнуты: группа свёрнута по
  // умолчанию, наружу выведены ключевой и живые/вставшие чаты, остальное — «ещё N»
  const [expandedFeatureGroups, setExpandedFeatureGroups] = useState<Set<string>>(new Set());
  // Раскрыта ли секция «Закрытые · N ›»: хранится id проекта, в котором её раскрыли, —
  // при смене проекта сравнение само даёт «свёрнуто», без эффекта и мигания старыми строками
  const [closedExpandedFor, setClosedExpandedFor] = useState<string | null>(null);
  const closedExpanded = closedExpandedFor === project.id;

  // Возврат чата из архива: выходим из архивного вида и открываем этот чат — достают
  // из архива, чтобы продолжить работу, а не чтобы остаться в архивном списке
  const leaveArchiveAndOpen = (s: Session) => {
    if (filters.archivedOnly) patch({ archivedOnly: false });
    setOpenSwipeId(null);
    onSelect(s);
  };
  // Память свёрнутых веток дерева; удалённые чаты из неё вычищаются по полному списку.
  // До загрузки списка не передаём ничего — пустой стартовый массив не «чатов нет»; после
  // смены проекта список помечен старым проектом, и хук его не примет до свежего ответа
  const { collapsedIds, expandedIds, toggleCollapse } = useTreeCollapse(
    project.id,
    loadedProjectId ? { scope: loadedProjectId, ids: sessions.map(s => s.id) } : undefined,
  );
  // Чаты с живой фоновой работой (агенты или команда в фоне) — считаются работающими
  // в счётчике свёрнутой ветки, как и в переливе самой карточки
  const bgWorkIds = useBgWorkPresence();

  // Персоны в списке (для селектора фильтра)
  const personaIdsInList = [...new Set(sessions.filter(s => s.personaId).map(s => s.personaId!))];
  useSanitizePersonaFilter(filters, patch, personaIdsInList, sessions.length > 0);

  // === Поиск по чатам (принятый макет chat-search, вариант Б) ===
  // Зона открывается на месте списка; q остаётся у фильтров этой области (их owner —
  // useChatFilters). Охват: этот проект (дефолт) или явно все проекты. Открытие по тапу
  // не поднимает клавиатуру (гейт A1 — по pointer: coarse, не по ширине).
  const [searchOpen, setSearchOpen] = useState(false);
  const [scopeChoice, setScopeChoice] = useState<ScopeChoice>('project');
  const searchScope: SearchScope = scopeChoice === 'global' ? { global: true } : { projectId: project.id };
  const { state: searchState, retry: retrySearch } = useChatSearch({
    q: filters.search, scope: searchScope, filters, active: searchOpen,
  });
  const canAutoFocus = useListAutoFocus();
  // Крестик и повторный тап по лупе закрывают поиск и снимают запрос: за закрытой
  // зоной не должен оставаться фильтрованный список.
  const closeSearch = () => {
    setSearchOpen(false);
    if (filters.search) patch({ search: '' });
  };

  // Применение фильтров (единый предикат — общий с глобальным списком чатов)
  const matchesFilters = matchChatFilter(filters);
  // Мемоизировано (L3): производные списка пересобираются по смене своих
  // исходных данных (sessions/filters), а не на каждый рендер (hover, чужие
  // подписки). Исходные данные matchesFilters покрывает зависимость filters.
  const filteredSessions = useMemo(
    () => {
      __builds.filtered++;
      return sessions.filter(matchesFilters);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- исходные данные предиката — filters
    [sessions, filters],
  );
  // Список рисуется порциями окна монтажа на всех осях (D1): в большом проекте полторы
  // сотни чатов, и монтирование всех карточек разом подвешивало первый кадр (замер W3-0b:
  // 215 карточек в первом кадре на обеих ширинах). Окно — первые по текущей сортировке
  // id видимых чатов; «Показать ещё» догружает следующие в порядке уже вычисленных
  // секций. Полный массив остаётся источником счётчиков, фильтров, непрочитанности и
  // дерева: окно решает только то, что уходит в DOM — дерево и его метрики строятся на
  // matchesFilters без окна (вердикт ревью D1: счётчики свёрнутых веток не должны
  // следовать за порцией), окно применяется на этапе монтажа (mountNodes ниже).
  // Скрытые строки (свёрнутая ветка, свёрнутая группа фичи, нераскрытая закрытая фича)
  // в DOM не монтируются вовсе — это решает рендер (ChatTreeBranch, groupTrees), а не
  // окно. Счётчики «скрыто фильтрами» — по полному набору.
  const [renderLimit, setRenderLimit] = useState(ARCHIVE_PAGE);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс окна при смене оси, проекта или режима архива
  useEffect(() => { setRenderLimit(ARCHIVE_PAGE); }, [project.id, groupBy, filters.archivedOnly]);
  const windowRest = Math.max(0, filteredSessions.length - renderLimit);
  const windowCut = windowRest > 0;
  // Хвост под последней карточкой (её ROW_GAP и GROUP_GAP секции), который нижний
  // padding списка вычитает. Под кнопкой «Показать ещё» хвоста нет — там полный SP.sm
  const listTail = windowCut ? 0 : ROW_GAP + (groupBy === 'none' ? 0 : GROUP_GAP);
  const windowShownIds = useMemo(
    () => windowCut
      ? new Set(sortChatsFlat(filteredSessions, sortOrder).slice(0, renderLimit).map(s => s.id))
      : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- filteredSessions мемоизирован на [sessions, filters]; его исходные данные покрывают эти зависимости
    [windowCut, renderLimit, sessions, filters, sortOrder],
  );
  // Окно на этапе монтажа (вердикт ревью D1): строка вне окна пропускается, её видимые
  // дети поднимаются на её место в контейнере родителя — тот же «прокол», что делает
  // filterForest внутри дерева, но только для DOM. Метрики и структура дерева окно не
  // трогают; отрисованных карточек — окно плюс принудительные строки forceIds ниже.
  // forceIds (0fa63f43): строки ключевых чатов индекса сохраняются НЕЗАВИСИМО от окна.
  // Ключевой чат виден в своей группе при любых фильтрах (F2), но фильтр статусов
  // («Готово» скрыт по умолчанию) и архивный срез выбивают его из filteredSessions,
  // а окно строится ТОЛЬКО из filteredSessions — такой ключ в окно не попадает. Без
  // исключения монтаж резал единственную карточку группы, тогда как «ещё N»
  // (layout.hiddenCount) считает ключ показанным: на проде — «пусто + ещё 3».
  const mountNodes = (nodes: ChatTreeNode[], forceIds?: ReadonlySet<string>): ChatTreeNode[] => {
    if (!windowShownIds) return nodes;
    const out: ChatTreeNode[] = [];
    for (const n of nodes) {
      const kids = mountNodes(n.children, forceIds);
      if (windowShownIds.has(n.row.chat.id) || forceIds?.has(n.row.chat.id)) out.push({ ...n, children: kids });
      else out.push(...kids);
    }
    return out;
  };
  // Single-flight «Показать ещё»: пока следующая порция не смонтирована, повторный клик
  // не добавляет второй прирост. Флаг снимается эффектом после рендера с новой порцией
  const moreInFlightRef = useRef(false);
  const showMore = () => {
    if (moreInFlightRef.current) return;
    moreInFlightRef.current = true;
    setRenderLimit(n => n + ARCHIVE_PAGE);
  };
  // Флаг снимается после рендера с новой порцией: следующий клик снова работает
  useEffect(() => { moreInFlightRef.current = false; }, [renderLimit]);
  // Чаты ТЕКУЩЕЙ оси: обычный список — неархивные, режим «Архивные» — архивные.
  // Всё, что считается «скрыто фильтрами» и «чатов нет», меряется по этому
  // подмножеству: в режиме архива бейдж иначе врал бы на весь список проекта,
  // а в обычном — записывал в «скрытые фильтрами» убранные в архив чаты, которые
  // сбросом фильтров не возвращаются.
  const scoped = useMemo(
    () => {
      __builds.scoped++;
      return sessions.filter(s => isArchivedChat(s) === filters.archivedOnly);
    },
    [sessions, filters.archivedOnly],
  );
  // Фильтр применяется ко всем узлам дерева (не только к корням) — множество видимых
  // чатов совпадает с плоским списком. Дерево строится на matchesFilters БЕЗ окна
  // монтажа (вердикт ревью D1): метрики свёрнутых веток и их непрочитанность считаются
  // по полному видимому составу. Сборка леса мемоизирована — hover по карточке
  // (hoveredId) не пересобирает дерево; matchesFilters пересоздаётся каждый рендер, его
  // исходные данные покрывает зависимость filters
  const activeSessionId = activeSession?.id ?? null;
  // readVersion — пересчёт счётчика непрочитанных свёрнутых веток при отметке прочтения
  const readVersion = useReadStateVersion();
  const tree = useMemo(
    () => {
      // Замер L1 (разрез §6.4): сборка дерева и сортировка списка — фаза «группировка+сортировка»
      performance.mark('cpw2:group-tree:start');
      const t = buildChatTreeRows(sessions, { isVisible: matchesFilters, collapsedIds, expandedIds, activeId: activeSessionId, sortOrder, bgWorkIds, keyChatIds });
      performance.mark('cpw2:group-tree:end');
      performance.measure('cpw2:group-tree', 'cpw2:group-tree:start', 'cpw2:group-tree:end');
      return t;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessions, sortOrder, collapsedIds, expandedIds, activeSessionId, filters, bgWorkIds, readVersion, keyChatIds],
  );
  // Скрыто фильтрами — одинаково для плоского и дерева: множество видимых чатов одно
  const hiddenCount = scoped.length - filteredSessions.length;

  // Номер в подписи безымянного чата берём из исходного порядка списка:
  // группировка тасует карточки по дням, и позиция в группе давала бы скачущие номера
  const numberById = useMemo(() => {
    __builds.numbers++;
    return new Map(sessions.map((s, i) => [s.id, i + 1]));
  }, [sessions]);

  // === Композиция списка по осям (groupBy × sortOrder) ===
  // Сегменты дерева по корням (корень + его видимые строки-потомки). Ключ секции
  // корня — maxActivity поддерева: корень с живым ребёнком не тонет в старых днях.
  // Чем представлен корень для секционеров — одна точка на оба списка (rootChatForSection)
  const treeSegments = useMemo(
    () => splitChatTreeByRoots(tree.rows).map(seg => ({ seg, rootChat: rootChatForSection(seg, sortOrder) })),
    [tree, sortOrder],
  );
  const segByRootId = useMemo(
    () => new Map(treeSegments.map(x => [x.seg[0].chat.id, x.seg])),
    [treeSegments],
  );
  const treeRoots = treeSegments.map(x => x.rootChat);

  // Секции строятся из корней дерева
  const dayGroups = groupBy === 'days' ? groupChats(treeRoots, sortOrder) : [];
  // Режим «Теги»: секции по реестру (+ сироты, + хвост «Без тегов»); корень дерева
  // с несколькими тегами дублируется в каждой своей секции
  const tagGroups = groupBy === 'tags' ? groupByTags(treeRoots, registry, sortOrder) : null;
  // Режим «Темы»: чат ровно в одной секции, секцию задаёт корень ветки — на вход идут корни.
  // rootOf (по полному списку) нужен карточке: пункт выбора темы есть только у корня
  const rootOf = useMemo(() => rootResolver(sessions), [sessions]);
  const subjectGroups: SubjectChatGroup[] | null = subjectsMode
    ? groupBySubjects(treeRoots, subjects, sortOrder)
    : null;
  // Чаты ТЕКУЩЕГО проекта. При смене проекта sessions до свежего ответа ещё держат
  // чаты старого (кэш idb подмешивается к prev, см. :451): ни одного из них нет в
  // индексе нового проекта, и в группировку они не должны попадать (иначе — «Без фичи»
  // до прихода своего списка).
  const projectSessions = useMemo(
    () => sessions.filter(s => s.projectId === project.id),
    [sessions, project.id],
  );
  // Режим «Фичи»: группы по индексу фич (порядок = порядок features[] бэка, «Без фичи»
  // в конце). На вход — ВСЕ сессии ТЕКУЩЕГО проекта (не только корни): правило 3
  // контракта С0 режет межфичевые рёбра дерева, и для этого функция должна видеть
  // детей, а не только корни (C1: исполнители обеих фич оркестратора — в своих
  // группах, а не деревом в первой). Мемоизирована: hover карточки (hoveredId) не
  // пересчитывает группировку (деревья групп — в мемоизированном groupTrees). Пока индекс проекта
  // не готов (первый вход) — групп нет вовсе: экран рисует строку загрузки, а не
  // «Без фичи» — иначе приход индекса переносит все карточки из контейнера
  // «no-feature» в группы и весь список монтируется заново.
  // F2 (решение Андрея, 07.12): секция «Закреплённые» режима «Фичи» — закреплённые
  // чаты, не являющиеся ключевыми ни одной фичи индекса. Из групп фич и «Без фичи»
  // они убираются (excludeIds ниже), но resolve и родители в groupByFeatures
  // считаются по полному входу. Фильтры чата к секции применяются при рендере.
  const featurePinned = useMemo(
    () => (featuresMode && featuresReady)
      ? featurePinnedChats(projectSessions, featuresIndex, sortOrder)
      : [],
    [featuresMode, featuresReady, projectSessions, featuresIndex, sortOrder],
  );
  const featurePinnedIds = useMemo(() => new Set(featurePinned.map(c => c.id)), [featurePinned]);
  const featureGroups: FeatureChatGroup[] | null = useMemo(
    () => {
      if (!(featuresMode && featuresReady)) return null;
      // Замер L1 (разрез §6.4): группировка по фичам и сортировка — фаза «группировка+сортировка»
      performance.mark('cpw2:group-features:start');
      // keepKeyOnly: SessionList — единственный потребитель пустых групп К2 (строка-
      // ссылка ключевого чата); остальные (хаб «По фичам») получают прежний контракт.
      const groups = groupByFeatures(projectSessions, featuresIndex, sortOrder, { excludeIds: featurePinnedIds, keepKeyOnly: true });
      performance.mark('cpw2:group-features:end');
      performance.measure('cpw2:group-features', 'cpw2:group-features:start', 'cpw2:group-features:end');
      return groups;
    },
    [featuresMode, featuresReady, projectSessions, featuresIndex, sortOrder, featurePinnedIds],
  );
  // R5 (К2-доработка): в списке есть группа со строкой-ссылкой ключевого чата (К1/К2:
  // ключевой чат вне среза — архив/чужой проект; фича может быть без чатов вовсе).
  // Тогда пустые состояния списка («Все чаты в архиве», «Чатов пока нет», «Ничего не
  // нашлось») не рисуются: группы с живыми строками-ссылками видны, и «пусто» им
  // противоречит (обёртка minHeight:100% ещё и выталкивает группы за экран). Без групп
  // К2 пустые состояния ведут себя как раньше.
  const hasKeyChatLinkGroup = useMemo(
    () => (featureGroups ?? []).some(g => g.feature !== null && featureMissingKeyChat(g.feature, g.sessions, project.id) !== null),
    [featureGroups, project.id],
  );
  // Подсказка про залежи: чаты «без темы» старше нижней границы фона модель сама не тронет
  const sweepSince = project.subjectsSweepSince ? new Date(project.subjectsSweepSince).getTime() : null;
  const startRun = () => { void startSubjectRun(project.id); };
  const renderSubjectSection = (g: SubjectChatGroup, body: React.ReactNode) => {
    const key = g.subject?.id ?? NO_SUBJECT_KEY;
    const registryEmpty = subjects.length === 0;
    const hasOld = !g.subject && !registryEmpty && sweepSince !== null
      && g.items.some(c => new Date(c.updatedAt).getTime() < sweepSince);
    return (
      <div key={key} className={flashSubject === key ? LIST_FLASH_CLASS : undefined} style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
        <SubjectSectionHeader
          subject={g.subject}
          // Счётчик — видимые строки секции: в дереве это корни, в плоском списке —
          // все чаты секции, включая дочерние, которых секция корня тоже показывает
          count={g.items.length}
          registry={subjects}
          isMobile={isMobile}
          online={online}
          run={subjectRun}
          onRename={setRenameSubject}
          onMove={doMoveSubject}
          onDelete={setDeleteSubject}
          onRun={startRun}
        />
        {hasOld && (
          <div style={{ padding: '0 4px 6px', fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>
            Чаты до включения тем AI сам не трогает — нажмите «Разложить»
          </div>
        )}
        {body}
      </div>
    );
  };
  // Режим «Фичи»: дерево группы по ЭФФЕКТИВНЫМ родителям (результат groupByFeatures:
  // межфичевые рёбра обрезаны, через границу фичи ребёнок всплывает корнем — контракт
  // С0, §3). Не по исходным segByRootId: иначе исполнители обеих фич оркестратора
  // оставались бы деревом в группе первой фичи, а группа второй не рисовалась (C1).
  // exposedIds — какие чаты вывести (null = все): свёрнуто — ключевой + живые/вставшие,
  // скрытые «прокалываются» (buildChatTreeRows поднимает их видимых детей). Ключевой
  // чат — первым: его поддерево (если он корень) переставляется в начало.
  // Дерево группы: по эффективным родителям (featureGroupTreeRows) + фильтры чата
  // (matchesFilters, без окна монтажа — как дерево списка, вердикт ревью D1) +
  // (свёрнуто) экспозиция. Ключевой чат — первым (функция сама переставляет).
  // Мемоизировано (L3): деревья и раскладка групп строятся один раз на смену своих
  // зависимостей (группы, раскрытие, состояние дерева, фильтры, bgWork, readVersion),
  // а не на каждый рендер списка; раньше buildGroupTree и
  // featureGroupChats шли на каждый рендер для каждой видимой группы. Закрытая
  // группа: дерево только при раскрытии (свёрнута — компактная строка); «Без фичи» —
  // всё дерево. Раскладка открытой группы (featureGroupChats) строется здесь же:
  // её exposed питает дерево в свёрнутом виде, hiddenCount — кнопку «ещё N».
  const groupTreeOpts = () => ({ isVisible: matchesFilters, collapsedIds, expandedIds, activeId: activeSessionId, sortOrder, bgWorkIds, keyChatIds });
  const groupTrees = useMemo(() => {
    if (!featureGroups) return null;
    // Замер L1 (разрез §6.4): сборка деревьев групп — фаза «группировка+сортировка»
    performance.mark('cpw2:group-gtree:start');
    const map = new Map<string, { layout: FeatureGroupChats | null; rows: ChatTreeRowData[] }>();
    for (const g of featureGroups) {
      const feature = g.feature;
      if (!feature) {
        map.set(NO_FEATURE_GROUP_KEY, { layout: null, rows: featureGroupTreeRows(g.sessions, null, null, groupTreeOpts()) });
        continue;
      }
      const expanded = expandedFeatureGroups.has(feature.featureId);
      if (feature.kind === 'closed') {
        const rows = closedExpanded && expanded
          ? featureGroupTreeRows(g.sessions, feature.keySessionId ?? null, null, groupTreeOpts())
          : [];
        map.set(feature.featureId, { layout: null, rows });
        continue;
      }
      const layout = featureGroupChats(feature, g.sessions);
      // Свёрнуто — наружу ключевой + живые/вставшие; раскрыто — все
      const exposedIds = expanded ? null : new Set(layout.exposed.map(c => c.id));
      const rows = featureGroupTreeRows(g.sessions, feature.keySessionId ?? null, exposedIds, groupTreeOpts());
      map.set(feature.featureId, { layout, rows });
    }
    performance.mark('cpw2:group-gtree:end');
    performance.measure('cpw2:group-gtree', 'cpw2:group-gtree:start', 'cpw2:group-gtree:end');
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- исходные данные matchesFilters — только filters (см. deps tree выше); readVersion — счётчик непрочитанных свёрнутых веток (hasUnread внутри сборки)
  }, [featureGroups, expandedFeatureGroups, closedExpanded, collapsedIds, expandedIds, activeSessionId, sortOrder, bgWorkIds, filters, readVersion, keyChatIds]);
  // «Сейчас» в мс — для «сколько» в статусе фичи (attention.since → длительность).
  // На уровне рендера: статус пересчитывается на каждой перерисовке списка.
  const nowMs = Date.now();
  // «Кто» в статусе: имя персоны-исполнителя (attention.personaId, иначе now0.personaId).
  // null — персона не найдена (стор ещё не догрузил) или не задана: статус без «кто».
  const personaNameOf = (f: FeatureIndexFeature): string | null => {
    const pid = f.attention?.personaId ?? f.now0?.personaId ?? null;
    if (!pid) return null;
    return personas.find(p => p.id === pid)?.name ?? null;
  };
  // Резолвер id персоны → Persona: для стопки аватаров «кто сейчас» в заголовке группы.
  // Не найден — undefined (аватар не рисуется; PersonaAvatar требует полный объект Persona).
  const personaById = (id: string) => personas.find(p => p.id === id);
  // Режим «Фичи»: заголовок группы (FeatureGroupHeader) + чаты. Группа свёрнута по
  // умолчанию: наружу выведены ключевой и живые/вставшие чаты, остальное — «ещё N»;
  // раскрыта — все чаты (ключевой первым, с меткой «ключевой»). «Без фичи» — хвост
  // без заголовка группы (простой разделитель + ветки)
  const renderFeatureGroup = (g: FeatureChatGroup) => {
    if (!g.feature) {
      // «Без фичи»: дерево по эффективным родителям (межгрупповые рёбра уже обрезаны)
      const rows = groupTrees?.get(NO_FEATURE_GROUP_KEY)?.rows ?? [];
      return (
        <div key={NO_FEATURE_GROUP_KEY} style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
          <ListDateDivider title="Без фичи" plain />
          {mountNodes(nestTreeRows(rows), keyChatIds).map(node => (
            <ChatTreeBranch key={node.row.chat.id} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
          ))}
        </div>
      );
    }
    // Закрытая фича — компактная строка «на втором плане» (макет .closed, минор m4):
    // по умолчанию строка «название · смержена {дата} · {длительность}» (статус считает
    // FeatureGroupHeader в режиме compact); раскрытие (M4) — по featureId через
    // expandedFeatureGroups, как у открытых групп: дерево из groupTrees + «ключевой».
    // Признак — тот же kind, что у отбора (Ф-2.2): группа, попавшая в секцию закрытых,
    // обязана отрисоваться закрытой — второй точки правды (bucket) здесь быть не может.
    if (g.feature.kind === 'closed') {
      const fid = g.feature.featureId;
      const keyId = g.feature.keySessionId;
      const expanded = expandedFeatureGroups.has(fid);
      const toggle = () => setExpandedFeatureGroups(prev => {
        const next = new Set(prev);
        if (next.has(fid)) next.delete(fid);
        else next.add(fid);
        return next;
      });
      // Дерево есть только когда группа раскрыта (построено в groupTrees); свёрнута — []
      const rows = groupTrees?.get(fid)?.rows ?? [];
      return (
        <div key={fid} style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
          <FeatureGroupHeader
            feature={g.feature}
            expanded={expanded}
            onToggle={toggle}
            // Тело открывает страницу фичи (Ф2.3): вход из СПИСКА (fromChat: false) —
            // указатель возврата не пишется (крошка → ключевой чат/список, M3).
            onOpen={() => { if (g.feature) window.dispatchEvent(new CustomEvent('cc-open-feature', { detail: { featureId: g.feature.featureId, fromChatId: activeSessionId, fromChat: false } })); }}
            isMobile={isMobile}
            compact
            personaName={personaNameOf(g.feature)}
            now={nowMs}
            personaById={personaById}
          />
          {/* К1: строка ключевого чата видна и у свёрнутой закрытой фичи: одна строка
              под заголовком группы (карточка чата, либо строка-ссылка, если чат вне
              среза — архив/чужой проект). Фильтры строку не отсекают (F2).
              R4 (К2-доработка): строка-ссылка нужна и в раскрытом виде, когда чат вне
              среза — иначе тело раскрытой пустой группы пусто и ключевой чат снова
              недоступен. Чат в срезе — раскрытое дерево рисует его первым (renderCard),
              строка-ссылка не нужна. */}
          {keyId && (() => {
            const missing = featureMissingKeyChat(g.feature, g.sessions, project.id);
            if (expanded && !missing) return null;
            const keySession = missing ? null : (g.sessions.find(s => s.id === keyId) ?? null);
            if (!missing && !keySession) return null;
            return (
              <div style={{ marginLeft: 13, paddingLeft: 9, borderLeft: `1px solid ${C.divider}` }}>
                {missing
                  ? <KeyChatLinkRow feature={g.feature} missing={missing} isMobile={isMobile} />
                  : renderCard(keySession!, 0, 'ключевой', true)}
              </div>
            );
          })()}
          {expanded && (
            <div style={{ marginLeft: 13, paddingLeft: 9, borderLeft: `1px solid ${C.divider}` }}>
              {mountNodes(nestTreeRows(rows), keyChatIds).map(node => (
                <ChatTreeBranch
                  key={node.row.chat.id}
                  node={node}
                  isMobile={isMobile}
                  onToggleCollapse={toggleCollapse}
                  renderCard={(s, inset) => renderCard(s, inset, featureRoleFor(s.id, keyId, featuresIndex, fid), true)}
                />
              ))}
            </div>
          )}
        </div>
      );
    }
    const feature = g.feature; // выше проверён на null; локальная константа — для renderCard
    // Раскладка и дерево — из groupTrees (построены для всех групп featureGroups;
    // открытая группа всегда с layout). Свёрнуто — наружу ключевой + живые/вставшие;
    // раскрыто — все (ключевой первым).
    const entry = groupTrees?.get(feature.featureId);
    if (!entry || !entry.layout) return null;
    const { layout, rows } = entry;
    const expanded = expandedFeatureGroups.has(feature.featureId);
    const keyId = g.feature.keySessionId;
    // К1: ключевой чат вне среза группы (архив/чужой проект) — строка-ссылка над
    // деревом: ключевой чат виден первым при любом раскрытии и фильтрах (F2).
    const missingKey = featureMissingKeyChat(feature, g.sessions, project.id);
    const toggle = () => setExpandedFeatureGroups(prev => {
      const next = new Set(prev);
      if (next.has(g.feature!.featureId)) next.delete(g.feature!.featureId);
      else next.add(g.feature!.featureId);
      return next;
    });
    return (
      <div key={g.feature.featureId} style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
        <FeatureGroupHeader
          feature={g.feature}
          expanded={expanded}
          onToggle={toggle}
          // Тело открывает страницу фичи (Ф2.3): вход из СПИСКА (fromChat: false) —
          // указатель возврата не пишется (крошка → ключевой чат/список, M3).
          onOpen={() => { if (g.feature) window.dispatchEvent(new CustomEvent('cc-open-feature', { detail: { featureId: g.feature.featureId, fromChatId: activeSessionId, fromChat: false } })); }}
          // Быстрые действия «Ответить»/«Ключевой чат» ведут в ключевой чат: чат в срезе —
          // путь тапа по чату (onSelect), вне среза (архив/чужой проект) — openChatById
          // (та же точка, что у строки-ссылки К1; чат пропал — тост шлёт сам openChatById).
          onOpenKeyChat={(sessionId) => {
            const s = g.sessions.find(x => x.id === sessionId);
            if (s) onSelect(s);
            else void openChatById(sessionId);
          }}
          isMobile={isMobile}
          // «Кто · сколько» в статусе: персона-исполнитель (attention.personaId) + «сейчас»
          personaName={personaNameOf(g.feature)}
          now={nowMs}
          personaById={personaById}
        />
        {missingKey && (
          <div style={{ marginLeft: 13, paddingLeft: 9, borderLeft: `1px solid ${C.divider}` }}>
            <KeyChatLinkRow feature={feature} missing={missingKey} isMobile={isMobile} />
          </div>
        )}
        <div style={{ marginLeft: 13, paddingLeft: 9, borderLeft: `1px solid ${C.divider}` }}>
          {mountNodes(nestTreeRows(rows), keyChatIds).map(node => (
            <ChatTreeBranch
              key={node.row.chat.id}
              node={node}
              isMobile={isMobile}
              onToggleCollapse={toggleCollapse}
              // Роль и пометка «общий с …» — по id САМОЙ строки (M3): ChatTreeBranch
              // рекурсивно передаёт renderCard потомкам, и замыкание роли корня лило
              // её на всё поддерево. inFeatureGroup=true — метку фичи в карточке не
              // рисуем: её уже несёт заголовок группы (n1)
              renderCard={(s, inset) => renderCard(s, inset, featureRoleFor(s.id, keyId, featuresIndex, feature.featureId), true)}
            />
          ))}
          {!expanded && layout.hiddenCount > 0 && (
            <button
              type="button"
              onClick={toggle}
              style={{
                display: 'block', width: '100%', textAlign: 'left', border: 'none', cursor: 'pointer',
                background: 'transparent', color: C.textSecondary, fontFamily: FONT.sans,
                fontSize: FS.xs, padding: `${SP.xs}px ${SP.xs}px`, marginTop: 2,
              }}
            >
              ещё {layout.hiddenCount}
            </button>
          )}
        </div>
      </div>
    );
  };
  // Режим «Фичи» (FS-FL2b, записка v2 §5 R1/R3/§6): без фильтра, группами. Раскладку по
  // секциям («Ждут тебя»/«Стоят» → «В работе» → «Закрытые») целиком даёт featureListSections
  // по полю kind — принадлежность состоянию фронт НЕ считает и сам ничего не отбрасывает:
  // каждая фича индекса, у которой есть группа, рисуется ровно один раз. «Закрытые» —
  // одна строка «Закрытые · N ›», раскрывается кликом. «Без фичи» и пустые состояния
  // («Фич пока нет», calm «Открытых фич нет») — как прежде.
  const renderFeaturesMode = () => {
    if (!featureGroups) return null;
    const allFeatures = featuresIndex.features;
    // Фич нет вовсе (индекс пуст): спокойный EmptyState — но БЕЗ раннего return (M1):
    // ниже остаются обычные чаты без фичи (группа «Без фичи»), иначе список пустел
    const noFeatures = allFeatures.length === 0;

    const groupById = new Map<string, FeatureChatGroup>();
    for (const g of featureGroups) if (g.feature) groupById.set(g.feature.featureId, g);
    const noFeatureGroup = featureGroups.find(g => g.feature === null) ?? null;
    // Секции с группами: фича без группы (нет чатов) не рисуется и в счёт не идёт.
    // rawSections — деление ДО фильтра по группам: по нему же считается «все закрыты»
    // (замечание ревью FL2b): единственный источник «закрытости» — таблица секций.
    const rawSections = featureListSections(allFeatures);
    const sections = rawSections
      .map(sec => ({ ...sec, groups: sec.features.map(f => groupById.get(f.featureId)).filter((g): g is FeatureChatGroup => !!g) }))
      .filter(sec => sec.groups.length > 0);

    // Пустое: фич нет — спокойный EmptyState (рядом, а не вместо чатов). inline (M1′):
    // по содержимому, а не height:100% — иначе плашка тянулась на всю высоту панели,
    // а под ней (в «Без фичи») ещё стояли обычные чаты
    const noFeaturesState = noFeatures && (
      <EmptyState
        compact
        inline
        icon={<Sparkles size={20} strokeWidth={2} />}
        title="Фич пока нет"
        // m10: по макету .empty.sm — заголовок 14 (не 16) и КРУГЛАЯ иконка (R.full)
        titleSize={FS.md}
        iconRadius={R.full}
        subtitle="Фича появится здесь, когда оркестратор заведёт её эпиком в трекере. Тогда её чаты соберутся в одну группу."
      />
    );

    // «Смержена ДД.ММ» для спокойного состояния: последняя по МОМЕНТУ мержа закрытая
    // фича — из секции «closed» деления featureListSections, того же источника, что секции
    // и allClosed (FS-T12, минор ревью R-AC3a: отдельный литерал `kind === 'closed'` здесь
    // больше не второй источник истины). Сортируем по времени (Date), а не строкой: выбор
    // фичи не зависит от пояса, а дату показываем ЛОКАЛЬНО (dateOnly, как везде в
    // режиме фичи) — в МСК 23:30Z это уже следующий день.
    const closedSection = rawSections.find(s => s.key === 'closed');
    const lastMerged = (closedSection?.features ?? [])
      .map(f => f.summary?.mergedAt)
      .filter((d): d is string => !!d)
      .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())
      .pop();
    const lastMergedDate = lastMerged ? dateOnly(lastMerged) : null;

    // Спокойное состояние: фичи ЕСТЬ, но все они в секции closed — по тому же источнику,
    // что и секции (rawSections, а не литерал kind: замечание ревью FL2b; merged после
    // FS-AC3a — «В работе», и она не даёт спокойного состояния). noFeatures отдельно:
    // там свой EmptyState «Фич пока нет», а не «Открытых фич нет».
    const allClosed = !noFeatures && rawSections.every(s => s.key === 'closed');
    const calm = allClosed && (
      <div style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        // Только вертикальные отступы: горизонтальный задаёт контейнер списка
        margin: `0 0 ${SP.sm}px`, padding: `${SP.sm}px`,
        borderRadius: R.lg, background: C.successBg, color: C.successText,
        fontSize: FS.sm, fontFamily: FONT.sans,
      }}>
        <CheckCircle2 size={14} strokeWidth={2} />
        <span>
          Открытых фич нет.
          {lastMergedDate && <> Последняя смержена {lastMergedDate}.</>}
        </span>
      </div>
    );

    // F2 (решение Андрея, 07.12, п. 1): секция «Закреплённые» — первой, над всеми
    // секциями фич. Заголовок — тот же ListDateDivider, что у дней (мобила общая).
    // Фильтры чата применяются как обычно (matchesFilters); окно монтажа не нужно —
    // закреплённых мало, карточки рисуются напрямую.
    const pinnedVisible = featurePinned.filter(matchesFilters);
    return (
      <>
        {pinnedVisible.length > 0 && (
          <div style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
            <ListDateDivider title="Закреплённые" plain />
            {pinnedVisible.map(c => renderCard(c))}
          </div>
        )}
        {noFeaturesState}
        {calm}
        {sections.map(sec => sec.key === 'closed' ? (
          <Fragment key={sec.key}>
            {/* «Закрытые · N ›»: одна строка, ui/Button ghost; на 360 — высота 44.
                Раскрытие — локальное состояние списка (closedExpandedFor = id проекта). */}
            <Button
              variant="ghost" size="xs"
              dataTestId="closed-section-toggle"
              ariaExpanded={closedExpanded}
              onClick={() => setClosedExpandedFor(closedExpanded ? null : project.id)}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, width: '100%', justifyContent: 'flex-start',
                border: 'none', padding: '12px 6px 5px', color: C.textMuted,
                fontSize: FS.xxs, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em',
                ...(isMobile ? { height: 44, minHeight: 44 } : null),
              }}
            >
              <span>
                Закрытые · <span style={{ fontFamily: FONT.mono, letterSpacing: 0 }}>{sec.groups.length}</span>
              </span>
              {closedExpanded
                ? <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                : <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            </Button>
            {closedExpanded && sec.groups.map(g => renderFeatureGroup(g))}
          </Fragment>
        ) : (
          <Fragment key={sec.key}>
            <div
              data-testid="feature-section-title"
              style={{
                padding: '12px 6px 5px', fontSize: FS.xxs, fontWeight: 700, textTransform: 'uppercase',
                letterSpacing: '0.06em', color: C.textMuted, fontFamily: FONT.sans,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}
            >
              {sec.title}
            </div>
            {sec.groups.map(g => renderFeatureGroup(g))}
          </Fragment>
        ))}
        {noFeatureGroup && renderFeatureGroup(noFeatureGroup)}
      </>
    );
  };
  // id текущего пользователя для авторского гейта действий чата (QA-P1): читается один раз
  // на рендер списка и передаётся в единый гейт (chatActionDeniedReason)
  const myUserId = readStoredUserId();
  // leadingInset — место под контрол ветки дерева. На док стены чат отправляется
  // пунктом меню «На стену»: строки дерева держит dnd-kit (ChatTreeRow.useDraggable),
  // и нативный drag на стену глушил бы вложение — его здесь нет намеренно
  const renderCard = (s: Session, leadingInset = 0, featureRole?: string, inFeatureGroup?: boolean) => (
      <ChatCard
        key={s.id}
        session={s}
        leadingInset={leadingInset}
        featureRole={featureRole}
        inFeatureGroup={inFeatureGroup}
        isActive={activeSession?.id === s.id}
        isMobile={isMobile}
        fallbackName={`Чат #${numberById.get(s.id) ?? 1}`}
        online={online}
        hovered={hoveredId === s.id}
        workflowRunning={workflowRunningFor === s.id}
        uncommitted={dirtySessionIds?.has(s.id) ? 'own' : (dirtyBranchIds?.has(s.id) ? 'descendants' : undefined)}
        onSelect={() => onSelect(s)}
        onHover={h => { setHoveredId(h ? s.id : null); warmHover(h && online ? s : null); }}
        onDelete={() => setDeleteTarget(s)}
        tags={chatTagsSorted(s, registry).map(name => ({ name, color: tagColor(registry, name) }))}
        onAssignTags={online ? anchor => setTagMenu(prev => prev?.sessionId === s.id ? null : { sessionId: s.id, anchor }) : undefined}
        // Тема — у корня ветки: у вложенного чата пункта нет; офлайн — тоже нет.
        // Роль фильтрует единый гейт: читателю пункт выключен с причиной
        // (subjectDeniedReason — тот же chatActionDeniedReason, что у шапки и сегмента)
        onPickSubject={online && rootOf(s).id === s.id
          ? anchor => setSubjectMenu(prev => prev?.sessionId === s.id ? null : { sessionId: s.id, anchor })
          : undefined}
        subjectHint={subjectHint(s, subjects)}
        subjectTitle={subjectOf(s, subjects) ? `Тема: ${subjectOf(s, subjects)!.name}` : 'Выбрать тему'}
        onRename={online ? name => renameSession(s, name) : undefined}
        // Закрепление (Ф1): личная отметка user-state — работает и для проектных
        // чатов; single-flight и тост при отказе — внутри togglePinned
        onTogglePin={online ? () => togglePinned(s).then(u => u && handleSessionUpdated(u)) : undefined}
        onAddToWall={onAddToWall ? () => onAddToWall(s) : undefined}
        onEdited={handleSessionUpdated}
        // Архив и его действия — только онлайн: офлайн-кэш отдал бы «успех» на
        // запрос, который до сервера не доехал. «Сохранить в заметки» видно лишь
        // у архивного чата (см. ChatCard), обычной карточке оно ничего не меняет
        onArchive={online ? archived => {
          void handleArchive(s, archived);
          // Возврат из архива открывает чат и выводит список из архивного вида
          if (!archived) leaveArchiveAndOpen(s);
        } : undefined}
        renameDeniedReason={chatActionDeniedReason('rename', project, s, myUserId)}
        archiveDeniedReason={chatActionDeniedReason('archive', project, s, myUserId)}
        deleteDeniedReason={chatActionDeniedReason('delete', project, s, myUserId)}
        // Настройки чата (QA-P1F): срок/мьют/досье — право владельца, теги — право
        // записи; тот же диспетчер, что у rename/archive/delete
        tagsDeniedReason={chatActionDeniedReason('tags', project, s, myUserId)}
        notifyDeniedReason={chatActionDeniedReason('notify', project, s, myUserId)}
        dossierDeniedReason={chatActionDeniedReason('dossier', project, s, myUserId)}
        expiryDeniedReason={chatActionDeniedReason('expiry', project, s, myUserId)}
        // «Тема» — запись (M2-B3д-2, блокер 1): тот же диспетчер, что у шапки и сегмента
        subjectDeniedReason={chatActionDeniedReason('subject', project, s, myUserId)}
        onSaveAsNote={online && notesOn ? () => handleSaveAsNote(s) : undefined}
        swipeOpen={openSwipeId === s.id}
        onSwipeToggle={open => setOpenSwipeId(open ? s.id : null)}
      />
  );

  // Заголовок секции режима «Теги»: цветовая точка, имя, счётчик чатов, кнопки
  // порядка ▲▼ (только у реестровых тегов; сироты и «Без тегов» неупорядочены)
  const renderTagSectionHeader = (g: TagChatGroup) => {
    const rt = g.registryTag;
    const idx = rt ? registry.findIndex(t => t.name.toLowerCase() === rt.name.toLowerCase()) : -1;
    const dot = tagColor(registry, g.title);
    return (
      <ChatGroupHeader
        title={g.title}
        count={g.items.length}
        marker={
          <span style={{
            width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
            background: g.tag ? (dot ?? C.accent) : C.textMuted,
          }} />
        }
        actions={rt && online ? (
          <span style={{ display: 'flex', gap: 2, flexShrink: 0 }}>
            <IconButton size="xs" onClick={() => moveTag(rt, -1)} disabled={idx <= 0} title={`Тег «${rt.name}» выше`}>
              <ChevronUp size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
            <IconButton size="xs" onClick={() => moveTag(rt, 1)} disabled={idx < 0 || idx >= registry.length - 1} title={`Тег «${rt.name}» ниже`}>
              <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            </IconButton>
          </span>
        ) : undefined}
      />
    );
  };

  // Обычная лента списка — переменная, а не инлайн в return: открытый поиск вставляет
  // её своим title-only fallback (пустой ввод и отказ поиска), не копируя список.
  const listArea = (
    <div
      // Скролл закрывает раскрытую свайпом карточку (механика ChatList)
      onScroll={() => { if (openSwipeId !== null) setOpenSwipeId(null); }}
      // Фон явный — по той же причине, что в ChatList: прозрачные строки и липкая
      // подпись группы держатся на том, что под ними именно bgWhite
      // Снизу — то же поле, что сбоку (SP.sm), считая от края последней карточки:
      // её marginBottom и хвостовой отступ последней группы уже лежат под ней, и
      // поверх полного padding'а они давали низ вдвое шире боковых полей
      style={{
        flex: 1, overflowY: 'auto', background: C.bgWhite,
        padding: `${groupBy === 'none' ? SP.sm : SP.xxs}px ${SP.sm}px ${SP.sm - listTail}px`,
      }}>
      {/* Все чаты проекта в архиве — то же состояние, что у глобального списка:
          иное пустое состояние молчит (чаты есть), и панель без этого блока
          оставалась бы белой дырой. Кнопки создания нет — «Новый» в тулбаре панели.
          R5 (К2-доработка): при группах со строкой-ссылкой ключевого чата не рисуется —
          minHeight:100% выталкивал бы их за экран, а «список пуст» им противоречит */}
      {loaded && !filters.archivedOnly && sessions.length > 0 && scoped.length === 0 && !hasKeyChatLinkGroup && (
        <div style={{ minHeight: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center', boxSizing: 'border-box' }}>
          <EmptyState
            compact
            icon={<Archive size={20} strokeWidth={2} />}
            title="Все чаты в архиве"
            subtitle="Список пуст: живых чатов нет, архив не считается."
            action={
              <Button variant="ghost" size="sm" style={{ whiteSpace: 'nowrap' }} onClick={() => patch({ archivedOnly: true })}>
                Открыть архив
              </Button>
            }
          />
        </div>
      )}
      {/* Режим архива, а убранных чатов нет — рассказываем, откуда они берутся и
          что архив ничего не теряет. Условие по scoped, а не по sessions: живые чаты
          в scoped не попадают, и при непустом проекте с пустым архивом проверка
          sessions.length === 0 не срабатывала бы — панель оставалась пустой */}
      {loaded && filters.archivedOnly && scoped.length === 0 && (
        <EmptyState
          compact
          icon={<Archive size={20} strokeWidth={2} />}
          title={ARCHIVE_EMPTY_TITLE}
          subtitle={ARCHIVE_EMPTY_SUBTITLE}
        />
      )}
      {/* Чатов в проекте нет вовсе (список уже приехал) — не голая панель, а empty-state.
          Условие по loaded, а не по длине: пустой стартовый массив ещё не значит «чатов
          нет», и empty мигнул бы до загрузки. Кнопки создания тут нет — «Новый» живёт
          в тулбаре панели сверху, дублировать его в empty незачем. В режиме «Фичи» с
          неготовым индексом не рисуется: состоянием экрана в это время является одна
          строка «Загружаем фичи…» (FI-2) — второе сообщение об этом же пустом экране
          рядом с ней противоречит первому; empty придёт вместе с индексом. */}
      {/* R5 (К2-доработка): при группах со строкой-ссылкой ключевого чата не рисуется —
          «чатов пока нет» противоречит живым строкам-ссылкам рядом */}
      {loaded && !filters.archivedOnly && sessions.length === 0 && !(featuresMode && !featuresReady) && !hasKeyChatLinkGroup && (
        <EmptyState
          compact
          icon={<MessageCircle size={20} strokeWidth={2} />}
          title="Чатов пока нет"
          subtitle="Начните первый чат по этому проекту."
        />
      )}
      {/* R5 (К2-доработка): фильтры скрыли чаты, но группы со строками-ссылками видны —
          «ничего не нашлось» рядом с ними противоречит и не рисуется */}
      {tree.rows.length === 0 && scoped.length > 0 && !hasKeyChatLinkGroup && (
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
      <ChatGroupingDnd chats={sessions} isMobile={isMobile} onEdited={handleSessionUpdated}>
        {featureGroups ? (
          renderFeaturesMode()
        ) : featuresMode ? (
          // Индекс фич ещё не приехал (первый вход в проект): одна короткая строка
          // вместо «Без фичи»/«Фич пока нет» и вместо ветки «Дни» ниже — иначе
          // приход индекса перемонтирует весь список из «no-feature» в группы.
          <div style={{ padding: SP.sm, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>
            Загружаем фичи…
          </div>
        ) : subjectGroups ? (
          subjectGroups.map(g => renderSubjectSection(g,
            g.items.map(root => mountNodes(nestTreeRows(segByRootId.get(root.id) ?? [])).map(node => (
              <ChatTreeBranch key={node.row.chat.id} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
            ))),
          ))
        ) : tagGroups ? (
          tagGroups.map(g => (
            <div key={g.tag ?? '__untagged__'} style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
              {renderTagSectionHeader(g)}
              {g.items.map(root => mountNodes(nestTreeRows(segByRootId.get(root.id) ?? [])).map(node => (
                // Корень с несколькими тегами дублируется в каждой своей секции —
                // key несёт тег, иначе React сочтёт ветки одним узлом между секциями
                <ChatTreeBranch key={`${g.tag ?? '__untagged__'}:${node.row.chat.id}`} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
              )))}
            </div>
          ))
        ) : groupBy === 'none' ? (
          treeSegments.map(({ seg }) => mountNodes(nestTreeRows(seg)).map(node => (
            <ChatTreeBranch key={node.row.chat.id} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
          )))
        ) : (
          dayGroups.map(g => (
            <div key={g.title} style={{ marginBottom: GROUP_GAP, display: 'flow-root' }}>
              <ListDateDivider title={g.title} plain />
              {g.items.map(root => mountNodes(nestTreeRows(segByRootId.get(root.id) ?? [])).map(node => (
                <ChatTreeBranch key={node.row.chat.id} node={node} isMobile={isMobile} onToggleCollapse={toggleCollapse} renderCard={renderCard} />
              )))}
            </div>
          ))
        )}
      </ChatGroupingDnd>
      {windowRest > 0 && (
        <div style={{ display: 'flex', justifyContent: 'center', padding: `${SP.xs + SP.xxs}px 0 0` }}>
          {/* На мобиле — тач-высота text-кнопки как в соседних control'ах списка
              (FilterBar «Сбросить всё»): не меньше 40 (замер ui_probe: 34) */}
          <Button
            variant="ghost" size="sm" onClick={showMore}
            style={isMobile ? { minHeight: 40 } : undefined}
          >
            Показать ещё {Math.min(windowRest, ARCHIVE_PAGE)} из {windowRest}
          </Button>
        </div>
      )}
    </div>
  );

  return (
    // Внешняя обёртка — flex-участник, а не height:100%. На планшете в PanelShell
    // одиночная панель идёт с fill=false (flex: '0 1 auto'), и родитель растёт
    // по контенту: height:100% ребёнка = высоте контента, у скролл-контейнера
    // flex:1 нет свободного места, и overflowY:auto не срабатывает.
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <ChatListToolbar
        onNew={() => { createNew().catch(reportNewChatError); }}
        // Общий проект: кнопка «Новый» предлагает выбор «Обычный / Приватный» (W4-FB2).
        // Отказ (409 not_shared_project и любой другой) — текст сервера через reportNewChatError
        onNewPrivate={privateAllowed ? () => { createNew({ private: true }).catch(reportNewChatError); } : undefined}
        // Блок на время запроса (R-W4-FB3): тулбар отдаёт его в Button loading (W4-FB2)
        creating={creating}
        hideNew={!online || !canCreateChats(project)}
        sessions={sessions}
        filters={groupBy === filters.groupBy ? filters : { ...filters, groupBy }}
        patch={patch}
        allPersonas={personas}
        hiddenCount={hiddenCount}
        isMobile={isMobile}
        groupByOptions={groupByOptions}
        features={featuresIndex.features}
        searchOpen={searchOpen}
        onToggleSearch={() => { if (searchOpen) closeSearch(); else setSearchOpen(true); }}
      />
      {/* Выбор движка при создании (H5F): ряд ПОД тулбаром, область — владелец/проект.
          Без флага 'alternate-harnesses' ряда нет вовсе (внутри пилюля всё равно null,
          но пустую строку с паддингом показывать нечего) */}
      {harnessPickVisible && (
        <div style={{ padding: `${SP.xs}px ${SP.sm}px 0`, display: 'flex', justifyContent: 'center', minWidth: 0 }}>
          <HarnessPicker projectId={project.id} />
        </div>
      )}
      {subjectsMode && <SubjectRunBar run={subjectRun} />}

      {/* Открытый поиск занимает место списка целиком: поле и охват зафиксированы под
          шапкой, выдача скроллится вместо ленты. Обычная лента остаётся доступна зоне
          как title-only (пустой ввод и отказ поиска) — тем же renderFallback'ом. */}
      {searchOpen ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
          <ChatSearchResults
            state={searchState}
            q={filters.search}
            scope={searchScope}
            scopeChoice={scopeChoice}
            scopeOptions={['project', 'global']}
            projectName={project.name}
            personas={personas}
            isMobile={isMobile}
            autoFocusField={canAutoFocus}
            onQ={(v) => patch({ search: v })}
            onClose={closeSearch}
            onScope={setScopeChoice}
            onOpenChat={(chat) => { setOpenSwipeId(null); onSelect(chat); }}
            onClearQuery={() => patch({ search: '' })}
            onRetry={retrySearch}
            renderFallback={() => listArea}
          />
        </div>
      ) : listArea}

      {/* Меню маркировки чата общими тегами (fixed по якорю кнопки на карточке) */}
      {tagMenu && (() => {
        const target = sessions.find(x => x.id === tagMenu.sessionId);
        if (!target) return null;
        return (
          <TagAssignMenu
            anchor={tagMenu.anchor}
            registry={registry}
            selected={target.tags ?? []}
            onToggle={name => toggleTag(target, name)}
            onCreate={name => createTag(target, name)}
            onClose={() => setTagMenu(null)}
          />
        );
      })()}

      {/* Выбор темы чата: десктоп — меню по якорю, мобила — шторка */}
      {subjectMenu && subjectTarget && (
        <SubjectPickMenu
          anchor={subjectMenu.anchor}
          isMobile={isMobile}
          chat={subjectTarget}
          registry={subjects}
          onClose={() => setSubjectMenu(null)}
          onPick={id => { setSubjectMenu(null); moveChatSubject(subjectTarget, { subjectId: id }); }}
          // Закрытие — только успехом: на отказе выбор остаётся открытым с вводом
          onCreate={name => createSubjectFor(subjectTarget, name).then(() => { setSubjectMenu(null); })}
          onRelease={() => { setSubjectMenu(null); moveChatSubject(subjectTarget, { release: true }); }}
        />
      )}
      {renameSubject && (
        <SubjectRenameDialog
          subject={renameSubject}
          registry={subjects}
          onSave={name => doRenameSubject(renameSubject, name)}
          onClose={() => setRenameSubject(null)}
        />
      )}
      {deleteSubject && (
        <SubjectDeleteDialog
          subject={deleteSubject}
          chats={sessions.filter(c => c.subjectId === deleteSubject.id && rootOf(c).id === c.id).length}
          onConfirm={() => doDeleteSubject(deleteSubject)}
          onClose={() => setDeleteSubject(null)}
        />
      )}

      {deleteTarget && (
        // M2-B3: удаление — подтверждение вводом имени (ChatDeleteDialog, одно на
        // все входы: список, шапка, мобильный сегмент)
        <ChatDeleteDialog
          displayName={deleteTarget.name ?? 'Новый чат'}
          busy={deleteBusy}
          onConfirm={async () => {
            if (deleteBusyRef.current) return; // двойной тап — один запрос
            deleteBusyRef.current = true;
            setDeleteBusy(true);
            try { await handleDelete(); } finally { deleteBusyRef.current = false; setDeleteBusy(false); }
          }}
          onCancel={() => { if (!deleteBusy) setDeleteTarget(null); }}
        />
      )}
    </div>
  );
}
