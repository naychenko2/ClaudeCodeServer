// Маршруты студии персон — интеграционная цепочка: экран хаба (PersonasStudioScreen)
// + студия (index.tsx) + НАСТОЯЩАЯ навигация (lib/nav поверх фейкового history).
// Пункты вердикта 072bcdb3, которые здесь доказаны Сменой видимого состояния
// (не фактом вызова):
// 1. переход в «Специальности» из студии жив: чип области/мостик зовут
//    переключатель хоста (onHubTab), ключ роли доезжает до адреса;
// 2. «Разделы персоны» открывают вкладки студии: видима смена вкладки, а не
//    только адрес;
// 3. канал personaView/'automation' потребляется на всех трёх путях (диплинк,
//    pending cc_pending_persona_view, popstate) — вкладка «Проактивность» видима;
// 4. pending с id, равным personaId экрана, применяется (показ возвращается на
//    персону канала, даже когда внутри студии выбрана другая);
// 5. выбор персоны пишется в адрес и переживает повторный заход.
//
// Окружение node: fakeDom; тяжёлые панели вкладок застаблены (доказуемо — выбор
// вкладки и её видимость, содержимое вкладок — их собственные тесты).
import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Persona } from '../../../types';

const m = vi.hoisted(() => ({
  personas: [] as Persona[],
  me: { defaultPersonaId: null as string | null, userId: 'me', role: 'admin' },
  projects: [] as unknown[],
  mobile: false,
  width: 1280,
  // Счётчики уровней истории: «ключ роли не плодит запись» доказуем только ими
  pushes: 0,
  replaces: 0,
}));

// sessionStorage — до импортов экрана (потребление каналов читает его при монтаже)
const { sstore } = vi.hoisted(() => {
  const sstore = new Map<string, string>();
  (globalThis as { sessionStorage?: unknown }).sessionStorage = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  return { sstore };
});

vi.mock('../../../lib/personas', () => ({
  usePersonas: () => m.personas,
  ensurePersonasLoaded: () => Promise.resolve(),
  bumpPersonas: () => {},
  personaInitials: (name: string) => name.slice(0, 2).toUpperCase(),
  // историческая подпись (визитка-карточка вкладок): имя, иначе handle
  personaLabel: (p: { name?: string; handle?: string }) => (p.name?.trim() || p.handle || ''),
}));
vi.mock('../../../lib/defaultPersona', () => ({ useMe: () => m.me }));
vi.mock('../../../features/projects/useAllProjects', () => ({ useAllProjects: () => m.projects }));
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => m.mobile, useWindowWidth: () => m.width };
});
vi.mock('../../../features/personas/personasActivity', () => ({
  usePersonasActivity: () => ({ items: [], loading: false }),
}));
vi.mock('../../../features/personas/PersonaActivityFeed', () => ({ PersonaActivityFeed: () => null }));
vi.mock('../wizard', () => ({ PersonaWizard: () => null }));
vi.mock('../../../features/personas/TeamCommandCenter', () => ({ makeLead: () => Promise.resolve() }));
vi.mock('../../../features/workflowTemplates/WorkflowTemplatesEditor', () => ({ WorkflowTemplatesEditor: () => null }));
vi.mock('../../../features/tasks/NewTaskDialog', () => ({ NewTaskDialog: () => null }));
vi.mock('../../../lib/api', () => ({
  api: {
    personas: { createChat: vi.fn(), makeDefault: vi.fn(), avatarUrl: () => null },
    chats: { createGroup: vi.fn() },
    // CanvasBackdrop спрашивает тайл фона проекта; в тесте фона нет
    projects: { backgroundTileUrl: () => null },
    // Визитка и каталог спрашивают специальности: пустой список, без сети
    specialties: { list: async () => [] },
  },
}));
vi.mock('../../../components/HubHeader', () => ({
  HubHeader: () => createElement('div', { 'data-hub': 'personas' }),
}));
// Панели вкладок — заглушки: доказуема видимость выбранной вкладки, не её содержимое
vi.mock('../tabs/PersonaAutomationTab', () => ({
  PersonaAutomationTab: () => createElement('div', { 'data-testid': 'tab-stub-automation' }),
}));
vi.mock('../tabs/PersonaMemoryTab', () => ({
  PersonaMemoryTab: () => createElement('div', { 'data-testid': 'tab-stub-memory' }),
}));
vi.mock('../tabs/PersonaTasksTab', () => ({
  PersonaTasksTab: () => createElement('div', { 'data-testid': 'tab-stub-tasks' }),
}));
vi.mock('../../../features/personas/PersonaBindingsPanel', () => ({
  PersonaBindingsPanel: () => createElement('div', { 'data-testid': 'tab-stub-bindings' }),
}));
vi.mock('../tabs/PersonaRightsTab', () => ({
  PersonaRightsTab: () => createElement('div', { 'data-testid': 'tab-stub-rights' }),
}));
// Вердикт 2b2205d7, п.1: обзор цепочек на визитке и форма правки — заглушки;
// их собственное содержимое проверяют свои тесты (PersonaModelsTab.test и т.д.)
vi.mock('../tabs/PersonaModelsTab', () => ({
  PersonaModelsTab: () => createElement('div', { 'data-testid': 'models-overview-stub' }),
}));
vi.mock('../../../features/personas/PersonaForm', () => ({
  PersonaForm: () => createElement('div', { 'data-testid': 'persona-form-stub' }),
}));

