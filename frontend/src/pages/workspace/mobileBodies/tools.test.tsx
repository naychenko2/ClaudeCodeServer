// M2-W2O · инструменты на мобиле (тело tools.tsx):
//  • skillCall (c1): из двух одноимённых навыков разных источников — разные цели
//    по ключу «проект+источник+имя», выбор точный; поиск; детали с параметрами;
//    разрешённая настройка «скрыт в проекте» сохраняется; вызов из «Команд» —
//    ровно 1 invoke; недопущенный навык — 0 целей, 0 запросов, 0 вызовов.
//  • termExit/serviceExit (c2): клавиша и вставка — по 1 отправке выбранному
//    терминалу; журнал соответствует id сервиса (joinPreviewLog по id, чужие
//    строки не рисуются, ANSI срезан); назад, закрытие и смена проекта — 0
//    остановок; явная остановка — 1 вызов, двойной тап — 1.
//  • toolReason (c3): «нужен вход» / «нет ключа» / недоступность агента
//    различимы; при запрете и офлайне — плашка причины и 0 запусков терминала
//    и сервиса (тело не монтируется).
//  • toolsRace (c4): замок по (проект, id, действию) — двойной тап 1 действие;
//    A→B с поздним A — 0 чужих строк (журнал) и 0 чужих тостов (завершение);
//    отказ — тост с причиной, ввод и выбор не теряются, автоповтора нет.
// Окружение — node + linkedom, как у соседей session.test.tsx / ServicesMobile.test.tsx:
// api, toast, terminalSignalr, signalr, TerminalView — управляемые моки.
// Мутации (в копии scripts/mutation-copy.sh):
//  • tools.tsx: в ServiceJournal у .then убрать сверку поколения (alive()) →
//    краснеет «A→B с поздним A — 0 чужих строк журнала»;
//  • tools.tsx: в ToolsServiceBodyInner у закрытия вызвать stop вместо onClose →
//    краснеют «закрытие и уход — 0 остановок, подписки сняты» и мутационная
//    проба «смена проекта под сервисом — 0 остановок».
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import type { Project, ProjectService, SkillsData } from '../../../types';
import type { TerminalInfo } from '../../../lib/terminalSignalr';
import type { ToolsTerminalBodyProps, ToolsServiceBodyProps } from './tools';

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
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/', hash: '', protocol: 'http:' },
  history: { back: () => {} },
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// Без этого стаба (приём ChatList.mobileSearchScope.test) onChange у controlled-инпута
// в linkedom не срабатывает вовсе
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('CustomEvent', win.CustomEvent);

// Состояние моков и стабов: всё управляется тестом, журнал вызовов копится
const h = vi.hoisted(() => {
  const lsStore = new Map<string, string>();
  return {
    lsStore,
    clipboard: { mode: 'ok' as 'ok' | 'fail', text: '' },
    skills: {
      mode: 'ok' as 'ok' | 'fail',
      calls: 0,
      data: null as unknown,
    },
    send: { calls: [] as { id: string; data: string }[] },
    termViews: [] as { terminalId: string }[],
    startCalls: [] as string[],
    pendingStart: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
    stopCalls: [] as string[],
    pendingStop: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
    closeTerminal: 0,
    closeService: 0,
    selectCalls: [] as (string | null)[],
    createCalls: 0,
    refreshCalls: 0,
    invokes: [] as string[],
    onChangedCalls: 0,
    join: {
      mode: 'ok' as 'ok' | 'pending',
      calls: [] as { projectId: string; serviceId: string }[],
      buffers: new Map<string, string | null>(),
      pending: new Map<string, { resolve: (v: string | null) => void; reject: (e: unknown) => void }>(),
    },
    leave: [] as string[],
    previewHandlers: [] as ((msg: unknown) => void)[],
    toasts: [] as unknown[][],
  };
});

