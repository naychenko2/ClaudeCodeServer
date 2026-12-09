// Х8 · конкурентность переключателя модулей (критерий c1): два быстрых тапа —
// итог равен последнему; поздний ответ первого отбрасывается номером запроса.
// Мутация «без номера» (убрать проверку reqRef.current[key] !== mine в .then)
// краснит кейс «поздний ответ первого отброшен»: устаревший ответ запишет
// в стор значение первого тапа вместо последнего.
// Окружение — node + linkedom, как в mobileTargets.test.tsx; размеры не меряем,
// но стили строки читаются по inline-атрибуту.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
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
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Ручка PUT /api/feature-flags/{key} — отложенная: тест сам решает, когда
// ответит каждый запрос. Тост — заглушка: в linkedom DOM тоста нет.
const setMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', () => ({ api: { featureFlags: { set: setMock } } }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/toast', () => ({ showToast: toastMock }));

const { setAllFlags, getFlag, __test: flagsTest } = await import('../../../lib/featureFlags');
const { ModulesList } = await import('../ModuleHost');
const type = { id: 'x', displayName: 'X', version: '1', schemaVersion: '1', apiBase: '/api/modules/x' };

// Отложенный промис: resolve/reject из теста
type Deferred = { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
const deferred = (): Deferred => {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

async function render(el: React.ReactElement): Promise<HTMLElement> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root.render(el); });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

// Строка модуля — кнопка (вся строка — цель); в списке один модуль — один button
const rowOf = (host: HTMLElement): HTMLElement => host.querySelector('button') as HTMLElement;

beforeEach(() => {
  flagsTest.reset();
  setMock.mockReset();
  toastMock.mockReset();
});

describe('ModulesToggleMobile: гонка двух тапов', () => {
  it('поздний ответ первого отброшен — итог равен последнему тапу', async () => {
    setAllFlags({ 'module-alpha': true });
    const d1 = deferred();
    const d2 = deferred();
    setMock.mockImplementationOnce(() => d1.promise).mockImplementationOnce(() => d2.promise);

    const host = await render(createElement(ModulesList, { modules: [{ ...type, id: 'alpha', displayName: 'Альфа' }] }));
    // Тап 1: включён → выключен (запрос 1)
    await act(async () => { rowOf(host).click(); });
    // Тап 2: выключен → включён (запрос 2) — оптимистика уже показывает «включён»
    await act(async () => { rowOf(host).click(); });
    expect(rowOf(host).getAttribute('aria-pressed')).toBe('true');

    // Ответ ВТОРОГО приходит первым и применяется
    await act(async () => { d2.resolve({ values: {} }); });
    // Поздний ответ ПЕРВОГО — отбрасывается номером запроса
    await act(async () => { d1.resolve({ values: {} }); });

    // Итог равен последнему тапу: стор не тронут устаревшим ответом
    expect(getFlag('module-alpha')).toBe(true);
    expect(rowOf(host).getAttribute('aria-pressed')).toBe('true');
    expect(setMock).toHaveBeenCalledTimes(2);
    // Номера запросов разные — PUT ушёл с обоими значениями
    expect(setMock.mock.calls.map(c => c[1])).toEqual([false, true]);
  });

  it('тапы по РАЗНЫМ модулям не мешают друг другу', async () => {
    setAllFlags({ 'module-alpha': true, 'module-beta': true });
    const da = deferred();
    const db = deferred();
    setMock.mockImplementationOnce(() => da.promise).mockImplementationOnce(() => db.promise);

    const host = await render(createElement(ModulesList, {
      modules: [{ ...type, id: 'alpha', displayName: 'Альфа' }, { ...type, id: 'beta', displayName: 'Бета' }],
    }));
    const rows = Array.from(host.querySelectorAll('button')) as HTMLElement[];
    await act(async () => { rows[0].click(); });   // alpha: выключить
    await act(async () => { rows[1].click(); });   // beta: выключить
    await act(async () => { da.resolve({ values: {} }); });
    await act(async () => { db.resolve({ values: {} }); });

    // Номер запроса — по ключу: ответ по alpha не отбрасывается ответом по beta
    expect(getFlag('module-alpha')).toBe(false);
    expect(getFlag('module-beta')).toBe(false);
  });

  it('ошибка — переключатель откатывается, тост-ошибка', async () => {
    setAllFlags({ 'module-alpha': true });
    const d = deferred();
    setMock.mockImplementationOnce(() => d.promise);

    const host = await render(createElement(ModulesList, { modules: [{ ...type, id: 'alpha', displayName: 'Альфа' }] }));
    await act(async () => { rowOf(host).click(); });
    // Оптимистика: уже «выключен»
    expect(rowOf(host).getAttribute('aria-pressed')).toBe('false');
    await act(async () => { d.reject(new Error('boom')); });

    // Откат: стор не тронут, дисплей вернулся к значению стора
    expect(getFlag('module-alpha')).toBe(true);
    expect(rowOf(host).getAttribute('aria-pressed')).toBe('true');
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock.mock.calls[0][2]).toBe('error');
  });
});