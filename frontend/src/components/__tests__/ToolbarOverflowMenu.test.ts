// Точка-индикатор на триггере ToolbarOverflowMenu (шаг W2-2, план хвостов LLM-wiki).
// Контракт пропа indicator: number>0 — счётчик-бейдж, true — точка, ReactNode — как есть.
// Дефект: в ветке триггера с подписью точка для true не рисовалась никогда (nodeIndicator
// на boolean даёт null), а вызов NotificationsPage («Фильтр» + indicator={… ? true : undefined})
// ждал её всё это время. Иконочная ветка не меняется: там точка была и раньше — рисовать
// её дважды (и здесь, и там) значило бы двойную точку у Вики и локальной модели.
//
// Рендер — статический (renderToStaticMarkup, как headerHtml в WikiChatActions.test.ts:604):
// эффекты в SSR не работают, меню закрыто — в разметке только триггер; точка считается по
// метрикам dotBadge (8×8, круг) — в закрытом триггере такой стиль даёт только она
// (бейдж-счётчик — 999px, скругление кнопки — 10px, «⋯»-кнопка — 32px; элементы меню
// при закрытом состоянии не рендерятся вовсе).
//
// Мутации этого прогона (вывод — в отчёте задачи):
// (1) убрать строку true в ветке triggerLabel → «с подписью + true — ровно 1 точка» краснеет.

