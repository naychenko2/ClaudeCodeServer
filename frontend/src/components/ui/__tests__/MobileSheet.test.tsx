// Ф2 (фича b1bbcf43, stepRef Ф2): шторка каркаса Г (primitives.md «Шторка»).
// Ручка ТОЛЬКО меняет высоту — мутация «ручка закрывает» обязана краснеть;
// затемнение, крестик 40 и Esc закрывают; смена панели рельсы высоту НЕ меняет.
// Окружение — node + linkedom, как в мобильных тестах Ф1 (mobileTargets.test.tsx):
// размеры читаются по inline-стилю, клики — el.click() и dispatchEvent.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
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

// useIsMobileModal (ModalActions) построен на hooks/useMediaQuery — useSyncExternalStore
// с жёстким () => false в SSR и на matchMedia в клиенте: и то и другое в linkedom
// не отражает ширину 360. Для кейса ModalActions мокаем модуль флагом из кейса;
// больше его в этом файле никто не зовёт.
const modalState = vi.hoisted(() => ({ mobile: false }));
vi.mock('../../../hooks/useMediaQuery', () => ({
  useMediaQuery: () => modalState.mobile,
}));

const { MobileSheet } = await import('../MobileSheet');
const { IconButton } = await import('../IconButton');
const { ModalActions } = await import('../ModalActions');

// Портал шторки живёт в doc.body, поэтому все элементы ищем по документу
const sheet = () => doc.querySelector('.cc-sheet-card') as HTMLElement | null;
const grip = () => doc.querySelector('button.cc-sheet-grip') as HTMLElement | null;
const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');
// Размер по inline-стилю (в linkedom именованные свойства CSSStyleDeclaration не открыты)
const num = (style: string, prop: string): number =>
  Number(style.match(new RegExp(`(?:^|[^-])${prop}:\\s*([\\d.]+)px`))?.[1] ?? 0);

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

// c3 (каркас Г, ширина 360): цели примитивов шторки — по inline-стилям, как в
// PanelRail.touchSize.test.tsx. isMobile=true в linkedom соответствует узкому экрану.
describe('MobileSheet: мобильные цели 360 (c3)', () => {
  it('цель ручки ≥40×40 (полоса 36×4 в цели во всю ширину × 40)', async () => {
    await renderSheet();
    const g = grip()!;
    // Ширина цели — вся полоса листа (width:100%), высота — ровно 40
    expect(styleOf(g)).toContain('width:100%');
    expect(num(styleOf(g), 'height'), `ручка: style="${styleOf(g)}"`).toBeGreaterThanOrEqual(40);
  });

  it('цель крестика 40×40 (мутация «крестик 32» → красный)', async () => {
    await renderSheet({ title: 'Панель' });
    const x = doc.querySelector('button[aria-label="Закрыть"]')!;
    expect(num(styleOf(x), 'width'), `крестик: style="${styleOf(x)}"`).toBe(40);
    expect(num(styleOf(x), 'height')).toBe(40);
  });

  it('иконки слота рельсы ≥40×40 — слот передаёт рельсу как есть', async () => {
    // Пример рельсы — IconButton isMobile, как соберёт её П5 («рельса панелей —
    // пять иконок 40 с бейджами»): шторка не сжимает и не режет слот
    const railBtn = (label: string) => createElement(IconButton, {
      size: 'md', isMobile: true, ariaLabel: label, children: null,
    });
    await renderSheet({ rail: createElement('div', null, railBtn('Чаты'), railBtn('Файлы')) });
    const railWrap = sheet()!.querySelector('.cc-sheet-grip')!.nextElementSibling as HTMLElement;
    for (const b of Array.from(railWrap.querySelectorAll('button')) as HTMLElement[]) {
      expect(num(styleOf(b), 'width'), `иконка рельсы: style="${styleOf(b)}"`).toBeGreaterThanOrEqual(40);
      expect(num(styleOf(b), 'height')).toBeGreaterThanOrEqual(40);
    }
  });

  it('ModalActions на мобиле: кнопки 48 столбиком, фокус на «Отмене»', async () => {
    modalState.mobile = true;
    const host = doc.createElement('div');
    doc.getElementById('root')!.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      root.render(createElement(ModalActions, {
        confirmLabel: 'Удалить', confirmVariant: 'danger', onConfirm: () => {}, onCancel: () => {},
      }));
    });
    const col = host.firstElementChild as HTMLElement;
    expect(styleOf(col)).toContain('flex-direction:column');
    const btns = Array.from(col.querySelectorAll('button')) as HTMLElement[];
    expect(btns.length).toBe(2);
    for (const b of btns) {
      // Высоту главной кнопки Button держит minHeight (height у lg нет — см. mobileTargets)
      expect(num(styleOf(b), 'min-height'), `кнопка 48: style="${styleOf(b)}"`).toBe(48);
    }
    // Опасное действие сверху, «Отмена» под ним и в фокусе при открытии
    expect(btns[0].textContent).toBe('Удалить');
    expect(btns[1].textContent).toBe('Отмена');
    // Клиентский React autoFocus фокус ставит в commit, атрибут в DOM не пишет:
    // наличие автоперехода проверяем статическим рендером (SSR рисует autofocus="")
    const ssr = renderToStaticMarkup(createElement(ModalActions, {
      confirmLabel: 'Удалить', confirmVariant: 'danger', onConfirm: () => {}, onCancel: () => {},
    }));
    // Опасная кнопка идёт первой (столбик), «Отмена» — второй
    expect(ssr.indexOf('Удалить'), 'мобильный порядок: опасная сверху').toBeLessThan(ssr.indexOf('Отмена'));
    // Тег кнопки «Отмена» несёт autofocus
    const idxCancel = ssr.indexOf('Отмена');
    const tagStart = ssr.lastIndexOf('<button', idxCancel);
    const cancelTag = ssr.slice(tagStart, ssr.indexOf('>', tagStart) + 1);
    expect(cancelTag, `cancel-тег: ${cancelTag}`).toContain('autofocus');
    root.unmount();
    modalState.mobile = false;
  });
});

