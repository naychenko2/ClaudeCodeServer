// M2-B2: раздел «Действия» мобильной шторки «+», гейт и конкурентность
// переключения дерева, мобильная настройка кнопок.
// Окружение — node + linkedom (шимы как у Composer.plusMenu / Composer.history):
// Selection API в linkedom нет — шим на прототипе (selectionStart/End/setSelectionRange),
// иначе нельзя ни задать каретку, ни проверить «фокус вернулся к аргументу».
// Фразы мокированы: сеть не дёргается (новый сетевого вызова у шага нет — тот же
// ленивый ensureQuickPhrases, что и у десктопного попапа).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
// Selection-шим: каретка по умолчанию в конце значения — как после набора текста
const proto = (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype;
Object.defineProperty(proto, 'selectionStart', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[0] ?? this.value.length; } });
Object.defineProperty(proto, 'selectionEnd', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[1] ?? this.value.length; } });
Object.defineProperty(proto, 'setSelectionRange', { configurable: true, value: function (this: { _sel?: [number, number] }, s: number, e: number) { this._sel = [s, e]; } });
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', getPropertyValue: () => '' }));
// localStorage — управляемый стор: мобильная настройка кнопок живёт здесь же
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = v; },
  removeItem: (k: string) => { delete lsStore[k]; },
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
// Замер полосы: десктопные кейсы («порядок на 1280») требуют широкой полосы
let stubbedStripWidth = 1280;
vi.stubGlobal('ResizeObserver', class {
  cb: (entries: unknown[]) => void;
  constructor(cb: (entries: unknown[]) => void) { this.cb = cb; }
  observe(el: unknown) { this.cb([{ target: el }]); }
  unobserve() {}
  disconnect() {}
});
Object.defineProperty((win as unknown as { HTMLElement: { prototype: object } }).HTMLElement.prototype, 'clientWidth', { get: () => stubbedStripWidth });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

// Тост — журнал: «отказ показать» видно по записи
const calls: string[] = [];
vi.mock('../../lib/toast', () => ({
  showToast: (title: string, body: string) => { calls.push(`toast:${title}:${body}`); },
}));

vi.mock('../../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));

vi.mock('../../hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ hasSpeech: true, isListening: false, recSeconds: 0, startMic: () => {}, stopMic: () => {} }),
}));
vi.mock('../../hooks/useHandsFree', () => ({
  useHandsFree: () => ({
    phase: 'off', active: false, buffer: '', barren: 0, warned: false, seq: 0,
    start: () => {}, stop: () => {}, abort: () => {},
  }),
}));
vi.mock('../../hooks/useMicLevel', () => ({ useMicLevel: () => ({ reportMicDead: () => {}, reportCycleEnd: () => {}, reportEngineHeard: () => {}, reportCycleStart: () => {} }) }));

// Фразы — мок store-модуля: попап и форма правки работают, сеть не дёргается
const PHRASES = [{ text: 'продолжай' }, { text: 'готово' }];
vi.mock('../../lib/quickPhrases', () => ({
  useQuickPhrases: () => PHRASES,
  quickPhrasesLoaded: () => true,
  quickPhrasesFailed: () => false,
  ensureQuickPhrases: () => Promise.resolve(),
  saveQuickPhrases: () => Promise.resolve(),
  groupQuickPhrases: (phrases: { text: string }[]) => ({ root: phrases, groups: [] }),
  flattenSections: (sections: { rows: { text: string }[] }[]) => sections.flatMap(s => s.rows.map(r => ({ text: r.text }))),
  toSections: (phrases: { text: string }[], newId: () => string) =>
    [{ id: newId(), name: null, rows: phrases.map(p => ({ id: newId(), text: p.text })) }],
  movePhrase: <T,>(arr: T[]) => arr,
  QUICK_PHRASE_MAX_COUNT: 24,
  QUICK_PHRASE_MAX_LENGTH: 500,
  QUICK_PHRASE_MAX_GROUP_LENGTH: 40,
}));

