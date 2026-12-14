// Шаг F волны personas-rail (макет М1 docs/mockups/personas-rail/proposal.md):
// действия строки каталога персон — «⋮»/правый клик/Shift+F10 → ui/Menu
// («Новая персона», «Дублировать», «Переименовать» F2, «Удалить…» через
// DeletePersonaDialog), шапка панели (чип областей со счётчиками, поиск 24,
// «+» 24), зона поиска 32, «Показать ещё N» после 8 строк. И1: права пунктов
// — та же матрица canPersona (personaRights). Конкурентность: «Дублировать»
// busy на id; устаревший ответ переименования применяется к стору, выделение
// строки не восстанавливает.
//
// Окружение — fakeDom (как у SpecialtiesRail.test): порталы Menu живут в
// document.body, reactProps дёргает обработчики напрямую. Стабы: rAF
// (анимация панели), DOMRect (якоря меню ListRow), innerWidth/innerHeight
// (кламп попапов).
//
// Мутации, на которых краснеют кейсы:
// — снята проверка прав в меню/rightsOf (И1) → краснеет кейс читателя проекта
//   («⋮» появляется, меню и F2 открываются, «+» виден);
// — снят busy-гейт «Дублировать» → краснеет кейс гонки (два вызова create);
// — свернуть панель по дефолту в сторе зон → этот файл НЕ трогается: открытость
//   панели проверяет PersonasStudio.ssr.test (c1), здесь панель монтируется
//   напрямую в PanelShell.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ComponentProps } from 'react';
// Хвост F (стиль): импорты — в начало файла; раньше часть стояла после
// объявления типа RailProps (легальный ESM, но стиль — сверху)
import { C } from '../../../../lib/design';
import type { Persona, Project } from '../../../../types';
import type { PersonaGroup } from '../studioModel';

// Моки API/стора/тоста — до импорта панели
const m = vi.hoisted(() => ({
  create: vi.fn(), update: vi.fn(), bump: vi.fn(), toast: vi.fn(),
}));
vi.mock('../../../../lib/api', () => ({
  api: { personas: { create: m.create, update: m.update, remove: vi.fn(async () => undefined) } },
}));
vi.mock('../../../../lib/personas', () => ({
  usePersonas: () => [],
  bumpPersonas: m.bump,
}));
vi.mock('../../../../lib/toast', () => ({ showToast: m.toast }));
vi.mock('../../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => false };
});
// Аватар строки: файл не нужен, мок экономит импорт картинок
vi.mock('../../../../components/personas/PersonaAvatar', () => ({
  PersonaAvatar: () => null,
}));
// Диалог удаления — заглушка с колбэками (настоящий тянет Modal/api и живёт
// в ProjectPersonasPanel; здесь проверяется только проводка панели к нему)
vi.mock('../../../../features/personas/DeletePersonaDialog', async () => {
  const { createElement: ce } = await import('react');
  return {
    DeletePersonaDialog: (p: { persona: { id: string }; onDeleted: () => void; onCancel: () => void }) =>
      ce('div', { 'data-testid': 'delete-dialog', 'data-persona': p.persona.id },
        ce('button', { 'data-testid': 'delete-confirm', onClick: p.onDeleted }, 'Удалить'),
        ce('button', { 'data-testid': 'delete-cancel', onClick: p.onCancel }, 'Отмена')),
  };
});

const { installFakeDom, mount, reactProps, findNodeByAttr, textNodes, uninstallFakeDom } =
  await import('../../../../components/chat/__tests__/fakeDom');
const { PersonasRailPanel } = await import('../PersonasRail');
const { PanelShell } = await import('../../../../components/ui/PanelShell');

type RailProps = ComponentProps<typeof PersonasRailPanel>;

type WalkNode = {
  nodeType: number;
  nodeName: string;
  childNodes: WalkNode[];
  getAttribute(n: string): string | null;
};

function bodyRoot(): WalkNode {
  return (globalThis as unknown as { document: { body: WalkNode } }).document.body;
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

// Все input-узлы поддерева
function allInputs(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'INPUT') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

// Строки каталога: обёртка [data-persona-id] (якорь выбора строки)
function personaRows(container: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.getAttribute('data-persona-id') != null) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return out;
}

const wrapOf = (container: WalkNode, id: string): WalkNode | null =>
  personaRows(container).find(r => r.getAttribute('data-persona-id') === id) ?? null;

