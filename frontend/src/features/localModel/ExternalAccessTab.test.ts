// Вкладка «Доступ» (Ф6, фича «Локальная модель как внешний LLM-провайдер»):
// рендер списка ключей и блока «Подключение», пустое состояние, ошибка списка (текст
// сервера, в т.ч. 403), баннер «Движок недоступен», выдача ключа с секретом ОДИН раз
// (c4), отзыв и правка лимитов через мок api (c5), горизонтальное переполнение на 360
// (c3 — доказательство стилем: замер clientWidth/scrollWidth в fake-DOM невозможен,
// тот же приём, что в ChildLessonHeader.test.tsx:380).
//
// Окружение — node + linkedom. ВАЖНО (паттерн Composer.childFeatures.test.tsx:61):
// react/react-dom импортируются динамически ПОСЛЕ стабов window/document — canUseDOM
// и isInputEventSupported вычисляются на загрузке react-dom, и при статическом
// импорте (window ещё не застаблен) React не диспатчил бы onChange на «input».
// МоКнуты только ручки api/admin/external-llm (сетевые/админские); хук useExternalAccess
// и поллер — настоящие: на них проверяется «список и расход обновились без перезагрузки».

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import type { ExternalKeyRecord, ExternalUsageRow } from './types';

// === Состоящее мок-хранилище ручек api ===
// create/revoke/limits мутируют st.keys — так «список обновился без перезагрузки»
// проверяется настоящим поллером: мутация → refetch → новый снимок в DOM.
const st = vi.hoisted(() => ({
  keys: [] as ExternalKeyRecord[],
  usage: [] as ExternalUsageRow[],
  engines: [] as { name: string; title: string; configured: boolean }[],
  // Поле engine в ответе списка ключей (продуктовое умолчание Ф6): бэкенд пока не
  // отдаёт — в тестах подставляется, чтобы проверить баннер «Движок недоступен».
  engine: null as { model: string | null; online: boolean; downSince?: string | null } | null,
  publicBaseUrl: null as string | null,
  created: [] as { name: string; monthlyTokenLimit?: number | null; dailyTokenLimit?: number | null }[],
  limitsPatched: [] as { id: string; monthlyTokenLimit?: number | null; dailyTokenLimit?: number | null }[],
  revoked: [] as string[],
  failKeys: null as Error | null,
  failCreate: null as Error | null,
  failRevoke: null as Error | null,
  failLimits: null as Error | null,
}));

// Частичный мок: переопределяем только шесть ручек внешнего доступа, остальное
// (localModelApi и прочие экспорты api.ts) остаётся настоящим — lib/api.ts в графе
// импортирует localModelApi из этого же модуля, и голый объект-заглушка его бы сломал.
vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    fetchExternalKeys: () => st.failKeys
      ? Promise.reject(st.failKeys)
      : Promise.resolve({ keys: st.keys, engine: st.engine, publicBaseUrl: st.publicBaseUrl }),
    fetchExternalUsage: () => Promise.resolve(st.usage),
    fetchLocalModelEngines: () => Promise.resolve(st.engines),
    createExternalKey: (input: { name: string; monthlyTokenLimit?: number | null; dailyTokenLimit?: number | null }) => {
      st.created.push(input);
      if (st.failCreate) return Promise.reject(st.failCreate);
      const record: ExternalKeyRecord = {
        id: 'new1', name: input.name, prefix: 'ccsk_new1aaa…',
        createdAt: new Date().toISOString(), createdBy: 'tester',
        lastUsedAt: null, revokedAt: null, revokedBy: null,
        allowedModels: null,
        monthlyTokenLimit: input.monthlyTokenLimit ?? null,
        dailyTokenLimit: input.dailyTokenLimit ?? null,
        note: null,
      };
      st.keys = [record, ...st.keys];
      return Promise.resolve({ key: 'ccsk_new1aaa_9Xk2mQv7LpR4tN8sW1yB6cD0eF3gH5j', record });
    },
    updateExternalKeyLimits: (id: string, limits: { monthlyTokenLimit?: number | null; dailyTokenLimit?: number | null }) => {
      st.limitsPatched.push({ id, ...limits });
      if (st.failLimits) return Promise.reject(st.failLimits);
      st.keys = st.keys.map(k => k.id === id
        ? { ...k, monthlyTokenLimit: limits.monthlyTokenLimit ?? null, dailyTokenLimit: limits.dailyTokenLimit ?? null }
        : k);
      return Promise.resolve(st.keys.find(k => k.id === id) ?? null);
    },
    revokeExternalKey: (id: string) => {
      st.revoked.push(id);
      if (st.failRevoke) return Promise.reject(st.failRevoke);
      st.keys = st.keys.map(k => k.id === id
        ? { ...k, revokedAt: new Date().toISOString(), revokedBy: 'tester' }
        : k);
      return Promise.resolve({ id, revoked: true });
    },
  };
});

