// Полоса «Планы провайдеров» (вариант Г): только планы kind == "provider", порядок —
// дата оплаты по возрастанию, затем имя. Заголовок — стилем локального Lane из
// QuotasTab (Lane не выносить: полоса живёт рядом с ним и держит его ритм).
// Состояния макета: пусто — EmptyState + «Задать план» (primary); загрузка — два
// SkeletonRow, «нет планов» до ответа не показываем; ошибка — Notice + «Повторить»,
// прочитанный список при обновлении не гасим.
import type { ReactNode } from 'react';
import { AlertTriangle, CalendarPlus } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button, EmptyState, Notice, SkeletonRow } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { shouldStackProviderRow, sortPlansByPayment } from './plans';
import { ForecastBlock, MetaBlock } from './paymentBlocks';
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
  // выбирает PlanRow через shouldStackProviderRow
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
          {plans.map(p => <PlanRow key={p.key} row={p} today={today} contentWidth={contentWidth} onEdit={() => onEdit(p)} />)}
        </div>
      )}
    </div>
  );
}

// Строка полосы: раскладка по фактической ширине содержимого — та же, что была у
// прежней строки (в Ф1 она снята, блоки переехали в paymentBlocks.tsx). Полоса живёт до
// Ф2, поэтому единственный потребитель этих блоков здесь — данный компонент.
// • уже MOBILE_MAX (360): имя/дата/сумма → прогноз с основанием → кнопка на всю ширину;
// • шире: метаданные и действие — верхний ряд, прогноз с основанием — под ним.
function PlanRow({ row, today, contentWidth, onEdit }: {
  row: PlanForecastDto;
  today: Date;
  contentWidth: number;
  onEdit: () => void;
}) {
  const stacked = shouldStackProviderRow(contentWidth);
  const meta = <MetaBlock row={row} today={today} />;
  // Выбывший из каталога ключ: строка только для чтения — создания/изменения плана нет
  const readOnly = row.reason === 'billing_key_gone';
  const action = readOnly ? null : <Button size="md" variant="ghost" fullWidth={stacked} onClick={onEdit}>Изменить</Button>;
  const oneColumn = stacked || !action;
  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: R.xl,
      padding: stacked ? SP.md : `${SP.md}px ${SP.lg}px`,
      display: 'grid', gap: SP.sm, alignItems: 'start',
      gridTemplateColumns: oneColumn ? 'minmax(0,1fr)' : 'minmax(0,1fr) auto',
    }}>
      {meta}
      {oneColumn ? (
        <>
          <div style={{ minWidth: 0 }}><ForecastBlock row={row} today={today} /></div>
          {action}
        </>
      ) : (
        <>
          {action}
          <div style={{ gridColumn: '1 / -1', minWidth: 0 }}><ForecastBlock row={row} today={today} /></div>
        </>
      )}
    </div>
  );
}

// Минимальный контракт полосы: свои plans у ответа. Полная форма — PlansResponse
interface PlansResponseLike {
  plans: PlanForecastDto[];
}
