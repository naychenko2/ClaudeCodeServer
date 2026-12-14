// M2-W1L · личная область на мобиле (адаптер personalGate, гонка personalRace и
// тела файлов/звука):
//  • personalGate — адаптер разрешённых строк K1 (0/1 строки → 0/1 цели; «Ферма» —
//    только админу с доступным вкладом и штатной модалкой; до id чата «Файлы» не
//    дают — запрос по фиктивному чату не делается; чужие ключи цели не получают);
//  • personalRace — двойной тап по (чат, путь) — одно открытие; A→B и A→B→A:
//    запоздалый ответ A не применяется (проверка поколения ДО применения); отказ
//    операцию освобождает — повтор возможен, ввод не теряется;
//  • personalFilesBody — мобильный режим «Мои файлы»: личный маршрут (0 проектных
//    запросов), список до последней строки, ОДНА шапка (hidePanelTitle), смена чата
//    закрывает вьюер прежнего;
//  • personalSoundBody — выбор звука возвращает нужную версию (audioRefOfPath →
//    workWithInContext с threadId выбранного файла), 0 платных запусков; отказ —
//    причина показана, список не потерян.
// Окружение — node + fakeDom (образец features/files/__tests__/personalFilesRootTree
// и mobileBodies/plugin.test.tsx); request (lib/offline), audioRefOfPath и
// workWithInContext — управляемые моки.
// Мутации (в копии scripts/mutation-copy.sh):
//  • personal.tsx: в apply убрать проверку `gen !== generation` → краснеет проба
//    «A→B→A: старое поколение не оживает» (чат совпал, спасает только поколение);
//  • personal.tsx: в begin убрать дедупликацию `inflight.has(k)` → краснеет проба
//    «двойной тап по файлу — одно открытие».
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { installFakeDom, mount, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../../../components/chat/__tests__/fakeDom';

const h = vi.hoisted(() => ({
  toasts: [] as { text: string; detail?: string; kind?: string }[],
}));

// request (lib/offline) — управляемый мок: режимы ok/pending/fail, вызовы копятся
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/offline')>();
  return { ...orig, request };
});
vi.mock('../../../lib/toast', () => ({
  showToast: (text: string, detail?: string, kind?: string) => { h.toasts.push({ text, detail, kind }); },
}));
vi.mock('../../../hooks/useOnline', () => ({ useOnline: () => true }));
vi.mock('../../../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

// opener и «взять в работу» — управляемые моки пути версии: выбор звука обязан
// вернуть threadId ВЫБРАННОГО файла, а не первого в списке
const opener = vi.hoisted(() => ({ audioRefOfPath: vi.fn() }));
vi.mock('../../../features/audioEditor/context/opener', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../features/audioEditor/context/opener')>();
  return { ...orig, audioRefOfPath: opener.audioRefOfPath };
});
const work = vi.hoisted(() => ({ workWithInContext: vi.fn() }));
vi.mock('../../../features/audioEditor/context/work', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../features/audioEditor/context/work')>();
  return { ...orig, workWithInContext: work.workWithInContext };
});

// Кит: useChatContext — стабильный холостой стейт (основного объекта нет —
// «В контекст» не рисуется, панель не зависит от живого стора в node)
vi.mock('aihome_shell/kit', async (importOriginal) => {
  const orig = await importOriginal<typeof import('aihome_shell/kit')>();
  return { ...orig, useChatContext: () => ({ primary: null }) };
});

// Тестируемые модули — после моков
const { personalGate, personalGateTarget, createPersonalRace, personalFilesBody, personalSoundBody } =
  await import('./personal');
const { resolveMobilePanels, resolveSheetPanel } = await import('../mobilePanels');
import type { MobilePanelDeps } from '../mobilePanels';
const { PersonalFilesPanel } = await import('../../../features/files/PersonalFilesPanel');
import type { Session } from '../../../types';
import type { FileEntry } from '../../../types';
import type { WorkspacePanelDefCtx } from '../../../lib/subsystems/registryCore';

// ── Фикстуры ──

// Личный чат с 0 сообщений: мобильная область не зависит от messageCount
// (десктопное правило «рельса только при messageCount > 0» — ChatsPage.tsx:778)
const CHAT = { id: 'chat-1', messageCount: 0 } as unknown as Session;

const DEPS_ALL: MobilePanelDeps = {
  isSubsystemEnabled: () => true,
  defAvailable: () => true,
};

