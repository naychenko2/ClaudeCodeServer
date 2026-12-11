// Блок «Ключи медиа» вкладки «Доступ» (Д3). Проверяем смысл, а не косметику:
// рендер строки и состояний (список/пусто/загрузка/ошибка/отозванный), выпуск с показом
// секрета ОДИН раз и лимитом тем же запросом, сохранение частоты, отзыв с подтверждением,
// типы по ответу сервера (М7ф: servedKinds × allowedKinds), проверка связи с признаком движка.
//
// Окружение — node + linkedom, как в соседних .test.tsx (MediaGatewaySection.test.tsx):
// createPortal — pass-through, содержимое модалок inline. Секреты в тестах — фиктивные.

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { MediaGatewayInstallation, MediaGatewayStandLoad } from './types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// api мокаем целиком: блок знает только mediaGateway- и localMedia-ручки
const m = vi.hoisted(() => ({
  list: vi.fn<() => Promise<MediaGatewayInstallation[]>>(),
  // М2б: stand приходит тем же ответом, что и список
  stand: vi.fn<() => Promise<MediaGatewayStandLoad>>(),
  // М7ф: servedKinds — какие виды шлюз реально исполняет; undefined — старый бэк
  served: vi.fn<() => Promise<string[] | undefined>>(),
  issue: vi.fn<(name: string, rpm?: number) => Promise<{ installation: MediaGatewayInstallation; key: string }>>(),
  revoke: vi.fn<(id: string) => Promise<{ ok: boolean }>>(),
  setLimits: vi.fn<(id: string, patch: Record<string, unknown>) => Promise<MediaGatewayInstallation>>(),
  check: vi.fn<() => Promise<Record<string, unknown>>>(),
}));
vi.mock('../../lib/api', () => ({ api: {
  mediaGateway: {
    // М2б: ручка отвечает объектом { installations, stand } — мок собирает его из моков;
    // М7ф: плюс servedKinds (undefined — старый бэк, поле не прислано)
    installations: async () => ({
      installations: await m.list(), stand: await m.stand(), servedKinds: await m.served(),
    }),
    issue: (name: string, rpm?: number) => m.issue(name, rpm),
    revoke: (id: string) => m.revoke(id),
    setLimits: (id: string, patch: Record<string, unknown>) => m.setLimits(id, patch),
  },
  localMedia: { check: () => m.check() },
} }));

// Модалки — порталы в body: в тесте содержимое становится inline
vi.mock('react-dom', async orig => ({
  ...(await orig<typeof import('react-dom')>()),
  createPortal: (n: unknown) => n,
}));

// react, react-dom и компонент импортируются после стабов (порядок — как в
// MediaGatewaySection.test.tsx:59-65): canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MediaKeysCard } = await import('./MediaKeysCard');

const usage = (over: Record<string, unknown> = {}) => ({
  totalRuns: 1284, runsLast24Hours: 412,
  runsByKind: { image: 1284 }, runsLast24HoursByKind: { image: 412 },
  gpuSecondsLast24HoursByKind: {},
  averageRunSeconds: 18, lastUsedAt: null,
  ...over,
});

// М2б: нагрузка стенда за сутки — по умолчанию есть данные (5400 с = 90 мин,
// из них 1350 с = 23 мин площадки, 25%; p95 ожидания — 45 с)
const stand = (over: Partial<MediaGatewayStandLoad> = {}): MediaGatewayStandLoad => ({
  gpuSecondsLast24Hours: 5400,
  gatewayGpuSecondsLast24Hours: 1350,
  ownWaitP95SecondsLast24Hours: 45,
  ...over,
});

const inst = (over: Partial<MediaGatewayInstallation> = {}): MediaGatewayInstallation => ({
  id: 'i1',
  name: 'Стенд RR · Selectel',
  prefix: 'mgw_7f3a6c2e',
  createdAt: '2026-12-08T10:00:00Z',
  revokedAt: null,
  revoked: false,
  limits: { maxRequestsPerMinute: 300, maxConcurrentRequests: 4, allowedKinds: ['image'] },
  usage: usage(),
  ...over,
});

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function renderCard(isMobile = false) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(MediaKeysCard, { isMobile }));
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

