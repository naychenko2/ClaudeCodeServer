// Свёрнутая карточка (Ф3, макет spend-provider-card-2026-12 §«Компактный режим»,
// вариант «Г · Гибрид»). Три группы проверок:
//   1. набор полосок (критерий c3): лимит плана + самое загруженное окно; без лимита —
//      два самых загруженных; сверху более загруженная;
//   2. тон ТОЛЬКО из plan.signal.tone (критерий c4): signal=null при окне 99% даёт
//      'none' — порогов на фронте нет; рендер: risk красит кромку, точку и плитку;
//   3. кнопки свёрнутой карточки (критерий c5): только ненастроенным.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) в pickCompactBars убрать сортировку `bars.sort((a,b) => b.pct - a.pct)`
//     → «сверху более загруженная» краснеет;
// (2) в signalTone принимать любой тон (снять проверку 'risk'|'warn'|'info')
//     → «неизвестный тон — none» краснеет;
// (3) в limitBar гейт `!plan.limitStartDate` для режима расхода
//     → «расход без даты отсчёта — полосок нет» краснеет.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  pickCompactBars, pickCompactNumbers, signalGuiltyKey, signalText, signalTone,
} from '../compactCard';
import { ProviderCard, type ProviderCardData } from '../ProviderCard';
import { paceForecastText, type QuotaWindowView } from '../QuotaWindow';
import type { PaymentSectionSpec } from '../ProviderPaymentSection';
import type { PlanForecastDto, WindowPaceInfo } from '../../spend/types';

const TODAY = new Date(2026, 11, 4);
const NBSP = String.fromCharCode(0xA0);
const clean = (s: string) => s.split(NBSP).join(' ');

const win = (label: string, usedPct: number | null): QuotaWindowView => ({
  label, kind: 'percent', usedPct, usedCount: null, totalCount: null,
  valueText: usedPct === null ? 'в пределах нормы' : `${usedPct}%`,
  resetsAt: null, exhausted: false, forecast: null,
});

const plan = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 30, period: 'month',
  nextPaymentDate: '2026-12-18', autoRenew: true,
  rateDays: 7, ...over,
});

const payment = (over: Partial<PaymentSectionSpec> = {}): PaymentSectionSpec => ({
  modeKnown: true, mode: 'subscription', plansKnown: true, plan: plan(), today: TODAY,
  ...over,
});

const cardData = (over: Partial<ProviderCardData> = {}): ProviderCardData => ({
  key: 'glm', name: 'GLM', color: 'var(--c-group-0)', state: 'ready', isFree: false,
  windows: [], pills: [], hasExhausted: false, expandable: false, onRetry: () => {},
  compact: true, expanded: false, onToggleExpanded: () => {},
  ...over,
});

const html = (data: ProviderCardData): string =>
  clean(renderToStaticMarkup(createElement(ProviderCard, { data })));