// Блок «Ключи медиа» (Д3) при монтировании тянет список медиа-шлюза через lib/api:
// застабиваем ручку, чтобы тест не ходил в настоящую сеть; карточка рисуется пустой.
// Частичный мок (importOriginal): прочие экспорты api.ts остаются настоящими
vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      mediaGateway: {
        ...actual.api.mediaGateway,
        installations: () => Promise.resolve([]),
      },
      localMedia: {
        ...actual.api.localMedia,
        check: () => Promise.resolve({ ok: true, mode: 'gateway', gatewayUrl: '' }),
      },
    },
  };
});

// Modal рендерится порталом в document.body; в тесте содержимое становится inline
// (тот же приём, что в UserManagementModal.test.tsx:45 и Modal.test.ts): так события
// модалки проходят через корневой контейнер и React их ловит.
vi.mock('react-dom', async (orig) => ({
  ...(await orig<typeof import('react-dom')>()),
  createPortal: (n: unknown) => n,
}));

// === Окружение DOM: стабы ДО импорта react (паттерн Composer.childFeatures.test.tsx) ===
const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
(win as unknown as Record<string, unknown>).matchMedia = () => ({
  matches: false, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {},
});
// React решает, навешивать ли слушатель «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает ни на одном поле.
(doc as unknown as { oninput?: unknown }).oninput = null;
Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
class FakeResizeObserver { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal('ResizeObserver', FakeResizeObserver);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// === react и проверяемые модули — после стабов (см. шапку файла) ===
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ExternalAccessTab } = await import('./ExternalAccessTab');
const { createExternalAccessPoller, makeExternalAccessFetch } = await import('./useExternalAccess');
const { formatKeyDate, formatLastUsed, formatTokens, quotaPercent, quotaTone } = await import('./format');

// Прогон микротасков до пустой очереди (паттерн LocalModelPanel.test.ts): цепочка
// «api → .then поллера → emit → ререндер» длиннее одного await.
async function drainMicrotasks() {
  for (let i = 0; ; i++) {
    await Promise.resolve();
    let settled = false;
    void Promise.resolve().then(() => { settled = true; });
    await Promise.resolve();
    if (settled) return;
  }
}

async function mountTab(isMobile = false) {
  const host = doc.createElement('div');
  doc.body.appendChild(host as unknown as HTMLElement);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root.render(createElement(ExternalAccessTab, { isMobile })); });
  await act(async () => { await drainMicrotasks(); });
  return {
    host: host as unknown as HTMLElement,
    async unmount() { await act(async () => { root.unmount(); }); },
  };
}

// Печать в поле (паттерн UserManagementModal.test.tsx:186): React держит у экземпляра
// свой value-tracker и прямую запись не замечает — сначала сеттер прототипа, затем input.
async function typeIn(el: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value',
  );
  if (desc?.set) desc.set.call(el, value); else el.value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

const btnByText = (label: string, root?: ParentNode) =>
  Array.from((root ?? doc.body).querySelectorAll('button')).find(b => (b.textContent ?? '').includes(label)) ?? null;
// Кнопка ВНУТРИ открытой модалки: у «Отозвать» два носителя (карточка в списке и
// подтверждение в диалоге), поиск по всему body взял бы кнопку карточки повторно.
const modalBtnByText = (label: string) => {
  const card = doc.body.querySelector('.cc-modal-card');
  return card
    ? Array.from(card.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(label)) ?? null
    : null;
};
const bodyText = () => doc.body.textContent ?? '';
// Поля лимитов в модалках: у обоих placeholder «Без ограничения» (имя — «Telegram-бот»).
// Ищем по placeholder, а не по атрибуту inputmode: React в linkedom ставит его через
// свойство, и getAttribute('inputmode') может не вернуть значение.
const limitInputs = () =>
  Array.from(doc.body.querySelectorAll('input'))
    .filter(i => (i.getAttribute('placeholder') ?? '').includes('Без ограничения')) as HTMLInputElement[];