const file = (name: string, path = name): FileEntry =>
  ({ name, path, isDirectory: false, modified: '2026-01-01T00:00:00Z', isModified: false });

const dirEntry = (name: string): FileEntry =>
  ({ name, path: name, isDirectory: true, modified: '2026-01-01T00:00:00Z', isModified: false });

// Личный корень «Личного»: папки + файлы; последний файл — «до последней строки»
const ROOT: FileEntry[] = [dirEntry('images'), file('a.txt'), file('z-last.txt')];

type FNode = Parameters<typeof textNodes>[0];

// Все узлы, подходящие под предикат (обход childNodes)
function allOf(n: FNode, pred: (x: FNode) => boolean, out: FNode[] = []): FNode[] {
  if (pred(n)) out.push(n);
  for (const c of n.childNodes) allOf(c, pred, out);
  return out;
}

const countByAttr = (n: FNode, attr: string, value: string): number =>
  allOf(n, x => x.nodeType === 1 && (x as { getAttribute?: (a: string) => string | null }).getAttribute?.(attr) === value).length;

const hasText = (scope: unknown, text: string): boolean => textNodes(scope as never).includes(text);

// Дождаться микрозадач и таймеров (загрузка списков — обещания): под fake timers
// обычный setTimeout не срабатывает — продвигаем виртуальные
async function tick(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

function setupStorage() {
  const store: Record<string, string> = {};
  const ls = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = String(v); },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
    key: () => null, get length() { return Object.keys(store).length; },
  };
  (globalThis as { localStorage?: unknown }).localStorage = ls;
  (globalThis as { sessionStorage?: unknown }).sessionStorage = ls;
  if (!(globalThis as { DOMRect?: unknown }).DOMRect) {
    (globalThis as { DOMRect?: unknown }).DOMRect = class {
      x = 0; y = 0; width = 0; height = 0;
      constructor(x = 0, y = 0, width = 0, height = 0) { this.x = x; this.y = y; this.width = width; this.height = height; }
    };
  }
}

// Тело fakeDom: порталы (вьюер файла, шторка GenerationPanel) живут в document.body
function docBody(): FNode {
  return (globalThis as unknown as { document?: { body: FNode } }).document!.body;
}

// window.location несёт fakeDom (он создаёт window); до installFakeDom не нужен —
// вызывается из DOM-маунтов
function ensureLocation() {
  if (!(globalThis as { window?: { location?: unknown } }).window?.location) {
    ((globalThis as { window?: { location?: unknown } }).window as { location?: unknown }).location = { origin: 'http://localhost:5000' };
  }
}

// Строки K1 ЛИЧНОЙ области через настоящий резолвер: у админа это files,
// chatContext и localModel (plan/agents придут в W1C, personal-sound — после
// включения реестра интегратором); строка personal-sound добавляется вручную —
// адаптер принимает её уже сейчас.
function k1Rows(isAdmin: boolean): { key: string }[] {
  const rows = resolveMobilePanels({ kind: 'personal', session: CHAT, isAdmin }, DEPS_ALL);
  return [...rows.map(e => ({ key: e.key })), { key: 'personal-sound' }];
}

// ── Гейты и хранилища ──
beforeEach(() => {
  vi.useFakeTimers();
  setupStorage();
  request.mockReset();
  request.mockImplementation((url: string) => Promise.resolve(
    String(url).startsWith('/personal/chats/chat-1/files?path=') || String(url).startsWith('/personal/chats/s1/files?path=') ? ROOT : []));
  opener.audioRefOfPath.mockReset();
  opener.audioRefOfPath.mockResolvedValue({ ref: { threadId: 'th-9' } });
  work.workWithInContext.mockReset();
  work.workWithInContext.mockResolvedValue(undefined);
  h.toasts.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  uninstallFakeDom();
  vi.restoreAllMocks();
});

