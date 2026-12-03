// Диалог «Модель оплаты провайдера» (волна 2, макет spend-plans.md §«Диалог „Модель
// оплаты провайдера“»): два шага одного Modal — ручная настройка по ключу и подтверждение
// предложений. Ничего не пишет молча: выбор модели сам по себе не запись — запись делает
// только явное «Сохранить модель» / «Подтвердить смену» / «Применить модели». Открытие,
// просмотр и «Назад» дают ровно ноль PUT.
//
// Конкурентность: на запросе primary блокируется (двойное подтверждение невозможно);
// 409 — «Модель оплаты уже изменена» + «Перечитать настройки» (свежий срез приходит
// через onReload → props), устаревший запрос не повторяется; 403 — onForbidden, диалог
// закрыт. Частичный отказ группового применения: строки «Сохранено» / «Не удалось
// сохранить», «Повторить» сначала перечитывает срез (onReload), затем шлёт только
// несохранённые строки, которые ещё можно применить (applicableRetryRows).
//
// Состояние среза (загрузка/ошибка/повтор) держит QuotasTab: та же форма, что у полосы
// планов; диалог лишь показывает его и делает свои PUT.
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { C, FS, MODAL_W, SP } from '../../lib/design';
import { Button, Field, Modal, ModalActions, Notice, Select, SkeletonRow } from '../../components/ui';
import { spendApi } from '../spend/api';
import {
  applicableRetryRows, BILLING_CONFLICT_TEXT, billingModeText, changeNoticeText, ROLLBACK_WARNING,
} from './plans';
import type { BillingModelCode } from './plans';
import type { PlanForecastDto, ProviderBillingRowDto, ProviderBillingSliceDto } from '../spend/types';

// Точка открытия: key — предвыбранный провайдер (из карточки или строки полосы);
// без key — общий вход из заголовка полосы
export interface BillingOpen { key?: string; }

const MODEL_OPTIONS: { value: BillingModelCode; label: string }[] = [
  { value: 'subscription', label: 'Подписка' },
  { value: 'usage', label: 'По расходу' },
];

const MODEL_HINT: Record<BillingModelCode, string> = {
  subscription: 'Подписка: дата следующей оплаты и лимит за период.',
  usage: 'По расходу: баланс или лимит с датой начала.',
};

// 403 — не админ или доступ снят: диалог закрывается снаружи
function isForbidden(e: unknown): boolean {
  return (e as { status?: number } | null)?.status === 403;
}

// Машинный код 400/409 — человеческий текст (инвариант UI-фичи расхода: код наружу не
// выпускаем); неизвестный — общий текст с причиной, без выдуманного диагноза
function errorText(e: Error & { status?: number; body?: { error?: string } }): string {
  const code = e.body?.error;
  if (e.status === 409 && code === 'billing_conflict') return BILLING_CONFLICT_TEXT;
  if (code === 'billing_not_applicable') return 'Этому провайдеру модель оплаты не выбирается.';
  if (code === 'billing_unknown_key') return 'Провайдер не найден.';
  return code ?? e.message ?? 'Не удалось сохранить модель';
}