// === Фикстуры ===
function keyRec(over: Partial<ExternalKeyRecord> = {}): ExternalKeyRecord {
  return {
    id: 'k1', name: 'Telegram-бот', prefix: 'ccsk_7f3a9c2e…',
    createdAt: '2026-12-02T09:14:00Z', createdBy: 'tester',
    lastUsedAt: '2026-12-09T11:32:00Z', revokedAt: null, revokedBy: null,
    allowedModels: ['qwen3.8-27b'], monthlyTokenLimit: 200_000_000, dailyTokenLimit: 5_000_000,
    note: null, ...over,
  };
}
function usageRow(over: Partial<ExternalUsageRow> = {}): ExternalUsageRow {
  return {
    keyId: 'k1', name: 'Telegram-бот', monthTokens: 38_500_000, dailyTokens: 1_240_000,
    monthlyTokenLimit: 200_000_000, dailyTokenLimit: 5_000_000, ...over,
  };
}
function resetState() {
  st.keys = []; st.usage = []; st.engines = []; st.engine = null; st.publicBaseUrl = null;
  st.created = []; st.limitsPatched = []; st.revoked = [];
  st.failKeys = null; st.failCreate = null; st.failRevoke = null; st.failLimits = null;
}

let current: { unmount: () => Promise<void> } | null = null;
afterEach(async () => {
  await current?.unmount();
  current = null;
  resetState();
});

// === 1. Рендер списка и блока «Подключение» ===

