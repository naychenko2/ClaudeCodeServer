// П2 · Сегмент «Чаты» проекта (screens-project.md, `pchats`): гонка «двойной тап
// + Чат — один чат» (мутация «снять блокировку» краснит), открытие созданного чата
// только живым экраном, тост-ошибка без необработанного rejection; поиск находит
// ветку по её имени и даёт компактный EmptyState на пустой выдаче; цель шеврона
// ≥ 40×40, строка ветки 48 с отступом, корень 56; четыре состояния сегмента.
// Окружение — node + linkedom, как в ChatPocket.test.tsx; ввод в controlled-поле —
// сеттером прототипа (приём typeIn из LoginPageMobile.test.tsx).

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  // useIsMobile (EmptyState, Button без пропа) читает matchMedia: мобильный запрос
  // '(max-width: …)' — matches, остальное — нет
  matchMedia: (q: string) => ({
    matches: q.includes('max-width'),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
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

// Стор сессий проекта и тосты — моки: сегмент сам читает список и сам зовёт тост
vi.mock('../../lib/sessionsList', () => ({ listProjectSessions: vi.fn() }));
vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));

const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ProjectChatsSegment } = await import('../ProjectChatsSegment');
const { listProjectSessions } = await import('../../lib/sessionsList') as unknown as {
  listProjectSessions: ReturnType<typeof vi.fn>;
};
const { showToast } = await import('../../lib/toast') as unknown as {
  showToast: ReturnType<typeof vi.fn>;
};
const { relTime } = await import('../../lib/gitFormat');
type Session = import('../../types').Session;
type FeatureIndexFeature = import('../../types/featureIndex').FeatureIndexFeature;

// ── Фикстуры: два корня, у первого — две ветки ──
const sess = (id: string, name: string, parentSessionId: string | null = null): Session =>
  ({
    id, name, parentSessionId,
    status: 'active', taskDone: false,
    createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
    lastReadAt: null,
  }) as unknown as Session;

const sessions: Session[] = [
  sess('a', 'Альфа'),
  sess('b', 'Бета-ветка', 'a'),
  sess('c', 'Гамма-ветка', 'a'),
  sess('d', 'Дельта'),
];

const features: FeatureIndexFeature[] = [{
  featureId: 'f1', title: 'Мобильный UI', bucket: 'running', state: 'running', kind: 'running',
  keyChat: { chatId: 'a', featureId: 'f1', title: 'Мобильный UI', source: 'start' },
} as unknown as FeatureIndexFeature];

// Фича с ключевым чатом-ВЕТКОЙ (keySessionId = 'b' под корнем 'a'): для проверки
// исключения из свёртки — сегмент обязан передавать keyChatIds в buildChatTreeRows
const featuresKeyBranch: FeatureIndexFeature[] = [{
  featureId: 'f2', title: 'Вторая фича', bucket: 'running', state: 'running', kind: 'running',
  keySessionId: 'b',
} as unknown as FeatureIndexFeature];

const calls = { select: [] as string[] };

// Отложенный промис — для гонок: исход приходит, когда тест сам скажет
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function render(createChat: () => Promise<Session>, strict = false,
  feats: FeatureIndexFeature[] = features) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  const el = createElement(ProjectChatsSegment, {
    projectId: 'p-segment-test',
    features: feats,
    currentSessionId: 'a',
    createChat,
    onSelectChat: (c: Session) => { calls.select.push(c.id); },
  });
  await act(async () => {
    // strict — как на проде: main.tsx оборачивает всё в StrictMode, и в dev
    // React прогоняет эффекты дважды (смонтировало → размонтировало → снова)
    root.render(strict ? createElement(StrictMode, null, el) : el);
  });
  // Первый useEffect-запрос списка закрывается этим же актом
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  calls.select = [];
  listProjectSessions.mockReset();
  showToast.mockReset();
  for (const k of Object.keys(lsStore)) delete lsStore[k];
});

const chatRow = (id: string) => doc.querySelector(`[data-testid="segment-chat-${id}"]`) as HTMLElement | null;
const toggle = () => doc.querySelector('[data-testid="pocket-branch-toggle"]') as HTMLElement | null;
const newChatBtn = () => doc.querySelector('[data-testid="segment-new-chat"]') as HTMLElement | null;

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём typeIn из LoginPageMobile.test)
async function typeIn(value: string) {
  const el = doc.querySelector('input[type="search"]') as HTMLInputElement | null;
  expect(el, 'поля поиска сегмента нет').toBeTruthy();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el!.value = value;
  await act(async () => { el!.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.click(); });
}

