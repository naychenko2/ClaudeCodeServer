// Ф1: баннер знакомства по серверному состоянию (D1, D2, П4). Окружение — node + linkedom,
// как в ProjectRail.child.test: проверяются условия показа, рабочие выходы (decline/restore,
// «Закончить без папок») и освежение DTO. Цвета и вёрстка — не здесь: их смотрят
// lint:design и Вера на стенде.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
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
// localStorage — рабочая карта: «Позже» пишет и читает ключ (единственное локальное
// состояние баннера; источник правды показа — DTO проекта)
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = {
  get: vi.fn(),
  applyPreset: vi.fn(),
  declineIntro: vi.fn(),
  restoreIntro: vi.fn(),
  quickIntro: vi.fn(),
  personasList: vi.fn(),
  personasGet: vi.fn(),
  toasts: [] as { title: string; body: string; kind?: string; action?: { label: string; onClick: () => void } }[],
};

// Путь от этого файла до lib/ на уровень дальше, чем от ProjectIntroCard.tsx: мокается
// тот же модуль, что импортит компонент, а не имя, написанное в его импорте.
// quickIntro/personas — для шторки «Быстро пройти» (Ф2, QuickIntroModal)
vi.mock('../../../lib/api', () => ({
  api: {
    projects: {
      get: h.get, applyPreset: h.applyPreset, declineIntro: h.declineIntro,
      restoreIntro: h.restoreIntro, quickIntro: h.quickIntro,
    },
    personas: { list: h.personasList, get: h.personasGet },
  },
}));
vi.mock('../../../lib/toast', () => ({
  showToast: (title: string, body: string, kind?: string, action?: { label: string; onClick: () => void }) => {
    h.toasts.push({ title, body, kind, action });
  },
}));
vi.mock('../../../lib/defaultPersona', () => ({ useMe: () => ({ userId: 'u1' }) }));
vi.mock('../onboarding/OnboardingPage', () => ({ OPEN_INTRO_EVENT: 'cc-open-intro' }));
vi.mock('../../../lib/ai/fabObstacle', () => ({ setFabObstacle: () => () => {} }));

const { ProjectIntroCard } = await import('../ProjectIntroCard');

type CardProps = ComponentProps<typeof ProjectIntroCard>;

// Владелец 'u1' — useMe выше отдаёт тот же id, гейт владения открыт
const baseProps: CardProps = {
  projectId: 'p1',
  projectName: 'Тест-проект',
  projectOwnerId: 'u1',
  defaultPersonaId: null,
  presetKey: null,
  introState: null,
  isMobile: false,
};

let unmount: (() => void) | null = null;
let rerender: ((props: CardProps) => void) | null = null;
function mount(props: CardProps) {
  const root = createRoot(doc.getElementById('root')!);
  const draw = (p: CardProps) => act(() => { root.render(createElement(ProjectIntroCard, p)); });
  draw(props);
  // Тот же корень, новые props: смена варианта проверяется на ЖИВОМ компоненте
  rerender = draw;
  unmount = () => act(() => { root.unmount(); });
}

const btn = (testId: string) => doc.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
const rootText = () => doc.getElementById('root')!.textContent ?? '';
const fresh = (over: Partial<Project> = {}): Project =>
  ({ id: 'p1', name: 'Тест-проект', rootPath: '/tmp/p1', createdAt: '', updatedAt: '', ...over });

beforeEach(() => {
  store.clear();
  h.get.mockReset();
  h.applyPreset.mockReset();
  h.declineIntro.mockReset();
  h.restoreIntro.mockReset();
  h.quickIntro.mockReset();
  h.personasList.mockReset();
  h.personasGet.mockReset();
  h.personasList.mockResolvedValue([]);
  h.toasts.length = 0;
});
afterEach(() => { unmount?.(); unmount = null; rerender = null; });

