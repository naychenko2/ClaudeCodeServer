// Мобильный «Расход» (хаб Г, screens-hub.md «Расход»): лента KPI становится
// сеткой 2 × 2. Данные — тот же ответ обзора, что и у десктопа: totals,
// costUsd, доля кэша, ходы. Новых ручек нет.
import type { SpendOverviewResponse } from './types';
import { C, FONT, FS, R, SHADOW, SP } from 'aihome_shell/kit';
import { fmtTok } from './spendModel';

// Четыре плитки 2 × 2: токены, деньги, кэш, ходы. Плитка — карточка: подпись
// капсом FS.xxs сверху, значение моно FS.xl. Деньги без поля costUsd — «—»
// (бэк отдаёт не всегда), кэш — доля чтения+записи кэша в полном объёме.
export function SpendTilesMobile({ data }: { data: SpendOverviewResponse }) {
  const s = data.totals;
  const cacheBase = s.input + s.output + s.cacheRead + s.cacheCreation;
  // Доля кэша — метка объёма: чтение+запись кэша от полного объёма в обоих
  // режимах счёта токенов
  const cachePct = cacheBase > 0 ? Math.round(((s.cacheRead + s.cacheCreation) / cacheBase) * 100) : 0;
  const tiles: { label: string; value: string }[] = [
    { label: 'Токены', value: fmtTok(s.total) },
    { label: 'Деньги', value: data.costUsd != null ? `$${data.costUsd.toFixed(2)}` : '—' },
    { label: 'Кэш', value: `${cachePct} %` },
    { label: 'Ходов', value: String(data.turns) },
  ];
  return (
    <div
      data-testid="spend-tiles-grid"
      style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: SP.sm }}
    >
      {tiles.map(t => (
        <div
          key={t.label}
          data-testid="spend-tile"
          style={{
            background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
            boxShadow: SHADOW.card, padding: `${SP.md}px ${SP.lg}px`, minWidth: 0,
          }}
        >
          <div style={{
            fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em',
            textTransform: 'uppercase', fontFamily: FONT.sans,
          }}>{t.label}</div>
          <div style={{
            fontFamily: FONT.mono, fontSize: FS.xl, fontWeight: 600, color: C.textHeading,
            marginTop: SP.xs, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{t.value}</div>
        </div>
      ))}
    </div>
  );
}