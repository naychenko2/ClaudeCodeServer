// Ф1 (задача 58dcb9d8): инвариант каркаса Г — на мобиле у ВСЕХ контролов components/ui
// цель ≥40×40 (primitives.md, «Общие правила»: визуал может быть меньше — пилюля 28,
// флажок 20, дорожка 40×24 — цель расширяется полями).
// Окружение — node + linkedom, как в образце PanelRail.touchSize.test.tsx: размеры
// читаются по inline-стилю (в linkedom именованные свойства CSSStyleDeclaration не
// открыты, сериализованный style-атрибут — да). Инвариант проверяет проп isMobile=true:
// в linkedom matchMedia заглушен (matches: false), самодетект дал бы десктоп-ветку.

import { describe, it, expect, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { readFileSync } from 'node:fs';
import { MessageSquare, Search } from 'lucide-react';
import { MOBILE_QUERY } from '../../../lib/breakpoints';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ui = await import('../index.ts');
const { SectionChip } = await import('../SectionChip');
const { MobileToolbarHeader } = await import('../../Toolbar');

// — хелперы —

async function render(el: React.ReactElement): Promise<HTMLElement> {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root.render(el); });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

// В linkedom именованные свойства CSSStyleDeclaration не открыты — размеры читаем
// по сериализованному style-атрибуту
const num = (style: string, prop: string): number =>
  Number(style.match(new RegExp(`(?:^|[^-])${prop}:\\s*([\\d.]+)px`))?.[1] ?? 0);

const attr = (el: Element): string => el.getAttribute('style') ?? '';

const first = (host: HTMLElement): HTMLElement => host.firstElementChild as HTMLElement;

// Финальный правый паддинг с учётом каскада внутри style-атрибута: shorthand
// 'padding' перезаписывает правую сторону, если стоит ПОСЛЕ 'padding-right' —
// простым поиском подстроки этот порядок не увидеть (он краснит мимо мутации)
function finalPaddingRight(style: string): number {
  let right = 0;
  for (const d of style.matchAll(/(?:^|;)\s*([-a-z]+)\s*:\s*([^;]+)/g)) {
    const nums = d[2].match(/[\d.]+/g)?.map(Number) ?? [];
    if (d[1] === 'padding') {
      const [t = 0, r = t] = nums;
      right = r;
    } else if (d[1] === 'padding-right') right = nums[0] ?? 0;
  }
  return right;
}

const buttons = (host: HTMLElement): HTMLElement[] =>
  Array.from(host.querySelectorAll('button')) as unknown as HTMLElement[];

// Общее краснение: цель ≥40×40 по inline-стилю
function expectTarget40(el: HTMLElement, label: string): void {
  const s = attr(el);
  expect(num(s, 'width') || num(s, 'min-width'), `${label}: style="${s}"`).toBeGreaterThanOrEqual(40);
  expect(num(s, 'height') || num(s, 'min-height'), `${label}: style="${s}"`).toBeGreaterThanOrEqual(40);
}

// — 1. IconButton —