describe('ProjectIntroCard · баннер по серверному состоянию (Ф1)', () => {
  it('introState=declined → баннера нет', () => {
    mount({ ...baseProps, introState: 'declined' });
    expect(rootText()).toBe('');
  });

  it('introState=done → баннера нет', () => {
    mount({ ...baseProps, introState: 'done', defaultPersonaId: 'lead1', presetKey: 'docs' });
    expect(rootText()).toBe('');
  });

  it('руководитель есть и каркас pending → «Остался один шаг — папки и правила»', () => {
    mount({ ...baseProps, defaultPersonaId: 'lead1', presetKey: 'pending' });
    expect(rootText()).toContain('Остался один шаг — папки и правила');
  });

  it('нет руководителя → «У проекта пока нет руководителя»', () => {
    mount(baseProps);
    expect(rootText()).toContain('У проекта пока нет руководителя');
  });

  it('руководитель есть, каркас не pending → баннера нет (знакомство завершено)', () => {
    mount({ ...baseProps, defaultPersonaId: 'lead1', presetKey: 'docs' });
    expect(rootText()).toBe('');
  });

  it('«Закончить без папок» → POST /preset none и onProjectUpdated со свежим проектом', async () => {
    h.applyPreset.mockResolvedValue({ created: [], skipped: [] });
    h.get.mockResolvedValue(fresh({ presetKey: 'none' }));
    const onProjectUpdated = vi.fn();
    mount({ ...baseProps, defaultPersonaId: 'lead1', presetKey: 'pending', onProjectUpdated });
    const decline = btn('intro-decline');
    expect(decline?.textContent).toContain('Закончить без папок');
    await act(async () => { decline!.click(); });
    expect(h.applyPreset).toHaveBeenCalledWith('p1', 'none');
    expect(h.get).toHaveBeenCalledWith('p1');
    expect(onProjectUpdated).toHaveBeenCalledTimes(1);
    expect(onProjectUpdated.mock.calls[0][0].presetKey).toBe('none');
  });

  it('ответ для другого projectId → onProjectUpdated не вызван', async () => {
    h.applyPreset.mockResolvedValue({ created: [], skipped: [] });
    // Устаревший ответ: сервер вернул проект с другим id — применять нельзя
    h.get.mockResolvedValue(fresh({ id: 'other' }));
    const onProjectUpdated = vi.fn();
    mount({ ...baseProps, defaultPersonaId: 'lead1', presetKey: 'pending', onProjectUpdated });
    await act(async () => { btn('intro-decline')!.click(); });
    expect(h.applyPreset).toHaveBeenCalledTimes(1);
    expect(onProjectUpdated).not.toHaveBeenCalled();
  });

  it('«Позже» в варианте А не прячет вариант Б того же проекта', async () => {
    mount(baseProps);   // вариант А: нет руководителя
    await act(async () => { btn('intro-later')!.click(); });
    expect(store.get('cc_project_intro_later:p1:lead')).toBe('1');
    // Смена варианта: появился руководитель, каркас pending — вариант Б не спрятан
    rerender!({ ...baseProps, defaultPersonaId: 'lead1', presetKey: 'pending' });
    expect(rootText()).toContain('Остался один шаг — папки и правила');
  });

  it('«Позже» в варианте Б не прячет вариант А (ключ включает вариант)', async () => {
    mount({ ...baseProps, defaultPersonaId: 'lead1', presetKey: 'pending' });
    await act(async () => { btn('intro-later')!.click(); });
    expect(store.get('cc_project_intro_later:p1:scaffold')).toBe('1');
    // Руководитель пропал — вариант А снова показан
    rerender!({ ...baseProps, defaultPersonaId: null, presetKey: 'pending' });
    expect(rootText()).toContain('У проекта пока нет руководителя');
  });

  it('«Больше не предлагать» → POST /intro/decline; «Вернуть» → POST /intro/restore', async () => {
    h.declineIntro.mockResolvedValue({ introState: 'declined' });
    h.restoreIntro.mockResolvedValue({ introState: null });
    h.get.mockResolvedValue(fresh({ introState: 'declined' }));
    mount(baseProps);
    await act(async () => { btn('intro-decline')!.click(); });
    expect(h.declineIntro).toHaveBeenCalledWith('p1');
    const toast = h.toasts.find(t => t.body.includes('больше не предлагаю'));
    expect(toast).toBeTruthy();
    expect(toast!.body).toContain('«Тест-проект»');
    expect(toast!.action?.label).toBe('Вернуть');
    // Клик «Вернуть» — restore и освежение DTO
    await act(async () => { toast!.action!.onClick(); });
    expect(h.restoreIntro).toHaveBeenCalledWith('p1');
    expect(h.get).toHaveBeenCalledWith('p1');
  });

  it('Ф2: главная кнопка — «Быстро пройти», «Настроить подробнее» осталась отдельной', () => {
    mount(baseProps);
    expect(btn('intro-quick')?.textContent).toContain('Быстро пройти');
    expect(btn('intro-primary')?.textContent).toContain('Настроить подробнее');
  });

  it('Ф2: «Быстро пройти» открывает шторку «Быстро пройти знакомство»', async () => {
    mount(baseProps);
    await act(async () => { btn('intro-quick')!.click(); });
    // Шторка — портал в document.body, не в #root
    expect(doc.body.textContent).toContain('Быстро пройти знакомство');
  });

  it('отказ decline → тост ошибки, без падения', async () => {
    h.declineIntro.mockRejectedValue(new Error('Сервер недоступен'));
    mount(baseProps);
    await act(async () => { btn('intro-decline')!.click(); });
    const toast = h.toasts.find(t => t.kind === 'error');
    expect(toast).toBeTruthy();
    expect(toast!.body).toBe('Сервер недоступен');
    // Кнопка снова жива после отказа
    expect(btn('intro-decline')?.hasAttribute('disabled')).toBe(false);
  });
});