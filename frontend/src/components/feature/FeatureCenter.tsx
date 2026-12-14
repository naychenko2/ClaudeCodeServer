import type { ReactNode } from 'react';
import { ListChecks } from 'lucide-react';
import { C, FONT, FS, ISLAND, R, SP } from '../../lib/design';
import { useFeaturesIndexReady } from '../../lib/featuresIndex';
import { relTime } from '../../lib/gitFormat';
import type { FeatureIndexFeature } from '../../types/featureIndex';
import { Island } from '../ui/Island';
import { ProgressBar } from '../ui/ProgressBar';
import { EmptyState, SkeletonRow } from '../ui';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { FeaturePage, type FeaturePageBackTarget } from './FeaturePage';
import { stageLabel } from './FeatureStatsBits';

// Центр + страница фичи-сосед (волна 2 «Обзор фич», Ф2.3/C1).
//
// Страница фичи — СОСЕД центра, а не новая ветка раскладки: при открытой странице
// центр (чат/файл/…) прячется `display:none`, а НЕ размонтируется — иначе рвётся
// стрим хода и теряется черновик композера (ChatPanel). Страница рисуется рядом.
//
// Общий паттерн мобильной и десктопной раскладки: одна реализация, не копипаста.
// `children` — контент центра (в мобильной ветке — тернарник чат/задача/персона,
// в десктопе — весь набор центральных режимов DesktopWorkspace).
export function FeatureCenter({ open, featureId, projectId, projectOwnerId, isMobile, onBack, onOpenFile, yielded = false, children }: {
  // Страница открыта (featureId ≠ null).
  open: boolean;
  // Id эпика открытой страницы; null — страница закрыта.
  featureId: string | null;
  // Проект (область запроса индекса); null — чат вне проектов.
  projectId: string | null;
  // Владелец проекта — гейт кнопки «Закрыть фичу» (F2) на странице фичи.
  projectOwnerId?: string | null;
  isMobile: boolean;
  // Исполнитель «← назад»: закрывает страницу и ведёт в target.
  onBack: (t: FeaturePageBackTarget) => void;
  // Открыть файл проекта (существующий просмотр; «Открыть макет» в «Планы и макеты»).
  onOpenFile?: (path: string, opts?: { taskId?: string; branch?: string }) => void;
  // Страница уступает центр контенту (файл): центр показан, страница скрыта, НО
  // остаётся смонтированной — состояние (вкладка, выбранный документ) переживает
  // возврат. «Последнее действие выигрывает»: файл, открытый ПОСЛЕ страницы, вытесняет
  // её, закрыл файл — страница вернулась (DesktopWorkspace: yielded = файл открыт позже
  // страницы, а не любой открытый файл).
  yielded?: boolean;
  // Контент центра.
  children: ReactNode;
}) {
  // Страница фичи — как открытый файл (Глеб M2 = Майя M1): на десктопе в Island
  // (R14, рамка, тень, зазор centerGap — ровно как centerIsland у файла), на мобиле —
  // без острова (как и файл). Чат под страницей остаётся в DOM (display:none, не unmount).
  const page = (
    <FeaturePage featureId={featureId!} projectId={projectId} projectOwnerId={projectOwnerId} isMobile={isMobile} onBack={onBack} onOpenFile={onOpenFile} />
  );
  // Видимость центра и страницы — взаимоисключающая: страница открыта, но не
  // уступила (yielded=false) → центр скрыт, страница видна; уступила (yielded=true)
  // → центр виден (файл), страница скрыта; страница закрыта (open=false) → центр
  // виден, страница не смонтирована.
  const centerHidden = open && !yielded;
  const pageMounted = open && featureId != null;
  const pageVisible = pageMounted && !yielded;
  return (
    <>
      {/* Центр: display:none при открытой (не уступившей) странице (не размонтируется).
          minHeight/minWidth: 0 — иначе flex-ребёнок растёт по контенту ленты и композер уезжает за экран.
          Направление повторяет родителя: на десктопе — строка (split чат|файл), на мобиле — колонка. */}
      <div data-testid="feature-center-center" style={{ flex: 1, minWidth: 0, minHeight: 0, display: centerHidden ? 'none' : 'flex', flexDirection: isMobile ? 'column' : 'row', overflow: 'hidden' }}>
        {children}
      </div>
      {/* Страница фичи: сосед центра, смонтирована при open. Десктоп — в Island, мобила — без.
          Обёртка flex:1 — чтобы Island/страница (flex:1) заполняли её; display:none при
          yielded прячет страницу, не размонтируя (состояние сохраняется). */}
      {pageMounted && (
        <div data-testid="feature-center-page" style={{ flex: 1, minWidth: 0, display: pageVisible ? 'flex' : 'none' }}>
          {isMobile
            ? page
            : <Island bg={C.bgMain} style={{ flex: 1, minWidth: 0, margin: `0 ${ISLAND.centerGap}px` }}>{page}</Island>}
        </div>
      )}
    </>
  );
}

// === Сегмент «Фичи» проекта на телефоне (screens-project.md, экран `pfeats`) ===
//
// Табло фич — колонка карточек, а не таблица и не граф процесса: точка и название,
// метка состояния, полоса прогресса, «Дальше: …» и «N из M». Группы «Идут и ждут»
// (attention → running → idle: сначала то, что ждёт человека) и «Готово»
// (merged, closed); пустая группа не рисуется. Четыре состояния: с данными, пусто
// («Фич пока нет» — БЕЗ кнопки: фичу заводит руководитель), загрузка (скелеты
// карточек, пока индекс не готов), ошибка (плитка и «Повторить»).
//
// Данные — из стора индекса фич (useFeaturesIndexReady: готов ли срез проекта);
// своих запросов у сегмента нет.

