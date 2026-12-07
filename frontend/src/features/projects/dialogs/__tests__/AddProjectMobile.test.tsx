// В3 (фича b1bbcf43, stepRef В3): мобильный экран «Новый проект» — single-flight на
// двойной тап «Создать», занятая папка в шторке неактивна (aria-disabled + подпись
// «уже проект»), 400 от create (папку заняли между выбором и созданием) показан
// текстом у поля папки, экран открыт и поля целы.
// Окружение — node + linkedom, как в LoginPageMobile.test.tsx: matchMedia включает
// мобильную ветку (360 ≤ 600), api.projects — мок.
//
// Мутация к «двойной тап — один запрос»: снять в create строку
// `if (submittingRef.current) return;` → тест краснеет (два вызова API).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// Ширина вьюпорта: 360 — телефонный портрет. useIsMobileModal читает matchMedia
// при mount; стаб отвечает на (max-width: Npx) по этой ширине
let viewportWidth = 360;
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? viewportWidth <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  // У linkedom нет location/history: экран пишет hash #/new-project (маршрут в
  // HIDE_TABBAR, см. lib/tabStack.ts) и зовёт history.back() при закрытии
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '' },
  history: { back: () => {} },
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document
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

// api.projects: create держит промис in-flight до явного resolve/reject теста;
// list — rootPath проектов владельца (занятые папки шторки); browseFolders — шов
// листинга каталогов (серверного эндпоинта пока нет, контракт в features/projects/api.ts)
const h = vi.hoisted(() => ({
  createCalls: [] as unknown[][],
  pending: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  projectsList: [] as { rootPath: string; name: string }[],
  folders: [] as { name: string; path: string }[],
}));
// Путь от __tests__ до src — ЧЕТЫРЕ уровня вверх (features/projects/dialogs/__tests__),
// не три: с '../../..' мок ушёл бы в несуществующий features/lib/api и не применился
vi.mock('../../../../lib/api', () => ({
  api: {
    projects: {
      create: (...args: unknown[]) => {
        h.createCalls.push(args);
        const i = h.createCalls.length - 1;
        return new Promise((res, rej) => { h.pending.set(i, { resolve: res, reject: rej }); });
      },
      list: () => Promise.resolve(h.projectsList),
      browseFolders: () => Promise.resolve(h.folders),
    },
  },
}));
// Кэш списка проектов диалогу не нужен: в тесте список занятых приходит через api.projects.list
vi.mock('../../useAllProjects', () => ({ invalidateProjectsCache: () => {} }));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM вычисляется на загрузке
// react-dom — при статическом импорте он был бы false (window ещё не stubbed)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { AddProjectDialog } = await import('../AddProjectDialog');

let root: ReturnType<typeof createRoot> | null = null;

