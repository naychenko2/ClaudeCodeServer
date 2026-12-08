// Ф3: диалог «Добавить проект» — «Под ключ» по умолчанию и «Папки и правила».
// Окружение — node + linkedom, как в QuickIntroModal.test: проверяются порядок
// запросов (create → quickIntro → get), тело quickIntro, ветка отказа и гонка
// двойного клика. Вёрстка и цвета — не здесь: их смотрят lint:design и Вера на стенде.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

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
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Unhandled rejection — 0 (критерий c3): ловим все за всё время файла
const unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => unhandled.push(r);

const h = {
  create: vi.fn(),
  quickIntro: vi.fn(),
  get: vi.fn(),
  selectIcon: vi.fn(),
  devicesList: vi.fn(),
  syncAdd: vi.fn(),
};

// Путь от этого файла до lib/ на уровень дальше, чем от dialogs/: мокается
// тот же модуль, что импортит компонент (приём QuickIntroModal.test.tsx)
vi.mock('../../../lib/api', () => ({
  api: {
    projects: { create: h.create, quickIntro: h.quickIntro, get: h.get, selectIcon: h.selectIcon },
    devices: { list: h.devicesList },
    sync: { add: h.syncAdd },
  },
}));
// useAllProjects тянет за собой стор проектов — диалогу нужен только сброс кэша
vi.mock('../useAllProjects', () => ({ invalidateProjectsCache: vi.fn() }));

const { AddProjectDialog } = await import('../dialogs/AddProjectDialog');

type DialogProps = ComponentProps<typeof AddProjectDialog>;

const createdProject = { id: 'p1', name: 'Тест-проект', createdAt: '', updatedAt: '' };
const freshProject = {
  ...createdProject,
  introState: 'done', introCompletedVia: 'quick', presetKey: 'none', defaultPersonaId: 'lead1',
};

const onSuccess = vi.fn();
const onClose = vi.fn();
const baseProps: DialogProps = { groups: [], onSuccess, onClose };

let unmount: (() => void) | null = null;
async function mount(props: DialogProps = baseProps) {
  const root = createRoot(doc.getElementById('root')!);
  await act(async () => { root.render(createElement(AddProjectDialog, props)); });
  unmount = () => { act(() => { root.unmount(); }); };
}

const btnByText = (label: string) =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === label) as HTMLElement | undefined;
const bodyText = () => doc.body.textContent ?? '';

// Смена значения нативного select: React-props onChange напрямую — linkedom не умеет
// select-события (тот же приём, что changeSelect в QuickIntroModal.test.tsx)
const changeSelect = async (el: Element, v: string) => {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (el as unknown as Record<string, unknown>)[key] as { onChange?: (e: { target: { value: string } }) => void }
    : undefined;
  await act(async () => { props?.onChange?.({ target: { value: v } }); });
};

// Название проекта: input в ProjectIconSection, onChange через React-props
const setName = async (v: string) => {
  const el = doc.querySelector('input[placeholder="Название проекта"]')!;
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (el as unknown as Record<string, unknown>)[key] as { onChange?: (e: { target: { value: string } }) => void }
    : undefined;
  await act(async () => { props?.onChange?.({ target: { value: v } }); });
};

const httpErr = (status: number) => Object.assign(new Error('отказ'), { status });

// Тосты: showToast вешает CustomEvent 'cc-local-toast' на window
const toasts: Array<{ title: string; body: string; kind?: string }> = [];
const onToast = (e: Event) => { toasts.push((e as CustomEvent).detail); };

// Порядок запросов — для проверки «создание строго раньше quick»
let order: string[] = [];

beforeEach(() => {
  process.on('unhandledRejection', onUnhandled);
  win.addEventListener('cc-local-toast', onToast);
  h.create.mockReset();
  h.quickIntro.mockReset();
  h.get.mockReset();
  h.selectIcon.mockReset();
  h.devicesList.mockReset();
  h.syncAdd.mockReset();
  onSuccess.mockReset();
  onClose.mockReset();
  toasts.length = 0;
  order = [];
  h.create.mockImplementation(async () => { order.push('create'); return createdProject; });
  h.quickIntro.mockImplementation(async () => { order.push('quick'); return { leadPersonaId: 'lead1', preset: null }; });
  h.get.mockImplementation(async () => { order.push('get'); return freshProject; });
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  win.removeEventListener('cc-local-toast', onToast);
  unmount?.();
  unmount = null;
});

