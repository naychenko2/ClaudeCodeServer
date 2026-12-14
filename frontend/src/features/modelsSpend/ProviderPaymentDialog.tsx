// Единый диалог настройки оплаты (Ф4; макет spend-provider-card-2026-12.md §«Поток
// настройки»): один диалог на провайдера вместо двух — шаг 1 «Как платите» (радио
// «Подписка»/«По расходу», выбор ничего не пишет) и шаг 2 «Условия» (поля режима).
// У подписки Claude шаг 1 пропускается — режим зафиксирован. Запись последовательная:
// при смене сохранённого режима сначала PUT /usage/provider-billing/{key}, затем PUT
// /usage/plans/... с modelUpdatedAt = updatedAt из ответа настройки. При 409 —
// «Перечитать», автоповтора нет; текст конфликта честный: 409 на настройке — «ничего
// не записали», 409 на плане после успеха настройки — «модель сохранена, план нет».
//
// «Удалить план» живёт здесь; «Оплачено — новый период» остаётся на карточке
// (решение Андрея, развилка 6 макета). Единицы шага 2 — ровно allowedUnits из ответа
// (allowedUnitsOf в plans.ts); клиент матрицу не повторяет.
//
// Конкурентность: primary блокируется до ответа (двойное нажатие не даёт двух запросов);
// устаревший ответ после смены режима не применяется к новой форме (поколение modeGenRef).
// 403 — onForbidden, диалог закрыт.
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { C, FS, MODAL_W, SP } from '../../lib/design';
import { Button, ConfirmDialog, Field, Modal, ModalActions, Notice, Select, TextField, Toggle } from '../../components/ui';
import { useIsMobile } from '../../lib/breakpoints';
import { spendApi } from '../spend/api';
import {
  allowedUnitsOf, changeNoticeText, dateBounds, initialUsageSource, planUpsertBody,
} from './plans';
import type { BillingModelCode, PlanDraft, UsageSourceOption } from './plans';
import type { PaymentWalletView } from './ProviderPaymentSection';
import type {
  PlanCandidateDto, PlanForecastDto, PlanKind, PlanPeriod, PlanUnit, PlansResponse, ProviderBillingSliceDto,
} from '../spend/types';

// Точка открытия: kind+key — провайдер или подписка; вход всегда из карточки,
// аккаунт предзадан (выбора аккаунта в диалоге нет)
export interface PaymentDialogOpen {
  kind: PlanKind;
  key: string;
}

const MODEL_OPTIONS: { value: BillingModelCode; label: string; hint: string }[] = [
  { value: 'subscription', label: 'Подписка', hint: 'Дата следующей оплаты и лимит за период.' },
  { value: 'usage', label: 'По расходу', hint: 'Баланс провайдера, ручной остаток или лимит с датой.' },
];

const UNIT_LABEL: Record<PlanUnit, string> = { money: 'Лимит в деньгах', tokens: 'Лимит в токенов', requests: 'Лимит в запросов', quota: 'Подписка на окнах квоты' };
const PERIOD_LABEL: Record<PlanPeriod, string> = { week: 'Неделя', month: 'Месяц', year: 'Год' };
const UNIT_SUFFIX: Record<PlanUnit, string> = { money: '$', tokens: 'токенов', requests: 'запросов', quota: '' };
// RUB зарезервирован (тот же список, что в планах), в первой версии не предлагается
const CURRENCIES = [{ value: 'USD', label: 'USD ($)' }];

// 409 до записи (на настройке или удалении): чужая правка не перезаписывается вслепую,
// автоповтора нет — и ничего не записано
const CONFLICT_TEXT = 'Модель или план изменились. Пока диалог был открыт, условия поменяли в другой вкладке. Мы ничего не записали — перечитайте данные и подтвердите заново.';
// 409 на плане ПОСЛЕ успешной записи настройки: настройка уже записана, поэтому текст
// не утверждает «ничего не записали» (вердикт R-Ф4)
const CONFLICT_PARTIAL_TEXT = 'Модель или план изменились. Пока диалог был открыт, условия поменяли в другой вкладке. Модель оплаты сохранена, план не записан — перечитайте данные и подтвердите заново.';

