// Панель «Гигиена диска» (S10, макет project-hygiene-panel-v2) и точка рельса.
// Окружение node + linkedom (паттерн tasksPanelRender.test.ts): реальный
// HygienePanel монтируется через react-dom/client, моки — только сетевые ручки S4
// (их эндпоинты админские).
//
// Мутации, на которые тесты краснеют:
//  • «вернуть кнопку „Почистить" в строку категории» → блок B (0 кнопок в строках);
//  • «снять админ-гейт в manifest.tsx» → блок G (гейт);
//  • «задать фиксированную ширину 480» → обход DOM на 360 (I);
//  • «убрать порог точки» (hygieneDot) → три состояния точки (H);
//  • «хост всегда отрисовывает Modal» → блок C (десктоп без role="dialog");
//  • «вернуть прежнюю подпись и активную кнопку в DryRun» → блок J (S10-д);
//  • «убрать мобильную ветку у тач-цели» → блок I (вторая проверка, 66a6ec3d);
//  • «вернуть строку «Скан завершён» выше предупреждений и режимных строк» →
//    блок S16 (завершённый скан не прячет порог / режимную строку, R-S16-м-1);
//  • «вернуть в плитку сумму авто+по кнопке» → блок A и S25 (плитка показывает
//    только то, что исполнит план; подписи строк объясняют остальные категории).

import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
// Исходник реестра — через ?raw (типы даёт vite/client): .test.tsx попадает в
// tsconfig приложения, а node:fs там недоступен (тесты с ним исключены из сборки)
import registrySrc from '../../lib/subsystems/registry?raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import { HardDrive } from 'lucide-react';
import { C } from '../../lib/design';
import { MOBILE_QUERY } from '../../lib/breakpoints';
import type { WorkspacePanelDefCtx, WorkspacePanelDefApi } from '../../lib/subsystems/registryCore';
import type { RailItem } from '../../components/ui/PanelRail';
import type { HygieneSnapshot } from './types';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

// Сетевые ручки S4 — только моки; сама панель, хук и стор — настоящие
const m = vi.hoisted(() => ({
  status: vi.fn<() => Promise<unknown>>(),
  history: vi.fn<(days?: number) => Promise<unknown>>(),
  scan: vi.fn<() => Promise<unknown>>(),
  plan: vi.fn<(ids?: string[]) => Promise<unknown>>(),
  clean: vi.fn<(planId: string) => Promise<unknown>>(),
  settings: vi.fn<(body: unknown) => Promise<unknown>>(),
  reset: vi.fn<() => Promise<unknown>>(),
}));
vi.mock('./api', () => ({
  hygieneApi: {
    status: () => m.status(),
    history: (days?: number) => m.history(days),
    scan: () => m.scan(),
    plan: (ids?: string[]) => m.plan(ids),
    clean: (planId: string) => m.clean(planId),
    settings: (body: unknown) => m.settings(body),
    resetSettings: () => m.reset(),
  },
  hygieneConflictCode: (e: unknown): string | null => {
    const err = e as { status?: number; body?: { error?: string } } | null;
    return err?.status === 409 && typeof err.body?.error === 'string' ? err.body.error : null;
  },
}));
// Сторож signalr: setMeFromServer вешает подписку — в тесте она не нужна
vi.mock('../../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));

// DOM для react-dom: linkedom + недостающие браузерные API
const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
let mobileMatches = false;
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: mobileMatches && q.includes(MOBILE_QUERY),
    addEventListener: () => {}, removeEventListener: () => {},
  }),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Динамический импорт ПОСЛЕ стабов: модули читают window/document при загрузке
const { HygienePanel } = await import('./HygienePanel');
const { manifest, HYGIENE_PANEL } = await import('./manifest');
const { setHygieneSnapshot, getHygieneSnapshot } = await import('./useHygieneSnapshot');
const { resetScanProgress, getScanProgress, startScan } = await import('./useHygieneScan');
const { hygieneDot, hygieneHint, hygieneMenuStatus, formatClock, formatElapsed, statusLine } = await import('./format');
const { setMeFromServer, clearMe } = await import('../../lib/defaultPersona');
const { PANEL_KEYS, PANEL_META, PANEL_HOME, WORKSPACE_KEYS } = await import('../../pages/workspace/panelCatalog');
const { PanelRail } = await import('../../components/ui/PanelRail');
const { CountBadge } = await import('../../components/ui/CountBadge');

// ===== Фикстуры снимка =====

// Пауза в сценариях — относительная: абсолютная дата истекает, и statusLine
// честно перестаёт считать паузу активной, а тесты краснеют без правки кода
// (дефект 1eb2fc6e: 6 падений после 2026-12-12T00:00:00Z). Date.now берётся
// в момент сборки снимка — от календарной даты прогона тесты не зависят.
const pauseUntilIn = (hours = 6) => new Date(Date.now() + hours * 3_600_000).toISOString();

function snap(over: Partial<HygieneSnapshot> = {}): HygieneSnapshot {
  return {
    mode: 'On',
    disk: { freeBytes: 78 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: true },
    lastPass: {
      atUtc: '2026-12-06T03:14:00Z', trigger: 'night', mode: 'On',
      scanned: 800, cleaned: 47, removed: 47, skipped: 3, freedBytes: 87 * GB,
      tmpRemoved: 41, tmpFailed: 0, aborted: null,
      errors: null, categories: null, projects: null,
    },
    nextPass: '2026-12-08T03:00:00',
    pauseUntil: null,
    categories: [
      { id: 2, name: 'Влитое чистое дерево', mode: 'Auto', count: 47, bytes: Math.round(2.3 * GB), sizePrecision: 'точно' },
      { id: 9, name: 'Заброшенное невлитое дерево', mode: 'ByButton', count: 31, bytes: 26 * GB, sizePrecision: 'точно' },
      { id: 12, name: 'Кэши Gradle и SDK', mode: 'Observe', count: 6, bytes: 33 * GB, sizePrecision: 'оценка' },
      { id: 14, name: 'Данные продукта', mode: 'NotOurs', count: 1, bytes: 49 * GB, sizePrecision: 'точно' },
    ],
    projects: [
      {
        projectId: 'p1', projectName: 'AI Home', ownerName: 'andrey', error: null,
        trees: [
          { path: '/home/an/Sources/ccs-b11741fb', head: 'fix/fallback-local-probe', decision: 'Skip', reason: 'держит задача b3d57fd5', sizeBytes: 420 * MB, sizePrecision: 'точно', isPrimary: false, nested: false, lastActivityUtc: '2026-12-06T03:14:00Z' },
          { path: '/home/an/Sources/ccs-curator', head: 'feat/curator-console', decision: 'RemoveWorktree', reason: 'ветка влита, дерево чистое', sizeBytes: Math.round(1.2 * GB), sizePrecision: 'точно', isPrimary: false, nested: false, lastActivityUtc: '2026-12-04T03:14:00Z' },
        ],
      },
      { projectId: 'p2', projectName: 'Русская Strava', ownerName: null, error: 'git: таймаут', trees: [] },
    ],
    scan: null,
    // S18: порог возраста /tmp — бэк отдаёт его с S18
    tmpMaxAgeHours: 2,
    ...over,
  };
}

// cleaned ≠ removed намеренно (сценарий ревью R-S14-спк): 48 деревьев
// очищены, из них снесено 47 — строка истории обязана показывать оба числа
const passes = [
  {
    atUtc: '2026-12-06T03:14:00Z', trigger: 'night', mode: 'On',
    scanned: 800, cleaned: 48, removed: 47, skipped: 3, freedBytes: 87 * GB,
    tmpRemoved: 41, tmpFailed: 0, aborted: null,
    errors: null, categories: null, projects: null,
  },
  {
    atUtc: '2026-12-05T03:10:00Z', trigger: 'manual', mode: 'DryRun',
    scanned: 12, cleaned: 0, removed: 0, skipped: 12, freedBytes: 0,
    tmpRemoved: 0, tmpFailed: 0, aborted: 'бюджет исчерпан',
    errors: null, categories: null, projects: null,
  },
];

function setRole(role: string): void {
  setMeFromServer({ userId: 'u1', username: 'test', role } as never);
}

// Action вклада слота (гейт и точка) — общий хелпер секций G и H
const action = () => manifest.slots?.['workspace-panel-def']?.[0]?.action as unknown as WorkspacePanelDefApi;

// Кнопка диалога в теле портала: портал рендерится ПОСЛЕ контейнера root в
// document.body, поэтому последняя подходящая кнопка — из диалога, а не из панели
function dialogButton(label: string): HTMLElement {
  const btns = [...doc.body.querySelectorAll('button')].filter(b => b.textContent === label);
  const last = btns[btns.length - 1];
  if (!last) throw new Error(`кнопка «${label}» не найдена`);
  return last as HTMLElement;
}

// Кнопка по подписи внутри контейнера (включая смонтированные, но скрытые
// display:none тела раскрытий — они в DOM)
function btnByText(root: HTMLElement, label: string): HTMLElement {
  const btn = [...root.querySelectorAll('button')].find(b => b.textContent?.includes(label));
  if (!btn) throw new Error(`кнопка «${label}» не найдена`);
  return btn as HTMLElement;
}

// Монтирование тела панели поверх linkedom; возвращает контейнер и размонтирование
async function mountPanel(): Promise<{ root: HTMLElement; unmount: () => void }> {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(HygienePanel, { isMobile: mobileMatches })); });
  await act(async () => { await Promise.resolve(); });
  return { root: host, unmount: () => { root.unmount(); host.remove(); } };
}

