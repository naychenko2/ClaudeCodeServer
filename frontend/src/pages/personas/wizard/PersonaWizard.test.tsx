// Мастер персоны: девять шагов проходимы, черновик переживает размонтирование
// (смену вкладки студии), выход при несохранённых правках спрашивает подтверждение.
//
// Окружение — node + fakeDom (как в PersonaBindingsPanel.test.ts): панели умений
// и проактивности подменены заглушками (их собственный контракт проверяется в своих
// тестах), тяжёлые сторы моделей и специальностей — тоже. Проверяем именно мастер:
// навигацию, сохранение шагов, черновик и диалог выхода.
//
// Мутации, на которых тесты краснеют:
//  • не сохранять черновик в хранилище (убрать эффект в useWizardDraft) — «переживает
//    смену вкладки» покраснеет;
//  • не проверять draft.dirty в requestExit — «просит подтверждение» покраснеет;
//  • не подставлять имя из черновика — Далее на шаге 2 останется заблокированной.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Persona } from '../../../types';

// ── Хранилище браузера: черновик живёт в sessionStorage ──
const store = vi.hoisted(() => {
  const m = new Map<string, string>();
  const api = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
  };
  (globalThis as unknown as { sessionStorage: unknown }).sessionStorage = api;
  return api;
});

// ── API: фиксированные ответы ──
const apiMock = vi.hoisted(() => ({
  pantheon: vi.fn(async () => ({ templates: [] })),
  create: vi.fn(),
  update: vi.fn(),
  quickCreate: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(async () => {}),
  bindings: vi.fn(async () => []),
  automation: vi.fn(async () => []),
  bindingTargets: vi.fn(async () => []),
  avatarCaps: vi.fn(async () => ({ generate: false })),
  avatarUrl: vi.fn(() => ''),
  avatarCandidateUrl: vi.fn(() => ''),
  generateAvatar: vi.fn(),
  selectAvatar: vi.fn(),
  uploadAvatar: vi.fn(),
  aiCharacter: vi.fn(),
  list: vi.fn(async () => []),
}));

vi.mock('../../../lib/api', () => ({ api: { personas: apiMock, imageGeneration: { get: async () => null } } }));
vi.mock('../../../lib/breakpoints', () => ({ useIsMobile: () => false, MOBILE_MAX: 600 }));
vi.mock('../../../lib/ai/fabObstacle', () => ({ setFabObstacle: () => () => {} }));
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, usePersonas: () => [], bumpPersonas: () => {} };
});
vi.mock('../../../lib/models', () => ({ useModels: () => [] }));
vi.mock('../../../lib/modelTiers', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/modelTiers')>();
  return { ...orig, useTierModels: () => ({ strong: '', medium: '', weak: '' }) };
});
vi.mock('../../../lib/presets', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/presets')>();
  return { ...orig, usePresets: () => [], routeDisplayLabel: () => '' };
});
vi.mock('../../../lib/specialties', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/specialties')>();
  return { ...orig, useSpecialtyCatalog: () => [], specialtyLabel: () => '' };
});
vi.mock('../../../lib/useSpheres', () => ({ useSpheres: () => [] }));
vi.mock('../../../lib/featureFlags', () => ({ useFeature: () => false, FLAGS: { spheres: 'spheres' } }));
vi.mock('../../../components/RoutePicker', () => ({ RoutePicker: () => null }));
// Панели шагов 5–6 — собственные контракты в своих тестах
vi.mock('../../../features/personas/PersonaBindingsPanel', () => ({ PersonaBindingsPanel: () => createElement('div', null, 'Панель умений') }));
vi.mock('../../../features/personas/PersonaAutomationPanel', () => ({ PersonaAutomationPanel: () => createElement('div', null, 'Панель проактивности') }));

const { installFakeDom, uninstallFakeDom, mount, textNodes } = await import(
  '../../../components/chat/__tests__/fakeDom'
);
const { PersonaWizard } = await import('./PersonaWizard');

// === Фикстура персоны ===
const PERSONA = {
  id: 'per-1', ownerId: 'o-1', name: 'Светлана', role: 'Дизайнер', handle: '@sveta',
  description: 'Рисует макеты', scope: 'global', contract: null,
  avatar: { kind: 'initials', color: 'orange' },
  memoryEnabled: true, createdAt: '', updatedAt: '',
} as Persona;

