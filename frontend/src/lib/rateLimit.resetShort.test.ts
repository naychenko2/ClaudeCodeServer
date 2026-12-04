import { describe, expect, it } from 'vitest';
import { fmtResetShort } from './rateLimit';

// Остаток до сброса окна в строке квоты «Расхода»
describe('fmtResetShort', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const at = (min: number) => new Date(now + min * 60_000).toISOString();

  it('минуты, часы с минутами, дни с часами', () => {
    expect(fmtResetShort(at(45), now)).toBe('45м');
    expect(fmtResetShort(at(3 * 60 + 20), now)).toBe('3ч 20м');
    expect(fmtResetShort(at(5 * 60), now)).toBe('5ч');
    expect(fmtResetShort(at(2 * 1440 + 11 * 60 + 5), now)).toBe('2д 11ч');
    expect(fmtResetShort(at(3 * 1440), now)).toBe('3д');
  });

  it('прошедший срок — «скоро», нет срока или мусор — пусто', () => {
    expect(fmtResetShort(at(-1), now)).toBe('скоро');
    expect(fmtResetShort(null, now)).toBe('');
    expect(fmtResetShort('не дата', now)).toBe('');
  });
});
