// M2-B3д-2 · SubjectPickerBody — тело выбора темы, общее для трёх входов
// (список, сегмент, шапка). Блокеры дельта-проверки cebac6a2:
//   • блокер 2 — тихий отказ: вызывающий гасил промис .catch(() => {}) — ветка
//     тоста и строки ошибки тела была мёртвой; контракт: отказ показан (тост «Тема чата»
//     с серверным текстом + строка под полем), ввод сохранён, закрытие — только
//     успехом (закрывает вызывающий; здесь проверяется ветка тела и сохранение ввода);
//   • блокер 3 — гонка создания: клик по существующей теме в полёте PUT реестра
//     запускал перенос, успех создания замещал заказ — выбор человека терялся
//     молча; список тем блокируется на время создания.
// Окружение — node + linkedom, как в ProjectChatsSegment.test.tsx.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: q.includes('max-width'),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeEventListener: () => {},
  }),
  innerWidth: 1280,
  innerHeight: 800,
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = String(v); },
  removeItem: (k: string) => { delete lsStore[k]; },
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SubjectPickerBody } = await import('../ChatSubjects');
const { showToast } = await import('../../lib/toast') as unknown as {
  showToast: ReturnType<typeof vi.fn>;
};
type Session = import('../../types').Session;
type ProjectSubject = import('../../types').ProjectSubject;

// Чат удержан вручную («Закреплено вами» — статусная строка и «Вернуть автоматике»)
const chat = { id: 'chat-1', name: 'Чат про релиз', subjectId: 's1', subjectSource: 'human' } as unknown as Session;
const registry = [
  { id: 's1', name: 'Деплой', order: 0, createdBy: 'human' },
  { id: 's2', name: 'Аналитика', order: 1, createdBy: 'ai' },
] as unknown as ProjectSubject[];

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function render(over: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host: host as unknown as HTMLElement });
  await act(async () => {
    root.render(createElement(SubjectPickerBody, {
      chat, registry,
      onPick: () => {}, onCreate: () => Promise.resolve(), onRelease: () => {},
      ...over,
    }));
  });
  return host as unknown as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  showToast.mockReset();
});

const buttons = (host: HTMLElement) => Array.from(host.querySelectorAll('button')) as HTMLButtonElement[];
const buttonByText = (host: HTMLElement, text: string) =>
  buttons(host).find(b => (b.textContent ?? '').includes(text));
const field = (host: HTMLElement) => host.querySelector('input') as HTMLInputElement | null;

// Ввод в controlled-поле: сеттер прототипа (приём typeIn из ProjectChatsSegment.test)
async function typeIn(host: HTMLElement, value: string) {
  const el = field(host);
  expect(el, 'поля ввода новой темы нет').toBeTruthy();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el!.value = value;
  await act(async () => { el!.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

async function click(el: HTMLElement | null | undefined, what: string) {
  expect(el, what).toBeTruthy();
  await act(async () => { el!.click(); });
}

// Цепочки .then тело выбора должны завершиться ВНУТРИ act
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

describe('M2-B3д-2 · SubjectPickerBody: отказ создания (блокер 2)', () => {
  it('отказ промиса: тост «Тема чата» с текстом сервера, строка ошибки под полем, ввод сохранён', async () => {
    const onCreate = vi.fn().mockRejectedValue(new Error('Имя содержит ссылку'));
    const host = await render({ onCreate });
    await typeIn(host, 'Тема со ссылкой');
    await click(buttonByText(host, 'Создать'), 'кнопки «Создать» нет');
    expect(onCreate, 'создание не позвано с введённым именем').toHaveBeenCalledWith('Тема со ссылкой');
    await flush();
    expect(showToast, 'отказ создания не показал тост').toHaveBeenCalledWith('Тема чата', 'Имя содержит ссылку', 'info');
    expect(host.textContent, 'строка ошибки под полем не показалась').toContain('Имя содержит ссылку');
    expect(field(host)!.value, 'введённое имя потеряно').toBe('Тема со ссылкой');
  });
});

describe('M2-B3д-2 · SubjectPickerBody: гонка создания (блокер 3)', () => {
  it('во время полёта PUT реестра выбор темы заблокирован, после ответа — активен и зовёт onPick', async () => {
    let pending!: (v: unknown) => void;
    const onCreate = vi.fn().mockImplementation(() => new Promise<unknown>(r => { pending = r; }));
    const onPick = vi.fn();
    const host = await render({ onCreate, onPick });
    await typeIn(host, 'Третья тема');
    await click(buttonByText(host, 'Создать'), 'кнопки «Создать» нет');
    expect(onCreate, 'создание не позвано').toHaveBeenCalledTimes(1);
    // весь список выбора гасится на время полёта: клик по теме в полёте замещал
    // заказ создания и терял выбор человека молча
    for (const label of ['Деплой', 'Аналитика', 'Без темы', 'Вернуть автоматике']) {
      const b = buttonByText(host, label);
      expect(b, `кнопка «${label}» не найдена`).toBeTruthy();
      expect(b!.disabled, `«${label}» активна во время создания`).toBe(true);
    }
    // ответ реестра пришёл — блокировка снята, выбор снова работает
    await act(async () => { pending(registry); });
    await flush();
    const dep = buttonByText(host, 'Деплой');
    expect(dep, 'после ответа кнопка темы не найдена').toBeTruthy();
    expect(dep!.disabled, 'после ответа темы остались заблокированными').toBe(false);
    await click(dep, 'активная тема не найдена');
    expect(onPick, 'клик по активной теме не позвал onPick').toHaveBeenCalledWith('s1');
  });
});