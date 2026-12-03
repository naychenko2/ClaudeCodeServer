// R-К2, п.3: зазор истории дневных пиков >36 ч — разрыв линии, а не потеря точки.
// Первая точка после зазора начинает новый subpath (M); прежняя ветка им не соединяется.
//
// Мутация этого прогона (вывод — в отчёт задачи):
// (1) вернуть в WindowPeakHistory `prev = p; continue;` без M-сегмента → «зазор»
//     краснеет: subpath один и третья точка (72 ч) отсутствует в пути.

import { createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, afterEach } from 'vitest';
import { mount, installFakeDom, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';
import { WindowPeakHistory } from '../WindowForecastChart';

type Node = ReturnType<typeof mount>['container'];
const H = 3_600_000;
const at = (hours: number, u: number) => ({ t: hours * H, u });

const roots: Root[] = [];
function render(trend: { t: number; u: number }[]): Node {
  installFakeDom();
  const { root, container } = mount(createElement(WindowPeakHistory, { trend }));
  roots.push(root);
  return container;
}

// Единственный <path> графика — его d и есть проверяемый путь
function pathD(c: Node): string {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'PATH') { hit = x; return; }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  return (hit as Node).getAttribute('d') ?? '';
}
const count = (d: string, cmd: string): number => (d.match(new RegExp(cmd, 'g')) ?? []).length;

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('WindowPeakHistory — разрыв без потери точки (R-К2)', () => {
  it('зазор 48 ч: два subpath и все три точки на пути', () => {
    const d = pathD(render([at(0, 0.2), at(24, 0.4), at(72, 0.6)]));
    expect(count(d, 'M')).toBe(2);
    expect(count(d, '[ML]')).toBe(3);
    // разрыв именно здесь: после 24 ч идёт M, а не L
    expect(d.split(' ').filter(s => s === 'M' || s === 'L')).toEqual(['M', 'L', 'M']);
  });

  it('без зазора (24 ч) — один subpath, преж поведен не меняется', () => {
    const d = pathD(render([at(0, 0.2), at(24, 0.4)]));
    expect(count(d, 'M')).toBe(1);
    expect(count(d, '[ML]')).toBe(2);
  });
});