// Цвет точки и метки по bucket — словарь стадий фич. Внешний потребитель
// (мобильный обзор проекта WorkspacePage.ProjectOverviewMobile) удалён вместе
// с «Обзором» в E п.5 — словари живут внутри сегмента; экспорт мёртв, но
// пока оставлен (ссылаются на него тест-моки workspaceOpenFileSession).
export const BUCKET_COLOR: Record<FeatureIndexFeature['bucket'], string> = {
  attention: C.warning,
  running: C.accent,
  merged: C.accent,
  idle: C.textMuted,
  closed: C.textMuted,
};

export const BUCKET_WORD: Record<FeatureIndexFeature['bucket'], string> = {
  attention: 'ждёт вас',
  running: 'идёт',
  merged: 'смержена',
  idle: 'на паузе',
  closed: 'готова',
};

// Порядок групп «Идут и ждут»: сначала ждущее человека, потом идущее, потом стоящее
const ACTIVE_ORDER: FeatureIndexFeature['bucket'][] = ['attention', 'running', 'idle'];

interface SegmentProps {
  projectId: string;
  features: FeatureIndexFeature[];
  // Отказ запроса индекса: стор сбой гасит молча, источник ошибки приходит сюда
  error?: string | null;
  onRetry?: () => void;
  onOpenFeature: (featureId: string) => void;
}

export function ProjectFeaturesSegment({ projectId, features, error = null, onRetry, onOpenFeature }: SegmentProps) {
  // Срез индекса проекта ещё не приехал и фич нет — это загрузка, а не пустота
  const ready = useFeaturesIndexReady(projectId);
  const loading = !ready && features.length === 0;

  const card = (f: FeatureIndexFeature) => {
    const rail = f.rail ?? [];
    const done = rail.filter(s => s.state === 'done').length;
    const total = rail.length || 8;
    // «Дальше» — первая незавершённая стадия конвейера; у готовой фичи вместо неё
    // итог мержа, у стоящей без плана — ничего
    const nextSeg = rail.find(s => s.state === 'active' || s.state === 'pending');
    const nextText = nextSeg
      ? `Дальше: ${stageLabel(nextSeg.key)}`
      : f.bucket === 'merged' || f.bucket === 'closed'
        ? (f.summary?.mergedAt ? `Смёржено · ${relTime(f.summary.mergedAt)}` : 'Готова')
        : '';
    return (
      <button
        key={f.featureId}
        type="button"
        data-testid={`segment-feature-${f.featureId}`}
        onClick={() => onOpenFeature(f.featureId)}
        style={{
          width: '100%', boxSizing: 'border-box', textAlign: 'left', cursor: 'pointer',
          background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
          padding: SP.sm, display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'stretch',
          fontFamily: FONT.sans,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
          <span aria-hidden style={{ width: 8, height: 8, borderRadius: R.full, flexShrink: 0, background: BUCKET_COLOR[f.bucket] }} />
          <span style={{
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          }}>
            {f.title}
          </span>
          <span style={{ fontSize: FS.xs, fontWeight: 600, color: BUCKET_COLOR[f.bucket], flexShrink: 0 }}>
            {BUCKET_WORD[f.bucket]}
          </span>
        </span>
        <ProgressBar value={total ? done / total : 0} style={{ height: 4 }} />
        <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
          <span style={{
            flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            fontSize: FS.xs, color: C.textMuted,
          }}>
            {nextText}
          </span>
          <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textMuted }}>
            {done} из {total}
          </span>
        </span>
      </button>
    );
  };

  const cap = (title: string) => (
    <div style={{
      padding: '2px 2px 4px', fontSize: FS.xs, fontWeight: 700, letterSpacing: 0.5,
      textTransform: 'uppercase', color: C.textSecondary,
    }}>
      {title}
    </div>
  );

  const active = features
    .filter(f => ACTIVE_ORDER.includes(f.bucket))
    .sort((a, b) => ACTIVE_ORDER.indexOf(a.bucket) - ACTIVE_ORDER.indexOf(b.bucket));
  const done = features.filter(f => f.bucket === 'merged' || f.bucket === 'closed');

  return (
    <div data-testid="segment-features" style={{
      flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch',
      display: 'flex', flexDirection: 'column', gap: SP.sm,
      padding: `${SP.sm}px ${SP.md}px ${SP.xl}px`,
    }}>
      {error ? (
        <EmptyState
          error
          onRetry={onRetry}
          icon={<ListChecks size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
          title="Список фич не загрузился"
          subtitle={error}
        />
      ) : loading ? (
        <div aria-busy="true" aria-label="Загрузка фич">
          {Array.from({ length: 3 }, (_, i) => <SkeletonRow key={i} isMobile />)}
        </div>
      ) : features.length === 0 ? (
        // Пусто — БЕЗ кнопки: фичу заводит руководитель проекта, не здесь
        <EmptyState
          icon={<ListChecks size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
          title="Фич пока нет"
          subtitle="Фичу заводит руководитель проекта — здесь появится её состояние и шаги."
        />
      ) : (
        <>
          {active.length > 0 && cap(`Идут и ждут · ${active.length}`)}
          {active.map(card)}
          {done.length > 0 && cap(`Готово · ${done.length}`)}
          {done.map(card)}
        </>
      )}
    </div>
  );
}
