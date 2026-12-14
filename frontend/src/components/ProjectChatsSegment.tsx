// Сегмент «Чаты» проекта на телефоне (screens-project.md, экран `pchats`):
// инлайн-поиск по чатам и веткам, дерево на ТЕХ ЖЕ ChatTreeRow, что и левый
// карман (Ф5): корень — строка 56 (аватар 32, название, время или метка фичи,
// точка непрочитанного), ветки — строки 48 с отступом, сворачивание ветки —
// отдельная цель 40 справа (шеврон из pocket-режима ChatTreeRow). Внизу «+ Чат»
// 48 над таббаром (в загрузке и ошибке скрыта — правило четырёх состояний).
//
// Четыре состояния: с данными — дерево под подписью-капом «Чаты · N»; пусто —
// «В проекте нет чатов» и «Новый чат»; загрузка — скелеты строк 56; ошибка —
// плитка с причиной и «Повторить». Пустая выдача поиска — компактный EmptyState.
//
// Дерево берётся из стора сессий проекта (listProjectSessions — тот же кэш, что
// у SessionList); свёрнутость ветвей — существующий стор useTreeCollapse
// (localStorage, ключ — projectId, тот же, что у кармана: дерево одно на две
// подачи). Поиск синхронный: чат виден, если его имя совпало, либо совпало имя
// в его поддереве (тогда предок виден как звено), либо у предка — buildChatTreeRows
// поднимает видимых потомков к видимому предку.
//
// «+ Чат» (конкурентность из постановки): создание делегировано вызывающему
// (createChat возвращает созданный чат); двойной тап гасит ref-блокировка до
// исхода запроса; созданный чат открывается ТОЛЬКО пока экран жив (mounted ref —
// ушёл с экрана, чат не вскрывается); отказ — тост-ошибка (showToast), promise
// не остаётся необработанным.
//
// M2-B3 · Действия чата из строки: у каждой строки — «⋮» (цель 40, отдельно от
// выбора чата и от шеврона ветки: раскрытие ветки 0 вызовов выбора, выбор чата
// 0 вызовов действий). Состав меню — ЕДИНЫЙ гейт разрешённых действий
// (allowedChatActionKeys, lib/chatActions): те же правила, что у карточки списка
// и шапки открытого чата; права роли и онлайн считаются там же. Исполнение —
// своё (сегмент сам пишет в api и обновляет свой список): переименование —
// диалог, тема — тот же SubjectPickMenu, что у списка и шапки (включая
// «Без темы»), теги/срок — те же меню, архив и возврат, удаление — подтверждение
// вводом имени. Гонка переноса темы — замок по чату и действию (двойной тап —
// одна запись), отказ — тост и исходная тема.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Archive, ArchiveRestore, Bell, BellOff, GitBranch, History, Hourglass, Layers, MoreVertical, Pencil, Plus, SearchX, Tags, Trash2 } from 'lucide-react';
import { C, FONT, FS, GROUP_COLORS, MODAL_W, R, SP, TB } from '../lib/design';
import { buildChatTreeRows, useTreeCollapse } from '../lib/chatTree';
import { hasUnread } from '../lib/chatReadState';
import { relTime } from '../lib/gitFormat';
import { listProjectSessions } from '../lib/sessionsList';
import { showToast } from '../lib/toast';
import { FEATURE_KIND_LABEL } from '../lib/chatGroups';
import { api } from '../lib/api';
import { updateChatFields, type ChatFieldsPatch } from '../lib/chatUpdate';
import { isArchivedChat } from '../lib/chatFilters';
import { expiryOptionLabel, formatExpiryDate, expiresAt } from '../lib/expiry';
import { readStoredUserId } from '../lib/offline';
import { useOnline } from '../hooks/useOnline';
import {
  CHAT_ACTION_ORDER, allowedChatActionKeys, createSubjectMoveGuard,
  type ChatActionKey, type SubjectMoveBody,
} from '../lib/chatActions';
import { addEdits, createdSubjectOrThrow, replaceSubjectsSerial } from '../lib/chatSubjects';
import { SubjectPickMenu, subjectHint } from './ChatSubjects';
import { TagAssignMenu } from './TagChip';
import { ChatDeleteDialog } from './chat/ChatDeleteDialog';
import { ExpiryPicker } from './chat/ExpiryPicker';
import type { Project, ProjectSubject, ProjectTag, Session } from '../types';
import type { FeatureIndexFeature } from '../types/featureIndex';
import { ChatTreeBranch, nestTreeRows } from './ChatTreeRow';
import { ChatSearchField } from './ChatSearchResults';
import { Badge, Button, EmptyState, Menu, MenuItem, Modal, ModalActions, SkeletonRow, TextField, type BadgeTone } from './ui';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';