describe('Мобильные цели: IconButton', () => {
  it('isMobile: xs/sm/md растут до цели 40×40 (R.lg)', async () => {
    for (const size of ['xs', 'sm', 'md'] as const) {
      const host = await render(createElement(ui.IconButton, {
        size, isMobile: true, ariaLabel: 'Действие', children: createElement(MessageSquare, { size: 16 }),
      }));
      const btn = first(host);
      expect(num(attr(btn), 'width'), `IconButton ${size} width; style="${attr(btn)}"`).toBe(40);
      expect(num(attr(btn), 'height'), `IconButton ${size} height`).toBe(40);
      expect(num(attr(btn), 'border-radius'), `IconButton ${size} радиус R.lg`).toBe(10);
    }
  });

  it('самодетект: matchMedia «мобильная» включает мобильную ветку без пропа', async () => {
    // Подменяем matchMedia на самом window: useIsMobile читает window.matchMedia.
    // Восстановление — в finally: без него падение assert'а посреди теста оставляет
    // «мобильную» заглушку следующим тестам файла и краснит их каскадом
    (win as { matchMedia?: unknown }).matchMedia = (q: string) => ({
      matches: q === MOBILE_QUERY,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    });
    try {
      const host = await render(createElement(ui.IconButton, {
        size: 'md', ariaLabel: 'Действие', children: createElement(MessageSquare, { size: 16 }),
      }));
      const btn = first(host);
      expect(num(attr(btn), 'width'), `самодетект width; style="${attr(btn)}"`).toBe(40);
      expect(num(attr(btn), 'height')).toBe(40);
    } finally {
      // Возвращаем десктопную заглушку
      (win as { matchMedia?: unknown }).matchMedia = () => ({
        matches: false, addEventListener: () => {}, removeEventListener: () => {},
        addListener: () => {}, removeListener: () => {},
      });
    }
  });

  it('десктоп: md остаётся 32×32, радиус R.md — десктоп не менялся', async () => {
    const host = await render(createElement(ui.IconButton, {
      size: 'md', ariaLabel: 'Действие', children: createElement(MessageSquare, { size: 16 }),
    }));
    const btn = first(host);
    expect(num(attr(btn), 'width')).toBe(32);
    expect(num(attr(btn), 'height')).toBe(32);
    expect(num(attr(btn), 'border-radius')).toBe(8);   // R.md
  });
});

// — 2. Chip —

describe('Мобильные цели: Chip', () => {
  it('isMobile: soft-чип — цель ≥40×40 вокруг пилюли 28', async () => {
    const host = await render(createElement(ui.Chip, { isMobile: true, onClick: () => {}, children: 'Фильтр' }));
    const goal = first(host);                       // обёртка-цель
    expectTarget40(goal, 'цель чипа');
    const pill = goal.firstElementChild as HTMLElement;
    expect(num(attr(pill), 'height')).toBe(28);     // визуал пилюли
    expect(num(attr(pill), 'padding-top')).toBe(0); // высоту держит height, не паддинг
  });

  it('isMobile: toggle-чип — цель-кнопка ≥40×40', async () => {
    const host = await render(createElement(ui.Chip, {
      variant: 'toggle', isMobile: true, onClick: () => {}, children: 'Фильтр',
    }));
    expectTarget40(first(host), 'toggle-чип');
  });

  it('isMobile: крестик снимаемого чипа — цель 40×40', async () => {
    const host = await render(createElement(ui.Chip, {
      isMobile: true, onClick: () => {}, onRemove: () => {}, removeLabel: 'Убрать чип',
      children: 'Вложение',
    }));
    const x = Array.from(host.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === 'Убрать чип');
    expect(x, 'крестик внутри чипа').toBeTruthy();
    expectTarget40(x!, 'крестик чипа');
  });

  it('десктоп: soft-чип без обёртки-цели — прежний span', async () => {
    const host = await render(createElement(ui.Chip, { onClick: () => {}, children: 'Фильтр' }));
    const chip = first(host);
    expect(num(attr(chip), 'min-height')).toBe(0);  // нет minHeight — десктоп-высота от паддинга
  });
});

// — 2а. Chip: цвета выбранного на мобиле (ревью R-Ф1) —

// WCAG-контраст пары токенов: значения — из theme.css (источник правды), не из
// захардкоженных констант: правка темы обязана краснить этот тест. Парсим секции
// :root (светлая) и :root[data-theme="dark"] { (тёмная); « {» отсекает упоминание
// селектора в заголовочном комментарии файла
const css = readFileSync(new URL('../../../lib/theme.css', import.meta.url), 'utf8');
const darkIdx = css.indexOf(':root[data-theme="dark"] {');
const lightBlock = css.slice(css.indexOf(':root {'), darkIdx);
const darkBlock = css.slice(darkIdx);
const hexVar = (block: string, name: string): string =>
  block.match(new RegExp(`--c-${name}\\s*:\\s*(#[0-9a-fA-F]{6})`))?.[1] ?? '';
