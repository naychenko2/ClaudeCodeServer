// M2-W1X · шов плагинов на мобиле (адаптер plugin:* и полноэкранный экран):
//  • pluginGate — адаптер разрешённых строк plugin:* (0/1/3 строки → 0/1/3 цели
//    в исходном порядке, без маркера pluginPanels; второй ключ — вторая панель);
//  • MobilePluginScreen — гейты (0 запусков/фреймов/запросов тела по каждому
//    запрещённому пути), DOM (один фрейм sandbox="allow-scripts" без
//    allow-same-origin, одна шапка, «Назад» 40×40), pluginRace (двойной тап —
//    одно открытие, поздний A не появляется в B, отказ — причина и возврат).
// Окружение — node + fakeDom (паттерн PluginFrame.test.ts); api.plugins.panelHtml,
// флаг plugins-mvp и ProjectFeature.Plugins — управляемые моки.
// Мутации (в копии scripts/mutation-copy.sh):
//  • plugin.tsx: в rowTarget убрать проверку совпадения
//    pluginPanelKey(plugin.id, panel.id) !== key → краснеют пробы «чужой ключ»;
//  • MobilePluginScreen.tsx: в useMemo цели убрать гейт/поиск цели —
//    краснеет pluginRace «отзыв — 0 фреймов и 0 принятых запоздалых сообщений»
//    и негативные DOM-пробы гейтов.
import { describe, it, expect, vi, beforeEach, afterAll, type Mock } from 'vitest';
import { act, createElement } from 'react';
import { installFakeDom, mount, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../../../components/chat/__tests__/fakeDom';

// Хранилища браузера: ре-экспортируемым модулям (defaultPersona и др.) нужны
// при импорте; в node-окружении их подкладывает fakeDom только после install.
const h = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as { self?: unknown }).self = globalThis;
  const ls = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  const sstore = new Map<string, string>();
  const ss = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  (globalThis as { localStorage?: unknown }).localStorage = ls;
  (globalThis as { sessionStorage?: unknown }).sessionStorage = ss;
  return {
    flag: { on: true },
    feature: { ok: true },
    html: {
      mode: 'ok' as 'ok' | 'pending' | 'fail',
      calls: [] as { id: string; version: string; entry: string }[],
      pending: [] as { id: string; resolve: (v: string) => void; reject: (e: unknown) => void }[],
    },
  };
});

// api.plugins.panelHtml — управляемый мок: режимы ok/pending/fail; вызовы
// копятся в h.html.calls, зависшие обещания — в h.html.pending (по id плагина).
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      plugins: {
        ...orig.api.plugins,
        panelHtml: vi.fn((id: string, version: string, entry: string) => {
          h.html.calls.push({ id, version, entry });
          if (h.html.mode === 'fail') {
            return Promise.reject(Object.assign(new Error('сервер недоступен'), { status: 503 }));
          }
          if (h.html.mode === 'pending') {
            return new Promise<string>((resolve, reject) => { h.html.pending.push({ id, resolve, reject }); });
          }
          return Promise.resolve(htmlOf(id));
        }),
      },
    },
  };
});
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => false };
});

// Тема хоста: фиксированная, без перемонтирования; прочие экспорты — оригинал.
vi.mock('../../../lib/themeMode', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/themeMode')>();
  return { ...orig, getEffectiveTheme: () => 'light', subscribeThemeMode: () => () => {} };
});

// onMessage — заглушка; прочие экспорты — оригинал.
vi.mock('../../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/signalr')>();
  return { ...orig, onMessage: () => () => {} };
});

// Флаг plugins-mvp и ProjectFeature.Plugins — управляемые моки (h.flag/h.feature).
vi.mock('../../../lib/featureFlags', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/featureFlags')>();
  return { ...orig, useFeature: () => h.flag.on };
});

vi.mock('../../../lib/projectCapabilities', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/projectCapabilities')>();
  return { ...orig, useProjectFeature: () => h.feature.ok };
});

// Тестируемые модули — после моков (mocked api должен встать до первого рендера).
const { api } = await import('../../../lib/api');
const { pluginGate, pluginGateTarget } = await import('./plugin');
const { MobilePluginScreen } = await import('../../../features/plugins/MobilePluginScreen');
const { PluginPanelsSwitcher } = await import('../../../features/plugins/PluginPanelsSwitcher');

