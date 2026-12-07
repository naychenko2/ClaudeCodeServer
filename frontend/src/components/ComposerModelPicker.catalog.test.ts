// S8-д (доработка по ревью a7f9afc9, major 1+2): тип строки пикера = РОЛЬ модели из
// каталога бэка (подпись «Роль (Провайдер)»), а не догадка по id; имя — без провайдера
// и без слова типа, голый технический id не показывается там, где есть читаемое имя.
// Таблица — по всему реальному каталогу backend/ClaudeHomeServer/appsettings.json
// (LlmProviders.*.Models): 23 модели, 8 провайдеров. Фикстура намеренно отделена от
// ComposerModelPicker.test.ts: там синтетические модели под поведение меню, здесь —
// настоящие подписи каталога под тип и имя.
//
// Мутации: вернуть в modelClass догадку по id раньше роли (переставить блоки) —
// краснеет MiniMax-M4[1m] («Лёгкая» вместо «Сильная») и k3.1-pro-highspeed («Сильная»
// вместо «Лёгкая»); вернуть в modelRowLabel срез хвоста только по точному совпадению —
// краснеет MiniMax-M3[1m] («(MiniMax M3)» остаётся); вернуть fallback на id без
// описания — краснеют все 13 подписей «Роль (Провайдер)».

import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelClassKey } from '../lib/modelTiers';

const captured = vi.hoisted(() => ({ models: [] as any[], providers: {} as any }));
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      models: {
        ...orig.api.models,
        list: async () => ({ models: captured.models, providers: captured.providers }),
      },
    },
  };
});

