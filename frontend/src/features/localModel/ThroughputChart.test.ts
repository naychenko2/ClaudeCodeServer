// Чистые функции графика «Выработка стенда, всего»: разрывы на null, «круглая»
// шкала, среднее без простоя, пик. Мутация «null → 0» должна покрасить тест на
// разрыв; «37 → 50» — на шкалу; «среднее с простоем» — на фильтр running>0.

import { describe, expect, it, vi } from 'vitest';
import {
  avgIssuedOf, avgPerStreamOf, avgTimeSharesOf, avgThroughputOf, breakRuns,
  buildExternalSegments, buildIntervals, buildIssuedSegments, buildPerStreamSegments, buildTimeSharesBar,
  buildThroughputSegments, cacheHitAvg,
  chartAriaLabel, chartNow, evChartAriaLabel, externalAriaLabel, externalAxisTop, externalBreakRuns,
  formatAxisTps, intervalCountFor, intervalGrid,
  kvChartAriaLabel, maxSeriesOf, maxThroughputOf,
  niceAxisMax, peakPerStreamOf,
  perStreamBreakRuns, preemptionTotal, shouldShowNoDataLabel,
  timeSharesAriaLabel, tpChartAriaLabel, xForTime, yForCount, yForThroughput,
  type ChartGeom, type Interval, type TimeShares, type TimeState, type ThroughputSample,
} from './ThroughputChart';
import { GEN_SPEED_HINT } from './format';

// Геометрия как в компоненте (height 96, left 0, right 28)
const GEOM: ChartGeom = { width: 340, height: 96, left: 0, right: 28, top: 8, bottom: 18 };

describe('buildThroughputSegments: разрывы на null', () => {
  it('null в середине — два отдельных сегмента (ноль стороны не соединяет)', () => {
    const samples: ThroughputSample[] = [
      { t: 1000, throughput: 10, running: 1 },
      { t: 2000, throughput: null, running: null },   // разрыв
      { t: 3000, throughput: 20, running: 1 },
    ];
    const segs = buildThroughputSegments(samples, 0, 4000, 20, GEOM);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toHaveLength(1);
    expect(segs[1]).toHaveLength(1);
  });

  it('без null — один непрерывный сегмент на все точки', () => {
    const samples: ThroughputSample[] = [
      { t: 1000, throughput: 10, running: 1 },
      { t: 2000, throughput: 20, running: 1 },
      { t: 3000, throughput: 30, running: 1 },
    ];
    const segs = buildThroughputSegments(samples, 0, 4000, 30, GEOM);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toHaveLength(3);
  });

  it('один ненулевой пункт — один сегмент из одной точки', () => {
    const samples: ThroughputSample[] = [{ t: 2000, throughput: 15, running: 1 }];
    const segs = buildThroughputSegments(samples, 0, 4000, 15, GEOM);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toHaveLength(1);
  });

  it('пустой вход — нет сегментов', () => {
    expect(buildThroughputSegments([], 0, 4000, 1, GEOM)).toHaveLength(0);
  });

  it('только null — нет сегментов (нули не рисуем)', () => {
    const samples: ThroughputSample[] = [
      { t: 1000, throughput: null, running: null },
      { t: 2000, throughput: null, running: null },
    ];
    expect(buildThroughputSegments(samples, 0, 4000, 1, GEOM)).toHaveLength(0);
  });

  it('несколько разрывов — сегментов ровно на число непрерывных прогонов', () => {
    const samples: ThroughputSample[] = [
      { t: 100, throughput: 5, running: 1 },
      { t: 200, throughput: 6, running: 1 },
      { t: 300, throughput: null, running: null },
      { t: 400, throughput: null, running: null },
      { t: 500, throughput: 7, running: 1 },
      { t: 600, throughput: 8, running: 1 },
      { t: 700, throughput: 9, running: 1 },
    ];
    const segs = buildThroughputSegments(samples, 0, 1000, 9, GEOM);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toHaveLength(2);   // 5, 6
    expect(segs[1]).toHaveLength(3);   // 7, 8, 9
  });
});

describe('масштаб: y зависит от maxThroughput', () => {
  it('максимум — наверху (min y), ноль — на дне (max y)', () => {
    const top = yForThroughput(20, 20, GEOM);
    const mid = yForThroughput(10, 20, GEOM);
    const bottom = yForThroughput(0, 20, GEOM);
    expect(top).toBeLessThan(mid);
    expect(mid).toBeLessThan(bottom);
    expect(bottom).toBe(GEOM.height - GEOM.bottom);
    expect(top).toBe(GEOM.top);
  });

  it('значение выше max зажимается наверху', () => {
    expect(yForThroughput(40, 20, GEOM)).toBe(GEOM.top);
  });

  it('xForTime: tMin — левый край, tMax — правый край, середина — центр', () => {
    expect(xForTime(0, 0, 4000, GEOM)).toBe(GEOM.left);
    expect(xForTime(4000, 0, 4000, GEOM)).toBe(GEOM.width - GEOM.right);
    const mid = xForTime(2000, 0, 4000, GEOM);
    expect(mid).toBeGreaterThan(GEOM.left);
    expect(mid).toBeLessThan(GEOM.width - GEOM.right);
  });
});

describe('maxThroughputOf', () => {
  it('максимум выработки, null и 0 не влияют', () => {
    const samples: ThroughputSample[] = [
      { t: 1, throughput: 12, running: 1 },
      { t: 2, throughput: null, running: null },
      { t: 3, throughput: 40, running: 1 },
      { t: 4, throughput: 0, running: 0 },
    ];
    expect(maxThroughputOf(samples)).toBe(40);
  });

  it('пусто — 0', () => {
    expect(maxThroughputOf([])).toBe(0);
  });
});

describe('niceAxisMax: «круглая» шкала (до 100 — 1, 2, 5; от 100 мельче; не меньше 10)', () => {
  it('0 → 10 (не 0: ось не схлопывается)', () => {
    expect(niceAxisMax(0)).toBe(10);
  });
  it('37 → 50 (ряд 1,2,5: 5×10=50 ≥ 37)', () => {
    expect(niceAxisMax(37)).toBe(50);
  });
  it('210 → 250, а не 500 (пик чуть выше 200 не раздувает ось вдвое)', () => {
    expect(niceAxisMax(210)).toBe(250);
  });
  it('260 → 300', () => {
    expect(niceAxisMax(260)).toBe(300);
  });
  it('101 → 150', () => {
    expect(niceAxisMax(101)).toBe(150);
  });
  it('412 → 500', () => {
    expect(niceAxisMax(412)).toBe(500);
  });
  it('980 → 1000', () => {
    expect(niceAxisMax(980)).toBe(1000);
  });
  it('ровно 1000 → 1000', () => {
    expect(niceAxisMax(1000)).toBe(1000);
  });
  it('1500 → 1500, 1600 → 2000', () => {
    expect(niceAxisMax(1500)).toBe(1500);
    expect(niceAxisMax(1600)).toBe(2000);
  });
  it('1 → 10 (не меньше 10)', () => {
    expect(niceAxisMax(1)).toBe(10);
  });
});

