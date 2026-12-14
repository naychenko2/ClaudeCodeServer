// M2-W3 · набор рельса/допуск (c1) и конкурентность шторки (sheetRace, c3):
//  • K3: порядок быстрых мест = «фиксированный порядок K3 ∩ разрешённые ключи»,
//    недопущенные сняты без перестановки и без дыр; «Все панели» ведёт в каталог.
//  • sheetRace: двойной тап → 1 действие; смена области A→B отбрасывает
//    запоздалый результат A; отказ освобождает замок.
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
});

import {
  resolveMobilePanels, mobileRailKeys, resolveSheetPanel, createSheetRace,
  MOBILE_RAIL_KEYS, type MobilePanelDeps, type MobilePanelEntry,
} from './mobilePanels';
import { CHAT_RIGHT_KEYS } from './panelCatalog';
import { ProjectFeature } from '../../types';
import type { Project, Session, ChildSurface } from '../../types';

// ── Фикстуры ──
const serverProject = { id: 'pSrv', name: 'Серверный', rootPath: '/p/srv' } as Project;
const chatA = { id: 'chatA', projectId: 'pSrv' } as Session;
const chatB = { id: 'chatB', projectId: 'pSrv' } as Session;
const childSurface: ChildSurface = { panels: ['files', 'tasks'], composerFeatures: [], feedKinds: [] };
const depsAll: MobilePanelDeps = { isSubsystemEnabled: () => true, defAvailable: () => true, pluginPanels: [] };
const projScope = (project: Project, session: Session | null = chatA, fromChat = true, surface: ChildSurface | null = null) =>
  ({ kind: 'project', project, session, fromChat, childSurface: surface } as const);
const keysOf = (entries: MobilePanelEntry[]): string[] => entries.map(e => e.key);

// Проект на устройстве: серверное содержимое запрещено — для пробы частичного допуска
const deviceProject = {
  id: 'pDev', name: 'На устройстве', deviceId: 'dev1',
  capabilities: {
    host: 'device', deviceId: 'dev1',
    files: { host: 'device', available: true, reason: null, features: [ProjectFeature.Files, ProjectFeature.Git, ProjectFeature.Terminal, ProjectFeature.DevServers, ProjectFeature.Skills] },
    platform: { host: 'device', available: true, reason: null, features: [ProjectFeature.Chat, ProjectFeature.History, ProjectFeature.Tasks, ProjectFeature.Personas] },
    serverContent: { host: 'off', available: false, reason: 'Серверное содержимое недоступно', features: [] },
    transcript: { host: 'off', available: false, reason: null, features: [] },
    exec: { available: true, reason: null },
  },
} as unknown as Project;
const offlineProject = { ...deviceProject, device: { name: 'Ноут', online: false, harnessReady: false } } as unknown as Project;

describe('M2-W3 K3: быстрые места — порядок K3, пересечённый с допуском', () => {
  // E (фича b2655510, Q3): «Команда» с рельса П-проекта убрана — секция проекта
  it('проект без чата (полный допуск): порядок в точности K3', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, false), depsAll);
    const rail = mobileRailKeys(projScope(serverProject, chatA, false), entries);
    expect(rail).toEqual(['files', 'tasks', 'changes']);
    expect(rail).toEqual(MOBILE_RAIL_KEYS.project.filter(k => keysOf(entries).includes(k)));
  });

  it('проектный чат (полный допуск): Контекст к трём местам рельса', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, true), depsAll);
    const rail = mobileRailKeys(projScope(serverProject, chatA, true), entries);
    expect(rail).toEqual(['files', 'tasks', 'changes', 'chatContext']);
  });

  it('частичный допуск (устройство: серверное содержимое запрещено): без перестановки и дыр', () => {
    const entries = resolveMobilePanels(projScope(deviceProject, chatA, true), depsAll);
    const rail = mobileRailKeys(projScope(deviceProject, chatA, true), entries);
    // К3-порядок сохранён: keys rail — подпоследовательность фиксированного списка
    const fixed = MOBILE_RAIL_KEYS.chat;
    const idx = rail.map(k => fixed.indexOf(k));
    for (let i = 1; i < idx.length; i++) expect(idx[i]).toBeGreaterThan(idx[i - 1]);
    // Серверное содержимое запрещено — его ключей нет; файловая группа на
    // устройстве доступна и остаётся. 'team' (E, Q3) — не панель вовсе: секция
    // проекта, в наборе его нет ни на устройстве, ни на сервере
    expect(keysOf(entries)).not.toContain('dossiers');
    expect(keysOf(entries)).not.toContain('team');
    expect(keysOf(entries)).toContain('files');
  });

  it('детский снимок: запретные пункты не на рельсе', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, false, childSurface), depsAll);
    const rail = mobileRailKeys(projScope(serverProject, chatA, false, childSurface), entries);
    for (const k of rail) expect(childSurface.panels).toContain(k);
    expect(rail).toEqual(['files', 'tasks']);
  });

  it('пустой допуск: 0 пунктов и 0 открытых слоёв', () => {
    const entries = resolveMobilePanels(projScope(serverProject, chatA, false, { panels: [], composerFeatures: [], feedKinds: [] }), depsAll);
    expect(mobileRailKeys(projScope(serverProject, chatA, false, { panels: [], composerFeatures: [], feedKinds: [] }), entries)).toEqual([]);
    // Вызывающий слой не открывает: пустой набор даёт пустую панель
    expect(resolveSheetPanel(null, null, entries, chatA.id)).toBe('');
  });
});

