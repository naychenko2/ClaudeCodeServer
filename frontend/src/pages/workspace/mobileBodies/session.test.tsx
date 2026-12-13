// M2-W1C (фича b1bbcf43, шаг M2-W1C): тесты мобильных тел сессионных панелей.
//  • sessionGate по каждому пути (c2): без сессии или без допуска — 0 чужих
//    записей; проект на устройстве с запрещённым Transcript — 0 запросов
//    транскрипта, включая прямой переход (прямой вызов sessionPanelBody).
//    Мутация: снять в копии проверку «своей области» (или transcript) → кейс
//    «чужих данных» краснеет, откат — зелёный.
//  • c1: личный и проектный чат — из двух планов открывается текст выбранного,
//    агент ведёт к заданному ходу (onGoToTurn), выбор персоны = 1 действие в
//    текущем чате (assignPersona*) и 0 созданных чатов и персон.
//  • sessionRace (c3): двойной тап → 1 действие; поздний ответ A не меняет B;
//    отказ сохраняет выбор и ввод. Мутация: снять сверку поколения
//    (race.isCurrent перед onSessionUpdated) → кейс A→B краснеет, откат — зелёный.
//  • счётчики/секции (c4): sessionCounters и sessionSections/useSessionPanels
//    переиспользуются мобильными телами — конечное состояние после полного
//    набора артефактов, без привязки к ширине (1280 — десктоп не тронут).
//
// Окружение — node + linkedom, как в DossierMobile.test.tsx: api/toast/тяжёлые
// компоненты — мок; useSessionArtifacts_mock разрезает цепочку к signalr.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '' },
  history: { back: () => {} },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function storageStub() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
vi.stubGlobal('localStorage', storageStub());
vi.stubGlobal('sessionStorage', storageStub());

// Состояние моков: режим ответа assign, журнал вызовов, отложенные промисы
const h = vi.hoisted(() => ({
  mode: 'ok' as 'ok' | 'pending' | 'error',
  calls: [] as string[],
  created: [] as string[],
  toasts: [] as unknown[][],
  pending: [] as { resolve: (v: unknown) => void; reject: (e: unknown) => void }[],
}));

