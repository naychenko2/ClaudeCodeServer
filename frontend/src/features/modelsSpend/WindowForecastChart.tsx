// График ТЕКУЩЕГО недельного окна (макет «Г · Как показать прогноз»): ось от первого
// снимка окна до известного сброса, доля 0..100 %. Сплошная C.textPrimary — фактические
// снимки; пунктир C.textSecondary — оценка при текущем темпе. Дата оплаты в график не
// входит: она не обнуляет окно, а прогноз через сброс не продолжают.
//
// Чистые функции plans.ts решают режим и ось; здесь — только рисование по их ответу:
// ни вывода диагноза из чисел, ни пересчёта прогноза. Нет windowForecast — график не
// рисуется: прежняя история дневных пиков (renderHistory, SP.xxl + SP.lg).
import { useState } from 'react';
import type { ReactNode } from 'react';
import { C, FS, SP } from '../../lib/design';
import { windowAxis, windowForecastView } from './plans';
import type { PlanForecastDto } from '../spend/types';

// Высота графика окна — 2 × SP.xxl; история дневных пиков — SP.xxl + SP.lg (макет)
export const WINDOW_CHART_H = 2 * SP.xxl;
const HISTORY_H = SP.xxl + SP.lg;
const VB_W = 300; // viewBox: масштабирование width:100% даёт фактическую ширину карточки

// Полный момент ISO → ось графика. Ось строит windowAxis (дата оплаты в неё не входит);
// здесь — только перевод метки в долю ширины и в проценты высоты
function posOf(axis: { from: string; to: string }, iso: string): number | null {
  const t = Date.parse(iso);
  const a = Date.parse(axis.from);
  const b = Date.parse(axis.to);
  if (isNaN(t) || isNaN(a) || isNaN(b) || b <= a) return null;
  const frac = (t - a) / (b - a);
  if (frac < 0 || frac > 1) return null;
  return frac;
}

const fmtPoint = (iso: string): string => {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
};

export interface WindowChartProps {
  // Ось и режим берутся из плана (windowAxis/windowForecastView): дата оплаты в ось
  // не подставляется
  plan: PlanForecastDto;
  today: Date;
  // История дневных пиков (прежний мини-график): {t:unix ms, u:0..1}; пропуск — разрыв, не ноль
  trend?: { t: number; u: number }[];
}

export function WindowForecastChart({ plan, today, trend }: WindowChartProps) {
  // Порядок хуков одинаков в каждый рендер: состояние наведения — до развилка
  // «график или история» (иначе второй рендер меняет состав хуков)
  const [hover, setHover] = useState<number | null>(null);
  const forecast = plan.windowForecast;
  const view = windowForecastView(forecast, today);
  const axis = windowAxis(plan);

  // Нет оценки или нет снимков — графика окна нет: прежняя история дневных пиков
  if (view.mode === 'none' || !axis || !forecast || !forecast.points.length) {
    return <WindowPeakHistory trend={trend} />;
  }

  const x = (iso: string) => (posOf(axis, iso) ?? 0) * VB_W;
  const y = (pct: number) => WINDOW_CHART_H - (Math.max(0, Math.min(100, pct)) / 100) * WINDOW_CHART_H;

  const pts = forecast.points.map(p => ({ x: x(p.timestamp), y: y(p.pct), iso: p.timestamp, pct: p.pct }));
  const last = pts[pts.length - 1];

  // Пунктир оценки: от последнего снимка до пересечения 100 % (mark) или до сброса (enough).
  // pointsOnly — пунктира нет: даты исчерпания сервер не выдумывает
  let estEnd: { x: number; y: number } | null = null;
  if (view.mode === 'crossing' && forecast.crossingAt) {
    const cx = posOf(axis, forecast.crossingAt);
    if (cx != null) estEnd = { x: cx * VB_W, y: y(100) };
  } else if (view.mode === 'enough' && forecast.pctAtReset != null) {
    estEnd = { x: VB_W, y: y(forecast.pctAtReset) };
  }

  const est = estEnd && last ? `M ${last.x} ${last.y} L ${estEnd.x} ${estEnd.y}` : null;
  const crossing = view.mode === 'crossing' && estEnd ? estEnd : null;
  const active = hover != null ? pts[hover] : null;

  return (
    <div>
      {/* Дата сброса и вывод — видны без наведения (макет) */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: SP.sm, flexWrap: 'wrap', marginBottom: SP.xs }}>
        <span style={{ fontSize: FS.sm, color: C.textSecondary }}>{view.crossingDate ?? view.enoughText ?? ''}</span>
        <span style={{ marginLeft: 'auto', fontSize: FS.sm, color: C.textSecondary }}>Сброс {view.resetDate}</span>
      </div>

      <div style={{ position: 'relative', height: WINDOW_CHART_H, border: `1px solid ${C.border}`, borderRadius: 4 }}>
        <svg
          viewBox={`0 0 ${VB_W} ${WINDOW_CHART_H}`}
          preserveAspectRatio="none"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
          aria-hidden
        >
          {/* Верхняя граница шкалы = 100 % — предел окна */}
          <line x1={0} y1={0.5} x2={VB_W} y2={0.5} stroke={C.border} strokeWidth={1} vectorEffect="non-scaling-stroke" />
          {est && (
            <path d={est} fill="none" stroke={C.textSecondary} strokeWidth={1.5} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          )}
          <path d={pts.map((p, i) => `${i ? 'L' : 'M'} ${p.x} ${p.y}`).join(' ')} fill="none" stroke={C.textPrimary} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          {pts.map((p, i) => (
            <circle key={i} cx={p.x} cy={p.y} r={i === pts.length - 1 ? 3.5 : 2.5} fill={C.textPrimary} />
          ))}
          {crossing && est && (
            /* Пересечение 100 % строго до сброса: точка обведена и отрезок выделены danger */
            <>
              <path d={est} fill="none" stroke={C.dangerText} strokeWidth={1.5} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
              <circle cx={crossing.x} cy={crossing.y} r={5} fill="none" stroke={C.dangerText} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
            </>
          )}
          {/* Прозрачные зоны попадания у каждой фактической точки — озвучка доступна и без точного попадания в маркер */}
          {pts.map((p, i) => (
            <circle
              key={`hit:${i}`}
              cx={p.x}
              cy={p.y}
              r={9}
              fill="transparent"
              onPointerEnter={() => setHover(i)}
              onPointerLeave={() => setHover(null)}
            />
          ))}
        </svg>
        {/* Подсказка фактической точки: дата и значение (видны при наведении) */}
        {active && (
          <div style={{ position: 'absolute', left: `${(active.x / VB_W) * 100}%`, top: 0, transform: 'translate(-50%, -100%)', fontSize: FS.xs, color: C.textSecondary, whiteSpace: 'nowrap' }}>
            {fmtPoint(active.iso)} · {Math.round(active.pct)} %
          </div>
        )}
      </div>

      {/* Легенда — видна без наведения */}
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.md, flexWrap: 'wrap', marginTop: SP.xs, fontSize: FS.sm, color: C.textSecondary }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs }}>
          <svg width={16} height={6} aria-hidden><line x1={0} y1={3} x2={16} y2={3} stroke={C.textPrimary} strokeWidth={1.5} /></svg>
          снимки
        </span>
        {est && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs }}>
            <svg width={16} height={6} aria-hidden><line x1={0} y1={3} x2={16} y2={3} stroke={C.textSecondary} strokeWidth={1.5} strokeDasharray="4 4" /></svg>
            оценка
          </span>
        )}
      </div>

      {/* Каждая фактическая точка — доступна с озвучкой без наведения (текст вне SVG) */}
      <div style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>
        {pts.map((p, i) => <span key={i}>{fmtPoint(p.iso)}: {Math.round(p.pct)} %</span>)}
      </div>
    </div>
  );
}

