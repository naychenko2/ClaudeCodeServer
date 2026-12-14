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
// M2-B3 · действия строки: сеть под моком (журнал вызовов + управляемые исходы),
// онлайн — под пропом сегмента, id человека — константа
vi.mock('../../lib/api', () => ({
  api: {
    projects: {
      subjects: { moveSession: vi.fn(), replace: vi.fn() },
      updateTags: vi.fn(),
    },
    sessions: { delete: vi.fn(), update: vi.fn() },
    chats: { update: vi.fn(), delete: vi.fn() },
  },
}));
vi.mock('../../api/chats', () => ({
  archiveApi: { setArchived: vi.fn() },
  saveArchiveSessionAsNote: vi.fn(),
  archiveRuleApi: {},
}));
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, readStoredUserId: () => 'u-me' };
});
const { mockOnline } = vi.hoisted(() => ({ mockOnline: { value: true } }));
vi.mock('../../hooks/useOnline', () => ({ useOnline: () => mockOnline.value }));

const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ProjectChatsSegment } = await import('../ProjectChatsSegment');
const { listProjectSessions } = await import('../../lib/sessionsList') as unknown as {
  listProjectSessions: ReturnType<typeof vi.fn>;
};
const { showToast } = await import('../../lib/toast') as unknown as {
  showToast: ReturnType<typeof vi.fn>;
};
// Текст отказа «нет соответствия» — из либы, а не копипастой (M2-B3д-3, К4)
const { SUBJECT_UNMATCHED_ERROR, __test: chatSubjectsTest } = await import('../../lib/chatSubjects');
const { relTime } = await import('../../lib/gitFormat');
const { api } = await import('../../lib/api') as unknown as {
  api: {
    projects: {
      subjects: { moveSession: ReturnType<typeof vi.fn>; replace: ReturnType<typeof vi.fn> };
      updateTags: ReturnType<typeof vi.fn>;
    };
    sessions: { delete: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
    chats: { update: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
  };
};
const { archiveApi } = await import('../../api/chats') as unknown as {
  archiveApi: { setArchived: ReturnType<typeof vi.fn> };
};
type Session = import('../../types').Session;
type FeatureIndexFeature = import('../../types/featureIndex').FeatureIndexFeature;
type Project = import('../../types').Project;
type ProjectSubject = import('../../types').ProjectSubject;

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

const calls = { select: [] as string[], listChanged: [] as Session[][] };

// Отложенный промис — для гонок: исход приходит, когда тест сам скажет
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function render(createChat: () => Promise<Session>, strict = false,
  third: FeatureIndexFeature[] | Record<string, unknown> = features) {
  // Третий аргумент исторически двух видов: набор фич (master) или наложение
  // props (ветка темы чата). Массив — фичи, объект — наложение.
  const feats = Array.isArray(third) ? third : features;
  const over = Array.isArray(third) ? {} : third;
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
    onSessionsListChanged: (l: Session[]) => { calls.listChanged.push(l); },
    ...over,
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
  // Очередь реестра — модульное состояние: ответ кейса не становится базой кейсу
  // того же проекта (M2-B3д-5)
  chatSubjectsTest.resetSubjectQueue();
  calls.select = [];
  calls.listChanged = [];
  listProjectSessions.mockReset();
  showToast.mockReset();
  for (const fn of [
    api.projects.subjects.moveSession, api.projects.subjects.replace, api.projects.updateTags,
    api.sessions.delete, api.sessions.update, api.chats.update, api.chats.delete,
    archiveApi.setArchived,
  ]) (fn as ReturnType<typeof vi.fn>).mockReset();
  mockOnline.value = true;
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

// Клик с прокруткой микротасков: цепочки .then оптимистичной мутации должны
// завершиться ВНУТРИ act (иначе setState прийдёт без act-обёртки)
async function tap(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => {
    el!.click();
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
}

// ── M2-B3 · фикстуры действий строки ──
const subjects = [
  { id: 's1', name: 'Первая', order: 0, createdBy: 'human' },
  { id: 's2', name: 'Вторая', order: 1, createdBy: 'human' },
] as unknown as ProjectSubject[];
const projectOwner = {
  id: 'p-segment-test', name: 'Проект', subjectRegistry: subjects, tagRegistry: [],
} as unknown as Project;
const projectReader = { ...projectOwner, myRole: 'reader' } as unknown as Project;

const lastList = (): Session[] => calls.listChanged[calls.listChanged.length - 1] ?? [];
const chatIn = (list: Session[], id: string) => list.find(c => c.id === id);

// Реализация moveSession: ответ — сессия с применённым патчем (как PUT с бэка)
const moveImpl = (list: Session[]) =>
  (_pid: string, id: string, body: { subjectId: string | null } | { release: true }) => {
    const chat = list.find(c => c.id === id);
    const patch = 'release' in body
      ? { subjectId: null, subjectSource: null }
      : { subjectId: body.subjectId, subjectSource: 'human' };
    return Promise.resolve({ ...chat, ...patch } as Session);
  };

// «⋮» строки; меню/шиты/модалки — порталы в body, ищем от body
const actionsBtn = (id: string) => doc.querySelector(`[data-testid="segment-chat-actions-${id}"]`) as HTMLElement | null;
const bodyButtons = () => Array.from(doc.querySelectorAll('button')) as HTMLElement[];
const buttonByText = (text: string) => bodyButtons().find(b => (b.textContent ?? '').includes(text));
async function clickText(text: string) {
  const b = buttonByText(text);
  expect(b, `в меню нет «${text}»`).toBeTruthy();
  await tap(b!);
}
// Поле ввода диалога: ищем ВНУТРИ шторки диалога (role=dialog) — TextField с
// autoComplete="off" рендерит type="search" (подмена noFillProps), по типу не отличить
const dialogInput = () => doc.querySelector('[role="dialog"] input') as HTMLInputElement | undefined;
async function typeDialog(value: string) {
  const el = dialogInput();
  expect(el, 'поля ввода в диалоге нет').toBeTruthy();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el!.value = value;
  await act(async () => { el!.dispatchEvent(new win.Event('input', { bubbles: true })); });
}
// Открыть выбор темы строки: «⋮» → «Тема»
async function openSubjectPicker(id: string) {
  await click(actionsBtn(id));
  await clickText('Тема');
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

describe('M2-B3 · actionGate (сегмент): права и офлайн (c1)', () => {
  it('владелец: меню даёт каталог каналов; вне сегмента (закрепить/стена/вики) — нет', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await click(actionsBtn('a'));
    const body = doc.body.textContent ?? '';
    for (const label of ['Переименовать', 'Теги', 'Тема', 'Заглушить', 'Досье', 'Срок хранения', 'В архив', 'Удалить']) {
      expect(body, `владельцу не дано «${label}»`).toContain(label);
    }
    // Каналы, которых в сегменте нет, не предлагаются вовсе
    expect(buttonByText('Закрепить')).toBeUndefined();
    expect(buttonByText('На стену')).toBeUndefined();
    expect(buttonByText('Вики')).toBeUndefined();
  });

  it('читатель: запрещённые действия не предлагаются — 0 сетевых вызовов', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectReader });
    // M2-B3д (блокер 1): «Тема» — запись (PUT реестра/переноса требуют Write, бэк
    // ответил бы 403). После её отказа в сегменте у читателя не осталось ни одного
    // разрешённого действия — «⋮» не появляется вовсе, вызвать нельзя ничего
    expect(actionsBtn('a'), 'читателю показан «⋮» без единого разрешённого действия').toBeNull();
    expect(api.sessions.update).not.toHaveBeenCalled();
    expect(api.sessions.delete).not.toHaveBeenCalled();
    expect(api.projects.subjects.moveSession).not.toHaveBeenCalled();
    expect(archiveApi.setArchived).not.toHaveBeenCalled();
  });

  it('офлайн: ни одной кнопки «⋮» — 0 вызовов', async () => {
    mockOnline.value = false;
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    expect(actionsBtn('a'), 'офлайн даны кнопки действий').toBeNull();
    expect(actionsBtn('d'), 'офлайн даны кнопки действий').toBeNull();
    expect(api.sessions.update).not.toHaveBeenCalled();
    expect(archiveApi.setArchived).not.toHaveBeenCalled();
  });

  it('удаление — только после подтверждения с именем: чужое имя 0 вызовов, своё — 1', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    api.sessions.delete.mockResolvedValue({});
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await click(actionsBtn('a'));
    await clickText('Удалить');
    expect(doc.body.textContent ?? '').toContain('Удалить чат?');
    const confirm = () => bodyButtons().find(b => b.textContent?.trim() === 'Удалить');
    // До ввода имени подтверждение выключено
    expect(confirm(), 'кнопки подтверждения нет').toBeTruthy();
    expect(confirm()!.disabled, 'подтверждение активно без имени').toBe(true);
    // Чужое имя — 0 вызовов
    await typeDialog('Альфыч');
    expect(confirm()!.disabled, 'чужое имя активировало подтверждение').toBe(true);
    expect(api.sessions.delete).not.toHaveBeenCalled();
    // Своё имя — подтверждение активно, клик — ровно один запрос
    await typeDialog('Альфа');
    expect(confirm()!.disabled, 'своё имя не активировало подтверждение').toBe(false);
    await tap(confirm()!);
    expect(api.sessions.delete).toHaveBeenCalledTimes(1);
    expect(api.sessions.delete.mock.calls[0]).toEqual(['p-segment-test', 'a']);
    // Чат ушёл из списка
    expect(chatIn(lastList(), 'a')).toBeUndefined();
  });

  it('архив обратим: «В архив» → «Вернуть из архива», флаги по направлениям', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    const a = sessions[0];
    archiveApi.setArchived
      .mockResolvedValueOnce({ ...a, isArchived: true } as Session)
      .mockResolvedValueOnce({ ...a, isArchived: false } as Session);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await click(actionsBtn('a'));
    await clickText('В архив');
    expect(archiveApi.setArchived).toHaveBeenCalledTimes(1);
    expect(archiveApi.setArchived.mock.calls[0]).toEqual(['a', true]);
    // Чат в архиве: направление действия переключилось
    await click(actionsBtn('a'));
    await clickText('Вернуть из архива');
    expect(archiveApi.setArchived).toHaveBeenCalledTimes(2);
    expect(archiveApi.setArchived.mock.calls[1]).toEqual(['a', false]);
  });
});

