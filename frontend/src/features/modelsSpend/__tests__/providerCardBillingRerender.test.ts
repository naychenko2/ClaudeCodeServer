// W2-К1 + Ф1: карточка квоты, получившая срез оплаты ПОСЛЕ первого рендера, и замена
// среза целиком. Раньше useIsMobile() вызывался внутри {data.billing && ...} в JSX:
// на рендере без billing хука не было, на рендере с billing он появлялся — React
// «Rendered more hooks than during the previous render» ронял не карточку, а всю
// вкладку. Теперь раскладку секции держит её собственный компонент, а срез оплаты —
// один проп: повторный ответ пересобирает карточку, прежний план не подмешивается.
//
// Мутация этого теста (вывод — в отчёт задачи): вернуть вызов useIsMobile() с верха
// ProviderCard обратно в JSX внутри секции → второй act красный: «Rendered more hooks
// than during the previous render».
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeDom, mount, textNodes, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';
import { ProviderCard, type ProviderCardData } from '../ProviderCard';
import type { PaymentSectionSpec } from '../ProviderPaymentSection';
import type { PlanForecastDto } from '../../spend/types';

const TODAY = new Date(2026, 11, 3);
const NBSP = String.fromCharCode(0xA0);

const plan = (amount: number): PlanForecastDto => ({
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount, period: 'month',
  nextPaymentDate: '2026-12-18', limit: null, autoRenew: true,
  verdict: 'ok', rateDays: 7, avgDays: 0,
});

const payment = (over: Partial<PaymentSectionSpec> = {}): PaymentSectionSpec => ({
  modeKnown: true, mode: null, plansKnown: false, plan: null, today: TODAY,
  onConfigure: () => {}, onNewPlan: () => {}, onEditPlan: () => {},
  ...over,
});

const cardData = (over: Partial<ProviderCardData> = {}): ProviderCardData => ({
  key: 'glm', name: 'GLM', color: 'gray', state: 'ready', isFree: false,
  onRetry: () => {}, windows: [], pills: [], hasExhausted: false, expandable: false,
  ...over,
});

type Node = ReturnType<typeof mount>['container'];
const joined = (c: Node): string => textNodes(c).map(t => t.trim()).filter(Boolean).join(' ').split(NBSP).join(' ');

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('карточка: срез оплаты, пришедший после первого рендера', () => {
  it('ререндер с payment не роняет карточку «more hooks» и показывает секцию', () => {
    installFakeDom();
    (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
    const { root, container } = mount(createElement(ProviderCard, { data: cardData() }));
    roots.push(root);
    // первый рендер — до среза: секции оплаты нет
    expect(joined(container), 'секции оплаты до среза быть не должно').not.toContain('Настроить оплату');

    // срез пришёл — та же карточка на том же корне, теперь с modeKnown/mode=null
    act(() => {
      root.render(createElement(ProviderCard, { data: cardData({ payment: payment() }) }));
    });
    expect(joined(container), 'срез пришёл — карточка не показала секцию').toContain('Настроить оплату');
    expect(joined(container)).toContain('Модель оплаты не выбрана');
  });
});

describe('карточка: поздний ответ планов заменяет срез, а не дополняет его', () => {
  it('новый план вытесняет прежний, ответ без плана убирает и его', () => {
    installFakeDom();
    (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
    const sub = (p: PlanForecastDto | null) => cardData({
      payment: payment({ mode: 'subscription', plansKnown: true, plan: p }),
    });
    const { root, container } = mount(createElement(ProviderCard, { data: sub(plan(10)) }));
    roots.push(root);
    expect(joined(container), 'первый срез').toContain('10 $ / мес.');

    // Пришёл более новый ответ планов: сумма другая — прежняя не остаётся
    act(() => { root.render(createElement(ProviderCard, { data: sub(plan(20)) })); });
    expect(joined(container)).toContain('20 $ / мес.');
    expect(joined(container), 'прежний план не подмешан к новому').not.toContain('10 $');

    // Ответ «плана нет» — прежняя сумма тоже уходит, карточка не клеит старый срез
    act(() => { root.render(createElement(ProviderCard, { data: sub(null) })); });
    expect(joined(container)).toContain('План не задан');
    expect(joined(container)).not.toContain('20 $');
  });
});
