// Вкладка «Медиа» в режиме gateway (К9, ADR-043 §7): блок «Загружено сейчас» и карта
// честно пустые — текст «стенд на стороне поставщика» вместо «узел не сообщает»,
// без числовых счётчиков; «Видеокарта свободна» не рисуется (карта не наша);
// строка-ссылка «Стенды» скрыта (железа у площадки нет).
// Окружение node SSR: renderToStaticMarkup — эффекты не запускаются, очередь и история
// рендерятся по фикстуре как есть (в gateway они приходят из снимка шлюза — честные).

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MediaTab } from './MediaTab';
import { mockLocalModelMedia } from './localModel.fixtures';
import { loadedModelLine } from './mediaFormat';

const data = mockLocalModelMedia('gateway');
const render = () => renderToStaticMarkup(createElement(MediaTab, {
  data, loading: false, isMobile: false,
  onOpenChat: () => {}, onRefetch: () => {}, onOpenHardware: () => {},
}));

describe('вкладка «Медиа» в режиме gateway (К9)', () => {
  it('строка «Загружено сейчас» — «стенд на стороне поставщика», состояние remote', () => {
    expect(loadedModelLine(data)).toEqual({ state: 'remote', label: 'стенд на стороне поставщика' });
    const html = render();
    expect(html).toContain('Модель в памяти');
    expect(html).toContain('стенд на стороне поставщика');
    // Не врём ни «узел не сообщает» (узел вообще не наш), ни «В памяти: …» с числом
    expect(html).not.toContain('узел не сообщает');
    expect(html).not.toContain('В памяти:');
    expect(html).not.toContain('MiniMax H3');
  });

  it('карты и строки-ссылки «Стенды» нет: железо поставщика не перечисляется', () => {
    const html = render();
    expect(html).not.toContain('RTX 3090');
    expect(html).not.toContain('Видеокарта');
  });

  it('«Видеокарта свободна» не рисуется: очередь пуста, но карта не наша', () => {
    const html = render();
    expect(html).toContain('Генерации считает стенд на стороне поставщика');
    expect(html).not.toContain('Видеокарта свободна');
  });

  it('очередь и история живут: снимок из шлюза честный, вкладка не сворачивается в заглушку', () => {
    const html = render();
    expect(html).toContain('История · 7 дней');
    expect(html).not.toContain('ComfyUI не подключён');
    expect(html).not.toContain('Стенд на стороне поставщика'); // EmptyState — только у не-настроенного
  });
});
