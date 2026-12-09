// Ф2: строка-итог «Проект готов к работе». Окружение — node + linkedom, как в
// ProjectIntroCard.test: условие показа (introCompletedVia + ключ localStorage),
// тексты с именем руководителя и пресетом, «Закрыть» пишет ключ, «Открыть команду»
// зовёт onOpenTeam (на мобиле кнопки нет).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../../types';
import type { Project } from '../types';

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
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
// localStorage — рабочая карта: «Закрыть» пишет ключ «итог видел»
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = { personasGet: vi.fn() };

vi.mock('../../../lib/api', () => ({
  api: { personas: { get: h.personasGet } },
}));

const { IntroDoneStrip } = await import('../IntroDoneStrip');

type StripProps = ComponentProps<typeof IntroDoneStrip>;

const lead = { id: 'lead1', name: 'Аня' } as unknown as Persona;

const baseProject: Project = {
  id: 'p1', name: 'Тест-проект', rootPath: '/tmp/p1', createdAt: '', updatedAt: '',
  introCompletedVia: 'quick', defaultPersonaId: 'lead1', presetKey: 'docs',
};

let unmount: (() => void) | null = null;
async function mount(props: StripProps) {
  const root = createRoot(doc.getElementById('root')!);
  await act(async () => { root.render(createElement(IntroDoneStrip, props)); });
  unmount = () => { act(() => { root.unmount(); }); };
}

const rootText = () => doc.getElementById('root')!.textContent ?? '';
const statusEl = () => doc.querySelector('[role="status"]');
const btnByText = (label: string) =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === label
    || (b.getAttribute('aria-label') ?? '') === label) as HTMLElement | undefined;

beforeEach(() => {
  store.clear();
  h.personasGet.mockReset();
  h.personasGet.mockResolvedValue(lead);
});
afterEach(() => { unmount?.(); unmount = null; });

describe('IntroDoneStrip · строка-итог (Ф2)', () => {
  it('introCompletedVia=quick → role=status с текстом, именем лидера и пресетом', async () => {
    await mount({ project: baseProject, isMobile: false });
    expect(statusEl()).toBeTruthy();
    expect(rootText()).toContain('Проект готов к работе.');
    expect(rootText()).toContain('Чаты ведёт «Аня».');
    expect(rootText()).toContain('Папки и правила: Документный проект.');
  });

  it('presetKey=none → части про папки нет', async () => {
    await mount({ project: { ...baseProject, presetKey: 'none' }, isMobile: false });
    expect(rootText()).toContain('Проект готов к работе.');
    expect(rootText()).not.toContain('Папки и правила');
  });

  it('ключ «итог видел» → строки нет', async () => {
    store.set('cc_project_intro_done_seen:p1', '1');
    await mount({ project: baseProject, isMobile: false });
    expect(statusEl()).toBeNull();
  });

  it('introCompletedVia=interview → строки нет', async () => {
    await mount({ project: { ...baseProject, introCompletedVia: 'interview' }, isMobile: false });
    expect(statusEl()).toBeNull();
  });

  it('introCompletedVia=null → строки нет', async () => {
    await mount({ project: { ...baseProject, introCompletedVia: null }, isMobile: false });
    expect(statusEl()).toBeNull();
  });

  it('«Закрыть» → ключ записан, строка исчезла', async () => {
    await mount({ project: baseProject, isMobile: false });
    await act(async () => { btnByText('Закрыть')!.click(); });
    expect(store.get('cc_project_intro_done_seen:p1')).toBe('1');
    expect(statusEl()).toBeNull();
  });

  it('«Открыть команду» → onOpenTeam вызван', async () => {
    const onOpenTeam = vi.fn();
    await mount({ project: baseProject, isMobile: false, onOpenTeam });
    await act(async () => { btnByText('Открыть команду')!.click(); });
    expect(onOpenTeam).toHaveBeenCalledTimes(1);
  });

  it('мобила → без «Открыть команду», крестик с aria-label «Закрыть» есть', async () => {
    await mount({ project: baseProject, isMobile: true, onOpenTeam: vi.fn() });
    expect(btnByText('Открыть команду')).toBeUndefined();
    expect(btnByText('Закрыть')).toBeTruthy();
    expect(rootText()).toContain('Проект готов к работе.');
  });

  it('имя руководителя недоступно → строка без части про чаты, не падает', async () => {
    h.personasGet.mockRejectedValue(new Error('офлайн'));
    await mount({ project: baseProject, isMobile: false });
    expect(rootText()).toContain('Проект готов к работе.');
    expect(rootText()).not.toContain('Чаты ведёт');
  });
});