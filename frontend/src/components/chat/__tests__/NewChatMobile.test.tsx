// В5 · Новый чат: ряд лиц «С кем поговорим?» (screens-chat.md Г5.1), доработка В5д:
//   • гонка: два быстрых тапа — запросы сериализованы (следующий только после завершения
//     предыдущего), у чата остаётся personaId последнего по порядку тапа;
//   • устаревшее: тап после старта первого хода запрос не отправляет, отметка не меняется
//     (мутация «без проверки хода» — убрать `if (turnRef.current) return;` в pick → красный);
//   • отказ: вызывающий (ChatPanel) глотает ошибку API и резолвится успешно — отметка идёт
//     только от пропа selectedPersonaId и при отказе остаётся прежней;
//   • «Новый чат» открывает чат без диалога (0 модалок): ряд монтируется прямо над полем,
//     не больше Пяти лиц + ячейка «Ещё»;
//   • шторка: поиск по имени и роли сужает список; мультивыбор создаёт групповой чат
//     в порядке отметок; руководитель подписан «· по умолчанию», предел 8, первая ведёт.
//
// Окружение — fake-DOM mount (приём ProjectIntroMobile.test.tsx): шторка — портал на body.
// Стор персон в сеть не ходит: lib/signalr и api.personas.list замоканы.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { Persona, Session } from '../../../types';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from './fakeDom';

// SignalR: стор персон подписывается при загрузке — в node сети нет
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  return { __esModule: true, onMessage: sub, onReconnected: sub, joinUser: async () => {} };
});
// Список персон стора: пустой (загрузка не ходит в сеть)
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: { ...orig.api, personas: { ...orig.api.personas, list: async () => [] } },
  };
});

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/toast', () => ({ showToast }));

// localStorage — in-memory стаб (fakeDom его не даёт): joinUserGroup стора персон читает его
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
});

const mkPersona = (id: string, name: string, role: string, updatedAt = ''): Persona => ({
  id, ownerId: 'u1', name, role, handle: id, scope: 'global',
  // Цвет аватара не задаём: agentDotColor фолбэчит на токен C.textMuted (без raw hex)
  avatar: { kind: 'initials' }, memoryEnabled: false,
  createdAt: '', updatedAt,
});

const ASYA = mkPersona('a', 'Ася', 'Архитектор', '2026-12-01T00:00:00Z');
const BORIS = mkPersona('b', 'Борис', 'Аналитик', '2026-12-02T00:00:00Z');
const VERA = mkPersona('c', 'Вера', 'QA', '2026-12-03T00:00:00Z');

const { WhoToTalkRow } = await import('../NewChatSetup');
const { ChatEmptyState } = await import('../EmptyState');

type Node = Parameters<typeof findNodeByAttr>[0];

function allByAttr(root: Node, attr: string, value: string): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

