// M2-W2A (фича b1bbcf43): мобильный редактор звука. Проверяются по карточке:
//   rangeEdit — интервал 2–5 с на записи 10 с одинаково получается вводом времени и маркерами;
//     обработка (правка без ИИ) создаёт новую версию; обратный интервал — 0 запусков;
//   joinParts — склейка передаёт две выбранные версии в порядке выбора; с одной частью 0 склеек;
//   stemVoice — версия без основной дорожки открывает доступные стемы; выбор разрешённого голоса
//     пишет входы нити и не запускает обработку; при запрете 0 вызовов обработки;
//   notes — переход к нотам открывает просмотрщик выбранной версии;
//   saveAudio — из двух версий сохраняется указанная, в назначенную область по 1 записи, 0 в
//     соседнюю; исходник доступен и после склейки;
//   audioRace — два тапа → 1 операция; поздний A не переносится в B (поколение); смена области
//     отсекает поздний ответ; отказ сохраняет выделение и ввод, автоповторов нет.
//
// Окружение — node + linkedom (как в thread/__tests__/VersionBody.test): клики — el.click(),
// ввод — value + событие input. Транспорт (audioApi, voicesApi) — spy; просмотрщик нот тяжёл
// (Web Audio, PianoRoll) — заменён стабом, пишущим props в __seen.
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  // Мобильная раскладка: совпадает только max-width (useIsMobile → true, цели ≥40)
  matchMedia: (q: string) => ({
    matches: q.includes('max-width'),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// linkedom не несёт медиа-элемент: у <audio> нет play/pause/load — чистка плеера не должна падать
const elProto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
elProto.pause = () => {};
elProto.load = () => {};
elProto.play = () => Promise.resolve();
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
// Тосты кита диспатчат CustomEvent на window: чужой (node) класс linkedom не принимает —
// его dispatchEvent ставит eventPhase, а в node-событии это getter-only
vi.stubGlobal('CustomEvent', win.CustomEvent ?? win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Стаб просмотрщика нот: пишет props каждого рендера (fileName, variant) в __seen
vi.mock('../../../components/midi/MidiEditor', async () => {
  const { createElement } = await import('react');
  const seen: { fileName?: string; variant?: string }[] = [];
  return {
    MidiEditor: (props: { fileName?: string; variant?: string }) => {
      seen.push({ fileName: props.fileName, variant: props.variant });
      return createElement('div', { 'data-testid': `midi-${props.variant}` }, props.fileName ?? '');
    },
    __seen: seen,
  };
});

// react/react-dom грузятся ПОСЛЕ заглушек окружения — иначе event system захватывает
// не тот документ (так же устроен VersionBody.test)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { audioApi } = await import('../api');
const { voicesApi } = await import('../voices/api');
const { __applyThreads, __resetAudioStore, getSelection, getThreadsState, setSelection } = await import('../thread/threadStore');
const { __resetPeaksCache } = await import('../thread/serverPeaks');
const { __resetAudioOps, AudioEditorModal } = await import('./EditorModal');
type AudioThread = import('../api').AudioThread;
type AudioThreadVersion = import('../api').AudioThreadVersion;
type AudioDspVersion = import('../api').AudioDspVersion;
type MidiMock = { __seen: { fileName?: string; variant?: string }[] };

// ── Фикстуры ──

const peaks10 = { peaks: new Array<number>(240).fill(0.3), seconds: 10 };

const ver = (id: string, number: number, files: { role: string; path: string }[], extra: Partial<AudioThreadVersion> = {}): AudioThreadVersion =>
  ({ id, number, jobId: null, variant: null, baseVersionId: null, license: null, createdAt: '', files, ...extra });
const main = (p: string) => [{ role: 'main', path: p }];
const threadFixture = (versions: AudioThreadVersion[], current: string, settings: AudioThread['settings'] = null): AudioThread =>
  ({ id: 't1', file: 'audio/a.mp3', lineage: [], draftFolder: null, createdAt: '', versions, currentVersionId: current, launches: [], settings });

let revN = 3;
const st = (thread: AudioThread, patch: Partial<AudioThread> = {}) =>
  ({ focus: thread.id, revision: ++revN, threads: [{ ...thread, ...patch }] });

// ── Хелперы ──

const flush = () => new Promise<void>(r => { setTimeout(r, 0); });

const reactProps = (el: Element): Record<string, unknown> | null => {
  const key = Object.keys(el).find(k => k.startsWith('__reactProps$'));
  return key ? (el as unknown as Record<string, unknown>)[key] as Record<string, unknown> : null;
};

const $ = (sel: string): HTMLElement | null => doc.querySelector(sel);
const $$ = (sel: string): HTMLElement[] => Array.from(doc.querySelectorAll(sel));
const byTestId = (id: string) => $(`[data-testid="${id}"]`);
const byText = (text: string) => $$('button').find(b => (b.textContent ?? '').trim() === text) ?? null;

async function tap(el: HTMLElement | null, name: string) {
  expect(el, `${name}: элемент найден`).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); await flush(); });
}