describe('M2-B3 · subjectRace (c2)', () => {
  it('выбор темы и «Без темы» обновляют нужный чат', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    api.projects.subjects.moveSession.mockImplementation(moveImpl(sessions));
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    // выбор темы: чат «a» — в «Первую», соседи не тронуты
    await openSubjectPicker('a');
    await clickText('Первая');
    expect(api.projects.subjects.moveSession).toHaveBeenCalledTimes(1);
    expect(api.projects.subjects.moveSession.mock.calls[0]).toEqual(['p-segment-test', 'a', { subjectId: 's1' }]);
    expect(chatIn(lastList(), 'a')!.subjectId).toBe('s1');
    expect(chatIn(lastList(), 'd')!.subjectId, 'чужой чат обновился').toBeUndefined();
    // «Без темы» снимает тему с того же чата
    await openSubjectPicker('a');
    await clickText('Без темы');
    expect(api.projects.subjects.moveSession.mock.calls[1]).toEqual(['p-segment-test', 'a', { subjectId: null }]);
    expect(chatIn(lastList(), 'a')!.subjectId, '«Без темы» не снял тему').toBeNull();
  });

  it('двойной тап одного выбора — одна запись', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    const gate = deferred<Session>();
    api.projects.subjects.moveSession.mockReturnValue(gate.promise);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    // Первый выбор — запрос в полёте
    await openSubjectPicker('a');
    await tap(buttonByText('Первая')!);
    expect(api.projects.subjects.moveSession).toHaveBeenCalledTimes(1);
    // Второй тап того же выбора, пока полёт не закрыт: замок по чату и действию
    await openSubjectPicker('a');
    await tap(buttonByText('Первая')!);
    expect(api.projects.subjects.moveSession, 'двойной тап дал вторую запись').toHaveBeenCalledTimes(1);
    await act(async () => { gate.resolve({ ...sessions[0], subjectId: 's1' } as Session); });
    expect(chatIn(lastList(), 'a')!.subjectId).toBe('s1');
  });

  it('смена A→B до ответа: поздний ответ A не меняет B; чужой чат не тронут', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    const gA = deferred<Session>();
    const gB = deferred<Session>();
    api.projects.subjects.moveSession
      .mockReturnValueOnce(gA.promise)
      .mockReturnValueOnce(gB.promise);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    // выбор A в полёте, затем выбор B
    await openSubjectPicker('a');
    await tap(buttonByText('Первая')!);
    await openSubjectPicker('a');
    await tap(buttonByText('Вторая')!);
    expect(api.projects.subjects.moveSession).toHaveBeenCalledTimes(2);
    // ответ B приходит первым и держится
    await act(async () => { gB.resolve({ ...sessions[0], subjectId: 's2' } as Session); });
    expect(chatIn(lastList(), 'a')!.subjectId, 'ответ B не применён').toBe('s2');
    const afterB = calls.listChanged.length;
    // поздний ответ A приходит позже — строку не меняет
    await act(async () => { gA.resolve({ ...sessions[0], subjectId: 's1' } as Session); });
    expect(chatIn(lastList(), 'a')!.subjectId, 'поздний ответ A перебил B').toBe('s2');
    expect(calls.listChanged.length, 'поздний ответ A сделал коммит').toBe(afterB);
    // чат «d» за всё время не получал темы
    expect(chatIn(lastList(), 'd')!.subjectId).toBeUndefined();
  });

  it('отказ: тост, исходная тема на месте, без необработанного rejection', async () => {
    const withSubject = [
      { ...sess('a', 'Альфа'), subjectId: 's2', subjectSource: 'human' },
      sess('d', 'Дельта'),
    ] as Session[];
    listProjectSessions.mockResolvedValue(withSubject);
    const gate = deferred<Session>();
    api.projects.subjects.moveSession.mockReturnValue(gate.promise);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await openSubjectPicker('a');
    await tap(buttonByText('Первая')!);
    // отказ сервера
    await act(async () => { gate.reject(new Error('тему снёс проход')); for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(showToast, 'отказ не показал тост').toHaveBeenCalledWith('Тема чата', 'тему снёс проход', 'info');
    // исходная тема ('s2') восстановлена: в меню строки подсказка «Вторая»
    await click(actionsBtn('a'));
    expect(doc.body.textContent ?? '', 'исходная тема не восстановлена').toContain('Вторая');
  });
});

