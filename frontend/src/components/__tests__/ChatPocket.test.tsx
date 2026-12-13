// Ф5 · Левый карман проекта (primitives.md, «Левый карман»): закрытие крестиком,
// полоской (затемнением), Esc (стек слоёв Ф2) и выбором чата; поиск фильтрует дерево
// на месте и даёт компактный EmptyState на пустой выдаче; геометрия на ширине 360:
// карман = 312 (экран − 48), цель раскрытия ветки ≥ 40×40, строка ветки = 48.
// Окружение — node + linkedom, как в ui/SidebarSection.test.tsx; ввод в controlled-поле —
// сеттером прототипа (приём typeIn из LoginPageMobile.test.tsx).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
// (тот же шим, что в LoginPageMobile.test.tsx:36). React импортируется НИЖЕ, динамически:
// isInputEventSupported вычисляется при инициализации react-dom — раньше шима не успеть.
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = String(v); },
  removeItem: (k: string) => { delete lsStore[k]; },
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ChatPocket } = await import('../ChatPocket');
type Session = import('../../types').Session;
type FeatureIndexFeature = import('../../types/featureIndex').FeatureIndexFeature;

// ── Фикстуры: два корня, у первого — две ветки ──
const sess = (id: string, name: string, parentSessionId: string | null = null): Session =>
  ({
    id, name, parentSessionId,
    status: 'active', taskDone: false,
    createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
    lastReadAt: null,
  }) as unknown as Session;

const sessions: Session[] = [
  sess('a', 'Первый чат'),
  sess('b', 'Ветка первый', 'a'),
  sess('c', 'Вторая ветка', 'a'),
  sess('d', 'Второй чат'),
];

const features: FeatureIndexFeature[] = [{
  featureId: 'f1', title: 'Мобильный UI', bucket: 'running', state: 'running', kind: 'running',
} as unknown as FeatureIndexFeature];

// Фича с ключевым чатом-ВЕТКОЙ (keySessionId = 'b' под корнем 'a'): для проверки
// исключения из свёртки — карман обязан передавать keyChatIds в buildChatTreeRows
const featuresKeyBranch: FeatureIndexFeature[] = [{
  featureId: 'f2', title: 'Вторая фича', bucket: 'running', state: 'running', kind: 'running',
  keySessionId: 'b',
} as unknown as FeatureIndexFeature];

// ── Обвязка: карман в контроле родителя — закрытие видно по размонтированию ──
const calls = { close: 0, select: [] as string[], newChat: 0, all: 0 };

// Индекс фич, подаваемый в карман: кейсы, которым нужен другой индекс,
// подменяют его и возвращают дефолт в afterEach
let pocketFeatures: FeatureIndexFeature[] = features;

function Harness() {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return createElement(ChatPocket, {
    projectName: 'AI Home',
    projectId: 'p-pocket-test',
    sessions,
    features: pocketFeatures,
    currentSessionId: 'a',
    onSelectChat: (c: Session) => { calls.select.push(c.id); },
    onClose: () => { calls.close += 1; setOpen(false); },
    onNewChat: () => { calls.newChat += 1; },
    onAllChats: () => { calls.all += 1; },
  });
}

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function render() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => { root.render(createElement(Harness)); });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  // Портал живёт в document.body — чистим и его, иначе следующий кейс найдёт чужой карман
  for (const el of Array.from(doc.body.querySelectorAll('[data-testid="pocket"]'))) el.remove();
  calls.close = 0; calls.select = []; calls.newChat = 0; calls.all = 0;
  pocketFeatures = features;
  for (const k of Object.keys(lsStore)) delete lsStore[k];
});

const pocket = () => doc.querySelector('[data-testid="pocket"]') as HTMLElement | null;
const backdrop = () => doc.querySelector('[data-testid="pocket-backdrop"]') as HTMLElement | null;
const chatRow = (id: string) => doc.querySelector(`[data-testid="pocket-chat-${id}"]`) as HTMLElement | null;
const toggle = () => doc.querySelector('[data-testid="pocket-branch-toggle"]') as HTMLElement | null;
const closeBtn = () =>
  Array.from(doc.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === 'Закрыть карман') as HTMLElement | undefined;

