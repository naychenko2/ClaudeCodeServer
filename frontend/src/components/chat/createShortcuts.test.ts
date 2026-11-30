// Входы «＋» и пустой ленты от `create` видов контекста (ADR-023, шаг 2к-2).
import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('window', Object.assign(new EventTarget(), {
  innerWidth: 1440, innerHeight: 900,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
}));

// Ш11: общий обработчик выбора — сначала существующий запуск черновика, затем тост с
// hint про него. Порядок обоих видно по одному журналу вызовов
const calls: string[] = [];
vi.mock('../../lib/toast', () => ({
  showToast: (title: string, body: string) => { calls.push(`toast:${title}:${body}`); },
}));

const { createShortcuts, shortcutOverflowItems } = await import('./composerShortcuts');
type Kinds = Parameters<typeof createShortcuts>[0];

const run = vi.fn(() => { calls.push('run'); });
const image = { name: 'image', order: 1, action: { kinds: ['image'], create: { title: 'Картинка', hint: 'черновик', icon: null, run } } } as unknown as Kinds[number];
const audio = { name: 'audio', action: { kinds: ['audio'] } } as unknown as Kinds[number];
const o = { projectId: 'p', sessionId: 's1', isMobile: false };

describe('createShortcuts', () => {
  it('вид с create даёт ярлык, вид без create — нет; запуск получает контекст чата, затем тост с hint', () => {
    const list = createShortcuts([audio, image], o);
    expect(list.map(s => s.key)).toEqual(['create:image']);
    expect(list[0]).toMatchObject({ title: 'Картинка', hint: 'черновик' });
    list[0].onSelect();
    expect(run).toHaveBeenCalledWith({ projectId: 'p', sessionId: 's1', isMobile: false });
    // порядок: сначала run, сразу за ним — тост с существующим hint
    expect(calls).toEqual(['run', 'toast:Картинка:черновик']);
  });

  it('без чата ярлыков нет: черновику некуда лечь', () => {
    expect(createShortcuts([image], { ...o, sessionId: null })).toEqual([]);
  });
});

describe('shortcutOverflowItems', () => {
  const list = createShortcuts([image], o);

  // Ш11: строка «⋯» — только title: sublabel (вторая подпись) не отдаётся;
  // клик — общий обработчик: run, затем тост
  it('«＋» ушла с полосы — ярлыки строками «⋯» без второй подписи, клик заводит объект', () => {
    const items = shortcutOverflowItems(list, false);
    expect(items).toMatchObject([{ key: 'create:image', label: 'Картинка' }]);
    expect(items[0]).not.toHaveProperty('sublabel');
    run.mockClear();
    const before = calls.length;
    items[0].onClick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(calls.slice(before)).toEqual(['run', 'toast:Картинка:черновик']);
  });

  it('«＋» стоит в ряду — в «⋯» не дублируем: ярлыки живут в её меню', () => {
    expect(shortcutOverflowItems(list, true)).toEqual([]);
  });
});
