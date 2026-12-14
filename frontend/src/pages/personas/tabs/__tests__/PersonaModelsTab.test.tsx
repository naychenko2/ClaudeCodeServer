// Вкладка «Модели и цепочки» (доработка 3f851b05): R2-3 — строка-итог битого
// пресета печатается ОДИН раз (RowStatus не дублирует headline поверх RowBody);
// R2-1 — при смене персоны поздний ответ прежней персоны отбрасывается поколением
// и не перетирает состояние новой. Окружение — node + linkedom, как в
// components/personas/PersonaAvatar.test.tsx.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../../../types';
import type { ModelPreviewResponse } from '../../../../features/specialties/types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Превью управляемо: каждый вызов — промис-оттяжка с снимком personaId
type PreviewCall = { personaId: string; tier?: string; resolve: (d: ModelPreviewResponse) => void; reject: (e: Error) => void };
let pending: PreviewCall[] = [];
const preview = vi.fn((opts: { personaId: string; tier?: string }) => new Promise<ModelPreviewResponse>((resolve, reject) => {
  pending.push({ personaId: opts.personaId, tier: opts.tier, resolve, reject });
}));

vi.mock('../../../../lib/api', () => ({
  api: { models: { preview: (opts: { personaId: string; tier?: string }) => preview(opts) } },
}));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PersonaModelsTab } = await import('../PersonaModelsTab');

const RIGHTS = {
  editCard: false, editModelTier: false, automation: false, memoryWrite: false,
  memoryNote: false, bindingWrite: false, skills: false, bindingMcpPlugin: false,
};

const persona = (id: string): Persona => ({
  id, ownerId: 'u-1', name: 'Тест', handle: id, scope: 'global',
  avatar: { kind: 'initials' }, memoryEnabled: true,
  createdAt: '', updatedAt: '',
} as unknown as Persona);

// Все 4 строки (база + 3 тира) одной персоны
const callsOf = (id: string) => pending.filter(c => c.personaId === id);

// Root один на файл: повторный render — ОБНОВЛЕНИЕ пропсов того же экземпляра, без
// размонтирования. Иначе смена персоны в тесте рвала бы компонент, и запоздалый
// setRows умерал в размонтированном инстансе сам собой — gen-гард не проверялся бы.
let root: { render: (node: ReactElement) => void; unmount: () => void } | null = null;
afterEach(() => {
  const r = root; root = null;
  if (r) act(() => { r.unmount(); });
  pending = []; preview.mockClear();
});

function render(node: ReactElement): void {
  if (!root) root = createRoot(doc.getElementById('root')!);
  const r = root;
  act(() => { r.render(node); });
}

const tab = (p: Persona) => createElement(PersonaModelsTab, {
  persona: p, rights: RIGHTS, isMobile: false,
});

const brokenPreview = (name: string | null): ModelPreviewResponse => ({
  model: null, source: null, tier: null, tierOrigin: null, chain: [],
  preset: { id: 'preset-1', name, steps: [], broken: true },
} as ModelPreviewResponse);

const okPreview = (model: string): ModelPreviewResponse => ({
  model, source: 'persona-model', tier: null, tierOrigin: null, chain: [],
  preset: null,
} as ModelPreviewResponse);

describe('PersonaModelsTab · битый пресет (R2-3)', () => {
  it('строка-итог «…удалена» печатается в карточке ОДИН раз', async () => {
    render(tab(persona('per-1')));
    // Разморозить все запросы персоны ответом «битый пресет»
    await act(async () => {
      for (const c of callsOf('per-1')) c.resolve(brokenPreview('Старая цепочка'));
    });
    const card = doc.querySelector('[data-testid="models-chain-card"]')!;
    const hits = (card.textContent ?? '').match(/удалена/g) ?? [];
    expect(hits.length, 'строка-итог битого пресета задвоилась в карточке').toBe(1);
    // И в строках уровней тоже по одному разу
    const tier = doc.querySelector('[data-testid="models-tier-strong"]')!;
    expect(((tier.textContent ?? '').match(/удалена/g) ?? []).length).toBe(1);
  });

  it('обычная строка: headline показан один раз (testid), маршрут не дублируется', async () => {
    render(tab(persona('per-1')));
    await act(async () => {
      for (const c of callsOf('per-1')) c.resolve(okPreview('claude-x'));
    });
    expect(doc.querySelectorAll('[data-testid="models-headline"]').length).toBe(1);
  });
});

describe('PersonaModelsTab · гонка смены персоны (R2-1)', () => {
  it('поздний ответ прежней персоны не перетирает состояние новой', async () => {
    // Персона A: запросы висят
    render(tab(persona('per-slow')));
    const slowCalls = callsOf('per-slow');
    expect(slowCalls.length).toBe(4);

    // Смена на персону B: новые запросы, быстрый ответ
    render(tab(persona('per-fast')));
    const fastCalls = callsOf('per-fast');
    await act(async () => {
      for (const c of fastCalls) c.resolve(okPreview('fresh-model'));
    });
    expect(doc.querySelector('[data-testid="models-chain-card"]')?.textContent).toContain('fresh-model');

    // Поздний ответ прежней персоны — в новом состоянии не должен появиться
    await act(async () => {
      for (const c of slowCalls) c.resolve(okPreview('stale-model'));
    });
    const card = doc.querySelector('[data-testid="models-chain-card"]')?.textContent ?? '';
    expect(card).toContain('fresh-model');
    expect(card).not.toContain('stale-model');

    // И поздняя ОШИБКА старой персоны не выводит вкладку новой в «превью недоступно»
    render(tab(persona('per-slow2')));
    const slow2 = callsOf('per-slow2');
    render(tab(persona('per-fast2')));
    const fast2 = callsOf('per-fast2');
    await act(async () => {
      for (const c of fast2) c.resolve(okPreview('fresh2-model'));
    });
    await act(async () => {
      for (const c of slow2) c.reject(new Error('timeout'));
    });
    const card2 = doc.querySelector('[data-testid="models-chain-card"]')?.textContent ?? '';
    expect(card2).toContain('fresh2-model');
    expect(card2).not.toContain('Превью недоступно');
  });
});