// Причина отказа называет статус, а не «выключено на сервере» (хвост R-Хвм):
// PowerModal и RemoteCommandsModal получают serverLock с причиной и разводят
// тексты по ЯВНЫМ веткам — 'disabled' (рубильник), 'unavailable'/'empty'
// (машина/список), 'unknown' (сервер не ответил); 'on' — не отказ.
// Проба: перепутать ветки причин (например, 'unavailable' → текст «выключено»)
// — тест краснеет. Окружение — node + linkedom, как в PowerModal.strictMode.test.tsx.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import type { ReactElement } from 'react';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: q.includes('max-width'),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../lib/api', () => ({
  api: {
    power: { status: vi.fn(), schedule: vi.fn(), cancel: vi.fn() },
    remoteCommands: { status: vi.fn(), refresh: vi.fn(), start: vi.fn(), stop: vi.fn(), output: vi.fn() },
  },
}));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PowerModal } = await import('../PowerModal');
const { RemoteCommandsModal } = await import('../RemoteCommandsModal');
const { api } = await import('../../lib/api') as unknown as {
  api: {
    power: { status: ReturnType<typeof vi.fn>; schedule: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
    remoteCommands: { status: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; output: ReturnType<typeof vi.fn> };
  };
};

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

// Мобильная ветка (matchMedia max-width — matches): denied-текст в обеих ветках
// один и тот же, рендер мобильной ветки не тянет обёртку Modal
async function renderModal(el: ReactElement): Promise<void> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => { root.render(el); });
  await act(async () => { await Promise.resolve(); });
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  api.power.status.mockReset();
  api.remoteCommands.status.mockReset();
  api.remoteCommands.refresh.mockReset();
});

const bodyText = (): string => doc.body.textContent ?? '';

describe('PowerModal · причина отказа по serverLock (хвост R-Хвм)', () => {
  it('disabled: называет рубильник, не называет ни машину, ни ответ сервера', async () => {
    await renderModal(createElement(PowerModal, { isAdmin: true, serverLock: 'disabled', onClose: () => {} }));
    expect(bodyText()).toContain('выключено на сервере (PowerControl:Enabled)');
    expect(bodyText()).not.toContain('работает только на Windows');
    expect(bodyText()).not.toContain('сервер не ответил');
  });

  it('unavailable: называет машину (не Windows), не называет рубильник', async () => {
    await renderModal(createElement(PowerModal, { isAdmin: true, serverLock: 'unavailable', onClose: () => {} }));
    expect(bodyText()).toContain('работает только на Windows');
    expect(bodyText()).not.toContain('выключено на сервере');
    expect(bodyText()).not.toContain('сервер не ответил');
  });

  it('unknown: называет отсутствие ответа, не называет рубильник и машину', async () => {
    await renderModal(createElement(PowerModal, { isAdmin: true, serverLock: 'unknown', onClose: () => {} }));
    expect(bodyText()).toContain('сервер не ответил');
    expect(bodyText()).not.toContain('выключено на сервере');
    expect(bodyText()).not.toContain('работает только на Windows');
  });

  it('on: текста отказа нет — экран открыт', async () => {
    api.power.status.mockResolvedValue({ available: true, delaySeconds: 60, pending: null });
    await renderModal(createElement(PowerModal, { isAdmin: true, serverLock: 'on', onClose: () => {} }));
    expect(bodyText()).not.toContain('Экран недоступен');
    expect(bodyText()).toContain('Действие сработает через 60 с');
  });

  it('не админ: называет роль, а не статус сервера', async () => {
    await renderModal(createElement(PowerModal, { isAdmin: false, serverLock: 'on', onClose: () => {} }));
    expect(bodyText()).toContain('только для администратора');
    expect(bodyText()).not.toContain('выключено на сервере');
  });
});

describe('RemoteCommandsModal · причина отказа по serverLock (хвост R-Хвм)', () => {
  it('disabled: называет рубильник, не называет пустой список', async () => {
    await renderModal(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'disabled', onClose: () => {} }));
    expect(bodyText()).toContain('выключен на сервере (RemoteCommands)');
    expect(bodyText()).not.toContain('список команд пуст');
    expect(bodyText()).not.toContain('сервер не ответил');
  });

  it('empty: называет пустой список, не называет рубильник', async () => {
    await renderModal(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'empty', onClose: () => {} }));
    expect(bodyText()).toContain('список команд пуст');
    expect(bodyText()).not.toContain('выключен на сервере');
    expect(bodyText()).not.toContain('сервер не ответил');
  });

  it('unknown: называет отсутствие ответа, не называет рубильник и список', async () => {
    await renderModal(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'unknown', onClose: () => {} }));
    expect(bodyText()).toContain('сервер не ответил');
    expect(bodyText()).not.toContain('выключен на сервере');
    expect(bodyText()).not.toContain('список команд пуст');
  });

  it('on: текста отказа нет — экран открыт', async () => {
    api.remoteCommands.status.mockResolvedValue({ enabled: true, actions: [] });
    api.remoteCommands.refresh.mockResolvedValue({ state: 'stopped', busy: false, detail: null });
    await renderModal(createElement(RemoteCommandsModal, { isAdmin: true, serverLock: 'on', onClose: () => {} }));
    expect(bodyText()).not.toContain('Экран недоступен');
  });
});