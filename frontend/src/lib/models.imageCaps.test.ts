// Зрение модели поверх провайдера (modelCaps): в одном провайдере модели видят по-разному
// (проверка 22.11.2026: glm-5.3-flash видит, glm-5.3 — нет и выдумывает ответ). Флаг записи
// каталога перекрывает флаг провайдера; суффикс окна «[1m]» отдельной записи не требует.

import { describe, it, expect, vi, beforeAll } from 'vitest';

const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('./api', () => ({ api: { models: { list } } }));

import { loadModels, modelCaps, type ProviderCapabilities } from './models';

function caps(provider: string, supportsImages: boolean): ProviderCapabilities {
  return {
    provider,
    displayName: provider,
    supportsPlanMode: true,
    supportsCompact: true,
    supportsMcp: true,
    supportsEffort: true,
    supportsPermissionModes: true,
    supportsImages,
    supportsAgents: true,
  };
}

describe('modelCaps · зрение модели поверх провайдера', () => {
  beforeAll(async () => {
    list.mockResolvedValue({
      models: [
        { value: 'glm-5.3', displayName: 'GLM 5.3', provider: 'glm', supportsImages: false },
        { value: 'glm-5.3[1m]', displayName: 'GLM 5.3 (1M)', provider: 'glm', supportsImages: false },
        { value: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash', provider: 'glm', supportsImages: true },
        { value: 'glm-5.3-novaya', displayName: 'Новая', provider: 'glm', supportsImages: null },
        { value: 'k3.1-pro', displayName: 'Kimi', provider: 'kimi' },
      ],
      providers: { glm: caps('glm', false), kimi: caps('kimi', true) },
    });
    await loadModels();
  });

  it('запись модели включает зрение у провайдера без зрения', () => {
    expect(modelCaps('glm-5.3-flash').supportsImages).toBe(true);
  });

  it('соседняя слепая модель того же провайдера остаётся слепой', () => {
    expect(modelCaps('glm-5.3').supportsImages).toBe(false);
    expect(modelCaps('glm-5.3[1m]').supportsImages).toBe(false);
  });

  it('суффикс окна без своей записи берёт флаг записи без суффикса', () => {
    expect(modelCaps('glm-5.3-flash[1m]').supportsImages).toBe(true);
  });

  it('запись без своего флага (null) наследует провайдера', () => {
    expect(modelCaps('glm-5.3-novaya').supportsImages).toBe(false);
    expect(modelCaps('k3.1-pro').supportsImages).toBe(true);
  });

  it('остальные возможности провайдера не теряются при поправке на модель', () => {
    const c = modelCaps('glm-5.3-flash');
    expect(c.provider).toBe('glm');
    expect(c.supportsMcp).toBe(true);
  });

  it('родной Claude видит картинки', () => {
    expect(modelCaps('opus').supportsImages).toBe(true);
  });
});
