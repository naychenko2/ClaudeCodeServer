// M2-B3д-7 · неудачная запись не отбрасывает валидное чтение (блокер К2).
//
// Трасса: слот с подтверждённой базой R0 (успешная запись) → фоновое изменение B
// на сервере (другой вход, очереди неведомо) → перечитывание GET в полёте со
// снимком R0+B (штамп sentGen снимается при отправке — SessionList.tsx:362) → PUT
// из другого входа падает по сети/400 (сервер без изменений, inflight=0 после
// finally) → GET, пришедший после отказа. Поколение, растущее при ОТПРАВКЕ
// (a168e633f), отвергает этот GET (putGen > sentGen, chatSubjects.ts:168):
// slot.fresh остаётся R0, повторная запись (ввод сохраняется — SessionList.tsx:511-514)
// уходит до catch-перечитывания: base = slot.fresh (chatSubjects.ts:137), сервер
// перестраивает реестр ИЗ ЗАПРОСА (контракт — chatSubjects.ts:89-95) — B стёрта.
// Поколение должно отражать РЕАЛЬНО применённые записи: фиксируется только по успеху.
//
// Вторая проба — прежний класс (M2-B3д-6): GET, ушедший до успешной записи и
// пришедший после её ответа, базу не затирает.
//
// Окружение — node, без рендера: контракт очереди проверяется напрямую функциями
// модуля. Мок api и toast — тем же приёмом, что у chatSubjectsCreated.test.ts;
// replace несёт серверную семантику перестройки из запроса (как serverSemantics
// в SubjectsCrossEntry.test.tsx) и управляемый отказ.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ProjectSubject, ProjectSubjectEdit } from '../../types';

// Реализация replace, управляемая тестом: фабрика vi.mock поднимается наверх,
// указатель берётся через vi.hoisted (паттерн chatSubjectsRun.test.ts)
const impl = vi.hoisted(() => ({
  replace: null as null | ((pid: string, edits: ProjectSubjectEdit[]) => Promise<ProjectSubject[]>),
}));
vi.mock('../api', () => ({
  api: { projects: { subjects: { replace: (pid: string, edits: ProjectSubjectEdit[]) => impl.replace!(pid, edits) } } },
}));
vi.mock('../toast', () => ({ showToast: () => {} }));

const { replaceSubjectsSerial, subjectRegistryWriteGen, rememberSubjectRegistry, addEdits, __test } =
  await import('../chatSubjects');

const subj = (id: string, name: string, order: number): ProjectSubject =>
  ({ id, name, order, createdBy: 'human', createdAt: '2026-12-01T00:00:00Z' });

// Семантика сервера ReplaceSubjects: реестр перестраивается из запроса; запись с
// неизвестным id получает новый Guid; ответ — по возрастанию Order. failNext —
// следующая запись падает (сеть/400): сервер не меняется.
function makeServer(start: ProjectSubject[] = []) {
  const server = {
    serverReg: [...start] as ProjectSubject[],
    guid: 0,
    failNext: false,
    sentEdits: [] as ProjectSubjectEdit[][],
    replace: (_pid: string, edits: ProjectSubjectEdit[]): Promise<ProjectSubject[]> => {
      server.sentEdits.push(edits);
      if (server.failNext) {
        server.failNext = false;
        return Promise.reject(new Error('сеть упала'));
      }
      server.serverReg = edits.map(e => {
        const old = e.id ? server.serverReg.find(s => s.id === e.id) : undefined;
        return old
          ? { ...old, name: e.name ?? old.name, order: e.order ?? old.order }
          : { id: `srv-${++server.guid}`, name: e.name ?? '', order: e.order ?? 0,
              createdBy: 'human', createdAt: '2026-12-13T00:00:00Z' };
      });
      return Promise.resolve([...server.serverReg].sort((a, b) => a.order - b.order));
    },
  };
  return server;
}

beforeEach(() => {
  __test.resetSubjectQueue();
  impl.replace = null;
});

describe('M2-B3д-7 · неудачная запись не отбрасывает валидное чтение (блокер К2)', () => {
  it('PUT упал по сети — GET, ушедший до него и несущий чужое изменение B, обновляет базу; следующая запись несёт B', async () => {
    const pid = 'p-gen-fail';
    const server = makeServer();
    impl.replace = server.replace;
    // Подтверждённая база R0: успешная запись из локального входа
    await replaceSubjectsSerial(pid, base => addEdits(base, 'Работа'), []);
    expect(server.serverReg.map(s => s.name), 'подтверждённая база не установилась').toContain('Работа');

    // Фоновое изменение B на сервере (другой вход): очереди неведомо — slot.fresh всё ещё R0
    server.serverReg.push(subj('srv-b', 'Дом', 1));

    // Перечитывание GET в полёте со снимком R0+B: штамп поколения снимается при отправке
    const sentGen = subjectRegistryWriteGen(pid);
    const getSnapshot = [...server.serverReg];

    // PUT из другого входа падает по сети: сервер без изменений, inflight опадает в 0
    server.failNext = true;
    await expect(replaceSubjectsSerial(pid, base => addEdits(base, 'Семья'), [])).rejects.toThrow('сеть упала');

    // GET, несущий чужое изменение, приходит после отказа — валидное чтение:
    // неудачная запись сервер не меняла, снимок не старее базы
    rememberSubjectRegistry(pid, getSnapshot, sentGen);

    // Повторная запись (ввод сохраняется — SessionList.tsx:511-514): обязана нести B
    await replaceSubjectsSerial(pid, base => addEdits(base, 'Семья'), []);
    const retryEdits = server.sentEdits[server.sentEdits.length - 1];
    expect(retryEdits.map(e => e.name),
      'повторная запись ушла от устаревшей базы — GET, несущий B, отвергнут, slot.fresh откатан к R0').toContain('Дом');
    expect(server.serverReg.map(s => s.name),
      'серверный реестр потерял чужое изменение B — реестр перестроен из запроса без B')
      .toEqual(expect.arrayContaining(['Работа', 'Дом', 'Семья']));
  });

  it('GET ушёл до успешной отправки, пришёл после её ответа — база не затёрта', async () => {
    const pid = 'p-gen-success';
    const server = makeServer();
    impl.replace = server.replace;
    // GET ушёл с пустым реестром: штамп снят до записи
    const sentGen = subjectRegistryWriteGen(pid);
    // Успешная запись: «Работа»
    await replaceSubjectsSerial(pid, base => addEdits(base, 'Работа'), []);
    // Ответ GET приходит ПОСЛЕ ответа PUT со снимком до записи — он старее базы
    rememberSubjectRegistry(pid, [], sentGen);
    // Следующая запись обязана нести «Работу»: старый GET не откатил slot.fresh
    await replaceSubjectsSerial(pid, base => addEdits(base, 'Семья'), []);
    const retryEdits = server.sentEdits[server.sentEdits.length - 1];
    expect(retryEdits.map(e => e.name), 'старый ответ перечитывания откатил slot.fresh').toContain('Работа');
    expect(server.serverReg.map(s => s.name)).toEqual(expect.arrayContaining(['Работа', 'Семья']));
  });
});