import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Button, type ButtonVariant, type ButtonSize } from '../Button';

// Ряд шапки страницы фичи обязан читаться одной линией: все варианты size="sm"
// одной высоты независимо от рамки варианта (box-sizing border-box, index.css).

const ALL_VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'ghostAccent', 'ghostFilled', 'danger', 'dashed'];

const styleOf = (size: ButtonSize, variant: ButtonVariant): string => {
  const html = renderToStaticMarkup(createElement(Button, { size, variant, 'data-testid': 'b' }, 'Текст'));
  const m = html.match(/style="([^"]*)"/);
  return m ? m[1] : '';
};

// Фиксированная высота из стиля (не min-height): «;height:32px», а не «;min-height:32px».
const fixedHeightOf = (style: string): number | null => {
  const m = style.match(/(?:^|;)height:(\d+(?:\.\d+)?)px/);
  return m ? Number(m[1]) : null;
};

describe('Button — высота sm не зависит от рамки варианта', () => {
  it('каждый вариант sm имеет фиксированную height 32 из стиля', () => {
    for (const variant of ALL_VARIANTS) {
      const style = styleOf('sm', variant);
      expect(fixedHeightOf(style), `variant=${variant}`).toBe(32);
    }
  });

  it('рамка варианта не меняет высоту: ghost/dashed с рамкой равны primary без рамки', () => {
    const heights = new Map<number, ButtonVariant[]>();
    for (const variant of ALL_VARIANTS) {
      const style = styleOf('sm', variant);
      const h = fixedHeightOf(style);
      heights.set(h as number, [...(heights.get(h as number) ?? []), variant]);
      // рамка на месте там, где она есть по варианту (доказательство независимости)
      if (variant === 'ghost' || variant === 'ghostFilled') expect(style).toContain('border:1px solid');
      if (variant === 'ghostAccent') expect(style).toContain('border:1.5px solid');
      if (variant === 'dashed') expect(style).toContain('border:1.5px dashed');
    }
    expect([...heights.keys()]).toEqual([32]);
  });

  it('padding и размер текста sm не изменены (текст одной строки не обрезается)', () => {
    const style = styleOf('sm', 'ghost');
    expect(style).toContain('padding:7px 13px');
    expect(style).toContain('font-size:13px');
  });

  it('md/lg не затронуты: только minHeight, без фиксированной height', () => {
    for (const size of ['md', 'lg'] as ButtonSize[]) {
      const style = styleOf(size, 'primary');
      expect(fixedHeightOf(style), `size=${size}`).toBeNull();
    }
    expect(styleOf('md', 'primary')).toContain('min-height:40px');
    expect(styleOf('lg', 'primary')).toContain('min-height:52px');
  });
});
