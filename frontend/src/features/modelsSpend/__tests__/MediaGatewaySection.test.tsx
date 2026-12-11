// Секция «Шлюз медиа» (К8). Проверяем смысл, а не косметику: список инсталляций рендерится
// (имя, состояние, лимиты); «Выпустить ключ» показывает ключ РОВНО ОДИН раз в модалке и
// после закрытия его в DOM нет (и в состоянии секции тоже — второй выпуск снова показывает
// форму, а не старый ключ); «Отvoke» вызывает API и строка переходит в «отозвана»;
// секция достигается из ModelsSpendModal по цепочке вкладки «Применение».
//
// Окружение — node + linkedom, как в соседних .test.tsx (DisclosureSection.test.tsx,
// ChildSettingsWindow.test.tsx): createPortal — pass-through, содержимое модалок inline.
// api мокается по индексу вызова list: 1-й ответ — активная строка, после отзыва —
// перечитка возвращает отозванную.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MediaGatewayInstallation } from '../../mediaGateway/types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
// (тот же шим, что в UserManagementModal.test.tsx:33, Composer.childFeatures.test.tsx:24)
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// api мокаем целиком: секция знает только mediaGateway-ручки
const m = vi.hoisted(() => ({
  list: vi.fn<() => Promise<MediaGatewayInstallation[]>>(),
  issue: vi.fn<(name: string) => Promise<{ installation: MediaGatewayInstallation; key: string }>>(),
  revoke: vi.fn<(id: string) => Promise<{ ok: boolean }>>(),
  setLimits: vi.fn<(id: string, patch: { maxRequestsPerMinute: number; maxConcurrentRequests: number }) => Promise<MediaGatewayInstallation>>(),
}));
vi.mock('../../../lib/api', () => ({ api: { mediaGateway: {
  // М2б: ручка отвечает объектом { installations, stand }; секция читает installations
  installations: async () => ({
    installations: await m.list(),
    stand: { gpuSecondsLast24Hours: 0, gatewayGpuSecondsLast24Hours: 0, ownWaitP95SecondsLast24Hours: null },
  }),
  issue: (name: string) => m.issue(name),
  revoke: (id: string) => m.revoke(id),
  setLimits: (id: string, patch: { maxRequestsPerMinute: number; maxConcurrentRequests: number }) => m.setLimits(id, patch),
} } }));

// Модалки — порталы в body: в тесте содержимое становится inline (Modal.test.ts,
// ChildSettingsWindow.test.tsx)
vi.mock('react-dom', async orig => ({
  ...(await orig<typeof import('react-dom')>()),
  createPortal: (n: unknown) => n,
}));

// react, react-dom и секция импортируются после стабов: canUseDOM и isInputEventSupported
// вычисляются на загрузке react-dom — при статическом импорте они были бы false (window ещё
// не .stubbed), и React не выдавал бы onChange на «input»: поля выпуска и лимитов нельзя
// было бы набрать (тот же порядок, что в UserManagementModal.test.tsx:133-137)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MediaGatewaySection } = await import('../MediaGatewaySection');

// Поля §Д2 (prefix, usage, allowedKinds) обязательны в типе — фикстура их добирает;
// секция «Шлюз медиа» их не читает, но тип должен собираться
const usage0 = {
  totalRuns: 0, runsLast24Hours: 0,
  runsByKind: {}, runsLast24HoursByKind: {},
  gpuSecondsLast24HoursByKind: {},
  averageRunSeconds: null, lastUsedAt: null,
};

const inst = (over: Partial<MediaGatewayInstallation> = {}): MediaGatewayInstallation => ({
  id: 'i1',
  name: 'Ноутбук Андрея',
  prefix: 'mgw_i1abcde',
  createdAt: '2026-12-01T10:00:00Z',
  revokedAt: null,
  revoked: false,
  limits: { maxRequestsPerMinute: 60, maxConcurrentRequests: 5, allowedKinds: ['image'] },
  usage: usage0,
  ...over,
});

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function renderSection() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(MediaGatewaySection, { isAdmin: true, titleStyle: {} }));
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

// Кнопка по видимой подписи (trim — подпись ModalActions ровно «Выпустить»/«Отозвать»)
const btn = (label: string) =>
  Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === label);

const btnById = (id: string) => doc.querySelector(`[data-testid="${id}"]`);

async function click(el: HTMLElement) {
  await act(async () => { el.click(); });
  await act(async () => { await Promise.resolve(); });
}

