// Панель «Гигиена диска» (S5) и точка рельса. Окружение node + linkedom
// (паттерн tasksPanelRender.test.ts): реальный HygienePanel монтируется через
// react-dom/client, моки — только сетевые ручки S4 (их эндпоинты админские).
//
// Мутации, на которые тесты краснеют (карточка 6768b135):
//  • «не отдавать reason в разметку» → блок причин (B);
//  • «снять админ-гейт в manifest.tsx» → блок гейта (D);
//  • «задать фиксированную ширину 480» → обход DOM на 360 (E);
//  • «убрать порог точки» (hygieneDot) → три состояния точки (F);
//  • «пропал блок» (любой из четырёх) → обход блоков (A).

import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
// Исходник реестра — через ?raw (типы даёт vite/client): .test.tsx попадает в
// tsconfig приложения, а node:fs там недоступен (тесты с ним исключены из сборки)
import registrySrc from '../../lib/subsystems/registry?raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import { HardDrive } from 'lucide-react';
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
}));
vi.mock('./api', () => ({
  hygieneApi: {
    status: () => m.status(),
    history: (days?: number) => m.history(days),
    scan: () => m.scan(),
    plan: (ids?: string[]) => m.plan(ids),
    clean: (planId: string) => m.clean(planId),
    settings: (body: unknown) => m.settings(body),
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
    matches: mobileMatches && q.includes('600'),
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
const { hygieneDot, hygieneHint, hygieneMenuStatus } = await import('./format');
const { setMeFromServer, clearMe } = await import('../../lib/defaultPersona');
const { PANEL_KEYS, PANEL_META, PANEL_HOME, WORKSPACE_KEYS } = await import('../../pages/workspace/panelCatalog');
const { PanelRail } = await import('../../components/ui/PanelRail');
const { CountBadge } = await import('../../components/ui/CountBadge');

// ===== Фикстуры снимка =====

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
    ...over,
  };
}

const passes = [
  {
    atUtc: '2026-12-06T03:14:00Z', trigger: 'night', mode: 'On',
    scanned: 800, cleaned: 47, removed: 47, skipped: 3, freedBytes: 87 * GB,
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

// Action вклада слота (гейт и точка) — общий хелпер секций D и F
const action = () => manifest.slots?.['workspace-panel-def']?.[0]?.action as unknown as WorkspacePanelDefApi;

// Кнопка диалога в теле портала: портал рендерится ПОСЛЕ контейнера root в
// document.body, поэтому последняя подходящая кнопка — из диалога, а не из панели
function dialogButton(label: string): HTMLElement {
  const btns = [...doc.body.querySelectorAll('button')].filter(b => b.textContent === label);
  const last = btns[btns.length - 1];
  if (!last) throw new Error(`кнопка «${label}» не найдена`);
  return last as HTMLElement;
}

// Кнопка панели по подписи. Последняя подходящая: у «Сухого прогона» две кнопки
// с тем же текстом — сегмент режима (выше в DOM) и кнопка шапки (ниже)
function panelButton(root: HTMLElement, label: string): HTMLElement {
  const btns = [...root.querySelectorAll('button')].filter(b => b.textContent?.includes(label));
  const last = btns[btns.length - 1];
  if (!last) throw new Error(`кнопка «${label}» не найдена`);
  return last as HTMLElement;
}

// Монтирование панели поверх linkedom; возвращает контейнер и размонтирование
async function mountPanel(): Promise<{ root: HTMLElement; unmount: () => void }> {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(HygienePanel)); });
  await act(async () => { await Promise.resolve(); });
  return { root: host, unmount: () => { root.unmount(); host.remove(); } };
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
  setHygieneSnapshot(null);
  clearMe();
  mobileMatches = false;
});

afterEach(() => {
  setHygieneSnapshot(null);
  clearMe();
});

// ===== A. Четыре блока §5 видны на данных снимка (критерий c2) =====

