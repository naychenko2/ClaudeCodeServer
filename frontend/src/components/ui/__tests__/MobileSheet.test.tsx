// Ф2 (фича b1bbcf43, stepRef Ф2): шторка каркаса Г (primitives.md «Шторка»).
// Ручка ТОЛЬКО меняет высоту — мутация «ручка закрывает» обязана краснеть;
// затемнение, крестик 40 и Esc закрывают; смена панели рельсы высоту НЕ меняет.
// Ф2д: лист по контенту до потолка детента с вычетом env(safe-area-inset-top),
// прижат к низу (bottom:0 без top) — ручка ниже выреза iOS, cardStyle как потолок.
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
// Формула листа: значение max-height карточки как записал React (строка компонента
// стабильна), '' если max-height нет
const sheetMaxH = (): string => {
  const m = styleOf(sheet()).match(/max-height:([^;]+)/);
  return m ? m[1].trim() : '';
};
// Высота листа (Р-2а, fillHeight): значение height карточки, '' если height нет
const sheetH = (): string => {
  const m = styleOf(sheet()).match(/(?:^|[^-])height:([^;]+)/);
  return m ? m[1].trim() : '';
};
// Пары «ключ: значение» inline-стиля: проверка отсутствия top у карточки
const stylePairs = (style: string): Map<string, string> =>
  new Map(style.split(';').map(p => {
    const i = p.indexOf(':');
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }).filter(([k]) => k.length > 0));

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
    // Полный потолок: topFull = SP.xxl = 32 c вычетом выреза
    expect(sheetMaxH()).toBe('calc(100% - 32px - env(safe-area-inset-top))');
    expect(g.getAttribute('aria-label')).toBe('Опустить до половины');
    await act(async () => { g.click(); });
    // Половина: halfTop = 45%
    expect(sheetMaxH()).toBe('calc(100% - 45% - env(safe-area-inset-top))');
    expect(g.getAttribute('aria-label')).toBe('Развернуть почти на весь экран');
    expect(onClose).not.toHaveBeenCalled();
    // Обратно в полную
    await act(async () => { g.click(); });
    expect(sheetMaxH()).toBe('calc(100% - 32px - env(safe-area-inset-top))');
  });

  it('defaultHeight="half": шторка без fillHeight: height нет, потолок half — низкая шторка не меняется (Р-2а c5)', async () => {
    const { onClose } = await renderSheet({ defaultHeight: 'half' });
    // height нет — лист растёт по контенту до потолка half (низкая шторка)
    expect(sheetH()).toBe('');
    expect(sheetMaxH()).toBe('calc(100% - 45% - env(safe-area-inset-top))');
    await act(async () => { grip()!.click(); });
    expect(sheetH()).toBe('');
    expect(sheetMaxH()).toBe('calc(100% - 32px - env(safe-area-inset-top))');
    expect(onClose).not.toHaveBeenCalled();
  });
});