// Реальный каталог: id, подпись (DisplayName), описание, провайдер, ожидаемое имя строки,
// ожидаемый класс. Имена и классы сверены с appsettings.json (LlmProviders.*.Models).
type Row = {
  id: string; name: string; desc?: string; provider: string;
  expectName: string; expectClass: ModelClassKey | null;
};
const CATALOG: Row[] = [
  // DeepSeek — подписи «Роль (Провайдер)», имени из подписи не остаётся → описание
  { id: 'deepseek-flash', provider: 'deepseek', name: 'Универсальная (DeepSeek)',
    desc: 'Быстрая и недороговая · рутинные задачи и большой объём',
    expectName: 'Быстрая и недороговая · рутинные задачи и большой объём', expectClass: 'universal' },
  { id: 'deepseek-v4-pro', provider: 'deepseek', name: 'Сильная (DeepSeek)',
    desc: 'Глубокое рассуждение · сложные задачи и код',
    expectName: 'Глубокое рассуждение · сложные задачи и код', expectClass: 'strong' },
  // GLM
  { id: 'glm-5.3[1m]', provider: 'glm', name: 'Сильная (GLM)',
    desc: 'То же с окном 1M · большие кодовые базы и документы',
    expectName: 'То же с окном 1M · большие кодовые базы и документы', expectClass: 'strong' },
  { id: 'glm-5.3-flash[1m]', provider: 'glm', name: 'Универсальная (GLM)',
    desc: 'Flash с окном 1M · длинные контексты, втрое экономнее полной 5.3 по квоте',
    expectName: 'Flash с окном 1M · длинные контексты, втрое экономнее полной 5.3 по квоте', expectClass: 'universal' },
  // «Лёгкая» в описании — слово типа вычищается и там, иначе тип вернётся в имя
  { id: 'glm-5.3-flash', provider: 'glm', name: 'Лёгкая (GLM)',
    desc: 'Лёгкая и быстрая · рутина, теги, короткие правки',
    expectName: 'Быстрая · рутина, теги, короткие правки', expectClass: 'light' },
  // Kimi
  { id: 'k3.1-pro', provider: 'kimi', name: 'Сильная (Kimi)', desc: 'Kimi K3.1 Pro · окно 1M',
    expectName: 'Kimi K3.1 Pro · окно 1M', expectClass: 'strong' },
  { id: 'k3-256k', provider: 'kimi', name: 'Универсальная (Kimi)', desc: 'Kimi K3 · окно 256K',
    expectName: 'Kimi K3 · окно 256K', expectClass: 'universal' },
  // «pro» в id больше не даёт «Сильную» — роль «Лёгкая» из подписи
  { id: 'k3.1-pro-highspeed', provider: 'kimi', name: 'Лёгкая (Kimi)',
    desc: 'Kimi K3.1 Pro highspeed · окно 1M',
    expectName: 'Kimi K3.1 Pro highspeed · окно 1M', expectClass: 'light' },
  // Alibaba Cloud — роли в подписи нет, тип по id (max → Ультра)
  { id: 'qwen3.8-max', provider: 'alibabacloud', name: 'Qwen 3.8 Max',
    desc: 'Флагман Coding Plan · самые тяжёлые задачи и код',
    expectName: 'Qwen 3.8 Max', expectClass: 'ultra' },
  { id: 'qwen3.7-plus', provider: 'alibabacloud', name: 'Qwen 3.7 Plus',
    desc: 'Универсальная · баланс скорости и качества',
    expectName: 'Qwen 3.7 Plus', expectClass: null },
  { id: 'qwen3.6-flash', provider: 'alibabacloud', name: 'Qwen 3.6 Flash',
    desc: 'Лёгкая и быстрая · рутина, теги, короткие правки, субагенты',
    expectName: 'Qwen 3.6 Flash', expectClass: 'light' },
  // MiniMax — «mini» внутри «minimax» больше не даёт «Лёгкую»
  { id: 'MiniMax-M4[1m]', provider: 'minimax', name: 'Сильная (MiniMax)',
    desc: 'Флагман M4 · окно 1M, кодинг, агенты, мультимодальность · расходует недельную квоту M Plan',
    expectName: 'Флагман M4 · окно 1M, кодинг, агенты, мультимодальность · расходует недельную квоту M Plan',
    expectClass: 'strong' },
  // Хвост «(MiniMax M3)» не равен имени провайдера, но начинается с него → срезается;
  // «сильная» не в начале подписи → вычищается и там
  { id: 'MiniMax-M3[1m]', provider: 'minimax', name: 'Прежняя сильная (MiniMax M3)',
    desc: 'Фронтир · окно 1M, кодинг и агентные задачи (MSA, native multimodal)',
    expectName: 'Прежняя', expectClass: 'strong' },
  { id: 'MiniMax-M3.1-Flash[1m]', provider: 'minimax', name: 'Универсальная (MiniMax)',
    desc: 'Быстрый агентный · окно 1M, думает всегда (effort low…max)',
    expectName: 'Быстрый агентный · окно 1M, думает всегда (effort low…max)', expectClass: 'universal' },
  // GhostCLI — хвост «(GhostCLI)» срезается, имя остаётся читаемым
  { id: 'claude-opus-5-5', provider: 'ghostcli', name: 'Claude Opus 5.5 (GhostCLI)',
    desc: 'Anthropic Opus 5.5 через прокси GhostCLI · флагман · окно 256K',
    expectName: 'Claude Opus 5.5', expectClass: 'strong' },
  { id: 'claude-sonnet-5', provider: 'ghostcli', name: 'Claude Sonnet 5 (GhostCLI)',
    desc: 'Anthropic Sonnet 5 через прокси GhostCLI · баланс скорости и качества · окно 256K',
    expectName: 'Claude Sonnet 5', expectClass: 'universal' },
  { id: 'claude-fable-5.1', provider: 'ghostcli', name: 'Claude Fable 5.1 (GhostCLI)',
    desc: 'Anthropic Fable 5.1 через прокси GhostCLI · лёгкая и быстрая · окно 256K · требует план Max',
    expectName: 'Claude Fable 5.1', expectClass: 'ultra' },
  // OpenRouter — роли в подписи нет
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', provider: 'openrouter', name: 'Nemotron 3 Ultra 550B',
    desc: 'Флагман линейки Nemotron · окно 1M, самые тяжёлые задачи',
    expectName: 'Nemotron 3 Ultra 550B', expectClass: 'ultra' },
  { id: 'nvidia/nemotron-3-super-120b-a12b:free', provider: 'openrouter', name: 'Nemotron 3 Super 120B',
    desc: 'Полегче Ultra и быстрее · баланс качества и скорости',
    expectName: 'Nemotron 3 Super 120B', expectClass: null },
  { id: 'cohere/north-mini-code:free', provider: 'openrouter', name: 'North Mini Code',
    desc: 'Заточена под код · окно 256K',
    expectName: 'North Mini Code', expectClass: 'light' },
  // GPT — «Сильная (GPT)» → имя из описания, тип из роли
  { id: 'gpt-6.2-sol', provider: 'gpt', name: 'Сильная (GPT)',
    desc: 'Флагман · кодинг и повседневные задачи · окно 500K (max до 872K)',
    expectName: 'Флагман · кодинг и повседневные задачи · окно 500K (max до 872K)', expectClass: 'strong' },
  { id: 'gpt-6.2-astra', provider: 'gpt', name: 'Универсальная (GPT)',
    desc: 'Самая способная · сложный кодинг и профессиональные задачи · окно 272K',
    expectName: 'Самая способная · сложный кодинг и профессиональные задачи · окно 272K', expectClass: 'universal' },
  { id: 'gpt-6-luna', provider: 'gpt', name: 'Лёгкая (GPT)',
    desc: 'Быстрая и дешёвая · рутина и субагенты · окно 272K',
    expectName: 'Быстрая и дешёвая · рутина и субагенты · окно 272K', expectClass: 'light' },
];

