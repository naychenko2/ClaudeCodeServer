// Ф2: шторка «Быстро пройти знакомство». Окружение — node + linkedom, как в
// ProjectIntroCard.test: проверяются тело запроса (дефолт и выбор персоны),
// ветки отказа (500/502/409), гонка двойного клика, размонтирование во время
// запроса и успех под React.StrictMode (R-Ф2: aliveRef не должен залипать).
// Цвета и вёрстка — не здесь: их смотрят lint:design и Вера на стенде.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement, StrictMode } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../../types';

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

// Unhandled rejection — 0 (критерий c2): ловим все за всё время файла
const unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => unhandled.push(r);

const h = {
  quickIntro: vi.fn(),
  get: vi.fn(),
  personasList: vi.fn(),
  personasGet: vi.fn(),
};

// Путь от этого файла до lib/ на уровень дальше, чем от QuickIntroModal.tsx: мокается
// тот же модуль, что импортит компонент (приём ProjectIntroCard.test.tsx)
vi.mock('../../../lib/api', () => ({
  api: {
    projects: { quickIntro: h.quickIntro, get: h.get },
    personas: { list: h.personasList, get: h.personasGet },
  },
}));

const { QuickIntroModal } = await import('../QuickIntroModal');

type ModalProps = ComponentProps<typeof QuickIntroModal>;

const baseProps: ModalProps = {
  projectId: 'p1',
  projectName: 'Тест-проект',
  leadPersonaId: null,
  presetKey: 'pending',
  onClose: () => {},
};

let unmount: (() => void) | null = null;
// strict=true — обёртка в React.StrictMode: в dev React прогоняет эффекты
// mount → cleanup → mount, как на дев-стенде (R-Ф2)
async function mount(props: ModalProps, strict = false) {
  const root = createRoot(doc.getElementById('root')!);
  const el = strict
    ? createElement(StrictMode, null, createElement(QuickIntroModal, props))
    : createElement(QuickIntroModal, props);
  await act(async () => { root.render(el); });
  unmount = () => { act(() => { root.unmount(); }); };
}

const btnByText = (label: string) =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === label) as HTMLElement | undefined;
const bodyText = () => doc.body.textContent ?? '';

// Смена значения нативного select: React-props onChange напрямую — linkedom не умеет
// select-события (тот же приём, что changeSelect в UserManagementModal.test.tsx)
const changeSelect = async (el: Element, v: string) => {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (el as unknown as Record<string, unknown>)[key] as { onChange?: (e: { target: { value: string } }) => void }
    : undefined;
  await act(async () => { props?.onChange?.({ target: { value: v } }); });
};

const persona = (id: string, name: string): Persona => ({ id, name } as unknown as Persona);
const httpErr = (status: number, body?: Record<string, unknown>) =>
  Object.assign(new Error('отказ'), { status, body });

beforeEach(() => {
  process.on('unhandledRejection', onUnhandled);
  h.quickIntro.mockReset();
  h.get.mockReset();
  h.personasList.mockReset();
  h.personasGet.mockReset();
  h.personasList.mockResolvedValue([]);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  unmount?.();
  unmount = null;
});