vi.stubGlobal('navigator', {
  language: 'ru-RU',
  onLine: true,
  userAgent: 'node',
  clipboard: {
    readText: () => h.clipboard.mode === 'fail'
      ? Promise.reject(new Error('буфер запрещён'))
      : Promise.resolve(h.clipboard.text),
  },
});
// localStorage с key()/length: стор skillsMute перечитывает хранилище итерацией
vi.stubGlobal('localStorage', {
  getItem: (k: string) => h.lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => { h.lsStore.set(k, String(v)); },
  removeItem: (k: string) => { h.lsStore.delete(k); },
  clear: () => h.lsStore.clear(),
  key: (i: number) => [...h.lsStore.keys()][i] ?? null,
  get length() { return h.lsStore.size; },
});
vi.stubGlobal('sessionStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
});
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// api.skills.list — управляемый: ok (данные из h.skills.data) / fail
vi.mock('../../../lib/api', () => ({
  api: {
    skills: {
      list: vi.fn(() => {
        h.skills.calls++;
        if (h.skills.mode === 'fail') return Promise.reject(new Error('агент не ответил'));
        return Promise.resolve(h.skills.data);
      }),
    },
  },
}));
vi.mock('../../../lib/toast', () => ({
  showToast: (...args: unknown[]) => { h.toasts.push(args); },
}));
vi.mock('../../../lib/terminalSignalr', () => ({
  sendTerminalInput: vi.fn((id: string, data: string) => {
    h.send.calls.push({ id, data });
    return Promise.resolve();
  }),
}));
// xterm в node не живёт: экран терминала — записывающая заглушка (терминал
// монтируется под выбранный id)
vi.mock('../../../components/terminal/TerminalView', () => ({
  TerminalView: (props: { terminalId: string }) => {
    h.termViews.push({ terminalId: props.terminalId });
    return null;
  },
}));
// Журнал сервиса: буфер — ответ joinPreviewLog (ok — из карты, pending — висит
// до resolve теста), live-строки приходят через перехваченный onPreviewMessage
vi.mock('../../../lib/signalr', () => ({
  joinPreviewLog: vi.fn((projectId: string, serviceId: string) => {
    h.join.calls.push({ projectId, serviceId });
    if (h.join.mode === 'pending') {
      return new Promise<string | null>((resolve, reject) => {
        h.join.pending.set(serviceId, { resolve, reject });
      });
    }
    return Promise.resolve(h.join.buffers.get(serviceId) ?? null);
  }),
  leavePreviewLog: vi.fn((_projectId: string, serviceId: string) => {
    h.leave.push(serviceId);
    return Promise.resolve();
  }),
  onPreviewMessage: vi.fn((_projectId: string, handler: (msg: unknown) => void) => {
    h.previewHandlers.push(handler);
    return () => {
      const i = h.previewHandlers.indexOf(handler);
      if (i >= 0) h.previewHandlers.splice(i, 1);
    };
  }),
}));

// React и модуль под тестом импортируются ПОСЛЕ стабов (react-dom меряет DOM
// на загрузке); skillsMute — настоящий стор помера, чтобы проверка «настройка
// сохранена» читала тот же стор, что и тело
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const T = await import('./tools');
const SM = await import('../../../lib/skillsMute');

// ── Фикстуры ───────────────────────────────────────────────────────────────────

// Два одноимённых навыка разных источников (проектный и глобальный deploy) +
// третий для поиска — ключ адаптера обязан их не смешивать
function skillsData(): SkillsData {
  return {
    agents: [],
    workflows: [],
    plugins: [],
    skills: [
      { name: 'deploy', description: 'Глобальное развёртывание', argumentHint: '[env]', filePath: '/home/u/.claude/skills/deploy.md' },
      { name: 'lint', description: 'Проверка линтером', filePath: '/home/u/.claude/skills/lint.md' },
    ],
    projectSkills: [
      { name: 'deploy', description: 'Проектное развёртывание', filePath: '/p/.claude/skills/deploy.md' },
    ],
  };
}

function term(id: string, name: string, projectId = 'pT'): TerminalInfo {
  return { id, projectId, name, status: 'running', shell: '/bin/bash', pty: true };
}

function svc(id: string, status: string, over: Partial<ProjectService> = {}): ProjectService {
  return {
    id, name: `Сервис ${id}`, source: 'dotnet', command: 'dotnet', args: ['run'],
    cwd: null, suggestedPort: 5000, autoPort: false, saved: false,
    status, runningPort: null, error: null, ...over,
  };
}

const gateOn = { allowed: true, agentOnline: true };
const gateBanned = { allowed: false, agentOnline: true, reason: 'Матрица запретила' };
const gateOffline = { allowed: true, agentOnline: false, offlineReason: 'Устройство проекта не в сети' };

let root: Root | null = null;

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

