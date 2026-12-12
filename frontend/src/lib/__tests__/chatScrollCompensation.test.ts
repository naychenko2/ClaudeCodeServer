// Чистый помощник компенсации прокрутки при уходе строки из ленты (задача 6bf8053c,
// дефект «лента дёргается при исчезновении строки статуса хода»). Без DOM: четыре
// состояния из постановки — прижата, не прижата, высота 0, высота больше scrollTop.

import { describe, it, expect } from 'vitest';
import { scrollCompensation } from '../chatScrollCompensation';

describe('scrollCompensation', () => {
  it('лента прижата: scrollTop уменьшается на высоту ушедшей строки', () => {
    expect(scrollCompensation({ pinned: true, removedHeight: 24, scrollTop: 1000 }))
      .toBe(976);
  });

  it('лента не прижата: позиция читающего не трогается, какой бы ни была высота', () => {
    expect(scrollCompensation({ pinned: false, removedHeight: 24, scrollTop: 300 }))
      .toBe(300);
    expect(scrollCompensation({ pinned: false, removedHeight: 5000, scrollTop: 300 }))
      .toBe(300);
  });

  it('высота 0 (и мусорная): сдвиг не нужен, scrollTop прежний', () => {
    expect(scrollCompensation({ pinned: true, removedHeight: 0, scrollTop: 500 }))
      .toBe(500);
    expect(scrollCompensation({ pinned: true, removedHeight: -10, scrollTop: 500 }))
      .toBe(500);
    expect(scrollCompensation({ pinned: true, removedHeight: NaN, scrollTop: 500 }))
      .toBe(500);
  });

  it('высота больше scrollTop: упираемся в начало ленты (0), а не в минус', () => {
    expect(scrollCompensation({ pinned: true, removedHeight: 800, scrollTop: 300 }))
      .toBe(0);
  });
});