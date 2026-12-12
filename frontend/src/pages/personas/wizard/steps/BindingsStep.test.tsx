// Шаг 5 мастера: в степпере «Добавить привязку» доступны ВСЕ девять типов —
// мастер встраивает штатный редактор умений, а не урезанную копию. Список типов
// берём из канонического BINDING_TYPE_ORDER, а не из текста макета: если в
// редакторе появится/пропадёт тип, тест скажет об этом.
//
// Мутация, на которой тест краснеет: отфильтровать любой тип из сетки шага ①
// (например, вернуть `t !== 'plugin'`) — соответствующий кейс не найдёт кнопку.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Persona } from '../../../../types';

vi.mock('../../../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../../lib/signalr')>();
  return { ...orig, onMessage: () => () => {} };
});
vi.mock('../../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../../lib/personas')>();
  return { ...orig, bumpPersonas: vi.fn() };
});
vi.mock('../../../../lib/toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../../lib/api', () => ({
  api: {
    personas: {
      list: vi.fn(async () => []),
      bindings: vi.fn(async () => []),
      addBinding: vi.fn(),
      updateBinding: vi.fn(),
      removeBinding: vi.fn(),
      setBindings: vi.fn(),
      bindingTargets: vi.fn(async () => []),
      aiBindingCondition: vi.fn(),
      suggestBindings: vi.fn(),
      generateBindings: vi.fn(),
      applyDefaultBindings: vi.fn(),
      update: vi.fn(),
    },
    plugins: { list: vi.fn(async () => []) },
    skills: { suggest: vi.fn(), installForPersona: vi.fn() },
    specialties: {
      list: vi.fn(async () => [{ key: 'none', label: 'Не задана', executorFamily: false, template: null }]),
      promptSectionsCatalog: vi.fn(async () => ({ textLimit: 1024, sections: [], specialties: {} })),
    },
  },
}));

const { installFakeDom, uninstallFakeDom, mount, textNodes } = await import(
  '../../../../components/chat/__tests__/fakeDom'
);
const { BindingsStep } = await import('./BindingsStep');
const { BINDING_TYPE_META, BINDING_TYPE_ORDER } = await import('../../../../features/personas/bindingMeta');

const PERSONA = {
  id: 'persona-wizard-step5', ownerId: 'o-1', name: 'Тест', role: 'Дизайнер', handle: '@test',
  description: '', scope: 'global', systemPrompt: '', contract: null,
  bindings: [], allProjectsAccess: false, specialty: 'none',
  avatar: { kind: 'initials', color: 'orange' }, memoryEnabled: true,
  createdAt: '', updatedAt: '',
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

/** Кнопка, текст которой содержит подпись (строка типа — иконка + название + подсказка). */
function findButtonByIncludes(container: FNode, label: string): { onClick: () => void } | null {
  let hit: { onClick: () => void } | null = null;
  const walk = (x: FNode) => {
    if (hit) return;
    if (x.nodeType === 1) {
      const p = propsOf(x);
      if (p?.onClick && textOf(x).includes(label)) hit = { onClick: p.onClick as () => void };
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return hit;
}

beforeEach(() => {
  installFakeDom();
});

afterAll(uninstallFakeDom);

describe('Шаг 5 мастера — все девять типов привязок', () => {
  it('степпер «Добавить привязку» показывает все девять типов', async () => {
    const { container, root } = mount(createElement(BindingsStep, {
      persona: PERSONA, projects: [], accent: 'var(--c-accent)', isMobile: false,
    }));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    const add = findButton(container, 'Добавить привязку');
    expect(add, 'кнопка «Добавить привязку» не найдена').not.toBeNull();
    await act(async () => { add!.onClick(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });

    expect(BINDING_TYPE_ORDER).toHaveLength(9);
    for (const type of BINDING_TYPE_ORDER) {
      const name = BINDING_TYPE_META[type].name;
      expect(findButtonByIncludes(container, name), `тип привязки «${name}» недоступен`).not.toBeNull();
    }
    act(() => root.unmount());
  });
});
