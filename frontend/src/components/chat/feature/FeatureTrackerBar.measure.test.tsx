// Полоса трекера в уже смонтированном инстансе (дельта-ревью cb7b8737, хвост п.2
// карточки 3b7331ec): фича с planState и нулём шагов даёт truthy bar с пустыми
// segments, компонент возвращает null — в layout-эффекте hostRef.current == null,
// ни замера, ни ResizeObserver. Шаги приходят живьём (после cbc84d734 хаб «По фичам»
// пересчитывает полосу без перезагрузки), инстанс тот же — эффект обязан перезапуститься
// на появлении сегментов, иначе width остаётся 0, единица — потолок 40 px, и 40 шагов
// дают 1600 px под overflow: hidden.
//
// Окружение — node + linkedom (приём ContextRowView.layout.test.tsx): раскладки в
// linkedom нет, поэтому getBoundingClientRect контейнера задан тестом — 320 px.
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Element', win.Element);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONTAINER = 320;
Object.defineProperty(win.Element.prototype, 'getBoundingClientRect', {
  configurable: true,
  value() {
    return { width: CONTAINER, height: 4, top: 0, left: 0, right: CONTAINER, bottom: 4, x: 0, y: 0, toJSON: () => ({}) };
  },
});

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { TRACKER_UNIT_MAX, FeatureTrackerBar } = await import('./FeatureTrackerBar');
const { C } = await import('../../../lib/design');

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) { try { r.unmount(); } catch { /* размонтирование не роняет кейс */ } }
  doc.getElementById('root')!.innerHTML = '';
});

const emptyBar = { percent: 0, segments: [], inMaster: 0, masterDraw: 0 };
// 40 шагов: при неизмеренном контейнере единица = потолок 40 px → 1600 px.
const fullBar = {
  percent: 75,
  segments: [
    { key: 'accepted' as const, count: 30, color: C.success, label: 'принято' },
    { key: 'work' as const, count: 10, color: C.accent, label: 'в работе' },
  ],
  inMaster: 0,
  masterDraw: 0,
};

const barNode = () => doc.querySelector('[data-testid="tb"]');
const sumSegmentWidths = (): number => {
  let sum = 0;
  doc.querySelectorAll('[data-testid^="feature-bar-"]').forEach(el => {
    sum += parseFloat((el as HTMLElement).style.width || '0');
  });
  return sum;
};

async function mount() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  return root;
}

describe('FeatureTrackerBar: сегменты появились после монтирования', () => {
  it('монтирование без сегментов, затем 40 шагов: полоса измерена, сумма сегментов ≤ контейнера', async () => {
    const root = await mount();
    // Фича с planState и нулём шагов: bar truthy, сегментов нет — полосы в DOM нет.
    await act(async () => { root.render(createElement(FeatureTrackerBar, { bar: emptyBar, testId: 'tb' })); });
    expect(barNode(), 'без сегментов полосы быть не должно').toBeNull();
    // Шаги пришли живьём в тот же инстанс.
    await act(async () => { root.render(createElement(FeatureTrackerBar, { bar: fullBar, testId: 'tb' })); });
    expect(barNode(), 'полоса не отрендерилась').not.toBeNull();
    const sum = sumSegmentWidths();
    // При неизмеренном контейнере было бы 40 × 40 = 1600 px.
    expect(sum).toBeGreaterThan(0);
    expect(sum, `сумма сегментов ${sum}px при контейнере ${CONTAINER}px`).toBeLessThanOrEqual(CONTAINER);
    // Полоса заполняет ширину по единице с потолком, а не рисует потолок на каждый шаг.
    expect(sum).toBeLessThan(TRACKER_UNIT_MAX * 40);
  });
});