async function renderScreen() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(AddProjectDialog, { groups: [], onSuccess: () => {}, onClose: () => {} }));
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const btnCreate = () =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('Создать')) as HTMLButtonElement | undefined;
const inputName = () => doc.querySelector('input[placeholder="Мой сайт"]') as HTMLInputElement;
const folderRow = () => doc.querySelector('button[aria-label="Выбрать папку"]') as HTMLButtonElement | undefined;
// Строки шторки ищутся по aria-label (у занятой папки он «<имя> — уже проект»)
const rowByLabel = (sub: string) =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.getAttribute('aria-label') ?? '').includes(sub)) as HTMLButtonElement | undefined;

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём typeIn из LoginPageMobile.test)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Клик + выгнать цепочку then/catch обработчика (хвост с запасом: шторка грузится
// двумя запросами подряд — list занятых и листинг каталога)
async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  h.createCalls = [];
  h.pending.clear();
  h.projectsList = [];
  h.folders = [];
  (win.location as { hash: string }).hash = '';
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('AddProjectMobile', () => {
  it('двойной тап — один запрос', async () => {
    await renderScreen();
    await typeIn(inputName(), 'Мой сайт');
    const btn = btnCreate()!;
    expect(btn.disabled, 'заполненное название — кнопка активна').toBe(false);

    // Двойной тап до ответа сервера: второй клик отбрасывается single-flight'ом
    await act(async () => {
      btn.click();
      btn.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.createCalls.length, 'двойной тап — ровно один запрос').toBe(1);
    expect(h.createCalls[0][0], 'название доехало до API').toBe('Мой сайт');

    // Отпустить запрос: успех закрывает экран (onSuccess вызван)
    await act(async () => {
      h.pending.get(0)!.resolve({ id: 'p1', name: 'Мой сайт', rootPath: '', createdAt: '', updatedAt: '' });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  });

  it('занятая папка в шторке неактивна, свободная выбирается', async () => {
    h.projectsList = [{ rootPath: '/srv/ai-home', name: 'AI Home' }];
    h.folders = [
      { name: 'AI Home', path: '/srv/ai-home' },
      { name: 'docs', path: '/srv/docs' },
    ];
    await renderScreen();
    await clickSettle(folderRow()!);

    // Занятая папка: aria-disabled=true и подпись «уже проект» — видно до отправки формы
    const occupiedRow = rowByLabel('AI Home')!;
    expect(occupiedRow.getAttribute('aria-disabled'), 'занятая папка неактивна').toBe('true');
    expect(occupiedRow.textContent, 'у занятой папки подпись «уже проект»').toContain('уже проект');

    // Свободная папка: тап кладёт путь в поле «Папка», шторка закрывается
    const freeRow = rowByLabel('docs')!;
    expect(freeRow.getAttribute('aria-disabled'), 'свободная папка активна').toBeNull();
    await clickSettle(freeRow);
    expect(doc.body.textContent, 'путь в поле «Папка»').toContain('/srv/docs');
  });

  // c3 (замена живого ui_probe — его инструмент в тулсете исполнителя нет, как в В1):
  // на 360 и 390 все интерактивные цели экрана и шторки ≥ 40 по inline-стилю
  // (приём PanelRail.touchSize.test.tsx; linkedom без раскладки, scrollWidth не мерить).
  // Правило (R-В3): цель в шторке меряется на ЖИВОМ дереве — при пустом списке
  // шторка рендерит EmptyState, строк в DOM нет, и страж «цель ≥ 40» молча пустеет.
  // Мутация «строка дерева 32»: minHeight 48 → 32 в FolderPickSheet.tsx (ROW_STYLE)
  // → этот тест краснеет.
  it('ширина 360/390: все цели ≥ 40, поле названия 44, «Создать» 48', async () => {
    // Непустой список папок: строки дерева шторки попадают в DOM и в замеры
    h.projectsList = [{ rootPath: '/srv/ai-home', name: 'AI Home' }];
    h.folders = [
      { name: 'AI Home', path: '/srv/ai-home' },
      { name: 'docs', path: '/srv/docs' },
    ];
    const num = (style: string, prop: string): number => {
      const m = new RegExp(`(?:^|;)\\s*${prop}:\\s*([\\d.]+)px`).exec(style);
      return m ? Number.parseFloat(m[1]) : 0;
    };
    for (const width of [360, 390]) {
      viewportWidth = width;
      await renderScreen();
      // Шторку открываем: её строки и кнопки меряются вместе с экраном
      await clickSettle(folderRow()!);
      // Строка дерева присутствует — замер не остаётся пустым на EmptyState
      expect(rowByLabel('docs'), `строка дерева «docs» в шторке на ширине ${width}`).toBeTruthy();
      const targets = Array.from(doc.querySelectorAll('button, input')) as HTMLElement[];
      expect(targets.length, `цели найдены на ширине ${width}`).toBeGreaterThan(5);
      for (const el of targets) {
        const attr = el.getAttribute('style') ?? '';
        const h = num(attr, 'min-height') || num(attr, 'height');
        const label = el.getAttribute('aria-label') ?? (el.textContent ?? '').slice(0, 20);
        expect(h, `высота цели ≥ 40 на ширине ${width}: ${label}; style="${attr}"`)
          .toBeGreaterThanOrEqual(40);
      }
      // Поле названия — токен FIELD.heightMobile (44), «Создать» — мобильный lg (48)
      expect(num(inputName().getAttribute('style') ?? '', 'min-height'), 'поле названия 44').toBe(44);
      expect(num(btnCreate()!.getAttribute('style') ?? '', 'min-height'), '«Создать» ≥ 48')
        .toBeGreaterThanOrEqual(48);
      await act(async () => { root?.unmount(); });
      root = null;
      doc.body.innerHTML = '';
    }
  });

  it('400 при занятой папке — текст у поля папки, экран открыт и поля целы', async () => {
    await renderScreen();
    await typeIn(inputName(), 'Мой сайт');
    await act(async () => {
      btnCreate()!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    // Отказ 400 (EnsureRootFree): папку заняли между выбором и созданием
    await act(async () => {
      const err = new Error('Эта папка уже занята проектом «AI Home». Одна папка — один проект.') as Error & { status?: number };
      err.status = 400;
      h.pending.get(0)!.reject(err);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    const errEl = Array.from(doc.querySelectorAll('span'))
      .find((s) => (s.textContent ?? '').includes('уже занята'));
    expect(errEl, 'текст 400 показан у поля папки').toBeTruthy();
    // Экран открыт, поля целы, блокировка снята — кнопка снова активна
    expect(doc.body.textContent, 'экран открыт').toContain('Новый проект');
    expect(inputName().value, 'название целое').toBe('Мой сайт');
    expect(btnCreate()!.disabled, 'после отказа кнопка активна').toBe(false);
  });
});