async function mount(el: ReactElement) {
  if (root) { act(() => { root!.unmount(); }); root = null; doc.body.innerHTML = ''; }
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root!.render(el); await flush(); });
}

async function rerender(el: ReactElement) {
  await act(async () => { root!.render(el); await flush(); });
}

const q = <E extends HTMLElement = HTMLElement>(sel: string) => doc.querySelector(sel) as E | null;
const textOf = (sel: string) => q(sel)?.textContent ?? '';
const bodyText = () => doc.body.textContent ?? '';

async function click(el: HTMLElement | null) {
  expect(el, 'цель клика найдена в DOM').toBeTruthy();
  await act(async () => { el!.click(); await flush(); });
}

// Отложенный resolve/reject моков — внутри act: ответ тянет за собой перерисовку
async function settle(fn: () => void) {
  await act(async () => { fn(); await flush(); });
}

// Ввод в controlled-поле: сеттер прототипа, а не el.value (приём session.test)
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); await flush(); });
}

// Live-строка журнала: доставляется всем активным подписчикам (у ушедшего
// сервиса подписки уже нет — контракт «снять подписки при уходе»)
async function deliver(msg: unknown) {
  await act(async () => {
    for (const fn of [...h.previewHandlers]) (fn as (m: unknown) => void)(msg);
    await flush();
  });
}

