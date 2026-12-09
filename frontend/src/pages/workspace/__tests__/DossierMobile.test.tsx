// П6 (фича b1bbcf43, stepRef П6): мобильный экран «История решений» — гонка поиска
// (быстрый набор: показан результат ПОСЛЕДНЕГО запроса, ответ старого отброшен
// сверкой строки запроса) и четыре состояния (данные / пусто / загрузка / ошибка
// с «Повторить»), раскрытие паспорта на месте через aria-expanded.
// Окружение — node + linkedom, как в AddProjectMobile.test.tsx: api.dossiers — мок.
//
// Мутация к гонке: убрать в DossierMobileScreen.fetchList строку
// `if (queryRef.current !== q) return;` (в .then) → тест
// «поздний ответ старого запроса отброшен» краснеет: устаревший ответ
// перезаписывает список, фильтр по текущему query съедает его — список пустеет.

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
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '' },
  history: { back: () => {} },
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function storageStub(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
vi.stubGlobal('localStorage', storageStub());
vi.stubGlobal('sessionStorage', storageStub());

// Мок api.dossiers: режимы по h.mode. 'race' — первый вызов (начальная загрузка)
// висит до явного resolve теста, второй (поиск) отвечает сразу; 'empty' / 'error' /
// 'ok' — обычный ответ. exportStatus — не-git проект: кнопки «⋮» скрыты, диалоги
// не монтируются.
const h = vi.hoisted(() => ({
  mode: 'ok' as 'race' | 'empty' | 'error' | 'ok',
  calls: [] as { file?: string }[],
  pending: [] as { resolve: (v: unknown) => void; reject: (e: unknown) => void }[],
}));
vi.mock('../../../lib/api', () => ({
  api: {
    dossiers: {
      list: (_pid: string, filter?: { file?: string }) => {
        h.calls.push(filter ?? {});
        if (h.mode === 'race' && h.calls.length === 1) {
          return new Promise((res, rej) => { h.pending.push({ resolve: res, reject: rej }); });
        }
        if (h.mode === 'error') return Promise.reject(new Error('network'));
        if (h.mode === 'empty') return Promise.resolve({ entries: [] });
        return Promise.resolve({ entries: [entryB()] });
      },
      exportStatus: () => Promise.resolve({ isGitRepo: false, sharedFolder: false, hasDossierBranch: false, autoExport: null }),
    },
    personas: { list: () => Promise.resolve([]) },
  },
}));

// Записи-образцы. A — «старый» ответ гонки: не проходит фильтр по «ab» (ни sha,
// ни текст); B — ответ последнего запроса: проходит по тексту.
function entryA() {
  return {
    id: 'a1', commitSha: 'zz99zz1234567', commitSubject: 'старый коммит', committedAt: '2026-11-01T10:00:00Z',
    sessionId: null, taskId: null, personaId: null, files: ['a.ts'], symbols: [],
    why: 'старый вариант', decisions: [], rejected: [], pitfalls: [], invariants: [],
    status: 'active', summaryFailed: false, linksStale: false, origin: 'own', importedAuthor: null,
  };
}
function entryB() {
  return {
    id: 'b1', commitSha: 'cd12ef6543210', commitSubject: 'новый коммит', committedAt: '2026-12-01T10:00:00Z',
    sessionId: null, taskId: null, personaId: null, files: ['b.ts'], symbols: [],
    why: 'Решили ab-вариант', decisions: ['решение одно'], rejected: [], pitfalls: [], invariants: [],
    status: 'active', summaryFailed: false, linksStale: false, origin: 'own', importedAuthor: null,
  };
}

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { DossierMobileScreen } = await import('../DossierHistoryPanel');

const auth = { user: { name: 'Андрей' }, isAdmin: true } as never;
const project = { id: 'p1' } as never;

let root: ReturnType<typeof createRoot> | null = null;

async function renderScreen() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(DossierMobileScreen, {
      project, auth, onBack: () => {}, onOpenChat: () => {}, onOpenTask: () => {}, onOpenCommit: () => {},
    }));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const searchInput = () => doc.querySelector('input[placeholder="sha или текст"]') as HTMLInputElement;
const bodyText = () => doc.body.textContent ?? '';

// Ввод в controlled-поле: сеттер прототипа, а не el.value (приём typeIn из AddProjectMobile.test)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  h.mode = 'ok'; h.calls = []; h.pending = [];
  (win.location as { hash: string }).hash = '';
});
// Стабы window/document не снимаем: react-dom ссылается на них в рендере каждого
// следующего теста (приём AddProjectMobile.test.tsx)
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('DossierMobileScreen — гонка поиска', () => {
  // Мутация «без сверки» (убрать `if (queryRef.current !== q) return;` в .then
  // fetchList) краснит этот тест: устаревший ответ A перезаписывает список,
  // фильтр по «ab» его не пропускает — «Ничего не найдено» вместо B.
  it('поздний ответ старого запроса отброшен', async () => {
    h.mode = 'race';
    await renderScreen();
    // Начальный запрос (query '') висит; печатаем «ab» — второй запрос отвечает сразу
    await typeIn(searchInput(), 'ab');
    expect(bodyText()).toContain('Решили ab-вариант');

    // Позже приезжает СТАРЫЙ ответ (query '') — отбрасывается сверкой строки
    await act(async () => {
      h.pending[0].resolve({ entries: [entryA()] });
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(bodyText()).toContain('Решили ab-вариант');
    expect(bodyText()).not.toContain('старый вариант');
    expect(bodyText()).not.toContain('Ничего не найдено');
  });
});

describe('DossierMobileScreen — состояния', () => {
  it('пусто — «Паспортов пока нет»', async () => {
    h.mode = 'empty';
    await renderScreen();
    expect(bodyText()).toContain('Паспортов пока нет');
  });

  it('ошибка — плитка «Повторить», повтор загружает список', async () => {
    h.mode = 'error';
    await renderScreen();
    expect(bodyText()).toContain('Не удалось загрузить историю решений');
    const retry = Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').includes('Повторить'));
    expect(retry, 'кнопки «Повторить» нет').toBeTruthy();
    h.mode = 'ok';
    await clickSettle(retry!);
    expect(bodyText()).toContain('Решили ab-вариант');
  });

  it('строка раскрывает паспорт на месте: aria-expanded и «Решили»', async () => {
    await renderScreen();
    // Строка паспорта ищется по aria-label (у «⋮» в шапке свой aria-expanded — не она)
    const row = doc.querySelector('[aria-label="Решили ab-вариант"]') as HTMLElement;
    expect(row, 'строки с aria-expanded нет').toBeTruthy();
    expect(row.getAttribute('aria-expanded')).toBe('false');
    await clickSettle(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(bodyText()).toContain('Решили');
    expect(bodyText()).toContain('решение одно');
  });
});