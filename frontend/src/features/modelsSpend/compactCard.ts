// Свёрнутая карточка (Ф3, макет spend-provider-card-2026-12 §«Компактный режим»,
// вариант «Г · Гибрид»): набор полосок, строка подписанных чисел и выбор тона сигнала.
// ЧИСТЫЙ модуль — никаких порогов: сигнал приходит с сервера (поле signal в PlanStatus,
// шаг Б1), фронт его только выбирает и красит. Пороги 90/80/7дн/3дн/5дн живут в
// backend/ClaudeHomeServer.Llm/Plans/PlanSignal.cs — второй копии здесь нет.
import type { PlanForecastDto, WindowPaceInfo } from '../spend/types';
import type { QuotaWindowView } from './QuotaWindow';
import type { PaymentSectionSpec } from './ProviderPaymentSection';
import { formatAmount, formatDate } from './plans';

// Тон сигнала свёрнутой карточки. 'none' — сигнала нет (plan.signal null или неизвестный
// тон): кромка, точка и плитки остаются нейтральными.
export type SignalTone = 'risk' | 'warn' | 'info' | 'none';

// Полоска свёрнутого вида: лимит плана или окно квоты. Сверху стоит более загруженная.
export interface CompactBar {
  kind: 'limit' | 'window';
  label: string;
  pct: number;              // 0..100 — заполнение (расход/лимит или доля окна)
  valueText: string;        // окно — «68%», лимит — «38 / 60 млн»
  // Риска темпа — только у полоски лимита с периодом: вертикальная черта в точке
  // «сколько прошло периода» (periodElapsedPct с сервера, Б1). null — periods нет
  periodElapsedPct?: number | null;
  // aria-label полоски: у лимита с периодом — «Лимит, прошло N% периода»
  ariaLabel?: string;
  // Сброс окна — только у оконных полосок (у лимита плана сброса нет). resetsAt приходит
  // с сервера; exhausted у окон — признак исчерпанности из разбора серверного значения,
  // НЕ вычисляется по pct здесь; у полоски лимита — остаток исчерпан (remaining <= 0)
  resetsAt?: string | null;
  exhausted?: boolean;
  // Прогноз окна (П4) — ПЕРЕНОС из окна квоты, не пересчёт: вся арифметика проекции
  // живёт на сервере (WindowPace.Compute), полоска только печатает текст
  forecast?: WindowPaceInfo | null;
  // Доля прошедшего окна (forecast.elapsedPct) — ПЕРЕНОС, не пересчёт: позиция черты
  // «сейчас» на шкале окна. null — прогноза нет, черты нет
  elapsedPct?: number | null;
  // Уровень тревоги окна (forecast.level, сервер) — ПЕРЕНОС: тон строки и заливки.
  // Порогов здесь нет — фронт только печатает
  level?: WindowPaceInfo['level'] | null;
}

// Число строки свёрнутого вида — то, что не попало в полоски. key нужен сигналу,
// чтобы покрасить плитку числа-виновника.
export type CompactNumberKey = 'payment' | 'amount' | 'limit' | 'remaining' | 'eta';

export interface CompactNumber {
  key: CompactNumberKey;
  label: string;
  text: string;
  // Плитка числа-виновника: тон сигнала красит её текст (default — нейтральный)
  tone?: 'default' | 'warn' | 'danger';
}

// Тон — ТОЛЬКО из plan.signal.tone (решение сервера, Б1). Неизвестный тон и отсутствие
// сигнала — 'none': пороги на фронте не дублируются.
export function signalTone(plan: PlanForecastDto | null | undefined): SignalTone {
  const t = plan?.signal?.tone;
  return t === 'risk' || t === 'warn' || t === 'info' ? t : 'none';
}