beforeEach(() => {
  h.skills.mode = 'ok';
  h.skills.calls = 0;
  h.skills.data = skillsData();
  h.clipboard.mode = 'ok';
  h.clipboard.text = '';
  h.send.calls = [];
  h.termViews = [];
  h.startCalls = [];
  h.pendingStart.clear();
  h.stopCalls = [];
  h.pendingStop.clear();
  h.closeTerminal = 0;
  h.closeService = 0;
  h.selectCalls = [];
  h.createCalls = 0;
  h.refreshCalls = 0;
  h.invokes = [];
  h.onChangedCalls = 0;
  h.join.mode = 'ok';
  h.join.calls = [];
  h.join.buffers.clear();
  h.join.pending.clear();
  h.leave = [];
  h.previewHandlers = [];
  h.toasts = [];
  h.lsStore.clear();
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

// ── c1: skillCall — вызов навыка из «Команд» ──────────────────────────────────

describe('skillCall', () => {
  it('адаптер: одноимённые навыки разных источников — разные цели, выбор по ключу точный', () => {
    const data = skillsData();
    const targets = T.skillCallTargets('p1', data, true);
    // Порядок источников прежний: проектные, глобальные, workflow, плагины
    expect(targets.map(t => t.key)).toEqual(['p1|project:deploy', 'p1|global:deploy', 'p1|global:lint']);
    // Из двух одноимённых deploy выбирается нужный по ключу «проект+источник+имя»
    const pick = T.skillCallTarget(targets, 'p1|global:deploy');
    expect(pick?.source).toBe('global');
    expect(pick?.skill.description).toBe('Глобальное развёртывание');
    // Чужой ключ и null — цели нет: отката на первую цель нет
    expect(T.skillCallTarget(targets, 'p1|nope:x')).toBeNull();
    expect(T.skillCallTarget(targets, null)).toBeNull();
  });

  it('адаптер: недопущенный навык — 0 целей и 0 вызовов', () => {
    const targets0 = T.skillCallTargets('p1', skillsData(), false);
    expect(targets0).toHaveLength(0);
    const invoke = vi.fn();
    // Допуск отозван: invoke не зовётся даже по валидной цели
    const valid = T.skillCallTarget(T.skillCallTargets('p1', skillsData(), true), 'p1|project:deploy');
    expect(T.skillCall(valid, { allowed: false, invoke })).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(0);
    // Пустая цель — 0 вызовов даже по допуску
    expect(T.skillCall(null, { allowed: true, invoke })).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(0);
    // По допуску — ровно один вызов
    expect(T.skillCall(valid, { allowed: true, invoke })).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('поиск: имя (с «/» и без) и описание', () => {
    const targets = T.skillCallTargets('p1', skillsData(), true);
    expect(T.skillSearch(targets, 'dep').map(t => t.skill.name)).toEqual(['deploy', 'deploy']);
    expect(T.skillSearch(targets, '/dep')).toHaveLength(2);
    expect(T.skillSearch(targets, 'развёртывание')).toHaveLength(2);
    expect(T.skillSearch(targets, 'lint')).toHaveLength(1);
    expect(T.skillSearch(targets, '')).toHaveLength(3);
    expect(T.skillSearch(targets, 'нет-такого')).toHaveLength(0);
  });

  it('тело: детали, разрешённая настройка и вызов из «Команд» — 1 invoke', async () => {
    await mount(createElement(T.ToolsSkillsBody, {
      projectId: 'pSk1',
      gate: gateOn,
      invoke: (t: { key: string }) => { h.invokes.push(t.key); },
      onChanged: () => { h.onChangedCalls++; },
    }));
    // Список загружен, состав перечитан — onChanged соседу отдан
    expect(h.skills.calls).toBe(1);
    expect(h.onChangedCalls).toBe(1);
    // Поиск: два deploy, lint отфильтрован
    await typeIn(q('input[placeholder="Поиск навыка"]') as HTMLInputElement, 'dep');
    expect(q('[data-testid="skill-row-pSk1|project:deploy"]')).toBeTruthy();
    expect(q('[data-testid="skill-row-pSk1|global:deploy"]')).toBeTruthy();
    expect(q('[data-testid="skill-row-pSk1|global:lint"]')).toBeNull();
    // Детали глобального навыка: описание, параметры, файл
    await click(q('[data-testid="skill-row-pSk1|global:deploy"]'));
    expect(q('[data-testid="skill-detail"]')).toBeTruthy();
    expect(textOf('[data-testid="skill-detail"]')).toContain('Глобальное развёртывание');
    expect(textOf('[data-testid="skill-detail"]')).toContain('[env]');
    expect(textOf('[data-testid="skill-detail"]')).toContain('/home/u/.claude/skills/deploy.md');
    // Разрешённая настройка «скрыт в проекте» сохраняется (стор skillsMute)
    expect(SM.isSkillMuted('pSk1', 'deploy')).toBe(false);
    await click(q('[role="switch"][aria-label="deploy в проекте"]'));
    expect(SM.isSkillMuted('pSk1', 'deploy')).toBe(true);
    // Вызов из «Команд»: ровно один invoke по точному ключу, детали закрываются
    await click(q('[data-testid="skill-call"]'));
    expect(h.invokes).toEqual(['pSk1|global:deploy']);
    expect(q('[data-testid="skill-detail"]')).toBeNull();
  });

  it('тело: при запрете и офлайне — плашка, 0 запросов и 0 вызовов', async () => {
    await mount(createElement(T.ToolsSkillsBody, {
      projectId: 'pSk2', gate: gateBanned,
      invoke: (t: { key: string }) => { h.invokes.push(t.key); },
    }));
    expect(q('[data-capability-gate="skills"]')).toBeTruthy();
    expect(bodyText()).toContain('Матрица запретила');
    // Тело не смонтировано: списка не запросили, вызова нет
    expect(h.skills.calls).toBe(0);
    expect(h.invokes).toHaveLength(0);
    expect(q('[data-testid="skill-call"]')).toBeNull();

    await mount(createElement(T.ToolsSkillsBody, {
      projectId: 'pSk2', gate: gateOffline,
      invoke: (t: { key: string }) => { h.invokes.push(t.key); },
    }));
    expect(q('[data-capability-gate="skills"]')).toBeTruthy();
    expect(bodyText()).toContain('Устройство проекта не в сети');
    expect(h.skills.calls).toBe(0);
    expect(h.invokes).toHaveLength(0);
  });
});

// ── c2: termExit — терминал: клавиши, вставка, уход без остановки ─────────────

function termProps(over: Partial<ToolsTerminalBodyProps> = {}) {
  return {
    projectId: 'pT',
    terminals: [term('t1', 'Bash'), term('t2', 'Build')],
    activeTerminalId: 't2' as string | null,
    gate: gateOn,
    onSelect: (id: string | null) => { h.selectCalls.push(id); },
    onCreate: () => { h.createCalls++; },
    onStop: (id: string) => {
      h.stopCalls.push(id);
      return new Promise((resolve, reject) => {
        h.pendingStop.set(h.stopCalls.length - 1, { resolve, reject });
      });
    },
    onClose: () => { h.closeTerminal++; },
    ...over,
  };
}

describe('termExit', () => {
  it('клавиша и вставка — по 1 отправке выбранному терминалу', async () => {
    await mount(createElement(T.ToolsTerminalBody, termProps()));
    // Экран смонтирован под выбранным терминалом (active t2)
    expect(h.termViews.at(-1)?.terminalId).toBe('t2');
    // Клавиша Esc — ровно один ввод выбранному терминалу
    await click(q('[data-testid="term-key-Esc"]'));
    expect(h.send.calls).toEqual([{ id: 't2', data: '\x1b' }]);
    // Вставка — буфер в выбранный терминал, один вызов
    h.clipboard.text = 'echo hi\n';
    await click(q('[data-testid="term-paste"]'));
    expect(h.send.calls).toHaveLength(2);
    expect(h.send.calls[1]).toEqual({ id: 't2', data: 'echo hi\n' });
  });

  it('выбор другого терминала — ввод уходит новому', async () => {
    await mount(createElement(T.ToolsTerminalBody, termProps()));
    await rerender(createElement(T.ToolsTerminalBody, termProps({ activeTerminalId: 't1' })));
    expect(h.termViews.at(-1)?.terminalId).toBe('t1');
    await click(q('[data-testid="term-key-Tab"]'));
    expect(h.send.calls).toEqual([{ id: 't1', data: '\t' }]);
  });

  it('закрытие, уход и смена проекта — 0 остановок', async () => {
    await mount(createElement(T.ToolsTerminalBody, termProps()));
    // Закрытие экрана: onClose, процесс продолжает работать
    await click(q('button[aria-label="Закрыть терминал"]'));
    expect(h.closeTerminal).toBe(1);
    expect(h.stopCalls).toHaveLength(0);
    // Уход (размонтирование тела) — остановок нет
    act(() => { root?.unmount(); });
    expect(h.stopCalls).toHaveLength(0);
    // Смена проекта (новое тело под другой проект) — остановок нет
    root = null;
    await mount(createElement(T.ToolsTerminalBody, termProps({ projectId: 'pOther', terminals: [] })));
    expect(h.stopCalls).toHaveLength(0);
  });

  it('явная остановка — 1 вызов; двойной тап — 1; отказ — тост и замок снят', async () => {
    await mount(createElement(T.ToolsTerminalBody, termProps()));
    const stopBtn = () => q('button[aria-label="Остановить терминал: Build"]');
    await click(stopBtn());
    expect(h.stopCalls).toEqual(['t2']);
    // Двойной тап в полёте запроса — второй не шлётся (замок по id и действию)
    await click(stopBtn());
    expect(h.stopCalls).toHaveLength(1);
    // Отказ: тост с причиной, автоповтора нет (повтор — только явным тапом)
    await settle(() => { h.pendingStop.get(0)!.reject(new Error('терминал закрыт')); });
    expect(h.toasts.length).toBeGreaterThanOrEqual(1);
    expect(h.toasts.at(-1)).toContain('терминал закрыт');
    expect(h.stopCalls).toHaveLength(1);
    // Замок снят: явный повтор проходит
    await click(stopBtn());
    expect(h.stopCalls).toHaveLength(2);
  });
});

// ── c2: serviceExit — сервис: состояние, журнал, уход без остановки ───────────

function svcProps(over: Partial<ToolsServiceBodyProps> = {}) {
  return {
    projectId: 'pSv',
    service: svc('A', 'started'),
    loading: false,
    error: null,
    gate: gateOn,
    onStart: (s: ProjectService) => {
      h.startCalls.push(s.id);
      return new Promise((resolve, reject) => {
        h.pendingStart.set(h.startCalls.length - 1, { resolve, reject });
      });
    },
    onStop: (id: string) => {
      h.stopCalls.push(id);
      return new Promise((resolve, reject) => {
        h.pendingStop.set(h.stopCalls.length - 1, { resolve, reject });
      });
    },
    onRefresh: () => { h.refreshCalls++; },
    onClose: () => { h.closeService++; },
    ...over,
  };
}

describe('serviceExit', () => {
  it('журнал соответствует id сервиса: буфер, живые строки, чужие — отсечены, ANSI срезан', async () => {
    h.join.buffers.set('A', '\x1b[32mзеленый\x1b[0m\n');
    await mount(createElement(T.ToolsServiceBody, svcProps()));
    // Подписка ушла по id выбранного сервиса
    expect(h.join.calls).toEqual([{ projectId: 'pSv', serviceId: 'A' }]);
    const journal = () => textOf('[data-testid="service-journal"]');
    // Буфер в журнале, ANSI-коды цветов срезаны — текст читаемый
    expect(journal()).toContain('зеленый');
    expect(journal()).not.toContain('\x1b');
    // Живая строка ЭТОГО сервиса — дорисовывается
    await deliver({ type: 'preview_log', serviceId: 'A', data: 'живая-A\n' });
    expect(journal()).toContain('живая-A');
    // Строка ДРУГОГО сервиса — не рисуется
    await deliver({ type: 'preview_log', serviceId: 'other', data: 'чужая\n' });
    expect(journal()).not.toContain('чужая');
  });

  it('живые строки — ANSI из рассылки срезан, строка видна', async () => {
    h.join.buffers.set('A', 'buf\n');
    await mount(createElement(T.ToolsServiceBody, svcProps()));
    const journal = () => textOf('[data-testid="service-journal"]');
    // Бэкенд шлёт ОДИН И ТОТ ЖЕ сырой вывод и в буфер, и в рассылку: при
    // цветном выводе сервиса (FORCE_COLOR/--color) живая строка приходит с
    // escape-кодами — на экране они не должны появляться (мобильный <pre>
    // коды не интерпретирует, в отличие от xterm на десктопе)
    await deliver({ type: 'preview_log', serviceId: 'A', data: '\x1b[32mзеленый запуск\x1b[0m\n' });
    // Буфер на месте, живая строка видна и читаема
    expect(journal()).toContain('buf');
    expect(journal()).toContain('зеленый запуск');
    // На экране журнала нет escape-последовательностей
    expect(journal()).not.toContain('\x1b');
  });

  it('закрытие и уход — 0 остановок, подписки сняты', async () => {
    h.join.buffers.set('A', 'buf\n');
    await mount(createElement(T.ToolsServiceBody, svcProps()));
    // Закрытие экрана: onClose, сервис продолжает работать
    await click(q('button[aria-label="Закрыть сервис"]'));
    expect(h.closeService).toBe(1);
    expect(h.stopCalls).toHaveLength(0);
    // Уход: leavePreviewLog (подписки сняты при уходе), остановок нет
    act(() => { root?.unmount(); });
    expect(h.leave).toContain('A');
    expect(h.stopCalls).toHaveLength(0);
  });

  it('явная остановка — 1 вызов; двойной тап — 1', async () => {
    await mount(createElement(T.ToolsServiceBody, svcProps({ service: svc('A', 'started') })));
    const stopBtn = () => q('[data-testid="service-stop"]');
    await click(stopBtn());
    expect(h.stopCalls).toEqual(['A']);
    await click(stopBtn());
    expect(h.stopCalls).toHaveLength(1);
    await settle(() => { h.pendingStop.get(0)!.resolve(undefined); });
    // После ответа замок снят
    await click(stopBtn());
    expect(h.stopCalls).toHaveLength(2);
  });

  it('A→B с поздним A — 0 чужих строк журнала', async () => {
    h.join.mode = 'pending';
    await mount(createElement(T.ToolsServiceBody, svcProps({ service: svc('A', 'started') })));
    // Смена сервиса: журнал B запрашивается своим id
    await rerender(createElement(T.ToolsServiceBody, svcProps({ service: svc('B', 'started', { name: 'Сервис B' }) })));
    expect(h.join.calls).toEqual([
      { projectId: 'pSv', serviceId: 'A' },
      { projectId: 'pSv', serviceId: 'B' },
    ]);
    // Ответ B пришёл сразу, ответ A — запоздалый (после смены)
    await settle(() => { h.join.pending.get('B')!.resolve('buf-B\n'); });
    expect(textOf('[data-testid="service-journal"]')).toContain('buf-B');
    await settle(() => { h.join.pending.get('A')!.resolve('buf-A\n'); });
    const journal = textOf('[data-testid="service-journal"]');
    // Поздний A не меняет вид B: ни буфер, ни живые строки ушедшего сервиса
    expect(journal).toContain('buf-B');
    expect(journal).not.toContain('buf-A');
    await deliver({ type: 'preview_log', serviceId: 'A', data: 'поздняя-A\n' });
    expect(textOf('[data-testid="service-journal"]')).not.toContain('поздняя-A');
    // Подписка ушедшего сервиса снята (leave при уходе с A)
    expect(h.leave).toContain('A');
  });

  it('отказ запуска — тост с причиной, выбор не теряется, автоповтора нет', async () => {
    const onStart = (s: ProjectService) => {
      h.startCalls.push(s.id);
      return Promise.reject(new Error('порт занят'));
    };
    await mount(createElement(T.ToolsServiceBody, svcProps({
      service: svc('A', 'error', { error: 'запуск упал' }), onStart,
    })));
    await click(q('[data-testid="service-start"]'));
    expect(h.startCalls).toEqual(['A']);
    // Отказ показан с причиной; автоповтора нет (без нового тапа вызовов больше нет)
    expect(h.toasts.at(-1)).toContain('порт занят');
    expect(h.startCalls).toHaveLength(1);
    // Тело на месте: сервис и выбор не потеряны, ошибка запуска видна
    expect(q('[data-testid="tools-service"]')).toBeTruthy();
    expect(bodyText()).toContain('запуск упал');
    // Ручной повтор возможен (замок снят отказом)
    await click(q('[data-testid="service-start"]'));
    expect(h.startCalls).toHaveLength(2);
  });
});

// ── c3: toolReason — причины отказа подключений ────────────────────────────────

describe('toolReason', () => {
  it('mcpToolReason: «нужен вход», «нет ключа» и готовность различимы', () => {
    // oauth2 без токена — «нужен вход»; с токенами — готов
    expect(T.mcpToolReason({ kind: 'oauth2', hasSecret: true, hasTokens: false })).toBe('нужен вход');
    expect(T.mcpToolReason({ kind: 'oauth2', hasSecret: true, hasTokens: true })).toBeNull();
    // apikey/bearer без секрета — «нет ключа»
    expect(T.mcpToolReason({ kind: 'apikey', hasSecret: false, hasTokens: false })).toBe('нет ключа');
    expect(T.mcpToolReason({ kind: 'bearer', hasSecret: false, hasTokens: false })).toBe('нет ключа');
    expect(T.mcpToolReason({ kind: 'apikey', hasSecret: true, hasTokens: false })).toBeNull();
    // без auth, но статус пробы — needs-auth → «нужен вход» (встроенным так говорит бэк)
    expect(T.mcpToolReason({ kind: 'none', hasSecret: false, hasTokens: false }, { status: 'needs-auth' })).toBe('нужен вход');
    expect(T.mcpToolReason({ kind: 'none', hasSecret: false, hasTokens: false }, { status: 'connected' })).toBeNull();
    expect(T.mcpToolReason({ kind: 'none', hasSecret: false, hasTokens: false }, null)).toBeNull();
  });

  it('гейт запуска: запрет и офлайн различимы, 0 запусков', () => {
    expect(T.toolsLaunchAllowed({ allowed: true, agentOnline: true })).toBe(true);
    expect(T.toolsLaunchAllowed({ allowed: false, agentOnline: true })).toBe(false);
    expect(T.toolsLaunchAllowed({ allowed: true, agentOnline: false })).toBe(false);
    // Офлайн агента — своя причина, отличная от запрета матрицы
    expect(T.toolsGateReason({ allowed: true, agentOnline: false })).toBe('Устройство проекта не в сети');
    expect(T.toolsGateReason({ allowed: true, agentOnline: false, offlineReason: 'Своя причина' })).toBe('Своя причина');
    expect(T.toolsGateReason({ allowed: false, agentOnline: true })).toBe('Раздел недоступен для этого проекта');
    expect(T.toolsGateReason({ allowed: false, agentOnline: true, reason: 'Матрица' })).toBe('Матрица');
    expect(T.toolsGateReason({ allowed: true, agentOnline: true })).toBeNull();
    // Гейт из проекта: устройство не в сети / готово / серверный проект (устройства нет)
    const offlineProject = { id: 'pD', device: { online: false } } as unknown as Project;
    const okProject = { id: 'pD', device: { online: true, harnessReady: true } } as unknown as Project;
    const serverProject = { id: 'pS' } as unknown as Project;
    expect(T.toolsGateFromProject(offlineProject, true).agentOnline).toBe(false);
    expect(T.toolsGateFromProject(okProject, true).agentOnline).toBe(true);
    expect(T.toolsGateFromProject(serverProject, true).agentOnline).toBe(true);
  });

  it('тела при запрете и офлайне: плашка причины, 0 запусков терминала и сервиса', async () => {
    // Сервис: запрет матрицы — тело не смонтировано, кнопок запуска нет
    await mount(createElement(T.ToolsServiceBody, svcProps({ gate: gateBanned })));
    expect(q('[data-capability-gate="preview"]')).toBeTruthy();
    expect(bodyText()).toContain('Матрица запретила');
    expect(q('[data-testid="service-start"]')).toBeNull();
    expect(q('[data-testid="service-stop"]')).toBeNull();
    expect(h.startCalls).toHaveLength(0);
    expect(h.stopCalls).toHaveLength(0);
    // Терминал: агент офлайн — плашка с причиной офлайна, 0 запусков и 0 вводов
    await mount(createElement(T.ToolsTerminalBody, termProps({ gate: gateOffline })));
    expect(q('[data-capability-gate="terminal"]')).toBeTruthy();
    expect(bodyText()).toContain('Устройство проекта не в сети');
    expect(q('[data-testid="term-paste"]')).toBeNull();
    expect(h.createCalls).toBe(0);
    expect(h.send.calls).toHaveLength(0);
    expect(h.stopCalls).toHaveLength(0);
  });
});

// ── c4: toolsRace — замок и поколение ──────────────────────────────────────────

describe('toolsRace', () => {
  it('unit: замок по проекту, id и действию; старое поколение не меняет новое', () => {
    const race = T.createToolsRace();
    race.enter('p1', 'a');
    // Двойной тап одного действия: второй begin не получает поколение
    const g1 = race.begin('p1', 'a', 'stop');
    expect(g1).not.toBeNull();
    expect(race.begin('p1', 'a', 'stop')).toBeNull();
    // Другое действие тому же id — отдельный замок
    expect(race.begin('p1', 'a', 'start')).not.toBeNull();
    // apply потребляет операцию текущего поколения и снимает замок
    expect(race.apply(g1!, 'p1', 'a', 'stop')).toBe(true);
    expect(race.begin('p1', 'a', 'stop')).not.toBeNull();
    // Чужая область: begin по чужому id/проекту — null
    expect(race.begin('p1', 'zz', 'stop')).toBeNull();
    expect(race.begin('p2', 'a', 'stop')).toBeNull();
    // Смена области A→B: запоздалый apply A не применяется (B не тронут)
    race.enter('p1', 'b');
    const gA = race.begin('p1', 'b', 'stop');
    expect(gA).not.toBeNull();
    race.enter('p1', 'c');
    expect(race.apply(gA!, 'p1', 'b', 'stop')).toBe(false);
    // finish освобождает запись только своего поколения
    race.finish('p1', 'b', 'stop', gA!);
  });

  it('тело: двойной тап запуска — 1 действие; выбор и состояние не теряются', async () => {
    await mount(createElement(T.ToolsServiceBody, svcProps({ service: svc('A', 'stopped') })));
    // Запуск: двойной тап в полёте — один вызов
    await click(q('[data-testid="service-start"]'));
    await click(q('[data-testid="service-start"]'));
    expect(h.startCalls).toEqual(['A']);
    // Запуск не завершился — тело показывает тот же сервис, выбор не потерян
    expect(q('[data-testid="tools-service"]')).toBeTruthy();
    expect(bodyText()).toContain('Сервис A');
    await settle(() => { h.pendingStart.get(0)!.resolve(undefined); });
    // После ответа замок снят — повторный тап запускает снова
    await click(q('[data-testid="service-start"]'));
    expect(h.startCalls).toHaveLength(2);
  });
});

// ── мутационные пробы (c4): закрытие подменой остановки ───────────────────────

describe('закрытие без остановки (мутация «заменить закрытие остановкой»)', () => {
  it('смена проекта под сервисом — 0 остановок, подписки ушедшего сняты', async () => {
    h.join.buffers.set('A', 'buf-A\n');
    await mount(createElement(T.ToolsServiceBody, svcProps()));
    // Закрытие — не остановка: onClose, стопов нет
    await click(q('button[aria-label="Закрыть сервис"]'));
    expect(h.closeService).toBe(1);
    expect(h.stopCalls).toHaveLength(0);
    // Смена проекта: новое тело под другой проект и сервис — остановок нет
    await rerender(createElement(T.ToolsServiceBody, svcProps({
      projectId: 'pSv2', service: svc('B', 'started'),
    })));
    expect(h.stopCalls).toHaveLength(0);
    expect(h.leave).toContain('A');
  });
});