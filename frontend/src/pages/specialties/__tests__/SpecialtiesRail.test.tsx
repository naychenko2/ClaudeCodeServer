// Шаг G волны personas-rail (макет М1 docs/mockups/personas-rail/proposal.md):
// десктопный рельс специальностей — панель `specialtiesList` на PanelZone
// (стор specialtiesPanels, дефолт «открыта при чистом localStorage»), строка —
// ui/ListRow, шапка панели: чип области, поиск 24, фильтр 24 (поповер «Все /
// Встроенные / Свои», точка C.accent при активном), «+» только у admin,
// «Показать ещё N» после 8 строк. Меню строки и И1 (действия — только admin),
// гонка «Дублировать» — отдельным блоком.
//
// Окружение — fakeDom (как у SpecialtiesStudioPage.test): window/document,
// порталы Menu/Modal живут в document.body. Дополнительно застаблены:
// localStorage (стор зон читает его при импорте), requestAnimationFrame
// (панельная анимация), ResizeObserver, DOMRect (якоря меню ListRow).
//
// Мутации, на которых краснеют кейсы:
// — defaultZones стора specialtiesPanels свёрнут (панель по дефолту закрыта)
//   → краснеет ровно кейс «панель открыта при чистом localStorage»;
// — снята проверка isAdmin в меню/«⋮»/«+» → краснеет кейс прав не-админа;
// — снят busy-гейт «Дублировать» → краснеет кейс гонки (два вызова).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

// localStorage/sessionStorage читаются модулями при импорте (panelStackState),
// до кода теста — как в DesktopWorkspace.child
const { uiRef, store } = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  (globalThis as Record<string, unknown>).sessionStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {},
    key: () => null, get length() { return 0; },
  } as Storage;
  return { uiRef: { isMobile: false, role: 'admin' as string }, store };
});

vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => uiRef.isMobile };
});
vi.mock('../../../lib/defaultPersona', () => ({
  useMe: () => ({ role: uiRef.role, loaded: true }),
}));
vi.mock('../../../lib/personas', () => ({
  usePersonas: () => [],
  bumpPersonas: () => {},
}));
// lib/specialties застаблен ПОЛНОСТЬЮ: RoleAvatar берёт отсюда roleAvatarUrl/
// roleIconName, иначе мок «съест» и их
vi.mock('../../../lib/specialties', () => ({
  getPromptSectionsCatalog: () => null,
  loadPromptSectionsCatalog: async () => null,
  roleColorKey: (c: { color?: string } | null | undefined) => c?.color || 'brown',
  roleAvatarUrl: (k: string) => `/assets/specialties/${k}.jpg`,
  roleIconName: (c: { icon?: string } | null | undefined) => c?.icon || 'circle',
  specialtyOf: (p: { specialtyKey?: string | null; specialty?: string | null }) =>
    p.specialtyKey ?? p.specialty ?? 'none',
}));
vi.mock('../../../components/specialties/RoleBindingsBlock', () => ({
  RoleBindingsBlock: () => createElement('div', { 'data-testid': 'bindings-block-stub' }),
}));
vi.mock('../../../components/specialties/RolePeopleSlice', () => ({
  RolePeopleSlice: () => createElement('div', { 'data-testid': 'people-slice-stub' }),
}));
vi.mock('../../../lib/api', () => ({
  api: {
    specialties: {
      list: vi.fn(), createCustom: vi.fn(), updateCustom: vi.fn(), deleteCustom: vi.fn(),
    },
  },
}));
vi.mock('../specialtyAvatarApi', () => ({
  specialtyAvatarUrl: (k: string, f: string) => `/api/specialties/${k}/avatar?access_token=t&v=${f}`,
  specialtyAvatarOriginalUrl: (k: string) => `/api/specialties/${k}/avatar/original?access_token=t`,
  specialtyAvatarCandidateUrl: (k: string, f: string) =>
    `/api/specialties/${k}/avatar/candidate/${encodeURIComponent(f)}?access_token=t`,
  uploadSpecialtyAvatar: vi.fn(),
  recropSpecialtyAvatar: vi.fn(),
  generateSpecialtyAvatarCandidates: vi.fn(),
  selectSpecialtyAvatar: vi.fn(),
  resetSpecialtyAvatar: vi.fn(),
}));