const listRowOf = (container: WalkNode, id: string): WalkNode | null => {
  const w = wrapOf(container, id);
  return w ? findNodeByAttr(w as never, 'data-testid', 'list-row') : null;
};

// Кнопка-иконка по aria-label (у IconButton нет data-testid)
const iconBtn = (container: WalkNode, label: string): WalkNode | null =>
  findNodeByAttr(container as never, 'aria-label', label);

// Пункт меню по точной подписи (порталы Menu — в document.body)
function buttonByText(from: WalkNode, text: string): WalkNode | null {
  return buttons(from).find(b => allText(b).trim() === text) ?? null;
}

// Выключенность кнопки — по пропсам React (паттерн fakeDom-тестов проекта:
// NewChatMobile/FeedActionsMobile читают disabled именно отсюда, не из DOM-узла)
function isDisabled(n: WalkNode): boolean {
  return reactProps(n as never)?.disabled === true;
}

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function clickNode(node: WalkNode) {
  const onClick = reactProps(node as never)?.onClick as
    ((e?: unknown) => void) | undefined;
  expect(onClick, 'у узла нет onClick').toBeTruthy();
  await act(async () => {
    onClick?.({ currentTarget: node, stopPropagation: () => {}, preventDefault: () => {} });
  });
  await flush();
}

async function clickItem(label: string) {
  const item = buttonByText(bodyRoot(), label);
  expect(item, `пункт меню «${label}» не найден`).toBeTruthy();
  await clickNode(item!);
}

// Меню строки открывается Shift+F10 по строке-фокус-стопу — тот же путь, что
// у «⋮» и правого клика (один onMenuOpen у примитива ListRow)
async function openMenuByKey(container: WalkNode, id: string) {
  const listRow = listRowOf(container, id);
  expect(listRow, `строка ${id} не найдена`).toBeTruthy();
  await act(async () => {
    (reactProps(listRow as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
      key: 'F10', shiftKey: true, target: listRow, currentTarget: listRow, preventDefault: () => {},
    });
  });
  await flush();
}

const onOpenPersona = vi.fn();
const onOpenHome = vi.fn();
const onQueryChange = vi.fn();
const onModeChange = vi.fn();
const onAreaPick = vi.fn();
const onNew = vi.fn();