describe('П2 · Сегмент «Чаты»: гонка «+ Чат» (c1)', () => {
  it('двойной тап + Чат — один чат; тап после исхода создаёт второй', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    const gate = deferred<Session>();
    const gate2 = deferred<Session>();
    const createChat = vi.fn()
      .mockReturnValueOnce(gate.promise)
      .mockReturnValueOnce(gate2.promise);
    await render(createChat);
    // Оба тапа — до исхода первого запроса: второй гасит блокировка
    await click(newChatBtn());
    await click(newChatBtn());
    expect(createChat, 'двойной тап создал два чата').toHaveBeenCalledTimes(1);
    await act(async () => { gate.resolve(sess('n', 'Новый чат')); });
    // Запрос завершился — блокировка снята (finally): новый тап создаёт второй чат
    await click(newChatBtn());
    expect(createChat, 'тап после исхода заблокирован — finally не снял блокировку').toHaveBeenCalledTimes(2);
    await act(async () => { gate2.resolve(sess('n2', 'Новый чат 2')); });
    expect(createChat).toHaveBeenCalledTimes(2);
  });

  it('StrictMode: созданный чат открывается и список обновляется', async () => {
    // Как на проде (main.tsx): StrictMode прогоняет эффекты дважды — mounted-реф
    // обязан восстановиться на повторном монтировании, иначе чат не вскроется
    const created = sess('n', 'Новый чат');
    let current = sessions;
    listProjectSessions.mockImplementation(async () => current);
    await render(() => Promise.resolve(created), true);
    // После создания стор отдаёт список с новым чатом
    current = [...sessions, created];
    await click(newChatBtn());
    expect(calls.select, 'StrictMode: созданный чат не открылся').toEqual(['n']);
    expect(chatRow('n'), 'список не обновился после создания').toBeTruthy();
  });

  it('созданный чат открывается только пока экран тот же', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    const gate = deferred<Session>();
    await render(() => gate.promise);
    await click(newChatBtn());
    // Экран ушёл с сегмента до ответа сервера
    act(() => { for (const { root } of mounted.splice(0, mounted.length)) root.unmount(); });
    await act(async () => { gate.resolve(sess('n', 'Новый чат')); });
    expect(calls.select, 'чат ушедшего экрана был вскрыт').not.toContain('n');
  });

  it('отказ создания — тост-ошибка, без необработанного rejection', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(() => Promise.reject(new Error('нет персоны проекта')));
    await click(newChatBtn());
    expect(showToast, 'отказ создания не показал тост').toHaveBeenCalledWith(
      'Новый чат', 'нет персоны проекта');
    expect(calls.select).toEqual([]);
  });
});