// ────────────────────────────────────────────────────────────────────────
describe('personalGate: адаптер разрешённых строк K1 личной области (c1, c2)', () => {
  it('личная сессия с 0 сообщений: все три пути дают цели в исходном порядке (c1)', () => {
    const targets = personalGate(k1Rows(true), {
      sessionId: 'chat-1', isAdmin: true, soundDefAvailable: true, farmDefAvailable: true,
    });
    // Независимый ожидаемый список — литеральные строки, не выход адаптера
    expect(targets.map(t => t.key)).toEqual(['files', 'localModel', 'personal-sound']);
    expect(targets.map(t => t.presentation)).toEqual(['sheet', 'modal', 'sheet']);
    expect(personalGateTarget(targets, 'files')?.title).toBe('Мои файлы');
  });

  it('до id чата «Файлы» цели не дают: запрос по фиктивному чату не делается', () => {
    const targets = personalGate(k1Rows(true), {
      sessionId: null, isAdmin: true, soundDefAvailable: true, farmDefAvailable: true,
    });
    expect(targets.map(t => t.key)).not.toContain('files');
    expect(personalGateTarget(targets, 'files')).toBeNull();
    // Звук и ферма от id чата не зависят (вклад проверяется сам)
    expect(targets.map(t => t.key)).toContain('personal-sound');
    expect(request).not.toHaveBeenCalled();
  });

  it('чужой ключ (чат-панель W1C) и дубли: цели только своих ключей, порядок — исходный', () => {
    const rows = [{ key: 'chatContext' }, { key: 'files' }, { key: 'files' }];
    expect(personalGate(rows, { sessionId: 's1', isAdmin: true, soundDefAvailable: true, farmDefAvailable: true }))
      .toEqual([{ key: 'files', presentation: 'sheet', title: 'Мои файлы' }]);
  });

  it('«Ферма»: админ с доступным вкладом — ровно 1 штатная модалка (c2)', () => {
    const targets = personalGate(k1Rows(true), {
      sessionId: 'chat-1', isAdmin: true, soundDefAvailable: true, farmDefAvailable: true,
    });
    const farm = targets.filter(t => t.key === 'localModel');
    expect(farm.length).toBe(1);
    expect(farm[0].presentation).toBe('modal');
    expect(personalGateTarget(targets, 'localModel')?.title).toBe('Ферма');
  });

  it('«Ферма» без роли или с выключенным вкладом — 0 целей, 0 открытий и запросов, даже при сохранённом ключе (c2)', () => {
    // Сохранённая раскладка: ключ localModel в наборе — resolveSheetPanel его вернёт
    const saved = resolveSheetPanel('localModel', null, k1Rows(true).map(r => ({ key: r.key })), null);
    expect(saved).toBe('localModel');
    // Не-админ: строки localModel в наборе нет вовсе (chatPanelDefAllowed), а если
    // строка утекла — адаптер её не пропускает
    for (const ctx of [
      { sessionId: 'chat-1', isAdmin: false, soundDefAvailable: true, farmDefAvailable: true },
      { sessionId: 'chat-1', isAdmin: true, soundDefAvailable: true, farmDefAvailable: false },
    ]) {
      const targets = personalGate(k1Rows(ctx.isAdmin), ctx);
      expect(personalGateTarget(targets, 'localModel')).toBeNull();
      // Сохранённый ключ не открывает панель: цели нет — ни открытия, ни запроса
      expect(request).not.toHaveBeenCalled();
    }
  });

  it('«Звук из Личного»: закрытый вклад цели не даёт', () => {
    const targets = personalGate(k1Rows(true), {
      sessionId: 'chat-1', isAdmin: true, soundDefAvailable: false, farmDefAvailable: true,
    });
    expect(personalGateTarget(targets, 'personal-sound')).toBeNull();
    expect(targets.map(t => t.key)).toContain('localModel');
  });
});