describe('вкладка «Доступ»: список ключей и подключение', () => {
  it('карточка ключа: имя, статус, префикс, даты, расход сутки/месяц, действия', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow()];
    st.engines = [{ name: 'main', title: 'qwen3.8-27b', configured: true }];
    const m = await mountTab(); current = m;
    const t = bodyText();
    // Блок «Подключение»: адреса и модель
    expect(t).toContain('Подключение');
    expect(t).toContain('/ext/llm');
    expect(t).toContain('/ext/llm/v1');
    expect(t).toContain('qwen3.8-27b');
    // Карточка ключа
    expect(t).toContain('Ключи площадок');
    expect(t).toContain('Telegram-бот');
    expect(t).toContain('Активен');
    expect(t).toContain('ccsk_7f3a9c2e…');
    expect(t).toContain('создан 2 дек');
    expect(t).toContain('последний запрос');
    // Расход: 1,24 млн / 5 млн и 38,5 млн / 200 млн (формат макета)
    expect(t).toContain('Сутки');
    expect(t).toContain('Месяц');
    expect(t).toContain('1,24 млн');
    expect(t).toContain('5 млн');
    expect(t).toContain('38,5 млн');
    expect(t).toContain('200 млн');
    // Действия только у активного
    expect(btnByText('Изменить лимиты', m.host)).not.toBeNull();
    expect(btnByText('Отозвать', m.host)).not.toBeNull();
  });

  it('отозванный ключ: метка «Отозван», дата отзыва, действий нет', async () => {
    st.keys = [keyRec({ revokedAt: '2026-12-05T10:00:00Z', revokedBy: 'tester' })];
    st.usage = [usageRow()];
    const m = await mountTab(); current = m;
    const t = bodyText();
    expect(t).toContain('Отозван');
    expect(t).toContain('отозван 5 дек');
    expect(btnByText('Отозвать', m.host)).toBeNull();
    expect(btnByText('Изменить лимиты', m.host)).toBeNull();
  });

  it('пустое состояние: «Ключей пока нет» с кнопкой выдачи', async () => {
    const m = await mountTab(); current = m;
    const t = bodyText();
    expect(t).toContain('Ключей пока нет');
    expect(t).toContain('Выдайте ключ площадке');
    expect(btnByText('Выдать ключ', m.host)).not.toBeNull();
  });

  it('ошибка списка: Notice danger с текстом сервера и «Повторить» (403 — текст из ответа)', async () => {
    st.failKeys = Object.assign(new Error('Требуются права администратора'), { status: 403 });
    const m = await mountTab(); current = m;
    const t = bodyText();
    expect(t).toContain('Не удалось загрузить ключи');
    // Текст из ответа сервера — не «failed» и не статус-код
    expect(t).toContain('Требуются права администратора');
    expect(btnByText('Повторить', m.host)).not.toBeNull();
  });

  it('баннер «Движок недоступен» по полю engine; online=true — баннера нет', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow()];
    st.engine = { model: 'qwen3.8-27b', online: false, downSince: '2026-12-09T11:02:00Z' };
    const m = await mountTab(); current = m;
    const t = bodyText();
    expect(t).toContain('Движок недоступен');
    expect(t).toContain('не отвечает');
    expect(t).toContain('503');
    expect(t).toContain('Ключи и лимиты в порядке');
    expect(btnByText('Проверить снова', m.host)).not.toBeNull();
    // Список и действия остаются доступными (баннер — не замена экрана)
    expect(btnByText('Отозвать', m.host)).not.toBeNull();
    await m.unmount(); current = null;

    st.engine = { model: 'qwen3.8-27b', online: true };
    const m2 = await mountTab(); current = m2;
    expect(bodyText()).not.toContain('Движок недоступен');
  });

  it('порог 100 %: «· исчерпана» и danger-тон; 80–99 % — warning', async () => {
    // Лимиты берутся из ЗАПИСИ ключа (rec.*TokenLimit), не из строки расхода
    st.keys = [keyRec({ dailyTokenLimit: 4_000_000, monthlyTokenLimit: 120_000_000 })];
    st.usage = [usageRow({ dailyTokens: 4_000_000, monthTokens: 96_200_000 })];
    const m = await mountTab(); current = m;
    expect(bodyText()).toContain('исчерпана');
    // Danger-токен у исчерпанной строки (цвет — не единственный сигнал: слово осталось)
    const html = m.host.innerHTML;
    expect(html).toContain('var(--c-danger-text)');
    expect(html).toContain('var(--c-warning-text)');
  });

  // Сигнал оценки — estimatedTokens > 0 (разрез §6, ExternalLlmKeysController):
  // «≈» у оценённых значений; 0 или отсутствие поля — метки нет, вранья нет.
  it('estimatedTokens > 0: расход с «≈»; 0 или нет поля — без метки', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow({ estimatedTokens: 22 })];
    const m = await mountTab(); current = m;
    expect(bodyText()).toContain('≈');
    await m.unmount(); current = null;

    st.usage = [usageRow({ estimatedTokens: 0 })];
    const m2 = await mountTab(); current = m2;
    expect(bodyText()).not.toContain('≈');
    await m2.unmount(); current = null;

    // Поле отсутствует (бэкенд без estimatedTokens) — значения точные
    st.usage = [usageRow()];
    const m3 = await mountTab(); current = m3;
    expect(bodyText()).not.toContain('≈');
  });

  it('без лимита: «· без лимита», полосы нет', async () => {
    st.keys = [keyRec({ dailyTokenLimit: null, monthlyTokenLimit: null })];
    st.usage = [usageRow({ dailyTokens: 840, monthTokens: 1_240_000, dailyTokenLimit: null, monthlyTokenLimit: null })];
    const m = await mountTab(); current = m;
    expect(bodyText()).toContain('без лимита');
    // Полоса расхода не рисуется (ProgressBar — role=progressbar)
    expect(m.host.querySelector('[role="progressbar"]')).toBeNull();
  });
});

// === 2. c3: горизонтальное переполнение на 360 (доказательство стилем) ===
// Замер clientWidth/scrollWidth в fake-DOM невозможен (linkedom не делает вёрстку) —
// доказательство стилем, тот же приём, что в ChildLessonHeader.test.tsx:380: у значений
// нет фиксированной ширины больше 360 и нет nowrap/ellipsis у переносимых строк, адрес
// переносится по словам. Все цвета — токены var(--c-*): компонент не зависит от темы,
// светлая и тёмная дают одну и ту же разметку (разница — только в значениях токенов
// theme.css, их здесь нет и они не проверяются).

