// П7 (фича b1bbcf43, screens-project.md `services`): мобильный экран «Сервисы».
//   • двойной тап «Запустить» — один запуск (замок по id сервиса, inflight в PreviewView);
//   • двойной тап «Остановить» — один stop-вызов (тот же замок, хвост R-П7 94c3626f);
//   • отказ запуска — тост, замок снят (повторный тап запускает снова);
//   • ошибка списка — плитка с «Повторить» (onRefresh); пустой список — «Сервисов нет».
// Окружение — node + linkedom (приём CommitMobile.test.tsx).
//
// Мутация к «двойной тап Запустить — один вызов»: снять в PreviewView.tsx строку
// `if (inflight.current.has(svc.id)) return` в start → тест краснеет (два вызова onStart).
// Мутация к «двойной тап Остановить — один вызов»: снять аналогичную строку в stop →
// тест краснеет (два вызова onStop).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '', protocol: 'http:' },
  history: { back: () => {} },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// toast-модуль шлёт тосты через new CustomEvent(...) из глодла; без стаба это Node-событие,
// linkedom его не рассылает (приём CommitMobile.test.tsx)
vi.stubGlobal('CustomEvent', win.CustomEvent);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});
vi.stubGlobal('sessionStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});

// Вызовы onStart держат промис in-flight до явного resolve/reject теста:
// именно в этом окне живёт двойной тап
const h = vi.hoisted(() => ({
  startCalls: [] as unknown[],
  pendingStart: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  stopCalls: [] as string[],
  pendingStop: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  toasts: [] as { title?: string; body?: string }[],
}));

vi.mock('../preview/PreviewLogView', () => ({ PreviewLogView: () => null }));
vi.mock('../../lib/api', () => ({ api: {} }));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ServicesMobileList } = await import('../preview/PreviewView');
import type { ProjectService } from '../../types';

// Единственный слушатель тостов на весь прогон: showToast шлёт 'cc-local-toast' на window
const toastHandler = (e: CustomEvent) => { h.toasts.push(e.detail); };
win.addEventListener('cc-local-toast', toastHandler as EventListener);

function svc(over: Partial<ProjectService> = {}): ProjectService {
  return {
    id: 's1', name: 'Бэк', source: 'dotnet', command: 'dotnet', args: ['run'],
    cwd: null, suggestedPort: 5000, autoPort: false, saved: false,
    status: 'stopped', runningPort: null, error: null, ...over,
  };
}

let root: ReturnType<typeof createRoot> | null = null;

async function renderList(props: {
  services?: ProjectService[];
  loading?: boolean;
  error?: string | null;
  onStart?: (s: ProjectService) => void | Promise<unknown>;
  onStop?: (id: string) => void | Promise<unknown>;
  onRefresh?: () => void;
  onOpen?: (id: string) => void;
} = {}) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(ServicesMobileList, {
      services: props.services ?? [],
      loading: props.loading ?? false,
      error: props.error ?? null,
      onStart: props.onStart ?? (() => {}),
      onStop: props.onStop ?? (() => {}),
      onRefresh: props.onRefresh ?? (() => {}),
      onOpen: props.onOpen ?? (() => {}),
    }));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const btn = (aria: string) =>
  doc.querySelector(`button[aria-label="${aria}"]`) as HTMLButtonElement | null;

beforeEach(() => {
  h.startCalls = [];
  h.pendingStart.clear();
  h.stopCalls = [];
  h.pendingStop.clear();
  h.toasts = [];
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('ServicesMobileList', () => {
  it('двойной тап Запустить — один вызов', async () => {
    await renderList({
      services: [svc()],
      onStart: s => {
        h.startCalls.push(s);
        const i = h.startCalls.length - 1;
        return new Promise((res, rej) => { h.pendingStart.set(i, { resolve: res, reject: rej }); });
      },
    });
    const b = btn('Запустить: Бэк');
    expect(b, 'цель «Запустить» у остановленного сервиса есть').toBeTruthy();

    // Двойной тап до ответа: второй клик отбрасывается замком по id сервиса
    await act(async () => {
      b.click();
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.startCalls.length, 'один запуск на два тапа').toBe(1);

    // Ответ пришёл — замок снят, следующий тап снова запускает
    h.pendingStart.get(0)!.resolve(undefined);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    await act(async () => {
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.startCalls.length, 'после ответа замок снят').toBe(2);
  });

  it('двойной тап Остановить — один вызов (замок по id сервиса, хвост R-П7)', async () => {
    await renderList({
      services: [svc({ status: 'started' })],
      onStop: id => {
        h.stopCalls.push(id);
        const i = h.stopCalls.length - 1;
        return new Promise((res, rej) => { h.pendingStop.set(i, { resolve: res, reject: rej }); });
      },
    });
    const b = btn('Остановить: Бэк');
    expect(b, 'у работающего сервиса цель «Остановить» есть').toBeTruthy();

    // Двойной тап до ответа: второй клик отбрасывается замком по id сервиса
    await act(async () => {
      b.click();
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.stopCalls.length, 'один stop на два тапа').toBe(1);

    // Ответ пришёл — замок снят, следующий тап снова останавливает
    h.pendingStop.get(0)!.resolve(undefined);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    await act(async () => {
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.stopCalls.length, 'после ответа замок снят').toBe(2);
  });

  it('отказ запуска — тост, замок снят', async () => {
    await renderList({
      services: [svc()],
      onStart: s => {
        h.startCalls.push(s);
        const i = h.startCalls.length - 1;
        return new Promise((res, rej) => { h.pendingStart.set(i, { resolve: res, reject: rej }); });
      },
    });
    const b = btn('Запустить: Бэк')!;
    await act(async () => {
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    h.pendingStart.get(0)!.reject(new Error('агент не ответил'));
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(h.toasts.length, 'ошибка запуска показана тостом').toBe(1);
    // Замок снят после отказа: повторный тап доходит до onStart
    await act(async () => {
      b.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.startCalls.length).toBe(2);
    h.pendingStart.get(1)!.resolve(undefined);
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  });

  it('ошибка списка — плитка с «Повторить»', async () => {
    let refreshed = 0;
    await renderList({ error: 'Сервисы не ответили.', onRefresh: () => { refreshed++; } });
    expect(doc.body.textContent, 'причина показана').toContain('Сервисы не ответили.');
    const retry = Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').includes('Повторить'));
    expect(retry, 'кнопка «Повторить» есть').toBeTruthy();
    await act(async () => { retry!.click(); for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(refreshed).toBe(1);
  });

  it('пустой список — «Сервисов нет»', async () => {
    await renderList({ services: [] });
    expect(doc.body.textContent).toContain('Сервисов нет');
  });
});