describe('M2-W3 K3: личная область и офлайн', () => {
  it('личная область: файлы и чатные панели, 0 проектных пунктов на рельсе', () => {
    const entries = resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, depsAll);
    const rail = mobileRailKeys({ kind: 'personal', session: chatA, isAdmin: true }, entries);
    // Порядок — фиксированный личный K3 без дыр
    const fixed = MOBILE_RAIL_KEYS.personal;
    const idx = rail.map(k => fixed.indexOf(k));
    for (let i = 1; i < idx.length; i++) expect(idx[i]).toBeGreaterThan(idx[i - 1]);
    expect(rail[0]).toBe('files');
    // 0 проектных пунктов: личная рельса — только ключи личного набора
    for (const k of rail) expect(CHAT_RIGHT_KEYS).toContain(k);
  });

  it('офлайн-файлы: строка остаётся с различимой причиной', () => {
    const entries = resolveMobilePanels(projScope(offlineProject, chatA, true), depsAll);
    const files = entries.find(e => e.key === 'files');
    expect(files, 'офлайн-файлы не должны пропадать из набора').toBeTruthy();
    expect(files?.unavailableReason, 'причина офлайна не показана').toBeTruthy();
  });
});

describe('M2-W3 sheetRace: конкурентность области шторки', () => {
  it('двойной повтор до завершения: замок по ключу даёт 1 действие', () => {
    const race = createSheetRace();
    race.adopt('project|chatA');
    expect(race.tryBegin('project|chatA|notes')).toBe(true);
    expect(race.tryBegin('project|chatA|notes')).toBe(false);
    expect(race.tryBegin('project|chatA|plan')).toBe(true);
    race.end('project|chatA|notes');
    expect(race.tryBegin('project|chatA|notes')).toBe(true);
  });

  it('смена области A→B: поздний результат A отброшен', () => {
    const race = createSheetRace();
    race.adopt('project|chatA');
    const genA = race.generation();
    race.adopt('project|chatB');
    expect(race.isCurrent(genA, 'project|chatA')).toBe(false);
    expect(race.isCurrent(race.generation(), 'project|chatB')).toBe(true);
  });

  it('возврат в тот же чат A: поколение не откатывается', () => {
    const race = createSheetRace();
    race.adopt('project|chatA');
    const genA = race.generation();
    race.adopt('project|chatB');
    race.adopt('project|chatA');
    expect(race.isCurrent(genA, 'project|chatA')).toBe(false);
  });

  it('отказ: замок освобождён, ключ верен — повтор делает человек', () => {
    const race = createSheetRace();
    race.adopt('personal|chatA');
    expect(race.tryBegin('personal|chatA|notes')).toBe(true);
    race.end('personal|chatA|notes');
    expect(race.tryBegin('personal|chatA|notes')).toBe(true);
  });
});



