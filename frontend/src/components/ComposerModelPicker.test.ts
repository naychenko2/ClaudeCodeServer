// Композер: локальные провайдеры (isLocal с бэка) сведены в одну группу «Локальные»,
// облачные — по провайдеру, как раньше. Мутация: группировать по provider — у Flash-Next
// и Gemma окажутся две разные группы, первый assert краснеет; снять подсказку переноса
// у локальной группы — краснеет последний.

import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComposerMenuGroup, ComposerMenuItem } from './ComposerMenu';
import { parseModelAlias } from './ComposerModelPicker';
import { COST_TIER_PILL } from '../lib/costTiers';

const captured = vi.hoisted(() => ({
  groups: [] as ComposerMenuGroup[],
  triggerLabel: '',
  triggerIcon: null as unknown,
}));
vi.mock('./ComposerMenu', () => ({
  ComposerMenu: (props: { groups?: ComposerMenuGroup[]; triggerLabel?: string; triggerIcon?: unknown }) => {
    captured.groups = props.groups ?? [];
    captured.triggerLabel = props.triggerLabel ?? '';
    captured.triggerIcon = props.triggerIcon ?? null;
    return null;
  },
}));
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/api')>();
  const caps = (displayName: string, isLocal: boolean, costTier: string) => ({
    displayName, isLocal, costTier, supportsPlanMode: false, supportsCompact: true, supportsMcp: true,
    supportsEffort: false, supportsPermissionModes: true, supportsImages: false, supportsAgents: true,
  });
  return {
    ...orig,
    api: {
      ...orig.api,
      models: {
        ...orig.api.models,
        list: async () => ({
          models: [
            { value: 'default', displayName: 'Default', provider: 'claude' },
            { value: 'sonnet', displayName: 'Sonnet', provider: 'claude', description: 'Sonnet description', contextWindow: 1_000_000 },
            { value: 'qwen3.8-flash-500k', displayName: 'Flash-Next · окно 512K', provider: 'local-qwen', description: 'Быстрая локальная модель', contextWindow: 512_000 },
            { value: 'gemma-4-26b-a4b', displayName: 'Gemma 4 26B-A4B · окно 256K', provider: 'local-video-gemma', description: 'Локальная универсальная модель', contextWindow: 256_000 },
            { value: 'MiniMax-M3.1-Flash[1m]', displayName: 'MiniMax M3.1 Flash', provider: 'minimax', description: 'Быстрая облачная модель', contextWindow: 1_000_000 },
            { value: 'gpt-6.2-sol', displayName: 'Сильная (GPT)', provider: 'gpt', description: 'Сильная модель для долгих задач', contextWindow: 1_000_000 },
          ],
          // Назначение места «новый чат» — на GPT: пункт «По умолчанию» в пикере
          // должен нести её описание, цену и окно
          assignments: { 'chat-new': 'gpt-6.2-sol' },
          providers: {
            claude: { provider: 'claude', ...caps('Claude', false, 'expensive') },
            'local-qwen': { provider: 'local-qwen', ...caps('Локальная Flash-Next (Strata)', true, 'free') },
            'local-video-gemma': { provider: 'local-video-gemma', ...caps('Локальная Gemma 4 (Video)', true, 'free') },
            minimax: { provider: 'minimax', ...caps('MiniMax', false, 'cheap') },
            gpt: { provider: 'gpt', ...caps('ChatGPT', false, 'expensive') },
          },
        }),
      },
    },
  };
});

const { loadModels } = await import('../lib/models');
const { ComposerModelPicker } = await import('./ComposerModelPicker');

describe('ComposerModelPicker: группа «Локальные»', () => {
  it('Flash-Next и Gemma — одна группа «Локальные»; облачные — по провайдеру', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'sonnet', onChange: () => {}, started: false }));
    const local = captured.groups.filter(g => g.label === 'Локальные');
    expect(local).toHaveLength(1);
    expect(local[0].items.map(i => i.value)).toEqual(['qwen3.8-flash-500k', 'gemma-4-26b-a4b']);
    expect(captured.groups.map(g => g.label)).toEqual(expect.arrayContaining(['Claude', 'MiniMax', 'Локальные']));
    expect(captured.groups.some(g => g.label?.startsWith('Локальная '))).toBe(false);
  });

  it('начатый чат на Flash-Next: у «Локальных» подсказка переноса (там есть Gemma другого провайдера)', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'qwen3.8-flash-500k', onChange: () => {}, started: true }));
    const local = captured.groups.find(g => g.label === 'Локальные')!;
    expect(local.note).toBe('Перенесёт чат к другой модели — контекст сохранится');
  });
});

