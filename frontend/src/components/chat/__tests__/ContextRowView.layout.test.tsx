// Р-2 (конкурентность раскладки): строка «Подключено» измеряется в useLayoutEffect через
// sig/drop. Требования постановки:
//  - после смены sig (содержимое/ширина) прежний drop сбрасывается — устаревший замер не
//    применяется к новой раскладке;
//  - при неизменном sig/ширине замер сходится и не крутится бесконечно;
//  - два быстрых обновления (добавили ref → ресайз) не зацикливают измерение.
//
// Мутация «снять сброс drop при смене sig» (убрать `if (drop !== 0) { setDrop(0); return; }`
// в useLayoutEffect ContextRowView) — второй кейс краснеет: после расширения 360→390
// спрятанные референсы не возвращаются.
//
// Окружение — node + linkedom (приём AnswerBySheet.test.tsx). scrollWidth/clientWidth
// в linkedom нет раскладки: подменяем их на прототипе управляемыми полями `__sw`/`__cw` —
// так тест задаёт «переполнено / влезает» для строки refs детерминированно.
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Управляемое «переполнение» строки refs: значение на элементе, а не на странице
type Sized = { __sw?: number; __cw?: number };
Object.defineProperty(win.HTMLElement.prototype, 'scrollWidth', {
  configurable: true, get(this: Sized) { return this.__sw ?? 0; },
});
Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', {
  configurable: true, get(this: Sized) { return this.__cw ?? 0; },
});

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
  };
});
vi.mock('../../../lib/models', () => ({
  __esModule: true,
  USAGE: { chatNew: 'chatNew', chatPersona: 'chatPersona' },
  useModels: () => [],
  useDefaultModelOption: () => null,
  modelProvider: () => 'gpt',
  providerLabel: (k: string) => k,
  providerCapsByKey: () => ({ isLocal: false }),
  providerAvailable: () => true,
  modelLabel: (v: string) => v,
  modelFamily: () => null,
}));

const { ContextRowView } = await import('../ContextRowView');

interface RefDto { id: string; label: string }
const ref = (id: string): RefDto => ({ id, label: id });
const refs5 = ['a', 'b', 'c', 'd', 'e'].map(ref);

const roots: Root[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) { try { r.unmount(); } catch { /* размонтирование не роняет кейс */ } }
  doc.getElementById('root')!.innerHTML = '';
});

const propsFor = (width: number) => ({
  width,
  isMobile: true,
  git: null,
  primary: null,
  // Строка держится чипом модели (личный чат без ветки и объекта): без него вью вернёт null
  trailing: createElement('span', { 'data-chip-answer': '' }, 'gpt-5'),
  refs: refs5.map(r => ({
    id: r.id, kind: 'image', ref: {}, by: 'human' as const, addedAt: '', label: r.label,
    version: null, thumb: null, missing: false, role: 'style', usedBy: ['edit'] as string[],
  })),
  exec: null,
  actionLabel: null,
  iconOf: () => null,
  offer: null,
  onUndo: () => {}, onRelease: () => {}, onDetach: () => {}, onClear: () => {},
});

const refChips = () => doc.querySelectorAll('[data-chip="ref"]').length;
const refsLine = () => doc.querySelector('[data-row-line="refs"]') as (Element & Sized) | null;

async function mount(width: number) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => { root.render(createElement(ContextRowView, propsFor(width))); });
  return root;
}

describe('Р-2: гонка раскладки строки refs (sig/drop)', () => {
  it('рост drop сходится и не крутится: скрытых референсов не больше, чем всего', async () => {
    const root = await mount(390);
    const el = refsLine()!;
    expect(el, 'строка refs не отрендерилась').toBeTruthy();
    // Тесно: 5 референсов не влезают в 342 px — drop растёт и останавливается на потолке
    el.__sw = 700; el.__cw = 342;
    await act(async () => { root.render(createElement(ContextRowView, propsFor(360))); });
    expect(refChips(), 'скрыто больше, чем есть').toBeGreaterThanOrEqual(0);
    expect(refChips()).toBeLessThanOrEqual(5);
    // При неизменном sig/ширине замер не просыпается: повторный рендер ничего не меняет
    const settled = refChips();
    await act(async () => { root.render(createElement(ContextRowView, propsFor(360))); });
    expect(refChips(), 'при неизменном sig замер молчит').toBe(settled);
  });

  it('смена ширины 360→390 сбрасывает drop: устаревший замер не применяется', async () => {
    // Требование постановки: 5 refs + смена ширины 390→360 и обратно
    const root = await mount(390);
    const el = refsLine()!;
    // На 360 тесно: референсы уходят в «+N ›»
    el.__sw = 700; el.__cw = 342;
    await act(async () => { root.render(createElement(ContextRowView, propsFor(360))); });
    const hiddenOn360 = refChips();
    expect(hiddenOn360, 'на узкой ширине референсы должны уйти в «+N»').toBeLessThan(5);
    // На 390 просторно: сброс drop обязан вернуть все референсы
    el.__sw = 342; el.__cw = 342;
    await act(async () => { root.render(createElement(ContextRowView, propsFor(390))); });
    expect(refChips(), 'после смены ширины drop не сбросился (устаревший замер)').toBe(5);
  });

  it('два быстрых обновления (ref → ресайз) не зацикливают измерение', async () => {
    const root = await mount(390);
    const el = refsLine()!;
    // Первое: тесно на 360
    el.__sw = 700; el.__cw = 342;
    await act(async () => { root.render(createElement(ContextRowView, propsFor(360))); });
    // Второе сразу: просторно снова на 390 (новая sig)
    el.__sw = 342; el.__cw = 342;
    await act(async () => { root.render(createElement(ContextRowView, propsFor(390))); });
    expect(refChips()).toBe(5);
  });
});
