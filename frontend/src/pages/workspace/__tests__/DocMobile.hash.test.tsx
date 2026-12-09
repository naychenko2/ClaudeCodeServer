// П6д (R-П6 major 1, задача 4e49c997): hash-маршрут экрана «Документ».
// Сценарий вердикта: док A → ссылка на док B → закрыть. Переход внутри открытого
// экрана обязан ПЕРЕЗАПИСЫВАТЬ текущую запись истории (replaceState), а не пушить
// новую: иначе каждый переход копит запись, и единственный back() при закрытии не
// доходит до адреса до открытия — hash оставался #/doc/…, shouldHideTabbar гасил
// таббар, parseHash → null, восстановителя нет.
// Окружение — node + linkedom (приём DossierMobile.test.tsx), но с живой историей:
// запись location.hash пушит запись стека и диспатчит hashchange, replaceState
// перезаписывает текущую запись, back() возвращается на прежнюю.
//
// Мутация, красящая кейс: вернуть в эффекте DocMobileScreen ветку replaceState
// обратно на `window.location.hash = target` (push) — после закрытия hash останется
// '#/doc/docs%2Fa.md', кейс покраснеет на «hash вернулся на адрес до открытия».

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

// Мок api: корпус из двух документов (индекс — по нему resolveDocLink отличает
// ссылку на документ от ссылки на файл кода)
vi.mock('../../../lib/api', () => ({
  api: {
    docs: {
      doc: (_pid: string, path: string) => Promise.resolve({
        path, title: path, content: '# Заголовок\n\ntекст', links: [], backlinks: [],
      }),
      index: () => Promise.resolve([
        { path: 'docs/a.md', title: 'A', modified: '', size: 0, headings: [] },
        { path: 'docs/b.md', title: 'B', modified: '', size: 0, headings: [] },
      ]),
    },
    files: { fileUrl: () => '' },
  },
}));

// MarkdownViewer — стаб проводки: тап зовёт onDocLink(href) документа B.
// Сам рендер markdown не предмет теста; handleDocLink → resolveDocLink →
// onNavigate — предмет. href относительный ('b.md'): resolveDocLink резолвит его
// от docs/a.md в docs/b.md — как это делает remark для ссылок внутри корпуса
vi.mock('../../../components/MarkdownViewer', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    MarkdownViewer: (p: { onDocLink?: (href: string) => void }) =>
      React.createElement('button', {
        'data-testid': 'doc-link',
        onClick: () => p.onDocLink?.('b.md'),
      }, 'ссылка на B'),
  };
});

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { DocMobileScreen } = await import('../DocsPanel');
const { shouldHideTabbar, DOC_HASH_PREFIX } = await import('../../../lib/tabStack');

const project = { id: 'p1' } as never;

let root: { unmount: () => void; render: (el: unknown) => void } | null = null;
const navCalls: string[] = [];

// Вызывающий (WorkspacePage) держит путь в state: onNavigate = setMobileDoc(p) —
// экран перерендеривается с новым path. Здесь тот же приём
function screenEl(path: string) {
  return createElement(DocMobileScreen, {
    project,
    path,
    onBack: () => {},
    onOpenDossiers: () => {},
    onOpenFile: () => {},
    onNavigate: (p: string) => {
      navCalls.push(p);
      root!.render(screenEl(p));
    },
  });
}

async function renderDoc(path: string) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(screenEl(path));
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
  navCalls.length = 0;
  doc.body.innerHTML = '';
});
// Стабы window/document не снимаем: react-dom ссылается на них в рендере каждого
// следующего теста (приём DossierMobile.test.tsx)
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('DocMobileScreen — hash-маршрут (П6д, R-П6 major 1)', () => {
  it('переход A→B→закрыть: hash вернулся на адрес до открытия, таббар не погашен', async () => {
    const preOpen = win.location.hash;
    expect(preOpen).toBe('#/projects');
    await renderDoc('docs/a.md');
    // Пока экран открыт — hash адрес документа
    expect(win.location.hash).toBe(`${DOC_HASH_PREFIX}${encodeURIComponent('docs/a.md')}`);
    // Переход по ссылке внутри документа (стаб MarkdownViewer → onDocLink)
    const link = doc.querySelector('[data-testid="doc-link"]') as HTMLElement | null;
    expect(link, 'ссылки в документе нет').not.toBeNull();
    await clickSettle(link!);
    expect(navCalls, 'onNavigate не вызван').toEqual(['docs/b.md']);
    expect(win.location.hash).toBe(`${DOC_HASH_PREFIX}${encodeURIComponent('docs/b.md')}`);
    // Закрытие: вызывающий снимает экран (mobileDoc → null) — размонтирование
    await act(async () => {
      root!.unmount();
      root = null;
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    // Инвариант: экран закрыт → hash вернулся на адрес до открытия. С push-переходом
    // здесь остался бы '#/doc/docs%2Fa.md' (back() снял бы только одну запись)
    expect(win.location.hash, `hash не вернулся на адрес до открытия (${win.location.hash})`).toBe(preOpen);
    expect(shouldHideTabbar(win.location.hash), 'таббар погашен чужим hash').toBe(false);
  });
});