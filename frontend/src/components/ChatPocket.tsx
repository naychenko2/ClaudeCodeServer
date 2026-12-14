// Левый карман проекта (primitives.md, «Левый карман»; витрина kit.html, раздел
// «Левый карман»): дровер поверх чата. Ширина = экран − 48, шапка 56 (проект
// PT Serif FS.xl и крестик 40), ряд из инлайн-поиска и «+ Чат», дерево: группы
// «Фичи» (точка, название, слово состояния) и «Чаты» (строки 56 с аватаром 32;
// ветки 48 с отступом 48, раскрытие — отдельная цель 40 справа), внизу строка 56
// «Все чаты и проекты». Закрывают крестик, тап по полоске (затемнение), Esc
// (стек слоёв Ф2 — layerStack) и выбор чата. Свайпа нет (открытый вопрос 2).
//
// Дерево берётся из ГОТОВЫХ сторов: вызывающий передаёт sessions (список чатов
// проекта) и features (индекс фич) пропсами — своего кэша и запросов у кармана нет.
// Свёрнутость ветвей — существующий стор useTreeCollapse (localStorage). Фильтр
// поиска синхронный, по названию: чат и фича видны, если их имя содержит запрос;
// buildChatTreeRows сам поднимает видимых потомков к видимому предку.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, GitBranch, Plus, SearchX, X } from 'lucide-react';
import { C, FONT, FS, R, SHADOW, SP, TB, Z } from '../lib/design';
import { useWindowWidth } from '../lib/breakpoints';
import { getPopupDepth } from '../lib/popupEscape';
import { handleEscapeTop, pushLayer, releaseLayer } from '../lib/layerStack';
import { buildChatTreeRows, useTreeCollapse } from '../lib/chatTree';
import { FEATURE_KIND_LABEL } from '../lib/chatGroups';
import { relTime } from '../lib/gitFormat';
import type { Session } from '../types';
import type { FeatureIndexFeature } from '../types/featureIndex';
import { ChatTreeBranch, nestTreeRows } from './ChatTreeRow';
import { ChatSearchField } from './ChatSearchResults';
import { SidebarSection } from './ui/SidebarSection';
import { Badge, Button, EmptyState, IconButton, type BadgeTone } from './ui';
import { TONE_DOT } from './ui/Badge';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';

// id слоя кармана в стеке Esc: карман на экране один, id стабилен
const LAYER_ID = 'chat-pocket';

// Точка фичи по bucket — тон из того же словаря, что у плашек состояния
const BUCKET_TONE: Record<FeatureIndexFeature['bucket'], BadgeTone> = {
  attention: 'warning',
  running: 'accent',
  merged: 'success',
  idle: 'neutral',
  closed: 'neutral',
};

// Полоска, которую карман оставляет открытой справа (primitives.md: «Ширина =
// экран − 48»): тап по ней закрывает карман
const STRIP = 48;

interface Props {
  projectName: string;
  // Ключ стора свёрнутых ветвей (useTreeCollapse) — id проекта
  projectId: string;
  // Готовые списки сторов: вызывающий читает сессии проекта и индекс фич сам
  sessions: Session[];
  features?: FeatureIndexFeature[];
  currentSessionId?: string | null;
  onSelectChat: (chat: Session) => void;
  onClose: () => void;
  onNewChat?: () => void;
  onAllChats?: () => void;
}