// Рендер СЛОТА манифеста (ленивый хост) — так хост тестируется без прямого
// импорта HygienePanelHost (критерий c5: манифест — единственный потребитель)
async function renderSlot(isMobile: boolean): Promise<{ host: HTMLElement; cleanup: () => void }> {
  const entry = manifest.slots?.['workspace-panel-def']?.[0];
  expect(entry?.render).toBeTruthy();
  // render в типе слота — (ctx: never): конкретный контекст знает вызывающий
  const render = entry!.render as (c: WorkspacePanelDefCtx) => ReactNode;
  const ctx: WorkspacePanelDefCtx = { projectId: 'p1', sessionId: null, isMobile, onClose: () => {} };
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(render(ctx)); });
  // Ленивый чанк: два оборота микрозадач — чанк загружен, панель отрисована
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return { host, cleanup: () => { root.unmount(); host.remove(); } };
}

beforeEach(() => {
  m.status.mockReset().mockResolvedValue(snap());
  m.history.mockReset().mockResolvedValue({ passes });
  m.scan.mockReset().mockResolvedValue({ scannedAt: '2026-12-07T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
  m.plan.mockReset().mockResolvedValue({
    planId: 'plan-1', createdAt: '2026-12-07T12:00:00Z',
    items: [
      { projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/Sources/ccs-curator', head: 'feat/curator-console', action: 'RemoveWorktree', reason: 'ветка влита, дерево чистое' },
    ],
  });
  m.clean.mockReset().mockResolvedValue({ removed: ['/home/an/Sources/ccs-curator'], skipped: [], aborted: null, freedBytes: Math.round(1.2 * GB), planId: 'plan-1' });
  m.settings.mockReset().mockResolvedValue({ mode: 'On', pauseUntil: null });
  m.reset.mockReset().mockResolvedValue({ mode: 'On', pauseUntil: null });
  setHygieneSnapshot(null);
  resetScanProgress();
  clearMe();
  mobileMatches = false;
});

afterEach(() => {
  setHygieneSnapshot(null);
  resetScanProgress();
  clearMe();
});

// ===== A. Первый экран v2: строка состояния, три числа, полоса, действия =====

describe('HygienePanel: первый экран v2', () => {
  it('строка состояния: ниже порога — тон bad и дефицит', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const status = root.querySelector('[data-testid="hygiene-status"]');
      expect(status).toBeTruthy();
      // Дефицит: порог 100 ГБ − свободные 78 ГБ = 22 ГБ
      expect(status!.textContent).toContain('Свободно ниже порога на 22 ГБ');
    } finally { unmount(); }
  });

  it('три числа: Свободно, Освободить (план), Проход', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-nums"]')).toBeTruthy();
      // Свободно — из диска
      expect(root.querySelector('[data-testid="hygiene-free-value"]')!.textContent).toBe('78 ГБ');
      const text = root.textContent ?? '';
      // S25: «Освободить» — то, что исполнит план (категории 1, 2): в фикстуре
      // только id 2 → 2,3 ГБ, 47 объектов; под ним сумма инвентаря 2,3+26=28,3 ГБ
      expect(root.querySelector('[data-testid="hygiene-plan-value"]')!.textContent).toBe('2,3 ГБ');
      expect(text).toContain('47 объектов · всего хвостов 28,3 ГБ');
      // Проход — короткий день последнего прохода и простой
      expect(text).toContain('06.12');
      expect(text).toContain('назад');
    } finally { unmount(); }
  });

  it('плитка «Проход»: ручной проход помечен «вручную», ночной — без пометки (S15)', async () => {
    // Ручной последний проход: в плитке появляется подпись «вручную»
    const manualSnap = snap();
    m.status.mockResolvedValue(snap({ lastPass: { ...manualSnap.lastPass!, trigger: 'manual' } }));
    const first = await mountPanel();
    try {
      const nums = first.root.querySelector('[data-testid="hygiene-nums"]');
      expect(nums).toBeTruthy();
      expect(nums!.textContent).toContain('вручную');
      // Строка истории с trigger="manual" помечена через triggerLabel
      const manualRow = [...first.root.querySelectorAll('[data-testid="hygiene-pass"]')]
        .find(r => r.textContent?.includes('вручную'));
      expect(manualRow).toBeTruthy();
    } finally { first.unmount(); }
    // Ночной проход (фикстура по умолчанию): в плитке пометки нет
    m.status.mockResolvedValue(snap());
    const second = await mountPanel();
    try {
      const nums = second.root.querySelector('[data-testid="hygiene-nums"]');
      expect(nums).toBeTruthy();
      expect(nums!.textContent).not.toContain('вручную');
    } finally { second.unmount(); }
  });

  it('полоса: aria-label «Свободно X из Y ГБ, порог Z ГБ»', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const bar = root.querySelector('[data-testid="hygiene-bar"]');
      expect(bar).toBeTruthy();
      expect(bar!.getAttribute('aria-label')).toBe('Свободно 78 ГБ из 2000 ГБ, порог 100 ГБ');
      expect(root.querySelector('[data-testid="hygiene-bar-fill"]')).toBeTruthy();
      expect(root.querySelector('[data-testid="hygiene-bar-mark"]')).toBeTruthy();
    } finally { unmount(); }
  });

  it('действия: «Сканировать» primary, план ссылкой, «Почистить» в красном блоке', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-scan-btn"]')!.textContent).toContain('Сканировать');
      expect(btnByText(root, 'Показать план уборки')).toBeTruthy();
      const clean = root.querySelector('[data-testid="hygiene-clean-btn"]');
      expect(clean).toBeTruthy();
      expect(clean!.textContent).toBe('Почистить');
      const text = root.textContent ?? '';
      // Опасное действие — отдельным блоком; подпись в режиме On честная:
      // обещания удаления в сухом прогоне больше нет (дефект 0eaac732)
      expect(text).toContain('Опасное действие');
      expect(text).toContain('Ручная чистка удалит только то, что прошло перепроверку');
      expect(text).not.toContain('удаляет и в сухом прогоне');
    } finally { unmount(); }
  });
});

// ===== B. Четыре раскрытия, кнопок «Почистить» в строках нет (критерий c2) =====

describe('HygienePanel: четыре раскрытия', () => {
  it('в DOM ровно 4 раскрытия, все свёрнуты при открытии', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const disclosures = root.querySelectorAll('[data-testid="hygiene-disclosure"]');
      expect(disclosures.length).toBe(4);
      // Заголовки раскрытий по макету
      const text = root.textContent ?? '';
      for (const title of ['Категории хвостов', 'Проекты и причины', 'История', 'Режим уборки']) {
        expect(text).toContain(title);
      }
      // Все свёрнуты: заголовки aria-expanded=false, тела скрыты display:none
      const heads = [...root.querySelectorAll('button[aria-expanded]')]
        .filter(b => b.className === 'cc-disclosure-head');
      expect(heads.length).toBe(4);
      for (const h of heads) expect(h.getAttribute('aria-expanded')).toBe('false');
      const bodies = [...root.querySelectorAll('[role="region"]')];
      expect(bodies.length).toBe(4);
      for (const b of bodies) expect((b as HTMLElement).style.display).toBe('none');
    } finally { unmount(); }
  });

  it('в строках категорий 0 кнопок «Почистить» — они только читают', async () => {
    const { root, unmount } = await mountPanel();
    try {
      // Строки категорий смонтированы (пусть и в скрытом теле) — кнопок в них нет
      const rows = root.querySelectorAll('[data-testid^="hygiene-category-"]');
      expect(rows.length).toBe(4);
      for (const row of rows) {
        const btns = [...row.querySelectorAll('button')].filter(b => b.textContent === 'Почистить');
        expect(btns.length, `кнопка «Почистить» вернулась в строку «${row.textContent}»`).toBe(0);
      }
      // Единственная кнопка «Почистить» на экране — в красном блоке действий
      const cleanBtns = [...root.querySelectorAll('button')].filter(b => b.textContent === 'Почистить');
      expect(cleanBtns.length).toBe(1);
      // Фильтры кандидатов/защищённых/ошибок убраны
      const chips = [...root.querySelectorAll('button')].filter(
        b => b.textContent === 'кандидаты' || b.textContent === 'защищено' || b.textContent === 'ошибка',
      );
      expect(chips.length).toBe(0);
    } finally { unmount(); }
  });

  // S25: подписи «кто убирает» в строках категорий и честная плитка
  it('строки категорий подписаны: ночной проход, измерение, блокировка', async () => {
    m.status.mockResolvedValue(snap({
      categories: [
        { id: 1, name: 'Артефакты простаивающего дерева', mode: 'Auto', count: 1, bytes: GB, sizePrecision: 'точно' },
        { id: 5, name: '/tmp по префиксам', mode: 'Auto', count: 10, bytes: 2 * GB, sizePrecision: 'точно' },
        { id: 9, name: 'Каталоги-сироты', mode: 'ByButton', count: 3, bytes: Math.round(GB / 2), sizePrecision: 'точно' },
        { id: 15, name: 'Артефакты заблокированных деревьев', mode: 'Observe', count: 16, bytes: Math.round(31.8 * GB), sizePrecision: 'точно' },
      ],
    }));
    const { root, unmount } = await mountPanel();
    try {
      const note = (id: number): string | null =>
        root.querySelector(`[data-testid="hygiene-cat-note-${id}"]`)?.textContent ?? null;
      expect(note(5)).toBe('чистится ночным проходом');
      expect(note(9)).toBe('только измерение');
      expect(note(15)).toBe('кнопка не берёт: деревья заняты');
      // Категории, которые берёт план, без подписи — им она не нужна
      expect(note(1)).toBeNull();
      // Плитка не обещает инвентарь: только категории 1, 2 → 1 ГБ;
      // сумма инвентаря 1 + 2 + 0,5 + 31,8 = 35,3 ГБ — пояснение в подписях строк
      expect(root.querySelector('[data-testid="hygiene-plan-value"]')!.textContent).toBe('1 ГБ');
      expect(root.textContent ?? '').toContain('всего хвостов 35,3 ГБ');
    } finally { unmount(); }
  });

  it('раскрытие «Проекты и причины»: владелец, простой, причина решения', async () => {
    const { root, unmount } = await mountPanel();
    try {
      // Открыть проект p1 (строка проекта — внутри раскрытия, но в DOM)
      const row = root.querySelector('[data-testid="hygiene-project-p1"] button');
      expect(row).toBeTruthy();
      await act(async () => { (row as HTMLElement).click(); });
      const text = root.textContent ?? '';
      expect(text).toContain('владелец: andrey');
      // Причина решения: кандидат — зелёный, оставить — жёлтый (разные testid-носы)
      const reasons = root.querySelectorAll('[data-testid="hygiene-tree-reason"]');
      expect(reasons.length).toBe(2);
      expect(text).toContain('Оставить: держит задача b3d57fd5');
      expect(text).toContain('Кандидат: ветка влита, дерево чистое');
      // Простой из lastActivityUtc
      expect(text).toContain('простой');
      // Ошибка проекта — плашкой, остальные проекты видны
      expect(text).toContain('Список деревьев проекта получить не удалось');
      expect(text).toContain('git: таймаут');
      expect(root.querySelector('[data-testid="hygiene-project-p2"]')).toBeTruthy();
    } finally { unmount(); }
  });

  it('раскрытие «История»: спарклайн 30 дней и строки проходов', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-spark"]')).toBeTruthy();
      // Спарклайн — 30 полосок по дням
      const spark = root.querySelector('[data-testid="hygiene-spark"]')!;
      expect(spark.children.length).toBe(30);
      const passRows = root.querySelectorAll('[data-testid="hygiene-pass"]');
      expect(passRows.length).toBe(2);
      const text = root.textContent ?? '';
      // Хвост R-S14-спк: cleaned ≠ removed — строка показывает оба числа,
      // «снято» не молчит про очищенные деревья
      expect(text).toContain('снято 47 · очищено 48 · пропущено 3');
      expect(text).toContain('прерван');
    } finally { unmount(); }
  });
});

