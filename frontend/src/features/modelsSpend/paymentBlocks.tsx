// Чистые блоки оплаты (Ф1): перенесены из прежней строки полосы, чтобы ими пользовались
// и секция оплаты в карточке (ProviderPaymentSection), и пока живая полоса «Планы
// провайдеров» (её снимет Ф2). Ни сети, ни собственного состояния: только разметка по
// срезу плана; тексты, тона и режимы собирает plans.ts.
import { CircleCheck, CircleX, Info, TriangleAlert } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import {
  billingModeText, formatAmount, formatPaymentDate, forecastSummary, isUsageModel,
  periodForAmount, planReasonText, rateBasisLabel, remainingSourceLabel, rowVerdictView,
  usageRemainingText,
} from './plans';
import type { PlanTone } from './plans';
import type { PlanForecastDto } from '../spend/types';

// Тон вердикта → иконка и её цвет (таблица «Тон вердикта» макета). Иконки декоративны:
// смысл несёт текст
const VERDICT_ICON = {
  success: { icon: CircleCheck, color: C.successText },
  danger: { icon: CircleX, color: C.dangerText },
  warning: { icon: TriangleAlert, color: C.warningText },
  neutral: { icon: Info, color: C.textSecondary },
} as const;

// Плашка вердикта (макет «Вердикт»): иконка и две строки — заголовок и основание,
// которое всегда начинается с «Основание: …». Тон задаёт фон, рамку и иконку:
// danger — risk, warning — warn, success — check, neutral — info.
const VERDICT_STYLE: Record<PlanTone, { background: string; border: string }> = {
  success: { background: C.bgCard, border: C.border },
  danger: { background: C.dangerBg, border: C.dangerBorder },
  warning: { background: C.warningBg, border: C.warning },
  neutral: { background: C.bgCard, border: C.border },
};

export function VerdictLine({ tone, text, basis }: { tone: PlanTone; text: string; basis?: string }) {
  const { icon: Icon, color } = VERDICT_ICON[tone];
  const style = VERDICT_STYLE[tone];
  return (
    <div style={{
      display: 'flex', gap: SP.sm, alignItems: 'flex-start',
      padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg,
      background: style.background, border: `1px solid ${style.border}`,
    }}>
      <Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color, flexShrink: 0, marginTop: SP.xxs }} aria-hidden />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600, color: C.textHeading }}>{text}</div>
        {basis && <div style={{ fontSize: FS.sm, color: C.textSecondary }}>Основание: {basis}</div>}
      </div>
    </div>
  );
}

// Основания под вердиктом/сводкой: источник остатка (с возрастом ручного) и темп — по
// данным сервера; чего нет — того нет, ничего не додумывается
export function BasisLine({ row, today }: { row: PlanForecastDto; today: Date }) {
  const src = remainingSourceLabel(row, today);
  const rate = rateBasisLabel(row);
  if (!src && !rate) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm, marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary, minWidth: 0 }}>
      {src && (
        <span>
          {src.text}
          {src.ageText && <span style={{ marginLeft: SP.sm }}>{src.ageText}</span>}
        </span>
      )}
      {rate && <span>{rate}</span>}
    </div>
  );
}

// Сноска под оценкой: «Прогноз — оценка, не гарантия.» — только там, где сервер дал
// оценку (даты/сумма/вердикт оценочных состояний); для состояний без прогноза — нет
export function NoteLine({ text }: { text: string }) {
  return <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>{text}</div>;
}