const { installFakeDom, mount, reactProps, findNodeByAttr, uninstallFakeDom, textNodes } =
  await import('../../../components/chat/__tests__/fakeDom');
const { api } = await import('../../../lib/api');
const { SpecialtiesStudioPage } = await import('../SpecialtiesStudioPage');

// Каталог как GET /api/specialties: «Не задана» (в витрине скрыта), встроенная
// роль и своя запись реестра с базой
const LIST = [
  { key: 'none', label: 'Без специальности', executorFamily: false, template: null },
  {
    key: 'designer', label: 'Дизайнер', description: 'Делает макеты',
    executorFamily: false, template: null, icon: 'pen', color: 'blue',
  },
  {
    key: 'myEditor', label: 'Мой редактор', description: 'Своя запись реестра',
    executorFamily: false, template: null, custom: true, base: 'designer',
  },
];
// Для «Показать ещё»: 2 из LIST + 9 встроенных = 11 строк при лимите 8
const BIG_LIST = [
  ...LIST,
  ...Array.from({ length: 9 }, (_, i) => ({
    key: `built${i + 1}`, label: `Роль ${i + 1}`,
    executorFamily: false, template: null,
  })),
];

type WalkNode = {
  nodeType: number;
  nodeName: string;
  childNodes: WalkNode[];
  getAttribute(n: string): string | null;
};

function bodyRoot(): WalkNode {
  return (globalThis as unknown as { document: { body: WalkNode } }).document.body;
}

function collect(testid: string, from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

function rowKey(node: WalkNode): string | null {
  return node.getAttribute('data-key');
}

// Строки каталога-панели: обёртка specialty-row → внутри list-row примитива
function rows(container: WalkNode): WalkNode[] {
  return collect('specialty-row', container);
}

function allText(node: WalkNode): string {
  return textNodes(node as never).join('');
}

// Все BUTTON-узлы поддерева
function buttons(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1) {
      if (x.nodeName === 'BUTTON') out.push(x);
      for (const c of x.childNodes) walk(c);
    }
  };
  walk(from);
  return out;
}

// Кнопка меню по подписи. Точное совпадение ИЛИ подпись с хвостом-подсказкой
// горячих клавиш (MenuItem печатает hint отдельным span'ом: «Переименовать» +
// «F2» сливаются в один текст). Хвост «как свою» подсказкой не считается —
// «Дублировать» и «Дублировать как свою» не путаются
function buttonByText(from: WalkNode, text: string): WalkNode | null {
  return buttons(from).find(b => {
    const t = allText(b).trim();
    if (t === text) return true;
    return t.startsWith(text) && /^(F2|Del)$/.test(t.slice(text.length));
  }) ?? null;
}

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function click(node: WalkNode) {
  // Строка-обёртка specialty-row клика не имеет — клик зовёт внутренний
  // list-row (на десктопе строку рисует примитив); мобильная строка — сама
  // кнопка со своим onClick
  let target = node;
  let props = reactProps(target as never);
  if (!props?.onClick) {
    const inner = collect('list-row', node)[0];
    if (inner) { target = inner; props = reactProps(target as never); }
  }
  await act(async () => { (props?.onClick as () => void)?.(); });
  await flush();
}

// Кнопка-иконка ищется по aria-label (у IconButton нет data-testid)
function iconButton(container: WalkNode, label: string): WalkNode | null {
  return findNodeByAttr(container as never, 'aria-label', label);
}

let roots: { unmount: () => void }[] = [];

// Глобальные стабы среды: rAF синхронно (анимация панели), ResizeObserver
// (замеры высот), DOMRect (якоря меню ListRow)
function stubGlobals() {
  const g = globalThis as Record<string, unknown>;
  const win = (g as { window?: Record<string, unknown> }).window;
  if (win) {
    win.innerWidth = 1280;
    win.innerHeight = 800;
  }
  // Правая зона PanelZone пишет CSS-переменные FAB в document.documentElement
  const doc = g.document as { documentElement?: unknown } | undefined;
  if (doc && doc.documentElement == null) {
    doc.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
  }
  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
    g.cancelAnimationFrame = () => {};
  }
  if (typeof g.ResizeObserver !== 'function') {
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  if (typeof g.DOMRect !== 'function') {
    g.DOMRect = class DOMRect {
      x: number; y: number; width: number; height: number;
      left: number; top: number; right: number; bottom: number;
      constructor(x = 0, y = 0, w = 0, h = 0) {
        this.x = x; this.y = y; this.width = w; this.height = h;
        this.left = x; this.top = y; this.right = x + w; this.bottom = y + h;
      }
    };
  }
}

