// Хв-2 (фича b1bbcf43, stepRef Хв): префилл не стирает черновик.
// Инвариант: набранный пользователем текст в поле не пропадает ни при префилле
// по событию cc-compose-prefill, ни при подборе затравки cc_pending_chat_prompt
// на маунте — реплика ложится ПОСЛЕ черновика, но не выбрасывает его
// (ревью R-Хв, MAJOR-1). Хвосты R-Хв-2: повторная одна и та же затравка не
// дублируется (кейс г), черновик из одних пробелов не даёт висячего разделителя
// (кейс д), на маунте фокус не поднимается (кейс е).
// Плюс фокус поля по событию — спека screens-chat.md:199 требует «фокус в
// композере» (M4 ревью: снятие .focus() не краснило ни один тест).
// Хв-4 (вердикт R-Хв-3, major): дедуп по содержимому поля, а не по ref прошлой
// затравки — кейсы (ж) «стёр поле → та же затравка снова легла» (минор из
// вердикта: кейс (г) не покрывал «стёр — вернуть»), (з) «фокус всегда, включая
// подавленный дубль», (и) «смена чата сбрасывает условия дедупа».
// Окружение — node + linkedom, шимы те же, что в Composer.history.test.tsx.
// Мутации: setText(pending) вместо сложения → кейсы (а) и (б) красные;
// снятие .focus() → кейс (в) красный; снятие дедупа → (г); prev вместо
// prev.trim() → (д); consume(false) → consume(true) → (е); возврат к
// ref-дедупу (pending === lastPrefillRef → return) → (ж) и (з) красные;
// дедуп-состояние на уровне модуля (общее для маунтов) → (ж), (з) и (и) красные.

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
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => lsStore[k] ?? null, setItem: (k: string, v: string) => { lsStore[k] = v; }, removeItem: (k: string) => {} });
// sessionStorage — Map-стор: кейс (б) сеет черновик в cc_chat_drafts ДО импорта
// drafts (модуль читает его при загрузке), кейсы (а)/(в) кладут затравку по ходу
const ssStore = new Map<string, string>([
  ['cc_chat_drafts', JSON.stringify({ 'prefill-b': 'мой черновик' })],
]);
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => ssStore.get(k) ?? null,
  setItem: (k: string, v: string) => { ssStore.set(k, v); },
  removeItem: (k: string) => { ssStore.delete(k); },
});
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

const { Composer } = await import('../Composer');

const SKILLS = [{ name: 'my-skill', description: 'тестовый скилл', argumentHint: '', filePath: 'x.md' }];
const PERSONAS = [{ id: 'p1', handle: 'marina', name: 'Марина' }] as unknown as Parameters<typeof Composer>[0]['personas'];

type Props = Parameters<typeof Composer>[0];
let mounted: ReturnType<typeof createRoot> | null = null;

function freshRender(props: Partial<Props> & { sessionId: string }) {
  mounted?.unmount();
  mounted = null;
  const root = createRoot(doc.getElementById('root')!);
  mounted = root;
  act(() => {
    root.render(createElement(Composer, {
      onSend: () => {},
      onStop: () => {},
      onAttach: () => {},
      isGenerating: false,
      mode: 'default',
      onModeChange: () => {},
      attachments: [],
      skills: SKILLS,
      personas: PERSONAS,
      model: 'sonnet', onModelChange: () => {},
      ...props,
    }));
  });
  return root;
}

const ta = () => doc.querySelector('textarea') as unknown as { value: string; dispatchEvent: (e: unknown) => void };

