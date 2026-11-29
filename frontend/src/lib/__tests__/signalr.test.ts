import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// --- Мок @microsoft/signalr: одна фейковая connection с ручным управлением состоянием ---

const h = vi.hoisted(() => {
  const HubConnectionState = {
    Disconnected: 'Disconnected',
    Connecting: 'Connecting',
    Connected: 'Connected',
    Disconnecting: 'Disconnecting',
    Reconnecting: 'Reconnecting',
  } as const;

  const fake = {
    state: HubConnectionState.Connected as string,
    start: vi.fn(async () => { fake.state = HubConnectionState.Connected; }),
    invoke: vi.fn(async () => {}),
    // Реестр хаб-событий (.on/.off): тест может «прислать» событие и проверить,
    // дошло ли оно ровно до подписчиков этого события (mock-учёт .on/.off сохраняется)
    events: new Map<string, Set<(data: any) => void>>(),
    on: vi.fn((ev: string, cb: (data: any) => void) => {
      const set = fake.events.get(ev) ?? new Set();
      set.add(cb);
      fake.events.set(ev, set);
    }),
    off: vi.fn((ev: string, cb: (data: any) => void) => { fake.events.get(ev)?.delete(cb); }),
    fire(ev: string, data: any) { (fake.events.get(ev) ?? new Set()).forEach(cb => cb(data)); },
    stop: vi.fn(async () => { fake.state = HubConnectionState.Disconnected; fake.closeCbs.forEach(cb => cb()); }),
    // Колбэки, зарегистрированные signalr.ts — дёргаем их из тестов как «события» соединения
    reconnectingCbs: [] as Array<() => void>,
    reconnectedCbs: [] as Array<() => void>,
    closeCbs: [] as Array<() => void>,
    onreconnecting(cb: () => void) { fake.reconnectingCbs.push(cb); },
    onreconnected(cb: () => void) { fake.reconnectedCbs.push(cb); },
    onclose(cb: () => void) { fake.closeCbs.push(cb); },
  };

  return {
    HubConnectionState,
    fake,
    build: vi.fn(),
    // Управляемое тестом бинарное состояние связи (имитация поведения offline.ts)
    isOnline: true,
    // Отвечает ли /api/health подтверждающему пингу. false = сервер молчит
    // (сеть отвалилась / бэкенд мёртв за живым прокси) — тогда офлайн ставится.
    serverAlive: false,
    setConnectionState: vi.fn((v: string) => { h.isOnline = v === 'online'; }),
    // Копия контракта offline.confirmOffline: флаг роняем только если пинг молчит
    confirmOffline: vi.fn(async () => { if (!h.serverAlive) h.setConnectionState('offline'); }),
    // Владелец вкладки для join-пробы resync (readStoredUserId): тест даёт стабильный id
    readStoredUserId: vi.fn<() => string | null>(() => 'u1'),
    // Токен для запасного источника пробы (signalr.userIdFromStoredToken читает sub).
    // По умолчанию — нет токена; тест запасного пути даёт реальный JWT (jwtWithSub ниже).
    readStoredToken: vi.fn<() => string | null>(() => null),
  };
});

// Стабы document/window: signalr.ts регистрирует триггеры resync (visibilitychange,
// pageshow, online) при импорте. Ставим ДО импорта; тест зовёт их как «события браузера».
const dom = vi.hoisted(() => {
  const mk = () => new Map<string, Set<(e: any) => void>>();
  const doc = { visibilityState: 'visible', listeners: mk(), addEventListener: (t: string, hnd: (e: any) => void) => { const s = doc.listeners.get(t) ?? new Set(); s.add(hnd); doc.listeners.set(t, s); } };
  const win = { listeners: mk(), addEventListener: (t: string, hnd: (e: any) => void) => { const s = win.listeners.get(t) ?? new Set(); s.add(hnd); win.listeners.set(t, s); } };
  const fire = (m: Map<string, Set<(e: any) => void>>, t: string, e: any = {}) => { (m.get(t) ?? new Set()).forEach(hnd => hnd(e)); };
  return {
    doc, win, fire,
    visibility: () => { dom.doc.visibilityState = 'visible'; dom.fire(dom.doc.listeners, 'visibilitychange'); },
    hidden: () => { dom.doc.visibilityState = 'hidden'; dom.fire(dom.doc.listeners, 'visibilitychange'); },
    pageshow: (e: any = {}) => dom.fire(dom.win.listeners, 'pageshow', e),
    online: () => dom.fire(dom.win.listeners, 'online'),
  };
});