const { Composer } = await import('../Composer');
const { MOBILE_ACTION_KEYS } = await import('../../lib/mobileComposerActions');

const SKILLS = [{ name: 'my-skill', description: 'тестовый скилл', argumentHint: '', filePath: 'x.md' }];
const PERSONAS = [{ id: 'p1', handle: 'marina', name: 'Марина' }] as unknown as Parameters<typeof Composer>[0]['personas'];

let sendCalls: string[] = [];
let attachCalls = 0;

type Props = Parameters<typeof Composer>[0];
let mounted: ReturnType<typeof createRoot> | null = null;
function render(props: Partial<Props> & { sessionId: string }) {
  const root = mounted ?? createRoot(doc.getElementById('root')!);
  mounted = root;
  act(() => {
    root.render(createElement(Composer, {
      onSend: (t: string) => { sendCalls.push(t); },
      onStop: () => {},
      onAttach: () => { attachCalls += 1; },
      isGenerating: false,
      mode: 'default',
      onModeChange: () => {},
      attachments: [],
      skills: SKILLS,
      personas: PERSONAS,
      model: 'sonnet', onModelChange: () => {},
      isMobile: true,
      ...props,
    }));
  });
  return root;
}
// Повторный рендер ТОГО ЖЕ экземпляра (смена чата/пропсов родителем)
function rerender(props: Partial<Props> & { sessionId: string }) {
  const root = mounted ?? createRoot(doc.getElementById('root')!);
  mounted = root;
  act(() => {
    root.render(createElement(Composer, {
      onSend: (t: string) => { sendCalls.push(t); },
      onStop: () => {},
      onAttach: () => { attachCalls += 1; },
      isGenerating: false,
      mode: 'default',
      onModeChange: () => {},
      attachments: [],
      skills: SKILLS,
      personas: PERSONAS,
      model: 'sonnet', onModelChange: () => {},
      isMobile: true,
      ...props,
    }));
  });
  return root;
}

const q = (sel: string) => doc.querySelector(sel) as HTMLElement | null;
const qa = (sel: string) => Array.from(doc.querySelectorAll(sel)) as HTMLElement[];

async function click(el: HTMLElement) {
  await act(async () => { el.click(); });
  await act(async () => {});
}

// Открыть мобильную шторку «+» (кнопка нижнего ряда)
async function openPlus() {
  const plus = q('[data-composer-row-plus]');
  expect(plus, 'кнопка «+» нижнего ряда').toBeTruthy();
  await click(plus);
  return q('[data-plus-attach]') !== null;
}

// Отложенный промис: тест сам решает, когда ответит «сервер»
function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const ta = () => doc.querySelector('textarea') as unknown as {
  value: string; dispatchEvent: (e: unknown) => void; _sel?: [number, number];
};

