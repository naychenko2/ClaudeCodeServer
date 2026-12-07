// П3д (Minor): ariaPressed — проп чипов-вкладок мобильной страницы фичи
// (FeaturePageMobile: чип-вкладка = кнопка-переключатель, aria-pressed на каждой).
// Атрибут живёт только в мобильной toggle-ветке Chip; без пропа атрибута нет.
// Мутация: убрать `aria-pressed={ariaPressed}` из мобильной toggle-ветки →
// первый тест краснеет.

import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Chip } from '../Chip';

describe('Chip: ariaPressed (чип-вкладка как кнопка-переключатель)', () => {
  it('ariaPressed передан — на кнопке aria-pressed="true"', () => {
    const html = renderToStaticMarkup(
      createElement(Chip, { isMobile: true, variant: 'toggle', ariaPressed: true }, 'Сводка'),
    );
    expect(html).toContain('aria-pressed="true"');
  });

  it('ariaPressed=false — aria-pressed="false" (состояние «не выбрана» слышно)', () => {
    const html = renderToStaticMarkup(
      createElement(Chip, { isMobile: true, variant: 'toggle', ariaPressed: false }, 'Сводка'),
    );
    expect(html).toContain('aria-pressed="false"');
  });

  it('проп не задан — атрибута aria-pressed нет', () => {
    const html = renderToStaticMarkup(
      createElement(Chip, { isMobile: true, variant: 'toggle' }, 'Сводка'),
    );
    expect(html).not.toContain('aria-pressed');
  });

  it('десктопная toggle-ветка aria-pressed не рисует (проп — мобильной ветки)', () => {
    const html = renderToStaticMarkup(
      createElement(Chip, { isMobile: false, variant: 'toggle', ariaPressed: true }, 'Сводка'),
    );
    expect(html).not.toContain('aria-pressed');
  });
});