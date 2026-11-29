// Дни ленты (находка 1.6 п.1): разделитель ставится на календарный день, а не на каждое
// сообщение; подпись — «Вчера» / «25 ноября»; время подписи автора — строго HH:MM.
// Мутации (задание Ш2): «сравнивать timestamp, а не день» → кейс «два сообщения одного
// дня» красный; «не рисовать время» → кейс authorTimeLabel красный.
//
// Дни строим setDate/setHours — локальной арифметикой календаря, а не сдвигом на 24 ч:
// в TZ с переходом на летнее время сутки длятся 23 или 25 часов, и сдвиг на DAY_MS
// попал бы не в тот день (тест обязан быть платформонезависимым).
import { describe, expect, it } from 'vitest';
import { authorTimeLabel, dayKeyOf, feedDayDividers, feedDayLabel } from './feedDays';

// Момент h:00 дня offsetDays дней назад (0 — сегодня), локальное время теста
function atDay(offsetDays: number, h: number): number {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  d.setHours(h, 0, 0, 0);
  return d.getTime();
}

describe('feedDayDividers: один разделитель на календарный день', () => {
  it('сообщения двух календарных дней дают ровно один разделитель', () => {
    const items = [
      { ts: atDay(0, 9) },
      { ts: atDay(1, 14) },
      { ts: atDay(0, 10) },
    ];
    const dividers = feedDayDividers(items);
    // Один — на первом элементе вчерашнего дня (индекс 1). Сегодняшний день — без разделителя
    expect(dividers.size, 'разделителей не ровно один').toBe(1);
    expect([...dividers.keys()], 'разделитель не на первом элементе прошлого дня').toEqual([1]);
    expect([...dividers.values()], 'подпись не «Вчера»').toEqual(['Вчера']);
  });

  // Мутация «сравнивать timestamp, а не день»: два сообщения одного дня дали бы два
  // разделителя — этот кейс красный
  it('два сообщения одного прошлого дня — один разделитель, не два', () => {
    const items = [
      { ts: atDay(1, 9) },
      { ts: atDay(1, 23) },
      { ts: atDay(0, 10) },
    ];
    const dividers = feedDayDividers(items);
    expect(dividers.size, 'день разбился на несколько разделителей').toBe(1);
    expect([...dividers.keys()], 'разделитель не на первом элементе дня').toEqual([0]);
  });

  it('сегодня — без разделителя; элемент без ts (старая история) разделителя не даёт', () => {
    expect(feedDayDividers([{ ts: atDay(0, 8) }, { ts: atDay(0, 20) }]).size, 'сегодняшнему дню поставлен разделитель').toBe(0);
    const withVoid = feedDayDividers([{}, { ts: atDay(1, 12) }]);
    expect(withVoid.size, 'разделителей не ровно один').toBe(1);
    expect([...withVoid.keys()], 'разделитель встал на элемент без ts, а не на вчерашний').toEqual([1]);
  });

  it('несколько прошлых дней — по разделителю на первый элемент каждого дня', () => {
    const items = [
      { ts: atDay(1, 23) },
      { ts: atDay(2, 1) },
      { ts: atDay(1, 10) },
    ];
    const dividers = feedDayDividers(items);
    expect(dividers.size, 'разделителей не по числу прошлых дней').toBe(2);
    // Первый элемент вчерашнего дня — индекс 0; первого двухдневной давности — индекс 1
    expect([...dividers.keys()], 'разделители не на первых элементах своих дней').toEqual([0, 1]);
  });
});

describe('feedDayLabel: человеческая подпись дня', () => {
  it('вчера — «Вчера», другой день этого года — «25 ноября»', () => {
    expect(feedDayLabel(atDay(1, 0))).toBe('Вчера');
    const y = new Date().getFullYear();
    expect(feedDayLabel(new Date(y, 10, 25, 0, 0, 0).getTime())).toBe('25 ноября');
  });

  it('день другого года — с годом', () => {
    const y = new Date().getFullYear();
    expect(feedDayLabel(new Date(y - 1, 11, 3, 0, 0, 0).getTime())).toBe(`3 декабря ${y - 1}`);
  });
});

describe('dayKeyOf: ключ — полночь календарного дня', () => {
  it('любое время дня даёт одну и ту же полночь этого дня', () => {
    const midnight = dayKeyOf(atDay(1, 1));
    expect(dayKeyOf(atDay(1, 13))).toBe(midnight);
    expect(dayKeyOf(atDay(1, 23))).toBe(midnight);
    expect(midnight).toBe(atDay(1, 0));
  });
});

describe('authorTimeLabel: время подписи автора — строго HH:MM', () => {
  // Мутация «не рисовать время» (return null): этот кейс красный
  it('метка есть и она ровно HH:MM', () => {
    const ts = atDay(0, 14);
    const label = authorTimeLabel(ts);
    expect(label, 'времени нет').not.toBeNull();
    expect(label!, 'формат не HH:MM').toMatch(/^\d{2}:\d{2}$/);
    // Это тот же момент, что видит человек: ru-RU, 24-часовой
    expect(label).toBe(new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }));
  });

  it('нет ts / битый ts — нет метки (подпись просто без времени)', () => {
    expect(authorTimeLabel(undefined)).toBeNull();
    expect(authorTimeLabel(null)).toBeNull();
    expect(authorTimeLabel(Number.NaN)).toBeNull();
  });
});