describe('formatAxisTps: подпись оси без единицы, ≥1000 — k', () => {
  it('0 → «0», 25 → «25», 50 → «50»', () => {
    expect(formatAxisTps(0)).toBe('0');
    expect(formatAxisTps(25)).toBe('25');
    expect(formatAxisTps(50)).toBe('50');
  });
  it('500 → «500», 1000 → «1k», 1500 → «1.5k»', () => {
    expect(formatAxisTps(500)).toBe('500');
    expect(formatAxisTps(1000)).toBe('1k');
    expect(formatAxisTps(1500)).toBe('1.5k');
  });
});

describe('avgThroughputOf: среднее без простоя (running > 0)', () => {
  it('среднее по точкам с running>0; простой (running=0) не входит', () => {
    const samples: ThroughputSample[] = [
      { t: 1, throughput: 100, running: 1 },
      { t: 2, throughput: 200, running: 2 },
      { t: 3, throughput: 50, running: 0 },    // простой — не входит
      { t: 4, throughput: null, running: null },
    ];
    // (100 + 200) / 2 = 150
    expect(avgThroughputOf(samples)).toBe(150);
  });

  it('только простой (running=0) — null', () => {
    const samples: ThroughputSample[] = [
      { t: 1, throughput: 100, running: 0 },
      { t: 2, throughput: 200, running: 0 },
    ];
    expect(avgThroughputOf(samples)).toBeNull();
  });

  it('пусто — null', () => {
    expect(avgThroughputOf([])).toBeNull();
  });

  it('running=null (движок не отдал) — точка не входит', () => {
    const samples: ThroughputSample[] = [
      { t: 1, throughput: 100, running: null },
      { t: 2, throughput: 200, running: 1 },
    ];
    // только 200
    expect(avgThroughputOf(samples)).toBe(200);
  });
});

// === Сведение в интервалы: доля из СУММ, максимум, сумма, разрывы ===

// Точка с нужными полями (остальные — null).
function sample(p: Partial<ThroughputSample> & { t: number }): ThroughputSample {
  return {
    t: p.t,
    throughput: p.throughput ?? null,
    running: p.running ?? null,
    kvUsage: p.kvUsage ?? null,
    prefixHits: p.prefixHits ?? null,
    prefixQueries: p.prefixQueries ?? null,
    ramHits: p.ramHits ?? null,
    ramQueries: p.ramQueries ?? null,
    preemptions: p.preemptions ?? null,
    genTokens: p.genTokens ?? null,
    itlSeconds: p.itlSeconds ?? null,
    cleanStepMs: p.cleanStepMs ?? null,
    itlCount: p.itlCount ?? null,
    prefillSeconds: p.prefillSeconds ?? null,
    queueSeconds: p.queueSeconds ?? null,
    externalActive: p.externalActive ?? null,
  };
}

// Окно 60 с, два интервала по 30 с.
const T_MIN = 0, T_MAX = 60_000, INTERVAL_MS = 30_000;