// ────────────────────────────────────────────────────────────────────────
describe('personalRace: двойной тап, запоздалые ответы, отказ (c3)', () => {
  it('двойной тап по файлу — одно открытие; после завершения — повторное возможно', () => {
    const race = createPersonalRace();
    race.enter('A');
    const gen = race.begin('A', 'a.txt');
    expect(gen).not.toBeNull();
    // Вторая цель в полёте — null: открытия не происходит
    expect(race.begin('A', 'a.txt')).toBeNull();
    // Другой файл — своя пара (чат, путь), открывается
    const genB = race.begin('A', 'b.txt')!;
    expect(race.apply(gen!, 'A', 'a.txt', true)).toBe(true);
    // Завершённая операция освобождена: повторное открытие того же пути возможно
    expect(race.begin('A', 'a.txt')).not.toBeNull();
    race.finish('A', 'b.txt', genB);
    expect(race.begin('A', 'b.txt')).not.toBeNull();
  });

  it('после A→B результат A не появляется в B', () => {
    const race = createPersonalRace();
    race.enter('A');
    const gen = race.begin('A', 'a.txt')!;
    race.enter('B');
    // Ответ чата A применяется к B — нет: ни чат, ни поколение
    expect(race.apply(gen, 'A', 'a.txt', true)).toBe(false);
    // И подмена чата на B с тем же ключом поколения — тоже нет
    expect(race.apply(gen, 'B', 'a.txt', true)).toBe(false);
  });

  it('A→B→A: старое поколение того же чата не оживает (мутация поколения — краснеет здесь)', () => {
    const race = createPersonalRace();
    race.enter('A');
    const gen = race.begin('A', 'a.txt')!;
    race.enter('B');
    race.enter('A'); // возврат в тот же чат: поколение поднялось, чат совпал
    // Единственная защита — проверка поколения ДО применения
    expect(race.apply(gen, 'A', 'a.txt', true)).toBe(false);
    // Свежее поколение — применяется
    const fresh = race.begin('A', 'a.txt')!;
    expect(race.apply(fresh, 'A', 'a.txt', true)).toBe(true);
  });

  it('поздний finish прежнего поколения не стирает запись свежего (вердикт 5b9319e4)', () => {
    const race = createPersonalRace();
    // Трасса блокера: enter(A)→g1, begin(A,'a.txt')→g1 (запрос в полёте);
    // enter(B)→g2; enter(A)→g3; begin(A,'a.txt')→g3 разрешена — запись g1 замещена
    race.enter('A');
    const stale = race.begin('A', 'a.txt')!;
    race.enter('B');
    race.enter('A');
    const fresh = race.begin('A', 'a.txt')!;
    // Поздний finish прежней области (teardown вьюера / .finally прежнего запроса):
    // generation из begin — сверяется, чужую запись НЕ трогает
    race.finish('A', 'a.txt', stale);
    // Дедуп новой операции жив: третий тап в полёте g3 не получает открытие
    expect(race.begin('A', 'a.txt')).toBeNull();
    // Свежее открытие применяется, а не теряется в пустой inflight
    expect(race.apply(fresh, 'A', 'a.txt', true)).toBe(true);
    // finish своего поколения всё же освобождает запись
    race.finish('A', 'a.txt', fresh);
    expect(race.begin('A', 'a.txt')).not.toBeNull();
  });

  it('отказ: операция освобождается — причина вызывающим, повтор возможен, ввод не теряется', () => {
    const race = createPersonalRace();
    race.enter('A');
    const gen = race.begin('A', 'a.txt')!;
    expect(race.apply(gen, 'A', 'a.txt', false)).toBe(false);
    // Повтор после отказа возможен (ввод пользователя не сброшен — состояние чата то же)
    const retry = race.begin('A', 'a.txt');
    expect(retry).not.toBeNull();
    expect(race.apply(retry!, 'A', 'a.txt', true)).toBe(true);
  });

  it('begin до enter и в чужом чате — цели нет', () => {
    const race = createPersonalRace();
    expect(race.begin('A', 'a.txt')).toBeNull();
    race.enter('B');
    expect(race.begin('A', 'a.txt')).toBeNull();
    expect(race.begin(null, 'a.txt')).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────
describe('personalFilesBody: мобильный режим «Мои файлы» (c1, c4)', () => {
  async function mountBody(sessionId: string) {
    installFakeDom();
    ensureLocation();
    const { root, container } = mount(personalFilesBody(sessionId) as React.ReactElement);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    return { root, container };
  }

  it('сессия с 0 сообщений: список до последней строки, запросы только личные, шапка одна', async () => {
    const { root, container } = await mountBody('s1');
    // Панель спросила личный корень чата; проектных маршрутов и платных запусков нет
    const urls = request.mock.calls.map(c => String(c[0]));
    expect(urls).toContain('/personal/chats/s1/files?path=');
    expect(urls.some(u => u.includes('/projects/'))).toBe(false);
    expect(urls.some(u => u.includes('audio-editor'))).toBe(false);
    // Список дошёл до последней строки: и папка, и оба файла видны
    for (const name of ['images', 'a.txt', 'z-last.txt']) {
      expect(hasText(container, name), `строка «${name}» в списке`).toBe(true);
    }
    // Одна шапка: свою заголовок тело не рисует (hidePanelTitle), крошка остаётся
    expect(findNodeByAttr(container, 'data-testid', 'files-sheet-title'), 'своей шапки в теле нет').toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'files-crumb'), 'крошка пути — часть тела').not.toBeNull();
    await act(async () => { root.unmount(); });
  });

  it('двойной тап по файлу — один вьюер; смена чата закрывает вьюер прежнего', async () => {
    const { root, container } = await mountBody('s1');
    const row = findNodeByAttr(container, 'data-testid', 'file-row-a.txt');
    expect(row, 'строка файла a.txt в списке').not.toBeNull();
    const props = reactProps(row!) as { onClick?: () => void };
    // Вьюер — портал в document.body: считаем там, не в контейнере монтажа
    const body = docBody();
    await act(async () => { props.onClick?.(); });
    await tick();
    await act(async () => { props.onClick?.(); });
    await tick();
    // Вьюер ровно один: повторный тап по тому же пути открытие не дублирует
    expect(countByAttr(body, 'data-personal-file-viewer', '')).toBe(1);
    // Смена чата: вьюер чата s1 закрыт, список чата s2 загружен заново
    await act(async () => { root.unmount(); });
    const { root: root2 } = await mountBody('s2');
    expect(countByAttr(body, 'data-personal-file-viewer', '')).toBe(0);
    expect(request.mock.calls.map(c => String(c[0]))).toContain('/personal/chats/s2/files?path=');
    await act(async () => { root2.unmount(); });
  });

  it('десктопное открытие не изменилось: без isMobile — тот же FileExplorer без мобильной шапки-крючка', async () => {
    installFakeDom();
    ensureLocation();
    const { root, container } = mount(createElement(PersonalFilesPanel, { sessionId: 's1' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    // Десктопная ветка: мобильная обёртка не появляется, список тот же
    expect(findNodeByAttr(container, 'data-personal-files', '')).toBeNull();
    expect(hasText(container, 'z-last.txt')).toBe(true);
    await act(async () => { root.unmount(); });
  });
});

// ────────────────────────────────────────────────────────────────────────
describe('personalSoundBody: выбор звука возвращает нужную версию (c1, c3)', () => {
  const ctxOf = (over: Partial<WorkspacePanelDefCtx> = {}): WorkspacePanelDefCtx => ({
    projectId: null, sessionId: 'chat-1', isMobile: true, onClose: () => {}, ...over,
  });

  async function mountSound(ctx: WorkspacePanelDefCtx = ctxOf()) {
    installFakeDom();
    ensureLocation();
    const { root, container } = mount(personalSoundBody(ctx) as React.ReactElement);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    // M2-W3д (пункт 2): тело встроено в оболочку шторки (embedded) — GenerationPanel
    // рисует его В КОНТЕЙЕРЕ МОНТАЖА, портал в document.body не поднимается; шапку
    // и слой даёт хозяин (общая шапка MobilePanelSheet)
    return { root, container };
  }

  // Кнопка по ТОЧНОМУ видимому тексту: узел с onClick, чей текст совпадает
  // (у предков текст шире — они не кандидаты)
  function clickByText(n: FNode, text: string): boolean {
    for (const node of allOf(n, x => reactProps(x) !== null)) {
      const p = reactProps(node) as { onClick?: (e: unknown) => void };
      if (typeof p.onClick === 'function' && textNodes(node).join('').trim() === text) {
        p.onClick({ stopPropagation() {} });
        return true;
      }
    }
    return false;
  }

  it('выбор звука берёт в работу версию ВЫБРАННОГО файла; запусков генерации нет', async () => {
    request.mockImplementation((url: string) => Promise.resolve(
      String(url) === '/personal/chats/chat-1/files/tree?path='
        ? [file('v1.mp3', 'audio/v1.mp3'), file('skip.txt', 'audio/skip.txt'), dirEntry('sub')]
        : []));
    const { root, container } = await mountSound();
    // Список звуковый: mp3 виден, txt и папки отфильтрованы панелью
    expect(hasText(container, 'audio/v1.mp3')).toBe(true);
    expect(hasText(container, 'skip.txt')).toBe(false);
    expect(clickByText(container, 'Работать с этим')).toBe(true);
    await tick();
    // Версия выбрана по пути файла, а не по первой строке списка
    expect(opener.audioRefOfPath).toHaveBeenCalledWith(null, 'chat-1', 'audio/v1.mp3');
    expect(work.workWithInContext).toHaveBeenCalledWith('chat-1', 'th-9', null, false);
    // 0 платных запусков: запросов к audio-editor (launch/state) не было вовсе
    const urls = request.mock.calls.map(c => String(c[0]));
    expect(urls.some(u => u.includes('audio-editor'))).toBe(false);
    expect(urls.every(u => u.startsWith('/personal/chats/chat-1/files/tree'))).toBe(true);
    await act(async () => { root.unmount(); });
  });

  it('отказ «взять в работу»: причина показана, повтор возможен, список не потерян', async () => {
    request.mockImplementation((url: string) => Promise.resolve(
      String(url) === '/personal/chats/chat-1/files/tree?path=' ? [file('v1.mp3', 'audio/v1.mp3')] : []));
    opener.audioRefOfPath.mockRejectedValue(new Error('сервер недоступен'));
    const { root, container } = await mountSound();
    expect(clickByText(container, 'Работать с этим')).toBe(true);
    await tick();
    // Причина показа (тост), работа не начата
    expect(h.toasts.some(t => t.kind === 'error' && t.text.includes('Не удалось взять файл в работу'))).toBe(true);
    expect(work.workWithInContext).not.toHaveBeenCalled();
    // Список на месте — повтор тем же нажатием возможен
    expect(hasText(container, 'audio/v1.mp3')).toBe(true);
    expect(clickByText(container, 'Работать с этим')).toBe(true);
    await tick();
    expect(opener.audioRefOfPath).toHaveBeenCalledTimes(2);
    await act(async () => { root.unmount(); });
  });

  // M2-W3д (блокер 2, вердикт 91157dee): у «Звука из Личного» было ДВЕ шапки —
  // PersonalSoundPanel в мобильной шторке вёл GenerationPanel с layout='sheet'
  // БЕЗ embedded: inShell=false, и sheet-ветка рисовала поверх шапки MobilePanelSheet
  // свой fixed-оверлей со затемнением, grab-хват и head с тем же заголовком и
  // крестиком. Исправление — embedded по образцу PersonalFilesPanel/chatContext:
  // шапку и слой даёт хозяин, тело — одна поверхность.
  // Мутация: снять embedded у PersonalSoundPanel («снова без embedded») — кейс
  // краснеет на «вложенный sheet-слой вернулся» / «дубль заголовка».
  it('M2-W3д: тело шторки «Звука из Личного» — один слой, своей шапки нет (пункт 2)', async () => {
    request.mockImplementation((url: string) => Promise.resolve(
      String(url) === '/personal/chats/chat-1/files/tree?path=' ? [file('v1.mp3', 'audio/v1.mp3')] : []));
    const { root, container } = await mountSound();
    try {
      const bodyEl = docBody();
      // Вложенного sheet-слоя нет: маркер sheet-ветки GenerationPanel — data-gen-sheet
      // (и в контейнере, и в document.body: без embedded портал туда не поднимается)
      expect(findNodeByAttr(container, 'data-gen-sheet', 'sheet'), 'вложенный fixed-оверлей шторки вернулся').toBeNull();
      expect(findNodeByAttr(bodyEl, 'data-gen-sheet', 'sheet'), 'sheet-слой порталом в body').toBeNull();
      // Второго слоя нет: role=dialog — маркер sheet-ветки (у embedded-оболочки role=complementary)
      expect(findNodeByAttr(container, 'role', 'dialog'), 'role=dialog в теле').toBeNull();
      expect(findNodeByAttr(bodyEl, 'role', 'dialog'), 'role=dialog в body').toBeNull();
      // Своей шапки нет: заголовок и grab-хват не рисуются (шапка — у хозяина шторки)
      expect(textNodes(container).includes('Звук из Личного'), 'дубль заголовка в теле').toBe(false);
      expect(findNodeByAttr(container, 'aria-label', 'Опустить шторку'), 'grab-хват вернулся').toBeNull();
      // Оболочка на месте и тело живое: контент и низ панели рисуются
      expect(findNodeByAttr(container, 'role', 'complementary'), 'embedded-оболочка не смонтировалась').not.toBeNull();
      const text = textNodes(container).join(' ');
      expect(text).toContain('audio/v1.mp3');
      expect(text).toContain('Звуковые файлы папки «Личное»');
    } finally { await act(async () => { root.unmount(); }); }
  });
});