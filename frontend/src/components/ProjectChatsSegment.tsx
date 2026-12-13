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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, Plus, SearchX } from 'lucide-react';
import { C, FONT, FS, R, SP, TB } from '../lib/design';
import { buildChatTreeRows, useTreeCollapse } from '../lib/chatTree';
import { hasUnread } from '../lib/chatReadState';
import { relTime } from '../lib/gitFormat';
import { listProjectSessions } from '../lib/sessionsList';
import { showToast } from '../lib/toast';
import { FEATURE_KIND_LABEL } from '../lib/chatGroups';
import type { Session } from '../types';
import type { FeatureIndexFeature } from '../types/featureIndex';
import { ChatTreeBranch, nestTreeRows } from './ChatTreeRow';
import { ChatSearchField } from './ChatSearchResults';
import { Badge, Button, EmptyState, SkeletonRow, type BadgeTone } from './ui';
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
  createChat, onSelectChat, onSessionsListChanged,
}: Props) {
  const [q, setQ] = useState('');
  // Список чатов проекта: null — ещё не приехал (загрузка), error — отказ
  const [list, setList] = useState<{ sessions: Session[] | null; error: string | null }>({
    sessions: null, error: null,
  });
  const { collapsedIds, expandedIds, toggleCollapse } = useTreeCollapse(projectId);

  // Перечитывание списка: и при входе в сегмент, и по «Повторить» в ошибке
  const reload = useCallback(() => {
    setList({ sessions: null, error: null });
    listProjectSessions(projectId)
      .then(loaded => {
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

  // Строка-переход в чат: корень 56 с аватаром 32, ветка 48 с иконкой ветки.
  // Отступ глубины ставит обёртка ChatTreeRow (pocket-режим), кнопка добавляет
  // только внутренние поля и место под цель сворачивания справа.
  const renderChatRow = (chat: Session) => {
    const row = rowById.get(chat.id);
    const depth = row?.depth ?? 0;
    const isRoot = depth === 0;
    const current = chat.id === currentSessionId;
    const name = chat.name ?? 'Новый чат';
    const feat = featureByChat.get(chat.id);
    const unread = hasUnread(chat.updatedAt, chat.id, chat.lastReadAt);
    return (
      <button
        type="button"
        data-testid={`segment-chat-${chat.id}`}
        aria-current={current ? 'page' : undefined}
        onClick={() => onSelectChat(chat)}
        style={{
          height: '100%', width: '100%', boxSizing: 'border-box',
          display: 'flex', alignItems: 'center', gap: SP.md,
          padding: `0 ${row?.hasChildren ? TB.iconHitMobile : SP.lg}px 0 ${isRoot ? SP.lg : 0}px`,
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
    );
  };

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

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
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
    </div>
  );
}
