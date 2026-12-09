// Секция «Поставщик картинок» (просмотр К9, запись К12): режим — селектор с сохранением,
// адрес и ключ — поля gateway-ветки, ключ write-only (в DOM пуст, маска — плейсхолдером),
// «Сбросить ключ» помечает clearKey в общем PUT-е, ошибки 400 бэка — дословно. Ключ в GET
// не приходит вовсе — только маска, поэтому проверяем, что в DOM нет ничего похожего
// на полный ключ.
//
// Окружение — node + linkedom, как в MediaGatewaySection.test.tsx: сеттер прототипа
// для ввода (React оборачивает аксессор экземпляра своим value-tracker), oninput-шим.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { LocalMediaProviderSettingsView } from '../../localMedia/types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без шима onChange не срабатывает ни на одном поле
// (тот же шим, что в MediaGatewaySection.test.tsx:28)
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
  check: vi.fn<() => Promise<{ ok: boolean; mode: string; gatewayUrl: string; version?: string; models?: string[]; ops?: string[]; reason?: string; retryAfterSeconds?: number }>>(),
  saveSettings: vi.fn<(u: { mode: string; gatewayUrl: string; key?: string; clearKey?: boolean }) => Promise<LocalMediaProviderSettingsView>>(),
}));
vi.mock('../../../lib/api', () => ({ api: { localMedia: {
  settings: () => m.settings(),
  check: () => m.check(),
  saveSettings: (u: { mode: string; gatewayUrl: string; key?: string; clearKey?: boolean }) => m.saveSettings(u),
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

// Текст последнего смонтированного хоста (не каждый тест сохраняет ссылку на host)
const hostText = () => mounted[mounted.length - 1].host.textContent ?? '';

async function click(el: Element) {
  await act(async () => { (el as HTMLElement).click(); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

// Ввод в TextField: сеттер прототипа, а не el.value — React оборачивает аксессор экземпляра
// своим value-tracker и прямую запись не замечает (приём typeIn из MediaGatewaySection.test.tsx),
// затем input-событие
async function typeIn(el: Element, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else (el as HTMLInputElement).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
  await act(async () => { await Promise.resolve(); });
}

// Селектор режима: у select в linkedom value — только getter, менять выбор можно
// через option.selected (сам синхронизирует value), затем change-событие
// (React на select слушает change)
async function selectMode(value: string) {
  const el = doc.querySelector('select')!;
  const opt = Array.from(el.querySelectorAll('option')).find(o => o.value === value);
  expect(opt, `option ${value} в селекторе`).toBeTruthy();
  opt!.selected = true;
  await act(async () => { el.dispatchEvent(new win.Event('change', { bubbles: true })); });
  await act(async () => { await Promise.resolve(); });
}

describe('настройки поставщика', () => {
  it('gateway: селектор с режимом, адрес редактируемый, ключ write-only с маской в плейсхолдере', async () => {
    m.settings.mockResolvedValue(gwSettings());
    const host = await renderSection();
    const text = host.textContent ?? '';
    expect(text).toContain('Шлюз медиа');
    // Селектор со значением из снимка
    const modeSelect = doc.querySelector('select') as HTMLSelectElement;
    expect(modeSelect, 'селектор режима на месте').toBeTruthy();
    expect(modeSelect.value).toBe('gateway');
    // Адрес — редактируемое поле со значением из GET
    const url = doc.querySelector('input[aria-label="Адрес шлюза"]') as HTMLInputElement | null;
    expect(url, 'поле адреса на месте').toBeTruthy();
    expect(url!.value).toBe('https://gw.example.com');
    expect(url!.hasAttribute('disabled')).toBe(false);
    // Ключ — write-only: значение пусто, type password, полный ключ в DOM не попадает;
    // маска из снимка — плейсхолдером (критерий «маска-плейсхолдер без ключа»)
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement | null;
    expect(key, 'поле ключа на месте').toBeTruthy();
    expect(key!.value).toBe('');
    expect(key!.type).toBe('password');
    expect(key!.placeholder).toContain('Оставить прежний');
    expect(key!.placeholder).toContain('••••ab12');
    expect(key!.hasAttribute('disabled')).toBe(false);
    // Кнопки ряда: сохранить, сброс (ключ есть), проверка (gateway)
    expect(btnById('lmp-save')).toBeTruthy();
    expect(btnById('lmp-clear-key')).toBeTruthy();
    expect(btnById('lmp-check')).toBeTruthy();
    expect(text).toContain('Сбросить ключ');
  });

  it('ключ не задан — плейсхолдер без маски, кнопки сброса нет', async () => {
    m.settings.mockResolvedValue(gwSettings({ keyMasked: null }));
    await renderSection();
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    expect(key.placeholder).toBe('Ввести новый ключ');
    expect(btnById('lmp-clear-key')).toBeNull();
  });

  it('comfy: поля адреса, ключа и кнопка проверки не рисуются — шлюза нет; сохранить — есть', async () => {
    m.settings.mockResolvedValue(gwSettings({ mode: 'comfy', gatewayUrl: '', keyMasked: null }));
    const host = await renderSection();
    const text = host.textContent ?? '';
    expect(text).toContain('Свой ComfyUI');
    // Селектор режима рисуется, шлюзовых полей нет
    expect(doc.querySelector('select')).toBeTruthy();
    expect(doc.querySelector('input[aria-label="Адрес шлюза"]')).toBeNull();
    expect(doc.querySelector('input[aria-label="Ключ инсталляции"]')).toBeNull();
    expect(btnById('lmp-check')).toBeNull();
    expect(btnById('lmp-save')).toBeTruthy();
  });

  // Снимок из сохранённого файла, записанного до полей шлюза: в нём нет gatewayUrl
  // и keyMasked. Секция обязана пережить такой снимок (падение .trim в черновике —
  // это и был корень красных тестов ApplyTab), а не ронять вкладку «Применение»
  it('неполный снимок (без полей шлюза) — секция не падает, адрес пуст, ключ не задан', async () => {
    m.settings.mockResolvedValue({ mode: 'gateway' } as LocalMediaProviderSettingsView);
    const host = await renderSection();
    expect(host.textContent ?? '').toContain('Шлюз медиа');
    const url = doc.querySelector('input[aria-label="Адрес шлюза"]') as HTMLInputElement;
    expect(url.value).toBe('');
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    expect(key.placeholder).toBe('Ввести новый ключ');
    expect(btnById('lmp-clear-key')).toBeNull();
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

  // R-Р47: 429 rate_limited — не сетевой отказ и не «очередь занята»: показываем текст
  // лимита и срок повтора, чтобы админ не решил, что шлюз сломан
  it('лимит частоты шлюза: причина и срок повтора отдельным текстом', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.check.mockResolvedValue({
      ok: false, mode: 'gateway', gatewayUrl: 'https://gw.example.com',
      reason: 'Лимит частоты шлюза: не более 300 запросов в минуту — повторите через 42 с',
      retryAfterSeconds: 42,
    });
    await renderSection();
    await click(btnById('lmp-check')!);
    const fail = doc.querySelector('[data-testid="lmp-check-fail"]');
    expect(fail!.textContent).toContain('Лимит частоты шлюза');
    expect(fail!.textContent).not.toContain('Очередь шлюза занята');
    const retry = doc.querySelector('[data-testid="lmp-check-retry"]');
    expect(retry, 'подсказка о повторе показана').toBeTruthy();
    expect(retry!.textContent).toContain('через 42 с');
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

  // Проверка читает СОХРАНЁННЫЙ снимок (контроллер + клиент шлюза), поэтому результат
  // имеет смысл только когда форма == сохранённому. Кнопка гаснет при расхождении
  it('draft ≠ saved: несохранённая правка адреса гасит кнопку проверки — результат только про сохранённое', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.saveSettings.mockResolvedValue(gwSettings({ gatewayUrl: 'https://new.example.com' }));
    await renderSection();
    // Пока форма == сохранённому, кнопка на месте
    expect(btnById('lmp-check')).toBeTruthy();
    const url = doc.querySelector('input[aria-label="Адрес шлюза"]') as HTMLInputElement;
    await typeIn(url, 'https://new.example.com');
    // Форма разошлась с сохранённым: кнопки нет, подсказка объясняет, что проверяется сохранённое
    expect(btnById('lmp-check')).toBeNull();
    expect(hostText()).toContain('Сначала сохраните изменения');
    // PUT вернул свежий снимок — черновик снова совпал, кнопка вернулась
    await click(btnById('lmp-save')!);
    expect(m.saveSettings).toHaveBeenCalledTimes(1);
    expect(btnById('lmp-check')).toBeTruthy();
    expect(hostText()).not.toContain('Сначала сохраните изменения');
  });

  it('comfy → gateway: адрес набран, но не сохранён — кнопки проверки нет (бэк проверял бы пустой адрес)', async () => {
    m.settings.mockResolvedValue(gwSettings({ mode: 'comfy', gatewayUrl: '', keyMasked: '••••ab12' }));
    m.saveSettings.mockResolvedValue(gwSettings());
    await renderSection();
    await selectMode('gateway');
    const url = doc.querySelector('input[aria-label="Адрес шлюза"]') as HTMLInputElement;
    await typeIn(url, 'https://gw.example.com');
    expect(btnById('lmp-check')).toBeNull();
    expect(hostText()).toContain('Сначала сохраните изменения');
    // После сохранения кнопка появляется — форма снова совпадает с сохранённым
    await click(btnById('lmp-save')!);
    expect(btnById('lmp-check')).toBeTruthy();
    expect(hostText()).not.toContain('Сначала сохраните изменения');
  });

  it('набранный (несохранённый) ключ тоже гасит кнопку проверки — проверка идёт прежним ключом', async () => {
    m.settings.mockResolvedValue(gwSettings());
    await renderSection();
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    await typeIn(key, 'not-saved-yet');
    expect(btnById('lmp-check')).toBeNull();
    expect(hostText()).toContain('Сначала сохраните изменения');
  });
});

describe('сохранение настроек', () => {
  // Смена режима на comfy: PUT с полным снимком (адрес из снимка сохраняется,
  // чтобы туда-обратно переключение не затирало его пустотой), ключа в теле нет
  it('смена режима: PUT с режимом и адресом, пустое поле ключа не отправляет key, ответ обновляет UI', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.saveSettings.mockResolvedValue(gwSettings({ mode: 'comfy' }));
    await renderSection();
    await selectMode('comfy');
    await click(btnById('lmp-save')!);
    expect(m.saveSettings).toHaveBeenCalledTimes(1);
    const body = m.saveSettings.mock.calls[0][0];
    expect(body.mode).toBe('comfy');
    expect(body.gatewayUrl).toBe('https://gw.example.com');
    expect('key' in body).toBe(false);
    expect('clearKey' in body).toBe(false);
    // Ответ PUT — свежий снимок: UI показывает comfy без перечитки GET
    expect(m.settings).toHaveBeenCalledTimes(1);
    expect(doc.querySelector('select')!.value).toBe('comfy');
    expect(hostText()).toContain('Свой ComfyUI');
  });

  it('введённый ключ уезжает в key, clearKey не отправляется', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.saveSettings.mockResolvedValue(gwSettings());
    await renderSection();
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    await typeIn(key, 'brand-new-key');
    await click(btnById('lmp-save')!);
    const body = m.saveSettings.mock.calls[0][0];
    expect(body.key).toBe('brand-new-key');
    expect(body.clearKey).toBeUndefined();
  });

  // Сброс легитимен только вместе со сменой режима: бэк держит инвариант «gateway ⇒
  // ключ есть» и PUT gateway+clearKey всегда отклоняет. Легитимный путь — один PUT:
  // режим в comfy + clearKey (бэк: Save(settings) + ClearKey)
  it('сброс: пометка гасит поле, смена режима + clearKey одним PUT, плейсхолдер без маски', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.saveSettings.mockResolvedValue(gwSettings({ mode: 'comfy', keyMasked: null }));
    await renderSection();
    // Пометка сброса видна ещё в gateway: поле гаснет с честным плейсхолдером,
    // кнопка переименована
    await click(btnById('lmp-clear-key')!);
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    expect(key.hasAttribute('disabled')).toBe(true);
    expect(key.placeholder).toContain('сброшен');
    const clearBtn = btnById('lmp-clear-key');
    expect((clearBtn as HTMLElement).textContent).toContain('Отменить сброс');
    // Смена режима и сохранение одним PUT
    await selectMode('comfy');
    await click(btnById('lmp-save')!);
    const body = m.saveSettings.mock.calls[0][0];
    expect(body.mode).toBe('comfy');
    expect(body.clearKey).toBe(true);
    expect('key' in body).toBe(false);
    // Свежий снимок: comfy без ключа — шлюзовых полей нет, GET не перечитывался
    expect(m.settings).toHaveBeenCalledTimes(1);
    expect(doc.querySelector('select')!.value).toBe('comfy');
    expect(doc.querySelector('input[aria-label="Адрес шлюза"]')).toBeNull();
  });

  it('gateway + clearKey без смены режима — бэковский 400 дословно (инвариант «gateway ⇒ ключ»)', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.saveSettings.mockRejectedValue(new Error('Для режима «gateway» нужен ключ инсталляции: передай ключ или не сбрасывай существующий'));
    await renderSection();
    await click(btnById('lmp-clear-key')!);
    await click(btnById('lmp-save')!);
    // PUT ушёл — локальная валидация не должна перехватывать сброс в gateway:
    // бэк сам отвечает дословным текстом, он и виден админу
    expect(m.saveSettings).toHaveBeenCalledTimes(1);
    const err = doc.querySelector('[data-testid="lmp-save-error"]');
    expect(err, 'плашка ошибки на месте').toBeTruthy();
    expect(err!.textContent).toContain('Для режима «gateway» нужен ключ инсталляции');
  });

  it('ошибка 400 показывается дословно из { error }', async () => {
    m.settings.mockResolvedValue(gwSettings());
    const backendText = 'Нельзя одновременно передать новый ключ и clearKey — выбери одно: либо ключ, либо сброс';
    m.saveSettings.mockRejectedValue(new Error(backendText));
    await renderSection();
    await click(btnById('lmp-save')!);
    const err = doc.querySelector('[data-testid="lmp-save-error"]');
    expect(err, 'плашка ошибки на месте').toBeTruthy();
    expect(err!.textContent).toBe(backendText);
  });

  it('локальная валидация: gateway без адреса — PUT не отправляется, ошибка у поля', async () => {
    m.settings.mockResolvedValue(gwSettings({ gatewayUrl: '' }));
    await renderSection();
    await click(btnById('lmp-save')!);
    expect(m.saveSettings).not.toHaveBeenCalled();
    expect(hostText()).toContain('Укажите адрес шлюза');
  });

  // Минор 1 из вердикта R-К12: смена режима с набранным ключом раньше отправляла key в
  // non-gateway PUT — бэк такой PUT отклоняет 400 (ключ задаётся только в gateway)
  it('набранный в gateway ключ не уезжает в non-gateway PUT: смена режима чистит черновик ключа', async () => {
    m.settings.mockResolvedValue(gwSettings());
    m.saveSettings.mockResolvedValue(gwSettings({ mode: 'comfy', keyMasked: '••••ab12' }));
    await renderSection();
    const key = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    await typeIn(key, 'brand-new-key');
    await selectMode('comfy');
    // Возврат в gateway: черновик ключа пуст — набранное не воскресло
    await selectMode('gateway');
    const keyBack = doc.querySelector('input[aria-label="Ключ инсталляции"]') as HTMLInputElement;
    expect(keyBack.value).toBe('');
    await selectMode('comfy');
    await click(btnById('lmp-save')!);
    const body = m.saveSettings.mock.calls[0][0];
    expect(body.mode).toBe('comfy');
    expect('key' in body).toBe(false);
    expect('clearKey' in body).toBe(false);
  });

  // Минор 3: плашка 400 не должна висеть над изменившейся формой
  it('плашка 400 гаснет при правке формы: правка адреса и смена режима', async () => {
    m.settings.mockResolvedValue(gwSettings());
    const backendText = 'Адрес шлюза изменился — передай ключ инсталляции заново или сбрось его';
    m.saveSettings.mockRejectedValueOnce(new Error(backendText));
    await renderSection();
    await click(btnById('lmp-save')!);
    expect(doc.querySelector('[data-testid="lmp-save-error"]'), 'плашка на месте').toBeTruthy();
    const url = doc.querySelector('input[aria-label="Адрес шлюза"]') as HTMLInputElement;
    await typeIn(url, 'https://other.example.com');
    expect(doc.querySelector('[data-testid="lmp-save-error"]')).toBeNull();
    // Смена режима тоже гасит
    m.saveSettings.mockRejectedValueOnce(new Error(backendText));
    await click(btnById('lmp-save')!);
    expect(doc.querySelector('[data-testid="lmp-save-error"]')).toBeTruthy();
    await selectMode('comfy');
    expect(doc.querySelector('[data-testid="lmp-save-error"]')).toBeNull();
  });

  // Минор 2: сброс в gateway — заведомо красный PUT, подсказка объясняет легитимный путь
  it('в gateway с ключом — подсказка про сброс только со сменой режима; в comfy её нет', async () => {
    m.settings.mockResolvedValue(gwSettings());
    await renderSection();
    expect(hostText()).toContain('Сброс ключа возможен только вместе со сменой режима');
    await selectMode('comfy');
    expect(hostText()).not.toContain('Сброс ключа возможен только вместе со сменой режима');
  });
});
