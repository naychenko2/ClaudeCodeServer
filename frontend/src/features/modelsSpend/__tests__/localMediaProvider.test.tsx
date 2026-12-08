// Секция «Поставщик картинок» (К9): показ режима/URL/маски ключа без редактирования
// (ADR-043 §2: настройки правятся в файлах на сервере) и «Проверить связь» с текстом
// отказа из ответа бэка. Ключ в GET не приходит вовсе — только маска, поэтому проверяем,
// что в DOM есть ровно маска и нет ничего похожего на полный ключ.
//
// Окружение — node + linkedom, как в MediaGatewaySection.test.tsx.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { LocalMediaProviderSettingsView } from '../../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// api мокаем целиком: секция знает только localMedia-ручки
const m = vi.hoisted(() => ({
  settings: vi.fn<() => Promise<LocalMediaProviderSettingsView>>(),
  check: vi.fn<() => Promise<{ ok: boolean; mode: string; gatewayUrl: string; version?: string; models?: string[]; ops?: string[]; reason?: string }>>(),
}));
vi.mock('../../../lib/api', () => ({ api: { localMedia: {
  settings: () => m.settings(),
  check: () => m.check(),
} } }));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { LocalMediaProviderSection } = await import('../LocalMediaProviderSection');

const gwSettings = (over: Partial<LocalMediaProviderSettingsView> = {}): LocalMediaProviderSettingsView =>
  ({ mode: 'gateway', gatewayUrl: 'https://gw.example.com', keyMasked: '••••ab12', ...over });

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function renderSection(isAdmin = true): Promise<HTMLElement> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(LocalMediaProviderSection, { isAdmin, titleStyle: {} }));
  });
  await act(async () => { await Promise.resolve(); });
  return host;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  vi.clearAllMocks();
});

const btnById = (id: string) => doc.querySelector(`[data-testid="${id}"]`);

async function click(el: Element) {
  await act(async () => { (el as HTMLElement).click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('настройки поставщика', () => {
  it('gateway: режим с подписью, адрес и ключ — поля только для чтения, ключ — маска', async () => {
    m.settings.mockResolvedValue(gwSettings());
    const host = await renderSection();
    const text = host.textContent ?? '';
    expect(text).toContain('Шлюз медиа');
    // Адрес — поле только для чтения со значением из GET
    const url = doc.querySelector('input[aria-label="Адрес шлюза"]') as HTMLInputElement | null;
    expect(url, 'поле адреса на месте').toBeTruthy();
    expect(url!.value).toBe('https://gw.example.com');
    expect(url!.hasAttribute('disabled')).toBe(true);
    // Ключ — поле только для чтения, значение — РОВНО маска из GET, не сам ключ:
    // ключ в ответе и не ездит, но тест фиксирует, что в DOM нет ничего кроме маски
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement | null;
    expect(key, 'поле ключа на месте').toBeTruthy();
    expect(key!.value).toBe('••••ab12');
    expect(key!.hasAttribute('disabled')).toBe(true);
    expect(doc.querySelectorAll('input').length).toBe(2);
    expect(text).toContain('Только хвост');
  });

  it('ключ не задан — честное «не задан», а не пустота', async () => {
    m.settings.mockResolvedValue(gwSettings({ keyMasked: null }));
    await renderSection();
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    expect(key.value).toBe('не задан');
  });

  it('comfy: поля адреса, ключа и кнопка проверки не рисуются — шлюза нет', async () => {
    m.settings.mockResolvedValue(gwSettings({ mode: 'comfy', gatewayUrl: '', keyMasked: null }));
    const host = await renderSection();
    const text = host.textContent ?? '';
    expect(text).toContain('Свой ComfyUI');
    expect(doc.querySelector('input[aria-label="Адрес шлюза"]')).toBeNull();
    expect(doc.querySelector('input[aria-label="Ключ инсталляции"]')).toBeNull();
    expect(doc.querySelector('[data-testid="lmp-check"]')).toBeNull();
  });

  it('ошибка GET — заглушка «Не удалось получить настройки», не пустота', async () => {
    m.settings.mockRejectedValue(new Error('403'));
    const host = await renderSection();
    expect(host.textContent ?? '').toContain('Не удалось получить настройки поставщика.');
  });

  it('не-админам секция не рисуется и GET не запускается', async () => {
    m.settings.mockResolvedValue(gwSettings());
    const host = await renderSection(false);
    expect(host.textContent ?? '').toBe('');
    expect(m.settings).not.toHaveBeenCalled();
  });
});

describe('проверить связь', () => {
  it('отказ проверки: показывается причина из ответа, понятным текстом', async () => {
    m.settings.mockResolvedValue(gwSettings());
    // Текст причины — формулировка бэка (К4: 401/403 — «ключ отозван или неверен»)
    m.check.mockResolvedValue({ ok: false, mode: 'gateway', gatewayUrl: 'https://gw.example.com', reason: 'Медиа-сервер недоступен: шлюз не отвечает.' });
    await renderSection();
    await click(btnById('lmp-check')!);
    expect(m.check).toHaveBeenCalledTimes(1);
    const fail = doc.querySelector('[data-testid="lmp-check-fail"]');
    expect(fail, 'блок отказа показан').toBeTruthy();
    expect(fail!.textContent).toContain('Медиа-сервер недоступен: шлюз не отвечает.');
    expect(doc.querySelector('[data-testid="lmp-check-ok"]')).toBeNull();
  });

  it('успех: зелёный блок с версией протокола и размером каталога', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.check.mockResolvedValue({ ok: true, mode: 'gateway', gatewayUrl: 'https://gw.example.com', version: 'v1', models: ['qwen-image'], ops: ['generate', 'edit'] });
    await renderSection();
    await click(btnById('lmp-check')!);
    const ok = doc.querySelector('[data-testid="lmp-check-ok"]');
    expect(ok, 'блок успеха показан').toBeTruthy();
    expect(ok!.textContent).toContain('протокол v1');
    expect(ok!.textContent).toContain('Моделей: 1');
    expect(doc.querySelector('[data-testid="lmp-check-fail"]')).toBeNull();
  });

  it('сетевой сбой самого вызова — тоже понятный текст, не молчание', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.check.mockRejectedValue(new Error('network down'));
    await renderSection();
    await click(btnById('lmp-check')!);
    expect(doc.querySelector('[data-testid="lmp-check-fail"]')!.textContent)
      .toContain('Не удалось вызвать проверку связи.');
  });
});
