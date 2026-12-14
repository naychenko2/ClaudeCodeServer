// Полоса-напоминание об оплате под шапкой (макет spend-payment-reminder.md, вариант А):
// одна строка «лампа + текст + действия» под общей шапкой хаба (HubHeader) и под
// мобильной шапкой воркспейса. Ничего не перекрывает (в потоке), не блокирует нажатия,
// сама модалку не открывает; убирать её может только подтверждение оплаты.
//
// Состояния (К5): одиночная оплата — тексты К4 и подтверждение через ConfirmDialog +
// close-period; несколько — одна сводка без кнопки подтверждения (макет §4); показ из
// кэша — вторая строка «данные на HH:MM». Нет данных / ошибка без кэша / нечего показывать
// — null: без повода полоса молчит. Тексты, тон и раскладка — paymentReminder.ts.
// Гейт роли — снаружи (монтируется только админу): не-админу даже запрос не уходит.

import { useRef, useState } from 'react';
import { BellRing, ListChecks, TriangleAlert } from 'lucide-react';
import { C, FONT, FS, R, SP, TB } from '../../lib/design';
import { useWindowWidth } from '../../lib/breakpoints';
import { requestOpenModelsSpend } from '../../lib/modelProvidersNav';
import { Button, ConfirmDialog, IconButton } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { showToast } from '../../lib/toast';
import { spendApi } from '../spend/api';
import type { PlanKind } from '../spend/types';
import { formatAmount } from './plans';
import {
  applyClosePeriod, barLayout, closePeriodErrorText, closePeriodToast, formatDateFull, multiReminderView,
  nextPeriodDate, reminderAccountName, reminderCaption, reminderTone, singleReminderView, worstTone, type ReminderTone,
} from './paymentReminder';
import { usePaymentReminder } from './usePaymentReminder';