// Ключевое событие: keydown c key=Escape, пригодное для handler'а слоя (как в MobileSheet.test)
const escEvent = () => {
  const e = new win.Event('keydown', { bubbles: true, cancelable: true });
  (e as unknown as { key: string }).key = 'Escape';
  return e;
};

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём typeIn из LoginPageMobile.test)
async function typeIn(value: string) {
  const el = doc.querySelector('input[type="search"]') as HTMLInputElement | null;
  expect(el, 'поля поиска кармана нет').toBeTruthy();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el!.value = value;
  await act(async () => { el!.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.click(); });
}

describe('Ф5 · Левый карман: закрытие (c1)', () => {
  it('Esc закрывает карман (слой стека Ф2)', async () => {
    await render();
    expect(pocket(), 'карман не открылся').toBeTruthy();
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(calls.close).toBe(1);
    expect(pocket(), 'карман не закрылся по Esc').toBeNull();
  });

  it('крестик шапки закрывает карман', async () => {
    await render();
    await click(closeBtn());
    expect(calls.close).toBe(1);
    expect(pocket()).toBeNull();
  });

  it('тап по полоске чата (затемнение) закрывает карман', async () => {
    await render();
    const bd = backdrop();
    expect(bd).toBeTruthy();
    await act(async () => { bd!.dispatchEvent(new win.Event('pointerdown', { bubbles: true })); });
    expect(calls.close).toBe(1);
    expect(pocket()).toBeNull();
  });

  it('выбор чата закрывает карман и передаёт чат', async () => {
    await render();
    await click(chatRow('d'));
    expect(calls.select).toEqual(['d']);
    expect(calls.close).toBe(1);
    expect(pocket()).toBeNull();
  });

  it('«+ Чат» и «Все чаты и проекты» вызывают свои колбэки', async () => {
    await render();
    await click(doc.querySelector('[data-testid="pocket-new-chat"]'));
    expect(calls.newChat).toBe(1);
    await click(doc.querySelector('[data-testid="pocket-all-chats"]'));
    expect(calls.all).toBe(1);
    expect(calls.close).toBe(1); // «Все чаты» закрывает карман (макет: drawer-close)
  });
});

describe('Ф5 · Левый карман: поиск фильтрует дерево (c1)', () => {
  it('запрос оставляет только совпавшие чаты и фичи', async () => {
    await render();
    expect(chatRow('a')).toBeTruthy();
    expect(chatRow('d')).toBeTruthy();
    await typeIn('Второй');
    expect(chatRow('d'), 'совпавший чат пропал').toBeTruthy();
    expect(chatRow('a'), 'несовпавший чат остался в дереве').toBeNull();
    await typeIn('Мобильный');
    expect(doc.querySelector('[data-testid="pocket-feature-f1"]'), 'совпавшая фича пропала').toBeTruthy();
    expect(chatRow('d'), 'чужой чат остался при фильтре по фиче').toBeNull();
  });

  it('пустая выдача — компактный EmptyState с запросом в тексте', async () => {
    await render();
    await typeIn('цзцз');
    const body = doc.body.textContent ?? '';
    expect(body).toContain('Ничего не нашлось');
    expect(body).toContain('цзцз');
    expect(chatRow('a')).toBeNull();
  });

  it('очистка запроса возвращает полное дерево', async () => {
    await render();
    await typeIn('Второй');
    expect(chatRow('a')).toBeNull();
    // Крестик поля очищает запрос (onClose кармана = сброс q)
    const clear = Array.from(doc.querySelectorAll('button'))
      .find(b => b.getAttribute('aria-label') === 'Закрыть поиск (Esc)' || b.getAttribute('title') === 'Закрыть поиск (Esc)');
    await click(clear);
    expect(chatRow('a')).toBeTruthy();
    expect(chatRow('d')).toBeTruthy();
  });
});

