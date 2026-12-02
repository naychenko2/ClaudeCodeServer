// Чистый слой поиска (CS-5): границы ввода, ключ конкуренции, ось архива, строка
// запроса, отбор выдачей и дедуп. Всё это проверяется без React и без сети — именно
// поэтому оно вынесено в search.ts.
import { describe, expect, it } from 'vitest';
import {
  PERSONAL_SCOPE, SEARCH_LIMIT, archivedAxisOf, dedupeByChatId, matchSearchItem,
  searchKey, searchParamsOf, shouldRunRemote, snippetText,
  type ChatSearchItem,
} from '../search';
import { defaultChatFilters, type ChatFilters } from '../../../lib/chatFilters';
import type { Session } from '../../../types';

function session(id: string, over: Partial<Session> = {}): Session {
  const base: Session = {
    id, name: `Чат ${id}`, projectId: null, personaId: null,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    status: 'active', origin: 'manual', isPinned: false,
  } as Session;
  return { ...base, ...over };
}
function item(id: string, over: Partial<ChatSearchItem> = {}, chatOver: Partial<Session> = {}): ChatSearchItem {
  return { chat: session(id, chatOver), projectName: null, match: null, ...over };
}
const filtersWith = (p: Partial<ChatFilters>): ChatFilters => ({ ...defaultChatFilters(), ...p });

describe('границы ввода', () => {
  it('один символ — сетевого запроса нет', () => {
    expect(shouldRunRemote('п')).toBe(false);
    expect(shouldRunRemote('  ')).toBe(false);
    expect(shouldRunRemote('')).toBe(false);
  });
  it('два символа — есть', () => {
    expect(shouldRunRemote('по')).toBe(true);
    expect(shouldRunRemote('  по  ')).toBe(true);
  });
  it('один Unicode-символ не считается двумя по code units', () => {
    // эмодзи: 2 code unit, 1 точка
    expect(shouldRunRemote('\u{1F600}')).toBe(false);
  });
});

describe('ключ конкуренции', () => {
  it('разные q, охват и ось архива дают разные ключи', () => {
    const k = searchKey('поиск', { projectId: 'p1' }, 'exclude');
    expect(k).not.toBe(searchKey('поиска', { projectId: 'p1' }, 'exclude'));
    expect(k).not.toBe(searchKey('поиск', { projectId: 'p2' }, 'exclude'));
    expect(k).not.toBe(searchKey('поиск', { global: true }, 'exclude'));
    expect(k).not.toBe(searchKey('поиск', { projectId: 'p1' }, 'only'));
  });
  it('обрезка пробелов не меняет ключ (тот же запрос — тот же ключ)', () => {
    expect(searchKey('  поиск ', PERSONAL_SCOPE, 'exclude')).toBe(searchKey('поиск', PERSONAL_SCOPE, 'exclude'));
  });
});

describe('ось архива', () => {
  it('режим архива — only', () => {
    expect(archivedAxisOf(filtersWith({ archivedOnly: true }))).toBe('only');
  });
  it('чип «Завершён» в обычном режиме — всё ещё exclude', () => {
    // Ось сервера определяет только режим: чип статуса не просит архив у сервера —
    // клиентская ось (matchChatAxes) архив всё равно выбросила бы, а страница была
    // бы занята строками, которые никогда не появятся в выдаче.
    expect(archivedAxisOf(filtersWith({ statuses: ['active', 'waiting', 'error', 'done'] }))).toBe('exclude');
    expect(archivedAxisOf(filtersWith())).toBe('exclude');
  });
  it('в режиме архива ось — only независимо от чипа', () => {
    expect(archivedAxisOf(filtersWith({ archivedOnly: true, statuses: ['active', 'waiting', 'error', 'done'] }))).toBe('only');
  });
});

