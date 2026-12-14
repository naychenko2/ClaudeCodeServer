// LS-2, критерий c3: composerRestore.append — дописать текст в конец черновика,
// а не подменить поле. Поток отказа ручной отправки возвращает реплику в композер,
// и инвариант «текст ручной реплики не теряется» требует: набранный пока человек
// черновик не затирается, реплика ложится ПОСЛЕ (правило сложения Composer.tsx:930 —
// то же, что у затравки «Спросить Claude про это»), вложения добавляются без дублей,
// режим не переключается. Без append действует прежний гейт: непустой черновик важнее
// restore, поле не тронуто.
// Окружение — node + linkedom, шимы и моки те же, что в Composer.prefill.test.tsx.
// Мутация «игнорировать append» (restore всегда по-прежнему: гейт непустого
// черновика + подмена) краснит РОВНО тест (а) — у (б) и (в) поведение не меняется.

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
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => lsStore[k] ?? null, setItem: (k: string, v: string) => { lsStore[k] = v; }, removeItem: (_k: string) => {} });
const ssStore = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => ssStore.get(k) ?? null,
  setItem: (k: string, v: string) => { ssStore.set(k, v); },
  removeItem: (k: string) => { ssStore.delete(k); },
});
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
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

// Один корень на тест: restore приходит ВТОРЫМ рендером (как в проде — событие
// composer_restore в сторе во время жизни композера), текст вводится в живое поле
function renderComp(props: Partial<Props> & { sessionId: string }) {
  mounted ??= createRoot(doc.getElementById('root')!);
  act(() => {
    mounted!.render(createElement(Composer, {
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
  return mounted;
}

const ta = () => doc.querySelector('textarea') as unknown as { value: string; dispatchEvent: (e: unknown) => void };

// Ввод — через сеттер прототипа (value-tracker React), как в Composer.prefill.test.tsx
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

describe('Composer.restoreAppend: append — дописка в конец черновика (LS-2)', () => {
  it('(а) append при непустом черновике: текст дописан после «\\n», вложения без дублей, режим не тронут', async () => {
    const onModeChange = vi.fn();
    const onReplaceAttachments = vi.fn();
    renderComp({ sessionId: 'restore-a', mode: 'default', onModeChange, attachments: ['files/keep.md'], onReplaceAttachments });
    await typeInto('мой черновик');

    // restore приходит вторым рендером (событие composer_restore в сторе)
    renderComp({
      sessionId: 'restore-a', mode: 'default', onModeChange, attachments: ['files/keep.md'], onReplaceAttachments,
      restore: { text: 'вернутая реплика', attachedPaths: ['files/report.md', 'files/keep.md'], mode: 'default', append: true, seq: 1 },
    });

    // Мутация «игнорировать append» (гейт непустого черновика + подмена) краснит
    // РОВНО здесь: поле осталось бы «мой черновик», реплика потерялась бы
    expect(field(), 'черновик не затёрт, реплика дописана в конец').toBe('мой черновик\nвернутая реплика');
    // Вложения добавлены без дублей: files/keep.md уже в списке — повторно не кладётся
    expect(onReplaceAttachments).toHaveBeenCalledWith(['files/keep.md', 'files/report.md']);
    // Режим не переключался: restore-момент не трогает выбор человека
    expect(onModeChange, 'режим при append не переключался').not.toHaveBeenCalled();
  });

  it('(б) без append непустой черновик не тронут (прежний гейт «черновик важнее»)', async () => {
    const onReplaceAttachments = vi.fn();
    renderComp({ sessionId: 'restore-b', attachments: [], onReplaceAttachments });
    await typeInto('мой черновик');

    renderComp({
      sessionId: 'restore-b', attachments: [], onReplaceAttachments,
      restore: { text: 'вернутая реплика', attachedPaths: ['files/report.md'], mode: 'default', seq: 1 },
    });

    expect(field(), 'без append черновик важнее — поле не тронуто').toBe('мой черновик');
    expect(onReplaceAttachments, 'вложения без append не подменены').not.toHaveBeenCalled();
  });

  it('(в) append при пустом черновике: поле = текст реплики, без висящего разделителя', async () => {
    renderComp({ sessionId: 'restore-c', attachments: [], onReplaceAttachments: () => {} });

    renderComp({
      sessionId: 'restore-c', attachments: [], onReplaceAttachments: () => {},
      restore: { text: 'вернутая реплика', attachedPaths: [], mode: 'default', append: true, seq: 1 },
    });

    // Правило Composer.tsx:930: пустой черновик — реплика без разделителя
    expect(field()).toBe('вернутая реплика');
  });
});