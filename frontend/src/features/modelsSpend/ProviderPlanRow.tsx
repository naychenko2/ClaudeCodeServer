// Строка полосы «Планы провайдеров» (вариант Г): имя, «оплата 15 дек. · через 12 дн.»
// и сумма слева; прогноз — по таблице «Г · Как показать прогноз»: даты исчерпания и
// оплаты, ожидаемый остаток к оплате, средняя утилизация — или текстовый вердикт с
// иконкой по тону. Источник остатка, возраст ручного и основание темпа — рядом с
// вердиктом, не вместо него; сноска «Прогноз — оценка, не гарантия.» — под оценкой.
// Сводку, вердикт, тона и основания собирает plans.ts (чистые функции); здесь — только
// размещение.
//
// Раскладка — по ФАКТИЧЕСКОЙ ширине содержимого полосы (shouldStackProviderRow), не по
// паспортному устройству:
// • содержимее MOBILE_MAX (360): одна колонка — имя/дата/сумма → прогноз с основанием →
//   кнопка на всю ширину;
// • MOBILE_MAX..720 (планшет 1120×608 и десктоп 1280: в модалке MODAL_W.wide содержимое
//   664 CSS — трёх читаемых колонок не даёт ни одна ширина окна): метаданные и действие —
//   верхний ряд (действие справа), прогноз с основанием — под ним на всю ширину.
import { CircleCheck, CircleX, Info, TriangleAlert } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import {
  billingModeText, formatAmount, formatPaymentDate, forecastSummary, isUsageModel,
  periodForAmount, planReasonText, rateBasisLabel, remainingSourceLabel, rowVerdictView,
  shouldStackProviderRow, usageRemainingText,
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

export function VerdictLine({ tone, text, basis }: { tone: PlanTone; text: string; basis?: string }) {
  const { icon: Icon, color } = VERDICT_ICON[tone];
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: SP.sm, minWidth: 0 }}>
      <Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color, flexShrink: 0, alignSelf: 'center' }} aria-hidden />
      <span style={{ minWidth: 0 }}>
        <span style={{ fontSize: FS.base, color: C.textPrimary }}>{text}</span>
        {basis && <span style={{ marginLeft: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>{basis}</span>}
      </span>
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
function ForecastBlock({ row, today }: { row: PlanForecastDto; today: Date }) {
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
function MetaBlock({ row, today }: { row: PlanForecastDto; today: Date }) {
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

export function ProviderPlanRow({ row, today, contentWidth, onEdit }: {
  row: PlanForecastDto;
  today: Date;
  // Фактическая ширина содержимого полосы (решает QuotasTab); раскладку выбирает
  // shouldStackProviderRow по ней, а не по ширине окна
  contentWidth: number;
  onEdit: () => void;
}) {
  const stacked = shouldStackProviderRow(contentWidth);
  const meta = <MetaBlock row={row} today={today} />;
  // Выбывший из каталога ключ: строка только для чтения — создания/изменения плана нет
  // (макет «Провайдер без ключа или удалён из каталога»)
  const readOnly = row.reason === 'billing_key_gone';
  const action = readOnly ? null : <Button size="md" variant="ghost" fullWidth={stacked} onClick={onEdit}>Изменить</Button>;
  const oneColumn = stacked || !action;
  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: R.xl,
      padding: stacked ? SP.md : `${SP.md}px ${SP.lg}px`,
      display: 'grid', gap: SP.sm, alignItems: 'start',
      // minmax(0,·): длинный вердикт и длинное имя сжимаются и переносятся, а не выносят
      // колонку за пределы модалки
      gridTemplateColumns: oneColumn ? 'minmax(0,1fr)' : 'minmax(0,1fr) auto',
    }}>
      {meta}
      {oneColumn ? (
        <>
          {/* Одна колонка (360): имя/дата/сумма → прогноз с основанием → кнопка на всю
              ширину — порядок спецификации «360», не «метаданные → действие → прогноз» */}
          <div style={{ minWidth: 0 }}><ForecastBlock row={row} today={today} /></div>
          {action}
        </>
      ) : (
        <>
          {action}
          {/* Прогноз с основаниями — под верхним рядом на всю ширину: при 664 CSS содержимого
              модалки прогноз в своей колонке не читается ни при какой ширине окна */}
          <div style={{ gridColumn: '1 / -1', minWidth: 0 }}><ForecastBlock row={row} today={today} /></div>
        </>
      )}
    </div>
  );
}
