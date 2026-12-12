// Р-МОБ-3 (фича feat/mobile-fixes): Menu сам определяет мобильный экран по образцу
// Select (isMobile ?? useIsMobile). Без пропа на телефоне 80 из 81 меню открывали
// десктопный fixed-поповер; теперь — шторка MobileSheet. Явный проп главнее в обе
// стороны. Вложенный случай (Menu внутри MobileSheet): layerStack снимает Esc по
// одному сверху, нижний слой событие не гасит.
// Окружение — node + linkedom, как в MobileSheet.test.tsx.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement, useState } from 'react';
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

// Детект экрана: мокаем модуль breakpoints флагом из кейса. Из цепочки импортов
// Menu breakpoints зовут только Menu и IconButton, оба — через useIsMobile.
const mobileState = vi.hoisted(() => ({ mobile: false }));
vi.mock('../../../lib/breakpoints', () => ({
  useIsMobile: () => mobileState.mobile,
}));

const { Menu, MenuItem } = await import('../Menu');
const { MobileSheet } = await import('../MobileSheet');

// Портал шторки живёт в doc.body; поповер — в хосте рендера
const sheets = () => Array.from(doc.querySelectorAll('.cc-sheet-card'));
const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');
// Значение свойства по inline-стилю: linkedom сериализует cssText без пробела после «:»
// и нули отдаёт как '0' (без px)
const styleValue = (style: string, prop: string): string =>
  style.match(new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+)`))?.[1].trim() ?? '';
const isZero = (v: string): boolean => v === '0' || v === '0px';

// Десктопный поповер: подложка position:fixed inset:0 в хосте (карточка без anchor — absolute)
const hasPopoverBackdrop = (host: Element): boolean =>
  Array.from(host.querySelectorAll('div')).some(d => {
    const s = styleOf(d);
    return styleValue(s, 'position') === 'fixed' && isZero(styleValue(s, 'inset'));
  });

const escEvent = () => {
  const e = new win.Event('keydown', { bubbles: true, cancelable: true });
  (e as unknown as { key: string }).key = 'Escape';
  return e;
};

const roots: { unmount: () => void }[] = [];

async function renderMenu(props: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const onClose = vi.fn();
  await act(async () => {
    root.render(createElement(Menu, {
      onClose,
      children: createElement(MenuItem, { label: 'Пункт меню', onClick: () => {} }),
      ...props,
    }));
  });
  roots.push({ unmount: () => root.unmount() });
  return { host, onClose };
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  mobileState.mobile = false;
});

describe('Menu: автодетект мобильного экрана', () => {
  it('без пропа при мобильном детекте → шторка MobileSheet', async () => {
    mobileState.mobile = true;
    await renderMenu();
    expect(sheets()).toHaveLength(1);
    expect(isZero(styleValue(styleOf(sheets()[0]), 'bottom'))).toBe(true);
    expect(doc.body.textContent).toContain('Пункт меню');
  });

  it('isMobile={false} при мобильном детекте → поповер (проп главнее)', async () => {
    mobileState.mobile = true;
    const { host } = await renderMenu({ isMobile: false });
    expect(sheets()).toHaveLength(0);
    expect(hasPopoverBackdrop(host)).toBe(true);
  });

  it('десктоп без пропа → поповер', async () => {
    mobileState.mobile = false;
    const { host } = await renderMenu();
    expect(sheets()).toHaveLength(0);
    expect(hasPopoverBackdrop(host)).toBe(true);
  });

  it('isMobile={true} на десктопе → шторка (проп главнее и сюда)', async () => {
    mobileState.mobile = false;
    await renderMenu({ isMobile: true });
    expect(sheets()).toHaveLength(1);
  });
});

// R-МОБ-5 (дефект 48f310bf): решение Menu доходит до MenuItem контекстом, а не пропом
describe('MenuItem: контекст мобильности от Menu', () => {
  const rowMinHeight = (root: ParentNode): string => {
    const btn = Array.from(root.querySelectorAll('button')).find(b => (b.textContent ?? '').includes('Пункт меню'));
    return styleValue(styleOf(btn ?? null), 'min-height');
  };

  it('шторка по автодетекту: пункт без пропа ≥44 px', async () => {
    mobileState.mobile = true;
    await renderMenu();
    expect(rowMinHeight(doc.body)).toBe('44px');
  });

  it('явный isMobile={false} у MenuItem внутри шторки пункт не уменьшает', async () => {
    mobileState.mobile = true;
    await renderMenu({ children: createElement(MenuItem, { label: 'Пункт меню', isMobile: false, onClick: () => {} }) });
    expect(rowMinHeight(doc.body)).toBe('44px');
  });

  it('десктопный поповер: пункт без minHeight (не изменился)', async () => {
    mobileState.mobile = false;
    const { host } = await renderMenu();
    expect(rowMinHeight(host)).toBe('');
  });
});

describe('Menu внутри MobileSheet: вложенная шторка', () => {
  it('Esc снимает слои по одному сверху: сначала меню, потом штору', async () => {
    mobileState.mobile = true;
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);

    // Штора и меню — два независимых состояния: 2-й Esc закрывает штору, а не только меню
    function Harness() {
      const [sheetOpen, setSheetOpen] = useState(true);
      const [menuOpen, setMenuOpen] = useState(false);
      return createElement('div', null,
        createElement('button', { id: 'trigger', onClick: () => setMenuOpen(true) }, 'открыть меню'),
        sheetOpen && createElement(MobileSheet, { onClose: () => setSheetOpen(false) },
          menuOpen && createElement(Menu, {
            onClose: () => setMenuOpen(false),
            children: createElement(MenuItem, { label: 'Вложенный пункт', onClick: () => {} }),
          }),
        ),
      );
    }
    await act(async () => { root.render(createElement(Harness)); });
    const trigger = doc.getElementById('trigger')!;
    await act(async () => { trigger.click(); });
    // Вложенная шторка не сломала стек: две карточки, Esc закрывает верхнюю (меню)
    expect(sheets()).toHaveLength(2);
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(sheets()).toHaveLength(1);
    expect(doc.body.textContent).toContain('открыть меню');
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(sheets()).toHaveLength(0);
    roots.push({ unmount: () => root.unmount() });
  });
});