// ===== C. Хост слота: мобила — fullscreen-модалка, десктоп — тело без Modal (c3) =====

describe('HygienePanelHost (слот манифеста)', () => {
  it('isMobile=true: полноэкранная модалка с data-testid="hygiene-fullscreen"', async () => {
    const { host, cleanup } = await renderSlot(true);
    try {
      const fs = doc.body.querySelector('[data-testid="hygiene-fullscreen"]');
      expect(fs).toBeTruthy();
      // Тело панели — внутри модалки
      expect(fs!.querySelector('[data-testid="hygiene-panel"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="hygiene-panel"]')).toBeNull();
      // Заголовок «Гигиена диска» — ровно один (шапка модалки), второго в теле нет
      const titles = [...doc.body.querySelectorAll('h2')].filter(h => h.textContent === 'Гигиена диска');
      expect(titles.length).toBe(1);
    } finally { cleanup(); }
  });

  it('isMobile=false: тело панели без Modal — ни role="dialog", ни заголовка', async () => {
    const { host, cleanup } = await renderSlot(false);
    try {
      expect(host.querySelector('[data-testid="hygiene-panel"]')).toBeTruthy();
      // Никакой модалки: ни диалога, ни полноэкранной оболочки
      expect(doc.body.querySelector('[role="dialog"]')).toBeNull();
      expect(doc.body.querySelector('[data-testid="hygiene-fullscreen"]')).toBeNull();
      // Второго заголовка «Гигиена диска» в теле нет — шапку рисует PanelShell зоны
      expect(host.textContent).not.toContain('Гигиена диска');
    } finally { cleanup(); }
  });
});

// ===== D. Числа и полоса на границе порога (критерий c4) =====

describe('HygienePanel: порог и полоса (22 из 100 ГБ)', () => {
  it('«свободно» красное, заливка 22%, отметка порога на 100%, aria — «из 100 ГБ»', async () => {
    m.status.mockResolvedValue(snap({
      disk: { freeBytes: 22 * GB, totalBytes: 100 * GB, minFreeGb: 100, belowThreshold: true },
    }));
    const { root, unmount } = await mountPanel();
    try {
      // Свободное место ниже порога — число красным токеном dangerText
      const free = root.querySelector('[data-testid="hygiene-free-value"]') as HTMLElement;
      expect(free.textContent).toBe('22 ГБ');
      expect(free.style.color).toBe(C.dangerText);
      // Заливка: 22/100 = 22% (допуск ±1 — округление форматтера не нужно, точное)
      const fill = root.querySelector('[data-testid="hygiene-bar-fill"]') as HTMLElement;
      const fillPct = Number(fill.style.width.replace('%', ''));
      expect(Math.abs(fillPct - 22)).toBeLessThanOrEqual(1);
      // Отметка порога: 100/100 = 100%
      const mark = root.querySelector('[data-testid="hygiene-bar-mark"]') as HTMLElement;
      expect(mark.style.left).toBe('100%');
      // Подпись для screen reader
      const bar = root.querySelector('[data-testid="hygiene-bar"]')!;
      expect(bar.getAttribute('aria-label')).toContain('из 100 ГБ');
      expect(bar.getAttribute('aria-label')).toContain('порог 100 ГБ');
    } finally { unmount(); }
  });
});

// ===== E. Состояния: пусто, ошибка, пауза, DryRun, выключено, скан =====

describe('HygienePanel: состояния', () => {
  it('нет снимка: «Пока нет данных» и «Сканировать», без опасного блока', async () => {
    m.status.mockResolvedValue(null);
    const { root, unmount } = await mountPanel();
    try {
      const text = root.textContent ?? '';
      expect(text).toContain('Пока нет данных');
      expect(text).toContain('Сканировать');
      // Опасное действие и числа — не выдумываем
      expect(text).not.toContain('Опасное действие');
      expect(root.querySelector('[data-testid="hygiene-nums"]')).toBeNull();
    } finally { unmount(); }
  });

  it('ошибка чтения: плашка с причиной и «Повторить»', async () => {
    m.status.mockRejectedValue(new Error('диск недоступен'));
    const { root, unmount } = await mountPanel();
    try {
      const text = root.textContent ?? '';
      expect(text).toContain('Не удалось прочитать данные гигиены');
      expect(text).toContain('диск недоступен');
      expect(btnByText(root, 'Повторить')).toBeTruthy();
      // Цифры не выдумываем
      expect(root.querySelector('[data-testid="hygiene-nums"]')).toBeNull();
    } finally { unmount(); }
  });

  it('пауза: строка состояния и ссылка «Снять»', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: pauseUntilIn() }));
    const { root, unmount } = await mountPanel();
    try {
      const status = root.querySelector('[data-testid="hygiene-status"]')!;
      expect(status.textContent).toContain('Пауза до');
      expect(btnByText(status as HTMLElement, 'Снять')).toBeTruthy();
    } finally { unmount(); }
  });

  it('DryRun и Off: свой текст строки состояния', async () => {
    const okDisk = { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false };
    m.status.mockResolvedValue(snap({ mode: 'DryRun', disk: okDisk }));
    let mounted = await mountPanel();
    try {
      expect(mounted.root.querySelector('[data-testid="hygiene-status"]')!.textContent)
        .toContain('Сухой прогон');
    } finally { mounted.unmount(); }
    m.status.mockResolvedValue(snap({ mode: 'Off', disk: okDisk }));
    mounted = await mountPanel();
    try {
      expect(mounted.root.querySelector('[data-testid="hygiene-status"]')!.textContent)
        .toContain('Уборка выключена');
    } finally { mounted.unmount(); }
  });

  it('снимок без ownerName/lastActivityUtc/totalBytes не ломает первый экран', async () => {
    // Контракт S9: до первого нового скана ownerName null; у несуществующего
    // дерева lastActivityUtc null; на нестандартной ФС totalBytes могут не отдать
    const s = snap({ disk: { freeBytes: 78 * GB, totalBytes: 0, minFreeGb: 100, belowThreshold: true } });
    s.projects[0].ownerName = null;
    for (const t of s.projects[0].trees) t.lastActivityUtc = null;
    m.status.mockResolvedValue(s);
    const { root, unmount } = await mountPanel();
    try {
      // Три числа на месте, ошибки нет
      expect(root.querySelector('[data-testid="hygiene-nums"]')).toBeTruthy();
      expect(root.textContent).not.toContain('Не удалось прочитать');
      // Полосы нет: объёма не отдали — шкалу не выдумываем
      expect(root.querySelector('[data-testid="hygiene-bar"]')).toBeNull();
      // Строки владельца нет (ownerName null — не пустое место)
      expect(root.textContent).not.toContain('владелец:');
      // В раскрытом проекте «простой» не рисуется
      const row = root.querySelector('[data-testid="hygiene-project-p1"] button');
      expect(row).toBeTruthy();
      await act(async () => { (row as HTMLElement).click(); });
      expect(root.textContent).not.toContain('простой');
      // Причина решения при этом видна
      expect(root.textContent).toContain('Кандидат: ветка влита, дерево чистое');
    } finally { unmount(); }
  });

  it('идёт скан: строка «Идёт проход…» и кнопка «Сканируем…»', async () => {
    m.status.mockResolvedValue(snap({ scan: { state: 'running', trigger: 'manual' } }));
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-status"]')!.textContent).toContain('Идёт проход');
      expect(root.querySelector('[data-testid="hygiene-scan-btn"]')!.textContent).toContain('Сканируем');
    } finally { unmount(); }
  });
});

