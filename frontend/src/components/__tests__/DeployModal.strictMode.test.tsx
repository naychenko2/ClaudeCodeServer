// Аудит «mounted-реф с пустым setup» (задача e22f6485): StrictMode-жизнь mounted-рефов.
// DeployModal: цикл слежения за выкаткой живёт while (!stopped.current) — под дефектом
// после StrictMode-remount флаг навсегда true, опрос умирает на первом круге: окно
// никогда не видит ни прогресса, ни итога выкатки. Мутация «вернуть пустой setup» —
// тест красный (0 вызовов status).
// Окружение — node + linkedom, как в ProjectChatsSegment.test.tsx; таймеры — fake:
// sleep в цикле слежения — setTimeout, advanceTimersByTimeAsync его продвигает.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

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
  api: { deploy: { status: vi.fn(), launch: vi.fn() } },
}));
vi.mock('../../lib/swUpdate', () => ({ applyUpdateAndReload: vi.fn() }));

const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { DeployModal } = await import('../DeployModal');
const { api } = await import('../../lib/api') as unknown as {
  api: { deploy: { status: ReturnType<typeof vi.fn>; launch: ReturnType<typeof vi.fn> } };
};

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function renderStrict(resume: boolean): Promise<HTMLElement> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    // strict — как на проде: main.tsx оборачивает всё в StrictMode, и в dev React
    // прогоняет эффекты дважды (смонтировало → размонтировало → снова)
    root.render(createElement(StrictMode, null, createElement(DeployModal, {
      onClose: () => {},
      resume,
    })));
  });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  api.deploy.status.mockReset();
  api.deploy.launch.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DeployModal · StrictMode-жизнь mounted-рефа (аудит e22f6485)', () => {
  it('подхват выкатки: после remount опрос жив — статус запрашивается циклом', async () => {
    vi.useFakeTimers();
    api.deploy.status.mockResolvedValue({ status: { startedAt: 'T0', result: null }, canLaunch: true, progress: null });
    await renderStrict(true);
    // resume: базис пуст, фаза сразу 'running' — load() не зовётся, идёт watch('running')
    expect(api.deploy.status, 'resume не должен опрашивать до первого круга').not.toHaveBeenCalled();
    // Под дефектом while (!stopped.current) не входит в цикл: 0 вызовов status.
    // StrictMode запускает effect монтирования дважды — циклов слежения два, поэтому
    // счётчик проверяем ростом (цикл жив), а не точным числом
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    const afterFirst = api.deploy.status.mock.calls.length;
    expect(afterFirst, 'опрос выкатки умер под StrictMode').toBeGreaterThanOrEqual(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(api.deploy.status.mock.calls.length, 'цикл слежения не продолжился').toBeGreaterThan(afterFirst);
  });
});
