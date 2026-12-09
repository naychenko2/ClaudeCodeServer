import { describe, expect, it } from 'vitest';
import { stickAfterScroll } from './chatStick';

describe('прилипание ленты чата к низу', () => {
  it('программный сдвиг вверх (scrollIntoView карточки) отклеивает ленту — B1 «Звука»', () => {
    expect(stickAfterScroll(true, { atBottom: false, gesture: false, movedUp: true })).toBe(false);
  });

  it('рост контента и домер композера без жеста прилипание не снимают', () => {
    expect(stickAfterScroll(true, { atBottom: false, gesture: false, movedUp: false })).toBe(true);
  });

  it('жест отклеивает, доведённая до конца лента приклеивается снова', () => {
    expect(stickAfterScroll(true, { atBottom: false, gesture: true, movedUp: false })).toBe(false);
    expect(stickAfterScroll(false, { atBottom: true, gesture: false, movedUp: false })).toBe(true);
    expect(stickAfterScroll(false, { atBottom: false, gesture: false, movedUp: false })).toBe(false);
  });

  // Дефект 4bd3ba4c: жест вверх «чуть выше конца» (внутри BOTTOM_EPS=80) раньше
  // отклеивался только при atBottom=false: atBottom бил movedUp, и прокрутка вверх
  // на 30–80px считалась «у низа». Любое обновление ленты утягивало читателя в конец.
  it('сдвиг вверх внутри EPS-зоны отклеивает ленту — регресс 08.12 «чуть выше конца»', () => {
    // жест вверх на 30–80px: atBottom=true (внутри EPS), но сдвиг вверх бьёт
    expect(stickAfterScroll(true, { atBottom: true, gesture: true, movedUp: true })).toBe(false);
    // программный scrollIntoView в EPS-зоне — тоже отклеивает (та же воля, что и жест)
    expect(stickAfterScroll(true, { atBottom: true, gesture: false, movedUp: true })).toBe(false);
    // дельта стрима у конца: top РАСТЁТ (movedUp=false) — прилипание держится
    expect(stickAfterScroll(true, { atBottom: true, gesture: false, movedUp: false })).toBe(true);
  });
});