describe('вкладка «Доступ»: 360 CSS — нет горизонтального переполнения (c3)', () => {
  it('нет фиксированных ширин > 360; адреса переносятся; только токены цвета', async () => {
    win.innerWidth = 360;
    st.keys = [keyRec({ name: 'Очень-длинное-название-площадки-без-пробелов-которое-не-влезет' })];
    st.usage = [usageRow()];
    st.engines = [{ name: 'main', title: 'qwen3.8-27b', configured: true }];
    const m = await mountTab(true); current = m;

    const all = Array.from(m.host.querySelectorAll('*'));
    for (const el of all) {
      const stAttr = (el as HTMLElement).getAttribute('style') ?? '';
      // Фиксированная ширина больше 360 px — гарантированное переполнение
      const fixed = stAttr.match(/(?:^|;)\s*width:\s*(\d+(?:\.\d+)?)px/);
      if (fixed) {
        expect(Number(fixed[1]), `фиксированная ширина ${fixed[1]}px у <${el.tagName}>`).toBeLessThanOrEqual(360);
      }
      // Сырой hex — дефект дизайн-системы (гейт lint:design); в тестах — страховка,
      // что обе темы собираются из одних токенов
      expect(stAttr, `сырой hex у <${el.tagName}>`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }

    // Адрес переносится по словам, а не обрезается: у mono-значения есть overflow-wrap
    const addr = Array.from(m.host.querySelectorAll('span'))
      .find(s => /overflow-?wrap/i.test(s.getAttribute('style') ?? ''));
    expect(addr, 'у адреса нет overflow-wrap — длинный адрес обрезался бы').toBeTruthy();
    const addrStyle = (addr as HTMLElement).getAttribute('style') ?? '';
    expect(addrStyle).not.toMatch(/white-space:\s*nowrap/);
    expect(addrStyle).not.toMatch(/text-overflow:\s*ellipsis/);
  });
});

// === 3. c4: секрет показывается ОДИН раз ===

describe('вкладка «Доступ»: выдача ключа — секрет один раз (c4)', () => {
  it('после POST модалка показывает полный секрет; после закрытия — только префикс', async () => {
    const m = await mountTab(); current = m;
    // Форма выдачи
    await act(async () => { btnByText('Выдать ключ', m.host)!.click(); });
    expect(bodyText()).toContain('Новый ключ доступа');
    expect(bodyText()).toContain('Ключ получит только одна площадка');

    // Пустое имя — «Создать ключ» неактивна
    const createBtn = btnByText('Создать ключ');
    expect(createBtn).not.toBeNull();
    expect((createBtn as HTMLButtonElement).disabled).toBe(true);

    // Название введено — кнопка активна; отправка
    const nameInput = Array.from(doc.body.querySelectorAll('input'))
      .find(i => (i.getAttribute('placeholder') ?? '').includes('Telegram-бот')) as HTMLInputElement;
    expect(nameInput, 'поля «Название площадки» нет').toBeTruthy();
    await typeIn(nameInput, 'Telegram-бот');
    expect((btnByText('Создать ключ') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => { btnByText('Создать ключ')!.click(); });
    await act(async () => { await drainMicrotasks(); });

    // Экран секрета: та же модалка, полный ключ виден
    expect(bodyText()).toContain('Ключ создан');
    expect(bodyText()).toContain('Скопируйте ключ сейчас');
    expect(bodyText()).toContain('Ключ показывается один раз');
    const secret = 'ccsk_new1aaa_9Xk2mQv7LpR4tN8sW1yB6cD0eF3gH5j';
    expect(bodyText()).toContain(secret);
    expect(bodyText()).toContain('Площадка: Telegram-бот');

    // «Готово» закрывает: полного секрета в DOM больше нет
    await act(async () => { btnByText('Готово')!.click(); });
    await act(async () => { await drainMicrotasks(); });
    expect(bodyText()).not.toContain(secret);
    expect(bodyText()).not.toContain('9Xk2mQv7LpR4tN8sW1yB6cD0eF3gH5j');
    // В списке — новый ключ, только префикс (секрет в сторе нет даже теоретически)
    expect(bodyText()).toContain('ccsk_new1aaa…');
    expect(st.created).toHaveLength(1);
    expect(st.created[0].name).toBe('Telegram-бот');
  });

  it('валидация: суточный больше месячного — ошибка под полем, отправка закрыта', async () => {
    const m = await mountTab(); current = m;
    await act(async () => { btnByText('Выдать ключ', m.host)!.click(); });
    const nameInput = Array.from(doc.body.querySelectorAll('input'))
      .find(i => (i.getAttribute('placeholder') ?? '').includes('Telegram-бот')) as HTMLInputElement;
    await typeIn(nameInput, 'Стенд');
    const [monthInput, dayInput] = limitInputs();
    expect(monthInput, 'поля «Лимит за месяц» нет').toBeTruthy();
    expect(dayInput, 'поля «Лимит за сутки» нет').toBeTruthy();
    await typeIn(monthInput, '4000000');
    await typeIn(dayInput, '5000000');
    expect(bodyText()).toContain('Суточный лимит не может быть больше месячного');
    expect((btnByText('Создать ключ') as HTMLButtonElement).disabled).toBe(true);
  });

  it('ошибка сервера при выдаче — Notice danger с причиной, форма остаётся заполненной', async () => {
    st.failCreate = Object.assign(new Error('Название площадки уже используется'), { status: 400 });
    const m = await mountTab(); current = m;
    await act(async () => { btnByText('Выдать ключ', m.host)!.click(); });
    const nameInput = Array.from(doc.body.querySelectorAll('input'))
      .find(i => (i.getAttribute('placeholder') ?? '').includes('Telegram-бот')) as HTMLInputElement;
    await typeIn(nameInput, 'Telegram-бот');
    await act(async () => { btnByText('Создать ключ')!.click(); });
    await act(async () => { await drainMicrotasks(); });
    expect(bodyText()).toContain('Не удалось создать ключ');
    expect(bodyText()).toContain('Название площадки уже используется');
    expect(btnByText('Повторить')).not.toBeNull();
    // Форма не сброшена: имя на месте
    const still = Array.from(doc.body.querySelectorAll('input'))
      .find(i => (i.getAttribute('placeholder') ?? '').includes('Telegram-бот')) as HTMLInputElement;
    expect(still.value).toBe('Telegram-бот');
  });
});

// === 4. c5: отзыв и правка лимитов — мок api вызван, список обновился ===

describe('вкладка «Доступ»: отзыв и лимиты (c5)', () => {
  it('отзыв: ConfirmDialog danger, api вызван, карточка стала отозванной без перезагрузки', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow()];
    const m = await mountTab(); current = m;
    await act(async () => { btnByText('Отозвать', m.host)!.click(); });
    // Диалог подтверждения: имя и префикс в факте
    expect(bodyText()).toContain('Отозвать ключ?');
    expect(bodyText()).toContain('сразу потеряет доступ к модели');
    expect(bodyText()).toContain('ccsk_7f3a9c2e…');
    // Подтверждение — кнопка ДИАЛОГА (у карточки тот же текст, ищем внутри модалки)
    const confirmBtn = modalBtnByText('Отозвать');
    expect(confirmBtn, 'кнопка подтверждения «Отозвать» в диалоге не найдена').not.toBeNull();
    await act(async () => { confirmBtn!.click(); });
    await act(async () => { await drainMicrotasks(); });
    // Мок api вызван именно с id ключа
    expect(st.revoked).toEqual(['k1']);
    // Список обновился без перезагрузки: карточка отозвана, действий нет
    expect(bodyText()).toContain('Отозван');
    expect(btnByText('Отозвать', m.host)).toBeNull();
  });

  it('отзыв: 403 от сервера показывается текстом из ответа, диалог не закрывается', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow()];
    st.failRevoke = Object.assign(new Error('Требуются права администратора'), { status: 403 });
    const m = await mountTab(); current = m;
    await act(async () => { btnByText('Отозвать', m.host)!.click(); });
    await act(async () => { modalBtnByText('Отозвать')!.click(); });
    await act(async () => { await drainMicrotasks(); });
    expect(bodyText()).toContain('Требуются права администратора');
    // Диалог жив (ошибка не закрыла его), ключ не отозван
    expect(bodyText()).toContain('Отозвать ключ?');
    expect(bodyText()).toContain('Активен');
  });

  it('правка лимитов: поля предзаполнены, api вызван, карточка обновилась на месте', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow()];
    const m = await mountTab(); current = m;
    await act(async () => { btnByText('Изменить лимиты', m.host)!.click(); });
    expect(bodyText()).toContain('Лимиты ключа');
    // Предзаполнение текущими лимитами
    const [monthInput, dayInput] = limitInputs();
    expect(monthInput.value).toBe('200000000');
    expect(dayInput.value).toBe('5000000');
    // Меняем месячный лимит
    await typeIn(monthInput, '100000000');
    await act(async () => { btnByText('Сохранить')!.click(); });
    await act(async () => { await drainMicrotasks(); });
    expect(st.limitsPatched).toEqual([{ id: 'k1', monthlyTokenLimit: 100_000_000, dailyTokenLimit: 5_000_000 }]);
    // Карточка обновилась на месте: новый лимит виден
    expect(bodyText()).toContain('100 млн');
  });

  it('лимиты: новый месячный меньше израсходованного — предупреждение, сохранить можно', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow({ monthTokens: 38_500_000 })];
    const m = await mountTab(); current = m;
    await act(async () => { btnByText('Изменить лимиты', m.host)!.click(); });
    const [monthInput] = limitInputs();
    await typeIn(monthInput, '10000000'); // 10 млн < 38,5 млн израсходовано
    expect(bodyText()).toContain('Новый лимит меньше уже израсходованного за месяц');
    // Сохранить при этом можно — это осознанное решение админа
    expect((btnByText('Сохранить') as HTMLButtonElement).disabled).toBe(false);
  });
});

