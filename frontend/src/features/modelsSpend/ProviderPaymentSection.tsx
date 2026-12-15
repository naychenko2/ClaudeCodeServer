// Секция оплаты карточки провайдера (Ф1; макет spend-provider-card-2026-12,
// «Анатомия карточки» п.4 и «Факты секции оплаты по режимам»). Одно место оплаты для
// всех режимов: подписка Claude, подписка провайдера, «по расходу» и «не настроено».
//
// Карточка не хранит собственной копии плана или настройки: всё приходит одним срезом
// QuotasTab (режим из настройки оплаты, план — уже соединённый с карточкой, кошелёк из
// того же среза баланса). Повторный ответ планов или настроек пересобирает карточку
// целиком — устаревший срез не подмешивается к новому.
import type { CSSProperties, ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useIsMobile } from '../../lib/breakpoints';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Badge, Button, Notice } from '../../components/ui';
import {
  canClosePeriod, formatAmount, formatDate, rateBasisLabel,
  remainingSourceLabel, rowVerdictView,
} from './plans';
import { NoteLine, VerdictLine } from './paymentBlocks';
import { barTone, EXHAUSTED_LABEL } from './QuotaWindow';
import type { PlanForecastDto } from '../spend/types';

export type PaymentMode = 'subscription' | 'usage';

// Кошелёк провайдера (та же сводка баланса, что у карточки): сумма, валюта и готовая
// подпись свежести. Роль кошелька — walletRoleText(mode) в строке карточки.
export interface PaymentWalletView {
  amount: number;
  currency?: string | null;
  freshnessText?: string | null;
}

// Проп секции оплаты: план (или null), режим из настройки оплаты, кошелёк, флаги
// ошибок и обработчики. До ответа настроек запросов планов нет, поэтому modeKnown=false
// означает «ещё не знаем» — ни заглушки, ни кнопки не рисуем.
export interface PaymentSectionSpec {
  // Режим оплаты: modeKnown=false — настройка ещё не ответила; mode=null — выбор не сделан
  modeKnown: boolean;
  mode: PaymentMode | null;
  billingFailed?: boolean;
  onRetryBilling?: () => void;
  // Планы: plansKnown=false — ответ ещё не пришёл (карточку не помечаем «без плана»);
  // plan=null — плана нет по ответу
  plansKnown: boolean;
  plan: PlanForecastDto | null;
  plansFailed?: boolean;
  onRetryPlans?: () => void;
  wallet?: PaymentWalletView | null;
  // Дата рендера — одна на открытие вкладки (QuotasTab), не new Date() в рендере
  today: Date;
  onConfigure?: () => void;
  onNewPlan?: () => void;
  onEditPlan?: () => void;
  onClosePeriod?: () => void;
  onDeletePlan?: () => void;
}

const sectionStyle: CSSProperties = {
  borderTop: `1px solid ${C.border}`, margin: `${SP.md}px 0`, paddingTop: SP.md,
  display: 'grid', gap: SP.sm,
};

const factsStyle: CSSProperties = {
  display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: SP.sm,
};

// Факт секции: подпись FS.sm/C.textSecondary, число FONT.mono/FS.base/C.textHeading,
// необязательная сноска под ним (дата фиксации, «с 1 дек»)
function Fact({ label, children, note, noteTone }: {
  label: string; children: ReactNode; note?: ReactNode; noteTone?: string;
}) {
  return (
    <div style={{ display: 'grid', gap: SP.xxs, minWidth: 0 }}>
      <span style={{ fontSize: FS.sm, color: C.textSecondary }}>{label}</span>
      <span style={{ fontFamily: FONT.mono, fontSize: FS.base, fontWeight: 600, color: C.textHeading, overflowWrap: 'anywhere' }}>{children}</span>
      {note && <span style={{ fontSize: FS.sm, color: noteTone ?? C.textMuted }}>{note}</span>}
    </div>
  );
}

function Head({ label, pill }: { label: string; pill?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
      <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textSecondary }}>{label}</span>
      {pill && <Badge tone="neutral">{pill}</Badge>}
    </div>
  );
}

// Полоса заполнения: доля израсходованного лимита. Тон — общим barTone из QuotaWindow
// (единое место расчёта, копии порогов здесь нет). Это шкала факта, не диагноз:
// вердикт приходит с сервера отдельной строкой (plans.ts его не выводит).
// Исчерпание (остаток исчерпан, pct ≥ 100) — отдельное состояние: чернильный тон,
// НЕ красный, плюс явная подпись — состояние читается без цвета (доступность)
function FillBar({ pct, label }: { pct: number; label: string }) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const exhausted = pct >= 100;
  const tone = barTone(clamped, exhausted);
  return (
    <div style={{ display: 'grid', gap: SP.xxs }}>
      <span role="progressbar" aria-label={label} aria-valuenow={clamped} aria-valuemin={0} aria-valuemax={100}
        aria-valuetext={exhausted ? EXHAUSTED_LABEL : undefined}
        style={{ display: 'block', height: 6, borderRadius: 3, background: C.track, overflow: 'hidden' }}>
        <span style={{ display: 'block', width: `${Math.max(2, clamped)}%`, height: '100%', background: tone }} />
      </span>
      {exhausted && (
        <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.exhausted }}>{EXHAUSTED_LABEL}</span>
      )}
    </div>
  );
}

