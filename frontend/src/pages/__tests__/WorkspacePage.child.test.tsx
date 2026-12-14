// Ф1f (ADR-041 ред. 8, решения 76–84): сторож детской поверхности на фронте.
// Живой рендер WorkspacePage с детскими props проверяет:
// 1) ребёнок со снимком → разрешённый набор ровно шесть ключей снимка (∩ набор экрана ∩
//    матрица проекта-предмета; 'chats' в наборе есть, но карточкой не становится — список
//    уроков постоянная колонка DesktopWorkspace); собранный объект child доходит до владельца раскладок: features/
//    feedKinds — из снимка, header — предмет открытого проекта с именами кураторов из
//    subject.viewers (подзадача ревью Ф1h), dock — предметы с ключом активного предмета;
//    плашка времени на месте;
// 2) ребёнок без снимка → «Нет связи» вместо взрослого набора: ноль панелей;
// 3) правила не приняты → ChildRulesOnboarding вместо работы с уроком;
// 4) время вышло → ChildTimeUpScreen вместо центра;
// 5) доработка ревью 1f80483c: отказ rules/start — ровно одна попытка и спокойный текст
//    с кнопкой (не кольцо запросов); взрослой обвязки (ProjectIntroCard, OwnerSettingsNotice)
//    на экране ребёнка нет, на взрослом — на месте;
// 6) Х-W4-30: ребёнок не зовёт лишние page-level опросы страницы (tasks-listAll/projects-list/
//    skills). tasks-listAll и skills — без [ChildAllowed] (403); projects-list — метка есть
//    (ProjectsController.cs:166-172), но эффект экрана ребёнку закрыт: опрос существует ради
//    взрослого онбординга (default-persona, «доступ отозван»), которого ребёнку не показывают.
//    Взрослый зовёт всё это как раньше.
//    Список сессий своего предмета — исключение: он [ChildAllowed] (e7021183e) и разрешён
//    ребёнку: и для открытия созданного урока (п.8), и для валидации восстановленного чата
//    при входе (доработка Х-W4-30, п.3 вердикта ревью).
// 7) Х-W4-34: то же для опросов внутри хуков и сторов: терминал-хаб /hubs/terminal (реальный
//    useProjectTerminals, мокнутый транспорт termSpy) и снимок сторожей GET /api/watchdogs
//    (реальный стор, спичка apiSpy) — ребёнку ни того, ни другого; взрослому — как раньше.
// 8) доработка Х-W4-30 (п.1-2 вердикта ревью): «Новый урок» ребёнка открывает созданный чат.
//    Цепочка реальна до конца: плашка активного предмета (настоящий ProjectRail в заглушке)
//    → кнопка → childApi.createLesson (мок) → pending-канал страницы → эффект-потребитель
//    (ребёнку не закрыт) → список чатов → новый чат активен.
// 9) Х-W4-75 (дефект a2aae946): на 360 ребёнку — только его поверхность и в рельсе
//    вкладок, и в шторке «Ещё» (тот же childWorkspaceKeys, что десктопной); взрослому
//    на 360 — та же рельса и шторка, что до правки.
// 10) Х-W4-80 (дефект fab7e418, факт 3(б)): разбор чата из адреса у ребёнка — тот же
//    pending-канал, что у взрослого: названный урок из списка открывается и виден в
//    списке открытым, сохранённый не показан никогда; чужой/несуществующий чат —
//    детское пустое состояние центра и детский текст отказа, не взрослый.
// 11) Г21 (дефект 8b747dfe): «Отмена» окна правил закрывает его на весь вход: тики статуса
//    той же фазы не поднимают ни окна, ни нового POST rules/start.
// 12) Г21 (дефект 188ec9ad): оверлей состояния ребёнка не накрывает меню аватара — слой
//    его обёртки выше слоя оверлея на 1280, 768 и 360.
// Открытый урок при входе — сохранённое состояние проекта (ws:<id>), когда адрес его не
// называет: начальный читатель канала у ребёнка общий с взрослым (Х-W4-80) — адрес с
// другим чатом гасит сохранённый до разрешения.
// Детские ручки (status/subjects/rulesStart) здесь — моки со своим результатом: их
// семантика проверяется их тестами (useChildStatus, api); важен разбор экрана по ним.
// DesktopWorkspace — записывающая заглушка: она рисует разрешённый набор (data-panel-key
// — только там, где у панели есть контент, как настоящий keyAvailable) и настоящую
// ChildLessonHeader из переданного child.header. Проводка внутри DesktopWorkspace →
// ChatPanel → Composer — предмет теста Ф1j (DesktopWorkspace.child.test.tsx); здесь —
// что владелец экрана собрал и передал правильно.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import type { AuthState, ChildSurface, Project, Session } from '../../types';
import type { ChildStatus } from '../../features/childMode/types';
import type { Me } from '../../features/account/types';
import { childSubjectCapabilities } from '../../lib/projectCapabilities';
import { clearMe, setMeFromServer } from '../../lib/defaultPersona';
import { setAllSubsystems, SUBSYSTEMS } from '../../lib/subsystems';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../../components/chat/__tests__/fakeDom';
import { __test as sessionsListTest } from '../../lib/sessionsList';
// Стор сторожей НЕ мокнут (Х-W4-34): он реальный — именно его первичный снимок проверяется
// на детском экране; импорт нужен для сброса модульного состояния между кейсами
import { __resetWatchdogPresence } from '../../lib/watchdogPresence';

// ── localStorage / sessionStorage: их читают модули при импорте (workspaceState,
//     panelStackState, taskFilters), до module-level кода теста ──
const { store, sstore } = vi.hoisted(() => {
  (globalThis as any).self = globalThis;
  const store = new Map<string, string>();
  const sstore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  return { store, sstore };
});

// ── Детские ручки: мок с управляемым результатом (их семантика — их тесты) ──
// rulesStartFail — отказ rules/start (доработка ревью 1f80483c): экран обязан
// сделать ровно одну попытку и дать спокойный текст, а не молотить сервер
const kid = vi.hoisted(() => ({
  status: null as unknown,
  subjects: [] as unknown[],
  rulesStartCalls: 0,
  rulesStartFail: false,
  // Г27: отказ с телом 409 ({code, message}) — та форма, что отдаёт бэк (Г23); экран обязан
  // показать причину, а не общий текст
  rulesStartReject: null as { status: number; code: string; message: string } | null,
  // Г27: ответ не приходит, пока его не разрешат — проверка поколения ответа start
  rulesStartHold: false,
  rulesStartPend: [] as { resolve: (v: unknown) => void; reject: (e: unknown) => void }[],
  createLessonCalls: 0,
}));
// Модуль «Архитектура» подключён — управляемый мок слотов (Х-W4-75): без него раздела
// «Архитектура» нет ни у кого и гейт шторки нечего проверять
const archSlots = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../features/childMode/useChildStatus', () => ({
  __esModule: true,
  useChildStatus: () => ({ status: kid.status, offline: false }),
}));
vi.mock('../../features/childMode/api', () => ({
  __esModule: true,
  childApi: {
    getSubjects: () => Promise.resolve(kid.subjects),
    // «Новый урок» (п.8): мок отдаёт новый id чата — его дальше ведёт страница (pending-канал)
    createLesson: () => { kid.createLessonCalls += 1; return Promise.resolve({ sessionId: 'chatNew' }); },
    // «Старые уроки» — ручка детской панели уроков: она нужна, когда она смонтирована
    // (мобильная ветка), в десктопной панель рисует заглушка DesktopWorkspace
    spaceChats: () => Promise.resolve({ chats: [] }),
    rulesStart: () => {
      kid.rulesStartCalls += 1;
      if (kid.rulesStartHold) {
        return new Promise((resolve, reject) => { kid.rulesStartPend.push({ resolve, reject }); });
      }
      if (kid.rulesStartReject) {
        // Форма отказа lib/offline.ts: httpErr.status + httpErr.body (тело 409 как есть)
        const e = new Error(kid.rulesStartReject.message) as Error & { status: number; body: { code: string; message: string } };
        e.status = kid.rulesStartReject.status;
        e.body = { code: kid.rulesStartReject.code, message: kid.rulesStartReject.message };
        return Promise.reject(e);
      }
      return kid.rulesStartFail
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ sessionId: 'r-rules' });
    },
    stopSignal: () => Promise.resolve({ accepted: true }),
  },
  // Живой ChildLessonHeader (через заглушку DesktopWorkspace) импортирует ручку аватара;
  // в графе она не зовётся (фикстура hasAvatar=false) — здесь только экспорт для связи модуля
  tutorAvatarUrl: () => '',
}));

