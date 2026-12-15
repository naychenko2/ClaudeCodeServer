// M2-S0 · сторожа мобильного шва (разрез 63897123 §2):
//  • K1↔K2 (сторожа а/б, c1): каждая строка resolveMobilePanels имеет тело в
//    реестре mobilePanelBodies (или модалку/плагин) — и обратная пара: каждый
//    ключ реестра достижим из набора. Заглушек нет: ключи без тела (chats, toc,
//    pluginPanels-маркер, personal-sound в проекте) в набор не попадают вовсе.
//    M2-W3: швы W1 подключены — notes (W1P), video (W1V), сессионные
//    plan/agents/context (W1C) и personal-sound (W1L, вклад слота): строки
//    есть, тела в реестре.
//  • Матрица (c2): личные файлы не проектные; у ребёнка 0 ключей вне снимка;
//    у пользователя нет hygiene и личной фермы; на устройстве нет запрещённых
//    серверных функций; у офлайн-файлов есть причина.
//  • Доработка вердикта 2e375b98: детский снимок обходит plugin:*/__tools__
//    (сторож pluginPanels-маркера) и личная ветка не проверяла тело — обе
//    пробы с РЕАЛЬНЫМИ deps, без заглушки defAvailable: () => true.
//  • Конкурентность (c3, scopeRace): поздняя загрузка вкладов A после перехода
//    в B даёт 0 чужих тел — сессионная панель чужого чата не восстанавливается.
//    Мутация: убрать проверку savedSessionId === currentSessionId в
//    resolveSheetPanel → кейс scopeRace краснеет, откат — зелёный.
//
// Реестр тел (mobilePanelBodies) тянет граф компонентов; окружение vitest —
// node, поэтому хранилища (workspaceState, panelStackState, taskFilters читают
// их при импорте модуля) сидируются ДО импортов — тот же приём, что у
// WorkspacePage.sheetNav.test.tsx.
import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as any).self = globalThis;
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  const sstore = new Map<string, string>();
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  return { store };
});

import {
  resolveMobilePanels, mobileRailKeys, resolveSheetPanel,
  SESSION_PANEL_KEYS, MOBILE_BODY_KEYS, MOBILE_MODAL_KEYS, MOBILE_SLOT_KEYS,
  type MobilePanelDeps, type MobilePanelEntry,
} from './mobilePanels';
import { MOBILE_BODIES } from './mobilePanelBodies';
import { CHAT_RIGHT_KEYS, WORKSPACE_KEYS } from './panelCatalog';
import { PANEL_FEATURE, isFeatureAvailable } from '../../lib/projectCapabilities';
import { ProjectFeature } from '../../types';
import type { Project, Session, ChildSurface } from '../../types';

// ── Фикстуры ──
const serverProject = { id: 'pSrv', name: 'Серверный', rootPath: '/p/srv' } as Project;
const chatA = { id: 'chatA', projectId: 'pSrv' } as Session;
const chatB = { id: 'chatB', projectId: 'pSrv' } as Session;

// Проект на устройстве: серверное содержимое и транскрипт запрещены (матрица бэка)
const deviceProject = {
  id: 'pDev', name: 'На устройстве', deviceId: 'dev1',
  capabilities: {
    host: 'device', deviceId: 'dev1',
    files: { host: 'device', available: true, reason: null, features: [ProjectFeature.Files, ProjectFeature.Git, ProjectFeature.Terminal, ProjectFeature.DevServers, ProjectFeature.Skills] },
    platform: { host: 'device', available: true, reason: null, features: [ProjectFeature.Chat, ProjectFeature.History, ProjectFeature.Tasks, ProjectFeature.Personas, ProjectFeature.Notes] },
    serverContent: { host: 'off', available: false, reason: 'Серверное содержимое недоступно для локального проекта', features: [] },
    transcript: { host: 'off', available: false, reason: null, features: [] },
    exec: { available: true, reason: null },
  },
} as unknown as Project;

// Тот же проект, но устройство не в сети (deviceOfflineLabel даёт причину)
const offlineProject = {
  ...deviceProject,
  device: { name: 'Ноут', online: false, harnessReady: false },
} as unknown as Project;

const childSurface: ChildSurface = { panels: ['files', 'tasks'], composerFeatures: [], feedKinds: [] };