// Прежняя история дневных пиков за период оценки: пропуски — разрыв, не ноль.
// Рисуется, когда графика окна нет (windowForecast === null) — без пунктира в будущее
export function WindowPeakHistory({ trend }: { trend?: { t: number; u: number }[] }) {
  if (!trend || trend.length < 2) return null;
  const maxT = trend[trend.length - 1].t;
  const minT = trend[0].t;
  const x = (t: number) => (maxT > minT ? ((t - minT) / (maxT - minT)) * VB_W : 0);
  const y = (u: number) => HISTORY_H - Math.max(0, Math.min(1, u)) * HISTORY_H;
  // Разбивка по зазорам: пропуск дня — разрыв линии, следующая точка начинает новую
  // группу (R-К2, п.3). Одиночная точка группы ничего не даёт пути (одиночный M ничего
  // не рисует), поэтому такая точка рисуется маркером, как в основном графике:
  // точка после зазора остаётся видимой (R-К2-rework2)
  const groups: { t: number; u: number }[][] = [];
  for (const p of trend) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && p.t - lastGroup[lastGroup.length - 1].t <= 36 * 3600_000) lastGroup.push(p);
    else groups.push([p]);
  }
  const linked = groups.filter(g => g.length > 1);
  const isolated = groups.filter(g => g.length === 1);
  const d = linked.map(g => g.map((p, i) => `${i ? 'L' : 'M'} ${x(p.t)} ${y(p.u)}`).join(' ')).join(' ');
  return (
    <div style={{ height: HISTORY_H, border: `1px solid ${C.border}`, borderRadius: 4 }}>
      <svg viewBox={`0 0 ${VB_W} ${HISTORY_H}`} preserveAspectRatio="none" style={{ width: '100%', height: '100%', display: 'block' }} aria-hidden>
        {d && <path d={d} fill="none" stroke={C.textPrimary} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
        {isolated.map((g, i) => (
          <circle key={i} cx={x(g[0].t)} cy={y(g[0].u)} r={2.5} fill={C.textPrimary} />
        ))}
      </svg>
    </div>
  );
}

// Подпись под графиком окна, когда своей оценки нет, но история пиков есть (макет:
// «иначе — история дневных пиков»)
export function windowHistoryCaption(trend?: { t: number; u: number }[]): ReactNode {
  if (!trend || trend.length < 2) return null;
  return <div style={{ fontSize: FS.sm, color: C.textSecondary, marginBottom: SP.xs }}>История дневных пиков окна</div>;
}