// ── DesktopWorkspace: записывающая заглушка. Рисует разрешённый набор (только там,
//     где у панели есть контент — как настоящий keyAvailable), настоящий детский ряд
//     ProjectRail (его плашка — единственная точка создания урока, цепочка п.8) и настоящую
//     ChildLessonHeader из child.header ──
const dwPropsReg = vi.hoisted(() => [] as any[]);
vi.mock('../workspace/DesktopWorkspace', async () => {
  const React = await import('react');
  const { ChildLessonHeader } = await import('../../features/childMode/ChildLessonHeader');
  const { ProjectRail } = await import('../../features/projects/ProjectRail');
  return {
    DesktopWorkspace: (p: any) => {
      dwPropsReg.push(p);
      const keys = (p.allowedKeys ?? []).filter((k: string) => p.panels?.[k] !== undefined);
      return React.createElement('div', { 'data-testid': 'dw' }, [
        ...keys.map((k: string) => React.createElement('span', { 'data-panel-key': k })),
        // Ряд предмета — реальный ProjectRail: значки те же (data-child-subject), плюс
        // плашка активного предмета с кнопкой «Новый урок» (портал в body) — без неё
        // потребительская цепочка «Нового урока» (п.8) не проверялась бы вовсе
        p.child?.dock ? React.createElement(ProjectRail, { child: p.child.dock, side: 'left' }) : null,
        p.child?.header
          ? React.createElement(ChildLessonHeader, { subject: p.child.header.subject, viewers: p.child.header.viewers, title: 'Дроби' })
          : null,
      ]);
    },
    pageYieldsCenterToFile: () => false,
  };
});
// ── транспорт и тяжёлые сторы: no-op (тот же набор, что Ф1j и App.childGate) ──
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act, leaveProject: act, joinSession: act, leaveSession: act,
    joinUser: act, leaveUser: act, sendMessage: act, respondPermission: act,
    interruptSession: act, compactSession: act, answerQuestion: act, respondPlan: act,
    respondTeamPlan: act, respondTeamEscalation: act, setMode: act, resetConnection: act,
    joinPreviewLog: act, leavePreviewLog: act,
  };
});
const mockSessions = vi.hoisted(() => [] as unknown[]);
// Спичка взрослых page-level опросов (Х-W4-30): какие ручки реально позваны с экрана
const apiSpy = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../lib/api', () => {
  const deep = (val: any): any => {
    const fn: any = () => Promise.resolve(val ?? null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(val ?? null);
        return deep(val);
      },
      apply: () => Promise.resolve(val ?? null),
    });
  };
  const ns = (overrides: Record<string, () => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
      const o = overrides[prop as string];
      return o ?? (() => Promise.resolve(null));
    },
  });
  const spy = (name: string, val: any) => () => { apiSpy.calls.push(name); return Promise.resolve(val); };
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'sessions') return ns({ list: () => { apiSpy.calls.push('sessions.list'); return Promise.resolve(mockSessions); } });
      // backgroundTileUrl — синхронный генератор URL (CanvasBackdrop): без темы пустая строка
      // subjects.list — реестр тем проекта: его зовёт реальный SessionList, который
      // монтируется только в мобильной ветке (Х-W4-75 mounts на 360); в десктопной
      // его рисует заглушка DesktopWorkspace, поэтому мока раньше не требовалось
      if (prop === 'projects') return ns({ list: spy('projects.list', []), backgroundTileUrl: () => '', subjects: ns({ list: () => Promise.resolve([]) }) });
      if (prop === 'personas') return ns({ list: () => Promise.resolve([]) });
      if (prop === 'knowledge') return ns({ getStatus: () => Promise.resolve({ datasetId: null, documents: [], total: 0 }) });
      if (prop === 'tasks') return ns({ featuresIndex: () => Promise.resolve({ features: [], chats: {} }), getFeature: () => Promise.resolve(null), listAll: spy('tasks.listAll', []) });
      if (prop === 'skills') return ns({ list: spy('skills.list', null) });
      // Х-W4-34: снимок сторожей — реальный стор зовёт именно эту ручку (её отсутствие
      // в моке давало бы не «нет запроса», а падение fetchSnapshot в его catch)
      if (prop === 'watchdogs') return ns({ snapshot: spy('watchdogs.snapshot', { sessions: [], projects: [] }) });
      return deep(null);
    },
  });
  return { api, setGitSessionContext: () => {} };
});
vi.mock('../../lib/git', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/git')>();
  return {
    ...orig,
    useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }),
    ensureGit: () => Promise.resolve(),
    loadUnpushedLog: () => Promise.resolve([]), setActiveSessionForChangedBy: () => {},
  };
});
vi.mock('../../hooks/useExternalPreviewLinks', () => ({
  __esModule: true,
  useExternalPreviewLinksState: () => ({ enabled: false, links: [] }),
  ensureExternalPreviewLinks: () => {},
}));
// Х-W4-34: useProjectTerminals больше НЕ мокнут — хук реальный, мокнут только его транспорт
// (тот же образец, что WorkspacePage.draftReply.test.ts:82: в node относительный URL
// /hubs/terminal не резолвится). Спичка фиксирует реальные опросы хука: ребёнку — ни
// listTerminals (поднимает связь с хабом), ни подписки onTerminalMessage.
const termSpy = vi.hoisted(() => ({ list: 0, sub: 0 }));
vi.mock('../../lib/terminalSignalr', () => {
  const p = () => Promise.resolve(null);
  return {
    resetTerminalConnection: p,
    createTerminal: p,
    connectTerminal: p,
    // listTerminals → [] (реальный хук делает setTerminals(await listTerminals) — null роняет .find)
    listTerminals: () => { termSpy.list += 1; return Promise.resolve([]); },
    stopTerminal: p,
    renameTerminal: p,
    sendTerminalInput: p,
    resizeTerminal: p,
    onTerminalMessage: () => { termSpy.sub += 1; return () => {}; },
  };
});
vi.mock('../../hooks/useProjectServices', () => ({
  __esModule: true,
  useProjectServices: () => ({
    services: [], activePreviewId: null, setActivePreviewId: () => {},
    activate: () => {}, refresh: () => Promise.resolve(), start: () => Promise.resolve(null), stop: () => Promise.resolve(),
  }),
}));
// Подсистемы: активный состав — как живой инстанс (tasks/knowledge/notes включены);
// без этого wsAllowedKeys потерял бы их ещё до пересечения со снимком (S2b-2c)
vi.mock('../../lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems')>();
  return {
    ...orig,
    useActiveSubsystemKeys: () => [orig.SUBSYSTEMS.tasks, orig.SUBSYSTEMS.knowledge, orig.SUBSYSTEMS.notes],
    useSubsystem: () => true,
  };
});
// Реестр слотов: панель «Заметки проекта» — заглушка с контентом (её тело — не предмет
// этого теста; её наличие — условие того, что кнопка notes в рельсе реальна)
vi.mock('../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems/registry')>();
  const React = await import('react');
  return {
    ...orig,
    useSlot: () => [],
    useSlotItem: (_slot: string, key: string) => {
      if (key === 'project-notes') return { render: () => React.createElement('span', { 'data-slot-notes': '1' }) };
      // Модуль «Архитектура» подключён (слоты панели рельсы и документа центра) —
      // иначе раздела нет и гейт шторки нечего проверять (Х-W4-75)
      if (archSlots.enabled && (key === 'architecture' || key === 'arch')) {
        return { render: () => React.createElement('span', { 'data-slot-arch': '1' }) };
      }
      return null;
    },
  };
});
// Взрослые приглашения онбординга (ProjectIntroCard, OwnerSettingsNotice) БОЛЬШЕ не мокнут:
// доработка ревью 1f80483c проверяет их отсутствие на экране ребёнка настоящими
// компонентами — мок-`null` делал бы проверку вакуумом (отсутствовало бы всё, и без гейта).

import { WorkspacePage } from '../WorkspacePage';

// ── Данные: живой проект-предмет глазами бэка (тот же шим, что Ф1b) ──
const subject = {
  id: 's1', label: 'Математика', glyph: '×÷', color: 'info',
  tutor: { personaId: 't1', name: 'Сова Ульяна', hasAvatar: false },
  viewers: ['Папа'],
};
const project: Project = {
  id: 'p-subj', name: 'Математика', rootPath: '/projects/liza/Предметы/s1',
  createdAt: '', updatedAt: '',
  childSubjectId: 's1',
  capabilities: childSubjectCapabilities(),
} as Project;
const session: Session = {
  id: 'chatK', name: 'Дроби', projectId: 'p-subj', mode: 'default', status: 'active',
  messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
} as Session;
// Новый урок мока createLesson ('chatNew'): он и в списке чатов — страница разрешает
// pending-канал по ответу списка (цепочка п.8)
const newChat: Session = {
  id: 'chatNew', name: 'Новый урок', projectId: 'p-subj', mode: 'default', status: 'active',
  messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
} as Session;
const auth: AuthState = { serverUrl: 'http://x', token: 't', username: 'liza', displayName: 'Лиза' };

// Копия замороженного снимка бэка (ChildModeAllowList.Surface.Panels,
// ChildModeAllowList.cs:23). Копия ничего не строит и раньше разъезжалась с бэком молча
// (без 'chats' — вердикт R-Х-W4-75): теперь её сверяет сторож в конце файла — изменение
// бэка без ответа фронта красит его (тот же приём, что сверка типов страниц с
// WikiFrontmatter в wikiLabels.test.ts).
const CHILD_PANELS = ['files', 'knowledge', 'notes', 'chatContext', 'tasks', 'chats'];
const surface: ChildSurface = {
  panels: CHILD_PANELS,
  composerFeatures: ['text', 'attachFromSubject', 'voiceInput', 'askUserAnswer'],
  feedKinds: ['user_message', 'text', 'result', 'tool_use'],
};

// Я — владелец своих проектов (стор defaultPersona): без него ProjectIntroCard
// не видит владельца и молчит сама, проверка её отсутствия была бы вакуумом
const meOwner = (): Me => ({ userId: 'u1', username: 'liza', displayName: 'Лиза', role: 'user' });

const statusBase = {
  space: 'lessons', minutesLeft: 35, windowEndsAt: null, nextWindowAt: null, warnMinutes: 5,
  maxAttachmentBytes: 10_000_000, attachmentTypes: [], dailyMinutes: 45, windows: [], minutesToday: 12,
};
const statusOk: ChildStatus = { ...statusBase, state: 'ok', rulesAgreedAt: '2026-11-01T10:00:00Z' } as ChildStatus;
const statusRules: ChildStatus = { ...statusBase, state: 'rules_pending', rulesAgreedAt: null } as ChildStatus;
const statusTimeUp: ChildStatus = { ...statusBase, state: 'time_up', minutesLeft: 0 } as ChildStatus;
// Г24 (контракт) / Г27: rules_pending НЕСЁТ старшую причину — state остаётся rules_pending
// (так их считает цепь И3), и именно для этого в статусе есть rulesBlockedBy.
const statusRulesBlocked: ChildStatus = { ...statusRules, rulesBlockedBy: 'out_of_window' } as ChildStatus;
// Г27-д1: мёртвый маршрут профиля (routeUnavailable === true, Г24) закрывает ворота сам,
// без причины статуса; и обе причины сразу — для проверки порядка И3, а не полей ответа
const statusRouteDead: ChildStatus = { ...statusRules, routeUnavailable: true } as ChildStatus;
// Поля объявлены в порядке, ОБРАТНОМ ожидаемому показу: routeUnavailable раньше
// rulesBlockedBy. Тест порядка И3 обязан падать, если причину выбирают обходом полей
// снимка (Object.keys), — показ задают ветки кода, а не порядок полей ответа.
const statusBothReasons: ChildStatus = { ...statusRules, routeUnavailable: true, rulesBlockedBy: 'out_of_window' } as ChildStatus;

