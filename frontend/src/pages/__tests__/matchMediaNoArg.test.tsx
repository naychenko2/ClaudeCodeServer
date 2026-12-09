// Класс дефекта «подписка matchMedia дереференсит аргумент события» (R-Гейт-фикс-2,
// случался дважды: breakpoints.ts → ProjectListPage): обработчик 'change' читал
// e.matches, а поддельный matchMedia в тестах будит слушателей без аргумента →
// TypeError. Один харнес на все три места: useWide (ProjectListPage), useIsMobile
// и useIsTouch (lib/breakpoints). Мутация «вернуть e.matches» в любом из них
// краснит этот тест: без аргумента — TypeError, с аргументом — состояние берёт
// не то, что говорит mq.matches.
//
// Окружение — node + linkedom, как в IntroDoneStrip.test: тяжёлые импорты страницы
// замокированы заглушками (проверяется хук, не вёрстка списка проектов).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// --- Фейк matchMedia: matches меняется вручную, fire() будит живых слушателей
// с аргументом или без — ровно то, что делает поддельный matchMedia из граблей Р19 ---
interface FakeMql {
  matches: boolean;
  listeners: Set<(e?: { matches: boolean }) => void>;
  addEventListener: (type: string, cb: (e?: { matches: boolean }) => void) => void;
  removeEventListener: (type: string, cb: (e?: { matches: boolean }) => void) => void;
  addListener: (cb: (e?: { matches: boolean }) => void) => void;
  removeListener: (cb: (e?: { matches: boolean }) => void) => void;
  fire: (e?: { matches: boolean }) => void;
}

function makeFakeMql(matches: boolean): FakeMql {
  const mql: FakeMql = {
    matches,
    listeners: new Set(),
    addEventListener: (_t, cb) => { mql.listeners.add(cb); },
    removeEventListener: (_t, cb) => { mql.listeners.delete(cb); },
    addListener: (cb) => { mql.listeners.add(cb); },
    removeListener: (cb) => { mql.listeners.delete(cb); },
    fire: (e) => { for (const l of [...mql.listeners]) l(e); },
  };
  return mql;
}

// --- Заглушки тяжёлых импортов ProjectListPage (проверяется хук, не страница) ---
// vi.hoisted — фабрика вызывается из хоisting'нутых vi.mock и не может
// ссылаться на обычные top-level переменные (правило vitest)
const nullComp = vi.hoisted(() => (name: string) => ({ __esModule: true, [name]: () => null }));
vi.mock('../../lib/api', () => ({
  api: {
    projects: { list: async () => [] },
    projectGroups: { list: async () => [] },
    sessions: { list: async () => [] },
  },
}));
vi.mock('../../hooks/useOnline', () => ({ __esModule: true, useOnline: () => true }));
vi.mock('../../lib/offline', () => ({ __esModule: true, OfflineError: class OfflineError extends Error {} }));
vi.mock('../../lib/featureFlags', () => ({ __esModule: true, FLAGS: { spheres: 'spheres' }, useFeature: () => false }));
vi.mock('../../lib/signalr', () => ({ __esModule: true, onProjectAccessRevoked: () => () => {} }));
vi.mock('../../features/projects/useAllProjects', () => ({ __esModule: true, onProjectIconBackfilled: () => () => {} }));
vi.mock('../../components/ui', () => ({
  __esModule: true,
  Button: () => null,
  Chip: () => null,
  EmptyState: () => null,
  IconButton: () => null,
  IslandScaffold: () => null,
  Notice: () => null,
}));
vi.mock('../../components/ui/PageCanvas', () => ({ __esModule: true, PageCanvas: () => null }));
vi.mock('../../components/Toolbar', () => ({ __esModule: true, PillSwitch: () => null, MobileToolbarHeader: () => null }));
vi.mock('../../components/HubHeader', () => ({ __esModule: true, HubHeader: () => null }));
vi.mock('../../features/projects/ProjectCard', () => nullComp('ProjectCard'));
vi.mock('../../features/projects/ProjectRow', () => nullComp('ProjectRow'));
vi.mock('../../features/projects/ProjectSidebar', () => nullComp('ProjectSidebar'));
vi.mock('../../features/projects/dialogs/AddProjectDialog', () => nullComp('AddProjectDialog'));
vi.mock('../../features/projects/dialogs/EditDialog', () => nullComp('EditDialog'));
vi.mock('../../features/projects/dialogs/DeleteDialog', () => nullComp('DeleteDialog'));
vi.mock('../../features/projects/dialogs/MoveToGroupDialog', () => nullComp('MoveToGroupDialog'));
vi.mock('../../features/projects/dialogs/GroupManagerDialog', () => nullComp('GroupManagerDialog'));
vi.mock('../../features/spheres/SphereHeader', () => nullComp('SphereHeader'));
vi.mock('../../features/spheres/SphereDialog', () => nullComp('SphereDialog'));
vi.mock('../../features/spheres/SphereDeleteDialog', () => nullComp('SphereDeleteDialog'));
vi.mock('../../features/spheres/RemoveFromSphereDialog', () => nullComp('RemoveFromSphereDialog'));
vi.mock('../../features/spheres/SpherePage', () => nullComp('SpherePage'));
vi.mock('../../workspace/PanelZone', () => ({ __esModule: true, PanelZone: () => null }));
vi.mock('../../workspace/panelStackState', () => ({ __esModule: true, projectsPanels: {} }));
vi.mock('../../workspace/panelCatalog', () => ({ __esModule: true, PROJECTS_KEYS: [] }));

import { useIsMobile, useIsTouch } from '../../lib/breakpoints';
import { useWide } from '../ProjectListPage';

// --- Харнес: монтирует хук-зонд и отдаёт его текущее значение ---
let unmount: (() => void) | null = null;
function mountHook(hook: () => boolean): () => boolean {
  let value: boolean = undefined as unknown as boolean;
  function Probe() { value = hook(); return null; }
  const root = createRoot(doc.getElementById('root')!);
  act(() => { root.render(createElement(Probe)); });
  unmount = () => { act(() => { root.unmount(); }); };
  return () => value;
}

const hooks: Array<[string, () => boolean]> = [
  ['useWide (ProjectListPage)', useWide],
  ['useIsMobile (breakpoints)', useIsMobile],
  ['useIsTouch (breakpoints)', useIsTouch],
];

for (const [name, hook] of hooks) {
  describe(`${name} · подписка matchMedia без аргумента события`, () => {
    let mql: FakeMql;

    beforeEach(() => {
      mql = makeFakeMql(false);
      (win as { matchMedia: (q: string) => FakeMql }).matchMedia = () => mql;
    });
    afterEach(() => { unmount?.(); unmount = null; });

    it('listener вызван БЕЗ аргумента: состояние обновляется из mq.matches, без TypeError', () => {
      const get = mountHook(hook);
      expect(get()).toBe(false);
      expect(mql.listeners.size).toBe(1); // подписка перехвачена

      mql.matches = true;
      // мутация «e.matches» здесь падает: аргумента у вызова нет
      expect(() => act(() => { mql.fire(); })).not.toThrow();
      expect(get()).toBe(true);
    });

    it('listener вызван С аргументом и без: состояние следует за mq.matches, не за аргументом', () => {
      const get = mountHook(hook);

      // событие «врёт» про matches: состояние обязано взять mq.matches (true), не e.matches (false)
      mql.matches = true;
      act(() => { mql.fire({ matches: false }); });
      expect(get()).toBe(true);

      // обратное переключение без аргумента
      mql.matches = false;
      act(() => { mql.fire(); });
      expect(get()).toBe(false);
    });
  });
}