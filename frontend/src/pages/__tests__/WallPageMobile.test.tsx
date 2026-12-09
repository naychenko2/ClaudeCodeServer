// Х8д (вердикт R-Х8 п.1): стена на мобиле обязана инициализироваться. До правки
// initWall звался под гвардом `if (active)` (active = w > MOBILE_MAX), на телефоне
// он равен false — wallStore.loaded оставался false навсегда, и мобильная ветка
// рендера показывала три серых карточки-скелета: состояния «данные» и «пусто»
// были недостижимы. Тест рендерит WallPage при ширине 360 на РЕАЛЬНОМ wallStore
// (мок только у api/signalr) и проверяет всю цепочку: mount → эффект → initWall →
// refresh → api.wall.get → loaded → карточки (или пустое состояние).
//
// Мутация к «гвард убран»: вернуть в WallPage `if (active)` перед initWall →
// api.wall.get не зовётся, карточек нет (вечный скелет) — тесты краснеют.
// Окружение — node + fakeDom (как в WorkspacePage.child.test.tsx); размеры не меряем,
// важен сам факт инициализации и рендер состояний из стора.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { AuthState, Project, Session } from '../../types';

// ── Хранилища: их читают модули при импорте (panelStackState, wallMode, offline) ──
vi.hoisted(() => {
  const mk = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
      clear: () => m.clear(),
    };
  };
  (globalThis as unknown as { localStorage: Storage }).localStorage = mk() as unknown as Storage;
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = mk() as unknown as Storage;
});

// ── Мок-транспорт: стена на РЕАЛЬНОМ сторе, снимок приходит через api ──
const apiMock = vi.hoisted(() => ({
  wallGet: vi.fn(),
  projectsList: vi.fn(),
  chatsGet: vi.fn(),
}));
vi.mock('../../lib/api', () => ({
  api: {
    wall: { get: apiMock.wallGet, put: vi.fn(async () => ({ chats: [] })) },
    projects: { list: apiMock.projectsList },
    chats: { get: apiMock.chatsGet },
  },
}));
vi.mock('../../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
  joinProject: async () => {},
}));
vi.mock('../../lib/chatReadState', () => ({ markChatRead: () => {} }));

// Стенные компоненты и тяжёлые соседи: в мобильной ветке не рендерятся, но импорт
// обязан грузиться. Мокнут, чтобы тест не тянул их зависимости.
vi.mock('../../components/HubHeader', () => ({ HubHeader: () => null }));
vi.mock('../../features/wall/WallColumn', () => ({ WallColumn: () => null }));
vi.mock('../../features/wall/WallPicker', () => ({ WallPicker: () => null }));
vi.mock('../../features/wall/WallDock', () => ({ WallDock: () => null }));
vi.mock('../../features/wall/WallOverlay', () => ({ WallOverlay: () => null }));
vi.mock('../../features/wall/useWallProjectPanels', () => ({
  buildWallProjectPanels: () => ({}),
  WallPreviewOverlayBody: () => null,
}));
vi.mock('../../features/personas/ProjectPersonasPanel', () => ({ ProjectPersonaPane: () => null }));
vi.mock('../../features/personas/TeamCommandCenter', () => ({ TeamCommandCenter: () => null }));
vi.mock('../../features/codegraph/CodeGraphDocument', () => ({ CodeGraphDocument: () => null }));
vi.mock('../workspace/useSessionPanels', () => ({ useSessionPanels: () => ({}) }));

import { installFakeDom, uninstallFakeDom, mount, textNodes } from '../../components/chat/__tests__/fakeDom';
import { WallPage } from '../WallPage';

const project: Project = { id: 'p-wall', name: 'Проект стены' } as Project;
const session: Session = {
  id: 'chatW', name: 'Чат стены', projectId: 'p-wall', status: 'active',
  messageCount: 2, lastMessage: 'привет', updatedAt: '2026-12-07T10:00:00Z',
} as Session;
const auth: AuthState = { id: 'user-1', serverUrl: 'http://x', token: 't', username: 'andrey', displayName: 'Андрей' } as AuthState;

// Прогреть промисы эффекта (initWall → refresh → Promise.all → setState)
async function flush() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

describe('WallPageMobile: стена на 360 инициализируется', () => {
  beforeEach(() => {
    installFakeDom();
    // useWindowWidth читает window.innerWidth — телефонный портрет 360
    (globalThis as unknown as { window: { innerWidth: number } }).window.innerWidth = 360;
    apiMock.wallGet.mockReset();
    apiMock.projectsList.mockReset();
    apiMock.chatsGet.mockReset();
  });
  afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

  it('360: initWall зовётся — api.wall.get получает запрос, карточки на месте', async () => {
    apiMock.wallGet.mockResolvedValue({ chats: [session] });
    apiMock.projectsList.mockResolvedValue([project]);

    const { root, container } = mount(createElement(WallPage, { auth, onLogout: () => {}, onHubTab: () => {} }));
    await flush();

    // initWall дошёл до транспорта: гвард по ширине снят
    expect(apiMock.wallGet).toHaveBeenCalledTimes(1);
    // Мобильная ветка отрисовала карточку из стора: заголовок «проект · чат»
    const texts = textNodes(container).join(' ');
    expect(texts).toContain('Проект стены · Чат стены');
    // Вечного скелета нет: под заголовком — статус и последнее сообщение
    expect(texts).toContain('Готов к вводу');
    expect(texts).toContain('привет');
    root.unmount();
  });

  it('360: пустая стена — empty-state, а не скелет', async () => {
    apiMock.wallGet.mockResolvedValue({ chats: [] });
    apiMock.projectsList.mockResolvedValue([project]);

    const { root, container } = mount(createElement(WallPage, { auth, onLogout: () => {}, onHubTab: () => {} }));
    await flush();

    expect(apiMock.wallGet).toHaveBeenCalledTimes(1);
    const texts = textNodes(container).join(' ');
    expect(texts).toContain('Стена пуста');
    expect(texts).toContain('Добавить чат');
    root.unmount();
  });
});
