// M2-W2M (фича b1bbcf43): материалы, объект и черновик генерации на мобиле — без неявного запуска.
// Критерии карточки (Vitest):
// c1 materials/primary — проектный чат без сообщений и с историей: открыть, снять и указать
//    заново файл, ссылку, задачу; два образца после перестановки сохраняют роли и новый
//    порядок; снятие вложения не меняет основной объект; явная замена оставляет ровно 1 объект.
// c2 draftOnly — картинка, звук, видео: «Создать черновик» даёт 1 черновик с исходным текстом
//    и 0 платных запусков (подмена транспорта); после показа цены и числа вариантов явный
//    запуск даёт 1 вызов, отмена адресована его id.
// c3 области — в личном чате 0 проектных запросов; у читателя доступно чтение и 0 запрещённых
//    изменений; без id — 0 запросов с фиктивным id.
// c4 contextRace — два тапа дают 1 запись; при A→B поздний ответ A не меняет B; при 409 и
//    отказе текст сохраняется. Мутации (поколение, разделение черновика/запуска) — в отчёте.
//
// Окружение — node + linkedom (образцы GenerationSheet.test.tsx и ContextPanel.empty.test.tsx):
// клики через хост, ввод через сеттер прототипа (value-tracker React).
// Транспорт подменён на обоих этажах: материалы (старый стор lib/chatContext) и контекст хода
// (chatContextApi DTO). Вид «image/audio/video» зарегистрирован стабами слота context-kind —
// цена и варианты приходят из стаба вида («из модели»), не из шторки.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.defineProperty(win, 'innerWidth', { get: () => 1440, configurable: true });
Object.defineProperty(win, 'innerHeight', { value: 900, configurable: true });
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
win.HTMLElement.prototype.getBoundingClientRect = () =>
  ({ x: 0, y: 100, top: 100, left: 10, bottom: 130, right: 210, width: 200, height: 30, toJSON: () => ({}) }) as DOMRect;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', getPropertyValue: () => '' }));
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

// ── Подмены транспорта и смежных сторов ──

// Тосты — журнал: «отказ показать» и тишину чужого поколения видно по записям
const toasts = vi.hoisted(() => ({ log: [] as string[] }));
vi.mock('../../../lib/toast', () => ({
  showToast: (title: string, body: string) => { toasts.log.push(`${title}: ${body}`); },
}));

