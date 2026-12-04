// Админский блок плана ВНУТРИ карточки квоты подписки (макет «Г · Как дополнить
// карточку подписки»): разделитель C.border, отступ SP.md до и после блока, внутри
// SP.sm. Первый ряд — дата и сумма; затем средняя утилизация оплаченного периода
// (отдельный показатель, не прогноз окна); затем график текущего окна и вердикт с
// основанием. Текущие проценты со шкал карточки — снимок окна сейчас; процент здесь —
// оценка по нескольким дням: шкалы из-за денежного статуса не объединять и не перекрашивать.
//
// Соединение с карточкой — по точному ключу (planForCard в QuotasTab); сюда приходит
// уже выбранный план. Без плана — «План оплаты не задан.» + «Задать план» (диалог с
// выбранным аккаунтом). С планом без снимков — тот же блок оплаты без нулевых шкал:
// график и средняя утилизация рисуются только по фактическим данным.
import { useIsMobile } from '../../lib/breakpoints';
import { C, FONT, FS, SP } from '../../lib/design';
import { Button } from '../../components/ui';
import { formatAmount, formatPaymentDate, forecastSummary, rowVerdictView } from './plans';
import { NoteLine, VerdictLine } from './ProviderPlanRow';
import { WindowForecastChart } from './WindowForecastChart';
import type { PlanForecastDto } from '../spend/types';

export function QuotaPlanBlock({ plan, trend, onEditPlan, onNewPlan }: {
  // undefined/null — у подписки плана нет (не «неизвестно»: до ответа плана карточке
  // не передаём вовсе — см. «до ответа карточки не помечать без плана» в QuotasTab)
  plan?: PlanForecastDto | null;
  // История дневных пиков карточки — прежний мини-график, когда своей оценки окна нет
  trend?: { t: number; u: number }[];
  onEditPlan: () => void;
  onNewPlan: () => void;
}) {
  const isMobile = useIsMobile();
  const today = new Date();

  if (!plan) {
    return (
      <div style={{ borderTop: `1px solid ${C.border}`, margin: `${SP.md}px 0`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        <span style={{ fontSize: FS.base, color: C.textPrimary }}>План оплаты не задан.</span>
        <div><Button size="md" variant="ghost" fullWidth={isMobile} onClick={onNewPlan}>Задать план</Button></div>
      </div>
    );
  }

  const s = forecastSummary(plan, today);
  // Состояние с запросом подтверждения (выбывший ключ и т. п.) — причина вместо вердикта,
  // без прогноза и без действий правки: строка только для чтения
  const v = rowVerdictView(plan, today);
  const readOnly = plan.reason === 'billing_key_gone';
  // Сумма квотной подписки не выдумывается: price не задан — строки суммы нет
  // (для денежных планов отсутствующая сумма называется: «Сумма не задана»)
  const showAmount = plan.amount != null || (plan.unit ?? 'money') !== 'quota';

  return (
    <div style={{ borderTop: `1px solid ${C.border}`, margin: `${SP.md}px 0`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
      <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', alignItems: 'baseline', minWidth: 0 }}>
        {plan.nextPaymentDate && (
          <span style={{ fontSize: FS.sm, color: C.textSecondary }}>{formatPaymentDate(plan.nextPaymentDate, today)}</span>
        )}
        {showAmount && (
          <span style={{ fontFamily: FONT.mono, fontSize: FS.base, color: C.textHeading }}>
            {/* Сумма оплаты — всегда деньги (ProviderPlan.Amount): unit плана не передаём,
                он остаётся только у остатка и лимита (вердикты plans.ts), макет:105 */}
            {formatAmount(plan.amount, { currency: plan.currency, period: plan.period })}
          </span>
        )}
      </div>

      {/* Средняя утилизация — только когда сервер её дал (по снимкам за N дней) */}
      {s.kind === 'quota' && (
        <div style={{ minWidth: 0 }}>
          <span style={{ fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>{s.pctText}</span>
          {s.avgText && <span style={{ marginLeft: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>{s.avgText}</span>}
        </div>
      )}

      <WindowForecastChart plan={plan} today={today} trend={trend} />

      {/* Вердикт с основанием; сноска оценки квоты — под ним. Основания остатка/темпа
          здесь нет: у квоты их роль несёт basis вердикта («По снимкам за N дней») */}
      <VerdictLine tone={v.tone} text={v.text} basis={v.basis} />
      {v.note && <NoteLine text={v.note} />}

      {!readOnly && (
        <div><Button size="md" variant="ghost" fullWidth={isMobile} onClick={onEditPlan}>Изменить план</Button></div>
      )}
    </div>
  );
}