describe('набор полосок (c3)', () => {
  it('план с лимитом — полоска лимита всегда плюс самое загруженное окно', () => {
    const bars = pickCompactBars({
      windows: [win('Неделя', 40), win('5 часов', 68)],
      payment: payment({ plan: plan({ limit: 60, remaining: 22 }) }),
    });
    expect(bars).toHaveLength(2);
    expect(bars.some(b => b.kind === 'limit')).toBe(true);
    expect(bars.some(b => b.kind === 'window' && b.label === '5 часов')).toBe(true);
    // Less загруженное окно (40%) в набор не попало
    expect(bars.some(b => b.kind === 'window' && b.label === 'Неделя')).toBe(false);
  });

  it('сверху более загруженная полоска', () => {
    const bars = pickCompactBars({
      windows: [win('Неделя', 40), win('5 часов', 68)],
      payment: payment({ plan: plan({ limit: 60, remaining: 22 }) }),
    });
    // лимит: (60-22)/60 = 63%; окно 68% > 63% → окно сверху
    expect(bars[0].kind).toBe('window');
    expect(bars[0].pct).toBe(68);
    expect(bars[1].kind).toBe('limit');
    expect(bars[1].pct).toBe(63);
  });

  it('без лимита — два самых загруженных окна', () => {
    const bars = pickCompactBars({
      windows: [win('Неделя', 40), win('5 часов', 68), win('Месяц', 12)],
      payment: payment({ plan: plan({ limit: null, remaining: null }) }),
    });
    expect(bars).toHaveLength(2);
    expect(bars.map(b => b.label)).toEqual(['5 часов', 'Неделя']);
    expect(bars.every(b => b.kind === 'window')).toBe(true);
  });

  it('окно без доли (в пределах нормы) в полоски не берётся', () => {
    const bars = pickCompactBars({
      windows: [win('Неделя', null), win('5 часов', 30)],
      payment: undefined,
    });
    expect(bars).toHaveLength(1);
    expect(bars[0].label).toBe('5 часов');
  });

  it('«по расходу» с usageLimit и limitStartDate — полоска лимита есть', () => {
    const bars = pickCompactBars({
      windows: [],
      payment: payment({
        mode: 'usage',
        plan: plan({ usageLimit: 100, limitStartDate: '2026-12-01', remaining: 40 }),
      }),
    });
    expect(bars).toHaveLength(1);
    expect(bars[0].kind).toBe('limit');
    expect(bars[0].pct).toBe(60);
  });

  it('«по расходу» без даты отсчёта — полосок нет (лимит периода к режиму не относится)', () => {
    const bars = pickCompactBars({
      windows: [win('Неделя', 50)],
      payment: payment({
        mode: 'usage',
        plan: plan({ usageLimit: 100, limitStartDate: null, remaining: 40 }),
      }),
    });
    expect(bars).toHaveLength(1);
    expect(bars[0].kind).toBe('window');
  });

  it('риска темпа — только у лимита с периодом (periodElapsedPct с сервера)', () => {
    const withPeriod = pickCompactBars({
      windows: [],
      payment: payment({ plan: plan({ limit: 60, remaining: 22, periodElapsedPct: 45 }) }),
    });
    expect(withPeriod[0].periodElapsedPct).toBe(45);
    expect(withPeriod[0].ariaLabel).toContain('прошло 45% периода');
    const noPeriod = pickCompactBars({
      windows: [],
      payment: payment({ plan: plan({ limit: 60, remaining: 22, periodElapsedPct: null }) }),
    });
    expect(noPeriod[0].periodElapsedPct).toBeNull();
  });
});

describe('тон сигнала — только из plan.signal.tone (c4)', () => {
  it('signal=null при окне 99% — тон none: порогов на фронте нет', () => {
    expect(signalTone(plan({ signal: null }))).toBe('none');
    expect(signalTone(plan())).toBe('none');
    expect(signalTone(null)).toBe('none');
  });

  it('тон берётся из signal.tone; неизвестный тон — none', () => {
    expect(signalTone(plan({ signal: { tone: 'risk', code: 'window_90' } }))).toBe('risk');
    expect(signalTone(plan({ signal: { tone: 'warn', code: 'window_80' } }))).toBe('warn');
    expect(signalTone(plan({ signal: { tone: 'info', code: 'no_snapshot' } }))).toBe('info');
    expect(signalTone(plan({ signal: { tone: 'huge', code: 'x' } }))).toBe('none');
  });

  it('текст сигнала по коду сервера; неизвестный код — нейтральная формулировка', () => {
    expect(signalText({ tone: 'risk', code: 'payment_overdue' })).toBe('Оплата просрочена');
    expect(signalText({ tone: 'info', code: 'no_snapshot' })).toBe('Нет снимков квоты');
    expect(signalText({ tone: 'risk', code: 'unknown_code' })).toBe('Требует внимания');
    expect(signalText(null)).toBeNull();
  });

  it('число-виновник: платёжные коды — «Оплата», eta — «Хватит до», ручной остаток — «Остаток»', () => {
    expect(signalGuiltyKey({ tone: 'risk', code: 'payment_3d' })).toBe('payment');
    expect(signalGuiltyKey({ tone: 'risk', code: 'eta_before_payment' })).toBe('eta');
    expect(signalGuiltyKey({ tone: 'warn', code: 'manual_5d' })).toBe('remaining');
    // Оконные и info-коды числа не красят
    expect(signalGuiltyKey({ tone: 'risk', code: 'window_90' })).toBeNull();
    expect(signalGuiltyKey({ tone: 'info', code: 'needs_confirmation' })).toBeNull();
    expect(signalGuiltyKey(null)).toBeNull();
  });
});