// Тон метки фичи по bucket — тот же словарь, что у плашек состояния кармана (Ф5)
const BUCKET_TONE: Record<FeatureIndexFeature['bucket'], BadgeTone> = {
  attention: 'warning',
  running: 'accent',
  merged: 'success',
  idle: 'neutral',
  closed: 'neutral',
};

// Слово состояния, когда у фичи нет kind (старые ответы индекса)
const BUCKET_WORD: Record<FeatureIndexFeature['bucket'], string> = {
  attention: 'ждёт вас',
  running: 'идёт',
  merged: 'смержена',
  idle: 'на паузе',
  closed: 'готова',
};

interface Props {
  projectId: string;
  // Индекс фич проекта: метка фичи у чата — по привязке ключевого чата (keyChat)
  features?: FeatureIndexFeature[];
  currentSessionId?: string | null;
  // Создание чата: вызывающий решает, от чьего лица (дефолт-персона проекта и т.п.)
  createChat: () => Promise<Session>;
  // Выбор чата из дерева и открытие созданного (компонент зовёт, только пока жив)
  onSelectChat: (chat: Session) => void;
  // Список приехал — воркспейс подхватывает его в свой стор (как от SessionList)
  onSessionsListChanged?: (list: Session[]) => void;
  // Проект (M2-B3): права роли и авторства — в общем гейте действий; реестры тем
  // и тегов — из него же. Не передан — действия скрыты (гейту нечем считать права)
  project?: Project | null;
  // Ответ replace реестра тем (M2-B3д-4, блокер К3): владелец вносит его в prop
  // проекта, чтобы реестр у других входов (шапка, список) не отстаёт и следующий PUT
  // не перестраивал серверный реестр без ранее созданных тем. Не передан — prop
  // остаётся как есть; базой PUT всё равно служит локальный реестр компонента
  onSubjectsChanged?: (fresh: ProjectSubject[]) => void;
  // Онлайн (M2-B3): мутации online-only. Не передан — живое состояние соединения
  online?: boolean;
  // E (фича b2655510, Q1=А): карточки онбординга проекта — ПЕРВАЯ прокручиваемая
  // карточка потока «Чатов» (ProjectIntroCard → LeadCard → IntroDoneStrip по
  // стадии). Слот по образцу ChatList.scrollHeader (ChatList.tsx:68, :719-721):
  // первый элемент скролл-контейнера, уезжает вместе со списком и не держит
  // фиксированный низ. Гейт (взрослый флоу, sidebar-режим) — на вызывающем
  intro?: ReactNode;
}

// Аватар 32 в строке чата: кружок с инициалом (персона у чата может не быть)
function SegmentAvatar({ name }: { name: string }) {
  return (
    <span aria-hidden style={{
      width: 32, height: 32, borderRadius: R.full, flexShrink: 0,
      background: C.accentLight, color: C.accent,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 700,
    }}>
      {(name.trim()[0] ?? '·').toUpperCase()}
    </span>
  );
}

