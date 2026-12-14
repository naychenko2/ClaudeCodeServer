// M2-W3 · состояния и бейджи шторки (c2/c3):
//  • бейджи (RailButton → CountBadge): нет счётчика — нет бейджа; нулевой счётчик
//    не подставляется; primary=3 — ровно один кружок «3»; смена области — старые
//    числа не переносятся;
//  • гейт допуска: запретная панель — различимое состояние, тело не монтируется;
//  • фокус-возврат после закрытия; офлайн-причина различима в каталоге;
//    тело ошибки/повтора шторка не глушит.
// Окружение — node + fakeDom (паттерн mobileBodies/plugin.test.tsx).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { installFakeDom, mount, uninstallFakeDom, textNodes } from '../../components/chat/__tests__/fakeDom';

vi.hoisted(() => {
  (globalThis as any).self = globalThis;
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
});

import { MobilePanelSheet } from './MobilePanelSheet';
import type { MobilePanelEntry } from './mobilePanels';

// ── Фикстуры ──
const mkEntry = (key: string, onRail = true): MobilePanelEntry =>
  ({ key, group: 'project', onRail, presentation: 'sheet' });
const FILES = mkEntry('files');
const TASKS = mkEntry('tasks');
const ENTRIES: MobilePanelEntry[] = [FILES, TASKS];

// Тело-заглушка: различимые маркеры (шторка обязана рисовать их дословно)
const renderBody = vi.fn((k: string) =>
  createElement('div', { key: k, 'data-body': k }, `тело ${k}`));

type Props = Parameters<typeof MobilePanelSheet>[0];
const baseProps = (o: Partial<Props> = {}): Props => ({
  entries: ENTRIES,
  railKeys: ['files', 'tasks'],
  mode: 'panel',
  onMode: () => {},
  panel: 'files',
  onPanel: () => {},
  onClose: () => {},
  badges: {},
  defaultHeight: 'half',
  onHeightChange: () => {},
  renderBody,
  ariaLabel: 'Панели проекта',
  ...o,
} as Props);

afterEach(() => { uninstallFakeDom(); renderBody.mockClear(); });

// ── Хелперы ──
async function tick(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

async function renderSheet(overrides: Partial<Props> = {}) {
  installFakeDom();
  const { root, container } = mount(createElement(MobilePanelSheet, baseProps(overrides)));
  await tick();
  const rerender = async (o: Partial<Props>) => {
    await act(async () => { root.render(createElement(MobilePanelSheet, baseProps(o))); });
    await tick();
  };
  return { root, container, rerender };
}

type FNode = Parameters<typeof textNodes>[0];
function allOf(n: FNode, pred: (x: FNode) => boolean, out: FNode[] = []): FNode[] {
  if (pred(n)) out.push(n);
  for (const c of n.childNodes) allOf(c, pred, out);
  return out;
}
// Шторка рисует порталом в document.body — содержимое ищем там
const bodyNode = (): FNode => document.body as unknown as FNode;
function textOf(n: FNode): string {
  return textNodes(n).join(' ');
}

describe('M2-W3 бейджи: RailButton → CountBadge (c2)', () => {
  it('нет счётчика — нет бейджа', async () => {
    await renderSheet({ badges: {} });
    expect(textOf(bodyNode())).not.toContain('3');
  });

  it('нулевой счётчик не подставляется', async () => {
    await renderSheet({ badges: { files: { primary: 0 } } });
    // 0 — не бейдж: ни одного кружка со значением 0
    const zeros = allOf(bodyNode(), n => n.nodeType === 3 && n.nodeValue === '0');
    expect(zeros).toEqual([]);
  });

  it('primary=3 на разрешённом месте — ровно один бейдж со значением 3', async () => {
    await renderSheet({ badges: { files: { primary: 3 } } });
    const badges = allOf(bodyNode(), n => n.nodeType === 3 && n.nodeValue === '3');
    expect(badges.length).toBe(1);
  });

  it('смена области A→B: старые числа не переносятся', async () => {
    const { rerender } = await renderSheet({ badges: { files: { primary: 3 } } });
    expect(textOf(bodyNode())).toContain('3');
    await rerender({ badges: {} });
    const badges = allOf(bodyNode(), n => n.nodeType === 3 && n.nodeValue === '3');
    expect(badges).toEqual([]);
  });
});

describe('M2-W3 состояния и допуск в шторке (c3)', () => {
  it('гейт допуска: панель вне набора — различимое состояние, тело не монтируется', async () => {
    await renderSheet({ panel: 'ghost' });
    expect(renderBody).not.toHaveBeenCalled();
    expect(textOf(bodyNode())).toContain('Панель недоступна в этой области');
  });

  it('офлайн-причина различима в каталоге «Все панели»', async () => {
    const offline: MobilePanelEntry = { ...mkEntry('changes'), unavailableReason: 'Устройство не в сети' };
    const entries: MobilePanelEntry[] = [FILES, offline];
    await renderSheet({
      entries, railKeys: ['files', 'changes'], mode: 'all', panel: 'files',
    });
    expect(textOf(bodyNode())).toContain('Устройство не в сети');
  });

  it('ошибка и повтор тела шторка не глушит', async () => {
    const body = createElement('div', { 'data-body': 'tasks' }, 'Не удалось загрузить', createElement('button', { key: 'r' }, 'Повторить'));
    const rb = vi.fn(() => body);
    await renderSheet({ panel: 'tasks', renderBody: rb });
    expect(textOf(bodyNode())).toContain('Не удалось загрузить');
    expect(textOf(bodyNode())).toContain('Повторить');
  });

  it('фокус после закрытия возвращается на вызвавший элемент', async () => {
    installFakeDom();
    const doc = document;
    const trigger = doc.createElement('button');
    doc.body.appendChild(trigger);
    trigger.focus();
    expect(doc.activeElement).toBe(trigger);
    const { root } = mount(createElement(MobilePanelSheet, baseProps()));
    await tick();
    root.unmount();
    expect(doc.activeElement).toBe(trigger);
    doc.body.removeChild(trigger);
  });
});


