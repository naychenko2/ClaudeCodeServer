// Замер подписей моделей на /#/spend (QA-дефект 4780ccb2, критерий c1 задачи 384fe27a):
// рендерим экраны «Обзор» и «Анализ» и считаем те же метрики, что писала Вера своими
// пробами на стенде (frontend/e2e/qa/qa-b265-ui.qa.spec.ts): spend_overview_labels /
// spend_analysis_labels → { hasName, hasRawId, hasParens }. Ожидаем { hasName: true,
// hasRawId: false, hasParens: false }: локальная модель подписывается Name каталога
// («Qwen 4 · 500K»), сырой id не остаётся и скобочный DisplayName каталога в подписях
// не появляется — проба мерила его отдельной метрикой (hasDisplayWithParens на
// строке 701, hasParens на строке 714): ложная подпись «Локальная (Qwen 500K)».
//
// Каталог сеется через ТОТ ЖЕ хостовый стор lib/models, что и экраны (kit → shell-kit →
// ../models): loadModels() наполняет _models/_providers и делает emit — подписка useModels()
// на экранах ре-рендерит метки. Первый тест намеренно объявлен ПЕРВЫМ: стор модульный,
// последующие тесты его наполняют, и «до каталога» уже не воспроизвести. Порядок в
// файле заперт describe.sequential (минор 3 вердикта 6ec16152 — молчаливый слом при
// параллелизации), а страж getModels()===FALLBACK_MODELS внутри теста делает любое
// нарушение предусловия громким падением, а не подменой предмета проверки.
//
// Мутации: вернуть относительный импорт lib/models (или алиас/entry в конфиг remote)
// или убрать useModels() → краснеет сторож remoteLabelSource.test.ts (в рантайме
// vitest алиас кита делает оба пути одним модулем — вторую копию стора в remote-чанке
// видно только по тексту импорта и конфигу); убрать useModels() из Spending-экранов →
// краснеет первый тест здесь (поздний emit не ре-рендерит метку — на стенде останется
// сырец); вернуть в modelLabel DisplayName вместо Name → краснеют метрики hasName
// и hasParens здесь.
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { mount, installFakeDom, uninstallFakeDom, textNodes } from '../../../components/chat/__tests__/fakeDom';
import { SpendOverview } from '../SpendOverview';
import { SpendAnalysis } from '../SpendAnalysis';
import type { SpendState } from '../SpendScreen';
import { loadModels, getModels, FALLBACK_MODELS, type ProviderCapabilities } from '../../../lib/models';
import { api } from '../../../lib/api';
import type { SpendCardRow, SpendOverviewResponse, SpendPivotNode, SpendTurnDto } from '../types';

const RAW = 'qwen-4-500k';      // сырой id в ходах и карточках ответа /api/spend
const NAME = 'Qwen 4 · 500K';   // Name локального провайдера в каталоге /api/models

const tokens = { input: 300, output: 100, cacheRead: 0, cacheCreation: 0, total: 400 };

const modelRow: SpendCardRow = {
  key: RAW, name: null, meta: null, tokens, turns: 3, falGenerations: 0, tier: 'expensive',
};

const turn: SpendTurnDto = {
  id: 't1', timestamp: '2026-12-01T10:00:00Z', ownerId: 'u1', userName: null, sessionId: null,
  chatName: 'Тестовый чат', projectId: null, projectName: null, taskId: null, taskTitle: null,
  personaId: null, personaName: null, provider: 'qwen-local', model: RAW, source: 'chat-turn',
  label: null, tier: 'expensive', tokens, generations: 0, durationMs: null, own: true,
};

function overview(over: Partial<SpendOverviewResponse> = {}): SpendOverviewResponse {
  return {
    from: '2026-12-01', to: '2026-12-14', detailDays: 14, windowStart: '2026-12-01', allUsers: false,
    totals: tokens, turns: 3, falGenerations: 0, costUsd: 0.4, byDay: [],
    cards: { projects: [], models: [modelRow], chats: [], personas: [], sources: [], providers: [] },
    topTurns: [turn],
    ...over,
  };
}

const caps = (provider: string, displayName: string, isLocal: boolean): ProviderCapabilities => ({
  provider, displayName,
  supportsPlanMode: false, supportsCompact: true, supportsMcp: true, supportsEffort: false,
  supportsPermissionModes: true, supportsImages: false, supportsAgents: true,
  isLocal,
});