// === 4b. Копирование: галочка ставится по факту успеха (хвост R-Ф6, п.2) ===
// Прецедент — ProviderCard.tsx CopyCommandLink: .then по факту, .catch — без галочки.
// В стабе navigator (см. выше) clipboard нет — это и есть «буфер недоступен».

describe('вкладка «Доступ»: копирование адреса', () => {
  const copyBtn = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('button'))
      .find(b => b.getAttribute('aria-label') === 'Скопировать адрес Anthropic') ?? null;

  it('буфер недоступен: клик не показывает «Скопировано» — title остаётся «Скопировать»', async () => {
    st.keys = [keyRec()];
    const m = await mountTab(); current = m;
    const btn = copyBtn(m.host);
    expect(btn, 'кнопка копирования адреса не найдена').not.toBeNull();
    await act(async () => { btn!.click(); });
    await act(async () => { await drainMicrotasks(); });
    expect(btn!.getAttribute('title')).toBe('Скопировать');
    expect(bodyText()).not.toContain('Скопировано');
  });

  it('буфер доступен и writeText прошёл: title «Скопировано», writeText вызван с адресом', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    (globalThis.navigator as unknown as { clipboard?: unknown }).clipboard = { writeText };
    try {
      st.keys = [keyRec()];
      const m = await mountTab(); current = m;
      const btn = copyBtn(m.host);
      await act(async () => { btn!.click(); });
      await act(async () => { await drainMicrotasks(); });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0][0]).toContain('/ext/llm');
      expect(btn!.getAttribute('title')).toBe('Скопировано');
    } finally {
      delete (globalThis.navigator as unknown as { clipboard?: unknown }).clipboard;
    }
  });
});

