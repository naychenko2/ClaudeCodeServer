// Тесты карточки «Объём» (FS-FV + Ш4а): крупное число «N из M» и полоса по корзинам — в
// первом экране; служебные пояснения («план расширен…», «ещё N в работе…», «план разрезан
// не весь») — под раскрытием «подробнее» (аудит 2.3 п.6). Переход в список шагов назван
// целью («Все N шагов ›», аудит 2.6 п.2) со склонением знаменателя. Пустой знаменатель,
// «Доработки: N из M» и отсутствие процентов — как были.
// Окружение node: разметка свёрнутой карточки — renderToStaticMarkup; раскрытие и клики —
// fakeDom.

import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeatureVolumeCard } from './FeatureVolumeCard';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../chat/__tests__/fakeDom';
import type { StepProgress } from '../../lib/featureProgress';

const HERE = dirname(fileURLToPath(import.meta.url));

function progress(over: Partial<StepProgress> = {}): StepProgress {
  return {
    planState: 'cut', total: 12, accepted: 7, review: 1, work: 3, notCreated: 1,
    withdrawn: 0, unlinkedReworks: 0, ...over,
  };
}

const html = (p: StepProgress, isMobile = false, onOpenSteps?: () => void): string =>
  renderToStaticMarkup(createElement(FeatureVolumeCard, { progress: p, isMobile, onOpenSteps }));

const segCount = (h: string): number => (h.match(/data-testid="volume-seg"/g) ?? []).length;

// Карточка в живом mount с раскрытым «подробнее»: текст всего узла (порядок строк — по нему).
function openText(p: StepProgress): string {
  const { container } = mount(createElement(FeatureVolumeCard, { progress: p, isMobile: false }));
  const btn = findNodeByAttr(container, 'data-testid', 'volume-more');
  expect(btn, 'контрол «подробнее»').not.toBeNull();
  act(() => { (reactProps(btn!)!.onClick as (e: unknown) => void)({}); });
  return textNodes(findNodeByAttr(container, 'data-testid', 'volume-card')!).join('');
}

describe('FeatureVolumeCard: первый экран', () => {
  it('7 из 12: крупное число и четыре сегмента полосы', () => {
    const h = html(progress());
    expect(h).toContain('7 из 12');
    expect(h).toContain('шагов приняты');
    expect(segCount(h)).toBe(4);
  });

  it('нулевой сегмент не рисуется; раскрывать нечего — контрола «подробнее» нет', () => {
    const h = html(progress({ accepted: 5, review: 0, work: 0, notCreated: 0, total: 5 }));
    expect(segCount(h)).toBe(1);
    expect(h).not.toContain('volume-caption');
    expect(h).not.toContain('volume-more');
  });

  it('total = 0: «шагов пока нет», полосы и ссылки нет', () => {
    const h = html(progress({ total: 0, accepted: 0, review: 0, work: 0, notCreated: 0 }), false, () => {});
    expect(h).toContain('шагов пока нет');
    expect(segCount(h)).toBe(0);
    expect(h).not.toContain('volume-bar');
    expect(h).not.toContain('volume-open-steps');
  });


  it('мобила: число крупностью FS.xl (18), десктоп — FS.h2 (22)', () => {
    expect(html(progress(), true)).toContain('font-size:18px');
    expect(html(progress(), false)).toContain('font-size:22px');
  });

  it('исходник: нет процентов и вычислений доли', () => {
    const src = readFileSync(join(HERE, 'FeatureVolumeCard.tsx'), 'utf8')
      .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    expect(src).not.toContain('%');
    expect(src).not.toMatch(/Math\.round/);
  });
});

