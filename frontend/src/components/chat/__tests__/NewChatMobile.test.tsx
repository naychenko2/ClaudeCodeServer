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
import { act, useState } from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

const { WhoToTalkRow, CHAIN_TIMEOUT_MS } = await import('../NewChatSetup');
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

  it('отмена хода возвращает право выбора: флаг снят — тап уходит', async () => {
    // R-В5х, п.4: после cancelPending очередь пуста — ChatPanel снимает флаг
    // (handleCancelPending, его место сторожит source-guard ниже), ряд получает
    // turnStarted=false и отвечает на тап. Зеркало кейса выше: там флаг взведён
    const onPickPersona = vi.fn(async () => {});
    const el = (turnStarted: boolean) => (
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId="a" onPickPersona={onPickPersona} turnStarted={turnStarted} />
    );
    const { root, container } = mount(el(true));
    await flush();

    // Флаг взведён: тап не уходит
    click(faceBy(container, 'b')!);
    await flush();
    expect(onPickPersona, 'тап ушёл при взведённом флаге').toHaveBeenCalledTimes(0);

    // Отмена хода: флаг снят — тап уходит
    act(() => { root.render(el(false)); });
    click(faceBy(container, 'b')!);
    await flush();
    expect(onPickPersona, 'право выбора не восстановлено после отмены').toHaveBeenCalledTimes(1);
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
    expect(onPickPersona).toHaveBeenNthCalledWith(1, BORIS, expect.any(AbortSignal));

    // Сервер принял Бориса — чат обновлён (onSessionUpdated)
    await act(async () => { deferred[0].resolve(); });
    act(() => { root.render(el('b')); });
    expect(onPickPersona, 'после ответа первого запроса второй не ушёл').toHaveBeenCalledTimes(2);
    expect(onPickPersona).toHaveBeenNthCalledWith(2, VERA, expect.any(AbortSignal));

    // Сервер принял Веру — итоговый personaId чата = последний тап
    await act(async () => { deferred[1].resolve(); });
    act(() => { root.render(el('c')); });

    expect(markedId(container), 'победил не последний тап').toBe('c');
  });

  it('отказ сервера не двигает отметку и не рвёт цепочку: вызывающий отклоняет промис после тоста', async () => {
    // ChatPanel.handleCompanionChange показывает тост и отклоняет промис (throw e):
    // catch звена цепочки гасит отказ, следующий тап уходит
    const onPickPersona = vi.fn(async () => { throw new Error('400 Bad Request'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId="a" onPickPersona={onPickPersona} />,
    );
    await flush();

    click(faceBy(container, 'b')!);
    await flush();

    // Отказ виден в dev-консоли (R-В5х, п.2): «сервер отказал» — отдельная
    // диагностика от «таймаута» (та — в кейсе таймаута ниже)
    expect(warn.mock.calls.map(c => c.join(' ')).join('\n'),
      'отказ сервера не залогирован').toContain('сервер отказал');

    // Отказ: selectedPersonaId не изменился — отметка осталась на Асе.
    // Мутация «применять по резолву» (локальная копия отметки после await) красит этот кейс
    expect(onPickPersona).toHaveBeenCalledTimes(1);
    expect(markedId(container), 'при отказе отметка уехала на непринятую персону').toBe('a');

    // Цепочка живёт: следующий тап уходит (отказ предыдущего его не держит).
    // Мутация «catch звена убран» (отказ рвёт chainRef) красит этот кейс
    click(faceBy(container, 'c')!);
    await flush();
    expect(onPickPersona, 'после отказа цепочка умерла').toHaveBeenCalledTimes(2);
    expect(onPickPersona).toHaveBeenNthCalledWith(2, VERA, expect.any(AbortSignal));
  });

  it('зависший запрос не держит очередь дольше таймаута звена: следующий тап уходит', async () => {
    vi.useFakeTimers();
    try {
      // onPickPersona не резолвится никогда — так ведёт себя зависший HTTP-запрос
      const onPickPersona = vi.fn(() => new Promise<void>(() => {}));
      const { container } = mount(
        <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId="a" onPickPersona={onPickPersona} />,
      );
      await flush();

      click(faceBy(container, 'b')!);
      await flush();
      expect(onPickPersona).toHaveBeenCalledTimes(1);

      // Второй тап встаёт в очередь: он не уходит, пока первое звено не завершится
      click(faceBy(container, 'c')!);
      await flush();
      expect(onPickPersona, 'очередь прорвалась без завершения первого звена').toHaveBeenCalledTimes(1);

      // Таймаут звена: зависший запрос освобождает очередь — второй тап уходит.
      // Мутация «без таймаута звена» (убрать Promise.race с setTimeout) красит этот кейс
      await act(async () => { vi.advanceTimersByTime(CHAIN_TIMEOUT_MS + 100); });
      await flush();
      expect(onPickPersona, 'зависший запрос заблокировал следующий тап дольше таймаута').toHaveBeenCalledTimes(2);
      expect(onPickPersona).toHaveBeenNthCalledWith(2, VERA, expect.any(AbortSignal));
    } finally {
      vi.useRealTimers();
    }
  });

  it('таймаут звена ОТМЕНЯЕТ запрос: сигнал abort, отметка не едет даже после «ответа» сервера', async () => {
    // Проба из вердикта R-В5х (Major 1): onPickPersona резолвится через 10 с при таймауте
    // звена 5 с — без отмены запроса отметка поехала бы сама (поздний onSessionUpdated →
    // session.personaId). Харнесс повторяет прод: тап → onPickPersona(p, signal) → «сервер»
    // → onSessionUpdated → проп selectedPersonaId
    vi.useFakeTimers();
    try {
      const CHAT = { id: 's1', personaId: 'a' } as Session;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const onPickPersona = vi.fn((_p: Persona, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
        // «Сервер» отвечает через 10 с — дольше таймаута звена; отмена сигнала его прерывает
        const t = setTimeout(() => resolve(), 10_000);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
      }));
      function Harness() {
        const [session, setSession] = useState(CHAT);
        // Как ChatPanel.handleCompanionChange: запрос к «серверу», затем onSessionUpdated
        const pick = async (p: Persona, signal: AbortSignal) => {
          await onPickPersona(p, signal);
          setSession(prev => ({ ...prev, personaId: p.id }));
        };
        return (
          <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId={session.personaId} onPickPersona={pick} />
        );
      }
      const { container } = mount(<Harness />);
      await flush();

      click(faceBy(container, 'b')!);
      await flush();
      expect(onPickPersona).toHaveBeenCalledTimes(1);

      // Таймаут звена: очередь освобождена и запрос ОТМЕНЁН
      await act(async () => { vi.advanceTimersByTime(CHAIN_TIMEOUT_MS + 100); });
      await flush();
      const signal = onPickPersona.mock.calls[0][1];
      expect(signal.aborted, 'таймаут не отменил запрос (сигнал не abort)').toBe(true);

      // Таймаут виден в dev-консоли (R-В5х, п.2): «таймаут» отличается от
      // «сервер отказал» — диагностика в консоли различима
      expect(warn.mock.calls.map(c => c.join(' ')).join('\n'),
        'таймаут не залогирован (диагностика неразличима)').toContain('таймаут');

      // Полное время «сервера» (10 с) прошло: без отмены отметка поехала бы на Бориса
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(markedId(container), 'отметка поехала после таймаута: запрос не был отменён').toBe('a');
    } finally {
      vi.useRealTimers();
    }
  });

  it('тап, поставленный в очередь до старта хода, после старта не уходит', async () => {
    const deferred: { resolve: (v?: unknown) => void }[] = [];
    const onPickPersona = vi.fn(() => new Promise<void>(resolve => { deferred.push({ resolve }); }));
    const el = (turnStarted: boolean) => (
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId="a" onPickPersona={onPickPersona} turnStarted={turnStarted} />
    );
    const { root, container } = mount(el(false));
    await flush();

    // Борис в полёте; Вера встаёт в очередь хвостом
    click(faceBy(container, 'b')!);
    await flush();
    click(faceBy(container, 'c')!);
    await flush();
    expect(onPickPersona).toHaveBeenCalledTimes(1);

    // Ход стартует, пока Вера в очереди
    act(() => { root.render(el(true)); });

    // Ответ на Бориса приходит — очередь освобождается, но выбор Веры уже устарел.
    // Мутация «проверка хода только в момент клика» (убрать turnRef-гейт внутри звена)
    // красит этот кейс
    await act(async () => { deferred[0].resolve(); });
    await flush();
    expect(onPickPersona, 'тап из очереди ушёл после старта хода').toHaveBeenCalledTimes(1);
  });

  it('тап без ответа сервера: лицо в ожидании (спиннер), отметка не едет до подтверждения', async () => {
    const deferred: { resolve: (v?: unknown) => void }[] = [];
    const onPickPersona = vi.fn(() => new Promise<void>(resolve => { deferred.push({ resolve }); }));
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId="a" onPickPersona={onPickPersona} />,
    );
    await flush();

    click(faceBy(container, 'b')!);
    await flush();

    // Индикация ожидания на тапнутом лице; отметка — всё ещё на Асе (проп не менялся).
    // Мутация «спиннер убран» красит этот кейс
    expect(faceBy(container, 'b')!.querySelector('[data-testid="who-face-pending"]'),
      'на тапнутом лице нет индикации ожидания').toBeTruthy();
    expect(markedId(container), 'отметка уехала без подтверждения сервера').toBe('a');

    // Ответ пришёл — индикация погасла
    await act(async () => { deferred[0].resolve(); });
    await flush();
    expect(faceBy(container, 'b')!.querySelector('[data-testid="who-face-pending"]'),
      'индикация ожидания не погасла после ответа').toBeNull();
  });

  it('два быстрых тапа — у чата personaId последнего тапа (onSessionUpdated → session.personaId → selectedPersonaId)', async () => {
    // Харнесс повторяет производственную связку: тап → onPickPersona → «сервер»
    // (deferred-промис) → onSessionUpdated → состояние чата → проп selectedPersonaId.
    // В отличие от кейса сериализации выше, проп меняется НЕ ручным ре-рендером,
    // а состоянием — как в проде (ChatPanel: selectedPersonaId={session.personaId})
    const CHAT = { id: 's1', personaId: 'a' } as Session;
    const deferred: { resolve: (v?: unknown) => void }[] = [];
    const onPickPersona = vi.fn(async () => {
      await new Promise<void>(resolve => { deferred.push({ resolve }); });
    });
    function Harness() {
      const [session, setSession] = useState(CHAT);
      // Как ChatPanel.handleCompanionChange: запрос к «серверу», затем onSessionUpdated
      const pick = async (p: Persona) => {
        await onPickPersona(p);
        setSession(prev => ({ ...prev, personaId: p.id }));
      };
      return (
        <WhoToTalkRow personas={[ASYA, BORIS, VERA]} selectedPersonaId={session.personaId} onPickPersona={pick} />
      );
    }
    const { container } = mount(<Harness />);
    await flush();

    click(faceBy(container, 'b')!);
    click(faceBy(container, 'c')!);
    await flush();
    // Сериализация: второй запрос уходит только после завершения первого
    expect(onPickPersona, 'запросы ушли параллельно').toHaveBeenCalledTimes(1);

    // Сервер принял Бориса — чат обновлён состоянием (не ручным ре-рендером)
    await act(async () => { deferred[0].resolve(); });
    await flush();
    expect(onPickPersona).toHaveBeenCalledTimes(2);
    expect(markedId(container), 'после первого ответа отметка не на Борисе').toBe('b');

    // Сервер принял Веру — итоговое состояние чата: personaId последнего тапа
    await act(async () => { deferred[1].resolve(); });
    await flush();
    expect(markedId(container), 'у чата personaId не последнего тапа').toBe('c');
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

  it('пантеонные персоны (templateKey) в ряд не входят', async () => {
    // Пантеон OmO (каталог, templateKey) — как у селектора композера
    // (CompanionSelector.tsx:169): собеседником его не выбирают. Ом — самый свежий
    // по updatedAt: без фильтра он встал бы в ряд первым после руководителя.
    // Мутация «без фильтра templateKey» красит этот кейс
    const om = { ...mkPersona('om', 'Ом', 'Пантеон', '2026-12-05T00:00:00Z'), templateKey: 'om-key' };
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, om]} selectedPersonaId="a" onPickPersona={() => {}} />,
    );
    await flush();
    // Порядок — по updatedAt (Борис 12-02 свежее Аси 12-01); Ома в ряд нет
    expect(faces(container).map(f => f.getAttribute('data-persona-id')),
      'пантеонная персона попала в ряд').toEqual(['b', 'a']);
    expect(faceBy(container, 'om'), 'пантеонная персона в ряду').toBeFalsy();
  });

  it('пантеонный руководитель: первый слот свободен, отсутствие видно в dev-консоли', async () => {
    // R-В5х, п.1: project.defaultPersonaId — материализованный Ом (templateKey).
    // Собеседником его не выбирают, поэтому первый слот свободен — но молчание
    // недопустимо: почему «первого лица» нет, логируется в dev-консоли.
    // Мутация «лидер ищется в pickable (без templateKey)» — молча без лога — красит этот кейс
    const om = { ...mkPersona('om', 'Ом', 'Пантеон', '2026-12-05T00:00:00Z'), templateKey: 'om-key' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS, om]} leaderId="om" selectedPersonaId="a" onPickPersona={() => {}} />,
    );
    await flush();
    // Первый слот свободен: ряд — по updatedAt (Борис 12-02 свежее Аси 12-01), Ома нет
    expect(faces(container).map(f => f.getAttribute('data-persona-id')),
      'пантеонный лидер занял слот или сдвинул порядок').toEqual(['b', 'a']);
    expect(warn.mock.calls.map(c => c.join(' ')).join('\n'),
      'отсутствие лидера молчит').toContain('пантеонная персона');
  });

  it('лидер не найден среди персон: первый слот свободен, причина залогирована', async () => {
    // Устаревший defaultPersonaId (персона удалена) — тоже не молчание
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = mount(
      <WhoToTalkRow personas={[ASYA, BORIS]} leaderId="gone" selectedPersonaId="a" onPickPersona={() => {}} />,
    );
    await flush();
    expect(faces(container).map(f => f.getAttribute('data-persona-id'))).toEqual(['b', 'a']);
    expect(warn.mock.calls.map(c => c.join(' ')).join('\n'),
      'отсутствие лидера молчит').toContain('не найден');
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

// R-МОБ-1 (Андрей, 11.12): на телефоне «+» в ряду лиц открывал шторку поверх экрана,
// хотя ожидалось прежнее поведение — ряд разворачивается на месте, появляются все лица.
// Мобильный гейт: при раскрытии не монтируется диалог, а лица живут в DOM страницы
// (не в портале поверх). Десктопная шторка при этом не меняется.
describe('R-МОБ-1 · «Ещё» на мобиле раскрывает ряд на месте', () => {
  const many = Array.from(
    { length: 8 },
    (_, i) => mkPersona(`p${i}`, `Персона${i}`, 'Роль', `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z`),
  );
  const dialogs = () => allByAttr(body(), 'role', 'dialog');

  it('тап «Ещё» — все лица в потоке экрана, шторки (диалога) нет', async () => {
    const { container } = mount(
      <WhoToTalkRow personas={many} selectedPersonaId="p0" onPickPersona={() => {}} isMobile />,
    );
    await flush();
    // Свёрнутый ряд — не больше пяти лиц + ячейка «Ещё»
    expect(faces(container).length).toBeLessThanOrEqual(5);

    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();

    // Мутация «мобилу снова уводит в PersonaPickSheet» (убрать isMobile-ветку) красит кейс:
    // тогда появился бы диалог-портал и лиц в контейнере осталось бы пять
    expect(dialogs(), 'на мобиле открылась модалка поверх экрана').toHaveLength(0);
    expect(rows(body()), 'строки шторки в портале').toHaveLength(0);
    expect(faces(container), 'раскрылись не все лица в потоке').toHaveLength(many.length);
    // Ячейка «Ещё» стала «Свернуть» — раскрытие обратимо
    expect(textNodes(findNodeByAttr(container, 'data-testid', 'who-more')!).join(' ')).toContain('Свернуть');
  });

  it('раскрытое лицо выбирается тапом, выбор закрывает раскрытие', async () => {
    const onPickPersona = vi.fn(async () => {});
    const { container } = mount(
      <WhoToTalkRow personas={many} selectedPersonaId="p0" onPickPersona={onPickPersona} isMobile />,
    );
    await flush();
    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();

    // Последняя по свежести персона (p7) есть в раскрытом ряду и выбирается тапом
    const face = faceBy(container, 'p7');
    expect(face, 'раскрытое лицо отсутствует в ряду').toBeTruthy();
    click(face!);
    await flush();
    expect(onPickPersona).toHaveBeenCalledWith(expect.objectContaining({ id: 'p7' }), expect.any(AbortSignal));

    // c2: выбор закрыл раскрытие — в ряду снова пять лиц, диалога по-прежнему нет.
    // Мутация «не закрывать раскрытие после выбора» (убрать setExpanded(false) в pick) красит кейс
    expect(faces(container).length, 'раскрытие не закрылось после выбора').toBeLessThanOrEqual(5);
    expect(dialogs()).toHaveLength(0);

    // Переключатель жив: повторное «Ещё» снова разворачивает весь список
    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    expect(faces(container)).toHaveLength(many.length);
  });

  it('мобила: в раскрытом ряду остался вход в групповой чат (шторка как раньше)', async () => {
    const { container } = mount(
      <WhoToTalkRow personas={many} selectedPersonaId="p0" onPickPersona={() => {}} onCreateGroup={() => {}} isMobile />,
    );
    await flush();
    // До раскрытия отдельного входа нет: шторка была за «Ещё», теперь «Ещё» разворачивает ряд
    expect(findNodeByAttr(container, 'data-testid', 'who-group'), 'вход в группу до раскрытия').toBeFalsy();

    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    const groupBtn = findNodeByAttr(container, 'data-testid', 'who-group');
    expect(groupBtn, 'в раскрытом ряду нет входа в групповой чат').toBeTruthy();

    // Вход ведёт в прежнюю шторку мультивыбора — логика группового чата не менялась
    click(groupBtn!);
    await flush();
    expect(dialogs().length, 'шторка группового чата не открылась').toBeGreaterThan(0);
    expect(findNodeByAttr(body(), 'data-testid', 'group-entry'), 'в шторке нет входа в мультивыбор').toBeTruthy();
  });

  it('десктоп: «Ещё» по-прежнему открывает шторку (вид не изменился)', async () => {
    const { container } = mount(
      <WhoToTalkRow personas={many} selectedPersonaId="p0" onPickPersona={() => {}} />,
    );
    await flush();
    click(findNodeByAttr(container, 'data-testid', 'who-more')!);
    await flush();
    expect(dialogs().length, 'десктопная шторка не открылась').toBeGreaterThan(0);
    expect(rows(body()), 'строки шторки не отрисованы').toHaveLength(many.length);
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

// ——— Звенья производственной связки в ChatPanel (тот же класс guard'а по исходнику,
// что ChatPanel.companionGate.test.ts): без этих строк харнесс «два быстрых тапа —
// у чата personaId последнего тапа» проверял бы зеркало, а не прод — ChatPanel не
// монтируется в тестах (SignalR/сторы)
describe('В5 · Связка чата в ChatPanel (guard по исходнику)', () => {
  const CHAT_PANEL_SRC = readFileSync(fileURLToPath(new URL('../../ChatPanel.tsx', import.meta.url)), 'utf8');

  it('ряд получает состояние чата: selectedPersonaId={session.personaId}, onPickPersona={handlePersonaChange}', () => {
    expect(CHAT_PANEL_SRC, 'ChatPanel не передаёт personaId чата в ряд').toContain('selectedPersonaId={session.personaId}');
    expect(CHAT_PANEL_SRC, 'ChatPanel не передаёт обработчик выбора в ряд').toContain('onPickPersona={handlePersonaChange}');
  });

  it('turnStarted липкий внутри сессии: сбросов ровно два, и каждый на своём месте (структурная проверка пары)', () => {
    // Мутация «вернуть turnStarted={pending.length > 0}» (флаг не липкий) красит этот кейс
    expect(CHAT_PANEL_SRC, 'нет липкого флага старта хода (turnStartedRef)').toContain('if (pending.length > 0) turnStartedRef.current = true;');
    expect(CHAT_PANEL_SRC, 'ряд получает не липкий флаг').toContain('turnStarted={turnStartedRef.current}');
    // Сброс 1 — смена сессии (ChatPanel живёт без key: смена чата — тот же инстанс).
    // Сброс обязан быть ВНУТРИ блока if (turnSessionRef !== session.id), а не «рядом»:
    // старое окно в 120 символов ловило session.id из соседнего useRef(session.id)
    // (хвост R-В5х) — сброс в useEffect по session.id проходил бы окно. Мутация
    // «сброс вне блока смены сессии» красит этот кейс
    const sessionReset = CHAT_PANEL_SRC.match(/if \(turnSessionRef\.current !== session\.id\) \{[^}]*\}/);
    expect(sessionReset, 'нет пары «смена сессии → сброс флага» (if turnSessionRef !== session.id)').toBeTruthy();
    expect(sessionReset![0], 'в блоке смены сессии нет обновления turnSessionRef').toContain('turnSessionRef.current = session.id;');
    expect(sessionReset![0], 'в блоке смены сессии нет сброса флага').toContain('turnStartedRef.current = false;');
    // Сброс 2 — отмена хода (R-В5х, п.4): отмена возвращает право выбора. Сброс
    // обязан стоять в handleCancelPending после await cancelPending. Мутация
    // «убрать сброс из отмены» красит этот кейс
    const cancelReset = CHAT_PANEL_SRC.match(/const handleCancelPending = useCallback\(async \(messageId: string\) => \{[\s\S]*?\}, \[cancelPending, pending\.length\]\);/);
    expect(cancelReset, 'handleCancelPending не найден (отмена не возвращает право выбора)').toBeTruthy();
    expect(cancelReset![0], 'отмена не зовёт cancelPending').toContain('await cancelPending(messageId);');
    expect(cancelReset![0], 'в handleCancelPending нет сброса флага').toContain('turnStartedRef.current = false;');
    // Всего сбросов ровно два: любой ТРЕТИЙ (по опустошению очереди, в useEffect
    // по session.id) — дефект: запрет после старта хода обязан переживать
    // опустошение очереди в той же сессии. Мутация «добавить третий сброс»
    // (в т.ч. useEffect по session.id — окно 120 символов его не ловило) красит этот кейс
    const resets = CHAT_PANEL_SRC.split('turnStartedRef.current = false;').length - 1;
    expect(resets, 'сбросов флага старта хода должно быть ровно два (смена сессии + отмена)').toBe(2);
  });

  it('handleCompanionChange отклоняет промис после тоста: catch цепочки выбора живой', () => {
    const at = CHAT_PANEL_SRC.indexOf('const handleCompanionChange = useCallback(');
    expect(at, 'handleCompanionChange не найден').toBeGreaterThanOrEqual(0);
    // Окно 1800: функция несёт ветку тоста об отмене (signal?.aborted) — throw e дальше 1400
    // Мутация «убрать throw e» (вернуть глотание) красит этот кейс
    expect(
      CHAT_PANEL_SRC.slice(at, at + 1800),
      'handleCompanionChange не отклоняет промис после тоста',
    ).toContain('throw e;');
    // Мутация «убрать ветку отмены» (таймаут звена глушится молча) красит этот кейс:
    // при отмене пользователь обязан увидеть причину, а не тишину (Major 1 вердикта R-В5х).
    // Сверяем по устойчивому началу фразы, а не целиком: guard держит НАЛИЧИЕ ветки
    // тоста об отмене, а не дословный текст — следующая продуктовая правка формулировки
    // (Софья, 08.12: «Сервер не ответил — проверьте, выбран ли нужный собеседник»)
    // не должна ронять тест (совет Софьи в задаче 858298d9, п.3)
    expect(
      CHAT_PANEL_SRC.slice(at, at + 1800),
      'в handleCompanionChange нет тоста об отмене по таймауту',
    ).toContain('Сервер не ответил');
  });
});