// M2-B3д · блокер 2: создание темы из выбора раньше гасло отказ (.catch(() => {})) —
// меню закрывалось, введённое имя пропадало без следа. Теперь промис уходит телу
// выбора: отказ — тост с серверным текстом и строка под полем, ввод сохраняется
describe('M2-B3д · создание темы из выбора (блокер 2)', () => {
  it('отказ создания: тост с серверным текстом, выбор открыт и ввод сохранён', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    // 400 санитайзера: текст приходит в e.message (lib/offline.ts:1819)
    api.projects.subjects.replace.mockRejectedValue(new Error('Имя содержит ссылку'));
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await openSubjectPicker('a');
    await typeDialog('Тема со ссылкой');
    await clickText('Создать');
    expect(api.projects.subjects.replace, 'PUT реестра не отправлен').toHaveBeenCalledTimes(1);
    expect(showToast, 'отказ создания не показал тост').toHaveBeenCalledWith('Тема чата', 'Имя содержит ссылку', 'info');
    // Выбор не закрыт, введённое имя на месте — повторить можно без набора заново
    expect(doc.querySelector('[role="dialog"]'), 'выбор темы закрылся после отказа').toBeTruthy();
    expect((dialogInput() as HTMLInputElement).value, 'введённое имя потеряно').toBe('Тема со ссылкой');
    // Причина видна и под полем (тост здесь — мок; DOM-текст даёт инлайн-строка ошибки)
    expect(doc.body.textContent ?? '', 'причина отказа не показана в выборе').toContain('Имя содержит ссылку');
    // Отказ снял блокировку полёта: повторный тап уйдёт
    const createBtn = buttonByText('Создать');
    expect((createBtn as HTMLButtonElement).disabled, 'кнопка создания осталась заблокированной').toBe(false);
  });

  it('успех создания: тема заводится, чат переносится, выбор закрывается', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    api.projects.subjects.replace.mockResolvedValue([
      ...subjects,
      { id: 's3', name: 'Новая тема', order: 2, createdBy: 'human' },
    ] as unknown as ProjectSubject[]);
    api.projects.subjects.moveSession.mockImplementation(moveImpl(sessions));
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await openSubjectPicker('a');
    await typeDialog('Новая тема');
    await clickText('Создать');
    expect(api.projects.subjects.replace).toHaveBeenCalledTimes(1);
    const edits = api.projects.subjects.replace.mock.calls[0][1] as { name?: string }[];
    expect(edits.at(-1)?.name, 'PUT реестра без новой темы').toBe('Новая тема');
    expect(api.projects.subjects.moveSession).toHaveBeenCalledTimes(1);
    expect(api.projects.subjects.moveSession.mock.calls[0], 'чат не принят созданной темой').toEqual(['p-segment-test', 'a', { subjectId: 's3' }]);
    expect(doc.querySelector('[role="dialog"]'), 'выбор не закрылся после успеха').toBeNull();
  });
});