// Рельс прогноза: две даты с подписями и пунктир между отметками. Не календарная ось —
// число дней не кодируется
function Rail({ leftDate, leftLabel, rightDate, rightLabel }: {
  leftDate: string; leftLabel: string; rightDate: string; rightLabel: string;
}) {
  return (
    <div style={{ display: 'grid', gap: SP.sm }}>
      <div style={{ display: 'flex', alignItems: 'center' }} aria-hidden>
        <span style={{ flex: 'none', width: SP.sm, height: SP.sm, borderRadius: R.full, border: `2px solid ${C.textPrimary}`, background: C.textPrimary }} />
        <span style={{ flex: 1, borderBottom: `1px dashed ${C.textSecondary}` }} />
        <span style={{ flex: 'none', width: SP.sm, height: SP.sm, borderRadius: R.full, border: `2px solid ${C.dangerText}` }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: SP.sm, fontFamily: FONT.mono, fontSize: FS.xs, fontWeight: 600, color: C.textHeading }}>
        <span>
          {leftDate}
          <br />
          <span style={{ fontFamily: FONT.sans, fontWeight: 400, color: C.textMuted }}>{leftLabel}</span>
        </span>
        <span style={{ textAlign: 'right' }}>
          {rightDate}
          <br />
          <span style={{ fontFamily: FONT.sans, fontWeight: 400, color: C.textMuted }}>{rightLabel}</span>
        </span>
      </div>
    </div>
  );
}

const RETRY = (onRetry?: () => void) => onRetry
  ? <Button size="sm" variant="ghost" onClick={onRetry}>Повторить</Button>
  : undefined;