describe('строка запроса', () => {
  it('проект: projectId, без global', () => {
    const q = searchParamsOf({ q: '  поиск ', scope: { projectId: 'p/1' }, archived: 'exclude', limit: SEARCH_LIMIT });
    const p = new URLSearchParams(q);
    expect(p.get('q')).toBe('поиск');
    expect(p.get('projectId')).toBe('p/1');
    expect(p.get('global')).toBeNull();
    expect(p.get('archived')).toBe('exclude');
    expect(p.get('limit')).toBe('50');
  });
  it('глобальный: global=true, без projectId', () => {
    const p = new URLSearchParams(searchParamsOf({ q: 'а', scope: { global: true }, archived: 'include', limit: 20 }));
    expect(p.get('global')).toBe('true');
    expect(p.get('projectId')).toBeNull();
  });
  it('личный охват — ни projectId, ни global', () => {
    const p = new URLSearchParams(searchParamsOf({ q: 'а', scope: PERSONAL_SCOPE, archived: 'exclude', limit: 20 }));
    expect(p.get('projectId')).toBeNull();
    expect(p.get('global')).toBeNull();
  });
  it('cursor уезжает как есть', () => {
    const p = new URLSearchParams(searchParamsOf({ q: 'а', scope: PERSONAL_SCOPE, archived: 'exclude', limit: 20, cursor: 'c-2' }));
    expect(p.get('cursor')).toBe('c-2');
  });
});

describe('отбор строк выдачей', () => {
  it('content-hit без совпадения имени остаётся', () => {
    const it = item('c1', { match: { kind: 'assistant', messageIndex: 3, timestamp: null, parts: [{ text: 'про фазу', match: true }] } });
    // имя «Чат c1» с запросом не связано вовсе
    expect(matchSearchItem(filtersWith({ search: 'фаза' }))(it)).toBe(true);
  });
  it('остальные оси применяются как в списке', () => {
    const it = item('c1', {}, { origin: 'task' });
    expect(matchSearchItem(filtersWith({ search: 'фаза' }))(it)).toBe(true);
    expect(matchSearchItem(filtersWith({ search: 'фаза', origins: ['manual'] }))(it)).toBe(false);
    expect(matchSearchItem(filtersWith({ search: 'фаза', personaId: 'other' }))(it)).toBe(false);
    expect(matchSearchItem(filtersWith({ search: 'фаза', tags: ['т'] }))(it)).toBe(false);
  });
  it('архив и его ловушка статуса — те же, что у списка', () => {
    const archivedTask = item('c1', {}, { taskDone: true, isArchived: true });
    // обычный список: ось архива прячет его
    expect(matchSearchItem(filtersWith({ search: 'ф' }))(archivedTask)).toBe(false);
    // режим архива без чипа «Завершён»: та же ловушка, что в matchChatFilter —
    // дефолтные статусы не содержат 'done'
    expect(matchSearchItem(filtersWith({ search: 'ф', archivedOnly: true }))(archivedTask)).toBe(false);
    // режим архива + чип «Завершён» — виден
    expect(matchSearchItem(filtersWith({ search: 'ф', archivedOnly: true, statuses: ['done'] }))(archivedTask)).toBe(true);
  });
});

describe('дедуп по chatId', () => {
  it('первый вход побеждает, порядок серверный сохраняется', () => {
    const out = dedupeByChatId([item('a'), item('b'), item('a'), item('c')]);
    expect(out.map(i => i.chat.id)).toEqual(['a', 'b', 'c']);
  });
  it('пустой ответ — пустая выдача', () => {
    expect(dedupeByChatId([])).toEqual([]);
  });
});

describe('текст сниппета', () => {
  it('части склеиваются как есть, без своей разметки', () => {
    const it = item('a', { match: { kind: 'assistant', messageIndex: 1, timestamp: null, parts: [{ text: 'до ', match: false }, { text: 'поиск', match: true }] } });
    expect(snippetText(it)).toBe('до поиск');
  });
  it('title-совпадение — без сниппета', () => {
    expect(snippetText(item('a'))).toBe('');
  });
});