// Ввод — через сеттер прототипа (value-tracker React), как в Composer.history.test.tsx
async function typeInto(value: string) {
  const el = ta();
  const desc = Object.getOwnPropertyDescriptor((win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, value); else (el as unknown as { value: string }).value = value;
  await act(async () => { el.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

const field = () => ta().value;

afterEach(() => {
  mounted?.unmount(); mounted = null;
  for (const k of Object.keys(lsStore)) delete lsStore[k];
  ssStore.clear();
});

describe('Хв-2: префилл не стирает черновик', () => {
  it('(а) набранный текст + cc-compose-prefill: набранное на месте, реплика ложится следом', async () => {
    freshRender({ sessionId: 'prefill-a' });
    await typeInto('мой текст');
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «setText(pending)» (замена вместо сложения) краснит первую строку:
    // набранное стёрлось бы, в поле осталась бы только реплика
    expect(field().startsWith('мой текст'), 'набранное не стёрто префиллом').toBe(true);
    expect(field(), 'реплика не потерялась: легла следом').toContain('Поправь план: ');
  });

  it('(б) черновик в cc_chat_drafts + затравка при mount: черновик на месте, затравка следом', async () => {
    // Черновик 'prefill-b' загружен модулем drafts из cc_chat_drafts при импорте;
    // затравка кладётся в sessionStorage до маунта — consume(false) на mount
    ssStore.set('cc_pending_chat_prompt', 'затравка-б');
    freshRender({ sessionId: 'prefill-b' });
    // Мутация «setText(pending)» на mount-ветке краснит первую строку:
    // сохранённый черновик чата затёрся бы затравкой
    expect(field().startsWith('мой черновик'), 'черновик чата не затёрт затравкой').toBe(true);
    expect(field(), 'затравка не потерялась: легла следом').toContain('затравка-б');
  });

  it('(в) по событию cc-compose-prefill поле получает фокус (спека screens-chat.md:199)', async () => {
    freshRender({ sessionId: 'prefill-c' });
    const el = ta();
    const spy = vi.spyOn(el, 'focus');
    ssStore.set('cc_pending_chat_prompt', 'затравка-в');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «убрать .focus()» краснит: событие обязано поднимать фокус в композере
    expect(spy, 'фокус поля по событию').toHaveBeenCalled();
  });

  it('(г) повторная одна и та же затравка: в поле одна реплика, без разделителей', async () => {
    freshRender({ sessionId: 'prefill-g' });
    // Два события cc-compose-prefill с одинаковым pending — сценарий «Поправь план»
    // → «Поправь план» из PlanReviewView
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «снять дедуп по содержимому поля» краснит: поле стало бы
    // «Поправь план: \nПоправь план: » — вторая копия и висячий разделитель
    expect(field(), 'повторная затравка не дублируется').toBe('Поправь план: ');
  });

  it('(д) черновик из одних пробелов + префилл: без висячего разделителя', async () => {
    freshRender({ sessionId: 'prefill-d' });
    await typeInto('   ');
    ssStore.set('cc_pending_chat_prompt', 'затравка-д');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «prev вместо prev.trim()» краснит: поле стало бы «   \nзатравка-д» —
    // пробельный хвост с разделителем перед репликой. Гейт restore (trim) считает
    // такой черновик пустым — правило одно
    expect(field(), 'пробельный черновик не даёт разделитель').toBe('затравка-д');
  });

  it('(е) на маунте с затравкой: текст ложится, но фокус не поднимается', async () => {
    // Спека: на маунте клавиатура не поднимается сама собой — фокус только по событию
    const spy = vi.spyOn(win.HTMLElement.prototype, 'focus');
    ssStore.set('cc_pending_chat_prompt', 'затравка-е');
    freshRender({ sessionId: 'prefill-e' });
    expect(field(), 'затравка на маунте не потерялась').toContain('затравка-е');
    // Мутация «consume(false) → consume(true)» краснит: фокус поднялся бы на маунте
    expect(spy, 'на маунте фокуса нет').not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // Хв-4 (вердикт R-Хв-3): дедуп по содержимому поля, а не по ref прошлой затравки.
  // Ref-гард на последнем тексте терял затравку после стирания поля: ключ
  // cc_pending_chat_prompt уже снят, гард упирается в return — пользователь жмёт
  // кнопку и не получает ничего, без следа на экране.

  it('(ж) стёр поле → та же затравка снова → легла (дедуп по содержимому, не по ref)', async () => {
    freshRender({ sessionId: 'prefill-zh' });
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    expect(field(), 'первая затравка легла').toBe('Поправь план: ');
    // Пользователь стёр поле
    await typeInto('');
    expect(field(), 'поле стёрто').toBe('');
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «возврат к ref-дедупу» краснит: при pending === lastPrefillRef
    // consume делал бы ранний return — поле осталось бы пустым
    expect(field(), 'после стирания та же затравка снова ложится').toBe('Поправь план: ');
  });

  it('(з) фокус по событию всегда, включая подавленный дубль', async () => {
    freshRender({ sessionId: 'prefill-ii' });
    const el = ta();
    const spy = vi.spyOn(el, 'focus');
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «ранний return до focus» (ref-дедуп) краснит: второй клик не
    // поднимал бы фокус, хотя спека screens-chat.md:199 требует фокус по событию
    expect(spy, 'фокус поднят на оба события, дедуп его не пропускает').toHaveBeenCalledTimes(2);
  });

  it('(и) смена чата сбрасывает условия дедупа: та же затравка ложится в поле нового чата', async () => {
    freshRender({ sessionId: 'prefill-1' });
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    expect(field(), 'затравка легла в первый чат').toBe('Поправь план: ');
    // Смена чата = перемонтирование (key=session.id, ChatPanel): поле нового
    // чата — отдельный черновик, условия дедупа сбрасываются сами
    freshRender({ sessionId: 'prefill-2' });
    expect(field(), 'поле нового чата — его собственный черновик (пустой)').toBe('');
    ssStore.set('cc_pending_chat_prompt', 'Поправь план: ');
    await act(async () => { win.dispatchEvent(new win.Event('cc-compose-prefill')); });
    // Мутация «дедуп-состояние на уровне модуля» краснит: глобальный ref помнил бы
    // затравку первого чата и проглотил бы повтор в новом
    expect(field(), 'новый чат принимает ту же затравку').toBe('Поправь план: ');
  });
});