describe('buildIntervals: доля попаданий из СУММ приращений', () => {
  it('точка 1/1 и точка 0/99 в одном интервале дают 1 %, а не 50 %', () => {
    const samples = [
      sample({ t: 5_000, prefixHits: 1, prefixQueries: 1 }),
      sample({ t: 10_000, prefixHits: 0, prefixQueries: 99 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    // (1 + 0) / (1 + 99) = 0.01, а не (100 % + 0 %) / 2 = 50 %
    expect(intervals[0].prefix).toBeCloseTo(0.01, 6);
  });

  it('Σ queries = 0 → null (обрыв линии, не разрыв)', () => {
    const samples = [sample({ t: 5_000, prefixHits: 5, prefixQueries: 0 })];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].prefix).toBeNull();
  });

  it('из RAM — так же из сумм; Σ ramQueries = 0 → null', () => {
    const samples = [
      sample({ t: 5_000, ramHits: 2, ramQueries: 4 }),
      sample({ t: 10_000, ramHits: 0, ramQueries: 6 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].ram).toBeCloseTo(0.2, 6);
    const empty = buildIntervals([sample({ t: 5_000, ramHits: 3, ramQueries: 0 })], T_MIN, T_MAX, INTERVAL_MS);
    expect(empty[0].ram).toBeNull();
  });

  it('kvUsage — максимум по точкам интервала (пик давления не теряется)', () => {
    const samples = [
      sample({ t: 5_000, kvUsage: 0.3 }),
      sample({ t: 10_000, kvUsage: 0.8 }),
      sample({ t: 15_000, kvUsage: 0.5 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].kvUsage).toBe(0.8);
  });

  it('выработка = Σ genTokens / длина интервала; вытеснения — сумма', () => {
    const samples = [
      sample({ t: 5_000, genTokens: 300, itlSeconds: 1, preemptions: 2 }),
      sample({ t: 10_000, genTokens: 300, itlSeconds: 1, preemptions: 3 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    // Σ genTokens = 600; интервал 30 с → 600/30 = 20
    expect(intervals[0].throughput).toBeCloseTo(20, 6);
    expect(intervals[0].preemptions).toBe(5);
  });

  it('все null в интервале — разрыв: throughput/kvUsage/prefix/preemptions null', () => {
    const samples = [
      sample({ t: 5_000 }),
      sample({ t: 10_000 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].throughput).toBeNull();
    expect(intervals[0].kvUsage).toBeNull();
    expect(intervals[0].prefix).toBeNull();
    expect(intervals[0].preemptions).toBeNull();
  });

  it('пустой интервал (точек нет) — null; интервалы не смешиваются', () => {
    const samples = [sample({ t: 5_000, genTokens: 300, itlSeconds: 1, prefixHits: 10, prefixQueries: 20 })];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    // interval 0 = 30 с; Σ genTokens = 300 → 300/30 = 10
    expect(intervals[0].throughput).toBeCloseTo(10, 6);
    expect(intervals[0].prefix).toBeCloseTo(0.5, 6);
    // второй интервал пуст
    expect(intervals[1].throughput).toBeNull();
    expect(intervals[1].prefix).toBeNull();
  });
});

describe('cacheHitAvg: кэш за окно из сумм по всем точкам', () => {
  it('Σ hits / Σ queries; простой (0/0) не тянет долю вниз', () => {
    const samples = [
      sample({ t: 1, prefixHits: 80, prefixQueries: 100 }),
      sample({ t: 2, prefixHits: 0, prefixQueries: 0 }),   // простой
      sample({ t: 3, prefixHits: 20, prefixQueries: 100 }),
    ];
    // (80 + 0 + 20) / (100 + 0 + 100) = 100 / 200 = 0.5
    expect(cacheHitAvg(samples)).toBeCloseTo(0.5, 6);
  });

  it('запросов не было (все null) → null', () => {
    expect(cacheHitAvg([sample({ t: 1 }), sample({ t: 2 })])).toBeNull();
  });

  it('Σ queries = 0 → null', () => {
    expect(cacheHitAvg([sample({ t: 1, prefixHits: 5, prefixQueries: 0 })])).toBeNull();
  });
});

describe('preemptionTotal: сумма вытеснений по окну', () => {
  it('суммирует ненулевые, null пропускает', () => {
    const samples = [
      sample({ t: 1, preemptions: 2 }),
      sample({ t: 2 }),
      sample({ t: 3, preemptions: 3 }),
    ];
    expect(preemptionTotal(samples)).toBe(5);
  });
  it('пусто — 0', () => {
    expect(preemptionTotal([])).toBe(0);
  });
});

describe('intervalCountFor: число интервалов окна', () => {
  it('1m → 4 (по 15 с), 5m → 20 (по 15 с), 15m → 60 (по 15 с), 1h → 60 (по 60 с)', () => {
    expect(intervalCountFor('1m')).toBe(4);
    expect(intervalCountFor('5m')).toBe(20);
    expect(intervalCountFor('15m')).toBe(60);
    expect(intervalCountFor('1h')).toBe(60);
  });
});

describe('breakRuns: непрерывные прогоны разрыва (throughput == null)', () => {
  const mk = (tStart: number, tEnd: number, tp: number | null): Interval =>
    ({ tStart, tEnd, throughput: tp, perStream: null, kvUsage: null, prefix: null, ram: null, preemptions: null,
      hasData: { prefix: false, ram: false } });

  it('один прогон: серия null → пара [start, end]', () => {
    const intervals = [mk(0, 1, 10), mk(1, 2, null), mk(2, 3, null), mk(3, 4, 20)];
    expect(breakRuns(intervals)).toEqual([[1, 2]]);
  });

  it('два раздельных разрыва → две пары', () => {
    const intervals = [mk(0, 1, null), mk(1, 2, 10), mk(2, 3, null), mk(3, 4, null), mk(4, 5, 10)];
    expect(breakRuns(intervals)).toEqual([[0, 0], [2, 3]]);
  });

  it('без разрывов → пусто; ноль (не null) — не разрыв', () => {
    expect(breakRuns([mk(0, 1, 0), mk(1, 2, 0)])).toEqual([]);
  });
});

describe('chartAriaLabel: подпись области графика', () => {
  it('окно + среднее + кэш', () => {
    const label = chartAriaLabel('15m', 412, 0.87);
    expect(label).toContain('15 минут');
    expect(label).toContain('412');
  });
  it('1h → «1 час»; без avg/hit — только окно', () => {
    expect(chartAriaLabel('1h', null, null)).toBe('Выработка и кэш за 1 час');
  });
});

describe('tpChartAriaLabel: SVG «Скорость генерации, ток/с» обновляется на hover', () => {
  it('базовый: окно + кэш (среднее под графиком не дублируем)', () => {
    const label = tpChartAriaLabel('15m', 412, 0.87, null, null);
    expect(label).toContain('Скорость генерации, ток/с за 15 минут');
    expect(label).toContain('кэш 87 %');
    expect(label).not.toContain('интервал');
    expect(label).not.toContain('в среднем');
  });
  it('hover: интервал со скоростью генерации', () => {
    const label = tpChartAriaLabel('15m', 412, 0.87, '14:32', 250);
    expect(label).toContain('интервал 14:32');
    expect(label).toContain('скорость генерации 250 ток/с');
  });
  it('hover на разрыве (perStream null) → «движок не отвечал»', () => {
    const label = tpChartAriaLabel('1h', 412, 0.87, '14:32', null);
    expect(label).toContain('интервал 14:32');
    expect(label).toContain('движок не отвечал');
    const after = label.split('интервал')[1] ?? '';
    expect(after).not.toMatch(/\d+\s+ток\/с/);
  });
});

// === Подписи главной линии (шаг 3а, llm-F3): «скорость генерации», не «на запрос» ===
// Главная линия — ΣgenTokens/ΣitlSeconds (время, когда модель реально писала), а не
// скорость на весь запрос: прежнее имя «на запрос» путало её с KPI «Скорость ответа».
// Рендер — linkedom + createRoot (как TextTab.test.ts): проверяется DOM карточки,
// а не только aria-label. Мутация «вернуть "на запрос" в легенде» краснит тест.
const { parseHTML } = await import('linkedom');
const { window: domWin, document: domDoc } = parseHTML('<!doctype html><html><body></body></html>');
vi.stubGlobal('window', domWin);
vi.stubGlobal('document', domDoc);
vi.stubGlobal('HTMLElement', domWin.HTMLElement);
vi.stubGlobal('Node', domWin.Node);
vi.stubGlobal('Event', domWin.Event);
class FakeResizeObserver {
  observe() {} unobserve() {} disconnect() {}
}
vi.stubGlobal('ResizeObserver', FakeResizeObserver);
// Динамический импорт ПОСЛЕ стабов: react-dom читает window при загрузке
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ThroughputChart } = await import('./ThroughputChart');

describe('главная линия графика подписана «скорость генерации» (не «на запрос»)', () => {
  it('FieldLabel и легенда — «скорость генерации, ток/с»; «на запрос» в карточке нет', () => {
    // Точки с genTokens+itlSeconds — главная линия есть; genThroughput — вторая линия
    // («всего по стенду») есть, чтобы не сработала заглушка NotReported.
    const history = [
      { t: 10_000, genThroughput: 100, running: 1, genTokens: 200, itlSeconds: 2 },
      { t: 20_000, genThroughput: 100, running: 1, genTokens: 200, itlSeconds: 2 },
    ];
    const host = domDoc.createElement('div');
    domDoc.body.appendChild(host);
    const root = createRoot(host);
    act(() => { root.render(createElement(ThroughputChart, { history, window: '5m' as const })); });
    const html = host.innerHTML;
    expect(html).toContain('Скорость генерации, ток/с'); // FieldLabel поля 1
    expect(html).toContain('скорость генерации, ток/с'); // легенда (строчными)
    // Пунктир «всего по стенду» не переименован
    expect(html).toContain('всего по стенду, ток/с');
    // прежнего имени нигде в карточке нет
    expect(html).not.toContain('на запрос');
    // aria-label той же подписью
    expect(html).toContain('Скорость генерации, ток/с за 5 минут');
    // подсказка легенды — та же, что у KPI «скорость генерации»: полная строка
    // GEN_SPEED_HINT из format.ts, а не фрагмент: переименование подсказки
    // в format.ts или в компоненте краснит этот тест
    expect(html).toContain(GEN_SPEED_HINT);
    root.unmount();
  });
});

describe('kvChartAriaLabel: SVG «Кэш, %» обновляется на hover', () => {
  it('базовый: окно + попадания; без RAM — без части про RAM', () => {
    const label = kvChartAriaLabel('15m', 0.87, false, null, null, null);
    expect(label).toContain('Кэш за 15 минут');
    expect(label).toContain('попадания 87 %');
    expect(label).not.toContain('интервал');
    expect(label).not.toContain('RAM');
  });
  it('hover c RAM: интервал + попадания + из RAM', () => {
    const label = kvChartAriaLabel('15m', 0.87, true, '14:32', 0.91, 0.5);
    expect(label).toContain('интервал 14:32');
    expect(label).toContain('попадания 91 %');
    expect(label).toContain('из RAM 50 %');
  });
  it('hover без RAM: пункт RAM в label не пишется', () => {
    const label = kvChartAriaLabel('15m', 0.87, false, '14:32', 0.91, null);
    expect(label).toContain('попадания 91 %');
    expect(label).not.toContain('RAM');
  });
});

describe('evChartAriaLabel: SVG «Вытеснения» обновляется на hover', () => {
  it('базовый: «за окно N»', () => {
    const label = evChartAriaLabel('15m', 7, null, null);
    expect(label).toBe('Вытеснения за 15 минут: за окно 7');
  });
  it('базовый без вытеснений → «не было»', () => {
    const label = evChartAriaLabel('1h', 0, null, null);
    expect(label).toBe('Вытеснения за 1 час: не было');
  });
  it('hover: добавляется интервал со значением', () => {
    const label = evChartAriaLabel('15m', 7, '14:32', 2);
    expect(label).toContain('интервал 14:32');
    expect(label).toContain('2');
  });
  it('hover на разрыве → «—»', () => {
    const label = evChartAriaLabel('15m', 7, '14:32', null);
    expect(label).toContain('—');
  });
});

describe('shouldShowNoDataLabel: текст «данных нет» только при широкой зоне', () => {
  it('≤ 40 → false (подпись не влезает)', () => {
    expect(shouldShowNoDataLabel(0)).toBe(false);
    expect(shouldShowNoDataLabel(40)).toBe(false);
  });
  it('> 40 → true', () => {
    expect(shouldShowNoDataLabel(41)).toBe(true);
    expect(shouldShowNoDataLabel(120)).toBe(true);
  });
});

// === П.3: сетка интервалов на абсолютном времени (не на tMin = now − window) ===
// Старая логика строила сетку от tMin: при живом now (сдвигается на 2 с каждый
// опрос) границы прыгали каждый опрос. Мутация «rightEdge = tMax» (без ceil до
// кратного шагу) краснит тест кратности.

describe('intervalGrid: границы кратны шагу, сетка стабильна при живом now', () => {
  it('tMax кратный шагу — сетка совпадает со старым поведением (от tMin)', () => {
    const grid = intervalGrid(0, 60_000, 30_000);
    expect(grid).toEqual([[0, 30_000], [30_000, 60_000]]);
  });

  it('все границы кратны intervalMs (абсолютное время), даже если tMin не кратен', () => {
    const grid = intervalGrid(5_000, 65_000, 30_000);
    for (const [a, b] of grid) {
      expect(a % 30_000).toBe(0);
      expect(b % 30_000).toBe(0);
      expect(b - a).toBe(30_000);
    }
  });

  it('now сдвинулся на 500 мс (в пределах интервала) — сетка НЕ пересчиталась', () => {
    const before = intervalGrid(5_000, 65_000, 30_000);
    const after = intervalGrid(5_500, 65_500, 30_000);
    expect(after).toEqual(before);
  });

  it('now перешагнул границу интервала — появился новый интервал справа, старые на месте', () => {
    const before = intervalGrid(0, 89_000, 30_000);
    const after = intervalGrid(0, 90_001, 30_000);
    // правый край: 90_000 → 120_000; все интервалы сдвинулись ровно на один шаг вправо
    expect(after[0]).toEqual([before[0][0] + 30_000, before[0][1] + 30_000]);
    expect(after[after.length - 1][1]).toBe(120_000);
  });
});

// === П.3/5: «сейчас» — из серверных таймштампов, не Date.now() клиента ===
// Мутация «chartNow = () => fallback» красит первый тест; «max → min» — второй.

describe('chartNow: «сейчас» = время последней точки истории', () => {
  it('максимальный t из истории (серверные таймштампы), не дата клиента', () => {
    const history = [
      { t: 1_000, genThroughput: 1 },
      { t: 3_000, genThroughput: 2 },
      { t: 2_000, genThroughput: 3 },
    ];
    expect(chartNow(history, 99_999)).toBe(3_000);
  });

  it('пустая история — fallback (Date.now() на стороне вызывающего)', () => {
    expect(chartNow([], 42_424)).toBe(42_424);
    expect(chartNow(undefined, 7)).toBe(7);
  });
});

// === П.4: «рваный» кэш — «не спрашивали» не рвёт линию, молчание движка — рвёт ===
// Старая логика: Σ queries = 0 → null (обрыв) — на лёгкой нагрузке линия рвалась
// постоянно. Мутация «else if (hasPH) prefix = prevPrefix → prefix = null» красит
// тест несения; «hasPH → !hasPH» (молчание) красит тест разрыва.

describe('buildIntervals: кэш — несение при «не спрашивали», разрыв при молчании', () => {
  // Окно 60 с, 4 интервала по 15 с; точки с шагом 5 с (контракт PointStep).
  const T_MIN = 0, T_MAX = 60_000, INTERVAL_MS = 15_000;

  // Точка: t + серии кэша. asked — движок отдал счётчики (hits/queries, в т.ч. 0/0);
  // silent — движок молчит (null/null).
  const cachePoint = (t: number, hits: number | null, queries: number | null): ThroughputSample =>
    sample({ t, throughput: 10, running: 1, prefixHits: hits, prefixQueries: queries });

  it('интервал без обращений (0/0) несёт предыдущее значение — линия не рвётся', () => {
    const samples = [
      // интервал 0: 80/100 → 0.8
      cachePoint(5_000, 80, 100),
      // интервал 1: 0/0 — «не спрашивали» (не разрыв!)
      cachePoint(20_000, 0, 0),
      cachePoint(25_000, 0, 0),
      // интервал 2: движок молчит (null) — разрыв
      cachePoint(35_000, null, null),
      cachePoint(40_000, null, null),
      // интервал 3: 50/100 → 0.5
      cachePoint(50_000, 50, 100),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].prefix).toBeCloseTo(0.8, 6);
    expect(intervals[1].prefix).toBeCloseTo(0.8, 6);   // несётся (старая логика: null)
    expect(intervals[2].prefix).toBeNull();             // молчание — разрыв
    expect(intervals[3].prefix).toBeCloseTo(0.5, 6);
  });

  it('hasData: «не спрашивали» — серия отдана (true), молчание — false', () => {
    const samples = [
      cachePoint(5_000, 80, 100),
      cachePoint(20_000, 0, 0),
      cachePoint(35_000, null, null),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].hasData.prefix).toBe(true);
    expect(intervals[1].hasData.prefix).toBe(true);   // 0/0 — счётчики отданы
    expect(intervals[2].hasData.prefix).toBe(false);  // null — движок молчал
  });

  it('первый интервал «не спрашивали» — нечего нести: null, но без фона разрыва', () => {
    const samples = [cachePoint(5_000, 0, 0), cachePoint(10_000, 0, 0)];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].prefix).toBeNull();
    expect(intervals[0].hasData.prefix).toBe(true);
  });

  it('из RAM — то же правило: 0/0 несёт, null/null рвёт', () => {
    const ramPoint = (t: number, hits: number | null, queries: number | null): ThroughputSample =>
      sample({ t, throughput: 10, running: 1, ramHits: hits, ramQueries: queries });
    const samples = [
      ramPoint(5_000, 20, 100),     // интервал 0: 0.2
      ramPoint(20_000, 0, 0),       // интервал 1: «не спрашивали» → 0.2
      ramPoint(35_000, null, null), // интервал 2: молчание → null
      ramPoint(50_000, 10, 100),    // интервал 3: 0.1
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].ram).toBeCloseTo(0.2, 6);
    expect(intervals[1].ram).toBeCloseTo(0.2, 6);
    expect(intervals[2].ram).toBeNull();
    expect(intervals[3].ram).toBeCloseTo(0.1, 6);
  });

  it('разрыв в середине не «залипает»: после молчания новое значение, не несение', () => {
    const samples = [
      cachePoint(5_000, 90, 100),      // 0.9
      cachePoint(20_000, null, null),  // молчание → null
      cachePoint(35_000, 10, 100),     // 0.1 (НЕ 0.9: после разрыва несения нет)
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].prefix).toBeCloseTo(0.9, 6);
    expect(intervals[1].prefix).toBeNull();
    expect(intervals[2].prefix).toBeCloseTo(0.1, 6);
  });
});

