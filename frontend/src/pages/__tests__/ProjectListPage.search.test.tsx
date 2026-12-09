// М-4 (дефект 13e12295, QA a5988083): поле поиска проектов — тач-цель ≥ 40 px и
// доступное имя. ui_probe #/projects на 360/390 находил input 224×21 без имени:
// у самого input высота была авто (~21 px), aria-label не было (placeholder в
// находке пробы не подменяет имя). Сторож — живой рендер страницы на 360:
// input несёт aria-label и высоту ≥ 40.
// Мутации, красящие кейс: убрать aria-label; вернуть высоту 21/auto — оба красные.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr } from '../../components/chat/__tests__/fakeDom';

// ── localStorage / sessionStorage + минимальный document: многие либы пишут
//     documentElement/getElementById на уровне модуля (HubHeader-цепочка, themeMode) ──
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
  const mkNode = () => ({
    nodeType: 1, nodeName: 'DIV', style: { setProperty: () => {}, removeProperty: () => {} },
    dataset: {}, attributes: {}, childNodes: [], appendChild: (c: any) => c,
    setAttribute: () => {}, getAttribute: () => null, addEventListener: () => {}, removeEventListener: () => {},
  });
  (globalThis as any).document = (globalThis as any).document ?? {
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, dataset: {} },
    body: mkNode(), head: mkNode(),
    createElement: mkNode, createElementNS: (_ns: string, t: string) => ({ ...mkNode(), nodeName: t.toUpperCase() }),
    createTextNode: (t: string) => ({ nodeType: 3, nodeValue: t }),
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener: () => {}, removeEventListener: () => {},
  };
  return { store, sstore };
});

// ── транспорт и тяжёлые шапки: no-op / заглушки (состав — по образцу sheetNav-теста) ──
vi.mock('../../lib/api', () => {
  const api: any = {
    projects: { list: () => Promise.resolve([]) },
    projectGroups: { list: () => Promise.resolve([]) },
    sessions: { list: () => Promise.resolve([]) },
  };
  return { api, setGitSessionContext: () => {} };
});
// Транспорт: no-op (набор — как в sheetNav-тесте; imageBackfill/useAllProjects
// подписывают onMessage при монтировании страницы)
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    onProjectAccessRevoked: sub,
    joinProject: act, leaveProject: act, joinSession: act, leaveSession: act,
    joinUser: act, leaveUser: act, sendMessage: act, respondPermission: act,
    interruptSession: act, compactSession: act, answerQuestion: act, respondPlan: act,
    respondTeamPlan: act, respondTeamEscalation: act, setMode: act, resetConnection: act,
    joinPreviewLog: act, leavePreviewLog: act,
  };
});
vi.mock('../../hooks/useOnline', () => ({ __esModule: true, useOnline: () => true }));
// Реестр слотов тянет @module-federation/runtime — его глобальный код падает в node
// (Cannot convert undefined or null to object); тот же мок, что у sheetNav-теста
vi.mock('../../lib/subsystems/registry', () => ({
  __esModule: true,
  useSlot: () => [], useSlotItem: () => null,
  loadSubsystemRemotes: () => Promise.resolve(),
  getSubsystem: () => undefined,
  getSubsystemTab: () => undefined,
  REVEAL_PANEL_EVENT: 'cc-reveal-panel', SLOT_WORKSPACE_PANEL_DEF: { id: 'workspace' },
}));
// HubHeader тянет IconButton (document.getElementById на уровне модуля) — заглушка
vi.mock('../../components/HubHeader', () => ({
  __esModule: true,
  HubHeader: () => null,
  PRODUCT_HISTORY_EVENT: 'open-product-history',
  productHistorySeenKey: (userId?: string | null) => `cc_ph_seen${userId ? '_' + userId : ''}`,
}));

import { ProjectListPage } from '../ProjectListPage';

const auth = { serverUrl: 'http://x', token: 't', username: 'an', displayName: 'Ан' } as any;

describe('ProjectListPage: поле поиска — тач-цель ≥ 40 px и доступное имя (М-4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installFakeDom();
    const win = globalThis as any;
    win.window.innerWidth = 360;
    win.window.innerHeight = 800;
    win.window.location = { hash: '#/projects', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
    win.window.history = { state: null, back: () => {}, go: () => {}, forward: () => {}, length: 1, pushState: () => {}, replaceState: () => {} };
    win.window.getComputedStyle = () => ({ overflowY: 'visible', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' });
    win.getComputedStyle = win.window.getComputedStyle;
    win.window.getSelection = () => null;
    win.window.requestAnimationFrame = (cb: any) => { cb(0); return 1; };
    win.window.cancelAnimationFrame = () => {};
    win.requestAnimationFrame = win.window.requestAnimationFrame;
    win.cancelAnimationFrame = win.window.cancelAnimationFrame;
    win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.Image = class { set src(_v: string) {} onload: any; onerror: any; width = 0; height = 0; };
    store.clear(); sstore.clear();
  });
  afterEach(() => { vi.useRealTimers(); uninstallFakeDom(); vi.restoreAllMocks(); });

  it('input несёт aria-label и высоту ≥ 40 px (мутация: убрать имя / высоту → red)', async () => {
    const { root, container } = mount(createElement(ProjectListPage, {
      onOpen: () => {}, onLogout: () => {}, auth, onHubTab: () => {},
    } as any));
    try {
      await act(async () => { vi.advanceTimersByTime(100); }); // loadState → ok, список отрисован
      const input = findNodeByAttr(container as any, 'placeholder', 'Поиск проектов…');
      expect(input, 'поля поиска нет').not.toBeNull();
      expect(input.getAttribute('aria-label'), 'у поля нет доступного имени (М-4)').toBe('Поиск проектов');
      const h = parseFloat(input.style.height ?? '');
      expect(h, `высота поля ${input.style.height || '(авто)'} < 40 px (М-4)`).toBeGreaterThanOrEqual(40);
    } finally { root.unmount(); }
  });
});