// Карточка «маршрут фичи выбран автоматически» (B2, разрез 6c51a42a §4): что показано,
// каким тоном и как деградирует на пустых/неизвестных полях. Рендер прямой (renderToStaticMarkup):
// компонент не читает контекстов ленты — обвязка не нужна. Встраивание в ленту (case
// ChatItemView) — в __tests__/ChatItemView.test.ts.

import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatItem } from '../../types';
import {
  FeatureWorkflowConfirmedCard, workflowConfirmationSourceLabel, skippedStageLabel,
} from './FeatureWorkflowConfirmedCard';

type Item = Extract<ChatItem, { kind: 'feature_workflow_confirmed' }>;

const item = (over: Partial<Item> = {}): Item => ({
  kind: 'feature_workflow_confirmed', featureId: 'f1', projectId: 'p1',
  featureTitle: 'Фича «Авто-выбор маршрута»', templateId: 'builtin-full-cycle',
  templateName: 'Полный цикл', skipped: ['design', 'qa'],
  confirmationSource: 'model', timestamp: 1700000000000, ...over,
});

const render = (it: Item): string =>
  renderToStaticMarkup(createElement(FeatureWorkflowConfirmedCard, { item: it }));

describe('FeatureWorkflowConfirmedCard', () => {
  it('показывает фичу, шаблон, снятые этапы и источник', () => {
    const html = render(item());
    expect(html).toContain('Фича «Авто-выбор маршрута»');
    expect(html).toContain('Полный цикл');
    expect(html, 'снятые этапы — подписями ролей (roleLabel)').toContain('снятые этапы: дизайн, проверка');
    expect(html).toContain('по предложению модели');
  });

  it('без снятых этапов — строки «снятые этапы» нет', () => {
    expect(render(item({ skipped: [] }))).not.toContain('снятые этапы');
  });

  it('источник default — «по умолчанию»', () => {
    expect(render(item({ confirmationSource: 'default' }))).toContain('по умолчанию');
  });

  it('нейтральный тон (bgSelected) и никаких кнопок: карточка ничего не запускает', () => {
    const html = render(item());
    expect(html).toContain('var(--c-bg-selected)');
    expect(html, 'ни платного хода, ни действия').not.toContain('<button');
  });

  it('пустые/неизвестные поля не роняют рендер: фолбэки и честный показ как есть', () => {
    const html = render(item({
      featureTitle: '   ', templateName: '', templateId: 'tpl-42',
      skipped: ['weird-role', '  '], confirmationSource: 'future_source',
    }));
    expect(html).toContain('Фича без названия');
    expect(html, 'без имени шаблона — его id, как пришёл').toContain('tpl-42');
    expect(html, 'неизвестная роль — как есть').toContain('weird-role');
    expect(html, 'неизвестный источник — как есть').toContain('future_source');
    expect(html).not.toContain('снятые этапы: ,');
  });
});

describe('подписи источника и снятых этапов', () => {
  it('словарь WorkflowConfirmationSources: model/default, прочее — как есть', () => {
    expect(workflowConfirmationSourceLabel('model')).toBe('по предложению модели');
    expect(workflowConfirmationSourceLabel('default')).toBe('по умолчанию');
    expect(workflowConfirmationSourceLabel('human')).toBe('human');
    expect(workflowConfirmationSourceLabel(undefined)).toBe('источник не указан');
    expect(workflowConfirmationSourceLabel('')).toBe('источник не указан');
  });

  it('снятый этап — лексика roleLabel, неизвестная роль — как есть', () => {
    expect(skippedStageLabel('design')).toBe('дизайн');
    expect(skippedStageLabel('qa')).toBe('проверка');
    expect(skippedStageLabel('final')).toBe('финал');
    expect(skippedStageLabel('nope')).toBe('nope');
  });
});
