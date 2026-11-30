// Ш11: меню «＋» — группы и подсказка после выбора.
// Структура: «Прикрепить файл» отдельно сверху, ниже разделитель и группа «Создать»
// («Картинка/Звук/Видео» — только title, без второй подписи до выбора). Выбор — общий
// обработчик из composerShortcuts: сначала существующий create.run, затем тост с hint про
// черновик. Тот же обработчик даёт строки «⋯» и кнопки пустой ленты — там вторых подписей
// тоже нет. Ребёнку (childFeatures) меню create-ярлыков нет даже при зарегистрированных
// видах: «＋» зовёт только переданный onAttach.
// Окружение — node + linkedom, как в Composer.childFeatures.test.tsx (шимы те же).
// Тост мокирован: порядок run→toast виден по одному журналу вызовов.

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
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', getPropertyValue: () => '' }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
// Замер полосы: 0 — «ещё не померили» (остальные кейсы как у человека на десктопе),
// 220 — узкая полоса, на которой «＋» уезжает в «⋯» (тот же shim, что в childFeatures)
let stubbedStripWidth = 0;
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

// Тост — журнал вместо показа: порядок run→toast и «ровно один раз» видно по нему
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

// Три create-вида — те же ярлыки и подсказки, что у настоящих вертикалей. run — в общий
// журнал: по нему видно, что выбор сначала запускает черновик, потом показывает тост
const KINDS = [
  { name: 'image', order: 1, title: 'Картинка', hint: 'черновик «Новая картинка»' },
  { name: 'audio', order: 2, title: 'Звук', hint: 'черновик «Новый звук»' },
  { name: 'video', order: 3, title: 'Видео', hint: 'новая сцена между двумя кадрами' },
] as const;

const { registerSubsystem, SLOT_CONTEXT_KIND } = await import('../../lib/subsystems/registryCore');
registerSubsystem({
  key: 'plus-test', title: 'Тест', core: true,
  slots: {
    [SLOT_CONTEXT_KIND]: KINDS.map(k => ({
      name: k.name, order: k.order,
      action: {
        kinds: [k.name], icon: () => null, preview: () => null, actions: () => [],
        create: { title: k.title, hint: k.hint, icon: null, run: () => { calls.push(`run:${k.title}`); } },
      },
    })),
  },
});

const { Composer } = await import('../Composer');

const SKILLS = [{ name: 'my-skill', description: 'тестовый скилл', argumentHint: '', filePath: 'x.md' }];
const PERSONAS = [{ id: 'p1', handle: 'marina', name: 'Марина' }] as unknown as Parameters<typeof Composer>[0]['personas'];

let attachCalls = 0;

type Props = Parameters<typeof Composer>[0];
// Корень помним: после каждого кейса снимается в afterEach — упавший тест без unmount
// оставил бы свой DOM (и открытый меню) для следующего кейса того же файла
let mounted: ReturnType<typeof createRoot> | null = null;
function render(props: Partial<Props> & { sessionId: string }) {
  const root = createRoot(doc.getElementById('root')!);
  mounted = root;
  act(() => {
    root.render(createElement(Composer, {
      onSend: () => {}, onStop: () => {},
      onAttach: () => { attachCalls += 1; },
      isGenerating: false,
      mode: 'default',
      onModeChange: () => {},
      attachments: [],
      skills: SKILLS,
      personas: PERSONAS,
      model: 'sonnet', onModelChange: () => {},
      onToggleWorkLoop: () => {},
      onToggleVoiceMode: () => {},
      onToggleWorktree: () => {},
      ...props,
    }));
  });
  return root;
}

const byTitle = (prefix: string) =>
  Array.from(doc.querySelectorAll('button[title]')).filter(b => (b.getAttribute('title') ?? '').startsWith(prefix));

async function click(el: HTMLElement) {
  await act(async () => { el.click(); });
  await act(async () => {});
}

// Порядок содержимого открытого меню «＋»: пункт / разделитель / заголовок группы
function menuSequence(card: Element): string[] {
  const out: string[] = [];
  for (const el of Array.from(card.querySelectorAll('*'))) {
    const style = el.getAttribute('style') ?? '';
    if (el.tagName === 'DIV' && style.includes('height:1px')) { out.push('sep'); continue; }
    if (el.getAttribute('role') === 'heading') { out.push(`head:${(el.textContent ?? '').trim()}`); continue; }
    if (el.tagName === 'BUTTON' && !el.querySelector('button')) out.push(`item:${(el.textContent ?? '').trim()}`);
  }
  return out;
}

