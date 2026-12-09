// П6д-хвост (находка 4e49c997): hash-маршрут мобильного ридера. Тот же дефект,
// что чинили в DocMobileScreen (R-П6 major 1): переход внутри открытого экрана
// («Читать дальше» → follow) обязан ПЕРЕЗАПИСЫВАТЬ текущую запись истории
// (replaceState), а не пушить новую. Иначе каждый переход копит запись, и
// единственный back() при закрытии не доходит до адреса до открытия — hash
// оставался #/reader/…, shouldHideTabbar гасил таббар, восстановителя нет.
// Окружение — node + linkedom (приём DocMobile.hash.test.tsx), с живой историей:
// запись location.hash пушит запись стека и диспатчит hashchange, replaceState
// перезаписывает текущую запись, back() возвращается на прежнюю.
//
// Мутация, красящая кейс: вернуть в эффекте ReaderMobileScreen ветку replaceState
// обратно на `window.location.hash = target` (push) — после закрытия hash останется
// '#/reader/https%3A%2F%2Fb.example%2Fpost', кейс покраснеет на «hash вернулся на
// адрес до открытия».

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');

// ── История с живым стеком записей ──
const stack: string[] = [''];
let idx = 0;
let histState: unknown = null;
const locationStub = {
  origin: 'http://localhost:5000',
  href: 'http://localhost:5000/',
  get hash() { return stack[idx] ?? ''; },
  set hash(v: string) {
    // Присваивание hash — push новой записи (семантика браузера) + hashchange
    stack.splice(idx + 1);
    stack.push(v);
    idx = stack.length - 1;
    win.dispatchEvent(new win.Event('hashchange'));
  },
};
const historyStub = {
  get state() { return histState; },
  get length() { return stack.length; },
  back() { if (idx > 0) { idx -= 1; win.dispatchEvent(new win.Event('hashchange')); } },
  go() {},
  forward() {},
  pushState(st: unknown, _t: string, h?: string) {
    stack.splice(idx + 1);
    if (h != null) { stack.push(h); idx = stack.length - 1; }
    histState = st;
  },
  replaceState(st: unknown, _t: string, h?: string) {
    if (h != null) stack[idx] = h;
    histState = st;
  },
};

Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: locationStub,
  history: historyStub,
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function storageStub() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
vi.stubGlobal('localStorage', storageStub());
vi.stubGlobal('sessionStorage', storageStub());

// ReaderArticle — стаб проводки: сам рендер markdown не предмет теста, нужна
// только строка «Читать дальше» (footer рендерит ReaderMobileScreen)
vi.mock('../reader/ReaderArticle', () => ({
  ReaderArticle: () => null,
}));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ReaderMobileScreen } = await import('../reader/ReaderMobileScreen');
const { shouldHideTabbar, READER_HASH_PREFIX } = await import('../../../lib/tabStack');
import type { ReaderPanelActions, ReaderPanelState } from '../reader/useReaderPanel';

const URL_A = 'https://a.example/post';
const URL_B = 'https://b.example/post';

function makeState(url: string): ReaderPanelState {
  return {
    open: true,
    loading: false,
    url,
    mode: 'md',
    iframeUnavailable: false,
    // Статья с одной ссылкой — из неё строка «Читать дальше»
    page: { title: 'Статья', markdown: `текст [Следующая страница](${URL_B})` },
    error: null,
    canGoBack: false,
    expanded: false,
    bannerDismissed: true,
  };
}

let root: { unmount: () => void; render: (el: unknown) => void } | null = null;

// Вызывающий (WorkspacePage) держит url в state: actions.follow = setUrl — экран
// перерендеривается с новым state.url. Здесь тот же приём
function screenEl(url: string, actions: ReaderPanelActions) {
  return createElement(ReaderMobileScreen, { state: makeState(url), actions, onClose: () => {} });
}

async function renderReader(url: string, actions: ReaderPanelActions) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(screenEl(url, actions));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  stack.length = 0;
  stack.push('#/projects'); // адрес до открытия: не в HIDE_TABBAR
  idx = 0;
  histState = null;
  doc.body.innerHTML = '';
});
// Стабы window/document не снимаем: react-dom ссылается на них в рендере каждого
// следующего теста (приём DocMobile.hash.test.tsx)
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('ReaderMobileScreen — hash-маршрут (П6д-хвост, находка 4e49c997)', () => {
  it('открыть → «Читать дальше» → закрыть: hash вернулся на адрес до открытия, таббар не погашен', async () => {
    const preOpen = win.location.hash;
    expect(preOpen).toBe('#/projects');
    let currentUrl = URL_A;
    const actions = {
      // follow меняет url в state вызывающего — экран перерендеривается
      follow: (url: string) => {
        currentUrl = url;
        act(() => { root!.render(screenEl(url, actions)); });
      },
    } as unknown as ReaderPanelActions;
    await renderReader(URL_A, actions);
    // Пока экран открыт — hash адрес статьи
    expect(win.location.hash).toBe(`${READER_HASH_PREFIX}${encodeURIComponent(URL_A)}`);
    // Переход по строке «Читать дальше» (PressableArea с aria-label текста ссылки)
    const link = doc.querySelector(`[aria-label="Следующая страница"]`) as HTMLElement | null;
    expect(link, 'строки «Читать дальше» нет').not.toBeNull();
    await clickSettle(link!);
    expect(currentUrl, 'follow не вызван').toBe(URL_B);
    expect(win.location.hash).toBe(`${READER_HASH_PREFIX}${encodeURIComponent(URL_B)}`);
    // Закрытие: вызывающий снимает экран — размонтирование
    await act(async () => {
      root!.unmount();
      root = null;
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    // Инвариант: экран закрыт → hash вернулся на адрес до открытия. С push-переходом
    // здесь остался бы '#/reader/https%3A%2F%2Fa.example%2Fpost' (back() снял бы
    // только одну запись — ту, что запушил follow)
    expect(win.location.hash, `hash не вернулся на адрес до открытия (${win.location.hash})`).toBe(preOpen);
    expect(shouldHideTabbar(win.location.hash), 'таббар погашен чужим hash').toBe(false);
  });
});