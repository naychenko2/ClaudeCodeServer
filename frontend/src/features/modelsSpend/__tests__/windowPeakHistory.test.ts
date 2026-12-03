// R-К2, п.3 + R-К2-rework2: зазор истории дневных пиков >36 ч — разрыв линии, а не потеря
// точки. Первая точка после зазора начинает новую группу; одиночная точка группы ничего не
// даёт пути (одиночный M не рисует геометрии), поэтому она рисуется <circle>-маркером.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) убрать рисование маркера изолированной точки → «зазор 48 ч» и «зазор 72 ч» краснеют:
//     в DOM нет circle;
// (2) вернуть прежнее поведение (точка после зазора начинает subpath через M, без маркера) →
//     «зазор 48 ч» краснеет: 72 ч нет ни на пути, ни маркером.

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

// Все <path> графика — их d и есть проверяемые пути
function pathsD(c: Node): string[] {
  const out: string[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.nodeName === 'PATH') { out.push(x.getAttribute('d') ?? ''); return; }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  return out;
}
// Маркеры точек: <circle> с конечным радиусом
function circleRadii(c: Node): number[] {
  const out: number[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.nodeName === 'CIRCLE') {
      const r = Number(x.getAttribute('r'));
      if (Number.isFinite(r)) out.push(r);
      return;
    }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  return out;
}
const count = (d: string, cmd: string): number => (d.match(new RegExp(cmd, 'g')) ?? []).length;

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('WindowPeakHistory — разрыв без потери точки (R-К2, R-К2-rework2)', () => {
  it('зазор 48 ч: линия не идёт через зазор; точка 72 ч видна маркером', () => {
    const c = render([at(0, 0.2), at(24, 0.4), at(72, 0.6)]);
    const [d] = pathsD(c);
    // линия только 0 ч → 24 ч: 72 ч на пути нет — разрыв не рисует прямую через пропуск
    expect(count(d, 'M')).toBe(1);
    expect(count(d, '[ML]')).toBe(2);
    // точка после зазора остаётся видимой: одиночный M геометрией не был, теперь — маркер
    expect(circleRadii(c)).toEqual([2.5]);
  });

  it('зазор 72 ч: обе точки видны маркерами', () => {
    const c = render([at(0, 0.2), at(72, 0.6)]);
    // соединять нечего: путь не рисуется вовсе
    expect(pathsD(c)).toEqual([]);
    expect(circleRadii(c)).toEqual([2.5, 2.5]);
  });

  it('без зазора (24 ч) — один subpath, маркеров нет: прежнее поведение не меняется', () => {
    const c = render([at(0, 0.2), at(24, 0.4)]);
    const ds = pathsD(c);
    expect(ds.length).toBe(1);
    expect(count(ds[0], 'M')).toBe(1);
    expect(count(ds[0], '[ML]')).toBe(2);
    expect(circleRadii(c)).toEqual([]);
  });
});