function findByText(root: Node, tag: string, text: string): Node | null {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === tag && textNodes(x).join('').includes(text)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

const doc = () => (globalThis as unknown as { document: Node }).document;
const body = () => doc().body;

function click(n: Node) {
  act(() => { (reactProps(n) as { onClick: () => void }).onClick(); });
}
async function flush() {
  await act(async () => { await Promise.resolve(); });
}

// Лица ряда и шторки — по data-testid; отметка — aria-pressed
const faces = (root: Node) => allByAttr(root, 'data-testid', 'who-face');
const faceBy = (root: Node, id: string) => faces(root).find(f => f.getAttribute('data-persona-id') === id);
const rows = (root: Node) => allByAttr(root, 'data-testid', 'persona-row');
const rowBy = (root: Node, id: string) => rows(root).find(r => r.getAttribute('data-persona-id') === id);
const markedId = (root: Node): string | null =>
  faces(root).find(f => f.getAttribute('aria-pressed') === 'true')?.getAttribute('data-persona-id') ?? null;

beforeEach(() => {
  installFakeDom();
  // getNav (lib/nav.ts) читает window.history.state — в fakeDom у window нет history;
  // стор персон (useContextPersona) подписывается на него при монтировании EmptyState
  (globalThis.window as unknown as Record<string, unknown>).history = { state: null };
  store.clear();
  showToast.mockReset();
  globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
  globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;
});
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('В5 · Ряд «С кем поговорим?» — гонка и отказ', () => {
  it('выбор после первого хода не применяется', async () => {
    // Ответ на выбор не резолвится до конца кейса — так управляем порядком событий
    const deferred: { resolve: (v?: unknown) => void }[] = [];
    const onPickPersona = vi.fn(() => new Promise<void>(resolve => { deferred.push({ resolve }); }));
    const el = (turnStarted: boolean) => (
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId="a" onPickPersona={onPickPersona} turnStarted={turnStarted} />
    );
    const { root, container } = mount(el(false));
    await flush();

    // Тап по Борису — запрос в полёте (цепочка стартует микрозадачей — нужен flush)
    click(faceBy(container, 'b')!);
    await flush();
    expect(onPickPersona).toHaveBeenCalledTimes(1);

    // Первый ход стартовал (сообщение отправлено) — перерендер с turnStarted=true
    act(() => { root.render(el(true)); });

    // Тап после старта хода — запрос не уходит вовсе (сервер бы отказал)
    click(faceBy(container, 'c')!);
    expect(onPickPersona, 'запрос после старта хода ушёл').toHaveBeenCalledTimes(1);

    // Ответ приходит ПОСЛЕ старта хода
    await act(async () => { deferred[0].resolve(); });

    // Выбор устарел: ряд показывает прежний выбор (Ася), а не Бориса.
    // Мутация «без проверки хода» (убрать if (turnRef.current) return в pick) красит этот кейс
    expect(markedId(container), 'устаревший выбор применился после старта хода').toBe('a');
    expect(faceBy(container, 'b')!.getAttribute('aria-pressed'), 'устаревшая персона отмечена').toBe('false');
  });

  it('два быстрых тапа — у чата personaId последнего тапа, запросы сериализованы', async () => {
    const deferred: { resolve: (v?: unknown) => void }[] = [];
    const onPickPersona = vi.fn(() => new Promise<void>(resolve => { deferred.push({ resolve }); }));
    // selectedPersonaId — источник истины чата: после ответа сервера ChatPanel зовёт
    // onSessionUpdated, проп меняется; перерендер здесь имитирует этот факт
    const el = (personaId: string) => (
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId={personaId} onPickPersona={onPickPersona} />
    );
    const { root, container } = mount(el('a'));
    await flush();

    // Два быстрых тапа подряд: Борис, затем Вера (цепочка стартует микрозадачей — нужен flush)
    click(faceBy(container, 'b')!);
    click(faceBy(container, 'c')!);
    await flush();
    // Сериализация: второй запрос уходит только после завершения первого.
    // Мутация «параллельные запросы без сериализации» (звать onPickPersona сразу) красит этот кейс
    expect(onPickPersona, 'запросы ушли параллельно без сериализации').toHaveBeenCalledTimes(1);
    expect(onPickPersona).toHaveBeenNthCalledWith(1, BORIS);

    // Сервер принял Бориса — чат обновлён (onSessionUpdated)
    await act(async () => { deferred[0].resolve(); });
    act(() => { root.render(el('b')); });
    expect(onPickPersona, 'после ответа первого запроса второй не ушёл').toHaveBeenCalledTimes(2);
    expect(onPickPersona).toHaveBeenNthCalledWith(2, VERA);

    // Сервер принял Веру — итоговый personaId чата = последний тап
    await act(async () => { deferred[1].resolve(); });
    act(() => { root.render(el('c')); });

    expect(markedId(container), 'победил не последний тап').toBe('c');
  });

  it('отказ сервера не двигает отметку: вызывающий резолвится при ошибке (как ChatPanel)', async () => {
    // ChatPanel.handleCompanionChange глотает ошибку API (catch → showToast) и резолвится
    // успешно: в проде промис onPickPersona при отказе НЕ отклоняется
    const onPickPersona = vi.fn(async () => { /* тост показан, промис резолвится */ });
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS]} selectedPersonaId="a" onPickPersona={onPickPersona} />,
    );
    await flush();

    click(faceBy(container, 'b')!);
    await flush();

    // Отказ: selectedPersonaId не изменился — отметка осталась на Асе.
    // Мутация «применять по резолву» (локальная копия отметки после await) красит этот кейс
    expect(onPickPersona).toHaveBeenCalledTimes(1);
    expect(markedId(container), 'при отказе отметка уехала на непринятую персону').toBe('a');
  });
});

