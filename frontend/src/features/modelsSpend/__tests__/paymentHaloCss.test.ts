import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Сторож анимации ореола лампы (макет spend-payment-reminder.md §6): пульсация живёт в
// index.css (инлайн-стили анимацию не дают), поэтому контракт меряется по исходнику:
// keyframes 0.92→1.28, период 2.4 s как у cc-live-dot («дыхание», не мигание) и обязательная
// ветка prefers-reduced-motion — без неё статичный экран получает движение, которого
// просил пользователь. Плюс: полоса действительно вешает класс на элемент.

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, '../../../index.css'), 'utf-8');
const bar = readFileSync(resolve(here, '../PaymentReminderBar.tsx'), 'utf-8');

// Тело блока { … } с балансом скобок: внутри могут быть свои правила со скобками
function blockAfter(src: string, at: number): string | null {
  const open = src.indexOf('{', at);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
  }
  return null;
}

describe('ореол лампы: keyframes и класс в index.css (§6)', () => {
  it('keyframes cc-payment-halo: от 0.92 до 1.28, гаснет к концу цикла', () => {
    const at = css.indexOf('@keyframes cc-payment-halo');
    expect(at).toBeGreaterThanOrEqual(0);
    const body = blockAfter(css, at) ?? '';
    expect(body).toContain('scale(0.92)');
    expect(body).toContain('scale(1.28)');
    expect(body).toContain('opacity: .55');
    expect(body).toContain('opacity: 0');
  });

  it('класс анимирует этот keyframes с периодом 2.4 s ease-in-out infinite', () => {
    const at = css.indexOf('.cc-payment-halo {');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(blockAfter(css, at) ?? '').toContain('animation: cc-payment-halo 2.4s ease-in-out infinite');
  });

  it('в prefers-reduced-motion класс статичен, но остаётся видимым кольцом', () => {
    const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)/g)]
      .map(m => blockAfter(css, m.index) ?? '');
    const halo = blocks.find(b => b.includes('.cc-payment-halo'));
    expect(halo).toBeTruthy();
    expect(halo!).toContain('animation: none');
    expect(halo!).toContain('transform: none');
    expect(halo!).toContain('opacity: .5');
  });
});

describe('полоса вешает ореол, а не оставляет класс сиротой', () => {
  it('Lamp рендерит span.cc-payment-halo рядом с кругом лампы', () => {
    expect(bar).toContain('className="cc-payment-halo"');
  });

  it('анимация не трогает текст и полосу: класса нет на контейнере полосы', () => {
    const at = bar.indexOf('data-testid="payment-reminder"');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(bar.slice(at, bar.indexOf('>', at))).not.toContain('cc-payment-halo');
  });
});
