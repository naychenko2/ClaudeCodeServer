// S8-д (доработка по ревью a7f9afc9, major 1+2) + решение Андрея 08.12.2026: тип строки
// пикера = РОЛЬ модели из каталога бэка (подпись «Роль (Провайдер)»), а не догадка по id;
// ИМЯ — короткое собственное имя модели из поля Name каталога (точка правды), а не
// описание: «Opus», «Fable», «MiniMax M4». Фикстура передаёт name — как это делает
// /api/models. Таблица — по всему реальному каталогу backend/ClaudeHomeServer/appsettings.json
// (LlmProviders.*.Models): 23 модели, 8 провайдеров. Фикстура намеренно отделена от
// ComposerModelPicker.test.ts: там синтетические модели под поведение меню, здесь —
// настоящие подписи каталога под тип и имя.
//
// Мутации: вернуть в modelClass догадку по id раньше роли (переставить блоки) —
// краснеет MiniMax-M4[1m] («Лёгкая» вместо «Сильная») и k3.1-pro-highspeed («Сильная»
// вместо «Лёгкая»); в modelRowLabel убрать параметр name — краснеют все it.each с
// «Роль (Провайдер)»-подписью: имя из каталога перестаёт доходить до строки.

import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelClassKey } from '../lib/modelTiers';

// — F1/ProjectPicker: проекция каталога локального проекта (шаг B4 → F1) —
// Меню пикера у локального проекта видит только разрешённое: запрещённый провайдер
// (gpt) убран бэком из трёх выходов проекции, поэтому ни группы, ни строки, ни
// подписи с его именем в меню нет — даже у сохранённой запрещённой модели («старый
// выбор» подписывается нейтрально, сам выбор не меняется). Серверный проект
// (каталог null) сохраняет разрешённые варианты — как прежде.
// Мок меню перехватывает собранные группы и подпись плашки; реальные modelClass и
// modelRowLabel выше не рендерят ничего и мока не видят.
const menu = vi.hoisted(() => ({
  groups: [] as { key: string; label?: string; items: { value: string; label: string }[] }[],
  triggerLabel: '',
}));
vi.mock('./ComposerMenu', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./ComposerMenu')>();
  type MenuProps = Parameters<typeof orig.ComposerMenu>[0];
  return {
    ...orig,
    ComposerMenu: (props: MenuProps) => {
      menu.groups = (props.groups ?? []) as typeof menu.groups;
      menu.triggerLabel = props.triggerLabel ?? '';
      return null;
    },
  };
});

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