describe('HygienePanel: четыре блока', () => {
  it('шапка: диск, режим, пауза, проходы, кнопки', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-disk"]')).toBeTruthy();
      const text = root.textContent ?? '';
      // Диск: свободное место ниже порога — числа и пояснение
      expect(text).toContain('свободно 78 ГБ');
      expect(text).toContain('порог 100 ГБ');
      // Режим и его состояние
      expect(text).toContain('Включено');
      // Проходы: последний и следующий
      expect(text).toContain('Последний проход');
      expect(text).toContain('ночное окно');
      expect(text).toContain('освобождено 87 ГБ');
      expect(text).toContain('Следующий проход');
      // Кнопки
      expect(text).toContain('Проверить сейчас');
      expect(text).toContain('Сухой прогон');
    } finally { unmount(); }
  });

  it('пауза: баннер и кнопка «Снять паузу»', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: '2026-12-12T00:00:00Z' }));
    const { root, unmount } = await mountPanel();
    try {
      const text = root.textContent ?? '';
      expect(text).toContain('Уборка на паузе до');
      expect(text).toContain('Снять паузу');
    } finally { unmount(); }
  });

  it('категории: таблица, «Почистить» только у авто- и кнопочных', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-categories"]')).toBeTruthy();
      const text = root.textContent ?? '';
      expect(text).toContain('Влитое чистое дерево');
      expect(text).toContain('Кэши Gradle и SDK');
      // Режимы-пилюли
      expect(text).toContain('авто');
      expect(text).toContain('по кнопке');
      expect(text).toContain('наблюдаем');
      expect(text).toContain('не наша');
      // Кнопка «Почистить» — ровно у двух чистимых категорий (Auto + ByButton)
      const cleanBtns = [...root.querySelectorAll('button')].filter(b => b.textContent === 'Почистить');
      expect(cleanBtns.length).toBe(2);
    } finally { unmount(); }
  });

  it('проекты: счётчики, владелец, объём', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-projects"]')).toBeTruthy();
      const text = root.textContent ?? '';
      expect(text).toContain('AI Home');
      expect(text).toContain('владелец: andrey');
      expect(text).toContain('деревьев 2');
      expect(text).toContain('кандидатов 1');
      expect(text).toContain('защищено 1');
    } finally { unmount(); }
  });

  it('история: диаграмма за 30 дней и список проходов', async () => {
    const { root, unmount } = await mountPanel();
    try {
      expect(root.querySelector('[data-testid="hygiene-history"]')).toBeTruthy();
      expect(root.querySelector('[data-testid="hygiene-chart"]')).toBeTruthy();
      const passRows = root.querySelectorAll('[data-testid="hygiene-pass"]');
      expect(passRows.length).toBe(2);
      const text = root.textContent ?? '';
      expect(text).toContain('снято 47');
      expect(text).toContain('прерван');
    } finally { unmount(); }
  });

  it('любой из четырёх блоков на месте — все testid присутствуют', async () => {
    const { root, unmount } = await mountPanel();
    try {
      for (const id of ['hygiene-disk', 'hygiene-categories', 'hygiene-projects', 'hygiene-history']) {
        expect(root.querySelector(`[data-testid="${id}"]`), `блок ${id} пропал`).toBeTruthy();
      }
    } finally { unmount(); }
  });
});

// ===== B. Причины решений и ошибка проекта (критерий c3) =====

describe('HygienePanel: причины решений', () => {
  it('в раскрытии проекта виден reason каждого дерева', async () => {
    const { root, unmount } = await mountPanel();
    try {
      // Раскрыть проект p1
      const row = root.querySelector('[data-testid="hygiene-project-p1"] button');
      expect(row).toBeTruthy();
      await act(async () => { (row as HTMLElement).click(); });
      const text = root.textContent ?? '';
      expect(text).toContain('держит задача b3d57fd5');
      expect(text).toContain('ветка влита, дерево чистое');
      // Ветка и размер — рядом с причиной
      expect(text).toContain('ветка: fix/fallback-local-probe');
      // Причина кандидата и «оставить» различаются
      const reasons = root.querySelectorAll('[data-testid="hygiene-tree-reason"]');
      expect(reasons.length).toBe(2);
    } finally { unmount(); }
  });

  it('ошибка проекта — отдельная плашкой, остальные проекты видны', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const text = root.textContent ?? '';
      expect(text).toContain('Список деревьев проекта получить не удалось');
      expect(text).toContain('git: таймаут');
      // Ошибка не прячет остальные проекты
      expect(text).toContain('AI Home');
      expect(root.querySelector('[data-testid="hygiene-project-p2"]')).toBeTruthy();
    } finally { unmount(); }
  });
});

// ===== Действия: скан, план, чистка, plan_stale (контракты соседей) =====