// api: assign-вызовы пишут в журнал; 'pending' — висят до resolve теста,
// 'error' — отклоняются. create — счётчик «созданных чатов и персон» (должен быть 0).
vi.mock('../../../lib/api', () => {
  const reply = (kind: string, id: string, personaId: string | null) => {
    h.calls.push(`${kind}:${id}:${personaId ?? ''}`);
    if (h.mode === 'pending') {
      return new Promise((resolve, reject) => { h.pending.push({ resolve, reject }); });
    }
    if (h.mode === 'error') return Promise.reject(new Error('Сервер отказал'));
    return Promise.resolve({ id, personaId });
  };
  return {
    api: {
      personas: {
        assignPersonaToChat: (chatId: string, personaId: string | null) => reply('chat', chatId, personaId),
        assignPersonaToSession: (_pid: string, sid: string, personaId: string | null) => reply('session', sid, personaId),
        create: () => { h.created.push('persona'); return Promise.resolve({}); },
      },
      chats: { create: () => { h.created.push('chat'); return Promise.resolve({}); } },
    },
  };
});
vi.mock('../../../lib/toast', () => ({
  showToast: (...args: unknown[]) => { h.toasts.push(args); },
}));
// Тяжёлые листья: markdown и контекст персоны в этих тестах — заглушки-маркеры
vi.mock('../../../components/MarkdownViewer', async () => {
  const { createElement } = await import('react');
  return { MarkdownViewer: ({ content }: { content: string }) => createElement('pre', null, content) };
});
vi.mock('../../../components/artifacts/ContextSection', async () => {
  const { createElement } = await import('react');
  return { ContextSection: ({ personaId }: { personaId: string }) => createElement('div', null, `CTX:${personaId}`) };
});
vi.mock('../../../features/personas/PersonaAvatar', async () => {
  const { createElement } = await import('react');
  return { PersonaAvatar: () => createElement('span', null, '') };
});
// Цепочка к signalr через useSession не нужна: тела данных не подписывают
// (лимит «без второй подписки») — артефакты приходят из ctx хозяина
vi.mock('../../../hooks/useSessionArtifacts', () => ({
  useSessionArtifacts: () => { throw new Error('useSessionArtifacts не должен вызываться в тестах тел'); },
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const S = await import('./session');
const { sessionCounters, sessionSections } = await import('../useSessionPanels');
import type { Persona, Project, Session } from '../../../types';
import type { SessionArtifacts } from '../../../hooks/useSessionArtifacts';
// Типы — статическим импортом (до dynamic import значения: в position типов
// через `const S = await import(...)` ссылаться нельзя)
import type { SessionPanelBodyKey, SessionBodyCtx } from './session';
import type { Root } from 'react-dom/client';

// ── Фикстуры ──
const personalChat = { id: 'chatA' } as Session;                        // чат вне проекта
// Тот же чат, но с текущим собеседником — для кейсов гонки и отказа
const personalChatWithPersona = { id: 'chatA', personaId: 'per-old' } as Session;
const projectSession = { id: 'sessP', projectId: 'pPrj', personaId: 'per-old' } as Session;
const otherProjectSession = { id: 'sessX', projectId: 'pOther' } as Session;
const project = { id: 'pPrj', name: 'Проект', rootPath: '/p/prj' } as Project;
const personalArea = { kind: 'personal' } as const;
const projectArea = { kind: 'project', project } as const;

// Проект на устройстве: серверное содержимое и транскрипт запрещены (матрица
// бэка — тот же снимок, что в mobilePanels.test.tsx)
const deviceProject = {
  id: 'pDev', name: 'На устройстве', deviceId: 'dev1',
  capabilities: {
    host: 'device', deviceId: 'dev1',
    files: { host: 'device', available: true, reason: null, features: [] },
    platform: { host: 'device', available: true, reason: null, features: [] },
    serverContent: { host: 'off', available: false, reason: null, features: [] },
    transcript: { host: 'off', available: false, reason: null, features: [] },
    exec: { available: true, reason: null },
  },
} as unknown as Project;
const deviceSession = { id: 'sessD', projectId: 'pDev' } as Session;

const personas = [
  { id: 'per-old', name: 'Старая', role: 'Роль' },
  { id: 'per-new', name: 'Новая', role: '' },
] as Persona[];

function arts(over: Partial<SessionArtifacts> = {}): SessionArtifacts {
  return {
    files: [], plans: [], todos: [], links: [], agents: [], workflows: [],
    notes: [], comments: [], executingTask: null, ...over,
  };
}

// Полный набор: два плана (одобрен+ожидает), один running-субагент и
// завершённый workflow-агент — счётчики видят все три состояния
function fullArtifacts(): SessionArtifacts {
  return arts({
    plans: [
      { plan: 'ПЛАН-ОДИН', status: 'approved' },
      { plan: 'ПЛАН-ДВА', status: 'pending' },
    ],
    agents: [{
      id: 'ag-1', kind: 'subagent', label: 'Разведка', status: 'running',
      background: false, toolCount: 2, lastTool: 'Read',
    }],
    workflows: [{
      id: 'wf-1', name: 'Правка', settled: true, doneCount: 1,
      agents: [{ id: 'wf-1:a1', kind: 'workflow', label: 'Агент workflow', status: 'done', background: false, toolCount: 0 }],
    }],
  });
}

let root: Root | null = null;

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

async function renderBody(key: SessionPanelBodyKey, ctx: SessionBodyCtx) {
  // Предыдущее тело снимаем: в doc.body остаётся один хост — text() читает только его
  if (root) { act(() => { root!.unmount(); }); root = null; doc.body.innerHTML = ''; }
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root!.render(S.sessionPanelBody(key, ctx)); await flush(); });
  return host;
}
async function rerenderBody(key: SessionPanelBodyKey, ctx: SessionBodyCtx) {
  await act(async () => { root!.render(S.sessionPanelBody(key, ctx)); await flush(); });
}
const text = () => doc.body.textContent ?? '';
function q<T extends HTMLElement = HTMLElement>(sel: string): T | null {
  return doc.querySelector(sel) as T | null;
}
async function click(el: HTMLElement) {
  await act(async () => { el.click(); await flush(); });
}

// Ввод в controlled-поле: сеттер прототипа, а не el.value (приём DossierMobile.test)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); await flush(); });
}