// '' → null (не задано); число → число; иначе undefined — не читается (тело и validate)
function parseNum(v: string): number | null | undefined {
  const t = v.trim().replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

const fmtNum = (v: number | null | undefined): string => (v === null || v === undefined ? '' : String(v));

// Модель из строки среза/плана/кандидата — только известные коды; неизвестный или
// отсутствующий — null («выбор не сделан»), третий тариф не выдумываем
function normModel(m: string | null | undefined): BillingModelCode | null {
  return m === 'subscription' || m === 'usage' ? m : null;
}

// Радио-карточка выбора (шаг 1 и источник остатка шага 2): выбранная — рамка C.accent,
// выключенная — непрозрачность 0.6 и not-allowed, причина недоступности — текстом рядом
function RadioCard({ checked, disabled, label, hint, onPick }: {
  checked: boolean; disabled?: boolean; label: string; hint?: ReactNode; onPick: () => void;
}) {
  return (
    <button
      type="button" role="radio" aria-checked={checked} disabled={disabled} onClick={onPick}
      style={{
        display: 'flex', alignItems: 'flex-start', gap: SP.sm, width: '100%', textAlign: 'left',
        padding: `${SP.sm}px ${SP.md}px`, borderRadius: 8, font: 'inherit', cursor: disabled ? 'not-allowed' : 'pointer',
        border: `1px solid ${checked ? C.accent : C.border}`, background: checked ? C.bgCard : C.bgWhite,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <span
        aria-hidden
        style={{
          flexShrink: 0, marginTop: 2, width: 14, height: 14, borderRadius: '50%',
          border: `2px solid ${checked ? C.accent : C.textMuted}`,
          background: checked ? C.accent : 'transparent',
          boxShadow: checked ? `inset 0 0 0 2px ${C.bgCard}` : undefined,
        }}
      />
      <span style={{ minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>{label}</span>
        {hint && <span style={{ display: 'block', marginTop: 2, fontSize: FS.sm, color: C.textSecondary }}>{hint}</span>}
      </span>
    </button>
  );
}

export function ProviderPaymentDialog({ open, slice, wallet, plans, candidates, today, onClose, onAppliedPlans, onAppliedBilling, onForbidden, onReload }: {
  open: PaymentDialogOpen;
  // Срез настроек оплаты (QuotasTab грузит на вход вкладки): строка провайдера даёт
  // сохранённую модель и её версию для PUT. У подписки не нужен
  slice: ProviderBillingSliceDto | null;
  // Кошелёк провайдера из среза баланса (тот же, что показывает карточка): по нему
  // диалог определяет доступность источника «Баланс провайдера» (D1) — не по
  // сохранённому плану, у нового плана remainingSource нет и прежняя проверка
  // всегда давала «источник недоступен» при живом кошельке на карточке
  wallet?: PaymentWalletView | null;
  // Планы и кандидаты — для правки, имени и версии настройки (modelVersion)
  plans: PlanForecastDto[];
  candidates: PlanCandidateDto[];
  // Дата рендера — одна на открытие вкладки (QuotasTab), не new Date() в рендере (хвост #11)
  today: Date;
  onClose: () => void;
  // Успешные mutating-ответы — обновлённые срезы целиком: QuotasTab применит их
  // по счётчикам запросов и обновит карточки
  onAppliedPlans: (resp: PlansResponse) => void;
  onAppliedBilling: (slice: ProviderBillingSliceDto) => void;
  onForbidden: () => void;
  // 409: «Перечитать» — QuotasTab перечитывает оба среза и закрывает диалог;
  // автоповтора нет
  onReload: () => void;
}) {
  const isMobile = useIsMobile();
  const isSub = open.kind === 'subscription';
  const editing = plans.find(p => p.kind === open.kind && p.key === open.key);
  const candidate = candidates.find(c => c.kind === open.kind && c.key === open.key);
  const billingRow = isSub ? undefined : (slice?.providers ?? []).find(r => r.key === open.key);
  // Подпись аккаунта — accountLabel (готовая человеческая подпись вида «z.ai · ночные
  // задачи»), displayName — прежний текст. Склейки с именем провайдера нет: у двух
  // аккаунтов одного провайдера заголовки должны различаться уже по подписи
  const displayName = billingRow?.accountLabel ?? editing?.accountLabel ?? candidate?.accountLabel
    ?? billingRow?.displayName ?? editing?.displayName ?? candidate?.displayName ?? open.key;

  // Сохранённая модель: у провайдера — из строки настроек (источник истины: строка
  // есть — model null значит «выбор не сделан», откат к строке плана был бы ложным);
  // без строки среза — строка плана и кандидат; у подписки Claude — зафиксирована
  const savedModel: BillingModelCode | null = isSub
    ? 'subscription'
    : billingRow
      ? normModel(billingRow.model)
      : normModel(editing?.model) ?? normModel(candidate?.model);

  // Шаг 1 у провайдера без сохранённого режима; иначе (и у подписки) — сразу условия
  const [step, setStep] = useState<'mode' | 'conditions'>(() => (isSub || savedModel ? 'conditions' : 'mode'));
  const [chosen, setChosen] = useState<BillingModelCode | null>(savedModel);
  // Поколение смены режима: ответ запроса, начатого до смены, не применяется к новой
  // форме (конкурентность Ф4)
  const modeGenRef = useRef(0);

  // Черновик формы — предзаполнение из строки плана (та же логика, что была у редактора)
  const [unit, setUnit] = useState<PlanUnit>(editing?.unit ?? (isSub ? 'quota' : 'money'));
  const [currency, setCurrency] = useState(editing?.currency ?? 'USD');
  const [date, setDate] = useState(editing?.nextPaymentDate ?? '');
  const [period, setPeriod] = useState<PlanPeriod>(editing?.period ?? 'month');
  const [amount, setAmount] = useState(fmtNum(editing?.amount));
  // Лимит предполняется значением сохранённого режима (вердикт F2 §2): расход — из
  // usageLimit, подписка — из limit
  const [limit, setLimit] = useState(fmtNum(savedModel === 'usage' ? editing?.usageLimit : editing?.limit));
  const [remaining, setRemaining] = useState(fmtNum(editing?.remaining));
  const [autoRenew, setAutoRenew] = useState(editing?.autoRenew ?? true);
  const [usageSource, setUsageSource] = useState<UsageSourceOption | ''>(initialUsageSource(editing) ?? '');
  const [remainingDate, setRemainingDate] = useState(editing?.remainingAsOf ?? '');
  const [limitStartDate, setLimitStartDate] = useState(editing?.limitStartDate ?? '');

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  // Вариант конфликта: 'nothing' — 409 до записи (настройка или удаление),
  // 'partial' — 409 на плане после успешной записи настройки
  const [conflict, setConflict] = useState<'' | 'nothing' | 'partial'>('');
  const [saving, setSaving] = useState<'' | 'save' | 'delete'>('');
  const [confirmChange, setConfirmChange] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const dateRef = useRef<HTMLInputElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const limitRef = useRef<HTMLInputElement>(null);
  const remainingRef = useRef<HTMLInputElement>(null);

  // Черновик на момент открытия: ленивый initializer фиксирует его первым рендером —
  // сравнение с текущим состоянием даёт dirty только для настоящих правок
  const [initial] = useState<PlanDraft>(() => ({
    account: `${open.kind}|${open.key}`, unit, currency, date, period, amount, limit,
    remaining, autoRenew, usageSource, remainingDate, limitStartDate,
  }));

  // Эффективный режим шага 2: выбранный на шаге 1 или сохранённый
  const mode: BillingModelCode | null = chosen ?? savedModel;
  const usageMode = !isSub && mode === 'usage';
  // Запись настройки нужна, когда выбранный режим отличается от сохранённого —
  // включая первый выбор (savedModel=null): тогда сначала PUT provider-billing,
  // затем план (кейс 4 макета «Не настроено»)
  const needsBillingWrite = !isSub && !!chosen && chosen !== savedModel;
  // Смена СОХРАНЁННОГО режима — предупреждение «Что изменится», подтверждение
  // «Сменить модель оплаты?» и метка кнопки «Сменить и сохранить» (хвост #16:
  // метка по действию, а не по наличию предупреждения). У первого выбора менять
  // нечего — подтверждать и предупреждать нечего
  const isChange = !isSub && !!savedModel && !!chosen && chosen !== savedModel;
  const notice = isChange ? changeNoticeText(savedModel, chosen, editing) : null;

  // Ручной остаток гасится, когда провайдер отдаёт баланс. Признак — данные среза
  // баланса (кошелёк, который показывает карточка), а не сохранённый план: у нового
  // плана remainingSource нет, и прежняя проверка отключала «Баланс провайдера» даже
  // при живом кошельке (D1). Сохранённый ручной при этом не стирается
  const balanceGiven = !isSub && wallet != null;
  // Единицы — ровно из ответа сервера (строка плана, затем кандидат); у подписки
  // Claude круг фиксирован вёрсткой (окна квоты)
  const unitOptions = isSub ? (['quota'] as PlanUnit[]) : allowedUnitsOf(editing, candidate);
  const isQuotaUnit = unit === 'quota';

  // Смена режима на шаге 1: поля предзаполняются заново под новый режим (лимит —
  // usageLimit для расхода, limit для подписки); поколение растёт — поздний ответ
  // старого режима не применится к новой форме
  const pickMode = (m: BillingModelCode) => {
    setChosen(m);
    modeGenRef.current++;
    setLimit(fmtNum(m === 'usage' ? editing?.usageLimit : editing?.limit));
    setUsageSource(initialUsageSource(editing) ?? '');
    setErrors({});
  };

  const draft = (): PlanDraft => ({
    account: `${open.kind}|${open.key}`, unit, currency, date, period, amount, limit,
    remaining, autoRenew, usageSource, remainingDate, limitStartDate,
  });

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (usageMode) {
      // Режим расхода: цикл не требуется вовсе; требуется выбранная пара источника
      if (!usageSource) e.usageSource = 'Укажите баланс или лимит с датой начала.';
      if (usageSource === 'manual') {
        const r = parseNum(remaining);
        if (r === undefined) e.remaining = 'Остаток должен быть числом';
        else if (r !== null && r < 0) e.remaining = 'Остаток не может быть отрицательным';
        if (!remainingDate) e.remainingDate = 'Укажите дату фиксации остатка';
      }
      if (usageSource === 'limit') {
        const l = parseNum(limit);
        if (l === undefined) e.limit = 'Лимит должен быть числом';
        else if (l !== null && l <= 0) e.limit = 'Лимит должен быть больше нуля';
        if (!limitStartDate) e.limitStartDate = 'Укажите дату начала отсчёта';
      }
      return e;
    }
    const b = dateBounds(today);
    if (!date || date < b.min || date > b.max) e.date = 'Дата оплаты должна быть в пределах трёх лет от сегодня';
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
      // Серверный остаток (баланс/расчётный), показанный в поле и не тронутый человеком, —
      // не ручной снимок: в тело он не едет, проверки ручного ввода к нему не применяются
      const shownServerRemaining = !!editing && editing.remainingSource !== 'manual'
        && remaining === initial.remaining && remainingDate === initial.remainingDate;
      if (shownServerRemaining) return e;
      const r = parseNum(remaining);
      if (r === undefined) e.remaining = 'Остаток должен быть числом';
      else if (r !== null) {
        if (unit !== 'money' && !Number.isInteger(r)) e.remaining = 'Токены и запросы — целые числа';
        else if (typeof l === 'number' && r > l) e.remaining = 'Остаток не может быть больше лимита';
      }
      if (r !== null && !remainingDate) e.remainingDate = 'Укажите дату фиксации остатка';
    }
    if (isQuotaUnit && remaining.trim()) {
      // Ручной снимок остатка кредитов (SUB-2KEY §C): поле необязательное — но введённое
      // обязано быть числом с датой фиксации. Пустое — на карточке останется «неизвестно».
      const r = parseNum(remaining);
      if (r === undefined) e.remaining = 'Остаток должен быть числом';
      else if (r !== null && r < 0) e.remaining = 'Остаток не может быть отрицательным';
      if (r !== null && !remainingDate) e.remainingDate = 'Укажите дату фиксации остатка';
    }
    return e;
  };

  const focusFirstError = (e: Record<string, string>) => {
    const ref = e.date ? dateRef : e.amount ? amountRef : e.limit ? limitRef : e.remaining ? remainingRef : null;
    ref?.current?.focus();
  };

  // Порядок записи при смене режима: provider-billing → ответ даёт updatedAt модели →
  // plans с modelUpdatedAt = этот updatedAt. 409 — подтверждение закрывается (хвост
  // 0f993786), автоповтора нет; текст конфликта зависит от того, успела ли записаться
  // настройка (billingWritten): «ничего не записали» — только если не успела
  const runSave = async () => {
    const gen = modeGenRef.current;
    let billingWritten = false;
    setSaving('save');
    setFormError('');
    setConflict('');
    try {
      let modelVersion = editing?.modelVersion ?? candidate?.modelVersion ?? null;
      let effModel = savedModel;
      if (needsBillingWrite && !isSub) {
        const fresh = await spendApi.providerBilling.set(open.key, { model: chosen!, updatedAt: billingRow?.updatedAt ?? null });
        // Устаревший ответ (режим сменили снова) — не применяется к новой форме
        if (modeGenRef.current !== gen) return;
        onAppliedBilling(fresh);
        billingWritten = true;
        modelVersion = (fresh.providers ?? []).find(r => r.key === open.key)?.updatedAt ?? null;
        effModel = chosen;
      }
      const resp = await spendApi.plans.save(open.kind, open.key, planUpsertBody(draft(), editing, initial, candidates, today, { model: effModel, modelVersion }));
      if (modeGenRef.current !== gen) return;
      onAppliedPlans(resp);
      onClose();
    } catch (e) {
      if (modeGenRef.current !== gen) return;
      const err = e as Error & { status?: number; body?: { error?: string } };
      if (err.status === 403) { onForbidden(); onClose(); return; }
      if (err.status === 409) {
        setConflict(billingWritten ? 'partial' : 'nothing');
        setConfirmChange(false);
        setConfirmDelete(false);
        return;
      }
      setFormError(err.body?.error ?? err.message ?? 'Не удалось сохранить');
    } finally {
      setSaving('');
    }
  };

  // Удаление плана — обе версии (updatedAt плана и версия настройки, которую видел
  // диалог); успех — срез без плана применён наверх
  const runDelete = async () => {
    setSaving('delete');
    setFormError('');
    setConflict('');
    try {
      const resp = await spendApi.plans.remove(open.kind, open.key, {
        updatedAt: editing?.updatedAt ?? null,
        modelUpdatedAt: editing?.modelVersion ?? null,
      });
      onAppliedPlans(resp);
      onClose();
    } catch (e) {
      const err = e as Error & { status?: number; body?: { error?: string } };
      if (err.status === 403) { onForbidden(); onClose(); return; }
      if (err.status === 409) {
        setConflict('nothing');
        setConfirmChange(false);
        setConfirmDelete(false);
        return;
      }
      setFormError(err.body?.error ?? err.message ?? 'Не удалось удалить план');
    } finally {
      setSaving('');
    }
  };

  const onSave = () => {
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length > 0) { focusFirstError(e); return; }
    // Смена сохранённого режима — через подтверждение «Сменить модель оплаты?»
    // (у первого выбора подтверждать нечего: менять нечего)
    if (isChange) setConfirmChange(true);
    else void runSave();
  };

  // «Сохранить» выключено, пока выбранная пара источника неполна или выбран «Баланс
  // провайдера», а совместимый баланс уже недоступен
  const usageSourceIncomplete = usageMode && (
    !usageSource
    || (usageSource === 'balance' && !balanceGiven)
    || (usageSource === 'manual' && (!remaining.trim() || !remainingDate))
    || (usageSource === 'limit' && (!limit.trim() || !limitStartDate))
  );

  const pair = (a: ReactNode, b: ReactNode) => (
    <div style={{ display: 'flex', gap: SP.sm, flexDirection: isMobile ? 'column' : 'row' }}>
      <div style={{ flex: 1, minWidth: 0 }}>{a}</div>
      <div style={{ flex: 1, minWidth: 0 }}>{b}</div>
    </div>
  );

  // Индикатор шагов: текущий — C.accent (макет §«Поток настройки»)
  const stepIndicator = !isSub && (
    <div style={{ display: 'flex', gap: SP.sm, fontSize: FS.sm, marginBottom: SP.sm }} aria-label="Шаги настройки">
      <span style={{ color: step === 'mode' ? C.accent : C.textMuted, fontWeight: step === 'mode' ? 600 : 400 }}>1 · Как платите</span>
      <span style={{ color: C.textMuted }}>→</span>
      <span style={{ color: step === 'conditions' ? C.accent : C.textMuted, fontWeight: step === 'conditions' ? 600 : 400 }}>2 · Условия</span>
    </div>
  );

  // === Шаг 1 «Как платите» ===
  const modeStep = (
    <>
      {stepIndicator}
      <div role="radiogroup" aria-label="Модель оплаты" style={{ display: 'grid', gap: SP.sm }}>
        {MODEL_OPTIONS.map(o => (
          <RadioCard
            key={o.value}
            checked={chosen === o.value}
            disabled={saving !== ''}
            label={o.label}
            hint={o.hint}
            onPick={() => pickMode(o.value)}
          />
        ))}
      </div>
      {/* Выбор ничего не сохраняет — сказано прямо в легенде группы (макет) */}
      <div style={{ marginTop: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>
        Выбор ничего не сохраняет — нажмите «Далее», чтобы перейти к условиям.
      </div>
      {notice && (
        <div style={{ marginTop: SP.sm }}>
          <Notice tone="warning" icon={Info} title="Что изменится">{notice}</Notice>
        </div>
      )}
    </>
  );

  // === Шаг 2 «Условия» ===
  const conditionsStep = (
    <>
      {stepIndicator}
      {/* Строка режима: ведёт назад на шаг 1 (у подписки Claude режима не меняют) */}
      {!isSub && (
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, marginBottom: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>
          Режим: {mode === 'usage' ? 'по расходу' : 'подписка'}
          <Button size="xs" variant="ghost" disabled={saving !== ''} onClick={() => setStep('mode')}>Сменить</Button>
        </div>
      )}
      {notice && (
        <div style={{ marginBottom: SP.sm }}>
          <Notice tone="warning" icon={Info} title="Что изменится">{notice}</Notice>
        </div>
      )}

      {usageMode ? (
        <>
          <Field label="Откуда брать остаток" error={errors.usageSource}>
            <div role="radiogroup" aria-label="Откуда брать остаток" style={{ display: 'grid', gap: SP.sm }}>
              <RadioCard
                checked={usageSource === 'balance'}
                disabled={!balanceGiven || saving !== ''}
                label="Баланс провайдера"
                hint={balanceGiven ? 'Прогноз использует баланс по данным провайдера.' : 'Провайдер не отдаёт баланс — источник недоступен.'}
                onPick={() => setUsageSource('balance')}
              />
              <RadioCard
                checked={usageSource === 'manual'}
                disabled={saving !== ''}
                label="Ввести вручную"
                onPick={() => setUsageSource('manual')}
              />
              <RadioCard
                checked={usageSource === 'limit'}
                disabled={saving !== ''}
                label="Лимит с даты"
                onPick={() => setUsageSource('limit')}
              />
            </div>
          </Field>

          {usageSource === 'manual' && pair(
            <Field label="Ручной остаток, $" error={errors.remaining}>
              <TextField
                value={remaining}
                onChange={setRemaining}
                inputMode="decimal"
                inputRef={remainingRef}
                invalid={!!errors.remaining}
                ariaLabel="Ручной остаток"
              />
            </Field>,
            <Field label="Дата фиксации остатка" error={errors.remainingDate}>
              <TextField
                value={remainingDate}
                onChange={setRemainingDate}
                type="date"
                invalid={!!errors.remainingDate}
                ariaLabel="Дата фиксации остатка"
              />
            </Field>,
          )}

          {usageSource === 'limit' && (
            <>
              {pair(
                <Field label="Лимит, $" error={errors.limit}>
                  <TextField
                    value={limit}
                    onChange={setLimit}
                    inputMode="decimal"
                    inputRef={limitRef}
                    invalid={!!errors.limit}
                    ariaLabel="Лимит"
                  />
                </Field>,
                <Field label="Дата начала отсчёта" error={errors.limitStartDate}>
                  <TextField
                    value={limitStartDate}
                    onChange={setLimitStartDate}
                    type="date"
                    invalid={!!errors.limitStartDate}
                    ariaLabel="Дата начала отсчёта"
                  />
                </Field>,
              )}
              <div style={{ fontSize: FS.sm, color: C.textSecondary }}>Расход считаем с этой даты.</div>
            </>
          )}
        </>
      ) : (
        <>
          <Field
            label="Вид плана"
            hint={isQuotaUnit ? 'Ограничение — окна квоты провайдера, а не сумма. Лимит за период подписке не задаётся.' : undefined}
          >
            {isSub ? (
              <Select value="quota" onChange={() => {}} options={[{ value: 'quota', label: UNIT_LABEL.quota }]} disabled />
            ) : (
              <Select
                title="Вид плана"
                value={unit}
                onChange={v => v && setUnit(v as PlanUnit)}
                options={unitOptions.map(u => ({ value: u, label: UNIT_LABEL[u] }))}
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

          {/* У подписки Claude лимита нет — вместо него пояснение про окна квоты */}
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

              {balanceGiven && (
                <div style={{ fontSize: FS.sm, color: C.textSecondary, marginBottom: SP.sm }}>
                  Остаток по данным провайдера: {fmtNum(editing?.remaining ?? wallet?.amount ?? null)} {editing?.remainingAsOf ? ` · ${editing.remainingAsOf}` : ''}
                </div>
              )}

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

              <Field label="Дата фиксации остатка" error={errors.remainingDate}>
                <TextField
                  value={remainingDate}
                  onChange={setRemainingDate}
                  type="date"
                  invalid={!!errors.remainingDate}
                  disabled={balanceGiven}
                  ariaLabel="Дата фиксации остатка"
                />
              </Field>
            </>
          )}

          {/* Остаток кредитов подписки (SUB-2KEY §C) — только ручной снимок: автоматического
              источника с выданными ключами нет (Anthropic Admin API 401, OpenAI billing 403) */}
          {isQuotaUnit && (
            <>
              <Field
                label="Остаток кредитов, USD"
                hint="Ручной снимок остатка API-кредитов подписки. Пусто — на карточке будет «неизвестно»."
                error={errors.remaining}
              >
                <TextField
                  value={remaining}
                  onChange={setRemaining}
                  inputMode="decimal"
                  inputRef={remainingRef}
                  invalid={!!errors.remaining}
                  ariaLabel="Остаток кредитов, USD"
                />
              </Field>

              <Field label="Дата фиксации остатка" error={errors.remainingDate}>
                <TextField
                  value={remainingDate}
                  onChange={setRemainingDate}
                  type="date"
                  invalid={!!errors.remainingDate}
                  ariaLabel="Дата фиксации остатка"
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
    </>
  );

  const footer = step === 'mode' ? (
    <ModalActions
      confirmLabel="Далее"
      onConfirm={() => setStep('conditions')}
      confirmDisabled={!chosen || saving !== ''}
      onCancel={onClose}
    />
  ) : (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, width: '100%' }}>
      {/* «Удалить план» — в диалоге (развилка 6 макета); «Оплачено — новый период»
          остаётся на карточке */}
      {editing && (
        <Button
          variant="ghost" size="md" fullWidth={isMobile}
          style={{ color: C.dangerText }}
          disabled={saving !== ''}
          onClick={() => setConfirmDelete(true)}
        >
          Удалить план
        </Button>
      )}
      <ModalActions
        // Метка кнопки — по действию (хвост #16): сохраняется режим → «Сменить и сохранить»
        confirmLabel={isChange ? 'Сменить и сохранить' : 'Сохранить'}
        onConfirm={onSave}
        loading={saving === 'save'}
        confirmDisabled={usageSourceIncomplete || saving !== ''}
        cancelLabel={!isSub ? 'Назад' : 'Отмена'}
        onCancel={() => { if (!isSub) setStep('mode'); else onClose(); }}
      />
    </div>
  );

  return (
    <>
      <Modal
        width={MODAL_W.form}
        title={isSub ? `План «${displayName}»` : `Оплата · ${displayName}`}
        onClose={onClose}
        footer={footer}
        wrapTitle
      >
        {conflict && (
          <Notice
            tone="danger" icon={AlertTriangle}
            title={conflict === 'partial' ? CONFLICT_PARTIAL_TEXT : CONFLICT_TEXT}
            action={<Button size="sm" onClick={onReload}>Перечитать</Button>}
          >
            {conflict === 'partial'
              ? 'Введённое осталось в форме — модель оплаты уже сохранена, план не записан.'
              : 'Введённое осталось в форме — ничего не записано.'}
          </Notice>
        )}
        {formError && (
          <div style={{ fontSize: FS.sm, color: C.dangerText }} role="alert">{formError}</div>
        )}
        {step === 'mode' ? modeStep : conditionsStep}
      </Modal>

      {confirmChange && (
        <ConfirmDialog
          title="Сменить модель оплаты?"
          subtitle={notice ?? undefined}
          // Кнопка «Подтвердить» (дефолт) — без пересечения с «Сменить» (строка режима)
          // и «Сменить и сохранить» (футер шага 2)
          onConfirm={() => void runSave()}
          onCancel={() => setConfirmChange(false)}
        />
      )}

      {confirmDelete && editing && (
        <ConfirmDialog
          title="Удалить план"
          subtitle="История закрытых периодов этого плана тоже удалится."
          confirmLabel="Удалить"
          confirmVariant="danger"
          onConfirm={() => void runDelete()}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}