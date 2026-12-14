// Контракт PanelHeaderSlot (хвост A вердикта 1e3aeb02): restVisible рисуется
// только в оболочке PanelShell. Ручные провайдеры шапки (MobilePluginScreen,
// VideoCenter) объявляют hasHeader: true, но статической зоны не имеют
// (elLeftStatic: null) — портал там молча рендерит null, и предохранитель
// useHasPanelHeader() этот случай не покрывает. Dev-предупреждение обязано
// сработать, только если зона так и не появилась: в настоящем шелле зона
// приезжает через ref на кадр позже (null при первом рендере — норма),
// поэтому сигнал отложен и снимается на следующем рендере.
//
// Окружение — fakeDom (как у PersonasRail.actions.test): реальные ref-колбэки
// и порталы работают, rAF застаблен синхронным.
//
// Мутации, на которых краснеют кейсы:
// — удалён эффект предупреждения целиком → кейс «ручной провайдер» красный
//   (сигнала нет);
// — снято условие hasHeader в предупреждении → кейс «без шапки» красный
//   (ложный сигнал в легальном случае);
// — снято условие restVisible → кейс «обычный слот» красный (ложный сигнал);
// — предупреждение синхронно (без отложенного таска и cleanup) → кейс
//   «настоящий PanelShell» красный (ложный сигнал на первом рендере, когда
//   зона ещё не приехала по ref).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { PanelHeaderSlot } from '../PanelHeaderSlot';
import { PanelShell } from '../PanelShell';
import { PanelHeaderSlotContext, type PanelHeaderSlotValue } from '../panelHeaderSlotContext';
import { installFakeDom, mount, reactProps, findNodeByAttr, uninstallFakeDom } from '../../chat/__tests__/fakeDom';

type FNode = Parameters<typeof reactProps>[0];
type Root = { unmount: () => void };

// Ручной провайдер, как у MobilePluginScreen: hasHeader true, статической
// зоны нет. el тоже null — контролам некуда садиться (портал null).
const MANUAL: PanelHeaderSlotValue = {
  hasHeader: true, el: null, elLeft: null, elLeftStatic: null, elPinned: null, hold: () => {},
};

let roots: Root[] = [];

function mountEl(el: Parameters<typeof mount>[0]): FNode {
  installFakeDom();
  const m = mount(el);
  roots.push(m.root);
  return m.container as FNode;
}

// Проматать макрозадачи: предупреждение отложено через setTimeout, и ref
// настоящего шелла приезжает через планировщик React.
async function flush() {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

const chip = () => createElement('span', { 'data-testid': 'chip-probe' }, 'чип');

// Вызовы, заведомо от гарда слота (а не от React или других подсистем)
function slotWarns(warn: { mock: { calls: unknown[][] } }): string[] {
  return warn.mock.calls.filter(c => String(c[0]).includes('panel-header-slot')).map(c => String(c[0]));
}

afterEach(() => {
  vi.restoreAllMocks();
  // Деревья не копятся между тестами
  for (const r of roots) act(() => r.unmount());
  roots = [];
  uninstallFakeDom();
});

describe('PanelHeaderSlot: контракт restVisible (dev-предохранитель)', () => {
  it('ручной провайдер (hasHeader: true, нет elLeftStatic): предупреждение срабатывает, портал рендерит null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = mountEl(createElement(PanelHeaderSlotContext.Provider, { value: MANUAL },
      createElement(PanelHeaderSlot, { restVisible: true }, chip())));
    await flush();
    const warns = slotWarns(warn);
    expect(warns.length, 'dev-предупреждение про restVisible без статической зоны не сработало').toBe(1);
    expect(warns[0]).toContain('restVisible');
    expect(findNodeByAttr(container, 'data-testid', 'chip-probe'),
      'портал не должен ничего рисовать (цель null)').toBeNull();
  });

  it('без шапки (дефолтный контекст): молчание — легальный случай, его страж useHasPanelHeader', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = mountEl(createElement(PanelHeaderSlot, { restVisible: true }, chip()));
    await flush();
    expect(slotWarns(warn), 'без шапки (hasHeader: false) сигнал не обязан').toHaveLength(0);
    expect(findNodeByAttr(container, 'data-testid', 'chip-probe')).toBeNull();
  });

  it('обычный слот без restVisible у ручного провайдера: молчание', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = mountEl(createElement(PanelHeaderSlotContext.Provider, { value: MANUAL },
      createElement(PanelHeaderSlot, null, chip())));
    await flush();
    expect(slotWarns(warn), 'страж привязан именно к restVisible').toHaveLength(0);
    expect(findNodeByAttr(container, 'data-testid', 'chip-probe')).toBeNull();
  });

  it('настоящий PanelShell: зона приезжает по ref на кадр позже — ложного предупреждения нет, чип доехал в шапку', async () => {
    installFakeDom();
    const g = globalThis as Record<string, unknown>;
    const win = g.window as Record<string, unknown>;
    win.innerWidth = 1280;
    win.innerHeight = 800;
    // rAF синхронно (анимация панели) — тот же забв, что у PersonasRail.actions.test
    if (typeof g.requestAnimationFrame !== 'function') {
      g.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
      g.cancelAnimationFrame = () => {};
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = mountEl(createElement(PanelShell, { title: 'Тест', animate: false },
      createElement(PanelHeaderSlot, { restVisible: true }, chip())));
    await flush();
    expect(slotWarns(warn), 'настоящий шелл: зона приезжает по ref, сигнал ложный').toHaveLength(0);
    expect(findNodeByAttr(container, 'data-testid', 'chip-probe'),
      'чип должен доехать в статическую зону шапки').toBeTruthy();
  });
});