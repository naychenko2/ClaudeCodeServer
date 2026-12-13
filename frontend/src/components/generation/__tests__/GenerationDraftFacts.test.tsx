// Дефект 7a0472f9: «Создать черновик» докладывает результат по факту. Проверяются два уровня:
// 1) Composer.handleGenerate: тост «Черновик создан» — только после того, как create.run вернул
//    true (не раньше факта); при отказе (false) успешного тоста нет — причину тостует вид на
//    месте; отклоняющийся create.run ловится обработчиком и не уходит в необработанное отклонение.
// 2) Реальные виды (imageEditor/context/kind.tsx, audioEditor/context/kind.tsx): при подмене
//    транспорта (threadsApi.create, audioApi.state/audioApi.open отклоняются) промис create.run
//    резолвится false, причина попадает в журнал тостов, отклонение нигде не остаётся необработанным.
// Мутация «вернуть старый fire-and-forget» (Composer + kind.tsx картинок) красит кейсы 1–3
// и реальный вид картинок.
// Окружение — node + linkedom (образцы GenerationMobile.test.tsx и Composer.plusMenu.test.tsx):
// клики через хост, ввод через сеттер прототипа (value-tracker React).

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
// Мобильная раскладка: matchMedia истинен только для мобильного порога (max-width: 600px) —
// нижний ряд композера и путь «+» → «Генерация» живут именно в ней
Object.assign(win, {
  innerWidth: 390, innerHeight: 844,
  matchMedia: (q: string) => ({
    matches: q.includes('600px'),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
win.HTMLElement.prototype.getBoundingClientRect = () =>
  ({ x: 0, y: 100, top: 100, left: 10, bottom: 130, right: 210, width: 200, height: 30, toJSON: () => ({}) }) as DOMRect;
// Selection-шим поля: без него autoResize/подсказка поля ведут себя иначе,
// чем в рабочем тесте соседа (ComposerMobile.test.tsx)
const taProto = (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype;
Object.defineProperty(taProto, 'selectionStart', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[0] ?? this.value.length; } });
Object.defineProperty(taProto, 'selectionEnd', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[1] ?? this.value.length; } });
Object.defineProperty(taProto, 'setSelectionRange', { configurable: true, value: function (this: { _sel?: [number, number] }, s: number, e: number) { this._sel = [s, e]; } });
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class {
  cb: (entries: unknown[]) => void;
  constructor(cb: (entries: unknown[]) => void) { this.cb = cb; }
  observe(el: unknown) { this.cb([{ target: el }]); }
  unobserve() {}
  disconnect() {}
});
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = v; },
  removeItem: (k: string) => { delete lsStore[k]; },
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Тосты — журнал с заголовком, телом и типом: порядок «факт → тост» виден по записям
const toasts = vi.hoisted(() => ({ log: [] as Array<{ title: string; body: string; kind?: string }> }));
vi.mock('../../../lib/toast', () => ({
  showToast: (title: string, body: string, kind?: string) => { toasts.log.push({ title, body, kind }); },
}));

// SignalR на монтировании цепляет хаб — в node-тесте сети нет. Мокаем модуль целиком
// plain-объектом (набор имён — как в ComposerMobile.test.tsx): Proxy-фабрика в vitest
// ломает загрузку (модуль-thenable)
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
  };
});

vi.mock('../../../hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ hasSpeech: true, isListening: false, recSeconds: 0, startMic: () => {}, stopMic: () => {} }),
}));
vi.mock('../../../hooks/useHandsFree', () => ({
  useHandsFree: () => ({
    phase: 'off', active: false, buffer: '', barren: 0, warned: false, seq: 0,
    start: () => {}, stop: () => {}, abort: () => {},
  }),
}));
vi.mock('../../../hooks/useMicLevel', () => ({ useMicLevel: () => ({ reportMicDead: () => {}, reportCycleEnd: () => {}, reportEngineHeard: () => {}, reportCycleStart: () => {} }) }));

// Необработанные отклонения — ловим слушателем процесса: в сценариях с отказом журнал пуст
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

const { act, createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { showToast } = await import('../../../lib/toast');

// Стаб-вид с подключаемым create.run: сценарии подменяют реализацию (транспорт создания)
const stubRun = vi.hoisted(() => vi.fn(async () => true));
const { registerSubsystem, SLOT_CONTEXT_KIND } = await import('../../../lib/subsystems/registryCore');
registerSubsystem({
  key: 'draft-facts', title: 't', order: 1, noPill: true, core: true,
  slots: {
    [SLOT_CONTEXT_KIND]: ['image', 'audio', 'video'].map(name => ({
      name,
      action: {
        kinds: [name], icon: () => null, preview: () => null, actions: () => [],
        create: {
          title: name === 'image' ? 'Картинка' : name === 'audio' ? 'Звук' : 'Видео',
          hint: 'черновик', icon: null,
          run: (ctx: unknown) => stubRun(ctx),
        },
      },
    })),
  },
});

const { Composer } = await import('../../Composer');

const SKILLS = [{ name: 'my-skill', description: 'тестовый скилл', argumentHint: '', filePath: 'x.md' }];
const PERSONAS = [{ id: 'p1', handle: 'marina', name: 'Марина' }] as unknown as Parameters<typeof Composer>[0]['personas'];

let mounted: ReturnType<typeof createRoot> | null = null;
async function renderComposer(sessionId: string) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => {
    root.render(h(Composer, {
      onSend: () => {}, onStop: () => {}, onAttach: () => {}, onRemoveAttachment: () => {},
      isGenerating: false, mode: 'default', onModeChange: () => {},
      attachments: [], skills: SKILLS, personas: PERSONAS,
      model: 'sonnet', onModelChange: () => {},
      onToggleWorkLoop: () => {}, onToggleVoiceMode: () => {}, onToggleWorktree: () => {},
      // Мобильная раскладка — prop композера (нижний ряд с «+» живёт в ней)
      isMobile: true,
      sessionId,
    } as Parameters<typeof Composer>[0]));
  });
}

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));
const flush = async (ms = 30) => { await act(async () => { await sleep(ms); }); };