describe('строка чисел', () => {
  it('подписка — «Оплата · дата» и «Сумма»; лимит в полоску не дублируется', () => {
    const nums = pickCompactNumbers({
      windows: [win('5 часов', 68)],
      payment: payment({ plan: plan({ limit: 60, remaining: 22 }) }),
      today: TODAY,
    });
    expect(nums.map(n => n.key)).toEqual(['payment', 'amount']);
    expect(nums[0].text).toBe('18 дек.');
    expect(nums[1].text).toBe(`30${NBSP}$ / мес.`);
  });

  it('лимит не попал в полоски — «Лимит» попадает в числа', () => {
    // limit=null — лимита нет вовсе
    const noLimit = pickCompactNumbers({
      windows: [],
      payment: payment({ plan: plan({ limit: null }) }),
      today: TODAY,
    });
    expect(noLimit.map(n => n.key)).toEqual(['payment', 'amount']);
    // limit есть, но remaining=null — полоска лимита не строится, лимит уходит в числа
    const withLimit = pickCompactNumbers({
      windows: [],
      payment: payment({ plan: plan({ limit: 60, remaining: null }) }),
      today: TODAY,
    });
    expect(withLimit.map(n => n.key)).toEqual(['payment', 'amount', 'limit']);
  });

  it('«по расходу» — «Остаток» и «Хватит до»', () => {
    const nums = pickCompactNumbers({
      windows: [],
      payment: payment({
        mode: 'usage',
        plan: plan({ usageLimit: 100, limitStartDate: '2026-12-01', remaining: 40, etaDate: '2027-01-15' }),
      }),
      today: TODAY,
    });
    expect(nums.map(n => n.key)).toEqual(['remaining', 'eta']);
    expect(nums[0].text).toBe(`40${NBSP}$`);
    expect(nums[1].text).toBe('15 янв. 2027 г.');
  });

  it('«по расходу» с balance-источником и remaining=null — остаток из кошелька', () => {
    const nums = pickCompactNumbers({
      windows: [],
      payment: payment({
        mode: 'usage',
        wallet: { amount: 12.5, currency: 'USD' },
        plan: plan({ usageLimit: 100, limitStartDate: '2026-12-01', remaining: null, remainingSource: 'balance' }),
      }),
      today: TODAY,
    });
    expect(nums[0].key).toBe('remaining');
    expect(nums[0].text).toBe(`12.5${NBSP}$`);
  });

  it('без плана или до ответа настроек — чисел нет', () => {
    expect(pickCompactNumbers({ windows: [], payment: undefined, today: TODAY })).toEqual([]);
    expect(pickCompactNumbers({ windows: [], payment: payment({ modeKnown: false, mode: null, plan: null }), today: TODAY })).toEqual([]);
    expect(pickCompactNumbers({ windows: [], payment: payment({ plan: null }), today: TODAY })).toEqual([]);
  });
});

describe('сброс исчерпанных окон в компакте (Ф1)', () => {
  // +2 дня с запасом в минуту: fmtResetShort округляет вниз до минут, без запаса
  // «2д» превратилось бы в «1д 23ч» на гонке со временем
  const resetIn2Days = new Date(Date.now() + 2 * 86_400_000 + 60_000).toISOString();

  it('исчерпанное окно со сроком — «↻ 2д» под значением; сроки доходят до полоски', () => {
    const w: QuotaWindowView = { ...win('5 часов', 100), resetsAt: resetIn2Days, exhausted: true };
    const bars = pickCompactBars({ windows: [w], payment: undefined });
    expect(bars[0].resetsAt).toBe(resetIn2Days);
    expect(bars[0].exhausted).toBe(true);
    const h = html(cardData({ windows: [w] }));
    expect(h).toContain('↻ 2д');
    expect(h).toContain('Сброс ');
  });

  it('неисчерпанное окно со сроком — «↻» нет', () => {
    const w: QuotaWindowView = { ...win('5 часов', 40), resetsAt: resetIn2Days, exhausted: false };
    expect(html(cardData({ windows: [w] }))).not.toContain('↻');
  });

  it('исчерпанное окно без срока — «↻» нет', () => {
    const w: QuotaWindowView = { ...win('5 часов', 100), resetsAt: null, exhausted: true };
    expect(html(cardData({ windows: [w] }))).not.toContain('↻');
  });

  it('полоска лимита при 100% — «↻» нет (у лимита плана сброса нет)', () => {
    const h = html(cardData({
      windows: [],
      payment: payment({ plan: plan({ limit: 60, remaining: 0 }) }),
    }));
    expect(h).toContain('100%');
    expect(h).not.toContain('↻');
  });
});

