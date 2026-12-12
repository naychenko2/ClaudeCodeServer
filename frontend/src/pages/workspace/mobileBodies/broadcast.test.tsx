// M2-W1V · эфир на мобиле (адаптер и тело «Эфир» для K2):
//  • broadcastGate — адаптер источников (гейт 0/цели в исходном порядке, дубли,
//    играбельность из ответа; broadcastGateTarget без отката на первую);
//  • BroadcastBody — гейты (при запрете 0 запросов и 0 запусков, тело не
//    смонтировано), поток источник → плеер → свернуть → вернуть дважды (тот же
//    канал и ТОТ ЖЕ экземпляр кадра, максимум 1 живой iframe, после ухода
//    0 оставшихся подписок), broadcastRace (двойной тап — 1 запуск, поздний A
//    не заменяет B, смена чата отбрасывает поздний запуск, отказ — причина и
//    ручной повтор, выбор не сброшен).
// Окружение — node + fakeDom (паттерн plugin.test.tsx); api.video.channels,
// стор панели и каталога — управляемые. Мутации (в копии scripts/mutation-copy.sh):
//  • broadcast.tsx: у BroadcastBody убрать ранний возврат гейта → краснеют
//    пробы «при запрете 0 запросов и 0 запусков»;
//  • broadcast.tsx: у launch убрать сверку поколения (genRef/sameReturnKey) →
//    краснеют пробы broadcastRace «поздний A» и «смена чата — 0 записей»;
//  • broadcast.tsx: у области layout-эффект вернуть пассивным (useEffect) →
//    краснеет проба «коммит смены чата → таймер → флаш эффекта»;
//  • broadcast.tsx: у подписи кадра убрать ветку audioBusy → краснеет проба
//    «под занятый звук — Эфир приостановлен — идёт разговор».
import { describe, it, expect, vi, beforeEach, afterAll, type Mock } from 'vitest';
import { act, createElement, Fragment } from 'react';
import {
  installFakeDom, mount, uninstallFakeDom, findNodeByAttr, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

// Настоящий setImmediate, снятый при загрузке модуля (до включения fake
// timers): планировщик react-dom в node живёт НА setImmediate, а vi.useFakeTimers
// подменяет глобал — пробам гонки нужно ждать задач планировщика настоящими.
const realSetImmediate: (...args: unknown[]) => void =
  (globalThis as { setImmediate?: (...args: unknown[]) => void }).setImmediate
    ?? ((...args: unknown[]) => {
      const cb = args[0] as () => void;
      const mc = new MessageChannel(); mc.port1.onmessage = () => cb(); mc.port2.postMessage(null);
    });

// Хранилища браузера и rAF-полифилл: re-экспортируемым модулям нужны при
// импорте; useVideoSlot меряет геометрию в петле requestAnimationFrame.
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
  const g = globalThis as {
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  if (!g.requestAnimationFrame) {
    g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
    g.cancelAnimationFrame = (id) => { clearTimeout(id); };
  }
  return {
    mode: 'ok' as 'ok' | 'fail',
    calls: [] as string[],
    // Записи в штатный стор панели (через обёртку мока videoStage)
    writes: [] as { id: string }[],
    // Счётчики слушателей REVEAL-событий на window (не подписываться на K6)
    revealAdds: 0,
    revealRemoves: 0,
    // Занятость звука продукта (мок lib/audioFocus) и её подписчики
    audioBusy: false,
    audioCbs: [] as ((busy: boolean) => void)[],
  };
});

// api.video.channels — управляемый мок: ok/fail; вызовы копятся в h.calls.
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      video: {
        ...orig.api.video,
        channels: vi.fn((provider: string) => {
          h.calls.push(provider);
          if (h.mode === 'fail') return Promise.reject(new Error('сервер недоступен'));
          return Promise.resolve({ error: null, channels: fixtureRows() });
        }),
      },
    },
  };
});

