// D · ui/ListRow: строка по таблице М1 (docs/mockups/personas-rail/proposal.md):
// состояния покой / наведение / выбрана / фокус / readOnly / editing / скелетон,
// геометрия (минимум 42, «⋮» 24, на мобиле 40, полоса 4 px), триггеры меню
// («⋮», правый клик, Shift+F10, долгое нажатие — один onMenuOpen) и подавление
// клика после долгого нажатия (приём ChatCard).
//
// Окружение — node + linkedom, как в ChatPocket.test.tsx. Таймеры у linkedom-окна
// есть штатные (window.setTimeout === node-овский), подставлять нечего; DOMRect в
// node отсутствует — стабим класс-заглушку с нужными полями.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 1280,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// Якорь меню — DOMRect (конструктор с полями, которые читает ListRow)
class DOMRectStub {
  x: number; y: number; width: number; height: number;
  top: number; left: number; right: number; bottom: number;
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x; this.y = y; this.width = width; this.height = height;
    this.left = x; this.top = y; this.right = x + width; this.bottom = y + height;
  }
}
vi.stubGlobal('DOMRect', DOMRectStub);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ListRow } = await import('../ListRow');
const { C, R, SHADOW } = await import('../../../lib/design');

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

type RowProps = import('react').ComponentProps<typeof ListRow>;

async function render(props: RowProps = { name: 'Денис', subtitle: 'Backend-разработчик' }) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => { root.render(createElement(ListRow, props)); });
  await act(async () => { await Promise.resolve(); });
  return doc.querySelector('[data-testid="list-row"]') as HTMLElement | null;
}

const menuWrap = () => doc.querySelector('[data-testid="list-row-menu"]') as HTMLElement | null;
const menuBtn = () => menuWrap()?.querySelector('button') as HTMLElement | undefined;

// Наведение: React синтезирует mouseenter из mouseover (relatedTarget — откуда пришёл)
async function hover(row: HTMLElement) {
  await act(async () => {
    const e = new win.Event('mouseover', { bubbles: true, cancelable: true });
    (e as unknown as { relatedTarget: unknown }).relatedTarget = null;
    row.dispatchEvent(e);
  });
}

// Ключевое событие: keydown с key/shiftKey, пригодное для React-обработчика
function keyEvent(key: string, init: Record<string, unknown> = {}) {
  const e = new win.Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(e, { key, ...init });
  return e;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
});

