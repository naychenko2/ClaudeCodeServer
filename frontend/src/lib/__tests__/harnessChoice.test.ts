// ХАРН H5F (фича «Сменные харнессы CCS», эпик c4946503): выбор движка при создании чата.
//
// Критерий c1 (ChoicePath): без флага 'alternate-harnesses' нет ни контрола, ни ключа в
// запросе; с флагом новый чат отправляет выбранный ключ НЕЗАВИСИМО от модели; существующий
// чат движок не меняет (PUT обновления поля harnessKey не несут).
// Критерий c3 (ChoiceRace): двойной клик — один запрос на черновик; устаревший (поздний)
// ответ другой области чужой чат не открывает; сбой выбор не теряет. Мутация под red-гейт:
// убрать в singleFlightCreate присвоение _currentScope («сверку черновика») → краснеют
// predicate-утверждения кейса ChoiceRace ниже.
// Раскладка пикера (c2: 360/1280, тач-цели ≥40, переполнение) — структурными утверждениями
// по markup; живой прогон ui_probe на стенде — работа Веры (H5T).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Me, Session } from '../../types';

// Транспорт не нужен: defaultPersona/featureFlags импортируют api и signalr — мокаем по
// образцу defaultPersona.test.ts (node-окружение vitest, без jsdom)
vi.mock('../signalr', () => ({ onMessage: vi.fn(() => () => {}) }));
vi.mock('../api', () => ({ api: { auth: { me: vi.fn() } } }));

import {
  HARNESS_OPENCODE, HARNESS_QWEN, HARNESS_REFERENCE,
  __test, harnessLabel, harnessPickVisible, harnessScopeKey,
  isHarnessScopeCurrent, isKnownHarness, loadHarnessDraft,
  pickHarnessRequestKey, saveHarnessDraft, singleFlightCreate,
} from '../harnessChoice';
import { FLAGS, setAllFlags } from '../featureFlags';
import { setMeFromServer } from '../defaultPersona';
import { HarnessPicker } from '../../components/chat/HarnessPicker';

const fakeMe = (userId: string): Me => ({
  userId, username: 'test', role: 'user', defaultPersonaId: 'persona-1',
});

const fakeSession = (id = 'chat-1'): Session => ({ id } as Session);

// Флаг пилотов в стор: вкл/выкл
const flagOn = () => setAllFlags({ [FLAGS.alternateHarnesses]: true });
const flagOff = () => setAllFlags({});

beforeEach(() => {
  __test.resetRace();
  __test.resetDrafts();
  setMeFromServer(fakeMe('u1'));
});

// === ChoicePath: доступность выбора и ключ запроса (c1) ============================

describe('ChoicePath: доступность выбора движка (c1)', () => {
  it('флаг выключен — ключа нет: pickHarnessRequestKey null для любой области', () => {
    flagOff();
    expect(harnessPickVisible()).toBe(false);
    expect(pickHarnessRequestKey(null)).toBeNull();
    expect(pickHarnessRequestKey('proj-1')).toBeNull();
    // даже с записанным ранее черновиком — без флага он не уходит на сервер
    saveHarnessDraft('u1', null, HARNESS_QWEN);
    expect(pickHarnessRequestKey(null)).toBeNull();
  });

  it('флаг включён — уходит выбранный черновик, независимо от модели; умолчанию — эталон', () => {
    flagOn();
    expect(harnessPickVisible()).toBe(true);
    // явного выбора не было — эталонный ключ: «выбрано» по умолчанию = claude-code
    expect(pickHarnessRequestKey(null)).toBe(HARNESS_REFERENCE);
    expect(pickHarnessRequestKey('proj-1')).toBe(HARNESS_REFERENCE);
    saveHarnessDraft('u1', null, HARNESS_QWEN);
    expect(pickHarnessRequestKey(null)).toBe(HARNESS_QWEN);
    saveHarnessDraft('u1', null, HARNESS_OPENCODE);
    expect(pickHarnessRequestKey(null)).toBe(HARNESS_OPENCODE);
  });

  it('черновик живёт по области владелец/проект: выбор не течёт между областями', () => {
    flagOn();
    saveHarnessDraft('u1', 'proj-a', HARNESS_QWEN);
    expect(loadHarnessDraft('u1', 'proj-a')).toBe(HARNESS_QWEN);
    expect(loadHarnessDraft('u1', 'proj-b')).toBe(HARNESS_REFERENCE);
    expect(loadHarnessDraft('u1', null)).toBe(HARNESS_REFERENCE);
    expect(loadHarnessDraft('u2', 'proj-a')).toBe(HARNESS_REFERENCE);
    // ключ области — тот же состав (владелец/проект), что у хранилища
    expect(harnessScopeKey('proj-a')).toBe('u1:proj-a');
    expect(harnessScopeKey(null)).toBe('u1:-');
  });

  it('незнакомый ключ в черновик не пишется (сервер бы отклонил — лучше не сохранять)', () => {
    saveHarnessDraft('u1', null, 'qwen-code-v9');
    expect(loadHarnessDraft('u1', null)).toBe(HARNESS_REFERENCE);
    expect(isKnownHarness(HARNESS_QWEN)).toBe(true);
    expect(isKnownHarness(HARNESS_OPENCODE)).toBe(true);
    expect(isKnownHarness('qwen-code-v9')).toBe(false);
    expect(isKnownHarness(null)).toBe(false);
  });

  it('подпись движка: известный ключ — имя, неизвестный — как есть, пустой — пусто', () => {
    expect(harnessLabel(HARNESS_QWEN)).toBe('Qwen Code');
    expect(harnessLabel(HARNESS_OPENCODE)).toBe('OpenCode V2');
    expect(harnessLabel(HARNESS_REFERENCE)).toBe('Claude Code');
    expect(harnessLabel('future-harness')).toBe('future-harness');
    expect(harnessLabel(null)).toBe('');
  });

  it('существующий чат движок не меняет: тело обновления чата поля harnessKey не несёт', async () => {
    // PUT /chats/{id} строится features/chat/api.ts (chats.update) — фиксируем, что ось
    // движка туда не протекает: закрепление только при создании (контракт H2D/H5B)
    const { chatsApi } = await import('../../features/chat/api');
    const offline = await import('../offline');
    const spy = vi.spyOn(offline, 'request').mockResolvedValue({} as Session);
    try {
      await chatsApi.chats.update('chat-1', { name: 'Новое имя' });
      const init = spy.mock.calls[0][1] as RequestInit | undefined;
      const body = JSON.parse(String(init?.body));
      expect(body).not.toHaveProperty('harnessKey');
      expect(body.name).toBe('Новое имя');
    } finally {
      spy.mockRestore();
    }
  });
});

