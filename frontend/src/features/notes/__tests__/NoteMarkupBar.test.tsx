// Х6 (фича b1bbcf43, stepRef Х6): панель разметки редактора заметки
// (макет hub.html#note, ряд «kbar»). Критерий c1: кнопка «Чек-лист» вставляет
// `- [ ] ` В ПОЗИЦИЮ КУРСОРА; мутация «вставка в конец» (from = doc.length)
// обязана краснеть этот тест. Окружение — node + linkedom, как в мобильных
// тестах Ф1/Ф2: клики — dispatchEvent bubbling-событием (кнопка ловит mousedown
// с preventDefault, чтобы каретка редактора не терялась).
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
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
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { NoteMarkupBar, applyMarkup, markupInsertion } = await import('../NoteMarkupBar');
type MarkupView = import('../NoteMarkupBar').MarkupView;

// Заглушка EditorView: курсор в позиции 14 (начало второй строки «вторая»),
// длина документа 20 — «вставка в конец» (from=20) отличается от курсора (14).
function makeView(cursor = 14): MarkupView & { dispatch: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> } {
  return {
    state: { selection: { main: { from: cursor, to: cursor } }, doc: { length: 20 } },
    dispatch: vi.fn(),
    focus: vi.fn(),
  };
}

// Кнопка панели ловит mousedown (не click) — шлём bubbling-событие
function press(el: Element | null) {
  if (!el) throw new Error('кнопка панели не найдена');
  el.dispatchEvent(new win.Event('mousedown', { bubbles: true, cancelable: true }));
}

const btn = (id: string) => doc.querySelector(`[data-testid="markup-${id}"]`);

const roots: { unmount: () => void }[] = [];
afterEach(() => {
  while (roots.length) roots.pop()!.unmount();
  doc.getElementById('root')!.replaceChildren();
});

async function renderBar(getView: () => MarkupView | null, extra: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  // createRoot рендерит асинхронно: без act-обёртки кнопок в документе ещё нет
  await act(async () => { root.render(createElement(NoteMarkupBar, { getView, ...extra })); });
  roots.push(root);
  return root;
}

describe('панель разметки: вставка в позицию курсора', () => {
  it('кнопка «Чек-лист» вставляет «- [ ] » в позицию курсора, а не в конец', async () => {
    const view = makeView(14);
    await renderBar(() => view);
    press(btn('checklist'));
    // Ровно позиция курсора (14), не doc.length (20): мутация «вставка в конец»
    // сдвигает from на 20 и краснит этот expect
    expect(view.dispatch).toHaveBeenCalledWith({ changes: { from: 14, insert: '- [ ] ' } });
    // Фокус редактору возвращается — клавиатура и каретка не теряются
    expect(view.focus).toHaveBeenCalled();
  });

  it('H и список вставляют свои префиксы в курсор', async () => {
    const view = makeView(3);
    await renderBar(() => view);
    press(btn('heading'));
    expect(view.dispatch).toHaveBeenCalledWith({ changes: { from: 3, insert: '### ' } });
    press(btn('list'));
    expect(view.dispatch).toHaveBeenCalledWith({ changes: { from: 3, insert: '- ' } });
  });

  it('ссылка вставляет «[[]]» и ставит каретку между скобками', async () => {
    const view = makeView(5);
    await renderBar(() => view);
    press(btn('link'));
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 5, insert: '[[]]' },
      selection: { anchor: 7, head: 7 },
    });
  });

  it('диктовка текст не вставляет — зовётся колбэк', async () => {
    const view = makeView();
    const onDictation = vi.fn();
    await renderBar(() => view, { onDictation });
    press(btn('dictation'));
    expect(onDictation).toHaveBeenCalled();
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it('без view (редактор ещё не смонтирован) нажатие безопасно', async () => {
    await renderBar(() => null);
    expect(() => press(btn('checklist'))).not.toThrow();
  });
});

describe('чистая функция вставки', () => {
  it('checklist — «- [ ] » в from; dictation — null', () => {
    expect(markupInsertion('checklist', 7)).toEqual({ changes: { from: 7, insert: '- [ ] ' } });
    expect(markupInsertion('dictation', 7)).toBeNull();
  });

  it('applyMarkup диспатчит вставку и возвращает фокус', () => {
    const view = makeView(2);
    applyMarkup(view, 'checklist');
    expect(view.dispatch).toHaveBeenCalledTimes(1);
    expect(view.focus).toHaveBeenCalledTimes(1);
  });
});