export function ProviderPaymentSection({ spec }: {
  spec: PaymentSectionSpec;
}) {
  // Хук — безусловно наверху: секция рендерится одним компонентом, состав хуков стабилен
  const isMobile = useIsMobile();
  const { modeKnown, mode, billingFailed, plansKnown, plan, plansFailed } = spec;
  const today = spec.today;

  // Сбой настройки: режим неизвестен — план не показываем, чтобы не перепутать режим
  if (billingFailed) {
    return (
      <div style={sectionStyle}>
        <Notice tone="danger" icon={AlertTriangle} title="Не узнали модель оплаты"
          action={RETRY(spec.onRetryBilling)}>
          Настройка недоступна, пока сервер не ответит. План не показываем, чтобы не перепутать режим.
        </Notice>
      </div>
    );
  }
  // Настройка ещё не ответила: режим неизвестен — ни фразы, ни кнопки
  if (!modeKnown) return null;

  const factsGrid: CSSProperties = isMobile ? { ...factsStyle, gridTemplateColumns: 'minmax(0, 1fr)' } : factsStyle;

  // Модель оплаты не выбрана: одна фраза и primary «Настроить оплату»
  if (mode === null) {
    return (
      <div style={sectionStyle}>
        <Head label="Оплата" />
        <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
          Модель оплаты не выбрана — не знаем, когда платить и сколько осталось.
        </div>
        {spec.onConfigure && (
          <div style={{ display: 'flex', justifyContent: isMobile ? 'stretch' : 'flex-end' }}>
            <Button size="md" variant="primary" fullWidth={isMobile} onClick={spec.onConfigure}>Настроить оплату</Button>
          </div>
        )}
      </div>
    );
  }

  const modeLabel = mode === 'subscription' ? 'подписка' : 'по расходу';
  const head = <Head label={`Оплата · ${modeLabel}`} />;

  // Планы не загрузились: окна выше живые, платёжную часть не показываем
  if (plansFailed) {
    return (
      <div style={sectionStyle}>
        <Notice tone="danger" icon={AlertTriangle} title="План не загрузился"
          action={RETRY(spec.onRetryPlans)}>
          Окна квоты выше актуальны. Дату оплаты и прогноз покажем после повтора.
        </Notice>
      </div>
    );
  }
  // До ответа планов блока нет: карточку не помечаем «без плана»
  if (!plansKnown) return null;

  // Плана нет: у подписки — пилюля и «Задать план», у расхода — то же с подписью условий
  if (!plan) {
    return (
      <div style={sectionStyle}>
        <Head label={`Оплата · ${modeLabel}`} pill="План не задан" />
        <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
          {mode === 'subscription'
            ? 'Задайте дату и сумму — покажем, окупается ли тариф.'
            : 'Укажите остаток или лимит — покажем, на сколько хватит.'}
        </div>
        {spec.onNewPlan && (
          <div style={{ display: 'flex', justifyContent: isMobile ? 'stretch' : 'flex-end' }}>
            <Button size="md" variant="ghost" fullWidth={isMobile} onClick={spec.onNewPlan}>Задать план</Button>
          </div>
        )}
      </div>
    );
  }

  // Выбывший ключ: только чтение — ни изменения, ни «Оплачено», только удаление плана
  const readOnly = plan.reason === 'billing_key_gone';
  const quota = plan.unit === 'quota';
  const verdict = rowVerdictView(plan, today);
  const source = remainingSourceLabel(plan, today);
  const rate = rateBasisLabel(plan);
  const basisParts = [
    source ? `${source.text}${source.ageText ? ` (${source.ageText})` : ''}` : null,
    rate,
  ].filter(Boolean) as string[];

  const actions = (
    <div style={{
      display: isMobile ? 'grid' : 'flex', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : undefined,
      flexWrap: 'wrap', justifyContent: 'flex-end', gap: SP.sm,
    }}>
      {readOnly ? (
        spec.onDeletePlan && (
          <Button size="md" variant="ghost" fullWidth={isMobile} onClick={spec.onDeletePlan}
            style={{ color: C.dangerText }}>Удалить план</Button>
        )
      ) : (
        <>
          {mode === 'subscription' && canClosePeriod(plan) && spec.onClosePeriod && (
            <Button size="md" variant="ghost" fullWidth={isMobile} onClick={spec.onClosePeriod}>Оплачено — новый период</Button>
          )}
          {spec.onEditPlan && (
            <Button size="md" variant="ghost" fullWidth={isMobile} onClick={spec.onEditPlan}>
              {mode === 'subscription' ? 'Изменить план' : 'Изменить условия'}
            </Button>
          )}
        </>
      )}
    </div>
  );

  const verdictBlock = (
    <>
      <VerdictLine tone={verdict.tone} text={verdict.text} basis={basisParts.join('; ') || undefined} />
      {verdict.note && <NoteLine text={verdict.note} />}
    </>
  );

  // Подписка: дата и сумма, лимит и ручной остаток (провайдер), продление
  if (mode === 'subscription') {
    const amountKnown = plan.amount != null || (plan.unit ?? 'money') !== 'quota';
    const money = { unit: 'money' as const, currency: plan.currency, period: plan.period };
    const unit = plan.unit ?? 'money';
    const limitNum = plan.limit ?? null;
    const limitText = limitNum != null ? formatAmount(limitNum, { unit, currency: plan.currency }) : null;
    // «38 млн из 60 млн» — израсходованная часть лимита за период. Простое вычитание
    // факта (лимит − остаток), не пересчёт прогноза: диагноз по-прежнему серверный
    const usedText = limitNum != null && plan.remaining != null && plan.remainingSource != null
      ? formatAmount(Math.max(0, limitNum - plan.remaining), { unit, currency: plan.currency })
      : null;
    const manual = plan.remainingSource === 'manual' && plan.remaining != null;
    // Полоса заполнения лимита за период: доля израсходованного от лимита (факт, не диагноз)
    const fillPct = limitNum != null && limitNum > 0 && plan.remaining != null && plan.remainingSource != null
      ? ((limitNum - plan.remaining) / limitNum) * 100
      : null;
    return (
      <div style={sectionStyle}>
        <Head label={`Оплата · ${modeLabel}`} pill={quota ? 'квота' : undefined} />
        <div style={factsGrid}>
          <Fact label="Следующая оплата">
            {plan.nextPaymentDate ? formatDate(plan.nextPaymentDate, today) : 'дата не задана'}
          </Fact>
          {amountKnown && <Fact label="Сумма">{formatAmount(plan.amount, money)}</Fact>}
          {!quota && limitText && (
            <Fact label="Лимит за период">
              {usedText ? `${usedText} из ${limitText}` : limitText}
            </Fact>
          )}
          {!quota && manual && (
            <Fact label="Остаток · ручной"
              note={plan.remainingAsOf ? `зафиксирован ${formatDate(plan.remainingAsOf, today)}` : undefined}>
              {formatAmount(plan.remaining, { unit, currency: plan.currency })}
            </Fact>
          )}
          {/* Остаток кредитов подписки (SUB-2KEY §C): у квотной записи системного остатка
              нет — наружу идёт только ручной снимок админа с источником и датой (бэкенд
              подписывает его remainingSource="manual"). Нет записи — честно «неизвестно»,
              не ноль и не выдуманное число. */}
          {quota && (
            <Fact label="Остаток кредитов"
              note={plan.remaining == null ? undefined
                : [plan.remainingAsOf ? `зафиксирован ${formatDate(plan.remainingAsOf, today)}` : null,
                   source?.ageText ?? null].filter(Boolean).join(' · ') || undefined}>
              {/* Хвост ревью b5ef6e28: валюта не выдумывается — при отсутствии валюты
                  в записи остаток показывается «—», а не подставным «$» (требование C ТЗ:
                  «не выдумывать»). */}
              {plan.remaining == null
                ? 'неизвестно'
                : plan.currency
                  ? formatAmount(plan.remaining, { unit: 'money', currency: plan.currency })
                  : '—'}
            </Fact>
          )}
          <Fact label="Продление">{plan.autoRenew ? 'автоматически' : 'вручную'}</Fact>
        </div>
        {quota && (
          <div style={{ fontSize: FS.sm, color: C.textSecondary }}>
            Лимит у подписки Claude — окна квоты, их присылает сервер
          </div>
        )}
        {!quota && fillPct != null && (
          <FillBar pct={fillPct} label={`Израсходовано ${Math.round(fillPct)}% лимита за период`} />
        )}
        {/* Рельс «лимит кончится ↔ оплата» — только у подписки провайдера с датой исчерпания */}
        {!quota && plan.etaDate && plan.nextPaymentDate && (
          <Rail
            leftDate={formatDate(plan.etaDate, today)} leftLabel="кончится лимит"
            rightDate={formatDate(plan.nextPaymentDate, today)} rightLabel="оплата" />
        )}
        {verdictBlock}
        {actions}
      </div>
    );
  }

  // «По расходу»: остаток и его источник, лимит с датой (usageLimit — не лимит периода!),
  // потрачено, полоса заполнения и рельс «сегодня ↔ ≈ исчерпание». Даты оплаты нет.
  const unit = 'money' as const;
  // Хвост ревью 59eb0e06 (находка 5): валюта не выдумывается — без валюты в записи суммы
  // показываются «—», а не подставным «$» (formatAmount без валюты подставляет «$»).
  // Формат — по ветке «Остаток кредитов» выше в этом компоненте.
  const currency = plan.currency;
  const money = (n: number) => (currency ? formatAmount(n, { unit, currency }) : '—');
  const remainingNumber = plan.remaining
    ?? (plan.remainingSource === 'balance' && spec.wallet ? spec.wallet.amount : null);
  const remainingText = remainingNumber != null
    ? money(remainingNumber)
    : null;
  // Лимит режима расхода — usageLimit (лимит периода `limit` — условие подписки и к режиму
  // расхода не относится)
  const usageLimit = plan.usageLimit ?? null;
  // Хвост ревью Ф1 (п.1): «Потрачено» считается от ТОГО ЖЕ остатка, что «Остаток» и
  // полоса заполнения (remainingNumber с фолбэком на кошелёк при remainingSource=
  // 'balance'). Раньше — от plan.remaining: при balance-источнике и remaining=null
  // «Потрачено» пропадало, хотя остаток и полоса на экране были
  const spent = usageLimit != null && remainingNumber != null
    ? money(Math.max(0, usageLimit - remainingNumber))
    : null;
  const fillPct = usageLimit != null && usageLimit > 0 && remainingNumber != null
    ? ((usageLimit - remainingNumber) / usageLimit) * 100
    : null;
  const todayYmd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return (
    <div style={sectionStyle}>
      {head}
      <div style={factsGrid}>
        {remainingText && (
          <Fact label="Остаток"
            note={plan.remainingSource === 'manual' && plan.remainingAsOf
              ? `зафиксирован ${formatDate(plan.remainingAsOf, today)}`
              : undefined}>
            {remainingText}
          </Fact>
        )}
        {source && <Fact label="Откуда остаток">{source.text}</Fact>}
        {usageLimit != null && (
          <Fact label="Лимит"
            note={plan.limitStartDate ? `с ${formatDate(plan.limitStartDate, today)}` : undefined}>
            {money(usageLimit)}
          </Fact>
        )}
        {spent && <Fact label="Потрачено">{spent}</Fact>}
      </div>
      {fillPct != null && (
        <FillBar pct={fillPct} label={`Израсходовано ${Math.round(fillPct)}% лимита`} />
      )}
      {plan.etaDate && (
        <Rail
          leftDate={formatDate(todayYmd, today)} leftLabel="сегодня"
          rightDate={`≈ ${formatDate(plan.etaDate, today)}`}
          rightLabel={plan.remainingSource === 'balance' ? 'баланс кончится' : 'лимит исчерпан'} />
      )}
      {verdictBlock}
      {actions}
    </div>
  );
}