const PROVIDERS: Array<[string, string]> = [
  ['deepseek', 'DeepSeek'], ['glm', 'GLM'], ['kimi', 'Kimi'], ['alibabacloud', 'Alibaba Cloud'],
  ['minimax', 'MiniMax'], ['ghostcli', 'GhostCLI'], ['openrouter', 'OpenRouter'], ['gpt', 'ChatGPT (Codex)'],
];

const { loadModels, modelRowLabel } = await import('../lib/models');
const { modelClass } = await import('./ComposerModelPicker');

beforeAll(async () => {
  const caps = (displayName: string) => ({
    displayName, isLocal: false, costTier: 'cheap', supportsPlanMode: false, supportsCompact: true,
    supportsMcp: true, supportsEffort: false, supportsPermissionModes: true, supportsImages: false,
    supportsAgents: true,
  });
  captured.models = CATALOG.map(m => ({
    value: m.id, displayName: m.name, description: m.desc,
    provider: m.provider, contextWindow: 1_000_000, isCurated: true,
  }));
  captured.providers = Object.fromEntries(
    PROVIDERS.map(([key, label]) => [key, { provider: key, ...caps(label) }]));
  await loadModels();
});

describe('ComposerModelPicker: реальный каталог — тип из роли, имя без провайдера и типа', () => {
  it.each(CATALOG)('тип и имя: $id', (m) => {
    expect(modelClass(m.id, m.name), `класс ${m.id}`).toBe(m.expectClass);
    expect(modelRowLabel(m.id, m.name, m.desc), `имя ${m.id}`).toBe(m.expectName);
  });

  // Проба ревью a7f9afc9 (major 2): для «Прежняя сильная (MiniMax M3)» в подписи нет
  // ни «Сильная», ни «(MiniMax»
  it('проба ревью: «Прежняя сильная (MiniMax M3)» — без слова типа и без хвоста провайдера', () => {
    const name = modelRowLabel('MiniMax-M3[1m]', 'Прежняя сильная (MiniMax M3)',
      'Фронтир · окно 1M, кодинг и агентные задачи (MSA, native multimodal)');
    expect(name).not.toMatch(/сильная/i);
    expect(name).not.toContain('(MiniMax');
    expect(name).toBe('Прежняя');
  });

  // Инвариант c1: где в подписи есть роль — тип берётся из неё, а не выдумывается по id
  it('ни одна роль каталога не подменяется догадкой по id', () => {
    const roleOf = (name: string): ModelClassKey | null => {
      if (/(?:^|[^а-яё])ультра(?![а-яё])/i.test(name)) return 'ultra';
      if (/(?:^|[^а-яё])сильная(?![а-яё])/i.test(name)) return 'strong';
      if (/(?:^|[^а-яё])универсальная(?![а-яё])/i.test(name)) return 'universal';
      if (/(?:^|[^а-яё])лёгкая(?![а-яё])/i.test(name)) return 'light';
      return null;
    };
    for (const m of CATALOG) {
      const role = roleOf(m.name);
      if (role !== null) {
        expect(modelClass(m.id, m.name), `роль ${m.name} подменена`).toBe(role);
      }
    }
  });
});