vi.mock('@microsoft/signalr', () => ({
  HubConnectionState: h.HubConnectionState,
  HubConnectionBuilder: class {
    withUrl() { return this; }
    withServerTimeout() { return this; }
    withKeepAliveInterval() { return this; }
    withAutomaticReconnect() { return this; }
    build() { h.build(); return h.fake; }
  },
}));

vi.mock('../offline', () => ({
  setConnectionState: h.setConnectionState,
  confirmOffline: h.confirmOffline,
  readStoredUserId: h.readStoredUserId,
  readStoredToken: h.readStoredToken,
}));

// Настоящий неподписанный JWT (header.payload.sig, base64url) — та же форма, что выдаёт
// сервер (JwtService.Issue: sub = user.Id). Запасный источник в signalr.ts декодирует
// payload как есть, поэтому тест даёт настоящий токен, а не его имитацию.
const jwtWithSub = (sub: string | null): string => {
  const b64u = (o: object) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '/').replace(/=+$/, '');
  const payload: Record<string, string> = { iss: 'ClaudeHomeServer', aud: 'ClaudeHomeServer' };
  if (sub !== null) payload.sub = sub;
  return `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u(payload)}.sig`;
};

let signalr: typeof import('../signalr');

// Эмуляция событий соединения
const fireReconnecting = () => h.fake.reconnectingCbs.forEach(cb => cb());
const fireReconnected = () => h.fake.reconnectedCbs.forEach(cb => cb());
const fireClose = () => h.fake.closeCbs.forEach(cb => cb());

beforeEach(async () => {
  // Синглтон connection — модульный, пересоздаём модуль на каждый тест
  vi.resetModules();
  vi.useFakeTimers();
  h.fake.state = h.HubConnectionState.Connected;
  h.fake.reconnectingCbs.length = 0;
  h.fake.reconnectedCbs.length = 0;
  h.fake.closeCbs.length = 0;
  h.fake.start.mockClear();
  h.fake.invoke.mockClear();
  h.fake.stop.mockClear();
  h.fake.on.mockClear();
  h.fake.off.mockClear();
  h.fake.events.clear();
  h.build.mockClear();
  h.isOnline = true;
  h.serverAlive = false;
  h.setConnectionState.mockClear();
  h.confirmOffline.mockClear();
  h.readStoredUserId.mockReset().mockReturnValue('u1');
  h.readStoredToken.mockReset().mockReturnValue(null);

  // Триггеры resync регистрируются при импорте модуля — стабы должны стоять ДО него
  dom.doc.visibilityState = 'visible';
  dom.doc.listeners.clear();
  dom.win.listeners.clear();
  (globalThis as unknown as { document: unknown }).document = dom.doc;
  (globalThis as unknown as { window: unknown }).window = dom.win;

  signalr = await import('../signalr');
  // Создаёт connection и регистрирует onreconnecting/onreconnected/onclose
  signalr.getConnection();
});

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as unknown as { document?: unknown }).document;
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('события соединения → глобальный online/offline', () => {
  it('onclose → сразу offline', () => {
    fireClose();
    expect(h.setConnectionState).toHaveBeenCalledWith('offline');
  });

  it('onreconnected → сразу online', () => {
    fireClose();
    h.setConnectionState.mockClear();

    fireReconnected();
    expect(h.setConnectionState).toHaveBeenCalledWith('online');
  });

  it('onreconnecting → глобальный статус не трогается (UI не мигает)', () => {
    fireReconnecting();
    expect(h.setConnectionState).not.toHaveBeenCalled();
  });
});