// === ChoiceRace: конкурентность создания (c3) =======================================

describe('ChoiceRace: конкурентность создания чата (c3)', () => {
  it('двойной клик по одному черновику — ОДИН запрос, оба вызова получают один промис', async () => {
    let settle!: (s: Session) => void;
    const work = vi.fn(() => new Promise<Session>(res => { settle = res; }));
    const p1 = singleFlightCreate('u1:-', work);
    const p2 = singleFlightCreate('u1:-', work);
    // повтор в полёте — тот же промис и тот же единственный вызов работы
    expect(p1).toBe(p2);
    // singleFlightCreate отдаёт работу в микрозадачу (регистрация слота раньше её хода):
    // тик, чтобы вызов случился до проверок
    await Promise.resolve();
    expect(work).toHaveBeenCalledTimes(1);
    const chat = fakeSession();
    settle(chat);
    await expect(p1).resolves.toBe(chat);
    // после завершения слот свободен: следующий клик — новый запрос
    const chat2 = fakeSession('chat-2');
    await expect(singleFlightCreate('u1:-', async () => chat2)).resolves.toBe(chat2);
    expect(work).toHaveBeenCalledTimes(1);
  });

  // Мутация под red-гейт (c3): убрать в singleFlightCreate присвоение
  // «_currentScope = scopeKey» («сверку черновика») → краснеют утверждения
  // isHarnessScopeCurrent ниже — чужой чат открылся бы.
  it('два проекта, обратный ответ: устаревший ответ не открывает чужой чат', async () => {
    const scopeA = 'u1:proj-a';
    const scopeB = 'u1:proj-b';
    let settleA!: (s: Session) => void;
    let settleB!: (s: Session) => void;
    const chatA = fakeSession('chat-a');
    const chatB = fakeSession('chat-b');
    // логика вызывающего (как WorkspacePage.handleCreateSession / SessionList.createNew):
    // после ответа — сверка черновика, чужую область не открываем
    const opened: Session[] = [];
    const pA = singleFlightCreate(scopeA, () => new Promise<Session>(res => { settleA = res; }))
      .then(s => { if (isHarnessScopeCurrent(scopeA)) opened.push(s); });
    const pB = singleFlightCreate(scopeB, () => new Promise<Session>(res => { settleB = res; }))
      .then(s => { if (isHarnessScopeCurrent(scopeB)) opened.push(s); });
    // тик микрозадачи: работа обоих запросов отдаётся в очередь промисов — settle-
    // колбэки присваиваются до первого ответа
    await Promise.resolve();
    // обратный порядок ответов: сначала быстрый B, поздний A приходит последним
    settleB(chatB);
    await pB;
    settleA(chatA);
    await pA;
    // открыт только чат текущей области (B); чат A — отброшен как поздний
    expect(opened.map(c => c.id)).toEqual(['chat-b']);
    expect(isHarnessScopeCurrent(scopeB)).toBe(true);
    expect(isHarnessScopeCurrent(scopeA)).toBe(false);
  });

  // D-H5F (блокер 3): возврат в область при живом чужом полёте. Кейс «два проекта»
  // этого НЕ ловит: там повторного клика нет. Здесь A жив, пользователь успевает
  // уйти в B (B стал «текущей»), кликает по A повторно — existing-ветка обязана
  // вернуть A «текущей», иначе ответ A приедет «поздним» и СВОЙ чат не откроется
  // (критерий c3). Мутация под red-гейт: убрать `_currentScope = scopeKey`
  // из existing-ветки singleFlightCreate.
  it('возврат в область при живом чужом flight: повторный клик — ответ открывает свой чат', async () => {
    const scopeA = 'u1:proj-a';
    const scopeB = 'u1:proj-b';
    let settleA!: (s: Session) => void;
    let settleB!: (s: Session) => void;
    const chatA = fakeSession('chat-a');
    const chatB = fakeSession('chat-b');
    // логика вызывающего та же, что в WorkspacePage.handleCreateSession: после
    // ответа — сверка черновика, чужую область не открываем
    const opened: Session[] = [];
    const workA = vi.fn(() => new Promise<Session>(res => { settleA = res; }));
    const rawA = singleFlightCreate(scopeA, workA);
    const pA = rawA.then(s => { if (isHarnessScopeCurrent(scopeA)) opened.push(s); });
    // пока A жив, пользователь уходит в B — B становится «текущей»
    const pB = singleFlightCreate(scopeB, () => new Promise<Session>(res => { settleB = res; }))
      .then(s => { if (isHarnessScopeCurrent(scopeB)) opened.push(s); });
    await Promise.resolve();
    // B отвечает первым
    settleB(chatB);
    await pB;
    expect(opened.map(c => c.id)).toEqual(['chat-b']);
    // A всё ещё в полёте: повторный клик отдаёт ТОТ ЖЕ промис и возвращает
    // область «текущей» — новая работа не создаётся
    const repeat = singleFlightCreate(scopeA, async () => fakeSession('never-created'));
    expect(repeat).toBe(rawA);
    expect(workA).toHaveBeenCalledTimes(1);
    expect(isHarnessScopeCurrent(scopeA)).toBe(true);
    expect(isHarnessScopeCurrent(scopeB)).toBe(false);
    // ответ A приходит — теперь он не «поздний»: свой чат открыт
    settleA(chatA);
    await pA;
    expect(opened.map(c => c.id)).toEqual(['chat-b', 'chat-a']);
  });

  it('сбой не теряет выбор: отказ виден вызывающему, черновик цел, повтор возможен', async () => {
    flagOn();
    saveHarnessDraft('u1', null, HARNESS_QWEN);
    const refusal = Object.assign(new Error('Движок не допущен'), { status: 400 });
    // отказ (в т.ч. «пилот не принят сервером») — промис падает: текст уходит тостом
    await expect(singleFlightCreate('u1:-', () => Promise.reject(refusal))).rejects.toBe(refusal);
    // выбор не потерян и НЕ заменён эталонным молча
    expect(loadHarnessDraft('u1', null)).toBe(HARNESS_QWEN);
    expect(pickHarnessRequestKey(null)).toBe(HARNESS_QWEN);
    // слот освобождён — повторный клик после сбоя работает
    const chat = fakeSession('chat-after-failure');
    await expect(singleFlightCreate('u1:-', async () => chat)).resolves.toBe(chat);
  });
});

