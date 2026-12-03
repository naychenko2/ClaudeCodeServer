// Полоса-напоминание об оплате под шапкой (макет spend-payment-reminder.md, вариант А):
// одна строка «лампа + текст + действия» под общей шапкой хаба (HubHeader) и под
// мобильной шапкой воркспейса. Ничего не перекрывает (в потоке), не блокирует нажатия,
// сама модалку не открывает; убирать её может только подтверждение оплаты.
//
// К4 — каркас и базовый рендер ОДИНОЧНОЙ оплаты: данные/состояния — usePaymentReminder,
// тексты/тон — paymentReminder.ts. Подтверждение (ConfirmDialog + close-period),
// сводка нескольких оплат, кэш-подпись и пульсация ореола — в К5. Нет данных /
// ошибка без кэша / нечего показывать — null: без повода полоса молчит.
// Гейт роли — снаружи (монтируется только админу): не-админу даже запрос не уходит.

import { BellRing, ListChecks, TriangleAlert } from 'lucide-react';
import { C, FONT, FS, R, SP, TB } from '../../lib/design';
import { useWindowWidth } from '../../lib/breakpoints';
import { requestOpenModelsSpend } from '../../lib/modelProvidersNav';
import { Button, IconButton } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { reminderTone, singleReminderView, type ReminderTone } from './paymentReminder';
import { usePaymentReminder } from './usePaymentReminder';

// Лампа: круг 28 с иконкой по тону (макет §3). Декоративна — aria-hidden: смысл
// несут текст и иконка, цвет не единственный носитель. Ореол пульсации — в К5.
function Lamp({ tone }: { tone: ReminderTone }) {
  const danger = tone === 'danger';
  return (
    <span aria-hidden style={{
      flexShrink: 0, width: 28, height: 28, borderRadius: R.full, display: 'inline-flex',
      alignItems: 'center', justifyContent: 'center',
      background: danger ? C.dangerBg : C.warningBg, color: danger ? C.dangerText : C.warningText,
    }}>
      {danger
        ? <TriangleAlert size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        : <BellRing size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
    </span>
  );
}

export function PaymentReminderBar() {
  const { data } = usePaymentReminder();
  const width = useWindowWidth();
  if (!data || data.due.length === 0) return null;
  // К4 — одиночная оплата: при нескольких — сводка и подтверждение в разделе (К5)
  if (data.due.length > 1) return null;

  const due = data.due[0];
  const tone = reminderTone(due.daysUntil);
  const view = singleReminderView(due);
  const danger = tone === 'danger';
  // ≤600 — раскладка колонкой (макет §3/§7): лампа+текст, ниже действия; ≥601 — одна строка
  const narrow = width <= 600;

  return (
    <div
      data-testid="payment-reminder"
      role="status"
      aria-live="polite"
      aria-label={view.ariaLabel}
      style={{
        flexShrink: 0, boxSizing: 'border-box',
        display: 'flex', flexDirection: narrow ? 'column' : 'row', alignItems: narrow ? 'stretch' : 'center',
        gap: narrow ? SP.sm : SP.md,
        minHeight: narrow ? 96 : 56,
        padding: narrow ? `${SP.sm}px ${TB.padXMobile}px` : `${SP.sm}px ${SP.lg}px`,
        background: danger ? C.dangerBg : C.warningBg,
        borderBottom: `1px solid ${danger ? C.dangerBorder : C.warning}`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, minWidth: 0 }}>
        <Lamp tone={tone} />
        <div style={{ minWidth: 0 }}>
          <div
            title={`${view.title} · ${view.description}`}
            style={{
              fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}
          >
            {view.title}
          </div>
          {/* На ≤600 описание переносится, не обрезается (макет §3) */}
          <div style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary, whiteSpace: narrow ? 'normal' : 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {view.description}
          </div>
        </div>
      </div>

      <div style={{ flexShrink: 0, display: 'flex', gap: SP.sm, justifyContent: narrow ? 'stretch' : 'flex-end', alignItems: 'center' }}>
        <Button
          variant="primary"
          size="md"
          fullWidth={narrow}
          ariaLabel={`Оплачено — новый период: ${due.displayName}`}
          // Подтверждение (ConfirmDialog + close-period) — в К5
          onClick={() => { /* К5 */ }}
        >
          {narrow ? 'Оплачено' : 'Оплачено — новый период'}
        </Button>
        {narrow ? (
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
  );
}