const click = async (el: Element | null) => {
  if (!el) throw new Error('элемент не найден');
  await act(async () => { el.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true })); });
};

// Путь человека целиком: мобильный «+» → пункт «Генерация» → описание → «Создать черновик»
async function openGenSheet(): Promise<HTMLTextAreaElement> {
  await click(doc.querySelector('button[data-composer-row-plus]'));
  await click(doc.querySelector('button[data-plus-generation]'));
  const ta = doc.querySelector('textarea#gen-sheet-prompt') as HTMLTextAreaElement | null;
  if (!ta) throw new Error('шторка «Генерация» не открылась');
  return ta;
}

// Ввод — через сеттер прототипа (value-tracker React)
const typeInto = async (el: HTMLTextAreaElement, value: string) => {
  const desc = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value');
  if (desc && typeof (desc as { set?: unknown }).set === 'function') (desc as { set: (v: string) => void }).set.call(el, value);
  else (el as unknown as { value: string }).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
};

const runBtn = () => doc.querySelector('button[data-testid="gen-sheet-run"]') as HTMLElement | null;
const sawSuccessToast = () => toasts.log.some(t => t.body.includes('Черновик создан'));
const sawToastWith = (fragment: string) => toasts.log.some(t => `${t.title} ${t.body}`.includes(fragment));

beforeEach(() => {
  toasts.log.length = 0;
  unhandled.length = 0;
  stubRun.mockReset();
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  vi.restoreAllMocks();
  try { mounted?.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  mounted = null;
  // Порталы шторок живут в doc.body — лишнее вокруг #root убираем
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
});

// ═══ 1. Composer.handleGenerate: результат по факту ═══

describe('дефект 7a0472f9: «Создать черновик» — тост по факту (Composer.handleGenerate)', () => {
  it('успех: «Черновик создан» появляется только ПОСЛЕ факта create.run, не раньше', async () => {
    let fact: (ok: boolean) => void = () => {};
    stubRun.mockImplementation(() => new Promise<boolean>(res => { fact = res; }));
    await renderComposer('draft-fact-1');
    const ta = await openGenSheet();
    await typeInto(ta, 'кот-космонавт');
    await click(runBtn());
    // create.run в полёте: успешного тоста ещё нет — факта создания не было
    expect(sawSuccessToast()).toBe(false);
    await act(async () => { fact(true); });
    await flush();
    expect(sawSuccessToast()).toBe(true);
  });

  it('отклонение: тоста «Черновик создан» нет, причина видна, отклонение обработано', async () => {
    stubRun.mockRejectedValue(new Error('сервер отказал'));
    await renderComposer('draft-fact-2');
    const ta = await openGenSheet();
    await typeInto(ta, 'кот');
    await click(runBtn());
    await flush();
    expect(sawSuccessToast()).toBe(false);
    expect(sawToastWith('сервер отказал')).toBe(true);
    expect(unhandled).toHaveLength(0);
  });

  it('отказ false (вид тостует причину на месте): успешного тоста нет, причина в журнале', async () => {
    stubRun.mockImplementation(async () => {
      // как стор мутации вида: причину отказ показывает сам вид, результат — false
      showToast('стор картинок не смог создать', '', 'error');
      return false;
    });
    await renderComposer('draft-fact-3');
    const ta = await openGenSheet();
    await typeInto(ta, 'кот');
    await click(runBtn());
    await flush();
    expect(sawSuccessToast()).toBe(false);
    expect(sawToastWith('стор картинок не смог создать')).toBe(true);
    expect(unhandled).toHaveLength(0);
  });
});

// ═══ 2. Реальные виды: отказ транспорта не остаётся необработанным ═══

describe('дефект 7a0472f9: реальные виды — подмена транспорта', () => {
  it('imageEditor kind.tsx: create.run резолвится false, причина в тосте, отклонений нет', async () => {
    const { threadsApi } = await import('../../../features/imageEditor/thread/threadsApi');
    const { imageKindApi } = await import('../../../features/imageEditor/context/kind');
    vi.spyOn(threadsApi, 'create').mockRejectedValue(new Error('картинки сервер отказал'));
    const ok = await imageKindApi.create!.run({ projectId: 'p-1', sessionId: 's-draft-img', isMobile: true });
    await flush();
    expect(ok).toBe(false);
    expect(sawToastWith('картинки сервер отказал')).toBe(true);
    expect(unhandled).toHaveLength(0);
  });

  it('audioEditor kind.tsx: create.run резолвится false, причина в тосте, отклонений нет', async () => {
    const { audioApi } = await import('../../../features/audioEditor/api');
    const { audioKindApi } = await import('../../../features/audioEditor/context/kind');
    vi.spyOn(audioApi, 'state').mockRejectedValue(new Error('звукового стора нет'));
    vi.spyOn(audioApi, 'open').mockRejectedValue(new Error('звука сервер отказал'));
    const ok = await audioKindApi.create!.run({ projectId: 'p-1', sessionId: 's-draft-aud', isMobile: true });
    await flush();
    expect(ok).toBe(false);
    expect(sawToastWith('звука сервер отказал')).toBe(true);
    expect(unhandled).toHaveLength(0);
  });
});