describe('AddProjectDialog · «Под ключ» (Ф3)', () => {
  it('c1: по умолчанию «Под ключ» и «Не нужны»; подтверждение → create, quickIntro {presetKey:"none"}, get — в этом порядке', async () => {
    await mount();
    // Дефолт «Под ключ»: подсказка quick-ветки на месте, поле каркаса есть
    expect(bodyText()).toContain('Сразу создам руководителя проекта');
    const sel = doc.querySelector('select');
    expect(sel).toBeTruthy();
    expect(Array.from(sel!.querySelectorAll('option')).map(o => o.textContent))
      .toEqual(['Не нужны', 'Документный проект', 'Разработка', 'Личное дело']);
    await setName('Тест-проект');
    await act(async () => { btnByText('Создать')!.click(); });
    // Порядок: создание строго раньше quick, затем свежий DTO
    expect(order).toEqual(['create', 'quick', 'get']);
    // Дефолт каркаса «Не нужны» — в теле запроса presetKey:'none'
    expect(h.quickIntro).toHaveBeenCalledWith('p1', { presetKey: 'none' });
    // onSuccess получает СВЕЖИЙ DTO: баннер не загорается, строка-итог видна
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(vi.mocked(onSuccess).mock.calls[0][0].introCompletedVia).toBe('quick');
  });

  it('c2: «С интервью» → quickIntro вызван 0 раз, проект открывается как раньше', async () => {
    await mount();
    await act(async () => { btnByText('С интервью')!.click(); });
    // Подсказка interview-ветки, поле каркаса исчезает
    expect(bodyText()).toContain('После создания откроется короткий разговор о проекте');
    expect(doc.querySelector('select')).toBeNull();
    await setName('Тест-проект');
    await act(async () => { btnByText('Создать')!.click(); });
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.quickIntro).not.toHaveBeenCalled();
    expect(h.get).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(vi.mocked(onSuccess).mock.calls[0][0]).toBe(createdProject);
  });

  it('c2: выбор «Разработка» → тело quick {presetKey:"dev"}', async () => {
    await mount();
    await changeSelect(doc.querySelector('select')!, 'dev');
    await setName('Тест-проект');
    await act(async () => { btnByText('Создать')!.click(); });
    expect(h.quickIntro).toHaveBeenCalledWith('p1', { presetKey: 'dev' });
  });

  it('c3: quick отвечает 500 → проект всё равно открыт, тост ошибки, unhandled 0', async () => {
    h.quickIntro.mockRejectedValue(httpErr(500));
    await mount();
    await setName('Тест-проект');
    await act(async () => { btnByText('Создать')!.click(); });
    // Проект открыт (с старым DTO — баннер загорится)
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(vi.mocked(onSuccess).mock.calls[0][0]).toBe(createdProject);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('error');
    expect(unhandled).toHaveLength(0);
  });

  it('c3: два клика «Создать» подряд → 1 создание', async () => {
    let resolveC: ((v: unknown) => void) | null = null;
    h.create.mockImplementation(() => new Promise(res => { resolveC = res; }));
    await mount();
    await setName('Тест-проект');
    const btn = btnByText('Создать')!;
    // Оба клика — до перерендера с disabled: busyRef обязан поймать их обоих
    await act(async () => { btn.click(); btn.click(); });
    expect(h.create).toHaveBeenCalledTimes(1);
    await act(async () => { resolveC?.(createdProject); });
    expect(h.quickIntro).toHaveBeenCalledTimes(1);
  });

  it('диалог размонтирован во время quick → onSuccess всё равно зовётся, без падения', async () => {
    let resolveQ: ((v: unknown) => void) | null = null;
    h.quickIntro.mockImplementation(() => new Promise(res => { resolveQ = res; }));
    await mount();
    await setName('Тест-проект');
    await act(async () => { btnByText('Создать')!.click(); });
    act(() => { unmount?.(); unmount = null; });
    await act(async () => { resolveQ?.({ leadPersonaId: 'lead1', preset: null }); });
    // Открытие проекта не теряется
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(unhandled).toHaveLength(0);
  });
});