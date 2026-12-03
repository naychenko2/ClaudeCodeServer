// Общий диалог плана (макет «Общий диалог плана»): один редактор для провайдера и
// подписки. Открытие со scope: «provider» из полосы, «subscription» из шапки квот;
// при «Задать план» из карточки подписки аккаунт выбран заранее. В правке ключ
// неизменяем. Конкурентность: «Сохранить»/«Оплачено» блокируются на время запроса;
// 403 — блоки планов скрыты (onForbidden), диалог закрыт; ошибка — в соответствующем
// поле (Field error + aria-invalid), фокус в первое ошибочное поле.
//
// Устаревший ответ отбрасывает QuotasTab по счётчику запросов (applyPlanResult в
// plans.ts): диалог лишь передаёт пришедший срез наверх.
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { C, FS, MODAL_W, SP } from '../../lib/design';
import { Button, ConfirmDialog, Field, Modal, ModalActions, Select, TextField, Toggle } from '../../components/ui';
import { useIsMobile } from '../../lib/breakpoints';
// Клиент планов — напрямую из features/spend (тот же приём, что в QuotasTab и
// usePaymentReminder: api.plans занят картой плана)
import { spendApi } from '../spend/api';
import type { PlanCandidateDto, PlanKind, PlanForecastDto, PlanPeriod, PlanUnit, PlanUpsertDto, PlansResponse } from '../spend/types';
// Тост после «Оплачено» — тот же текст, что у полосы подтверждения (closePeriodToast):
// дата авторитетная из ответа close-period, не из поля формы (дефект 05bf1231)
import { showToast } from '../../lib/toast';
import { applyClosePeriod, closePeriodToast } from './paymentReminder';

// Точка открытия: scope решает группы выбора и фиксированный вид плана;
// kind+key — правка или предвыбранный аккаунт (плана у него ещё нет)
export interface PlanOpen {
  scope: 'provider' | 'subscription';
  kind: PlanKind;
  key?: string;
  displayName?: string;
}

const UNIT_LABEL: Record<PlanUnit, string> = { money: 'Лимит в деньгах', tokens: 'Лимит в токенах', requests: 'Лимит в запросах', quota: 'Подписка на окнах квоты' };
const PERIOD_LABEL: Record<PlanPeriod, string> = { week: 'Неделя', month: 'Месяц', year: 'Год' };
const UNIT_SUFFIX: Record<PlanUnit, string> = { money: '$', tokens: 'токенов', requests: 'запросов', quota: '' };
// RUB зарезервирован (тот же список, что в планах), в первой версии не предлагается
const CURRENCIES = [{ value: 'USD', label: 'USD ($)' }];

const ACC = (kind: PlanKind, key: string) => `${kind}|${key}`;
function parseAcc(v: string): { kind: PlanKind; key: string } | null {
  const i = v.indexOf('|');
  if (i <= 0) return null;
  const kind = v.slice(0, i);
  return kind === 'provider' || kind === 'subscription' ? { kind, key: v.slice(i + 1) } : null;
}

