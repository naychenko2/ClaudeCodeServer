// Стабильная высота строки статуса старта хода при смене фаз (дефект b1b799f7, c1):
// все четыре подписи фаз стоят в одной ячейке grid, поэтому высота строки равна
// высоте САМОЙ высокой подписи и не меняется при переходе queued → context →
// launching → waiting — лента не дёргается. Длинная queued-подпись на узкой ширине
// переносится на две строки, остальные — на одну: без стека высота строки прыгала
// бы на каждый переход фазы.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TurnStartStatus, START_PHASE_LABEL } from '../TurnStartStatus';
import type { StartPhase } from '../../../features/chat/types';

const PHASES: StartPhase[] = ['queued', 'context', 'launching', 'waiting'];

function markup(phase: StartPhase, retired?: boolean): string {
  return renderToStaticMarkup(createElement(TurnStartStatus, { phase, retired }));
}

// Тег span'а конкретной подписи (по data-phase-label)
function labelSpan(html: string, phase: string): string {
  return html.match(new RegExp(`<span[^>]*data-phase-label="${phase}"[^>]*>`))?.[0] ?? '';
}

describe('TurnStartStatus: высота строки не меняется при смене фаз (b1b799f7)', () => {
  // Мутация задания: вернуть ОДНУ подпись текущей фазы (pre-fix разметка) — первый
  // кейс краснеет: в разметке нет остальных подписей, высота строки стала бы
  // зависеть от переносов текущей подписи.
  it('все 4 подписи фаз всегда в разметке — стек в одной ячейке', () => {
    for (const phase of PHASES) {
      const html = markup(phase);
      for (const p of PHASES) {
        expect(html, `фаза ${phase}: в стеке нет подписи ${p}`).toContain(`data-phase-label="${p}"`);
        expect(html).toContain(START_PHASE_LABEL[p]);
      }
    }
  });

  it('видима подпись текущей фазы, остальные спрятаны (visibility + aria-hidden)', () => {
    for (const phase of PHASES) {
      const html = markup(phase);
      for (const p of PHASES) {
        const tag = labelSpan(html, p);
        expect(tag, `нет span'а подписи ${p}`).toBeTruthy();
        if (p === phase) {
          expect(tag, `подпись ${p} должна быть видна в фазе ${phase}`).not.toContain('visibility:hidden');
          expect(tag).not.toContain('aria-hidden="true"');
        } else {
          expect(tag, `подпись ${p} видна во время фазы ${phase} — дублирует текст`).toContain('visibility:hidden');
          expect(tag, `скрытая подпись ${p} видна скринридеру`).toContain('aria-hidden="true"');
        }
      }
    }
  });

  // Мутация: зависящая от фазы типографика/размер шрифта строки — кейс краснеет.
  it('форма строки (типографика, стек, контейнер точки) одинакова у всех фаз', () => {
    const shape = (html: string) => {
      const outer = html.match(/<div[^>]*data-testid="turn-start-status"[^>]*>/)?.[0] ?? '';
      const outerStyle = outer.match(/style="([^"]*)"/)?.[1] ?? '';
      const labels = PHASES.map(p => {
        const tag = labelSpan(html, p);
        const style = (tag.match(/style="([^"]*)"/)?.[1] ?? '')
          // видимость подписи — единственное различие фаз, форма его не считает
          .replace(/visibility:(?:visible|hidden);?/, '');
        return { gridArea: tag.includes('grid-area:1/1'), style };
      });
      return JSON.stringify({ outerStyle, labels });
    };
    const base = shape(markup('queued'));
    for (const phase of PHASES) {
      expect(shape(markup(phase)), `фаза ${phase} меняет форму строки — лента дёрнется при переключении`).toBe(base);
    }
  });

  it('retired-заглушка сохраняет стек — высота резервируется и после done', () => {
    const html = markup('waiting', true);
    expect(html).toContain('data-testid="turn-start-status"');
    expect(html).toContain('visibility:hidden');
    for (const p of PHASES) {
      expect(html, `заглушка потеряла подпись ${p} — высота строки схлопнулась`).toContain(`data-phase-label="${p}"`);
    }
  });
});