describe('строка прогноза окна (П4)', () => {
  // Пересечение 14:20, сброс 17:00 — разрыв ровно 2 ч 40 мин; момент пересечения в
  // fmtReset плавает от текущего времени, поэтому проверяем стабильные куски строки
  const resetAt = '2026-12-06T17:00:00.000Z';
  const pace = (over: Partial<WindowPaceInfo> = {}): WindowPaceInfo => ({
    usedPct: 60, elapsedPct: 50, projectedPct: 135, pacePct: 100,
    crossingAt: '2026-12-06T14:20:00.000Z', minutesToReset: 160, ...over,
  });

  it('проекция ≤ 100 % — «в пределах окна»', () => {
    expect(paceForecastText(pace({ projectedPct: 64, crossingAt: null }), resetAt))
      .toBe(`≈ 64${NBSP}% к сбросу — в пределах окна`);
  });

  it('проекция > 100 % с crossingAt — время, разрыв и темп; «темп» это projectedPct, не pacePct', () => {
    const t = paceForecastText(pace(), resetAt);
    expect(t).toContain('Кончится ≈');
    expect(t).toContain(`за 2${NBSP}ч 40${NBSP}мин до сброса`);
    expect(t).toContain(`темп ≈ 135${NBSP}% окна`);
    // pacePct фикстуры — ровно 100: если форматтер возьмёт не то поле, получится
    // «темп ≈ 100 % окна»
    expect(t).not.toContain('темп ≈ 100');
  });

  it('forecast доходит до полоски окна — перенос, не пересчёт', () => {
    const f = pace();
    const w: QuotaWindowView = { ...win('5 часов', 60), forecast: f };
    const bars = pickCompactBars({ windows: [w], payment: undefined });
    expect(bars[0].forecast).toBe(f);
  });

  it('компакт: проекция > 100 % — короткая строка под шкалой (на любой ширине)', () => {
    // Даты из локальных компонент — проверка не плавает от таймзоны машины
    const crossing = new Date(2026, 11, 13, 10, 32, 0).toISOString();
    const reset = new Date(2026, 11, 26, 10, 32, 0).toISOString();
    const w: QuotaWindowView = { ...win('5 часов', 60), resetsAt: reset, forecast: pace({ crossingAt: crossing }) };
    const h = html(cardData({ windows: [w] }));
    // Голова строки обёрнута в <b> (ForecastLine) — цельной фразы в разметке нет,
    // проверяем кусками
    expect(h).toContain('Кончится ≈ 13 дек.');
    expect(h).toContain('на 13 д раньше сброса');
    // Темп в короткой строке не пишется (его показывает черта), но полная строка
    // с темпом есть в title (ответ Андрея 07.12, п.4)
    expect(h).toContain('темп ≈ 135 % окна');
  });

  it('компакт: проекция ≤ 100 % — «в пределах окна» у полоски', () => {
    const w: QuotaWindowView = { ...win('5 часов', 60), forecast: pace({ projectedPct: 64, crossingAt: null }) };
    expect(html(cardData({ windows: [w] }))).toContain('к сбросу — в пределах окна');
  });

  it('прогноза нет — строки нет', () => {
    const h = html(cardData({ windows: [win('5 часов', 60)] }));
    expect(h).toContain('60%');
    expect(h).not.toContain('к сбросу');
    expect(h).not.toContain('темп ≈');
  });

  it('полоска лимита без прогноза — строки нет', () => {
    const h = html(cardData({
      windows: [],
      payment: payment({ plan: plan({ limit: 60, remaining: 22 }) }),
    }));
    expect(h).toContain('Лимит');
    expect(h).not.toContain('к сбросу');
    expect(h).not.toContain('темп ≈');
  });
});

describe('риска «сейчас» на полоске окна (Ф1)', () => {
  // Черта — доля прошедшего окна (forecast.elapsedPct, сервер): ПЕРЕНОС, не пересчёт
  const f = (): WindowPaceInfo => ({
    usedPct: 64, elapsedPct: 37, projectedPct: 176, pacePct: 100,
    crossingAt: '2026-12-13T10:32:00.000Z', minutesToReset: 160, level: 'risk',
  });

  it('окно с прогнозом — риска в точке elapsedPct; level перенесён', () => {
    const w: QuotaWindowView = { ...win('Месяц', 64), forecast: f() };
    const bars = pickCompactBars({ windows: [w], payment: undefined });
    expect(bars[0].elapsedPct).toBe(37);
    expect(bars[0].level).toBe('risk');
    // Черта 2×14 px в точке 37 % (ElapsedTick: left:calc(37% - 1px))
    expect(html(cardData({ windows: [w] }))).toContain('left:calc(37% - 1px)');
  });

  it('окно без прогноза — риска нет (черты не рисуем)', () => {
    const w: QuotaWindowView = { ...win('Месяц', 64) };
    const bars = pickCompactBars({ windows: [w], payment: undefined });
    expect(bars[0].elapsedPct).toBeNull();
    expect(bars[0].level).toBeNull();
    const h = html(cardData({ windows: [w] }));
    expect(h).toContain('64%');
    expect(h).not.toContain('left:calc(');
  });

  it('ariaLabel окна — «…, прошло N % окна»', () => {
    const w: QuotaWindowView = { ...win('Месяц', 64), forecast: f() };
    const bars = pickCompactBars({ windows: [w], payment: undefined });
    expect(bars[0].ariaLabel).toBe('Месяц: 64%, прошло 37% окна');
  });

  it('ariaLabel окна без прогноза — без хвоста «прошло»', () => {
    const bars = pickCompactBars({ windows: [win('Месяц', 64)], payment: undefined });
    expect(bars[0].ariaLabel).toBe('Месяц: 64%');
  });
});

