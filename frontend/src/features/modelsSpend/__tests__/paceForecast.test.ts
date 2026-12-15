// Строка прогноза окна (Ф1, макет spend-window-forecast-alarm-2026-12): тон и вердикт
// — ТОЛЬКО из level сервера (WindowPace.LevelOf, порог 80 % серверный); порогов
// projectedPct на фронте нет. Даты строятся из ЛОКАЛЬНЫХ компонент (new Date(г, м, д, …)),
// чтобы проверка не плавала от таймзоны машины (CI — Linux, разработка — Windows).
import { describe, expect, it } from 'vitest';
import { noForecastText, paceForecastText, paceTone } from '../QuotaWindow';
import { C } from '../../../lib/design';
import type { WindowPaceInfo } from '../../spend/types';

const NBSP = String.fromCharCode(0xA0);

// Фиксированные моменты: crossingAt — 13 дек. 10:32 локального времени
const crossingAt = new Date(2026, 11, 13, 10, 32, 0).toISOString();

const pace = (over: Partial<WindowPaceInfo> = {}): WindowPaceInfo => ({
  usedPct: 64, elapsedPct: 37, projectedPct: 176, pacePct: 100,
  crossingAt, minutesToReset: 119, level: 'risk', ...over,
});

describe('paceForecastText — тон и вердикт из level сервера', () => {
  it('level=over — строка из макета (сброс, не «скоро» и не «Кончится»)', () => {
    // minutesToReset=119 → «1 ч 59 мин»; сброс — локальные 26 дек. 14:00
    const resetsAt = new Date(2026, 11, 26, 14, 0, 0).toISOString();
    const t = paceForecastText(
      pace({ level: 'over', crossingAt: null, minutesToReset: 119 }), resetsAt);
    expect(t).toBe(`Окно исчерпано — сброс через 1${NBSP}ч 59${NBSP}мин, 26 дек. 14:00`);
    expect(t).not.toContain('скоро');
    expect(t).not.toContain('Кончится');
  });

  it('level=over без сброса — только длительность до сброса', () => {
    const t = paceForecastText(pace({ level: 'over', crossingAt: null, minutesToReset: 119 }), null);
    expect(t).toBe(`Окно исчерпано — сброс через 1${NBSP}ч 59${NBSP}мин`);
  });

  it('короткая строка risk — «Кончится ≈ <дата> — на <N> раньше сброса», одна старшая единица', () => {
    // Разрыв crossingAt→сброс = ровно 13 дней → «13 д» (не «13 д 0 ч»)
    const resetsAt = new Date(2026, 11, 26, 10, 32, 0).toISOString();
    expect(paceForecastText(pace(), resetsAt, true))
      .toBe(`Кончится ≈ 13 дек. — на 13${NBSP}д раньше сброса`);
  });

  it('короткая строка risk — разрыв в часах и минутах округляется до одной единицы', () => {
    // 5 ч 40 мин → «5 ч» (старшая единица, округление вниз до целых)
    const resetsAt = new Date(2026, 11, 13, 16, 12, 0).toISOString();
    expect(paceForecastText(pace(), resetsAt, true))
      .toBe(`Кончится ≈ 13 дек. — на 5${NBSP}ч раньше сброса`);
  });

  it('полная строка risk — разрыв в двух старших единицах и темп', () => {
    // Разрыв = 12 д 23 ч 0 мин → «12 д 23 ч» (третьей единицей не печатаем)
    const resetsAt = new Date(2026, 11, 26, 9, 32, 0).toISOString();
    // Хвост строки стабилен (разрыв от фиксированных crossingAt/resetsAt); префикс
    // «Кончится ≈ <fmtReset>» зависит от текущего времени — его проверяет compactCard
    const t = paceForecastText(pace(), resetsAt);
    expect(t).toContain(`— за 12${NBSP}д 23${NBSP}ч до сброса · темп ≈ 176${NBSP}% окна`);
  });

  it('level=warn — «впритык»: коротко и полностью', () => {
    const f = pace({ level: 'warn', crossingAt: null, projectedPct: 92 });
    expect(paceForecastText(f, null, true)).toBe(`≈ 92${NBSP}% к сбросу — впритык`);
    expect(paceForecastText(f, null)).toBe(`≈ 92${NBSP}% к сбросу — впритык, запаса почти нет`);
  });

  it('level=ok — «в пределах окна», короткая и полная совпадают', () => {
    const f = pace({ level: 'ok', crossingAt: null, projectedPct: 64 });
    expect(paceForecastText(f, null, true)).toBe(`≈ 64${NBSP}% к сбросу — в пределах окна`);
    expect(paceForecastText(f, null)).toBe(`≈ 64${NBSP}% к сбросу — в пределах окна`);
  });

  it('level=risk без crossingAt — время не называем, только темп', () => {
    expect(paceForecastText(pace({ crossingAt: null, projectedPct: 95 }), null, true))
      .toBe(`темп ≈ 95${NBSP}% окна`);
  });

  it('старый бэк без level: crossingAt заполнен → строка risk; пуст — «в пределах окна»', () => {
    // Порогов projectedPct нет: вердикт старый бэк определяет наличием crossingAt
    const resetsAt = new Date(2026, 11, 26, 10, 32, 0).toISOString();
    // level снимается ПОСЛЕ разворота: иначе дефолт pace() ('risk') перезатирает undefined
    const noLevel = { ...pace(), level: undefined };
    expect(paceForecastText(noLevel, resetsAt, true))
      .toBe(`Кончится ≈ 13 дек. — на 13${NBSP}д раньше сброса`);
    const calm = { ...pace({ crossingAt: null, projectedPct: 64 }), level: undefined };
    expect(paceForecastText(calm, null, true)).toBe(`≈ 64${NBSP}% к сбросу — в пределах окна`);
  });
});

describe('noForecastText — строка «прогноза нет» без ложной причины', () => {
  it('окно со сбросом — «Прогноза пока нет — окно только началось»', () => {
    expect(noForecastText(new Date(2026, 11, 26, 14, 0, 0).toISOString()))
      .toBe('Прогноза пока нет — окно только началось');
  });

  it('окно без сброса — нейтральное «Прогноза пока нет», хвост не печатается', () => {
    // Дефект c0b257bd: хвост «— окно только началось» у окна без resetsAt вводил
    // бы в заблуждение — у окна просто нет времени сброса
    expect(noForecastText(null)).toBe('Прогноза пока нет');
  });
});

describe('paceTone — тон только из level сервера', () => {
  it('level нет или незнакомый — нейтральный тон', () => {
    expect(paceTone(undefined)).toBe(C.textMuted);
    expect(paceTone(null)).toBe(C.textMuted);
    expect(paceTone('ok')).toBe(C.textMuted);
    expect(paceTone('xyz')).toBe(C.textMuted);
  });

  it('warn — янтарь, risk — красный; over — чернильный тон исчерпания (не красный)', () => {
    expect(paceTone('warn')).toBe(C.warningText);
    expect(paceTone('risk')).toBe(C.dangerText);
    // «Окно исчерпано» — констатация факта, не тревога опережения (задача 716c2d2b):
    // тон единый с заливкой исчерпанного бегунка
    expect(paceTone('over')).toBe(C.exhausted);
    expect(paceTone('over')).not.toBe(C.dangerText);
  });
});