beforeEach(() => {
  h.mode = 'ok'; h.calls = []; h.created = []; h.toasts = []; h.pending = [];
});
afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

// ── c2: sessionGate по каждому пути ──
describe('sessionGate: 0 чужих данных, 0 запросов без допуска', () => {
  it('без сессии истории нет: отказ и пустое тело', () => {
    const g = S.sessionGate(personalArea, null);
    expect(g.ok).toBe(false);
    expect(S.sessionGate(projectArea, null).ok).toBe(false);
  });

  it('проектный чат в личной области — чужие: 0 записей, 0 запросов', async () => {
    const ctx = { area: personalArea, session: projectSession, artifacts: fullArtifacts(), personas };
    await renderBody('agents', ctx);
    expect(text()).toContain('Нет доступа к этому чату');
    expect(text()).not.toContain('Разведка');            // метка чужого агента не показана
    await renderBody('context', ctx);
    expect(text()).not.toContain('per-old');              // CTX-секция чужой персоны не показана
    expect(h.calls).toHaveLength(0);
    expect(h.created).toHaveLength(0);
  });

  it('сессия чужого проекта в проектной области — чужие', () => {
    const g = S.sessionGate(projectArea, otherProjectSession);
    expect(g.ok).toBe(false);
    expect(S.sessionGate(personalArea, personalChat)).toEqual({ ok: true, sessionId: 'chatA' });
  });

  it('устройство с запрещённым Transcript: 0 записей и 0 запросов, включая прямой переход', async () => {
    const gate = S.sessionGate({ kind: 'project', project: deviceProject }, deviceSession);
    expect(gate.ok).toBe(false);
    // Прямой переход: тело открывается напрямую (сохранённый ключ из памяти),
    // не через каталог — допуск тот же, запросов нет
    const ctx = {
      area: { kind: 'project', project: deviceProject } as const, session: deviceSession,
      artifacts: fullArtifacts(), personas,
    };
    for (const key of ['plan', 'agents', 'context'] as const) {
      await renderBody(key, ctx);
      expect(text()).toContain('Транскрипт запрещён в этом проекте');
      expect(text()).not.toContain('ПЛАН-ОДИН');
      expect(text()).not.toContain('Разведка');
      expect(text()).not.toContain('CTX:');
    }
    expect(h.calls).toHaveLength(0);
    expect(h.created).toHaveLength(0);
  });

  it('допуск открыт: личный чат и своя проектная сессия', () => {
    expect(S.sessionGate(personalArea, personalChat)).toEqual({ ok: true, sessionId: 'chatA' });
    expect(S.sessionGate(projectArea, projectSession))
      .toEqual({ ok: true, sessionId: 'sessP', projectId: 'pPrj' });
  });
});