function mkPersona(id: string, over: Partial<Persona> = {}): Persona {
  return {
    id, ownerId: 'me', name: 'Имя', handle: id, scope: 'global',
    avatar: { kind: 'initials' }, memoryEnabled: true,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

const P1 = mkPersona('p1', { name: 'Ольга', role: 'Ассистент', handle: 'olga' });
const P2 = mkPersona('p2', { name: 'Лев', role: 'Наставник', handle: 'lev' });
const P3 = mkPersona('p3', { name: 'Гость', role: 'Наблюдатель', handle: 'guest' });

const BASE: Omit<RailProps, 'groups'> = {
  area: 'global', project: null,
  query: '', mode: 'global', selectedId: null, homeActive: true,
  onOpenHome, onOpenPersona, onQueryChange, onModeChange,
  onNew, canCreate: true, numbers: new Map<string, number>(),
  projects: [], counts: { global: 2, team: 0, specialties: 0 }, onAreaPick,
};

function groupsOf(...personas: Persona[]): PersonaGroup[] {
  return [{ key: 'global', title: '', personas }];
}

let roots: { unmount: () => void }[] = [];

async function mountPanel(over: Partial<RailProps> = {}, personas: Persona[] = [P1, P2]) {
  installFakeDom();
  const g = globalThis as Record<string, unknown>;
  const win = g.window as Record<string, unknown>;
  win.innerWidth = 1280;
  win.innerHeight = 800;
  // rAF синхронно (анимация панели), DOMRect — якоря меню ListRow
  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
    g.cancelAnimationFrame = () => {};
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
  const props = { ...BASE, groups: groupsOf(...personas), ...over } as RailProps;
  const mounted = mount(createElement(PanelShell, { title: 'Персоны', animate: false },
    createElement(PersonasRailPanel, props)));
  roots.push(mounted.root);
  await flush();
  return { container: mounted.container as unknown as WalkNode, root: mounted.root, props };
}

// Смена пропсов того же дерева (смена области студии: хост перерисовывает панель)
async function rerender(root: { render: (el: ReturnType<typeof createElement>) => void }, props: RailProps) {
  await act(async () => {
    root.render(createElement(PanelShell, { title: 'Персоны', animate: false },
      createElement(PersonasRailPanel, props)));
  });
  await flush();
}

beforeEach(() => {
  for (const fn of [m.create, m.update, m.bump, m.toast,
    onOpenPersona, onOpenHome, onQueryChange, onModeChange, onAreaPick, onNew]) {
    fn.mockReset();
  }
  m.create.mockResolvedValue(undefined);
  m.update.mockResolvedValue(undefined);
});

afterEach(() => {
  // Порталы (Menu в document.body) не копятся между тестами
  for (const r of roots) act(() => { r.unmount(); });
  roots = [];
  uninstallFakeDom();
});

describe('F · рельс персон: меню и действия строки (М1)', () => {
  it('«⋮» после наведения включается и открывает меню из четырёх пунктов', async () => {
    const { container } = await mountPanel();
    const listRow = listRowOf(container, 'p1')!;
    // Покой: «⋮» держит место, но disabled (скрытая — не фокус-стоп, гард К1)
    const zone = findNodeByAttr(wrapOf(container, 'p1') as never, 'data-testid', 'list-row-menu');
    expect(zone, 'зоны «⋮» нет').toBeTruthy();
    const btn = buttons(zone!)[0];
    expect(isDisabled(btn), 'скрытая «⋮» осталась фокус-стопом').toBe(true);
    // Наведение — кнопка рабочая
    await act(async () => { (reactProps(listRow as never)?.onMouseEnter as () => void)?.(); });
    await flush();
    expect(isDisabled(btn), 'видимая «⋮» осталась disabled').toBe(false);
    await clickNode(btn);
    expect(buttonByText(bodyRoot(), 'Новая персона'), 'нет пункта «Новая персона»').toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'нет пункта «Дублировать»').toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Переименовать'), 'нет пункта «Переименовать»').toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Удалить…'), 'нет пункта «Удалить…»').toBeTruthy();
    // Клик по «⋮» строку не выбирает
    expect(onOpenPersona, 'клик по «⋮» открыл строку').not.toHaveBeenCalled();
  });

  // Состояние М1 «меню открыто» (PersonaRow → ListRow menuOpen): мутация
  // «убрать menuOpen» краснит РОВНО этот кейс — без пропа подсветка и
  // включённость кнопки держатся только на hover и гаснут с уходом мыши
  it('меню открыто: мышь ушла со строки — строка подсвечена, «⋮» не disabled', async () => {
    const { container } = await mountPanel();
    const listRow = listRowOf(container, 'p1')!;
    await act(async () => { (reactProps(listRow as never)?.onMouseEnter as () => void)?.(); });
    await flush();
    const zone = findNodeByAttr(wrapOf(container, 'p1') as never, 'data-testid', 'list-row-menu');
    const btn = buttons(zone!)[0];
    await clickNode(btn);
    expect(buttonByText(bodyRoot(), 'Новая персона'), 'меню не открылось').toBeTruthy();
    // Мышь ушла со строки, меню живо: строка держит подсветку (bgSelected,
    // не hover), «⋮» — включённой (не выпадает из Tab-порядка, фокус
    // возвращается к ней, а не в body)
    await act(async () => { (reactProps(listRow as never)?.onMouseLeave as () => void)?.(); });
    await flush();
    expect(isDisabled(btn), 'при открытом меню «⋮» выключилась с уходом мыши').toBe(false);
    const bg = (listRow as unknown as { style: Record<string, string> }).style.background;
    expect(bg, 'при открытом меню строка не подсвечена').toBe(C.bgSelected);
    // Меню закрыто — состояние вернулось к «только наведение»: и подсветки,
    // и включённости кнопки в покое больше нет
    await clickItem('Дублировать');
    expect(isDisabled(btn), 'после закрытия меню «⋮» осталась включённой').toBe(true);
    const bgAfter = (listRow as unknown as { style: Record<string, string> }).style.background;
    expect(bgAfter, 'строка осталась подсвеченной после закрытия меню').toBe('transparent');
  });

  it('правый клик строки открывает то же меню', async () => {
    const { container } = await mountPanel();
    const listRow = listRowOf(container, 'p1')!;
    await act(async () => {
      (reactProps(listRow as never)?.onContextMenu as (e: Record<string, unknown>) => void)?.({
        clientX: 120, clientY: 45, preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'ПКМ не открыл меню').toBeTruthy();
  });

  it('Shift+F10 — то же меню; клик по строке выбирает персону', async () => {
    const { container } = await mountPanel();
    await openMenuByKey(container, 'p1');
    expect(buttonByText(bodyRoot(), 'Переименовать')).toBeTruthy();
    // Меню закрывается выбором пункта; следующий клик по строке — выбор персоны
    await clickItem('Переименовать');
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'поле правки не встало на место').toBeTruthy();
    const listRow = listRowOf(container, 'p2')!;
    await act(async () => { (reactProps(listRow as never)?.onClick as () => void)?.(); });
    await flush();
    expect(onOpenPersona).toHaveBeenCalledWith(P2);
  });

  it('«Переименовать»: Enter отправляет update и закрывает поле, Esc отменяет', async () => {
    const { container } = await mountPanel();
    await openMenuByKey(container, 'p1');
    await clickItem('Переименовать');
    let input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Имя персоны');
    expect(input, 'поле правки не открылось из меню').toBeTruthy();
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'Ольга Нова' } });
    });
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Enter', preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    expect(m.update).toHaveBeenCalledWith('p1', { name: 'Ольга Нова' });
    expect(m.bump).toHaveBeenCalledTimes(1);
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'поле не закрылось после Enter').toBeNull();
    // Esc: правка отменяется без запроса
    await openMenuByKey(container, 'p1');
    await clickItem('Переименовать');
    input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Имя персоны')!;
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'Другое имя' } });
    });
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Escape', preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    expect(m.update, 'Esc отправил запрос').toHaveBeenCalledTimes(1);
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'Esc не закрыл поле').toBeNull();
  });

  // Хвост F (doneRef): двойной commit в полёте запроса (Enter и затем blur)
  // — один запрос. Мутация «убрать doneRef» красит РОВНО этот кейс: blur
  // повторяет update, пока ответ в полёте
  it('двойной commit: Enter и blur в полёте — один update', async () => {
    m.update.mockImplementation(() => new Promise(() => {})); // ответ в полёте
    const { container } = await mountPanel();
    await openMenuByKey(container, 'p1');
    await clickItem('Переименовать');
    const input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Имя персоны');
    expect(input, 'поле правки не открылось').toBeTruthy();
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'Ольга Нова' } });
    });
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Enter', preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    expect(m.update).toHaveBeenCalledTimes(1);
    // blur при полёте запроса: поле ещё не размонтировано — doneRef гасит повтор
    await act(async () => {
      (reactProps(input as never)?.onBlur as () => void)?.();
    });
    expect(m.update, 'blur повторил запрос — doneRef не работает').toHaveBeenCalledTimes(1);
  });

  // Хвост D: перед открытием меню фокусим строку — Menu снимает opener в
  // момент открытия и по Escape возвращает фокус на него. Кнопка «⋮» после
  // коммита выключается (фокус упал бы в body), строка — фокус-стоп, который
  // не выключается. Мутация «убрать focus строки в onMenuOpen» красит РОВНО
  // этот кейс: opener'ом остаётся кнопка
  it('D: opener меню — строка, фокус по Escape не падает в body', async () => {
    const { container } = await mountPanel();
    const listRow = listRowOf(container, 'p1')!;
    await act(async () => { (reactProps(listRow as never)?.onMouseEnter as () => void)?.(); });
    await flush();
    const zone = findNodeByAttr(wrapOf(container, 'p1') as never, 'data-testid', 'list-row-menu');
    const btn = buttons(zone!)[0];
    // Клавиатурная сцена: фокус на «⋮», Enter зовёт меню
    btn.focus();
    expect((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement).toBe(btn);
    await clickNode(btn);
    expect(buttonByText(bodyRoot(), 'Новая персона'), 'меню не открылось').toBeTruthy();
    const active = (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement;
    expect(active, 'opener меню — не строка: по Escape фокус упадёт в body').toBe(listRow);
  });

  // Хвост F: персона без роли — вторая строка адрес, а не дубль имени
  // (personaTitleLines кладёт в primary то же имя, когда роли нет)
  it('персона без роли: вторая строка — адрес, имя не дублируется', async () => {
    const plain = mkPersona('p9', { name: 'Без роли', handle: 'plain' });
    const { container } = await mountPanel({}, [plain]);
    const row = listRowOf(container, 'p9')!;
    const texts = textNodes(row as never) as string[];
    expect(texts).toContain('Без роли');
    expect(texts).toContain('@plain');
    expect(texts.filter(t => t.trim() === 'Без роли'),
      'имя продублировано во второй строке — без роли должен занимать адрес')
      .toHaveLength(1);
  });

  it('F2 по строке — правка на месте; «Удалить…» ведёт к диалогу, отмена закрывает', async () => {
    const { container } = await mountPanel();
    const wrap = wrapOf(container, 'p1')!;
    await act(async () => {
      (reactProps(wrap as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F2', preventDefault: () => {},
      });
    });
    await flush();
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'F2 не открыл правку').toBeTruthy();
    // Esc — закрыть без запроса, затем удаление
    const input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Имя персоны')!;
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Escape', preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    await openMenuByKey(container, 'p1');
    await clickItem('Удалить…');
    const dlg = findNodeByAttr(container as never, 'data-testid', 'delete-dialog');
    expect(dlg, 'диалог удаления не открылся').toBeTruthy();
    expect(dlg!.getAttribute('data-persona')).toBe('p1');
    await clickNode(findNodeByAttr(container as never, 'data-testid', 'delete-cancel')!);
    expect(findNodeByAttr(container as never, 'data-testid', 'delete-dialog'),
      'отмена не закрыла диалог').toBeNull();
    expect(m.bump, 'отмена позвала обновление стора').not.toHaveBeenCalled();
  });

  it('диалог удаления: подтверждение обновляет стор персон', async () => {
    const { container } = await mountPanel();
    await openMenuByKey(container, 'p1');
    await clickItem('Удалить…');
    await clickNode(findNodeByAttr(container as never, 'data-testid', 'delete-confirm')!);
    expect(m.bump).toHaveBeenCalledTimes(1);
    expect(findNodeByAttr(container as never, 'data-testid', 'delete-dialog')).toBeNull();
  });
});