// Ввод в controlled-поле: сеттер прототипа, а не el.value — React оборачивает
// аксессор экземпляра своим value-tracker (приём typeIn из LoginPageMobile.test)
async function type(input: HTMLInputElement | null, value: string) {
  expect(input, 'поле ввода найдено').toBeTruthy();
  const el = input as HTMLInputElement;
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  await act(async () => {
    if (desc?.set) desc.set.call(el, value); else el.value = value;
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    await flush();
  });
}

// Клик-перемотка по волне: позиция = clientX/ширина × длина (ширина захардкожена 100 px)
async function seekWave(el: HTMLElement | null, clientX: number) {
  expect(el, 'волна найдена').toBeTruthy();
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 100, bottom: 60, width: 100, height: 60, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const props = reactProps(el as HTMLElement);
  const down = props?.onPointerDown as ((e: unknown) => void) | undefined;
  const up = props?.onPointerUp as ((e: unknown) => void) | undefined;
  expect(down, 'у волны есть обработчик нажатия').toBeTruthy();
  const ev = { clientX, button: 0, pointerId: 1, currentTarget: el };
  await act(async () => { down!(ev); up?.(ev); await flush(); });
}

// Поля без подписи-атрибута: метка — первый дочерний div той же строки (NumRow/PieceField-Num)
const labelOf = (input: HTMLElement) => (input.parentElement?.parentElement?.firstElementChild?.textContent ?? '');

const roots: Root[] = [];
async function renderEditor(p: { projectId: string | null; sessionId: string; threadId: string; versionId: string | null }) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => { root.render(createElement(AudioEditorModal, p)); await flush(); await flush(); });
  return root;
}
async function rerender(root: Root, p: { projectId: string | null; sessionId: string; threadId: string; versionId: string | null }) {
  await act(async () => { root.render(createElement(AudioEditorModal, p)); await flush(); await flush(); });
}

// Записи, предзагруженные в стор: редактор их не перечитывает с сервера
let activeThread: AudioThread | null = null;
function preload(scope: string, session: string, thread: AudioThread) {
  activeThread = thread;
  __applyThreads(session, scope, st(thread));
}

// Вызовы транспорта за тест
let calls: { edit: Record<string, unknown>[]; concat: Record<string, unknown>[]; mix: unknown[]; save: { scope: string; req: Record<string, unknown> }[]; settings: Record<string, unknown>[] };