// ===== Действия: скан, план, чистка, plan_stale, режим, пауза =====

describe('HygienePanel: действия', () => {
  it('двойной клик по «Сканировать» — один POST /scan', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.scan).toHaveBeenCalledTimes(1);
      // После скана стор обновлён (refresh через GET)
      expect(getHygieneSnapshot()).toBeTruthy();
    } finally { unmount(); }
  });

  it('«Показать план уборки» строит план и показывает его — ничего не удаляет', async () => {
    const { root, unmount } = await mountPanel();
    try {
      await act(async () => { btnByText(root, 'Показать план уборки').click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      expect(m.clean).not.toHaveBeenCalled();
      // Диалог плана — портал в body
      expect(doc.body.textContent).toContain('План уборки');
      expect(doc.body.textContent).toContain('Ничего не удалится');
    } finally { unmount(); }
  });

  it('«Почистить» → план → подтверждение → clean по planId', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      // Диалог подтверждения — что именно исчезнет
      expect(doc.body.textContent).toContain('Почистить хвосты?');
      expect(doc.body.textContent).toContain('/home/an/Sources/ccs-curator');
      // Подтверждение — кнопка диалога (последняя в DOM)
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.clean).toHaveBeenCalledWith('plan-1');
      expect(doc.body.textContent).toContain('Итог чистки');
      // Дефект 05541a60, п.4: итог показывает все три числа — удалено,
      // освобождено, пропущено (фикстура: 1 удалён, 1,2 ГБ, 0 пропущено)
      expect(doc.body.textContent).toContain('Удалено 1');
      expect(doc.body.textContent).toContain('освобождено 1,2 ГБ');
      expect(doc.body.textContent).toContain('пропущено 0');
    } finally { unmount(); }
  });

  // Дефект 05541a60 (фронт-часть): долгому /plan нужен отклик — кнопка в
  // загрузке и подпись, объясняющая ожидание. Мутации, на которые тест
  // краснеет: «снять loading с кнопки» (aria-busy — DOM-признак загрузки,
  // ревью 8686bf6c, п.1), «вернуть текст Почистить при busyPlan»,
  // «убрать подсказку под кнопкой».
  it('клик «Почистить» во время плана: кнопка в загрузке «Составляю план…», подсказка видна, диалога нет', async () => {
    let resolvePlan!: (v: unknown) => void;
    m.plan.mockImplementationOnce(() => new Promise(res => { resolvePlan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      await act(async () => { btn.click(); });
      // Кнопка в состоянии загрузки: неактивна, спиннер, текст «Составляю план…»
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toContain('Составляю план…');
      // Состояние загрузки видно из DOM (ревью 8686bf6c, п.1): disabled и
      // текст заданы отдельными пропами/children — без aria-busy снятие
      // loading этот тест не поймал бы
      expect(btn.getAttribute('aria-busy')).toBe('true');
      // Подсказка под кнопкой — ожидание объяснено. После сведения план
      // строится по снимку инвентаря (fix/hygiene-plan-fast): текст про снимок,
      // не «ищу по парку». Мок плана (plan-1) не несёт scope: охват не
      // называем (ревью 8686bf6c, п.3)
      const hint = root.querySelector('[data-testid="hygiene-plan-busy-hint"]')!;
      expect(hint.textContent).toContain('Готовлю план по снимку инвентаря…');
      expect(hint.textContent).not.toContain('по всем проектам');
      // Диалог подтверждения ещё не открыт
      expect(doc.body.textContent).not.toContain('Почистить хвосты?');
      // Сервер ответил: диалог открылся, кнопка вернулась к «Почистить»
      await act(async () => {
        resolvePlan({
          planId: 'plan-3', createdAt: '2026-12-07T12:00:00Z',
          items: [{ projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/Sources/ccs-curator', head: null, action: 'RemoveWorktree', reason: 'ветка влита' }],
        });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(doc.body.textContent).toContain('Почистить хвосты?');
      expect(btn.textContent).toContain('Почистить');
      // Загрузка снята: спиннер/признак исчезли вместе с ответом сервера
      expect(btn.getAttribute('aria-busy')).toBeNull();
      expect(root.querySelector('[data-testid="hygiene-plan-busy-hint"]')).toBeNull();
    } finally { unmount(); }
  });

  // Ревью 8686bf6c, п.3: подсказка ожидания берёт охват из ответа /plan.
  // До правки текст был захардкожен («по всем проектам») и врал при
  // OnlyProjects. Мутация: «вернуть хардкод подсказки» → краснеет.
  it('подсказка ожидания берёт охват из ответа /plan: whitelist, затем all', async () => {
    let resolveAll!: (v: unknown) => void;
    m.plan
      .mockResolvedValueOnce({
        planId: 'plan-wl', createdAt: '2026-12-07T12:00:00Z',
        scope: { kind: 'whitelist', projects: 2 },
        items: [{ projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/Sources/ccs-curator', head: null, action: 'RemoveWorktree', reason: 'ветка влита' }],
      })
      .mockImplementationOnce(() => new Promise(res => { resolveAll = res; }))
      .mockImplementationOnce(() => new Promise(() => {}));
    const { root, unmount } = await mountPanel();
    try {
      // 1-й план: сервер ответил scope=whitelist; диалог закрываем
      await act(async () => { btnByText(root, 'Показать план уборки').click(); await Promise.resolve(); await Promise.resolve(); });
      expect(doc.body.textContent).toContain('План уборки');
      await act(async () => { dialogButton('Закрыть').click(); await Promise.resolve(); });
      // 2-й план идёт: охват известен из 1-го ответа — белый список, не «все проекты»
      await act(async () => { btnByText(root, 'Показать план уборки').click(); });
      const hint = root.querySelector('[data-testid="hygiene-plan-busy-hint"]')!;
      expect(hint.textContent).toContain('в белом списке проектов');
      expect(hint.textContent).not.toContain('по всем проектам');
      // 2-й план отвечает scope=all → следующая подсказка уже про все проекты
      await act(async () => {
        resolveAll({
          planId: 'plan-all', createdAt: '2026-12-07T12:00:00Z',
          scope: { kind: 'all', projects: 61 },
          items: [{ projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/Sources/ccs-curator', head: null, action: 'RemoveWorktree', reason: 'ветка влита' }],
        });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      await act(async () => { dialogButton('Закрыть').click(); await Promise.resolve(); });
      await act(async () => { btnByText(root, 'Показать план уборки').click(); });
      expect(root.querySelector('[data-testid="hygiene-plan-busy-hint"]')!.textContent)
        .toContain('по всем проектам');
    } finally { unmount(); }
  });

  // Дефект 05541a60, п.3: пустой план — не диалог с пустым списком, а честное
  // сообщение. Мутация: «открывать диалог и при пустых items» → тест краснеет.
  it('пустой план (0 объектов): диалог не открывается, видно «Удалять нечего»', async () => {
    m.plan.mockResolvedValue({ planId: 'plan-empty', createdAt: '2026-12-07T12:00:00Z', items: [] });
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      expect(m.clean).not.toHaveBeenCalled();
      // Ни диалога подтверждения, ни диалога плана
      expect(doc.body.textContent).not.toContain('Почистить хвосты?');
      expect(doc.body.textContent).not.toContain('Ничего не удалится');
      // Честная строка под кнопкой: причину пустого плана сервер не сообщает,
      // текст её не выдумывает (ревью 8686bf6c, п.2)
      const line = root.querySelector('[data-testid="hygiene-empty-plan"]');
      expect(line).toBeTruthy();
      expect(line!.textContent).toContain('Кандидатов нет — удалять нечего');
      expect(line!.textContent).not.toContain('перепроверк');
      // Кнопка не залипла в загрузке
      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toContain('Почистить');
    } finally { unmount(); }
  });

  // Ревью 8686bf6c, п.4: гейт пустого плана — только у чистки. Кнопка
  // «Показать план уборки» с 0 объектов не должна становиться мёртвой.
  // Мутация: «гейт пустого плана на оба doPlan» → краснеет.
  it('«Показать план уборки» при пустом плане: диалог просмотра открывается', async () => {
    m.plan.mockResolvedValue({ planId: 'plan-empty-2', createdAt: '2026-12-07T12:00:00Z', items: [] });
    const { root, unmount } = await mountPanel();
    try {
      await act(async () => { btnByText(root, 'Показать план уборки').click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      expect(m.clean).not.toHaveBeenCalled();
      // Диалог плана открыт, пустой список подписан честно
      expect(doc.body.textContent).toContain('План уборки');
      expect(doc.body.textContent).toContain('Ничего не удалится');
      expect(doc.body.textContent).toContain('Кандидатов нет — чистить нечего');
      // Строка под кнопкой «Почистить» — сигнал чистки, здесь не появляется
      expect(root.querySelector('[data-testid="hygiene-empty-plan"]')).toBeNull();
    } finally { unmount(); }
  });

  // Дефект 05541a60, п.2: во время чистки видно, что диалог подтверждён и
  // операция идёт — confirm-кнопка в загрузке, диалог не закрывается раньше
  // времени. Мутация: «снять loading={busyClean} с ModalActions» → краснеет.
  it('идёт чистка: confirm-кнопка диалога в загрузке, диалог не закрывается', async () => {
    let resolveClean!: (v: unknown) => void;
    m.clean.mockImplementationOnce(() => new Promise(res => { resolveClean = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(doc.body.textContent).toContain('Почистить хвосты?');
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); });
      // Операция идёт: confirm неактивна, диалог ещё открыт
      const confirm = dialogButton('Почистить') as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      expect(doc.body.textContent).toContain('Почистить хвосты?');
      // Ответ пришёл: диалог закрыт, итог на месте
      await act(async () => {
        resolveClean({ removed: ['/home/an/Sources/ccs-curator'], skipped: [], aborted: null, freedBytes: Math.round(1.2 * GB), planId: 'plan-1' });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(doc.body.textContent).not.toContain('Почистить хвосты?');
      expect(doc.body.textContent).toContain('Итог чистки');
    } finally { unmount(); }
  });

  // Дефект «Почистить не даёт отклика»: нажатие без индикации выглядело провалом.
  // Мутации, на которые тесты краснеют: «убрать loading/текст ожидания с кнопки»,
  // «убрать объём из диалога подтверждения», «прятать честную строку «Ничего не удалено»».
  it('«Почистить» во время POST /plan показывает «Составляю план…», затем диалог с объёмом', async () => {
    let resolvePlan!: (v: unknown) => void;
    m.plan.mockImplementationOnce(() => new Promise(res => { resolvePlan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      await act(async () => { btn.click(); await Promise.resolve(); });
      // Видимый отклик сразу: спиннер + текст ожидания, кнопка заблокирована
      expect(btn.textContent).toContain('Составляю план…');
      expect(btn.disabled).toBe(true);
      // Ответ сервера — диалог подтверждения с числом объектов и объёмом
      await act(async () => {
        resolvePlan({
          planId: 'plan-1', createdAt: '2026-12-07T12:00:00Z',
          items: [{ projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/Sources/ccs-curator', head: 'feat/curator-console', action: 'RemoveWorktree', reason: 'ветка влита, дерево чистое' }],
        });
        await Promise.resolve(); await Promise.resolve();
      });
      expect(doc.body.textContent).toContain('Почистить хвосты?');
      const vol = doc.body.querySelector('[data-testid="hygiene-clean-volume"]');
      expect(vol).toBeTruthy();
      // Объём — из снимка (категории 1, 2 фикстуры: 2,3 ГБ); число объектов — из плана
      expect(vol!.textContent).toContain('1 дерево');
      expect(vol!.textContent).toContain('≈ 2,3 ГБ');
      // Кнопка вернулась в исходное состояние
      expect(btn.textContent).toContain('Почистить');
      expect(btn.disabled).toBe(false);
    } finally { unmount(); }
  });

  // Ревью 05541a60 минор 4: план полным обходом (source='collect') — оценка «≈» из
  // панельного снимка этому плану не принадлежит и при пустом снимке врала бы «≈ 0 Б».
  // В диалоге остаётся число объектов из самого плана. Мутация «всегда показывать ≈» →
  // красный; мутация «убрать число» → красный.
  it('«Почистить» с планом source=collect: число объектов без оценки «≈»', async () => {
    m.plan.mockResolvedValueOnce({
      planId: 'plan-2', createdAt: '2026-12-07T12:00:00Z', source: 'collect',
      items: [{ projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/Sources/ccs-curator', head: null, action: 'CleanArtifacts', reason: 'простаивает' }],
    });
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      const vol = doc.body.querySelector('[data-testid="hygiene-clean-volume"]');
      expect(vol).toBeTruthy();
      expect(vol!.textContent).toContain('1 дерево');
      expect(vol!.textContent).not.toContain('≈');
    } finally { unmount(); }
  });

  it('итог «ничего не удалено»: честная строка и причины пропусков', async () => {
    m.clean.mockResolvedValue({
      removed: [], cleaned: [], skipped: [{ path: '/home/an/Sources/ccs-x', reason: 'занят процессом' }],
      aborted: null, freedBytes: 0, planId: 'plan-1',
    });
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const nothing = doc.body.querySelector('[data-testid="hygiene-clean-nothing"]');
      expect(nothing).toBeTruthy();
      expect(nothing!.textContent).toContain('Ничего не удалено');
      expect(doc.body.textContent).toContain('занят процессом');
    } finally { unmount(); }
  });

  it('в подтверждении .cc-attachments — жёлтая плашка про картинки', async () => {
    m.plan.mockResolvedValue({
      planId: 'plan-2', createdAt: '2026-12-07T12:00:00Z',
      items: [
        { projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs', treePath: '/home/an/.cc-attachments/abc', head: null, action: 'CleanArtifacts', reason: 'старые вложения' },
      ],
    });
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(doc.body.textContent).toContain('.cc-attachments');
      expect(doc.body.textContent).toContain('восстановить их будет нельзя');
    } finally { unmount(); }
  });

  it('clean с 409 plan_stale — сообщение и предложение составить план заново', async () => {
    m.clean.mockRejectedValue(Object.assign(new Error('конфликт'), { status: 409, body: { error: 'plan_stale', detail: 'план старше 1 ч' } }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const text = root.textContent ?? '';
      expect(text).toContain('План старше 1 ч');
      expect(btnByText(root, 'Составить план заново')).toBeTruthy();
    } finally { unmount(); }
  });

  // S17-d: 409 only_projects_required — панель показывает detail сервера (инструкцию
  // «добавьте id проектов в OnlyProjects»), а не безликое «Не удалось сменить режим»
  it('PUT mode=on → 409 only_projects_required: панель показывает detail сервера', async () => {
    m.settings.mockRejectedValue(Object.assign(new Error('конфликт'), {
      status: 409,
      body: {
        error: 'only_projects_required',
        detail: 'Mode=On без белого списка не включается: добавьте id проектов в секцию WorktreeCleanup:OnlyProjects конфига',
      },
    }));
    const { root, unmount } = await mountPanel();
    try {
      // Точное совпадение: btnByText (includes) поймал бы заголовок раскрытия
      // с метой «Включено» вместо сегмента «Вкл»
      const onBtn = [...root.querySelectorAll('button')].find(b => b.textContent === 'Вкл') as HTMLElement;
      await act(async () => { onBtn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const text = root.textContent ?? '';
      expect(text).toContain('добавьте id проектов');
      expect(text).not.toContain('Не удалось сменить режим');
    } finally { unmount(); }
  });

  // Дефект f870313f: план без своего таймаута рвался на 30-й секунде, обрыв
  // без явного timeoutMs трактовался офлайном, и человек чинил сеть вместо
  // того, чтобы дать серверу досчитать план.
  it('таймаут плана: панель показывает причину, кнопка не залипает', async () => {
    const { RequestTimeoutError } = await import('../../lib/offline');
    m.plan.mockRejectedValue(new RequestTimeoutError(300_000));
    const { root, unmount } = await mountPanel();
    try {
      await act(async () => { btnByText(root, 'Показать план уборки').click(); await Promise.resolve(); await Promise.resolve(); });
      const text = root.textContent ?? '';
      expect(text).toContain('Сервер не ответил за 300 с');
      // Не «офлайн»: связь цела, сервер просто думал дольше лимита
      expect(text).not.toContain('офлайн');
      // busyPlan снят: кнопка снова активна
      expect((btnByText(root, 'Показать план уборки') as HTMLButtonElement).disabled).toBe(false);
    } finally { unmount(); }
  });

  // Дефект 2c4eaefa: история грузилась один раз при монтировании — строка
  // свежего прохода появлялась лишь после переоткрытия панели.
  it('после чистки история перечитана без переоткрытия панели: строка «вручную» на месте', async () => {
    const manualPass = {
      atUtc: '2026-12-07T12:00:00Z', trigger: 'manual', mode: 'On',
      scanned: 800, cleaned: 47, removed: 47, skipped: 0, freedBytes: 2 * GB,
      tmpRemoved: 0, tmpFailed: 0, aborted: null,
      errors: null, categories: null, projects: null,
    };
    // Первый зов (монтирование) — прежняя история, второй (после clean) — со свежей строкой
    m.history
      .mockResolvedValueOnce({ passes })
      .mockResolvedValueOnce({ passes: [...passes, manualPass] });
    const { root, unmount } = await mountPanel();
    try {
      expect(m.history).toHaveBeenCalledTimes(1);
      expect(root.querySelectorAll('[data-testid="hygiene-pass"]').length).toBe(2);
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.clean).toHaveBeenCalledWith('plan-1');
      // История перечитана: свежая строка видна без переоткрытия панели
      expect(m.history).toHaveBeenCalledTimes(2);
      const rows = root.querySelectorAll('[data-testid="hygiene-pass"]');
      expect(rows.length).toBe(3);
      // Строки идут от новых к старым: первая — свежий ручной проход
      expect((rows[0] as HTMLElement).textContent).toContain('вручную');
      expect((rows[0] as HTMLElement).textContent).toContain('2 ГБ');
    } finally { unmount(); }
  });

  it('смена режима и снятие паузы идут через PUT settings', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: pauseUntilIn() }));
    const { root, unmount } = await mountPanel();
    try {
      // Сегмент «Выкл» — в скрытом теле раскрытия, но в DOM и кликабелен
      const off = btnByText(root, 'Выкл');
      await act(async () => { off.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.settings).toHaveBeenCalledWith({ mode: 'Off' });
      // Снять паузу — ссылка строки состояния
      const unpause = btnByText(root.querySelector('[data-testid="hygiene-status"]') as HTMLElement, 'Снять');
      await act(async () => { unpause.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.settings).toHaveBeenCalledWith({ pauseUntil: null });
    } finally { unmount(); }
  });
});

// ===== Хвост R-S17-д, п.1: охват плана в подтверждении чистки =====
// План отдаёт scope: «все проекты» — подтверждение явное (галка), «белый
// список»/«выбранные» — охват виден, чистка без блокировки. Мутации, на
// которые тесты краснеют: «убрать scope из диалога», «не гейтить confirm
// при охвате все проекты».

describe('HygienePanel: охват плана', () => {
  const planItem = {
    projectId: 'p1', ownerId: 'u1', rootPath: '/home/an/Sources/ccs',
    treePath: '/home/an/Sources/ccs-curator', head: 'feat/curator-console',
    action: 'RemoveWorktree', reason: 'ветка влита, дерево чистое',
  };

  it('scope «все проекты»: охват виден, подтверждение заблокировано до галки', async () => {
    m.plan.mockResolvedValue({
      planId: 'plan-scope', createdAt: '2026-12-07T12:00:00Z',
      scope: { kind: 'all', projects: 61 },
      items: [planItem],
    });
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      // Охват виден до чистки: строка и предупреждение про весь парк
      expect(doc.body.textContent).toContain('Охват: все проекты (61)');
      expect(doc.body.textContent).toContain('весь парк проектов');
      // Подтверждение заблокировано, пока не стоит галка
      const confirm = dialogButton('Почистить') as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      await act(async () => { confirm.click(); await Promise.resolve(); });
      expect(m.clean).not.toHaveBeenCalled();
      // Галка — подтверждение разблокировано, чистка уходит
      const ack = doc.body.querySelector(
        '[role="checkbox"][aria-label="Понимаю: чистка пойдёт по всем проектам"]',
      ) as HTMLElement;
      expect(ack).toBeTruthy();
      await act(async () => { ack.click(); await Promise.resolve(); });
      expect((dialogButton('Почистить') as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.clean).toHaveBeenCalledWith('plan-scope');
    } finally { unmount(); }
  });

  it('scope «белый список»: охват виден, подтверждение не блокируется', async () => {
    m.plan.mockResolvedValue({
      planId: 'plan-wl', createdAt: '2026-12-07T12:00:00Z',
      scope: { kind: 'whitelist', projects: 1 },
      items: [planItem],
    });
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(doc.body.textContent).toContain('Охват: белый список (1)');
      // Предупреждения про весь парк нет, confirm активна сразу
      expect(doc.body.querySelector('[data-testid="hygiene-clean-scope-warning"]')).toBeNull();
      expect((dialogButton('Почистить') as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.clean).toHaveBeenCalledWith('plan-wl');
    } finally { unmount(); }
  });

  it('план без scope (бэк до доработки): подтверждение работает как прежде', async () => {
    // Мок по умолчанию (beforeEach) — план без поля scope
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(doc.body.querySelector('[data-testid="hygiene-clean-scope"]')).toBeNull();
      expect((dialogButton('Почистить') as HTMLButtonElement).disabled).toBe(false);
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.clean).toHaveBeenCalledWith('plan-1');
    } finally { unmount(); }
  });
});

// ===== S13: источник режима, сброс к конфигу, пауза из конфига =====

describe('HygienePanel: источник режима и сброс к конфигу (S13)', () => {
  it('modeSource=config: подпись «из конфига», кнопки сброса нет', async () => {
    m.status.mockResolvedValue(snap({ modeSource: 'config', configMode: 'On' }));
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-mode-source"]')!.textContent).toBe('из конфига');
      expect(root.querySelector('[data-testid="hygiene-reset-btn"]')).toBeNull();
    } finally { unmount(); }
  });

  it('modeSource=panel: подпись с датой и автором; «Как в конфиге» шлёт DELETE и перечитывает снимок', async () => {
    m.status.mockResolvedValue(snap({
      modeSource: 'panel', configMode: 'On',
      settingsUpdatedAt: '2026-12-07T10:00:00Z', settingsUpdatedBy: 'andrey',
    }));
    const { root, unmount } = await mountPanel();
    try {
      const label = root.querySelector('[data-testid="hygiene-mode-source"]')!.textContent ?? '';
      expect(label).toContain('выбран в панели');
      expect(label).toContain('andrey');
      const btn = root.querySelector('[data-testid="hygiene-reset-btn"]') as HTMLButtonElement;
      expect(btn).toBeTruthy();
      const before = m.status.mock.calls.length;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.reset).toHaveBeenCalledTimes(1);
      // После сброса снимок перечитан (ещё один GET /status)
      expect(m.status.mock.calls.length).toBeGreaterThan(before);
    } finally { unmount(); }
  });

  it('двойной клик по «Как в конфиге» — один DELETE', async () => {
    m.status.mockResolvedValue(snap({
      modeSource: 'panel', settingsUpdatedAt: '2026-12-07T10:00:00Z', settingsUpdatedBy: 'andrey',
    }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-reset-btn"]') as HTMLButtonElement;
      await act(async () => { btn.click(); btn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.reset).toHaveBeenCalledTimes(1);
    } finally { unmount(); }
  });

  it('modeSource=disabled: подпись про конфиг, сегменты режима неактивны, PUT не уходит', async () => {
    m.status.mockResolvedValue(snap({ mode: 'Off', modeSource: 'disabled', configMode: 'On' }));
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-mode-source"]')!.textContent)
        .toBe('выключено в конфиге (Enabled=false)');
      for (const seg of ['Выкл', 'Сухой прогон', 'Вкл']) {
        const b = btnByText(root, seg) as HTMLButtonElement;
        expect(b.disabled, `сегмент «${seg}» активен при Enabled=false`).toBe(true);
      }
      await act(async () => { btnByText(root, 'Вкл').click(); await Promise.resolve(); });
      expect(m.settings).not.toHaveBeenCalled();
    } finally { unmount(); }
  });

  it('pauseSource=config: пауза без кнопки «Снять», подсказка «снимается правкой конфига»', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: pauseUntilIn(), pauseSource: 'config' }));
    const { root, unmount } = await mountPanel();
    try {
      const status = root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      expect(status.textContent).toContain('Пауза до');
      const unpause = [...status.querySelectorAll('button')].filter(b => b.textContent === 'Снять');
      expect(unpause.length, 'пауза из конфига не снимается кнопкой').toBe(0);
      expect(status.textContent).toContain('снимается правкой конфига');
    } finally { unmount(); }
  });

  it('pauseSource=panel: «Снять» на месте, «Как в конфиге» видна', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: pauseUntilIn(), pauseSource: 'panel' }));
    const { root, unmount } = await mountPanel();
    try {
      const status = root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      expect(btnByText(status, 'Снять')).toBeTruthy();
      expect(root.querySelector('[data-testid="hygiene-reset-btn"]')).toBeTruthy();
    } finally { unmount(); }
  });

  it('подсказка раскрытия: настройки сохраняются после перезапуска', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.textContent).toContain('сохраняются после перезапуска');
    } finally { unmount(); }
  });
});

// ===== S18: охват /tmp виден в панели =====
// Чистка /tmp глобальная — белый список проектов её не ограничивает. Строка в
// «Режиме уборки» показывает порог, чтобы охват не был сюрпризом (S18).

describe('HygienePanel: охват /tmp (S18)', () => {
  it('tmpMaxAgeHours задан, режим не Off: строка «/tmp чистится глобально… старше N ч»', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const line = root.querySelector('[data-testid="hygiene-tmp-scope"]');
      expect(line).toBeTruthy();
      expect(line!.textContent).toContain('не ограничен белым списком проектов');
      // S18-д (минор): текст не должен читаться как «чистит всё в /tmp»
      expect(line!.textContent).toContain('не всё содержимое');
      expect(line!.textContent).toContain('старше 2 ч');
    } finally { unmount(); }
  });

  it('бэк до S18 (поля нет): строка не рисуется — ничего не угадываем', async () => {
    m.status.mockResolvedValue(snap({ tmpMaxAgeHours: undefined }));
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-tmp-scope"]')).toBeNull();
    } finally { unmount(); }
  });

  it('режим Off: строка про глобальную чистку /tmp не рисуется — чистить нечего', async () => {
    m.status.mockResolvedValue(snap({ mode: 'Off' }));
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-tmp-scope"]')).toBeNull();
    } finally { unmount(); }
  });
});