// ── c1: личный и проектный чат ──
describe('тела в личной и проектной областях', () => {
  it('личный чат: из двух планов — текст выбранного, агент → ход, выбор = 1 действие', async () => {
    const onGoToTurn = vi.fn();
    const onSessionUpdated = vi.fn();
    const requestReturn = vi.fn();
    const ctx: SessionBodyCtx = {
      area: personalArea, session: personalChat, artifacts: fullArtifacts(),
      personas, onGoToTurn, onSessionUpdated, requestReturn,
    };
    // План: по умолчанию — последний (история как у источника), чип 1 — полный текст первого
    await renderBody('plan', ctx);
    expect(text()).toContain('ПЛАН-ДВА');
    expect(text()).not.toContain('ПЛАН-ОДИН');
    await click(q('[data-plan-chip="0"]')!);
    expect(text()).toContain('ПЛАН-ОДИН');
    expect(text()).not.toContain('ПЛАН-ДВА');
    // Агент ведёт к заданному ходу: возврат через хозяина, ход — через его вызов
    await rerenderBody('agents', ctx);
    await click(q('[data-agent-row="ag-1"]')!);
    expect(onGoToTurn).toHaveBeenCalledTimes(1);
    expect(onGoToTurn).toHaveBeenCalledWith('ag-1');
    expect(requestReturn).toHaveBeenCalledTimes(1);
    // Выбор персоны: ровно 1 действие в текущем чате, созданных чатов и персон 0
    await rerenderBody('context', ctx);
    await click(q('[data-persona-row="per-new"]')!);
    expect(h.calls).toEqual(['chat:chatA:per-new']);
    expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    expect(h.created).toHaveLength(0);
  });

  it('проектный чат: те же три события, выбор — в сессию проекта', async () => {
    const onGoToTurn = vi.fn();
    const onSessionUpdated = vi.fn();
    const ctx: SessionBodyCtx = {
      area: projectArea, session: projectSession, artifacts: fullArtifacts(),
      personas, onGoToTurn, onSessionUpdated,
    };
    await renderBody('plan', ctx);
    expect(text()).toContain('ПЛАН-ДВА');
    await click(q('[data-plan-chip="0"]')!);
    expect(text()).toContain('ПЛАН-ОДИН');
    await rerenderBody('agents', ctx);
    await click(q('[data-agent-row="ag-1"]')!);
    expect(onGoToTurn).toHaveBeenCalledWith('ag-1');
    await rerenderBody('context', ctx);
    // Текущая персона отмечена (явный выбор, не автоназначение)
    expect(q('[data-persona-row="per-old"]')!.getAttribute('aria-pressed')).toBe('true');
    await click(q('[data-persona-row="per-new"]')!);
    expect(h.calls).toEqual(['session:sessP:per-new']);
    expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    expect(h.created).toHaveLength(0);
  });
});

// ── M2-W3д (доработка по вердикту 91157dee): тап без перехода и выбор собеседника ──