// === Вторая линия «на запрос, в среднем»: скорость = ΣgenTokens/ΣitlSeconds ===
// Мутации: «суммы → среднее долей» красит тест на расчёт; «null → 0» — на разрыв;
// «max одной серии → max обеих» — на ось.

// Минимальный Interval для тестов построения/разрывов линий.
// timeShares по умолчанию — break (движок молчал); shares/idle — явным.
function mkIt(tStart: number, tEnd: number, perStream: number | null, throughput: number | null = null,
  timeShares: TimeState = { kind: 'break' }): Interval {
  return { tStart, tEnd, throughput, perStream, kvUsage: null, prefix: null, ram: null,
    preemptions: null, hasData: { prefix: false, ram: false }, timeShares };
}

describe('buildIntervals: скорость на запрос из СУММ приращений', () => {
  const T_MIN = 0, T_MAX = 60_000, INTERVAL_MS = 30_000;

  it('ΣgenTokens/ΣitlSeconds по точкам интервала (не среднее долей точек)', () => {
    const samples = [
      sample({ t: 5_000, genTokens: 100, itlSeconds: 10 }),
      sample({ t: 10_000, genTokens: 200, itlSeconds: 20 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    // (100 + 200) / (10 + 20) = 300 / 30 = 10
    expect(intervals[0].perStream).toBeCloseTo(10, 6);
  });

  it('разрыв: точка без пары genTokens/itlSeconds не входит → perStream null', () => {
    const samples = [
      sample({ t: 5_000, genTokens: 100, itlSeconds: 10 }),   // интервал 0: 10
      sample({ t: 35_000, genTokens: 50, itlSeconds: null }),  // интервал 1: нет itl → null
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].perStream).toBeCloseTo(10, 6);
    expect(intervals[1].perStream).toBeNull();
  });

  it('ΣitlSeconds = 0 → perStream null (не делим на ноль)', () => {
    const samples = [sample({ t: 5_000, genTokens: 100, itlSeconds: 0 })];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].perStream).toBeNull();
  });
});

