// Строка полосы «Планы провайдеров» (вариант Г): имя, «оплата 15 дек. · через 12 дн.»
// и сумма слева; прогноз — по таблице «Г · Как показать прогноз»: даты исчерпания и
// оплаты, ожидаемый остаток к оплате, средняя утилизация — или текстовый вердикт с
// иконкой по тону. Сводку и вердикт собирает plans.ts (чистые функции); здесь — только
// размещение. 1280 — minmax(0,2fr) minmax(0,3fr) auto; уже MOBILE_MAX — вердикт под
// верхним рядом, действие справа (row-wrap, без отдельной раскладки).
import { CircleCheck, CircleX, Info, TriangleAlert } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { formatAmount, formatPaymentDate, forecastSummary, planVerdict } from './plans';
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

// Прогноз строки: dates — две колонки одинаковой ширины с маркерами и выводом под ними;
// remaining — сумма крупно и доля второй строкой; quota — средняя утилизация крупно и
// окно наблюдения рядом; none — текстовый вердикт с иконкой. Пустой шкалы и нуля нет
function ForecastBlock({ row, today }: { row: PlanForecastDto; today: Date }) {
  const s = forecastSummary(row, today);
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
        </div>
      );
    case 'remaining':
      return (
        <div>
          {/* Величина к дате, а не дата исчерпания: временной шкалы нет */}
          <span style={{ fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>{s.amountText}</span>
          <span style={{ marginLeft: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>останется к оплате</span>
          {s.shareText && <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>{s.shareText}</div>}
        </div>
      );
    case 'quota':
      return (
        <div>
          {/* Средняя утилизация оплаченного периода — отдельный показатель, не прогноз окна */}
          <span style={{ fontFamily: FONT.mono, fontSize: FS.lg, color: C.textHeading }}>{s.pctText}</span>
          {s.avgText && <span style={{ marginLeft: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>{s.avgText}</span>}
        </div>
      );
    default: {
      const v = planVerdict(row, today);
      return <VerdictLine tone={v.tone} text={v.text} basis={v.basis} />;
    }
  }
}

export function ProviderPlanRow({ row, today, narrow, onEdit }: {
  row: PlanForecastDto;
  today: Date;
  // true — полоса уже MOBILE_MAX: вердикт под верхним рядом (flex-wrap), действие справа
  narrow: boolean;
  onEdit: () => void;
}) {
  const payment = row.nextPaymentDate ? formatPaymentDate(row.nextPaymentDate, today) : 'дата оплаты не задана';
  const amount = formatAmount(row.amount, { unit: row.unit, currency: row.currency, period: row.period });
  const meta = (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading, overflowWrap: 'anywhere' }}>{row.displayName}</div>
      <div style={{ marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>
        {payment} · <span style={{ fontFamily: FONT.mono, fontWeight: 600, color: C.textHeading }}>{amount}</span>
      </div>
    </div>
  );
  const action = <Button size="md" variant="ghost" onClick={onEdit}>Изменить</Button>;
  return (
    <div style={{
      background: C.bgCard, border: `1px solid ${C.border}`, borderRadius: R.xl,
      padding: `${SP.md}px ${SP.lg}px`,
      display: 'grid', gap: SP.sm, alignItems: 'center',
      // 1280/планшет — метаданные 2fr, прогноз 3fr, действие auto (row minmax(0,·):
      // длинный вердикт сжимается, а не выносит колонку). Уже MOBILE_MAX — одна колонка
      // метаданных с действием справа, вердикт под верхним рядом на всю ширину
      gridTemplateColumns: narrow ? 'minmax(0,1fr) auto' : 'minmax(0,2fr) minmax(0,3fr) auto',
    }}>
      {meta}
      {!narrow && <div style={{ minWidth: 0 }}><ForecastBlock row={row} today={today} /></div>}
      {action}
      {narrow && <div style={{ gridColumn: '1 / -1', minWidth: 0 }}><ForecastBlock row={row} today={today} /></div>}
    </div>
  );
}