// ── Поиск ──
type NodeLike = { nodeType: number; nodeName: string; childNodes: NodeLike[]; getAttribute: (a: string) => string | null };
const walk = (n: NodeLike, cb: (n: NodeLike) => void): void => { cb(n); for (const c of n.childNodes ?? []) walk(c, cb); };
const countAttr = (container: NodeLike, attr: string): number => {
  let hits = 0;
  walk(container, (n) => { if (n.nodeType === 1 && n.getAttribute(attr) !== null) hits += 1; });
  return hits;
};
const attrValues = (container: NodeLike, attr: string): string[] => {
  const out: string[] = [];
  walk(container, (n) => { const v = n.getAttribute(attr); if (n.nodeType === 1 && v !== null) out.push(v); });
  return out;
};
// Модалки (Modal, ChildRulesOnboarding) — портал в document.body: их ищут по документу
const docText = (): string[] => textNodes((globalThis as any).document.body as never);

// Кнопка по подписи: текстовый узел → ближайший предок с onClick в reactProps (ui/Button)
function clickByLabel(container: any, label: string): (() => void) | null {
  let hit: (() => void) | null = null;
  const walkNode = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 3 && n.nodeValue === label) {
      let p = n.parentNode;
      while (p) {
        const props = reactProps(p) as { onClick?: unknown } | null;
        if (props && typeof props.onClick === 'function') { hit = props.onClick as () => void; return; }
        p = p.parentNode;
      }
      return;
    }
    for (const c of n.childNodes ?? []) walkNode(c);
  };
  walkNode(container);
  return hit;
}

// Позиция элемента в порядке документов. Нужен для порядка соседей: контентная зона
// телефона лежит во flex-колонке под шапкой — в порядке документов она идёт после неё,
// и «ниже» в такой раскладке = «позже в порядке документов». -1 — элемента нет в дереве.
function docOrderIndex(root: any, node: any): number {
  let i = 0;
  let hit = -1;
  const walkNode = (n: any): void => {
    if (hit >= 0) return;
    if (n.nodeType === 1) { if (n === node) { hit = i; return; } i += 1; }
    for (const c of n.childNodes ?? []) walkNode(c);
  };
  walkNode(root);
  return hit;
}

async function mountChild(over: { childSurface?: ChildSurface | null; status?: ChildStatus | null; project?: Project; width?: number } = {}) {
  kid.status = 'status' in over ? over.status ?? null : statusOk;
  kid.subjects = [subject];
  const p = over.project ?? project;
  // Х-W4-75: ширина mounts — параметр: мобильная рельса и шторка живут при
  // windowWidth ≤ MOBILE_MAX (WorkspacePage.tsx:999), до этого — десктопная ветка
  if (over.width) (globalThis as any).window.innerWidth = over.width;
  // Открытый урок при входе — сохранённое состояние проекта (ws:<id>), детский реальный путь.
  // Созданный «Новым уроком» идёт через pending-канал страницы (п.8): его разрешение —
  // список чатов своего предмета, [ChildAllowed] (e7021183e)
  store.set('ws:' + p.id, JSON.stringify({ activeSession: session, openFile: null, leftTab: 'sessions' }));
  const props = {
    project: p, onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
    onOpenSubjectProject: () => {},
    childSurface: 'childSurface' in over ? over.childSurface : surface,
  } as any;
  const { root, container } = mount(createElement(WorkspacePage, props));
  await act(async () => { vi.advanceTimersByTime(300); }); // детские загрузки отработали
  // Тик статуса: новый снимок той же фазы + новый рендер. Элемент каждый раз новый:
  // с тем же элементом React видит oldProps === newProps и выходит через bailout —
  // дети (и мостик статуса) не переисполняются, и тика в тесте не было бы вовсе.
  const tick = (next: ChildStatus | null) => {
    kid.status = next;
    act(() => { root.render(createElement(WorkspacePage, props)); });
  };
  return { root, container: container as unknown as NodeLike, tick };
}