// Мок stand по умолчанию — чтобы блок «Нагрузка стенда» жил в каждом тесте списка;
// тесты, которым важны другие значения, переопределяют m.stand сами.
// servedKinds по умолчанию не прислан (старый бэк) — типы строятся как раньше: только image
beforeEach(() => { m.stand.mockResolvedValue(stand()); m.served.mockResolvedValue(undefined); });

// Кнопка по видимой подписи (trim)
const btn = (label: string) =>
  Array.from(doc.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === label);

const btnById = (id: string) => doc.querySelector(`[data-testid="${id}"]`);

async function click(el: HTMLElement) {
  await act(async () => { el.click(); });
  await act(async () => { await Promise.resolve(); });
}

// Ввод в TextField: сеттер прототипа, а не el.value — React оборачивает аксессор
// экземпляра своим value-tracker и прямую запись не замечает
async function typeIn(el: HTMLElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else (el as HTMLInputElement).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Кнопка confirm открытого диалога: внутри модальной карточки — строка списка носит
// ту же подпись, поэтому ищем не по всему документу, а в карточке Modal
const confirmBtn = (label: string) =>
  Array.from(doc.querySelectorAll('.cc-modal-card button')).find(b => (b.textContent ?? '').trim() === label);

// Заголовок-кнопка строки аккордеона
const rowHead = (id: string) =>
  doc.querySelector(`[data-testid="mgk-row-${id}"] button[aria-expanded]`) as HTMLElement;

describe('рендер блока и состояний', () => {
  it('строка: имя, статус, дата и генерации за сутки', async () => {
    m.list.mockResolvedValue([inst()]);
    const host = await renderCard();
    const text = host.textContent ?? '';
    expect(text).toContain('Ключи медиа');
    expect(text).toContain('Стенд RR · Selectel');
    expect(text).toContain('Активен');
    expect(text).toContain('создан 8 дек');
    expect(text).toContain('412');
    expect(text).toContain('генераций за сутки');
    // Адрес шлюза с копированием
    expect(text).toContain('/api/media-gw');
  });

  it('пусто: пояснение про картинки и единственный CTA «Выдать ключ»', async () => {
    m.list.mockResolvedValue([]);
    const host = await renderCard();
    const text = host.textContent ?? '';
    expect(text).toContain('Ключей медиа пока нет');
    expect(text).toContain('Один ключ — одна инсталляция');
    // Единственный CTA — внутри EmptyState; в шапке карточки его нет (хвосты R-Д1)
    const issueButtons = Array.from(doc.querySelectorAll('button'))
      .filter(b => (b.textContent ?? '').trim() === 'Выдать ключ');
    expect(issueButtons.length).toBe(1);
  });

  it('загрузка: скелетоны и неактивная кнопка выпуска', async () => {
    // Висющий промис: список не пришёл — блок в состоянии загрузки
    m.list.mockReturnValue(new Promise(() => {}));
    const host = await renderCard();
    expect(host.querySelectorAll('.cc-skeleton').length).toBe(2);
    const headerBtn = Array.from(doc.querySelectorAll('button'))
      .find(b => (b.textContent ?? '').trim() === 'Выдать ключ');
    expect(headerBtn, 'кнопка выпуска в шапке').toBeTruthy();
    expect((headerBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('ошибка: Notice danger с причиной и «Повторить» внутри карточки', async () => {
    m.list.mockRejectedValue(new Error('Сервер не ответил'));
    const host = await renderCard();
    const text = host.textContent ?? '';
    expect(text).toContain('Не удалось загрузить ключи медиа');
    expect(text).toContain('Сервер не ответил');
    expect(btn('Повторить'), 'кнопка «Повторить»').toBeTruthy();
  });

  it('отозванный: нейтральная строка, раскрытие только чтение', async () => {
    m.list.mockResolvedValue([inst({
      revoked: true, revokedAt: '2026-12-05T14:32:00Z',
    })]);
    const host = await renderCard();
    expect(host.textContent ?? '').toContain('Отозван');
    await click(rowHead('i1'));
    const row = doc.querySelector('[data-testid="mgk-row-i1"]')!;
    const text = row.textContent ?? '';
    // маска и дата отзыва есть
    expect(text).toContain('mgw_7f3a6c2e…');
    expect(text).toContain('отозван');
    // лимитов, типов и действий нет — настраивать нечего
    expect(row.querySelector('[data-testid="mgk-save-i1"]')).toBeNull();
    expect(row.querySelector('[data-testid="mgk-check-i1"]')).toBeNull();
    expect(row.querySelector('[data-testid="mgk-revoke-i1"]')).toBeNull();
    expect(text).not.toContain('Запросов в минуту');
    // статистика остаётся — по ней видно вклад инсталляции
    expect(text).toContain('Статистика');
  });

  it('старая запись без метки: маска «mgw_…» с пояснением', async () => {
    m.list.mockResolvedValue([inst({ prefix: null })]);
    await renderCard();
    await click(rowHead('i1'));
    const text = doc.querySelector('[data-testid="mgk-row-i1"]')!.textContent ?? '';
    expect(text).toContain('mgw_…');
    expect(text).toContain('ключ выпущен до перехода на префиксы');
  });

  it('аккордеон: раскрыт один ключ за раз', async () => {
    m.list.mockResolvedValue([inst(), inst({ id: 'i2', name: 'Домашний узел' })]);
    await renderCard();
    await click(rowHead('i1'));
    expect(doc.querySelector('#mgk-body-i1')).toBeTruthy();
    await click(rowHead('i2'));
    expect(doc.querySelector('#mgk-body-i1'), 'первый закрылся').toBeNull();
    expect(doc.querySelector('#mgk-body-i2')).toBeTruthy();
  });

  it('мобилка 390: рендер не падает, ключевые элементы видны', async () => {
    m.list.mockResolvedValue([inst()]);
    const host = await renderCard(true);
    const text = host.textContent ?? '';
    expect(text).toContain('Ключи медиа');
    expect(text).toContain('Стенд RR · Selectel');
    expect(text).toContain('412');
    // Раскрытие на мобилке: лимиты и действия на месте
    await click(rowHead('i1'));
    const row = doc.querySelector('[data-testid="mgk-row-i1"]')!;
    expect(row.textContent ?? '').toContain('Лимиты');
    expect(row.querySelector('[data-testid="mgk-check-i1"]')).toBeTruthy();
    expect(row.querySelector('[data-testid="mgk-revoke-i1"]')).toBeTruthy();
  });
});

describe('раскрытие активного ключа', () => {
  it('маска, статистика, лимиты, типы и действия на месте', async () => {
    m.list.mockResolvedValue([inst()]);
    await renderCard();
    await click(rowHead('i1'));
    const row = doc.querySelector('[data-testid="mgk-row-i1"]')!;
    const text = row.textContent ?? '';
    // маска — метка, не срез секрета
    expect(text).toContain('mgw_7f3a6c2e…');
    expect(text).toContain('полностью не показывается');
    // статистика: три плитки и строка по типам
    expect(text).toContain('Всего');
    expect(text).toContain('За сутки');
    expect(text).toContain('Среднее время');
    expect(text).toContain('18 с');
    expect(text).toContain('изображения');
    // лимиты: поле частоты и факт одновременности
    expect(row.querySelector('input[aria-label="Запросов в минуту"]')).toBeTruthy();
    expect(text).toContain('до 4 задач');
    // типы моделей: старый бэк (servedKinds не прислан) — только «Изображения»,
    // заглушки «Видео»/«Аудио» не рисуются (М7ф: нет возможности — нет пункта)
    expect(text).toContain('Изображения');
    expect(text).not.toContain('Видео');
    expect(text).not.toContain('Аудио');
    // Инвариант старого бэка: image включён тумблером, а не выключен с причиной.
    // При servedKinds=[] вид уходит в ветку неисполняемого — этот ассерт на неё падает
    const images = doc.querySelector('[aria-label="Типы моделей: изображения"]');
    expect(images, 'image — включённый тумблер, не ветка «пока недоступно»').toBeTruthy();
    expect((images as HTMLElement).getAttribute('aria-checked')).toBe('true');
    expect(text).not.toContain('Появится позже');
    // действия
    expect(row.querySelector('[data-testid="mgk-check-i1"]')).toBeTruthy();
    expect(row.querySelector('[data-testid="mgk-revoke-i1"]')).toBeTruthy();
  });
});

describe('выпуск ключа', () => {
  it('секрет показывается ровно один раз; лимит уходит тем же запросом', async () => {
    m.list.mockResolvedValue([]);
    m.issue.mockResolvedValue({ installation: inst(), key: 'mgw_7f3a6c2e_FAKE_secret_1' });
    const host = await renderCard();

    // Выпуск из пустого состояния (единственный CTA — в EmptyState)
    await click(btn('Выдать ключ') as HTMLElement);
    const nameInput = doc.querySelector('input[aria-label="Название инсталляции"]');
    expect(nameInput, 'форма выпуска открылась').toBeTruthy();
    await typeIn(nameInput as HTMLElement, 'Стенд RR · Selectel');
    const rpmInput = doc.querySelector('input[aria-label="Запросов в минуту"]');
    expect(rpmInput, 'поле частоты в форме выпуска').toBeTruthy();
    await typeIn(rpmInput as HTMLElement, '120');
    await click(confirmBtn('Выпустить ключ') as HTMLElement);
    await act(async () => { await Promise.resolve(); });

    // Имя и лимит — ОДНИМ запросом (решение 16): отдельного PUT не было
    expect(m.issue).toHaveBeenCalledWith('Стенд RR · Selectel', 120);

    // Ключ виден ровно один раз в DOM
    const keyNode = doc.querySelector('[data-testid="mgk-secret"]');
    expect(keyNode, 'модалка показа ключа открылась').toBeTruthy();
    expect(keyNode!.textContent).toContain('mgw_7f3a6c2e_FAKE_secret_1');
    expect((doc.body.textContent ?? '').split('mgw_7f3a6c2e_FAKE_secret_1').length - 1).toBe(1);

    // Закрытие «Готово»: ключа в DOM больше нет
    await click(btn('Готово') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(doc.querySelector('[data-testid="mgk-secret"]')).toBeNull();
    expect((doc.body.textContent ?? '').includes('mgw_7f3a6c2e_FAKE_secret_1')).toBe(false);
    // Строка добавлена в список
    expect(host.textContent ?? '').toContain('Стенд RR · Selectel');
  });

  it('пустое поле частоты — продуктовое умолчание: issue без rpm', async () => {
    m.list.mockResolvedValue([]);
    m.issue.mockResolvedValue({ installation: inst(), key: 'mgw_x_FAKE' });
    await renderCard();
    await click(btn('Выдать ключ') as HTMLElement);
    await typeIn(doc.querySelector('input[aria-label="Название инсталляции"]') as HTMLElement, 'Узел');
    await click(confirmBtn('Выпустить ключ') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(m.issue).toHaveBeenCalledWith('Узел', undefined);
  });

  it('пустое имя — выпуск не идёт', async () => {
    m.list.mockResolvedValue([]);
    await renderCard();
    await click(btn('Выдать ключ') as HTMLElement);
    // Кнопка неактивна, пока имя пустое — confirmDisabled
    const confirm = confirmBtn('Выпустить ключ') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(m.issue).not.toHaveBeenCalled();
  });
});

describe('сохранение лимита частоты', () => {
  it('«Сохранить» активна только при изменении; PUT — частичная правка', async () => {
    m.list.mockResolvedValue([inst()]);
    m.setLimits.mockResolvedValue(inst({ limits: { maxRequestsPerMinute: 120, maxConcurrentRequests: 4, allowedKinds: ['image'] } }));
    await renderCard();
    await click(rowHead('i1'));

    const save = btnById('mgk-save-i1') as HTMLButtonElement;
    // Без изменения значение не «грязное» — кнопка неактивна
    expect(save.disabled).toBe(true);

    const rpm = doc.querySelector('input[aria-label="Запросов в минуту"]') as HTMLInputElement;
    await typeIn(rpm, '120');
    expect((btnById('mgk-save-i1') as HTMLButtonElement).disabled).toBe(false);
    await click(btnById('mgk-save-i1') as HTMLElement);
    await act(async () => { await Promise.resolve(); });

    // Частичная правка: одновременность не уходит в PATCH-теле
    expect(m.setLimits).toHaveBeenCalledWith('i1', { maxRequestsPerMinute: 120 });
  });

  it('нечисловой или zero лимит — сохранение не идёт, ошибка под полем', async () => {
    m.list.mockResolvedValue([inst()]);
    await renderCard();
    await click(rowHead('i1'));
    const rpm = doc.querySelector('input[aria-label="Запросов в минуту"]') as HTMLInputElement;
    await typeIn(rpm, '0');
    await click(btnById('mgk-save-i1') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(m.setLimits).not.toHaveBeenCalled();
    expect((doc.querySelector('[data-testid="mgk-row-i1"]')!.textContent ?? ''))
      .toContain('Лимит — целое число');
  });
});

describe('отзыв ключа', () => {
  it('подтверждение danger с именем и маской; revoke + перечитка списка', async () => {
    m.list
      .mockResolvedValueOnce([inst()])
      .mockResolvedValueOnce([inst({ revoked: true, revokedAt: '2026-12-09T10:00:00Z' })]);
    m.revoke.mockResolvedValue({ ok: true });
    const host = await renderCard();
    await click(rowHead('i1'));
    await click(btnById('mgk-revoke-i1') as HTMLElement);

    // Диалог подтверждения: имя и маска в факт-блоке
    expect((doc.body.textContent ?? '')).toContain('Отозвать ключ?');
    expect((doc.body.textContent ?? '')).toContain('Стенд RR · Selectel');
    expect((doc.body.textContent ?? '')).toContain('mgw_7f3a6c2e…');

    await click(confirmBtn('Отозвать') as HTMLElement);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(m.revoke).toHaveBeenCalledWith('i1');
    // Список перечитан: строка перешла в «Отозван»
    expect(host.textContent ?? '').toContain('Отозван');
  });

  it('без подтверждения revoke не вызывается', async () => {
    m.list.mockResolvedValue([inst()]);
    await renderCard();
    await click(rowHead('i1'));
    await click(btnById('mgk-revoke-i1') as HTMLElement);
    // Диалог открыт, но confirm не нажат
    expect(m.revoke).not.toHaveBeenCalled();
  });
});

// М7ф: переключатели типов строятся из ответа сервера — servedKinds (что шлюз
// исполняет) и limits.allowedKinds (что разрешено ключу). Заглушки «Появится
// позже» для всех видов больше нет: вид, который шлюз не исполняет, не показывается
describe('типы моделей (М7ф)', () => {
  it('servedKinds=["image"]: нет строк «Видео» и «Аудио» — нет возможности, нет пункта', async () => {
    m.list.mockResolvedValue([inst()]);
    m.served.mockResolvedValue(['image']);
    await renderCard();
    await click(rowHead('i1'));
    const text = doc.querySelector('[data-testid="mgk-row-i1"]')!.textContent ?? '';
    expect(text).toContain('Изображения');
    expect(text).not.toContain('Видео');
    expect(text).not.toContain('Аудио');
    expect(doc.querySelector('[aria-label="Типы моделей: видео"]')).toBeNull();
    expect(doc.querySelector('[aria-label="Типы моделей: аудио"]')).toBeNull();
  });

  it('servedKinds=["image","video"]: «Видео» доступно тумблером, «Аудио» нет', async () => {
    m.list.mockResolvedValue([inst()]);
    m.served.mockResolvedValue(['image', 'video']);
    await renderCard();
    await click(rowHead('i1'));
    const video = doc.querySelector('[aria-label="Типы моделей: видео"]');
    expect(video, 'тумблер видео на месте').toBeTruthy();
    // Ключу видео не разрешено — тумблер выключен, но жив: причина текстом
    expect((video as HTMLElement).getAttribute('aria-checked')).toBe('false');
    expect((doc.querySelector('[data-testid="mgk-row-i1"]')!.textContent ?? ''))
      .toContain('не разрешён для ключа');
    expect(doc.querySelector('[aria-label="Типы моделей: аудио"]')).toBeNull();
  });

  it('переключение типа уходит в PUT limits.allowedKinds; ответ обновляет строку', async () => {
    m.list.mockResolvedValue([inst()]);
    m.served.mockResolvedValue(['image', 'video']);
    m.setLimits.mockResolvedValue(inst({
      limits: { maxRequestsPerMinute: 300, maxConcurrentRequests: 4, allowedKinds: ['image', 'video'] },
    }));
    await renderCard();
    await click(rowHead('i1'));
    const video = doc.querySelector('[aria-label="Типы моделей: видео"]') as HTMLElement;
    expect(video.getAttribute('aria-checked')).toBe('false');
    await click(video);
    await act(async () => { await Promise.resolve(); });
    // PUT с новым набором: остальные разрешённые виды не теряются
    expect(m.setLimits).toHaveBeenCalledWith('i1', { allowedKinds: ['image', 'video'] });
    // Ответ PUT обновил строку: тип включён
    expect((doc.querySelector('[aria-label="Типы моделей: видео"]') as HTMLElement)
      .getAttribute('aria-checked')).toBe('true');
  });

  it('после перезагрузки список отражает разрешённый тип: тумблер включён', async () => {
    // Перечитка списка (перезагрузка вкладки): сервер отдаёт ключ с video в allowedKinds
    m.list.mockResolvedValue([inst({
      limits: { maxRequestsPerMinute: 300, maxConcurrentRequests: 4, allowedKinds: ['image', 'video'] },
    })]);
    m.served.mockResolvedValue(['image', 'video']);
    await renderCard();
    await click(rowHead('i1'));
    expect((doc.querySelector('[aria-label="Типы моделей: видео"]') as HTMLElement)
      .getAttribute('aria-checked')).toBe('true');
  });

  it('видео разрешено ключу, но шлюз его не исполняет: пункт выключен, «Появится позже»', async () => {
    m.list.mockResolvedValue([inst({
      limits: { maxRequestsPerMinute: 300, maxConcurrentRequests: 4, allowedKinds: ['image', 'video'] },
    })]);
    m.served.mockResolvedValue(['image']);
    await renderCard();
    await click(rowHead('i1'));
    const video = doc.querySelector('[aria-label="Типы моделей: видео, пока недоступно"]');
    expect(video, 'пункт видео на месте: ключ его ждёт').toBeTruthy();
    expect((video as HTMLElement).getAttribute('aria-checked')).toBe('false');
    expect((doc.querySelector('[data-testid="mgk-row-i1"]')!.textContent ?? ''))
      .toContain('Появится позже');
    // Клик по выключенному тумблеру ничего не отправляет
    await click(video as HTMLElement);
    expect(m.setLimits).not.toHaveBeenCalled();
  });

  it('изображения — тумблер действует сразу: PUT с пустым набором', async () => {
    m.list.mockResolvedValue([inst()]);
    m.setLimits.mockResolvedValue(inst({ limits: { maxRequestsPerMinute: 300, maxConcurrentRequests: 4, allowedKinds: [] } }));
    await renderCard();
    await click(rowHead('i1'));
    const images = doc.querySelector('[aria-label="Типы моделей: изображения"]');
    expect((images as HTMLElement).getAttribute('aria-checked')).toBe('true');
    await click(images as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(m.setLimits).toHaveBeenCalledWith('i1', { allowedKinds: [] });
  });
});

describe('проверка связи', () => {
  it('успех: шлюз отвечает, протокол, движок в работе, задержка', async () => {
    m.list.mockResolvedValue([inst()]);
    m.check.mockResolvedValue({
      ok: true, engineOnline: true, latencyMs: 120, mode: 'gateway',
      gatewayUrl: 'https://gw.example', version: '1', models: [], ops: [],
    });
    await renderCard();
    await click(rowHead('i1'));
    await click(btnById('mgk-check-i1') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(m.check).toHaveBeenCalled();
    const line = doc.querySelector('[data-testid="mgk-check-result"]');
    expect(line, 'строка результата').toBeTruthy();
    const text = line!.textContent ?? '';
    expect(text).toContain('Шлюз отвечает');
    expect(text).toContain('протокол v1');
    expect(text).toContain('движок в работе');
    expect(text).toContain('120 мс');
  });

  it('движок лёг, шлюз ответил: warning-строка, не ложный успех', async () => {
    m.list.mockResolvedValue([inst()]);
    // §Д2: ok равен готовности движка; при лежащем движке version уже пришёл
    m.check.mockResolvedValue({
      ok: false, engineOnline: false, latencyMs: 80, mode: 'gateway',
      gatewayUrl: 'https://gw.example', version: '1',
      reason: 'Шлюз ответил, но движок медиа недоступен',
    });
    await renderCard();
    await click(rowHead('i1'));
    await click(btnById('mgk-check-i1') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    const text = doc.querySelector('[data-testid="mgk-check-result"]')!.textContent ?? '';
    expect(text).toContain('Шлюз на связи');
    expect(text).toContain('движок не отвечает');
    expect(text).not.toContain('движок в работе');
  });

  it('шлюз не ответил: danger-строка с причиной', async () => {
    m.list.mockResolvedValue([inst()]);
    m.check.mockResolvedValue({
      ok: false, engineOnline: false, latencyMs: 5000, mode: 'gateway',
      gatewayUrl: 'https://gw.example', reason: 'медиа-сервер недоступен',
    });
    await renderCard();
    await click(rowHead('i1'));
    await click(btnById('mgk-check-i1') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    const text = doc.querySelector('[data-testid="mgk-check-result"]')!.textContent ?? '';
    expect(text).toContain('медиа-сервер недоступен');
  });

  it('лимит частоты (429): связь есть, повторите через N с', async () => {
    m.list.mockResolvedValue([inst()]);
    m.check.mockResolvedValue({
      ok: false, mode: 'gateway', gatewayUrl: 'https://gw.example',
      reason: 'лимит частоты шлюза', retryAfterSeconds: 42,
    });
    await renderCard();
    await click(rowHead('i1'));
    await click(btnById('mgk-check-i1') as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    const text = doc.querySelector('[data-testid="mgk-check-result"]')!.textContent ?? '';
    expect(text).toContain('Связь есть');
    expect(text).toContain('лимит частоты');
    expect(text).toContain('повторите через 42 с');
  });
});

describe('нагрузка стенда (М2б)', () => {
  it('блок над списком: GPU-секунды, доля площадки, p95 ожидания', async () => {
    m.list.mockResolvedValue([inst()]);
    const host = await renderCard();
    const block = doc.querySelector('[data-testid="mgk-stand-load"]');
    expect(block, 'блок «Нагрузка стенда»').toBeTruthy();
    const text = block!.textContent ?? '';
    expect(text).toContain('Нагрузка стенда');
    expect(text).toContain('90 мин');   // 5400 с за сутки
    expect(text).toContain('23 мин');   // 1350 с площадки → 22,5 округляем вверх
    expect(text).toContain('25%');      // 1350 / 5400
    expect(text).toContain('45 с');     // p95 ожидания наших
    // Блок стоит НАД списком ключей: в DOM-порядке он идёт раньше строки
    // (compareDocumentPosition в linkedom не реализован — меряем порядком обхода)
    const ordered = Array.from(
      host.querySelectorAll('[data-testid="mgk-stand-load"], [data-testid="mgk-row-i1"]'),
    ).map(el => el.getAttribute('data-testid'));
    expect(ordered[0], 'блок «Нагрузка стенда» перед списком').toBe('mgk-stand-load');
    expect(ordered).toContain('mgk-row-i1');
  });

  it('p95 = null — «нет данных», не ноль', async () => {
    m.list.mockResolvedValue([inst()]);
    m.stand.mockResolvedValue(stand({ ownWaitP95SecondsLast24Hours: null }));
    await renderCard();
    const block = doc.querySelector('[data-testid="mgk-stand-load"]')!;
    expect(block.textContent ?? '').toContain('нет данных');
  });

  it('в развороте ключа — GPU-секунды по виду: 61 с → «видео 2 мин»', async () => {
    m.list.mockResolvedValue([inst({ usage: usage({ gpuSecondsLast24HoursByKind: { video: 61 } }) })]);
    await renderCard();
    await click(rowHead('i1'));
    const row = doc.querySelector('[data-testid="mgk-row-i1"]')!;
    expect(row.textContent ?? '').toContain('видео 2 мин');
  });
});