// Тон «лимит исчерпан» отделён от тревоги «расход опережает сброс» (задача 716c2d2b):
// исчерпание — новый чернильный нейтральный токен C.exhausted (НЕ красный) плюс явная
// подпись «Лимит исчерпан», чтобы состояние читалось без цвета. Тон считается в ОДНОМ
// месте — barTone/windowBarTone (QuotaWindow.tsx); FillBar секции оплаты и свёрнутая
// карточка зовут его, копий порогов нет.
//
// Мутация этого прогона (вывод — в отчёт задачи): exhausted в barTone вернуть к
// C.danger → тесты тона и пробы рендера краснеют.
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { C } from '../../../lib/design';
import {
  EXHAUSTED_LABEL, QuotaWindow, barTextTone, barTone, parseQuotaWindow,
  windowBarTone, windowValueTone, type QuotaWindowView,
} from '../QuotaWindow';
import { ProviderPaymentSection, type PaymentSectionSpec } from '../ProviderPaymentSection';
import { pickCompactBars } from '../compactCard';
import type { PlanForecastDto, ProviderQuotaWindow } from '../../spend/types';

const TODAY = new Date(2026, 11, 15);

describe('barTone — пороги светофора не смещены', () => {
  it('норма до 70, янтарь 70–89, красный от 90 (без флага исчерпания)', () => {
    expect(barTone(69)).toBe(C.success);
    expect(barTone(70)).toBe(C.warning);
    expect(barTone(89.9)).toBe(C.warning);
    expect(barTone(90)).toBe(C.danger);
    expect(barTone(99)).toBe(C.danger);
    // 100 без флага — по-прежнему красный: флаг решает вызывающий по точным данным
    expect(barTone(100)).toBe(C.danger);
  });

  it('исчерпание — отдельный тон, НЕ красный/жёлтый/зелёный, при любой доле', () => {
    expect(barTone(100, true)).toBe(C.exhausted);
    // флаг надёжнее доли: consumed 99.7/100 округляется до 100, но не исчерпан
    expect(barTone(100, false)).not.toBe(barTone(100, true));
    expect(barTone(42, true)).toBe(C.exhausted);
    expect(C.exhausted).not.toBe(C.danger);
    expect(C.exhausted).not.toBe(C.warning);
    expect(C.exhausted).not.toBe(C.success);
    expect(barTextTone(100, true)).toBe(C.exhausted);
  });
});

describe('тон окна — исчерпание приоритетнее уровня сервера', () => {
  it('exhausted или level=over → чернильный тон, даже при low-проценте', () => {
    expect(windowBarTone(100, 'risk', true)).toBe(C.exhausted);
    expect(windowBarTone(50, 'over')).toBe(C.exhausted);
    expect(windowValueTone(50, null, true)).toBe(C.exhausted);
    expect(windowValueTone(100, 'over')).toBe(C.exhausted);
  });

  it('без исчерпания старая семантика опережения сохранена', () => {
    expect(windowBarTone(95, 'ok')).toBe(C.danger);
    expect(windowBarTone(40, 'risk')).toBe(C.danger);
    expect(windowBarTone(40, 'warn')).toBe(C.warning);
    expect(windowValueTone(95, 'ok')).toBe(C.dangerText);
    expect(windowValueTone(50, null)).toBe(C.textHeading);
  });
});

describe('parseQuotaWindow — флаг исчерпания из точных данных', () => {
  const w = (over: Partial<ProviderQuotaWindow>): ProviderQuotaWindow => ({
    label: 'Неделя', value: '0', resetsAt: null, unit: 'percent', ...over,
  });

  it('percent: остаток 0 и отрицательный — исчерпано; 30% — нет', () => {
    const zero = parseQuotaWindow(w({ value: '0' }));
    expect(zero.exhausted).toBe(true);
    expect(zero.usedPct).toBe(100);
    const neg = parseQuotaWindow(w({ value: '-5' }));
    expect(neg.exhausted).toBe(true);
    expect(neg.usedPct).toBe(100);
    const part = parseQuotaWindow(w({ value: '30' }));
    expect(part.exhausted).toBe(false);
    expect(part.usedPct).toBe(70);
  });

  it('consumed: 100/100 — исчерпано; 99/100 — нет, хотя доля округляется до 99', () => {
    expect(parseQuotaWindow(w({ unit: 'consumed', value: '100 / 100' })).exhausted).toBe(true);
    const nearly = parseQuotaWindow(w({ unit: 'consumed', value: '99 / 100' }));
    expect(nearly.exhausted).toBe(false);
    expect(nearly.usedPct).toBe(99);
    const over = parseQuotaWindow(w({ unit: 'consumed', value: '150 / 100' }));
    expect(over.exhausted).toBe(true);
    expect(over.usedPct).toBe(100);
  });

  it('count: 5/5 — исчерпано, 4/5 — нет', () => {
    expect(parseQuotaWindow(w({ unit: 'count', value: '5 / 5' })).exhausted).toBe(true);
    expect(parseQuotaWindow(w({ unit: 'count', value: '4 / 5' })).exhausted).toBe(false);
  });
});

