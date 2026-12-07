// Аудит «mounted-реф с пустым setup» (задача e22f6485): StrictMode-жизнь mounted-рефов.
// PowerModal: стартовый опрос состояния и исход действия гейтятся alive — под дефектом
// снимок не применяется (кнопки навсегда заблокированы), а причина отказа действия не
// показывается. Мутация «вернуть пустой setup» — оба теста красные.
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
  api: { power: { status: vi.fn(), schedule: vi.fn(), cancel: vi.fn() } },
}));

const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { PowerModal } = await import('../PowerModal');
const { api } = await import('../../lib/api') as unknown as {
  api: { power: { status: ReturnType<typeof vi.fn>; schedule: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> } };
};

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

// Мобильная ветка (matchMedia max-width — matches): экран с кнопками столбиком
async function renderStrict(): Promise<HTMLElement> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    // strict — как на проде: main.tsx оборачивает всё в StrictMode, и в dev React
    // прогоняет эффекты дважды (смонтировало → размонтировало → снова)
    root.render(createElement(StrictMode, null, createElement(PowerModal, {
      isAdmin: true, serverEnabled: true, onClose: () => {},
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
  api.power.status.mockReset();
  api.power.schedule.mockReset();
  api.power.cancel.mockReset();
});

const buttonByText = (needle: string): HTMLElement | null =>
  Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(needle)) as HTMLElement | null;

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.click(); });
}

describe('PowerModal · StrictMode-жизнь mounted-рефа (аудит e22f6485)', () => {
  beforeEach(() => {
    api.power.schedule.mockRejectedValue(new Error('сервер отклонил команду'));
  });

  it('открытие: стартовый снимок применяется, кнопки разблокированы', async () => {
    api.power.status.mockResolvedValue({ available: true, delaySeconds: 60, pending: null });
    await renderStrict();
    // Под дефектом state остаётся null: счётчик задержки не показан, все кнопки
    // навсегда disabled (disabled={busy || state === null})
    expect(doc.body.textContent, 'снимок состояния не применился').toContain('Действие сработает через 60 с');
    const b = buttonByText('Перезагрузить');
    expect(b, 'кнопки действий нет').toBeTruthy();
    expect(b!.hasAttribute('disabled'), 'кнопка навсегда заблокирована').toBe(false);
    expect(doc.body.textContent).not.toContain('Не удалось прочитать состояние.');
  });

  it('ошибка действия: причина показывается, busy снят', async () => {
    api.power.status.mockResolvedValue({ available: true, delaySeconds: 60, pending: null });
    await renderStrict();
    await click(buttonByText('Перезагрузить'));
    await act(async () => { await Promise.resolve(); });
    // Под дефектом setError и setBusy(false) мертвы: ни причины отказа, ни разблокировки
    expect(doc.body.textContent, 'причина отказа действия не показана').toContain('сервер отклонил команду');
    expect(buttonByText('Перезагрузить')!.hasAttribute('disabled'), 'busy действия не снят').toBe(false);
  });
});