describe('F · И1: права действий строки (матрица canPersona)', () => {
  const READER = { id: 'pr1', name: 'Мастерская', myRole: 'reader' } as Project;
  const readerPersona = mkPersona('rp1', { name: 'Светлана', role: 'Дизайнер', scope: 'project', projectId: 'pr1' });

  it('читатель проекта: «⋮» не рисуется, меню и F2 не открываются, «+» скрыт', async () => {
    const { container } = await mountPanel({
      area: 'team', project: READER, projects: [READER], canCreate: false,
      counts: { global: 0, team: 1, specialties: 0 },
    }, [readerPersona]);
    expect(personaRows(container), 'строка не нарисована').toHaveLength(1);
    expect(findNodeByAttr(wrapOf(container, 'rp1') as never, 'data-testid', 'list-row-menu'),
      '«⋮» рисуется читателю').toBeNull();
    // Shift+F10 и ПКМ меню не зовут
    const listRow = listRowOf(container, 'rp1')!;
    await act(async () => {
      (reactProps(listRow as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F10', shiftKey: true, target: listRow, currentTarget: listRow, preventDefault: () => {},
      });
    });
    await flush();
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'меню открылось читателю').toBeNull();
    await act(async () => {
      (reactProps(listRow as never)?.onContextMenu as (e: Record<string, unknown>) => void)?.({
        clientX: 10, clientY: 10, preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    expect(buttonByText(bodyRoot(), 'Переименовать'), 'ПКМ открыло меню читателю').toBeNull();
    // F2 не редактирует
    await act(async () => {
      (reactProps(wrapOf(container, 'rp1') as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F2', preventDefault: () => {},
      });
    });
    await flush();
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'F2 начал правку читателю').toBeNull();
    // «+» скрыт (canCreate=false — та же ветка, что у студии)
    expect(iconBtn(container, 'Новая персона'), '«+» виден без права создания').toBeNull();
  });

  it('куратор проекта-предмета: в меню только «Переименовать» (createPersona/delete закрыты)', async () => {
    const CURATOR = { id: 'pr1', name: 'Детский центр', myRole: 'editor', childSubjectId: 'subj-1' } as Project;
    const tutor = mkPersona('cp1', { name: 'Вера', role: 'Репетитор', scope: 'project', projectId: 'pr1' });
    const { container } = await mountPanel({
      area: 'team', project: CURATOR, projects: [CURATOR], canCreate: false,
      counts: { global: 0, team: 1, specialties: 0 },
    }, [tutor]);
    await openMenuByKey(container, 'cp1');
    expect(buttonByText(bodyRoot(), 'Переименовать'), 'куратору закрыли правку карточки').toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Дублировать'), 'createPersona открыт куратору').toBeNull();
    expect(buttonByText(bodyRoot(), 'Удалить…'), 'delete открыт куратору').toBeNull();
    expect(buttonByText(bodyRoot(), 'Новая персона'), '«Новая персона» видна без canCreate').toBeNull();
  });
});

describe('F · конкурентность действий', () => {
  // Мутация «снять busy» краснит этот кейс: второй клик даёт второй create (двойник)
  it('два «Дублировать» подряд — ровно один api.personas.create; ответ обновляет стор', async () => {
    let release: (v: unknown) => void = () => {};
    m.create.mockImplementation(() => new Promise(res => { release = res; }));
    const { container } = await mountPanel();
    await openMenuByKey(container, 'p1');
    await clickItem('Дублировать');
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Ассистент (Ольга) (копия)', scope: 'global',
    }));
    // Повтор во время полёта игнорируется — одна операция на id
    await openMenuByKey(container, 'p1');
    await clickItem('Дублировать');
    expect(m.create, 'busy не сработал — вызов повторён').toHaveBeenCalledTimes(1);
    await act(async () => { release(undefined); });
    await flush();
    expect(m.bump).toHaveBeenCalledTimes(1);
    expect(m.toast, 'успешное дублирование позвало тост').not.toHaveBeenCalled();
  });

  it('устаревший ответ переименования (после смены области): стор обновлён, выделение не восстановлено', async () => {
    let release: (v: unknown) => void = () => {};
    m.update.mockImplementation(() => new Promise(res => { release = res; }));
    const { container, root, props } = await mountPanel({ selectedId: 'p1' });
    // Правка p1 в полёте
    const wrap = wrapOf(container, 'p1')!;
    await act(async () => {
      (reactProps(wrap as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'F2', preventDefault: () => {},
      });
    });
    await flush();
    const input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Имя персоны')!;
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'Ольга Нова' } });
    });
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Enter', preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    expect(m.update).toHaveBeenCalledTimes(1);
    // Ответ ещё не пришёл — хост сменил область (панель перерисована командой команды)
    const TEAM = { id: 'pr1', name: 'Мастерская', myRole: 'owner' } as Project;
    await rerender(root, {
      ...props, area: 'team', project: TEAM, projects: [TEAM], selectedId: null,
      counts: { global: 0, team: 1, specialties: 0 },
    });
    // Приезжает устаревший ответ
    await act(async () => { release(undefined); });
    await flush();
    // Применяется к стору персон; выделение строки НЕ восстанавливается
    expect(m.bump).toHaveBeenCalledTimes(1);
    expect(onOpenPersona, 'устаревший ответ выбрал строку').not.toHaveBeenCalled();
    expect(onOpenHome, 'устаревший ответ открыл хаб').not.toHaveBeenCalled();
    expect(findNodeByAttr(container as never, 'data-testid', 'list-row-bar'),
      'после ответа появилась выбанная строка').toBeNull();
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'поле правки зависло после ответа').toBeNull();
  });

  it('ошибка API — тост, имя возвращается, повтор после ошибки разрешён', async () => {
    m.create.mockRejectedValue(new Error('имя занято'));
    const { container } = await mountPanel();
    await openMenuByKey(container, 'p1');
    await clickItem('Дублировать');
    await flush();
    expect(m.toast).toHaveBeenCalledWith('Персоны', 'имя занято');
    expect(m.bump, 'ошибка позвала обновление стора').not.toHaveBeenCalled();
    // busy снят после отказа: повтор проходит
    await openMenuByKey(container, 'p1');
    await clickItem('Дублировать');
    expect(m.create, 'busy не снялся после ошибки').toHaveBeenCalledTimes(2);
    // Переименование с ошибкой: тост, поле закрыто, стор не тронут
    m.update.mockRejectedValue(new Error('нет сети'));
    await openMenuByKey(container, 'p1');
    await clickItem('Переименовать');
    const input = allInputs(container).find(i => i.getAttribute('aria-label') === 'Имя персоны')!;
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'Ольга Нова' } });
    });
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Enter', preventDefault: () => {}, stopPropagation: () => {},
      });
    });
    await flush();
    expect(m.toast).toHaveBeenCalledWith('Персоны', 'нет сети');
    expect(m.bump).not.toHaveBeenCalled();
    expect(findNodeByAttr(container as never, 'aria-label', 'Имя персоны'),
      'поле не закрылось после ошибки').toBeNull();
  });
});

