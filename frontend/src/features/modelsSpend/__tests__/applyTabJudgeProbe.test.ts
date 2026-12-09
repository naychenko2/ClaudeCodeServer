// S2 · Ручная проба судьи вики в строке «Судья спорных правок вики» (ApplyTab):
// — кнопка «Проверить» принадлежит только строке wiki-judge (ручка пробы статическая, S1);
// — клик — ровно один POST /admin/local-actions/wiki-judge/probe; назначение не трогает:
//   ни PUT/DELETE маршрута, ни перечитки /usage, ни пресета;
// — успех: эффективный маршрут и фактически ответившая модель рядом (фолбэк виден),
//   цена форматом чипов баланса этой модалки (BalanceChip: $0.001);
// — маршрут пробы приходит wire-форматом DescribeRoute («tier=strong», «local:…», «model=…»,
//   «direct:…», «claude») — подпись переводит его человеческим языком, сырой wire-строки
//   на экране нет; фейки пробы — в той же форме, что отдаёт бэк (не формата настройки);
// — ok:false, HTTP 503 и сетевой отказ — понятный текст в строке, кнопка снова активна,
//   необработанного rejection наружу нет;
// — подпись говорит прямо: «local» — локальная первым шагом, возможен фолбэк, не «только локально»;
// — гонка: двойной клик во время pending — 1 POST; устаревший ответ после смены маршрута
//   не затирает новый результат; после unmount припозднившийся ответ не возвращается.
//   Мутации: снять busy-guard (`if (probeBusy) return;`) — тест двойного клика красный;
//   снять снимок маршрута (`if (routeNow.current !== routeAtProbe.current) return;`) — красный
//   тест смены маршрута. Номер запроса (probeSeq) — страховка того же class'а: при живом
//   busy-guard второй клик невозможен, поэтому отдельным тестом не покрыт (снять его —
//   красный не даёт ни один: тот же ответ держит снимок маршрута).
//   Mounted-guard (`!probeMounted.current`) этим прогоном НЕ проверяется: его контракт —
//   «нет записи state в мёртвый компонент», а наблюдаемого эффекта у него здесь нет
//   (тест «после unmount…» держит только «припозднившийся ответ не воскрес»): мутация
//   «снять !probeMounted.current» не краснит ни одной проверки — проверено прогоном в
//   копии дерева. Это честно, а не доказательство гарда.
//
// request() мокаем роутером по адресу (образец: applyTabNightExecutors.test.ts).
// Секция «Картинки» и loadModels вне задачи — заглушены.

import { act, createElement, StrictMode, useState, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/offline')>();
  return { ...orig, request };
});
vi.mock('../ImageGenSection', () => ({ __esModule: true, ImageGenSection: () => null }));
vi.mock('../MediaGatewaySection', () => ({ __esModule: true, MediaGatewaySection: () => null }));
vi.mock('../../../lib/models', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/models')>();
  return { ...orig, loadModels: vi.fn(async () => []) };
});

import { ApplyTab } from '../ApplyTab';
import type { ProviderData } from '../../../lib/modelProvidersShared';
import type { OllamaActionInfo, OllamaUsageInfo } from '../../../types';

type Node = ReturnType<typeof mount>['container'];

const JUDGE = 'wiki-judge';
const TRIAGE = 'wiki-triage';
// Подпись маршрута строки до выбора (route='local' + модель основной локали из снимка)
const LOCAL_LABEL = 'Локальная · qwen3.8-27b';
// Карточка уровня в панели пикера (TIERS.strong.title) — чем админ меняет маршрут
const TIER_TITLE = 'Сильная';

const action = (key: string, title: string, over: Partial<OllamaActionInfo> = {}): OllamaActionInfo =>
  ({ key, title, group: 'Заметки', routedToOllama: true, ...over });

// Снимок: строка судьи и соседнее место той же группы — по соседству проверяем,
// что проба не трогает чужие строки
const usage = (): OllamaUsageInfo => ({
  enabled: true, model: 'qwen3.8-27b', provider: 'ollama',
  actions: [
    action(JUDGE, 'Судья спорных правок вики', { route: 'local' }),
    action(TRIAGE, 'Отбор чатов', { route: 'local' }),
  ],
});