import { act, createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { C } from '../../lib/design';
import { ToolbarOverflowMenu, type OverflowItem } from '../ToolbarOverflowMenu';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../chat/__tests__/fakeDom';

// Метрики точки из dotBadge компонента (8×8, круг). Порядок в строке — порядок полей
// объекта стиля; сигнатура уникальна для точки в закрытом триггере (см. шапку файла).
const DOT_SIG = 'width:8px;height:8px;border-radius:50%';
function dots(html: string): string[] {
  return html.match(new RegExp(`${DOT_SIG}[^"]*`, 'g')) ?? [];
}

const ITEMS: OverflowItem[] = [{ key: 'x', label: 'Пункт' }];

// Закрытый триггер: с подписью — тот же вызов, что «Фильтр» в NotificationsPage;
// без подписи — дефолтный иконочный «⋯»
function htmlWith(indicator: number | boolean | ReactNode | undefined, labeled: boolean): string {
  const props: { items: OverflowItem[]; triggerLabel?: string; indicator?: number | boolean | ReactNode } =
    { items: ITEMS, indicator };
  if (labeled) props.triggerLabel = 'Фильтр';
  return renderToStaticMarkup(createElement(ToolbarOverflowMenu, props));
}

describe('Триггер с подписью (W2-2)', () => {
  it('triggerLabel + indicator={true} — ровно 1 точка цвета accent', () => {
    const d = dots(htmlWith(true, true));
    expect(d.length).toBe(1);
    expect(d[0]).toContain(`background:${C.accent}`);
  });

  it('triggerLabel + undefined/false/0 — ни точки, ни бейджа', () => {
    for (const ind of [undefined, false, 0]) {
      const html = htmlWith(ind, true);
      expect(dots(html).length).toBe(0);
      expect(html).not.toContain('border-radius:999px');
    }
  });

  it('triggerLabel + indicator={3} — бейдж «3» в строке, точки нет', () => {
    const html = htmlWith(3, true);
    expect(html).toContain('>3</span>');
    expect(html).toContain('border-radius:999px');
    expect(dots(html).length).toBe(0);
  });
});

describe('Иконочный триггер — поведение не меняется', () => {
  it('icon + indicator={true} — ровно 1 точка (не задваивается)', () => {
    expect(dots(htmlWith(true, false)).length).toBe(1);
  });

  it('icon + ReactNode — ровно 1 узел «как есть», без точки от компонента', () => {
    const own = createElement('span', { 'data-own': '1', style: { width: 9, height: 9, borderRadius: 2, background: C.textMuted } });
    const html = htmlWith(own, false);
    expect((html.match(/data-own="1"/g) ?? []).length).toBe(1);
    expect(dots(html).length).toBe(0);
  });
});

// === Ш12: заголовки групп (section) ===
// Пункт с section получает заголовок группы: он рисуется ОДИН раз перед первым пунктом
// группы (на смене значения по порядку списка). Пункты без section — разметка прежняя:
// заголовка над ними нет. Заголовок — role=heading + aria-level=2 (тот же приём, что
// SectionTitle в FilterBar и groupHeaderStyle у фильтров), доступный и не пункт меню.
// Мутация (вывод — в отчёте задачи): «не рендерить заголовок» (убрать ветку head) →
// красный «заголовки ровно по одному, в порядке групп».
type SeqNode = { nodeType: number; nodeName: string; childNodes: SeqNode[] };
function openMenu(items: OverflowItem[]): SeqNode {
  installFakeDom();
  const win = globalThis as any;
  if (!win.window.addEventListener) {
    const listeners: Record<string, Set<Function>> = {};
    win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
    win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
    win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
  }
  if (!win.document.querySelector) win.document.querySelector = () => null;
  if (!win.getComputedStyle) win.getComputedStyle = () => ({ overflowY: 'visible' });
  const { container } = mount(createElement(ToolbarOverflowMenu, { items }));
  const trigger = findNodeByAttr(container, 'aria-label', 'Ещё');
  expect(trigger, 'триггер ⋯').not.toBeNull();
  act(() => { (reactProps(trigger!)!.onClick as () => void)(); });
  return (globalThis as any).document.body as unknown as SeqNode;
}
// Область — последний портал в body (порталы предыдущих открытых меню не анмонтированы).
function seq(body: SeqNode): { kind: 'head' | 'item'; text: string }[] {
  const root = body.childNodes[body.childNodes.length - 1];
  expect(root, 'портал меню в body').toBeDefined();
  const out: { kind: 'head' | 'item'; text: string }[] = [];
  const walk = (x: SeqNode) => {
    const g = (n: string) => (x as unknown as { getAttribute?: (a: string) => string | null }).getAttribute?.(n);
    if (x.nodeType === 1 && g('role') === 'heading' && g('aria-level') === '2') out.push({ kind: 'head', text: textNodes(x as never).join('') });
    else if (x.nodeType === 1 && g('role') === 'menuitem') out.push({ kind: 'item', text: textNodes(x as never).join('') });
    for (const ch of x.childNodes) walk(ch);
  };
  walk(root);
  return out;
}

describe('Заголовки групп (Ш12)', () => {
  afterEach(() => { uninstallFakeDom(); });

  it('section: заголовки ровно по одному, перед своей группой; без section — без заголовка', () => {
    const body = openMenu([
      { key: 'a', label: 'Пункт А', section: 'Состоянием' },
      { key: 'b', label: 'Пункт Б', section: 'Состоянием' },
      { key: 'c', label: 'Пункт В' },
      { key: 'd', label: 'Пункт Г', section: 'Завершить' },
    ]);
    const s = seq(body);
    expect(s.filter(x => x.kind === 'head').map(x => x.text), 'заголовки — по одному на группу').toEqual(['Состоянием', 'Завершить']);
    expect(s.map(x => `${x.kind}:${x.text}`), 'порядок: заголовок перед первым пунктом группы').toEqual([
      'head:Состоянием', 'item:Пункт А', 'item:Пункт Б', 'item:Пункт В', 'head:Завершить', 'item:Пункт Г',
    ]);
  });

  it('без section ни у одного пункта — заголовков нет вовсе (разметка прежняя)', () => {
    const body = openMenu([{ key: 'x', label: 'Пункт' }, { key: 'y', label: 'Пункт 2' }]);
    expect(seq(body).filter(x => x.kind === 'head').length, 'заголовков нет').toBe(0);
  });
});

// === ccee2e31: мобильная шторка — тап по пункту ===
// Мобильное меню — боттом-шит (портал в body). Глобальный document.mousedown
// считал тап по пункту кликом «вне» (шит не входит ни в rootRef, ни в menuRef)
// и закрывал шторку на mousedown — до click дело не доходило, действие пункта
// не срабатывало вовсе. Гейт: на мобиле закрытие по внешнему mousedown не
// вешается (тот же гейт, что в AvatarMenu); шит закрывается по фону механизмом
// MobileSheet. Мутация (вывод — в отчёте задачи): снять гейт !isMobile →
// «шторка живёт после mousedown» краснеет.
function findByTextClickable(root: SeqNode, part: string): SeqNode | null {
  let hit: SeqNode | null = null;
  const walk = (x: SeqNode): void => {
    if (hit) return;
    if (x.nodeType === 1) {
      const props = reactProps(x as never) as Record<string, unknown> | null;
      const clickable = typeof props?.onClick === 'function';
      if (clickable && textNodes(x as never).join('').includes(part)) { hit = x; return; }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

// Мобильная шторка: тот же harness, что у openMenu, но isMobile — рендер уходит
// в портал MobileSheet в body
function openMobileMenu(items: OverflowItem[]): SeqNode {
  installFakeDom();
  const win = globalThis as any;
  if (!win.window.addEventListener) {
    const listeners: Record<string, Set<Function>> = {};
    win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
    win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
    win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
  }
  if (!win.document.querySelector) win.document.querySelector = () => null;
  if (!win.getComputedStyle) win.getComputedStyle = () => ({ overflowY: 'visible' });
  const { container } = mount(createElement(ToolbarOverflowMenu, { items, isMobile: true }));
  const trigger = findNodeByAttr(container, 'aria-label', 'Ещё');
  expect(trigger, 'триггер ⋯').not.toBeNull();
  act(() => { (reactProps(trigger!)!.onClick as () => void)(); });
  return (globalThis as any).document.body as unknown as SeqNode;
}

describe('Мобильная шторка: тап по пункту (ccee2e31)', () => {
  afterEach(() => { uninstallFakeDom(); });

  it('тап по пункту выполняет действие; шторка не закрывается раньше по mousedown', () => {
    const onClick = vi.fn();
    const body = openMobileMenu([{ key: 'rename', label: 'Переименовать', onClick }]);
    const row = findByTextClickable(body, 'Переименовать');
    expect(row, 'строка шторки в body').not.toBeNull();
    // Реальный тап: mousedown предшествует click. Разыгрываем его по слушателям
    // document — именно там живёт закрытие «по клику вне»
    const doc = (globalThis as any).document;
    act(() => {
      for (const fn of [...((doc.listeners['mousedown'] as Set<Function>) ?? [])]) fn({ target: row });
    });
    expect(findByTextClickable(body, 'Переименовать'), 'шторка живёт после mousedown по пункту').not.toBeNull();
    act(() => { (reactProps(row as never)!.onClick as (e: unknown) => void)({}); });
    expect(onClick, 'действие пункта сработало').toHaveBeenCalledTimes(1);
  });
});