// '' → null (не задано); число → число; иначе undefined — не читается.
// Деньги допускают запятую; токены и запросы — целые (проверка в validate)
function parseNum(v: string): number | null | undefined {
  const t = v.trim().replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

const fmtNum = (v: number | null | undefined): string => (v === null || v === undefined ? '' : String(v));

// Календарная дата «ГГГГ-ММ-ДД» из локальных часов — формат, который читает бэковый
// DateOnly? (полная ISO-строка на нём падает в JsonException → 400). Общая для
// границ пикера и даты фиксации ручного остатка (R-К2).
const fmtDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Календарные границы из разреза: сегодня минус год / плюс три года (тот же коридор,
// что валидирует сервер; native min/max держит пикер, validate — значение)
function dateBounds(today: Date): { min: string; max: string } {
  const min = new Date(today); min.setFullYear(min.getFullYear() - 1);
  const max = new Date(today); max.setFullYear(max.getFullYear() + 3);
  return { min: fmtDay(min), max: fmtDay(max) };
}

// Черновик диалога — строки полей ровно как их держит форма (parseNum читает их же)
export interface PlanDraft {
  account: string;
  unit: PlanUnit;
  currency: string;
  date: string;
  period: PlanPeriod;
  amount: string;
  limit: string;
  remaining: string;
  autoRenew: boolean;
}

// Тело save/PUT — construction вынесена из компонента, чтобы формат тела проверялся
// тестом без рендера диалога (R-К2, п.1)
export function planUpsertBody(
  draft: PlanDraft,
  editing: PlanForecastDto | undefined,
  initial: PlanDraft,
  candidates: PlanCandidateDto[],
  today: Date,
): PlanUpsertDto {
  const isQuotaUnit = draft.unit === 'quota';
  const untouched = draft.remaining === initial.remaining && !!editing;
  // В поле предзаполнен остаток сервера — любого источника (баланс/расчётный).
  // Как ручное уходит только сохранённый ручной (remainingSource='manual') или то, что
  // ввёл человек; untouched computed/balance — null: правка только суммы не должна
  // замораживать расчётный остаток как ручной (он живёт до следующего расчёта).
  const rem = untouched
    ? (editing!.remainingSource === 'manual' ? editing!.remaining ?? null : null)
    : parseNum(draft.remaining) ?? null;
  return {
    // Имя аккаунта несёт кандидат/план; своего поля имени в диалоге нет (макет)
    displayName: editing?.displayName ?? candidates.find(c => ACC(c.kind, c.key) === draft.account)?.displayName ?? null,
    unit: draft.unit,
    currency: draft.unit === 'money' ? draft.currency : null,
    amount: parseNum(draft.amount) ?? null,
    period: draft.period,
    nextPaymentDate: draft.date,
    limit: isQuotaUnit ? null : parseNum(draft.limit) ?? null,
    // Ноль отличается от пустого поля: parseNum('0') = 0 идёт как значение
    remaining: isQuotaUnit ? null : rem,
    // Момент фиксации ручного остатка — дата «ГГГГ-ММ-ДД», как nextPaymentDate:
    // бэковый DateOnly? полный ISO не читает и весь запрос падает в 400 (R-К2).
    // Без ручного остатка (rem=null, в т.ч. untouched computed) даты нет — дата
    // без своего остатка на бэке бессмысленна
    remainingAsOf: isQuotaUnit ? null
      : rem === null ? null
      : untouched ? editing!.remainingAsOf ?? null
      : fmtDay(today),
    autoRenew: draft.autoRenew,
    updatedAt: editing?.updatedAt,
  };
}

export function PlanEditorDialog({ open, candidates, existing, today, onClose, onApplied, onForbidden, onConflict }: {
  open: PlanOpen;
  candidates: PlanCandidateDto[];
  // Существующие планы — для правки; в выборе аккаунта не дублируются (кандидатов
  // сервер отдаёт именно без планов)
  existing: PlanForecastDto[];
  today: Date;
  onClose: () => void;
  // Успешный mutating-ответ — обновлённый срез целиком: QuotasTab применит его по счётчику
  onApplied: (resp: PlansResponse) => void;
  onForbidden: () => void;
  // 409 plan_conflict: чужая правка не перезаписывается вслеплой — просим перечитать
  onConflict: () => void;
}) {
  const isMobile = useIsMobile();
  const editing = open.key ? existing.find(p => p.kind === open.kind && p.key === open.key) : undefined;
  const isSub = open.scope === 'subscription';

  const [account, setAccount] = useState(editing ? ACC(editing.kind, editing.key) : (open.key ? ACC(open.kind, open.key) : ''));
  const [unit, setUnit] = useState<PlanUnit>(editing?.unit ?? (isSub ? 'quota' : 'money'));
  const [currency, setCurrency] = useState(editing?.currency ?? 'USD');
  const [date, setDate] = useState(editing?.nextPaymentDate ?? '');
  const [period, setPeriod] = useState<PlanPeriod>(editing?.period ?? 'month');
  const [amount, setAmount] = useState(fmtNum(editing?.amount));
  const [limit, setLimit] = useState(fmtNum(editing?.limit));
  const [remaining, setRemaining] = useState(fmtNum(editing?.remaining));
  const [autoRenew, setAutoRenew] = useState(editing?.autoRenew ?? true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState<'save' | 'close' | 'delete' | ''>('');
  const [confirmClosePeriod, setConfirmClosePeriod] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dateRef = useRef<HTMLInputElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const limitRef = useRef<HTMLInputElement>(null);
  const remainingRef = useRef<HTMLInputElement>(null);

  const acc = parseAcc(account);
  const isQuotaUnit = unit === 'quota';
  // Ручной остаток гасится, когда провайдер отдаёт баланс (сопоставимую единицу
  // определил сервер при сборке среза); сохранённый ручной при этом не стирается
  const balanceGiven = !!editing && editing.remainingSource === 'balance';
  // Черновик на момент открытия: ленивый initializer useState фиксирует его первым
  // рендером (диалог монтируется на открытии) — сравнение с текущим состоянием даёт
  // dirty только для настоящих правок
  const [initial] = useState(() => ({ account, unit, currency, date, period, amount, limit, remaining, autoRenew }));
  const dirty = account !== initial.account || unit !== initial.unit || currency !== initial.currency
    || date !== initial.date || period !== initial.period || amount !== initial.amount
    || limit !== initial.limit || remaining !== initial.remaining || autoRenew !== initial.autoRenew;

  const requestOpen = () => {
    if (confirmDiscard || (!dirty && !confirmClosePeriod && !confirmDelete)) onClose();
    else setConfirmDiscard(true);
  };

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (!acc) e.account = 'Выберите провайдера или подписку';
    const b = dateBounds(today);
    if (!date || date < b.min || date > b.max) e.date = 'Дата оплаты должна быть в пределах трёх лет от сегодня';
    // Нулевого периода в выборе нет; защита от чужого значения — та же формулировка сервера
    if (!PERIOD_LABEL[period]) e.period = 'Период должен быть больше нуля';
    const a = parseNum(amount);
    if (a === undefined) e.amount = 'Сумма должна быть числом';
    if (!isQuotaUnit) {
      const l = parseNum(limit);
      if (l === undefined) e.limit = 'Лимит должен быть числом';
      else if (l !== null) {
        if (l <= 0) e.limit = 'Лимит должен быть больше нуля';
        else if (unit !== 'money' && !Number.isInteger(l)) e.limit = 'Токены и запросы — целые числа';
      }
      const r = parseNum(remaining);
      if (r === undefined) e.remaining = 'Остаток должен быть числом';
      else if (r !== null) {
        if (unit !== 'money' && !Number.isInteger(r)) e.remaining = 'Токены и запросы — целые числа';
        else if (typeof l === 'number' && r > l) e.remaining = 'Остаток не может быть больше лимита';
      }
    }
    return e;
  };

  const focusFirstError = (e: Record<string, string>) => {
    const ref = e.date ? dateRef : e.amount ? amountRef : e.limit ? limitRef : e.remaining ? remainingRef : null;
    ref?.current?.focus();
  };

  const draft = (): PlanDraft => ({ account, unit, currency, date, period, amount, limit, remaining, autoRenew });
  const body = (): PlanUpsertDto => planUpsertBody(draft(), editing, initial, candidates, today);

  const run = async (kind: 'save' | 'close' | 'delete') => {
    if (!acc) return;
    setSaving(kind);
    setFormError('');
    try {
      const resp = kind === 'save'
        ? await spendApi.plans.save(acc.kind, acc.key, body())
        : kind === 'close'
          ? await spendApi.plans.closePeriod(acc.kind, acc.key, editing?.updatedAt)
          : await spendApi.plans.remove(acc.kind, acc.key, editing?.updatedAt);
      onApplied(resp);
      // Подтверждение оплаты не должно отрабатывать молча: тот же тост, что в полосе
      if (kind === 'close') {
        const t = closePeriodToast(applyClosePeriod(resp, acc.kind, acc.key));
        showToast(t.title, t.body, 'success');
      }
      setConfirmClosePeriod(false);
      setConfirmDelete(false);
      onClose();
    } catch (err) {
      const e = err as Error & { status?: number; body?: { error?: string } };
      if (e.status === 403) { onForbidden(); onClose(); return; }
      if (e.status === 409) { onConflict(); onClose(); return; }
      setFormError(e.body?.error ?? e.message ?? 'Не удалось сохранить план');
    } finally {
      setSaving('');
    }
  };

  const onSave = () => {
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length > 0) { focusFirstError(e); return; }
    void run('save');
  };

  // Выбор аккаунта: группы из кандидатов; правка — тот же аккаунт, неизменяемый
  const accountOptions = editing
    ? [{ value: ACC(editing.kind, editing.key), label: editing.displayName, disabled: true }]
    : [
      ...candidates.filter(c => c.kind === 'provider').map(c => ({ value: ACC(c.kind, c.key), label: c.displayName, group: 'Провайдеры' })),
      ...candidates.filter(c => c.kind === 'subscription').map(c => ({ value: ACC(c.kind, c.key), label: c.displayName, group: 'Подписки Claude' })),
    ];

  const changeUnit = (u: PlanUnit) => {
    setUnit(u);
    // Смена единицы сбрасывает несовместимые значения лимита и остатка; дата и оплата — как были
    setLimit('');
    setRemaining('');
  };

  const pair = (a: ReactNode, b: ReactNode) => (
    <div style={{ display: 'flex', gap: SP.sm, flexDirection: isMobile ? 'column' : 'row' }}>
      <div style={{ flex: 1, minWidth: 0 }}>{a}</div>
      <div style={{ flex: 1, minWidth: 0 }}>{b}</div>
    </div>
  );

  const title = editing ? `План «${editing.displayName}»` : 'Новый план';

  const footer = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, width: '100%' }}>
      {editing && (
        <div style={{ display: 'flex', gap: SP.sm, flexDirection: isMobile ? 'column' : 'row' }}>
          <Button
            variant="ghost" size="md" onClick={() => setConfirmClosePeriod(true)}
            disabled={!editing || dirty || saving !== ''}
            title={dirty ? 'Сначала сохраните изменения, чтобы закрыть период.' : undefined}
          >
            Оплачено — новый период
          </Button>
          <Button variant="ghost" size="md" onClick={() => setConfirmDelete(true)} style={{ color: C.dangerText }} disabled={saving !== ''}>
            Удалить план
          </Button>
        </div>
      )}
      <ModalActions
        confirmLabel="Сохранить"
        onConfirm={onSave}
        loading={saving === 'save'}
        confirmDisabled={!acc || saving !== ''}
        onCancel={requestOpen}
      />
    </div>
  );

  return (
    <>
      <Modal width={MODAL_W.form} title={title} onClose={requestOpen} footer={footer} wrapTitle={!!editing}>
        {formError && (
          <div style={{ fontSize: FS.sm, color: C.dangerText }} role="alert">{formError}</div>
        )}

        <Field label="Провайдер или подписка" error={errors.account}>
          <Select
            value={account}
            onChange={v => {
              const next = parseAcc(v as string);
              setAccount(v as string);
              // Предвыбранная подписка (из карточки квот) — вид плана фиксирован сразу
              if (next?.kind === 'subscription') setUnit('quota');
            }}
            options={accountOptions}
            placeholder="Выберите аккаунт"
            disabled={!!editing}
          />
        </Field>

        {/* До выбора аккаунта — только это поле и выключенное «Сохранить» (макет) */}
        {acc && (
          <>
            <Field
              label="Вид плана"
              hint={isQuotaUnit ? 'Ограничение — окна квоты провайдера, а не сумма. Поля лимита и остатка для подписки не используются.' : undefined}
            >
              {isSub ? (
                <Select value="quota" onChange={() => {}} options={[{ value: 'quota', label: UNIT_LABEL.quota }]} disabled />
              ) : (
                <Select
                  value={unit}
                  onChange={v => v && changeUnit(v as PlanUnit)}
                  options={[
                    { value: 'money', label: UNIT_LABEL.money },
                    { value: 'tokens', label: UNIT_LABEL.tokens },
                    { value: 'requests', label: UNIT_LABEL.requests },
                  ]}
                />
              )}
            </Field>

            {pair(
              <Field label="Дата следующей оплаты" error={errors.date}>
                <TextField
                  value={date}
                  onChange={setDate}
                  type="date"
                  inputRef={dateRef}
                  invalid={!!errors.date}
                  ariaLabel="Дата следующей оплаты"
                />
              </Field>,
              <Field label="Период" error={errors.period}>
                <Select
                  value={period}
                  onChange={v => v && setPeriod(v as PlanPeriod)}
                  options={[
                    { value: 'week', label: PERIOD_LABEL.week },
                    { value: 'month', label: PERIOD_LABEL.month },
                    { value: 'year', label: PERIOD_LABEL.year },
                  ]}
                />
              </Field>,
            )}

            {pair(
              <Field
                label={isQuotaUnit ? 'Цена подписки' : 'Сумма оплаты'}
                hint={isQuotaUnit ? 'Справочная цена: на расчёт квоты не влияет.' : undefined}
                error={errors.amount}
              >
                <TextField
                  value={amount}
                  onChange={setAmount}
                  inputMode="decimal"
                  inputRef={amountRef}
                  invalid={!!errors.amount}
                  ariaLabel={isQuotaUnit ? 'Цена подписки' : 'Сумма оплаты'}
                />
              </Field>,
              <Field label="Валюта">
                {/* Ширина колонки валюты — 2 × SP.xxxl (макет) */}
                <div style={{ width: isMobile ? undefined : 2 * SP.xxxl }}>
                  <Select value={currency} onChange={v => v && setCurrency(v)} options={CURRENCIES} disabled={isQuotaUnit} />
                </div>
              </Field>,
            )}

            {!isQuotaUnit && (
              <>
                <Field label={`Лимит за период, ${UNIT_SUFFIX[unit]}`} hint="Пусто — не задано." error={errors.limit}>
                  <TextField
                    value={limit}
                    onChange={setLimit}
                    inputMode={unit === 'money' ? 'decimal' : 'numeric'}
                    inputRef={limitRef}
                    invalid={!!errors.limit}
                    ariaLabel={`Лимит за период, ${UNIT_SUFFIX[unit]}`}
                  />
                </Field>

                <Field
                  label={`Остаток вручную, ${UNIT_SUFFIX[unit]}`}
                  hint={balanceGiven ? 'Провайдер отдаёт баланс — ручной остаток не используется.' : 'Только если провайдер не отдаёт баланс.'}
                  error={errors.remaining}
                >
                  <TextField
                    value={remaining}
                    onChange={setRemaining}
                    inputMode={unit === 'money' ? 'decimal' : 'numeric'}
                    inputRef={remainingRef}
                    invalid={!!errors.remaining}
                    disabled={balanceGiven}
                    ariaLabel="Остаток вручную"
                  />
                </Field>
              </>
            )}

            <Field label="Продлевается автоматически">
              {/* Интерактивная область ≥40×40 даёт кит (42×25 + обводка фокуса); второго
                  фокусируемого контроля на обёртку не добавляем */}
              <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 40 }}>
                <Toggle checked={autoRenew} onChange={setAutoRenew} focusable ariaLabel="Продлевается автоматически" />
                <span style={{ fontSize: FS.sm, color: C.textSecondary }}>
                  {autoRenew ? 'Дата оплаты сама перейдёт на новый период' : 'Период заканчивается датой оплаты'}
                </span>
              </div>
            </Field>
          </>
        )}
      </Modal>

      {confirmClosePeriod && editing && (
        <ConfirmDialog
          title="Оплачено — новый период"
          subtitle={`Текущий период будет закрыт, дата оплаты перейдёт на следующий (${periodLabel(period)}).`}
          confirmLabel="Оплачено"
          onConfirm={() => run('close')}
          onCancel={() => setConfirmClosePeriod(false)}
        />
      )}

      {confirmDelete && editing && (
        <ConfirmDialog
          title="Удалить план"
          subtitle="История закрытых периодов этого плана тоже удалится."
          confirmLabel="Удалить"
          confirmVariant="danger"
          onConfirm={() => run('delete')}
          onCancel={() => setConfirmDelete(false)}
        />
      )}

      {confirmDiscard && (
        <ConfirmDialog
          title="Закрыть без сохранения?"
          confirmLabel="Закрыть"
          onConfirm={onClose}
          onCancel={() => setConfirmDiscard(false)}
        />
      )}
    </>
  );
}

function periodLabel(p: PlanPeriod): string {
  return PERIOD_LABEL[p] ?? p;
}