// Кнопка «＋» взрослого: её title — подсказка из ярлыков (plusButtonTitle)
async function openPlusMenu() {
  const plus = byTitle('Прикрепить файл,');
  expect(plus.length).toBe(1);
  await click(plus[0] as HTMLElement);
  const head = doc.querySelector('[role="heading"]') as Element | null;
  expect(head?.textContent?.trim()).toBe('Создать');
  return { head, card: head!.parentElement };
}

beforeEach(() => { attachCalls = 0; calls.length = 0; });
afterEach(() => { mounted?.unmount(); mounted = null; });

describe('меню «＋» (Ш11)', () => {
  it('«Прикрепить файл» выше разделителя; ниже — заголовок «Создать» и пункты ровно «Картинка/Звук/Видео», без hint до выбора', async () => {
    render({ sessionId: 'plus-1' });
    const { card } = await openPlusMenu();
    expect(menuSequence(card)).toEqual([
      'item:Прикрепить файл', 'sep', 'head:Создать',
      'item:Картинка', 'item:Звук', 'item:Видео',
    ]);
    // до выбора hint нет нигде в меню — он про черновик, его место в тосте после выбора
    const text = card.textContent ?? '';
    expect(text).not.toContain('черновик');
    expect(text).not.toContain('новая сцена');
  });

  it('выбор каждого вида: ровно один run и сразу за ним ровно один тост с hint (порядок по журналу)', async () => {
    render({ sessionId: 'plus-2' });
    for (const k of KINDS) {
      const before = calls.length;
      const { card } = await openPlusMenu();
      const item = Array.from(card.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === k.title);
      expect(item).toBeTruthy();
      await click(item as HTMLElement);
      expect(calls.slice(before)).toEqual([`run:${k.title}`, `toast:${k.title}:${k.hint}`]);
    }
    // ровно по одному на вид: три run + три toast, ничего лишнего
    expect(calls.length).toBe(6);
  });

  it('переполнение «⋯»: строки «Картинка/Звук/Видео» есть, второй подписи (sublabel) нет', async () => {
    stubbedStripWidth = 220;
    try {
      render({ sessionId: 'plus-3' });
      await act(async () => {});
      const more = byTitle('Ещё');
      expect(more.length).toBe(1);
      await click(more[0] as HTMLElement);
      // проверяем по карточке открытого «⋯» (role=menu), не по всему body: чужой текст
      // композера к делу не относится
      const menu = doc.querySelector('[role="menu"]') as Element | null;
      expect(menu).toBeTruthy();
      const texts = Array.from(menu!.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]'))
        .map(el => (el.textContent ?? '').trim());
      expect(texts.some(t => t.startsWith('Картинка'))).toBe(true);
      expect(texts.some(t => t.startsWith('Звук'))).toBe(true);
      expect(texts.some(t => t.startsWith('Видео'))).toBe(true);
      // ни одной второй подписи create-ярлыков в открытом «⋯»
      const body = menu!.textContent ?? '';
      expect(body).not.toContain('черновик');
      expect(body).not.toContain('новая сцена');
    } finally {
      stubbedStripWidth = 0;
    }
  });

  it('ребёнку с registered-видами: «＋» зовёт только onAttach, меню «Создать» нет', async () => {
    render({ sessionId: 'kid-plus', childFeatures: ['text', 'attachFromSubject'] });
    const plus = byTitle('Прикрепить');
    expect(plus.length).toBe(1);
    // ни подсказки из ярлыков, ни aria-haspopup: меню create-ярлыков ребёнку нет
    expect(plus[0].getAttribute('title')).toBe('Прикрепить файл');
    expect(plus[0].getAttribute('aria-haspopup')).toBeNull();
    await click(plus[0] as HTMLElement);
    expect(attachCalls).toBe(1);
    expect(calls.length).toBe(0);
    expect(doc.querySelector('[role="heading"]')).toBeNull();
  });

  it('ребёнку без attachFromSubject: «＋» нет вовсе, даже при зарегистрированных видах', () => {
    render({ sessionId: 'kid-plain', childFeatures: ['text'] });
    expect(byTitle('Прикрепить').length).toBe(0);
  });
});