beforeEach(() => {
  vi.restoreAllMocks();
  __resetAudioStore(); __resetPeaksCache(); __resetAudioOps();
  revN = 3;
  activeThread = null;
  calls = { edit: [], concat: [], mix: [], save: [], settings: [] };
  vi.spyOn(audioApi, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(audioApi, 'peaks').mockResolvedValue(peaks10);
  vi.spyOn(audioApi, 'state').mockResolvedValue({
    threads: { focus: null, revision: 0, threads: [] },
    catalog: { providers: [], autoModelId: '', maxCount: 1 },
    prefs: { voice: null, music: null, process: null },
  });
  // Правка без ИИ по умолчанию: та же нить + новая версия (каждая правка — новая версия)
  vi.spyOn(audioApi, 'edit').mockImplementation(async (_s, _c, _t, req) => {
    calls.edit.push({ ...req });
    const base = activeThread!;
    const added = ver('v-new', base.versions.length + 1, main('audio/a.v-new.mp3'));
    return { threadId: base.id, versionId: added.id, number: added.number, jobId: 'j-edit', state: st({ ...base, currentVersionId: added.id, versions: [...base.versions, added] }) };
  });
  vi.spyOn(audioApi, 'current').mockImplementation(async () => st(activeThread!));
  vi.spyOn(audioApi, 'concat').mockImplementation(async (_s, _c, req) => {
    calls.concat.push({ ...(req as Record<string, unknown>) });
    return { threadId: 't1', versionId: 'v-join', jobId: 'j-join', name: 'Склейка' };
  });
  vi.spyOn(audioApi, 'mix').mockImplementation(async (_s, _c, _t, req) => {
    calls.mix.push(req);
    return { threadId: 't1', versionId: 'v-mix', number: 9, jobId: 'j-mix', state: st(activeThread!) };
  });
  vi.spyOn(audioApi, 'save').mockImplementation(async (scope, _c, _t, req) => {
    calls.save.push({ scope, req: { ...(req as Record<string, unknown>) } });
    return { path: 'audio/saved.mp3', files: ['audio/saved.mp3'] };
  });
  vi.spyOn(audioApi, 'settings').mockImplementation(async (_s, _c, _t, settings) => {
    calls.settings.push({ ...(settings as unknown as Record<string, unknown>) });
    return st(activeThread!);
  });
  vi.spyOn(voicesApi, 'list').mockResolvedValue({ available: true, reason: null, voices: [] });
});

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // Порталы модалок живут в doc.body — лишнее вокруг #root убираем
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
});

const voice = (slug: string, name: string) => ({
  slug, name, kind: 'samples' as const, path: `voices/${slug}`, samples: [], transcript: null,
  createdAt: '', providers: [], needsAttention: false,
});

// ── rangeEdit: выделение временем и маркерами, обработка ──

describe('rangeEdit', () => {
  const openRange = async () => {
    const th = threadFixture([ver('v1', 1, main('audio/r.v1.mp3'))], 'v1');
    preload('p-range', 's-range', th);
    await renderEditor({ projectId: 'p-range', sessionId: 's-range', threadId: 't1', versionId: 'v1' });
    return th;
  };
  const pieceInputs = () => $$('[data-field="piece"] input');

  it('ввод времени: поля «Начало/Конец» дают интервал 2–5 с на записи 10 с', async () => {
    await openRange();
    const inputs = pieceInputs();
    expect(inputs.length, 'поля «Начало/Конец» на месте').toBe(2);
    expect(labelOf(inputs[0] as HTMLInputElement)).toContain('Начало');
    await type(inputs[0] as HTMLInputElement, '2');
    await type(inputs[1] as HTMLInputElement, '5');
    expect(getSelection('s-range', 't1')).toEqual({ start: 2, end: 5, versionId: 'v1' });
  });

  it('маркеры: те же 2–5 с — кнопки на позиции воспроизведения', async () => {
    await openRange();
    const wave = $('[role="slider"]');
    expect(wave, 'волна 10-секундной записи на месте').toBeTruthy();
    // Курсор на 2 с (20% ширины) — «Отметить начало»; на 5 с — «Отметить конец»
    await seekWave(wave, 20);
    await tap(byTestId('wave-mark-start'), 'маркер начала');
    expect(getSelection('s-range', 't1')).toEqual({ start: 2, end: -1, versionId: 'v1' });
    await seekWave(wave, 50);
    await tap(byTestId('wave-mark-end'), 'маркер конца');
    expect(getSelection('s-range', 't1')).toEqual({ start: 2, end: 5, versionId: 'v1' });
  });

  it('обработка создаёт новую версию: правка 2–5 уходит на сервер и легла новой версией', async () => {
    await openRange();
    setSelection('s-range', 't1', { start: 2, end: 5, versionId: 'v1' });
    await act(async () => { await flush(); });
    await tap(byText('Применить'), 'кнопка обработки');
    expect(calls.edit[0]).toMatchObject({ op: 'trim', startSec: 2, endSec: 5 });
    const stored = getThreadsState('s-range').threads[0];
    expect(stored.versions.map(v => v.id)).toEqual(['v1', 'v-new']);
    expect(stored.currentVersionId).toBe('v-new');
    // Новая версия: кусок и поля относились к прежней — выделение снято
    expect(getSelection('s-range', 't1')).toBeNull();
  });

  it('обратный интервал (начало 5, конец 2) — 0 запусков обработки с обратным интервалом', async () => {
    await openRange();
    const inputs = pieceInputs();
    await type(inputs[0] as HTMLInputElement, '5');
    await type(inputs[1] as HTMLInputElement, '2');
    // Перевёрнутая пара полей отклонена полем «Кусок» (panel/piece.ts): в сторе нет отрезка
    // с началом позже конца — «до конца» (end = -1) переворотом не считается
    const s = getSelection('s-range', 't1');
    expect(s === null || s.end === -1 || s.start < s.end, 'перевёрнутый отрезок в стор не лёг').toBe(true);
    // Обработка никогда не запускается с обратным интервалом 5→2: что бы ни применилось,
    // запрос с startSec 5 и endSec 2 — единственный запретный, и его в вызовах нет
    const apply = byText('Применить') as HTMLButtonElement | null;
    expect(apply, 'кнопка обработки на месте').toBeTruthy();
    await tap(apply, 'Применить');
    const reversed = calls.edit.filter(e => e.startSec === 5 && e.endSec === 2);
    expect(reversed, 'запусков с обратным интервалом — 0').toHaveLength(0);
  });
});