vi.mock('../../../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));

// Старый стор материалов: состав по чатам + записывающие ручки
type MatEntry = { type: 'file' | 'url' | 'task'; id: string; title?: string | null; missing?: boolean };
const mat = vi.hoisted(() => ({
  bySid: {} as Record<string, MatEntry[]>,
  load: vi.fn(async () => {}),
  reload: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  replace: vi.fn(async () => {}),
}));
vi.mock('../../../lib/chatContext', () => ({
  loadChatContext: mat.load,
  reloadChatContext: mat.reload,
  removeFromChatContext: mat.remove,
  replaceChatContextEntry: mat.replace,
  useChatContext: (sid: string | null) => (sid ? mat.bySid[sid] : undefined),
  contextKey: (t: string, id: string) => `${t}:${id}`,
}));

// Новый транспорт контекста хода (DTO): сервер-фикстура и записывающие мутации
const srv = vi.hoisted(() => ({
  primary: null as unknown, refs: [] as unknown[], revision: 0,
  setPrimary: vi.fn(), get: vi.fn(),
}));
vi.mock('../../../lib/chatContext/api', () => ({
  chatContextApi: {
    get: async () => { srv.get(); return { revision: srv.revision, primary: srv.primary, refs: srv.refs }; },
    setPrimary: async (_s: string, input: { kind: string; ref: Record<string, unknown> } | null) => {
      srv.setPrimary(input);
      srv.revision += 1;
      srv.primary = input && {
        id: 'p1', kind: input.kind, ref: input.ref, label: `объект-${String(input.ref.threadId)}`,
        role: null, addedAt: '2026-11-29T00:00:00Z', version: null, thumb: 'data:thumb', missing: false, by: 'human',
      };
      return { revision: srv.revision, primary: srv.primary, refs: srv.refs };
    },
    attachRef: async () => ({ revision: srv.revision, primary: srv.primary, refs: srv.refs }),
    detachRef: async () => ({ revision: srv.revision, primary: srv.primary, refs: srv.refs }),
    clear: async () => { srv.revision += 1; srv.primary = null; srv.refs = []; return { revision: srv.revision, primary: null, refs: [] }; },
    savedFiles: async () => [],
    subscribe: () => () => {},
  },
  conflictContext: () => null,
}));

const tasksFixture = vi.hoisted(() => ([{ id: 't-9', projectId: 'p-1', title: 'Новая задача' }]));
vi.mock('../../../lib/tasks', () => ({ useTasks: () => tasksFixture }));

// Пикер вложений — кнопка, которая сразу «кладёт» новый путь
vi.mock('../../../components/chat/AttachPicker', async () => {
  const { createElement: h } = await import('react');
  return {
    AttachPicker: ({ onToggle }: { onToggle: (p: string) => void }) =>
      h('button', { 'data-l': 'picker', onClick: () => onToggle('src/new.ts') }),
  };
});

vi.mock('../../../hooks/useGitChip', () => ({
  useGitChip: () => ({ isRepo: false, label: '', diff: { files: 0, added: 0, deleted: 0 }, ahead: 0, publishN: 0 }),
}));
vi.mock('../../../pages/workspace/panelFill', () => ({ useRequestPanelFill: () => {} }));
vi.mock('../../../components/PublishDialog', () => ({ PublishDialog: () => null }));

// react/react-dom грузятся ПОСЛЕ заглушек окружения
const { act, createElement: h } = await import('react');
const { createRoot } = await import('react-dom/client');
const { GenerationSheet } = await import('../GenerationSheet');
type GenKind = import('../GenerationSheet').GenKind;
const { ChatContextBar } = await import('../../../features/chatContext/ChatContextBar');
const { ContextRow } = await import('../../../components/chat/ContextRow');
const { ContextPanelHost } = await import('../ContextPanelHost');
const { registerSubsystem } = await import('../../../lib/subsystems/registryCore');
const { getKindApi } = await import('../../../lib/chatContext/registry');
const {
  __applyChatContext, __resetChatContextStore, getChatContextState, setPrimary,
} = await import('../../../lib/chatContext/store');
const { setRunText, resetAllRuns } = await import('../../../lib/chatContext/actionRun');
const { objectKey } = await import('../../../lib/chatContext/actionMemory');
const { clearMe, setMeFromServer } = await import('../../../lib/defaultPersona');

// ── Хелперы ──

const roots: Root[] = [];
async function mount() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.push(root);
  return {
    root, host,
    render: (el: ReactElement) => act(async () => { root.render(el); }),
  };
}
afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // Порталы шторок и меню живут в doc.body — лишнее вокруг #root убираем
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
});

const click = async (el: Element | null) => {
  if (!el) throw new Error('элемент не найден');
  await act(async () => { el.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true })); });
};
const byText = (t: string) =>
  (Array.from(doc.querySelectorAll('button')) as HTMLElement[]).find(b => (b.textContent ?? '').includes(t)) ?? null;
const byTitle = (t: string) => doc.querySelector(`[title="${t}"]`);
// Чип ненайденного материала: у всех одинаковый title «Материал не найден…», различаются
// подписью (имя файла / домен / заголовок задачи)
const missingChipByLabel = (fragment: string) =>
  (Array.from(doc.querySelectorAll('[title^="Материал не найден"]')) as HTMLElement[])
    .find(d => (d.textContent ?? '').includes(fragment)) ?? null;
const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

// Ввод — через сеттер прототипа (value-tracker React)
const typeInto = async (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  const proto = el instanceof win.HTMLTextAreaElement
    ? win.HTMLTextAreaElement.prototype
    : win.HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc && typeof (desc as { set?: unknown }).set === 'function') (desc as { set: (v: string) => void }).set.call(el, value);
  else (el as unknown as { value: string }).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
};
const typePrompt = (value: string) => typeInto(doc.querySelector('textarea#gen-sheet-prompt') as HTMLTextAreaElement, value);
const runBtn = () => doc.querySelector('button[data-testid="gen-sheet-run"]') as HTMLElement | null;

// ── Общие фикстуры ──

// Материалы полос (оба сценария чата: без сообщений и с историей)
const FILE = { type: 'file' as const, id: 'src/a.ts' };
const GONE = { type: 'file' as const, id: 'src/gone.ts', missing: true };
const URL_M = { type: 'url' as const, id: 'https://old.example/x', title: 'Старая страница', missing: true };
const TASK_M = { type: 'task' as const, id: 't-1', title: 'Старая задача', missing: true };