describe('F · «Показать ещё» после 8 строк (М1)', () => {
  it('12 персон: 8 строк и «Показать ещё 4»; клик — 12 строк и кнопки нет', async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      mkPersona(`p${i + 1}`, { name: `Персона ${i + 1}`, role: 'Ассистент' }));
    const { container } = await mountPanel(
      { counts: { global: 12, team: 0, specialties: 0 } }, many);
    expect(personaRows(container), 'первая порция не 8 строк').toHaveLength(8);
    const more = buttons(container).find(b => allText(b).trim().startsWith('Показать ещё'));
    expect(more, 'кнопки «Показать ещё» нет').toBeTruthy();
    expect(allText(more!).trim()).toBe('Показать ещё 4');
    await clickNode(more!);
    expect(personaRows(container), 'клик не раскрыл остаток').toHaveLength(12);
    const moreAfter = buttons(container).find(b => allText(b).trim().startsWith('Показать ещё'));
    expect(moreAfter, 'кнопка не исчезла после раскрытия').toBeUndefined();
  });
});

describe('F · шапка панели и поиск (М1)', () => {
  it('чип областей, поиск 24 и «+» 24 — в слотах шапки; «+» зовёт мастер', async () => {
    const { container } = await mountPanel();
    const chip = findNodeByAttr(container as never, 'title', 'Область каталога');
    expect(chip, 'чип области не на шапке').toBeTruthy();
    expect(allText(chip!).trim(), 'подпись чипа').toBe('Глобальные');
    // Чип — в СТАТИЧЕСКОЙ левой зоне (restVisible), а не в гаснущей: в покое
    // controlsFade держит opacity 0 / maxWidth 0, и чип становился невидим и
    // не кликабелен (дефект 61dc32b2 — по макету М1 чип виден всегда)
    const chipCell = (chip as unknown as { parentElement?: { style?: Record<string, string> } }).parentElement;
    expect(chipCell?.style?.opacity ?? '1', 'чип в гаснущей зоне — в покое невидим (61dc32b2)').not.toBe('0');
    const search = iconBtn(container, 'Поиск по персонам');
    expect(search, 'иконки поиска нет').toBeTruthy();
    expect((search as unknown as { style: Record<string, string> }).style.width, 'поиск не 24').toBe('24px');
    const plus = iconBtn(container, 'Новая персона');
    expect(plus, 'кнопки «+» нет').toBeTruthy();
    expect((plus as unknown as { style: Record<string, string> }).style.width, '«+» не 24').toBe('24px');
    await clickNode(plus!);
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it('чип: меню областей со счётчиками, без вики-пунктов; «Специальности» — переход', async () => {
    const { container } = await mountPanel({ counts: { global: 2, team: 1, specialties: 3 } });
    const chip = findNodeByAttr(container as never, 'title', 'Область каталога')!;
    await clickNode(chip);
    expect(buttonByText(bodyRoot(), 'Глобальные · 2'), 'нет пункта «Глобальные · 2»').toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Команда · 1'), 'нет пункта «Команда · 1»').toBeTruthy();
    expect(buttonByText(bodyRoot(), 'Специальности · 3'), 'нет пункта «Специальности · 3»').toBeTruthy();
    // Вики-пункты чипу не относятся (allowFollow=false, allowAll=false)
    expect(buttonByText(bodyRoot(), 'Следовать за открытой страницей'),
      'вики-follow просочился в меню области').toBeNull();
    expect(buttonByText(bodyRoot(), 'Все разделы'), 'вики-«Все разделы» просочился').toBeNull();
    await clickItem('Специальности · 3');
    expect(onAreaPick).toHaveBeenCalledWith('specialties');
    // После выбора меню закрыт
    expect(buttonByText(bodyRoot(), 'Глобальные · 2'), 'меню не закрылось после выбора').toBeNull();
  });

  it('поиск: иконка открывает зону 32, ввод идёт в запрос, Esc закрывает и очищает', async () => {
    const { container } = await mountPanel();
    // В покое зоны нет: ищем поле по placeholder
    const closed = allInputs(container).find(i => i.getAttribute('placeholder') === 'Роль, имя или адрес…');
    expect(closed, 'поле поиска видно до открытия зоны').toBeUndefined();
    await clickNode(iconBtn(container, 'Поиск по персонам')!);
    const input = allInputs(container).find(i => i.getAttribute('placeholder') === 'Роль, имя или адрес…');
    expect(input, 'зона поиска не открылась').toBeTruthy();
    // Зона — 32 (SP.xxl)
    const zone = (input as unknown as { parentElement: WalkNode }).parentElement;
    expect((zone as unknown as { style: Record<string, string> }).style.height, 'зона поиска не 32').toBe('32px');
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: { target: { value: string } }) => void)?.({ target: { value: 'оль' } });
    });
    expect(onQueryChange).toHaveBeenLastCalledWith('оль');
    // Esc: зона закрыта, запрос очищен
    await act(async () => {
      (reactProps(input as never)?.onKeyDown as (e: Record<string, unknown>) => void)?.({
        key: 'Escape', preventDefault: () => {},
      });
    });
    await flush();
    expect(onQueryChange).toHaveBeenLastCalledWith('');
    expect(allInputs(container).find(i => i.getAttribute('placeholder') === 'Роль, имя или адрес…'),
      'Esc не закрыл зону поиска').toBeUndefined();
  });

  it('чип «Глобальные/Все» в ряду поиска — только в области «Глобальные»', async () => {
    const { container, root, props } = await mountPanel();
    await clickNode(iconBtn(container, 'Поиск по персонам')!);
    const input = allInputs(container).find(i => i.getAttribute('placeholder') === 'Роль, имя или адрес…')!;
    const zone = (input as unknown as { parentElement: WalkNode }).parentElement;
    const zoneChips = buttons(zone).filter(b => allText(b).trim() === 'Глобальные' || allText(b).trim() === 'Все');
    expect(zoneChips, 'переключателя режима нет в ряду поиска').toHaveLength(2);
    await clickNode(zoneChips.find(b => allText(b).trim() === 'Все')!);
    expect(onModeChange).toHaveBeenCalledWith('all');
    // В области «Команда» режима нет. Зона поиска осталась открытой (состояние
    // панели переживает смену пропсов — у иконки уже метка «Закрыть поиск»)
    const TEAM = { id: 'pr1', name: 'Мастерская', myRole: 'owner' } as Project;
    await rerender(root, {
      ...props, area: 'team', project: TEAM, projects: [TEAM],
      counts: { global: 0, team: 1, specialties: 0 },
    });
    expect(iconBtn(container, 'Закрыть поиск'), 'открытый поиск не сменил метку').toBeTruthy();
    const input2 = allInputs(container).find(i => i.getAttribute('placeholder') === 'Роль, имя или адрес…');
    expect(input2, 'зона поиска пропала после смены области').toBeTruthy();
    const zone2 = (input2 as unknown as { parentElement: WalkNode }).parentElement;
    const teamChips = buttons(zone2).filter(b => allText(b).trim() === 'Глобальные' || allText(b).trim() === 'Все');
    expect(teamChips, 'переключатель режима остался в области команды').toHaveLength(0);
  });

  it('пустой поиск: «Никого не нашли», пояснение и «Сбросить»', async () => {
    const { container } = await mountPanel({ query: 'цкц' }, []);
    const text = allText(container);
    expect(text).toContain('Никого не нашли');
    expect(text).toContain('Поиск идёт по имени и роли.');
    const reset = buttons(container).find(b => allText(b).trim() === 'Сбросить');
    expect(reset, 'кнопки «Сбросить» нет').toBeTruthy();
    await clickNode(reset!);
    expect(onQueryChange).toHaveBeenLastCalledWith('');
  });

  it('первая строка — «Обзор»: выбрана, когда в центре хаб; клик зовёт хаб', async () => {
    const { container } = await mountPanel({ homeActive: true });
    const home = buttons(container).find(b => allText(b).trim().startsWith('Обзор'));
    expect(home, 'строки «Обзор» нет').toBeTruthy();
    expect(home!.getAttribute('aria-current'), '«Обзор» не отмечен текущим').toBe('true');
    await clickNode(home!);
    expect(onOpenHome).toHaveBeenCalledTimes(1);
  });
});