// === 5. Чистые функции: поллер, сборка снимка, формат ===

describe('createExternalAccessPoller — 30-с опрос вкладки', () => {
  it('первый запрос при открытии, затем по таймеру; ошибка в снимке, успех её гасит', async () => {
    let calls = 0;
    let failNext = false;
    const fetchFn = () => {
      calls++;
      return failNext
        ? Promise.reject(new Error('сбой сети'))
        : Promise.resolve({ keys: [], usage: {}, modelName: null, engine: null, publicBaseUrl: null });
    };
    const timers: Array<() => void> = [];
    const poller = createExternalAccessPoller(fetchFn, 30_000, fn => { timers.push(fn); return timers.length; }, () => {});
    poller.setActive(true, true);
    await act(async () => { await drainMicrotasks(); });
    expect(calls).toBe(1);
    expect(poller.getSnapshot().data).not.toBeNull();
    expect(poller.getSnapshot().error).toBeNull();
    // Следующий тик — по таймеру (30 с), не раньше
    failNext = true;
    await act(async () => { timers[0](); await drainMicrotasks(); });
    expect(calls).toBe(2);
    expect(poller.getSnapshot().error).toBe('сбой сети');
    // Успех гасит причину
    failNext = false;
    await act(async () => { timers[0](); await drainMicrotasks(); });
    expect(poller.getSnapshot().error).toBeNull();
    // Закрытие — таймер погашен, опрос стоит
    poller.setActive(false, false);
    const before = calls;
    await act(async () => { await drainMicrotasks(); });
    expect(calls).toBe(before);
  });

  it('refetch работает, пока вкладка активна', async () => {
    let calls = 0;
    const poller = createExternalAccessPoller(
      () => { calls++; return Promise.resolve({ keys: [], usage: {}, modelName: null, engine: null, publicBaseUrl: null }); },
      30_000, () => 1, () => {},
    );
    poller.refetch(); // неактивен — запроса нет
    expect(calls).toBe(0);
    poller.setActive(true, true);
    await act(async () => { await drainMicrotasks(); });
    expect(calls).toBe(1);
    poller.refetch();
    await act(async () => { await drainMicrotasks(); });
    expect(calls).toBe(2);
  });
});

