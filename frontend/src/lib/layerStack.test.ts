// Стек слоёв Esc (каркас Г): Esc снимает слои по одному сверху вниз (LIFO).
// Окружение node — чистый модуль без DOM, как menuEscape.test.ts.
// Несущий кейс — «два слоя: Esc снимает верхний»: мутация «снимать первый»
// (stack[0] вместо вершины) обязана дать красный прогон.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLayerDepth, handleEscapeTop, pushLayer, releaseLayer } from './layerStack';

const esc = (defaultPrevented = false) => ({
  key: 'Escape',
  defaultPrevented,
  preventDefault: vi.fn(),
});

// Стек живёт в scope модуля, а vitest изолирует модули по файлу теста, не по кейсу:
// afterEach гасит все id, которые кейсы могут оставить в стеке (без цикла — снятие
// отсутствующего id ничего не делает, зацикливаться не на чем).
afterEach(() => {
  releaseLayer('a');
  releaseLayer('b');
  releaseLayer('x');
});

describe('layerStack: стек слоёв Esc', () => {
  it('два слоя: Esc снимает верхний, нижний остаётся', () => {
    const closeA = vi.fn();
    pushLayer('a', closeA);
    pushLayer('b', vi.fn());
    expect(handleEscapeTop(esc(), 'b')).toBe(true);
    expect(closeA).not.toHaveBeenCalled();
    expect(getLayerDepth()).toBe(1);
    // Следующее нажатие снимает прежний нижний слой
    expect(handleEscapeTop(esc(), 'a')).toBe(true);
    expect(closeA).toHaveBeenCalledTimes(1);
    expect(getLayerDepth()).toBe(0);
  });

  it('Esc у слоя не с вершины: событие не гасится, стек не меняется', () => {
    const closeA = vi.fn();
    pushLayer('a', closeA);
    pushLayer('b', vi.fn());
    expect(handleEscapeTop(esc(), 'a')).toBe(false);
    expect(closeA).not.toHaveBeenCalled();
    expect(getLayerDepth()).toBe(2);
  });

  it('повторное открытие той же не дублирует слой', () => {
    pushLayer('x', vi.fn());
    pushLayer('x', vi.fn());
    expect(getLayerDepth()).toBe(1);
  });

  it('releaseLayer по id: закрытый слой не снимает соседний, отсутствие записи — без исключений', () => {
    const closeA = vi.fn();
    pushLayer('a', closeA);
    pushLayer('b', vi.fn());
    releaseLayer('a');
    expect(getLayerDepth()).toBe(1);
    releaseLayer('нет-такого');
    expect(getLayerDepth()).toBe(1);
    // Верхний слой 'b' закрывается своим Esc
    expect(handleEscapeTop(esc(), 'b')).toBe(true);
    expect(closeA).not.toHaveBeenCalled();
  });

  it('размонтирование без закрытия чистит стек без исключений', () => {
    pushLayer('a', vi.fn());
    pushLayer('b', vi.fn());
    // unmount-очистка слоя снимает только свою запись
    releaseLayer('b');
    expect(getLayerDepth()).toBe(1);
    releaseLayer('нет-такого');
    expect(getLayerDepth()).toBe(1);
    expect(handleEscapeTop(esc(), 'a')).toBe(true);
    expect(getLayerDepth()).toBe(0);
  });

  it('не-Escape и уже обработанное событие не снимают слои', () => {
    const closeA = vi.fn();
    pushLayer('a', closeA);
    expect(handleEscapeTop({ key: 'Enter', defaultPrevented: false, preventDefault: vi.fn() }, 'a')).toBe(false);
    expect(handleEscapeTop(esc(true), 'a')).toBe(false);
    expect(closeA).not.toHaveBeenCalled();
    expect(getLayerDepth()).toBe(1);
  });
});