// Реальный каталог: id, подпись (DisplayName), имя (Name из конфига), описание,
// провайдер, ожидаемое имя строки, ожидаемый класс. Сверены с appsettings.json
// (LlmProviders.*.Models).
type Row = {
  id: string; name: string; catalogName: string; desc?: string; provider: string;
  expectName: string; expectClass: ModelClassKey | null;
};
const CATALOG: Row[] = [
  // DeepSeek — подписи «Роль (Провайдер)», имя из поля Name каталога
  { id: 'deepseek-flash', provider: 'deepseek', name: 'Универсальная (DeepSeek)', catalogName: 'DeepSeek Flash',
    desc: 'Быстрая и недороговая · рутинные задачи и большой объём',
    expectName: 'DeepSeek Flash', expectClass: 'universal' },
  { id: 'deepseek-v4-pro', provider: 'deepseek', name: 'Сильная (DeepSeek)', catalogName: 'DeepSeek V4 Pro',
    desc: 'Глубокое рассуждение · сложные задачи и код',
    expectName: 'DeepSeek V4 Pro', expectClass: 'strong' },
  // GLM
  { id: 'glm-5.3[1m]', provider: 'glm', name: 'Сильная (GLM)', catalogName: 'GLM 5.3',
    desc: 'То же с окном 1M · большие кодовые базы и документы',
    expectName: 'GLM 5.3', expectClass: 'strong' },
  { id: 'glm-5.3-flash[1m]', provider: 'glm', name: 'Универсальная (GLM)', catalogName: 'GLM 5.3 Flash',
    desc: 'Flash с окном 1M · длинные контексты, втрое экономнее полной 5.3 по квоте',
    expectName: 'GLM 5.3 Flash', expectClass: 'universal' },
  { id: 'glm-5.3-flash', provider: 'glm', name: 'Лёгкая (GLM)', catalogName: 'GLM 5.3 Flash',
    desc: 'Лёгкая и быстрая · рутина, теги, короткие правки',
    expectName: 'GLM 5.3 Flash', expectClass: 'light' },
  // Kimi
  { id: 'k3.1-pro', provider: 'kimi', name: 'Сильная (Kimi)', catalogName: 'Kimi K3.1 Pro',
    desc: 'Kimi K3.1 Pro · окно 1M',
    expectName: 'Kimi K3.1 Pro', expectClass: 'strong' },
  { id: 'k3-256k', provider: 'kimi', name: 'Универсальная (Kimi)', catalogName: 'Kimi K3',
    desc: 'Kimi K3 · окно 256K',
    expectName: 'Kimi K3', expectClass: 'universal' },
  { id: 'k3.1-pro-highspeed', provider: 'kimi', name: 'Лёгкая (Kimi)', catalogName: 'Kimi K3.1 Pro highspeed',
    desc: 'Kimi K3.1 Pro highspeed · окно 1M',
    expectName: 'Kimi K3.1 Pro highspeed', expectClass: 'light' },
  // Alibaba Cloud — роли в подписи нет, тип по id (max → Ультра)
  { id: 'qwen3.8-max', provider: 'alibabacloud', name: 'Qwen 3.8 Max', catalogName: 'Qwen 3.8 Max',
    desc: 'Флагман Coding Plan · самые тяжёлые задачи и код',
    expectName: 'Qwen 3.8 Max', expectClass: 'ultra' },
  { id: 'qwen3.7-plus', provider: 'alibabacloud', name: 'Qwen 3.7 Plus', catalogName: 'Qwen 3.7 Plus',
    desc: 'Универсальная · баланс скорости и качества',
    expectName: 'Qwen 3.7 Plus', expectClass: null },
  { id: 'qwen3.6-flash', provider: 'alibabacloud', name: 'Qwen 3.6 Flash', catalogName: 'Qwen 3.6 Flash',
    desc: 'Лёгкая и быстрая · рутина, теги, короткие правки, субагенты',
    expectName: 'Qwen 3.6 Flash', expectClass: 'light' },
  // MiniMax — «mini» внутри «minimax» больше не даёт «Лёгкую»
  { id: 'MiniMax-M4[1m]', provider: 'minimax', name: 'Сильная (MiniMax)', catalogName: 'MiniMax M4',
    desc: 'Флагман M4 · окно 1M, кодинг, агенты, мультимодальность · расходует недельную квоту M Plan',
    expectName: 'MiniMax M4', expectClass: 'strong' },
  // Хвост «(MiniMax M3)» больше не важен: имя приходит из Name каталога
  { id: 'MiniMax-M3[1m]', provider: 'minimax', name: 'Прежняя сильная (MiniMax M3)', catalogName: 'MiniMax M3',
    desc: 'Фронтир · окно 1M, кодинг и агентные задачи (MSA, native multimodal)',
    expectName: 'MiniMax M3', expectClass: 'strong' },
  { id: 'MiniMax-M3.1-Flash[1m]', provider: 'minimax', name: 'Универсальная (MiniMax)', catalogName: 'MiniMax M3.1 Flash',
    desc: 'Быстрый агентный · окно 1M, думает всегда (effort low…max)',
    expectName: 'MiniMax M3.1 Flash', expectClass: 'universal' },
  // GhostCLI — имя из Name каталога, тип — из роли «Claude … (GhostCLI)» нет роли, по id
  { id: 'claude-opus-5-5', provider: 'ghostcli', name: 'Claude Opus 5.5 (GhostCLI)', catalogName: 'Claude Opus 5.5',
    desc: 'Anthropic Opus 5.5 через прокси GhostCLI · флагман · окно 256K',
    expectName: 'Claude Opus 5.5', expectClass: 'strong' },
  { id: 'claude-sonnet-5', provider: 'ghostcli', name: 'Claude Sonnet 5 (GhostCLI)', catalogName: 'Claude Sonnet 5',
    desc: 'Anthropic Sonnet 5 через прокси GhostCLI · баланс скорости и качества · окно 256K',
    expectName: 'Claude Sonnet 5', expectClass: 'universal' },
  { id: 'claude-fable-5.1', provider: 'ghostcli', name: 'Claude Fable 5.1 (GhostCLI)', catalogName: 'Claude Fable 5.1',
    desc: 'Anthropic Fable 5.1 через прокси GhostCLI · лёгкая и быстрая · окно 256K · требует план Max',
    expectName: 'Claude Fable 5.1', expectClass: 'ultra' },
  // OpenRouter — роли в подписи нет
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', provider: 'openrouter', name: 'Nemotron 3 Ultra 550B', catalogName: 'Nemotron 3 Ultra 550B',
    desc: 'Флагман линейки Nemotron · окно 1M, самые тяжёлые задачи',
    expectName: 'Nemotron 3 Ultra 550B', expectClass: 'ultra' },
  { id: 'nvidia/nemotron-3-super-120b-a12b:free', provider: 'openrouter', name: 'Nemotron 3 Super 120B', catalogName: 'Nemotron 3 Super 120B',
    desc: 'Полегче Ultra и быстрее · баланс качества и скорости',
    expectName: 'Nemotron 3 Super 120B', expectClass: null },
  { id: 'cohere/north-mini-code:free', provider: 'openrouter', name: 'North Mini Code', catalogName: 'North Mini Code',
    desc: 'Заточена под код · окно 256K',
    expectName: 'North Mini Code', expectClass: 'light' },
  // GPT — имя из Name каталога, тип из роли
  { id: 'gpt-6.2-sol', provider: 'gpt', name: 'Сильная (GPT)', catalogName: 'GPT 6.2 Sol',
    desc: 'Флагман · кодинг и повседневные задачи · окно 500K (max до 872K)',
    expectName: 'GPT 6.2 Sol', expectClass: 'strong' },
  { id: 'gpt-6.2-astra', provider: 'gpt', name: 'Универсальная (GPT)', catalogName: 'GPT 6.2 Astra',
    desc: 'Самая способная · сложный кодинг и профессиональные задачи · окно 272K',
    expectName: 'GPT 6.2 Astra', expectClass: 'universal' },
  { id: 'gpt-6-luna', provider: 'gpt', name: 'Лёгкая (GPT)', catalogName: 'GPT 6 Luna',
    desc: 'Быстрая и дешёвая · рутина и субагенты · окно 272K',
    expectName: 'GPT 6 Luna', expectClass: 'light' },
];

