// PersonaAvatar: картинка с `?v=<file>`, фолбэк на инициалы, fill и пульс «говорит».
// Окружение — node + linkedom, как в CompanionSelector.test.tsx.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../types';
import { C } from '../../lib/design';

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
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Стор персон тянет транспорт SignalR на уровне модуля — в node заглушаем
vi.mock('../../lib/signalr', () => ({
  joinUser: () => Promise.resolve(),
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));
// URL аватара уже несёт access_token, v и size — компонент только подменяет версию
vi.mock('../../lib/api', () => ({
  api: {
    personas: {
      avatarUrl: () => '/api/personas/per-1/avatar?access_token=t&v=old.webp&size=64&t=2',
    },
  },
}));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PersonaAvatar } = await import('./PersonaAvatar');

const INITIALS = {
  id: 'per-1', ownerId: 'u-1', name: 'Светлана Ветрова', handle: 'svetlana', scope: 'global',
  avatar: { kind: 'initials', color: 'purple' },
} as unknown as Persona;

const IMAGE = {
  id: 'per-1', ownerId: 'u-1', name: 'Светлана Ветрова', handle: 'svetlana', scope: 'global',
  avatar: { kind: 'image', color: 'green', imageFile: 'old.webp' },
} as unknown as Persona;

let detach: (() => void) | null = null;
afterEach(() => { const f = detach; detach = null; if (f) f(); });

function render(node: ReactElement): void {
  const prev = detach; detach = null; if (prev) prev();
  const root = createRoot(doc.getElementById('root')!);
  act(() => { root.render(node); });
  detach = () => act(() => { root.unmount(); });
}

describe('PersonaAvatar', () => {
  it('без картинки — инициалы на цвете персоны', () => {
    render(createElement(PersonaAvatar, { persona: INITIALS, size: 40 }));
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.getElementById('root')!.textContent).toBe('СВ');
  });

  it('своя картинка отдаёт URL с версией файла из аватара', () => {
    render(createElement(PersonaAvatar, { persona: IMAGE, size: 40 }));
    const src = doc.querySelector('img')?.getAttribute('src') ?? '';
    expect(src).toContain('v=old.webp');
    expect(src).toContain('access_token=t');
  });

  it('явная версия перекрывает версию файла и сохраняет прочие параметры', () => {
    render(createElement(PersonaAvatar, { persona: IMAGE, size: 40, version: 'new.webp' }));
    const src = doc.querySelector('img')?.getAttribute('src') ?? '';
    expect(src).toContain('v=new.webp');
    expect(src).not.toContain('v=old.webp');
    expect(src).toContain('access_token=t');
    expect(src).toContain('size=64');
  });

  it('пустая версия не перекрывает версию файла', () => {
    render(createElement(PersonaAvatar, { persona: IMAGE, size: 40, version: '   ' }));
    expect(doc.querySelector('img')?.getAttribute('src')).toContain('v=old.webp');
  });

  it('fill растягивает картинку по родителю', () => {
    render(createElement(PersonaAvatar, { persona: IMAGE, size: 40, fill: true }));
    const img = doc.querySelector('img') as unknown as HTMLElement;
    expect(img.style.width).toBe('100%');
    expect(img.style.height).toBe('100%');
  });

  it('кегль инициалов считается от размера', () => {
    render(createElement(PersonaAvatar, { persona: INITIALS, size: 40 }));
    const face = doc.querySelector('div[aria-hidden]') as unknown as HTMLElement;
    expect(face.style.fontSize).toBe('16px');
  });

  it('speaking добавляет два кольца', () => {
    render(createElement(PersonaAvatar, { persona: INITIALS, size: 28, speaking: C.accent }));
    expect(doc.querySelectorAll('.cc-echo-ring').length).toBe(2);
  });
});