describe('ensureConnected через joinSession', () => {
  it('при подключённом соединении сразу вызывает invoke JoinSession', async () => {
    await signalr.joinSession('s1');
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinSession', 's1');
    expect(h.fake.start).not.toHaveBeenCalled();
  });

  it('из Disconnected сначала стартует соединение', async () => {
    h.fake.state = h.HubConnectionState.Disconnected;
    await signalr.joinSession('s1');
    expect(h.fake.start).toHaveBeenCalledTimes(1);
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinSession', 's1');
  });

  it('успешный start() из Disconnected поднимает флаг связи в online', async () => {
    // onreconnected при старте из Disconnected не срабатывает (это не reconnect),
    // и без явного setConnectionState('online') флаг остаётся offline при
    // заведомо живом хабе. Это и был дефект «Повторить врёт» на экране логина.
    h.fake.state = h.HubConnectionState.Disconnected;
    h.setConnectionState.mockClear();

    await signalr.joinSession('s1');

    expect(h.setConnectionState).toHaveBeenCalledWith('online');
  });

  it('вечный Reconnecting → таймаут через 8с, invoke не вызывается, флаг связи → offline', async () => {
    h.fake.state = h.HubConnectionState.Reconnecting;
    const p = signalr.joinSession('s1');
    const guarded = p.catch((e: Error) => e); // не даём unhandled rejection

    await vi.advanceTimersByTimeAsync(8000);

    expect(await guarded).toEqual(new Error('SignalR connect timeout'));
    expect(h.fake.invoke).not.toHaveBeenCalled();
    // Хвост ревью: при неподнявшемся хабе UI должен видеть честный offline,
    // иначе зонд возврата (живёт только в offline) не запустится. Сервер здесь
    // молчит и подтверждающему пингу (serverAlive=false) — сигнал «Wi-Fi без
    // интернета / мёртвый бэкенд за живым прокси» доходит как раньше.
    expect(h.confirmOffline).toHaveBeenCalled();
    expect(h.setConnectionState).toHaveBeenCalledWith('offline');
  });

  it('Reconnecting → Connected в пределах таймаута — дожидаемся и вызываем invoke', async () => {
    h.fake.state = h.HubConnectionState.Reconnecting;
    const p = signalr.joinSession('s1');

    await vi.advanceTimersByTimeAsync(200);
    h.fake.state = h.HubConnectionState.Connected;
    await vi.advanceTimersByTimeAsync(100);

    await p;
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinSession', 's1');
  });

  it('Reconnecting → Disconnected — ошибка без ожидания таймаута, флаг связи → offline', async () => {
    h.fake.state = h.HubConnectionState.Reconnecting;
    const p = signalr.joinSession('s1');
    const guarded = p.catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(100);
    h.fake.state = h.HubConnectionState.Disconnected;
    await vi.advanceTimersByTimeAsync(100);

    expect(await guarded).toEqual(new Error('SignalR disconnected while waiting'));
    expect(h.confirmOffline).toHaveBeenCalled();
    expect(h.setConnectionState).toHaveBeenCalledWith('offline');
  });
});

// --- Подтверждение офлайна в ветках reject ---
// 8 секунд ожидания легко накрывают паузу экспоненциального отката авто-реконнекта
// (после четвёртой попытки она сама больше 8с). Отправка, попавшая в такую паузу,
// раньше красила интерфейс в офлайн при живом сервере — теперь вердикт выносит
// молчание /api/health, а не один только неподнявшийся хаб.
describe('ensureConnected: офлайн только по подтверждению', () => {
  it('таймаут 8с при ЖИВОМ сервере: reject тот же, но офлайн не ставится', async () => {
    h.serverAlive = true;
    h.fake.state = h.HubConnectionState.Reconnecting;
    const guarded = signalr.joinSession('s1').catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(8000);

    // Контракт промиса не меняется: живой REST не делает неподнявшийся хаб успехом
    expect(await guarded).toEqual(new Error('SignalR connect timeout'));
    expect(h.fake.invoke).not.toHaveBeenCalled();
    expect(h.confirmOffline).toHaveBeenCalled();
    expect(h.setConnectionState).not.toHaveBeenCalledWith('offline');
    expect(h.isOnline).toBe(true);
  });

  it('переход в Disconnected при ЖИВОМ сервере: reject тот же, офлайн не ставится', async () => {
    h.serverAlive = true;
    h.fake.state = h.HubConnectionState.Reconnecting;
    const guarded = signalr.joinSession('s1').catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(100);
    h.fake.state = h.HubConnectionState.Disconnected;
    await vi.advanceTimersByTimeAsync(100);

    expect(await guarded).toEqual(new Error('SignalR disconnected while waiting'));
    expect(h.confirmOffline).toHaveBeenCalled();
    expect(h.setConnectionState).not.toHaveBeenCalledWith('offline');
    expect(h.isOnline).toBe(true);
  });

  it('onclose подтверждения не спрашивает — терминальный обрыв ставит офлайн сразу', () => {
    // Реконнекты исчерпаны либо явный stop(): ложного срабатывания класса «блип»
    // здесь не бывает, и откладывать флаг на асинхронный пинг незачем.
    h.serverAlive = true;
    fireClose();

    expect(h.confirmOffline).not.toHaveBeenCalled();
    expect(h.setConnectionState).toHaveBeenCalledWith('offline');
  });
});