const PROVIDERS: Array<[string, string]> = [
  ['deepseek', 'DeepSeek'], ['glm', 'GLM'], ['kimi', 'Kimi'], ['alibabacloud', 'Alibaba Cloud'],
  ['minimax', 'MiniMax'], ['ghostcli', 'GhostCLI'], ['openrouter', 'OpenRouter'], ['gpt', 'ChatGPT (Codex)'],
];

const { loadModels, modelRowLabel } = await import('../lib/models');
const { modelClass } = await import('./ComposerModelPicker');
// F1/ProjectPicker: компонент пикера рендерится статически (мокированному меню)
const { ComposerModelPicker } = await import('./ComposerModelPicker');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');

beforeAll(async () => {
  const caps = (displayName: string) => ({
    displayName, isLocal: false, costTier: 'cheap', supportsPlanMode: false, supportsCompact: true,
    supportsMcp: true, supportsEffort: false, supportsPermissionModes: true, supportsImages: false,
    supportsAgents: true,
  });
  captured.models = CATALOG.map(m => ({
    value: m.id, displayName: m.name, description: m.desc,
    provider: m.provider, contextWindow: 1_000_000, isCurated: true,
    name: m.catalogName,
  }));
  captured.providers = Object.fromEntries(
    PROVIDERS.map(([key, label]) => [key, { provider: key, ...caps(label) }]));
  await loadModels();
});