// M2-B3д-3 · блокер К4: серверный санитайзер перерисовывает имя («Работа!» →
// «Работа»), дословный find в результате replace даёт undefined: чат не переносится,
// но промис резолвится — и выбор закрывается «успехом». Соответствие берётся из
// результата replace по id (createdSubjectOrThrow), а не по имени
describe('M2-B3д-3 · К4: соответствие созданной темы — не дословным именем', () => {
  it('имя очищено сервером: чат перенесён в созданную тему, выбор закрыт', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    // ответ PUT: реестр с ОЧИЩЕННЫМ именем и новым id (SanitizeName сервера)
    api.projects.subjects.replace.mockResolvedValue([
      ...subjects,
      { id: 's3', name: 'Работа', order: 2, createdBy: 'human' },
    ] as unknown as ProjectSubject[]);
    api.projects.subjects.moveSession.mockImplementation(moveImpl(sessions));
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await openSubjectPicker('a');
    await typeDialog('Работа!');
    await clickText('Создать');
    expect(api.projects.subjects.replace).toHaveBeenCalledTimes(1);
    const edits = api.projects.subjects.replace.mock.calls[0][1] as { name?: string }[];
    expect(edits.at(-1)?.name, 'PUT должен был отправить ввод как есть').toBe('Работа!');
    expect(api.projects.subjects.moveSession, 'чат не перенесён в созданную тему').toHaveBeenCalledTimes(1);
    expect(api.projects.subjects.moveSession.mock.calls[0]).toEqual(['p-segment-test', 'a', { subjectId: 's3' }]);
    expect(doc.querySelector('[role="dialog"]'), 'выбор не закрылся после успеха').toBeNull();
  });

  it('в ответе нет соответствия: выбор не закрыт, ввод не потерян, чат не тронут', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    // аномальный ответ: записи с новым id нет — совпадать не с чем
    api.projects.subjects.replace.mockResolvedValue([...subjects] as unknown as ProjectSubject[]);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await openSubjectPicker('a');
    await typeDialog('Работа!');
    await clickText('Создать');
    expect(api.projects.subjects.moveSession, 'чат перенесён без соответствия').not.toHaveBeenCalled();
    expect(showToast, 'ложный успех выдан за успех').toHaveBeenCalledWith('Тема чата', SUBJECT_UNMATCHED_ERROR, 'info');
    expect(doc.querySelector('[role="dialog"]'), 'выбор закрылся без успеха').toBeTruthy();
    expect((dialogInput() as HTMLInputElement).value, 'введённое имя потеряно').toBe('Работа!');
  });
});