// lib/nav — НАСТОЯЩИЙ: адрес и history.state проверяются как видимое состояние
const { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, reactProps, textNodes } =
  await import('../../../components/chat/__tests__/fakeDom');

// Среда рельса (шаг F): студию монтирует IslandScaffold+PanelZone — PanelShell
// анимируется rAF, Zone пишет CSS-переменные в documentElement; стабы как у
// SpecialtiesRail.test
function stubRailEnvironment() {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
    g.cancelAnimationFrame = () => {};
  }
  if (typeof g.ResizeObserver !== 'function') {
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  const doc = g.document as { documentElement?: unknown } | undefined;
  if (doc && doc.documentElement == null) {
    doc.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
  }
  const win = g.window as Record<string, unknown> | undefined;
  if (win) { win.innerWidth = 1280; win.innerHeight = 800; }
}

const { PersonasStudioScreen } = await import('../PersonasStudioScreen');

type FNodeT = ReturnType<typeof mount>['container'];

let root: { unmount: () => void } | null = null;
let onHubTab: ReturnType<typeof vi.fn>;

const win = () => globalThis.window as unknown as {
  location: { hash: string };
  history: { state: unknown; pushState: (s: unknown, t: string, h: string) => void; replaceState: (s: unknown, t: string, h: string) => void };
};

function persona(over: Partial<Persona> & Pick<Persona, 'id'>): Persona {
  return {
    ownerId: 'me', name: 'Имя', handle: over.id, scope: 'global',
    avatar: { kind: 'initials' }, memoryEnabled: true,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  } as Persona;
}

// Уникальные роли — заголовок h2 визитки (lines.primary) опознаёт открытую персону
const G1 = persona({ id: 'g1', role: 'Ассистент', name: 'Ольга', handle: 'olga' });
const G2 = persona({ id: 'g2', role: 'Наставник', name: 'Лев', handle: 'lev' });
const T1 = persona({ id: 't1', role: 'Дизайнер', name: 'Светлана', handle: 'sveta', scope: 'project', projectId: 'p1', specialtyKey: 'designer' });

const textOf = (container: FNodeT): string => (textNodes(container as never) as string[]).join('');

// Узел-кнопка с текстом подписи (в fakeDom нет поиска по тексту — обход дерева)
function findByText(container: FNodeT, text: string, nodeName = 'BUTTON'): FNodeT | null {
  let hit: FNodeT | null = null;
  const walk = (n: FNodeT) => {
    if (hit) return;
    if (n.nodeType === 1) {
      if (n.nodeName === nodeName && (textNodes(n) as string[]).join('').includes(text)) { hit = n; return; }
      for (const c of n.childNodes) walk(c as FNodeT);
    }
  };
  walk(container);
  return hit;
}

// h2 визитки (единственный при открытой персоне): текст = роль персоны
const profileTitle = (container: FNodeT): string => {
  const h2s = (container as unknown as { querySelectorAll: (s: string) => FNodeT[] }).querySelectorAll('h2');
  return h2s.length ? (textNodes(h2s[0]) as string[]).join('') : '';
};