//_deps по умолчанию: все подсистемы и все вклады слота доступны
const depsAll: MobilePanelDeps = {
  isSubsystemEnabled: () => true,
  defAvailable: () => true,
  pluginPanels: [],
};
const projScope = (project: Project, session: Session | null = chatA, fromChat = true, surface: ChildSurface | null = null) =>
  ({ kind: 'project', project, session, fromChat, childSurface: surface } as const);
const keysOf = (entries: MobilePanelEntry[]): string[] => entries.map(e => e.key);

// Ключи-вклады и модалки не входят в MOBILE_BODY_KEYS (тело у вкладов — слот),
// но в реестре тел они есть (characters/voices рендерят defRender)
const REGISTRY_STATIC_KEYS = Object.keys(MOBILE_BODIES).filter(k => k !== '__tools__');

describe('M2-S0 K1: матрица мобильного допуска', () => {
  it('личная область: файлы ЛИЧНЫЕ, проектных ключей нет (сторож б)', () => {
    const entries = resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, depsAll);
    const keys = keysOf(entries);
    // Источник — CHAT_RIGHT_KEYS: ни одного ключа вне него (проектных нет по построению)
    for (const k of keys) expect(CHAT_RIGHT_KEYS).toContain(k);
    // «Файлы» — личный набор (первым — дефолт возврата resolveSheetPanel)
    expect(keys[0]).toBe('files');
    expect(keys).toContain('chatContext');
    expect(keys).not.toContain('docs');
    expect(keys).not.toContain('tasks');
    expect(keys).not.toContain('team');
    // У не-админа нет личной фермы (chatPanelDefAllowed, сторож д)
    const user = keysOf(resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: false }, depsAll));
    expect(user).not.toContain('localModel');
    expect(keysOf(resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, depsAll))).toContain('localModel');
  });

  it('личная область при РЕАЛЬНЫХ deps: «Контекст» остаётся, personal-sound без тела отваливается', () => {
    // Реальный состав вкладов, НЕ заглушка () => true (вердикт 2e375b98, Major 2):
    // вклад (workspace-panel-def) есть только у localModel (фича локальных моделей)
    // и personal-sound (audioEditor manifest: isAvailable projectId === null).
    // chatContext/plan/agents/context — панели чата, вкладов не имеют.
    const realDeps: MobilePanelDeps = {
      isSubsystemEnabled: () => true,
      defAvailable: (key: string) => key === 'localModel' || key === 'personal-sound',
      pluginPanels: [],
    };
    const keys = keysOf(resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, realDeps));
    // «Контекст» — панель чата (defAvailable для неё false, вклад не существует),
    // тело в реестре есть — строка обязана остаться (раньше терялась при реальных deps)
    expect(keys, '«Контекст» личного чата пропал — панель чата решалась по вкладу').toContain('chatContext');
    expect(keys).toContain('files');
    // Вклад-модалка с доступным вкладом — на месте
    expect(keys).toContain('localModel');
    // Сессионные plan/agents/context (W1C): тела в реестре — строки в наборе
    for (const k of ['plan', 'agents', 'context']) expect(keys, `сессионный ${k} без тела в реестре`).toContain(k);
    // «Звук из Личного» (W1L): вклад слота доступен — строка есть
    expect(keys, 'personal-sound с доступным вкладом выпал из набора').toContain('personal-sound');
    // У не-админа нет личной фермы даже с доступным вкладом (chatPanelDefAllowed)
    const user = keysOf(resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: false }, realDeps));
    expect(user).not.toContain('localModel');
    expect(user).toContain('chatContext');
  });

  it('ребёнок: 0 ключей вне снимка поверхности (сторож в)', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, true, childSurface), depsAll);
    const keys = keysOf(entries);
    // __tools__ — псевдоключ экрана каталога, не панель: в снимок не входит по определению
    expect(keys.filter(k => k !== '__tools__')).toEqual(['files', 'tasks']);
    for (const k of keys) if (k !== '__tools__') expect(childSurface.panels).toContain(k);
  });

  it('проект на устройстве: запрещённых серверных функций нет, файловая группа на месте', () => {
    const entries = resolveMobilePanels(projScope(deviceProject), depsAll);
    const keys = keysOf(entries);
    // Серверное содержимое (matrix off): knowledge/docs/dossiers/graph — нет
    expect(keys).not.toContain('knowledge');
    expect(keys).not.toContain('docs');
    expect(keys).not.toContain('dossiers');
    expect(keys).not.toContain('graph');
    // Файловая группа — есть
    expect(keys).toContain('files');
    // Инвариант общий: каждый ключ с матричной парой доступен у проекта
    for (const k of keys) {
      const feature = PANEL_FEATURE[k];
      if (feature) expect(isFeatureAvailable(deviceProject, feature), `ключ ${k} при выключенной возможности`).toBe(true);
    }
  });

  it('устройство не в сети: файлы остаются, но с причиной (c2)', () => {
    const entries = resolveMobilePanels(projScope(offlineProject), depsAll);
    const files = entries.find(e => e.key === 'files');
    expect(files, 'офлайн-файлы пропали — строка обязана остаться с причиной').toBeTruthy();
    expect(files!.unavailableReason).toBeTruthy();
    // Изменения/терминал/сервисы/навыки — та же файловая группа, причина у всех
    for (const k of ['changes', 'terminal', 'preview', 'skills']) {
      expect(entries.find(e => e.key === k)?.unavailableReason, `у ${k} нет причины офлайна`).toBeTruthy();
    }
    // А у онлайн-проекта причины нет
    const online = resolveMobilePanels(projScope(deviceProject), depsAll);
    expect(online.find(e => e.key === 'files')?.unavailableReason).toBeUndefined();
  });

  it('выключенная подсистема пропадает: git выключен — «Изменений» нет', () => {
    const deps: MobilePanelDeps = { ...depsAll, isSubsystemEnabled: k => k !== 'git' };
    const keys = keysOf(resolveMobilePanels(projScope(serverProject), deps));
    expect(keys).not.toContain('changes');
    expect(keys).toContain('files');
  });

  it('из чата добавляется Контекст и сессионные панели (K2, W1C)', () => {
    const chatKeys = keysOf(resolveMobilePanels(projScope(serverProject, chatA, true), depsAll));
    const projKeys = keysOf(resolveMobilePanels(projScope(serverProject, chatA, false), depsAll));
    // «Контекст» чата — тело в реестре есть, строка из чата видна, из проекта нет
    expect(chatKeys).toContain('chatContext');
    expect(projKeys).not.toContain('chatContext');
    // plan/agents/context (W1C): тела в реестре K2 — из чата строки выходят,
    // из проекта (без чата) — нет: сессионные ключи добавляются только при fromChat
    for (const k of ['plan', 'agents', 'context']) {
      expect(chatKeys, `сессионный ${k} без тела в реестре`).toContain(k);
      expect(MOBILE_BODIES[k], `у ${k} нет тела в реестре K2`).toBeTypeOf('function');
      expect(projKeys, `сессионный ${k} вышел из проектного набора`).not.toContain(k);
    }
    for (const k of [...SESSION_PANEL_KEYS]) expect(projKeys).not.toContain(k);
  });

  it('ребёнок: без маркера pluginPanels в снимке нет plugin:* и «Инструменты» (ADR-041)', () => {
    // Проба вердикта 2e375b98 (Major 1): снимок files/tasks + плагин в deps —
    // строки плагина и псевдоключ «Инструменты» в набор ребёнка не попадают
    const deps: MobilePanelDeps = { ...depsAll, pluginPanels: [{ key: 'plugin:acme/x:main', title: 'Main' }] };
    const keys = keysOf(resolveMobilePanels(projScope(serverProject, chatA, true, childSurface), deps));
    expect(keys, 'строка плагина прорвалась через детский снимок').not.toContain('plugin:acme/x:main');
    expect(keys, '«Инструменты» прорвались через детский снимок').not.toContain('__tools__');
    // Маркер в снимке — семья разрешена явно (решение владельца): строки есть
    const withMarker: ChildSurface = { panels: ['files', 'tasks', 'pluginPanels'], composerFeatures: [], feedKinds: [] };
    const keysWith = keysOf(resolveMobilePanels(projScope(serverProject, chatA, true, withMarker), deps));
    expect(keysWith).toContain('plugin:acme/x:main');
    expect(keysWith).toContain('__tools__');
    // Взрослый (снимок null) — как раньше: плагин и «Инструменты» на месте
    const adult = keysOf(resolveMobilePanels(projScope(serverProject, chatA, true, null), deps));
    expect(adult).toContain('plugin:acme/x:main');
    expect(adult).toContain('__tools__');
  });

  it('по строке на каждую разрешённую панель плагина (plugin:*)', () => {
    const deps: MobilePanelDeps = {
      ...depsAll,
      pluginPanels: [{ key: 'plugin:acme/x:main', title: 'Main' }],
    };
    const entries = resolveMobilePanels(projScope(serverProject), deps);
    const plug = entries.find(e => e.key === 'plugin:acme/x:main');
    expect(plug, 'строки панели плагина нет').toBeTruthy();
    expect(plug!.title).toBe('Main');
    expect(plug!.onRail).toBe(false);
  });
});