describe('D · ListRow: состояния строки (М1)', () => {
  it('покой: заливки нет, «⋮» скрыта (место держит), геометрия 42/24', async () => {
    const row = await render({ onMenuOpen: vi.fn() });
    expect(row, 'строка не отрисовалась').toBeTruthy();
    expect(row!.style.minHeight).toBe('42px');
    expect(row!.style.background).toBe('transparent');
    const wrap = menuWrap();
    expect(wrap, 'зоны «⋮» нет — место не держится').toBeTruthy();
    expect(wrap!.style.opacity).toBe('0');
    const btn = menuBtn();
    expect(btn!.style.width).toBe('24px');
    expect(btn!.style.height).toBe('24px');
  });

  it('наведение: C.bgSelected, «⋮» становится видимой', async () => {
    const row = await render({ onMenuOpen: vi.fn() });
    await hover(row!);
    expect(row!.style.background).toBe(C.bgSelected);
    expect(menuWrap()!.style.opacity).toBe('1');
  });

  it('выбрана: C.accentMuted и полоса 4 px C.accent', async () => {
    const row = await render({ selected: true, onMenuOpen: vi.fn() });
    expect(row!.style.background).toBe(C.accentMuted);
    const bar = doc.querySelector('[data-testid="list-row-bar"]') as HTMLElement | null;
    expect(bar, 'полоса активной строки не нарисована').toBeTruthy();
    expect(bar!.style.width).toBe('4px');
    expect(bar!.style.background).toBe(C.accent);
  });

  it('фокус: класс кольца cc-chat-card-focus и инжект стиля с SHADOW.focus', async () => {
    const row = await render({ onMenuOpen: vi.fn() });
    expect(row!.className).toContain('cc-chat-card-focus');
    const st = doc.getElementById('cc-chat-card-focus-style') as HTMLStyleElement | null;
    expect(st, 'стиль кольца не инжектится').toBeTruthy();
    expect(st!.textContent).toContain(':focus-visible');
    expect(st!.textContent).toContain(SHADOW.focus);
  });

  it('readOnly: «⋮» не рисуется, правый клик и клик-открытие меню не зовут onMenuOpen', async () => {
    const menuSpy = vi.fn();
    const openSpy = vi.fn();
    const row = await render({ readOnly: true, onMenuOpen: menuSpy, onOpen: openSpy });
    expect(menuWrap(), 'readOnly не снял «⋮»').toBeNull();
    await act(async () => {
      row!.dispatchEvent(new win.Event('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(menuSpy, 'контекстное меню сработало в readOnly').not.toHaveBeenCalled();
    // Выбор строки readOnly не блокирует
    await act(async () => { row!.click(); });
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('editing: поле встаёт на место имени, имя не рендерится', async () => {
    const row = await render({
      name: 'Денис',
      subtitle: 'Backend-разработчик',
      editing: true,
      editSlot: createElement('input', { 'data-testid': 'edit-field' }),
    });
    expect(doc.querySelector('[data-testid="edit-field"]'), 'слот поля не встал').toBeTruthy();
    // Имя заменено полем: в строке осталась только подпись
    expect(row!.textContent, 'подпись потерялась').toContain('Backend-разработчик');
    expect(row!.textContent, 'имя не убрано с места поля').not.toContain('Денис');
  });

  it('скелетон: блок 42, C.bgSelected, R.md, интерактива нет', async () => {
    await render({ skeleton: true, name: '—', onMenuOpen: vi.fn(), onOpen: vi.fn() });
    expect(doc.querySelector('[data-testid="list-row"]')).toBeNull();
    const sk = doc.querySelector('[data-testid="list-row-skeleton"]') as HTMLElement | null;
    expect(sk, 'скелетон не отрисован').toBeTruthy();
    expect(sk!.style.height).toBe('42px');
    expect(sk!.style.background).toBe(C.bgSelected);
    expect(sk!.style.borderRadius).toBe(`${R.md}px`);
  });

  it('мобильная раскладка: строка 56, «⋮» — тач-цель 40', async () => {
    const row = await render({ isMobile: true, onMenuOpen: vi.fn() });
    expect(row!.style.minHeight).toBe('56px');
    expect(menuBtn()!.style.width).toBe('40px');
    expect(menuBtn()!.style.height).toBe('40px');
  });
});

describe('D · ListRow: триггеры меню', () => {
  it('клик по «⋮» зовёт onMenuOpen с rect кнопки и не открывает строку', async () => {
    const menuSpy = vi.fn();
    const openSpy = vi.fn();
    const row = await render({ onMenuOpen: menuSpy, onOpen: openSpy });
    await hover(row!);
    const btn = menuBtn()!;
    btn.getBoundingClientRect = () => ({ x: 272, y: 114, width: 24, height: 24, top: 114, left: 272, right: 296, bottom: 138 }) as DOMRect;
    await act(async () => { btn.dispatchEvent(new win.Event('click', { bubbles: true })); });
    expect(menuSpy).toHaveBeenCalledTimes(1);
    expect(openSpy, 'клик по «⋮» открыл строку').not.toHaveBeenCalled();
  });

  it('правый клик: onMenuOpen с якорем у курсора (zero-size rect)', async () => {
    const menuSpy = vi.fn();
    const row = await render({ onMenuOpen: menuSpy });
    await act(async () => {
      const e = new win.Event('contextmenu', { bubbles: true, cancelable: true });
      Object.assign(e, { clientX: 120, clientY: 45 });
      row!.dispatchEvent(e);
    });
    expect(menuSpy).toHaveBeenCalledTimes(1);
    const a = menuSpy.mock.calls[0][0] as DOMRect;
    expect(a.width).toBe(0);
    expect(a.x).toBe(120);
  });

  it('скрытая «⋮» не фокус-стоп: в покое disabled и клик её не зовёт, при наведении включена', async () => {
    const menuSpy = vi.fn();
    const row = await render({ onMenuOpen: menuSpy, onOpen: vi.fn() });
    const btn = menuBtn()!;
    // Покой: кнопка скрыта и disabled — вне Tab-порядка, Enter/Space с неё не
    // зовут меню, скринридер не теряет фокус на невидимом фокус-стопе
    expect(btn.disabled, 'скрытая «⋮» осталась фокус-стопом').toBe(true);
    await act(async () => { btn.dispatchEvent(new win.Event('click', { bubbles: true })); });
    expect(menuSpy, 'клик по скрытой «⋮» открыл меню').not.toHaveBeenCalled();
    // Строка с onOpen остаётся фокус-стопом — клавиатурный путь в меню цел
    expect(row!.getAttribute('tabindex'), 'строка перестала быть фокус-стопом').toBe('0');
    // Кнопка проявилась (наведение) — снова фокусируема и рабочая
    await hover(row!);
    expect(menuBtn()!.disabled, 'видимая «⋮» осталась disabled').toBe(false);
  });

  it('Tab со строки на «⋮» не выбрасывает фокус в body: подсказка держится, пока фокус внутри строки', async () => {
    const row = await render({ onMenuOpen: vi.fn(), onOpen: vi.fn() });
    // Клавиатурный фокус строки: :focus-visible в linkedom не вычисляется —
    // стабим matches, чтобы onFocus прожёг подсказку состояния
    row!.matches = () => true;
    await act(async () => {
      row!.dispatchEvent(new win.Event('focusin', { bubbles: true, cancelable: true }));
    });
    expect(menuBtn()!.disabled, '«⋮» не проявилась по фокусу строки').toBe(false);
    // Tab №2: фокус переходит на «⋮» — focusout строки с relatedTarget=кнопка
    // (внутри строки). Старый onBlur без проверки relatedTarget гасил здесь
    // подсказку: disabled лёг бы на только что сфокусированную кнопку,
    // браузер сбросил бы фокус в body — клавиатурный пользователь выпадал бы
    // из списка
    await act(async () => {
      const e = new win.Event('focusout', { bubbles: true, cancelable: true });
      (e as unknown as { relatedTarget: unknown }).relatedTarget = menuBtn();
      row!.dispatchEvent(e);
    });
    expect(
      menuBtn()!.disabled,
      'переход строка→«⋮» сделал кнопку нефокусируемой — фокус упал бы в body',
    ).toBe(false);
    // Фокус ушёл из строки наружу (в узел вне строки): подсказка гаснет,
    // «⋮» снова скрыта и вне Tab-порядка
    await act(async () => {
      const e = new win.Event('focusout', { bubbles: true, cancelable: true });
      (e as unknown as { relatedTarget: unknown }).relatedTarget = doc.body;
      menuBtn()!.dispatchEvent(e);
    });
    expect(menuBtn()!.disabled, '«⋮» осталась видимой после ухода фокуса из строки').toBe(true);
    expect(menuWrap()!.style.opacity, 'скрытая «⋮» не вернула opacity 0').toBe('0');
  });

  // Дефект 3165961c: шторка действий каталога возвращает фокус на «⋮» при
  // Esc/крестике. Указатель с наведением без hover/focused гасит кнопку —
  // disabled, на который браузер только что вернул фокус, сбрасывает его в
  // body. Фокус-зона «⋮» держит кнопку включённой и видимой, пока фокус внутри.
  it('фокус на «⋮» держит кнопку включённой: возврат фокуса шторки не падает в body', async () => {
    const row = await render({ onMenuOpen: vi.fn(), onOpen: vi.fn() });
    // Браузер при программном focus() диспатчит focusin — так фокус
    // возвращается на «⋮» из CatalogDrawer.closeSheet
    await act(async () => {
      menuBtn()!.dispatchEvent(new win.Event('focusin', { bubbles: true, cancelable: true }));
    });
    expect(menuBtn()!.disabled, 'включённая «⋮» стала disabled — браузер сбросил бы фокус в body').toBe(false);
    expect(menuWrap()!.style.opacity, 'сфокусированная «⋮» невидима (opacity 0)').toBe('1');
    expect(menuWrap()!.getAttribute('aria-hidden'), 'сфокусированная «⋮» скрыта от скринридера').toBe('false');
    // Фокус ушёл из зоны ЦЕЛИКОМ — кнопка снова скрыта (гард К1 цел)
    await act(async () => {
      const e = new win.Event('focusout', { bubbles: true, cancelable: true });
      (e as unknown as { relatedTarget: unknown }).relatedTarget = doc.body;
      menuBtn()!.dispatchEvent(e);
    });
    expect(menuBtn()!.disabled, '«⋮» осталась включённой после ухода фокуса из зоны').toBe(true);
    expect(menuWrap()!.style.opacity, 'скрытая «⋮» не вернула opacity 0').toBe('0');
  });

  it('Shift+F10: то же меню с якорем «⋮»', async () => {
    const menuSpy = vi.fn();
    const row = await render({ onMenuOpen: menuSpy });
    await act(async () => { row!.dispatchEvent(keyEvent('F10', { shiftKey: true })); });
    expect(menuSpy).toHaveBeenCalledTimes(1);
    const a = menuSpy.mock.calls[0][0] as DOMRect;
    expect(a.width).toBe(24);
  });

  it('долгое нажатие: onMenuOpen один раз, клик после него гасится', async () => {
    const menuSpy = vi.fn();
    const openSpy = vi.fn();
    const row = await render({ onMenuOpen: menuSpy, onOpen: openSpy });
    row!.getBoundingClientRect = () => ({ x: 0, y: 100, width: 300, height: 56, top: 100, left: 0, right: 300, bottom: 156 }) as DOMRect;
    await act(async () => {
      const e = new win.Event('touchstart', { bubbles: true, cancelable: true });
      Object.assign(e, { touches: [{ clientX: 50, clientY: 120 }] });
      row!.dispatchEvent(e);
    });
    // Отпустили раньше порога — меню не открылось
    await act(async () => {
      const e = new win.Event('touchend', { bubbles: true });
      row!.dispatchEvent(e);
    });
    expect(menuSpy, 'короткое нажатие открыло меню').not.toHaveBeenCalled();

    // Долгое: держим 550 мс (> порога 500)
    await act(async () => {
      const e = new win.Event('touchstart', { bubbles: true, cancelable: true });
      Object.assign(e, { touches: [{ clientX: 50, clientY: 120 }] });
      row!.dispatchEvent(e);
    });
    await act(async () => { await new Promise(r => globalThis.setTimeout(r, 550)); });
    await act(async () => {
      const e = new win.Event('touchend', { bubbles: true });
      row!.dispatchEvent(e);
    });
    expect(menuSpy, 'долгое нажатие не открыло меню').toHaveBeenCalledTimes(1);
    const a = menuSpy.mock.calls[0][0] as DOMRect;
    expect(a.width).toBe(24);
    // Якорь — место «⋮»: правый край 300 − отступ 4 − кнопка 24
    expect(a.right).toBe(300 - 4);

    // Клик-тап сразу после долгого нажатия строку НЕ выбирает (гасится)
    await act(async () => { row!.click(); });
    expect(openSpy, 'клик после долгого нажатия выбрал строку').not.toHaveBeenCalled();
    // Следующий клик — уже обычный
    await act(async () => { row!.click(); });
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('движение пальцем больше допуска гасит долгое нажатие', async () => {
    const menuSpy = vi.fn();
    const row = await render({ onMenuOpen: menuSpy });
    await act(async () => {
      const e = new win.Event('touchstart', { bubbles: true, cancelable: true });
      Object.assign(e, { touches: [{ clientX: 50, clientY: 120 }] });
      row!.dispatchEvent(e);
    });
    await act(async () => {
      const e = new win.Event('touchmove', { bubbles: true, cancelable: true });
      Object.assign(e, { touches: [{ clientX: 61, clientY: 120 }] });
      row!.dispatchEvent(e);
    });
    await act(async () => { await new Promise(r => globalThis.setTimeout(r, 550)); });
    expect(menuSpy, 'прокрутка пальцем открыла меню').not.toHaveBeenCalled();
  });
});