describe('подпись «Лимит исчерпан» — состояние читается без цвета', () => {
  const win = (over: Partial<QuotaWindowView> = {}): QuotaWindowView => ({
    label: 'Неделя', kind: 'percent', usedPct: 100, usedCount: null, totalCount: null,
    valueText: '100%', resetsAt: null, exhausted: true, forecast: null, ...over,
  });
  const render = (node: ReactElement) => renderToStaticMarkup(node);

  it('исчерпанное окно — подпись видна и заливка чернильная', () => {
    const h = render(createElement(QuotaWindow, { w: win() }));
    expect(h).toContain(EXHAUSTED_LABEL);
    expect(h).toContain('var(--c-exhausted)');
    expect(h).not.toContain('var(--c-danger)');
  });

  it('неисчерпанное окно 95% — подписи нет, заливка красная (опережение)', () => {
    const h = render(createElement(QuotaWindow, { w: win({ usedPct: 95, valueText: '95%', exhausted: false }) }));
    expect(h).not.toContain(EXHAUSTED_LABEL);
    expect(h).toContain('var(--c-danger)');
  });

  it('исчерпание с прогнозом over — строка «Окно исчерпано», подпись не дублируется', () => {
    const h = render(createElement(QuotaWindow, {
      w: win({
        forecast: {
          usedPct: 100, elapsedPct: 100, projectedPct: 100, pacePct: 100,
          level: 'over', crossingAt: null, minutesToReset: 180,
        },
      }),
    }));
    expect(h).toContain('Окно исчерпано');
    expect(h).not.toContain(EXHAUSTED_LABEL);
  });
});

describe('FillBar секции оплаты — общий тон и подпись при исчерпании лимита', () => {
  const plan = (over: Partial<PlanForecastDto>): PlanForecastDto => ({
    kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
    unit: 'money', currency: 'USD', autoRenew: false, verdict: 'ok', ...over,
  });
  const spec = (over: Partial<PaymentSectionSpec>): PaymentSectionSpec => ({
    modeKnown: true, mode: 'usage', plansKnown: true, today: TODAY, ...over,
  });
  const html = (s: PaymentSectionSpec) =>
    renderToStaticMarkup(createElement(ProviderPaymentSection, { spec: s }));

  it('остаток исчерпан — подпись «Лимит исчерпан» и чернильная заливка', () => {
    const h = html(spec({ plan: plan({ usageLimit: 50, remaining: 0, remainingSource: 'manual' }) }));
    expect(h).toContain(EXHAUSTED_LABEL);
    // Заливка, а не только подпись: внутренний span прогрессбара (width 100%)
    // закрашен чернильным тоном
    expect(h).toContain('width:100%;height:100%;background:var(--c-exhausted)');
    // Инвариант: исчерпанная полоса не красная. В мутации barTone(clamped) без флага
    // (ProviderPaymentSection.tsx:97) заливка становится var(--c-danger) → этот
    // тест краснеет. dangerText сюда не попадает: у него токен --c-danger-text
    expect(h).not.toContain('var(--c-danger)');
  });

  it('почти исчерпан (99.8%) — подписи нет: округление до 100 не выдаёт исчерпание', () => {
    const h = html(spec({ plan: plan({ usageLimit: 50, remaining: 0.1, remainingSource: 'manual' }) }));
    expect(h).not.toContain(EXHAUSTED_LABEL);
  });
});

describe('свёрнутая карточка — полоска лимита несёт флаг исчерпания', () => {
  const payment = (over: Partial<PaymentSectionSpec>): PaymentSectionSpec => ({
    modeKnown: true, mode: 'usage', plansKnown: true, today: TODAY,
    plan: {
      kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
      unit: 'money', currency: 'USD', autoRenew: false, verdict: 'ok',
      usageLimit: 50, remaining: 0, remainingSource: 'manual', limitStartDate: '2026-12-01',
    },
    ...over,
  });

  it('остаток режима расхода исчерпан → exhausted у полоски лимита', () => {
    const bars = pickCompactBars({ payment: payment({}), windows: [] });
    expect(bars[0].kind).toBe('limit');
    expect(bars[0].exhausted).toBe(true);
  });

  it('остаток есть → exhausted нет', () => {
    const bars = pickCompactBars({
      payment: payment({ plan: { ...payment({}).plan, remaining: 20 } }),
      windows: [],
    });
    expect(bars[0].exhausted).toBeFalsy();
  });
});