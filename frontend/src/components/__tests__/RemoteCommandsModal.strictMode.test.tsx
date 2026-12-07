// Аудит «mounted-реф с пустым setup» (задача e22f6485): StrictMode-жизнь mounted-рефов.
// RemoteCommandsModal: стартовый список и исходы операций гейтятся alive — под дефектом
// список не грузится (навсегда скелеты), а причина отказа операции не показывается.
// Мутация «вернуть пустой setup» — оба теста красные.
// Окружение — node + linkedom, как в ProjectChatsSegment.test.tsx.

import { beforeEach, describe, it, expect, afterEach, vi } from 'vitest';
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
  api: {
    remoteCommands: {
      status: vi.fn(),
      refresh: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      output: vi.fn(),
    },
  },
}));

const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { RemoteCommandsModal } = await import('../RemoteCommandsModal');
const { api } = await import('../../lib/api') as unknown as {
  api: { remoteCommands: { status: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; output: ReturnType<typeof vi.fn> } };
};

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

// Мобильная ветка (matchMedia max-width — matches): экран со строками действий
async function renderStrict(): Promise<HTMLElement> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    // strict — как на проде: main.tsx оборачивает всё в StrictMode, и в dev React
    // прогоняет эффекты дважды (смонтировало → размонтировало → снова)
    root.render(createElement(StrictMode, null, createElement(RemoteCommandsModal, {
      isAdmin: true, serverEnabled: true, onClose: () => {},
    })));
  });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

const ACTION = {
  key: 'vscode', title: 'Туннель VS Code', mode: 'daemon' as const, state: 'stopped' as const,
  busy: false, checkedAt: null, lastExitCode: null, url: null,
};

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  for (const fn of [api.remoteCommands.status, api.remoteCommands.refresh, api.remoteCommands.start, api.remoteCommands.stop, api.remoteCommands.output]) fn.mockReset();
});

const runButton = (): HTMLElement | null => {
  const el = Array.from(doc.querySelectorAll('[aria-label]'))
    .find(n => (n.getAttribute('aria-label') ?? '').startsWith('Запустить')) as HTMLElement | null;
  return el ?? null;
};

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.click(); });
}

describe('RemoteCommandsModal · StrictMode-жизнь mounted-рефа (аудит e22f6485)', () => {
  beforeEach(() => {
    api.remoteCommands.refresh.mockResolvedValue({ state: 'stopped', busy: false, detail: null });
    api.remoteCommands.start.mockRejectedValue(new Error('Порт занят другим процессом'));
  });

  it('открытие: список действий грузится и показывается', async () => {
    api.remoteCommands.status.mockResolvedValue({ enabled: true, actions: [ACTION] });
    await renderStrict();
    // Под дефектом setActions мёртв: навсегда скелеты, строк действия нет
    expect(doc.body.textContent, 'список действий не загрузился под StrictMode').toContain('Туннель VS Code');
    expect(doc.querySelector('[aria-busy="true"]'), 'скелеты не сменились строками').toBeNull();
  });

  it('ошибка операции: причина показывается, busy снят', async () => {
    api.remoteCommands.status.mockResolvedValue({ enabled: true, actions: [ACTION] });
    // refresh отложен ЦЕЛИКОМ (не только первый вызов): причину отказа проверяем в окне
    // между отказом start и ответом refresh (applyResult кладёт r.detail поверх причины —
    // это поведение компонента). В catch run зовёт СВОЙ refreshOne — второй вызов refresh;
    // отложен только первый (Once) — его мгновенный ответ затирает причину раньше проверки.
    let resolveRefresh!: (v: unknown) => void;
    api.remoteCommands.refresh.mockReturnValue(new Promise(res => { resolveRefresh = res; }));
    await renderStrict();
    await click(runButton());
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
    // Под дефектом setDetails в catch мёртв: причина не показана
    expect(doc.body.textContent, 'причина отказа операции не показана').toContain('Порт занят другим процессом');
    // Дожали refresh: busy снят, кнопка снова активна (под дефектом setPending мёртв)
    await act(async () => { resolveRefresh({ state: 'stopped', busy: false, detail: null }); });
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
    expect(runButton()!.hasAttribute('disabled'), 'busy операции не снят').toBe(false);
  });
});