describe('QuickIntroModal · быстрый проход (Ф2)', () => {
  it('по умолчанию тело запроса {presetKey:"none"} без leadPersonaId', async () => {
    h.quickIntro.mockResolvedValue({ leadPersonaId: 'lead1', preset: null });
    h.get.mockResolvedValue({ id: 'p1' });
    await mount(baseProps);
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(h.quickIntro).toHaveBeenCalledWith('p1', { presetKey: 'none' });
  });

  it('выбор персоны команды → leadPersonaId в теле', async () => {
    h.personasList.mockResolvedValue([persona('per1', 'Аня')]);
    h.quickIntro.mockResolvedValue({ leadPersonaId: 'per1', preset: null });
    h.get.mockResolvedValue({ id: 'p1' });
    await mount(baseProps);
    const sel = doc.querySelector('select')!;
    await changeSelect(sel, 'per1');
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(h.quickIntro).toHaveBeenCalledWith('p1', { presetKey: 'none', leadPersonaId: 'per1' });
  });

  it('назначенный руководитель → «Уже назначен: {имя}», селекта пункта 1 нет', async () => {
    h.personasList.mockResolvedValue([persona('lead1', 'Аня')]);
    await mount({ ...baseProps, leadPersonaId: 'lead1' });
    expect(bodyText()).toContain('Уже назначен: Аня');
    // Единственный селект — пункт 2 «Папки и правила»
    expect(doc.querySelectorAll('select')).toHaveLength(1);
  });

  it('presetKey=null → пункта «Папки и правила» нет', async () => {
    await mount({ ...baseProps, presetKey: null });
    expect(bodyText()).not.toContain('Папки и правила');
    // Единственный селект — пункт 1 «Руководитель проекта»
    expect(doc.querySelectorAll('select')).toHaveLength(1);
  });

  it('ошибка 500 → плашка «Не получилось создать руководителя.» и кнопка «Повторить»', async () => {
    h.quickIntro.mockRejectedValue(httpErr(500));
    await mount(baseProps);
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(bodyText()).toContain('Не получилось создать руководителя.');
    expect(bodyText()).toContain('Ничего не сломалось — повторите, уже созданное я не задвою.');
    expect(btnByText('Повторить')).toBeTruthy();
    expect(unhandled).toHaveLength(0);
  });

  it('ошибка 502 preset_failed → текст про готового руководителя', async () => {
    h.quickIntro.mockRejectedValue(httpErr(502, { code: 'preset_failed' }));
    await mount(baseProps);
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(bodyText()).toContain('Руководитель готов, а папки разложить не вышло. Повторите — существующее я не трону.');
    expect(btnByText('Повторить')).toBeTruthy();
    expect(unhandled).toHaveLength(0);
  });

  it('409 → считать готовым: GET проекта, onProjectUpdated(fresh), закрытие', async () => {
    h.quickIntro.mockRejectedValue(httpErr(409));
    const fresh = { id: 'p1', introState: 'done', introCompletedVia: 'quick' };
    h.get.mockResolvedValue(fresh);
    const onProjectUpdated = vi.fn();
    const onClose = vi.fn();
    await mount({ ...baseProps, onProjectUpdated, onClose });
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(h.get).toHaveBeenCalledWith('p1');
    expect(onProjectUpdated).toHaveBeenCalledWith(fresh);
    expect(onClose).toHaveBeenCalled();
    expect(unhandled).toHaveLength(0);
  });

  it('успех → onProjectUpdated(fresh) и закрытие шторки', async () => {
    h.quickIntro.mockResolvedValue({ leadPersonaId: 'lead1', preset: null });
    const fresh = { id: 'p1', introState: 'done' };
    h.get.mockResolvedValue(fresh);
    const onProjectUpdated = vi.fn();
    const onClose = vi.fn();
    await mount({ ...baseProps, onProjectUpdated, onClose });
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(h.quickIntro).toHaveBeenCalledTimes(1);
    expect(onProjectUpdated).toHaveBeenCalledWith(fresh);
    expect(onClose).toHaveBeenCalled();
    expect(unhandled).toHaveLength(0);
  });

  it('успех под React.StrictMode → onProjectUpdated(fresh) и закрытие (R-Ф2)', async () => {
    // StrictMode в dev прогоняет mount → cleanup → mount. Без восстановления
    // aliveRef.current = true в теле эффекта успешный путь заперт: шторка не
    // закрывается, «Отмена» мертва до перезагрузки
    h.quickIntro.mockResolvedValue({ leadPersonaId: 'lead1', preset: null });
    const fresh = { id: 'p1', introState: 'done' };
    h.get.mockResolvedValue(fresh);
    const onProjectUpdated = vi.fn();
    const onClose = vi.fn();
    await mount({ ...baseProps, onProjectUpdated, onClose }, true);
    await act(async () => { btnByText('Готово, создать')!.click(); });
    expect(h.quickIntro).toHaveBeenCalledTimes(1);
    expect(onProjectUpdated).toHaveBeenCalledWith(fresh);
    expect(onClose).toHaveBeenCalled();
    expect(unhandled).toHaveLength(0);
  });

  it('гонка: два клика «Готово, создать» подряд → 1 вызов quickIntro', async () => {
    h.quickIntro.mockResolvedValue({ leadPersonaId: 'lead1', preset: null });
    h.get.mockResolvedValue({ id: 'p1' });
    await mount(baseProps);
    const btn = btnByText('Готово, создать')!;
    // Оба клика — до перерендера с disabled: щит busyRef обязан поймать их обоих
    await act(async () => { btn.click(); btn.click(); });
    expect(h.quickIntro).toHaveBeenCalledTimes(1);
  });

  it('шторка размонтирована во время запроса → ответ без падения и setState', async () => {
    // StrictMode: к моменту клика эффект уже прошёл цикл cleanup → mount,
    // размонтирование обязано по-прежнему гасить ответ
    let resolveQ: ((v: { leadPersonaId: string; preset: null }) => void) | null = null;
    h.quickIntro.mockReturnValue(new Promise(res => { resolveQ = res; }));
    await mount(baseProps, true);
    await act(async () => { btnByText('Готово, создать')!.click(); });
    act(() => { unmount?.(); unmount = null; });
    await act(async () => { resolveQ?.({ leadPersonaId: 'lead1', preset: null }); });
    expect(unhandled).toHaveLength(0);
  });
});