describe('ComposerModelPicker: реальный каталог — тип из роли, имя из поля Name', () => {
  it.each(CATALOG)('тип и имя: $id', (m) => {
    expect(modelClass(m.id, m.name), `класс ${m.id}`).toBe(m.expectClass);
    expect(modelRowLabel(m.id, m.name, m.desc, m.catalogName), `имя ${m.id}`).toBe(m.expectName);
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

// — F1/ProjectPicker: меню у локального проекта — только разрешённые строки —

describe('F1/ProjectPicker: проекция локального проекта', () => {
  // Проекция GET /api/models?projectId= для локального проекта: claude и GLM
  // разрешены, gpt запрещён (бэк убрал его из providers, models и назначений)
  const PROJECTION = {
    models: [
      { value: '', label: 'По умолчанию', provider: 'claude' },
      { value: 'opus', label: 'Opus', provider: 'claude', contextWindow: 1_000_000 },
      { value: 'glm-5.3[1m]', label: 'Сильная (GLM)', provider: 'glm', name: 'GLM 5.3', contextWindow: 1_000_000 },
    ],
    providers: {
      claude: { provider: 'claude', displayName: 'Claude', available: true },
      glm: { provider: 'glm', displayName: 'GLM', available: true },
    },
    // Запрещённое назначение — null («решает CLI»), не подбор другой модели (B4)
    assignments: { 'chat-new': null, 'chat-persona': null, 'tasks-executor': null },
    status: 'ready',
  } as unknown as import('../lib/modelCatalog').ModelCatalog;

  const renderPicker = (props: Record<string, unknown>) => {
    menu.groups = [];
    menu.triggerLabel = '';
    renderToStaticMarkup(createElement(ComposerModelPicker, {
      value: 'gpt-6.2-sol', onChange: () => {}, started: true, ...props,
    }));
    return menu;
  };

  it('нет запрещённых групп, строк и подписей — включая сохранённую запрещённую модель', () => {
    const onChange = vi.fn();
    const m = renderPicker({ onChange, catalog: PROJECTION });
    const values = m.groups.flatMap(g => g.items.map(i => i.value));
    expect(values, 'строка запрещённой модели в меню').not.toContain('gpt-6.2-sol');
    expect(m.groups.map(g => g.key), 'группа запрещённого провайдера').not.toContain('gpt');
    const labels = m.groups.flatMap(g => [g.label ?? '', ...g.items.map(i => i.label)]).join(' | ');
    expect(labels, 'подпись запрещённого провайдера').not.toMatch(/gpt/i);
    // разрешённые строки на месте (сортировка и состав проекции сохранены)
    expect(values).toEqual(expect.arrayContaining(['', 'opus', 'glm-5.3[1m]']));
    // «старый выбор»: имя запрещённой модели не показывается, выбор НЕ меняется
    expect(m.triggerLabel).toBe('Модель');
    expect(onChange, 'автоматических вызовов смены модели — 0').not.toHaveBeenCalled();
  });

  it('загрузка и пустой каталог — глобальные варианты не подставляются, строк и подписей 0', () => {
    // loading: проекция пуста, чип нейтрален — глобальный каталог (CATALOG выше) не виден
    const loading = renderPicker({ catalog: { models: [], providers: {}, assignments: {}, status: 'loading' } });
    expect(loading.groups.flatMap(g => g.items.map(i => i.value))).toEqual([]);
    expect(loading.triggerLabel).toBe('Модель');
    // ready, но пустой: строк и подписей нет вовсе
    const empty = renderPicker({ catalog: { models: [], providers: {}, assignments: {}, status: 'ready' } });
    expect(empty.groups).toEqual([]);
    expect(empty.triggerLabel).toBe('Модель');
  });

  it('серверный проект (каталог null) — разрешённые варианты сохраняются', () => {
    const m = renderPicker({ catalog: null });
    const values = m.groups.flatMap(g => g.items.map(i => i.value));
    expect(values).toContain('gpt-6.2-sol');
    expect(m.triggerLabel).toBe('GPT 6.2 Sol');
  });
});