describe('M2-W3д: тап по агенту без перехода и разделитель смены собеседника', () => {
  // Пункт 1: тап по агенту, когда хозяин НЕ даёт onGoToTurn (WorkspacePage его не
  // передаёт — у ChatPanel нет публичного API прокрутки), лишь закрывает шторку.
  // Флаг возврата не ставится: иначе следующий «назад» из чата переоткрывает
  // «Агенты» вместо возврата, а протухший флаг перехватывает возвраты из файла
  // и из задачи (живой сторож — WorkspacePage.sheetNav.test.tsx).
  // Мутация: снять проверку перехода в open() (requestReturn без onGoToTurn) —
  // кейс краснеет на «возврат без перехода».
  it('тап по агенту без перехода: шторка закрывается, возврат НЕ ставится (пункт 1)', async () => {
    const requestReturn = vi.fn();
    const closeSheet = vi.fn();
    const ctx: SessionBodyCtx = {
      area: personalArea, session: personalChat, artifacts: fullArtifacts(),
      personas, requestReturn, closeSheet, // onGoToTurn — хозяин без прокрутки не даёт
    };
    await renderBody('agents', ctx);
    await click(q('[data-agent-row="ag-1"]')!);
    expect(closeSheet, 'шторка не закрылась').toHaveBeenCalledTimes(1);
    expect(requestReturn, 'перехода не было — возврат не ставится').not.toHaveBeenCalled();
  });

  // Пункт 3: выбор собеседника из панели «Персона» ставит разделитель смены и
  // замораживает автора — тот же вызов, что у ChatPanel.handleCompanionChange.
  // Без него live-реплики прежнего собеседника перерисовываются аватаром новой
  // персоны (ChatItemView: author = item.personaId ?? текущая персона чата).
  // Мутация: снять ctx.onCompanionSwitch?.(...) из pick() — кейсы краснеют.
  it('выбор собеседника из панели: разделитель смены с прежней персоной (пункт 3)', async () => {
    const onSessionUpdated = vi.fn();
    const onCompanionSwitch = vi.fn();
    const ctx: SessionBodyCtx = {
      area: personalArea, session: personalChatWithPersona, artifacts: arts(),
      personas, onSessionUpdated, onCompanionSwitch,
    };
    await renderBody('context', ctx);
    await click(q('[data-persona-row="per-new"]')!);
    expect(onSessionUpdated).toHaveBeenCalledTimes(1);
    // Метка — personaLabel (персона без роли — по имени); прежняя персона замораживается
    expect(onCompanionSwitch).toHaveBeenCalledTimes(1);
    expect(onCompanionSwitch).toHaveBeenCalledWith('Новая', 'per-old');
  });

  // Отказ не «смена собеседника»: разделитель и заморозка не ставятся
  it('отказ выбора собеседника: разделитель не ставится (пункт 3)', async () => {
    h.mode = 'error';
    const onCompanionSwitch = vi.fn();
    await renderBody('context', {
      area: personalArea, session: personalChatWithPersona, artifacts: arts(),
      personas, onCompanionSwitch,
    });
    await click(q('[data-persona-row="per-new"]')!);
    expect(h.toasts).toHaveLength(1);
    expect(onCompanionSwitch, 'смены не состоялось — разделителя нет').not.toHaveBeenCalled();
  });
});

