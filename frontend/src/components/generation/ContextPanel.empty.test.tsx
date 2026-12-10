// Ш6 · Панель «Контекст»: одно пустое состояние (аудит 1.4.1–1.4.3, план v3).
// Пустая панель — один блок «Контекст пуст» с кнопкой «Добавить из…», пустых разделов нет;
// разделы появляются по мере наполнения (путь: пустая → объект → референс из меню «Добавить из…»).
// Вторые строки меню «Добавить из…» — про пользу; закрытие — только крестик, выноска
// «Скрыть «Контекст»» убрана; метки разделов на 360 — FS.xxs (10 px), ВЕРХНИЙ РЕГИСТР.
// Окружение node + linkedom (клики через хост), как в соседних .test.tsx волны.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { SlidersHorizontal } from 'lucide-react';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
// Ширину окна хук читает на каждый рендер (useWindowWidth): тест меняет её по кейсам
let winWidth = 1440;
Object.defineProperty(win, 'innerWidth', { get: () => winWidth, configurable: true });
Object.defineProperty(win, 'innerHeight', { value: 900, configurable: true });
Object.assign(win, { matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) });
// linkedom не измеряет раскладку: якорь меню получает условный rect
win.HTMLElement.prototype.getBoundingClientRect = () =>
  ({ x: 0, y: 100, top: 100, left: 10, bottom: 130, right: 210, width: 200, height: 30, toJSON: () => ({}) }) as DOMRect;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Транспорт контекста: контракт мутации — полный DTO в ответе; состояние за мутациями держит мок
const srv = vi.hoisted(() => ({ primary: null as unknown, refs: [] as unknown[], revision: 0 }));
vi.mock('../../lib/chatContext/api', () => ({
  chatContextApi: {
    get: async () => ({ revision: srv.revision, primary: srv.primary, refs: srv.refs }),
    setPrimary: async (_s: string, input: { kind: string; ref: Record<string, unknown> } | null) => {
      srv.revision += 1;
      srv.primary = input && { id: 'p1', kind: input.kind, ref: input.ref, label: 'hero.png', role: null, addedAt: '2026-11-29T00:00:00Z', version: null, thumb: null, missing: false, by: 'human' };
      return { revision: srv.revision, primary: srv.primary, refs: srv.refs };
    },
    attachRef: async (_s: string, input: { kind: string; ref: Record<string, unknown>; role: string }) => {
      srv.revision += 1;
      srv.refs = [...srv.refs, { id: 'r-new', kind: input.kind, ref: input.ref, label: 'кадр.png', role: input.role, usedBy: ['edit'], addedAt: '2026-11-29T00:00:00Z', version: null, thumb: null, missing: false, by: 'human' }];
      return { revision: srv.revision, primary: srv.primary, refs: srv.refs };
    },
    detachRef: async () => ({ revision: srv.revision, primary: srv.primary, refs: srv.refs }),
    clear: async () => { srv.revision += 1; srv.primary = null; srv.refs = []; return { revision: srv.revision, primary: null, refs: [] }; },
    savedFiles: async () => [],
    subscribe: () => () => {},
  },
  conflictContext: () => null,
}));
vi.mock('../../lib/signalr', () => ({ onMessage: () => () => {}, onReconnected: () => () => {} }));
vi.mock('../../pages/workspace/panelFill', () => ({ useRequestPanelFill: () => {} }));
// Чип ветки в тесте нет: «Где» проверяется на уровне панели фикстурой, а не живым git-хуком
vi.mock('../../hooks/useGitChip', () => ({
  useGitChip: () => ({ isRepo: false, label: '', diff: { files: 0, added: 0, deleted: 0 }, ahead: 0, publishN: 0 }),
}));

const { ContextPanel, EMPTY } = await import('./ContextPanel');
type Props = import('./ContextPanel').ContextPanelProps;
const { ContextPanelHost } = await import('./ContextPanelHost');
const { PanelRail } = await import('../ui/PanelRail');
const { registerSubsystem } = await import('../../lib/subsystems/registryCore');
const { __applyChatContext, __resetChatContextStore } = await import('../../lib/chatContext/store');
const { stubActionRun } = await import('../../lib/chatContext/actionRunStub');

// ── Фикстуры ──

const S = 's-ctx-empty';
const item = { addedAt: '2026-11-29T00:00:00Z', version: null, thumb: null, missing: false, by: 'human' as const };
const primary = { ...item, id: 'p1', kind: 'image', ref: { threadId: 't1' }, label: 'hero.png', role: null };
const ref = (id: string, label: string) => ({ ...item, id, kind: 'image', ref: { path: label }, label, role: 'style', usedBy: ['edit'] });
const edit = { id: 'edit', kind: 'run' as const, label: 'Изменить', hint: 'Изменить картинку', op: 'edit' };
const git = { label: 'feat/chat-fixes', changes: 2, ahead: 0, publishN: 0, onCommitOwn: () => {}, onCommitAll: () => {}, onPublish: () => {}, onShowChanges: () => {} };