// Ввод — через сеттер прототипа (value-tracker React), как в Composer.history.test.tsx
async function typeInto(value: string) {
  const el = ta();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else (el as unknown as { value: string }).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

const field = () => ta().value;

// Кнопка подтверждения открытого диалога по подписи
function confirmBtn(label: string) {
  return qa('button').find(b => (b.textContent ?? '').trim() === label) ?? null;
}

beforeEach(() => { sendCalls = []; attachCalls = 0; calls.length = 0; for (const k of Object.keys(lsStore)) delete lsStore[k]; });
afterEach(() => { mounted?.unmount(); mounted = null; });

describe('раздел «Действия» мобильной шторки «+» (M2-B2)', () => {
  it('на 360 есть четыре новых входа; без права — входа нет (личный чат, ребёнок)', async () => {
    // Проектный чат с git и скиллами: все четыре входа на месте
    render({ sessionId: 'm1', onToggleWorktree: () => {} });
    expect(await openPlus()).toBe(true);
    expect(q('[data-plus-phrases]')).toBeTruthy();
    expect(q('[data-plus-commands]')).toBeTruthy();
    expect(q('[data-plus-worktree]')).toBeTruthy();
    expect(q('[data-plus-customize]')).toBeTruthy();
    mounted?.unmount(); mounted = null;

    // Личный чат (нет onToggleWorktree) и нет скиллов: дерево и команды — без входа
    render({ sessionId: 'm2', skills: [] });
    await openPlus();
    expect(q('[data-plus-worktree]')).toBeNull();
    expect(q('[data-plus-commands]')).toBeNull();
    // Фразы и настройка — от прав не зависят
    expect(q('[data-plus-phrases]')).toBeTruthy();
    expect(q('[data-plus-customize]')).toBeTruthy();
    mounted?.unmount(); mounted = null;

    // Ребёнок: нижнего ряда нет вовсе — шторка «+» не открывается, переключений 0
    render({ sessionId: 'm3', childFeatures: ['text'], onToggleWorktree: () => {} });
    expect(q('[data-composer-row-plus]')).toBeNull();
  });

  it('«/» возвращает фокус и каретку к аргументу выбранного скилла', async () => {
    render({ sessionId: 'm4', onToggleWorktree: () => {} });
    await openPlus();
    await click(q('[data-plus-commands]')!);
    // Шторка закрыта, в поле «/», каталог скиллов открыт
    expect(q('[data-plus-attach]')).toBeNull();
    expect(field()).toBe('/');
    const item = q('[data-skill-item]');
    expect(item).toBeTruthy();
    await click(item!);
    // Выбор подставил «/my-skill » и вернул каретку за аргумент
    expect(field()).toBe('/my-skill ');
    expect(ta()._sel?.[0]).toBe('/my-skill '.length);
    // Ход не отправлен
    expect(sendCalls.length).toBe(0);
  });

  it('«@» выбирает адресата: подстановка @handle и каретка за подстановкой', async () => {
    render({ sessionId: 'm5' });
    await typeInto('@m');
    const item = q('[data-mention-item]');
    expect(item).toBeTruthy();
    expect((item!.textContent ?? '')).toContain('Марина');
    await click(item!);
    expect(field()).toBe('@marina ');
    expect(ta()._sel?.[0]).toBe('@marina '.length);
    expect(sendCalls.length).toBe(0);
  });

  it('правка фраз НЕ отправляет текст: черновик цел, отправки нет', async () => {
    render({ sessionId: 'm6' });
    await typeInto('черновик');
    await openPlus();
    await click(q('[data-plus-phrases]')!);
    // Попап фраз открыт; кнопка настройки набора — отдельная от отправки
    const editBtn = qa('button[title="Настроить фразы"]')[0];
    expect(editBtn).toBeTruthy();
    await click(editBtn);
    // Форма правки открыта, отправки не было, черновик в поле цел
    expect(qa('button').some(b => (b.textContent ?? '').trim() === 'Сохранить')).toBe(true);
    expect(sendCalls.length).toBe(0);
    expect(field()).toBe('черновик');
  });

  it('фраза с отправкой даёт РОВНО 1 вызов onSend, поле не сбрасывается', async () => {
    render({ sessionId: 'm7' });
    await typeInto('черновик');
    await openPlus();
    await click(q('[data-plus-phrases]')!);
    const phrase = qa('button').find(b => (b.textContent ?? '').trim() === 'продолжай');
    expect(phrase).toBeTruthy();
    await click(phrase!);
    expect(sendCalls).toEqual(['продолжай']);
    // Отправка мимо поля: черновик не тронут (контракт попапа, как у десктопа)
    expect(field()).toBe('черновик');
  });

  it('у включённого цикла точная подпись «Цикл включён»', async () => {
    render({
      sessionId: 'm8',
      onToggleWorkLoop: () => {},
      workLoop: { active: true, phase: 'working', iteration: 1, maxIterations: 3 },
    });
    await openPlus();
    const row = q('[data-plus-loop]');
    expect(row).toBeTruthy();
    expect((row!.textContent ?? '')).toContain('Цикл включён');
  });
});

describe('treeGate: переключение дерева', () => {
  it('личный чат, ребёнок, нет git или активный ход → 0 переключений', async () => {
    let toggles = 0;
    const on = () => { toggles += 1; };
    // Личный чат / нет git: обработчика нет — входа нет
    render({ sessionId: 't1' });
    await openPlus();
    expect(q('[data-plus-worktree]')).toBeNull();
    expect(toggles).toBe(0);

    // Ребёнок: ни нижнего ряда, ни шторки
    mounted?.unmount(); mounted = null;
    render({ sessionId: 't2', childFeatures: ['text'], onToggleWorktree: on });
    expect(q('[data-composer-row-plus]')).toBeNull();
    expect(toggles).toBe(0);

    // Активный ход: вход есть, но строка выключена с причиной — тап ничего не зовёт
    mounted?.unmount(); mounted = null;
    render({ sessionId: 't3', isGenerating: true, onToggleWorktree: on });
    await openPlus();
    const row = q('[data-plus-worktree]');
    expect(row).toBeTruthy();
    expect(row!.hasAttribute('disabled')).toBe(true);
    expect((row!.textContent ?? '')).toContain('Пока идёт ход');
    await click(row!);
    expect(toggles).toBe(0);
  });

  it('доступный проект: одно переключение на направление, только после подтверждения', async () => {
    let toggles = 0;
    const on = () => { toggles += 1; };
    render({ sessionId: 't4', onToggleWorktree: on });
    await openPlus();
    await click(q('[data-plus-worktree]')!);
    // До подтверждения — ни одного вызова; диалог обещает перенос
    expect(toggles).toBe(0);
    expect(confirmBtn('Перенести')).toBeTruthy();
    await click(confirmBtn('Перенести')!);
    expect(toggles).toBe(1);

    // Второе направление (чат уже в дереве): подтверждение «Вернуть» — снова 1 вызов
    rerender({ sessionId: 't4', onToggleWorktree: on, worktreeBranch: 'feat/x' });
    await openPlus();
    const row = q('[data-plus-worktree]');
    expect((row!.textContent ?? '')).toContain('Включено · feat/x');
    await click(row!);
    expect(toggles).toBe(1); // до подтверждения по-прежнему 1
    expect(confirmBtn('Вернуть')).toBeTruthy();
    await click(confirmBtn('Вернуть')!);
    expect(toggles).toBe(2);
  });
});

describe('plusRace: конкурентность переключения', () => {
  it('двойное подтверждение в полёте первого запроса даёт 1 вызов', async () => {
    let toggles = 0;
    const gate = deferred();
    const on = () => { toggles += 1; return gate.promise; };
    render({ sessionId: 'r1', onToggleWorktree: on });
    await openPlus();
    await click(q('[data-plus-worktree]')!);
    await click(confirmBtn('Перенести')!);
    expect(toggles).toBe(1);
    // Первое подтверждение ещё в полёте: шторка и диалог открываются снова,
    // но второй тап отклоняется замком
    await openPlus();
    await click(q('[data-plus-worktree]')!);
    await click(confirmBtn('Перенести')!);
    expect(toggles).toBe(1);
    gate.resolve();
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  });

  it('поздний ответ A в B: 0 изменений в чате B, его переключение работает', async () => {
    let togglesA = 0;
    let togglesB = 0;
    const gateA = deferred();
    render({
      sessionId: 'A',
      onToggleWorktree: () => { togglesA += 1; return gateA.promise; },
    });
    await openPlus();
    await click(q('[data-plus-worktree]')!);
    await click(confirmBtn('Перенести')!);
    expect(togglesA).toBe(1);
    // Смена чата: B не наследует замок A — строка активна, подпись своя,
    // и переключение в B проходит, пока запрос A ещё в полёте
    rerender({
      sessionId: 'B',
      onToggleWorktree: () => { togglesB += 1; return Promise.resolve(); },
    });
    await openPlus();
    const rowB = q('[data-plus-worktree]');
    expect(rowB!.hasAttribute('disabled')).toBe(false);
    expect((rowB!.textContent ?? '')).toContain('Чат в изолированном git worktree');
    await click(rowB);
    await click(confirmBtn('Перенести')!);
    expect(togglesB).toBe(1);
    expect(togglesA).toBe(1);
    // Поздний ответ A приходит, пока человек в B: состояние B не меняется
    gateA.resolve();
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(calls.length).toBe(0); // ни тостов, ни отказов от чужого чата
    await openPlus();
    expect((q('[data-plus-worktree]')!.textContent ?? '')).toContain('Чат в изолированном git worktree');
  });

  it('отказ: тост, черновик цел, замок снят — повторное подтверждение проходит', async () => {
    let toggles = 0;
    const gate = deferred();
    const on = () => { toggles += 1; return gate.promise; };
    render({ sessionId: 'r2', onToggleWorktree: on });
    await typeInto('важный черновик');
    await openPlus();
    await click(q('[data-plus-worktree]')!);
    await click(confirmBtn('Перенести')!);
    // Отказ без необработанного исключения: тост и сохранённый ввод
    await act(async () => {
      gate.reject(new Error('нет сети'));
      await new Promise(r => setTimeout(r, 0));
    });
    expect(calls.filter(c => c.startsWith('toast:Не удалось переключить дерево'))).toHaveLength(1);
    expect(field()).toBe('важный черновик');
    // Замок снят: строка снова активна, повторное подтверждение — второй вызов
    await openPlus();
    const row = q('[data-plus-worktree]');
    expect(row!.hasAttribute('disabled')).toBe(false);
    const gate2 = deferred();
    rerender({ sessionId: 'r2', onToggleWorktree: () => { toggles += 1; return gate2.promise; } });
    await openPlus();
    await click(q('[data-plus-worktree]')!);
    await click(confirmBtn('Перенести')!);
    expect(toggles).toBe(2);
    gate2.resolve();
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  });
});

describe('мобильная настройка кнопок (M2-B2)', () => {
  it('скрытие и перестановка переживают повторное открытие; порядок из стора', async () => {
    // Настройка из стора: команды скрыты, порядок — дерево раньше фраз
    lsStore['cc_mobile_composer_actions'] = JSON.stringify({ hidden: ['commands'], order: ['worktree', 'phrases'] });
    render({ sessionId: 'c1', onToggleWorktree: () => {} });
    await openPlus();
    let labels = qa('[data-plus-phrases], [data-plus-commands], [data-plus-worktree]');
    expect(labels.map(el => el.getAttribute('data-plus-worktree') !== null ? 'worktree'
      : el.getAttribute('data-plus-phrases') !== null ? 'phrases' : 'commands')).toEqual(['worktree', 'phrases']);
    expect(q('[data-plus-commands]')).toBeNull();
    // Повторное открытие — та же картина (стор, не состояние сессии)
    q('[aria-label="Закрыть"]')?.click();
    await act(async () => {});
    await openPlus();
    labels = qa('[data-plus-phrases], [data-plus-worktree]');
    expect(labels.length).toBe(2);
    expect(q('[data-plus-commands]')).toBeNull();
  });

  it('скрытие через шторку настройки; команда остаётся в полном списке и в каталоге «/»', async () => {
    render({ sessionId: 'c2', onToggleWorktree: () => {} });
    await openPlus();
    await click(q('[data-plus-customize]')!);
    // Полный список виден независимо от скрытия: все три ключа на месте
    for (const k of MOBILE_ACTION_KEYS) {
      expect(q(`[data-mc-row="${k}"]`)).toBeTruthy();
    }
    // Скрыть «Команды»
    const hide = qa('button[title="Скрыть «Команды»"]')[0];
    expect(hide).toBeTruthy();
    await click(hide);
    // В том же полном списке команда осталась — в блоке «Скрытые»
    expect(q('[data-mc-row="commands"]')).toBeTruthy();
    // Закрываем настройку и шторку «+»: в разделе «Действия» команды нет
    mounted?.unmount(); mounted = null;
    render({ sessionId: 'c2', onToggleWorktree: () => {} });
    await openPlus();
    expect(q('[data-plus-commands]')).toBeNull();
    expect(q('[data-plus-phrases]')).toBeTruthy();
    // Каталог команд через «/» от настройки не зависит: «/» открывает полный список
    await typeInto('/');
    expect(q('[data-skill-item]')).toBeTruthy();
  });

  it('перестановка через шторку настройки меняет порядок раздела «Действия»', async () => {
    render({ sessionId: 'c3', onToggleWorktree: () => {} });
    await openPlus();
    await click(q('[data-plus-customize]')!);
    // Дефолт: phrases, commands, worktree. Опускаем «Быстрые фразы» на одну позицию
    const down = qa('button[title="Ниже: Быстрые фразы"]')[0];
    expect(down).toBeTruthy();
    await click(down);
    mounted?.unmount(); mounted = null;
    render({ sessionId: 'c3', onToggleWorktree: () => {} });
    await openPlus();
    const rows = qa('[data-plus-phrases], [data-plus-commands], [data-plus-worktree]');
    const keys = rows.map(el => doc.body.contains(el)
      ? (el.hasAttribute('data-plus-phrases') ? 'phrases' : el.hasAttribute('data-plus-commands') ? 'commands' : 'worktree')
      : '?');
    expect(keys).toEqual(['commands', 'phrases', 'worktree']);
  });

  it('десктоп при 1280: порядок кнопок не изменился мобильной настройкой', async () => {
    // Мобильный стор заполнен «мусором» под десктоп — он не должен на него влиять
    lsStore['cc_mobile_composer_actions'] = JSON.stringify({ hidden: ['commands', 'phrases', 'worktree'], order: ['worktree'] });
    const onToggleWorktree = () => {};
    mounted = createRoot(doc.getElementById('root')!);
    act(() => {
      mounted!.render(createElement(Composer, {
        onSend: (t: string) => { sendCalls.push(t); },
        onStop: () => {}, onAttach: () => {},
        isGenerating: false, mode: 'default', onModeChange: () => {},
        attachments: [], skills: SKILLS, personas: PERSONAS,
        model: 'sonnet', onModelChange: () => {},
        isMobile: false,
        sessionId: 'd1',
        onToggleWorkLoop: () => {},
        onToggleWorktree,
      }));
    });
    // Полоса широкая (1280) — «⋯» содержит ВЕСЬ ряд; порядок строк фиксирован:
    // Прикрепить → скилл → цикл → дерево → обсуждение
    const more = qa('button[title="Ещё"]')[0];
    expect(more).toBeTruthy();
    await click(more);
    const menu = q('[role="menu"]')!;
    const items = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], button'))
      .map(el => (el.textContent ?? '').trim());
    const order = ['Прикрепить файл', 'Вставить скилл', 'Цикл «до готово»', 'Отдельное дерево', 'Обсудить с командой'];
    let cursor = -1;
    for (const title of order) {
      // У строк может стоять префикс-иконка (у скилла — «/»), порядок ловит includes
      const idx = items.findIndex((t, i) => i > cursor && t.includes(title));
      expect(idx, `строка «${title}» в меню «⋯»: ${JSON.stringify(items.slice(0, 14))}`).toBeGreaterThan(cursor);
      cursor = idx;
    }
    // И мобильные ключи в десктопный стор не попали
    expect(lsStore['cc_composer_hidden']).toBeUndefined();
  });
});