// Образцы хода и основной объект (DTO контекста). usedBy содержит op действия по умолчанию
// ('generate'): без него строка гасит образец («не используется в операции») и подсказка
// чипа теряет подпись с ролью
const item = { addedAt: '2026-11-29T00:00:00Z', version: null, missing: false, by: 'human' as const };
const refA = { ...item, id: 'r1', kind: 'image', ref: { threadId: 'a' }, label: 'Образец А', role: 'style', usedBy: ['generate'], thumb: 'data:thumb' };
const refB = { ...item, id: 'r2', kind: 'image', ref: { threadId: 'b' }, label: 'Голос Б', role: 'voice', usedBy: ['generate'], thumb: 'data:thumb' };
const primaryT1 = { ...item, id: 'p1', kind: 'image', ref: { threadId: 't1' }, label: 'объект-t1', role: null, thumb: 'data:thumb' };

// ── Стабы видов (слот context-kind): цена и варианты — «из модели», запуск — с id и отменой ──

const RUN_ACTION = { id: 'generate', kind: 'run' as const, label: 'Нарисовать', hint: 'Нарисовать картинку', icon: 'spark' as const, op: 'generate', text: 'optional' as const };
const createdKinds: string[] = [];
const launchedReqs: Array<Record<string, unknown>> = [];
const cancelledIds: string[] = [];
const quotedKinds: string[] = [];

const makeKindApi = (kind: string) => ({
  kinds: [kind],
  icon: () => null,
  actions: () => [RUN_ACTION],
  params: () => [{ kind: 'variants', min: 1, max: 4, value: 2 }],
  quote: async () => { quotedKinds.push(kind); return { price: '$0.12', detail: '1 × $0.12' }; },
  launch: async (_ctx: unknown, req: Record<string, unknown>) => {
    launchedReqs.push(req);
    return {
      id: 'job-1',
      watch: (cb: (e: { progress?: number }) => void) => { cb({ progress: 0.4 }); return () => {}; },
      cancel: () => { cancelledIds.push('job-1'); },
    };
  },
  create: {
    title: 'Вид', hint: 'черновик', icon: null,
    run: async () => { createdKinds.push(kind); },
  },
});

beforeEach(() => {
  toasts.log.length = 0;
  mat.bySid = {};
  mat.load.mockClear(); mat.reload.mockClear(); mat.remove.mockClear(); mat.replace.mockClear();
  mat.remove.mockImplementation(async () => {});
  mat.replace.mockImplementation(async () => {});
  srv.primary = null; srv.refs = []; srv.revision = 0;
  srv.setPrimary.mockClear(); srv.get.mockClear();
  createdKinds.length = 0; launchedReqs.length = 0; cancelledIds.length = 0; quotedKinds.length = 0;
  __resetChatContextStore();
  resetAllRuns();
  clearMe();
  setMeFromServer({ userId: 'u', username: 'u', role: 'user', isChild: false } as never);
  registerSubsystem({
    key: 'w2m-test', title: 't', order: 1, noPill: true, core: true,
    slots: {
      'context-kind': [
        { name: 'image', action: makeKindApi('image') as never },
        { name: 'audio', action: makeKindApi('audio') as never },
        { name: 'video', action: makeKindApi('video') as never },
      ],
    },
  });
});

// ═══ c2 draftOnly: «Создать черновик» — 1 черновик с исходным текстом, 0 платных запусков ═══

