// Быстрое действие заголовка фичи (FeatureGroupHeader) — КУДА ведёт клик.
// Дефект Андрея 10.12: кнопка «Ключевой чат» на заголовке фичи открывала окно фичи —
// обработчик звал onOpen на все виды действия. Окружение node + linkedom (паттерн
// ChatsHubViews.test.tsx): нужны настоящие клики по кнопке, SSR-тесты (FeatureGroupHeader
// .test.ts) обработчики не исполняют.
//
// Мутация, которая обязана краснить: «вернуть onOpen на все действия» (onClick кнопки
// снова зовёт onOpen) → краснеют тесты «Ключевой чат» и «Ответить» ниже.
//
// Контракт ADR-043 П9: ключевой чат — по feature.keySessionId, а не по виду.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';

// api не нужен заголовку, но цепочка импортов (кит) может его дёрнуть при загрузке —
// безопасная заглушка (паттерн ChatsHubViews.test.tsx).
vi.mock('../../lib/api', () => {
  const stub = (): unknown => new Proxy(function () { /* noop */ }, {
    get: (_t, p) => (p === 'then' ? undefined : stub()),
    apply: () => Promise.resolve([]),
  });
  return { api: new Proxy({} as Record<string, unknown>, { get: (_t, p) => (p in _t ? _t[p as string] : stub()) }) };
});

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 1280,
  innerHeight: 800,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {},
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { FeatureGroupHeader } = await import('../FeatureGroupHeader');
type FeatureIndexFeature = import('../../types/featureIndex').FeatureIndexFeature;

// Минимальная строка фичи (та же форма, что у фикстур FeatureGroupHeader.test.ts).
function feat(over: Partial<FeatureIndexFeature> = {}): FeatureIndexFeature {
  return {
    featureId: 'f1', title: 'Фича', projectId: 'p1',
    bucket: 'running', attention: null,
    rail: [], chips: ['open'],
    stepsAccepted: 0, stepsTotal: 0, loops: 0,
    now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 0,
    ...over,
  } as FeatureIndexFeature;
}

const journal = { open: 0, openKeyChat: [] as string[] };

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function render(f: FeatureIndexFeature, over: Record<string, unknown> = {}) {
  journal.open = 0;
  journal.openKeyChat = [];
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(FeatureGroupHeader, {
      feature: f,
      expanded: false,
      onToggle: () => {},
      onOpen: () => { journal.open++; },
      onOpenKeyChat: (id: string) => { journal.openKeyChat.push(id); },
      ...over,
    }));
  });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
});

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.click(); });
}

// Кнопка быстрого действия: внутри обёртки feature-group-quick (Button рендерит <button>).
const quickButton = (host: HTMLElement) =>
  host.querySelector('[data-testid="feature-group-quick"] button') as HTMLElement | null;

describe('быстрое действие заголовка фичи: клик ведёт по виду действия', () => {
  it('«Ключевой чат» (идёт + keySessionId): клик открывает ключевой чат, страницу фичи НЕ', async () => {
    const host = await render(feat({ bucket: 'running', keySessionId: 'key-1' }));
    const btn = quickButton(host);
    expect(btn, 'кнопки «Ключевой чат» нет').toBeTruthy();
    expect(btn!.textContent).toContain('Ключевой чат');
    await click(btn);
    expect(journal.openKeyChat).toEqual(['key-1']); // чат открыт по keySessionId
    expect(journal.open).toBe(0);                    // страница фичи не открыта
  });

  it('«Ответить» (ждёт + keySessionId): ответ даётся в ключевом чате — клик открывает чат', async () => {
    const host = await render(feat({ bucket: 'attention', state: 'waiting', keySessionId: 'key-2' }));
    const btn = quickButton(host);
    expect(btn, 'кнопки «Ответить» нет').toBeTruthy();
    expect(btn!.textContent).toContain('Ответить');
    await click(btn);
    expect(journal.openKeyChat).toEqual(['key-2']);
    expect(journal.open).toBe(0);
  });

  it('«К мержу» (merge_pending): действие мержа на странице фичи — клик открывает фичу', async () => {
    const host = await render(feat({ bucket: 'attention', state: 'merge_pending' }));
    const btn = quickButton(host);
    expect(btn, 'кнопки «К мержу» нет').toBeTruthy();
    expect(btn!.textContent).toContain('К мержу');
    await click(btn);
    expect(journal.open).toBe(1);          // страница фичи открыта
    expect(journal.openKeyChat).toEqual([]); // чат не тронут
  });

  it('нет keySessionId → кнопки «Ключевой чат»/«Ответить» нет вовсе (мёртвой не рисуем)', async () => {
    const wait = await render(feat({ bucket: 'attention', state: 'waiting', keySessionId: null }));
    expect(wait.querySelector('[data-testid="feature-group-quick"]')).toBeNull();
    const run = await render(feat({ bucket: 'running', keySessionId: null }));
    expect(run.querySelector('[data-testid="feature-group-quick"]')).toBeNull();
  });

  it('onOpenKeyChat не передан → «Ответить»/«Ключевой чат» не рисуются, «К мержу» рисуется', async () => {
    const wait = await render(feat({ bucket: 'attention', state: 'waiting', keySessionId: 'key' }), { onOpenKeyChat: undefined });
    expect(wait.querySelector('[data-testid="feature-group-quick"]')).toBeNull();
    const merge = await render(feat({ bucket: 'attention', state: 'merge_pending' }), { onOpenKeyChat: undefined });
    expect(merge.querySelector('[data-testid="feature-group-quick"]')).toBeTruthy();
  });

  it('клик по телу заголовка (не по кнопке) по-прежнему открывает страницу фичи', async () => {
    const host = await render(feat({ bucket: 'running', keySessionId: 'key-1' }));
    await click(host.querySelector('[data-testid="feature-group-body"]'));
    expect(journal.open).toBe(1);
    expect(journal.openKeyChat).toEqual([]);
  });
});