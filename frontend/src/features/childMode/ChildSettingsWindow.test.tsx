// Ф2b: каркас окна «Настройки детского режима» и раздел «Обзор».
// Проверяется: четыре раздела с подписями макета и переход по ним; слот раздела replaces
// заглушку и получает живой черновик через общий контекст окна; обзор читает профиль
// (число предметов, настроенное время, согласие и его автор, опекунов и ожидающие флага);
// опекун без флага — его ИМЯ (не id) и текст про shared-projects; пустой профиль — пустое
// состояние «с чего начать»; отказ PUT — серверный текст в открытом окне, черновик цел;
// отказ GET — «Повторить» и второй запрос; устаревший ответ (смена ребёнка, закрытое окно)
// в состояние не входит; правка поля во время перечитывания не затирается ответом GET.
// Окружение — node + linkedom, как в соседних .test.tsx волны; createPortal — pass-through
// (паттерн Modal.test.ts и UserManagementModal.test.tsx: содержимое окна становится inline);
// childApi — mock по индексу вызова: без записи в answers запрос висит in-flight — на нём и
// проверяются гонка и закрытие окна. Черновик правится тестовым слотом (d) => … — тем же
// путём, каким его правят разделы Ф2c–Ф2e.
// Мутации этого прогона (вывод — в отчёте задачи):
// (1) снять проверку поколения в getChildProfile (if (genRef.current !== gen) return) →
//     «ответ прежнего ребёнка…» краснеет;
// (2) закрыть окно при отказе PUT (onClose() вместо текста в тело) → «Не сохранено…» краснеет;
// (3) не брать имена из userNames (показывать id) → «Опекун без общих проектов…» краснеет;
// (4) снимать плашку по ответу PUT (setReadiness(r.readiness ?? null) вместо перечитывания) →
//     «после „Сохранить“ без маршрута плашка остаётся» краснеет (Г28-д1);
// (5) вернуть сброс состояния перед перечитыванием (setLoaded(false) в эффекте reloadNonce) →
//     «после „Сохранить» окно не показывает „Загружаю“» краснеет (хвост Г28-5);
// (6) при отказе перечитывания сбрасывать readiness (или возвращать setLoadFailed) →
//     «отказ перечитывания после „Сохранить“ оставляет плашку причины» краснеет (хвост Г28-6);
// (7) в ответе GET ставить setProfile(r.profile) и setDirty(false) безусловно →
//     «правка поля во время перечитывания не затирается» краснеет (доработка по финалу Г28).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { ChildSettingsProfile, ChildSettingsReadiness, ChildSettingsResponse } from './types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
// Мобильная ветка: Modal и Overview читают window.matchMedia при mount.
let mobile = false;
Object.assign(win, {
  matchMedia: () => ({
    matches: mobile, addEventListener: () => {}, removeEventListener: () => {},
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

// Окно — портал в document.body: в тесте его содержимое становится inline.
vi.mock('react-dom', async (orig) => ({ ...(await orig<typeof import('react-dom')>()), createPortal: (n: unknown) => n }));

// Ответ по индексу вызова каждой ручки: Error — отказ с status/body, как его выносит request()
// из lib/offline; объект — немедленный ответ; нет записи — promise держится in-flight.
type Pending = { resolve: (v: ChildSettingsResponse) => void; reject: (e: unknown) => void };
let getCalls: string[] = [];
let putCalls: { userId: string; body: unknown }[] = [];
let getAnswers: (Error | ChildSettingsResponse)[] = [];
let putAnswers: (Error | ChildSettingsResponse)[] = [];
let getPending = new Map<number, Pending>();
let putPending = new Map<number, Pending>();
let idx = { get: 0, put: 0 };

function deferred(map: Map<number, Pending>, answers: (Error | ChildSettingsResponse)[], i: number): Promise<ChildSettingsResponse> {
  const a = answers[i];
  if (a instanceof Error) return Promise.reject(a);
  if (a !== undefined) return Promise.resolve(a);
  return new Promise<ChildSettingsResponse>((res, rej) => { map.set(i, { resolve: res, reject: rej }); });
}

vi.mock('./api', () => ({
  childApi: {
    getChildProfile: (userId: string) => {
      const i = idx.get++;
      getCalls.push(userId);
      return deferred(getPending, getAnswers, i);
    },
    putChildProfile: (userId: string, body: unknown) => {
      const i = idx.put++;
      putCalls.push({ userId, body });
      return deferred(putPending, putAnswers, i);
    },
  },
}));

const { ChildSettingsWindow } = await import('./ChildSettingsWindow');
type Draft = import('./ChildSettingsWindow').ChildSettingsDraftState;

// Ответ ручки: profile + tutorPersonaId (как прежде) и readiness — только у GET (Г26);
// третий аргумент не передан — поля в ответе нет, это «не проверено».
const resp = (profile: ChildSettingsProfile | null, readiness?: ChildSettingsReadiness | null): ChildSettingsResponse =>
  readiness === undefined
    ? { profile, tutorPersonaId: 'p-tutor' }
    : { profile, tutorPersonaId: 'p-tutor', readiness };

// Готовность профиля (Г26): по умолчанию «всё настроено, ничего не мешает».
const readiness = (over: Partial<ChildSettingsReadiness> = {}): ChildSettingsReadiness => ({
  routeOk: true,
  routeRefusal: null,
  windowsEmpty: false,
  onboardingBlockedBy: null,
  ...over,
});

const profile = (over: Partial<ChildSettingsProfile> = {}): ChildSettingsProfile => ({
  enabled: true,
  guardianUserIds: ['u-mom'],
  providerKey: 'anthropic',
  model: 'sonnet',
  spaces: { lessons: { windows: [{ from: '15:00', to: '19:00', weekdays: [1, 2, 3, 4, 5] }], dailyMinutes: 45 } },
  subjects: [
    { id: 'math', label: 'Математика', glyph: '2+2', color: 'info' },
    { id: 'russian', label: 'Русский язык', glyph: 'Аа', color: 'rose' },
    { id: 'english', label: 'Английский', glyph: 'Ab', color: 'warning', enabled: false },
  ],
  acknowledgeRouteRisk: true,
  routeRiskAcknowledgedAt: '2026-11-18T10:00:00',
  routeRiskAcknowledgedBy: 'Папа',
  guardians: [{ userId: 'u-mom', sharedProjectsFlag: true }],
  sharedProjectsInstanceEnabled: true,
  ...over,
});

// Профиль «другого ребёнка» — с другими числами и без опекунов: обзор называет предметы
// числом, а не именами, поэтому различаем ответ по плиткам (лимит, счёт) и по имени опекуна.
const otherProfile = profile({
  subjects: [{ id: 'geo', label: 'География', glyph: 'Г', color: 'accent' }],
  spaces: { lessons: { windows: [], dailyMinutes: 30 } },
  guardianUserIds: [], guardians: [],
});

const httpErr = (status: number, code: string, message: string) =>
  Object.assign(new Error('отказ'), { status, body: { code, message } });

// Слот-заполнитель раздела «Предметы»: получает живой черновик окна (тот же контракт, что у
// разделов Ф2c–Ф2e) и правит его; «сменилось» видно полным циклом (патч → черновик → рендер
// с ним).
function TestEditor({ draft }: { draft: Draft }) {
  return (
    <button type="button" data-testid="test-patch" onClick={() => draft.patch({ model: 'haiku' })}>
      model: {draft.profile.model} {draft.dirty ? 'изменён' : 'без правок'}
    </button>
  );
}
const editorSlot = (d: Draft) => createElement(TestEditor, { draft: d });

// Слот с двумя разными правками одного поля и живым значением черновика: так видно, какая
// правка в итоге осталась — отправленная в PUT или свежая, сделанная во время перечитывания.
function TwoStepEditor({ draft }: { draft: Draft }) {
  return (
    <div>
      <button type="button" data-testid="draft-haiku" onClick={() => draft.patch({ model: 'haiku' })}>haiku</button>
      <button type="button" data-testid="draft-opus" onClick={() => draft.patch({ model: 'opus' })}>opus</button>
      <span data-testid="draft-model">{draft.profile.model}</span>
    </div>
  );
}
const twoStepSlot = (d: Draft) => createElement(TwoStepEditor, { draft: d });

async function settle(fn = () => {}) {
  await act(async () => {
    fn();
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

let closeCalls = 0;

async function mount(userId = 'u-kid', props: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const el = (over: Record<string, unknown>) =>
    createElement(ChildSettingsWindow, {
      userId, userLabel: 'Маша', userNames: { 'u-mom': 'Ольга', 'u-dad': 'Папа' },
      onClose: () => { closeCalls++; }, ...over,
    });
  await act(async () => { root.render(el(props)); });
  return {
    host: host as HTMLElement,
    // Тот же смонтированный экземпляр с другим ребёнком: на нём проверяются сброс состояния
    // и отбрасывание ответа прежнего id, а не перемонтирование.
    async setUserId(next: string) { await act(async () => { root.render(el({ ...props, userId: next })); }); },
    async unmount() { await act(async () => { root.unmount(); }); },
  };
}

const win_ = (host: HTMLElement) => host.querySelector('[data-testid="child-settings-window"]') as HTMLElement;
const tabs = (host: HTMLElement) => Array.from(host.querySelectorAll('[role="tab"]')) as HTMLElement[];
const selectedTab = (host: HTMLElement) => tabs(host).find((t) => t.getAttribute('aria-selected') === 'true')?.textContent ?? '';
const byTestId = (host: HTMLElement, testid: string) => host.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null;
const btn = (host: HTMLElement, testid: string) => host.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement;

async function click(el: HTMLElement) {
  await act(async () => { el.dispatchEvent(new win.Event('click', { bubbles: true })); });
}

beforeEach(() => {
  mobile = false;
  getCalls = []; putCalls = [];
  getAnswers = []; putAnswers = [];
  getPending = new Map(); putPending = new Map();
  idx = { get: 0, put: 0 };
  closeCalls = 0;
  doc.getElementById('root')!.innerHTML = '';
});

describe('ChildSettingsWindow: каркас и навигация', () => {
  it('четыре раздела с подписями макета; открыт «Обзор»; шапка называет ребёнка', async () => {
    getAnswers[0] = resp(profile());
    const { host } = await mount();
    expect(getCalls).toEqual(['u-kid']);
    expect(tabs(host).map((t) => t.textContent)).toEqual(['Обзор', 'Предметы', 'Время и лимиты', 'Безопасность и согласие']);
    expect(selectedTab(host)).toBe('Обзор');
    expect(byTestId(host, 'child-settings-overview')).not.toBeNull();
    expect(host.textContent).toContain('Маша');
    expect(host.textContent).toContain('детский режим включён');
  });

  it('переход по разделам: активный подчёркнут, прежний раздел не остаётся; пустой слот — заглушка', async () => {
    getAnswers[0] = resp(profile());
    const { host } = await mount();
    await click(tabs(host)[2]);
    expect(selectedTab(host)).toBe('Время и лимиты');
    expect(byTestId(host, 'child-settings-slot-time')?.textContent).toContain('наполнит следующий шаг');
    expect(byTestId(host, 'child-settings-overview')).toBeNull();
    await click(tabs(host)[1]);
    expect(selectedTab(host)).toBe('Предметы');
    expect(byTestId(host, 'child-settings-slot-subjects')).not.toBeNull();
  });

  it('слот раздела получает живой черновик окна: патч → черновик → отметка «несохранённое»', async () => {
    getAnswers[0] = resp(profile());
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    await click(tabs(host)[1]); // слот живёт под своим разделом
    expect(byTestId(host, 'child-settings-slot-subjects')).toBeNull(); // заполнен — заглушки нет
    expect(byTestId(host, 'test-patch')!.textContent).toContain('model: sonnet');
    expect(byTestId(host, 'test-patch')!.textContent).toContain('без правок');
    await click(btn(host, 'test-patch'));
    expect(byTestId(host, 'test-patch')!.textContent).toContain('model: haiku');
    expect(byTestId(host, 'child-settings-dirty')?.textContent).toContain('Есть несохранённые изменения');
  });
});

describe('ChildSettingsOverview: что читается из профиля', () => {
  it('предметы, настроенное время и согласие с автором — в плитках обзора', async () => {
    getAnswers[0] = resp(profile());
    const { host } = await mount();
    expect(byTestId(host, 'tile-subjects')?.textContent).toContain('2 из 3');
    expect(byTestId(host, 'tile-subjects')?.textContent).toContain('1 выключен');
    // Время профиля: дневной лимит и окна. Фактический расход минут ребёнка — его per-owner
    // снимок /api/child/status, админской ручки у него нет (расхождение с макетом — в отчёте).
    expect(byTestId(host, 'tile-time')?.textContent).toContain('45 мин в день');
    expect(byTestId(host, 'tile-time')?.textContent).toContain('15:00–19:00');
    expect(byTestId(host, 'tile-consent')?.textContent).toContain('дано');
    expect(byTestId(host, 'tile-consent')?.textContent).toContain('18.11.2026 · Папа');
    expect(byTestId(host, 'overview-consent-missing')).toBeNull(); // согласие дано — плашки нет
    expect(byTestId(host, 'tile-guardians')?.textContent).toContain('1');
  });

  it('согласия нет — плашка с переходом в «Безопасность и согласие», плитка говорит то же', async () => {
    getAnswers[0] = resp(profile({ acknowledgeRouteRisk: false, routeRiskAcknowledgedAt: null, routeRiskAcknowledgedBy: null }));
    const { host } = await mount();
    expect(byTestId(host, 'tile-consent')?.textContent).toContain('не дано');
    expect(byTestId(host, 'overview-consent-missing')?.textContent).toContain('Согласие на риск маршрута не дано');
    await click(btn(host, 'overview-go-safety'));
    expect(selectedTab(host)).toBe('Безопасность и согласие');
  });

  it('опекун без флага — его имя и текст про shared-projects; строка опекуна — с тем же флагом', async () => {
    getAnswers[0] = resp(profile({
      guardianUserIds: ['u-mom', 'u-dad'],
      guardians: [{ userId: 'u-mom', sharedProjectsFlag: false }, { userId: 'u-dad', sharedProjectsFlag: true }],
    }));
    const { host } = await mount();
    const notice = byTestId(host, 'overview-guardians-flag')!;
    expect(notice.textContent).toContain('Ольга'); // имя из userNames, не id
    expect(notice.textContent).toContain('shared-projects');
    expect(notice.textContent).not.toContain('u-mom');
    expect(byTestId(host, 'tile-guardians')?.textContent).toContain('1 без флага');
    expect(byTestId(host, 'overview-guardian-u-mom')?.textContent).toContain('нужен флаг shared-projects');
    expect(byTestId(host, 'overview-guardian-u-dad')?.textContent).toContain('shared-projects включён');
    await click(btn(host, 'overview-go-guardians'));
    expect(selectedTab(host)).toBe('Безопасность и согласие');
  });

  it('рубильник инстанса выключен — об этом сказано прямо, хотя флаги опекунов включены', async () => {
    getAnswers[0] = resp(profile({ sharedProjectsInstanceEnabled: false }));
    const { host } = await mount();
    expect(byTestId(host, 'overview-guardians-flag')).toBeNull(); // флаги включены — плашки про флаг нет
    expect(host.textContent).toContain('Механизм общих проектов на сервере выключен');
  });

  it('пустой профиль — «Предметов пока нет» с переходом в «Предметы», нули плиток и плашка согласия', async () => {
    getAnswers[0] = resp(profile({ subjects: [], acknowledgeRouteRisk: false, guardians: [], guardianUserIds: [] }));
    const { host } = await mount();
    expect(host.textContent).toContain('Предметов пока нет');
    expect(byTestId(host, 'tile-subjects')?.textContent).toContain('нет');
    expect(byTestId(host, 'tile-time')?.textContent).toContain('45 мин в день');
    expect(byTestId(host, 'tile-guardians')?.textContent).toContain('0');
    expect(host.textContent).toContain('Опекунов нет');
    await click(btn(host, 'overview-go-subjects'));
    expect(selectedTab(host)).toBe('Предметы');
  });
});

// Г28: Notice причины неготовности на «Обзоре» — по readiness ответа GET (Г26). Веток ровно
// две — routeOk → windowsEmpty: onboardingBlockedBy бэка ПРОИЗВОДНЫЙ от них же
// (EvaluateReadiness), поэтому своей ветки у окна нет. «Не проверено» плашки не даёт и
// «готов» из него не следует.
describe('ChildSettingsWindow: причина неготовности (readiness)', () => {
  it('маршрут недоступен: Notice с причиной и переходом в «Безопасность и согласие»', async () => {
    getAnswers[0] = resp(profile(), readiness({
      routeOk: false, routeRefusal: 'noRoute', onboardingBlockedBy: 'route_unavailable',
    }));
    const { host } = await mount();
    const notice = byTestId(host, 'child-settings-readiness');
    expect(notice, 'плашки причины нет').not.toBeNull();
    expect(notice!.textContent).toContain('Ребёнок не сможет начать занятия');
    expect(notice!.textContent).toContain('Маршрут не разрешается: маршрут не выбран.');
    await click(btn(host, 'child-settings-readiness-go'));
    expect(selectedTab(host)).toBe('Безопасность и согласие');
    // Плашка живёт на «Обзоре»: в разделе, куда увели, её нет.
    expect(byTestId(host, 'child-settings-readiness')).toBeNull();
  });

  it('окон нет: Notice про окна с переходом в «Время и лимиты»', async () => {
    getAnswers[0] = resp(profile(), readiness({ windowsEmpty: true, onboardingBlockedBy: 'out_of_window' }));
    const { host } = await mount();
    const notice = byTestId(host, 'child-settings-readiness');
    expect(notice?.textContent).toContain('Окон нет — ребёнок не пройдёт вход к правилам и не начнёт занятия.');
    await click(btn(host, 'child-settings-readiness-go'));
    expect(selectedTab(host)).toBe('Время и лимиты');
  });

  // Ревью Р-Г28, п.1: заголовок обещает занятия, а тело раньше говорило только про вход к
  // правилам. Теперь тело называет и шаг, и следствие. Мутация: вернуть тело без следствия
  // для занятий — тест краснеет.
  it('заголовок плашки и тело согласованы: вход к правилам назван вместе с занятиями', async () => {
    getAnswers[0] = resp(profile(), readiness({ routeOk: false, routeRefusal: 'noRoute' }));
    const { host } = await mount();
    const notice = byTestId(host, 'child-settings-readiness')!;
    expect(notice.textContent).toContain('Ребёнок не сможет начать занятия');
    expect(notice.textContent).toContain('Ребёнок не пройдёт вход к правилам и не начнёт занятия.');
  });

  // Ревью Р-Г28, п.3: словарь причин переводит wire-имена бэка (ToWireReason). Незнакомое имя
  // и null (так бэк отвечает на новый член ChildRouteRefusal) дают общий текст — сырой токен
  // в интерфейс не попадает. Мутация: показывать токен как есть — тест краснеет.
  it('незнакомая причина маршрута и null: общий текст вместо токена', async () => {
    getAnswers[0] = resp(profile(), readiness({ routeOk: false, routeRefusal: 'somethingNew' }));
    const first = await mount();
    const firstNotice = byTestId(first.host, 'child-settings-readiness')!;
    expect(firstNotice.textContent).toContain('Маршрут не разрешается: маршрут профиля не проходит проверку.');
    expect(firstNotice.textContent).not.toContain('somethingNew');
    await first.unmount();

    getAnswers[1] = resp(profile(), readiness({ routeOk: false, routeRefusal: null }));
    const second = await mount();
    expect(byTestId(second.host, 'child-settings-readiness')?.textContent)
      .toContain('Маршрут не разрешается: маршрут профиля не проходит проверку.');
    await second.unmount();
  });

  it('readiness null и отсутствие поля — «не проверено»: плашки нет', async () => {
    getAnswers[0] = resp(profile(), null);
    const first = await mount();
    expect(byTestId(first.host, 'child-settings-readiness')).toBeNull();
    await first.unmount();
    getAnswers[1] = resp(profile()); // поля readiness в ответе нет вовсе
    const second = await mount();
    expect(byTestId(second.host, 'child-settings-readiness')).toBeNull();
    expect(byTestId(second.host, 'child-settings-overview')).not.toBeNull();
    await second.unmount();
  });

  it('всё настроено — плашки нет, обзор на месте', async () => {
    getAnswers[0] = resp(profile(), readiness());
    const { host } = await mount();
    expect(byTestId(host, 'child-settings-readiness')).toBeNull();
    expect(byTestId(host, 'child-settings-overview')).not.toBeNull();
  });

  // Г28-д1 (ревью Р-Г28): «Сохранить» — это PUT, а PUT готовность не считает, и подтверждения,
  // что причина устранена, у него нет. Плашку снимает только свежее чтение профиля: причина
  // на месте — плашка остаётся с ней же; причина ушла — плашка исчезает.
  it('после «Сохранить» без маршрута плашка остаётся: причина берётся из свежего чтения', async () => {
    const notReady = readiness({ routeOk: false, routeRefusal: 'noRoute', onboardingBlockedBy: 'route_unavailable' });
    getAnswers[0] = resp(profile(), notReady);
    putAnswers[0] = resp(profile()); // ответ PUT без readiness — как у настоящей ручки (Г26)
    getAnswers[1] = resp(profile(), notReady); // перечитывание: маршрута по-прежнему нет
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    expect(byTestId(host, 'child-settings-readiness'), 'плашки нет до сохранения').not.toBeNull();
    await click(tabs(host)[1]);
    await click(btn(host, 'test-patch'));
    await click(btn(host, 'child-settings-save'));
    await settle();
    await click(tabs(host)[0]);
    const notice = byTestId(host, 'child-settings-readiness');
    expect(notice, 'плашка исчезла после «Сохранить», хотя маршрута нет').not.toBeNull();
    expect(notice!.textContent).toContain('Маршрут не разрешается: маршрут не выбран.');
    expect(getCalls).toEqual(['u-kid', 'u-kid']); // после записи профиль перечитан
  });

  it('после «Сохранить» причина устранена — свежее чтение снимает плашку', async () => {
    getAnswers[0] = resp(profile(), readiness({ routeOk: false, routeRefusal: 'noRoute', onboardingBlockedBy: 'route_unavailable' }));
    putAnswers[0] = resp(profile());
    getAnswers[1] = resp(profile(), readiness()); // маршрут настроен при правке
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    expect(byTestId(host, 'child-settings-readiness')).not.toBeNull();
    await click(tabs(host)[1]);
    await click(btn(host, 'test-patch'));
    await click(btn(host, 'child-settings-save'));
    await settle();
    expect(getCalls).toEqual(['u-kid', 'u-kid']);
    await click(tabs(host)[0]);
    expect(byTestId(host, 'child-settings-readiness')).toBeNull();
    expect(byTestId(host, 'child-settings-overview')).not.toBeNull();
  });

  // Хвост Г28-6 (ревью Р-Г28): отказ перечитывания после успешного «Сохранить» не опровергает
  // причину — плашка остаётся с прежним readiness (меняет её только свежий GET с ответом).
  // Окно не подменяется «Настройки не загрузились»: черновик и отметка «без изменений» целы.
  it('отказ перечитывания после «Сохранить» оставляет плашку причины', async () => {
    const notReady = readiness({ routeOk: false, routeRefusal: 'noRoute', onboardingBlockedBy: 'route_unavailable' });
    getAnswers[0] = resp(profile(), notReady);
    putAnswers[0] = resp(profile());
    // get[1] (перечитывание) оставляем in-flight: на нём и проверяется отказ
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    expect(byTestId(host, 'child-settings-readiness'), 'плашки нет до сохранения').not.toBeNull();
    await click(tabs(host)[1]);
    await click(btn(host, 'test-patch'));
    await click(btn(host, 'child-settings-save'));
    await settle(); // PUT отвечает заранее (putAnswers[0]) — ждём его разрешения и старта перечитывания
    expect(getCalls).toEqual(['u-kid', 'u-kid']); // перечитывание началось
    await settle(() => { getPending.get(1)?.reject(httpErr(500, 'server_error', 'стенд: профиль недоступен')); });
    expect(byTestId(host, 'child-settings-load-error'), 'отказ перечитывания подменил окно').toBeNull();
    await click(tabs(host)[0]);
    const notice = byTestId(host, 'child-settings-readiness');
    expect(notice, 'плашка потеряна при отказе перечитывания').not.toBeNull();
    expect(notice!.textContent).toContain('Маршрут не разрешается: маршрут не выбран.');
    expect(byTestId(host, 'child-settings-dirty')?.textContent).toContain('Изменений нет');
  });
});

describe('Запись и отказ', () => {
  it('правок нет — «Сохранить» недоступен; патч → PUT с изменённым телом → черновик чист', async () => {
    getAnswers[0] = resp(profile());
    putAnswers[0] = resp(profile({ model: 'haiku' })); // сервер возвращает то, что сохранил
    // После успешной записи окно перечитывает профиль (Г28): второй GET отдаёт сохранённое.
    getAnswers[1] = resp(profile({ model: 'haiku' }));
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    await click(tabs(host)[1]);
    expect(btn(host, 'child-settings-save').disabled).toBe(true);
    await click(btn(host, 'test-patch'));
    expect(btn(host, 'child-settings-save').disabled).toBe(false);
    await click(btn(host, 'child-settings-save'));
    await settle();
    expect(putCalls[0].userId).toBe('u-kid');
    expect((putCalls[0].body as ChildSettingsProfile).model).toBe('haiku');
    expect(byTestId(host, 'child-settings-save-error')).toBeNull();
    expect(byTestId(host, 'child-settings-dirty')?.textContent).toContain('Изменений нет');
    expect(byTestId(host, 'test-patch')!.textContent).toContain('без правок');
    expect(closeCalls).toBe(0);
  });

  // Хвост Г28-5 (ревью Р-Г28): перечитывание после «Сохранить» не сбрасывает состояние —
  // до ответа свежего GET окно живёт с сохранённым черновиком: «Загружаю…» только там,
  // где данных ещё нет.
  it('после «Сохранить» окно не показывает «Загружаю» во время перечитывания', async () => {
    getAnswers[0] = resp(profile());
    putAnswers[0] = resp(profile({ model: 'haiku' })); // сервер возвращает то, что сохранил
    // get[1] (перечитывание) оставляем in-flight: на нём и проверяется отсутствие мигания
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    await click(tabs(host)[1]);
    await click(btn(host, 'test-patch'));
    await click(btn(host, 'child-settings-save'));
    await settle();
    expect(getCalls).toEqual(['u-kid', 'u-kid']); // перечитывание началось
    expect(byTestId(host, 'child-settings-loading'), 'окно мигнуло «Загружаю…» на живых данных').toBeNull();
    expect(byTestId(host, 'test-patch')!.textContent).toContain('model: haiku');
    expect(byTestId(host, 'child-settings-dirty')?.textContent).toContain('Изменений нет');
    await settle(() => { getPending.get(1)?.resolve(resp(profile({ model: 'haiku' }))); });
    expect(byTestId(host, 'child-settings-loading')).toBeNull();
    expect(byTestId(host, 'test-patch')!.textContent).toContain('model: haiku');
  });

  // Доработка по финалу 6e62cc21 (Г28): ответ перечитывания применяется к профилю как основа,
  // но правку, сделанную, пока GET в полёте, не затирает и «несохранённое» с неё не снимает.
  it('правка поля во время перечитывания не затирается: ввод в полёте остаётся, профиль обновлён', async () => {
    getAnswers[0] = resp(profile());
    putAnswers[0] = resp(profile({ model: 'haiku' })); // сервер вернул сохранённое
    // get[1] (перечитывание) держим в полёте: на нём и вносится свежая правка
    const { host } = await mount('u-kid', { subjectsSection: twoStepSlot });
    await click(tabs(host)[1]);
    await click(byTestId(host, 'draft-haiku')!);
    await click(btn(host, 'child-settings-save'));
    await settle();
    expect(getCalls).toEqual(['u-kid', 'u-kid']); // перечитывание началось
    await click(byTestId(host, 'draft-opus')!); // свежая правка, пока GET не ответил
    expect(byTestId(host, 'draft-model')?.textContent).toBe('opus');
    // Ответ перечитывания несёт обновлённый сервером лимит времени (поле, которого правка не
    // касалась) и прежнюю модель: правка моделью должна пережить ответ, лимит — примениться.
    const refreshed = profile({ model: 'haiku', spaces: { lessons: { windows: [], dailyMinutes: 60 } } });
    await settle(() => { getPending.get(1)?.resolve(resp(refreshed)); });
    expect(byTestId(host, 'draft-model')?.textContent).toBe('opus');
    expect(byTestId(host, 'child-settings-dirty')?.textContent).toContain('Есть несохранённые изменения');
    expect(btn(host, 'child-settings-save').disabled).toBe(false);
    await click(tabs(host)[0]);
    expect(byTestId(host, 'tile-time')?.textContent).toContain('60 мин в день');
  });

  it('отказ PUT — серверный текст в открытом окне, черновик и отметка «несохранённое» целы', async () => {
    getAnswers[0] = resp(profile());
    putAnswers[0] = httpErr(400, 'guardian_not_found', 'Среди опекунов есть id, которого нет среди пользователей.');
    const { host } = await mount('u-kid', { subjectsSection: editorSlot });
    await click(tabs(host)[1]);
    await click(btn(host, 'test-patch'));
    await click(btn(host, 'child-settings-save'));
    await settle();
    expect(putCalls).toHaveLength(1);
    const notice = byTestId(host, 'child-settings-save-error')!;
    expect(notice.textContent).toContain('Среди опекунов есть id, которого нет среди пользователей.');
    expect(win_(host)).not.toBeNull(); // окно НЕ закрыто
    expect(closeCalls).toBe(0);
    expect(byTestId(host, 'child-settings-dirty')?.textContent).toContain('Есть несохранённые изменения');
    expect(byTestId(host, 'test-patch')!.textContent).toContain('model: haiku'); // черновик не стёрт
  });

  it('отказ GET — «Настройки не загрузились» с серверным текстом и «Повторить»: повтор читает заново', async () => {
    getAnswers[0] = httpErr(404, 'user_not_found', 'Нет такого пользователя.');
    const { host } = await mount();
    expect(byTestId(host, 'child-settings-load-error')?.textContent).toContain('Нет такого пользователя.');
    expect(byTestId(host, 'child-settings-overview')).toBeNull();
    await click(btn(host, 'child-settings-retry'));
    expect(getCalls).toEqual(['u-kid', 'u-kid']);
    await settle(() => { getPending.get(1)?.resolve(resp(profile())); });
    expect(byTestId(host, 'child-settings-load-error')).toBeNull();
    expect(byTestId(host, 'child-settings-overview')).not.toBeNull();
  });

  it('ответ был, профиля нет: «Профиля настроек нет» — вместо вечного «Загружаю…»', async () => {
    getAnswers[0] = resp(null);
    const { host } = await mount();
    expect(byTestId(host, 'child-settings-no-profile')?.textContent).toContain('Профиля настроек нет');
    expect(byTestId(host, 'child-settings-loading')).toBeNull();
    expect(btn(host, 'child-settings-save').disabled).toBe(true);
  });
});

describe('Конкурентность', () => {
  it('ответ прежнего ребёнка, пришедший после смены, в состояние не входит', async () => {
    const { host, setUserId } = await mount('u-ann'); // его запрос висит (индекс 0)
    await setUserId('u-boris'); // его ответ — индекс 1
    expect(getCalls).toEqual(['u-ann', 'u-boris']);
    await settle(() => { getPending.get(1)?.resolve(resp(otherProfile, readiness({ windowsEmpty: true }))); });
    expect(byTestId(host, 'child-settings-overview')).not.toBeNull();
    expect(byTestId(host, 'tile-time')?.textContent).toContain('30 мин в день');
    expect(byTestId(host, 'tile-subjects')?.textContent).toContain('1 из 1');
    // Готовность — тоже своя: у Бориса окон нет, и это та причина, что видит взрослый.
    expect(byTestId(host, 'child-settings-readiness')?.textContent).toContain('Окон нет — ребёнок не пройдёт вход к правилам и не начнёт занятия.');
    await settle(() => { getPending.get(0)?.resolve(resp(profile(), readiness({ routeOk: false, routeRefusal: 'noRoute' }))); }); // устаревший ответ Анны
    expect(byTestId(host, 'tile-time')?.textContent).toContain('30 мин в день');
    expect(byTestId(host, 'tile-subjects')?.textContent).toContain('1 из 1');
    // Плашка прежнего ребёнка не подменила причину нынешнего.
    expect(byTestId(host, 'child-settings-readiness')?.textContent).toContain('Окон нет — ребёнок не пройдёт вход к правилам и не начнёт занятия.');
    expect(host.textContent).not.toContain('Маршрут не разрешается');
    expect(host.textContent).not.toContain('45 мин в день');
    expect(host.textContent).not.toContain('2 из 3');
    expect(host.textContent).not.toContain('Ольга');
    expect(byTestId(host, 'child-settings-loading')).toBeNull();
  });

  it('окно закрыто, ответ висящий: он не поднимает состояния и не оставляет неохваченного отказа', async () => {
    const { host, unmount } = await mount('u-kid');
    await unmount();
    expect(host.textContent).toBe('');
    await settle(() => { getPending.get(0)?.resolve(resp(profile())); });
    expect(host.textContent).toBe('');
  });
});

// L4 аудита 21.11 (макет kids-settings-window.html:1066-1073): на телефоне разделы —
// список рядов-карточек с переходом в раздел и «←», не горизонтальный ряд вкладок,
// где четвёртая подпись уходит за кадр. Десктоп остаётся на вкладках (вариант A).
describe('Мобильная навигация (L4 аудита)', () => {
  beforeEach(() => {
    mobile = true;
    getAnswers = [resp(profile())];
  });

  it('разделы — список рядов-карточек, вкладок нет', async () => {
    const { host, unmount } = await mount();
    const navNodes = Array.from(host.querySelectorAll('[data-testid^="child-settings-nav-"]')) as unknown as HTMLElement[];
    const items = navNodes.filter((n) => n.getAttribute('data-testid') !== 'child-settings-nav-list');
    expect(byTestId(host, 'child-settings-nav-list'), 'списка разделов нет').not.toBeNull();
    expect(items.length, 'рядов списка').toBe(4);
    expect(items.map((n) => n.textContent)).toEqual(['Обзор', 'Предметы', 'Время и лимиты', 'Безопасность и согласие']);
    expect(host.querySelectorAll('[role="tab"]').length, 'вкладки на мобиле остались').toBe(0);
    await unmount();
  });

  // Дефект b8a6b293 (находка приёмки QA-8): на экране СПИСКА разделов отказ чтения профиля
  // не был виден — родитель думал, что всё в порядке, пока не тапнет в раздел. Тот же
  // Notice, что в теле раздела, теперь и над списком; список и переход в раздел остаются.
  it('отказ чтения виден на экране списка разделов; тот же — в разделе и после «←»', async () => {
    getAnswers[0] = httpErr(500, 'server_error', 'стенд: профиль недоступен');
    const { host, unmount } = await mount();
    const notice = byTestId(host, 'child-settings-load-error');
    expect(notice, 'признака отказа на экране списка нет').not.toBeNull();
    expect(notice!.textContent).toContain('стенд: профиль недоступен');
    expect(byTestId(host, 'child-settings-nav-list'), 'список разделов пропал').not.toBeNull();
    // переход в раздел — отказ виден и там (как было), «←» возвращает к списку с ним же
    await click(byTestId(host, 'child-settings-nav-time')!);
    expect(byTestId(host, 'child-settings-load-error')?.textContent).toContain('стенд: профиль недоступен');
    await click(byTestId(host, 'child-settings-back-bar')!.querySelector('[aria-label="К разделам"]') as HTMLElement);
    expect(byTestId(host, 'child-settings-load-error')?.textContent).toContain('стенд: профиль недоступен');
    expect(byTestId(host, 'child-settings-nav-list'), 'список не вернулся').not.toBeNull();
    await unmount();
  });

  it('тап по разделу — экран раздела с «←»; «←» — список; слот раздела живёт', async () => {
    const { host, unmount } = await mount();
    await click(byTestId(host, 'child-settings-nav-time')!);
    expect(byTestId(host, 'child-settings-nav-list'), 'список не скрылся').toBeNull();
    const bar = byTestId(host, 'child-settings-back-bar');
    expect(bar, 'бара «назад» нет').not.toBeNull();
    expect(bar?.textContent, 'имя раздела в баре').toContain('Время и лимиты');
    expect(byTestId(host, 'child-settings-slot-time'), 'содержимого раздела нет').not.toBeNull();
    expect(host.querySelectorAll('[role="tab"]').length).toBe(0);
    const back = bar!.querySelector('[aria-label="К разделам"]') as HTMLElement;
    await click(back);
    expect(byTestId(host, 'child-settings-nav-list'), 'список не вернулся').not.toBeNull();
    expect(byTestId(host, 'child-settings-back-bar')).toBeNull();
    await unmount();
  });
});