describe('buildPerStreamSegments: разрыв линии на null', () => {
  it('null в середине — два отдельных сегмента', () => {
    const intervals = [
      mkIt(0, 30_000, 10),
      mkIt(30_000, 60_000, null),
      mkIt(60_000, 90_000, 20),
    ];
    const segs = buildPerStreamSegments(intervals, 0, 90_000, 20, GEOM);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toHaveLength(2);   // ступенька: две точки на интервал
    expect(segs[1]).toHaveLength(2);
  });

  it('без null — один непрерывный сегмент на все интервалы', () => {
    const intervals = [mkIt(0, 30_000, 10), mkIt(30_000, 60_000, 12), mkIt(60_000, 90_000, 14)];
    const segs = buildPerStreamSegments(intervals, 0, 90_000, 20, GEOM);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toHaveLength(6);
  });

  // Ступенька: линия держит значение интервала на всю ширину клетки — от левого края
  // первой до правого края последней, без пустых полей по краям (окно 1 мин = 4 клетки).
  it('ступенька: первая точка на левом краю поля, последняя — на правом, значение на всю клетку', () => {
    const intervals = [mkIt(0, 30_000, 10), mkIt(30_000, 60_000, 20)];
    const segs = buildPerStreamSegments(intervals, 0, 60_000, 20, GEOM);
    const pts = segs[0];
    expect(pts[0].x).toBeCloseTo(GEOM.left, 5);
    expect(pts[pts.length - 1].x).toBeCloseTo(GEOM.width - GEOM.right, 5);
    expect(pts[0].y).toBe(pts[1].y);                       // внутри клетки значение не меняется
    expect(pts[1].x).toBeCloseTo(pts[2].x, 5);             // стык клеток — вертикальный переход
    expect(pts[2].y).not.toBe(pts[1].y);
  });
});

describe('perStreamBreakRuns: прогоны разрыва второй линии', () => {
  it('серия null → пара [start, end]; ноль (не null) — не разрыв', () => {
    const intervals = [
      mkIt(0, 1, 10), mkIt(1, 2, null), mkIt(2, 3, null), mkIt(3, 4, 0),
    ];
    expect(perStreamBreakRuns(intervals)).toEqual([[1, 2]]);
  });
  it('без разрывов → пусто', () => {
    expect(perStreamBreakRuns([mkIt(0, 1, 10), mkIt(1, 2, 12)])).toEqual([]);
  });
});

describe('maxSeriesOf: верх общей оси по максимуму ОБЕИХ серий (обе на интервалах)', () => {
  it('скорость генерации выше «выдано стендом» — берётся она', () => {
    const intervals = [mkIt(0, 1, 300, 100)];   // perStream=300, throughput=100
    expect(maxSeriesOf(intervals)).toBe(300);
  });
  it('«выдано стендом» выше — берётся оно', () => {
    const intervals = [mkIt(0, 1, 300, 500)];   // perStream=300, throughput=500
    expect(maxSeriesOf(intervals)).toBe(500);
  });
  it('без данных — 0', () => {
    expect(maxSeriesOf([])).toBe(0);
  });
});

describe('avgPerStreamOf: средняя на запрос за окно', () => {
  it('ΣgenTokens/ΣitlSeconds по всем точкам окна', () => {
    const samples = [
      sample({ t: 1, genTokens: 100, itlSeconds: 10 }),
      sample({ t: 2, genTokens: 200, itlSeconds: 20 }),
    ];
    expect(avgPerStreamOf(samples)).toBeCloseTo(10, 6); // 300/30
  });
  it('нет данных → null; Σitl = 0 → null', () => {
    expect(avgPerStreamOf([sample({ t: 1 })])).toBeNull();
    expect(avgPerStreamOf([sample({ t: 1, genTokens: 100, itlSeconds: 0 })])).toBeNull();
  });
});

// === Второй план «выдано стендом, с паузами»: throughput интервала (genThroughput) ===
// Главная линия — perStream (ΣgenTokens/ΣitlSeconds, измерение vLLM); throughput живёт
// рядом и считается независимо. Мутация «perStream ← throughput» красит оба теста.

