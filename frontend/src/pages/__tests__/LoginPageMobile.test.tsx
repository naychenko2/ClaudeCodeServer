// В1 (фича b1bbcf43, stepRef В1): мобильный вход — колонка, single-flight на двойной
// сабмит и три ошибки строкой под кнопкой: неверная пара (401), обрыв сети
// (OfflineError), лимит попыток (429 — кнопка заперта, отсчёт из Retry-After, без
// заголовка — 30 с). Окружение — node + linkedom, как в ChildHintsPanel.test.tsx:
// matchMedia включает мобильную ветку, api.auth.login — мок, держащий промис
// in-flight до явного resolve/reject теста.
//
// Мутация к «двойной сабмит — один запрос»: снять в handleConnect строку
// `if (inFlightRef.current || rateLeft > 0) return;` → тест краснеет (два вызова).
// Та же мутация краснит и «Enter + тап в полёте»: тап там идёт в том же тике,
// до перерендера, и без гарда доходит до handleConnect вторым вызовом.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// Ширина вьюпорта: 360 — телефонный портрет. useIsMobile читает matchMedia при mount;
// стаб отвечает на (max-width: Npx) по этой ширине, так что мобильная ветка включена
// честно (360 ≤ 600), а не константой.
let viewportWidth = 360;
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? viewportWidth <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  // У linkedom нет location — LoginPage читает window.location.origin
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/' },
  // Таймеры компонент берёт голые (globalThis) — под vi.useFakeTimers они
  // уже фейковые, делегирование через window не нужно
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
// (тот же шим, что в UserManagementModal.test.tsx:33)
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Хранилища: LoginPage читает cc_username/cc_token при инициализации
function storageStub(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
vi.stubGlobal('localStorage', storageStub());
vi.stubGlobal('sessionStorage', storageStub());

// api.auth.login: каждый вызов держит промис in-flight; тест сам разрешает/отклоняет
const h = vi.hoisted(() => ({
  calls: [] as [string, string][],
  pending: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  idx: { n: 0 },
}));
vi.mock('../../lib/api', () => ({
  api: {
    auth: {
      login: (u: string, p: string) => {
        h.calls.push([u, p]);
        const i = h.idx.n++;
        return new Promise((res, rej) => { h.pending.set(i, { resolve: res, reject: rej }); });
      },
      me: () => Promise.resolve({ userId: 'u-a', role: 'user' }),
    },
    // CanvasBackdrop зовёт только при project (у входа его нет), но импорт должен жить
    projects: { backgroundTileUrl: () => null },
  },
}));

// react/react-dom импортируются ПОСЛЕ стабов: canUseDOM и isInputEventSupported
// вычисляются на загрузке react-dom — при статическом импорте они были бы false
// (window ещё не stubbed), и React не выдал бы onChange на «input» (тот же порядок,
// что в UserManagementModal.test.tsx)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { LoginPage } = await import('../LoginPage');
const { OfflineError } = await import('../../lib/offline');
const { FIELD } = await import('../../lib/design');

let root: ReturnType<typeof createRoot> | null = null;

async function renderLogin() {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(LoginPage, { onConnect: () => {} }));
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

const btnLogin = () =>
  Array.from(doc.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('Войти')) as HTMLButtonElement | undefined;
// Инпуты ищём по placeholder: linkedom отражает React'овский autoComplete как
// camelCase-атрибут (React ставит его через property), поэтому [autocomplete=…]
// здесь не срабатывает — в браузере атрибут нижний, но тесту он не нужен
const inputUser = () => doc.querySelector('input[placeholder="Имя пользователя"]') as HTMLInputElement;
const inputPass = () => doc.querySelector('input[placeholder="Пароль"]') as HTMLInputElement;
const alertLine = () => doc.querySelector('[role="alert"]');

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём typeIn из UserManagementModal.test)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Клик + выгнать цепочку then/catch обработчика (hops микротасков с запасом)
async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