// Клик по узлу. Строка каталога — обёртка [data-persona-id] (шаг F): onClick живёт
// на внутреннем [data-testid="list-row"] примитива — без обработчика клик уходит внутрь
const click = (node: FNodeT | null) => {
  if (!node) throw new Error('узел не найден');
  let target = node;
  let props = reactProps(target as never);
  if (!props?.onClick) {
    const inner = findNodeByAttr(target as never, 'data-testid', 'list-row');
    if (inner) { target = inner; props = reactProps(inner as never); }
  }
  const onClick = props?.onClick as (() => void) | undefined;
  if (!onClick) throw new Error('у узла нет onClick');
  act(() => { onClick(); });
};

// Активная вкладка стрипа студии (aria-selected) и видимость её панели
const activeTabId = (container: FNodeT): string | null => {
  for (const id of ['bindings', 'automation', 'memory', 'tasks']) {
    const tab = findNodeByAttr(container, 'data-testid', `studio-tab-${id}`);
    if (tab?.getAttribute('aria-selected') === 'true') return id;
  }
  return null;
};
const panelVisible = (container: FNodeT, label: string): boolean => {
  const panel = findNodeByAttr(container, 'aria-label', label);
  if (!panel) return false;
  const style = (panel as unknown as { style: Record<string, string> }).style;
  return !panel.getAttribute('hidden') && style.display !== 'none';
};

async function renderScreen(hash: string) {
  win().location.hash = hash;
  let container!: FNodeT;
  await act(async () => {
    const r = mount(createElement(PersonasStudioScreen, {
      auth: {} as never, onLogout: () => {}, onHubTab, project: null,
    }));
    root = r.root as unknown as { unmount: () => void };
    container = r.container;
    // ensurePersonasLoaded().finally(setReady) — микрозадача монтирования
    await Promise.resolve();
  });
  return container;
}