describe('FeatureVolumeCard: «подробнее» (Ш4а, аудит 2.3 п.6)', () => {
  beforeEach(() => { installFakeDom(); });
  afterEach(() => { uninstallFakeDom(); });

  it('до раскрытия пояснений в DOM нет, после клика — все три', () => {
    const p = progress({ total: 32, accepted: 22, review: 3, work: 6, notCreated: 1, baselineTotal: 6, planState: 'partial' });
    const closed = html(p);
    expect(closed).not.toContain('план расширен: было 6, стало 32');
    expect(closed).not.toContain('план разрезан не весь');
    expect(closed).not.toContain('ещё 9 в работе');
    expect(closed).toContain('подробнее');
    const open = openText(p);
    expect(open).toContain('план расширен: было 6, стало 32');
    expect(open).toContain('план разрезан не весь');
    expect(open).toContain('ещё 9 в работе, 1 не заведён');
  });

  it('доработки после мержа: «Доработки: N из M» — только по факту, порядок после «план расширен» (FS-FVp)', () => {
    const t = openText(progress({ followUpTotal: 3, followUpAccepted: 1 }));
    expect(t).toContain('Доработки: 1 из 3');
    // нет доработок (0) или поля нет (старый ответ) — строки нет
    expect(openText(progress({ followUpTotal: 0, followUpAccepted: 0 }))).not.toContain('Доработки');
    expect(openText(progress())).not.toContain('Доработки');
    // числа без склонений
    expect(openText(progress({ followUpTotal: 1, followUpAccepted: 1 }))).toContain('Доработки: 1 из 1');
    // в свёрнутой карточке их нет
    expect(html(progress({ followUpTotal: 3, followUpAccepted: 1 }))).not.toContain('Доработки');
  });

  it('склонение: несколько не заведено', () => {
    expect(openText(progress({ notCreated: 2, total: 13 }))).toContain('2 не заведено');
  });

  it('план расширен: «было N, стало M» — только когда знаменатель вырос (FS-FVp)', () => {
    const grew = openText(progress({ total: 15, baselineTotal: 12 }));
    expect(grew).toContain('план расширен: было 12, стало 15');
    // знаменатель не пересчитан: число осталось по total бэка
    expect(grew).toContain('7 из 15');
    // план не рос (total == baseline), базовая не зафиксирована (null) или поля нет (старый
    // ответ) — строки нет вовсе, ни в свёрнутой карточке, ни в раскрытой
    for (const p of [progress({ total: 12, baselineTotal: 12 }), progress({ total: 15, baselineTotal: null }), progress()]) {
      expect(html(p)).not.toContain('план расширен');
      expect(openText(p)).not.toContain('план расширен');
    }
  });

  it('planState не разрезан: предупреждение — под раскрытием', () => {
    for (const planState of ['partial', 'pending'] as const) {
      const p = progress({ planState, work: 0, review: 0, notCreated: 0 });
      expect(html(p)).not.toContain('план разрезан не весь');
      expect(openText(p)).toContain('план разрезан не весь');
    }
    for (const planState of ['cut', 'done'] as const) {
      const p = progress({ planState, work: 0, review: 0, notCreated: 0 });
      expect(html(p)).not.toContain('план разрезан не весь');
      expect(html(p)).not.toContain('volume-more');
    }
  });

  it('порядок строк после раскрытия: «N из M» → «план расширен» → «Доработки» → хвост (FS-FVp)', () => {
    const t = openText(progress({ total: 15, accepted: 7, baselineTotal: 12, followUpTotal: 3, followUpAccepted: 1 }));
    const at = (s: string) => t.indexOf(s);
    expect(at('7 из 15')).toBeGreaterThanOrEqual(0);
    expect(at('план расширен: было 12, стало 15')).toBeGreaterThan(at('7 из 15'));
    expect(at('Доработки: 1 из 3')).toBeGreaterThan(at('план расширен: было 12, стало 15'));
    expect(at('ещё 4 в работе, 1 не заведён')).toBeGreaterThan(at('Доработки: 1 из 3'));
  });

  it('мутация «пояснения наверху» — краснеет здесь: в свёрнутой карточке их нет', () => {
    const h = html(progress({ total: 15, baselineTotal: 12 }));
    expect(h).not.toContain('план расширен');
    expect(h).not.toContain('ещё 4 в работе');
  });
});

describe('FeatureVolumeCard: переход в шаги', () => {
  it('подпись — цель перехода со склонением знаменателя: «Все N шагов ›», «из чего» нет', () => {
    const cases: [number, string][] = [
      [1, 'Все 1 шаг ›'], [2, 'Все 2 шага ›'], [5, 'Все 5 шагов ›'],
      [21, 'Все 21 шаг ›'], [22, 'Все 22 шага ›'], [32, 'Все 32 шага ›'],
    ];
    for (const [total, label] of cases) {
      const h = html(progress({ total, accepted: 0 }), true, () => {});
      expect(h, `total=${total}`).toContain(label);
      expect(h).not.toContain('из чего');
    }
  });

  it('ссылки нет без onOpenSteps; мобила — тач-цель ≥40', () => {
    expect(html(progress())).not.toContain('volume-open-steps');
    expect(html(progress(), true, () => {})).toContain('min-height:40px');
  });

  it('«Все N шагов ›» вызывает onOpenSteps', () => {
    installFakeDom();
    try {
      const onOpenSteps = vi.fn();
      const { container } = mount(createElement(FeatureVolumeCard, { progress: progress(), isMobile: false, onOpenSteps }));
      const btn = findNodeByAttr(container, 'data-testid', 'volume-open-steps');
      expect(btn).not.toBeNull();
      (reactProps(btn!)!.onClick as (e: unknown) => void)({});
      expect(onOpenSteps).toHaveBeenCalledTimes(1);
    } finally {
      uninstallFakeDom();
    }
  });
});