// Текст строки сигнала по коду с сервера (человек читает код, а не видит его).
// Неизвестный код — нейтральная формулировка без имени кода.
export function signalText(signal: PlanForecastDto['signal']): string | null {
  if (!signal) return null;
  switch (signal.code) {
    case 'payment_overdue': return 'Оплата просрочена';
    case 'window_90': return 'Окно квоты у предела';
    case 'eta_before_payment': return 'Лимит кончится раньше оплаты';
    case 'window_80': return 'Окно квоты близко к пределу';
    case 'eta_7d': return 'Лимит кончится в ближайшие 7 дней';
    case 'payment_3d': return 'Оплата в ближайшие 3 дня';
    case 'manual_5d': return 'Ручной остаток не обновлялся 5 дней';
    case 'needs_confirmation': return 'Нужен явный шаг: выберите модель оплаты';
    case 'no_snapshot': return 'Нет снимков квоты';
    default: return 'Требует внимания';
  }
}

// Число-виновник сигнала: тон красит плитку того числа, из-за которого сигнал возник.
// Оконные коды красят полоску (её тон и так по заполнению), не число; info-коды
// (needs_confirmation, no_snapshot) — ничего: это не число оплаты.
export function signalGuiltyKey(signal: PlanForecastDto['signal']): CompactNumberKey | null {
  if (!signal) return null;
  switch (signal.code) {
    case 'payment_overdue':
    case 'payment_3d': return 'payment';
    case 'eta_before_payment':
    case 'eta_7d': return 'eta';
    case 'manual_5d': return 'remaining';
    default: return null;
  }
}

// Остаток режима «по расходу» — тот же источник, что у секции оплаты (ProviderPaymentSection):
// plan.remaining, при remainingSource='balance' — кошелёк провайдера.
function usageRemaining(plan: PlanForecastDto, walletAmount?: number | null): number | null {
  if (plan.remaining != null) return plan.remaining;
  if (plan.remainingSource === 'balance' && walletAmount != null) return walletAmount;
  return null;
}

interface BarsInput {
  windows: QuotaWindowView[];
  payment?: PaymentSectionSpec;
}

// Полоска лимита плана: подписка с limit либо «по расходу» с usageLimit+limitStartDate.
// Без условия режима или без датированного лимита полоски нет — у «по расходу» без
// периода Risка темпа всё равно не было бы, а лимит периода (limit) к режиму расхода
// не относится (вердикт F2 §2).
function limitBar(payment: PaymentSectionSpec | undefined): CompactBar | null {
  if (!payment || !payment.modeKnown || payment.mode === null) return null;
  const plan = payment.plan;
  if (!plan) return null;
  const unit = plan.unit ?? 'money';
  const currency = plan.currency;
  if (payment.mode === 'subscription') {
    const limit = plan.limit;
    if (limit == null || limit <= 0 || plan.remaining == null) return null;
    const used = Math.max(0, limit - plan.remaining);
    const pct = Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
    return {
      kind: 'limit', label: 'Лимит', pct,
      // Исчерпание лимита за период — остаток исчерпан (тот же смысл, что у окон):
      // бегунок чернильный, подпись «Лимит исчерпан» (задача 716c2d2b)
      exhausted: plan.remaining <= 0,
      valueText: `${formatAmount(used, { unit, currency })} / ${formatAmount(limit, { unit, currency })}`,
      periodElapsedPct: plan.periodElapsedPct ?? null,
      ariaLabel: plan.periodElapsedPct != null
        ? `Лимит, прошло ${Math.round(plan.periodElapsedPct)}% периода`
        : 'Лимит за период',
    };
  }
  // «По расходу»: лимит только с датой отсчёта (limitStartDate) — иначе это не период
  const limit = plan.usageLimit;
  if (limit == null || limit <= 0 || !plan.limitStartDate) return null;
  const remaining = usageRemaining(plan, payment.wallet?.amount);
  if (remaining == null) return null;
  const used = Math.max(0, limit - remaining);
  const pct = Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
  return {
    // Исчерпание режима расхода — остаток исчерпан (тот же смысл, что у окон)
    exhausted: remaining <= 0,
    kind: 'limit', label: 'Лимит', pct,
    valueText: `${formatAmount(used, { unit: 'money', currency })} / ${formatAmount(limit, { unit: 'money', currency })}`,
    periodElapsedPct: plan.periodElapsedPct ?? null,
    ariaLabel: plan.periodElapsedPct != null
      ? `Лимит, прошло ${Math.round(plan.periodElapsedPct)}% периода`
      : 'Лимит режима расхода',
  };
}