describe('вызовы хаба', () => {
  it('leaveSession шлёт invoke только при подключённом соединении', async () => {
    await signalr.leaveSession('s1');
    expect(h.fake.invoke).toHaveBeenCalledWith('LeaveSession', 's1');

    h.fake.invoke.mockClear();
    h.fake.state = h.HubConnectionState.Disconnected;
    await signalr.leaveSession('s1');
    expect(h.fake.invoke).not.toHaveBeenCalled();
  });

  it('sendMessage передаёт mode ?? null и флаг auto', async () => {
    await signalr.sendMessage('s1', 'привет', ['a.ts']);
    expect(h.fake.invoke).toHaveBeenCalledWith('SendMessage', 's1', 'привет', ['a.ts'], null, false);

    await signalr.sendMessage('s1', 'привет', [], 'plan');
    expect(h.fake.invoke).toHaveBeenCalledWith('SendMessage', 's1', 'привет', [], 'plan', false);

    await signalr.sendMessage('s1', 'итог', [], undefined, true);
    expect(h.fake.invoke).toHaveBeenCalledWith('SendMessage', 's1', 'итог', [], null, true);
  });

  it('respondPermission передаёт behavior', async () => {
    await signalr.respondPermission('s1', 'r1', 'allow_always');
    expect(h.fake.invoke).toHaveBeenCalledWith('RespondPermission', 's1', 'r1', 'allow_always');
  });
});

