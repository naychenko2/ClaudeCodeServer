// Полоса «Планы провайдеров» (вариант Г): только планы kind == "provider", порядок —
// дата оплаты по возрастанию, затем имя. Заголовок — стилем локального Lane из
// QuotasTab (Lane не выносить: полоса живёт рядом с ним и держит его ритм).
// Состояния макета: пусто — EmptyState + «Задать план» (primary); загрузка — два
// SkeletonRow, «нет планов» до ответа не показываем; ошибка — Notice + «Повторить»,
// прочитанный список при обновлении не гасим.
import type { ReactNode } from 'react';
import { AlertTriangle, CalendarPlus } from 'lucide-react';
import { C, FONT, FS, SP } from '../../lib/design';
import { Button, EmptyState, Notice, SkeletonRow } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { sortPlansByPayment } from './plans';
import { ProviderPlanRow } from './ProviderPlanRow';
import type { PlanCandidateDto, PlanForecastDto } from '../spend/types';

// Тот же Lane, что в QuotasTab: FONT.serif FS.lg 700 C.textHeading, SP.lg сверху,
// SP.sm до тела; действие справа переносится целиком при нехватке места
function Lane({ title, right }: { title: string; right?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: SP.sm, flexWrap: 'wrap', margin: `${SP.lg}px 0 ${SP.sm}px` }}>
      <span style={{ fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 700, color: C.textHeading }}>{title}</span>
      {right}
    </div>
  );
}

export function ProviderPlansLane({ loading, failed, data, candidates, contentWidth, today, onEdit, onNewPlan, onConfigure, onRetry }: {
  loading: boolean;
  failed: boolean;
  data: PlansResponseLike | null;
  candidates: PlanCandidateDto[];
  // Фактическая ширина содержимого полосы (считает QuotasTab); раскладку строки по ней
  // выбирает ProviderPlanRow через shouldStackProviderRow
  contentWidth: number;
  today: Date;
  onEdit: (p: PlanForecastDto) => void;
  onNewPlan: () => void;
  // «Настроить модель оплаты» — общий вход: доступен и при пустой полосе, и если у
  // провайдера нет карточки (макет «Г · Волна 2», «Откуда открывается настройка»)
  onConfigure: () => void;
  onRetry: () => void;
}) {
  // Кандидаты-провайдеры — из этой же полосы (подписки выбираются в шапке квот)
  const providerCandidates = candidates.filter(c => c.kind === 'provider');
  // «Задать план» — только при подключённых кандидатах с выбранной моделью; при
  // только ненастроенных — подсказка, план без модели сервер не заведёт
  const modeledCandidates = providerCandidates.filter(c => !c.requiresModel && c.model);
  const plans = sortPlansByPayment(data?.plans ?? []);

  const hasContent = plans.length > 0 || providerCandidates.length > 0;
  const right = !loading && !failed && hasContent ? (
    <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
      <Button size="md" variant="ghost" onClick={onConfigure}>Настроить модель оплаты</Button>
      {modeledCandidates.length > 0 && (
        <Button size="md" variant="ghost" onClick={onNewPlan}>Задать план</Button>
      )}
    </div>
  ) : undefined;

  return (
    <div>
      <Lane title="Планы провайдеров" right={right} />

      {loading && (
        <div aria-label="Загружаем планы">
          <SkeletonRow />
          <SkeletonRow />
        </div>
      )}

      {/* Ошибка — вместо пустого состояния; старые данные не гасим: при обновлении
          прочитанный список остаётся */}
      {failed && (
        <Notice tone="danger" icon={AlertTriangle} title="Не удалось загрузить планы"
          action={<Button size="sm" onClick={onRetry}>Повторить</Button>}>
          Запрос планов не удался — остальные данные вкладки показаны как есть.
        </Notice>
      )}

      {!loading && !failed && data && plans.length === 0 && (
        <div style={{ background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: 16, padding: `${SP.md}px ${SP.lg}px` }}>
          <EmptyState
            compact
            inline
            icon={<CalendarPlus size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
            title="Планы пока не заданы"
            subtitle="Задайте дату оплаты и лимит для провайдера. Планы подписок показаны ниже, в карточках квот."
            action={modeledCandidates.length > 0
              ? <Button size="md" variant="primary" onClick={onNewPlan}>Задать план</Button>
              : providerCandidates.length > 0
                // Есть только ненастроенные кандидаты: план без модели сервер не
                // заведёт — путь через настройку оплаты
                ? <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Сначала выберите модель оплаты провайдера.</span>
                : <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Нет доступных кандидатов для нового плана.</span>}
          />
        </div>
      )}

      {!loading && plans.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          {plans.map(p => <ProviderPlanRow key={p.key} row={p} today={today} contentWidth={contentWidth} onEdit={() => onEdit(p)} />)}
        </div>
      )}
    </div>
  );
}

// Минимальный контракт полосы: свои plans у ответа. Полная форма — PlansResponse
interface PlansResponseLike {
  plans: PlanForecastDto[];
}
