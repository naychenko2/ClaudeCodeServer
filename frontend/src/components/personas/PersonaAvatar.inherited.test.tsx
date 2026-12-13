// PersonaAvatar с унаследованной картинкой специальности (доработка 3f851b05,
// критерий c1): компонент рисует <img> по URL из api.personas.avatarUrl, а
// построение URL при inheritance.avatar=true живёт в features/personas/api.
// Здесь lib/api подменяется ТОЧЕЧНО: avatarUrl берётся из НАСТОЯЩЕГО
// features/personas/api, остальные методы не нужны — весь graph lib/api (~30
// модулей фич) в тест не тянется. Окружение — node + linkedom, как в
// PersonaAvatar.test.tsx.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
const ls = new Map<string, string>([['cc_token', 'tok']]);
const storage = {
  getItem: (k: string) => ls.get(k) ?? null,
  setItem: (k: string, v: string) => { ls.set(k, v); },
  removeItem: (k: string) => { ls.delete(k); },
};
vi.stubGlobal('localStorage', storage);
vi.stubGlobal('sessionStorage', { ...storage });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// avatarUrl — из настоящего features/personas/api (там логика наследования);
// idb-стор в node не нужен
vi.mock('../../lib/idb', () => ({
  idbGet: async () => undefined, idbSet: async () => undefined, idbDelete: async () => undefined,
  idbKeys: async () => [], idbCountRange: async () => 0, idbRangeStamps: async () => [],
}));
vi.mock('../../lib/api', async () => {
  const { personasApi } = await import('../../features/personas/api');
  return { api: { personas: personasApi.personas } };
});

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PersonaAvatar } = await import('./PersonaAvatar');

const INHERITED = {
  id: 'per-1', ownerId: 'u-1', name: 'Дизайнер Ирина', handle: 'irina', scope: 'project',
  avatar: { kind: 'image', imageFile: 'spec-1.webp' },
  inheritance: { avatar: true }, specialty: 'designer',
} as unknown as Persona;

const OWN = {
  id: 'per-1', ownerId: 'u-1', name: 'Светлана Ветрова', handle: 'svetlana', scope: 'global',
  avatar: { kind: 'image', color: 'green', imageFile: 'own.webp' },
} as unknown as Persona;

let detach: (() => void) | null = null;
afterEach(() => { const f = detach; detach = null; if (f) f(); });

function render(node: ReactElement): void {
  const prev = detach; detach = null; if (prev) prev();
  const root = createRoot(doc.getElementById('root')!);
  act(() => { root.render(node); });
  detach = () => act(() => { root.unmount(); });
}

describe('PersonaAvatar · унаследованная картинка специальности', () => {
  it('inheritance.avatar=true — <img> из каталога специальностей, не ручка персоны', () => {
    render(createElement(PersonaAvatar, { persona: INHERITED, size: 40 }));
    const src = doc.querySelector('img')?.getAttribute('src') ?? '';
    expect(src).toContain('/api/specialties/designer/avatar?');
    expect(src).toContain('v=spec-1.webp');
    expect(src).toContain('access_token=tok');
    expect(src).not.toContain('/api/personas/');
  });

  it('собственная картинка по-прежнему из ручки персоны', () => {
    render(createElement(PersonaAvatar, { persona: OWN, size: 40 }));
    const src = doc.querySelector('img')?.getAttribute('src') ?? '';
    expect(src).toContain('/api/personas/per-1/avatar?');
    expect(src).toContain('v=own.webp');
    expect(src).not.toContain('/api/specialties/');
  });

  it('наследование без специальности — инициалы, а не битая картинка', () => {
    render(createElement(PersonaAvatar, {
      persona: { ...INHERITED, specialty: 'none', specialtyKey: null } as unknown as Persona,
      size: 40,
    }));
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.getElementById('root')!.textContent).toBe('ДИ');
  });
});