// Аватар 32 в строке чата: кружок с инициалом (персона у чата может не быть,
// а список сторов персон в карман не приезжает)
function PocketAvatar({ name }: { name: string }) {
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

export function ChatPocket({
  projectName, projectId, sessions, features = [], currentSessionId = null,
  onSelectChat, onClose, onNewChat, onAllChats,
}: Props) {
  const [q, setQ] = useState('');
  const windowWidth = useWindowWidth();
  const { collapsedIds, expandedIds, toggleCollapse } = useTreeCollapse(projectId);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Слой стека Esc (Ф2): capture-обработчик на document, как у MobileSheet —
  // Esc снимает верхний слой и не пускает событие к нижним
  useEffect(() => {
    pushLayer(LAYER_ID, () => onCloseRef.current());
    const handler = (e: KeyboardEvent) => {
      if (getPopupDepth() > 0) return;
      if (handleEscapeTop(e, LAYER_ID)) e.stopPropagation();
    };
    document.addEventListener('keydown', handler, true);
    return () => {
      releaseLayer(LAYER_ID);
      document.removeEventListener('keydown', handler, true);
    };
  }, []);

  const needle = q.trim().toLowerCase();

  // Ключевые чаты индекса (feature.keySessionId) — исключение из свёртки
  // родительской ветки: ключевой чат виден и при свёрнутой ветке (решение
  // владельца 12.12; подача раньше keyChatIds не передавала — 8283d92f)
  const keyChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of features) if (f.keySessionId) ids.add(f.keySessionId);
    return ids;
  }, [features]);

  // Дерево из готового списка: фильтр синхронный, по названию чата
  const { rows } = useMemo(() => buildChatTreeRows(sessions, {
    isVisible: c => !needle || (c.name ?? '').toLowerCase().includes(needle),
    collapsedIds,
    expandedIds,
    activeId: currentSessionId,
    keyChatIds,
  }), [sessions, needle, collapsedIds, expandedIds, currentSessionId, keyChatIds]);
  const tree = useMemo(() => nestTreeRows(rows), [rows]);
  // Строка по id чата: глубина и наличие детей нужны строке-переходу
  const rowById = useMemo(() => new Map(rows.map(r => [r.chat.id, r])), [rows]);
  const shownFeatures = useMemo(
    () => (needle ? features.filter(f => f.title.toLowerCase().includes(needle)) : features),
    [features, needle],
  );

  // Выбор чата закрывает карман (primitives.md: «закрывают … и выбор чата»)
  const pick = (chat: Session) => { onSelectChat(chat); onClose(); };

  const noHits = !!needle && rows.length === 0 && shownFeatures.length === 0;
  const nothing = !needle && rows.length === 0 && shownFeatures.length === 0;

  // Строка-переход в чат: корень 56 с аватаром 32, ветка 48 с иконкой ветки.
  // Отступ глубины ставит обёртка ChatTreeRow (pocket-режим), кнопка добавляет
  // только внутренние поля и место под цель раскрытия справа.
  const renderChatRow = (chat: Session) => {
    const row = rowById.get(chat.id);
    const depth = row?.depth ?? 0;
    const isRoot = depth === 0;
    const current = chat.id === currentSessionId;
    const name = chat.name ?? 'Новый чат';
    return (
      <button
        type="button"
        data-testid={`pocket-chat-${chat.id}`}
        aria-current={current ? 'page' : undefined}
        onClick={() => pick(chat)}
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
          ? <PocketAvatar name={name} />
          : <GitBranch size={14} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />}
        <span style={{
          flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          fontSize: FS.md, fontWeight: current ? 600 : 400,
          color: current ? C.textHeading : C.textPrimary,
        }}>
          {name}
        </span>
        <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textMuted }}>
          {relTime(chat.updatedAt)}
        </span>
      </button>
    );
  };

  return createPortal(
    <div
      data-testid="pocket-backdrop"
      // Тап по полоске чата (затемнение справа от кармана) закрывает карман
      onPointerDown={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: C.overlay, zIndex: Z.modal }}
    >
      <div
        role="dialog"
        aria-label="Чаты проекта"
        data-testid="pocket"
        style={{
          position: 'fixed', left: 0, top: 0, bottom: 0,
          width: Math.max(0, windowWidth - STRIP),
          background: C.bgCard,
          borderTopRightRadius: R.sheet, borderBottomRightRadius: R.sheet,
          boxShadow: SHADOW.modal,
          display: 'flex', flexDirection: 'column', overflow: 'hidden', boxSizing: 'border-box',
        }}
      >
        {/* Шапка 56: проект PT Serif FS.xl и крестик 40 */}
        <div style={{
          height: TB.heightMobile, flexShrink: 0,
          display: 'flex', alignItems: 'center', gap: SP.sm,
          padding: `0 ${SP.xs}px 0 ${SP.lg}px`,
        }}>
          <span style={{
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontFamily: FONT.serif, fontWeight: 700, fontSize: FS.xl, color: C.textHeading,
          }}>
            {projectName}
          </span>
          <IconButton size="md" isMobile tone="muted" ariaLabel="Закрыть карман" onClick={onClose}>
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </IconButton>
        </div>

        {/* Ряд: инлайн-поиск и «+ Чат» */}
        <div style={{
          flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.sm,
          padding: `0 ${SP.lg}px ${SP.sm}px`,
        }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            {/* Без inline-варианта ChatSearchField: он живёт в незакоммиченной работе
                соседнего шага (Х1). Поле в кармане — с рамкой поля (как .field макета),
                крестик очищает запрос. */}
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
          {onNewChat && (
            <Button
              variant="primary"
              pill
              isMobile
              leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              dataTestId="pocket-new-chat"
              onClick={onNewChat}
            >
              Чат
            </Button>
          )}
        </div>

        {/* Дерево: сначала «Фичи», потом «Чаты» (порядок спеки) */}
        <div style={{
          flex: 1, minHeight: 0, overflowY: 'auto',
          borderTop: `1px solid ${C.borderLight}`,
        }}>
          {noHits ? (
            <EmptyState
              compact inline
              icon={<SearchX size={ICON_SIZE.lg} strokeWidth={2} />}
              title="Ничего не нашлось"
              subtitle={<>По «{q.trim()}» нет ни чатов, ни фич.</>}
            />
          ) : nothing ? (
            <EmptyState
              compact inline
              icon={<SearchX size={ICON_SIZE.lg} strokeWidth={2} />}
              title="В проекте нет чатов"
              subtitle="Начните разговор — он появится здесь, а ветки встанут под ним."
            />
          ) : (
            <>
              {shownFeatures.length > 0 && (
                <SidebarSection title="Фичи" count={shownFeatures.length} defaultOpen>
                  {shownFeatures.map(f => {
                    const tone = BUCKET_TONE[f.bucket];
                    return (
                      // Не кнопка: действия к фиче пока нет (переход — за пределами Ф5),
                      // а <button> без onClick объявляет пустое действие скринридеру.
                      // При заведении перехода в фичу — вернуть действие (или ссылку).
                      <div
                        key={f.featureId}
                        data-testid={`pocket-feature-${f.featureId}`}
                        style={{
                          width: '100%', boxSizing: 'border-box',
                          minHeight: TB.heightMobile,
                          display: 'flex', alignItems: 'center', gap: SP.md,
                          padding: `0 ${SP.md}px 0 ${SP.lg}px`,
                          textAlign: 'left', fontFamily: FONT.sans,
                          // Неинтерактивная строка — курсор как у текста, не стрелка-«кнопка»
                          cursor: 'default',
                        }}
                      >
                        <span aria-hidden style={{
                          width: 8, height: 8, borderRadius: R.full, flexShrink: 0,
                          background: TONE_DOT[tone],
                        }} />
                        <span style={{
                          flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap', fontSize: FS.md, color: C.textPrimary,
                        }}>
                          {f.title}
                        </span>
                        {/* Слово состояния — из того же словаря, что у чипов оси
                            featureKinds; у старых ответов kind нет — остаётся точка */}
                        {f.kind && <Badge tone={tone} size="xs">{FEATURE_KIND_LABEL[f.kind]}</Badge>}
                      </div>
                    );
                  })}
                </SidebarSection>
              )}
              {rows.length > 0 && (
                <SidebarSection title="Чаты" count={rows.length} defaultOpen>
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
                </SidebarSection>
              )}
            </>
          )}
        </div>

        {/* Внизу строка 56 «Все чаты и проекты» */}
        <button
          type="button"
          data-testid="pocket-all-chats"
          onClick={() => { onAllChats?.(); onClose(); }}
          style={{
            height: TB.heightMobile, flexShrink: 0,
            display: 'flex', alignItems: 'center', gap: SP.md,
            padding: `0 ${SP.lg}px`,
            border: 'none', borderTop: `1px solid ${C.borderLight}`,
            background: 'transparent', cursor: 'pointer', textAlign: 'left',
            fontFamily: FONT.sans, fontSize: FS.md, color: C.textPrimary,
          }}
        >
          <ChevronLeft size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 0 }}>Все чаты и проекты</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

