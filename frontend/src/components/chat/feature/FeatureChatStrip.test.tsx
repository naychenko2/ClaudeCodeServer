// П3д (c5): строка фичи в чате (FeatureChatStrip) — вставка, содержимое и тап.
//
// Окружение node (без jsdom): fakeDom (mount) + управляемые сторы индекса фич
// (featuresIndex.__test) и моки api/signalr. Данные чата×фича — из записанного
// среза индекса; ран чата не сеется (fetch мока отдаёт []), счётчик «N из M»
// берётся фолбэком из строки индекса (stepProgressFromIndex).
//
// Исключения вставки (стена, детский режим) — в ChatPanel через общий предикат
// featureChatStripShown: проверяется таблицей ниже (тот же источник условия,
// что и у рендера строки и у скрытия metaLink в шапке — П3д, Major 3).

import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeatureChatStrip, featureChatStripShown } from './FeatureChatStrip';
import { __test as indexTest } from '../../../lib/featuresIndex';
import { __test as runsTest } from '../../../lib/featureRuns';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../__tests__/fakeDom';
import type { FeaturesIndex, FeatureIndexFeature } from '../../../types/featureIndex';

// Срез индекса: чат s-1 — чат шага фичи f1 (связь executor).
const mockIndex = vi.hoisted(() => ({
  features: [] as FeatureIndexFeature[],
  chats: {} as Record<string, import('../../../types/featureIndex').FeatureChatLink[]>,
}));

vi.mock('../../../lib/api', () => ({
  api: {
    tasks: {
      featuresIndex: async () => mockIndex,
      // Ран чата не сеется: стор получает пустой список, счётчик — из индекса.
      getFeatures: async () => [],
    },
  },
}));
// Живые подписки сторов (wireRealtime): коллектор не нужен — событий в тесте нет.
vi.mock('../../../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
  onPreviewMessage: () => () => {},
}));

function feat(over: Partial<FeatureIndexFeature> = {}): FeatureIndexFeature {
  return {
    featureId: 'f1', title: 'Мобильный UI', projectId: 'p1',
    bucket: 'running', state: 'running', attention: null,
    rail: [], chips: [],
    stepsAccepted: 1, stepsTotal: 3, loops: 0,
    // Новые поля прогресса — чтобы фолбэк stepProgressFromIndex дал счётчик.
    stepsReview: 0, stepsWork: 1, stepsNotCreated: 1, planState: 'partial',
    stepsWithdrawn: 0, unlinkedReworks: 0,
    now0: null, lastActivityAt: null, summary: null,
    keySessionId: 'chat-key', keyArchived: false, keyProjectId: 'p1', chatCount: 2,
    branch: 'feat/mobile-ui', createdAt: '2026-10-18T06:00:00Z', taskCount: 5,
    ...over,
  } as FeatureIndexFeature;
}

type C = ReturnType<typeof mount>['container'];

async function renderStrip(sessionId: string | null): Promise<C | null> {
  const { container } = mount(createElement(FeatureChatStrip, { sessionId: sessionId ?? 's-1', projectId: 'p1' }));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return container;
}

async function click(node: C) {
  await act(async () => { (reactProps(node)!.onClick as () => void)(); });
}

describe('FeatureChatStrip (П3д, c5)', () => {
  beforeEach(() => {
    installFakeDom();
    indexTest.reset();
    runsTest.reset();
    mockIndex.features = [feat()];
    mockIndex.chats = {
      's-1': [{ featureId: 'f1', kind: 'executor', taskRole: null, stepRef: 'Г1', lane: 'front' }],
    };
    indexTest.setIndex('p1', mockIndex as FeaturesIndex);
  });
  afterEach(() => { uninstallFakeDom(); });

  // Вставка: только мобила, не стена, не детский режим — предикат, которым
  // ChatPanel гейтит и строку, и скрытие metaLink в шапке (единый источник условия).
  it('вставка: только мобила — не стена, не детский режим, не десктоп', () => {
    expect(featureChatStripShown(true, false, undefined)).toBe(true);
    expect(featureChatStripShown(false, false, undefined), 'десктоп: строки нет').toBe(false);
    expect(featureChatStripShown(true, true, undefined), 'стена: строки нет').toBe(false);
    expect(featureChatStripShown(true, false, ['text']), 'детский режим: строки нет').toBe(false);
  });

  it('чат с фичей: строка рисуется — название, счётчик и тег состояния', async () => {
    const c = await renderStrip('s-1');
    const strip = findNodeByAttr(c!, 'data-testid', 'feature-chat-strip');
    expect(strip, 'строки фичи нет').not.toBeNull();
    const t = textNodes(strip!).join(' ');
    expect(t).toContain('Фича');
    expect(t).toContain('Мобильный UI');
    // Счётчик — фолбэк из строки индекса (1 принято из 3).
    const count = findNodeByAttr(c!, 'data-testid', 'feature-chat-strip-count');
    expect(count, 'счётчика нет').not.toBeNull();
    expect(textNodes(count!).join('')).toBe('1 из 3');
    // Тег состояния (бэк bucket/state → словарь тегов; StatusTag рисует с заглавной).
    expect(t).toContain('Идёт');
  });

  it('чат без фичи: строки нет (null) — шапка и лента не смещаются', async () => {
    mockIndex.chats = {};
    indexTest.setIndex('p1', mockIndex as FeaturesIndex);
    const c = await renderStrip('s-1');
    expect(findNodeByAttr(c!, 'data-testid', 'feature-chat-strip'), 'строка у чата без фичи').toBeNull();
  });

  it('тап ведёт на страницу фичи: канал cc-open-feature с id фичи и чата', async () => {
    const events: { type: string; detail?: unknown }[] = [];
    (globalThis as { window: { addEventListener: (t: string, f: (e: unknown) => void) => void } }).window
      .addEventListener('cc-open-feature', e => { events.push(e as { type: string; detail?: unknown }); });
    const c = await renderStrip('s-1');
    await click(findNodeByAttr(c!, 'data-testid', 'feature-chat-strip')!);
    expect(events, 'событие cc-open-feature не отправлено').toHaveLength(1);
    expect(events[0].detail).toEqual({ featureId: 'f1', fromChatId: 's-1', fromChat: true });
  });
});