// Вид «image» с лентой: feed отдаёт кадр, refRoles — одну роль (одна роль = кладём без вопроса)
const kindApi = {
  kinds: ['image'],
  icon: () => null,
  actions: () => [],
  refRoles: () => [{ role: 'style', label: 'Как образец стиля' }],
  // кадр другой нити: нить основного объекта лентой не предлагается
  feed: () => [{ id: 'f1', label: 'кадр.png', hint: 'этот чат', candidate: { kind: 'image', ref: { threadId: 't2' } } }],
};

const panel = (o: Partial<Props> = {}) => renderToStaticMarkup(createElement(ContextPanel, {
  isMobile: false, git: null, primary: null, refs: [], iconOf: () => null, editor: null, step: null,
  ret: null, onReturn: () => {}, action: null, exec: null, params: [], onParam: () => {}, addFrom: [],
  run: stubActionRun(null), flash: 0, onRelease: () => {}, onDetach: () => {}, onClear: () => {}, layout: 'column', ...o,
}));

const addFromProject: Props['addFrom'] = [
  { id: 'feed', label: 'Из ленты чата', hint: 'картинки и звуки этого чата', run: () => {} },
  { id: 'files', label: 'Из файлов проекта', hint: 'выберите файл в «Файлах» и нажмите «В контекст»', run: () => {} },
  { id: 'characters', label: 'Из «Персонажей»', hint: 'чей голос и характер учитывать', run: () => {} },
  { id: 'voices', label: 'Из «Голосов»', hint: 'каким голосом озвучивать', run: () => {} },
];

const body = () => doc.body.textContent ?? '';
const count = (sel: string) => doc.querySelectorAll(sel).length;
const click = async (el: Element | null) => {
  if (!el) throw new Error('элемент не найден: ' + 'нет');
  await act(async () => { el.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true })); });
};
const byText = (text: string) => Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(text)) ?? null;

async function mountHost(withProject: boolean) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(ContextPanelHost, {
      session: { id: S } as never, project: withProject ? { id: 'p-1', name: 'Тест' } as never : null,
      isMobile: false, layout: 'column', onClose: () => {},
    }));
  });
  return root;
}

beforeEach(() => {
  srv.primary = null; srv.refs = []; srv.revision = 0;
  winWidth = 1440;
  doc.getElementById('root')!.innerHTML = '';
  __resetChatContextStore();
  installKind();
});

function installKind() {
  registerSubsystem({
    key: 'context-empty-test', title: 't', order: 1, noPill: true, core: true,
    slots: { 'context-kind': [{ name: 'image', action: kindApi as never }] },
  });
}

// ── 0. Встроенное тело (карточка 63a7f85b): одна поверхность, без своего «окна» ──
// В мобильной шторке панель рельса получает шапку от MobileSheet: своя шапка и
// остров-рамка внутри шторки и были «окном в окне». embedded рисует только тело и низ.
describe('панель «Контекст»: embedded — без своей шапки и острова', () => {
  it('встроенное тело: заголовка «Контекст», рамки и тени каркаса колонки нет', () => {
    const html = panel({ embedded: true });
    // Своего заголовка нет (имя рисует общая шапка шторки)
    expect(html).not.toContain('>Контекст<');
    expect(html).not.toContain('<h2');
    // Нет острова каркаса: фон панели, рамка, скругление, тень
    expect(html).not.toContain('box-shadow');
    expect(html).not.toContain('border-radius');
    // Тело живое: пустое состояние на месте
    expect(html).toContain(EMPTY.panel);
    // Обычная колонка (без embedded) — наоборот, остров с рамкой и тенью
    const column = panel();
    expect(column).toContain('box-shadow');
    expect(column).toContain('>Контекст<');
  });
});

// ── 1. Единое пустое состояние и наполнение ──