describe('buildIntervals: скорость генерации и «выдано стендом» живут независимо', () => {
  const T_MIN = 0, T_MAX = 15_000, INTERVAL_MS = 15_000;

  it('агент 2 с пишет и 13 с простаивает: скорость генерации 100, выдано стендом размыто паузами', () => {
    const samples = [
      sample({ t: 0, throughput: 40, genTokens: 200, itlSeconds: 2 }),
      sample({ t: 5000, throughput: 0, genTokens: 0, itlSeconds: 0 }),
      sample({ t: 10000, throughput: 0, genTokens: 0, itlSeconds: 0 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    // скорость генерации = 200/2 = 100 — паузы в знаменатель не входят
    expect(intervals[0].perStream).toBeCloseTo(100, 6);
    // выдано стендом = Σ genTokens / 15 с = 200/15 ≈ 13.3 — паузы размывают (так и задумано)
    expect(intervals[0].throughput).toBeCloseTo(200 / 15, 6);
  });

  it('один агент в простое: throughput интервала ≤ perStream (часть времени в декодировании не тратилась)', () => {
    const samples = [
      sample({ t: 0, genTokens: 100, itlSeconds: 2 }),    // 100 токенов за 2 с декодирования
      sample({ t: 5000, genTokens: 0, itlSeconds: 0 }),    // простой
      sample({ t: 10000, genTokens: 0, itlSeconds: 0 }),  // простой
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    // perStream = 100/2 = 50 (скорость в декодировании); throughput = 100/15 ≈ 6.7 (за весь интервал)
    expect(intervals[0].perStream).toBeCloseTo(50, 6);
    expect(intervals[0].throughput).toBeCloseTo(100 / 15, 6);
    // «всего по стенду» за 15 с не превышает скорость в декодировании: агент простаивал
    expect(intervals[0].throughput as number).toBeLessThanOrEqual(intervals[0].perStream as number);
  });

  it('два агента параллельно: выдано стендом выше скорости генерации на поток', () => {
    const samples = [
      sample({ t: 0, throughput: 200, genTokens: 1000, itlSeconds: 10 }),
      sample({ t: 5000, throughput: 200, genTokens: 1000, itlSeconds: 10 }),
      sample({ t: 10000, throughput: 200, genTokens: 1000, itlSeconds: 10 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].perStream).toBeCloseTo(100, 6);   // 3000/30
    expect(intervals[0].throughput).toBeCloseTo(200, 6);
    expect(intervals[0].throughput as number).toBeGreaterThan(intervals[0].perStream as number);
  });

  it('движок молчал (throughput и пары null) → обе серии null (разрыв)', () => {
    const intervals = buildIntervals([sample({ t: 0 })], T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].perStream).toBeNull();
    expect(intervals[0].throughput).toBeNull();
  });
});

describe('avgIssuedOf: «выдано стендом» за окно — Σ genTokens / длина окна', () => {
  it('Σ genTokens / (tMax − tMin); простой (genTokens=0) размывает, null не входит в сумму', () => {
    const samples = [
      sample({ t: 0, genTokens: 300 }),
      sample({ t: 10_000, genTokens: 0 }),     // простой
      sample({ t: 20_000, genTokens: null }),   // разрыв — не в сумму, но в длину окна
    ];
    // span = 20_000 − 0 = 20 с; Σ genTokens = 300 → 300/20 = 15
    expect(avgIssuedOf(samples)).toBeCloseTo(15, 6);
  });
  it('нет точек с genTokens → null', () => {
    expect(avgIssuedOf([sample({ t: 1 })])).toBeNull();
  });
});

describe('peakPerStreamOf: пик скорости генерации по интервалам', () => {
  it('максимум perStream; null пропускает; пусто → 0', () => {
    const intervals = [mkIt(0, 1, 100, 300), mkIt(1, 2, null, null), mkIt(2, 3, 150, 10)];
    expect(peakPerStreamOf(intervals)).toBe(150);
    expect(peakPerStreamOf([])).toBe(0);
  });
});

describe('buildIssuedSegments: линия «всего по стенду» (genThroughput)', () => {
  it('null в throughput рвёт линию: два сегмента; perStream на неё не влияет', () => {
    const intervals = [mkIt(0, 30_000, 5, 100), mkIt(30_000, 60_000, 5, null), mkIt(60_000, 90_000, 5, 200)];
    const segs = buildIssuedSegments(intervals, 0, 90_000, 200, GEOM);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toHaveLength(2);   // ступенька: две точки на интервал
    expect(segs[1]).toHaveLength(2);
  });

  it('непрерывный прогон: один сегмент, y выше (меньше) для большего значения', () => {
    const intervals = [
      mkIt(0, 30_000, 10, 50),
      mkIt(30_000, 60_000, 10, 150),
      mkIt(60_000, 90_000, 10, 100),
    ];
    const segs = buildIssuedSegments(intervals, 0, 90_000, 200, GEOM);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toHaveLength(6);
    // 150 (выше) → меньший y (выше на экране), чем 50 и 100
    expect(segs[0][2].y).toBeLessThan(segs[0][0].y);   // точки 2–3 — второй интервал
    expect(segs[0][2].y).toBeLessThan(segs[0][4].y);
  });

  it('null в perStream не рвёт вторую серию: непрерывный прогон', () => {
    const intervals = [
      mkIt(0, 30_000, null, 100),   // perStream null, throughput 100
      mkIt(30_000, 60_000, 50, 100), // perStream 50, throughput 100
    ];
    const segs = buildIssuedSegments(intervals, 0, 60_000, 200, GEOM);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toHaveLength(4);
  });
});

// === «Куда уходит время агентов» (ADR-029, v2.3): составная полоса долей ===
// gen = ΣitlCount × база шага; wait = max(0, ΣitlSec − gen); prefill/queue — приращения
// гистограмм. База шага приходит СНАРУЖИ (stats.cleanStepMs, мс) — одна на весь стенд,
// не зависит от окна. Мутации: «wait → gen» красит тест на доли; «база из окна» —
// на независимость долей от окна (см. ThroughputChart.live.test.ts).

describe('buildIntervals: «куда уходит время» — доли из сумм и базы шага', () => {
  const T_MIN = 0, T_MAX = 60_000, INTERVAL_MS = 30_000;

  // База точки по числу потоков (батч-движок): три потока дают шаг 25 мс при базе стенда 8 мс —
  // это параллельный декод, а не «ждёт соседа». С базой точки 25 мс wait = 0; общая база
  // 8 мс дала бы 68 % «ждёт». Мутация «игнорировать cleanStepMs точки» → красный.
  it('база точки (по числу потоков) побеждает общую: параллельный декод — «генерирует»', () => {
    const samples = [
      sample({ t: 5_000, running: 3, itlSeconds: 2.5, itlCount: 100, cleanStepMs: 25 }),   // 25 мс/шаг при 3 потоках
      sample({ t: 35_000, running: 3, itlSeconds: 5.0, itlCount: 100, cleanStepMs: 25 }),  // 50 мс/шаг — половина сверх базы
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS, 8);
    expect(intervals[0].timeShares).toEqual({ kind: 'shares', shares: { gen: 1, prefill: 0, wait: 0, queue: 0 } });
    expect(intervals[1].timeShares).toEqual({ kind: 'shares', shares: { gen: 0.5, prefill: 0, wait: 0.5, queue: 0 } });
  });

  // Точка без своей базы берёт общую базу стенда (как раньше): шаги быстрее базы — wait = 0.
  it('точка без базы — общая база стенда', () => {
    const samples = [sample({ t: 5_000, itlSeconds: 1.0, itlCount: 100, cleanStepMs: null })];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS, 20); // 100×20 мс = 2 с > 1 с измеренной
    expect(intervals[0].timeShares).toEqual({ kind: 'shares', shares: { gen: 1, prefill: 0, wait: 0, queue: 0 } });
  });

  it('база шага из ответа бэкенда: wait = ΣitlSec − ΣitlCnt×база', () => {
    const samples = [
      // интервал 0: шаг 10/20 = 0.5 с — ровно база (чистая генерация)
      sample({ t: 5_000, itlSeconds: 10, itlCount: 20 }),
      // интервал 1: шаг 40/20 = 2.0 с — длинный (генерация стояла, ждёт соседа)
      sample({ t: 35_000, itlSeconds: 40, itlCount: 20 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS, 500);
    // база 500 мс: интервал 0: gen = 20×0.5 = 10, wait = 10−10 = 0 → 100 % генерации
    expect(intervals[0].timeShares).toEqual({ kind: 'shares', shares: { gen: 1, prefill: 0, wait: 0, queue: 0 } });
    // интервал 1: gen = 20×0.5 = 10, wait = 40−10 = 30 → 25 % генерации, 75 % ждёт
    expect(intervals[1].timeShares).toEqual({ kind: 'shares', shares: { gen: 0.25, prefill: 0, wait: 0.75, queue: 0 } });
  });

  it('prefill/очередь — приращения гистограмм; доли в сумме 1', () => {
    const samples = [
      // база 1 с: gen = 20×1.0 = 20, wait = 20−20 = 0
      sample({ t: 5_000, itlSeconds: 20, itlCount: 20, prefillSeconds: 5, queueSeconds: 3 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS, 1000);
    const st = intervals[0].timeShares;
    expect(st.kind).toBe('shares');
    if (st.kind !== 'shares') return;
    const s = st.shares;
    // total = 20 (gen) + 0 (wait) + 5 (prefill) + 3 (queue) = 28
    expect(s.gen).toBeCloseTo(20 / 28, 6);
    expect(s.wait).toBe(0);
    expect(s.prefill).toBeCloseTo(5 / 28, 6);
    expect(s.queue).toBeCloseTo(3 / 28, 6);
    expect(s.gen + s.wait + s.prefill + s.queue).toBeCloseTo(1, 6);
  });

  it('без базы шага: «ждёт соседа» не выделяется (wait = null), всё декодирование — «генерирует»', () => {
    const samples = [
      sample({ t: 5_000, itlSeconds: 20, itlCount: 20, prefillSeconds: 5, queueSeconds: 3 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS, null);
    const st = intervals[0].timeShares;
    expect(st.kind).toBe('shares');
    if (st.kind !== 'shares') return;
    const s = st.shares;
    // total = 20 (всё декодирование — «генерирует») + 5 (prefill) + 3 (queue) = 28
    expect(s.wait).toBeNull();
    expect(s.gen).toBeCloseTo(20 / 28, 6);
    expect(s.prefill).toBeCloseTo(5 / 28, 6);
    expect(s.queue).toBeCloseTo(3 / 28, 6);
    expect(s.gen + s.prefill + s.queue).toBeCloseTo(1, 6);
  });

  it('молчание (без itl) → break (заливки нет, фон-разрыв)', () => {
    const intervals = buildIntervals([sample({ t: 5_000 })], T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].timeShares).toEqual({ kind: 'break' });
  });

  it('простой: движок отвечал (itl=0), но шагов/запросов не было → idle', () => {
    // itlSeconds/itlCount = 0 (реальные нули, не null) → движок отвечал, но шагов нет.
    const intervals = buildIntervals([sample({ t: 5_000, itlSeconds: 0, itlCount: 0 })], T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].timeShares).toEqual({ kind: 'idle' });
  });

  it('простой ≠ разрыв: itl=0 (idle) vs itl=null (break)', () => {
    const idle = buildIntervals([sample({ t: 5_000, itlSeconds: 0, itlCount: 0 })], T_MIN, T_MAX, INTERVAL_MS);
    const brk = buildIntervals([sample({ t: 5_000 })], T_MIN, T_MAX, INTERVAL_MS);
    expect(idle[0].timeShares).toEqual({ kind: 'idle' });
    expect(brk[0].timeShares).toEqual({ kind: 'break' });
  });
});

describe('buildTimeSharesBar: сегменты полосы на x-диапазоне интервала', () => {
  it('shares: 4 сегмента пропорционально долям, суммарная ширина = x1−x0', () => {
    const shares: TimeShares = { gen: 0.5, prefill: 0.25, wait: 0.15, queue: 0.1 };
    const segs = buildTimeSharesBar({ kind: 'shares', shares }, 0, 100);
    expect(segs).toHaveLength(4);
    expect(segs[0].w).toBeCloseTo(50, 6);
    expect(segs[1].w).toBeCloseTo(25, 6);
    expect(segs[2].w).toBeCloseTo(15, 6);
    expect(segs[3].w).toBeCloseTo(10, 6);
    expect(segs.reduce((a, s) => a + s.w, 0)).toBeCloseTo(100, 6);
  });
  it('break → нет сегментов; shares с нулевой долей — сегмент не рисуется', () => {
    expect(buildTimeSharesBar({ kind: 'break' }, 0, 100)).toHaveLength(0);
    const segs = buildTimeSharesBar({ kind: 'shares', shares: { gen: 1, prefill: 0, wait: 0, queue: 0 } }, 0, 100);
    expect(segs).toHaveLength(1);
  });
  it('idle → один нейтральный сегмент на всю ширину', () => {
    const segs = buildTimeSharesBar({ kind: 'idle' }, 0, 100);
    expect(segs).toHaveLength(1);
    expect(segs[0].x).toBe(0);
    expect(segs[0].w).toBeCloseTo(100, 6);
  });
  it('wait = null (базы шага нет) — сегмента «ждёт соседа» нет, остальные дают всю ширину', () => {
    const shares: TimeShares = { gen: 0.7, prefill: 0.2, wait: null, queue: 0.1 };
    const segs = buildTimeSharesBar({ kind: 'shares', shares }, 0, 100);
    expect(segs).toHaveLength(3);
    expect(segs[0].w).toBeCloseTo(70, 6);
    expect(segs[1].w).toBeCloseTo(20, 6);
    expect(segs[2].w).toBeCloseTo(10, 6);
    expect(segs.reduce((a, s) => a + s.w, 0)).toBeCloseTo(100, 6);
  });
});

describe('avgTimeSharesOf: средние доли за окно (легенда без считывания)', () => {
  it('среднее по интервалам с долями; break/idle не входят; без долей → null', () => {
    const base: TimeShares = { gen: 0.5, prefill: 0.25, wait: 0.15, queue: 0.1 };
    const intervals = [
      mkIt(0, 1, 10, null, { kind: 'shares', shares: base }),
      mkIt(1, 2, 10, null, { kind: 'shares', shares: { gen: 0.7, prefill: 0.1, wait: 0.1, queue: 0.1 } }),
      mkIt(2, 3, null, null, { kind: 'break' }),   // без долей — не входит
      mkIt(3, 4, null, null, { kind: 'idle' }),     // простой — не входит
    ];
    const avg = avgTimeSharesOf(intervals);
    expect(avg!.gen).toBeCloseTo(0.6, 6);
    expect(avgTimeSharesOf([mkIt(0, 1, null, null, { kind: 'break' })])).toBeNull();
  });
  it('«ждёт соседа» не выделяется (wait = null) — средняя доля тоже null, не ноль', () => {
    const intervals = [
      mkIt(0, 1, 10, null, { kind: 'shares', shares: { gen: 0.7, prefill: 0.2, wait: null, queue: 0.1 } }),
      mkIt(1, 2, 10, null, { kind: 'shares', shares: { gen: 0.5, prefill: 0.4, wait: null, queue: 0.1 } }),
    ];
    const avg = avgTimeSharesOf(intervals);
    expect(avg!.wait).toBeNull();
    expect(avg!.gen).toBeCloseTo(0.6, 6);
  });
});

describe('timeSharesAriaLabel: SVG «Куда уходит время» обновляется на hover', () => {
  it('базовый: окно; без hover — без интервала', () => {
    expect(timeSharesAriaLabel('15m', null, null)).toBe('Куда уходит время агентов за 15 минут');
  });
  it('hover: доли интервала в %; break — «движок не отвечал»; idle — «простой»', () => {
    const label = timeSharesAriaLabel('15m', '14:32', { kind: 'shares', shares: { gen: 0.45, prefill: 0.2, wait: 0.3, queue: 0.05 } });
    expect(label).toContain('интервал 14:32');
    expect(label).toContain('генерирует 45 %');
    expect(label).toContain('читает промпт 20 %');
    expect(label).toContain('ждёт соседа 30 %');
    expect(label).toContain('в очереди 5 %');
    expect(timeSharesAriaLabel('15m', '14:32', { kind: 'break' })).toContain('движок не отвечал');
    expect(timeSharesAriaLabel('15m', '14:32', { kind: 'idle' })).toContain('простой');
  });
  it('hover без базы шага: «ждёт соседа» — «—», а не 0 %', () => {
    const label = timeSharesAriaLabel('15m', '14:32', { kind: 'shares', shares: { gen: 0.7, prefill: 0.2, wait: null, queue: 0.1 } });
    expect(label).toContain('ждёт соседа — (нет базы шага)');
    expect(label).not.toContain('ждёт соседа 0 %');
  });
});

// === Полоса «Внешние запросы» (фича «Ферма → LLM», дизайн 8f46af1b §4) ===
// Сведение — МАКСИМУМ (пик одновременных, не сумма): мутация «максимум → сумма»
// красит тест пика. Разрыв — интервал без замеров: мутация «соединять через null»
// красит тест линии. Ноль — измерение: смесь 0 и null даёт 0, а не null.

describe('buildIntervals: external — максимум по интервалу, не сумма', () => {
  it('максимум не-null значений (два запроса подряд дают пик 1, а не 2)', () => {
    const samples = [
      sample({ t: 5_000, externalActive: 1 }),
      sample({ t: 10_000, externalActive: 1 }),
      sample({ t: 15_000, externalActive: 3 }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].external).toBe(3);
  });

  it('все точки интервала null → external null (разрыв, не ноль)', () => {
    const samples = [
      sample({ t: 5_000, externalActive: 2 }),
      sample({ t: 35_000, externalActive: null }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].external).toBe(2);
    expect(intervals[1].external).toBeNull();
  });

  it('смесь 0 и null даёт 0: ноль — измерение, а не пропуск', () => {
    const samples = [
      sample({ t: 5_000, externalActive: 0 }),
      sample({ t: 10_000, externalActive: null }),
    ];
    const intervals = buildIntervals(samples, T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].external).toBe(0);
  });

  it('интервал без точек вовсе → external null', () => {
    const intervals = buildIntervals([sample({ t: 5_000, externalActive: 1 })], T_MIN, T_MAX, INTERVAL_MS);
    expect(intervals[0].external).toBe(1);
    expect(intervals[1].external).toBeNull();
  });
});

describe('externalAxisTop: верх оси 0..верх, минимум 1', () => {
  it('0→1, 1→1, 3→3, 4→4 (дробных меток нет, шкала не схлопывается)', () => {
    expect(externalAxisTop(0)).toBe(1);
    expect(externalAxisTop(1)).toBe(1);
    expect(externalAxisTop(3)).toBe(3);
    expect(externalAxisTop(4)).toBe(4);
  });
});

describe('externalBreakRuns: СВОИ прогоны разрыва полосы (external == null)', () => {
  const mkExt = (ext: number | null): Interval =>
    ({ tStart: 0, tEnd: 1, throughput: null, perStream: null, kvUsage: null, prefix: null, ram: null,
      preemptions: null, external: ext, hasData: { prefix: false, ram: false }, timeShares: { kind: 'break' } });

  it('серия null группируется в один прогон [start, end]', () => {
    const intervals = [mkExt(1), mkExt(null), mkExt(null), mkExt(2)];
    expect(externalBreakRuns(intervals)).toEqual([[1, 2]]);
  });

  it('два раздельных разрыва → две пары; стыки не дают швов', () => {
    const intervals = [mkExt(null), mkExt(1), mkExt(null), mkExt(null), mkExt(0)];
    expect(externalBreakRuns(intervals)).toEqual([[0, 0], [2, 3]]);
  });

  it('ноль (не null) — не разрыв; чужие прогоны (perStream) на неё не влияют', () => {
    // perStream здесь null у всех — чужие perStreamBreakRuns дали бы прогон 0..4,
    // свои externalBreakRuns — пусто: серии не красят друг друга
    const intervals = [mkExt(0), mkExt(0)];
    expect(externalBreakRuns(intervals)).toEqual([]);
    expect(perStreamBreakRuns(intervals)).toEqual([[0, 1]]);
  });
});

describe('buildExternalSegments: ступенька на своей оси, null рвёт линию', () => {
  const GEOM_EXT: ChartGeom = { width: 340, height: 32, left: 0, right: 28, top: 4, bottom: 0 };
  const mkExt = (tStart: number, tEnd: number, ext: number | null): Interval =>
    ({ tStart, tEnd, throughput: null, perStream: null, kvUsage: null, prefix: null, ram: null,
      preemptions: null, external: ext, hasData: { prefix: false, ram: false }, timeShares: { kind: 'break' } });

  it('ступенька на всю клетку: две точки на интервал (левый и правый край, один y)', () => {
    // интервал на всю ширину окна: левый край — 0, правый — правый край поля
    const segs = buildExternalSegments([mkExt(0, 60_000, 1)], 0, 60_000, 1, GEOM_EXT);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toHaveLength(2);
    const [a, b] = segs[0];
    expect(a.x).toBe(0);
    expect(b.x).toBe(340 - 28);
    expect(a.y).toBe(b.y);
  });

  it('ноль лежит на оси (y = дно поля)', () => {
    const segs = buildExternalSegments([mkExt(0, 30_000, 0)], 0, 60_000, 1, GEOM_EXT);
    const y = segs[0][0].y;
    expect(y).toBeCloseTo(GEOM_EXT.height - GEOM_EXT.bottom, 6);
  });

  it('null рвёт линию: два сегмента, через пропуск не соединяются', () => {
    const segs = buildExternalSegments(
      [mkExt(0, 30_000, 1), mkExt(30_000, 60_000, null), mkExt(60_000, 90_000, 2)],
      0, 90_000, 2, GEOM_EXT,
    );
    expect(segs).toHaveLength(2);
    // правый край первого сегмента — левый край разрыва, а не правый край окна
    expect(segs[0][segs[0].length - 1].x).toBeLessThan(segs[1][0].x);
  });

  it('верх оси: значение, равное верху, — наверху поля', () => {
    const segs = buildExternalSegments([mkExt(0, 30_000, 2)], 0, 60_000, 2, GEOM_EXT);
    expect(segs[0][0].y).toBeCloseTo(GEOM_EXT.top, 6);
  });
});

describe('externalAriaLabel: подпись SVG «Внешние запросы»', () => {
  it('базовая: окно + «максимум одновременно N»', () => {
    const label = externalAriaLabel('15m', 3, null, null);
    expect(label).toContain('15 минут');
    expect(label).toContain('максимум одновременно 3');
  });

  it('hover: интервал со значением «одновременно N»', () => {
    const label = externalAriaLabel('5m', 3, '14:32', 2);
    expect(label).toContain('интервал 14:32: одновременно 2');
  });

  it('hover на разрыве (null) → «нет данных», причина не называется', () => {
    const label = externalAriaLabel('5m', 0, '14:32', null);
    expect(label).toContain('интервал 14:32: нет данных');
    expect(label).not.toContain('не привязан');
    expect(label).not.toContain('выключен');
  });
});