describe('M2-W2M c2 draftOnly: шторка — только черновик, без покупки результата', () => {
  // wiring как у вызывающего (контракт Composer): черновик вида через стаб-вид + текст в поле
  const drafts: Array<{ kind: string; text: string }> = [];
  const onGenerateWired = (kind: GenKind, text: string) => {
    drafts.push({ kind, text });
    void getKindApi(kind)?.create?.run({ projectId: 'p-1', sessionId: 's-gen', isMobile: true });
  };

  const renderSheet = async (initialKind?: GenKind) => {
    const m = await mount();
    await m.render(h(GenerationSheet, { onClose: () => {}, onGenerate: onGenerateWired, initialKind }));
    return m;
  };

  beforeEach(() => { drafts.length = 0; });

  it('кнопка называется «Создать черновик»: слова «Сгенерировать» в шторке нет', async () => {
    await renderSheet();
    expect(byText('Создать черновик')).toBeTruthy();
    expect(doc.body.textContent).not.toContain('Сгенерировать');
  });

  for (const [kind, label] of [['image', 'Картинка'], ['audio', 'Звук'], ['video', 'Видео']] as Array<[GenKind, string]>) {
    it(`${label}: «Создать черновик» — 1 черновик с исходным текстом, 0 платных запусков`, async () => {
      await renderSheet(kind);
      const text = `текст для ${kind}`;
      await typePrompt(text);
      await click(runBtn());
      // 1 черновик — транспорт вида дёрнут ровно раз, исходный текст дошёл
      expect(createdKinds.filter(k => k === kind)).toHaveLength(1);
      expect(drafts).toEqual([{ kind, text }]);
      // 0 платных запусков: запуск и цена — не дело шторки
      expect(launchedReqs).toHaveLength(0);
      expect(quotedKinds).toHaveLength(0);
    });
  }

  it('двойной тап — один черновик (замок), платных вызовов нет', async () => {
    await renderSheet();
    await typePrompt('кот-космонавт');
    const btn = runBtn()!;
    await act(async () => { btn.click(); btn.click(); });
    expect(createdKinds).toHaveLength(1);
    expect(launchedReqs).toHaveLength(0);
  });

  it('пустое описание — кнопка выключена: ни черновика, ни запуска', async () => {
    await renderSheet();
    const btn = runBtn()!;
    expect(btn.hasAttribute('disabled')).toBe(true);
    await click(btn);
    expect(createdKinds).toHaveLength(0);
    expect(launchedReqs).toHaveLength(0);
  });
});

// ═══ c2 draftOnly: черновик открывает контекст — цена, варианты, явный запуск ═══

describe('M2-W2M c2 draftOnly: после показа цены и числа вариантов явный запуск', () => {
  const S = 's-gen-chain';

  it('1 черновик → цена и варианты показаны → явный запуск 1 вызов → отмена по id', async () => {
    // 1. черновик из шторки: 1 вызов создания, платных запусков и цен 0
    const m = await mount();
    await m.render(h(GenerationSheet, {
      onClose: () => {},
      onGenerate: (kind: GenKind) => {
        expect(kind).toBe('image');
        void getKindApi(kind)?.create?.run({ projectId: 'p-1', sessionId: S, isMobile: true });
      },
    }));
    await typePrompt('кот-космонавт');
    await click(runBtn());
    expect(createdKinds).toEqual(['image']);
    expect(launchedReqs).toHaveLength(0);

    // 2. черновик стал основным объектом чата; текст поля опубликован в запуск (как делает композер)
    await act(async () => { __applyChatContext(S, { revision: 1, primary: primaryT1, refs: [] }); });
    await act(async () => { setRunText(S, `${objectKey(primaryT1)}:generate`, 'кот-космонавт'); });

    // 3. контекст-панель: цена и число вариантов показаны (источник — стаб вида, не шторка)
    const host = await mount();
    await host.render(h(ContextPanelHost, { session: { id: S } as never, project: null, isMobile: true, layout: 'column', onClose: () => {} }));
    await act(async () => { await sleep(400); }); // дебаунс цены (QUOTE_DEBOUNCE_MS = 300)
    expect(doc.querySelector('[data-ctx-price]')?.textContent).toContain('$0.12');
    expect(doc.querySelector('[data-ctx-param="variants"]')).toBeTruthy();
    expect(launchedReqs).toHaveLength(0); // показ цены — ещё не запуск

    // 4. явный запуск — ровно 1 вызов с исходным текстом и вариантами из модели
    await click(byText('Нарисовать'));
    expect(launchedReqs).toHaveLength(1);
    const req = launchedReqs[0] as { text: string; params: Record<string, unknown> };
    expect(req.text).toBe('кот-космонавт');
    expect(req.params.variants).toBe(2);

    // 5. отмена адресована id этого запуска
    await click(byText('Остановить'));
    expect(cancelledIds).toEqual(['job-1']);
    expect(launchedReqs).toHaveLength(1);
  });
});

// ═══ c1 materials: открыть, снять, указать заново файл, ссылку, задачу ═══