export function ProjectChatsSegment({
  projectId, features = [], currentSessionId = null,
  createChat, onSelectChat, onSessionsListChanged, project = null, onSubjectsChanged, online: onlineProp, intro,
}: Props) {
  const [q, setQ] = useState('');
  // Список чатов проекта: null — ещё не приехал (загрузка), error — отказ
  const [list, setList] = useState<{ sessions: Session[] | null; error: string | null }>({
    sessions: null, error: null,
  });
  const { collapsedIds, expandedIds, toggleCollapse } = useTreeCollapse(projectId);
  const onlineLive = useOnline();
  const online = onlineProp ?? onlineLive;
  // id текущего человека — для авторского гейта удаления (свой приватный чат
  // удаляет его автор): тот же источник, что у списка и шапки
  const myUserId = readStoredUserId();

  // Зеркало списка под оптимистичные правки: setState-updaterSide-эффекты не зовём,
  // а applyServer/patchLocal читают текущий состав из ref
  const sessionsRef = useRef<Session[]>([]);
  const commitSessions = useCallback((sessions: Session[]) => {
    sessionsRef.current = sessions;
    setList({ sessions, error: null });
    onSessionsListChanged?.(sessions);
  // onSessionsListChanged — стабильный колбэк воркспейса; в зависимостях не нужен
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Перечитывание списка: и при входе в сегмент, и по «Повторить» в ошибке
  const reload = useCallback(() => {
    setList({ sessions: null, error: null });
    listProjectSessions(projectId)
      .then(loaded => {
        sessionsRef.current = loaded;
        setList({ sessions: loaded, error: null });
        onSessionsListChanged?.(loaded);
      })
      .catch(e => setList({
        sessions: null,
        error: e instanceof Error ? e.message : 'Сайт не отдал страницу',
      }));
  // onSessionsListChanged — стабильный колбэк воркспейса; в зависимостях не нужен
  // (перечитывание привязано к проекту, не к ссылке на колбэк)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
  useEffect(() => { reload(); }, [reload]);

  // «+ Чат»: блокировка от двойного тапа и открытие только живого экрана
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    // Флаг — на каждом монтировании: в dev React (StrictMode) прогоняет эффекты
    // дважды, и без восстановления второй экземпляр считал бы себя мёртвым
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const newChat = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const created = await createChat();
      // Список обновить, чтобы новый чат встал в дерево; отказ обновления — тихий
      listProjectSessions(projectId)
        .then(loaded => {
          if (!mounted.current) return;
          sessionsRef.current = loaded;
          setList({ sessions: loaded, error: null });
          onSessionsListChanged?.(loaded);
        })
        .catch(() => {});
      // Устаревшее: чат открывается, только если экран тот же (компонент жив)
      if (mounted.current) onSelectChat(created);
    } catch (e) {
      showToast('Новый чат', e instanceof Error ? e.message : 'Не удалось создать чат');
    } finally {
      busy.current = false;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, createChat, onSelectChat]);

  const needle = q.trim().toLowerCase();
  const sessions = list.sessions ?? [];

  // Видимость под поиск: совпавший чат тянет за собой потомков, совпавшая ветка —
  // своих предков (иначе она поднялась бы в корни и структура ветки потерялась)
  const visibleIds = useMemo(() => {
    if (!needle) return null;
    const byId = new Map(sessions.map(s => [s.id, s]));
    const childrenOf = new Map<string, string[]>();
    for (const c of sessions) {
      const pid = c.parentSessionId;
      if (pid && pid !== c.id && byId.has(pid)) {
        const bucket = childrenOf.get(pid);
        if (bucket) bucket.push(c.id); else childrenOf.set(pid, [c.id]);
      }
    }
    const vis = new Set<string>();
    for (const c of sessions) {
      if (!(c.name ?? '').toLowerCase().includes(needle)) continue;
      // узел и всё поддерево
      const stack = [c.id];
      while (stack.length) {
        const id = stack.pop()!;
        if (vis.has(id)) continue;
        vis.add(id);
        for (const k of childrenOf.get(id) ?? []) stack.push(k);
      }
      // и все предки до корня
      let cur = c.parentSessionId ? byId.get(c.parentSessionId) : undefined;
      while (cur && !vis.has(cur.id)) { vis.add(cur.id); cur = cur.parentSessionId ? byId.get(cur.parentSessionId) : undefined; }
    }
    return vis;
  }, [sessions, needle]);

  // Ключевые чаты индекса (feature.keySessionId) — исключение из свёртки
  // родительской ветки: ключевой чат виден и при свёрнутой ветке (решение
  // владельца 12.12; подача раньше keyChatIds не передавала — 8283d92f)
  const keyChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of features) if (f.keySessionId) ids.add(f.keySessionId);
    return ids;
  }, [features]);

  const { rows } = useMemo(() => buildChatTreeRows(sessions, {
    isVisible: c => !visibleIds || visibleIds.has(c.id),
    collapsedIds,
    expandedIds,
    activeId: currentSessionId,
    keyChatIds,
  }), [sessions, visibleIds, collapsedIds, expandedIds, currentSessionId, keyChatIds]);
  const tree = useMemo(() => nestTreeRows(rows), [rows]);
  // Строка по id чата: глубина нужна строке-переходу (корень 56, ветка 48)
  const rowById = useMemo(() => new Map(rows.map(r => [r.chat.id, r])), [rows]);
  // Метка фичи у чата: ключевой чат привязки (keyChat) — имя чата при этом своё
  const featureByChat = useMemo(() => {
    const map = new Map<string, FeatureIndexFeature>();
    for (const f of features) {
      const chatId = f.keyChat?.chatId;
      if (chatId) map.set(chatId, f);
    }
    return map;
  }, [features]);

  const noHits = !!needle && rows.length === 0;
  const nothing = !needle && sessions.length === 0;
  const loading = list.sessions === null && !list.error;

  // === Действия чата из строки (M2-B3) ===
  // Состав — ЕДИНЫЙ гейт (lib/chatActions): онлайн, права роли и авторства, каналы
  // сегмента. Каналы: закрепление, стена и вики здесь не живут (pin — личная
  // отметка хаба, стена — воркспейс, вики — хук на карточку); тема — только у
  // корневого чата (ветки темы не имеют: те же правила, что у списка)
  const segmentChannels = (chat: Session): Partial<Record<ChatActionKey, boolean>> => ({
    pin: false,
    wall: false,
    wiki: false,
    subject: !chat.parentSessionId,
  });
  const allowedFor = (chat: Session): Set<ChatActionKey> =>
    new Set(allowedChatActionKeys({
      entry: 'segment', online: online && !!project, project, chat, myUserId,
      channels: segmentChannels(chat),
    }));

  // Состояния меню строки: якорь — rect «⋮» (он исчезнет вместе с меню)
  const [menuFor, setMenuFor] = useState<{ chat: Session; anchor: DOMRect } | null>(null);
  const [subjectFor, setSubjectFor] = useState<{ chat: Session; anchor: DOMRect } | null>(null);
  const [tagsFor, setTagsFor] = useState<{ chat: Session; anchor: DOMRect } | null>(null);
  const [expiryFor, setExpiryFor] = useState<{ chat: Session; anchor: DOMRect } | null>(null);
  const [renameFor, setRenameFor] = useState<Session | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteFor, setDeleteFor] = useState<Session | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Реестр тем — локальная копия project.subjectRegistry: создание темы из выбора
  // сразу видно в меню (тот же приём, что у tagRegistry в шапке)
  const [subjectReg, setSubjectReg] = useState<ProjectSubject[]>(() => project?.subjectRegistry ?? []);
  useEffect(() => { setSubjectReg(project?.subjectRegistry ?? []); }, [project?.id, project?.subjectRegistry]);

  // Блокировка по чату на время запроса: мутация одного чата не накладывается
  // сама на себя (второй тап в окно полёта уходит впустую)
  const busyChats = useRef(new Set<string>());
  const subjectGuardRef = useRef(createSubjectMoveGuard());

  const patchLocal = (id: string, patch: Partial<Session>) => {
    if (!mounted.current) return;
    const next = sessionsRef.current.map(c => (c.id === id ? { ...c, ...patch } : c));
    sessionsRef.current = next;
    setList(prev => (prev.sessions ? { sessions: next, error: null } : prev));
  };
  const applyServer = (updated: Session) => {
    if (!mounted.current) return;
    commitSessions(sessionsRef.current.map(c => (c.id === updated.id ? updated : c)));
  };
  // Оптимистичная мутация полей чата: патч в список, PUT, при отказе — откат
  // и тост (без необработанного rejection)
  const mutate = (chat: Session, patch: ChatFieldsPatch, optimistic: Partial<Session>, rollback: Partial<Session>, failTitle: string) => {
    if (busyChats.current.has(chat.id)) return;
    busyChats.current.add(chat.id);
    patchLocal(chat.id, optimistic);
    updateChatFields(chat, patch)
      .then(updated => { applyServer(updated); })
      .catch(e => {
        patchLocal(chat.id, rollback);
        showToast(failTitle, e instanceof Error ? e.message : 'Не удалось изменить чат', 'info');
      })
      .finally(() => { busyChats.current.delete(chat.id); });
  };

  // Перенос темы: замок по чату и действию на время запроса — двойной тап одной
  // записи; выбор другой темы замещает полёт, его поздний ответ строку не меняет;
  // отказ — исходная тема и тост
  const moveSubject = (chat: Session, body: SubjectMoveBody) => {
    if (!project) return;
    const token = subjectGuardRef.current.begin(chat.id, body);
    if (!token) return;
    const before = chat;
    const patch = 'release' in body
      ? { subjectId: null, subjectSource: null }
      : { subjectId: body.subjectId, subjectSource: 'human' as const };
    patchLocal(chat.id, patch);
    api.projects.subjects.moveSession(project.id, chat.id, body)
      .then(updated => {
        if (!subjectGuardRef.current.isCurrent(chat.id, token)) return;
        subjectGuardRef.current.end(chat.id, token);
        applyServer(updated);
      })
      .catch((e: unknown) => {
        // Отказ замещённого выбора не откатывает: строку держит более поздний перенос
        if (!subjectGuardRef.current.isCurrent(chat.id, token)) return;
        subjectGuardRef.current.end(chat.id, token);
        patchLocal(chat.id, {
          subjectId: before.subjectId ?? null,
          subjectSource: before.subjectSource ?? null,
        });
        showToast('Тема чата', e instanceof Error ? e.message : 'Не удалось перенести чат', 'info');
      });
  };
  // Новая тема из выбора: заводится (PUT реестра) и сразу принимает чат. Отказ НЕ
  // гасим (M2-B3д, блокер 2): промис уходит телу выбора — оно покажет тост с
  // серверным текстом и оставит ввод; меню закрывается только успехом.
  // Соответствие созданной темы — по id из результата replace, не по дословному
  // имени (M2-B3д-3, блокер К4): серверный санитайзер перерисовывает имя
  // («Работа!» → «Работа»), find по имени не находил тему — чат оставался на
  // месте, а меню закрывалось «успехом»; при отсутствии соответствия
  // createdSubjectOrThrow бросает — меню не закрывается и ввод не теряется.
  // База PUT (M2-B3д-5, блокер 3) — очередь реестра проекта: правки строятся
  // в момент отправки по общему источнику (ответ предыдущей записи через
  // очередь; локальный subjectReg — страховка первой операции). Последовательное
  // создание из ДРУГОГО входа до прихода ответа первого PUT не стирает первую
  // тему: её база уже несёт ответ. Ответ уходит владельцу (onSubjectsChanged) —
  // prop проекта не отстаёт от реестра, видимого человеку
  const createSubjectFor = (chat: Session, name: string): Promise<unknown> => {
    if (!project) return Promise.resolve();
    let before = subjectReg;
    return replaceSubjectsSerial(project.id, base => { before = base; return addEdits(base, name); }, subjectReg)
      .then(fresh => {
        setSubjectReg(fresh);
        onSubjectsChanged?.(fresh);
        moveSubject(chat, { subjectId: createdSubjectOrThrow(fresh, before).id });
      });
  };

  // Исполнение действия строки: меню уже закрыто (якорь — у закрывающегося «⋮»)
  const runAction = (key: ChatActionKey, chat: Session) => {
    switch (key) {
      case 'rename':
        setRenameDraft(chat.name ?? '');
        setRenameFor(chat);
        break;
      case 'tags':
        setTagsFor({ chat, anchor: menuFor?.anchor ?? new DOMRect() });
        break;
      case 'subject':
        setSubjectFor({ chat, anchor: menuFor?.anchor ?? new DOMRect() });
        break;
      case 'notify': {
        const muted = !(chat.notificationsMuted ?? false);
        mutate(chat, { notificationsMuted: muted }, { notificationsMuted: muted },
          { notificationsMuted: chat.notificationsMuted ?? false }, 'Уведомления');
        break;
      }
      case 'dossier': {
        const excluded = !(chat.excludeFromDossiers ?? false);
        mutate(chat, { excludeFromDossiers: excluded }, { excludeFromDossiers: excluded },
          { excludeFromDossiers: chat.excludeFromDossiers ?? false }, 'История решений');
        break;
      }
      case 'expiry':
        setExpiryFor({ chat, anchor: menuFor?.anchor ?? new DOMRect() });
        break;
      case 'archive': {
        // Направление и итог — через isArchivedChat (признак производный, не
        // сравнение updatedAt/archivedAt); возврат из архива виден по строке
        if (busyChats.current.has(chat.id)) break;
        busyChats.current.add(chat.id);
        const archived = !isArchivedChat(chat);
        updateChatFields(chat, { archived })
          .then(s => { applyServer(s); showToast('Архив', archived ? 'Чат убран в архив' : 'Чат вернулся в список', 'info'); })
          .catch(e => showToast('Архив', e instanceof Error ? e.message : 'Не удалось изменить архив чата', 'info'))
          .finally(() => { busyChats.current.delete(chat.id); });
        break;
      }
      case 'delete':
        setDeleteFor(chat);
        break;
      default:
        break;
    }
  };

  const confirmRename = () => {
    const chat = renameFor;
    if (!chat) return;
    const next = renameDraft.trim();
    // Пустое поле или имя без изменений — просто выходим, запрос не шлём
    if (!next || next === (chat.name ?? '')) { setRenameFor(null); return; }
    mutate(chat, { name: next }, { name: next }, { name: chat.name }, 'Переименование');
    setRenameFor(null);
  };

  const toggleTag = (chat: Session, name: string) => {
    const cur = chat.tags ?? [];
    const has = cur.some(t => t.toLowerCase() === name.toLowerCase());
    const next = has ? cur.filter(t => t.toLowerCase() !== name.toLowerCase()) : [...cur, name];
    mutate(chat, { tags: next }, { tags: next }, { tags: cur }, 'Теги');
  };
  // Новый тег: в реестр проекта и сразу на чат (тот же путь, что у шапки)
  const createTag = (chat: Session, name: string) => {
    if (!project) return;
    const reg = project.tagRegistry ?? [];
    const nextReg: ProjectTag[] = [...reg, { name, order: reg.length, color: GROUP_COLORS[reg.length % GROUP_COLORS.length] }];
    api.projects.updateTags(project.id, nextReg).catch(() => {});
    if (!(chat.tags ?? []).some(t => t.toLowerCase() === name.toLowerCase())) toggleTag(chat, name);
  };

  const confirmDelete = () => {
    const chat = deleteFor;
    if (!chat) return Promise.resolve();
    if (busyChats.current.has(chat.id)) return Promise.resolve();
    busyChats.current.add(chat.id);
    setDeleteBusy(true);
    return api.sessions.delete(projectId, chat.id)
      .then(() => {
        commitSessions(sessionsRef.current.filter(c => c.id !== chat.id));
        setDeleteFor(null);
        // Открытый удалённый чат закрывает воркспейс по серверному событию —
        // списку достаточно уйти из удалённого
      })
      .catch(e => showToast('Удаление чата', e instanceof Error ? e.message : 'Не удалось удалить чат', 'info'))
      .finally(() => { busyChats.current.delete(chat.id); setDeleteBusy(false); });
  };

  // Подпись и иконка действия строки — с состоянием чата (мьют, досье, срок, архив)
  const actionMeta = (key: ChatActionKey, chat: Session): { icon: ReactNode; label: string; hint?: string; danger?: boolean } => {
    switch (key) {
      case 'rename': return { icon: <Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Переименовать' };
      case 'tags': return { icon: <Tags size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Теги' };
      case 'subject': return {
        icon: <Layers size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Тема',
        hint: subjectHint(chat, subjectReg),
      };
      case 'notify': return chat.notificationsMuted
        ? { icon: <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Включить уведомления' }
        : { icon: <BellOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Заглушить' };
      case 'dossier': return {
        icon: <History size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: chat.excludeFromDossiers ? 'Досье: не сохраняются' : 'Досье: сохраняются',
      };
      case 'expiry': return {
        icon: <Hourglass size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
        label: chat.expiresAfterMinutes ? `Хранить: ${expiryOptionLabel(chat.expiresAfterMinutes)}` : 'Срок хранения',
      };
      case 'archive': return isArchivedChat(chat)
        ? { icon: <ArchiveRestore size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Вернуть из архива' }
        : { icon: <Archive size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'В архив' };
      case 'delete': return { icon: <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: 'Удалить', danger: true };
      default: return { icon: <Pencil size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />, label: key };
    }
  };

  // Строка-переход в чат: корень 56 с аватаром 32, ветка 48 с иконкой ветки.
  // Отступ глубины ставит обёртка ChatTreeRow (pocket-режим), кнопка добавляет
  // только внутренние поля и место под «⋮» и шеврон справа.
  const renderChatRow = (chat: Session) => {
    const row = rowById.get(chat.id);
    const depth = row?.depth ?? 0;
    const isRoot = depth === 0;
    const current = chat.id === currentSessionId;
    const name = chat.name ?? 'Новый чат';
    const feat = featureByChat.get(chat.id);
    const unread = hasUnread(chat.updatedAt, chat.id, chat.lastReadAt);
    const allowed = allowedFor(chat);
    const hasMenu = allowed.size > 0;
    // Место справа: шеврон ветки (отдельная цель, рисует ChatTreeRow) + «⋮»
    const rightPad = (row?.hasChildren ? TB.iconHitMobile : 0) + (hasMenu ? TB.iconHitMobile : 0);
    return (
      <Fragment key={chat.id}>
        <button
          type="button"
          data-testid={`segment-chat-${chat.id}`}
          aria-current={current ? 'page' : undefined}
          onClick={() => onSelectChat(chat)}
          style={{
            height: '100%', width: '100%', boxSizing: 'border-box',
            display: 'flex', alignItems: 'center', gap: SP.md,
            padding: `0 ${rightPad || SP.lg}px 0 ${isRoot ? SP.lg : 0}px`,
            border: 'none', cursor: 'pointer', textAlign: 'left',
            background: current ? C.bgSelected : 'transparent',
            fontFamily: FONT.sans,
          }}
        >
          {isRoot
            ? <SegmentAvatar name={name} />
            : <GitBranch size={14} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />}
          <span style={{
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontSize: FS.md, fontWeight: current ? 600 : 400,
            color: current ? C.textHeading : C.textPrimary,
          }}>
            {name}
          </span>
          {/* Время или метка фичи: у ключевого чата фичи время уступает метке */}
          {feat
            ? <Badge tone={BUCKET_TONE[feat.bucket]} size="xs">{feat.kind ? FEATURE_KIND_LABEL[feat.kind] : BUCKET_WORD[feat.bucket]}</Badge>
            : <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textMuted }}>{relTime(chat.updatedAt)}</span>}
          {unread && (
            <span title="Непрочитано" aria-label="Непрочитано" style={{
              width: 8, height: 8, borderRadius: R.full, background: C.accent, flexShrink: 0,
            }} />
          )}
        </button>
        {/* «⋮» — действия чата (M2-B3): отдельная цель 40, НЕ внутри кнопки строки
            (вложенный button невалиден) и не шеврон: раскрытие ветки и выбор чата
            её не вызывают. Позиция — правый край; при ветке уступает шеврону */}
        {hasMenu && (
          <button
            type="button"
            data-testid={`segment-chat-actions-${chat.id}`}
            aria-label={`Действия с чатом: ${name}`}
            onClick={e => {
              e.stopPropagation();
              setMenuFor({ chat, anchor: (e.currentTarget as HTMLElement).getBoundingClientRect() });
            }}
            style={{
              position: 'absolute', right: row?.hasChildren ? TB.iconHitMobile : 0,
              top: '50%', transform: 'translateY(-50%)', zIndex: 3,
              width: TB.iconHitMobile, height: TB.iconHitMobile,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              border: 'none', background: 'transparent', cursor: 'pointer',
              color: C.textMuted, padding: 0,
            }}
          >
            <MoreVertical size={16} strokeWidth={ICON_STROKE} />
          </button>
        )}
      </Fragment>
    );
  };

  // Меню действий строки: только разрешённые ключи в каноническом порядке
  const menuItems = menuFor
    ? CHAT_ACTION_ORDER.filter(k => allowedFor(menuFor.chat).has(k)).map(k => {
      const m = actionMeta(k, menuFor.chat);
      return (
        <MenuItem
          key={k}
          isMobile
          icon={m.icon}
          label={m.label}
          hint={m.hint}
          danger={m.danger}
          onClick={() => { const chat = menuFor.chat; setMenuFor(null); runAction(k, chat); }}
        />
      );
    })
    : null;

  return (
    <div data-testid="segment-chats" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Инлайн-поиск по чатам и веткам */}
      <div style={{ flexShrink: 0, padding: `${SP.xs}px ${SP.lg}px ${SP.sm}px` }}>
        <ChatSearchField
          q={q}
          onQ={setQ}
          onClose={() => setQ('')}
          isMobile
          autoFocus={false}
          placeholder="Поиск в проекте"
          ariaLabel="Поиск в проекте"
        />
      </div>

      {/* Область потока. E (Q1=А): intro — первый элемент потока (образец
          ChatList.tsx:719-721): карточки онбординга уезжают вместе со списком */}
      <div data-testid="segment-chats-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {intro}
        {loading ? (
          // Загрузка — скелеты строк 56 (правило четырёх состояний)
          <div aria-busy="true" aria-label="Загрузка чатов">
            {Array.from({ length: 6 }, (_, i) => <SkeletonRow key={i} isMobile />)}
          </div>
        ) : list.error ? (
          <EmptyState
            error
            onRetry={reload}
            icon={<SearchX size={ICON_SIZE.lg} strokeWidth={2} />}
            title="Дерево чатов не загрузилось"
            subtitle={list.error}
          />
        ) : noHits ? (
          <EmptyState
            compact inline
            icon={<SearchX size={ICON_SIZE.lg} strokeWidth={2} />}
            title="Ничего не нашлось"
            subtitle={<>По «{q.trim()}» нет ни чатов, ни веток.</>}
          />
        ) : nothing ? (
          <EmptyState
            icon={<SearchX size={ICON_SIZE.lg} strokeWidth={2} />}
            title="В проекте нет чатов"
            subtitle="Начните разговор — он встанет сюда, а ветки лягут под ним."
            action={<Button variant="primary" isMobile dataTestId="segment-empty-new-chat" onClick={newChat}>Новый чат</Button>}
          />
        ) : (
          <>
            <div style={{
              padding: `${SP.xs}px ${SP.lg}px`, fontSize: FS.xs, fontWeight: 700,
              letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary,
            }}>
              Чаты · {rows.length}
            </div>
            {tree.map(node => (
              <ChatTreeBranch
                key={node.row.chat.id}
                node={node}
                isMobile
                pocket
                onToggleCollapse={toggleCollapse}
                renderCard={renderChatRow}
              />
            ))}
          </>
        )}
      </div>

      {/* «+ Чат» 48 над таббаром; в загрузке и ошибке скрыт (правило состояний) */}
      {!loading && !list.error && (
        <div style={{
          flexShrink: 0, padding: `${SP.sm}px ${SP.lg}px ${SP.md}px`,
          borderTop: `1px solid ${C.borderLight}`,
        }}>
          <Button
            variant="primary"
            isMobile
            style={{ width: '100%', height: 48 }}
            leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            dataTestId="segment-new-chat"
            onClick={newChat}
          >
            Чат
          </Button>
        </div>
      )}

      {/* Слои действий строки (M2-B3): меню, выбор темы, теги, срок, переименование,
          удаление с подтверждением именем. Все — по якорю закрывшегося «⋮» */}
      {menuFor && (
        <Menu
          anchor={menuFor.anchor}
          onClose={() => setMenuFor(null)}
          isMobile
          minWidth={240}
          maxHeight={CHAT_ACTION_ORDER.length * 44 + 20}
        >
          {menuItems}
        </Menu>
      )}
      {subjectFor && project && (
        <SubjectPickMenu
          anchor={subjectFor.anchor}
          isMobile
          chat={subjectFor.chat}
          registry={subjectReg}
          onClose={() => setSubjectFor(null)}
          onPick={id => { setSubjectFor(null); moveSubject(subjectFor.chat, { subjectId: id }); }}
          // Закрытие — только успехом: на отказе выбор остаётся открытым с вводом
          onCreate={name => createSubjectFor(subjectFor.chat, name).then(() => { setSubjectFor(null); })}
          onRelease={() => { setSubjectFor(null); moveSubject(subjectFor.chat, { release: true }); }}
        />
      )}
      {tagsFor && project && (
        <TagAssignMenu
          anchor={tagsFor.anchor}
          registry={project.tagRegistry ?? []}
          selected={tagsFor.chat.tags ?? []}
          onToggle={name => toggleTag(tagsFor.chat, name)}
          onCreate={name => createTag(tagsFor.chat, name)}
          onClose={() => setTagsFor(null)}
        />
      )}
      {expiryFor && (
        <Menu anchor={expiryFor.anchor} onClose={() => setExpiryFor(null)} minWidth={260} maxHeight={220} isMobile>
          <div style={{ padding: '6px 8px 8px' }} onClick={e => e.stopPropagation()}>
            <ExpiryPicker
              value={expiryFor.chat.expiresAfterMinutes}
              columns={2}
              onChange={minutes => {
                const chat = expiryFor.chat;
                setExpiryFor(null);
                if (minutes === (chat.expiresAfterMinutes ?? null)) return;
                mutate(chat, { expiresAfterMinutes: minutes }, { expiresAfterMinutes: minutes },
                  { expiresAfterMinutes: chat.expiresAfterMinutes ?? null }, 'Время жизни');
              }}
            />
            {expiresAt(expiryFor.chat) && (
              <p style={{ margin: '8px 0 0', fontSize: 11.5, color: C.textMuted, lineHeight: 1.4 }}>
                Удалится ~{formatExpiryDate(expiresAt(expiryFor.chat)!)}, если не будет активности.
              </p>
            )}
          </div>
        </Menu>
      )}
      {renameFor && (
        <Modal
          title="Переименовать чат"
          width={MODAL_W.form}
          onClose={() => setRenameFor(null)}
          footer={
            <ModalActions
              confirmLabel="Сохранить"
              confirmDisabled={!renameDraft.trim()}
              onConfirm={confirmRename}
              onCancel={() => setRenameFor(null)}
            />
          }
        >
          <TextField
            autoFocus
            value={renameDraft}
            onChange={setRenameDraft}
            onEnter={confirmRename}
            title="Название чата"
          />
        </Modal>
      )}
      {deleteFor && (
        <ChatDeleteDialog
          displayName={deleteFor.name ?? 'Новый чат'}
          busy={deleteBusy}
          onConfirm={confirmDelete}
          onCancel={() => { if (!deleteBusy) setDeleteFor(null); }}
        />
      )}
    </div>
  );
}