const lum = (hex: string): number => {
  const ch = (i: number) => {
    const v = parseInt(hex.slice(1 + i, 3 + i), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(0) + 0.7152 * ch(2) + 0.0722 * ch(4);
};
const wcag = (a: string, b: string): number => {
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

describe('Chip на мобиле: цвета выбранного (ревью R-Ф1)', () => {
  const NAV = 'nav-active', ON_NAV = 'on-nav-active', INSET = 'bg-inset';

  it('выбранный soft-чип: фон C.navActive, текст C.onNavActive', async () => {
    const host = await render(createElement(ui.Chip, { isMobile: true, selected: true, onClick: () => {}, children: 'Фильтр' }));
    const pill = (first(host) as HTMLElement).firstElementChild as HTMLElement;
    const s = attr(pill);
    expect(s, `фон пилюли; style="${s}"`).toContain('background:var(--c-nav-active)');
    expect(s, `цвет текста; style="${s}"`).toContain('color:var(--c-on-nav-active)');
  });

  it('выбранный toggle-чип: тот же navActive-фон, не bgInset', async () => {
    const host = await render(createElement(ui.Chip, {
      variant: 'toggle', isMobile: true, selected: true, onClick: () => {}, children: 'Фильтр',
    }));
    const pill = (first(host) as HTMLElement).firstElementChild as HTMLElement;
    const s = attr(pill);
    expect(s, `фон; style="${s}"`).toContain('background:var(--c-nav-active)');
    expect(s).not.toContain('background:var(--c-bg-inset)');
  });

  it('невыбранный: прежние C.bgInset / C.textSecondary', async () => {
    const host = await render(createElement(ui.Chip, { isMobile: true, onClick: () => {}, children: 'Фильтр' }));
    const pill = (first(host) as HTMLElement).firstElementChild as HTMLElement;
    const s = attr(pill);
    expect(s, `фон; style="${s}"`).toContain('background:var(--c-bg-inset)');
    expect(s, `цвет; style="${s}"`).toContain('color:var(--c-text-secondary)');
  });

  it('dashed на мобиле остаётся без заливки', async () => {
    const host = await render(createElement(ui.Chip, { isMobile: true, dashed: true, children: 'Сбросить' }));
    const pill = (first(host) as HTMLElement).firstElementChild as HTMLElement;
    expect(attr(pill)).toContain('background:transparent');
  });

  it('контраст navActive×onNavActive ≥ 4.5:1 в обеих темах (значения из theme.css)', () => {
    const lightBg = hexVar(lightBlock, NAV), lightFg = hexVar(lightBlock, ON_NAV);
    const darkBg = hexVar(darkBlock, NAV), darkFg = hexVar(darkBlock, ON_NAV);
    expect(lightBg, 'светлая --c-nav-active найдена').toBeTruthy();
    expect(darkBg, 'тёмная --c-nav-active найдена').toBeTruthy();
    const rLight = wcag(lightBg, lightFg);
    const rDark = wcag(darkBg, darkFg);
    expect(rLight, `светлая ${lightBg}×${lightFg}`).toBeGreaterThanOrEqual(4.5);
    expect(rDark, `тёмная ${darkBg}×${darkFg}`).toBeGreaterThanOrEqual(4.5);
  });
});

// — 3. SectionChip —

describe('Мобильные цели: SectionChip', () => {
  it('isMobile: высота 40 (цель ≥40×40)', async () => {
    const host = await render(createElement(SectionChip, {
      value: { mode: 'all' }, options: [{ key: 'a', label: 'А' }], label: 'Все разделы', isMobile: true,
    }));
    const btn = first(host);
    expect(num(attr(btn), 'height')).toBe(40);
    expect(num(attr(btn), 'min-width')).toBe(40);
  });
});

// — 4. Checkbox —

describe('Мобильные цели: Checkbox', () => {
  it('цель 40×40, визуальный квадрат 20 на мобиле', async () => {
    const host = await render(createElement(ui.Checkbox, { checked: false, onChange: () => {}, ariaLabel: 'Выбор', isMobile: true }));
    const btn = first(host);
    expect(num(attr(btn), 'width')).toBe(40);
    expect(num(attr(btn), 'height')).toBe(40);
    const vis = btn.firstElementChild as HTMLElement;
    expect(num(attr(vis), 'width')).toBe(20);
    expect(num(attr(vis), 'height')).toBe(20);
  });
});

// — 5. Toggle —

describe('Мобильные цели: Toggle', () => {
  it('isMobile: цель 56×40 (≥40), дорожка 40×24', async () => {
    const host = await render(createElement(ui.Toggle, { checked: false, onChange: () => {}, isMobile: true }));
    const root = first(host);
    expect(num(attr(root), 'width')).toBe(56);
    expect(num(attr(root), 'height')).toBe(40);
    const track = root.firstElementChild as HTMLElement;
    expect(num(attr(track), 'width')).toBe(40);
    expect(num(attr(track), 'height')).toBe(24);
  });

  it('десктоп: 42×25 — прежний вид', async () => {
    const host = await render(createElement(ui.Toggle, { checked: false, onChange: () => {} }));
    const root = first(host);
    expect(num(attr(root), 'width')).toBe(42);
    expect(num(attr(root), 'height')).toBe(25);
  });
});

// — 6. Поля —

describe('Мобильные цели: поля (TextField/TextArea/IconField/Select)', () => {
  it('TextField isMobile: minHeight 44, текст FS.lg (16)', async () => {
    const host = await render(createElement(ui.TextField, { value: '', onChange: () => {}, isMobile: true }));
    const input = host.querySelector('input')!;
    const s = attr(input);
    expect(num(s, 'min-height')).toBe(44);
    expect(num(s, 'font-size')).toBe(16);
  });

  // Ревью R-Ф1: MOBILE_FIELD с padding '0 13px' идёт после paddingRight и сбрасывает его —
  // текст уезжал под кнопку микрофона. paddingRight 36 обязан выживать и на мобиле;
  // меряем финальный паддинг с каскадом shorthand'а, не первое вхождение подстроки
  it('TextField isMobile voice: paddingRight 36 сохраняется (не сброшен MOBILE_FIELD)', async () => {
    const host = await render(createElement(ui.TextField, { value: '', onChange: () => {}, isMobile: true, voice: true }));
    const s = attr(host.querySelector('input')!);
    expect(finalPaddingRight(s), `voice-поле: style="${s}"`).toBe(36);
    expect(num(s, 'min-height'), 'мобильная высота жива').toBe(44);
  });

  it('TextField voice десктоп: paddingRight 36 — прежнее поведение', async () => {
    const host = await render(createElement(ui.TextField, { value: '', onChange: () => {}, voice: true }));
    expect(finalPaddingRight(attr(host.querySelector('input')!))).toBe(36);
  });

  it('TextArea isMobile: текст FS.lg', async () => {
    const host = await render(createElement(ui.TextArea, { value: '', onChange: () => {}, isMobile: true }));
    const area = host.querySelector('textarea')!;
    expect(num(attr(area), 'font-size')).toBe(16);
  });

  it('IconField isMobile: высота 44, текст FS.lg', async () => {
    const host = await render(createElement(ui.IconField, {
      icon: createElement(Search, { size: 16 }), value: '', onChange: () => {}, isMobile: true,
    }));
    const wrapper = first(host);
    expect(num(attr(wrapper), 'height')).toBe(44);
    const input = host.querySelector('input')!;
    expect(num(attr(input), 'font-size')).toBe(16);
  });

  it('Select isMobile: minHeight 44, текст FS.lg', async () => {
    const host = await render(createElement(ui.Select, {
      value: '', onChange: () => {}, options: [{ value: 'a', label: 'А' }], isMobile: true,
    }));
    const sel = host.querySelector('select')!;
    const s = attr(sel);
    expect(num(s, 'min-height')).toBe(44);
    expect(num(s, 'font-size')).toBe(16);
  });

  it('десктоп: TextField fontSize 14 — прежний', async () => {
    const host = await render(createElement(ui.TextField, { value: '', onChange: () => {} }));
    const input = host.querySelector('input')!;
    expect(num(attr(input), 'font-size')).toBe(14);
  });
});

// — 7. SegmentedControl —

describe('Мобильные цели: SegmentedControl', () => {
  it('isMobile: сегменты ≥40 на дорожке C.bgInset', async () => {
    const host = await render(createElement(ui.SegmentedControl, {
      value: 'a',
      options: [{ value: 'a', label: 'Один' }, { value: 'b', label: 'Два' }],
      onChange: () => {}, isMobile: true,
    }));
    const track = first(host);
    expect(attr(track)).toContain('background:var(--c-bg-inset)');
    for (const btn of buttons(host)) {
      expect(num(attr(btn), 'min-height')).toBe(40);
    }
  });
});

// — 8. Button —

describe('Мобильные цели: Button', () => {
  it('isMobile: xs/sm поднимаются до 40', async () => {
    for (const size of ['xs', 'sm'] as const) {
      const host = await render(createElement(ui.Button, { size, isMobile: true, children: 'Ок' }));
      const btn = first(host);
      expect(num(attr(btn), 'min-height')).toBe(40);
      expect(num(attr(btn), 'height')).toBe(40);
    }
  });

  it('isMobile: lg (главная) — 48', async () => {
    const host = await render(createElement(ui.Button, { size: 'lg', isMobile: true, children: 'Готово' }));
    expect(num(attr(first(host)), 'min-height')).toBe(48);
  });

  it('десктоп: xs остаётся 24', async () => {
    const host = await render(createElement(ui.Button, { size: 'xs', children: 'Ок' }));
    expect(num(attr(first(host)), 'min-height')).toBe(24);
  });
});

// — 9. BackButton —

describe('Мобильные цели: BackButton', () => {
  it('isMobile: цель 40×40', async () => {
    const host = await render(createElement(ui.BackButton, { onClick: () => {}, isMobile: true }));
    const area = first(host);
    expect(num(attr(area), 'min-width')).toBe(40);
    expect(num(attr(area), 'min-height')).toBe(40);
  });
});

// — 10. MobileToolbarHeader —

describe('Мобильные цели: MobileToolbarHeader (шапка 56)', () => {
  it('вложенный вид: высота 56, «назад» 40×40, data-mobile-toolbar на корне', async () => {
    const host = await render(createElement(MobileToolbarHeader, {
      title: 'Задачи', subtitle: 'Проект · ветка', onBack: () => {}, backLabel: 'К списку задач',
    }));
    const hdr = first(host);
    expect(num(attr(hdr), 'height')).toBe(56);
    expect(hdr.getAttribute('data-mobile-toolbar')).toBe('true');
    const back = host.querySelector('[role="button"]')!;
    expect(num(attr(back), 'min-width')).toBe(40);
    expect(num(attr(back), 'min-height')).toBe(40);
  });

  it('вид «раздел»: высота 56, PT Serif FS.h1, поле слева SP.lg', async () => {
    const host = await render(createElement(MobileToolbarHeader, { title: 'Задачи' }));
    const hdr = first(host);
    expect(num(attr(hdr), 'height')).toBe(56);
    expect(attr(hdr)).toContain('padding:0 4px 0 16px');   // SP.lg у раздела
  });
});

// — 11. EmptyState —

describe('Мобильные цели: EmptyState', () => {
  it('полный: плитка 56', async () => {
    const host = await render(createElement(ui.EmptyState, {
      icon: createElement(MessageSquare, { size: 22 }), title: 'Пусто', isMobile: true,
    }));
    const tile = first(host)!.firstElementChild as HTMLElement;
    expect(num(attr(tile), 'width')).toBe(56);
  });

  it('компактный: плитка 40 в строку', async () => {
    const host = await render(createElement(ui.EmptyState, {
      icon: createElement(MessageSquare, { size: 18 }), title: 'Пусто', compact: true, isMobile: true,
    }));
    const tile = first(host).firstElementChild as HTMLElement;
    expect(num(attr(tile), 'width')).toBe(40);
  });

  it('ошибка с onRetry: кнопка «Повторить» ≥40', async () => {
    const host = await render(createElement(ui.EmptyState, {
      icon: createElement(MessageSquare, { size: 22 }), title: 'Не вышло', error: true, onRetry: () => {}, isMobile: true,
    }));
    const retry = Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Повторить');
    expect(retry, 'кнопка Повторить').toBeTruthy();
    // Ширина кнопки — по контенту (текст + паддинг ≥40), меряем высоту цели
    expect(num(attr(retry!), 'min-height'), `Повторить: style="${attr(retry!)}"`).toBeGreaterThanOrEqual(40);
  });
});