async function mountPage(props: Record<string, unknown> = {}) {
  installFakeDom();
  stubGlobals();
  const m = mount(createElement(SpecialtiesStudioPage, props));
  roots.push(m.root);
  await flush();
  return { container: m.container as unknown as WalkNode };
}

// Тесты не зависят от дефолтной открытости панели (мутация «свернуть панель
// по дефолту» в сторе specialtiesPanels краснит РОВНО кейс c1): панель
// закрыта — откроется кликом по кнопке рельса, открыта — как есть
async function mountRail(props: Record<string, unknown> = {}) {
  const m = await mountPage(props);
  const open = findNodeByAttr(m.container as never, 'aria-label', 'Каталог специальностей');
  if (!open) {
    const railBtn = findNodeByAttr(m.container as never, 'aria-label', 'Специальности');
    expect(railBtn, 'кнопка «Специальности» на рельсе не нашлась').toBeTruthy();
    await click(railBtn!);
  }
  return m;
}

beforeEach(() => {
  uiRef.isMobile = false;
  uiRef.role = 'admin';
  vi.mocked(api.specialties.list).mockReset();
  vi.mocked(api.specialties.createCustom).mockReset();
  vi.mocked(api.specialties.updateCustom).mockReset();
  vi.mocked(api.specialties.deleteCustom).mockReset();
  vi.mocked(api.specialties.createCustom).mockResolvedValue(undefined as never);
  vi.mocked(api.specialties.updateCustom).mockResolvedValue(undefined as never);
  vi.mocked(api.specialties.deleteCustom).mockResolvedValue(undefined as never);
});
afterEach(() => {
  // Порталы (Menu в document.body, Modal) не копятся между тестами
  for (const r of roots) act(() => { r.unmount(); });
  roots = [];
  uninstallFakeDom();
});

