// Ш3 (макет 05): доступность контролов в ШАПКЕ панели списка чатов (inHeader-ветка).
//   1. Ни одна кнопка шапки не остаётся без доступного имени (aria-label или текст).
//   2. Кнопки «Группировка», «Архивные» и «Новый чат» несут явный aria-label — короткое
//      имя действия — и сохраняют title (подсказку с текущим режимом).
// Рендер — настоящий ChatListToolbar в fake-DOM (паттерн ChatListToolbar.privateMenu.test.ts).
// Шапка моделируется контекстом PanelHeaderSlotContext (как делает PanelShell): el/elPinned —
// узлы-слоты, в которые PanelHeaderSlot телепортирует контролы; без контекста тулбар
// рисовался бы строкой в теле — это другая раскладка, не шапка.
import { createElement } from 'react';
import { act } from 'react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeDom, mount, findNodeByAttr, textNodes } from '../chat/__tests__/fakeDom';
import { defaultChatFilters } from '../../lib/chatFilters';
import { ChatListToolbar } from '../ChatListToolbar';
import { PanelHeaderSlotContext, type PanelHeaderSlotValue } from '../ui/panelHeaderSlotContext';

installFakeDom();

const doc = () => (globalThis as { document: any }).document;

let current: ReturnType<typeof mount>['root'] | null = null;

// Все кнопки шапки: обход обоих слотов (обычный и закреплённый)
function headerButtons(el: any, pinned: any) {
  const out: any[] = [];
  const walk = (n: any): void => {
    if (n.nodeType === 1 && n.nodeName === 'BUTTON') out.push(n);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(el);
  walk(pinned);
  return out;
}

// Доступное имя кнопки: явный aria-label, иначе текст содержимого (как его считает
// скринридер). Пустое — дефект: иконку без имени не отличить от соседней.
function accessibleName(btn: any): string {
  return String(btn.getAttribute('aria-label') ?? '') || textNodes(btn).join('').trim();
}

function renderHeader() {
  const el = doc().createElement('div');
  const pinned = doc().createElement('div');
  doc().body.appendChild(el);
  doc().body.appendChild(pinned);
  const ctx: PanelHeaderSlotValue = {
    hasHeader: true,
    el,
    elLeft: null,
    elPinned: pinned,
    hold: () => {},
  };
  const props: ComponentProps<typeof ChatListToolbar> = {
    onNew: () => {},
    sessions: [],
    filters: defaultChatFilters(),
    patch: () => {},
    allPersonas: [],
    hiddenCount: 0,
  };
  const m = mount(
    createElement(PanelHeaderSlotContext.Provider, { value: ctx },
      createElement(ChatListToolbar, props)),
  );
  current = m.root;
  return { el, pinned };
}

afterEach(() => {
  const r = current;
  current = null;
  if (r) act(() => { r.unmount(); });
});

describe('шапка панели: каждая кнопка имеет доступное имя', () => {
  it('в слотах шапки нет ни одной кнопки с пустым доступным именем', () => {
    const { el, pinned } = renderHeader();
    const buttons = headerButtons(el, pinned);
    expect(buttons.length, 'в шапке есть кнопки контролов').toBeGreaterThanOrEqual(5);
    const nameless = buttons.filter(b => !accessibleName(b));
    expect(nameless.map(b => String(b.getAttribute('title') ?? '<без title>')), 'кнопки без имени').toEqual([]);
  });
});

describe('шапка панели: явные aria-label трёх кнопок, title сохранён', () => {
  it('«Группировка» — aria-label короткого действия, title с текущим режимом остался', () => {
    const { el } = renderHeader();
    const btn = findNodeByAttr(el, 'aria-label', 'Группировка');
    expect(btn, 'кнопка «Группировка» не найдена по aria-label').not.toBeNull();
    const title = btn!.getAttribute('title') ?? '';
    expect(title.startsWith('Группировка:'), `title потерян или изменён: ${title}`).toBe(true);
  });

  it('«Архивные» — явный aria-label, title сохранён', () => {
    const { el } = renderHeader();
    const btn = findNodeByAttr(el, 'aria-label', 'Архивные');
    expect(btn, 'кнопка «Архивные» не найдена по aria-label').not.toBeNull();
    expect(btn!.getAttribute('title'), 'title потерян').toBe('Архивные');
  });

  it('«+» в закреплённом слоте — явный aria-label «Новый чат», title сохранён', () => {
    const { el, pinned } = renderHeader();
    const btn = findNodeByAttr(pinned, 'aria-label', 'Новый чат') ?? findNodeByAttr(el, 'aria-label', 'Новый чат');
    expect(btn, 'кнопка «+» не найдена по aria-label').not.toBeNull();
    expect(btn!.getAttribute('title'), 'title потерян').toBe('Новый чат');
  });
});