describe('HygienePanel: действия', () => {
  it('«Проверить сейчас» ставит скан и обновляет снимок', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const btn = panelButton(root, 'Проверить сейчас');
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.scan).toHaveBeenCalledTimes(1);
      // После скана стор обновлён (refresh через GET)
      expect(getHygieneSnapshot()).toBeTruthy();
    } finally { unmount(); }
  });

  it('«Сухой прогон» строит план и показывает его — ничего не удаляет', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const btn = panelButton(root, 'Сухой прогон');
      await act(async () => { btn.click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      expect(m.clean).not.toHaveBeenCalled();
      // Диалог плана — портал в body
      expect(doc.body.textContent).toContain('Сухой прогон: план уборки');
      expect(doc.body.textContent).toContain('Ничего не удалится');
    } finally { unmount(); }
  });

  it('«Почистить» → план → подтверждение → clean по planId', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const btn = [...root.querySelectorAll('button')].find(b => b.textContent === 'Почистить');
      expect(btn).toBeTruthy();
      await act(async () => { (btn as HTMLElement).click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.plan).toHaveBeenCalledTimes(1);
      // Диалог подтверждения — что именно исчезнет
      expect(doc.body.textContent).toContain('Почистить хвосты?');
      expect(doc.body.textContent).toContain('/home/an/Sources/ccs-curator');
      // Подтверждение — кнопка диалога (последняя в DOM), не кнопка категории
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.clean).toHaveBeenCalledWith('plan-1');
      expect(doc.body.textContent).toContain('Итог чистки');
    } finally { unmount(); }
  });

  it('clean с 409 plan_stale — сообщение и предложение составить план заново', async () => {
    m.clean.mockRejectedValue(Object.assign(new Error('конфликт'), { status: 409, body: { error: 'plan_stale', detail: 'план старше 1 ч' } }));
    const { root, unmount } = await mountPanel();
    try {
      const btn = [...root.querySelectorAll('button')].find(b => b.textContent === 'Почистить');
      await act(async () => { (btn as HTMLElement).click(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { dialogButton('Почистить').click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const text = root.textContent ?? '';
      expect(text).toContain('План старше 1 ч');
      expect(text).toContain('Составить план заново');
    } finally { unmount(); }
  });

  it('смена режима и снятие паузы идут через PUT settings', async () => {
    m.status.mockResolvedValue(snap({ pauseUntil: '2026-12-12T00:00:00Z' }));
    const { root, unmount } = await mountPanel();
    try {
      // Сегмент «Выкл»
      const off = [...root.querySelectorAll('button')].find(b => b.textContent === 'Выкл');
      expect(off).toBeTruthy();
      await act(async () => { (off as HTMLElement).click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.settings).toHaveBeenCalledWith({ mode: 'Off' });
      // Снять паузу
      const unpause = [...root.querySelectorAll('button')].find(b => b.textContent === 'Снять паузу');
      expect(unpause).toBeTruthy();
      await act(async () => { (unpause as HTMLElement).click(); await Promise.resolve(); await Promise.resolve(); });
      expect(m.settings).toHaveBeenCalledWith({ pauseUntil: null });
    } finally { unmount(); }
  });
});

// ===== D. Доступ только у админа (критерий c4) =====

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

// ===== E. Мобила 360: контейнеры не шире 360, тач-цель ≥ 40 (критерий c5) =====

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
      // Мобильная раскладка: категории — карточки, кнопка «Почистить» ≥ 40px
      const cleanBtn = [...root.querySelectorAll('button')].find(b => b.textContent === 'Почистить');
      expect(cleanBtn).toBeTruthy();
      const minH = Number((cleanBtn as HTMLElement).style.minHeight.replace('px', ''));
      expect(minH).toBeGreaterThanOrEqual(40);
      // Таблица на мобиле не рисуется (карточки вместо неё)
      expect(root.querySelector('table')).toBeNull();
    } finally { unmount(); mobileMatches = false; }
  });

  it('чипы-фильтры — тач-цели ≥ 40 (large + minHeight, не touch)', async () => {
    mobileMatches = true;
    const { root, unmount } = await mountPanel();
    try {
      // Три чипа-фильтра раскрываемых деревьев
      const chips = [...root.querySelectorAll('button')].filter(
        b => b.textContent === 'кандидаты' || b.textContent === 'защищено' || b.textContent === 'ошибка',
      );
      expect(chips.length).toBe(3);
      for (const chip of chips) {
        const minH = Number((chip as HTMLElement).style.minHeight.replace('px', ''));
        expect(minH, `чип «${chip.textContent}» ниже 40`).toBeGreaterThanOrEqual(40);
      }
    } finally { unmount(); mobileMatches = false; }
  });

  it('data-testid кнопки «Почистить» доходит до DOM', async () => {
    const { root, unmount } = await mountPanel();
    try {
      const btns = root.querySelectorAll('button[data-testid="hygiene-clean-btn"]');
      // Ровно у двух чистимых категорий (Auto + ByButton)
      expect(btns.length).toBe(2);
      for (const b of btns) expect(b.textContent).toBe('Почистить');
    } finally { unmount(); }
  });
});

// ===== F. Точка рельса: три состояния, подсказка, клик (критерий c6) =====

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

  it('клик по пункту открывает то же окно: рендер слота рисует панель', async () => {
    const entry = manifest.slots?.['workspace-panel-def']?.[0];
    expect(entry?.render).toBeTruthy();
    const ctx: WorkspacePanelDefCtx = { projectId: 'p1', sessionId: null, isMobile: false, onClose: () => {} };
    // render в типе слота — (ctx: never): конкретный контекст знает вызывающий
    const render = entry!.render as (c: WorkspacePanelDefCtx) => ReactNode;
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(render(ctx)); });
    // Ленивый чанк + модалка-портал: окно должно появиться в body
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(doc.body.querySelector('[data-testid="hygiene-panel"]')).toBeTruthy();
    expect(doc.body.textContent).toContain('Гигиена диска');
    root.unmount();
    host.remove();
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