describe('M2-S0 K1↔K2: пара «строка ↔ тело» в обе стороны (сторож а, c1)', () => {
  it('каждая строка набора имеет тело: реестр, модалка или плагин', () => {
    const entries = resolveMobilePanels(projScope(serverProject), depsAll);
    for (const e of entries) {
      if (e.key.startsWith('plugin:')) continue; // тело — карточки хоста (pluginFrames)
      if (e.presentation === 'modal') {
        expect(MOBILE_MODAL_KEYS, `модалка ${e.key} не в таблице модалок`).toContain(e.key);
        continue;
      }
      // Хвост 02b55948: 'projectSettings' — псевдоключ-ЭКРАН: строка каталога
      // ведёт в оверлей хоста (WorkspacePage.onPanel закрывает шторку и открывает
      // экран настроек), тела в шторке у него по построению нет
      if (e.key === 'projectSettings') continue;
      expect(MOBILE_BODIES[e.key], `у строки ${e.key} нет тела в реестре`).toBeTypeOf('function');
    }
  });

  it('заглушек нет: ключи без тела (chats/toc/маркер/personal-sound) в набор не попадают', () => {
    // M2-W3: notes и video подключены швами W1 (тела в реестре) — строки есть;
    // остальным ключам тела нет — строк нет
    const keys = keysOf(resolveMobilePanels(projScope(serverProject), depsAll));
    for (const ghost of ['chats', 'toc', 'pluginPanels', 'personal-sound']) {
      expect(keys, `ключ-заглушка ${ghost} попал в набор`).not.toContain(ghost);
    }
    // Подключённые швы W1: строка есть у каждого (пара K1↔K2 в прямую сторону)
    expect(keys).toContain('notes');
    expect(keys).toContain('video');
    // И реестр тел не обещает больше, чем даёт резолвер (пара в обратную сторону)
    for (const k of REGISTRY_STATIC_KEYS) {
      if (MOBILE_SLOT_KEYS.includes(k)) continue; // вклад слота: доступен по defAvailable
      expect(keys, `тело ${k} есть, а строки в наборе нет`).toContain(k);
    }
  });

  it('вклады слота: есть вклад и isAvailable — строка есть; вклада нет — строки нет', () => {
    const noDefs: MobilePanelDeps = { ...depsAll, defAvailable: () => false };
    const keysNo = keysOf(resolveMobilePanels(projScope(serverProject), noDefs));
    for (const k of MOBILE_SLOT_KEYS) expect(keysNo).not.toContain(k);
    for (const k of MOBILE_MODAL_KEYS) expect(keysNo).not.toContain(k);
    // Пользователь без admin-вкладов: hygiene и localModel недоступны (сторож д)
    const userDefs: MobilePanelDeps = {
      ...depsAll,
      defAvailable: (key) => !MOBILE_MODAL_KEYS.includes(key),
    };
    const keysUser = keysOf(resolveMobilePanels(projScope(serverProject), userDefs));
    expect(keysUser).not.toContain('hygiene');
    expect(keysUser).not.toContain('localModel');
    expect(keysUser).toContain('characters');
  });

  it('реестр тел покрывает MOBILE_BODY_KEYS и не больше статических', () => {
    // Реестр = ключи реестра наборов + вклады слота (defRender) — лишних тел нет
    const expected = [...MOBILE_BODY_KEYS.filter(k => k !== '__tools__'), ...MOBILE_SLOT_KEYS];
    expect(REGISTRY_STATIC_KEYS.sort()).toEqual(expected.sort());
  });
});