// Окна квоты с известной долей — кандидаты в полоски, от более загруженного к менее
function windowBars(windows: QuotaWindowView[]): CompactBar[] {
  return windows
    .filter(w => w.usedPct !== null)
    .sort((a, b) => (b.usedPct as number) - (a.usedPct as number))
    .map(w => {
      // Черта «сейчас» и тон — ПЕРЕНОС из прогноза (elapsedPct/level с сервера),
      // без расчёта: пороги и арифметика живут в WindowPace
      const elapsed = w.forecast?.elapsedPct ?? null;
      return {
        kind: 'window' as const,
        label: w.label,
        pct: w.usedPct as number,
        valueText: w.valueText,
        ariaLabel: elapsed != null
          ? `${w.label}: ${w.valueText}, прошло ${Math.round(elapsed)}% окна`
          : `${w.label}: ${w.valueText}`,
        resetsAt: w.resetsAt,
        exhausted: w.exhausted,
        forecast: w.forecast ?? null,
        elapsedPct: elapsed,
        level: w.forecast?.level ?? null,
      };
    });
}

// Набор полосок (не больше двух): лимит плана, если он есть, плюс самое загруженное
// окно; без лимита — два самых загруженных окна. Сверху — более загруженная.
export function pickCompactBars(input: BarsInput): CompactBar[] {
  const limit = limitBar(input.payment);
  const wins = windowBars(input.windows);
  const bars = limit ? [limit, ...wins.slice(0, 1)] : wins.slice(0, 2);
  return bars.sort((a, b) => b.pct - a.pct);
}

interface NumbersInput extends BarsInput {
  today: Date;
}

// Строка подписанных чисел — то, что не попало в полоски:
// подписка — «Оплата · дата», «Сумма»/«Лимит»; расход — «Остаток», «Хватит до».
// Числа, уже показанные полоской, дублируются нельзя.
export function pickCompactNumbers(input: NumbersInput): CompactNumber[] {
  const payment = input.payment;
  if (!payment || !payment.modeKnown || payment.mode === null || !payment.plan) return [];
  const plan = payment.plan;
  const out: CompactNumber[] = [];
  const limitInBars = pickCompactBars(input).some(b => b.kind === 'limit');

  if (payment.mode === 'subscription') {
    if (plan.nextPaymentDate) {
      out.push({ key: 'payment', label: 'Оплата', text: formatDate(plan.nextPaymentDate, input.today) });
    }
    const unit = plan.unit ?? 'money';
    if (plan.amount != null) {
      out.push({ key: 'amount', label: 'Сумма', text: formatAmount(plan.amount, { unit, currency: plan.currency, period: plan.period }) });
    }
    if (!limitInBars && plan.limit != null && plan.limit > 0) {
      out.push({ key: 'limit', label: 'Лимит', text: formatAmount(plan.limit, { unit, currency: plan.currency }) });
    }
    return out;
  }

  // «По расходу»
  const remaining = usageRemaining(plan, payment.wallet?.amount);
  if (remaining != null) {
    out.push({ key: 'remaining', label: 'Остаток', text: formatAmount(remaining, { unit: 'money', currency: plan.currency }) });
  }
  if (plan.etaDate) {
    out.push({ key: 'eta', label: 'Хватит до', text: formatDate(plan.etaDate, input.today) });
  }
  return out;
}