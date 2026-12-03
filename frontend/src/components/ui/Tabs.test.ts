// Запас кольца на полосе вкладок (дефект 01a1af3e, замер Веры e9f3f875):
// tablist с overflow-x:auto обрезает содержимое по padding-краю — при нижнем
// padding 0 нижние 4 px кольца фокуса вкладки срезались (запас был 1 px, снизу
// видно 2 px из 4). Поэтому:
//  • низ tablist — запас SP.sm: кольцо (наружный радиус 4 px, страж design.test.ts)
//    помещается по построению, на 1280 и на 360;
//  • линия полосы — не на tablist: она на вызывающем (полосы страницы фичи и экрана
//    этапа уже держат свою) — линия в 1 px от нижнего края вкладки срезала бы кольцо;
//  • полоса страницы фичи: линия остаётся на обёртке, её место не двигается.
// Мутации (проверены прогоном): вернуть нижний padding 0 → «запас» красный;
// вернуть tablist свою borderBottom → «линии нет на tablist» красный.
import { createElement } from 'react';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { C, SP } from '../../lib/design';
import { Tabs } from './Tabs';
import { FeaturePageTabs } from '../feature/FeaturePageTabs';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr } from '../chat/__tests__/fakeDom';

type AnyNode = {
  style?: Record<string, string>;
  getAttribute?: (a: string) => string | null;
  childNodes?: AnyNode[];
};

function tablistOf(node: AnyNode): AnyNode | null {
  if (node.getAttribute?.('role') === 'tablist') return node;
  for (const ch of node.childNodes ?? []) {
    const hit = tablistOf(ch);
    if (hit) return hit;
  }
  return null;
}

function bottomPad(st: Record<string, string>): number {
  // inline padding вида «4px 8px 8px» → нижний компонент в px.
  return Number((st.padding ?? '').trim().split(/\s+/)[2]?.replace('px', ''));
}

beforeAll(() => { installFakeDom(); });
afterAll(() => { uninstallFakeDom(); });

describe('полоса вкладок: запас под кольцо фокуса', () => {
  it('кит: tablist прокручивается, низ — запас ≥4 px, своей линии на tablist нет', () => {
    const { root, container } = mount(createElement(Tabs, {
      value: 'a',
      items: [{ value: 'a', label: 'А' }, { value: 'b', label: 'Б' }],
      onChange: () => {},
      ariaLabel: 'тест',
    }));
    const tl = tablistOf(container as unknown as AnyNode);
    expect(tl, 'tablist найден').not.toBeNull();
    const st = tl!.style ?? {};
    expect(st.overflowX, 'полоса остаётся прокручиваемой').toBe('auto');
    expect(bottomPad(st), 'запас под кольцо (наружный радиус 4 px)').toBeGreaterThanOrEqual(4);
    expect(st.borderBottom, 'линия полосы не на tablist').toBeFalsy();
    root.unmount();
  });

  it('полоса страницы фичи: линия на обёртке; на tablist — запас и без линии', () => {
    const { root, container } = mount(createElement(FeaturePageTabs, {
      value: 'progress',
      onChange: () => {},
      isMobile: false,
      progressLabel: 'Ход',
    }));
    const wrap = findNodeByAttr(container, 'data-testid', 'feature-page-tabs');
    expect(wrap, 'полоса на месте').not.toBeNull();
    expect(wrap!.style?.borderBottom, 'линия полосы — на обёртке, как была').toContain(C.borderLight);
    const tl = tablistOf(wrap as unknown as AnyNode);
    expect(tl, 'tablist внутри полосы').not.toBeNull();
    const st = tl!.style ?? {};
    expect(st.borderBottom, 'линия не дублируется на tablist').toBeFalsy();
    expect(bottomPad(st), 'запас под кольцо снизу').toBeGreaterThanOrEqual(4);
    root.unmount();
  });
});
