// Ф2 (фича b1bbcf43, stepRef Ф2): шторка каркаса Г (primitives.md «Шторка»).
// Ручка ТОЛЬКО меняет высоту — мутация «ручка закрывает» обязана краснеть;
// затемнение, крестик 40 и Esc закрывают; смена панели рельсы высоту НЕ меняет.
// Окружение — node + linkedom, как в мобильных тестах Ф1 (mobileTargets.test.tsx):
// размеры читаются по inline-стилю, клики — el.click() и dispatchEvent.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { MobileSheet } = await import('../MobileSheet');

// Портал шторки живёт в doc.body, поэтому все элементы ищем по документу
const sheet = () => doc.querySelector('.cc-sheet-card') as HTMLElement | null;
const grip = () => doc.querySelector('button.cc-sheet-grip') as HTMLElement | null;
const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');

// Ключевое событие: keydown c key=Escape, пригодное для handler'а шторки
const escEvent = () => {
  const e = new win.Event('keydown', { bubbles: true, cancelable: true });
  (e as unknown as { key: string }).key = 'Escape';
  return e;
};

const roots: { unmount: () => void }[] = [];

async function renderSheet(props: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const onClose = vi.fn();
  await act(async () => {
    root.render(createElement(MobileSheet, { onClose, children: 'тело', ...props }));
  });
  roots.push({ unmount: () => root.unmount() });
  return { onClose, root };
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
});

describe('MobileSheet: две высоты и ручка', () => {
  it('ручка переключает высоту и НЕ закрывает (мутация «ручка закрывает» → красный)', async () => {
    const { onClose } = await renderSheet();
    const g = grip()!;
    expect(g).toBeTruthy();
    // Полная высота: topFull = SP.xxl = 32
    expect(styleOf(sheet()!)).toContain('top:32px');
    expect(g.getAttribute('aria-label')).toBe('Опустить до половины');
    await act(async () => { g.click(); });
    // Половина: halfTop = 45%
    expect(styleOf(sheet()!)).toContain('top:45%');
    expect(g.getAttribute('aria-label')).toBe('Развернуть почти на весь экран');
    expect(onClose).not.toHaveBeenCalled();
    // Обратно в полную
    await act(async () => { g.click(); });
    expect(styleOf(sheet()!)).toContain('top:32px');
  });

  it('defaultHeight="half": шторка открывается до половины, ручка разворачивает', async () => {
    const { onClose } = await renderSheet({ defaultHeight: 'half' });
    expect(styleOf(sheet()!)).toContain('top:45%');
    await act(async () => { grip()!.click();
    });
    expect(styleOf(sheet()!)).toContain('top:32px');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('MobileSheet: закрытие', () => {
  it('затемнение закрывает', async () => {
    const { onClose } = await renderSheet();
    const ov = doc.querySelector('.cc-overlay')!;
    await act(async () => {
      ov.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('крестик 40 закрывает', async () => {
    const { onClose } = await renderSheet({ title: 'Панель' });
    const x = doc.querySelector('button[aria-label="Закрыть"]')!;
    // Крестик — IconButton isMobile: цель 40×40
    expect(styleOf(x)).toContain('width:40px');
    expect(styleOf(x)).toContain('height:40px');
    // Шапка 48: ряд с заголовком и крестиком
    expect(styleOf(x.parentElement!)).toContain('min-height:48px');
    await act(async () => { x.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Esc закрывает через стек слоёв (LIFO)', async () => {
    const first = await renderSheet();
    const renderSheet2 = await renderSheet();
    // Верхняя (последняя открытая) шторка снимается первой
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(renderSheet2.onClose).toHaveBeenCalledTimes(1);
    expect(first.onClose).not.toHaveBeenCalled();
    // Второе нажатие снимает нижнюю
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(first.onClose).toHaveBeenCalledTimes(1);
    expect(renderSheet2.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('MobileSheet: слот рельсы', () => {
  it('смена панели рельсы высоту НЕ меняет и шторку не закрывает', async () => {
    const { onClose } = await renderSheet({
      rail: createElement('button', { type: 'button', className: 'rail-panel' }, 'Панель'),
    });
    expect(styleOf(sheet()!)).toContain('top:32px');
    const panel = doc.querySelector('button.rail-panel')!;
    await act(async () => { panel.click(); });
    // Высота осталась полной, шторка не закрылась
    expect(styleOf(sheet()!)).toContain('top:32px');
    expect(onClose).not.toHaveBeenCalled();
  });
});