type FNode = Parameters<typeof textNodes>[0];

function textOf(n: FNode): string {
  let out = '';
  const walk = (x: FNode) => {
    if (x.nodeType === 3) out += x.nodeValue;
    for (const c of x.childNodes) walk(c);
  };
  walk(n);
  return out;
}

function propsOf(n: FNode): Record<string, unknown> | null {
  const key = Object.keys(n).find(k => k.startsWith('__reactProps$'));
  return key ? (n as unknown as Record<string, unknown>)[key] as Record<string, unknown> : null;
}

/** Кнопка с точным текстом и onClick. */
function findButton(container: FNode, label: string): { onClick: () => void } | null {
  let hit: { onClick: () => void } | null = null;
  const walk = (x: FNode) => {
    if (hit) return;
    if (x.nodeType === 1) {
      const p = propsOf(x);
      if (p?.onClick && textOf(x).trim() === label) hit = { onClick: p.onClick as () => void };
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return hit;
}

/** Поле ввода по placeholder: шлёт onChange. */
function typeInto(container: FNode, placeholder: string, value: string): boolean {
  let done = false;
  const walk = (x: FNode) => {
    if (done) return;
    if (x.nodeType === 1 && x.getAttribute('placeholder') === placeholder) {
      const p = propsOf(x);
      if (p?.onChange) {
        (p.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
        done = true;
        return;
      }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return done;
}

/** Весь текст поддерева с нормализованными пробелами (JSX дробит подписи на узлы). */
function plain(n: FNode): string {
  return textOf(n).replace(/\s+/g, ' ').trim();
}

function bodyText(): string {
  const doc = (globalThis as unknown as { document?: { body: FNode } }).document;
  return doc?.body ? textOf(doc.body) : '';
}

function bodyRoot(): FNode | null {
  const doc = (globalThis as unknown as { document?: { body: FNode } }).document;
  return doc?.body ?? null;
}

function renderWizard(opts?: { draftKey?: string; persona?: Persona | null; onExit?: () => void; onDone?: (p: Persona) => void }) {
  return mount(createElement(PersonaWizard, {
    scope: 'global',
    projects: [],
    persona: opts?.persona ?? null,
    draftKey: opts?.draftKey ?? 'test-wizard',
    onExit: opts?.onExit ?? (() => {}),
    onDone: opts?.onDone ?? (() => {}),
  }));
}

async function flush() {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

beforeEach(() => {
  store.clear();
  apiMock.create.mockReset().mockResolvedValue(PERSONA);
  apiMock.update.mockReset().mockResolvedValue(PERSONA);
  apiMock.quickCreate.mockReset().mockResolvedValue(PERSONA);
  apiMock.get.mockReset().mockResolvedValue(PERSONA);
  apiMock.remove.mockReset().mockResolvedValue(undefined);
  apiMock.bindings.mockReset().mockResolvedValue([]);
  apiMock.automation.mockReset().mockResolvedValue([]);
  apiMock.pantheon.mockReset().mockResolvedValue({ templates: [] });
  apiMock.avatarCaps.mockReset().mockResolvedValue({ generate: false });
});

afterAll(uninstallFakeDom);

describe('Мастер персоны — девять шагов', () => {
  it('все девять шагов проходимы, сохранение идёт по шагам', async () => {
    installFakeDom();
    const done = vi.fn();
    const { container, root } = renderWizard({ onDone: done });
    await flush();

    // Старт: все девять подписей шагов на месте
    expect(plain(container)).toContain('1 из 9 · Старт');
    for (const label of ['Старт', 'Основа', 'Характер', 'Поведение', 'Умения', 'Проактивность', 'Доступ', 'Внешность', 'Готово']) {
      expect(plain(container), `подпись шага «${label}»`).toContain(label);
    }

    // Шаг 1 → 2
    await act(async () => { findButton(container, 'Далее')!.onClick(); });
    expect(plain(container)).toContain('2 из 9 · Основа');

    // Имя обязательно: без него «Далее» выключена
    expect(findButton(container, 'Далее'), 'кнопка «Далее» на шаге «Основа»').not.toBeNull();
    await act(async () => {
      expect(typeInto(container, 'Например, Ассистент', 'Светлана'), 'поле имени не найдено').toBe(true);
    });
    await act(async () => { findButton(container, 'Далее')!.onClick(); });
    await flush();
    expect(apiMock.create, 'создание персоны на шаге «Основа»').toHaveBeenCalledTimes(1);
    expect(apiMock.create.mock.calls[0][0]).toMatchObject({ name: 'Светлана' });
    expect(plain(container)).toContain('3 из 9 · Характер');

    // Характер → Поведение → Умения → Проактивность → Доступ → Внешность → Готово
    for (const label of ['Поведение', 'Умения', 'Проактивность', 'Доступ', 'Внешность', 'Готово']) {
      await act(async () => { findButton(container, 'Далее')!.onClick(); });
      await flush();
      expect(plain(container), `переход к шагу «${label}»`).toContain(label);
    }
    expect(plain(container)).toContain('9 из 9 · Готово');
    expect(apiMock.update.mock.calls.length, 'шаги 3, 4, 7, 8 сохраняются').toBeGreaterThanOrEqual(4);

    // «Готово» завершает мастер
    await act(async () => { findButton(container, 'Готово')!.onClick(); });
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0][0]).toMatchObject({ id: 'per-1' });
    act(() => root.unmount());
  });
});

describe('Мастер персоны — черновик', () => {
  it('введённое имя переживает размонтирование (смену вкладки)', async () => {
    installFakeDom();
    const key = 'draft-survives-tab';
    const first = renderWizard({ draftKey: key });
    await flush();
    await act(async () => { findButton(first.container, 'Далее')!.onClick(); });
    await act(async () => {
      expect(typeInto(first.container, 'Например, Ассистент', 'Светлана')).toBe(true);
    });
    await flush();
    act(() => first.root.unmount());

    // Новая вкладка: мастер смонтирован заново с тем же ключом
    apiMock.create.mockClear();
    const second = renderWizard({ draftKey: key });
    await flush();
    expect(plain(second.container), 'восстановлен шаг «Основа»').toContain('2 из 9 · Основа');
    // Имя поднялось из черновика: «Далее» проходит и уходит в создание с этим именем
    await act(async () => { findButton(second.container, 'Далее')!.onClick(); });
    await flush();
    expect(apiMock.create).toHaveBeenCalledTimes(1);
    expect(apiMock.create.mock.calls[0][0]).toMatchObject({ name: 'Светлана' });
    act(() => second.root.unmount());
  });
});

describe('Мастер персоны — подтверждение выхода', () => {
  it('при несохранённых правках выход спрашивает подтверждение', async () => {
    installFakeDom();
    const onExit = vi.fn();
    const { container, root } = renderWizard({ draftKey: 'draft-exit', onExit });
    await flush();
    await act(async () => { findButton(container, 'Далее')!.onClick(); });
    await act(async () => {
      expect(typeInto(container, 'Например, Ассистент', 'Светлана')).toBe(true);
    });
    await flush();

    await act(async () => { findButton(container, 'Отмена')!.onClick(); });
    await flush();
    expect(bodyText(), 'диалог подтверждения выхода').toContain('Выйти без сохранения?');
    expect(onExit, 'выход без подтверждения').not.toHaveBeenCalled();

    // «Остаться» — мастер на месте
    await act(async () => { findButton(bodyRoot()!, 'Остаться')!.onClick(); });
    await flush();
    expect(onExit).not.toHaveBeenCalled();
    expect(plain(container)).toContain('2 из 9 · Основа');

    // «Отмена» → «Выйти» — выход
    await act(async () => { findButton(container, 'Отмена')!.onClick(); });
    await flush();
    await act(async () => { findButton(bodyRoot()!, 'Выйти')!.onClick(); });
    await flush();
    expect(onExit).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it('без правок выход не спрашивает и не оставляет черновика', async () => {
    installFakeDom();
    const onExit = vi.fn();
    const { container, root } = renderWizard({ draftKey: 'draft-clean', onExit });
    await flush();
    await act(async () => { findButton(container, 'Отмена')!.onClick(); });
    await flush();
    expect(bodyText()).not.toContain('Выйти без сохранения?');
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(store.getItem('cc_persona_wizard:v1:global:-:-:-'), 'черновик очищен').toBeNull();
    act(() => root.unmount());
  });
});
