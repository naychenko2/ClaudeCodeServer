// Слой «Отправляется…» (LS-1) и состояние 'unconfirmed' (LS-2). Форму записи
// 'sending' проверяем здесь — текст реплики, вложение и строка «Отправляется…»
// в разметке, и ни одной кнопки: реплика ещё не отправлена, копировать и ветвиться
// не от чего (UserMessageBubble actions=false). У 'unconfirmed' (обрыв на
// sendMessage, исход неизвестен) — честный текст про неустановившуюся связь и
// кнопки «Повторить»/«Убрать»: переотправка только по клику человека (инвариант
// «ни один путь не переотправляет сам»). Клик-тест — клиентский рендер на
// linkedom, паттерн Composer.prefill.test.tsx; тяжёлые хвосты MarkdownContent
// под заглушками, набор — как в ChatFeedProviders.test.tsx. SSR-часть (форма) —
// как раньше: renderToStaticMarkup, контексты со значением по умолчанию
// (проект/дерево null — вложение показывает имя файла), сторовых хуков нет.

import { describe, expect, it, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Шпионы тяжёлых хвостов (набор — как в ChatFeedProviders.test.tsx): рендер настоящий
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('../MermaidDiagram', () => ({ MermaidDiagram: () => null }));
vi.mock('../../lib/api', () => ({
  api: {
    files: {
      getContent: () => Promise.resolve({ content: null, isBinary: false, isImage: false }),
      locate: () => Promise.resolve([]),
    },
  },
}));
vi.mock('../../lib/useInView', () => ({ useInView: () => [() => {}, false] }));
// readStoredToken — без хранилища (среда node); остальное — настоящий модуль
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, readStoredToken: () => null };
});

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { renderToStaticMarkup } = await import('react-dom/server');
const { LocalSendList } = await import('./LocalSendList');
import type { LocalSend } from '../../lib/chatReducer';

const sending = (over: Partial<LocalSend> = {}): LocalSend => ({
  localId: 'ls-1', text: 'посмотри на отчёт', attachedPaths: [], mode: null, seen: 0, state: 'sending',
  ...over,
});
// Запись 'unconfirmed' (LS-2): исход неизвестен — обрыв на sendMessage
const unconfirmed = (over: Partial<LocalSend> = {}): LocalSend => ({
  localId: 'ls-u1', text: 'посмотри на отчёт', attachedPaths: [], mode: null, seen: 0, state: 'unconfirmed',
  ...over,
});

// Текст всей отрендеренной разметки (SSR-строка без тегов) — проверки подписей
const textOf = (html: string): string => html.replace(/<[^>]*>/g, ' ');

// Точный текст карточки 'unconfirmed' (контракт LS-2, критерий c3)
const UNCONFIRMED_TEXT = 'Отправка не подтверждена — связь прервалась. Если реплика уже есть в ленте, просто уберите эту карточку.';

describe('LocalSendList: слой «Отправляется…»', () => {
  it('запись sending: текст реплики, вложение и «Отправляется…» — без кнопок и ветвления', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, {
      outbox: [sending({ attachedPaths: ['notes.md'] })],
      sessionId: 's1',
    }));
    const text = textOf(html);
    expect(text).toContain('посмотри на отчёт');
    // Вложение: без проекта подпись — имя файла (то же правило, что у пузыря ленты)
    expect(text).toContain('notes.md');
    expect(text).toContain('Отправляется…');
    // Ни кнопок, ни ветвления: реплика ещё не отправлена
    expect(html, 'в слое «Отправляется…» появилась кнопка').not.toContain('<button');
    expect(text, 'в слое «Отправляется…» есть ветвление').not.toContain('Ветвление от этого сообщения');
    expect(text, 'в слое «Отправляется…» есть копирование').not.toContain('Скопировать сообщение');
  });

  it('пустой слой не занимает места — в ленте не появляется вовсе', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, { outbox: [], sessionId: 's1' }));
    expect(html).toBe('');
  });

  it('две записи в полёте — два независимых баллона со своей строкой состояния', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, {
      outbox: [sending({ localId: 'ls-1', text: 'первая' }), sending({ localId: 'ls-2', text: 'вторая' })],
      sessionId: 's1',
    }));
    const text = textOf(html);
    expect(text).toContain('первая');
    expect(text).toContain('вторая');
    expect((html.match(/Отправляется…/g) ?? []).length).toBe(2);
    expect((html.match(/data-local-id="ls-1"/g) ?? []).length).toBe(1);
    expect((html.match(/data-local-id="ls-2"/g) ?? []).length).toBe(1);
  });
});

describe('LocalSendList: unconfirmed (LS-2)', () => {
  let mounted: ReturnType<typeof createRoot> | null = null;
  afterEach(() => { mounted?.unmount(); mounted = null; });

  it('запись unconfirmed: честный текст и кнопки «Повторить»/«Убрать» — без «отклонено» и «не принято»', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, {
      outbox: [unconfirmed()],
      sessionId: 's1', onRetry: () => {}, onRemove: () => {},
    }));
    const text = textOf(html);
    // Реплика на месте (пузырь тот же, что у 'sending'), исход — не «Отправляется…»
    expect(text).toContain('посмотри на отчёт');
    expect(text).toContain(UNCONFIRMED_TEXT);
    expect(text).not.toContain('Отправляется…');
    // Кнопки двух действий
    expect(html).toContain('Повторить');
    expect(html).toContain('Убрать');
    // Отказа НЕ было — исход неизвестен: этих слов в разметке нет
    expect(text).not.toContain('отклонено');
    expect(text).not.toContain('не принято');
  });

  it('клик по кнопке зовёт колбэк с localId записи', async () => {
    const onRetry = vi.fn();
    const onRemove = vi.fn();
    const root = createRoot(doc.getElementById('root')!);
    mounted = root;
    act(() => {
      root.render(createElement(LocalSendList, {
        outbox: [unconfirmed({ localId: 'ls-42' })],
        sessionId: 's1', onRetry, onRemove,
      }));
    });
    const buttons = Array.from(doc.querySelectorAll('button'));
    const retry = buttons.find(b => (b.textContent ?? '') === 'Повторить');
    const remove = buttons.find(b => (b.textContent ?? '') === 'Убрать');
    expect(retry, 'кнопка «Повторить» есть').toBeTruthy();
    expect(remove, 'кнопка «Убрать» есть').toBeTruthy();
    act(() => { retry!.dispatchEvent(new win.Event('click', { bubbles: true })); });
    act(() => { remove!.dispatchEvent(new win.Event('click', { bubbles: true })); });
    // Колбэк получает localId записи — действие адресно (счётчик записей в useSession)
    expect(onRetry).toHaveBeenCalledWith('ls-42');
    expect(onRemove).toHaveBeenCalledWith('ls-42');
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});