// Карточка Higgsfield в «Сервисах AI Home» (настройки → MCP-серверы). Смысл проверки:
// без подключения карточки в интерфейсе нет (решение Андрея 11.12.2026: «нет ключа —
// системы не должно быть в интерфейсе»), с подключением — показывается, при сбое запроса
// статуса не прячется (временный сбой не гасит карточку работающей интеграции).
//
// Окружение — node + linkedom, как в MediaKeysCard.test.tsx.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// api мокаем целиком: карточке знает только higgsfield.status
const m = vi.hoisted(() => ({ status: vi.fn<() => Promise<unknown>>() }));
vi.mock('../../lib/api', () => ({ api: { higgsfield: { status: () => m.status() } } }));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { HiggsfieldCard } = await import('./HiggsfieldCard');

function render() {
  const host = doc.createElement('div');
  doc.body.append(host);
  const root = createRoot(host);
  return { host, root };
}

afterEach(() => { vi.clearAllMocks(); doc.body.innerHTML = ''; });

describe('HiggsfieldCard: нет подключения — карточки нет', () => {
  it('connected=false — система в интерфейсе не показывается', async () => {
    m.status.mockResolvedValue({ connected: false, health: null, error: null });
    const { host, root } = render();
    await act(async () => { root.render(createElement(HiggsfieldCard)); });
    expect(host.textContent).toBe('');
    expect(host.querySelector('*')).toBeNull();
  });

  it('connected=true — карточка показана со статусом «Подключено»', async () => {
    m.status.mockResolvedValue({ connected: true, health: null, error: null });
    const { host, root } = render();
    await act(async () => { root.render(createElement(HiggsfieldCard)); });
    expect(host.textContent).toContain('Higgsfield');
    expect(host.textContent).toContain('Подключено');
  });

  it('подключена, но апстрим лёг — карточка краснеет «Не отвечает», не прячется', async () => {
    m.status.mockResolvedValue({ connected: true, health: 'failed', error: 'таймаут' });
    const { host, root } = render();
    await act(async () => { root.render(createElement(HiggsfieldCard)); });
    expect(host.textContent).toContain('Не отвечает');
  });

  it('статус не загружен (сбой запроса) — карточка не прячется', async () => {
    m.status.mockRejectedValue(new Error('сеть'));
    const { host, root } = render();
    await act(async () => { root.render(createElement(HiggsfieldCard)); });
    expect(host.textContent).toContain('Higgsfield');
    expect(host.textContent).toContain('Не подключено');
  });
});