// ── joinParts: склейка от двух частей, порядок — по выбору ──

describe('joinParts', () => {
  const openJoin = async () => {
    const th = threadFixture([ver('v1', 1, main('audio/j.v1.mp3')), ver('v2', 2, main('audio/j.v2.mp3'))], 'v2');
    preload('p-join', 's-join', th);
    await renderEditor({ projectId: 'p-join', sessionId: 's-join', threadId: 't1', versionId: 'v2' });
  };

  it('две выбранные версии уходят в склейку в порядке выбора', async () => {
    await openJoin();
    await tap(byTestId('editor-part-v2'), 'часть v2');
    await tap(byTestId('editor-part-v1'), 'часть v1');
    expect($('[data-editor-parts]')?.textContent).toContain('1. версия 2 → 2. версия 1');
    await tap(byTestId('editor-join'), 'склейка');
    expect(calls.concat).toHaveLength(1);
    expect(calls.concat[0].pieces).toEqual([
      { threadId: 't1', versionId: 'v2' },
      { threadId: 't1', versionId: 'v1' },
    ]);
    expect(calls.concat[0].joint).toEqual({ kind: 'pause', seconds: 0.5 });
  });

  it('с одной частью — 0 склеек: кнопка закрыта', async () => {
    await openJoin();
    await tap(byTestId('editor-part-v1'), 'часть v1');
    expect($('[data-editor-parts]')?.textContent).toContain('1. версия 1');
    const join = byTestId('editor-join') as HTMLButtonElement | null;
    expect(join?.disabled, 'склейка с одной частью закрыта').toBe(true);
    expect(calls.concat).toHaveLength(0);
  });
});

// ── stemVoice: стемы версии без основной дорожки, выбор голоса, запрет ──