const SETTINGS = { version: 1, global: {}, presets: [] };
const PREVIEW = { model: null, source: null, tier: null, tierOrigin: null, preset: null, chain: [] };
const TIER_MODELS = { strong: 'opus-x', medium: 'sonnet-x', weak: 'haiku-x' };

type Gate = { p: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function gate(): Gate {
  let resolve!: (v: unknown) => void; let reject!: (e: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

type Call = { kind: string; url: string; method?: string };
let calls: Call[] = [];
let counts: Record<string, number> = {};
let answers: Record<string, (() => unknown)[]> = {};

function kindOf(url: string): string {
  if (url === '/usage') return 'usage';
  // Статическая ручка пробы (S1) проверяется до общего {key} — она тоже под /admin/local-actions/
  if (url === '/admin/local-actions/wiki-judge/probe') return 'probe';
  if (url.startsWith('/admin/local-actions/')) return 'putRoute';
  if (url === '/specialties/settings') return 'settings';
  if (url.startsWith('/models/preview')) return 'preview';
  // Снимок «Поставщика картинок» для секции внутри ApplyTab (К9) — контракт
  // LocalMediaProviderSettingsView; без него секция получает {} из 'other'
  if (url === '/admin/local-media/settings') return 'localMediaSettings';
  return 'other';
}

const probeOk = (route: string, model: string | null, costUsd: number): object =>
  ({ ok: true, route, model, costUsd, error: null });

beforeEach(() => {
  calls = []; counts = {}; answers = {};
  request.mockReset();
  request.mockImplementation((url: string, opts?: { method?: string; body?: string }) => {
    const kind = kindOf(url);
    calls.push({ kind, url, method: opts?.method });
    counts[kind] = (counts[kind] ?? 0) + 1;
    const i = counts[kind] - 1;
    try {
      if (kind === 'settings') return Promise.resolve(SETTINGS);
      if (kind === 'preview') return Promise.resolve(PREVIEW);
      if (kind === 'localMediaSettings') return Promise.resolve({ mode: 'off', gatewayUrl: '', keyMasked: null });
      if (kind === 'probe') return Promise.resolve((answers.probe?.[i] ?? (() => probeOk('local', 'qwen3.8-27b', 0.0012)))());
      if (kind === 'putRoute') return Promise.resolve((answers.putRoute?.[i] ?? (() => ({ key: JUDGE, route: 'tier:strong', source: 'admin', preset: null, engine: null })))());
    } catch (e) { return Promise.reject(e); }
    return Promise.resolve({});
  });
});
const callCount = (kind: string): number => calls.filter((x) => x.kind === kind).length;

function Harness({ isAdmin, initial }: { isAdmin: boolean; initial: OllamaUsageInfo }): ReactElement {
  const [info, setInfo] = useState<OllamaUsageInfo | undefined>(initial);
  const data: ProviderData = {
    info, setInfo, globalSettings: null, setGlobalSettings: () => {}, users: [],
    ownTiers: null, setOwnTiers: () => {}, userTiers: null, setUserTiers: () => {},
    selectedTiers: null, globalTiers: null,
    effectiveTierModel: (t) => TIER_MODELS[t],
  };
  return createElement(ApplyTab, {
    isAdmin, data, models: [], tierModels: TIER_MODELS, savingScope: null, onSaveLayer: async () => {},
  });
}

const roots: Root[] = [];

function render(opts: { isAdmin?: boolean; initial?: OllamaUsageInfo; strict?: boolean } = {}): { c: Node; root: Root } {
  installFakeDom();
  // Положение панели пикера считается от viewport (RoutePicker, useLayoutEffect) —
  // без этих чисел оно NaN; задаём явно, как в applyTabNightExecutors.test.ts
  const w = (globalThis as { window?: Record<string, unknown> }).window!;
  w.innerWidth = 1280; w.innerHeight = 900;
  const el = createElement(Harness, { isAdmin: opts.isAdmin ?? true, initial: opts.initial ?? usage() });
  // strict — как на проде (main.tsx): React прогоняет эффекты mount → cleanup → setup
  const { root, container } = mount(opts.strict ? createElement(StrictMode, null, el) : el);
  roots.push(root);
  return { c: container, root };
}

async function settle(times = 25): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

function texts(c: Node): string[] { return textNodes(c).map((t) => t.trim()).filter(Boolean); }
function joined(c: Node): string { return texts(c).join(' '); }
function has(c: Node, needle: string): boolean { return joined(c).includes(needle); }
function countAttr(c: Node, attr: string, value: string): number {
  let n = 0;
  const walk = (x: Node): void => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) n++;
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  return n;
}

const row = (c: Node, key: string): Node | null => findNodeByAttr(c, 'data-testid', `action-row-${key}`);
const probeBtn = (c: Node): Node | null => findNodeByAttr(row(c, JUDGE)!, 'data-testid', 'judge-probe');
const probeResult = (c: Node): Node | null => findNodeByAttr(row(c, JUDGE)!, 'data-testid', 'judge-probe-result');
const resultText = (c: Node): string => { const r = probeResult(c); return r ? textNodes(r).join('') : ''; };
const isDisabled = (n: Node): boolean => (reactProps(n) as { disabled?: boolean }).disabled === true;
function click(node: Node): void {
  const p = reactProps(node) as { onClick?: (e: unknown) => void };
  act(() => { p.onClick!(undefined); });
}
function clickProbe(c: Node): void { click(probeBtn(c)!); }
// Кнопка по тексту внутри узла: триггер пикера несёт текущую подпись маршрута,
// карточка уровня в панели — её название
function buttonWithText(scope: Node, needle: string): Node | null {
  let hit: Node | null = null;
  const walk = (x: Node): void => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && textNodes(x).join('').includes(needle)) { hit = x; return; }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(scope);
  return hit;
}
// Выбор маршрута строки — как его делает человек: открыть пикер и взять карточку уровня
function pickRoute(c: Node): void {
  click(buttonWithText(row(c, JUDGE)!, LOCAL_LABEL)!);
  click(buttonWithText(c, TIER_TITLE)!);
}

// Та же форма, что даёт request() при HTTP-отказе (offline.ts): message = серверный
// текст из тела, status/body прикреплены
const httpError = (status: number, body: { error?: string }): Error =>
  Object.assign(new Error(body.error ?? `HTTP ${status}`), { status, body });

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('Ручная проба судьи вики в строке места (S2)', () => {
  it('кнопка — только строке судьи, блок на всю ширину, подпись честная', () => {
    const { c } = render();
    // Ровно одна кнопка пробы на весь экран, и она в строке wiki-judge
    expect(countAttr(c, 'data-testid', 'judge-probe')).toBe(1);
    expect(probeBtn(c)).not.toBeNull();
    expect(findNodeByAttr(row(c, TRIAGE)!, 'data-testid', 'judge-probe')).toBeNull();
    // Блок пробы занимает всю ширину строки (ячейка на обе колонки сетки), а не встал
    // рядом с пикером: на 360 px он не шире строки
    const holder = probeBtn(c)!.parentElement!;
    expect((reactProps(holder) as { style?: Record<string, string> }).style!.gridColumn).toBe('1 / -1');
    // Подпись называет смысл маршрута честно (c2): локальная — первый шаг с фолбэком
    expect(has(c, 'локальная первым шагом')).toBe(true);
    expect(has(c, 'возможен фолбэк')).toBe(true);
  });

  it('клик: ровно один POST probe; PUT/DELETE маршрута и перечитки /usage нет', async () => {
    const { c } = render();
    clickProbe(c);
    await settle();
    expect(callCount('probe')).toBe(1);
    expect(calls.find((x) => x.kind === 'probe')?.method).toBe('POST');
    // проба — только probe: ни выбор маршрута, ни сброс, ни перечитка снимка, ни preview-переброс
    expect(callCount('putRoute')).toBe(0);
    expect(callCount('usage')).toBe(0);
    // соседняя строка цела и не тронута пробой
    expect(row(c, TRIAGE)).not.toBeNull();
    expect(has(row(c, TRIAGE)!, 'Отбор чатов')).toBe(true);
    // не-админ строк мест не видит вовсе
    const off = render({ isAdmin: false });
    expect(countAttr(off.c, 'data-testid', 'judge-probe')).toBe(0);
  });

  it('успех: эффективный маршрут и фактическая модель рядом, цена форматом баланса', async () => {
    // Маршрут строки — локальный, ответила облачная: фолбэк обязан быть виден (c2)
    answers = { probe: [() => probeOk('local', 'sonnet-x', 0.00123)] };
    const { c } = render();
    clickProbe(c);
    await settle();
    const res = probeResult(c);
    expect(res).not.toBeNull();
    const t = resultText(c);
    // выбранный эффективный маршрут (тот же перевод, что подпись строки)…
    expect(t).toContain('Локальная · qwen3.8-27b');
    // …и рядом фактически ответившая модель
    expect(t).toContain('sonnet-x');
    // цена — форматом чипов баланса этой модалки (BalanceChip: <1 → 3 знака)
    expect(t).toContain('$0.001');
    // кнопка снова доступна
    expect(isDisabled(probeBtn(c)!)).toBe(false);
  });

  it('успех без имени модели: «unknown» и null подписываются словами, сырого «unknown» нет', async () => {
    // 'unknown' — метка бэка «вердикт вынесен, имени модель не назвала» (WikiJudgeSweep.cs:105):
    // человеку — та же человеческая подпись, что в карточке ночи (judgeModelNames); null —
    // ответа модели нет вовсе, прежняя «модель не названа». Мутация: вернуть
    // `probeRes.model ?? 'модель не названа'` — первая проверка краснеет (сырой «unknown»).
    const cases: [string | null, string][] = [
      ['unknown', 'движок не сообщил имя'],
      [null, 'модель не названа'],
    ];
    for (const [model, label] of cases) {
      calls = []; counts = {};
      answers = { probe: [() => probeOk('local', model, 0.001)] };
      const { c } = render();
      clickProbe(c);
      await settle();
      expect(resultText(c)).toContain(label);
      expect(resultText(c)).not.toContain('unknown');
    }
  });

  it('подпись маршрута пробы: wire-формат DescribeRoute переводится, сырым не показывается', async () => {
    // Бэк отдаёт маршрут пробы как DescribeRoute (CheapTextRunner.cs:103-116), контроллер —
    // как есть: «tier=strong», «local:engine», «model=…», «direct:…», «claude». Каждая форма
    // подписывается по-человечески тем же смыслом, что её формат настройки (c1): при дефолтной
    // настройке судьи видно «Сильная · …», а не «tier=strong». Сырой wire-строки на экране нет.
    const cases: [string, string][] = [
      ['tier=strong', 'Сильная · opus-x'],
      ['local:gemma-4', 'Локальная · gemma-4'],
      ['model=opus-x', 'opus-x'],
      ['direct:opus-x', 'opus-x'],
      ['claude', 'Средняя · sonnet-x'],
    ];
    for (const [wire, label] of cases) {
      // индекс фейка = номер запроса probe: для нового рендера — новый счётчик
      calls = []; counts = {};
      answers = { probe: [() => probeOk(wire, 'answered-model', 0.001)] };
      const { c } = render();
      clickProbe(c);
      await settle();
      expect(resultText(c)).toContain(label);
      expect(resultText(c)).not.toContain(wire);
    }
  });

  it('ok:false: причина текстом в строке, кнопка снова активна', async () => {
    answers = { probe: [() => ({ ok: false, route: 'local', model: null, costUsd: null, error: 'модель не ответила за 30 с' })] };
    const { c } = render();
    clickProbe(c);
    await settle();
    expect(resultText(c)).toContain('модель не ответила за 30 с');
    expect(isDisabled(probeBtn(c)!)).toBe(false);
  });

  it('HTTP 503 и сетевой отказ: текст причины в строке, необработанного rejection нет', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 503 — выключенная подсистема Notes (контракт S1): текст бэка доходит до админа
      answers = { probe: [() => { throw httpError(503, { error: 'Подсистема «Заметки» выключена — проба судьи вики недоступна' }); }, () => { throw new Error('Связь потеряна'); }] };
      const { c } = render();
      clickProbe(c);
      await settle();
      expect(resultText(c)).toContain('Подсистема «Заметки» выключена');
      expect(isDisabled(probeBtn(c)!)).toBe(false);
      // повторный клик после отказа — новый запрос, его отказ показывается вместо старого
      clickProbe(c);
      await settle();
      expect(callCount('probe')).toBe(2);
      expect(resultText(c)).toContain('Связь потеряна');
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('двойной клик во время pending: один POST; без гарда был бы второй вызов', async () => {
    const g1 = gate();
    answers = { probe: [() => g1.p] };
    const { c } = render();
    clickProbe(c);
    // первый запрос в полёте: результата нет, кнопка занята
    expect(probeResult(c)).toBeNull();
    expect(isDisabled(probeBtn(c)!)).toBe(true);
    // повторный клик, пока запрос этой строки в полёте: второго вызова нет
    // (мутация «снять busy-guard» — здесь красное: был бы второй POST)
    clickProbe(c);
    clickProbe(c);
    expect(callCount('probe')).toBe(1);
    // ответ единственного запроса доходит как обычно
    g1.resolve(probeOk('local', 'single-model', 0.001));
    await settle();
    expect(resultText(c)).toContain('single-model');
    expect(isDisabled(probeBtn(c)!)).toBe(false);
  });

  it('смена маршрута во время пробы: устаревший ответ не показывается; новый — по новому маршруту', async () => {
    const probeG = gate(); const putG = gate();
    answers = {
      // wire-форма ответа (DescribeRoute), не формат настройки: бэк её отдаёт как есть
      probe: [() => probeG.p, () => probeOk('tier=strong', 'opus-x', 0.004)],
      putRoute: [() => putG.p],
    };
    const { c } = render();
    clickProbe(c);
    // пока проба в полёте, адмен меняет маршрут строки на «Сильная»
    pickRoute(c);
    expect(callCount('putRoute')).toBe(1);
    putG.resolve({ key: JUDGE, route: 'tier:strong', source: 'admin', preset: null, engine: null });
    await settle();
    // старая проба (шла по «local») отказывает позже — её результат уже не про эту настройку,
    // он не показывается (мутация «снять снимок маршрута» — здесь красное: «qwen-stale» встал бы под строкой)
    probeG.resolve(probeOk('local', 'qwen-stale', 0.001));
    await settle();
    expect(probeResult(c)).toBeNull();
    // новая проба по новому маршруту — результат есть и он свежий
    clickProbe(c);
    await settle();
    expect(resultText(c)).toContain('Сильная · opus-x');
    expect(resultText(c)).toContain('opus-x');
    expect(resultText(c)).not.toContain('qwen-stale');
  });

  it('unmount строки: припозднившийся ответ не возвращается (guard здесь не проверяется)', async () => {
    const g = gate();
    answers = { probe: [() => g.p] };
    const { c, root } = render();
    expect(probeBtn(c)).not.toBeNull();
    clickProbe(c);
    act(() => { void root.unmount(); });
    // Ответ приходит, когда строки уже нет на экране. Это проверка «ничего не воскресло»,
    // а НЕ доказательство mounted-guard: без гарда setState ушёл бы в уже снятый root, и
    // следующий рендер начался бы с чистого состояния так же. Мутация «снять
    // !probeMounted.current» не краснит ни одной проверки (проверено в копии дерева,
    // см. преамбулу) — поэтому на этот тест как на доказательство гарда не ссылаемся.
    g.resolve(probeOk('local', 'late-model', 0.001));
    await settle();
    // свежий рендер — чистое состояние: припозднившийся ответ не воскрес
    const again = render();
    expect(probeResult(again.c)).toBeNull();
    expect(has(again.c, 'late-model')).toBe(false);
  });

  it('StrictMode: после remount проба применяет исход — результат в строке, busy снят', async () => {
    // Класс дефекта Х3/П2 (задача-аудит): mounted-реф с пустым setup после StrictMode-remount
    // навсегда false — все setState-гейты пробы мертвы. Мутация «вернуть пустой setup» —
    // здесь красное: результат не показан и busy навсегда занят.
    const { c } = render({ strict: true });
    clickProbe(c);
    await settle();
    expect(probeResult(c), 'результат пробы после remount не показан').not.toBeNull();
    expect(isDisabled(probeBtn(c)!), 'busy пробы после remount не снят').toBe(false);
  });
});