describe('П2 · Сегмент «Чаты»: поиск и дерево (c2)', () => {
  it('поиск находит ветку по её имени', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'));
    expect(chatRow('b'), 'ветки нет в полном дереве').toBeTruthy();
    await typeIn('Гамма');
    expect(chatRow('c'), 'совпавшая ветка пропала из выдачи').toBeTruthy();
    expect(chatRow('d'), 'чужой чат остался при фильтре').toBeNull();
    // Предок совпавшей ветки виден как звено цепочки
    expect(chatRow('a'), 'предок совпавшей ветки пропал').toBeTruthy();
  });

  it('пустая выдача — компактный EmptyState с запросом в тексте', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'));
    await typeIn('цзцз');
    const body = doc.body.textContent ?? '';
    expect(body).toContain('Ничего не нашлось');
    expect(body).toContain('цзцз');
    expect(chatRow('a')).toBeNull();
    // Компактный вариант: иконка 40×40 в строку; полного (иконка 56) здесь нет
    const compactIcon = Array.from(doc.querySelectorAll('div'))
      .find(d => d.style.width === '40px' && d.style.height === '40px');
    expect(compactIcon, 'EmptyState не компактный').toBeTruthy();
    const fullIcon = Array.from(doc.querySelectorAll('div'))
      .find(d => d.style.width === '56px' && d.style.height === '56px');
    expect(fullIcon, 'EmptyState полный, а не компактный').toBeUndefined();
  });

  it('цель шеврона ≥ 40×40, ветка 48 с отступом, корень 56', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'));
    const t = toggle();
    expect(t, 'цели шеврона нет').toBeTruthy();
    expect(parseFloat(t!.style.width)).toBeGreaterThanOrEqual(40);
    expect(parseFloat(t!.style.height)).toBeGreaterThanOrEqual(40);
    const branchWrap = chatRow('b')!.parentElement as HTMLElement;
    const rootWrap = chatRow('a')!.parentElement as HTMLElement;
    expect(branchWrap.style.height).toBe('48px');
    expect(rootWrap.style.height).toBe('56px');
    expect(branchWrap.style.paddingLeft).toBe('48px');
    expect(parseFloat(rootWrap.style.paddingLeft)).toBe(0);
  });

  it('сворачивание ветки шевроном меняет aria-expanded и прячет потомков', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'));
    expect(chatRow('b')).toBeTruthy();
    await click(toggle());
    expect(chatRow('b'), 'ветка не свернулась').toBeNull();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
    await click(toggle());
    expect(chatRow('b')).toBeTruthy();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
  });

  it('ключевой чат виден при свёрнутой ветке: сегмент передаёт keyChatIds', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'), false, featuresKeyBranch);
    expect(chatRow('b'), 'ветка не развёрнута по умолчанию').toBeTruthy();
    // Сворачиваем корень 'a': ключевой чат 'b' остаётся видимым исключением,
    // остальные дети свёрнутой ветки не монтируются
    await click(toggle());
    expect(chatRow('b'), 'ключевой чат спрятался вместе со свёрнутой веткой').toBeTruthy();
    expect(chatRow('c'), 'остальные дети свёрнутой ветки примонтировались').toBeNull();
    expect(chatRow('a'), 'свёрнутый родитель пропал').toBeTruthy();
  });

  it('у ключевого чата фичи метка вместо времени', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'));
    // У ключевого чата привязки — слово состояния из словаря featureKinds, не время
    expect(chatRow('a')!.textContent, 'метка фичи не в строке').toContain('Идут');
    // У прочих — время обновления
    expect(chatRow('d')!.textContent, 'время не в строке').toContain(relTime(sessions[3].updatedAt));
  });
});

describe('П2 · Сегмент «Чаты»: четыре состояния', () => {
  it('загрузка — скелеты строк, «+ Чат» скрыт', async () => {
    listProjectSessions.mockReturnValue(new Promise(() => {}));
    await render(async () => sess('n', 'Новый чат'));
    expect(doc.querySelector('[aria-busy="true"]'), 'скелетов загрузки нет').toBeTruthy();
    expect(newChatBtn(), '«+ Чат» виден в загрузке').toBeNull();
  });

  it('ошибка — плитка с причиной и «Повторить», «+ Чат» скрыт', async () => {
    listProjectSessions.mockRejectedValue(new Error('Сайт не отдал страницу'));
    await render(async () => sess('n', 'Новый чат'));
    const body = doc.body.textContent ?? '';
    expect(body).toContain('Дерево чатов не загрузилось');
    expect(body).toContain('Сайт не отдал страницу');
    const retry = Array.from(doc.querySelectorAll('button')).find(b => b.textContent === 'Повторить');
    expect(retry, 'кнопки «Повторить» нет').toBeTruthy();
    expect(newChatBtn(), '«+ Чат» виден в ошибке').toBeNull();
  });

  it('пусто — «В проекте нет чатов» и «Новый чат»', async () => {
    listProjectSessions.mockResolvedValue([]);
    await render(async () => sess('n', 'Новый чат'));
    const body = doc.body.textContent ?? '';
    expect(body).toContain('В проекте нет чатов');
    expect(doc.querySelector('[data-testid="segment-empty-new-chat"]'), 'кнопки «Новый чат» нет').toBeTruthy();
    expect(newChatBtn(), 'нижней «+ Чат» нет').toBeTruthy();
  });

  it('с данными — дерево под капом «Чаты»', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'));
    const body = doc.body.textContent ?? '';
    expect(body).toContain('Чаты ·');
    expect(chatRow('a')).toBeTruthy();
    expect(chatRow('d')).toBeTruthy();
    expect(newChatBtn()).toBeTruthy();
  });
});