// M2-B3д-4 · блокер К3: базой PUT был prop project.subjectRegistry — после replace
// он владельцем НЕ обновляется (сегмент зовёт только локальный setSubjectReg).
// Два создания подряд: отправка из устаревшего prop заставляла сервер перестраивать
// реестр из запроса и молча выбрасывать ранее созданную тему (её чат оставался
// «без темы»), а сопоставление выглядело «успешным»
describe('M2-B3д-4 · К3: два создания подряд не теряют первое', () => {
  it('создать A, затем B — обе в реестре, чат перенесён в B', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    // Семантика сервера ReplaceSubjects: реестр перестраивается из запроса, записи
    // с неизвестным/отсутствующим id получают новый Guid, ответ — по возрастанию Order.
    // Возрождение и порядок Guid — как на сервере: первая новая запись получает srv-1
    let serverReg: ProjectSubject[] = [...subjects];
    let guid = 0;
    api.projects.subjects.replace.mockImplementation(((_pid: string,
      edits: { id?: string; name?: string; order?: number }[]) => {
      serverReg = edits.map(e => {
        const old = e.id ? serverReg.find(s => s.id === e.id) : undefined;
        return old
          ? { ...old, name: e.name ?? old.name, order: e.order ?? old.order }
          : { id: `srv-${++guid}`, name: e.name ?? '', order: e.order ?? 0, createdBy: 'human' } as ProjectSubject;
      });
      return Promise.resolve([...serverReg].sort((a, b) => a.order - b.order));
    }) as never);
    api.projects.subjects.moveSession.mockImplementation(moveImpl(sessions));
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    // первое создание: «Работа» для чата 'a'
    await openSubjectPicker('a');
    await typeDialog('Работа');
    await clickText('Создать');
    // второе создание: «Семья» — меню должно показывать обновлённый реестр,
    // и PUT нести обе записи (с базой из локального реестра, не из пропа)
    await openSubjectPicker('a');
    await typeDialog('Семья');
    await clickText('Создать');
    const replaceCalls = api.projects.subjects.replace.mock.calls;
    expect(replaceCalls.length, 'PUT реестра не отправлен дважды').toBe(2);
    const secondEdits = replaceCalls[1][1] as { id?: string; name?: string }[];
    expect(secondEdits.map(e => e.name), 'второй PUT ушёл от устаревшей базы и выбросил первую тему').toContain('Работа');
    expect(secondEdits.at(-1)?.name, 'второй PUT без новой темы').toBe('Семья');
    expect(secondEdits.filter(e => !e.id).length, 'PUTнёс больше одной записи без id').toBe(1);
    expect(serverReg.map(s => s.name), 'серверный реестр потерял первую тему').toContain('Работа');
    const moveCalls = api.projects.subjects.moveSession.mock.calls;
    expect(moveCalls.length, 'чат перенесён дважды').toBe(2);
    // id на сервере: первое создание — srv-1 («Работа»), второе — srv-2 («Семья»)
    expect(moveCalls[0], 'первое создание не перенесло чат в свою тему').toEqual(['p-segment-test', 'a', { subjectId: 'srv-1' }]);
    expect(moveCalls[1], 'чат не перенесён во вторую тему').toEqual(['p-segment-test', 'a', { subjectId: 'srv-2' }]);
  });

  it('M2-B3д-4 · К3: ответ replace уходит владельцу (onSubjectsChanged)', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    api.projects.subjects.replace.mockResolvedValue([
      ...subjects,
      { id: 's3', name: 'Работа', order: 2, createdBy: 'human' },
    ] as unknown as ProjectSubject[]);
    api.projects.subjects.moveSession.mockImplementation(moveImpl(sessions));
    const onSubjectsChanged = vi.fn();
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner, onSubjectsChanged });
    await openSubjectPicker('a');
    await typeDialog('Работа');
    await clickText('Создать');
    expect(onSubjectsChanged, 'ответ replace не передан владельцу').toHaveBeenCalledTimes(1);
    expect((onSubjectsChanged.mock.calls[0][0] as ProjectSubject[]).map(s => s.id), 'владельцу ушёл не серверный реестр')
      .toEqual(['s1', 's2', 's3']);
  });
});

describe('M2-B3 · ветка и «⋮»: раздельные цели (c3)', () => {
  it('раскрытие ветки шевроном — 0 вызовов выбора; «⋮» — тоже 0', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await tap(toggle());
    expect(calls.select, 'раскрытие ветки сменило выбор').toEqual([]);
    await tap(toggle());
    expect(calls.select).toEqual([]);
    await tap(actionsBtn('b'));
    expect(calls.select, 'кнопка действий сменила выбор').toEqual([]);
  });

  it('у ветки нет темы: в её меню «Тема» не предложения', async () => {
    listProjectSessions.mockResolvedValue(sessions);
    await render(async () => sess('n', 'Новый чат'), false, { project: projectOwner });
    await tap(actionsBtn('b'));
    const body = doc.body.textContent ?? '';
    expect(body).toContain('Переименовать');
    expect(buttonByText('Тема'), 'ветке предложена тема').toBeUndefined();
  });
});