export function ProviderBillingDialog({ open, slice, loading, failed, plans, onRetry, onReload, onClose, onApplied, onForbidden }: {
  open: BillingOpen;
  // Срез /usage/provider-billing из состояния QuotasTab (тот же, что кормит карточки);
  // до ответа — null: скелетон «Загружаем настройки», при отказе — Notice + «Повторить»
  slice: ProviderBillingSliceDto | null;
  loading: boolean;
  failed: boolean;
  // Планы провайдеров — чтобы назвать поля старого плана, которые станут неактивными
  plans: PlanForecastDto[];
  onRetry: () => void;
  // 409: «Перечитать настройки» — QuotasTab грузит свежий срез, он придёт через props
  onReload: () => void;
  onClose: () => void;
  // Успешный PUT — свежий срез целиком: QuotasTab применит его по своему счётчику и
  // поднимет сигнал полосам (plansEvents)
  onApplied: (slice: ProviderBillingSliceDto) => void;
  onForbidden: () => void;
}) {
  const rows = slice?.providers ?? [];
  const [step, setStep] = useState<'edit' | 'suggest'>('edit');
  const [key, setKey] = useState(open.key ?? '');
  const [choice, setChoice] = useState('');
  const [saving, setSaving] = useState('' as '' | 'save' | 'apply');
  const [formError, setFormError] = useState('');
  const [conflict, setConflict] = useState(false);
  // Результаты группового применения и подтверждённые строки — для «Повторить»
  const [rowStatus, setRowStatus] = useState<Record<string, 'saved' | 'failed'>>({});
  const [confirmedRows, setConfirmedRows] = useState<{ key: string; model: BillingModelCode }[]>([]);

  const row = rows.find(r => r.key === key);
  const oldPlan = row ? plans.find(p => p.kind === 'provider' && p.key === row.key) : undefined;
  // Версия для PUT — всегда из актуальной строки props: после «Перечитать настройки»
  // приходит свежий срез, и новая попытка подтверждается уже с его версией

  const providerOptions = rows.map(r => ({
    value: r.key,
    label: r.connected ? r.displayName : `${r.displayName} · Не подключён`,
  }));

  const savedModel = row?.model ?? null;
  const chosen = (choice || null) as BillingModelCode | null;
  // «Основное действие недоступно без нового выбора»: смена = выбор, отличный от
  // сохранённой модели (или любой выбор, когда записи нет)
  const isChange = !!chosen && chosen !== savedModel;
  const notice = chosen && isChange ? changeNoticeText(savedModel, chosen, oldPlan) : null;
  const confirmLabel = notice
    ? (savedModel ? 'Подтвердить смену' : 'Подтвердить модель')
    : 'Сохранить модель';

  const saveModel = async (model: BillingModelCode, updatedAt: string | null) => {
    if (!row) return;
    setSaving('save');
    setFormError('');
    setConflict(false);
    try {
      const fresh = await spendApi.providerBilling.set(row.key, { model, updatedAt });
      onApplied(fresh);
      onClose();
    } catch (e) {
      const err = e as Error & { status?: number; body?: { error?: string } };
      if (isForbidden(e)) { onForbidden(); onClose(); return; }
      if (err.status === 409) { setConflict(true); return; }
      setFormError(errorText(err));
    } finally {
      setSaving('');
    }
  };

  // Групповое применение: отдельный PUT на каждую подтверждённую строку; частичный
  // отказ — виден по строкам, «Повторить» перечитывает и шлёт только применимые
  const applySuggestions = async (items: { key: string; model: BillingModelCode }[]) => {
    setSaving('apply');
    setFormError('');
    setConfirmedRows(items);
    const status: Record<string, 'saved' | 'failed'> = {};
    let fresh: ProviderBillingSliceDto | null = null;
    for (const it of items) {
      const updatedAt = rows.find(r => r.key === it.key)?.updatedAt ?? null;
      try {
        fresh = await spendApi.providerBilling.set(it.key, { model: it.model, updatedAt });
        status[it.key] = 'saved';
      } catch (e) {
        if (isForbidden(e)) { setSaving(''); onForbidden(); onClose(); return; }
        status[it.key] = 'failed';
        if (e && (e as { status?: number }).status === 409) setConflict(true);
      }
      setRowStatus({ ...status });
    }
    if (fresh) onApplied(fresh);
    setSaving('');
  };

  // «Повторить» сначала перечитывает срез (onReload → новый приходит через props),
  // и только по его приходе шлёт несохранённые строки, которые ещё можно применить.
  // Пока свежий срез не пришёл, повтор не отправляется вслепую
  const pendingRetryRef = useRef<{ key: string; model: BillingModelCode }[] | null>(null);
  const lastSliceRef = useRef(slice);
  const retryFailed = () => {
    pendingRetryRef.current = confirmedRows.filter(c => rowStatus[c.key] === 'failed');
    onReload();
  };
  useEffect(() => {
    if (slice && slice !== lastSliceRef.current && pendingRetryRef.current) {
      const retry = applicableRetryRows(pendingRetryRef.current, slice.providers);
      pendingRetryRef.current = null;
      if (retry.length) void applySuggestions(retry);
    }
    lastSliceRef.current = slice;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slice]);

  // Предложения: только ненастроенные известные ключи (стор резолвера таков по
  // построению); «уже настроенные» в запись не входят. Список шага фиксируется в
  // момент его открытия: частичный отказ не выбрасывает подтверждённые строки из
  // списка — метки «Сохранено» / «Не удалось сохранить» остаются на своих строках
  const [proposalRows, setProposalRows] = useState<ProviderBillingRowDto[] | null>(null);
  const suggestions = proposalRows ?? rows.filter(r => !r.model && r.suggestion);
  const openSuggest = () => { setProposalRows(rows.filter(r => !r.model && r.suggestion)); setStep('suggest'); };
  // «Уже настроено» — чужие записи вне этого подтверждения; свои сохранённые строки
  // уже помечены «Сохранено» в списке, двойная метка одной строке не нужна
  const alreadyConfigured = rows.filter(r => !!r.model && !confirmedRows.some(c => c.key === r.key));

  const body = (
    <>
      {loading && <div aria-label="Загружаем настройки"><SkeletonRow /><SkeletonRow /></div>}
      {!loading && failed && !slice && (
        <Notice tone="danger" icon={AlertTriangle} title="Не удалось загрузить настройки"
          action={<Button size="sm" onClick={onRetry}>Повторить</Button>}>
          Запрос настроек не удался — остальные данные вкладки показаны как есть.
        </Notice>
      )}
      {!loading && !failed && slice && rows.length === 0 && (
        <div style={{ fontSize: FS.base, color: C.textSecondary }}>Нет провайдеров для настройки.</div>
      )}

      {conflict && (
        <Notice tone="warning" icon={AlertTriangle} title={BILLING_CONFLICT_TEXT}
          action={<Button size="sm" onClick={onReload}>Перечитать настройки</Button>}>
          Для новой попытки нужен явный выбор с актуальной версией — устаревший запрос не повторяется.
        </Notice>
      )}
      {formError && <div style={{ fontSize: FS.sm, color: C.dangerText }} role="alert">{formError}</div>}

      {step === 'edit' && !loading && !failed && (
        <>
          <Field label="Провайдер" error={undefined}>
            <Select
              title="Провайдер"
              value={key}
              onChange={v => { setKey(v as string); setChoice(''); setFormError(''); }}
              options={providerOptions}
              placeholder="Выберите провайдера"
            />
          </Field>
          {row && !row.connected && (
            <div style={{ fontSize: FS.sm, color: C.textSecondary, marginBottom: SP.sm }}>
              Не подключён. Модель можно выбрать заранее. План и баланс доступны после подключения.
            </div>
          )}

          {/* До выбора провайдера поле модели скрыто (макет, п.2) */}
          {row && (
            <Field label="Модель оплаты" hint={chosen ? MODEL_HINT[chosen] : undefined}>
              <Select
                title="Модель оплаты"
                value={choice || savedModel || ''}
                onChange={v => { setChoice(v as string); setFormError(''); }}
                options={MODEL_OPTIONS}
                placeholder="Выберите модель"
              />
            </Field>
          )}

          {notice && (
            <Notice tone="info" icon={Info} title="Что изменится">{notice}</Notice>
          )}
          {/* Перед первым подтверждением — предупреждение об откате (макет §«Предложение
              для этого инстанса», применяется и к одиночному подтверждению) */}
          {isChange && <Notice tone="warning" icon={AlertTriangle}>{ROLLBACK_WARNING}</Notice>}
        </>
      )}

      {step === 'suggest' && !loading && !failed && (
        <>
          {suggestions.length === 0 && (
            <div style={{ fontSize: FS.base, color: C.textSecondary }}>Нет моделей к применению.</div>
          )}
          {suggestions.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
              {suggestions.map(r => {
                const st = rowStatus[r.key];
                const old = plans.find(p => p.kind === 'provider' && p.key === r.key);
                // from — фактическая запись строки (у предложений она всегда null:
                // «первая настройка к старому плану»), а не выдуманное 'usage':
                // с выдуманным from то же to глушит предупреждение вовсе (макет, :257)
                const warn = changeNoticeText(r.model, r.suggestion as BillingModelCode, old);
                return (
                  <div key={r.key} style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', gap: SP.md, alignItems: 'baseline', minWidth: 0 }}>
                      <span style={{ flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textHeading, overflowWrap: 'anywhere' }}>
                        {r.displayName}
                        {!r.connected && <span style={{ marginLeft: SP.sm, fontSize: FS.sm, fontWeight: 400, color: C.textSecondary }}>Не подключён</span>}
                      </span>
                      <span style={{ flexShrink: 0, fontSize: FS.base, color: C.textPrimary }}>{billingModeText(r.suggestion) ?? r.suggestion}</span>
                      {st === 'saved' && <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.successText }}>Сохранено</span>}
                      {st === 'failed' && <span style={{ flexShrink: 0, fontSize: FS.sm, color: C.dangerText }}>Не удалось сохранить</span>}
                    </div>
                    {/* Для подходящих старых планов — то же предупреждение о последствиях
                        прямо под строкой превью */}
                    {warn && <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>{warn}</div>}
                  </div>
                );
              })}
            </div>
          )}
          {alreadyConfigured.length > 0 && (
            <div style={{ marginTop: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>
              Уже настроено: {alreadyConfigured.map(r => r.displayName).join(', ')} — эти модели не изменятся.
            </div>
          )}
          {suggestions.length > 0 && (
            <Notice tone="info" icon={Info}>Это предложение для вашего сервера. Уже настроенные модели не изменятся.</Notice>
          )}
          {suggestions.length > 0 && !Object.keys(rowStatus).length && (
            <Notice tone="warning" icon={AlertTriangle}>{ROLLBACK_WARNING}</Notice>
          )}
        </>
      )}
    </>
  );

  const footer = step === 'edit' ? (
    <ModalActions
      confirmLabel={confirmLabel}
      onConfirm={() => chosen && void saveModel(chosen, savedModel ? row?.updatedAt ?? null : null)}
      confirmDisabled={!row || !isChange || saving !== '' || loading || failed}
      loading={saving === 'save'}
      onCancel={onClose}
    />
  ) : (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, width: '100%' }}>
      {Object.values(rowStatus).includes('failed') && (
        <Button variant="ghost" size="md" onClick={retryFailed} disabled={saving !== ''}>Повторить</Button>
      )}
      <ModalActions
        confirmLabel="Применить модели"
        onConfirm={() => void applySuggestions(suggestions.map(r => ({ key: r.key, model: r.suggestion as BillingModelCode })))}
        confirmDisabled={suggestions.length === 0 || saving !== '' || loading || failed}
        loading={saving === 'apply'}
        cancelLabel="Назад"
        onCancel={() => { setStep('edit'); setProposalRows(null); setRowStatus({}); setConfirmedRows([]); setConflict(false); }}
      />
    </div>
  );

  const title = step === 'edit' ? 'Модель оплаты провайдера' : 'Подтвердите модели оплаты';
  // «Предложенные модели» — из общего входа, шаг того же Modal; header — штатный слот
  // шапки тела вне прокрутки. Открытие этого шага ничего не записывает
  const header = step === 'edit' && rows.some(r => !r.model && r.suggestion) ? (
    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
      <Button size="md" variant="ghost" onClick={openSuggest}>Предложенные модели</Button>
    </div>
  ) : undefined;

  return (
    <Modal
      width={MODAL_W.form}
      title={title}
      onClose={onClose}
      footer={footer}
      header={header}
    >
      {body}
    </Modal>
  );
}
