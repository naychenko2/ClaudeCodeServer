// Вид мобильного хаба «Чаты»: переключатель «Список · По проектам · По фичам»
// и две группировки, которые он включает.
//
// Данные здесь не запрашиваются: видимый набор чатов приходит сверху (один запрос
// списка, уже отфильтрованный поиском/чипами), индекс фич берётся из общего стора
// (useFeaturesIndex(null) — ОДИН запрос «все проекты владельца», без N+1 по проектам).
// Поэтому смена вида не делает ни одного нового запроса списка.
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { Session } from '../types';
import type { FeatureIndexFeature } from '../types/featureIndex';
import type { ChatSortOrder } from '../lib/chatFilters';
import { groupByFeatures, groupChatsByProject } from '../lib/chatGroups';
import { useFeaturesIndex, useFeaturesIndexReady } from '../lib/featuresIndex';
import { getMeSnapshot } from '../lib/defaultPersona';
import { CHATS_HUB_VIEWS, type ChatsHubView } from './hubTabsModel';
import { SegmentedControl } from './ui/Segmented';
import { SkeletonRow } from './ui/SkeletonRow';
import { FeatureGroupHeader } from './FeatureGroupHeader';
import { ListDateDivider } from './ListDateDivider';
import { openChatById } from '../lib/openChat';

// Переключатель вида: три сегмента на всю ширину, тач-цели ≥40 (каркас Г).
// Видимость на 360 без прокрутки — гарантия SegmentedControl (flex, без overflow).
export function ChatsHubViewSwitch({ value, onChange }: {
  value: ChatsHubView;
  onChange: (v: ChatsHubView) => void;
}) {
  return (
    <SegmentedControl<ChatsHubView>
      isMobile
      value={value}
      options={CHATS_HUB_VIEWS.map(v => ({ value: v.key, label: v.label }))}
      onChange={onChange}
    />
  );
}

// «По проектам»: группы по имени проекта с wire (Session.projectName), внепроектные —
// «Без проекта» последней группой. Внутри — по дате, пустые группы не рисуются.
export function ProjectChatGroups({ chats, sortOrder, renderChat }: {
  chats: Session[];
  sortOrder: ChatSortOrder;
  renderChat: (chat: Session, isLast: boolean) => ReactNode;
}) {
  const groups = useMemo(() => groupChatsByProject(chats, sortOrder), [chats, sortOrder]);
  return (
    <>
      {groups.map(g => (
        <div
          key={g.key || '__none'}
          data-testid={`hub-project-group-${g.key || 'none'}`}
          style={{ marginBottom: 6, display: 'flow-root' }}
        >
          <ListDateDivider title={g.title} plain />
          {g.chats.map((chat, i) => renderChat(chat, i === g.chats.length - 1))}
        </div>
      ))}
    </>
  );
}

// Тап по заголовку фичи: страница фичи живёт в проекте. Глобальный обработчик App
// (cc-open-project-feature) открывает проект и страницу фичи — тем же каналом, что
// чип «← к фиче» из раздела «Чаты». Эпик вне проектов (projectId = null) вести некуда.
function openFeaturePage(feature: FeatureIndexFeature): void {
  if (!feature.projectId) return;
  window.dispatchEvent(new CustomEvent('cc-open-project-feature', {
    detail: { projectId: feature.projectId, featureId: feature.featureId },
  }));
}

// «По фичам»: заголовок фичи (стадия, прогресс, тревога — общий FeatureGroupHeader)
// и её чаты; тап по заголовку ведёт на страницу фичи, тап по чату — в чат.
// Чаты без фичи — хвостом «Без фичи» (порядок групп задаёт groupByFeatures).
// Пока индекс не пришёл, вместо «Без фичи» рисуем скелетоны: иначе все чаты на миг
// сорвались бы в «Без фичи» и список перескочил бы на приходе индекса.
export function FeatureChatGroups({ chats, sortOrder, renderChat }: {
  chats: Session[];
  sortOrder: ChatSortOrder;
  renderChat: (chat: Session, isLast: boolean) => ReactNode;
}) {
  // Один запрос индекса на все проекты владельца (projectId = null), не по проекту.
  const index = useFeaturesIndex(null);
  const ready = useFeaturesIndexReady(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const groups = useMemo(() => groupByFeatures(chats, index, sortOrder), [chats, index, sortOrder]);

  // Ребёнку индекс фич не грузится вовсе (взрослая ручка, К9c) — готовности не будет
  // никогда. Ему показываем «Без фичи», а не вечный скелетон.
  if (!ready && !getMeSnapshot().isChild) {
    return (
      <div role="status" aria-label="Фичи загружаются" style={{ padding: '8px 0' }}>
        {[0, 1, 2].map(i => <SkeletonRow key={i} isMobile />)}
      </div>
    );
  }

  const toggle = (featureId: string) => setCollapsed(prev => {
    const next = new Set(prev);
    if (next.has(featureId)) next.delete(featureId); else next.add(featureId);
    return next;
  });

  return (
    <>
      {groups.map(g => {
        const feature = g.feature;
        if (!feature) {
          return (
            <div key="__no-feature" data-testid="hub-feature-group-none" style={{ marginBottom: 6, display: 'flow-root' }}>
              <ListDateDivider title={g.title} plain />
              {g.sessions.map((chat, i) => renderChat(chat, i === g.sessions.length - 1))}
            </div>
          );
        }
        const expanded = !collapsed.has(feature.featureId);
        return (
          <div key={feature.featureId} data-testid={`hub-feature-group-${feature.featureId}`} style={{ marginBottom: 6 }}>
            {/* Плашка — карточка с полями 8: строки чатов остаются во всю ширину холста */}
            <div style={{ padding: '0 8px' }}>
              <FeatureGroupHeader
                feature={feature}
                expanded={expanded}
                onToggle={() => toggle(feature.featureId)}
                onOpen={() => openFeaturePage(feature)}
                // Быстрые действия «Ответить»/«Ключевой чат» (на 360 не рисуются —
                // они живут на странице фичи; проп передан, чтобы вид был готов):
                // открытие чата — openChatById, единая точка открытия чата по id.
                onOpenKeyChat={(sessionId) => { void openChatById(sessionId); }}
                isMobile
              />
            </div>
            {expanded && g.sessions.map((chat, i) => renderChat(chat, i === g.sessions.length - 1))}
          </div>
        );
      })}
    </>
  );
}