describe('Ф5 · Левый карман: геометрия на ширине 360 (c2)', () => {
  it('ширина кармана = экран − 48 = 312', async () => {
    await render();
    const panel = pocket();
    expect(panel).toBeTruthy();
    expect(panel!.style.width).toBe('312px');
  });

  it('цель раскрытия ветки ≥ 40×40, строка ветки = 48, корень = 56', async () => {
    await render();
    const t = toggle();
    expect(t, 'цели раскрытия ветки нет').toBeTruthy();
    expect(parseFloat(t!.style.width)).toBeGreaterThanOrEqual(40);
    expect(parseFloat(t!.style.height)).toBeGreaterThanOrEqual(40);
    // Обёртка строки (ChatTreeRow, pocket-режим) несёт высоту: ветка 48, корень 56
    const branchWrap = chatRow('b')!.parentElement as HTMLElement;
    const rootWrap = chatRow('a')!.parentElement as HTMLElement;
    expect(branchWrap.style.height).toBe('48px');
    expect(rootWrap.style.height).toBe('56px');
    // Отступ ветки — 48 на уровень глубины (у корня ноль; linkedom сериализует 0 как '0')
    expect(branchWrap.style.paddingLeft).toBe('48px');
    expect(parseFloat(rootWrap.style.paddingLeft)).toBe(0);
  });

  it('раскрытие сворачивает ветки и разворачивает обратно', async () => {
    await render();
    expect(chatRow('b')).toBeTruthy();
    await click(toggle());
    // Свёрнутая ветка детей не монтирует (D1): карточек потомков нет в DOM
    expect(chatRow('b'), 'ветка не свернулась').toBeNull();
    expect(chatRow('c'), 'ветка не свернулась').toBeNull();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
    await click(toggle());
    expect(chatRow('b')).toBeTruthy();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
  });
});

describe('Ф5 · Левый карман: состав дерева', () => {
  it('группы «Фичи» и «Чаты» — в порядке спеки, текущий чат отмечен', async () => {
    await render();
    const text = doc.body.textContent ?? '';
    expect(text.indexOf('Фичи')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Чаты')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Фичи')).toBeLessThan(text.indexOf('Чаты'));
    expect(text).toContain('Мобильный UI');
    // Слово состояния фичи — из словаря FEATURE_KIND_LABEL
    expect(text).toContain('Идут');
    // Текущий чат — aria-current
    expect(chatRow('a')!.getAttribute('aria-current')).toBe('page');
    expect(chatRow('d')!.getAttribute('aria-current')).toBeNull();
  });

  it('ключевой чат виден при свёрнутой ветке: карман передаёт keyChatIds', async () => {
    pocketFeatures = featuresKeyBranch;
    await render();
    expect(chatRow('b'), 'ветка не развёрнута по умолчанию').toBeTruthy();
    // Сворачиваем корень 'a': ключевой чат 'b' остаётся видимым исключением,
    // остальные дети свёрнутой ветки не монтируются
    await click(toggle());
    expect(chatRow('b'), 'ключевой чат спрятался вместе со свёрнутой веткой').toBeTruthy();
    expect(chatRow('c'), 'остальные дети свёрнутой ветки примонтировались').toBeNull();
    expect(chatRow('a'), 'свёрнутый родитель пропал').toBeTruthy();
  });

  it('пустой проект — EmptyState «В проекте нет чатов»', async () => {
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    mounted.push({ root, host });
    await act(async () => {
      root.render(createElement(ChatPocket, {
        projectName: 'Пустой', projectId: 'p-empty-test',
        sessions: [], features: [],
        onSelectChat: () => {}, onClose: () => {},
      }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(doc.body.textContent ?? '').toContain('В проекте нет чатов');
  });
});