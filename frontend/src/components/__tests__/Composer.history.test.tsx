// Ф1: листание отправленных запросов в композере (↑/↓ с края поля).
// Здесь — поведение самого Composer: старт/ход/выход просмотра, сохранение черновика,
// догрузка одной страницы и её поздний приход, невмешательство в нативные стрелки.
// Фильтр истории (что попадает в userHistory) — на реальной ленте, в
// ChatPanel.composerHistory.test.tsx: там источник — items из useSession.
// Окружение — node + linkedom, шимы те же, что в Composer.plusMenu.test.tsx.
// Selection API в linkedom нет — шим на прототипе (selectionStart/End/setSelectionRange):
// без него нельзя ни задать каретку, ни проверить «у края поля».
// Soft-wrap в linkedom не layout-ится: высота не мерится, и компонент уходит на
// консервативный фолбэк по явным \n; сама ветка измерения проверяется напрямую
// на чистой caretVisualLines с подставным measure.

import { describe, it, expect, vi, afterEach } from 'vitest';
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
// (на это опирается updateSkillDropdown: он резолвит слово под курсором)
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
// lineHeight не резолвится (пусто) → caretLinesNow уходит на фолбэк по явным \n
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => lsStore[k] ?? null, setItem: (k: string, v: string) => { lsStore[k] = v; }, removeItem: (k: string) => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('ResizeObserver', class {
  observe() {} unobserve() {} disconnect() {}
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

vi.mock('../../lib/toast', () => ({ showToast: () => {} }));
vi.mock('../../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));
// Диктовка: мок отдаёт наружу onResult реального компонента — тест может «продиктовать»
// текст в поле мимо onChange (тот же путь, что у useVoiceInput в живом композере)
const voiceRef = vi.hoisted(() => ({ fn: null as ((c: string) => void) | null }));
vi.mock('../../hooks/useVoiceInput', () => ({
  useVoiceInput: (opts: { onResult?: (c: string) => void }) => {
    voiceRef.fn = opts.onResult ?? null;
    return { hasSpeech: true, isListening: false, recSeconds: 0, startMic: () => {}, stopMic: () => {} };
  },
}));
vi.mock('../../hooks/useHandsFree', () => ({
  useHandsFree: () => ({
    phase: 'off', active: false, buffer: '', barren: 0, warned: false, seq: 0,
    start: () => {}, stop: () => {}, abort: () => {},
  }),
}));
vi.mock('../../hooks/useMicLevel', () => ({ useMicLevel: () => ({ reportMicDead: () => {}, reportCycleEnd: () => {}, reportEngineHeard: () => {}, reportCycleStart: () => {} }) }));

const { Composer, caretVisualLines } = await import('../Composer');
const { getDraft } = await import('../../lib/drafts');

const SKILLS = [{ name: 'my-skill', description: 'тестовый скилл', argumentHint: '', filePath: 'x.md' }];
const PERSONAS = [{ id: 'p1', handle: 'marina', name: 'Марина' }] as unknown as Parameters<typeof Composer>[0]['personas'];

// Состояние догрузки — управляемое: тест сам решает, в полёте запрос или уже нет
const flags = { canLoadEarlier: false, isLoadingEarlier: false };
let loadEarlierCalls = 0;
let sendCalls: string[] = [];

type Props = Parameters<typeof Composer>[0];
let mounted: ReturnType<typeof createRoot> | null = null;

// render — повторный рендер ТОГО ЖЕ экземпляра (смена флагов/истории родителем):
// состояние текста сохраняется, как у живого композера.
// freshRender — новый экземпляр: новый сценарий начинается с чистого состояния
// (в ChatPanel это было бы key={session.id})
function render(props: Partial<Props> & { sessionId: string }) {
  const root = mounted ?? createRoot(doc.getElementById('root')!);
  mounted = root;
  act(() => {
    root.render(createElement(Composer, {
      onSend: (t: string) => { sendCalls.push(t); },
      onStop: () => {},
      onAttach: () => {},
      isGenerating: false,
      mode: 'default',
      onModeChange: () => {},
      attachments: [],
      skills: SKILLS,
      personas: PERSONAS,
      model: 'sonnet', onModelChange: () => {},
      canLoadEarlier: flags.canLoadEarlier,
      isLoadingEarlier: flags.isLoadingEarlier,
      onLoadEarlier: () => { loadEarlierCalls += 1; return Promise.resolve(); },
      ...props,
    }));
  });
  return root;
}

function freshRender(props: Partial<Props> & { sessionId: string }) {
  mounted?.unmount();
  mounted = null;
  return render(props);
}

const ta = () => doc.querySelector('textarea') as unknown as {
  value: string; dispatchEvent: (e: unknown) => void;
  _sel?: [number, number];
};

// Ввод — через сеттер прототипа (value-tracker React), как в Composer.childFeatures.test.tsx
async function typeInto(value: string) {
  const el = ta();
  const desc = Object.getOwnPropertyDescriptor((win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else (el as unknown as { value: string }).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Каретка в pos (и в end, если задан — это выделение)
function setCaret(pos: number, end?: number) { ta()._sel = [pos, end ?? pos]; }

// keydown по полю; возвращает event — по defaultPrevented видно, перехватил ли Composer
async function press(key: string, mods: { shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean; composing?: boolean } = {}) {
  const ev = new win.Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(ev, {
    key, shiftKey: !!mods.shift, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, metaKey: !!mods.meta,
    isComposing: !!mods.composing,
  });
  await act(async () => { ta().dispatchEvent(ev); });
  // showHistoryText ставит каретку через setTimeout(0) — флешим таймер, иначе
  // следующая проверка каретки читала бы старую позицию
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return ev;
}

const field = () => ta().value;

afterEach(() => {
  mounted?.unmount(); mounted = null;
  loadEarlierCalls = 0; sendCalls = [];
  flags.canLoadEarlier = false; flags.isLoadingEarlier = false;
  for (const k of Object.keys(lsStore)) delete lsStore[k];
});

describe('Ф1: ↑/↓ листание отправленных запросов', () => {
  it('↑ с верхней строки начинает просмотр с новейшего и идёт к старым; ↓ ведёт к новым; за новейшим — исходный черновик', async () => {
    freshRender({ sessionId: 'h-1', userHistory: ['запрос-1', 'запрос-2', 'запрос-3'] });
    await typeInto('мой черновик');
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe('запрос-3');
    await press('ArrowUp');
    expect(field()).toBe('запрос-2');
    await press('ArrowDown');
    expect(field()).toBe('запрос-3');
    await press('ArrowDown');
    expect(field()).toBe('мой черновик');
    // Черновик всё это время оставался черновиком: просмотренные тексты в него не записаны
    expect(getDraft('h-1')).toBe('мой черновик');
  });

  it('пустое поле: ↑ даёт запросы, ↓ за новейшим завершает просмотр (пустой черновик)', async () => {
    freshRender({ sessionId: 'h-2', userHistory: ['запрос-1', 'запрос-2'] });
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe('запрос-2');
    await press('ArrowUp');
    expect(field()).toBe('запрос-1');
    await press('ArrowDown'); // к следующему newer
    expect(field()).toBe('запрос-2');
    const ev = await press('ArrowDown'); // за новейшим — выход к пустому черновику
    expect(field()).toBe('');
    expect(ev.defaultPrevented).toBe(true); // просмотр закончен перехватом
    const ev2 = await press('ArrowDown'); // вне просмотра — нативное поведение поля
    expect(ev2.defaultPrevented).toBe(false);
  });

  it('↑ на старейшем не очищает поле и просит ровно одну страницу; в полёте повторные ↑ не дублируют', async () => {
    flags.canLoadEarlier = true;
    freshRender({ sessionId: 'h-3', userHistory: ['A1'] });
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe('A1');
    await press('ArrowUp');
    expect(field()).toBe('A1'); // поле не очищается
    expect(loadEarlierCalls).toBe(1);
    flags.isLoadingEarlier = true;
    render({ sessionId: 'h-3', userHistory: ['A1'] });
    await press('ArrowUp');
    await press('ArrowUp');
    expect(loadEarlierCalls).toBe(1); // в полёте — ни одного дубля
  });

  it('отказ (страница не пришла) сохраняет текст и позицию; следующий ↑ спрашивает заново', async () => {
    flags.canLoadEarlier = true;
    freshRender({ sessionId: 'h-4', userHistory: ['A1'] });
    setCaret(0);
    await press('ArrowUp');
    await press('ArrowUp');
    expect(loadEarlierCalls).toBe(1);
    flags.isLoadingEarlier = false; // отказ: ничего не пришло
    render({ sessionId: 'h-4', userHistory: ['A1'] });
    await press('ArrowUp');
    expect(field()).toBe('A1'); // текст и позиция целы
    expect(loadEarlierCalls).toBe(2); // повтор разрешён
  });

  it('поздняя страница сдвигает позицию, но не поле; после нового ввода — тем более не трогает', async () => {
    flags.canLoadEarlier = true;
    freshRender({ sessionId: 'h-5', userHistory: ['A1'] });
    setCaret(0);
    await press('ArrowUp');
    await press('ArrowUp'); // запрос страницы в полёте
    expect(loadEarlierCalls).toBe(1);
    // Ответ пришёл, пока человек набирал новое: поле изменилось за время полёта
    await typeInto('новое сообщение');
    flags.isLoadingEarlier = false;
    render({ sessionId: 'h-5', userHistory: ['0-старый', 'A1'] });
    expect(field()).toBe('новое сообщение'); // поздняя страница не затерла ввод
    // И когда поле не менялось — сдвиг есть, поле то же: продолжение с нового старейшего
    freshRender({ sessionId: 'h-5b', userHistory: ['A1'] });
    setCaret(0);
    await press('ArrowUp');
    await press('ArrowUp');
    flags.isLoadingEarlier = false;
    render({ sessionId: 'h-5b', userHistory: ['0-старый', 'A1'] });
    expect(field()).toBe('A1'); // поле не тронуто
    await press('ArrowUp');
    expect(field()).toBe('0-старый'); // позиция сдвинута на пришедшую страницу
  });

  it('поле изменилось мимо ввода (диктовка) во время полёта: сдвиг не применяется, continued view остаётся на своём тексте', async () => {
    // Диктовка пишет в поле мимо onChange (useVoiceInput.onResult) и не снимает просмотр.
    // Если бы сдвиг применялся без проверки актуальности, ↓ после такой диктовки ушёл бы
    // на позицию пришедшей страницы ('0-старый') вместо текста, который человек смотрел
    // до запроса ('A1'). Мутация «убрать проверку актуальности догрузки» краснит ровно
    // эту строку.
    flags.canLoadEarlier = true;
    freshRender({ sessionId: 'h-5c', userHistory: ['A1'] });
    setCaret(0);
    await press('ArrowUp'); // просмотр: 'A1' (он и есть старейший)
    await press('ArrowUp'); // запрос страницы в полёте
    expect(loadEarlierCalls).toBe(1);
    expect(voiceRef.fn).toBeTruthy();
    await act(async () => { voiceRef.fn!('продиктованное'); }); // поле изменилось за время полёта
    expect(field()).toBe('A1 продиктованное'); // диктовка дописывает к тому, что в поле
    flags.isLoadingEarlier = false;
    render({ sessionId: 'h-5c', userHistory: ['0-старый', 'A1'] }); // страница пришла
    await press('ArrowDown'); // позиция не сдвинута: ↓ ведёт к тексту, который смотрели (index 0→1)
    expect(field()).toBe('A1');
    await press('ArrowDown'); // за ним — выход к черновику (пустому)
    expect(field()).toBe('');
  });

  it('отправка завершает просмотр: следующий ↑ начинает заново с новейшего', async () => {
    freshRender({ sessionId: 'h-6', userHistory: ['запрос-1', 'запрос-2'] });
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe('запрос-2');
    await press('Enter'); // десктопный Enter — отправка того, что в поле
    expect(sendCalls).toEqual(['запрос-2']);
    expect(field()).toBe('');
    await press('ArrowDown'); // вне просмотра — нативное поведение
    expect(field()).toBe('');
    await press('ArrowUp'); // новый просмотр — с начала, с новейшего
    expect(field()).toBe('запрос-2');
  });

  it('не перехватывает: внутри текста, при выделении, с модификаторами, в IME; без истории и на мобиле', async () => {
    freshRender({ sessionId: 'h-7', userHistory: ['запрос-1'] });
    await typeInto('строка1\nстрока2');
    setCaret(8); // середина второй логической строки
    const ev1 = await press('ArrowUp');
    expect(ev1.defaultPrevented).toBe(false);
    expect(field()).toBe('строка1\nстрока2');
    const ev1d = await press('ArrowDown');
    expect(ev1d.defaultPrevented).toBe(false);
    setCaret(0, 3); // выделение на верхней строке
    const ev2 = await press('ArrowUp');
    expect(ev2.defaultPrevented).toBe(false);
    setCaret(0);
    const ev3 = await press('ArrowUp', { shift: true });
    expect(ev3.defaultPrevented).toBe(false);
    const ev4 = await press('ArrowUp', { ctrl: true });
    expect(ev4.defaultPrevented).toBe(false);
    const ev5 = await press('ArrowUp', { alt: true });
    expect(ev5.defaultPrevented).toBe(false);
    const ev6 = await press('ArrowUp', { meta: true });
    expect(ev6.defaultPrevented).toBe(false);
    const ev7 = await press('ArrowUp', { composing: true }); // IME: стрелки принадлежат составлению
    expect(ev7.defaultPrevented).toBe(false);
    expect(field()).toBe('строка1\nстрока2'); // ни один случай не изменил поле
  });

  it('без истории (пусто/нет пропа) и на мобиле — листания нет', async () => {
    freshRender({ sessionId: 'h-8' });
    const ev = await press('ArrowUp');
    expect(ev.defaultPrevented).toBe(false);
    freshRender({ sessionId: 'h-9', userHistory: [] });
    const ev2 = await press('ArrowUp');
    expect(ev2.defaultPrevented).toBe(false);
    freshRender({ sessionId: 'h-10', userHistory: ['запрос-1'], isMobile: true });
    const ev3 = await press('ArrowUp');
    expect(ev3.defaultPrevented).toBe(false);
    expect(field()).toBe('');
  });

  it('при открытых меню @ и / стрелки остаются меню: композер не начинает просмотр', async () => {
    // При открытом меню сам дропдаун preventDefault-ит стрелки (capture на document) —
    // маркер невмешательства композера не defaultPrevented, а поле: если бы композер
    // начал просмотр, в поле был бы текст истории, а не набираемое слово
    freshRender({ sessionId: 'h-11', userHistory: ['запрос-1'] });
    await typeInto('/my-s');
    expect(doc.querySelectorAll('[data-skill-item]').length).toBeGreaterThan(0);
    await press('ArrowUp');
    expect(field()).toBe('/my-s');
    await typeInto('@mar');
    expect(doc.querySelectorAll('[data-mention-item]').length).toBeGreaterThan(0);
    await press('ArrowDown');
    expect(field()).toBe('@mar');
    // после закрытия меню (слово больше не @/) — листание работает как обычно
    await typeInto('после меню');
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe('запрос-1');
  });

  it('многострочный запрос в просмотре: ↑ с нижней строки и ↓ из середины — нативная каретка, просмотр жив', async () => {
    // Репро П.3/П.4 финала: после подстановки многострочного запроса каретка — в его
    // конце (нижняя визуальная строка), и ↑ больше НЕ должен перелистывать запись.
    // В linkedom высоты не мерятся: многострочность задаём явными \n — фолбэк по ним
    // честен. Само движение каретки браузером — на повторном финале (Playwright);
    // здесь — что событие не отменено и значение поля не изменилось
    const multi = 'многострочный\nзапрос-2\nхвост';
    freshRender({ sessionId: 'h-14', userHistory: ['запрос-1', multi] });
    await typeInto('мой черновик');
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe(multi); // вошли в просмотр; каретка — в конце (нижняя строка)
    // П.3: ↑ ещё раз с нижней визуальной строки — не листание: событие не отменено,
    // запрос не меняется, черновик не возвращается
    const evUp = await press('ArrowUp');
    expect(evUp.defaultPrevented).toBe(false);
    expect(field()).toBe(multi);
    // П.4: каретка в середине подставленного текста (вторая строка), ↓ — тоже нативно
    setCaret(15);
    const evDown = await press('ArrowDown');
    expect(evDown.defaultPrevented).toBe(false);
    expect(field()).toBe(multi);
    // Просмотр не отменён этими стрелками: ↑ с верхней строки продолжает его — к старому
    setCaret(0);
    await press('ArrowUp');
    expect(field()).toBe('запрос-1');
    // ↓ с нижней строки продолжает к новым; за новейшим — черновик (сохранённые переходы)
    setCaret(8);
    await press('ArrowDown');
    expect(field()).toBe(multi);
    setCaret(multi.length);
    await press('ArrowDown');
    expect(field()).toBe('мой черновик');
    expect(getDraft('h-14')).toBe('мой черновик');
  });

  it('Enter, Shift+Enter и подсказка — прежнее поведение (листание их не трогает)', async () => {
    freshRender({ sessionId: 'h-12', userHistory: ['запрос-1'] });
    await typeInto('a\nb');
    const ev = await press('Enter', { shift: true });
    expect(ev.defaultPrevented).toBe(false); // Shift+Enter — перенос строки, не отправка
    expect(sendCalls).toEqual([]);
    // Подсказка при пустом поле: → принимает её (ветка suggestion до листания не доходит
    // по ключам; проверяем, что → по-прежнему принимает)
    freshRender({ sessionId: 'h-13', userHistory: ['запрос-1'], promptSuggestion: 'подсказка' });
    const ev2 = await press('ArrowRight');
    expect(ev2.defaultPrevented).toBe(true);
    expect(field()).toBe('подсказка');
  });
});

describe('Ф1: визуальные строки каретки (чистая часть, с подставным измерением)', () => {
  // measure: строка «переносится» на пробеле — текст с пробелом считается двухстрочным
  const wrapAtSpace = (t: string) => (t.includes(' ') ? 44 : 22);
  const LH = 22;

  it('soft-wrap: каретка на первой визуальной строке — верх; после переноса — уже нет', () => {
    // 'AAAA ' + 'BBBB' влезает в одну строку только до переноса; каретка в 4 — конец
    // первой визуальной строки: верх есть, низа нет
    expect(caretVisualLines('AAAA BBBB', 4, wrapAtSpace, LH)).toEqual({ first: true, last: false });
    // каретка в 5 — после переноса, на второй (последней) визуальной строке
    expect(caretVisualLines('AAAA BBBB', 5, wrapAtSpace, LH)).toEqual({ first: false, last: true });
    // каретка в конце текста — последний визуальный ряд
    expect(caretVisualLines('AAAA BBBB', 8, wrapAtSpace, LH)).toEqual({ first: false, last: true });
  });

  it('без измерения (среды без layout) — консервативный фолбэк по явным \\n', () => {
    const noMeasure = () => NaN;
    expect(caretVisualLines('a\nb', 0, noMeasure, LH)).toEqual({ first: true, last: false });
    expect(caretVisualLines('a\nb', 2, noMeasure, LH)).toEqual({ first: false, last: true });
    expect(caretVisualLines('a\nb', 3, noMeasure, LH)).toEqual({ first: false, last: true });
    // Пустое поле — одна строка: и верх, и низ
    expect(caretVisualLines('', 0, noMeasure, LH)).toEqual({ first: true, last: true });
  });
});