// Отклонение in-flight запроса + выгнать catch-цепочку
async function rejectInFlight(err: unknown) {
  await act(async () => {
    h.pending.get(0)!.reject(err);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

async function fillForm() {
  await typeIn(inputUser(), 'andrey');
  await typeIn(inputPass(), 'secret');
}

beforeEach(() => {
  h.calls = [];
  h.pending.clear();
  h.idx.n = 0;
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
  vi.useRealTimers();
});

describe('LoginPageMobile', () => {
  it('двойной сабмит — один запрос', async () => {
    await renderLogin();
    await fillForm();
    const btn = btnLogin()!;
    expect(btn.disabled, 'заполненная форма — кнопка активна').toBe(false);

    // Двойной тап до ответа сервера: второй клик отбрасывается single-flight'ом
    await act(async () => {
      btn.click();
      btn.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.calls, 'двойной тап — ровно один запрос').toHaveLength(1);
    expect(h.calls[0]).toEqual(['andrey', 'secret']);
    // Запрос в полёте: кнопка заперта и показывает «Вхожу…» (тот же DOM-узел,
    // React обновляет его на месте — держим ссылку, не ищем заново по тексту)
    expect(btn.textContent).toContain('Вхожу');
    expect(btn.disabled).toBe(true);

    // Отпускаем запрос — вход завершается (onConnect — заглушка)
    await act(async () => {
      h.pending.get(0)!.resolve({ token: 't-a', username: 'andrey', displayName: null });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  });

  it('429 с Retry-After: 27 — кнопка заперта, отсчёт «0:27», на нуле активна', async () => {
    vi.useFakeTimers();
    await renderLogin();
    await fillForm();
    await clickSettle(btnLogin()!);

    const err429 = Object.assign(new Error('Слишком много попыток'), {
      status: 429,
      responseHeaders: { get: (k: string) => (k === 'Retry-After' ? '27' : null) },
    });
    await rejectInFlight(err429);

    // Кнопка неактивна, строка под ней — обратный отсчёт из заголовка
    expect(btnLogin()?.disabled, 'при лимите кнопка заперта').toBe(true);
    expect(alertLine()?.textContent).toContain('Повторить через');
    expect(alertLine()?.textContent).toContain('0:27');

    // 27 секунд фейковых таймеров: отсчёт доходит до нуля
    await act(async () => { await vi.advanceTimersByTimeAsync(27_000); });
    expect(btnLogin()?.disabled, 'после отсчёта кнопка активна').toBe(false);
    expect(alertLine(), 'строка лимита гаснет на нуле').toBeNull();
  });

  it('429 без Retry-After — отсчёт 30 с', async () => {
    vi.useFakeTimers();
    await renderLogin();
    await fillForm();
    await clickSettle(btnLogin()!);
    await rejectInFlight(Object.assign(new Error('Слишком много попыток'), { status: 429 }));

    expect(alertLine()?.textContent).toContain('0:30');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(btnLogin()?.disabled).toBe(false);
  });

  it('неверная пара (401) — строка под кнопкой, поля целы', async () => {
    await renderLogin();
    await fillForm();
    await clickSettle(btnLogin()!);
    await rejectInFlight(Object.assign(new Error('Unauthorized'), { status: 401 }));

    expect(alertLine()?.textContent).toBe('Неверное имя пользователя или пароль.');
    expect(inputUser().value, 'поля при ошибке целы').toBe('andrey');
    expect(inputPass().value).toBe('secret');
    // Кнопка снова активна: форму не подменяют, повтор — тем же «Войти»
    expect(btnLogin()?.disabled).toBe(false);
  });

  it('обрыв сети — текст ошибки, поля целы', async () => {
    await renderLogin();
    await fillForm();
    await clickSettle(btnLogin()!);
    await rejectInFlight(new OfflineError());

    expect(alertLine()?.textContent).toContain('Нет соединения с сервером');
    expect(inputUser().value, 'поля при обрыве целы').toBe('andrey');
    expect(inputPass().value).toBe('secret');
    expect(btnLogin()?.disabled).toBe(false);
  });

  it('Enter на тумблере + тап «Войти» в полёте — один запрос', async () => {
    await renderLogin();
    await fillForm();
    // Ссылку держим до Enter: после старта кнопка показывает «Вхожу…» и по
    // тексту «Войти» уже не находится — тот же приём, что в «двойной сабмит»
    const btn = btnLogin()!;

    // Enter в форме — только на тумблере «Запомнить меня» (onEnter у Toggle):
    // он и есть Enter-сабмит. Тап «Войти» — в ТОМ ЖЕ тике, до перерендера: в DOM
    // кнопка ещё не заперта, клик доходит до handleConnect, и отбросить второй
    // запрос обязан single-flight-гард (inFlightRef), а не disabled кнопки.
    // Тап в отдельном акте ловил бы disabled, а не гард (ревью R-Хв, MAJOR-2):
    // мутация «снять inFlightRef-гард» краснит этот кейс.
    // Хвост R-Хв-2: промежуточная проверка после Enter фиксирует, что первый
    // запрос ушёл именно от него — мутация «убрать dispatch Enter, оставив
    // btn.click()» краснит её (после Enter запросов ещё нет)
    const toggle = doc.querySelector('[role="switch"]') as HTMLElement;
    await act(async () => {
      const e = new win.Event('keydown', { bubbles: true });
      (e as unknown as { key: string }).key = 'Enter';
      toggle.dispatchEvent(e);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(h.calls, 'первый запрос ушёл от Enter').toHaveLength(1);
      btn.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(h.calls, 'Enter + тап в полёте — ровно один запрос').toHaveLength(1);

    await act(async () => {
      h.pending.get(0)!.resolve({ token: 't-a', username: 'andrey', displayName: null });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  });

  it('429 — строка лимита, поля остаются целыми', async () => {
    await renderLogin();
    await fillForm();
    await clickSettle(btnLogin()!);
    await rejectInFlight(Object.assign(new Error('Слишком много попыток'), { status: 429 }));

    expect(alertLine()?.textContent).toContain('Повторить через');
    expect(inputUser().value, 'поля при лимите целы').toBe('andrey');
    expect(inputPass().value).toBe('secret');
    expect(btnLogin()?.disabled, 'при лимите кнопка заперта').toBe(true);
  });

  // c3: размеры целей касания на ширине 360. Меряем по inline-стилю — в linkedom
  // именованные свойства CSSStyleDeclaration не открыты, а сериализованный style-атрибут
  // есть (приём из ui/PanelRail.touchSize.test.tsx). Мутация «кнопка 32» → этот тест красный.
  it('ширина 360: поля 44, «Войти» ≥ 48, «показать пароль» ≥ 40×40', async () => {
    await renderLogin();
    const num = (style: string, prop: string): number =>
      Number(style.match(new RegExp(`(?:^|[^-])${prop}:\\s*([\\d.]+)px`))?.[1] ?? 0);

    // Поля: обёртка IconField на мобиле держит высоту FIELD.heightMobile (44)
    const userField = inputUser().parentElement as HTMLElement;
    expect(num(userField.getAttribute('style') ?? '', 'height'), 'высота поля логина').toBe(FIELD.heightMobile);
    const passField = inputPass().parentElement as HTMLElement;
    expect(num(passField.getAttribute('style') ?? '', 'height'), 'высота поля пароля').toBe(FIELD.heightMobile);

    // «Войти»: мобильная ветка size=lg — minHeight ≥ 48 (явного height у lg нет)
    const loginStyle = btnLogin()!.getAttribute('style') ?? '';
    expect(num(loginStyle, 'min-height'), 'высота кнопки «Войти»').toBeGreaterThanOrEqual(48);

    // «Показать пароль»: цель ≥ 40×40
    const eyeStyle = (doc.querySelector('button[aria-label="Показать пароль"]') as HTMLElement)
      .getAttribute('style') ?? '';
    expect(num(eyeStyle, 'width'), 'ширина «показать пароль»').toBeGreaterThanOrEqual(40);
    expect(num(eyeStyle, 'height'), 'высота «показать пароль»').toBeGreaterThanOrEqual(40);
  });
});