describe('SpecialtiesRail · панель на рельсе (десктоп 1280)', () => {
  // Мутация «свернуть панель по дефолту» (defaultZones стора specialtiesPanels)
  // делает этот кейс красным: панели на рельсе нет — и якоря каталога нет
  it('specialtiesList открыта при чистом localStorage; строки — ui/ListRow', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    const panel = findNodeByAttr(container as never, 'aria-label', 'Каталог специальностей');
    expect(panel, 'панель каталога не смонтирована на рельсе').not.toBeNull();
    expect(rows(panel!).map(rowKey)).toEqual(['designer', 'myEditor']);
    // Строку рисует примитив ListRow (своя разметка строки в студии не живёт)
    expect(collect('list-row', panel!).length, 'строка не ListRow').toBe(2);
  });

  it('шапка: чип области, поиск 24, фильтр 24; «+» только у admin', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    const chip = collect('studio-area-chip', container)[0];
    expect(chip, 'чип области не на шапке').toBeTruthy();
    expect(allText(chip).trim(), 'подпись чипа').toBe('Специальности');
    expect(iconButton(container, 'Поиск по специальностям'), 'поиск не на шапке').not.toBeNull();
    expect(iconButton(container, 'Фильтр каталога'), 'фильтр не на шапке').not.toBeNull();
    // «+» — главное действие, закреплено (pinned-слот), только админу
    expect(collect('studio-create-button', container), '«+» виден не админу').toHaveLength(1);

    uiRef.role = 'user';
    const second = await mountRail();
    expect(collect('studio-create-button', second.container), '«+» виден не-админу').toHaveLength(0);
  });

  it('фильтр: поповер «Все / Встроенные / Свои»; точка при активном фильтре', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    // В покое (фильтр «Все») точки нет
    expect(collect('studio-filter-dot', container)).toHaveLength(0);

    const trigger = iconButton(container, 'Фильтр каталога')!;
    await act(async () => {
      (reactProps(trigger as never)?.onClick as (e: { currentTarget: WalkNode }) => void)?.({ currentTarget: trigger });
    });
    await flush();
    // Поповер — портал в document.body: якоря трёх значений на месте
    const body = bodyRoot();
    expect(collect('studio-filter-all', body), 'нет якоря «Все»').toHaveLength(1);
    expect(collect('studio-filter-builtin', body), 'нет якоря «Встроенные»').toHaveLength(1);
    expect(collect('studio-filter-custom', body), 'нет якоря «Свои»').toHaveLength(1);

    await click(collect('studio-filter-custom', body)[0]);
    await flush();
    // Фильтр «Свои» применён: видны только записи реестра, на иконке — точка
    expect(rows(container).map(rowKey)).toEqual(['myEditor']);
    expect(collect('studio-filter-dot', container), 'нет точки активного фильтра').toHaveLength(1);

    // Сброс: поповер снова открывается, «Все» возвращает весь каталог
    await act(async () => {
      (reactProps(trigger as never)?.onClick as (e: { currentTarget: WalkNode }) => void)?.({ currentTarget: trigger });
    });
    await flush();
    await click(collect('studio-filter-all', bodyRoot())[0]);
    await flush();
    expect(rows(container).map(rowKey)).toEqual(['designer', 'myEditor']);
    expect(collect('studio-filter-dot', container), 'точка не погасла').toHaveLength(0);
  });

  it('поиск: иконка открывает зону, фокус-поле режет список, Esc закрывает и очищает', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    // В покое поля поиска нет — оно живёт в зоне под шапкой
    expect(rows(container)).toHaveLength(2);
    const findInput = (from: WalkNode) => allInputs(from).find(i => i.getAttribute('aria-label') === 'Найти специальность');
    expect(findInput(container), 'поле поиска видно до открытия зоны').toBeUndefined();

    await click(iconButton(container, 'Поиск по специальностям')!);
    const input = findInput(container);
    expect(input, 'зона поиска не открылась').toBeTruthy();
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'редактор' } });
    });
    await flush();
    expect(rows(container).map(rowKey)).toEqual(['myEditor']);

    // Esc: зона закрывается, запрос очищен (повторное открытие — полный список)
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: { key: string }) => void)?.({ key: 'Escape' });
    });
    await flush();
    expect(findInput(container), 'Esc не закрыл зону поиска').toBeUndefined();
    await click(iconButton(container, 'Поиск по специальностям')!);
    expect(rows(container).map(rowKey)).toEqual(['designer', 'myEditor']);
  });

  it('«Показать ещё N» после 8 строк; клик раскрывает остаток', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(BIG_LIST as never);
    const { container } = await mountRail();
    expect(rows(container), 'первая порция не 8 строк').toHaveLength(8);
    const more = collect('studio-show-more', container)[0];
    expect(more, 'кнопки «Показать ещё» нет').toBeTruthy();
    expect(allText(more).trim()).toBe('Показать ещё 3');
    await click(more);
    expect(rows(container)).toHaveLength(11);
    expect(collect('studio-show-more', container), 'кнопка не исчезла после раскрытия').toHaveLength(0);
  });
});

// Меню открывается Shift+F10 по строке-фокус-стопу — тот же путь, что у «⋮»
// и правого клика (один onMenuOpen у примитива). Дёргать onMenuOpen напрямую
// нельзя: reactProps видит пропсы DOM-узла, а onMenuOpen — проп компонента
// ListRow, на его корневом div'е этого пропа нет. Хелпер поднят из describe
// «меню строки и И1» на уровень модуля: его зовут и кейсы удаления (хвосты G)
async function openMenuByKey(container: WalkNode, key: string) {
  const row = rows(container).find(r => rowKey(r) === key)!;
  const listRow = collect('list-row', row)[0];
  await act(async () => {
    (reactProps(listRow as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
      key: 'F10', shiftKey: true, target: listRow, currentTarget: listRow, preventDefault: () => {},
    });
  });
  await flush();
}

