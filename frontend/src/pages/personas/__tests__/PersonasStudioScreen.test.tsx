// Экран хаба «Персоны» (PersonasStudioScreen): подключает диплинк-каналы
// к студии персон — адрес при монтировании, pending-канал с событием,
// хинт «Новая персона», восстановление выбора по «назад/вперёд».
// Окружение node: фейк-DOM, студия застаблена пропсами (data-атрибуты).
//
// Мутации, на которых кейсы краснеют:
// — экран перестал потреблять cc_pending_persona_id (бэйдж в чате не открывает персону);
// — хинт cc_pending_persona_create игнорируется (мастер с дэшборда не открывается);
// — popstate не восстанавливает выбор («назад» оставляет прежнюю персону);
// — студия теряёт embedded/проект при монтаже под шапкой хаба.
import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  navPush: vi.fn(),
  hashTarget: null as { screen: string; personaId?: string; personaView?: string } | null,
}));

vi.mock('../../../lib/nav', () => ({
  navPush: (s: unknown) => m.navPush(s),
  parseHash: () => m.hashTarget,
}));
vi.mock('../index', () => ({
  PersonasStudio: (props: Record<string, unknown>) => createElement('div', {
    'data-studio': 'personas',
    'data-persona': (props.initialPersonaId as string | null) ?? '',
    'data-view': (props.initialSection as string | null) ?? '',
    'data-stamp': String((props.selectStamp as number | undefined) ?? 0),
    'data-create': (props.initialCreate as string | null) ?? '',
    'data-embedded': props.embedded ? '1' : '0',
    'data-project': (props.project as { id?: string } | null)?.id ?? '',
  }),
}));
vi.mock('../../../components/HubHeader', () => ({
  HubHeader: () => createElement('div', { 'data-hub': 'personas' }),
}));
vi.mock('../../../components/ui/PageCanvas', () => ({
  PageCanvas: (props: { children?: unknown }) => createElement('div', null, props.children),
}));

const sstore = new Map<string, string>();
(globalThis as { sessionStorage?: unknown }).sessionStorage = {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
  clear: () => sstore.clear(),
  key: () => null,
  get length() { return sstore.size; },
} as Storage;

const { installFakeDom, uninstallFakeDom, mount, findNodeByAttr } =
  await import('../../../components/chat/__tests__/fakeDom');
const { PersonasStudioScreen } = await import('../PersonasStudioScreen');

let root: { unmount: () => void } | null = null;

function render(hash: { screen: string; personaId?: string } | null = null, project: unknown = null) {
  m.hashTarget = hash;
  let container!: ReturnType<typeof mount>['container'];
  act(() => {
    const r = mount(createElement(PersonasStudioScreen, {
      auth: {} as never, onLogout: () => {}, onHubTab: () => {}, project,
    }));
    root = r.root as unknown as { unmount: () => void };
    container = r.container;
  });
  return container;
}

const studioAttr = (container: ReturnType<typeof mount>['container'], attr: string) =>
  findNodeByAttr(container, 'data-studio', 'personas')?.getAttribute(attr) ?? null;

describe('экран хаба «Персоны»', () => {
  beforeAll(() => { installFakeDom(); });
  afterAll(() => { uninstallFakeDom(); });
  beforeEach(() => { m.navPush.mockReset(); sstore.clear(); });
  afterEach(() => { root?.unmount(); root = null; });

  it('монтирует студию под шапкой хаба, с проектом и embedded', () => {
    const container = render(null, { id: 'p1' });
    expect(findNodeByAttr(container, 'data-hub', 'personas'), 'шапка хаба на месте').toBeTruthy();
    expect(studioAttr(container, 'data-embedded'), 'студия встроена в экран, не со своим холстом').toBe('1');
    expect(studioAttr(container, 'data-project'), 'проект доходит до студии').toBe('p1');
  });

  it('диплинк #/personas/{id} при монтировании открывает персону', () => {
    const container = render({ screen: 'personas', personaId: 'g1' });
    expect(studioAttr(container, 'data-persona')).toBe('g1');
  });

  it('диплинк #/personas/{id}/automation передаёт студии вкладку проактивности', () => {
    const container = render({ screen: 'personas', personaId: 'g1', personaView: 'automation' });
    expect(studioAttr(container, 'data-view'), 'вкладка студии по диплинку не передана').toBe('automation');
  });

  it('событие cc-open-persona подхватывает pending-канал уже смонтированного экрана', () => {
    const container = render(null);
    expect(studioAttr(container, 'data-persona')).toBe('');
    sstore.set('cc_pending_persona_id', 'g2');
    sstore.set('cc_pending_persona_view', 'automation');
    act(() => { window.dispatchEvent({ type: 'cc-open-persona' } as unknown as Event); });
    expect(studioAttr(container, 'data-persona'), 'персона из pending-канала открылась').toBe('g2');
    expect(studioAttr(container, 'data-view'), 'вкладка канала не доехала до студии').toBe('automation');
    expect(sstore.get('cc_pending_persona_id'), 'канал потреблён').toBeUndefined();
    expect(sstore.get('cc_pending_persona_view'), 'вкладка канала потреблена').toBeUndefined();
    // Адрес следует за каналом, включая вкладку — refresh переживёт её
    expect(m.navPush).toHaveBeenCalledWith({ screen: 'personas', persona: 'g2', personaView: 'automation' });
  });

  it('pending с id, равным текущему, — не no-op: студия получает новую команду (штамп)', () => {
    // Вердикт 072bcdb3 п.4: показ обязан соответствовать адресу канала.
    // id == personaId экрана: setPersonaId — no-op, но штамп растёт, и студия
    // перечитывает выбор (видимое применение доказано интеграционным тестом маршрутов).
    const container = render({ screen: 'personas', personaId: 'g1' });
    const stamp0 = studioAttr(container, 'data-stamp');
    sstore.set('cc_pending_persona_id', 'g1');
    act(() => { window.dispatchEvent({ type: 'cc-open-persona' } as unknown as Event); });
    expect(studioAttr(container, 'data-stamp'), 'команда выбора не подняла штамп').not.toBe(stamp0);
    expect(studioAttr(container, 'data-persona')).toBe('g1');
  });

  it('хинт «Новая персона» с дэшборда открывает мастер создания', () => {
    sstore.set('cc_pending_persona_create', '1');
    const container = render(null);
    expect(studioAttr(container, 'data-create'), 'мастер создания открыт в глобальной зоне').toBe('global');
    expect(sstore.get('cc_pending_persona_create'), 'хинт потреблён').toBeUndefined();
  });

  it('«назад/вперёд» восстанавливает выбранную персону из снимка истории', () => {
    const container = render({ screen: 'personas', personaId: 'g1' });
    expect(studioAttr(container, 'data-persona')).toBe('g1');
    act(() => {
      window.dispatchEvent({ type: 'popstate', state: { screen: 'personas', persona: 'g3' } } as unknown as Event);
    });
    expect(studioAttr(container, 'data-persona'), 'выбор восстановлен из снимка').toBe('g3');
  });

  it('popstate-снимок с personaView передаёт студии вкладку проактивности', () => {
    const container = render({ screen: 'personas', personaId: 'g1' });
    act(() => {
      window.dispatchEvent({
        type: 'popstate', state: { screen: 'personas', persona: 'g2', personaView: 'automation' },
      } as unknown as Event);
    });
    expect(studioAttr(container, 'data-persona'), 'персона из снимка не восстановлена').toBe('g2');
    expect(studioAttr(container, 'data-view'), 'вкладка из снимка не передана').toBe('automation');
  });
});