// ===== S13: гонка ответов снимка закрывается номером запроса =====

describe('fetchSnapshot: номер запроса', () => {
  it('ответ, начатый до более нового запроса, в стор не ложится', async () => {
    const { fetchSnapshot } = await import('./useHygieneSnapshot');
    let resolveOld!: (v: unknown) => void;
    m.status
      .mockImplementationOnce(() => new Promise(res => { resolveOld = res; }))
      .mockResolvedValue(snap({ modeSource: 'config' }));
    const oldPromise = fetchSnapshot();
    const newPromise = fetchSnapshot();
    await newPromise;
    expect(getHygieneSnapshot()?.modeSource).toBe('config');
    resolveOld(snap({ modeSource: 'panel' }));
    await oldPromise;
    // Ответ, начатый раньше, устарел: стор не перезаписан
    expect(getHygieneSnapshot()?.modeSource).toBe('config');
  });
});

// ===== S16: прогресс скана переживает сворачивание рельса =====
// Дефект с прода: скан — минуты; рельс при сворачивании размонтирует панель,
// локальный useState терял индикатор, повторное открытие показывало «просто».
// Стор скана (useHygieneScan.ts) живёт вне дерева панели: промис POST и
// «начат в HH:MM · прошло N с» переживают перемонтирование.