describe('рендер свёрнутой карточки', () => {
  it('c4: signal=null при окне 99% — кромка не красная (порогов на фронте нет)', () => {
    const h = html(cardData({
      windows: [win('5 часов', 99)],
      payment: payment({ plan: plan({ signal: null }) }),
    }));
    expect(h).toContain('99%');
    expect(h).not.toContain('inset 3px');
    expect(h).not.toContain('var(--c-danger-border)');
  });

  it('c4: signal=risk красит кромку, точку и плитку числа-виновника', () => {
    const h = html(cardData({
      windows: [],
      payment: payment({ plan: plan({ signal: { tone: 'risk', code: 'payment_3d' } }) }),
    }));
    // Кромка: inset 3 px C.danger + рамка C.dangerBorder
    expect(h).toContain('inset 3px 0 0 0 var(--c-danger)');
    expect(h).toContain('var(--c-danger-border)');
    // Плитка числа-виновника («Оплата») окрашена тоном risk
    expect(h).toContain('var(--c-danger-bg)');
    expect(h).toContain('var(--c-danger-text)');
    // Строка сигнала присутствует
    expect(h).toContain('Оплата в ближайшие 3 дня');
  });

  it('c4: signal=info кромку НЕ красит', () => {
    const h = html(cardData({
      windows: [],
      payment: payment({ plan: plan({ signal: { tone: 'info', code: 'no_snapshot' } }) }),
    }));
    expect(h).not.toContain('inset 3px');
    expect(h).toContain('Нет снимков квоты');
  });

  it('c5: mode=null + modeKnown — кнопка «Настроить оплату»', () => {
    const h = html(cardData({
      payment: payment({ mode: null, plan: null, onConfigure: () => {} }),
    }));
    expect(h).toContain('Настроить оплату');
  });

  it('c5: подписка без плана — кнопка «Задать план»', () => {
    const h = html(cardData({
      payment: payment({ mode: 'subscription', plan: null, onNewPlan: () => {} }),
    }));
    expect(h).toContain('Задать план');
  });

  it('c5: modeKnown=false (ошибка настроек) — кнопок нет', () => {
    const h = html(cardData({
      payment: payment({ modeKnown: false, mode: null, plan: null, onConfigure: () => {}, onNewPlan: () => {} }),
    }));
    expect(h).not.toContain('Настроить оплату');
    expect(h).not.toContain('Задать план');
  });

  it('c5: в свёрнутой карточке других кнопок нет (ни «Изменить», ни «Удалить», ни «Оплачено»)', () => {
    const h = html(cardData({
      payment: payment({
        plan: plan({ limit: 60, remaining: 22 }),
        onEditPlan: () => {}, onDeletePlan: () => {}, onClosePeriod: () => {},
      }),
    }));
    expect(h).not.toContain('Изменить план');
    expect(h).not.toContain('Удалить план');
    expect(h).not.toContain('Оплачено');
    expect(h).not.toContain('Изменить условия');
  });

  it('развёрнутая карточка (compact+expanded) — полная карточка с кнопкой «Свернуть»', () => {
    const h = html(cardData({
      expanded: true, expandable: true,
      pills: [{ label: 'Тариф: Max', tone: 'plain' }],
      payment: payment({ plan: plan({ limit: 60, remaining: 22 }) }),
    }));
    expect(h).toContain('Свернуть');
    expect(h).toContain('aria-expanded="true"');
    // Полная карточка — с пилюлями и секцией оплаты
    expect(h).toContain('Тариф: Max');
    expect(h).toContain('Следующая оплата');
  });
});