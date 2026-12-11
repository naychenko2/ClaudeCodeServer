// R-МОБ-2-д (дефект d0274363, вердикт QA 479c21b9): мобильный чип «Чем отвечает» должен
// называть модель так же, как кнопка композера и меню пикера, — именем из каталога
// («Opus»), а не DisplayName («Сильная»). Мутация «вернуть чипу modelLabel(model)»
// краснит первый кейс: чип покажет «Сильная» вместо «Opus».

import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      models: {
        ...orig.api.models,
        list: async () => ({
          models: [
            { value: 'default', displayName: 'Default', provider: 'claude' },
            // Алиас Claude: DisplayName — тир-слово, имя — из каталога (поле Name)
            { value: 'opus', displayName: 'Сильная', provider: 'claude', name: 'Opus', contextWindow: 1_000_000 },
            // Локальная модель: имя тоже берётся из Name каталога
            { value: 'qwen3.8-flash-500k', displayName: 'Flash-Next · окно 512K', provider: 'local-qwen', name: 'Flash-Next', description: 'Быстрая локальная модель', contextWindow: 512_000 },
          ],
        }),
      },
    },
  };
});

const { loadModels } = await import('../../../lib/models');
const { MobileModelChip } = await import('../ContextRowView');

const chipHtml = (model: string | null) => renderToStaticMarkup(createElement(MobileModelChip, {
  model,
  answerBy: {} as Parameters<typeof MobileModelChip>[0]['answerBy'],
}));

// Видимая подпись чипа — текст спана data-chip-answer-label
const chipLabel = (h: string) => /data-chip-answer-label[^>]*>([^<]*)</.exec(h)?.[1];

describe('R-МОБ-2-д: мобильный чип «Чем» называет модель как меню', () => {
  it('алиас Claude: имя каталога «Opus», а не DisplayName «Сильная»', async () => {
    await loadModels();
    const h = chipHtml('opus');
    expect(chipLabel(h)).toBe('Opus');
    expect(h).not.toContain('Сильная');
    expect(h).toContain('aria-label="Чем отвечает: Opus"');
  });

  it('локальная модель: имя каталога «Flash-Next»', async () => {
    await loadModels();
    expect(chipLabel(chipHtml('qwen3.8-flash-500k'))).toBe('Flash-Next');
  });

  it('модель не из каталога: фолбэк modelLabel (id как есть)', async () => {
    await loadModels();
    expect(chipLabel(chipHtml('mystery-x'))).toBe('mystery-x');
  });

  it('модель не выбрана: «Модель», тултип — как раньше', async () => {
    await loadModels();
    const h = chipHtml(null);
    expect(chipLabel(h)).toBe('Модель');
    expect(h).toContain('title="Чем отвечает: модель по умолчанию"');
  });
});