describe('ComposerModelPicker: GPT первым и с подсветкой', () => {
  it('группа GPT идёт первой среди провайдеров и помечена accent', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    const providerGroups = captured.groups.filter(g => g.key !== '__default' && g.key !== '__local');
    expect(providerGroups[0].key).toBe('gpt');
    expect(providerGroups[0].accent).toBe(true);
    expect(providerGroups.slice(1).every(g => !g.accent)).toBe(true);
  });
});

// Ш7 (аудит 1.2.4): строка модели — одна строка чтения «имя · цена · окно»; описание
// (что модель делает) — мелким только у выбранной. Проверено мутациями: «вернуть
// описание всем строкам» — краснеет второй тест; «убрать цену из строк» — первый.
describe('ComposerModelPicker: строка модели — имя · цена · окно', () => {
  const modelItems = () => captured.groups.filter(g => g.key !== '__default').flatMap(g => g.items);

  it('каждая строка списка называет имя, цену провайдера и окно модели', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    const items = modelItems();
    expect(items).toHaveLength(5);
    const byValue = new Map(items.map(i => [i.value, i]));
    const expectRow = (value: string, label: string, tier: string, win: string) => {
      const row: ComposerMenuItem = byValue.get(value)!;
      expect(row.label).toBe(label);
      // цена — слово из общего словаря COST_TIER_PILL по классу провайдера (costTier с бэка)
      expect(row.price).toBe(COST_TIER_PILL[tier]);
      // окно — бейдж строки (WindowBadge), как раньше
      expect(renderToStaticMarkup(row.badge as React.ReactElement)).toContain(win);
    };
    expectRow('gpt-6.2-sol', 'Сильная (GPT)', 'expensive', '1M');
    expectRow('sonnet', 'Sonnet', 'expensive', '1M');
    expectRow('MiniMax-M3.1-Flash[1m]', 'MiniMax M3.1 Flash', 'cheap', '1M');
    expectRow('qwen3.8-flash-500k', 'Flash-Next · окно 512K', 'free', '512K');
    expectRow('gemma-4-26b-a4b', 'Gemma 4 26B-A4B · окно 256K', 'free', '256K');
  });

  it('описание видно ровно у выбранной модели; у остальных и у «По умолчанию» — нет', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'sonnet', onChange: () => {}, started: false }));
    const described = captured.groups.flatMap(g => g.items).filter(i => i.description);
    expect(described.map(i => i.value)).toEqual(['sonnet']);
  });

  it('пункт «По умолчанию»: описание, цена и окно — как у модели, которую он несёт', async () => {
    await loadModels();
    // выбран он сам (value null → '') — описание его; цена — класс провайдера назначения (GPT)
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: null, onChange: () => {}, started: false }));
    const def = captured.groups.find(g => g.key === '__default')!.items[0];
    expect(def.label).toBe('По умолчанию (Сильная (GPT))');
    expect(def.description).toBe('Модель из настроек — назначена этому виду чатов');
    expect(def.price).toBe(COST_TIER_PILL.expensive);
    expect(def.badge).toBeTruthy();
    // алиас-разбор имени — общий с триггером пикера, второго варианта не заводим
    expect(parseModelAlias('Сильная (GPT)')).toEqual({ role: 'Сильная', provider: 'GPT' });
  });
});

describe('ComposerModelPicker: значок роли и провайдер на кнопке', () => {
  it('модель по нашему алиасу: в подписи только провайдер, значок — мозг для «Сильной»', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    expect(captured.triggerLabel).toBe('GPT');
    const icon = renderToStaticMarkup(captured.triggerIcon as React.ReactElement);
    expect(icon).toContain('lucide-brain');
  });

  it('модель не по нашему формату: подпись остаётся полной, значок прежний', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, {
      value: 'qwen3.8-flash-500k', onChange: () => {}, started: false,
    }));
    expect(captured.triggerLabel).toBe('Flash-Next · окно 512K');
    const icon = renderToStaticMarkup(captured.triggerIcon as React.ReactElement);
    expect(icon).not.toContain('lucide-brain');
  });
});
