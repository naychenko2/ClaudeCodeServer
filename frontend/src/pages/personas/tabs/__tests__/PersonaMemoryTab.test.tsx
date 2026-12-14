// Вкладка «Память» (доработка 3f851b05): R2-5 — ошибка загрузки фокуса показывается
// своей строкой с повтором, а не «Фокус не задан.»; R2-6 — поздний ответ прежней
// персоны не перетирает состояние новой (поколение). Окружение — node + linkedom.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { parseHTML } from 'linkedom';
import type { Persona, PersonaWorkingFocus } from '../../../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Фокус управляемо: каждый вызов — промис-оттяжка с снимком personaId
type FocusCall = { personaId: string; resolve: (f: PersonaWorkingFocus | null) => void; reject: (e: Error) => void };
let pending: FocusCall[] = [];
const focus = vi.fn((id: string) => new Promise<PersonaWorkingFocus | null>((resolve, reject) => {
  pending.push({ personaId: id, resolve, reject });
}));
const clearFocus = vi.fn(() => Promise.resolve());

vi.mock('../../../../lib/api', () => ({
  api: { personas: { focus: (id: string) => focus(id), clearFocus: (id: string) => clearFocus(id) } },
}));
// Панель памяти и тосты в этой вкладке не предмет — заглушены
vi.mock('../../../../features/personas/PersonaMemoryPanel', () => ({
  PersonaMemoryPanel: () => null,
}));
vi.mock('../../../../lib/toast', () => ({ showToast: vi.fn() }));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PersonaMemoryTab } = await import('../PersonaMemoryTab');

const RIGHTS = {
  editCard: false, editModelTier: false, automation: false, memoryWrite: true,
  memoryNote: false, bindingWrite: false, skills: false, bindingMcpPlugin: false,
};

// memoryEnabled=false — панель памяти не рендерится вовсе (моки всё равно на месте)
const persona = (id: string): Persona => ({
  id, ownerId: 'u-1', name: 'Тест', handle: id, scope: 'global',
  avatar: { kind: 'initials' }, memoryEnabled: false,
  createdAt: '', updatedAt: '',
} as unknown as Persona);

const callsOf = (id: string) => pending.filter(c => c.personaId === id);

// Root один на файл: повторный render — ОБНОВЛЕНИЕ пропсов того же экземпляра, без
// размонтирования (иначе запоздалый setRows умерал в размонтированном инстансе сам
// собой, и gen-гард не проверялся бы).
let root: { render: (node: ReactElement) => void; unmount: () => void } | null = null;
afterEach(() => {
  const r = root; root = null;
  if (r) act(() => { r.unmount(); });
  pending = []; focus.mockClear(); clearFocus.mockClear();
});

function render(node: ReactElement): void {
  if (!root) root = createRoot(doc.getElementById('root')!);
  const r = root;
  act(() => { r.render(node); });
}

const tab = (p: Persona) => createElement(PersonaMemoryTab, {
  persona: p, rights: RIGHTS, role: null, project: null, isMobile: false,
});

const FOCUS: PersonaWorkingFocus = { what: 'Правлю верстку чата', nextStep: 'Проверить на 360' } as PersonaWorkingFocus;

const focusBlock = () => doc.querySelector('[data-testid="memory-focus"]')!;

describe('PersonaMemoryTab · ошибка загрузки фокуса (R2-5)', () => {
  it('сбой загрузки — своя строка с повтором, а не «Фокус не задан.»', async () => {
    render(tab(persona('per-1')));
    await act(async () => {
      for (const c of callsOf('per-1')) c.reject(new Error('network'));
    });
    expect(focusBlock().textContent).toContain('Не удалось загрузить фокус');
    expect(focusBlock().textContent).not.toContain('Фокус не задан');
    expect(doc.querySelector('[data-testid="memory-focus-error"]')).not.toBeNull();
    // Кнопка «Сбросить» при неизвестном фокусе не предлагается
    expect(doc.querySelector('[data-testid="memory-focus-clear"]')).toBeNull();
  });

  it('204 без фокуса — штатное «Фокус не задан.», ошибки нет', async () => {
    render(tab(persona('per-1')));
    await act(async () => {
      for (const c of callsOf('per-1')) c.resolve(null);
    });
    expect(focusBlock().textContent).toContain('Фокус не задан');
    expect(doc.querySelector('[data-testid="memory-focus-error"]')).toBeNull();
  });

  it('фокус пришёл — текст и следующий шаг', async () => {
    render(tab(persona('per-1')));
    await act(async () => {
      for (const c of callsOf('per-1')) c.resolve(FOCUS);
    });
    expect(focusBlock().textContent).toContain('Правлю верстку чата');
    expect(focusBlock().textContent).toContain('Проверить на 360');
  });

  it('«Повторить» после сбоя перечитывает фокус и убирает ошибку', async () => {
    render(tab(persona('per-1')));
    await act(async () => {
      for (const c of callsOf('per-1')) c.reject(new Error('network'));
    });
    expect(doc.querySelector('[data-testid="memory-focus-error"]')).not.toBeNull();
    const btn = doc.querySelector('[data-testid="memory-focus-retry"]') as unknown as HTMLElement;
    await act(async () => { btn.click(); });
    const retryCalls = callsOf('per-1');
    expect(retryCalls.length).toBe(2);
    await act(async () => {
      retryCalls[1].resolve(FOCUS);
    });
    expect(doc.querySelector('[data-testid="memory-focus-error"]')).toBeNull();
    expect(focusBlock().textContent).toContain('Правлю верстку чата');
  });
});

describe('PersonaMemoryTab · гонка смены персоны (R2-6)', () => {
  it('поздний ответ прежней персоны не перетирает фокус новой', async () => {
    // Персона A висит
    render(tab(persona('per-slow')));
    const slowCalls = callsOf('per-slow');
    expect(slowCalls.length).toBe(1);

    // Смена на персону B, быстрый ответ
    render(tab(persona('per-fast')));
    await act(async () => {
      for (const c of callsOf('per-fast')) c.resolve(null);
    });
    expect(focusBlock().textContent).toContain('Фокус не задан');

    // Поздний ответ A с ЧУЖИМ фокусом — состояние B не должно измениться
    await act(async () => {
      for (const c of slowCalls) c.resolve(FOCUS);
    });
    expect(focusBlock().textContent).toContain('Фокус не задан');
    expect(focusBlock().textContent).not.toContain('Правлю верстку чата');
  });

  it('поздняя ошибка прежней персоны не показывает ошибку у новой', async () => {
    render(tab(persona('per-slow')));
    const slowCalls = callsOf('per-slow');
    render(tab(persona('per-fast')));
    await act(async () => {
      for (const c of callsOf('per-fast')) c.resolve(FOCUS);
    });
    await act(async () => {
      for (const c of slowCalls) c.reject(new Error('network'));
    });
    expect(doc.querySelector('[data-testid="memory-focus-error"]')).toBeNull();
    expect(focusBlock().textContent).toContain('Правлю верстку чата');
  });
});