describe('панель «Контекст»: одно пустое состояние', () => {
  it('пустая панель: один блок «Контекст пуст» с кнопкой «Добавить из…», разделов-секций ноль', async () => {
    await mountHost(false);
    expect(count('[data-testid=context-empty]')).toBe(1);
    expect(body()).toContain(EMPTY.panel);
    expect(byText('Добавить из…')).not.toBeNull();
    // пустых разделов нет: ни «С чем», ни «Чем», ни «Параметры», ни «Плюс», ни «Где» — и низа тоже
    expect(count('[data-ctx-section]')).toBe(0);
    // прежних объяснений «почему пусто» по разделам нет
    expect(body()).not.toContain(EMPTY.primary);
    expect(body()).not.toContain(EMPTY.execNoObject);
    expect(body()).not.toContain(EMPTY.refs);
    expect(body()).not.toContain(EMPTY.paramsChat);
  });

  it('наполнение через хост: объект → референс из «Добавить из…» → разделы появились, пустого состояния нет', async () => {
    const root = await mountHost(false);
    expect(count('[data-testid=context-empty]')).toBe(1);

    // «Работать с этой» на карточке ленты: стор получил основной объект — панель наполняется разделом «С чем»
    await act(async () => { __applyChatContext(S, { revision: 1, primary, refs: [] }); });
    expect(count('[data-testid=context-empty]')).toBe(0);
    expect(count('[data-ctx-section="with"]')).toBe(1);
    expect(body()).toContain('hero.png');

    // «Добавить из…» → «Из ленты чата» → кадр: одна роль — кладём без вопроса
    await click(byText('Добавить из…'));
    await click(byText('Из ленты чата'));
    await click(byText('кадр.png'));
    expect(count('[data-ctx-section="plus"]')).toBe(1);
    expect(body()).toContain('Плюс · 1');
    expect(body()).toContain('кадр.png');
    expect(count('[data-testid=context-empty]')).toBe(0);
    root.unmount();
  });

  it('наполненная панель рисует разделы: «С чем», «Чем», «Параметры», «Плюс», «Где»', () => {
    const html = panel({
      primary, action: edit, run: stubActionRun(edit), git,
      refs: [ref('r1', 'Аня')],
      params: [{ kind: 'variants', min: 1, max: 4, value: 2 }],
    });
    for (const s of ['with', 'by', 'params', 'plus', 'where']) expect(html).toContain(`data-ctx-section="${s}"`);
    expect(html).not.toContain('data-testid="context-empty"');
  });
});

// ── 2. Вторые строки меню «Добавить из…» ──

describe('меню «Добавить из…»', () => {
  // Пункты живут в открытом меню (portal), поэтому проверка — живым кликом через хост
  it('пункты «Из «Персонажей»» и «Из «Голосов»» подписаны пользой, а не ролями модели', async () => {
    await mountHost(true);
    await click(byText('Добавить из…'));
    expect(body()).toContain('чей голос и характер учитывать');
    expect(body()).toContain('каким голосом озвучивать');
    expect(body()).not.toContain('ролью «персонаж»');
    expect(body()).not.toContain('ролью «голос»');
  });
});

// ── 3. Одно закрытие: крестик; выноски «Скрыть «Контекст»» нет ──

describe('закрытие панели', () => {
  it('в DOM ровно одна кнопка закрытия; текста «Скрыть «Контекст»» нигде нет', () => {
    const html = panel({ primary, addFrom: addFromProject, onClose: () => {} });
    const closes = html.match(/aria-label="Закрыть панель/g) ?? [];
    expect(closes.length).toBe(1);
    expect(html).not.toContain('Скрыть «Контекст»');
  });

  it('кнопка активной панели в рельсе подписана именем панели: выноска «Скрыть «X»» убрана, крестик под курсором остался', () => {
    const html = renderToStaticMarkup(createElement(PanelRail, {
      side: 'right',
      groups: [[{ key: 'chatContext', title: 'Контекст', Icon: SlidersHorizontal, active: true, onClick: () => {} }]],
    }));
    // метка кнопки на месте — по ней зона и крестик под курсором работают как прежде
    expect(html).toContain('data-rail-item="chatContext"');
    expect(html).toContain('aria-label="Контекст"');
    // ни в подписи, ни в имени кнопки фразы закрытия нет
    expect(html).not.toContain('Скрыть «Контекст»');
  });
});

// ── 4. Метки разделов на 360 ──

describe('метки разделов на 360', () => {
  it('кегль метки = FS.xxs (10 px), ВЕРХНИЙ РЕГИСТР сохранён', () => {
    winWidth = 360;
    // на 360 панель — шторка; contained рисует её в потоке (тот же контент, без портала)
    const html = panel({ primary, action: edit, run: stubActionRun(edit), git, refs: [ref('r1', 'Аня')], layout: 'sheet', contained: true });
    expect(html).toContain('data-ctx-section="with"');
    const titles = [...html.matchAll(/data-ctx-section="[a-z]+"[\s\S]*?font-size:10px[^"]*text-transform:uppercase/g)];
    expect(titles.length).toBeGreaterThanOrEqual(4);
  });
});