describe('HygienePanel: прогресс скана переживает перемонтирование (S16)', () => {
  it('свернуть во время скана → открыть снова: «Идёт скан, начат в HH:MM · прошло N с»; после ответа: «Скан завершён в HH:MM»', async () => {
    // Диск без порога: после смены приоритета (хвост R-S16-1) предупреждения
    // важнее строки завершения — фикстура с belowThreshold спрятала бы её
    const okDisk = { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false };
    m.status.mockResolvedValue(snap({ disk: okDisk }));
    let resolveScan!: (v: unknown) => void;
    m.scan.mockImplementationOnce(() => new Promise(res => { resolveScan = res; }));
    const first = await mountPanel();
    const btn = first.root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
    await act(async () => { btn.click(); await Promise.resolve(); });
    // Рельс свёрнут: панель размонтирована, POST /scan всё ещё в полёте
    first.unmount();
    // Повторное открытие: стор жив вне панели — прогресс виден сразу
    const second = await mountPanel();
    try {
      const status = second.root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      const startedAt = getScanProgress()?.startedAt;
      expect(startedAt).toBeTruthy();
      // Часы — из стора (Date.now при клике), не выдуманная строка
      expect(status.textContent).toContain(`Идёт скан, начат в ${formatClock(startedAt!)}`);
      expect(status.textContent).toMatch(/прошло \d+ с/);
      // Кнопка показывает «Сканируем…»
      expect(second.root.querySelector('[data-testid="hygiene-scan-btn"]')!.textContent).toContain('Сканируем');
      // Сервер ответил: стор перешёл в done, панель на месте
      await act(async () => {
        resolveScan({ scannedAt: '2026-12-09T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      const finishedAt = getScanProgress()?.finishedAt;
      expect(getScanProgress()?.state).toBe('done');
      expect((second.root.querySelector('[data-testid="hygiene-status"]') as HTMLElement).textContent)
        .toContain(`Скан завершён в ${formatClock(finishedAt!)}`);
      // Свежий снимок в сторе (скан смержен + GET-обновление)
      expect(getHygieneSnapshot()).toBeTruthy();
    } finally { second.unmount(); }
  });

  it('второй вызов startScan во время идущего скана — один POST /scan (страж в сторе)', async () => {
    let resolveScan!: (v: unknown) => void;
    m.scan.mockImplementationOnce(() => new Promise(res => { resolveScan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); });
      // Страж стора сильнее кнопки: повторные вызовы игнорируются
      await act(async () => { startScan(); startScan(); await Promise.resolve(); });
      expect(m.scan).toHaveBeenCalledTimes(1);
      resolveScan({ scannedAt: '2026-12-09T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
      await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    } finally { unmount(); }
  });

  it('скан упал: ошибка из стора видна в баннере, кнопка не залипает', async () => {
    m.scan.mockRejectedValueOnce(new Error('диск занят'));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(root.textContent).toContain('диск занят');
      // Прогресс не «завис»: стор в error, кнопка снова активна
      expect(getScanProgress()?.state).toBe('error');
      expect((root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLButtonElement).disabled).toBe(false);
    } finally { unmount(); }
  });

  it('возврат после перезагрузки страницы (стор пуст): свежий снимок без «зависшего» прогресса', async () => {
    // Стор сброшен (как при перезагрузке): панель показывает обычный снимок,
    // строка «Идёт скан» не появляется из ничего
    const { root, unmount } = await mountPanel();
    try {
      const status = root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      expect(status.textContent).not.toContain('Идёт скан');
      expect(status.textContent).not.toContain('Скан завершён');
      expect(getScanProgress()).toBeNull();
    } finally { unmount(); }
  });

  // Хвост R-S16-1: «Скан завершён» стоял выше паузы и порога диска и жил до
  // следующего скана — предупреждения в строке статуса не было видно
  it('завершённый скан не прячет паузу: строка «Пауза до» видна после ответа скана', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: pauseUntilIn() }));
    let resolveScan!: (v: unknown) => void;
    m.scan.mockImplementationOnce(() => new Promise(res => { resolveScan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); });
      await act(async () => {
        resolveScan({ scannedAt: '2026-12-09T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(getScanProgress()?.state).toBe('done');
      const status = root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      expect(status.textContent).toContain('Пауза до');
      expect(status.textContent).not.toContain('Скан завершён');
    } finally { unmount(); }
  });

  // Хвост R-S16-м-1: «Скан завершён» не прячет порог диска — порог постоянное
  // предупреждение, строка завершения временная (панельный кейс: юнит-тест
  // statusLine проверял приоритет без панели)
  it('завершённый скан не прячет порог диска: строка «Свободно ниже порога» видна после ответа скана', async () => {
    // Фикстура по умолчанию: диск ниже порога (78 из 100 ГБ)
    let resolveScan!: (v: unknown) => void;
    m.scan.mockImplementationOnce(() => new Promise(res => { resolveScan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); });
      await act(async () => {
        resolveScan({ scannedAt: '2026-12-09T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(getScanProgress()?.state).toBe('done');
      const status = root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      expect(status.textContent).toContain('Свободно ниже порога');
      expect(status.textContent).not.toContain('Скан завершён');
    } finally { unmount(); }
  });

  // Хвост R-S16-м-1: режимная строка — постоянное состояние, завершённый скан
  // её не прячет до следующего скана
  it('завершённый скан не прячет режимную строку: «Сухой прогон» виден после ответа скана', async () => {
    const okDisk = { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false };
    m.status.mockResolvedValue(snap({ mode: 'DryRun', disk: okDisk }));
    let resolveScan!: (v: unknown) => void;
    m.scan.mockImplementationOnce(() => new Promise(res => { resolveScan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); });
      await act(async () => {
        resolveScan({ scannedAt: '2026-12-09T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(getScanProgress()?.state).toBe('done');
      const status = root.querySelector('[data-testid="hygiene-status"]') as HTMLElement;
      expect(status.textContent).toContain('Сухой прогон');
      expect(status.textContent).not.toContain('Скан завершён');
    } finally { unmount(); }
  });

  // Хвост R-S16-2: actionError (план/чистка/режим) не сбрасывалась при старте
  // нового скана — устаревший баннер висел поверх идущего скана
  it('новый скан сбрасывает устаревшую ошибку действия: баннер не висит поверх скана', async () => {
    m.plan.mockRejectedValueOnce(new Error('план не удался'));
    let resolveScan!: (v: unknown) => void;
    m.scan.mockImplementationOnce(() => new Promise(res => { resolveScan = res; }));
    const { root, unmount } = await mountPanel();
    try {
      // Ошибка действия: план упал — баннер виден
      await act(async () => { btnByText(root, 'Показать план уборки').click(); await Promise.resolve(); await Promise.resolve(); });
      expect(root.textContent).toContain('план не удался');
      // Старт скана: баннер снят, стор в running
      const btn = root.querySelector('[data-testid="hygiene-scan-btn"]') as HTMLElement;
      await act(async () => { btn.click(); await Promise.resolve(); });
      expect(root.textContent).not.toContain('план не удался');
      expect(getScanProgress()?.state).toBe('running');
      resolveScan({ scannedAt: '2026-12-09T12:00:00Z', state: 'done', trigger: 'manual', categories: [], projects: [] });
      await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    } finally { unmount(); }
  });
});

// ===== Хвост R-S16-3: границы formatElapsed и formatClock =====

describe('format.ts: границы formatElapsed и formatClock', () => {
  it('formatElapsed: 59/60/3599/3600 с — секунды, минуты, часы', () => {
    expect(formatElapsed(0, 59_000)).toBe('59 с');
    expect(formatElapsed(0, 60_000)).toBe('1 мин');
    expect(formatElapsed(0, 3_599_000)).toBe('59 мин');
    expect(formatElapsed(0, 3_600_000)).toBe('1 ч 00 мин');
  });

  it('formatElapsed: ноль и «будущее» — «0 с»', () => {
    expect(formatElapsed(1000, 1000)).toBe('0 с');
    expect(formatElapsed(2000, 1000)).toBe('0 с');
  });

  it('formatClock: HH:MM с ведущим нулём', () => {
    expect(formatClock(new Date(2026, 0, 5, 9, 5).getTime())).toBe('09:05');
    expect(formatClock(new Date(2026, 0, 5, 23, 59).getTime())).toBe('23:59');
  });

  // Хвост R-S16-1 на чистом статусе: приоритет предупреждений над «Скан завершён»
  it('statusLine: пауза и порог диска важнее строки завершённого скана', () => {
    const done = { state: 'done' as const, startedAt: 0, finishedAt: Date.now(), error: null };
    const okDisk = { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false };
    // Без предупреждений — строка завершения на месте
    expect(statusLine(snap({ disk: okDisk }), false, done).text).toContain('Скан завершён');
    // Пауза — видна, «Скан завершён» спрятан
    const paused = statusLine(snap({ pauseUntil: pauseUntilIn() }), false, done);
    expect(paused.text).toContain('Пауза до');
    // Порог диска — виден, «Скан завершён» спрятан
    const below = statusLine(snap(), false, done); // фикстура: belowThreshold
    expect(below.text).toContain('Свободно ниже порога');
    // Режимные строки тоже важнее (хвост R-S16-м-1): «Скан завершён» их не прячет
    const dry = statusLine(snap({ mode: 'DryRun', disk: okDisk }), false, done);
    expect(dry.text).toContain('Сухой прогон');
    const off = statusLine(snap({ mode: 'Off', disk: okDisk }), false, done);
    expect(off.text).toContain('Уборка выключена');
  });
});

// ===== G. Доступ только у админа =====

describe('манифест и каталог: админ-гейт', () => {
  it('isAvailable: true при role=admin, false при другой роли', () => {
    setRole('admin');
    expect(action().isAvailable?.(null)).toBe(true);
    setRole('user');
    expect(action().isAvailable?.(null)).toBe(false);
    setRole('');
    expect(action().isAvailable?.(null)).toBe(false);
  });

  it('ключ панели в каталоге: PANEL_KEYS, PANEL_META, PANEL_HOME, WORKSPACE_KEYS', () => {
    expect((PANEL_KEYS as readonly string[]).includes(HYGIENE_PANEL)).toBe(true);
    expect(PANEL_META[HYGIENE_PANEL]?.title).toBe('Гигиена');
    expect(PANEL_HOME[HYGIENE_PANEL]).toBe('right');
    expect((WORKSPACE_KEYS as readonly string[]).includes(HYGIENE_PANEL)).toBe(true);
  });

  it('регистрация в реестре подсистем', () => {
    expect(registrySrc).toContain("features/projectHygiene/registry");
  });
});

// ===== H. Точка рельса: три состояния, подсказка =====

describe('точка рельса (indicator)', () => {
  it('красная — свободное место ниже порога', () => {
    expect(hygieneDot(snap({ disk: { freeBytes: 78 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: true } }))).toBe('danger');
  });

  it('янтарная — кандидатов ≥ 50 ГБ при достаточном диске', () => {
    const s = snap({ disk: { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false } });
    // Кандидаты фикстуры ~1.6 ГБ — добавим проект с 60 ГБ кандидатов
    s.projects.push({
      projectId: 'p3', projectName: 'Big', ownerName: null, error: null,
      trees: [{ path: '/big', head: null, decision: 'RemoveWorktree', reason: 'влито', sizeBytes: 60 * GB, sizePrecision: 'точно', isPrimary: false, nested: false, lastActivityUtc: null }],
    });
    expect(hygieneDot(s)).toBe('warning');
  });

  it('красная важнее янтарной: ниже порога И ≥ 50 ГБ кандидатов', () => {
    const s = snap({ disk: { freeBytes: 78 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: true } });
    s.projects.push({
      projectId: 'p3', projectName: 'Big', ownerName: null, error: null,
      trees: [{ path: '/big', head: null, decision: 'RemoveWorktree', reason: 'влито', sizeBytes: 60 * GB, sizePrecision: 'точно', isPrimary: false, nested: false, lastActivityUtc: null }],
    });
    expect(hygieneDot(s)).toBe('danger');
  });

  it('иначе точки нет; снимка нет — тоже', () => {
    expect(hygieneDot(snap({ disk: { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false } }))).toBeNull();
    expect(hygieneDot(null)).toBeNull();
  });

  it('подсказка: «Свободно X ГБ · можно освободить ≈Y ГБ»', () => {
    const s = snap({ disk: { freeBytes: 78 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: true } });
    expect(hygieneHint(s)).toMatch(/^Свободно 78 ГБ · можно освободить ≈\d+ ГБ$/);
    expect(hygieneHint(null)).toBeNull();
  });

  it('статус мобильного меню: тон и текст той же точки', () => {
    expect(hygieneMenuStatus(snap())).toEqual({ text: 'мало места', tone: 'danger' });
    expect(hygieneMenuStatus(snap({ disk: { freeBytes: 300 * GB, totalBytes: 2000 * GB, minFreeGb: 100, belowThreshold: false } }))).toBeNull();
  });

  it('геттер манифеста: админ со снимком — точка и подсказка; не-админ — нет', () => {
    const ind = action().indicator;
    expect(ind).toBeTruthy();
    setRole('user');
    setHygieneSnapshot(snap());
    expect(ind!()).toBeNull();
    setRole('admin');
    const r = ind!();
    expect(r).toEqual({ dot: 'danger', hint: expect.stringContaining('Свободно 78 ГБ') });
    setHygieneSnapshot(null);
    expect(ind!()).toBeNull();
  });
});

// ===== I. Мобила 360: контейнеры не шире 360, тач-цель ≥ 40 =====

describe('HygienePanel на 360', () => {
  it('ни один контейнер не шире 360, «Почистить» — тач-цель ≥ 40', async () => {
    mobileMatches = true;
    const { root, unmount } = await mountPanel();
    try {
      // Обход DOM: инлайновые width/minWidth/maxWidth в px — не выше 360
      const offenders: string[] = [];
      for (const el of root.querySelectorAll('*')) {
        const style = (el as HTMLElement).style;
        for (const prop of ['width', 'minWidth', 'maxWidth'] as const) {
          const raw = style[prop];
          const match = /^(\d+(?:\.\d+)?)px$/.exec(raw ?? '');
          if (match && Number(match[1]) > 360) offenders.push(`${el.tagName}[${prop}=${raw}]`);
        }
      }
      expect(offenders, `шиже 360: ${offenders.join(', ')}`).toEqual([]);
      // Мобильная раскладка: кнопка «Почистить» ≥ 40px
      const cleanBtn = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLElement;
      expect(cleanBtn).toBeTruthy();
      const minH = Number(cleanBtn.style.minHeight.replace('px', ''));
      expect(minH).toBeGreaterThanOrEqual(40);
      // Таблиц нигде нет: строки категорий — карточки
      expect(root.querySelector('table')).toBeNull();
    } finally { unmount(); mobileMatches = false; }
  });

  it('каждая кнопка панели на 360 — тач-цель ≥ 40 px по высоте', async () => {
    mobileMatches = true;
    // minHeight не выставлен — тоже нарушение: цель без ограничения высоты
    // на мобиле может быть меньше 40 (дефект 66a6ec3d)
    const under40 = (root: HTMLElement) => [...root.querySelectorAll('button')]
      .map(b => ({
        text: (b as HTMLElement).textContent?.slice(0, 30) ?? '?',
        h: parseFloat((b as HTMLElement).style.minHeight || '0'),
      }))
      .filter(x => x.h < 40);
    const { root, unmount } = await mountPanel();
    try {
      const small = under40(root);
      expect(small, `тач-цели < 40 px: ${JSON.stringify(small)}`).toEqual([]);
    } finally { unmount(); }
    // В DryRun та же раскладка: недоступная «Почистить» и новая ссылка на план — тоже ≥ 40
    m.status.mockResolvedValue(snap({ mode: 'DryRun' }));
    const dry = await mountPanel();
    try {
      const smallDry = under40(dry.root);
      expect(smallDry, `тач-цели < 40 px в DryRun: ${JSON.stringify(smallDry)}`).toEqual([]);
    } finally { dry.unmount(); mobileMatches = false; }
  });
});

// ===== J. Честная подпись DryRun (доработка S10-д, дефект 0eaac732) =====
// Контракт бэка: POST /clean отвечает 409 mode_not_on при Mode != On
// (HygieneController.cs). Подпись и доступность кнопки подчиняются контракту:
// в DryRun и Off кнопка недоступна, в DryRun подпись ведёт к плану.

describe('HygienePanel: ручная чистка только при Mode=On', () => {
  it('DryRun: кнопка «Почистить» недоступна, подпись про план, запросов plan/clean нет', async () => {
    m.status.mockResolvedValue(snap({ mode: 'DryRun' }));
    const { root, unmount } = await mountPanel();
    try {
      const clean = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      expect(clean.disabled).toBe(true);
      // Клик по неактивной кнопке не шлёт ни план, ни чистку
      await act(async () => { clean.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).not.toHaveBeenCalled();
      expect(m.clean).not.toHaveBeenCalled();
      // Честная подпись: удаления в сухом прогоне нет, обещаний больше нет
      const text = root.textContent ?? '';
      expect(text).toContain('В сухом прогоне удаления нет — посмотрите план уборки');
      expect(text).not.toContain('удаляет и в сухом прогоне');
      // Рядом — ссылка на план; она строит план и ничего не удаляет
      const link = btnByText(root, 'Посмотреть план уборки');
      expect(link).toBeTruthy();
      await act(async () => { link.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      expect(m.clean).not.toHaveBeenCalled();
    } finally { unmount(); }
  });

  it('On: кнопка «Почистить» активна, подпись без обещания DryRun, поведение не меняется', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const clean = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      expect(clean.disabled).toBe(false);
      const text = root.textContent ?? '';
      expect(text).toContain('Ручная чистка удалит только то, что прошло перепроверку');
      expect(text).not.toContain('В сухом прогоне удаления нет');
      // Клик строит план и открывает подтверждение — как прежде
      await act(async () => { clean.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      expect(doc.body.textContent).toContain('Почистить хвосты?');
    } finally { unmount(); }
  });

  it('Off: кнопка недоступна — бэк отвечает 409 mode_not_on и в этом режиме', async () => {
    m.status.mockResolvedValue(snap({ mode: 'Off' }));
    const { root, unmount } = await mountPanel();
    try {
      const clean = root.querySelector('[data-testid="hygiene-clean-btn"]') as HTMLButtonElement;
      expect(clean.disabled).toBe(true);
      await act(async () => { clean.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).not.toHaveBeenCalled();
      expect(m.clean).not.toHaveBeenCalled();
      expect(root.textContent).toContain('Уборка выключена — ручная чистка недоступна');
    } finally { unmount(); }
  });
});

// ===== Сторож вида прочих пунктов рельса (критерий доработки PanelRail) =====

describe('тон точки рельса: danger добавлен, прочие не изменились', () => {
  const item = (dot?: RailItem['dot']): RailItem => ({
    key: `k-${dot ?? 'none'}`, title: 'Тест', Icon: HardDrive, active: false,
    dot, onClick: () => {},
  });

  it('PanelRail: danger — C.danger, warning/muted/accent — прежние', () => {
    const html = renderToStaticMarkup(createElement(PanelRail, {
      side: 'right',
      groups: [[item('danger'), item('warning'), item('muted'), item('accent'), item()]],
    }));
    expect(html).toContain('var(--c-danger)');
    expect(html).toContain('var(--c-warning)');
    expect(html).toContain('var(--c-text-muted)');
    expect(html).toContain('var(--c-accent)');
  });

  it('CountBadge: danger — C.danger, warning — прежний C.warning', () => {
    const danger = renderToStaticMarkup(createElement(CountBadge, { value: 3, tone: 'danger' }));
    const warning = renderToStaticMarkup(createElement(CountBadge, { value: 3, tone: 'warning' }));
    expect(danger).toContain('var(--c-danger)');
    expect(warning).toContain('var(--c-warning)');
  });
});