// Стор панели: setPanelChannel под observ-обёрткой — считаем ЗАПУСКИ эфира
// (записи в штатный стор), поведение стора прежнее.
vi.mock('../../../lib/videoStage', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/videoStage')>();
  return {
    ...orig,
    setPanelChannel: vi.fn((c: { id: string } | null) => {
      if (c) h.writes.push(c);
      orig.setPanelChannel(c as never);
    }),
  };
});
// Занятость звука: useAudioBusy читает h.audioBusy; подписчики копятся в h.audioCbs.
vi.mock('../../../lib/audioFocus', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/audioFocus')>();
  return {
    ...orig,
    isAudioBusy: () => h.audioBusy,
    onAudioFocusChange: (cb: (busy: boolean) => void) => {
      h.audioCbs.push(cb);
      return () => { const i = h.audioCbs.indexOf(cb); if (i >= 0) h.audioCbs.splice(i, 1); };
    },
  };
});
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => false };
});
vi.mock('../../../lib/themeMode', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/themeMode')>();
  return { ...orig, getEffectiveTheme: () => 'light', subscribeThemeMode: () => () => {} };
});
vi.mock('../../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/signalr')>();
  return { ...orig, onMessage: () => () => {} };
});

// Тестируемые модули — после моков (mocked api должен встать до первого рендера).
const { api } = await import('../../../lib/api');
const stage = await import('../../../lib/videoStage');
const favorites = await import('../../../lib/videoFavorites');
const { broadcastGate, broadcastGateTarget, sameReturnKey } = await import('./broadcast');
const { BroadcastBody } = await import('./broadcast');
const { VideoStageFrame } = await import('../../../features/video/VideoStageFrame');

// ── Фикстуры ──
import type { VideoChannel } from '../../../types';

// Каталог: два играбельных канала, неиграбельный («Витрина ТВ») и канал без
// embed-адреса. Порядок — как отвечает каталог.
const CH_A: VideoChannel = {
  id: '1', provider: 'smotrim', title: 'Первый', embeddable: true,
  embedUrl: 'https://smotrim.example/embed/1', externalUrl: null, coverUrl: null,
  nowPlaying: 'Вечерние новости',
};
const CH_B: VideoChannel = {
  id: '2', provider: 'smotrim', title: 'Второй', embeddable: true,
  embedUrl: 'https://smotrim.example/embed/2', externalUrl: null, coverUrl: null,
  nowPlaying: null,
};
const CH_C: VideoChannel = {
  id: '3', provider: 'smotrim', title: 'Федеральный', embeddable: false,
  embedUrl: null, externalUrl: 'https://example.org/3', coverUrl: null, nowPlaying: null,
};
const CH_D: VideoChannel = {
  id: '4', provider: 'smotrim', title: 'Без встраивания', embeddable: true,
  embedUrl: null, externalUrl: null, coverUrl: null, nowPlaying: null,
};

function fixtureRows(): VideoChannel[] { return [CH_A, CH_B, CH_C, CH_D]; }

const GATE_ON = { subsystemOn: true, allowed: true };

// ── Хелперы ──
type FNode = Parameters<typeof textNodes>[0];

function allOf(n: FNode, pred: (x: FNode) => boolean, out: FNode[] = []): FNode[] {
  if (pred(n)) out.push(n);
  for (const c of n.childNodes) allOf(c, pred, out);
  return out;
}

function iframes(n: FNode): FNode[] {
  return allOf(n, x => x.nodeType === 1 && x.nodeName === 'IFRAME');
}

function textOf(n: FNode): string { return textNodes(n).join(' '); }

