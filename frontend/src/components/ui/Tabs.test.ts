// Запас кольца на полосе вкладок (дефект 01a1af3e, замер Веры e9f3f875):
// tablist с overflow-x:auto обрезает содержимое по padding-краю — при нижнем
// padding 0 нижние 4 px кольца фокуса вкладки срезались (запас был 1 px, снизу
// видно 2 px из 4). Поэтому:
//  • низ tablist — запас SP.sm: кольцо (наружный радиус 4 px, страж design.test.ts)
//    помещается по построению, на 1280 и на 360;
//  • линия полосы — не на tablist: она на вызывающем (полосы страницы фичи и экрана
//    этапа уже держат свою) — линия в 1 px от нижнего края вкладки срезала бы кольцо;
//  • полоса страницы фичи: линия остаётся на обёртке, её место не двигается.
//
// Подчёркивание активной вкладки — на линии полосы (доработка замера c5c0578a,
// дефект b136a9dd): при запасе снизу borderBottom кнопки оторвался от линии на
// величину запаса (замер: 7–8 px, «черта висит в воздухе»). Поэтому подчёркивание —
// отдельная полоса внутри кнопки (position:absolute), опущенная на тот же запас:
// её нижний край совпадает с внутренним краем линии обёртки (зазор 0). Проверяем
// это равенством: bottom полосы = −(нижний padding tablist) — при inline-стилях
// это и есть совпадение по Y с линией. borderBottom кнопки при этом нет — иначе
// черта задвоится.
// Мутации (проверены прогоном): вернуть нижний padding 0 → «запас» красный;
// вернуть tablist свою borderBottom → «линии нет на tablist» красный;
// убрать полосу подчёркивания или поднять её на bottom:0 → «на линии» красный.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function tabsOf(node: AnyNode): AnyNode[] {
  const out: AnyNode[] = [];
  if (node.getAttribute?.('role') === 'tab') out.push(node);
  for (const ch of node.childNodes ?? []) out.push(...tabsOf(ch));
  return out;
}

function underlineOf(tab: AnyNode): AnyNode | null {
  for (const ch of tab.childNodes ?? []) {
    if (ch.getAttribute?.('data-testid') === 'tab-underline') return ch;
  }
  return null;
}

