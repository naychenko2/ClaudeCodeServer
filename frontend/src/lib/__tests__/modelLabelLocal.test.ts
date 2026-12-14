// И2 (шаг B · подписи локальных моделей): подпись модели для человека во фронте
// собирается только в lib/models.ts. Для моделей ЛОКАЛЬНЫХ провайдеров (isLocal —
// признак с бэка, по ключу не угадываем) все три функции подписи сходятся на поле
// Name каталога («Qwen 4 · 500K»): без скобок и технического id. Облако не трогаем:
// у нелокальных modelLabel остаётся на DisplayName («Роль (Провайдер)»).
// Мутация «убрать ветку isLocal в modelLabel» → краснеет первый тест; «убрать поле
// Name из modelRowLabel» → второй; вернуть cloud-ветку на Name → третий.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  modelLabel, modelRowLabel, modelNameFor, loadModels, getModels,
  type ProviderCapabilities,
} from '../models';
import { api } from '../api';

vi.mock('../api', () => ({ api: { models: { list: vi.fn() } } }));

const caps = (provider: string, displayName: string, isLocal: boolean): ProviderCapabilities => ({
  provider, displayName,
  supportsPlanMode: false, supportsCompact: true, supportsMcp: true, supportsEffort: false,
  supportsPermissionModes: true, supportsImages: false, supportsAgents: true,
  isLocal,
});

// Каталог с локальным провайдером (isLocal=true), облачным и моделью без Name
async function seed() {
  vi.mocked(api.models.list).mockResolvedValue({
    models: [
      { value: 'default', displayName: 'По умолчанию' },
      { value: 'qwen4-500k', displayName: 'Qwen 4 (локальный движок)', name: 'Qwen 4 · 500K', provider: 'qwen-local', contextWindow: 500_000 },
      { value: 'gemma-4-26b', displayName: 'Gemma 4 26B-A4B · окно 256K', provider: 'qwen-local', contextWindow: 256_000 },
      { value: 'gpt-6.2-sol', displayName: 'Сильная (GPT)', name: 'GPT 6.2', provider: 'gpt', contextWindow: 1_000_000 },
    ],
    providers: {
      'qwen-local': caps('qwen-local', 'Qwen локальный', true),
      gpt: caps('gpt', 'GPT', false),
    },
  });
  await loadModels();
}

describe('И2: подпись локальной модели — Name каталога', () => {
  beforeEach(async () => { await seed(); });

  it('modelLabel: локальная модель — Name, без скобок и технического id', () => {
    const label = modelLabel('qwen4-500k');
    expect(label).toBe('Qwen 4 · 500K');
    expect(label).not.toMatch(/[()]/);
    expect(label).not.toContain('qwen4-500k');
    expect(label).not.toContain('(локальный движок)');
  });

  it('все три функции подписи сходятся на Name: modelLabel, modelRowLabel, modelNameFor', () => {
    expect(modelRowLabel('qwen4-500k', 'Qwen 4 (локальный движок)', undefined, 'Qwen 4 · 500K'))
      .toBe('Qwen 4 · 500K');
    expect(modelNameFor('qwen4-500k', getModels())).toBe('Qwen 4 · 500K');
    expect(modelLabel('qwen4-500k')).toBe('Qwen 4 · 500K');
  });

  it('облако: modelLabel возвращает DisplayName как до шага (Name — дело строки, не подписи)', () => {
    expect(modelLabel('gpt-6.2-sol')).toBe('Сильная (GPT)');
    // строка пикера у облака по-прежнему берёт Name (решение 08.12) — modelLabel не тронут
    expect(modelRowLabel('gpt-6.2-sol', 'Сильная (GPT)', undefined, 'GPT 6.2')).toBe('GPT 6.2');
    expect(modelNameFor('gpt-6.2-sol', getModels())).toBe('GPT 6.2');
  });

  it('пустой Name у локальной — прежний путь (подпись каталога)', () => {
    expect(modelLabel('gemma-4-26b')).toBe('Gemma 4 26B-A4B · окно 256K');
    // строка без Name — эвристика по подписи/описанию, как раньше
    expect(modelRowLabel('gemma-4-26b', 'Gemma 4 26B-A4B · окно 256K', undefined, undefined))
      .toBe('Gemma 4 26B-A4B · окно 256K');
  });

  it('модель вне каталога остаётся как есть (откат на сырец)', () => {
    expect(modelLabel('llama-5-70b')).toBe('llama-5-70b');
  });
});