describe('stemVoice', () => {
  const stemsThread = () => threadFixture([
    ver('vs', 1, [
      { role: 'stem:vocals', path: 'audio/s.vocals.wav' },
      { role: 'stem:instrumental', path: 'audio/s.inst.wav' },
    ]),
  ], 'vs', { mode: 'voice', operation: null, provider: null, model: null, fields: null, inputs: { language: 'ru' } });

  it('версия без основной дорожки открывает доступные стемы, обработка к ней не применяется', async () => {
    const th = stemsThread();
    preload('p-stem', 's-stem', th);
    await renderEditor({ projectId: 'p-stem', sessionId: 's-stem', threadId: 't1', versionId: 'vs' });
    const block = $('[data-editor-stems]');
    expect(block, 'блок стемов открыт').toBeTruthy();
    expect(block?.getAttribute('data-editor-stems')).toBe('2');
    expect($$('[data-stem-row]').length).toBe(2);
    // Обработки без главной дорожки нет: ни полей правки, ни вызовов
    expect($('[data-op-fields="trim"]')).toBeNull();
    expect(calls.edit).toHaveLength(0);
    expect(calls.mix).toHaveLength(0);
  });

  it('выбор разрешённого голоса пишет входы нити (чужие не стирает) и не запускает обработку', async () => {
    const th = stemsThread();
    preload('p-voice', 's-voice', th);
    vi.spyOn(voicesApi, 'list').mockResolvedValue({ available: true, reason: null, voices: [voice('alice', 'Алиса'), voice('bob', 'Боб')] });
    await renderEditor({ projectId: 'p-voice', sessionId: 's-voice', threadId: 't1', versionId: 'vs' });
    await act(async () => { await flush(); });
    expect($$('[data-editor-voice]').length).toBe(2);
    await tap(byTestId('editor-voice-bob'), 'выбор голоса Боб');
    expect(calls.settings).toHaveLength(1);
    expect(calls.settings[0].inputs).toEqual({ language: 'ru', voice: 'voice:bob' });
    // Выбор — только выбор: обработка и запуски не дёргаются
    expect(calls.edit).toHaveLength(0);
    expect(calls.concat).toHaveLength(0);
    expect(calls.mix).toHaveLength(0);
  });

  it('при запрете библиотеки показана причина, 0 вызовов обработки и 0 строк голосов', async () => {
    const th = threadFixture([ver('v1', 1, main('audio/f.v1.mp3'))], 'v1');
    preload('personal', 's-voice-no', th);
    vi.spyOn(voicesApi, 'list').mockResolvedValue({
      available: false, reason: 'У этой области нет папки: библиотека «Голоса» недоступна', voices: [],
    });
    await renderEditor({ projectId: null, sessionId: 's-voice-no', threadId: 't1', versionId: 'v1' });
    await act(async () => { await flush(); });
    expect($('[data-editor-voices-empty]')?.textContent).toContain('Голоса');
    expect($$('[data-editor-voice]').length).toBe(0);
    expect(calls.edit).toHaveLength(0);
    expect(calls.settings).toHaveLength(0);
  });
});

// ── notes: переход к нотам выбранной версии ──

describe('notes', () => {
  it('просмотрщик нот открывается на файле выбранной версии', async () => {
    const th = threadFixture([
      ver('n1', 1, [...main('audio/n1.mp3'), { role: 'midi', path: 'audio/n1.mid' }]),
      ver('n2', 2, [...main('audio/n2.mp3'), { role: 'midi', path: 'audio/n2.mid' }]),
    ], 'n2');
    preload('p-notes', 's-notes', th);
    await renderEditor({ projectId: 'p-notes', sessionId: 's-notes', threadId: 't1', versionId: 'n2' });
    const midi = (await import('../../../components/midi/MidiEditor')) as unknown as MidiMock;

    await tap(byTestId('editor-notes'), 'переход к нотам');
    await act(async () => { await flush(); await flush(); });
    expect($('[data-editor-notes]'), 'экран нот открыт').toBeTruthy();
    expect(midi.__seen.at(-1)?.fileName).toBe('n2.mid');

    // Возврат и другая версия: ноты открываются уже на её файле
    await tap(byTestId('editor-notes-back'), 'возврат к редактору');
    expect($('[data-audio-editor-wave]'), 'волна вернулась').toBeTruthy();
    await tap(byTestId('editor-version-n1'), 'чип версия 1');
    await tap(byTestId('editor-notes'), 'переход к нотам');
    await act(async () => { await flush(); await flush(); });
    expect(midi.__seen.at(-1)?.fileName).toBe('n1.mid');
  });
});

// ── saveAudio: сохранение выбранной версии в назначенную область ──