// ── c3: sessionRace — двойной тап, A→B, отказ ──
describe('sessionRace', () => {
  function personaCtx(session: Session, onSessionUpdated: (updated: Session) => void): SessionBodyCtx {
    return { area: personalArea, session, artifacts: fullArtifacts(), personas, onSessionUpdated };
  }
  // Чат A с текущим собеседником per-old — выбор per-new виден как смена

  it('двойной тап по строке — одно действие', async () => {
    h.mode = 'pending';
    await renderBody('context', personaCtx(personalChatWithPersona, vi.fn()));
    const row = q('[data-persona-row="per-new"]')!;
    // Два тапа подряд, пока первый запрос в полёте
    await act(async () => { row.click(); row.click(); await flush(); });
    expect(h.calls).toHaveLength(1);
    await act(async () => { h.pending[0].resolve({ id: 'chatA', personaId: 'per-new' }); await flush(); });
    expect(h.calls).toHaveLength(1);
  });

  it('поздний ответ A не меняет B: сверка поколения до применения', async () => {
    h.mode = 'pending';
    // Спий ОБЩИЙ для обеих областей — как у хозяина, который применяет ответ
    // к текущему чату: без сверки поколения персона A приехала бы в чат B
    const onSessionUpdated = vi.fn();
    await renderBody('context', personaCtx(personalChatWithPersona, onSessionUpdated));
    await click(q('[data-persona-row="per-new"]')!);      // запрос в чат A в полёте
    const chatB = { id: 'chatB' } as Session;
    await rerenderBody('context', personaCtx(chatB, onSessionUpdated)); // человек ушёл в B
    await act(async () => { h.pending[0].resolve({ id: 'chatA', personaId: 'per-new' }); await flush(); });
    expect(onSessionUpdated).not.toHaveBeenCalled();      // чат B цел
  });

  // Замок per-bodyKey (вердикт 8ad121f7): слот busy был ЕДИНСТВЕННЫМ на инстанс —
  // пока запрос в чате A в полёте, тап в чате B молча терялся
  it('замок по ключу: висящий ключ A не запирает ключ B, повтор A — схлопнут', () => {
    const r = S.createSessionRace();
    expect(r.tryBegin('A|persona')).toBe(true);
    expect(r.tryBegin('B|persona')).toBe(true);   // другой чат — проходит
    expect(r.tryBegin('A|persona')).toBe(false);  // двойной тап в A — схлопнут
    r.end('A|persona');
    expect(r.tryBegin('A|persona')).toBe(true);   // после end A свободен
  });

  it('A в полёте → ушли в B → тап: в B ровно 1 запрос, не молчаливый no-op', async () => {
    h.mode = 'pending';
    await renderBody('context', personaCtx(personalChatWithPersona, vi.fn()));
    await click(q('[data-persona-row="per-new"]')!);          // запрос в A в полёте
    const chatB = { id: 'chatB' } as Session;
    const onSessionUpdated = vi.fn();
    await rerenderBody('context', personaCtx(chatB, onSessionUpdated));
    await click(q('[data-persona-row="per-new"]')!);          // тап в B
    // B отправил ровно один запрос — и ни одного молчаливого выхода
    expect(h.calls.filter(c => c.startsWith('chat:chatB'))).toEqual(['chat:chatB:per-new']);
    // Ответ B разрешается и применяется в B
    await act(async () => { h.pending[1].resolve({ id: 'chatB', personaId: 'per-new' }); await flush(); });
    expect(onSessionUpdated).toHaveBeenCalledTimes(1);
  });

  it('зависший запрос A не блокирует B: тап в B уходит и применяется', async () => {
    h.mode = 'pending';
    const onSessionUpdated = vi.fn();
    await renderBody('context', personaCtx(personalChatWithPersona, vi.fn()));
    await click(q('[data-persona-row="per-new"]')!);          // A: запрос висит (finally не наступил)
    const chatB = { id: 'chatB' } as Session;
    await rerenderBody('context', personaCtx(chatB, onSessionUpdated));
    await click(q('[data-persona-row="per-new"]')!);          // B не ждёт зависший A
    await act(async () => { h.pending[1].resolve({ id: 'chatB', personaId: 'per-new' }); await flush(); });
    expect(h.calls).toEqual(['chat:chatA:per-new', 'chat:chatB:per-new']);
    expect(onSessionUpdated).toHaveBeenCalledTimes(1);
  });

  it('отказ сохраняет выбор и ввод, причина показана', async () => {
    h.mode = 'error';
    const onSessionUpdated = vi.fn();
    await renderBody('context', personaCtx(personalChatWithPersona, onSessionUpdated));
    await typeIn(q('input')!, 'а');
    await click(q('[data-persona-row="per-new"]')!);
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0][1]).toBe('Сервер отказал');
    expect(onSessionUpdated).not.toHaveBeenCalled();
    // Ввод и прежний выбор на месте
    expect((q('input') as HTMLInputElement).value).toBe('а');
    expect(q('[data-persona-row="per-old"]')!.getAttribute('aria-pressed')).toBe('true');
  });
});

// ── c4: счётчики и секции (переиспользование useSessionPanels) ──
describe('счётчики и секции сессионных панелей', () => {
  it('sessionCounters: конечное состояние после полного набора артефактов', () => {
    const c = sessionCounters(fullArtifacts());
    expect(c).toEqual({ plansCount: 2, pendingApprovals: 1, runningAgents: 1 });
    // Пустой набор — нули, а не прошлые значения
    expect(sessionCounters(arts())).toEqual({ plansCount: 0, pendingApprovals: 0, runningAgents: 0 });
  });

  it('sessionSections: три секции, context — только при персоне', () => {
    const sections = sessionSections(fullArtifacts(), { personaId: 'per-old', sessionId: 'sessP', projectId: 'pPrj' });
    expect(Object.keys(sections)).toEqual(['plan', 'agents', 'context']);
    expect(sections.plan).toBeTruthy();
    expect(sections.agents).toBeTruthy();
    // Без персоны контекст — пустой стейт, не элемент персоны
    const noPersona = sessionSections(fullArtifacts(), { personaId: null, sessionId: 'chatA' });
    expect(noPersona.context).toBeTruthy();
  });
});