function px(v: unknown): number {
  // значение inline-стиля вида '-8px' | 2 → число в px.
  return Number(String(v ?? '').replace('px', ''));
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

// Подчёркивание — на линии полосы (доработка c5c0578a / b136a9dd). В терминах
// inline-стилей «лежит на линии» = нижний край полосы совпадает с внутренним
// краем линии обёртки: полоса опущена от кнопки ровно на нижний padding tablist
// (тот, что поднимает кнопку над линией). Равенство bottom = −padding и есть
// проверка совпадения по Y; зазор в любую сторону её ломает.
describe('подчёркивание активной вкладки: на линии полосы', () => {
  it('кит: черта — отдельная полоса на линии, у кнопки своего borderBottom нет', () => {
    const { root, container } = mount(createElement(Tabs, {
      value: 'a',
      items: [{ value: 'a', label: 'А' }, { value: 'b', label: 'Б' }],
      onChange: () => {},
      ariaLabel: 'тест',
    }));
    const tl = tablistOf(container as unknown as AnyNode)!;
    const tabs = tabsOf(tl);
    const active = tabs.find((t) => t.getAttribute?.('aria-selected') === 'true');
    expect(active, 'активная вкладка есть').not.toBeNull();
    expect(active!.style?.borderBottom, 'underline не borderBottom: иначе задвоится').toBeFalsy();
    const under = underlineOf(active!);
    expect(under, 'полоса подчёркивания есть').not.toBeNull();
    const us = under!.style ?? {};
    expect(us.position, 'полоса не занимает место в ряду').toBe('absolute');
    expect(px(us.height), 'толщина черты — прежние 2 px').toBe(2);
    expect(us.background, 'цвет — accent').toBe(C.accent);
    expect(px(us.bottom), 'низ полосы — на внутреннем крае линии (зазор 0)').toBe(-bottomPad(tl.style ?? {}));
    const inactive = tabs.find((t) => t.getAttribute?.('aria-selected') !== 'true');
    expect(underlineOf(inactive!), 'у неактивной вкладки черты нет').toBeNull();
    root.unmount();
  });

  it('полоса страницы фичи: черта активной вкладки стоит на линии обёртки', () => {
    const { root, container } = mount(createElement(FeaturePageTabs, {
      value: 'progress',
      onChange: () => {},
      isMobile: false,
      progressLabel: 'Ход',
    }));
    const wrap = findNodeByAttr(container, 'data-testid', 'feature-page-tabs');
    expect(wrap!.style?.borderBottom, 'линия — на обёртке').toContain(C.borderLight);
    const tl = tablistOf(wrap as unknown as AnyNode)!;
    const active = tabsOf(tl).find((t) => t.getAttribute?.('aria-selected') === 'true')!;
    const under = underlineOf(active);
    expect(under, 'черта есть').not.toBeNull();
    expect(px(under!.style?.bottom), 'черта опущена ровно на запас — её низ на линии').toBe(-bottomPad(tl.style ?? {}));
    root.unmount();
  });
});

// Страж (дефект-сирота a7240ee8): линия полосы — на обёртке вызывающего. Список
// мест кита закреплён здесь: новый вызывающий без линии (или снятая с обёртки
// линия) краснеет в этом тесте, а не находится глазами Веры следующим прогоном.
describe('страж: каждый вызывающий кита держит линию полосы на обёртке', () => {
  const SRC = fileURLToPath(new URL('../../', import.meta.url)); // frontend/src
  // Продуктовые места (полоса фичи, экран этапа, панель генерации, окно настроек
  // ребёнка, окно черновика): если место пропало из списка или появилось новое —
  // тест красный, список правится осознанно.
  const EXPECTED = [
    'components/feature/FeaturePageTabs.tsx',
    'components/feature/FeatureStageScreen.tsx',
    'components/generation/GenerationPanel.tsx',
    'features/childMode/ChildSettingsWindow.tsx',
    'features/plugins/DraftCard.tsx',
  ];
  // Вне правила: сам кит (линии на tablist нет — тесты выше) и витрина кита
  // (dev/UiKitPage показывает примитив отдельно: полосы продукта там нет, и
  // обёртка с линией была бы правкой витрины, а не полосы).
  const EXCLUDED = new Set(['components/ui/Tabs.tsx', 'dev/UiKitPage.tsx']);
  // Обёртка с линией — открывающий <div> с borderLight, сразу за ним <Tabs>.
  // Простого «borderLight где-то в файле» мало: в панели генерации и окнах есть
  // свои разделители строк (контекст, низ) — сироту ловит только привязка к <Tabs>.
  const WRAPPED = /<div[^>]*borderBottom:\s*`1px solid \$\{C\.borderLight\}`[^>]*>\s*<Tabs\b/g;
  const USAGE = /<Tabs\b/g;

  const usersOf = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string, rel: string) => {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e), r = rel ? `${rel}/${e}` : e;
        if (statSync(p).isDirectory()) { walk(p, r); continue; }
        if (!e.endsWith('.tsx') || e.endsWith('.test.tsx')) continue;
        if (readFileSync(p, 'utf8').includes('<Tabs')) out.push(r);
      }
    };
    walk(SRC, '');
    return out;
  };

  it('список мест кита закрыт: EXPECTED весь найден, новых мест без линии нет', () => {
    const files = usersOf();
    for (const f of EXPECTED) expect(files, `место кита пропало: ${f}`).toContain(f);
    const orphans = files.filter((f) => {
      if (EXCLUDED.has(f)) return false;
      const src = readFileSync(join(SRC, f), 'utf8');
      const used = (src.match(USAGE) ?? []).length;
      const wrapped = (src.match(WRAPPED) ?? []).length;
      return wrapped !== used;
    });
    expect(orphans, `вызывающий без обёртки с линией: ${orphans.join(', ')}`).toEqual([]);
  });
});
