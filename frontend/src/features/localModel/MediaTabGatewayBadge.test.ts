// Бейдж «Площадка» у строк «Сейчас считается» и «Очередь» (М7ф): прогон, поставленный
// медиа-шлюзом площадки (row.gateway — ComfyJobRow.Gateway бэкенда), помечается в строке.
// gateway=false или поле отсутствует — бейджа нет вовсе (0 штук).
// Окружение node SSR: renderToStaticMarkup, как в MediaTabGateway.test.ts.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MediaTab } from './MediaTab';
import { mockLocalModelMedia } from './localModel.fixtures';

const base = mockLocalModelMedia('run');

const render = (d: typeof base) => renderToStaticMarkup(createElement(MediaTab, {
  data: d, loading: false, isMobile: false,
  onOpenChat: () => {}, onRefetch: () => {}, onOpenHardware: () => {},
}));

const countBadges = (html: string) => (html.match(/Площадка/g) ?? []).length;

describe('бейдж «Площадка» у строк running/queue (М7ф)', () => {
  it('строка с gateway=true — бейдж «Площадка»; без флага — бейджа нет', () => {
    // running: 1 строка с флагом; queue: 2 строки — первая с флагом, вторая без
    const data = {
      ...base,
      running: base.running.map(r => ({ ...r, gateway: true })),
      queue: base.queue.map((q, i) => ({ ...q, gateway: i === 0 })),
    };
    const html = render(data);
    // По одному бейджу на строку с флагом: 1 (running) + 1 (queue[0])
    expect(countBadges(html)).toBe(2);
    // Бейдж стоит в строке задачи, рядом с операцией
    expect(html).toContain('Площадка');
  });

  it('gateway=false во всех строках — 0 бейджей', () => {
    const data = {
      ...base,
      running: base.running.map(r => ({ ...r, gateway: false })),
      queue: base.queue.map(q => ({ ...q, gateway: false })),
    };
    expect(countBadges(render(data))).toBe(0);
  });

  it('поле gateway отсутствует (старый бэк) — 0 бейджей', () => {
    const data = {
      ...base,
      running: base.running.map(({ gateway: _g, ...r }) => r),
      queue: base.queue.map(({ gateway: _g, ...q }) => q),
    };
    expect(countBadges(render(data))).toBe(0);
  });
});