// D · ui/SideDrawer: боковой ящик поверх контента. Геометрия «ширина = экран − 48»
// (312 на 360, 342 на 390), role="dialog" с aria-label, шапка 56 с крестиком 40,
// тап по затемнению закрывает. Ключевое — стек слоёв Esc (Ф2): из двух открытых
// ящиков Esc снимает только верхний, нижний остаётся; размонтирование экзепляра
// снимает его записю из стека ровно один раз (getLayerDepth).
//
// Окружение — node + linkedom, как в ChatPocket.test.tsx; width читается из
// window.innerWidth (useWindowWidth) до каждого рендера.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement, useState, Fragment } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SideDrawer } = await import('../SideDrawer');
const { getLayerDepth } = await import('../../../lib/layerStack');

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function mount(element: unknown) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => { root.render(element as never); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

// Ключевое событие: keydown с key=Escape (как в ChatPocket.test.tsx)
const escEvent = () => {
  const e = new win.Event('keydown', { bubbles: true, cancelable: true });
  (e as unknown as { key: string }).key = 'Escape';
  return e;
};

const panel = (testid: string) => doc.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null;

async function click(el: HTMLElement | null | undefined) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el!.dispatchEvent(new win.Event('click', { bubbles: true })); });
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  // Портал живёт в document.body — чистим и его, иначе следующий кейс найдёт чужой ящик
  for (const el of Array.from(doc.body.querySelectorAll('[data-testid]'))) el.remove();
  expect(getLayerDepth(), 'стек слоёв протёк между кейсами').toBe(0);
});

describe('D · SideDrawer: геометрия и содержимое', () => {
  it('ширина 312 на экране 360 и 342 на 390 (экран − 48)', async () => {
    win.innerWidth = 360;
    await mount(createElement(SideDrawer, {
      title: 'Каталог персон', ariaLabel: 'Каталог персон', onClose: () => {}, panelTestId: 'drawer-a',
    }));
    expect(panel('drawer-a')!.style.width).toBe('312px');
  });

  it('на 390 ширина 342', async () => {
    win.innerWidth = 390;
    await mount(createElement(SideDrawer, {
      title: 'Каталог персон', ariaLabel: 'Каталог персон', onClose: () => {}, panelTestId: 'drawer-b',
    }));
    expect(panel('drawer-b')!.style.width).toBe('342px');
  });

  it('role="dialog", aria-label, заголовок в шапке, крестик 40 закрывает', async () => {
    const closes: number[] = [];
    await mount(createElement(SideDrawer, {
      title: 'Каталог персон', ariaLabel: 'Каталог персон',
      onClose: () => { closes.push(1); },
      closeLabel: 'Закрыть каталог', panelTestId: 'drawer-c',
    }));
    const p = panel('drawer-c')!;
    expect(p.getAttribute('role')).toBe('dialog');
    expect(p.getAttribute('aria-label')).toBe('Каталог персон');
    expect(p.textContent).toContain('Каталог персон');
    const btn = Array.from(doc.querySelectorAll('button'))
      .find(b => b.getAttribute('aria-label') === 'Закрыть каталог');
    expect(btn, 'крестика шапки нет').toBeTruthy();
    expect(btn!.style.width).toBe('40px');
    expect(btn!.style.height).toBe('40px');
    await click(btn);
    expect(closes).toHaveLength(1);
  });

  it('тап по затемнению закрывает ящик', async () => {
    const closes: number[] = [];
    await mount(createElement(SideDrawer, {
      title: 'Ящик', ariaLabel: 'Ящик',
      onClose: () => { closes.push(1); },
      panelTestId: 'drawer-d', backdropTestId: 'drawer-d-bd',
    }));
    const bd = panel('drawer-d-bd');
    expect(bd, 'затемнение не отрисовано').toBeTruthy();
    await act(async () => { bd!.dispatchEvent(new win.Event('pointerdown', { bubbles: true })); });
    expect(closes).toHaveLength(1);
  });
});

describe('D · SideDrawer: стек слоёв Esc (Ф2)', () => {
  it('из двух открытых ящиков Esc закрывает только верхний, нижний остаётся', async () => {
    const calls = { a: [] as number[], b: [] as number[] };
    function Two() {
      const [openA, setOpenA] = useState(true);
      const [openB, setOpenB] = useState(true);
      return createElement(Fragment, null,
        openA && createElement(SideDrawer, {
          title: 'Первый', ariaLabel: 'Первый', panelTestId: 'two-a',
          onClose: () => { calls.a.push(1); setOpenA(false); },
        }),
        openB && createElement(SideDrawer, {
          title: 'Второй', ariaLabel: 'Второй', panelTestId: 'two-b',
          onClose: () => { calls.b.push(1); setOpenB(false); },
        }));
    }
    await mount(createElement(Two));
    expect(panel('two-a')).toBeTruthy();
    expect(panel('two-b')).toBeTruthy();

    // Первый Esc: закрывается ВЕРХНИЙ (второй ящик был зарегистрирован позже)
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(calls.b, 'Esc не закрыл верхний ящик').toHaveLength(1);
    expect(calls.a, 'Esc задел нижний ящик').toHaveLength(0);
    expect(panel('two-b'), 'верхний ящик не закрылся').toBeNull();
    expect(panel('two-a'), 'нижний ящик закрылся вместе с верхним').toBeTruthy();

    // Второй Esc: нижний закрывается своим обработчиком
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(calls.a).toHaveLength(1);
    expect(panel('two-a')).toBeNull();
  });

  it('размонтирование ящика снимает его записю из стека ровно один раз', async () => {
    await mount(createElement(SideDrawer, {
      title: 'Ящик', ariaLabel: 'Ящик', onClose: () => {}, panelTestId: 'drawer-e',
    }));
    expect(getLayerDepth(), 'открытый ящик не зарегистрирован в стеке').toBe(1);
    const { root, host } = mounted[mounted.length - 1];
    await act(async () => { root.unmount(); });
    host.remove();
    mounted.pop();
    expect(getLayerDepth(), 'размонтированный ящик оставил запись в стеке слоёв').toBe(0);
  });

  it('Esc закрывает ящик и чистит стек (запись снимается один раз)', async () => {
    const closes: number[] = [];
    await mount(createElement(SideDrawer, {
      title: 'Ящик', ariaLabel: 'Ящик',
      onClose: () => { closes.push(1); }, panelTestId: 'drawer-f',
    }));
    await act(async () => { doc.dispatchEvent(escEvent()); });
    expect(closes).toHaveLength(1);
    await act(async () => { await Promise.resolve(); });
    expect(getLayerDepth(), 'после Esc и размонтирования в стеке осталась запись').toBe(0);
  });
});