describe('M2-W2M c1 materials: полоса материалов проектного чата', () => {
  const renderBar = async (sid: string, over: Record<string, unknown> = {}) => {
    mat.bySid[sid] = [FILE, GONE, URL_M, TASK_M];
    const m = await mount();
    const onOpen = vi.fn();
    await m.render(h(ChatContextBar, {
      projectId: 'p-1', sessionId: sid, variant: 'chips', onOpen, isMobile: true, ...over,
    }));
    return { ...m, onOpen };
  };

  it('чат без сообщений: состав грузится по ключу чата, файл открывается', async () => {
    // «без сообщений» — контекст хода пуст (ни объекта, ни образцов); материалы от него не зависят
    const { onOpen } = await renderBar('s-bar-empty');
    expect(mat.load).toHaveBeenCalledWith('p-1', 's-bar-empty');
    expect(doc.body.textContent).toContain('a.ts');
    await click(byTitle('src/a.ts'));
    expect(onOpen).toHaveBeenCalledWith(FILE);
  });

  it('чат с историей: объект и образцы в строке, материалы — та же полоса', async () => {
    srv.revision = 3; srv.primary = primaryT1; srv.refs = [refA, refB];
    mat.bySid['s-bar-full'] = [FILE];
    const row = await mount();
    await row.render(h(ContextRow, {
      session: { id: 's-bar-full' } as never, project: null, turnTree: null, isMobile: true,
      onCommitOwn: () => {}, onCommitAll: () => {},
    }));
    const bar = await renderBar('s-bar-full');
    void bar;
    await act(async () => { await sleep(10); }); // ensureChatContext дочитал фикстуру
    expect(doc.querySelector('[data-chip="primary"]')).toBeTruthy();
    expect(doc.querySelectorAll('[data-chip="ref"]')).toHaveLength(2);
    expect(doc.body.textContent).toContain('a.ts'); // материалы на месте
  });

  it('снятие: «Убрать из контекста» в меню «⋯» — 1 запись с адресом материала', async () => {
    await renderBar('s-bar-rm');
    await click(byTitle('Все материалы контекста'));
    await click(byTitle('Убрать из контекста'));
    expect(mat.remove).toHaveBeenCalledTimes(1);
    expect(mat.remove).toHaveBeenCalledWith('p-1', 's-bar-rm', 'file', 'src/a.ts');
  });

  it('указать заново файл: пикер вложений заменяет адрес по месту', async () => {
    await renderBar('s-bar-file');
    await click(missingChipByLabel('gone.ts'));
    await click(byText('Указать заново…'));
    await click(doc.querySelector('[data-l="picker"]'));
    expect(mat.replace).toHaveBeenCalledTimes(1);
    expect(mat.replace).toHaveBeenCalledWith('p-1', 's-bar-file', 'file', 'src/gone.ts', { type: 'file', id: 'src/new.ts', title: 'new.ts' });
  });

  it('указать заново ссылку: правка адреса в диалоге', async () => {
    await renderBar('s-bar-url');
    await click(missingChipByLabel('old.example'));
    await click(byText('Указать заново…'));
    const input = doc.querySelector('input[placeholder="https://…"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    await typeInto(input, 'https://new.example/y');
    await click(byText('Сохранить'));
    expect(mat.replace).toHaveBeenCalledTimes(1);
    expect(mat.replace).toHaveBeenCalledWith('p-1', 's-bar-url', 'url', 'https://old.example/x', { type: 'url', id: 'https://new.example/y', title: 'Старая страница' });
  });

  it('указать заново задачу: выбор из списка задач проекта', async () => {
    await renderBar('s-bar-task');
    await click(missingChipByLabel('Старая задача'));
    await click(byText('Указать заново…'));
    await click(byText('Новая задача'));
    expect(mat.replace).toHaveBeenCalledTimes(1);
    expect(mat.replace).toHaveBeenCalledWith('p-1', 's-bar-task', 'task', 't-1', { type: 'task', id: 't-9', title: 'Новая задача' });
  });
});

// ═══ c1 primary: образцы, замена, вложение ═══

describe('M2-W2M c1 primary: один объект на чат, образцы хранят роли и порядок', () => {
  const S = 's-row';

  const renderRow = async () => {
    const m = await mount();
    await m.render(h(ContextRow, {
      session: { id: S } as never, project: null, turnTree: null, isMobile: true,
      onCommitOwn: () => {}, onCommitAll: () => {},
    }));
    await act(async () => { await sleep(10); }); // ensureChatContext
    return m;
  };

  it('два образца после перестановки сохраняют роли и новый порядок', async () => {
    srv.revision = 2; srv.primary = primaryT1; srv.refs = [refA, refB];
    await renderRow();
    let chips = Array.from(doc.querySelectorAll('[data-chip="ref"]')) as HTMLElement[];
    expect(chips).toHaveLength(2);
    // порядок как отдал сервер; роли — в подписи-подсказке чипа
    expect(chips[0].getAttribute('title')).toContain('Образец А');
    expect(chips[0].getAttribute('title')).toContain('образец стиля');
    expect(chips[1].getAttribute('title')).toContain('Голос Б');
    expect(chips[1].getAttribute('title')).toContain('голос');

    // перестановка: сервер отдал образцы в новом порядке — строка не пересортировывает
    await act(async () => { __applyChatContext(S, { revision: 3, primary: primaryT1, refs: [refB, refA] }); });
    chips = Array.from(doc.querySelectorAll('[data-chip="ref"]')) as HTMLElement[];
    expect(chips[0].getAttribute('title')).toContain('Голос Б');
    expect(chips[0].getAttribute('title')).toContain('голос');
    expect(chips[1].getAttribute('title')).toContain('Образец А');
    expect(chips[1].getAttribute('title')).toContain('образец стиля');
  });

  it('снятие вложения (материала чата) не меняет основной объект', async () => {
    srv.revision = 2; srv.primary = primaryT1; srv.refs = [];
    mat.bySid[S] = [FILE];
    mat.remove.mockImplementation(async () => { mat.bySid[S] = []; }); // стор материалов обновился
    await renderRow();
    const bar = await mount();
    await bar.render(h(ChatContextBar, { projectId: 'p-1', sessionId: S, variant: 'chips', onOpen: () => {}, isMobile: true }));
    expect(doc.querySelector('[data-chip="primary"]')).toBeTruthy();

    await click(byTitle('Все материалы контекста'));
    await click(byTitle('Убрать из контекста'));
    await act(async () => { await sleep(10); });
    // основной объект и его транспорт не тронуты: вложение — другой стор
    expect(mat.remove).toHaveBeenCalledTimes(1);
    expect(srv.setPrimary).not.toHaveBeenCalled();
    expect(getChatContextState(S).primary?.label).toBe('объект-t1');
    expect(doc.querySelector('[data-chip="primary"]')).toBeTruthy();
  });

  it('явная замена основного объекта оставляет ровно 1 объект', async () => {
    await renderRow();
    await act(async () => { await setPrimary(S, { kind: 'image', ref: { threadId: 't1' } }); });
    await act(async () => { await setPrimary(S, { kind: 'image', ref: { threadId: 't2' } }); });
    const st = getChatContextState(S);
    expect(st.primary?.ref.threadId).toBe('t2');
    expect(st.refs).toHaveLength(0); // замена не плодит второй объект
    const chips = doc.querySelectorAll('[data-chip="primary"]');
    expect(chips).toHaveLength(1);
  });
});

// ═══ c3 области: личный чат, читатель, отсутствие id ═══

describe('M2-W2M c3: проектные запросы и запрещённые изменения', () => {
  it('личный чат без id: 0 проектных запросов — состав не грузится и не выдумывается', async () => {
    mat.bySid[''] = [FILE]; // состав под пустым id — не повод для запроса
    const m = await mount();
    await m.render(h(ChatContextBar, { projectId: null, sessionId: null, variant: 'chips', onOpen: () => {} }));
    expect(mat.load).not.toHaveBeenCalled();
    // без id чата полоса не рисует ничего — сессия не выдумывается
    expect(doc.body.textContent).not.toContain('a.ts');

    await m.render(h(ChatContextBar, { projectId: 'p-1', sessionId: '', variant: 'chips', onOpen: () => {} }));
    expect(mat.load).not.toHaveBeenCalled();
    expect(mat.load.mock.calls.some(call => !call[0] || !call[1])).toBe(false);
  });

  it('читатель проекта: чтение доступно (чипы и открытие), изменений нет', async () => {
    mat.bySid['s-reader'] = [FILE, URL_M];
    const m = await mount();
    const onOpen = vi.fn();
    await m.render(h(ChatContextBar, {
      projectId: 'p-1', sessionId: 's-reader', variant: 'chips', onOpen, isMobile: true, readOnly: true,
    }));
    // чтение: чип виден и открывается
    expect(doc.body.textContent).toContain('a.ts');
    await click(byTitle('src/a.ts'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    // ненайденный материал: клик читателю не предлагает ни чинить, ни убирать
    await click(missingChipByLabel('old.example'));
    expect(doc.body.textContent).not.toContain('Указать заново');
    // 0 запрещённых изменений: в полном списке нет ни крестика, ни «Убрать»
    await click(byTitle('Все материалы контекста'));
    expect(doc.querySelector('[title="Убрать из контекста"]')).toBeNull();
    expect(byText('Указать заново…')).toBeNull();
    expect(mat.remove).not.toHaveBeenCalled();
    expect(mat.replace).not.toHaveBeenCalled();
  });
});

// ═══ c4 contextRace: замок, поколение, отказ на месте ═══

describe('M2-W2M c4 contextRace: блокировка, поколение и сохранение ввода', () => {
  it('два тапа «Убрать» — 1 запись: замок по чату и действию', async () => {
    let release!: () => void;
    const pending = new Promise<void>(res => { release = res; });
    mat.remove.mockImplementation(() => pending);
    mat.bySid['s-race'] = [FILE];
    const m = await mount();
    await m.render(h(ChatContextBar, {
      projectId: 'p-1', sessionId: 's-race', variant: 'tabs', active: { type: 'file', id: 'src/a.ts' },
      onOpen: () => {}, isMobile: true,
    }));
    const x = byTitle('Убрать из контекста')!;
    await act(async () => { x.click(); x.click(); });
    expect(mat.remove).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    expect(toasts.log.filter(t => t.includes('Убрано'))).toHaveLength(1);
  });

  it('при A→B поздний ответ A не меняет B: тост и перечитывание молчат', async () => {
    let release!: () => void;
    const pending = new Promise<void>(res => { release = res; });
    mat.remove.mockImplementation(() => pending);
    mat.bySid['s-A'] = [FILE];
    mat.bySid['s-B'] = [{ type: 'file' as const, id: 'src/b.ts' }];
    const m = await mount();
    await m.render(h(ChatContextBar, {
      projectId: 'p-1', sessionId: 's-A', variant: 'tabs', active: { type: 'file', id: 'src/a.ts' },
      onOpen: () => {}, isMobile: true,
    }));
    await click(byTitle('Убрать из контекста')); // запись в чат A в полёте
    expect(mat.remove).toHaveBeenCalledTimes(1);
    // человек ушёл в чат B; ответ A приходит позже
    await m.render(h(ChatContextBar, {
      projectId: 'p-1', sessionId: 's-B', variant: 'tabs', active: { type: 'file', id: 'src/b.ts' },
      onOpen: () => {}, isMobile: true,
    }));
    await act(async () => { release(); });
    // поздний ответ A не создаёт эффектов в чате B: ни тоста, ни перечитывания
    expect(toasts.log.filter(t => t.includes('Убрано'))).toHaveLength(0);
    expect(mat.reload).not.toHaveBeenCalled();
    expect(doc.body.textContent).toContain('b.ts');
  });

  it('при 409 и отказе ввод сохраняется: диалог открыт, адрес на месте, запись не повторена', async () => {
    mat.replace.mockRejectedValue(Object.assign(new Error('context_changed'), { status: 409 }));
    mat.bySid['s-409'] = [URL_M];
    const m = await mount();
    await m.render(h(ChatContextBar, { projectId: 'p-1', sessionId: 's-409', variant: 'chips', onOpen: () => {}, isMobile: true }));
    await click(missingChipByLabel('old.example'));
    await click(byText('Указать заново…'));
    const input = doc.querySelector('input[placeholder="https://…"]') as HTMLInputElement;
    await typeInto(input, 'https://typed.by.hand/z');
    // два тапа «Сохранить» в полёте записи — 1 (синхронный замок диалога)
    const save = byText('Сохранить')!;
    await act(async () => { save.click(); save.click(); });
    await act(async () => { await sleep(10); });
    // отказ обработан на месте: причина показана, состояние перечитано, ввод не потеряно
    expect(mat.replace).toHaveBeenCalledTimes(1);
    expect(mat.reload).toHaveBeenCalledWith('p-1', 's-409');
    expect(toasts.log.some(t => t.includes('Не удалось переуказать материал'))).toBe(true);
    const inputAfter = doc.querySelector('input[placeholder="https://…"]') as HTMLInputElement | null;
    expect(inputAfter).toBeTruthy(); // диалог не закрыт отказом
    expect(inputAfter!.value).toBe('https://typed.by.hand/z'); // ввод не перезаписан
  });
});