describe('В5 · Порядок лиц и хвосты шторки (R-В5)', () => {
  it('руководитель первым, дальше последние по updatedAt', async () => {
    // Ася (12-01, самая старая по updatedAt) — руководитель: всё равно встаёт первой;
    // дальше Вера (12-03), затем Борис (12-02)
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} leaderId="a" selectedPersonaId="a" onPickPersona={() => {}} />,
    );
    await flush();
    expect(faces(container).map(f => f.getAttribute('data-persona-id')))
      .toEqual(['a', 'c', 'b']);
  });

  it('в шторке руководитель подписан «· по умолчанию»', async () => {
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} leaderId="a" selectedPersonaId="a" onPickPersona={() => {}} />,
    );
    await flush();
    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    expect(textNodes(rowBy(body(), 'a')!).join('')).toContain('· по умолчанию');
    expect(textNodes(rowBy(body(), 'b')!).join(''), 'подпись у не-руководителя').not.toContain('· по умолчанию');
  });

  it('мультивыбор: первая отмеченная ведёт, предел 8 — остальные выключены', async () => {
    const many = Array.from(
      { length: 10 },
      (_, i) => mkPersona(`p${i}`, `Персона${i}`, 'Роль', `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z`),
    );
    const { container } = mount(
      <WhoToTalkRow personas={many} selectedPersonaId="p0" onPickPersona={() => {}} onCreateGroup={() => {}} />,
    );
    await flush();
    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    click(findNodeByAttr(body(), 'data-testid', 'group-entry')!);
    await flush();

    // Отметки p0..p7 — восемь, предел достигнут
    for (let i = 0; i < 8; i++) click(rowBy(body(), `p${i}`)!);
    // Девятая и десятая строки выключены
    expect((reactProps(rowBy(body(), 'p8')!) as { disabled?: boolean }).disabled,
      '9-я строка активна при пределе 8').toBe(true);
    expect((reactProps(rowBy(body(), 'p9')!) as { disabled?: boolean }).disabled).toBe(true);
    // Тап по выключенной строке ничего не меняет (страховка toggleGroup)
    click(rowBy(body(), 'p8')!);
    // Первая отмеченная ведёт разговор, вторая — нет
    expect(textNodes(rowBy(body(), 'p0')!).join('')).toContain('ведёт разговор');
    expect(textNodes(rowBy(body(), 'p1')!).join(''), 'подпись «ведёт» у второй').not.toContain('ведёт разговор');
    // Кнопка создания — (8)
    expect(findByText(body(), 'BUTTON', 'Создать групповой чат (8)')).toBeTruthy();
  });
});

describe('В5 · Пустой чат: ряд без диалога, не больше пяти лиц', () => {
  it('«Новый чат» открывает чат без диалога (0 модалок); в ряду ≤ 5 лиц + «Ещё»', async () => {
    // Восемь персон — ряд обязан ужать выбор до пяти лиц + ячейка «Ещё»
    const many = Array.from(
      { length: 8 },
      (_, i) => mkPersona(`p${i}`, `Персона${i}`, 'Роль', `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z`),
    );
    const { container } = mount(
      <ChatEmptyState
        hasProject={false} hasCLAUDEmd={null} onHint={() => {}}
        session={{ id: 's1' } as Session}
        personas={many} selectedPersonaId="p0" onPickPersona={() => {}} compact
      />,
    );
    await flush();

    // Ни диалогов, ни модалок: выбор живёт прямо над полем, а не в шторке-вопросе
    const dialogs = [
      ...allByAttr(container, 'role', 'dialog'),
      ...allByAttr(body(), 'role', 'dialog'),
    ];
    expect(dialogs, 'появился диалог перед выбором собеседника').toHaveLength(0);

    // Ряд: не больше пяти лиц + ячейка «Ещё»
    expect(faces(container).length, 'лиц в ряду больше пяти').toBeLessThanOrEqual(5);
    expect(faces(container).length, 'ряд не отрисован').toBeGreaterThan(0);
    expect(findNodeByAttr(container, 'data-testid', 'who-more'), 'ячейки «Ещё» нет').toBeTruthy();
    expect(textNodes(container).join(' ')).toContain('С кем поговорим?');
  });
});

describe('В5 · Шторка «С кем поговорим?»', () => {
  it('поиск по имени и роли сужает список', async () => {
    const gleb = mkPersona('g', 'Глеб', 'Код-ревьюер');
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, gleb]} selectedPersonaId="a" onPickPersona={() => {}} />,
    );
    await flush();

    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    // Шторка — портал на body: строки ищем в документе
    expect(rows(body()), 'строк в шторке нет').toHaveLength(3);

    // Поиск «гл» оставляет Глеба (имя)
    const input = findNodeByAttr(body(), 'data-testid', 'persona-search');
    expect(input, 'поля поиска нет').toBeTruthy();
    act(() => {
      (reactProps(input!) as { onChange: (e: { target: { value: string } }) => void })
        .onChange({ target: { value: 'гл' } });
    });
    await flush();
    expect(rows(body()), 'поиск не сузил список').toHaveLength(1);
    expect(textNodes(rows(body())[0]).join(' ')).toContain('Глеб');
  });

  it('мультивыбор создаёт групповой чат в порядке отметок', async () => {
    const onCreateGroup = vi.fn();
    const { container } = mount(
      <WhoToTalkRow
        personas={[ASYA, BORIS, VERA]} selectedPersonaId="a"
        onPickPersona={() => {}} onCreateGroup={onCreateGroup}
      />,
    );
    await flush();

    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    // Вход в мультивыбор
    click(findNodeByAttr(body(), 'data-testid', 'group-entry')!);
    await flush();

    // Отметки: Борис, затем Вера — порядок отметок и есть порядок участников
    click(rowBy(body(), 'b')!);
    click(rowBy(body(), 'c')!);
    const create = findByText(body(), 'BUTTON', 'Создать групповой чат (2)');
    expect(create, 'кнопка «Создать групповой чат (2)» не найдена').toBeTruthy();
    click(create!);

    expect(onCreateGroup).toHaveBeenCalledWith(['b', 'c']);
  });
});