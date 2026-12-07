// Строка фичи в чате (П3 · docs/mockups/mobile-redesign/screens-chat.md §«Чат», fstrip):
// под шапкой — ОДНА цель на всю ширину, строка 48: флажок, «Фича · название», шаг
// «N из M», метка состояния. Тап ведёт на страницу фичи — тем же каналом cc-open-feature,
// что и у прежней плашки (FeatureBanner.openFeaturePage), с записью возврата к фиче.
//
// Чата без фичи строка нет (null) — шапка и лента не смещаются. Данные — из сторов
// индекса фич и ранов чата (те же, что у шапки: запросы идемпотентны, второй копии
// запроса нет). Фронт ничего не пересчитывает: счётчик — stepProgress (run чата,
// фолбэк — строка индекса), метка — featureStatusTag + toRunTag (единый словарь тегов).

import { Flag } from 'lucide-react';
import { C, FS, FONT, SP } from '../../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { useFeaturesIndex, featureOf } from '../../../lib/featuresIndex';
import { useFeatureRuns } from '../../../lib/featureRuns';
import { stepProgressFromIndex } from '../../../lib/featureProgress';
import { featureStatusTag } from '../../../lib/chatGroups';
import { StatusTag, toRunTag } from '../../feature/FeatureStatusTag';

// Когда строка фичи рисуется (П3д, Major 3): ChatPanel берёт это ОДНОЙ функцией и для
// самой строки, и для скрытия тихой ссылки на фичу (metaLink) в шапке — на мобиле
// фича произносится ровно один раз. Детский режим и стена строки не получают: там
// шапка своя (детская / колонка стены).
export function featureChatStripShown(isMobile: boolean, embedded: boolean, childFeedKinds: string[] | undefined): boolean {
  return isMobile && !embedded && !childFeedKinds;
}

export function FeatureChatStrip({ sessionId, projectId }: {
  sessionId: string;
  projectId: string | null;
}) {
  // Индекс — связь «чат × фича» и строка фичи (стор, один запрос на проект).
  useFeaturesIndex(projectId);
  // Ран чата — счётчик «N из M» (тот же источник, что у шапки).
  const runs = useFeatureRuns(sessionId);

  const entries = featureOf(sessionId);
  const feature = entries[0]?.feature ?? null;
  if (!feature) return null;

  const run = runs.find(r => r.featureId === feature.featureId) ?? null;
  const sp = run?.stepProgress ?? stepProgressFromIndex(feature);
  const tag = toRunTag(featureStatusTag(feature));

  // Тап — на страницу фичи: канал cc-open-feature (WorkspacePage слушает его и сам
  // пишет указатель возврата «чат → фича» — второй записи здесь нет, тот же маршрут,
  // что у плашки FeatureBanner).
  const openFeaturePage = () => {
    window.dispatchEvent(new CustomEvent('cc-open-feature', {
      detail: { featureId: feature.featureId, fromChatId: sessionId, fromChat: true },
    }));
  };

  return (
    <button
      type="button"
      data-testid="feature-chat-strip"
      aria-label={`Фича «${feature.title}»${sp ? `, шаг ${sp.accepted} из ${sp.total}` : ''}, ${tag.label}`}
      onClick={openFeaturePage}
      style={{
        appearance: 'none', background: C.bgCard, border: 'none',
        borderBottom: `1px solid ${C.borderLight}`,
        display: 'flex', alignItems: 'center', gap: SP.sm,
        width: '100%', minHeight: 48, padding: `${SP.sm}px ${SP.lg}px`,
        textAlign: 'left', cursor: 'pointer', fontFamily: FONT.sans, flexShrink: 0,
      }}
    >
      <span aria-hidden style={{ display: 'inline-flex', flexShrink: 0, color: C.textSecondary }}>
        <Flag size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </span>
      <span style={{ flex: 1, minWidth: 0, fontSize: FS.base, color: C.textSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
        <b style={{ color: C.textHeading, fontWeight: 600 }}>Фича</b>
        {' · '}
        {feature.title}
      </span>
      {sp && sp.total > 0 && (
        <span data-testid="feature-chat-strip-count" style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 700, color: C.textHeading, whiteSpace: 'nowrap' }}>
          {sp.accepted} из {sp.total}
        </span>
      )}
      <span style={{ flexShrink: 0, display: 'inline-flex' }}>
        <StatusTag tag={tag} />
      </span>
    </button>
  );
}