// Прогноз строки: dates — две колонки одинаковой ширины с маркерами и выводом под ними;
// remaining — сумма крупно и доля второй строкой; quota — средняя утилизация крупно и
// окно наблюдения рядом; none — текстовый вердикт с иконкой. Пустой шкалы и нуля нет;
// «впритык» и «хватит до оплаты» не получают вымышленную дату исчерпания
export function ForecastBlock({ row, today }: { row: PlanForecastDto; today: Date }) {
  const s = forecastSummary(row, today);
  // Вердикт или, если сервер требует явного шага админа, — причина состояния без прогноза
  const v = rowVerdictView(row, today);
  switch (s.kind) {
    case 'dates':
      return (
        <div>
          {/* Пустой кружок — оценка исчерпания, сплошной — дата оплаты; пунктир связывает
              отметки и НЕ кодирует число дней: это не календарная ось */}
          <div style={{ display: 'flex', gap: SP.sm, alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: SP.sm }}>
              <span style={{ width: 8, height: 8, borderRadius: R.full, border: `1.5px solid ${C.dangerText}`, flexShrink: 0 }} aria-hidden />
              <span style={{ minWidth: 0 }}>
                <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Лимит закончится</span>
                <span style={{ marginLeft: SP.sm, fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>≈ {s.exhaustionDate}</span>
              </span>
            </div>
            <span style={{ flexShrink: 0, borderTop: `1.5px dashed ${C.textSecondary}`, width: 28 }} aria-hidden />
            <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: SP.sm }}>
              <span style={{ width: 8, height: 8, borderRadius: R.full, background: C.textPrimary, flexShrink: 0 }} aria-hidden />
              <span style={{ minWidth: 0 }}>
                <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Оплата</span>
                <span style={{ marginLeft: SP.sm, fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>{s.paymentDate}</span>
              </span>
            </div>
          </div>
          {s.gapText && <div style={{ marginTop: SP.xs, fontSize: FS.base, color: C.textPrimary }}>{s.gapText}</div>}
          <BasisLine row={row} today={today} />
          {v.note && <NoteLine text={v.note} />}
        </div>
      );
    case 'remaining':
      return (
        <div>
          {/* Величина к дате, а не дата исчерпания: временной шкалы нет */}
          <span style={{ fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>{s.amountText}</span>
          <span style={{ marginLeft: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>останется к оплате</span>
          {s.shareText && <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>{s.shareText}</div>}
          <BasisLine row={row} today={today} />
          {v.note && <NoteLine text={v.note} />}
        </div>
      );
    case 'quota':
      return (
        <div>
          {/* Средняя утилизация оплаченного периода — отдельный показатель, не прогноз
              окна; шкалы «до платежа» для квоты не рисовать */}
          <span style={{ fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>{s.pctText}</span>
          {s.avgText && <span style={{ marginLeft: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>{s.avgText}</span>}
          <BasisLine row={row} today={today} />
          {v.note && <NoteLine text={v.note} />}
        </div>
      );
    default:
      return (
        <div>
          <VerdictLine tone={v.tone} text={v.text} basis={v.basis} />
          <BasisLine row={row} today={today} />
          {v.note && <NoteLine text={v.note} />}
        </div>
      );
  }
}

// Мета-ряд строки по модели оплаты (макет «Г · Волна 2», порядок строки: имя → режим →
// дата/сумма или остаток/источник → вердикт → действие). В сводке расхода нет слова
// «оплата», пустой платёжной колонки и срока платежа — даже если у сохранённого плана
// осталась дата; режим и дата/сумма или остаток/источник — FS.sm/C.textSecondary,
// сумма и остаток — FONT.mono/C.textHeading
export function MetaBlock({ row, today }: { row: PlanForecastDto; today: Date }) {
  const mode = billingModeText(row.model);
  const usage = isUsageModel(row);
  const meta = (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading, overflowWrap: 'anywhere' }}>{row.displayName}</div>
      {mode && (
        <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>{mode}</div>
      )}
      {!mode && row.reason && (
        // «Прежний план, модель не задана» / выбывший ключ / чужая матрице единица —
        // причина от сервера, режим не выдумывается
        <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>{planReasonText(row.reason)}</div>
      )}
    </div>
  );
  if (usage) {
    const rem = usageRemainingText(row, today);
    return (
      <div style={{ minWidth: 0 }}>
        {meta}
        {rem && (
          <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>
            Остаток <span style={{ fontFamily: FONT.mono, fontWeight: 600, color: C.textHeading }}>{rem}</span>
          </div>
        )}
      </div>
    );
  }
  const payment = row.nextPaymentDate ? formatPaymentDate(row.nextPaymentDate, today) : 'дата оплаты не задана';
  // Сумма оплаты — всегда деньги (ProviderPlan.Amount = «сколько платим за период»): unit
  // плана не передаём, иначе tokens/quota подменяли валюту («5000 токенов / мес.»).
  // Единицы плана остаются только у остатка и лимита — в вердиктах plans.ts. Валюта —
  // из плана (дефолт $), макет spend-plans.md:105: «100 $ / мес.», «Сумма не задана»
  const amount = formatAmount(row.amount, { currency: row.currency, period: periodForAmount(row) });
  return (
    <div style={{ minWidth: 0 }}>
      {meta}
      <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>
        {payment} · <span style={{ fontFamily: FONT.mono, fontWeight: 600, color: C.textHeading }}>{amount}</span>
      </div>
    </div>
  );
}