describe('onReconnected-подписки', () => {
  // Реконнект теперь ведёт через resyncConnection: досев (группы + волна) асинхронный —
  // после fireReconnected нужно дать микрозадачам завершиться, как в бою
  it('колбэки вызываются при реконнекте, отписка работает', async () => {
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = signalr.onReconnected(a);
    signalr.onReconnected(b);

    fireReconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    unsubA();
    fireReconnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('упавший колбэк не блокирует остальных', async () => {
    const bad = vi.fn(() => { throw new Error('boom'); });
    const good = vi.fn();
    signalr.onReconnected(bad);
    signalr.onReconnected(good);

    expect(() => fireReconnected()).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe('подписка на project_members_changed', () => {
  it('событие доходит только до подписчиков этого события; отписка снимает', () => {
    const first = vi.fn();
    const second = vi.fn();
    const otherEvent = vi.fn(); // подписчик другого события (message)
    signalr.onMessage(otherEvent);
    const offFirst = signalr.onProjectMembersChanged(first);
    signalr.onProjectMembersChanged(second);

    h.fake.fire('project_members_changed', { projectId: 'p1' });
    expect(first).toHaveBeenCalledWith({ projectId: 'p1' });
    expect(second).toHaveBeenCalledWith({ projectId: 'p1' });
    expect(otherEvent, 'чужое событие не трогает').not.toHaveBeenCalled();

    // чужое хаб-событие — тоже мимо
    h.fake.fire('filesChanged', { projectId: 'p1', paths: [] });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    offFirst();
    h.fake.fire('project_members_changed', { projectId: 'p2' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });
});

describe('подписка на project_access_revoked', () => {
  it('личное событие доходит только до подписчиков этого события; отписка снимает', () => {
    const first = vi.fn();
    const otherEvent = vi.fn(); // подписчик другого события (message)
    signalr.onMessage(otherEvent);
    const offFirst = signalr.onProjectAccessRevoked(first);

    // чужое хаб-событие — мимо
    h.fake.fire('project_members_changed', { projectId: 'p1' });
    expect(first, 'чужое событие не трогает').not.toHaveBeenCalled();

    h.fake.fire('project_access_revoked', { projectId: 'p2', ownerDisplayName: 'admin' });
    expect(first).toHaveBeenCalledWith({ projectId: 'p2', ownerDisplayName: 'admin' });
    expect(otherEvent, 'личное событие не трогает подписчиков message').not.toHaveBeenCalled();

    offFirst();
    h.fake.fire('project_access_revoked', { projectId: 'p3' });
    expect(first, 'после отписки событие не должно приходить').toHaveBeenCalledTimes(1);
  });
});

describe('project-группа: счётчик членства и возврат после разрыва', () => {
  it('вторый держатель не вызывает второго входа; выход первого не выбивает второго', async () => {
    await signalr.joinProject('p1');
    await signalr.joinProject('p1'); // второй держатель того же проекта (воркспейс + секция участников)
    expect(h.fake.invoke, 'повторный вход в группу лишний').toHaveBeenCalledTimes(1);

    await signalr.leaveProject('p1'); // секция закрылась — воркспейс этого же проекта остаётся открыт
    expect(h.fake.invoke, 'выход секции выбил группу у открытого воркспейса').not.toHaveBeenCalledWith('LeaveProject', 'p1');

    await signalr.leaveProject('p1'); // вышел и последний держатель — только теперь реальный выход
    expect(h.fake.invoke).toHaveBeenCalledWith('LeaveProject', 'p1');
  });

  it('выход без входа не трогает хаб', async () => {
    await signalr.leaveProject('p1');
    expect(h.fake.invoke).not.toHaveBeenCalled();
  });

  it('после реконнекта перезаходим в держимые группы; полностью вышедшая не возобновляется', async () => {
    await signalr.joinProject('p1');
    await signalr.joinProject('p2');
    await signalr.joinProject('p2');
    await signalr.leaveProject('p2'); // один из двух держателей вышел — группу держим
    h.fake.invoke.mockClear();

    fireReconnected();
    await vi.advanceTimersByTimeAsync(0); // возврат асинхронный — дать микрозадачам завершиться

    expect(h.fake.invoke).toHaveBeenCalledWith('JoinProject', 'p1');
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinProject', 'p2');
    expect(h.fake.invoke, 'сброшенный проект не должен вернуться').not.toHaveBeenCalledWith('JoinProject', 'p3');
  });

  it('полностью вышедшая группа после реконнекта не возобновляется', async () => {
    await signalr.joinProject('p1');
    await signalr.leaveProject('p1');
    h.fake.invoke.mockClear();

    fireReconnected();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke).not.toHaveBeenCalled();
  });

  it('после рестарта из Disconnected держимые группы возобновляются', async () => {
    await signalr.joinProject('p1');
    h.fake.state = h.HubConnectionState.Disconnected;
    h.fake.invoke.mockClear();

    await signalr.ensureConnected();
    await vi.advanceTimersByTimeAsync(0); // возврат после start — fire-and-forget

    expect(h.fake.start).toHaveBeenCalledTimes(1);
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinProject', 'p1');
  });
});

describe('resetConnection: перезапуск хаба при смене аккаунта', () => {
  it('stop зовётся один раз, индикатор связи не уходит в offline', async () => {
    await signalr.resetConnection();
    expect(h.fake.stop).toHaveBeenCalledTimes(1);
    expect(h.setConnectionState).not.toHaveBeenCalledWith('offline');
  });

  it('после reset ensureConnected стартует заново, подписчик срабатывает один раз; первый старт — нет', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);

    h.fake.state = h.HubConnectionState.Disconnected;
    await signalr.ensureConnected();
    expect(cb).not.toHaveBeenCalled();

    await signalr.resetConnection();
    h.fake.start.mockClear();
    await signalr.ensureConnected();
    expect(h.fake.start).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledTimes(1);

    await signalr.ensureConnected();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('подписки на объекте соединения не снимаются, билдер вызван один раз', async () => {
    const unsub = signalr.onMessage(() => {});
    await signalr.resetConnection();
    await signalr.ensureConnected();
    expect(h.fake.off).not.toHaveBeenCalled();
    expect(h.build).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('ensureConnected во время незавершённого stop ждёт его и только потом стартует', async () => {
    let finishStop!: () => void;
    h.fake.stop.mockImplementationOnce(() => new Promise<void>(res => {
      finishStop = () => { h.fake.state = h.HubConnectionState.Disconnected; res(); };
    }));
    const reset = signalr.resetConnection();
    const ensured = signalr.ensureConnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fake.start).not.toHaveBeenCalled();

    finishStop();
    await reset;
    await ensured;
    expect(h.fake.start).toHaveBeenCalledTimes(1);
  });
});

// --- CP-P0: single-flight resync на возврат вкладки / сети / реконнект ---
// Мобильный браузер оставляет вкладку с формально Connected-сокетом, который мёртв:
// onreconnected не наступает, лента живёт старыми данными до F5. Точки входа (visible,
// pageshow, online, onreconnected) сведены в одну волну: одна проба, один controlled
// restart, один досев подписчиков.
//
// Мутации:
//  • снять single-flight (_resyncPromise) → тест «пачка триггеров» красный (несколько проб/волн);
//  • убрать join-пробу с timeout и controlled restart → тест «проба зависла» красный
//    (stop/start не вызваны, мёртвый сокет не поднят);
//  • считать молчанием и отказ пробы (reject → всегда false, без проверки состояния) →
//    тест «отказ с ошибкой сервера» красный (живой сокет перезапущен);
//  • считать ответом любой отказ (reject → всегда true) → тест «отказ транспорта строкой»
//    красный (мёртвый транспорт оставлен без restart'а);
//  • оставить только `reason instanceof Error` → тест «отмена пробы при Reconnecting»
//    красный (отмена принята за ответ сервера, перезапуска нет);
//  • убрать полный досев после успешного старта (_resyncOnNextStart) → тесты
//    «зависшая проба» и «Disconnected» красные (подписчики не получили досев);
//  • убрать запасной источник id (readStoredUserId() без sub из JWT) → тест
//    «нет cc_user_id» красный (пробы нет, мёртвый сокет не поднят);
//  • поменять порядок источников (сначала токен) → тест «id в хранилище» красный
//    (проба ушла по чужому sub);
//  • вернуть тихий выход при пустом id (без console.warn) → тест «id нет нигде» красный.
describe('resync: single-flight восстановление', () => {
  it('пачка триггеров (visible+pageshow+online+reconnected) даёт одну пробу и одну волну', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    h.fake.invoke.mockClear();

    dom.visibility();
    dom.pageshow({ persisted: true });
    dom.online();
    fireReconnected(); // собственный реконнект SignalR: полный запрос, но та же волна
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke, 'пачка триггеров не должна дать несколько проб').toHaveBeenCalledTimes(1);
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinUser', 'u1');
    expect(cb, 'пачка триггеров не должна дать несколько волн').toHaveBeenCalledTimes(1);
    // Проба дошла до живого сокета: healthy соединение не перезапускается
    expect(h.fake.stop).not.toHaveBeenCalled();
    expect(h.fake.start).not.toHaveBeenCalled();
  });

  it('повторный триггер во время первого возвращает тот же Promise; после завершения — новый полёт', async () => {
    let finish!: () => void;
    h.fake.invoke.mockImplementationOnce(() => new Promise<void>(r => { finish = r; }));

    const p1 = signalr.resyncConnection();
    const p2 = signalr.resyncConnection();
    expect(p2, 'single-flight — модульный, повторный зов даёт тот же полёт').toBe(p1);
    expect(h.fake.invoke).toHaveBeenCalledTimes(1); // второй зов не добавил пробы

    finish();
    await p1;

    const p3 = signalr.resyncConnection();
    expect(p3, 'после завершения следующий запрос обязан получить новый полёт').not.toBe(p1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fake.invoke).toHaveBeenCalledTimes(2);
  });

  it('формально Connected, проба зависла: один controlled restart и один досев', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    h.fake.invoke.mockImplementationOnce(() => new Promise<void>(() => { /* никогда не вернётся */ }));

    const p = signalr.resyncConnection();
    await vi.advanceTimersByTimeAsync(3000); // grace пробы истёк — это и есть сигнал мёртвого сокета
    await p;

    expect(h.fake.stop).toHaveBeenCalledTimes(1);
    expect(h.fake.start, 'restart идёт через ensureConnected').toHaveBeenCalledTimes(1);
    expect(cb, 'после успешного старта подписчикам нужен тот же досев, что и после реконнекта').toHaveBeenCalledTimes(1);
    // Намеренный stop не роняет индикатор; живой старт его поднимает
    expect(h.setConnectionState).not.toHaveBeenCalledWith('offline');
    expect(h.setConnectionState).toHaveBeenCalledWith('online');
  });

  it('отказ с ошибкой сервера: сокет живой, перезапуска и волны нет', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    // Сервер ОТВЕТИЛ на пробу — методом хаба брошено (на провод Completion.error, клиент
    // реджектит Error с текстом сервера): соединение остаётся Connected. Сигнал смерти —
    // отсутствие ответа, а не его содержание: живой сокет перезапускать нельзя.
    h.fake.invoke.mockImplementationOnce(() => Promise.reject(new Error('HubException: access denied')));

    await signalr.resyncConnection();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke, 'проба должна быть сделана').toHaveBeenCalledWith('JoinUser', 'u1');
    expect(h.fake.stop, 'ответ сервера — не сигнал смерти').not.toHaveBeenCalled();
    expect(h.fake.start, 'живой сокет нельзя перезапускать').not.toHaveBeenCalled();
    expect(cb, 'на живом соединении волны нет').not.toHaveBeenCalled();
  });

  it('отмена пробы при Reconnecting с Error: один controlled restart и волна', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    let rejectProbe!: (reason: Error) => void;
    h.fake.invoke.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectProbe = reject; }));

    const resync = signalr.resyncConnection();
    expect(h.fake.invoke).toHaveBeenCalledWith('JoinUser', 'u1');
    // Проба началась при Connected. Обрыв отменяет её с Error, но это не ответ сервера.
    h.fake.state = h.HubConnectionState.Reconnecting;
    rejectProbe(new Error('Invocation canceled due to the underlying connection being closed.'));
    await vi.advanceTimersByTimeAsync(0); // обработать отказ, не дожидаясь таймаута пробы

    expect(h.fake.stop).toHaveBeenCalledTimes(1);
    expect(h.fake.start).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledTimes(1);
    await resync;
  });

  it('отказ транспорта строкой при формальном Connected: это молчание — один controlled restart и волна', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    // Обрыв за фоновой вкладкой: транспорт мёртв (readyState CLOSED), close не доставлен,
    // хаб ещё Connected (лаг onclose 18+ с). Без stateful-reconnect MessageBuffer нет и
    // send идёт прямо в WebSocketTransport, который реджектится СТРОКОЙ (SignalR 10.0.0,
    // WebSocketTransport.js:121) — не Error, ответа сервера не было. Состояние при таком
    // отказе — не свежий факт: это тот же сигнал смерти, что таймаут.
    h.fake.invoke.mockImplementationOnce(() => Promise.reject('WebSocket is not in the OPEN state'));

    await signalr.resyncConnection();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke, 'проба должна быть сделана').toHaveBeenCalledWith('JoinUser', 'u1');
    expect(h.fake.stop, 'отказ транспорта — сигнал смерти, как молчание').toHaveBeenCalledTimes(1);
    expect(h.fake.start, 'restart идёт через ensureConnected').toHaveBeenCalledTimes(1);
    expect(cb, 'после успешного старта подписчикам нужен досев').toHaveBeenCalledTimes(1);
    // Намеренный stop не роняет индикатор; живой старт его поднимает
    expect(h.setConnectionState).not.toHaveBeenCalledWith('offline');
    expect(h.setConnectionState).toHaveBeenCalledWith('online');
  });

  it('нет cc_user_id: проба идёт по sub из JWT, зависший join — один controlled restart', async () => {
    // Дефект приёмки CP-P0: без cc_user_id проба не выполнялась вовсе и путь
    // восстановления молча выключался. Запасной источник — sub токена, которым
    // авторизуется этот же хаб: тот же владелец, per-owner изоляция не трогается.
    const cb = vi.fn();
    signalr.onReconnected(cb);
    h.readStoredUserId.mockReturnValue(null);
    h.readStoredToken.mockReturnValue(jwtWithSub('u-jwt'));
    h.fake.invoke.mockImplementationOnce(() => new Promise<void>(() => { /* никогда не вернётся */ }));

    const p = signalr.resyncConnection();
    await vi.advanceTimersByTimeAsync(3000); // grace пробы истёк — сигнал мёртвого сокета
    await p;

    expect(h.fake.invoke, 'отсутствие cc_user_id не должно выключать пробу').toHaveBeenCalledWith('JoinUser', 'u-jwt');
    expect(h.fake.stop).toHaveBeenCalledTimes(1);
    expect(h.fake.start, 'restart идёт через ensureConnected').toHaveBeenCalledTimes(1);
    expect(cb, 'после успешного старта подписчикам нужен тот же досев').toHaveBeenCalledTimes(1);
  });

  it('id в хранилище есть — проба идёт по нему, токен остаётся запасным', async () => {
    // Порядок источников не меняется: пара «токен+id» из хранилища — первый источник
    // (инвариант входа offline.ts), sub JWT подставляется только когда пары нет.
    h.readStoredToken.mockReturnValue(jwtWithSub('u-other')); // токен другого владельца — проба берётся не из него

    dom.visibility();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke).toHaveBeenCalledWith('JoinUser', 'u1');
    expect(h.fake.stop).not.toHaveBeenCalled();
  });

  it('id нет нигде: проба не молчит бесследно', async () => {
    // Ни хранилища, ни токена (и токена без sub / неразбираемого) — путь восстановления
    // всё равно не делается, но это видно: console.warn, а не тихий выход.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      h.readStoredUserId.mockReturnValue(null);

      await signalr.resyncConnection(); // ни токена, ни id
      await vi.advanceTimersByTimeAsync(3000);
      expect(h.fake.invoke, 'пробовать нечем — invoke не зовётся').not.toHaveBeenCalled();
      expect(h.fake.stop).not.toHaveBeenCalled();
      expect(h.fake.start).not.toHaveBeenCalled();
      expect(warn, 'отсутствие id не должно проходить бесследно').toHaveBeenCalledTimes(1);

      h.readStoredToken.mockReturnValue(jwtWithSub(null)); // токен есть, sub в нём нет — тот же случай
      await signalr.resyncConnection();
      await vi.advanceTimersByTimeAsync(3000);
      expect(h.fake.invoke).not.toHaveBeenCalled();
      expect(warn, 'вторая волна тоже не должна молчать').toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('timeout пробы не выпускает исключение наружу', async () => {
    h.fake.invoke.mockImplementationOnce(() => new Promise<void>(() => { /* никогда не вернётся */ }));

    const outcome = await Promise.race([
      signalr.resyncConnection().then(() => 'resolved' as string, (e: unknown) => e),
      vi.advanceTimersByTimeAsync(10_000).then(() => 'hung' as string),
    ]);
    expect(outcome, 'resync не должен висеть вечно и не должен реджектиться').toBe('resolved');
  });

  it('живой сокет на возврат вкладки: проба дошла, перезапуска и волны нет', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    h.fake.invoke.mockClear();

    dom.visibility();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke).toHaveBeenCalledWith('JoinUser', 'u1'); // сама проба — идемпотентный JoinUser
    expect(h.fake.stop).not.toHaveBeenCalled();
    expect(h.fake.start).not.toHaveBeenCalled();
    expect(cb, 'живое соединение нельзя оживлять волной').not.toHaveBeenCalled();
  });

  it('уход в hidden и pageshow без bfcache — не триггеры', async () => {
    h.fake.invoke.mockClear();

    dom.hidden();
    dom.pageshow({ persisted: false });
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke).not.toHaveBeenCalled();
  });

  it('полный запрос во время чужой пробы не удваивается: её же волна делает досев', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    let finish!: () => void;
    h.fake.invoke.mockImplementationOnce(() => new Promise<void>(r => { finish = () => r(); }));

    dom.visibility(); // проба в полёте
    await vi.advanceTimersByTimeAsync(0);
    fireReconnected(); // реконнект SignalR пришёл во время пробы
    finish();
    await vi.advanceTimersByTimeAsync(0);

    expect(cb, 'досев обязан быть одним').toHaveBeenCalledTimes(1);
    expect(h.fake.stop, 'транспорт живой — restart не нужен').not.toHaveBeenCalled();
  });

  it('Disconnected на возврат: старт хаба и досев подписчикам', async () => {
    const cb = vi.fn();
    signalr.onReconnected(cb);
    h.fake.state = h.HubConnectionState.Disconnected;

    dom.visibility();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.start).toHaveBeenCalledTimes(1);
    expect(cb, 'после успешного старта подписчики получают досев').toHaveBeenCalledTimes(1);
  });

  it('полный досев перезаходит в держимые project-группы, счётчик не трогает', async () => {
    await signalr.joinProject('p1');
    h.fake.invoke.mockClear();

    fireReconnected(); // полный запрос без пробы
    await vi.advanceTimersByTimeAsync(0);

    expect(h.fake.invoke).toHaveBeenCalledWith('JoinProject', 'p1');
    expect(h.fake.invoke).not.toHaveBeenCalledWith('JoinUser', 'u1'); // полный путь не пробует

    h.fake.invoke.mockClear();
    await signalr.leaveProject('p1'); // счётчик жив после resync: выход считается как обычно
    expect(h.fake.invoke).toHaveBeenCalledWith('LeaveProject', 'p1');
  });
});
