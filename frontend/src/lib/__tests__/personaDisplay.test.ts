import { describe, it, expect } from 'vitest';
import {
  buildPersonaNumbers,
  personaLabel,
  personaTitleLines,
  type PersonaNumberSource,
} from '../personaDisplay';

// Подпись и две строки: роль главная, имя в скобках/второй строкой,
// без имени — номер группы одинаковых ролей.

describe('personaLabel', () => {
  it('роль и имя — «Роль (Имя)»', () => {
    expect(personaLabel({ role: 'Дизайнер', name: 'Светлана' })).toBe('Дизайнер (Светлана)');
  });

  it('роль без имени — номер со второго, первый без номера', () => {
    expect(personaLabel({ role: 'Дизайнер', name: '' })).toBe('Дизайнер');
    expect(personaLabel({ role: 'Дизайнер', name: '' }, 1)).toBe('Дизайнер');
    expect(personaLabel({ role: 'Дизайнер', name: '' }, 2)).toBe('Дизайнер №2');
  });

  it('без роли — имя, номер не подставляется', () => {
    expect(personaLabel({ role: '', name: 'Светлана' })).toBe('Светлана');
    expect(personaLabel({ name: 'Светлана' }, 2)).toBe('Светлана');
  });

  it('пробелы в роли нормализуются', () => {
    expect(personaLabel({ role: '  Арт   директор ', name: '' })).toBe('Арт директор');
  });
});

describe('personaTitleLines', () => {
  it('роль сверху, имя снизу', () => {
    expect(personaTitleLines({ role: 'Дизайнер', name: 'Светлана' }))
      .toEqual({ primary: 'Дизайнер', secondary: 'Светлана' });
  });

  it('без имени номер остаётся в роли, второй строки нет', () => {
    expect(personaTitleLines({ role: 'Дизайнер', name: '' }, 3))
      .toEqual({ primary: 'Дизайнер №3' });
  });

  it('без роли — одна строка с именем', () => {
    expect(personaTitleLines({ role: null, name: 'Светлана' }))
      .toEqual({ primary: 'Светлана' });
  });
});

const people: PersonaNumberSource[] = [
  // Порядок в массиве намеренно не совпадает с порядком номеров
  { id: 'p-b', role: 'Дизайнер', name: '', handle: '@designer-b' },
  { id: 'p-a', role: 'Дизайнер', name: 'Светлана', handle: '@designer-a' },
  { id: 'p-c', role: '  дизайнер  ', name: '', handle: '@designer-c' },
  { id: 'p-d', role: 'Инженер', name: '', handle: '@eng' },
  { id: 'p-e', role: '', name: 'Оля', handle: '@olya' },
];

describe('buildPersonaNumbers', () => {
  it('номер не зависит от позиции в списке: порядок по handle', () => {
    const numbers = buildPersonaNumbers(people);
    expect(numbers.get('p-a')).toBe(1);
    expect(numbers.get('p-b')).toBe(2);
    expect(numbers.get('p-c')).toBe(3);
  });

  it('роль сравнивается без учёта регистра и лишних пробелов', () => {
    const numbers = buildPersonaNumbers([
      { id: 'x1', role: 'Дизайнер', name: '', handle: '@x1' },
      { id: 'x2', role: ' ДИЗАЙНЕР ', name: '', handle: '@x2' },
    ]);
    expect(numbers.get('x1')).toBe(1);
    expect(numbers.get('x2')).toBe(2);
  });

  it('разные роли нумеруются отдельно', () => {
    const numbers = buildPersonaNumbers(people);
    expect(numbers.get('p-d')).toBe(1);
  });

  it('без роли в карту не попадает', () => {
    const numbers = buildPersonaNumbers(people);
    expect(numbers.has('p-e')).toBe(false);
  });

  it('без handle порядок стабилен по id', () => {
    const numbers = buildPersonaNumbers([
      { id: 'zz', role: 'Повар', name: '' },
      { id: 'aa', role: 'Повар', name: '' },
    ]);
    expect(numbers.get('aa')).toBe(1);
    expect(numbers.get('zz')).toBe(2);
  });

  it('исходный массив не переупорядочивается', () => {
    const input: PersonaNumberSource[] = [
      { id: 'q2', role: 'Повар', name: '', handle: '@q2' },
      { id: 'q1', role: 'Повар', name: '', handle: '@q1' },
    ];
    buildPersonaNumbers(input);
    expect(input.map(p => p.id)).toEqual(['q2', 'q1']);
  });
});