describe('saveAudio', () => {
  const saveThread = () => threadFixture([
    ver('origin', 0, main('audio/a.mp3')),
    ver('v1', 1, main('audio/a.v1.mp3')),
    ver('v2', 2, main('audio/a.v2.mp3')),
  ], 'v2');

  it('личный чат: из двух версий сохраняется указанная в «Личное», 0 в соседнюю область', async () => {
    preload('personal', 's-save-p', saveThread());
    await renderEditor({ projectId: null, sessionId: 's-save-p', threadId: 't1', versionId: 'v2' });
    await tap(byTestId('editor-save'), 'кнопка сохранения');
    expect($('[data-audio-save-as]'), 'диалог «Сохранить как…» открыт').toBeTruthy();
    await tap(byText('Сохранить'), 'подтверждение диалога');
    expect(calls.save).toHaveLength(1);
    expect(calls.save[0].scope).toBe('personal');
    expect(calls.save[0].req).toMatchObject({ versionId: 'v2', mode: 'as' });
  });

  it('проект: сохраняется выбранная версия в проект, 0 в личную область', async () => {
    preload('p-save', 's-save-p2', saveThread());
    await renderEditor({ projectId: 'p-save', sessionId: 's-save-p2', threadId: 't1', versionId: 'v1' });
    await tap(byTestId('editor-save'), 'кнопка сохранения');
    await tap(byText('Сохранить'), 'подтверждение диалога');
    expect(calls.save).toHaveLength(1);
    expect(calls.save[0].scope).toBe('p-save');
    expect(calls.save[0].req).toMatchObject({ versionId: 'v1', mode: 'as' });
  });

  it('исходник доступен и после склейки: нить хранит обе, исходник открывается', async () => {
    const th = saveThread();
    preload('p-save2', 's-save2', th);
    await renderEditor({ projectId: 'p-save2', sessionId: 's-save2', threadId: 't1', versionId: 'v2' });
    await tap(byTestId('editor-part-origin'), 'часть исходник');
    await tap(byTestId('editor-part-v1'), 'часть v1');
    await tap(byTestId('editor-join'), 'склейка');
    expect(calls.concat).toHaveLength(1);
    // Новая версия пришла событием стора — исходник от этого не исчезает
    __applyThreads('s-save2', 'p-save2', {
      focus: 't1', revision: 9,
      threads: [{ ...th, versions: [...th.versions, ver('v-join', 3, main('audio/a.join.mp3'))], currentVersionId: 'v-join' }],
    });
    await act(async () => { await flush(); });
    const chips = $$('[data-testid^="editor-version-"]').map(b => b.textContent?.trim());
    expect(chips).toContain('исходник');
    await tap(byTestId('editor-version-origin'), 'чип исходник');
    expect($('[role="slider"]'), 'волна исходника открывается').toBeTruthy();
    // У исходника сохранения нет — он уже лежит в проекте (как и у карточки ленты)
    expect(byTestId('editor-save'), 'у исходника кнопки сохранения нет').toBeNull();
  });
});

// ── audioRace: замок, поколение, область, отказ ──