// ── Фикстуры ──
import type { Project } from '../../../types';
import type { PluginInfo, PluginPanelView } from '../../../lib/api';

const PROJECT: Project = {
  id: 'proj-1', name: 'Тест', rootPath: '/test',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

// Плагин с одной панелью main; enabled — управляемо (отзыв).
const mk = (id: string, opts: { version?: string; panels?: PluginPanelView[]; enabled?: boolean } = {}): PluginInfo => ({
  id,
  version: opts.version ?? '1.0.0',
  sha256: 'x',
  requested: [],
  granted: [],
  enabled: opts.enabled ?? true,
  source: `upload:${id}`,
  secrets: [],
  contributes: { panels: opts.panels ?? [{ id: 'main', title: 'Главная', entry: 'panel/main.html' }] },
});

const A = mk('a/one', { panels: [{ id: 'main', title: 'Альфа', entry: 'panel/main.html' }] });
const B = mk('b/two', { panels: [{ id: 'main', title: 'Бета', entry: 'panel/main.html' }] });
// C — с двумя панелями: для пробы «переключатель не изменён» (вкладка «Плагины»)
const C = mk('c/three', { panels: [
  { id: 'main', title: 'Главная', entry: 'panel/main.html' },
  { id: 'extra', title: 'Ещё', entry: 'panel/extra.html' },
] });

// Разрешённые строки K1: по строке на каждую панель трёх плагинов.
const ROWS_3 = [
  { key: 'plugin:a/one:main', title: 'One' },
  { key: 'plugin:b/two:main', title: 'Two' },
  { key: 'plugin:c/three:main', title: 'Three' },
];

// ── Хелперы ──
type FNode = Parameters<typeof textNodes>[0];

// Все узлы, подходящие под предикат (обход childNodes).
function allOf(n: FNode, pred: (x: FNode) => boolean, out: FNode[] = []): FNode[] {
  if (pred(n)) out.push(n);
  for (const c of n.childNodes) allOf(c, pred, out);
  return out;
}

function iframes(n: FNode): FNode[] {
  return allOf(n, x => x.nodeType === 1 && x.nodeName === 'IFRAME');
}

function textOf(n: FNode): string {
  return textNodes(n).join(' ');
}

// HTML панели по id плагина: различимые маркеры для гонок (поздний A в B).
function htmlOf(id: string): string {
  return `<div data-panel="${id}">${id}</div>`;
}

// Дождаться микрозадач и таймеров (забор html — обещание).
async function tick(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

// Рендер экрана с дефолтными пропсами (открыт B) и переопределениями.
async function renderScreen(overrides: Partial<Parameters<typeof MobilePluginScreen>[0]> = {}): Promise<{
  root: ReturnType<typeof mount>['root'];
  container: FNode;
  onBack: Mock;
  rerender: (o: Partial<Parameters<typeof MobilePluginScreen>[0]>) => Promise<void>;
  screenProps: (o: Partial<Parameters<typeof MobilePluginScreen>[0]>) => React.ReactElement;
}> {
  const onBack: Mock = vi.fn();
  const props = {
    project: PROJECT,
    targets: pluginGate(ROWS_3, [A, B, C]),
    targetKey: 'plugin:b/two:main',
    personal: false,
    childPanelsAllowed: true,
    onBack,
    ...overrides,
  };
  installFakeDom();
  const { root, container } = mount(createElement(MobilePluginScreen, props));
  await tick();
  const screenProps = (o: Partial<Parameters<typeof MobilePluginScreen>[0]>) => createElement(MobilePluginScreen, { ...props, ...o });
  const rerender = async (o: Partial<Parameters<typeof MobilePluginScreen>[0]>) => {
    await act(async () => { root.render(screenProps(o)); });
    await tick();
  };
  return { root, container, onBack, rerender, screenProps };
}

// Счётчик слушателей 'message' на window: сколько живых мостовых подписок.
// Отзыв → 0: поздним сообщением моста некому принять (accept late messages = 0).
function trackMessageListeners(): { count(): number } {
  const w = (globalThis as { window: { addEventListener: Function; removeEventListener: Function } }).window;
  const origAdd = w.addEventListener;
  const origRem = w.removeEventListener;
  const msgs = new Set<Function>();
  w.addEventListener = (t: string, f: Function) => {
    if (t === 'message') msgs.add(f);
    return origAdd(t, f);
  };
  w.removeEventListener = (t: string, f: Function) => {
    if (t === 'message') msgs.delete(f);
    return origRem(t, f);
  };
  return { count: () => msgs.size };
}

// Сброс управляемых моков и хранилищ между тестами.
beforeEach(() => {
  h.flag.on = true;
  h.feature.ok = true;
  h.html.mode = 'ok';
  h.html.calls.length = 0;
  h.html.pending.length = 0;
  vi.mocked(api.plugins.panelHtml).mockClear();
});

afterAll(() => { uninstallFakeDom(); });

describe('pluginGate: адаптер разрешённых строк plugin:*', () => {
  it('0/1/3 строк → ровно 0/1/3 уникальные цели в исходном порядке, без pluginPanels (c1)', () => {
    expect(pluginGate([], [A, B, C])).toEqual([]);
    expect(pluginGate([], [])).toEqual([]);
    const one = pluginGate([ROWS_3[0]], [A, B, C]);
    expect(one.map(t => t.key)).toEqual(['plugin:a/one:main']);
    const three = pluginGate(ROWS_3, [A, B, C]);
    // Независимый ожидаемый список — литеральные строки, не выход адаптера.
    expect(three.map(t => t.key)).toEqual(['plugin:a/one:main', 'plugin:b/two:main', 'plugin:c/three:main']);
    expect(three.map(t => t.key)).not.toContain('pluginPanels');
  });

  it('дубли схлопываются, порядок — исходный (строки, не список плагинов)', () => {
    const dup = [ROWS_3[1], ROWS_3[0], ROWS_3[1]];
    expect(pluginGate(dup, [B, A]).map(t => t.key)).toEqual(['plugin:b/two:main', 'plugin:a/one:main']);
  });

  it('чужой ключ, маркер семейства и выключенный плагин целями не становятся', () => {
    // Чужой ключ: строка есть, плагина с таким id в списке нет.
    const foreign = pluginGate([{ key: 'plugin:alien/x:main', title: 'Alien' }], [A]);
    expect(foreign).toEqual([]);
    // Синтаксически валидный ключ, не совпадающий с фактической панелью — тоже чужой.
    const tampered = pluginGate([{ key: 'plugin:al/one:main', title: 'Al' }], [A]);
    expect(tampered).toEqual([]);
    // Семейственный маркер 'pluginPanels' не является ключом plugin:* по синтаксису.
    expect(pluginGate([{ key: 'pluginPanels', title: 'Семейство' }], [A])).toEqual([]);
    // Выключенный плагин не даёт цели.
    const off = mk('d/four', { enabled: false });
    expect(pluginGate([{ key: 'plugin:d/four:main', title: 'D' }], [off])).toEqual([]);
  });

  it('второй ключ открывает вторую панель, а не первую в списке', () => {
    const targets = pluginGate(ROWS_3, [A, B, C]);
    const second = pluginGateTarget(targets, 'plugin:b/two:main');
    expect(second?.plugin.id).toBe('b/two');
    expect(second?.panel.id).toBe('main');
    // Ключа нет в допуске — цели нет: отката на первую не делается.
    expect(pluginGateTarget(targets, 'plugin:alien/x:main')).toBeNull();
    expect(pluginGateTarget(targets, 'pluginPanels')).toBeNull();
    expect(pluginGateTarget(targets, null)).toBeNull();
  });
});

describe('MobilePluginScreen: гейты — 0 запусков, фреймов и запросов тела (c2)', () => {
  it('выключенный флаг plugins-mvp — экрана нет, panelHtml не зовётся', async () => {
    h.flag.on = false;
    const { container } = await renderScreen();
    expect(iframes(container).length).toBe(0);
    expect(container.childNodes.length).toBe(0);
    expect(vi.mocked(api.plugins.panelHtml)).not.toHaveBeenCalled();
  });

  it('запрет ProjectFeature.Plugins — экрана нет, panelHtml не зовётся', async () => {
    h.feature.ok = false;
    const { container } = await renderScreen();
    expect(iframes(container).length).toBe(0);
    expect(container.childNodes.length).toBe(0);
    expect(vi.mocked(api.plugins.panelHtml)).not.toHaveBeenCalled();
  });

  it('отключение плагина (цели без него) — экрана нет, panelHtml не зовётся', async () => {
    const { container } = await renderScreen({ targets: pluginGate(ROWS_3, [A, { ...B, enabled: false }, C]) });
    expect(iframes(container).length).toBe(0);
    expect(container.childNodes.length).toBe(0);
    expect(vi.mocked(api.plugins.panelHtml)).not.toHaveBeenCalled();
  });

  it('чужой ключ — экрана нет, panelHtml не зовётся (проверка прямого ключа)', async () => {
    const { container } = await renderScreen({ targetKey: 'plugin:alien/x:main' });
    expect(iframes(container).length).toBe(0);
    expect(container.childNodes.length).toBe(0);
    expect(vi.mocked(api.plugins.panelHtml)).not.toHaveBeenCalled();
  });

  it('личная область и детский снимок без маркера — экрана нет, panelHtml не зовётся', async () => {
    const personal = await renderScreen({ personal: true });
    expect(iframes(personal.container).length).toBe(0);
    expect(personal.container.childNodes.length).toBe(0);
    const child = await renderScreen({ childPanelsAllowed: false });
    expect(iframes(child.container).length).toBe(0);
    expect(child.container.childNodes.length).toBe(0);
    expect(vi.mocked(api.plugins.panelHtml)).not.toHaveBeenCalled();
  });
});

describe('MobilePluginScreen: DOM — один фрейм, одна шапка, изоляция (c3, c5)', () => {
  it('один фрейм sandbox="allow-scripts" без allow-same-origin; шапка одна', async () => {
    const { container } = await renderScreen();
    const frames = iframes(container);
    expect(frames.length).toBe(1);
    const sandbox = frames[0]?.getAttribute('sandbox');
    expect(sandbox).toBe('allow-scripts');
    expect(sandbox?.includes('allow-same-origin')).toBe(false);
    // Одна шапка: один заголовок экрана, «Назад» и контролы PluginFrame в ней.
    expect(allOf(container, x => x.getAttribute('data-testid') === 'plugin-screen-header').length).toBe(1);
    expect(allOf(container, x => x.getAttribute('aria-label') === 'Назад').length).toBe(1);
  });

  it('отзыв: экран закрыт — 0 фреймов, 0 принятых запоздалых сообщений (c3)', async () => {
    const msgs = trackMessageListeners();
    const { container, rerender } = await renderScreen();
    expect(iframes(container).length).toBe(1);
    expect(msgs.count()).toBe(1);
    // Отзыв = плагин выключен: цель уходит из допуска, экран закрывается.
    await rerender({ targets: pluginGate(ROWS_3, [A, { ...B, enabled: false }, C]) });
    expect(iframes(container).length).toBe(0);
    expect(container.childNodes.length).toBe(0);
    // Позднее сообщение моста адресовано несуществующему фрейму: слушателей нет.
    expect(msgs.count()).toBe(0);
    // Даже прямой dispatch после отзыва ничего не принимает и не роняет.
    (globalThis as unknown as { window: { dispatchEvent: (e: unknown) => boolean } }).window
      .dispatchEvent({ type: 'message', source: {}, data: { v: 1, type: 'ready' }, origin: 'null' });
    await tick();
    expect(container.childNodes.length).toBe(0);
  });

  it('штатная вкладка «Плагины» остаётся доступной по прежним правилам (c3, c5)', async () => {
    const { container } = mount(createElement(PluginPanelsSwitcher, { project: PROJECT, plugins: [C] }));
    await tick();
    // Один фрейм активной панели, sandbox корректный, оба названия панелей
    // в переключателе — прежнее поведение вкладки не изменено.
    const frames = iframes(container);
    expect(frames.length).toBe(1);
    expect(frames[0]?.getAttribute('sandbox')).toBe('allow-scripts');
    const text = textOf(container);
    expect(text).toContain('Главная');
    expect(text).toContain('Ещё');
  });
});

describe('pluginRace: конкурентность открытия (c4)', () => {
  it('двойной тап по тому же ключу — одно открытие (panelHtml один раз)', async () => {
    const { container, root, screenProps } = await renderScreen();
    expect(vi.mocked(api.plugins.panelHtml).mock.calls.length).toBe(1);
    // «Второй тап» — повторный рендер с тем же ключом: состояние то же,
    // фрейм не перемонтируется, повторного запроса тела нет.
    await act(async () => { root.render(screenProps({})); });
    await tick();
    expect(vi.mocked(api.plugins.panelHtml).mock.calls.length).toBe(1);
    expect(iframes(container).length).toBe(1);
  });

  it('поздний A не появляется в B (A висит, открыли B)', async () => {
    h.html.mode = 'pending';
    const { container, rerender } = await renderScreen({ targetKey: 'plugin:a/one:main' });
    expect(vi.mocked(api.plugins.panelHtml).mock.calls.length).toBe(1);
    // Открыли B, пока A ещё в полёте; поздний ответ A отбрасывается.
    await rerender({ targetKey: 'plugin:b/two:main' });
    h.html.pending.find(p => p.id === 'a/one')?.resolve(htmlOf('a/late'));
    await tick();
    // Ответ A не смонтирован: фрейм сменился — ответ отменён.
    expect(iframes(container).filter(f => (f.getAttribute('srcDoc') ?? '').includes('a/late')).length).toBe(0);
    // Смонтировано тело B.
    h.html.pending.find(p => p.id === 'b/two')?.resolve(htmlOf('b/two'));
    await tick();
    expect(iframes(container).length).toBe(1);
    // Тело в фрейме — B, не A.
    expect((iframes(container)[0]?.getAttribute('srcDoc') ?? '').includes('b/two')).toBe(true);
  });

  it('смена версии плагина обесценивает прежний фрейм (remount, старый ответ не применяется)', async () => {
    h.html.mode = 'pending';
    const { container, rerender } = await renderScreen();
    expect(vi.mocked(api.plugins.panelHtml).mock.calls.length).toBe(1);
    // Версия сменилась (список плагинов обновился): ключ каталога тот же.
    const v2 = { ...B, version: '2.0.0' };
    await rerender({ targets: pluginGate(ROWS_3, [A, v2, C]) });
    expect(vi.mocked(api.plugins.panelHtml).mock.calls.length).toBe(2);
    // Поздний ответ старой версии resolve'ится после remount: не применяется.
    const oldCall = h.html.pending[0];
    oldCall?.resolve(htmlOf('old1'));
    await tick();
    // Устаревшее тело не смонтировалось.
    expect(iframes(container).length).toBe(0);
    // Актуальное тело новой версии приходит во фрейм.
    h.html.pending[1]?.resolve(htmlOf('new2'));
    await tick();
    expect(iframes(container).length).toBe(1);
    expect((iframes(container)[0]?.getAttribute('srcDoc') ?? '').includes('new2')).toBe(true);
    expect((iframes(container)[0]?.getAttribute('srcDoc') ?? '').includes('old1')).toBe(false);
  });

  it('отказ: причина видна, возврат по «Назад», ввод чата не тронут (c4)', async () => {
    h.html.mode = 'fail';
    const { container, onBack } = await renderScreen();
    // Причина — текст отказа в теле экрана (Notice PluginFrame).
    expect(textOf(container)).toContain('сервер недоступен');
    expect(textOf(container)).toContain('Не удалось загрузить панель');
    // Экран сам возврата не навязывает: «Назад» — действие человека.
    expect(onBack).not.toHaveBeenCalled();
    // «Назад» — возврат через хозяина (шторка закрывается, чат жив).
    const back = findNodeByAttr(container, 'aria-label', 'Назад');
    expect(back, 'кнопка «Назад» не найдена').toBeDefined();
    const backProps = back ? reactProps(back) : null;
    (backProps?.onClick as (() => void) | undefined)?.();
    expect(onBack).toHaveBeenCalledTimes(1);
    // Повторных запросов тела после отказа и возврата нет.
    expect(vi.mocked(api.plugins.panelHtml).mock.calls.length).toBe(1);
  });
});