describe('SpecialtiesRail · меню строки и И1', () => {
  it('своя специальность: «Новая», «Дублировать», «Переименовать» (F2), «Удалить…» — активны', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    await openMenuByKey(container, 'myEditor');
    const body = bodyRoot();
    for (const label of ['Новая специальность', 'Дублировать', 'Переименовать', 'Удалить…']) {
      const item = buttonByText(body, label);
      expect(item, `нет пункта «${label}»`).toBeTruthy();
      expect(item!.getAttribute('aria-disabled'), `у «${label}» появился aria-disabled`).toBeNull();
    }
    // Подсказки горячих клавиш на месте (М1: F2 у переименования, Del у удаления)
    expect(allText(body)).toContain('F2');
    expect(allText(body)).toContain('Del');
  });

  it('встроенная специальность: дублировать как свою и создание активны; правка/удаление — aria-disabled', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    await openMenuByKey(container, 'designer');
    const body = bodyRoot();
    // Подзаголовок объясняет, почему часть пунктов выключена
    expect(allText(body)).toContain('Встроенная специальность');
    for (const label of ['Дублировать как свою', 'Новая специальность']) {
      const item = buttonByText(body, label);
      expect(item, `нет пункта «${label}»`).toBeTruthy();
      expect(item!.getAttribute('aria-disabled'), `у «${label}» не нужен aria-disabled`).toBeNull();
    }
    for (const label of ['Переименовать', 'Удалить…']) {
      const item = buttonByText(body, label);
      expect(item, `выключенный пункт «${label}» пропал из меню`).toBeTruthy();
      expect(item!.getAttribute('aria-disabled'), `у «${label}» нет aria-disabled="true"`).toBe('true');
    }
  });

  // Мутация «снять проверку isAdmin в меню» краснит этот кейс: «⋮» появляется
  // у не-админа, меню и F2 открываются, «+» виден
  it('не-админ: «⋮» не рисуется, меню и F2 не открываются, «+» скрыт', async () => {
    uiRef.role = 'user';
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    expect(collect('list-row-menu', container), '«⋮» рисуется не-админу').toHaveLength(0);
    const listRow = collect('list-row', container)[0];
    // Shift+F10 по строке меню не зовёт
    await act(async () => {
      (reactProps(listRow as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F10', shiftKey: true, target: listRow, currentTarget: listRow, preventDefault: () => {},
      });
    });
    await flush();
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'меню открылось не-админу').toBeNull();
    // F2 по строке-обёртке не-админу не переименовывает
    const row = rows(container)[0];
    await act(async () => {
      (reactProps(row as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F2', preventDefault: () => {},
      });
    });
    await flush();
    expect(findNodeByAttr(container as never, 'aria-label', 'Новое имя специальности'),
      'F2 открыл правку не-админу').toBeNull();
    // Del по СВОЕЙ строке не-админу не открывает диалог удаления (хвост G:
    // тест-пробел — Del и F2 под одним isAdmin-гейтом, но путь отдельный)
    const own = rows(container).find(r => rowKey(r) === 'myEditor')!;
    await act(async () => {
      (reactProps(own as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Delete', preventDefault: () => {},
      });
    });
    await flush();
    expect(allText(bodyRoot()), 'Del открыл не-админу диалог удаления')
      .not.toContain('Удалить специальность?');
    expect(api.specialties.deleteCustom).not.toHaveBeenCalled();
    // «+» скрыт
    expect(collect('studio-create-button', container)).toHaveLength(0);
  });

  it('F2 по своей строке: поле на месте, Enter — updateCustom с новым именем', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountRail();
    const row = rows(container).find(r => rowKey(r) === 'myEditor')!;
    await act(async () => {
      (reactProps(row as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F2', preventDefault: () => {},
      });
    });
    await flush();
    const input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Новое имя специальности');
    expect(input, 'инлайн-правка не открылась').toBeTruthy();
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Новый редактор' } });
    });
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Enter', preventDefault: () => {},
      });
    });
    await flush();
    expect(api.specialties.updateCustom).toHaveBeenCalledWith(
      'myEditor', expect.objectContaining({ label: 'Новый редактор', base: 'designer' }),
    );
    // Хвост G: фокус после переименования возвращается строке — поле
    // размонтировано, каталог перезагружен, фокус сел на новый фокус-стоп
    const rowAfter = rows(container).find(r => rowKey(r) === 'myEditor')!;
    const listRowAfter = collect('list-row', rowAfter)[0];
    expect((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement,
      'фокус после переименования не вернулся к строке').toBe(listRowAfter);
  });
});