// Ввод в TextField: сеттер прототипа, а не el.value — React оборачивает аксессор экземпляра
// своим value-tracker и прямую запись не замечает (приём typeIn из UserManagementModal.test.tsx),
// затем input-событие
async function typeIn(el: HTMLElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Кнопка confirm открытого диалога: внутри модальной карточки — строка списка носит
// ту же подпись «Отозвать», поэтому ищем не по всему документу, а в карточке Modal
const confirmBtn = (label: string) =>
  Array.from(doc.querySelectorAll('.cc-modal-card button')).find(b => (b.textContent ?? '').trim() === label);

describe('список инсталляций', () => {
  it('рендерится: имя, состояние, дата и лимиты в подписи', async () => {
    m.list.mockResolvedValue([
      inst(),
      inst({ id: 'i2', name: 'Сервер', revoked: true, revokedAt: '2026-12-07T09:00:00Z' }),
    ]);
    const host = await renderSection();
    const text = host.textContent ?? '';
    expect(text).toContain('Ноутбук Андрея');
    expect(text).toContain('Активна');
    expect(text).toContain('Отозвана');
    // Дата в родительной форме (formatDateFull) и лимиты в подписи строки
    expect(text).toContain('Выпущена 1 декабря 2026');
    expect(text).toContain('отозвана 7 декабря');
    expect(text).toContain('60 запросов/мин');
    expect(text).toContain('5 одновременно');
  });

  it('пустой список — empty-state с подсказкой, не пустота', async () => {
    m.list.mockResolvedValue([]);
    const host = await renderSection();
    expect(host.textContent ?? '').toContain('Ключей пока нет');
  });
});

describe('выпуск ключа', () => {
  it('ключ показывается ровно один раз в модалке и умирает после закрытия', async () => {
    m.list.mockResolvedValue([]);
    m.issue.mockResolvedValue({ installation: inst(), key: 'MGK_secret_123' });
    const host = await renderSection();

    // Форма выпуска: вводим название и подтверждаем
    await click(btnById('mg-issue') as HTMLElement);
    const input = doc.querySelector('input[aria-label="Название инсталляции"]');
    expect(input, 'форма выпуска открылась').toBeTruthy();
    await typeIn(input as HTMLElement, 'Ноутбук Андрея');
    await click(confirmBtn('Выпустить') as HTMLElement);
    await act(async () => { await Promise.resolve(); });

    // Ключ виден ровно один раз в DOM: один узел mg-key и одна строка в тексте документа
    const keyNode = doc.querySelector('[data-testid="mg-key"]');
    expect(keyNode, 'модалка показа ключа открылась').toBeTruthy();
    expect(keyNode!.textContent).toBe('MGK_secret_123');
    expect(doc.querySelectorAll('[data-testid="mg-key"]').length).toBe(1);
    expect((doc.body.textContent ?? '').split('MGK_secret_123').length - 1).toBe(1);

    // Закрытие «Готово»: ключа в DOM больше нет — ни узла, ни текста где-либо
    await click(btnById('mg-done') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(doc.querySelector('[data-testid="mg-key"]'), 'модалка закрылась').toBeNull();
    expect((doc.body.textContent ?? '').includes('MGK_secret_123')).toBe(false);
  });

  it('повторный выпуск работает: форма снова пустая, второй ключ свой, после закрытия в DOM не остаётся', async () => {
    m.list.mockResolvedValue([]);
    m.issue
      .mockResolvedValueOnce({ installation: inst(), key: 'MGK_first' })
      .mockResolvedValueOnce({ installation: inst({ id: 'i2', name: 'Сервер' }), key: 'MGK_second' });
    const host = await renderSection();

    await click(btnById('mg-issue') as HTMLElement);
    await typeIn(doc.querySelector('input[aria-label="Название инсталляции"]') as HTMLElement, 'Ноутбук Андрея');
    await click(confirmBtn('Выпустить') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(doc.querySelector('[data-testid="mg-key"]')!.textContent).toBe('MGK_first');
    await click(btnById('mg-done') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect((doc.body.textContent ?? '').includes('MGK_first')).toBe(false);

    // Второй выпуск: форма открывается снова — старого ключа в состоянии секции нет
    await click(btnById('mg-issue') as HTMLElement);
    const input = doc.querySelector('input[aria-label="Название инсталляции"]');
    expect(input, 'форма выпуска снова открылась').toBeTruthy();
    // Поле чистое — старое название не пережило закрытие модалки
    expect((input as HTMLInputElement).value).toBe('');
    await typeIn(input as HTMLElement, 'Сервер');
    await click(confirmBtn('Выпустить') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(doc.querySelector('[data-testid="mg-key"]')!.textContent).toBe('MGK_second');
    await click(btnById('mg-done') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect((doc.body.textContent ?? '').includes('MGK_second')).toBe(false);
    expect((doc.body.textContent ?? '').includes('MGK_first')).toBe(false);

    // Обе строки в списке — выпуски дошли до сервера и вернулись инсталляциями
    expect(host.textContent ?? '').toContain('Ноутбук Андрея');
    expect(host.textContent ?? '').toContain('Сервер');
  });

  it('пустое название — выпуск не идёт, ошибка в форме', async () => {
    m.list.mockResolvedValue([]);
    await renderSection();
    await click(btnById('mg-issue') as HTMLElement);
    await click(confirmBtn('Выпустить') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(m.issue, 'ручка выпуска не вызывалась').not.toHaveBeenCalled();
    expect((doc.body.textContent ?? '')).toContain('Укажите название инсталляции');
  });
});

describe('отзыв ключа', () => {
  it('«Отозвать» вызывает API и строка переходит в «отозвана»', async () => {
    // 1-й ответ list — активная строка; после отзыва перечитка возвращает отозванную
    m.list
      .mockResolvedValueOnce([inst()])
      .mockResolvedValueOnce([inst({ revoked: true, revokedAt: '2026-12-07T09:00:00Z' })]);
    m.revoke.mockResolvedValue({ ok: true });
    const host = await renderSection();
    expect(host.textContent ?? '').toContain('Активна');

    await click(btnById('mg-revoke-i1') as HTMLElement);
    expect((doc.body.textContent ?? ''), 'диалог подтверждения открыт')
      .toContain('Ключ перестанет работать сразу');
    // Confirm-кнопка в модальной карточке: строка списка носит ту же подпись
    await click(confirmBtn('Отозвать') as HTMLElement);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(m.revoke, 'revoke вызван с id строки').toHaveBeenCalledWith('i1');
    // Строка перечитана и перешла в «Отозвана»; кнопки «Отозвать» у строки больше нет
    const row = doc.querySelector('[data-testid="mg-inst-i1"]');
    expect(row, 'строка на месте').toBeTruthy();
    expect(row!.textContent).toContain('Отозвана');
    expect(row!.textContent).not.toContain('Активна');
    expect(row!.querySelector('[data-testid="mg-revoke-i1"]')).toBeNull();
  });

  it('у отозванной строки кнопки «Отозвать» нет, «Лимиты» остаётся', async () => {
    m.list.mockResolvedValue([inst({ revoked: true, revokedAt: '2026-12-07T09:00:00Z' })]);
    const host = await renderSection();
    const row = doc.querySelector('[data-testid="mg-inst-i1"]');
    expect(row!.querySelector('[data-testid="mg-revoke-i1"]')).toBeNull();
    expect(row!.querySelector('[data-testid="mg-limits-i1"]')).toBeTruthy();
    expect(host.textContent ?? '').toContain('отозвана 7 декабря');
  });
});

describe('правка лимитов', () => {
  it('открывается с текущими значениями и сохраняет через PUT', async () => {
    m.list.mockResolvedValue([inst()]);
    m.setLimits.mockResolvedValue(inst({ limits: { maxRequestsPerMinute: 120, maxConcurrentRequests: 10 } }));
    const host = await renderSection();

    await click(btnById('mg-limits-i1') as HTMLElement);
    const rpm = doc.querySelector('input[aria-label="Запросов в минуту"]') as HTMLInputElement;
    const conc = doc.querySelector('input[aria-label="Одновременных запросов"]') as HTMLInputElement;
    expect(rpm?.value).toBe('60');
    expect(conc?.value).toBe('5');
    await typeIn(rpm as HTMLElement, '120');
    await click(confirmBtn('Сохранить') as HTMLElement);
    await act(async () => { await Promise.resolve(); });

    expect(m.setLimits).toHaveBeenCalledWith('i1', { maxRequestsPerMinute: 120, maxConcurrentRequests: 5 });
    // Строка обновлена ответом сервера
    const row = doc.querySelector('[data-testid="mg-inst-i1"]');
    expect(row!.textContent).toContain('120 запросов/мин');
  });

  it('нечисловой/меньше 1 лимит — сохранение не идёт, ошибка в форме', async () => {
    m.list.mockResolvedValue([inst()]);
    await renderSection();
    await click(btnById('mg-limits-i1') as HTMLElement);
    const rpm = doc.querySelector('input[aria-label="Запросов в минуту"]') as HTMLInputElement;
    await typeIn(rpm as HTMLElement, '0');
    await click(confirmBtn('Сохранить') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(m.setLimits).not.toHaveBeenCalled();
    expect(doc.body.textContent ?? '').toContain('Лимиты — целые числа не меньше 1');
  });
});

describe('секция в модалке (c4)', () => {
  it('ModelsSpendModal содержит секцию «Шлюз медиа» по цепочке вкладки «Применение»', () => {
    const read = (p: string) => readFileSync(resolve(__dirname, p), 'utf-8');
    // Модалка → вкладка «Применение» → секция → её заголовок
    expect(read('../ModelsSpendModal.tsx')).toContain("from './ApplyTab'");
    expect(read('../ApplyTab.tsx')).toContain('MediaGatewaySection');
    expect(read('../MediaGatewaySection.tsx')).toContain('Шлюз медиа');
  });

  it('не-админам секция не рисуется', async () => {
    m.list.mockResolvedValue([inst()]);
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });
    await act(async () => {
      root.render(createElement(MediaGatewaySection, { isAdmin: false, titleStyle: {} }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent ?? '').toBe('');
    // И фетч админ-списка не-админу не запускается
    expect(m.list).not.toHaveBeenCalled();
  });
});