describe('WorkspacePage: детская поверхность (Ф1f)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installFakeDom();
    const win = globalThis as any;
    win.window.innerWidth = 1280; win.window.innerHeight = 800;
    win.window.location = { hash: '', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
    win.window.history = { state: null, pushState: () => {}, replaceState: () => {}, back: () => {}, go: () => {}, forward: () => {}, length: 1 };
    // Таймеры окна: их нет в fake-dom, а page-level опросы экрана (useLocalModelWatcher,
    // WorkspacePage.tsx:486) живут на window.setInterval. Под vi.useFakeTimers()
    // глобальные таймеры уже фейковые — прокидываем их в window, как в браузере
    win.window.setInterval = (cb: any, ms?: number) => setInterval(cb, ms);
    win.window.clearInterval = (id: any) => clearInterval(id);
    win.window.setTimeout = (cb: any, ms?: number) => setTimeout(cb, ms);
    win.window.clearTimeout = (id: any) => clearTimeout(id);
    win.window.requestAnimationFrame = (cb: any) => { cb(0); return 1; };
    win.window.cancelAnimationFrame = () => {};
    win.requestAnimationFrame = win.window.requestAnimationFrame;
    win.cancelAnimationFrame = win.window.cancelAnimationFrame;
    win.window.getSelection = () => null;
    win.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.ResizeObserver = win.window.ResizeObserver;
    win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    win.window.getComputedStyle = () => ({ overflowY: 'visible', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' });
    win.getComputedStyle = win.window.getComputedStyle;
    win.Image = class { set src(_v: string) {} onload: any; onerror: any; width = 0; height = 0; };
    if (!win.document.documentElement) win.document.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
    store.clear(); sstore.clear();
    // Открытый урок — через сохранённое состояние проекта (пишет его mountChild);
    // новый чат — в списке: им страница разрешает pending-канал «Нового урока» (п.8)
    mockSessions.length = 0; mockSessions.push(session, newChat);
    apiSpy.calls.length = 0;
    termSpy.list = 0; termSpy.sub = 0;
    // стор сторожей — модульный синглтон: без сброса подписка предыдущего кейса
    // осталась бы живой и следующий mounts считался бы уже стартовавшим
    __resetWatchdogPresence();
    // кэш/дедуп списка чатов — модульные: без сброса валидация восстановленного чата
    // могла бы молчать, опираясь на ответ предыдущего теста
    sessionsListTest.reset();
    dwPropsReg.length = 0;
    kid.rulesStartCalls = 0;
    kid.rulesStartFail = false;
    kid.rulesStartReject = null;
    kid.rulesStartHold = false;
    kid.rulesStartPend.length = 0;
    // модуль «Архитектура» по умолчанию выключен — включают его кейсы Х-W4-75
    archSlots.enabled = false;
    // стор defaultPersona — модульный: без сброса me «владелец» протёк бы в следующий кейс
    clearMe();
  });
  afterEach(() => { vi.useRealTimers(); uninstallFakeDom(); vi.restoreAllMocks(); });

  it('ребёнок со снимком: разрешённый набор ровно снимок, карточки с контентом на месте, child доходит до раскладок', async () => {
    const { root, container } = await mountChild();
    try {
      // Набор ровно снимок, ничего лишнего (default-deny, решение 76 + И11) — прямой
      // проверкой того, что страница передала владельцу раскладок: все шесть ключей бэка
      // проходят пересечение (К9к). 'chats' в наборе есть, но карточкой не становится:
      // список уроков — постоянная колонка DesktopWorkspace, не панель из panels
      // (снимок открывает его мобильной вкладкой, Х-W4-75); карточки с контентом —
      // остальной снимок
      const dw = dwPropsReg[dwPropsReg.length - 1];
      expect(dw, 'DesktopWorkspace не смонтирован').toBeTruthy();
      expect((dw.allowedKeys as string[]).sort(), 'разрешённый набор ребёнка не равен снимку').toEqual([...CHILD_PANELS].sort());
      const cards = CHILD_PANELS.filter(k => k !== 'chats');
      expect([...attrValues(container, 'data-panel-key')].sort(), 'карточки панелей ребёнка').toEqual([...cards].sort());
      expect(countAttr(container, 'data-panel-key'), 'карточек с контентом не ровно пять').toBe(cards.length);
      // Плашка времени: ok + 35 минут → «Осталось около 35 минут» (aria — полный смысл)
      expect(findNodeByAttr(container as any, 'aria-label', 'Осталось около 35 минут'), 'плашки времени нет').not.toBeNull();

      // Собранный объект дошёл до владельца раскладок (Ф1j проп)
      expect(dw.child.features, 'features не из снимка').toEqual(surface.composerFeatures);
      expect(dw.child.feedKinds, 'feedKinds не из снимка').toEqual(surface.feedKinds);
      // Шапка урока: предмет открытого проекта-предмета + имена кураторов из subject.viewers
      // (подзадача ревью Ф1h: отдельного поля viewers нет — только запись предмета)
      expect(dw.child.header.subject?.id, 'шапка не знает предмет проекта').toBe('s1');
      expect(dw.child.header.viewers, 'имена кураторов не донесены из subject.viewers').toEqual(['Папа']);
      // ДоК: предметы ребёнка и ключ активного предмета — маркер проекта
      expect((dw.child.dock.subjects ?? []).map((s: any) => s.id), 'дока с предметами').toEqual(['s1']);
      expect(dw.child.dock.activeSubjectId, 'доок не знает активного предмета').toBe('s1');

      // Живая шапка урока: строка «Уроки видит Папа» собрана из донесённых имён
      const line = findNodeByAttr(container as any, 'data-testid', 'child-curators-line');
      expect(line, 'строки кураторов в шапке урока нет').not.toBeNull();
      expect(textNodes(line!).join('').trim(), 'текст строки кураторов').toBe('Уроки видит Папа');
    } finally { root.unmount(); }
  });

  it('ребёнок без снимка: «Нет связи» вместо взрослого набора, ноль панелей', async () => {
    const { root, container } = await mountChild({ childSurface: null });
    try {
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Нет связи'), 'экрана «нет связи» нет').toBe(true);
      expect(findNodeByAttr(container as any, 'data-testid', 'dw'), 'взрослый набор смонтирован без снимка').toBeNull();
      expect(countAttr(container, 'data-panel-key'), 'панелей без снимка быть не должно').toBe(0);
    } finally { root.unmount(); }
  });

  it('правила не приняты: ChildRulesOnboarding вместо работы с уроком', async () => {
    const { root, container } = await mountChild({ status: statusRules });
    try {
      // Ворота открыты сами (решение 84): чат правил запрошён, окно договорённости показано
      expect(kid.rulesStartCalls, 'чат правил не запрошен (rules/start)').toBeGreaterThan(0);
      const body = docText().join(' ');
      expect(body.includes('Кто такой помощник'), 'окна правил нет').toBe(true);
      // Имена кураторов при этом не потеряны: шаг Ф1h живёт и за воротами
      expect(findNodeByAttr(container as any, 'data-testid', 'child-curators-line'), 'шапки урока под воротами').not.toBeNull();
    } finally { root.unmount(); }
  });

  it('время вышло: ChildTimeUpScreen вместо центра', async () => {
    const { root, container } = await mountChild({ status: statusTimeUp });
    try {
      const all = textNodes(container as any).join(' ');
      expect(all.includes('На сегодня с уроками всё'), 'заставки «время вышло» нет').toBe(true);
      // Плашки времени при этом нет: состояние говорит заставка (ChildTimeBadge молчит вне ok/warn)
      expect(findNodeByAttr(container as any, 'aria-label', 'Осталось около 35 минут'), 'плашки времени при «время вышло» быть не должно').toBeNull();
    } finally { root.unmount(); }
  });

  // Доработка ревью 1f80483c, п.1 (major): прежде флаг попытки стоял в зависимостях
  // эффекта и снимался в .finally(): отказ → флаг снят → эффект прогнан заново → новый
  // POST, по кругу (офлайн — плотный цикл). Сторож: ровно одна попытка на молчащий
  // экран; повтор — только по кнопке. Мутация «вернуть rulesStarting в deps» красит
  // этот кейс: .finally() возвращает флаг в deps → вторая попытка без кнопки.
  it('отказ правил: одна попытка, спокойный текст, повтор только по кнопке', async () => {
    kid.rulesStartFail = true;
    const { root, container } = await mountChild({ status: statusRules });
    try {
      expect(kid.rulesStartCalls, 'rules/start не запрошен').toBe(1);
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Правила пока не открываются'), 'спокойного текста отказа нет').toBe(true);
      expect(all.includes('Попроси взрослого помочь'), 'строки с просьбой позвать взрослого нет').toBe(true);
      // Экран не молотит сервер: без тиков статуса (мок статичен) новых попыток нет
      await act(async () => { vi.advanceTimersByTime(5000); });
      expect(kid.rulesStartCalls, 'повтор без кнопки — экран молотит сервер').toBe(1);
      // Единственный выход — кнопка (образец прежней оболочки: повтор явный)
      const click = clickByLabel(container, 'Попробовать ещё раз');
      expect(click, 'кнопки «Попробовать ещё раз» нет').not.toBeNull();
      act(() => { (click as () => void)(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(kid.rulesStartCalls, 'повтор по кнопке не отправил запрос').toBe(2);
    } finally { root.unmount(); }
  });

  // Г21 (дефект 8b747dfe): «Отмена» окна правил была незакрываемой: закрытое без согласия
  // окно поднималось со следующим тиком статуса (прежний смысл ворота), и POST rules/start
  // уходил на каждый тик (замерено 9 за ~30 с). Сторож: «Отмена» закрывает окно, тики той
  // же фазы не поднимают ни окна, ни запроса. Мутация «убрать rulesDeclined из условия
  // эффекта» красит кейс: тик поднимает окно и второй POST.
  it('отмена окна правил: окно закрыто, тики статуса не поднимают новый start', async () => {
    const { root, tick } = await mountChild({ status: statusRules });
    try {
      expect(kid.rulesStartCalls, 'чат правил не запрошен (rules/start)').toBe(1);
      expect(docText().join(' ').includes('Кто такой помощник'), 'окна правил нет').toBe(true);
      const cancel = clickByLabel((globalThis as any).document.body, 'Отмена');
      expect(cancel, 'кнопки «Отмена» нет').not.toBeNull();
      act(() => { cancel(); });
      expect(docText().join(' ').includes('Кто такой помощник'), 'окно не закрылось по «Отмене»').toBe(false);
      // Три тика той же фазы rules_pending: ни нового окна, ни нового запроса
      for (let i = 0; i < 3; i += 1) {
        tick({ ...statusRules });
        await act(async () => { vi.advanceTimersByTime(100); });
      }
      expect(kid.rulesStartCalls, 'тики статуса подняли новый rules/start').toBe(1);
      expect(docText().join(' ').includes('Кто такой помощник'), 'окно вернулось после тиков').toBe(false);
    } finally { root.unmount(); }
  });

  // Г27 (контракт Г24): rules_pending может НЕСТИ старшую причину — статус называет её в
  // rulesBlockedBy, и ворота не открываются: ни окна, ни POST rules/start. Вместо общего
  // текста ворот — экран причины (инвариант шага: ни одно состояние отказа не показывается
  // общим текстом). Мутация «условие rulesBlockedBy == null заменить на true» красит кейс:
  // ворота открываются, запроса и экрана причины нет.
  it('нет окон при rules_pending: ворота закрыты, экран называет причину', async () => {
    const { root, container } = await mountChild({ status: statusRulesBlocked });
    try {
      expect(kid.rulesStartCalls, 'rules/start запрошен при закрытых воротах').toBe(0);
      expect(docText().join(' ').includes('Кто такой помощник'), 'окна правил под закрытыми воротами').toBe(false);
      expect(findNodeByAttr(container as any, 'data-testid', 'child-rules-blocked'), 'экрана причины нет').not.toBeNull();
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Уроки отдыхают'), 'причины «уроки отдыхают» на экране нет').toBe(true);
      expect(all.includes('Правила пока не открываются'), 'общего текста ворот быть не должно').toBe(false);
      // Под закрытыми воротами рабочей панели тоже быть не должно
      expect(all.includes('Как мы учимся'), 'кнопки панели под закрытыми воротами быть не должно').toBe(false);
    } finally { root.unmount(); }
  });

  // Г27-д1 (доработка вердикта 31e4c21a): мёртвый маршрут профиля (routeUnavailable === true,
  // Г24) закрывает ворота ОДИН — без причины статуса. Гейт: ни окна, ни POST rules/start;
  // на экране — причина маршрута (тот же слот child-rules-blocked, текст ROUTE_UNAVAILABLE_TEXT),
  // а не общий текст ворот. Мутация «снять ветку routeUnavailable из условия :529» красит
  // кейс: ворота открываются, уходит и экран причины, и закрытый start.
  it('мёртвый маршрут: ворота закрыты сами, экран называет причину маршрута', async () => {
    const { root, container } = await mountChild({ status: statusRouteDead });
    try {
      expect(kid.rulesStartCalls, 'rules/start запрошен при мёртвом маршруте').toBe(0);
      expect(docText().join(' ').includes('Кто такой помощник'), 'окна правил под закрытыми воротами').toBe(false);
      expect(findNodeByAttr(container as any, 'data-testid', 'child-rules-blocked'), 'экрана причины нет').not.toBeNull();
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Помощник пока не может начать'), 'заглавия причины маршрута нет').toBe(true);
      expect(all.includes('Попроси взрослого заглянуть в настройки'), 'подсказки про настройки нет').toBe(true);
      expect(all.includes('Правила пока не открываются'), 'общего текста ворот быть не должно').toBe(false);
    } finally { root.unmount(); }
  });

  // Г27-д1 (тот же вердикт): статус может нести ОБЕ причины сразу — порядок показа решает
  // И3 (WorkspacePage.tsx:528-529), а не порядок полей ответа: настоящая причина
  // (rulesBlockedBy) раньше мёртвого маршрута. Гейт: на экране «Уроки отдыхают» (экран
  // состояния из цепи И3), а не текст маршрута. Мутация «поменять местами ветки :528-529»
  // (маршрут раньше причины) красит ровно этот кейс: кейс мёртвого маршрута одного поля
  // (выше) при мутации не меняется — там выбирать не из чего.
  it('обе причины сразу: экран называет настоящую причину, а не мёртвый маршрут (порядок И3)', async () => {
    const { root, container } = await mountChild({ status: statusBothReasons });
    try {
      expect(kid.rulesStartCalls, 'rules/start запрошен при закрытых воротах').toBe(0);
      expect(findNodeByAttr(container as any, 'data-testid', 'child-rules-blocked'), 'экрана причины нет').not.toBeNull();
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Уроки отдыхают'), 'настоящей причины статуса на экране нет').toBe(true);
      expect(all.includes('Помощник пока не может начать'), 'мёртвый маршрут показался раньше настоящей причины').toBe(false);
    } finally { root.unmount(); }
  });

  // Г27-д2 (дефект f501452f, вердикт QA-Г31 11664a59) + Г27-хвост3 (минор дельта-ревью c684fbf6):
  // на 360 экран причины был ребёнком контейнера центра: при входе ребёнка вид «сайдбар», центр
  // display:none — оверлей в DOM, но нулевого бокса, и ребёнок видел панель уроков вместо
  // причины. Оверлеи состояния — дети контентной зоны (тот же уровень, что в десктопной ветке),
  // шапка снаружи. Сторож — обе половины инварианта (минор ревью: прежняя проверка держала
  // только «вне центра»):
  // 1) оверлей — дитя контентной зоны: не центра и не страницы; его absolute inset:0 якорится
  //    за зону (позиционированный предок — зона, а не PageCanvas, он тоже position:relative);
  // 2) геометрия: шапка вне зоны и идёт перед ней в порядке документов (flex-колонка: верх
  //    зоны = низ шапки) — оверлей внутри зоны лежит строго ниже шапки.
  // Мутации красят ровно этот кейс: «вернуть оверлеи внутрь workspace-center-container»
  // (якорь — центр, не зона) и «перенести оверлеи на уровень PageCanvas» (оверлей вне зоны,
  // якорь — PageCanvas: шапка оказалась бы закрыта).
  it('Г27-д2: на 360 экран причины — дитя контентной зоны, шапка им не закрыта', async () => {
    const { root, container } = await mountChild({ status: statusRouteDead, width: 360 });
    try {
      const overlay = findNodeByAttr(container as any, 'data-testid', 'child-rules-blocked') as any;
      expect(overlay, 'экрана причины на телефоне нет').not.toBeNull();
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Помощник пока не может начать'), 'заглавия причины на телефоне нет').toBe(true);
      // Контентная зона и шапка — маркеры в разметке (WorkspacePage.tsx:2912, :2986)
      const zone = findNodeByAttr(container as any, 'data-testid', 'mobile-content-zone');
      expect(zone, 'контентной зоны телефона нет').not.toBeNull();
      const header = findNodeByAttr(container as any, 'data-testid', 'mobile-header');
      expect(header, 'шапки телефона на 360 нет').not.toBeNull();
      // 1) Не внутри центра (первая половина, Г27-д2: на 360 центр скрыт display:none)…
      let parent = overlay.parentNode;
      let insideCenter = false;
      while (parent) {
        if (parent.getAttribute && parent.getAttribute('data-testid') === 'workspace-center-container') { insideCenter = true; break; }
        parent = parent.parentNode;
      }
      expect(insideCenter, 'экран причины снова внутри центра: на 360 он скрыт его display:none').toBe(false);
      // …и дитя контентной зоны (вторая половина: не её сосед и не дитя страницы)
      expect((zone as any).contains(overlay), 'экран причины не является ребёнком контентной зоны').toBe(true);
      // Позиционированный предок оверлея — сама зона: его inset:0 замкнут зоной. PageCanvas
      // тоже position:relative — оверлей на его уровне закрыл бы шапку целиком
      const isPositioned = (n: any): boolean => ['relative', 'absolute', 'fixed', 'sticky'].includes(String(n.style?.position ?? ''));
      let anchor: any = null;
      for (let p = overlay.parentNode; p && !anchor; p = p.parentNode) { if (p.nodeType === 1 && isPositioned(p)) anchor = p; }
      expect(anchor, 'ближайший позиционированный предок оверлея — не контентная зона').toBe(zone);
      // 2) Геометрия: шапка вне зоны и перед ней в порядке документов — в flex-колонке верх
      //    зоны есть низ шапки, и оверлей, замкнутый зоной, не достаёт до шапки
      expect((zone as any).contains(header), 'шапка оказалась внутри контентной зоны').toBe(false);
      const iHeader = docOrderIndex(container, header);
      const iZone = docOrderIndex(container, zone);
      expect(iHeader >= 0 && iZone > iHeader, 'контентная зона не следует за шапкой: оверлей закроет её').toBe(true);
    } finally { root.unmount(); }
  });

  // Р-Г27, п.2: контракт-нарушающий вход — снимок несёт в rulesBlockedBy причину вне цепи И3
  // (здесь rules_pending: по контракту Г24 её там никогда нет). Фронт причин не додумывает
  // (ADR-041), но и тишиной не отвечает: прежде ChildRulesBlocked отдавал чужое состояние в
  // ChildTimeUpScreen, тот при нём молчал — оверлей оставался пустым. Теперь фолбэк — общий
  // текст ворот. Мутация «вернуть пустой оверлей» (ветку фолбэк-текста заменить на прежний
  // рендер ChildTimeUpScreen при любом reason ≠ route_unavailable) красит ровно этот кейс.
  it('контрактное нарушение причины: вместо пустого оверлея — общий текст ворот', async () => {
    const statusBogusReason = { ...statusRules, rulesBlockedBy: 'rules_pending' } as unknown as ChildStatus;
    const { root, container } = await mountChild({ status: statusBogusReason });
    try {
      expect(kid.rulesStartCalls, 'rules/start запрошен при закрытых воротах').toBe(0);
      expect(findNodeByAttr(container as any, 'data-testid', 'child-rules-blocked'), 'экрана причины нет').not.toBeNull();
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Правила пока не открываются'), 'общего текста ворот на экране нет').toBe(true);
      expect(all.includes('Попроси взрослого помочь.'), 'просьбы позвать взрослого нет').toBe(true);
    } finally { root.unmount(); }
  });

  // Р-Г27, п.3: одно состояние — одна формулировка. Прежде заглавие 409 для out_of_window /
  // budget_exhausted было своей второй строкой («Уроки сейчас закрыты»), когда заставка
  // состояния уже называла день «Уроки отдыхают» (ChildTimeUpScreen). Сторож: экран 409 той
  // же причины показывает то же заглавие, что заставка состояния, и второй строки нет.
  // Мутация «вернуть вторую формулировку» (в RULES_REFUSAL_TITLES подставить 'Уроки сейчас
  // закрыты') красит ровно этот кейс.
  it('одна формулировка состояния: 409 называет день тем же заглавием, что заставка', async () => {
    const END_OF_DAY = 'Уроки отдыхают';
    // Сторонний текст-заглушка: его нет в коде и в макетах — если он появится на экране,
    // значит, там вторая формулировка того же состояния
    const SECOND_FORM = 'Уроки сейчас закрыты';
    for (const code of ['out_of_window', 'budget_exhausted'] as const) {
      // 1) заставка состояния (state = code): заглавие одной формы
      const a = await mountChild({ status: { ...statusBase, state: code, rulesAgreedAt: '2026-11-01T10:00:00Z' } as ChildStatus });
      try {
        const textA = textNodes(a.container as any).join(' ');
        expect(textA.includes(END_OF_DAY), `заставка состояния ${code} не названа «${END_OF_DAY}»`).toBe(true);
        expect(textA.includes(SECOND_FORM), `у заставки ${code} появилась вторая формулировка`).toBe(false);
      } finally { a.root.unmount(); }
      // 2) отказ 409 той же причины: то же заглавие, второй строки нет
      kid.rulesStartReject = { status: 409, code, message: 'Причина из тела бэка.' };
      const b = await mountChild({ status: statusRules });
      try {
        expect(findNodeByAttr(b.container as any, 'data-testid', 'child-rules-error'), `оверлея отказа ${code} нет`).not.toBeNull();
        const textB = textNodes(b.container as any).join(' ');
        expect(textB.includes('Причина из тела бэка.'), `message бэка для ${code} не показан`).toBe(true);
        expect(textB.includes(END_OF_DAY), `заглавие 409 ${code} не совпадает с заставкой`).toBe(true);
        expect(textB.includes(SECOND_FORM), `409 ${code} вернул вторую формулировку`).toBe(false);
      } finally { b.root.unmount(); kid.rulesStartReject = null; }
    }
  });

  // Р-Г27, п.4: «Попробовать ещё раз» под отказом, который не может увенчаться, — ложное
  // действие: rules_already_agreed — согласие уже стоит, time_up — день кончился. Кнопка
  // остаётся только там, где повтор выход есть: сбой без тела (тот же кейс «одна попытка,
  // повтор по кнопке») и прочие коды (здесь chat_mismatch). Мутация «вернуть кнопку при
  // этих кодах» (снять ветку canRetry) красит ровно этот кейс.
  it('бессмысленного повтора нет: под rules_already_agreed и time_up кнопки «Попробовать ещё раз» нет', async () => {
    for (const code of ['rules_already_agreed', 'time_up'] as const) {
      kid.rulesStartReject = { status: 409, code, message: 'Причина из тела бэка.' };
      const { root, container } = await mountChild({ status: statusRules });
      try {
        expect(findNodeByAttr(container as any, 'data-testid', 'child-rules-error'), `оверлея отказа ${code} нет`).not.toBeNull();
        const all = textNodes(container as any).join(' ');
        expect(all.includes('Причина из тела бэка.'), `текста причины ${code} нет`).toBe(true);
        expect(clickByLabel(container, 'Попробовать ещё раз'), `под ${code} кнопка бессмысленного повтора`).toBeNull();
      } finally { root.unmount(); kid.rulesStartReject = null; }
    }
    // Контраст: где повтор выход есть — кнопка на месте (сбой без тела — общий текст,
    // чужий код — свой; тот же путь, что кейс «одна попытка, повтор по кнопке»)
    for (const cfg of [{ code: null as string | null, msg: null as string | null }, { code: 'chat_mismatch', msg: 'Разговор не совпал.' }] as const) {
      if (cfg.code) kid.rulesStartReject = { status: 409, code: cfg.code, message: cfg.msg! };
      else kid.rulesStartFail = true;
      const { root, container } = await mountChild({ status: statusRules });
      try {
        const click = clickByLabel(container, 'Попробовать ещё раз');
        expect(click, `под ${cfg.code ?? 'сбоем без тела'} кнопки повтора нет`).not.toBeNull();
      } finally { root.unmount(); kid.rulesStartReject = null; kid.rulesStartFail = false; }
    }
  });

  // Г27 (контракт Г23): отказ первого входа называется телом 409: заглавие — по code,
  // сама причина — message бэка как есть (ADR-041: «message — текст для ребёнка, фронт
  // показывает его как есть»). Мутация «показывать общий текст вместо message» красит кейс.
  it('409 route_unavailable: экран показывает текст маршрута, а не общий текст', async () => {
    kid.rulesStartReject = { status: 409, code: 'route_unavailable', message: 'Маршрут уроков сейчас не собран — попроси взрослого выбрать модель в настройках.' };
    const { root, container } = await mountChild({ status: statusRules });
    try {
      expect(kid.rulesStartCalls, 'rules/start не запрошен').toBe(1);
      const all = textNodes(container as any).join(' ');
      expect(all.includes('Маршрут уроков сейчас не собран'), 'текста причины из 409 нет').toBe(true);
      expect(all.includes('Попроси взрослого помочь.'), 'общего текста отказа быть не должно').toBe(false);
    } finally { root.unmount(); kid.rulesStartReject = null; }
  });

  // Доработка финала 6e62cc21 (оговорка к Г27): заглавие chat_mismatch не смеет утверждать
  // несовпадение с настройками — под этим кодом бэк отвечает по-разному: «Тьютор ещё
  // отвечает…» при живом ходе и «Занятие пока недоступно…» иначе (ChildRulesController.cs:
  // 161-163). Сторож: message бэка показан как есть, а заглавие нейтрально ПО ПРИЗНАКУ —
  // не утверждает настройки/несовпадение. Точную формулировку не фиксируем: смена текста
  // не дефект, дефект — утверждение причины. Мутация «вернуть заголовок про несовпадение»
  // красит ровно этот кейс, правка формулировки — нет.
  it('заглавие chat_mismatch нейтральное: не утверждает несовпадения с настройками', async () => {
    const SERVER_MSG = 'Тьютор ещё отвечает. Дождись окончания ответа и открой разговор ещё раз.';
    kid.rulesStartReject = { status: 409, code: 'chat_mismatch', message: SERVER_MSG };
    const { root, container } = await mountChild({ status: statusRules });
    try {
      expect(findNodeByAttr(container as any, 'data-testid', 'child-rules-error'), 'оверлея отказа chat_mismatch нет').not.toBeNull();
      // Пузыри текста оверлея: причина сервера — отдельным узлом (EmptyState.subtitle),
      // заглавие — своим. Проверяем каждый по отдельности, не склеивая весь экран.
      const nodes = textNodes(container as any).map(t => t.trim()).filter(Boolean);
      expect(nodes.includes(SERVER_MSG), 'message бэка не показан как есть').toBe(true);
      const heading = nodes.filter(t => t !== SERVER_MSG && t !== 'Попробовать ещё раз');
      expect(heading.length, 'заглавия отказа нет').toBeGreaterThan(0);
      const claims = heading.filter(t => /настройк|не\s*совпад|несовпад|несоответств/i.test(t));
      expect(claims, 'заглавие утверждает несовпадение с настройками').toEqual([]);
    } finally { root.unmount(); kid.rulesStartReject = null; }
  });

  // Г27 (конкурентность): результат rules/start применяется только своему поколению.
  // Первый start в полёте; тик статуса называет причину → ворота закрыты, на экране причина.
  // Поздний «успех» прошлого старта не поднимает окно и не затрёт экран причины.
  // Мутация «применять любой ответ» (снять сверку rulesReqRef в .then) красит кейс.
  it('WorkspacePage_ПозднийОтветПрошлогоСтарта_НеЗатираетНовый', async () => {
    kid.rulesStartHold = true;
    const { root, container, tick } = await mountChild({ status: statusRules });
    try {
      expect(kid.rulesStartCalls, 'первый start не отправлен').toBe(1);
      tick({ ...statusRules, rulesBlockedBy: 'out_of_window' } as ChildStatus);
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(textNodes(container as any).join(' ').includes('Уроки отдыхают'), 'экрана причины после тика нет').toBe(true);
      // Поздний ответ прошлого (уже чужого) запроса — успешный
      act(() => { kid.rulesStartPend.shift()?.resolve({ sessionId: 'r-rules' }); });
      await act(async () => { vi.advanceTimersByTime(100); });
      const all = textNodes(container as any).join(' ');
      expect(docText().join(' ').includes('Кто такой помощник'), 'поздний ответ поднял окно правил').toBe(false);
      expect(all.includes('Уроки отдыхают'), 'поздний ответ затёр экран причины').toBe(true);
      expect(kid.rulesStartCalls, 'поздний ответ вызвал новый start').toBe(1);
    } finally { root.unmount(); kid.rulesStartHold = false; kid.rulesStartPend.length = 0; }
  });

  // Г21 (дефект 188ec9ad): оверлей состояния ребёнка (отказ ворота / «время вышло») накрывал
  // карточку меню аватара: карточка открывается из шапки ВНИЗ — в тело экрана, то есть в
  // зону оверлея, — а стояла на слое Menu (Z.dropdown=50). Пункт «Выйти» был некликабелен
  // на 1280 и 768. Сторож — порядок слоёв на всех ширинах: обёртка кнопки и карточки меню
  // выше оверлея; сам оверлей остаётся в DOM и блокирует центр (п.4). Мутация «снять
  // zIndex с обёртки меню» красит кейс: слой падает до auto (0).
  it('оверлей состояния не накрывает меню аватара: его слой выше на 1280, 768 и 360', async () => {
    for (const width of [1280, 768, 360]) {
      kid.rulesStartFail = true; // оверлей отказа ворота — он же CHILD_OVERLAY_Z
      const { root, container } = await mountChild({ status: statusRules, width });
      try {
        const overlay = findNodeByAttr(container as any, 'data-testid', 'child-rules-error');
        expect(overlay, `на ${width} оверлея отказа нет в DOM`).not.toBeNull();
        const menuBtn = findNodeByAttr(container as any, 'aria-label', 'Меню');
        expect(menuBtn, `на ${width} кнопки «Меню» нет`).not.toBeNull();
        const holder = (menuBtn as any).parentNode; // обёртка кнопки и карточки меню
        const zMenu = Number(holder?.style?.zIndex ?? 0);
        const zOverlay = Number((overlay as any).style?.zIndex ?? 0);
        expect(zMenu, `меню аватара (${zMenu}) не выше оверлея состояния (${zOverlay}) на ${width}`).toBeGreaterThan(zOverlay);
      } finally { root.unmount(); kid.rulesStartFail = false; }
    }
  });

  // Доработка ревью 1f80483c, п.2 (major): ProjectIntroCard и OwnerSettingsNotice
  // рисовались вне isChildScreen — у ребёнка проекта-предмета всплывало «Разложить
  // проект по полочкам?» со взрослым флоу. Данные подобраны так, чтобы обе реально
  // просились на экран (владелец + участник): без гейта кейс краснеет сам, без моков
  // компонентов. Мутация «убрать условие isChildScreen» красит его.
  it('ребёнку взрослых приглашений нет: ни карточки знакомства, ни плашки участника', async () => {
    setMeFromServer(meOwner());
    const { root, container } = await mountChild({
      project: { ...project, ownerId: 'u1', myRole: 'editor' } as Project,
    });
    try {
      const all = textNodes(container as any).join(' ');
      expect(all.includes('У проекта пока нет руководителя'), 'карточка знакомства на экране ребёнка').toBe(false);
      expect(all.includes('Разложить проект по полочкам'), 'карточка каркаса на экране ребёнка').toBe(false);
      expect(findNodeByAttr(container as any, 'data-testid', 'owner-settings-notice'), 'плашка участника на экране ребёнка').toBeNull();
      expect(findNodeByAttr(container as any, 'data-testid', 'access-revoked-notice'), 'плашка отозванного доступа на экране ребёнка').toBeNull();
    } finally { root.unmount(); }
  });

  // Тот же гейт с другой стороны: взрослому карточка на месте (иначе правка — просто
  // выключенный онбординг для всех). projects.list в моке пуст → участник видит
  // вариант «доступ отозван» — это тоже взрослая плашка, её и ждём на взрослом экране.
  it('взрослому карточка онбординга на месте', async () => {
    setMeFromServer(meOwner());
    const { root, container } = await mountChild({
      childSurface: undefined,
      project: { ...project, ownerId: 'u1', myRole: 'editor' } as Project,
    });
    try {
      const all = textNodes(container as any).join(' ');
      expect(all.includes('У проекта пока нет руководителя'), 'карточки знакомства на взрослом экране нет').toBe(true);
      expect(findNodeByAttr(container as any, 'data-testid', 'access-revoked-notice'), 'плашки участника на взрослом экране нет').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Х-W4-30 (дефект Глеба X-W4-29) + Х-W4-34: детский экран звал лишние для себя опросы.
  // Без [ChildAllowed] на бэке — tasks-listAll (TasksController.cs:500), навыки (SkillsController.cs:74)
  // и снимок сторожей; список сессий и сервисов своего предмета — [ChildAllowed] (e7021183e);
  // projects-list — метка есть (ProjectsController.cs:166-172), но эффект экрана ребёнку закрыт:
  // опрос ради взрослого онбординга, которого ребёнку не показывают; хаб /hubs/terminal — то же,
  // что и раньше (Х-W4-34). Гейт — существующий isChildScreen,
  // переданный хуку и стору опцией, не отдельная проверка. Свой список чатов — разрешён
  // (e7021183e): доработка Х-W4-30 вернула ребёнку валидацию восстановленного чата, и на
  // детском mounts она — единственный page-level опрос. Мутации, красящие кейс:
  // снять isChildScreen-гейт эффекта ensureTasksLoaded (в детском списке появляется
  // tasks.listAll); вернуть isChildScreen-гейт эффекта валидации (sessions.list из
  // детского списка пропадает); снять { disabled: isChildScreen } у useProjectTerminals или
  // useWatchdogPresence (в детском прогоне появляется listTerminals/onTerminalMessage
  // или watchdogs.snapshot). Спичка — все опросы этого mounts: page-level ручки по apiSpy,
  // терминал-хук по termSpy (хук реальный, мокнут только транспорт), снимок сторожей
  // по apiSpy (стор реальный). Сервисы-панель остаётся мокнутым — предмет отдельного шага.
  it('ребёнку неразрешённых опросов страницы не уходит; своё и взрослому — как раньше', async () => {
    const { root } = await mountChild();
    try {
      // из page-level ребёнку разрешён только свой список чатов (валидация восстановленного)
      expect([...new Set(apiSpy.calls)], 'детский экран позвал не своё').toEqual(['sessions.list']);
      // Х-W4-34: опросы внутри хука терминалов — не по apiSpy (это SignalR-хаб), а по спичке
      // транспорта: ребёнку ни первичного списка, ни подписки — обе поднимают /hubs/terminal
      expect(termSpy.list, 'ребёнку ушёл список терминалов (/hubs/terminal)').toBe(0);
      expect(termSpy.sub, 'ребёнку ушла подписка на терминалы (/hubs/terminal)').toBe(0);
    } finally { root.unmount(); }
    // та же страница без детского снимка: опросы на месте (иначе гейт — просто выключенный экран).
    // Стор задач — модульный синглтон: его listAll — один на процесс, поэтому он в проверке
    // не участвует; проверяются per-mount опросы этой страницы.
    apiSpy.calls.length = 0;
    // кэш списка чатов — модульный: детский mounts выше его заполнил (валидация разрешена);
    // без сброса взрослый mount взял бы детский кэш и его опрос не был бы виден
    sessionsListTest.reset();
    const adult = await mountChild({ childSurface: undefined });
    try {
      const calls = new Set(apiSpy.calls);
      expect(calls.has('projects.list'), 'взрослому не загружается список проектов').toBe(true);
      expect(calls.has('skills.list'), 'взрослому не загружаются навыки').toBe(true);
      expect(calls.has('sessions.list'), 'взрослому не проверяется восстановленный чат').toBe(true);
      // Х-W4-34 с другой стороны: хук терминалов и стор сторожей стартуют взрослому
      // (иначе правка — просто выключенный экран для всех)
      expect(calls.has('watchdogs.snapshot'), 'взрослому не снялся снимок сторожей').toBe(true);
      expect(termSpy.list, 'взрослому не запросился список терминалов').toBeGreaterThan(0);
      expect(termSpy.sub, 'взрослому не открылась подписка на терминалы').toBeGreaterThan(0);
    } finally { adult.root.unmount(); }
  });

  // Доработка Х-W4-30 (п.1-2 вердикта ревью 57958a7e, major): гард диплинка оборвал
  // единственный потребитель канала, который производит детский док, — «Новый урок» не
  // открывался. Цепочка в этом кейсе реальна до конца: настоящий ProjectRail (в заглушке)
  // → настоящий слушатель страницы → listProjectSessions → новый чат активен. Мутация:
  // вернуть «if (isChildScreen) return;» в эффект диплинка — клик оставляет страницу
  // на прежнем чате (активным остаётся chatK), кейс краснеет.
  it('ребёнок жмёт «Новый урок»: созданный чат открывается', async () => {
    const { root } = await mountChild();
    try {
      // Плашка активного предмета — портал в body: кнопка ищется по документу
      const btn = findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'child-new-lesson');
      expect(btn, 'кнопки «Новый урок» в плашке предмета нет').not.toBeNull();
      const props = reactProps(btn!) as { onClick?: () => void };
      expect(typeof props.onClick, 'кнопка «Нового урока» не активна').toBe('function');
      act(() => { props.onClick!(); });
      // createLesson в полёте: await мока + setCreating закрывают кнопку до ответа
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(kid.createLessonCalls, 'ручка создания урока не позвана').toBe(1);
      // страница приняла свой канал: запись съедена потребителем
      expect(sstore.has('cc_pending_project_chat'), 'страница не съела pending-канал созданного урока').toBe(false);
      // активный чат — новый: проп активного окна (с той стороны его рисует ChatPanel)
      const dw = dwPropsReg[dwPropsReg.length - 1];
      expect(dw.activeSession?.id, 'после «Нового урока» активен не созданный чат').toBe('chatNew');
    } finally { root.unmount(); }
  });

  // Х-W4-75 (дефект a2aae946, QA-4): мобильная рельса и шторка «Ещё» строились из
  // захардкоженного списка вкладок (leftTabOptions) и детский снимок не знали — на 360
  // ребёнку были «Изменения» (панель с плашкой «недоступно» по клику) и взрослый уход
  // в «Ещё»: «Граф» → 403 child_mode прямо на экране, «Команда» → падение
  // ErrorBoundary. Теперь здесь то же пересечение, что у десктопной allowedKeys:
  // childWorkspaceKeys по словарю «вкладка → панель» (TAB_PANEL_KEY в WorkspacePage),
  // второй копии правил нет. Мутации, красящие первый кейс: убрать .filter у
  // leftTabOptions (в детский ряд встаёт «Изменения»); вернуть безусловные «Граф» и
  // взрослый уход шторки (их подписи появляются на экране ребёнка).
  const CHILD_TAB_LABELS = ['Чаты', 'Файлы', 'Задачи', 'Знания'];
  const ADULT_TAB_LABELS = ['Изменения', 'Команда', 'Навыки', 'Инструменты'];
  const ADULT_SHEET_LABELS = ['Граф', 'Настройки проекта', 'Модели и расход'];
  // Раньше здесь был обходной surfaceNow — снимок с добавлением 'chats': копия
  // CHILD_PANELS была прежнего среза без неё, и без 'chats' у ребёнка на мобиле не
  // было бы пути к своим урокам вовсе (К9к). Копия приведена к бэку — обходной не нужен.

  // Достижимое с экрана: пилюли ряда (сегменты PillSwitch именованы aria-label,
  // PillSwitch.tsx:273) плюс содержимое открытой шторки «Ещё» (её карточка — портал
  // в body, как настоящий bottom-sheet). На 360 ряд вмещает не всё — остальное уходит
  // в шторку; важен состав, а не то, в какой из двух половин он лежит.
  const openSheetText = (container: NodeLike): string => {
    const trig = findNodeByAttr(container as any, 'aria-label', 'Ещё');
    if (!trig) return '';
    const props = reactProps(trig) as { onClick?: () => void };
    act(() => { props.onClick!(); });
    return textNodes((globalThis as any).document.body as never).join(' ');
  };

  it('ребёнку на 360 — только его поверхность: ни взрослых вкладок, ни чужих пунктов шторки', async () => {
    const { root, container } = await mountChild({ width: 360, childSurface: surface });
    try {
      const pillLabels = attrValues(container as any, 'aria-label');
      const sheet = openSheetText(container);
      // Своё — достижимо всё: chats→«Чаты», files, tasks, knowledge (notes и
      // chatContext на мобиле не имеют своего словаря — см. комментарий в WorkspacePage)
      for (const label of CHILD_TAB_LABELS) {
        expect(pillLabels.includes(label) || sheet.includes(label), `панели снимка «${label}» нет ни в ряду, ни в шторке`).toBe(true);
      }
      // Вне снимка — не монтируется вовсе: ни пилюли, ни пункта, ни плашки «недоступно»
      for (const label of [...ADULT_TAB_LABELS, ...ADULT_SHEET_LABELS]) {
        expect(pillLabels.includes(label), `вне снимка: в ряду «${label}»`).toBe(false);
        expect(sheet.includes(label), `вне снимка: в шторке «${label}»`).toBe(false);
      }
    } finally { root.unmount(); }
  });

  // Тач-цели детской шапки (L5 аудита 21.11, макет kids-project-screen.html:345-348):
  // «Меню» — IconButton lg (40px), не дефолтный md (32): ребёнку нужен крупный тап.
  it('«Меню» в детской шапке на 360 — 40×40 (L5 аудита 21.11)', async () => {
    const { root, container } = await mountChild({ width: 360, childSurface: surface });
    try {
      const menu = findNodeByAttr(container as any, 'aria-label', 'Меню');
      expect(menu, 'кнопки «Меню» нет').not.toBeNull();
      expect(menu.style.width, 'ширина «Меню» не 40').toBe('40px');
      expect(menu.style.height, 'высота «Меню» не 40').toBe('40px');
    } finally { root.unmount(); }
  });

  // Взрослая мобильная поверхность на 360 после П1: прежние пилюли вкладок и шторка
  // «Ещё» ушли — сегменты и кнопка «Панели» (screens-project.md). Состав сегментов
  // осознанно обновлён шагом E (фича b2655510, п.5): «Обзор» удалён, добавлена
  // «Команда» — «Чаты · Фичи · Задачи · Команда». Детские кейсы файла (И7) не
  // тронуты. «Плагины» здесь нет: плагинов ни у кого — не предмет кейса.
  it('взрослому на 360 — сегменты П1 и кнопка «Панели», пилюль и «Ещё» нет', async () => {
    const { root, container } = await mountChild({ childSurface: undefined, width: 360 });
    try {
      const labels = attrValues(container as any, 'aria-label');
      expect(labels.includes('Панели'), 'кнопки «Панели» у взрослого нет').toBe(true);
      // Шапка с сегментами — в container, шторка (портал) — в body
      const text = textNodes(container as never).join(' ') + ' ' + textNodes((globalThis as any).document.body as never).join(' ');
      for (const label of ['Чаты', 'Фичи', 'Задачи', 'Команда']) {
        expect(text.includes(label), `сегмента «${label}» нет у взрослого`).toBe(true);
      }
      // E (п.5): сегмента «Обзор» больше нет
      expect(text.includes('Обзор'), 'сегмент «Обзор» вернулся к взрослому').toBe(false);
      expect(findNodeByAttr(container as any, 'aria-label', 'Ещё'),
        'прошлая шторка «Ещё» у взрослого осталась').toBeNull();
    } finally { root.unmount(); }
  });

  // ── Х-W4-75 (доработка Киры, вердикт c7c5d785): «Архитектура» в шторке ───────────
  // Модуль «Архитектура» подключён (слоты панели и документа центра) → раздел есть.
  // Ребёнку его нельзя: в вертикали Architecture нет [ChildAllowed], клик даёт 403
  // child_mode на весь экран, а на десктопе ребёнку «Архитектуру» не дают — разрыв
  // 360/1280. Взрослому — наоборот, пункт должен остаться.
  it('ребёнку на 360 с подключённым модулем «Архитектура» — пункта нет ни в ряду, ни в шторке', async () => {
    archSlots.enabled = true;
    const { root, container } = await mountChild({ width: 360, childSurface: surface });
    try {
      const pillLabels = attrValues(container as any, 'aria-label');
      const sheet = openSheetText(container);
      expect(pillLabels.includes('Архитектура'), 'в ряду ребёнка есть «Архитектура»').toBe(false);
      expect(sheet.includes('Архитектура'), 'в шторке ребёнка есть «Архитектура»').toBe(false);
    } finally { root.unmount(); }
  });

  it('взрослому на 360 с подключённым модулем «Архитектура» — панель в каталоге шторки', async () => {
    archSlots.enabled = true;
    // Каталог шторки гейтится составом подсистем (projectPanelCatalogKeys):
    // включаем architecture, иначе строка в каталоге не появится
    setAllSubsystems([SUBSYSTEMS.architecture]);
    const { root, container } = await mountChild({ childSurface: undefined, width: 360 });
    try {
      const panels = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panels, 'кнопки «Панели» у взрослого нет').not.toBeNull();
      act(() => { (reactProps(panels) as { onClick?: () => void }).onClick!(); });
      const all = findNodeByAttr((globalThis as any).document.body as never, 'aria-label', 'Все панели');
      expect(all, 'кнопки рельсы «Все панели» нет').not.toBeNull();
      act(() => { (reactProps(all) as { onClick?: () => void }).onClick!(); });
      const text = textNodes((globalThis as any).document.body as never).join(' ');
      expect(text.includes('Архитектура'), 'взрослому на 360 «Архитектура» недоступна в каталоге шторки').toBe(true);
    } finally { root.unmount(); }
  });

  // ── Х-W4-80 (дефект fab7e418, факт 3(б)): разбор чата из адреса у ребёнка ──────────
  // Тот же pending-канал, что у взрослого (его взрослая ветка — WorkspacePage.deeplinkChat.test.ts,
  // здесь не трогаем): адрес называет урок из списка ребёнка → он открывается, сохранённый
  // не показан никогда (под адресом, называющим другой чат, сообщение не должно уйти в
  // сохранённый); адрес называет чужой/несуществующий чат → в центре детское пустое
  // состояние и детский текст отказа — не сохранённый чат и не взрослый «Чат недоступен».
  const chatLesson: Session = {
    id: 'chatLesson', name: 'Дроби. Урок 2', projectId: 'p-subj', mode: 'default', status: 'active',
    messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
  } as Session;
  // Чата нет в списке ребёнка: своему предмету бэк отдаёт только его уроки
  // (SessionsController.cs:37-47), чужих и взрослых в проекте-предмете нет
  const chatGone: Session = {
    id: 'chatGone', name: 'Удалённый урок', projectId: 'p-subj', mode: 'default', status: 'active',
    messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
  } as Session;

  // Маунт по адресу — то, что делает App при загрузке по ссылке: pending-канал + хэш.
  // История пишет адрес, как живая: выбор чата должен доходить до URL. Сохранённое
  // состояние — по заданию (не указано — ничего не сохранено). 360 — реальная мобильная
  // раскладка с настоящей ChildLessonsPanel; 1280 — десктопная (заглушка пишет пропы).
  async function mountChildAt(opts: { addressChat: string; saved?: Session | null; list?: Session[]; width?: number }) {
    kid.status = statusOk;
    kid.subjects = [subject];
    const win = globalThis as any;
    win.window.history = {
      state: null, back: () => {}, go: () => {}, forward: () => {}, length: 1,
      pushState: (st: any, _t: string, h: string) => { win.window.history.state = st; win.window.location.hash = h; },
      replaceState: (st: any, _t: string, h: string) => { win.window.history.state = st; win.window.location.hash = h; },
    };
    mockSessions.length = 0; mockSessions.push(...(opts.list ?? [session, newChat]));
    if (opts.saved) store.set('ws:p-subj', JSON.stringify({ activeSession: opts.saved, openFile: null, leftTab: 'sessions' }));
    sstore.set('cc_pending_project_chat', `p-subj|${opts.addressChat}`);
    win.window.location.hash = `#/project/p-subj/chat/${opts.addressChat}`;
    if (opts.width) win.window.innerWidth = opts.width;
    const { root, container } = mount(createElement(WorkspacePage, {
      project, onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
      onOpenSubjectProject: () => {}, childSurface: surface,
    } as any));
    await act(async () => { vi.advanceTimersByTime(300); });
    return { root, container: container as unknown as NodeLike };
  }

  // Тосты страницы: NotificationToasts живёт в App, не в WorkspacePage — слушатель свой,
  // иначе проверка отказа была бы вакуумом (никто не слушает — никто не видит)
  function toastSink(sink: { title: string; body: string }[]): () => void {
    const on = (e: any) => { sink.push(e.detail); };
    (globalThis as any).window.addEventListener('cc-local-toast', on);
    return () => (globalThis as any).window.removeEventListener('cc-local-toast', on);
  }

  it('Х-W4-80 c1: адрес называет урок из списка ребёнка — он открыт, сохранённый не показан никогда', async () => {
    const win = globalThis as any;
    const { root } = await mountChildAt({ addressChat: 'chatLesson', saved: session, list: [session, chatLesson] });
    try {
      // КЛЮЧЕВОЕ (тот же порядок, что у взрослого QA-D2): ни одного рендера с сохранённым
      // чатом — ни до разрешения списка, ни после
      const seen = dwPropsReg.map(p => p.activeSession?.id);
      expect(seen.includes('chatK'), `сохранённый чат показался под адресом (${JSON.stringify(seen)})`).toBe(false);
      expect(sstore.has('cc_pending_project_chat'), 'страница не съела pending-канал адреса').toBe(false);
      const last = dwPropsReg[dwPropsReg.length - 1];
      expect(last.activeSession?.id, `открыт не чат из адреса (${last.activeSession?.id})`).toBe('chatLesson');
      // Выбор чата дошёл до адреса: «назад» вернёт в прежний
      expect(win.window.location.hash, `адрес потерял chatId (${win.window.location.hash})`).toContain('/chat/chatLesson');
    } finally { root.unmount(); }
  });

  it('Х-W4-80 c1: на мобиле открытый из адреса урок помечен в списке уроков', async () => {
    const { root, container } = await mountChildAt({ addressChat: 'chatLesson', list: [session, chatLesson], width: 360 });
    try {
      const rows: string[] = [];
      let activeName: string | null = null;
      walk(container, (n) => {
        if (n.nodeType === 1 && n.getAttribute('data-testid') === 'child-lesson-row') {
          const name = textNodes(n as never).join('').trim();
          rows.push(name);
          if (n.getAttribute('aria-current') === 'true') activeName = name;
        }
      });
      // Список жив и показывает оба урока; открыт и помечен — названный адресом
      expect(rows.some(r => r.includes('Дроби. Урок 2')), `в списке нет урока из адреса (${JSON.stringify(rows)})`).toBe(true);
      expect(activeName, `в списке нет строки открытого урока (${JSON.stringify(rows)})`).toContain('Дроби. Урок 2');
    } finally { root.unmount(); }
  });

  it('Х-W4-80 c2: адрес с несуществующим чатом — детское пустое состояние и детский отказ', async () => {
    const toasts: { title: string; body: string }[] = [];
    const offToast = toastSink(toasts);
    const { root, container } = await mountChildAt({ addressChat: 'chatGone', saved: session, list: [session], width: 360 });
    try {
      // КЛЮЧЕВОЕ: под несуществующий адрес сохранённый урок НЕ открыт — его нет ни в ленте
      // (row с именем сохранённого), ни в активной строке списка; центр — пустой
      const rows: string[] = [];
      let activeName: string | null = null;
      walk(container, (n) => {
        if (n.nodeType === 1 && n.getAttribute('data-testid') === 'child-lesson-row') {
          const name = textNodes(n as never).join('').trim();
          rows.push(name);
          if (n.getAttribute('aria-current') === 'true') activeName = name;
        }
      });
      expect(activeName ?? '', `под несуществующий адрес открылся другой урок (${JSON.stringify(rows)})`).toBe('');
      expect(rows.length, `под несуществующий адрес список уроков не жив (${JSON.stringify(rows)})`).toBeGreaterThan(0);
      // Центр — детское пустое состояние; взрослой заставки «С чего начнём?» нет
      expect(findNodeByAttr(container as any, 'data-testid', 'child-center-empty'), 'детского пустого состояния центра нет').not.toBeNull();
      const all = [...textNodes(container as never), ...docText()].join(' ');
      expect(all.includes('С чего начнём'), 'ребёнку показалась взрослая заставка').toBe(false);
      // Отказ — детский текст; взрослый «Чат недоступен» ребёнку не показывается
      expect(toasts.some(t => t.title === 'Урок недоступен'), `нет детского отказа (${JSON.stringify(toasts)})`).toBe(true);
      expect(toasts.some(t => t.title === 'Чат недоступен'), 'ребёнку показан взрослый отказ').toBe(false);
    } finally { offToast(); root.unmount(); }
  });
});

// ── К9к: копия снимка vs бэк ────────────────────────────────────────────────────────
// CHILD_PANELS выше по файлу — копия замороженного снимка бэка: она ничего не строит
// и живёт только в этом тесте. Без сверки копия разъезжается с бэком молча — так и
// вышло (без 'chats', шесть против пяти — вердикт R-Х-W4-75). Сторож читает перечень
// прямо из бэкового файла: изменение бэка без ответа фронта красит этот тест, а не
// меняет детскую рельсу молча (тот же приём, что сверка типов страниц с
// WikiFrontmatter в wikiLabels.test.ts:219).
const ALLOW_LIST_PATH = resolve(dirname(fileURLToPath(import.meta.url)),
  '../../../../backend/ClaudeHomeServer.Core/Services/ChildMode/ChildModeAllowList.cs');

function backendPanels(): string[] {
  const src = readFileSync(ALLOW_LIST_PATH, 'utf8');
  // Panels: ["files", …] — строка снимка ChildModeAllowList.Surface (.:23)
  const m = src.match(/Panels:\s*\[([^\]]*)\]/);
  expect(m).not.toBeNull();
  return [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

describe('копия детской поверхности vs бэк (К9к)', () => {
  it('CHILD_PANELS — ровно ChildModeAllowList.Surface.Panels', () => {
    // сравнение по множеству, не по порядку: снимок для фронта — множество
    // разрешённого, порядок рельсы собирает сам фронт (panelCatalog)
    expect([...CHILD_PANELS].sort(), 'копия снимка разъехалась с бэком').toEqual(backendPanels().sort());
  });
});