// Лампа: круг 28 с иконкой по тону (макет §3). Декоративна — aria-hidden: смысл
// несут текст и иконка, цвет не единственный носитель. Пульсирует только ореол
// (§6, класс .cc-payment-halo в index.css) — текст и полоса статичны.
function Lamp({ tone }: { tone: ReminderTone }) {
  const danger = tone === 'danger';
  return (
    <span aria-hidden style={{
      position: 'relative', flexShrink: 0, width: 28, height: 28, display: 'inline-flex',
      alignItems: 'center', justifyContent: 'center',
    }}>
      <span className="cc-payment-halo" style={{
        position: 'absolute', inset: 0, borderRadius: R.full,
        border: `2px solid ${danger ? C.danger : C.warning}`,
      }} />
      <span style={{
        position: 'relative', width: 28, height: 28, borderRadius: R.full, display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center',
        background: danger ? C.dangerBg : C.warningBg, color: danger ? C.dangerText : C.warningText,
      }}>
        {danger
          ? <TriangleAlert size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          : <BellRing size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
      </span>
    </span>
  );
}

export function PaymentReminderBar() {
  const { data, refresh } = usePaymentReminder();
  const width = useWindowWidth();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  // Поколение подтверждений (тот же приём, что у опроса): опоздавший ответ раннего
  // close-period не двигает состояние — ни ошибку, ни тост, ни перезапрос
  const confirmGenRef = useRef(0);

  if (!data || data.due.length === 0) return null;
  const multi = data.due.length > 1;
  const due = data.due[0];
  // Тон по худшему: просрочка в любой строке красит всю сводку (макет §4)
  const tone = multi ? worstTone(data.due) : reminderTone(due.daysUntil);
  const view = multi ? multiReminderView(data.due) : singleReminderView(due);
  const layout = barLayout(width);
  const danger = tone === 'danger';
  // Подпись кэша — только при показе из кэша (§3): не заменяет основной текст
  const caption = reminderCaption(data.fromCache, data.asOf);

  const openConfirm = () => {
    // Повторный клик по «Оплачено» второго диалога не открывает
    if (confirmOpen) return;
    setConfirmError('');
    setConfirmOpen(true);
  };

  const runConfirm = async () => {
    const generation = ++confirmGenRef.current;
    setConfirmError('');
    try {
      // ReminderDue.kind — строка лёгкого ответа; тот же клиент, что у планов.
      // Обе версии — из ответа reminder: updatedAt плана и modelVersion настройки (W2-Ф1):
      // устаревшая полоса не записывает вслепую, сервер отвечает 409, текст — через маппер ниже
      const resp = await spendApi.plans.closePeriod(due.kind as PlanKind, due.key,
        { updatedAt: due.updatedAt, modelUpdatedAt: due.modelVersion });
      if (confirmGenRef.current !== generation) return;
      // Дата тоста — авторитетная из ответа close-period (макет §5); текст — общий с диалогом плана
      const t = closePeriodToast(applyClosePeriod(resp, due.kind, due.key));
      showToast(t.title, t.body, 'success');
      setConfirmOpen(false);
      refresh(); // внеочередной опрос: полоса уходит, если других поводов нет
    } catch (e) {
      if (confirmGenRef.current !== generation) return;
      // Машинный код (plan_not_found/…) в текст не идёт: человек читает маппер (§4)
      setConfirmError(closePeriodErrorText((e as { body?: { error?: string } }).body?.error));
    }
  };

  // Подпись диалога §5: «DeepSeek · 100 $ за период. Следующая оплата — 15 января 2027.»
  // Дата предварительная (клиентский сдвиг на период); после ошибки — текст ошибки
  const planned = nextPeriodDate(due.nextPaymentDate, due.period);
  // Подпись аккаунта — и в тексте подтверждения, и в aria-label: у двух аккаунтов
  // одного провайдера строки различаются подписью, а не именем провайдера
  const accountName = reminderAccountName(due);
  const dialogText = [`${accountName} · ${formatAmount(due.amount, { currency: due.currency })} за период.`];
  if (planned) dialogText.push(`Следующая оплата — ${formatDateFull(planned, true)}.`);

  return (
    <>
      <div
        data-testid="payment-reminder"
        role="status"
        aria-live="polite"
        aria-label={view.ariaLabel}
        style={{
          flexShrink: 0, boxSizing: 'border-box',
          display: 'flex', flexDirection: layout.twoLine ? 'column' : 'row',
          alignItems: layout.twoLine ? 'stretch' : 'center',
          gap: layout.twoLine ? SP.sm : SP.md,
          minHeight: layout.twoLine ? 96 : 56,
          padding: layout.twoLine ? `${SP.sm}px ${TB.padXMobile}px` : `${SP.sm}px ${SP.lg}px`,
          background: danger ? C.dangerBg : C.warningBg,
          borderBottom: `1px solid ${danger ? C.dangerBorder : C.warning}`,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, minWidth: 0 }}>
          <Lamp tone={tone} />
          <div style={{ minWidth: 0 }}>
            <div
              title={multi ? view.title : `${view.title} · ${view.description}`}
              style={{
                fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}
            >
              {view.title}
            </div>
            {/* На мобильной полосе (≤ MOBILE_MAX) описание переносится, не обрезается (макет §3) */}
            <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary, whiteSpace: layout.twoLine ? 'normal' : 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {view.description}
            </div>
            {caption && (
              <div style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textSecondary }}>{caption}</div>
            )}
          </div>
        </div>

        <div style={{ flexShrink: 0, display: 'flex', gap: SP.sm, justifyContent: layout.twoLine ? 'stretch' : 'flex-end', alignItems: 'center' }}>
          {/* Подтверждение — только для одиночной оплаты; при нескольких — в разделе (§4).
              Одна кнопка на всех ширинах: видится только различие fullWidth (≤ MOBILE_MAX —
              на всю строку). aria-label — безусловный: на планшетной полосе видимая подпись
              короткая («Оплачено»), полный смысл («новый период» + имя плана) несёт только он. */}
          {view.confirmable && (
            <Button
              variant="primary"
              size="md"
              fullWidth={layout.confirmFullWidth}
              ariaLabel={`Оплачено — новый период: ${accountName}`}
              onClick={openConfirm}
            >
              {layout.confirmLabel}
            </Button>
          )}
          {layout.ghostAsIcon ? (
            <IconButton size="lg" ariaLabel="Открыть планы провайдеров" title="Открыть планы" onClick={() => requestOpenModelsSpend('quotas')}>
              <ListChecks size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </IconButton>
          ) : (
            <Button variant="ghost" size="md" onClick={() => requestOpenModelsSpend('quotas')}>
              Открыть планы
            </Button>
          )}
        </div>
      </div>

      {confirmOpen && !multi && (
        <ConfirmDialog
          title="Отметить оплату?"
          subtitle={confirmError
            ? <span style={{ color: C.dangerText }}>{confirmError}</span>
            : dialogText.join(' ')}
          confirmLabel="Оплачено"
          onConfirm={runConfirm}
          onCancel={() => setConfirmOpen(false)}
        />
      )}
    </>
  );
}