describe('маршруты студии персон (вердикт 072bcdb3, 5 блокеров)', () => {
  beforeAll(() => {
    installFakeDom();
    stubRailEnvironment();
    const w = win();
    w.location = { hash: '#/personas' };
    w.history = {
      state: null,
      pushState(s: unknown, _t: string, h: string) { m.pushes += 1; w.history.state = s; w.location.hash = h; },
      replaceState(s: unknown, _t: string, h: string) { m.replaces += 1; w.history.state = s; w.location.hash = h; },
    };
  });
  afterAll(() => { uninstallFakeDom(); });
  beforeEach(() => {
    m.personas = [G1, G2, T1];
    m.me = { defaultPersonaId: null, userId: 'me', role: 'admin' };
    m.projects = [];
    m.mobile = false;
    m.width = 1280;
    m.pushes = 0;
    m.replaces = 0;
    sstore.clear();
    onHubTab = vi.fn();
    win().location.hash = '#/personas';
    win().history.state = null;
  });
  afterEach(() => { root?.unmount(); root = null; });

  // ── п.1: переход в «Специальности» из студии жив ──────────────────────────────
  // Шаг F: десктопный ряд с пилюлями областей ушёл — области студует SectionChip
  // на шапке панели каталога; пункт меню ведёт так же, как пилюля вела раньше
  it('п.1: чип области «Специальности» переключает раздел хоста, а не только адрес', async () => {
    const container = await renderScreen('#/personas');
    // Чип → портал-меню в document.body (menu-карточка ui/Menu в anchor-режиме)
    click(findNodeByAttr(container, 'title', 'Область каталога'));
    const item = findByText(document.body as unknown as FNodeT, 'Специальности');
    expect(item, 'пункта «Специальности» в меню чипа нет').toBeTruthy();
    click(item!);
    // Раздел переключает хост (onHubTab → switchHubTab App): до правки звался
    // один navPush — экран оставался «Персоны»
    expect(onHubTab, 'раздел хаба не переключён').toHaveBeenCalledWith('specialties');
  });

  it('п.1: мостик специальности ведёт в раздел с ключом роли в адресе', async () => {
    const container = await renderScreen('#/personas/t1');
    click(findNodeByAttr(container, 'data-testid', 'profile-specialty'));
    expect(onHubTab).toHaveBeenCalledWith('specialties');
    // Ключ роли доехал до адреса: SpecialtiesStudioScreen прочитает его при монтаже
    expect(win().location.hash, 'ключ роли потерялся в адресе').toBe('#/specialties/designer');
  });

  // ── п.2: «Разделы персоны» делают видимое действие ────────────────────────────
  it('п.2: «Проактивность» визитки открывает видимую вкладку студии', async () => {
    const container = await renderScreen('#/personas/g1');
    expect(textOf(container)).toContain('Разделы персоны');
    click(findByText(container, 'Проактивность'));
    // Визитку сменил стрип вкладок: h2-заголовок визитки исчез, вкладка активна
    expect(profileTitle(container), 'визитка не сменилась вкладками').toBe('');
    expect(activeTabId(container), 'вкладка не стала активной').toBe('automation');
    expect(panelVisible(container, 'Проактивность'), 'панель вкладки не видима').toBe(true);
    expect(panelVisible(container, 'Память'), 'чужая вкладка показана').toBe(false);
    // Адрес следует за разделом: refresh вернёт на ту же вкладку
    expect(win().location.hash, 'вкладка не записана в адрес').toBe('#/personas/g1/automation');
  });

  it('п.2: стрип вкладок переключает разделы видимо (onActiveTab студии)', async () => {
    const container = await renderScreen('#/personas/g1');
    click(findByText(container, 'Проактивность'));
    click(findByText(container, 'Память'));
    expect(activeTabId(container), 'вкладка не переключилась').toBe('memory');
    expect(panelVisible(container, 'Память')).toBe(true);
    expect(panelVisible(container, 'Проактивность')).toBe(false);
  });

  // ── п.3: канал personaView/'automation' потребляется на всех трёх путях ───────
  it('п.3: диплинк #/personas/{id}/automation открывает вкладку «Проактивность»', async () => {
    const container = await renderScreen('#/personas/g1/automation');
    expect(profileTitle(container), 'визитка открыта вместо вкладки').toBe('');
    expect(activeTabId(container), 'вкладка по диплинку не открылась').toBe('automation');
  });

  it('п.3: pending cc_pending_persona_view открывает вкладку и пишет адрес', async () => {
    const container = await renderScreen('#/personas');
    sstore.set('cc_pending_persona_id', 'g1');
    sstore.set('cc_pending_persona_view', 'automation');
    act(() => { window.dispatchEvent({ type: 'cc-open-persona' } as unknown as Event); });
    expect(activeTabId(container), 'вкладка по каналу не открылась').toBe('automation');
    expect(sstore.get('cc_pending_persona_view'), 'канал вкладки не потреблён').toBeUndefined();
    expect(win().location.hash, 'вкладка не записана в адрес').toBe('#/personas/g1/automation');
  });

  it('п.3: popstate-снимок с personaView восстанавливает вкладку', async () => {
    const container = await renderScreen('#/personas/g2');
    act(() => {
      window.dispatchEvent({
        type: 'popstate', state: { screen: 'personas', persona: 'g1', personaView: 'automation' },
      } as unknown as Event);
    });
    expect(activeTabId(container), 'вкладка из снимка не восстановлена').toBe('automation');
    expect(profileTitle(container), 'не та персона из снимка').toBe('');
  });

  // ── п.4: pending с id == personaId экрана применяется, показ = адресу ─────────
  it('п.4: событие с id, равным personaId экрана, возвращает показ на персону канала', async () => {
    const container = await renderScreen('#/personas/g1');
    // Внутренний выбор другой персоны (адрес ушёл за ней, personaId экрана — g1)
    click(findNodeByAttr(container, 'data-persona-id', 'g2'));
    expect(profileTitle(container), 'внутренний выбор не сработал').toBe('Наставник');
    // Канал просит g1 — id равен personaId экрана: без штампа всё было бы no-op
    sstore.set('cc_pending_persona_id', 'g1');
    act(() => { window.dispatchEvent({ type: 'cc-open-persona' } as unknown as Event); });
    expect(profileTitle(container), 'показ не совпал с адресом канала').toBe('Ассистент');
    expect(win().location.hash, 'адрес не обновлён на персону канала').toBe('#/personas/g1');
  });

  // ── п.5: выбор персоны пишется в адрес и переживает повторный заход ──────────
  it('п.5: клик по рейлу пишет персону в адрес; повторный заход сохраняет выбор', async () => {
    const container = await renderScreen('#/personas');
    click(findNodeByAttr(container, 'data-persona-id', 'g1'));
    expect(profileTitle(container), 'выбор не открылся').toBe('Ассистент');
    expect(win().location.hash, 'выбор не записан в адрес').toBe('#/personas/g1');
    // «Возврат в раздел»: свежий монтаж по адресу — выбор восстановлен из него
    root?.unmount(); root = null;
    const again = await renderScreen('#/personas/g1');
    expect(profileTitle(again), 'выбор не пережил повторный заход').toBe('Ассистент');
  });

  // ── Вердикт 2b2205d7 (доработка 8394acef): визитка, вкладки/адрес, «назад» ──

  it('п.1: визитка несёт обзор цепочек, а «Открыть студию персоны» открывает правку', async () => {
    const container = await renderScreen('#/personas/g1');
    // Обзор моделей и цепочек (серверное превью) — секция на самой визитке
    expect(findNodeByAttr(container, 'data-testid', 'models-overview-stub'),
      'обзор цепочек на визитке отсутствует').toBeTruthy();
    // До правки кнопка лишь переписывала тот же адрес — визитка оставалась
    click(findByText(container, 'Открыть студию персоны'));
    expect(findNodeByAttr(container, 'data-testid', 'persona-form-stub'),
      'форма правки не открылась').toBeTruthy();
    expect(profileTitle(container), 'визитка не уступила форму').toBe('');
  });

  it('п.1: читателю проекта «Открыть студию персоны» не показывается', async () => {
    m.projects = [{ id: 'p1', myRole: 'reader' }];
    const container = await renderScreen('#/personas/t1');
    expect(profileTitle(container), 'персона не открылась').toBe('Дизайнер');
    expect(findByText(container, 'Открыть студию персоны'),
      'кнопка правки видна без права editCard').toBeNull();
  });

  it('п.3: «Память» после «Проактивности» — адрес теряет суффикс', async () => {
    const container = await renderScreen('#/personas/g1');
    click(findByText(container, 'Проактивность'));
    expect(win().location.hash, 'вкладка не записана в адрес').toBe('#/personas/g1/automation');
    click(findByText(container, 'Память'));
    expect(activeTabId(container), 'вкладка не переключилась').toBe('memory');
    expect(panelVisible(container, 'Память'), 'панель памяти не видима').toBe(true);
    // Раньше суффикс оставался и refresh возвращал ПРАВИЛА вместо памяти
    expect(win().location.hash, 'адрес разошёлся с панелью').toBe('#/personas/g1');
  });

  it('п.3: вход в правила через вкладку из умений — суффикс добавляется', async () => {
    const container = await renderScreen('#/personas/g1');
    click(findByText(container, 'Умения и привязки'));
    expect(win().location.hash, 'умения записаны лишним суффиксом').toBe('#/personas/g1');
    click(findByText(container, 'Проактивность'));
    expect(activeTabId(container), 'вкладка не переключилась').toBe('automation');
    expect(win().location.hash, 'суффикс не добавлен при входе через вкладку').toBe('#/personas/g1/automation');
  });

  it('п.2: мостик специальности пишет ключ в ту же запись истории — «назад» ведёт к персоне', async () => {
    const container = await renderScreen('#/personas/t1');
    const pushesBefore = m.pushes;
    click(findNodeByAttr(container, 'data-testid', 'profile-specialty'));
    expect(onHubTab).toHaveBeenCalledWith('specialties');
    expect(win().location.hash, 'ключ роли потерялся в адресе').toBe('#/specialties/designer');
    // Ключ не заводит отдельный уровень истории: хост при персоне в снимке пушит
    // корневой адрес, наш ключ его ПЕРЕЗАПИСЫВАЕТ. Студия не пушит — иначе одно
    // «Назад» оседает в промежуточном каталоге вместо визитки персоны
    expect(m.pushes, 'студия добавила лишний уровень истории').toBe(pushesBefore);
  });
});