describe('SpecialtiesRail · удаление (хвосты G)', () => {
  // Мутация «убрать select(null) из confirmDelete» красит РОВНО этот кейс:
  // адрес держит мёртвый ключ удалённой записи
  it('удаление выбранной записи сбрасывает выбор и адрес: onSelectKey(null)', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const onSelectKey = vi.fn();
    const { container } = await mountRail({ onSelectKey, initialKey: 'myEditor' });
    expect(findNodeByAttr(container as never, 'aria-label', 'Карточка специальности'),
      'карточка не открылась по initialKey').toBeTruthy();
    await openMenuByKey(container, 'myEditor');
    await click(buttonByText(bodyRoot(), 'Удалить…')!);
    await click(buttonByText(bodyRoot(), 'Удалить')!);
    expect(api.specialties.deleteCustom).toHaveBeenCalledWith('myEditor');
    expect(onSelectKey, 'выбор и адрес не сброшены после удаления').toHaveBeenCalledWith(null);
  });

  // Хвост G: busy-выход confirmDelete закрывает диалог — кнопка «Удалить»
  // не остаётся без отклика, пока «Дублировать» в полёте по тому же ключу
  it('busy-подтверждение: «Удалить» при полёте «Дублировать» закрывает диалог', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    // Ответ «Дублировать» не разрешается: busy-ключ занят на всё время кейса
    vi.mocked(api.specialties.createCustom).mockImplementation(() => new Promise(() => {}));
    const { container } = await mountRail();
    await openMenuByKey(container, 'myEditor');
    await click(buttonByText(bodyRoot(), 'Дублировать')!);
    // busy на месте — открываем удаление и подтверждаем
    await openMenuByKey(container, 'myEditor');
    await click(buttonByText(bodyRoot(), 'Удалить…')!);
    await click(buttonByText(bodyRoot(), 'Удалить')!);
    expect(allText(bodyRoot()), 'busy-выход не закрыл диалог').not.toContain('Удалить специальность?');
    expect(api.specialties.deleteCustom).not.toHaveBeenCalled();
  });
});

describe('SpecialtiesRail · гонка «Дублировать» (конкурентность)', () => {
  // Мутация «снять busy» делает этот кейс красным: второй клик даёт второй
  // createCustom (две записи-двойника)
  it('два «Дублировать» подряд по одной строке — ровно один createCustom', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    // Ответ не разрешается: операция остаётся в полёте на оба клика
    vi.mocked(api.specialties.createCustom).mockImplementation(() => new Promise(() => {}));
    const { container } = await mountRail();
    // Меню открывает сам тест (describe «меню строки» сюда не дотянется —
    // хелпер внутри него); путь тот же: Shift+F10 по строке-фокус-стопу
    const row = rows(container).find(r => rowKey(r) === 'myEditor')!;
    const listRow = collect('list-row', row)[0];
    await act(async () => {
      (reactProps(listRow as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F10', shiftKey: true, target: listRow, currentTarget: listRow, preventDefault: () => {},
      });
    });
    await flush();
    const dup = buttonByText(bodyRoot(), 'Дублировать');
    expect(dup, 'нет пункта «Дублировать»').toBeTruthy();
    const onClick = reactProps(dup as never)?.onClick as () => void;
    // Два клика подряд в одном кадре: busy-множество по ключу гасит повтор
    await act(async () => { onClick(); onClick(); });
    await flush();
    expect(api.specialties.createCustom).toHaveBeenCalledTimes(1);
    // Ключ копии занят первым вызовом: freeKey считает по каталогу, не по busy
    expect(api.specialties.createCustom).toHaveBeenCalledWith(
      'myEditor-copy', expect.objectContaining({ label: 'Мой редактор (копия)', base: 'designer' }),
    );
  });
});

// Все input-узлы поддерева (поле поиска ищется по aria-label)
function allInputs(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'INPUT') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}