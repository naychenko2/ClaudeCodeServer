// M2-B3д-3 · блокер К4: соответствие созданной темы в результате replace — по id,
// а не по дословному имени. Серверный санитайзер перерисовывает имя («Работа!» →
// «Работа»), и прежний find по имени давал undefined: чат не переносился, а промис
// резолвился — выбор закрывался «успехом». Модуль стора импортируем с моками api
// и toast (тот же приём, что у chatSubjectsRun.test.ts): Pure-функция createdSubjectOrThrow
// сети не зовёт, но импорт lib/chatSubjects тянет lib/api
import { describe, it, expect, vi } from 'vitest';
import type { ProjectSubject } from '../../types';

vi.mock('../api', () => ({ api: {} }));
vi.mock('../toast', () => ({ showToast: () => {} }));

const { createdSubjectOrThrow, SUBJECT_UNMATCHED_ERROR } = await import('../chatSubjects');

const subj = (id: string, name: string, order: number): ProjectSubject =>
  ({ id, name, order, createdBy: 'human', createdAt: '2026-12-01T00:00:00Z' });

// Реестр до PUT: addEdits шлёт ровно его + одну запись без id
const before = [subj('s1', 'Первая', 0), subj('s2', 'Вторая', 1)];

describe('createdSubjectOrThrow (M2-B3д-3, блокер К4)', () => {
  it('сервер вернул очищенное имя и новый id — тема найдена, а не undefined', () => {
    // ввод был «Работа!» — SanitizeName сервера переписал его в «Работа».
    // Дословный find по введённому имени здесь дал бы undefined (прежний дефект)
    const fresh = [...before, subj('s3', 'Работа', 2)];
    expect(createdSubjectOrThrow(fresh, before).id).toBe('s3');
  });

  it('соответствие не зависит от имени: даже при другом регистре тема та же', () => {
    // тот же сценарий, но очищенное имя отличается от ввода регистром («работа »)
    const fresh = [...before, subj('s3', 'работа', 2)];
    expect(createdSubjectOrThrow(fresh, before).id).toBe('s3');
  });

  it('новая запись находится при любой позиции в ответе', () => {
    const fresh = [subj('s3', 'Работа', 2), ...before];
    expect(createdSubjectOrThrow(fresh, before).id).toBe('s3');
  });

  it('нет записи с новым id (fresh равен before) — бросок: выбор не закроется «успехом»', () => {
    expect(() => createdSubjectOrThrow([...before], before)).toThrow(SUBJECT_UNMATCHED_ERROR);
  });

  it('пустой реестр до и после (тема одна — новая): найдена', () => {
    const fresh = [subj('s9', 'Работа', 0)];
    expect(createdSubjectOrThrow(fresh, []).id).toBe('s9');
  });
});

// M2-B3д-4 · блокер К1: unknown-запись в ответе может быть НЕСКОЛЬКО — часть id
// переданного реестра серверу уже не известна (пустые темы снёс уборка), и такая
// запись «возраждается» с новым Guid на своём старом (малом) месте; созданная тема
// получает order = max+1 и оказывается ПОСЛЕДНЕЙ в ответе, отсортированном по Order.
// Взятие ПЕРВОЙ unknown-записи уводило чат в возрождённую старую тему
describe('createdSubjectOrThrow (M2-B3д-4, блокер К1)', () => {
  it('два новых id — созданной считается добавленная в конец ответа, не первая по порядку', () => {
    // 's1' мёртв на сервере: в ответе возрождён новым id на старом порядке 0,
    // плюс созданная тема (порядок 2 = max+1) — последняя в ответе
    const fresh = [
      subj('revived', 'Первая', 0),
      subj('s2', 'Вторая', 1),
      subj('created', 'Новая', 2),
    ];
    expect(createdSubjectOrThrow(fresh, before).id, 'чат ушёл в возрождённую тему, а не в созданную').toBe('created');
  });
});