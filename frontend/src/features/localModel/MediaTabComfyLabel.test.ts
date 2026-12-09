// Подпись карточки медиа-стенда (К16, дефект QA e584b959): в режиме gateway на
// площадке стенда ComfyUI нет вовсе — карточка с именем «ComfyUI» была бы враньём,
// там нейтральное «Стенд поставщика»; в режиме comfy подпись прежняя.
// Рендер через renderToStaticMarkup (node SSR, без jsdom) — как MediaTabGateway.test.ts.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MediaTab } from './MediaTab';
import { mockLocalModelMedia } from './localModel.fixtures';

const render = (state: Parameters<typeof mockLocalModelMedia>[0]): string =>
  renderToStaticMarkup(createElement(MediaTab, {
    data: mockLocalModelMedia(state), loading: false, isMobile: false,
    onOpenChat: () => {}, onRefetch: () => {}, onOpenHardware: () => {},
  }));

describe('подпись карточки медиа-стенда (К16)', () => {
  it('comfy — подпись «ComfyUI» на месте', () => {
    const html = render('run');
    expect(html).toContain('ComfyUI');
    // Статус-пилюля не менялась
    expect(html).toContain('Работает');
  });

  it('gateway — подпись нейтральная, «ComfyUI» в разметке нет вовсе', () => {
    const html = render('gateway');
    expect(html).toContain('Стенд поставщика');
    expect(html).not.toContain('ComfyUI');
  });
});