describe('M2-S0 K3/K4: рельса и актуальность сохранённой панели', () => {
  it('рельса: фиксированные места области, пересечённые с набором', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, true), depsAll);
    expect(mobileRailKeys(projScope(serverProject, chatA, true), entries)).toEqual(['files', 'tasks', 'changes', 'chatContext']);
    const projEntries = resolveMobilePanels(projScope(serverProject, chatA, false), depsAll);
    // E (Q3): «Команда» с рельса П-проекта убрана — секция проекта
    expect(mobileRailKeys(projScope(serverProject, chatA, false), projEntries)).toEqual(['files', 'tasks', 'changes']);
    // Личная рельса: фиксированные места ∩ набор. W1C подключён — plan/agents
    // в наборе и на рельсе в фиксированном порядке K3 (пересечение, не фиксация)
    const personal = resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, depsAll);
    expect(mobileRailKeys({ kind: 'personal', session: chatA, isAdmin: true }, personal)).toEqual(['files', 'chatContext', 'plan', 'agents']);
    // Выключенная подсистема: задач нет — и на рельсе их нет (пересечение, не фиксация)
    const noTasks: MobilePanelDeps = { ...depsAll, isSubsystemEnabled: k => k !== 'tasks' };
    const entriesNoTasks = resolveMobilePanels(projScope(serverProject, chatA, true), noTasks);
    expect(mobileRailKeys(projScope(serverProject, chatA, true), entriesNoTasks)).not.toContain('tasks');
  });

  it('resolveSheetPanel: неизвестный/чужой ключ откатывается на первый разрешённый', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, true), depsAll);
    // Сохранённый ключ, которого нет в наборе (старая раскладка с chats —
    // сегмент проекта, в набор панелей не входит) → files
    expect(resolveSheetPanel('chats', null, entries, 'chatA')).toBe('files');
    // E (И5, таблица 7.4 вход 3): сохранённая панель 'team' — ключа больше нет
    // (Q3: «Команда» секция, пара ключ-тело удалена) → откат К4 на первый
    // разрешённый (И5: сохранённая панель не открывает пустой слой)
    expect(resolveSheetPanel('team', null, entries, 'chatA')).toBe('files');
    expect(MOBILE_BODIES.team, 'тело team вернулось в реестр').toBeUndefined();
    // Пустой набор — слоя нет ('')
    expect(resolveSheetPanel('files', null, [], 'chatA')).toBe('');
    // Не-сессионная панель живёт в области, не в чате: другой чат её не сбрасывает
    expect(resolveSheetPanel('tasks', 'chatA', entries, 'chatB')).toBe('tasks');
  });

  // c3 (scopeRace): поздняя загрузка вкладов A после перехода в B.
  // «Вклад A» — сессионная панель, открытая в чате A (сохранена с sessionId A).
  // После перехода в чат B тот же ответ стора не должен давать чужое тело:
  // мутация «убрать проверку savedSessionId === currentSessionId» красит этот кейс.
  it('scopeRace: сессионная панель чужого чата не восстанавливается — 0 чужих тел', () => {
    const entriesB = resolveMobilePanels(projScope(serverProject, chatB, true), depsAll);
    const saved = { panel: 'chatContext', sessionId: 'chatA' };
    const panel = resolveSheetPanel(saved.panel, saved.sessionId, entriesB, 'chatB');
    expect(panel, 'чужой chatContext восстановлен в чате B').not.toBe('chatContext');
    // Тело у восстановленного — своё (есть в реестре, не заглушка)
    expect(MOBILE_BODIES[panel]).toBeTypeOf('function');
    // В ТОМ ЖЕ чате панель восстанавливается — проверка не «палит» легальный случай
    expect(resolveSheetPanel(saved.panel, saved.sessionId, entriesB, 'chatA')).toBe('chatContext');
    // Сессионный ключ без сохранённой сессии (битая запись) — тоже откат
    expect(resolveSheetPanel('chatContext', null, entriesB, 'chatB')).toBe('files');
  });

  it('состав набора серверного проекта не пуст и не дублирует ключи', () => {
    const keys = keysOf(resolveMobilePanels(projScope(serverProject), depsAll));
    expect(keys.length).toBeGreaterThan(5);
    expect(new Set(keys).size).toBe(keys.length);
    // Все статические ключи набора — из реестра панелей (ключ-самострой не
    // появляется). Исключения — псевдоключи, не входящие в WORKSPACE_KEYS по
    // постановке: '__tools__' (экран каталога), 'overview' (J, фича b2655510,
    // возврат доступа: мобильная панель «Обзор проекта», десктоп не трогаем)
    // и 'projectSettings' (хвост 02b55948, та же фича: строка-вход в экран
    // настроек взрослого проекта, десктоп не трогаем)
    for (const k of keys) {
      if (k.startsWith('plugin:') || k === '__tools__' || k === 'overview' || k === 'projectSettings') continue;
      expect(WORKSPACE_KEYS).toContain(k);
    }
  });

  // J (фича b2655510, возврат доступа, вариант 1): «Обзор проекта» — панель
  // в шторке. Сторож И4 (пара ключ-тело) и И5 (сохранённая панель не открывает
  // пустой слой) — по образцу существующих ключей
  it('J: панель overview в наборе взрослого проекта, тело в реестре, у ребёнка и в Л нет', () => {
    // Обе ветки проектной области (из проекта и из чата): строка есть, заголовок
    // и место — по постановке; дефолт возврата (keys[0]) не смещён
    for (const fromChat of [false, true]) {
      const entries = resolveMobilePanels(projScope(serverProject, chatA, fromChat), depsAll);
      const e = entries.find(x => x.key === 'overview');
      expect(e, `строка 'overview' пропала из набора (fromChat=${fromChat})`).toBeTruthy();
      expect(e!.group).toBe('project');
      expect(e!.onRail).toBe(false);
      expect(e!.presentation).toBe('sheet');
      expect(e!.title).toBe('Обзор проекта');
      expect(entries[0].key, 'дефолт возврата сместился').toBe('files');
    }
    // И4: у строки есть тело в реестре (сторожа а/б пары выше — общие)
    expect(MOBILE_BODIES.overview, 'у строки overview нет тела в реестре').toBeTypeOf('function');
    // Ребёнок: детский снимок ключа не содержит (default-deny) — строки нет
    const child = keysOf(resolveMobilePanels(projScope(serverProject, chatA, true, childSurface), depsAll));
    expect(child, '«Обзор проекта» прорвался через детский снимок').not.toContain('overview');
    // Личная область: проектного ключа нет по построению
    const personal = keysOf(resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, depsAll));
    expect(personal, '«Обзор проекта» попал в личную область').not.toContain('overview');
    // И5: сохранённая панель 'overview' — ключ в наборе, восстанавливается
    // (не сессионная: чужой чат её не сбрасывает)
    const entries = resolveMobilePanels(projScope(serverProject, chatA, true), depsAll);
    expect(resolveSheetPanel('overview', null, entries, null)).toBe('overview');
    expect(resolveSheetPanel('overview', 'chatA', entries, 'chatB')).toBe('overview');
  });

  // Хвост 02b55948 (фича b2655510): «Настройки проекта» — строка каталога
  // ВЗРОСЛОГО проекта, ведущая в экран настроек (не панелью шторки). Мобильный
  // вход в настройки был только в меню «⋯ Ещё», а оно рисуется лишь в детской
  // ветке шапки — строка была для взрослого недостижима. Мутации, красящие кейс:
  // убрать push 'projectSettings' из projectEntries → «строка пропала»;
  // убрать гейт !childSurface → «прорвалась через детский снимок»
  it('02b55948: строка «Настройки проекта» — у взрослого экрана-вход, у ребёнка и в Л нет', () => {
    // Обе ветки проектной области (из проекта и из чата): строка есть, группа,
    // способ показа и заголовок — по постановке; дефолт возврата (keys[0]) не смещён
    for (const fromChat of [false, true]) {
      const entries = resolveMobilePanels(projScope(serverProject, chatA, fromChat), depsAll);
      const e = entries.find(x => x.key === 'projectSettings');
      expect(e, `строка 'projectSettings' пропала из набора (fromChat=${fromChat})`).toBeTruthy();
      expect(e!.group).toBe('project');
      expect(e!.onRail).toBe(false);
      expect(e!.presentation).toBe('screen');
      expect(e!.title).toBe('Настройки проекта');
      expect(entries[0].key, 'дефолт возврата сместился').toBe('files');
    }
    // Ребёнок: default-deny — детского входа в настройки нет, строки нет
    const child = keysOf(resolveMobilePanels(projScope(serverProject, chatA, true, childSurface), depsAll));
    expect(child, '«Настройки проекта» прорвались через детский снимок').not.toContain('projectSettings');
    // Личная область: проектного ключа нет по построению
    const personal = keysOf(resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, depsAll));
    expect(personal, '«Настройки проекта» попали в личную область').not.toContain('projectSettings');
    // Инвариант постановки: псевдоключ НЕ входит в десктопный набор WORKSPACE_KEYS
    expect((WORKSPACE_KEYS as readonly string[]).includes('projectSettings')).toBe(false);
  });
});