// === HarnessPicker: контрол (c1) и форма (c2, структурные утверждения) ==============

describe('HarnessPicker: контрол выбора движка', () => {
  it('флаг выключен — контрола нет (null): ни сегментов, ни подписи', () => {
    flagOff();
    expect(renderToStaticMarkup(createElement(HarnessPicker, null))).toBe('');
  });

  it('флаг включён — три движка, тач-цели ≥40, контейнер без фиксированной ширины', () => {
    flagOn();
    const html = renderToStaticMarkup(createElement(HarnessPicker, { projectId: 'proj-1' }));
    expect(html).toContain('data-testid="harness-picker"');
    expect(html).toContain('Движок');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Qwen Code');
    expect(html).toContain('OpenCode V2');
    // тач-цели ≥40 (c2): сегменты не ниже 40 (desktop-ветка — prop touch,
    // мобильная — TB.iconHitMobile; в node useIsMobile → desktop-ветка)
    expect((html.match(/min-height:40px/g) ?? []).length).toBeGreaterThanOrEqual(3);
    // ноль горизонтального переполнения (c2, структурно): контейнер режется max-width:100%,
    // ряд сегментов переносится (flex-wrap:wrap), фиксированных px-ширин ≥360 нет
    expect(html).toContain('max-width:100%');
    expect(html).toContain('flex-wrap:wrap');
    expect(html).not.toMatch(/[^-]width:\s*(3[6-9]\d|[4-9]\d\d|\d{4,})px/);
  });
});