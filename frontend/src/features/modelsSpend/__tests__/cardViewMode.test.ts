// Хук режима ленты карточек (Ф3, критерии c1/c2 задачи 52f30dab). Проверяем:
//   c1: пустое localStorage → compact; setMode('full') пишет ключ spend-cards-mode;
//       повторное монтирование читает full;
//   c2: битое/чужое значение ({, неизвестный режим, не-массив) → compact и пустой
//       набор без исключения; отказ setItem не роняет рендер;
//   конкурентность: два смонтированных экземпляра — чтение в момент действия, чужой
//       набор не затирается до собственной записи.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) убрать try/catch вокруг JSON.parse в readExpanded
//     → «битое значение — пустой набор без исключения» краснеет;
// (2) убрать дефолт 'compact' в readMode (возвращать сырое значение)
//     → «неизвестный режим — compact» краснеет;
// (3) в toggleExpanded держать снимок состояния вместо чтения из хранилища
//     → «два экземпляра — чужой набор не затирается» краснеет.
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeDom, mount, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';
import {
  useCardViewMode, MODE_KEY, EXPANDED_KEY, type CardViewModeApi,
} from '../useCardViewMode';

// Окружение node не несёт localStorage (хук читает/пишет напрямую) — минимальная
// реализация на Map с управляемым отказом записи (c2: QuotaExceededError)
const { lsStore, lsBehavior } = vi.hoisted(() => {
  const lsStore = new Map<string, string>();
  const lsBehavior = { failSet: false };
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (lsBehavior.failSet) throw new Error('QuotaExceededError');
      lsStore.set(k, String(v));
    },
    removeItem: (k: string) => { lsStore.delete(k); },
  } as Storage);
  return { lsStore, lsBehavior };
});

// Экземпляр хука: слот ловит актуальный api каждого рендера
function makeHarness(slot: { api: CardViewModeApi | null }) {
  return function Harness() {
    slot.api = useCardViewMode();
    return null;
  };
}

let roots: Array<{ root: { unmount: () => void } }> = [];
function mountHarness(slot: { api: CardViewModeApi | null }) {
  const r = mount(createElement(makeHarness(slot)));
  roots.push(r);
  return r;
}

beforeEach(() => {
  installFakeDom();
  lsStore.clear();
  lsBehavior.failSet = false;
});
afterEach(() => {
  for (const r of roots) act(() => { r.root.unmount(); });
  roots = [];
  uninstallFakeDom();
});

describe('c1: режим по умолчанию и запись', () => {
  it('пустое localStorage — режим compact', () => {
    const slot = { api: null as CardViewModeApi | null };
    mountHarness(slot);
    expect(slot.api!.mode).toBe('compact');
    expect(slot.api!.isExpanded('glm')).toBe(false);
  });

  it('setMode("full") — ключ spend-cards-mode = full', () => {
    const slot = { api: null as CardViewModeApi | null };
    mountHarness(slot);
    act(() => { slot.api!.setMode('full'); });
    expect(lsStore.get(MODE_KEY)).toBe('full');
    expect(slot.api!.mode).toBe('full');
    // В режиме full развёрнуты все карточки
    expect(slot.api!.isExpanded('glm')).toBe(true);
    expect(slot.api!.isExpanded('kimi')).toBe(true);
  });

  it('повторное монтирование читает full', () => {
    const slot1 = { api: null as CardViewModeApi | null };
    const r1 = mountHarness(slot1);
    act(() => { slot1.api!.setMode('full'); });
    act(() => { r1.root.unmount(); });
    roots = roots.filter(r => r !== r1);
    const slot2 = { api: null as CardViewModeApi | null };
    mountHarness(slot2);
    expect(slot2.api!.mode).toBe('full');
  });

  it('toggleExpanded пишет набор в spend-cards-expanded и разворачивает карточку', () => {
    const slot = { api: null as CardViewModeApi | null };
    mountHarness(slot);
    act(() => { slot.api!.toggleExpanded('glm'); });
    expect(JSON.parse(lsStore.get(EXPANDED_KEY)!)).toEqual(['glm']);
    expect(slot.api!.isExpanded('glm')).toBe(true);
    expect(slot.api!.isExpanded('kimi')).toBe(false);
    act(() => { slot.api!.toggleExpanded('glm'); });
    expect(slot.api!.isExpanded('glm')).toBe(false);
    expect(lsStore.get(EXPANDED_KEY)).toBe('[]');
  });
});

describe('c2: битое значение и отказ хранилища', () => {
  it('неизвестный режим — compact, без исключения', () => {
    lsStore.set(MODE_KEY, 'huge');
    const slot = { api: null as CardViewModeApi | null };
    expect(() => mountHarness(slot)).not.toThrow();
    expect(slot.api!.mode).toBe('compact');
  });

  it('битый JSON набора — пустой набор, без исключения', () => {
    lsStore.set(EXPANDED_KEY, '{');
    const slot = { api: null as CardViewModeApi | null };
    expect(() => mountHarness(slot)).not.toThrow();
    expect(slot.api!.isExpanded('glm')).toBe(false);
  });

  it('набор — не массив (строка, объект, числа) — пустой набор', () => {
    for (const bad of ['"glm"', '{"glm":true}', '[1,2,null]']) {
      lsStore.set(EXPANDED_KEY, bad);
      const slot = { api: null as CardViewModeApi | null };
      expect(() => mountHarness(slot)).not.toThrow();
      expect(slot.api!.isExpanded('glm')).toBe(false);
    }
  });

  it('отказ setItem не роняет рендер — режим живёт в памяти', () => {
    lsBehavior.failSet = true;
    const slot = { api: null as CardViewModeApi | null };
    expect(() => mountHarness(slot)).not.toThrow();
    expect(() => act(() => { slot.api!.setMode('full'); })).not.toThrow();
    expect(slot.api!.mode).toBe('full');
    expect(() => act(() => { slot.api!.toggleExpanded('glm'); })).not.toThrow();
    expect(slot.api!.isExpanded('glm')).toBe(true);
    // В хранилище ничего не легло, но состояние хука живо
    expect(lsStore.size).toBe(0);
  });
});

describe('конкурентность: два смонтированных экземпляра', () => {
  it('чтение в момент действия — чужой набор не затирается до собственной записи', () => {
    const a = { api: null as CardViewModeApi | null };
    const b = { api: null as CardViewModeApi | null };
    mountHarness(a);
    mountHarness(b);
    // Экземпляр B разворачивает свою карточку; экземпляр A — свою.
    // Каждый toggle читает СВЕЖИЙ набор: в хранилище должны остаться оба ключа
    act(() => { b.api!.toggleExpanded('kimi'); });
    act(() => { a.api!.toggleExpanded('glm'); });
    expect(JSON.parse(lsStore.get(EXPANDED_KEY)!).sort()).toEqual(['glm', 'kimi']);
    // И оба экземпляра видят оба развёрнутых (A прочитал свежее после записи B)
    expect(a.api!.isExpanded('glm')).toBe(true);
    expect(a.api!.isExpanded('kimi')).toBe(true);
  });

  it('последняя запись режима побеждает', () => {
    const a = { api: null as CardViewModeApi | null };
    const b = { api: null as CardViewModeApi | null };
    mountHarness(a);
    mountHarness(b);
    act(() => { a.api!.setMode('full'); });
    act(() => { b.api!.setMode('compact'); });
    expect(lsStore.get(MODE_KEY)).toBe('compact');
  });
});