describe('audioRace', () => {
  const raceThread = () => threadFixture([
    ver('v1', 1, main('audio/r.v1.mp3')),
    ver('v2', 2, main('audio/r.v2.mp3')),
  ], 'v2');

  const gainInput = () => {
    const inputs = $$('[data-op-fields="trim"] input');
    const gain = inputs[2];
    expect(labelOf(gain as HTMLInputElement)).toContain('Громкость');
    return gain as HTMLInputElement;
  };

  it('два тапа по «Применить» — одна операция', async () => {
    preload('p-race1', 's-race1', raceThread());
    await renderEditor({ projectId: 'p-race1', sessionId: 's-race1', threadId: 't1', versionId: 'v2' });
    setSelection('s-race1', 't1', { start: 2, end: 5, versionId: 'v2' });
    await act(async () => { await flush(); });
    const btn = $('[data-editor-apply] button');
    expect(btn).toBeTruthy();
    await act(async () => {
      const onClick = reactProps(btn as HTMLElement)?.onClick as () => void;
      onClick();
      onClick();
      await flush();
      await flush();
    });
    expect(calls.edit).toHaveLength(1);
  });

  // Правка с вводом громкости — это два шага (trim и gainFade): запоздалый A разрешаем целиком,
  // иначе apply виснет на необработанном шаге и до защиты гонки дело не доходит
  const deferredEdits = () => {
    const pending: ((v: AudioDspVersion) => void)[] = [];
    vi.spyOn(audioApi, 'edit').mockImplementation(async (_s, _c, _t, req) => {
      calls.edit.push({ ...req });
      return new Promise<AudioDspVersion>(resolve => { pending.push(resolve); });
    });
    return pending;
  };
  const resolveAll = async (pending: ((v: AudioDspVersion) => void)[]) => {
    await act(async () => {
      let guard = 0;
      while (pending.length && guard++ < 10) {
        pending.shift()!({ threadId: 't1', versionId: 'v-new', number: 3, jobId: 'j', state: st(activeThread!) });
        await flush();
      }
      await flush();
      await flush();
    });
  };

  it('поздний A не переносится в B: ответ правки после склейки не трогает выделение и ввод', async () => {
    preload('p-race2', 's-race2', raceThread());
    const pending = deferredEdits();
    await renderEditor({ projectId: 'p-race2', sessionId: 's-race2', threadId: 't1', versionId: 'v2' });
    setSelection('s-race2', 't1', { start: 2, end: 5, versionId: 'v2' });
    await act(async () => { await flush(); });
    await type(gainInput(), '-3');
    await tap(byText('Применить'), 'правка A (зависнет)');
    expect(calls.edit).toHaveLength(1);
    // B — склейка двух версий: завершается, пока A висит
    await tap(byTestId('editor-part-v2'), 'часть v2');
    await tap(byTestId('editor-part-v1'), 'часть v1');
    await tap(byTestId('editor-join'), 'склейка B');
    expect(calls.concat).toHaveLength(1);
    // Поздний ответ A целиком: поколение ушло вперёд — выделение и ввод B не трогаем
    await resolveAll(pending);
    expect(getSelection('s-race2', 't1')).toEqual({ start: 2, end: 5, versionId: 'v2' });
    expect(gainInput().value).toBe('-3');
  });

  it('смена области отсекает поздний ответ: выделение и ввод нового контекста целы', async () => {
    const th = raceThread();
    preload('p-area', 's-area', th);
    preload('p-area2', 's-area', th);
    const pending = deferredEdits();
    const root = await renderEditor({ projectId: 'p-area', sessionId: 's-area', threadId: 't1', versionId: 'v2' });
    setSelection('s-area', 't1', { start: 2, end: 5, versionId: 'v2' });
    await act(async () => { await flush(); });
    await type(gainInput(), '-3');
    await tap(byText('Применить'), 'правка в области p-area (зависнет)');
    // Редактор переехал в другую область: тот же чат и нить, другой проект
    await rerender(root, { projectId: 'p-area2', sessionId: 's-area', threadId: 't1', versionId: 'v2' });
    // Поздний ответ A в прежней области разрешён целиком
    await resolveAll(pending);
    expect(getSelection('s-area', 't1')).toEqual({ start: 2, end: 5, versionId: 'v2' });
    expect(gainInput().value).toBe('-3');
  });

  it('отказ сохраняет интервал и ввод, автоповторов нет — повтор делает человек', async () => {
    preload('p-fail', 's-fail', raceThread());
    vi.spyOn(audioApi, 'edit').mockImplementation(async (_s, _c, _t, req) => {
      calls.edit.push({ ...req });
      throw new Error('нет ffmpeg');
    });
    await renderEditor({ projectId: 'p-fail', sessionId: 's-fail', threadId: 't1', versionId: 'v2' });
    setSelection('s-fail', 't1', { start: 2, end: 5, versionId: 'v2' });
    await act(async () => { await flush(); });
    await type(gainInput(), '-3');
    await tap(byText('Применить'), 'правка с отказом');
    expect(calls.edit).toHaveLength(1);
    expect(getSelection('s-fail', 't1')).toEqual({ start: 2, end: 5, versionId: 'v2' });
    expect(gainInput().value).toBe('-3');
    // Ручной повтор работает: замок отпущен
    await tap(byText('Применить'), 'повтор вручную');
    expect(calls.edit).toHaveLength(2);
  });
});