// Скобочный DisplayName сида — форма ложной подписи; проба Веры мерила её отдельной
// метрикой (qa-b265-ui.qa.spec.ts:701,714). Появление в подписях — откат на
// DisplayName вместо Name каталога.
const DISPLAY_PARENS = 'Qwen 4 (локальный движок)';

// Метрики пробы Веры по тексту отрендеренного экрана
const probe = (text: string) => ({
  hasName: text.includes(NAME),
  hasRawId: text.includes(RAW),
  hasParens: text.includes(DISPLAY_PARENS),
});

function seedCatalog() {
  vi.mocked(api.models.list).mockResolvedValue({
    models: [
      { value: RAW, displayName: 'Qwen 4 (локальный движок)', name: NAME, provider: 'qwen-local', contextWindow: 500_000 },
    ],
    providers: { 'qwen-local': caps('qwen-local', 'Qwen локальный', true) },
  });
}

const mountOverview = () => mount(createElement(SpendOverview, {
  data: overview(), showUsers: false, isMobile: false, isTablet: false, emptyKind: 'none',
  onOpen: () => {}, onClearFilters: () => {}, onClose: () => {},
}));

// Разгрузка промисов стора/пивота после mount (паттерн SpecialtiesStudioPage.test.tsx)
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

beforeEach(() => { installFakeDom(); vi.spyOn(api.models, 'list'); vi.spyOn(api.spend, 'pivot'); });
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

// describe.sequential: порядок внутри блока заперт от параллелизации — тест №1
// обязан быть первым (минор 3 вердикта 6ec16152)
describe.sequential('spend-remote: метки моделей рендерятся из каталога хоста (дефект 4780ccb2)', () => {
  // ПЕРВЫЙ намеренно: стор модульный, этот тест воспроизводит «каталог ещё не приехал»
  it('поздний каталог: до loadModels на экране сырец, после emit стора — Name (подписка useModels)', async () => {
    // Страж порядка: после тестов 2-3 (loadModels) стор наполнен и «до каталога» не
    // воспроизвести — при перестановке падает этот страж, а не молча подменяется
    // предмет проверки
    expect(getModels(), 'порядок нарушен: стор уже наполнен — тест №1 обязан идти ПЕРВЫМ (describe.sequential)')
      .toBe(FALLBACK_MODELS);
    seedCatalog(); // спай готов, но loadModels ещё не зван — стор на FALLBACK
    const { container } = mountOverview();
    // Симптом дефекта: каталог не наполнен → modelLabel откатывается в сырой id
    expect(probe(textNodes(container).join(' '))).toEqual({ hasName: false, hasRawId: true, hasParens: false });
    // Хостовый стор сделал emit (так это делает loadModels при догрузке /api/models)
    await act(async () => { await loadModels(); });
    expect(probe(textNodes(container).join(' '))).toEqual({ hasName: true, hasRawId: false, hasParens: false });
  });

  it('Обзор: hasName/hasRawId/hasParens пробы spend_overview_labels — карточки «Мои модели» и «Дорогие ходы»', async () => {
    seedCatalog();
    await loadModels();
    const { container } = mountOverview();
    const text = textNodes(container).join(' ');
    expect(text).toContain('Мои модели');
    expect(text).toContain('Дорогие ходы');
    expect(probe(text)).toEqual({ hasName: true, hasRawId: false, hasParens: false });
  });

  it('Анализ: hasName/hasRawId/hasParens пробы spend_analysis_labels — узел pivot-дерева разреза «модель»', async () => {
    seedCatalog();
    await loadModels();
    const node: SpendPivotNode = { ...modelRow, hasDetail: true };
    vi.mocked(api.spend.pivot).mockResolvedValue({ nodes: [node] });
    const st: SpendState = {
      screen: 'analysis', scope: 'all', period: 'month', day: null,
      filters: [], levels: null, preset: 'models', selKey: null,
    };
    const { container } = mount(createElement(SpendAnalysis, {
      st, patch: () => {}, range: { from: '2026-12-01', to: '2026-12-14' },
      showUsers: true, userReadOnly: false, isMobile: false, isTablet: false,
      emptyKind: 'none', overview: overview(), overviewError: false,
      onRetryOverview: () => {}, onCloseScreen: () => {},
    }));
    await flush(); // дерево грузится эффектом через api.spend.pivot
    const text = textNodes(container).join(' ');
    expect(text).toContain('По моделям');
    expect(probe(text)).toEqual({ hasName: true, hasRawId: false, hasParens: false });
  });
});