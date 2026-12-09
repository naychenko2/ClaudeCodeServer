// Вкладка «Медиа» в режиме gateway (К9, ADR-044 §7): блок «Загружено сейчас» и карта
// честно пустые — текст «стенд на стороне поставщика» вместо «узел не сообщает»,
// без числовых счётчиков; «Видеокарта свободна» не рисуется (карта не наша);
// строка-ссылка «Стенды» скрыта (железа у площадки нет).
// Окружение node SSR: renderToStaticMarkup — эффекты не запускаются, очередь и история
// рендерятся по фикстуре как есть (в gateway они приходят из снимка шлюза — честные).

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { C } from 'aihome_shell/kit';
import { MediaTab } from './MediaTab';
import { mockLocalModelMedia } from './localModel.fixtures';
import { loadedModelLine } from './mediaFormat';

const data = mockLocalModelMedia('gateway');
const render = (d = data) => renderToStaticMarkup(createElement(MediaTab, {
  data: d, loading: false, isMobile: false,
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

  // R-К9: бэк в gateway отдаёт занятость в slots.used (длина очереди шлюза) и status=busy,
  // Running/Queue при этом пустые — карточка обязана показывать занятость, а не «Очередь свободна»
  it('слоты шлюза заняты — карточка показывает занятость (slotsLine), не «Очередь свободна»', () => {
    const busy = {
      ...data,
      comfy: { ...data.comfy, status: 'busy' as const },
      slots: { used: 2, limit: 4 },
    };
    const html = render(busy);
    expect(html).toContain('2 из 4 мест занято');
    expect(html).not.toContain('Очередь свободна');
    // Тон занятости в тон пилюле «Занят»: warning у круга карточки
    expect(html).toContain(C.warningBg);
  });

  it('очередь и история живут: снимок из шлюза честный, вкладка не сворачивается в заглушку', () => {
    const html = render();
    expect(html).toContain('История · 7 дней');
    expect(html).not.toContain('ComfyUI не подключён');
    expect(html).not.toContain('Стенд на стороне поставщика'); // EmptyState — только у не-настроенного
  });
});