// Дождаться микрозадач и таймеров (загрузка каталога и отложенный запуск).
async function tick(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

// Слушатели REVEAL-событий на window (K6-контракт: тело не подписывается).
// Обёртка ставится ОДИН раз: повторный вызов удвоил бы счётчик.
let revealWrapped = false;
function wrapRevealCounters(): void {
  if (revealWrapped) return;
  revealWrapped = true;
  const w = (globalThis as { window: { addEventListener: Function; removeEventListener: Function } }).window;
  const origAdd = w.addEventListener;
  const origRem = w.removeEventListener;
  w.addEventListener = (t: string, f: Function) => {
    if (t === 'cc-reveal-panel' || t === 'cc-video-reveal-panel') h.revealAdds += 1;
    return origAdd(t, f);
  };
  w.removeEventListener = (t: string, f: Function) => {
    if (t === 'cc-reveal-panel' || t === 'cc-video-reveal-panel') h.revealRemoves += 1;
    return origRem(t, f);
  };
}

interface Rendered {
  root: ReturnType<typeof mount>['root'];
  container: FNode;
  onClose: Mock;
  rerender: (o: Partial<Parameters<typeof BroadcastBody>[0]>) => Promise<void>;
  el: (o: Partial<Parameters<typeof BroadcastBody>[0]>) => React.ReactElement;
}

// Рендер тела вместе с ОБЩИМ оверлеем кадра (VideoStageFrame): единственный
// живой iframe в дереве — оверлейный, тело своего плеера не заводит.
async function renderAll(overrides: Partial<Parameters<typeof BroadcastBody>[0]> = {}): Promise<Rendered> {
  installFakeDom();
  wrapRevealCounters();
  const onClose: Mock = vi.fn();
  const props = {
    subsystemOn: true, allowed: true, scopeKey: 'project:proj-1', chatId: 'chat-1',
    onClose, ...overrides,
  };
  const el = (o: Partial<Parameters<typeof BroadcastBody>[0]>) => createElement(Fragment, null,
    createElement(BroadcastBody, { ...props, ...o }),
    createElement(VideoStageFrame, null),
  );
  const { root, container } = mount(el({}));
  await tick();
  const rerender = async (o: Partial<Parameters<typeof BroadcastBody>[0]>) => {
    await act(async () => { root.render(el(o)); });
    await tick();
  };
  return { root, container, onClose, rerender, el };
}

// Тап по строке источника: синхронный вызов onClick (двойной тап — два вызова).
function tapSource(container: FNode, key: string): void {
  const row = findNodeByAttr(container, 'data-broadcast-source', key);
  if (!row) throw new Error(`строка источника ${key} не найдена`);
  const onClick = reactProps(row)?.onClick as (() => void) | undefined;
  if (!onClick) throw new Error(`у строки ${key} нет onClick`);
  onClick();
}

function byTestid(container: FNode, testid: string): FNode | null {
  return findNodeByAttr(container, 'data-testid', testid);
}

// Сброс сторов и моков между тестами: панель пуста, плеер не на паузе,
// счётчики чистые; каталог в сторе остаётся (штатный single-flight общий).
beforeEach(() => {
  h.mode = 'ok';
  h.calls.length = 0;
  h.writes.length = 0;
  h.revealAdds = 0;
  h.revealRemoves = 0;
  h.audioBusy = false;
  h.audioCbs.length = 0;
  vi.mocked(api.video.channels).mockClear();
  stage.setPanelChannel(null);
  stage.setVideoPlayerState(false, false);
  h.writes.length = 0;
});

afterAll(() => { uninstallFakeDom(); });

// ── Адаптер ───────────────────────────────────────────────────────────────────

describe('broadcastGate: адаптер источников эфира', () => {
  it('выключенная подсистема или запрет — 0 целей даже при живом каталоге', () => {
    expect(broadcastGate(fixtureRows(), { subsystemOn: false, allowed: true })).toEqual([]);
    expect(broadcastGate(fixtureRows(), { subsystemOn: true, allowed: false })).toEqual([]);
    expect(broadcastGate(null, GATE_ON)).toEqual([]);
  });

  it('порядок источников прежний, дубли схлопнуты, играбельность — из ответа', () => {
    const targets = broadcastGate([CH_B, CH_C, CH_A, CH_B, CH_D], GATE_ON);
    // Независимый ожидаемый список: неиграбельные (C, D) отсечены, порядок — входной
    expect(targets.map(t => t.key)).toEqual(['smotrim:2', 'smotrim:1']);
    expect(targets.map(t => t.channel.title)).toEqual(['Второй', 'Первый']);
  });

  it('broadcastGateTarget: ключ штатного плеера, без отката на первую цель', () => {
    const targets = broadcastGate(fixtureRows(), GATE_ON);
    expect(broadcastGateTarget(targets, 'smotrim:2')?.channel.id).toBe('2');
    // Чужой ключ и пустой — цели нет: отката на первую цель нет
    expect(broadcastGateTarget(targets, 'smotrim:9')).toBeNull();
    expect(broadcastGateTarget(targets, null)).toBeNull();
  });

  it('ключ возврата: область + чат', () => {
    const a = { scopeKey: 'project:p1', chatId: 'c1' };
    expect(sameReturnKey(a, { scopeKey: 'project:p1', chatId: 'c1' })).toBe(true);
    expect(sameReturnKey(a, { scopeKey: 'project:p1', chatId: 'c2' })).toBe(false);
    expect(sameReturnKey(a, { scopeKey: 'personal', chatId: 'c1' })).toBe(false);
    expect(sameReturnKey(a, { scopeKey: 'project:p1', chatId: null })).toBe(false);
  });
});

// ── Гейты (c2): при запрете тело не монтируется, 0 запросов и 0 запусков ──────

describe('BroadcastBody: гейты — 0 запросов, 0 запусков, 0 кадров', () => {
  it('выключенная подсистема — тело не смонтировано, каталог не запрошен', async () => {
    const { container } = await renderAll({ subsystemOn: false });
    expect(container.childNodes.length).toBe(0);
    expect(vi.mocked(api.video.channels)).not.toHaveBeenCalled();
    expect(h.writes.length).toBe(0);
    expect(iframes(container).length).toBe(0);
  });

  it('запрет тела в наборе — тело не смонтировано, каталог не запрошен', async () => {
    const { container } = await renderAll({ allowed: false });
    expect(container.childNodes.length).toBe(0);
    expect(vi.mocked(api.video.channels)).not.toHaveBeenCalled();
    expect(h.writes.length).toBe(0);
    expect(iframes(container).length).toBe(0);
  });

  it('закрытие идёт через хозяина K2, на REVEAL-события тело не подписано', async () => {
    const { container, onClose } = await renderAll();
    expect(h.revealAdds).toBe(0);
    const close = findNodeByAttr(container, 'aria-label', 'Закрыть');
    expect(close, 'кнопка «Закрыть» не найдена').toBeTruthy();
    (reactProps(close!)?.onClick as (() => void) | undefined)?.();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(h.revealAdds).toBe(0);
  });
});

// ── Поток (c1): источник → плеер → свернуть → вернуть дважды ─────────────────

describe('BroadcastBody: источник, плеер, сворачивание и возврат', () => {
  it('источник → плеер → свернуть → вернуть дважды: тот же канал, тот же кадр, 1 плеер', async () => {
    const { container, root } = await renderAll();
    // Источники отрисованы в исходном порядке каталога
    expect(byTestid(container, 'broadcast-body')).toBeTruthy();
    tapSource(container, 'smotrim:1');
    await tick();

    // Запуск: одна запись в штатный стор, кадр показывает оверлей — iframe РОВНО ОДИН
    expect(h.writes.length).toBe(1);
    expect(stage.getPanelChannel()?.id).toBe('1');
    const frames = iframes(container);
    expect(frames.length).toBe(1);
    const frameInstance = frames[0];
    expect(byTestid(container, 'broadcast-frame')).toBeTruthy();
    // Выбор отмечен в списке (aria-pressed) — штатная смена канала видна
    const row = findNodeByAttr(container, 'data-broadcast-source', 'smotrim:1');
    expect(row?.getAttribute('aria-pressed')).toBe('true');

    // Снуть: места под кадр больше нет, эфир идёт в фоне (строка «Эфир идёт»)
    const collapse = findNodeByAttr(container, 'aria-label', 'Свернуть');
    expect(collapse, 'кнопка «Свернуть» не найдена').toBeTruthy();
    (reactProps(collapse!)?.onClick as (() => void) | undefined)?.();
    await tick();
    expect(byTestid(container, 'broadcast-frame')).toBeNull();
    expect(byTestid(container, 'broadcast-collapsed')).toBeTruthy();
    // Живой кадр не умирал: тот же экземпляр iframe, плеер по-прежнему один
    expect(iframes(container).length).toBe(1);
    expect(iframes(container)[0]).toBe(frameInstance);

    // Вернуть: тот же канал, тот же экземпляр кадра
    const back = findNodeByAttr(container, 'aria-label', 'Вернуться к плееру');
    expect(back, 'кнопка возврата не найдена').toBeTruthy();
    (reactProps(back!)?.onClick as (() => void) | undefined)?.();
    await tick();
    expect(byTestid(container, 'broadcast-frame')).toBeTruthy();
    expect(stage.getPanelChannel()?.id).toBe('1');
    expect(iframes(container)[0]).toBe(frameInstance);

    // Второй круг «свернуть → вернуть» — без нового запуска и без нового кадра
    (reactProps(findNodeByAttr(container, 'aria-label', 'Свернуть')!)?.onClick as (() => void) | undefined)?.();
    await tick();
    expect(byTestid(container, 'broadcast-collapsed')).toBeTruthy();
    (reactProps(findNodeByAttr(container, 'aria-label', 'Вернуться к плееру')!)?.onClick as (() => void) | undefined)?.();
    await tick();
    expect(h.writes.length).toBe(1);
    expect(stage.getPanelChannel()?.id).toBe('1');
    expect(iframes(container).length).toBe(1);
    expect(iframes(container)[0]).toBe(frameInstance);

    // Уход: слот снят, REVEAL-слушателей нет, поздних записей в стор нет
    act(() => { root.unmount(); });
    await tick();
    expect(stage.getVideoSlots().panel).toBeNull();
    expect(h.revealAdds).toBe(0);
    const writesAfterLeave = h.writes.length;
    // Стор живёт дальше (панель/центр) — тело на его события не отвечает
    stage.setPanelChannel(CH_B);
    await tick();
    expect(container.childNodes.length).toBe(0);
    expect(writesAfterLeave).toBe(1);
  });

  it('смена канала штатная: выбор снаружи (каталог) отражается телом', async () => {
    const { container } = await renderAll();
    // Внешний выбор канала — штатная запись в стор
    stage.setPanelChannel(CH_B);
    h.writes.length = 0;
    await tick();
    expect(byTestid(container, 'broadcast-frame')).toBeTruthy();
    expect(textOf(container)).toContain('Второй');
    const rowB = findNodeByAttr(container, 'data-broadcast-source', 'smotrim:2');
    expect(rowB?.getAttribute('aria-pressed')).toBe('true');
    // Тело не перезапускало эфир: записей после внешнего выбора нет
    expect(h.writes.length).toBe(0);
  });
});

// ── Гонка (c3): broadcastRace ─────────────────────────────────────────────────

describe('broadcastRace: конкурентность запуска', () => {
  it('двойной тап по каналу — один запуск', async () => {
    const { container } = await renderAll();
    tapSource(container, 'smotrim:1');
    tapSource(container, 'smotrim:1');
    await tick();
    expect(h.writes.length).toBe(1);
    expect(stage.getPanelChannel()?.id).toBe('1');
    expect(iframes(container).length).toBe(1);
  });

  it('поздний A не заменяет B: два тапа — записан только B', async () => {
    const { container } = await renderAll();
    tapSource(container, 'smotrim:1');
    tapSource(container, 'smotrim:2');
    await tick();
    expect(h.writes.length).toBe(1);
    expect(stage.getPanelChannel()?.id).toBe('2');
  });

  it('смена чата до срабатывания запуска — поздний ответ отброшен (0 записей)', async () => {
    const { container, rerender } = await renderAll();
    tapSource(container, 'smotrim:1');
    // Чат сменился, пока запуск ещё в полёте: поколение поднято
    await rerender({ chatId: 'chat-2' });
    await tick();
    expect(h.writes.length).toBe(0);
    expect(stage.getPanelChannel()).toBeNull();
    // Новый тап в новой области — запуск состоялся
    tapSource(container, 'smotrim:2');
    await tick();
    expect(h.writes.length).toBe(1);
    expect(stage.getPanelChannel()?.id).toBe('2');
  });

  it('смена проекта до срабатывания запуска — поздний ответ отброшен', async () => {
    const { container, rerender } = await renderAll();
    tapSource(container, 'smotrim:1');
    await rerender({ scopeKey: 'project:proj-2' });
    await tick();
    expect(h.writes.length).toBe(0);
    expect(stage.getPanelChannel()).toBeNull();
  });

  // Блокер 1 (вердикт c9fd2fc6): пассивные эффекты react-dom флашит
  // асинхронно, и таймер запуска мог сработать МЕЖДУ коммитом смены чата и
  // флашем его useEffect. Проба моделирует ровно этот порядок:
  // «коммит смены области → таймер → флаш пассивного эффекта».
  it('коммит смены чата → таймер → флаш эффекта: поздний запуск отброшен (0 записей)', async () => {
    const { container, root, el } = await renderAll();
    // Таймер запуска переводим под fake-время: сработает только по команде
    vi.useFakeTimers();
    try {
      tapSource(container, 'smotrim:1');
      // Коммит смены чата БЕЗ act: планировщик (в node — setImmediate) коммитит
      // дерево, но пассивные эффекты useEffect флашатся отдельной задачей
      // планировщика и в этом порядке НЕ успевают.
      const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      const savedEnv = g.IS_REACT_ACT_ENVIRONMENT;
      g.IS_REACT_ACT_ENVIRONMENT = false;
      root.render(el({ chatId: 'chat-2' }));
      g.IS_REACT_ACT_ENVIRONMENT = savedEnv;
      // Первый шаг планирования React делает МИКРОЗАДАЧЕЙ (queueMicrotask
      // захвачен при загрузке бандла и фейком не подменяется): ждём его —
      // только тогда в очереди появится immediate коммита. Дальше ждём сам
      // коммит НАСТОЯЩИМ setImmediate: наша задача встаёт после него, а
      // задача флаша пассивных эффектов — ещё позже неё.
      await Promise.resolve();
      await new Promise<void>(r => { realSetImmediate(() => r()); });
      // Таймер срабатывает после коммита, до флаша пассивных эффектов.
      // Барьер (layout-эффект) уже поднял поколение и область — запуск отброшен.
      vi.advanceTimersByTime(0);
      expect(h.writes.length).toBe(0);
      expect(stage.getPanelChannel()).toBeNull();
    } finally {
      // Fake-таймеры не протекают в следующие тесты; хвосты дослааны
      vi.useRealTimers();
      await act(async () => { root.unmount(); });
    }
  });

  it('отказ каталога: причина видна, выбор не сброшен, повтор — вручную', async () => {
    // Каталог в сторе «падает» (force-загрузка в режиме отказа)
    h.mode = 'fail';
    favorites.loadLiveChannels(true);
    await tick();
    // Выбор сделан ДО отказа: повтор не должен его сбросить
    stage.setPanelChannel(CH_A);
    h.writes.length = 0;

    const { container, onClose } = await renderAll();
    const text = textOf(container);
    expect(text).toContain('Каналы не загрузились');
    // Выбор не сброшен и ввод чата не тронут: тело ничего не закрывает само
    expect(stage.getPanelChannel()?.id).toBe('1');
    expect(onClose).not.toHaveBeenCalled();
    expect(h.writes.length).toBe(0);

    // Ручной повтор: кнопка «Повторить» у плитки отказа
    const retry = container.querySelectorAll('button')[0];
    expect(retry, 'кнопка «Повторить» не найдена').toBeTruthy();
    await act(async () => {
      (reactProps(retry)?.onClick as (() => void) | undefined)?.();
    });
    await tick();
    // Сервер всё ещё отказывает — причина на месте, повтор не молчалив
    expect(textOf(container)).toContain('Каналы не загрузились');

    // Повтор при ожившем источнике возвращает выбор: канал тот же, эфир тот же
    h.mode = 'ok';
    await act(async () => {
      (reactProps(retry)?.onClick as (() => void) | undefined)?.();
    });
    await tick();
    expect(vi.mocked(api.video.channels)).toHaveBeenCalled();
    expect(stage.getPanelChannel()?.id).toBe('1');
    expect(byTestid(container, 'broadcast-frame')).toBeTruthy();
    expect(textOf(container)).toContain('Первый');
  });
});

// ── Подпись кадра (блокер 2, вердикт c9fd2fc6): пауза и занятый звук
// различимы. Прогон 274/274 был зелёным при врущей подписи — тестов на
// различение не было; эти есть.

describe('FrameArea: правдивая подпись пустого кадра', () => {
  function captionText(container: FNode): string {
    const cap = byTestid(container, 'broadcast-caption');
    expect(cap, 'подпись кадра не найдена').toBeTruthy();
    return textOf(cap!);
  }

  it('звук свободен — подпись говорит название передачи', async () => {
    stage.setPanelChannel(CH_A);
    const { container } = await renderAll();
    expect(captionText(container)).toBe('Вечерние новости');
    // Живой кадр на месте: подпись о названии правдива
    expect(iframes(container).length).toBe(1);
  });

  it('под занятый звук — «Эфир приостановлен — идёт разговор», а не название', async () => {
    h.audioBusy = true;
    stage.setPanelChannel(CH_A);
    const { container } = await renderAll();
    // Кадр снят оверлеем (видимых iframe нет), но подпись обязана говорить,
    // ПОЧЕМУ пусто, — не «Вечерние новости» поверх пустого кадра
    expect(iframes(container).length).toBe(0);
    expect(captionText(container)).toBe('Эфир приостановлен — идёт разговор');
  });

  it('под паузу — подпись о паузе (пауза сильнее занятого звука)', async () => {
    h.audioBusy = true;
    // Пауза ставится ПОСЛЕ выбора канала: смена канала сбрасывает состояние
    // плеера (атрибут канала, videoStage.setVideoPlayerState)
    stage.setPanelChannel(CH_A);
    stage.setVideoPlayerState(true, false);
    const { container } = await renderAll();
    expect(captionText(container)).toBe('Пауза — кадр снят, эфир продолжится с текущей минуты');
  });
});
