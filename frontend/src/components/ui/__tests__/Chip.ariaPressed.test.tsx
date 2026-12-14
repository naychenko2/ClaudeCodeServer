// П3д (Minor): ariaPressed — проп чипов-вкладок мобильной страницы фичи
// (FeaturePageMobile: чип-вкладка = кнопка-переключатель, aria-pressed на каждой).
// С D2 (доработка M6, QA 43fa6c1c) атрибут живёт в ОБЕИХ toggle-ветках Chip: чипы
// формы «Разрешить агенту…» (FeatureRouteAgent) на широкой ширине раньше были
// немыми для скринридера. Без пропа атрибута нет в обеих ветках.
// Мутации: убрать `aria-pressed={ariaPressed}` из мобильной toggle-ветки → первый
// тест краснеет; из десктопной → «десктопная toggle-ветка» краснеет.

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

  it('десктопная toggle-ветка с пропом рисует aria-pressed (D2, QA 43fa6c1c)', () => {
    const html = renderToStaticMarkup(
      createElement(Chip, { isMobile: false, variant: 'toggle', ariaPressed: true }, 'Сводка'),
    );
    expect(html).toContain('aria-pressed="true"');
  });

  it('десктопная toggle-ветка без пропа — атрибута aria-pressed нет', () => {
    const html = renderToStaticMarkup(
      createElement(Chip, { isMobile: false, variant: 'toggle' }, 'Сводка'),
    );
    expect(html).not.toContain('aria-pressed');
  });
});