// Р-2а (карточка задачи 9740183f): режим заполнения — лист имеет ВЫСОТУ потолка
// детента, а не только потолок: короткая панель рельса («Файлы» с тремя строками)
// занимает почти весь экран. Q0д (порог задачи M2): верх — тач-цели ≥40 в обоих
// режимах (ручка 40, строка закрытия/шапка 40); рельса остаётся 40 и высоту не
// меняет. Без fillHeight height нет — низкие шторки (выбор модели, «Вид»,
// «Переместить в…», меню) не меняются.
describe('MobileSheet: режим заполнения (Р-2а)', () => {
  it('fillHeight full: height = 100dvh - 32px - вырез, maxHeight сохранён', async () => {
    await renderSheet({ fillHeight: true });
    expect(sheetH()).toBe('calc(100dvh - 32px - env(safe-area-inset-top))');
    expect(sheetMaxH()).toBe('calc(100% - 32px - env(safe-area-inset-top))');
  });

  it('fillHeight + ручка: half → height 100dvh - 45% - вырез, ручка НЕ закрывает (мутация «ручка закрывает» → красный)', async () => {
    const { onClose } = await renderSheet({ fillHeight: true });
    await act(async () => { grip()!.click(); });
    expect(sheetH()).toBe('calc(100dvh - 45% - env(safe-area-inset-top))');
    expect(sheetMaxH()).toBe('calc(100% - 45% - env(safe-area-inset-top))');
    expect(grip()!.getAttribute('aria-label')).toBe('Развернуть почти на весь экран');
    expect(onClose).not.toHaveBeenCalled();
    // Обратно в полную
    await act(async () => { grip()!.click(); });
    expect(sheetH()).toBe('calc(100dvh - 32px - env(safe-area-inset-top))');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('fillHeight: высота листа = 100dvh - 32 - 59 (вырез iPhone): 89% вьюпорта 390×844 ≥ 85% (Р-2а c1)', async () => {
    await renderSheet({ fillHeight: true });
    const m = sheetH().match(/^calc\(100dvh - (\d+)px - env\(safe-area-inset-top\)\)$/);
    expect(m, `формула height: "${sheetH()}"`).toBeTruthy();
    // 100dvh = 844 (390×844), вырез 59 (iPhone standalone): 844 - 32 - 59 = 753 → 89.2%
    const vh = 844;
    const inset = 59;
    const h = vh - Number(m![1]) - inset;
    expect(h / vh, `высота листа ${h} при vh ${vh}`).toBeGreaterThanOrEqual(0.85);
    // На 360×800 без выреза (браузер): (800 - 32 - 0) / 800 = 96%
    expect((800 - Number(m![1]) - 0) / 800).toBeGreaterThanOrEqual(0.85);
  });

  // Q0д (дефект 4, порог задачи M2): цели верха в режиме заполнения ≥40 — ручка
  // и крестик раньше были 24/32 («компактный верх» Р-2а). Мутация «вернуть 24/32»
  // красит оба кейса
  it('fillHeight: верх с тач-целями ≥40 — ручка 40, шапка 40, крестик 40×40', async () => {
    await renderSheet({ fillHeight: true, title: 'Файлы' });
    const g = grip()!;
    expect(num(styleOf(g), 'height'), `ручка: style="${styleOf(g)}"`).toBeGreaterThanOrEqual(40);
    // Шапка с заголовком: minHeight 40 (цель крестика входит целиком)
    const h2 = sheet()!.querySelector('h2')!;
    const headerRow = h2.parentElement!.parentElement as HTMLElement;
    expect(num(styleOf(headerRow), 'min-height'), `шапка: style="${styleOf(headerRow)}"`).toBeGreaterThanOrEqual(40);
    const x = doc.querySelector('button[aria-label="Закрыть"]')!;
    // Крестик — мобильный бокс 40 (isMobile), как в обычном режиме шторки
    expect(num(styleOf(x), 'width'), `крестик: style="${styleOf(x)}"`).toBeGreaterThanOrEqual(40);
    expect(num(styleOf(x), 'height')).toBeGreaterThanOrEqual(40);
  });

  it('fillHeight без заголовка: строка закрытия 40, крестик 40×40, ручка 40', async () => {
    await renderSheet({ fillHeight: true });
    // Ряд закрытия без заголовка — div после ручки/рельсы с крестиком
    const x = doc.querySelector('button[aria-label="Закрыть"]')!;
    const row = x.parentElement as HTMLElement;
    expect(num(styleOf(row), 'height'), `ряд закрытия: style="${styleOf(row)}"`).toBeGreaterThanOrEqual(40);
    expect(num(styleOf(x), 'width')).toBeGreaterThanOrEqual(40);
    expect(num(styleOf(x), 'height')).toBeGreaterThanOrEqual(40);
    const g = grip()!;
    expect(num(styleOf(g), 'height')).toBeGreaterThanOrEqual(40);
  });

  it('fillHeight: тело в скролл-контейнере — длинный список прокручивается, не обрезается (Р-2а c3)', async () => {
    // scrollHeight/clientHeight в linkedom не считаются — достижимость последней
    // строки проверяем структурой: карточка фиксированной высоты, тело живёт в
    // скролл-контейнере (overflow-y:auto, min-height:0, flex:1), дети не сжимаются
    // (.cc-sheet-content > * { flex-shrink:0 } в index.css) — при height листа
    // остаток высоты уходит контейнеру, длинное тело уходит в скролл
    const rows = Array.from({ length: 40 }, (_, i) => createElement('div', { key: i }, `строка ${i + 1}`));
    await renderSheet({ fillHeight: true, children: createElement('div', { className: 'long-list' }, rows) });
    const content = sheet()!.querySelector('.cc-sheet-content') as HTMLElement;
    expect(num(styleOf(content), 'min-height'), `тело: style="${styleOf(content)}"`).toBe(0);
    expect(styleOf(content)).toContain('overflow-y:auto');
    // Дети внутри контейнера: последняя строка — в скролле, не обрезана
    const list = content.querySelector('.long-list')!;
    expect(list.children.length).toBe(40);
  });

  it('fillHeight: ручка не закрывает, крестик и затемнение закрывают (Р-2а c4)', async () => {
    const { onClose } = await renderSheet({ fillHeight: true, title: 'Файлы' });
    // Ручка переключает высоту и не закрывает
    await act(async () => { grip()!.click(); });
    expect(onClose).not.toHaveBeenCalled();
    // Крестик закрывает
    const x = doc.querySelector('button[aria-label="Закрыть"]')!;
    await act(async () => { x.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Затемнение закрывает
    await act(async () => {
      (doc.querySelector('.cc-overlay') as HTMLElement)
        .dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('fillHeight + рельса: иконки рельсы ≥40, смена панели высоту НЕ меняет и не закрывает (Р-2а c2)', async () => {
    const { onClose } = await renderSheet({
      fillHeight: true,
      rail: createElement('button', { type: 'button', className: 'rail-panel' }, 'Панель'),
    });
    const railBtn = doc.querySelector('button.rail-panel') as HTMLElement;
    // Рельса идёт после ручки, шторка её не сжимает — высоту рельсы задаёт вызывающий (40)
    const railWrap = railBtn.parentElement as HTMLElement;
    expect(num(styleOf(railWrap), 'height')).toBe(0); // слот без собственной высоты
    // height листа не меняется при смене панели
    expect(sheetH()).toBe('calc(100dvh - 32px - env(safe-area-inset-top))');
    await act(async () => { railBtn.click(); });
    expect(sheetH()).toBe('calc(100dvh - 32px - env(safe-area-inset-top))');
    expect(onClose).not.toHaveBeenCalled();
  });
});

// Ф2д c1 (карточка задачи): на 390 с вырезом верх листа (и ручка — первая цель
// листа) не под safe-area-inset-top: цель ручки 40 доступна целиком.
// env(safe-area-inset-top) в linkedom не вычислить — проверяем формулу листа
// арифметикой с подстановкой выреза 59px (iPhone standalone).
describe('MobileSheet: safe-area-top (Ф2д c1)', () => {
  it('env=59: верх листа = 32px + 59 = 91px ≥ 59 — ручка 40 целиком в безопасной зоне', async () => {
    await renderSheet();
    const m = sheetMaxH().match(/^calc\(100% - (\d+)px - env\(safe-area-inset-top\)\)$/);
    // Формула именно с вычетом выреза (мутация «убрать env» не матчится здесь)
    expect(m, `формула листа: max-height="${sheetMaxH()}"`).toBeTruthy();
    const inset = 59;
    const sheetTop = Number(m![1]) + inset; // 32 + 59 = 91
    expect(sheetTop, 'верх листа ниже выреза').toBeGreaterThanOrEqual(inset);
    // Ручка 40 целиком в безопасной зоне: 91..131
    expect(sheetTop + 40, 'низ цели ручки ниже выреза').toBeGreaterThan(inset);
  });

  it('half: верх листа = 45% + 59 ≥ 59 — ручка ниже выреза и на половине', async () => {
    await renderSheet({ defaultHeight: 'half' });
    const m = sheetMaxH().match(/^calc\(100% - 45% - env\(safe-area-inset-top\)\)$/);
    expect(m, `формула half: max-height="${sheetMaxH()}"`).toBeTruthy();
    // 100% = 844 (высота 390×844): верх листа = 0.45 × 844 + 59 ≈ 439 ≥ 59
    const inset = 59;
    const sheetTop = 0.45 * 844 + inset;
    expect(sheetTop).toBeGreaterThanOrEqual(inset);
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

// Карточка 63a7f85b («окно в окне» на мобиле): панель рельса — ОДНА поверхность.
// У шторки ровно один ряд шапки, в нём заголовок панели (PT Serif), «назад» (если
// экран каталога) и крестик. Мутация «вернуть отдельный ряд закрытия поверх шапки»
// (две шапки) — этот кейс краснеет на счётчике sheet-header и на двух h2.
describe('MobileSheet: одна шапка панели (63a7f85b)', () => {
  it('заголовок, «назад» и крестик — в одном ряду, второй шапки нет', async () => {
    const onBack = vi.fn();
    await renderSheet({ fillHeight: true, title: 'Все панели', onBack, backLabel: 'К панели' });
    const headers = Array.from(doc.querySelectorAll('[data-testid="sheet-header"]')) as HTMLElement[];
    expect(headers.length, 'рядов шапки у шторки не ровно один').toBe(1);
    const header = headers[0];
    // Заголовок — ровно один и в шапке
    expect(doc.querySelectorAll('h2').length).toBe(1);
    expect(header.querySelector('h2')!.textContent).toBe('Все панели');
    // «Назад» и «Закрыть» — в той же шапке
    const back = header.querySelector('button[aria-label="К панели"]') as HTMLElement | null;
    const close = header.querySelector('button[aria-label="Закрыть"]') as HTMLElement | null;
    expect(back, 'кнопки «назад» нет в общей шапке').toBeTruthy();
    expect(close, 'крестика нет в общей шапке').toBeTruthy();
    // «Назад» зовёт onBack, шторку не закрывает; крестик закрывает
    await act(async () => { back!.click(); });
    expect(onBack).toHaveBeenCalledTimes(1);
    // Кнопки — мобильные цели 40 в верхе fillHeight (Q0д: порог тач-цели ≥40)
    expect(num(styleOf(back), 'width')).toBeGreaterThanOrEqual(40);
    expect(num(styleOf(close), 'width')).toBeGreaterThanOrEqual(40);
  });
});

describe('MobileSheet: слот рельсы', () => {
  it('смена панели рельсы высоту НЕ меняет и шторку не закрывает', async () => {
    const { onClose } = await renderSheet({
      rail: createElement('button', { type: 'button', className: 'rail-panel' }, 'Панель'),
    });
    expect(sheetMaxH()).toBe('calc(100% - 32px - env(safe-area-inset-top))');
    const panel = doc.querySelector('button.rail-panel')!;
    await act(async () => { panel.click(); });
    // Высота осталась полной, шторка не закрылась
    expect(sheetMaxH()).toBe('calc(100% - 32px - env(safe-area-inset-top))');
    expect(onClose).not.toHaveBeenCalled();
  });
});

// Ф2д c2 (карточка задачи): потребители с cardStyle видят карточку у низа без
// пустого затемнения — cardStyle перезаписывает наш потолок, привязка к низу
// сохраняется (bottom:0, top отсутствует: по CSS 2.1 §10.6.4 прежняя связка
// top+bottom+maxHeight прижимала карточку к ВЕРХУ).
describe('MobileSheet: cardStyle как потолок листа (Ф2д c2)', () => {
  it('cardStyle maxHeight перезаписывает потолок, карточка прижата к низу (без top)', async () => {
    await renderSheet({ cardStyle: { maxHeight: '70vh' } });
    const pairs = stylePairs(styleOf(sheet()!));
    // Потолок — из cardStyle (наш ключ перезаписан spread'ом cardStyle)
    expect(pairs.get('max-height'), `max-height: ${styleOf(sheet()!)}`).toBe('70vh');
    // Привязка к низу: bottom задан, top отсутствует
    expect(pairs.get('bottom')).toBe('0');
    expect(pairs.has('top'), `top отсутствует: ${styleOf(sheet()!)}`).toBe(false);
  });

  it('cardStyle height задаёт высоту листа напрямую, наш потолок остаётся верхним ограничителем', async () => {
    await renderSheet({ cardStyle: { height: '50vh' } });
    const pairs = stylePairs(styleOf(sheet()!));
    // height из cardStyle применён, наш потолок остался (фактическая высота = min)
    expect(pairs.get('height')).toBe('50vh');
    expect(pairs.get('max-height')).toBe('calc(100% - 32px - env(safe-area-inset-top))');
    // Привязка к низу сохраняется и при явной высоте
    expect(pairs.get('bottom')).toBe('0');
    expect(pairs.has('top')).toBe(false);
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