describe('makeExternalAccessFetch — сборка снимка из трёх ручек', () => {
  it('расход по keyId, имя модели из main-движка, engine/publicBaseUrl из ответа ключей', async () => {
    st.keys = [keyRec()];
    st.usage = [usageRow({ keyId: 'k1' }), usageRow({ keyId: 'k2', monthTokens: 1 })];
    st.engines = [{ name: 'gemma', title: 'Gemma 4', configured: true }, { name: 'main', title: 'qwen3.8-27b', configured: true }];
    st.engine = { model: 'qwen3.8-27b', online: true };
    st.publicBaseUrl = 'https://public.example.com';
    const snap = await makeExternalAccessFetch()();
    expect(snap.keys).toHaveLength(1);
    expect(snap.usage.k1.monthTokens).toBe(38_500_000);
    expect(snap.usage.k2.keyId).toBe('k2');
    expect(snap.modelName).toBe('qwen3.8-27b');
    expect(snap.engine?.online).toBe(true);
    expect(snap.publicBaseUrl).toBe('https://public.example.com');
  });
});

describe('формат вкладки «Доступ»', () => {
  it('formatTokens: «840», «12,4 тыс.», «1,24 млн», «38,5 млн», «120 млн»', () => {
    expect(formatTokens(840)).toBe('840');
    expect(formatTokens(12_400)).toBe('12,4 тыс.');
    expect(formatTokens(1_240_000)).toBe('1,24 млн');
    expect(formatTokens(38_500_000)).toBe('38,5 млн');
    expect(formatTokens(120_000_000)).toBe('120 млн');
    expect(formatTokens(5_000_000)).toBe('5 млн');
  });

  it('quotaPercent/quotaTone: порог 80/100, без лимита — null', () => {
    expect(quotaPercent(1_240_000, 5_000_000)).toBeCloseTo(24.8);
    expect(quotaPercent(4_000_000, 4_000_000)).toBe(100);
    expect(quotaPercent(4_000_000, 5_000_000)).toBe(80);
    expect(quotaPercent(840, null)).toBeNull();
    expect(quotaTone(79.9)).toBe('accent');
    expect(quotaTone(80)).toBe('warning');
    expect(quotaTone(99.9)).toBe('warning');
    expect(quotaTone(100)).toBe('danger');
  });

  // Д-Ф6: 0 — валидный лимит на бэке (ExternalKeyStore принимает 0), каждый запрос
  // упрётся в квоту. UI не должен врать «без лимита»: 0 → 100 % → «· исчерпана».
  it('quotaPercent: лимит 0 — это 100 % (исчерпана), а не «без лимита»', () => {
    expect(quotaPercent(0, 0)).toBe(100);
    expect(quotaPercent(840, 0)).toBe(100);
    expect(quotaPercent(840, undefined)).toBeNull(); // undefined — по-прежнему без лимита
  });

  it('formatKeyDate/formatLastUsed: короткие даты и «сегодня/вчера/запросов не было»', () => {
    const d = new Date();
    d.setDate(2); d.setMonth(11); // 2 дек
    expect(formatKeyDate(d.toISOString())).toBe('2 дек');
    expect(formatKeyDate(null)).toBe('');
    expect(formatLastUsed(null)).toBe('запросов не было');
    expect(formatLastUsed(new Date().toISOString())).toMatch(/^сегодня, \d{2}:\d{2}$/);
    const yesterday = new Date(Date.now() - 86_400_000);
    expect(formatLastUsed(yesterday.toISOString())).toMatch(/^вчера, \d{2}:\d{2}$/);
  });
});