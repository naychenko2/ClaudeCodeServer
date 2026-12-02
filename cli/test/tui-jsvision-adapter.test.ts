// CatalogAdapter (CLI-TUI-16): строки собираются ровно методами живого шва —
// scopeKeys/project/projectChatCount, chatsOf/filterScope/chat, searchChats с честным
// SearchOutcome.complete, recentView поверх RecentSource.forProfile, subscribe/dispose.
// Стор — настоящий CatalogStore: проверка на живой поверхности, не на фикстуре.

import test from 'node:test';
import assert from 'node:assert/strict';

import { effect } from '@jsvision/ui';

import { PERSONAL_SCOPE_KEY, projectScopeKey, CatalogStore } from '../src/catalog/store.ts';
import type { RecentOpenRecord } from '../src/config.ts';
import { bindCatalog, relTimeText } from '../src/tui/jsvision/catalog-adapter.ts';
import type { RecentSource } from '../src/tui/contracts.ts';

const NOW = new Date('2026-12-01T12:00:00Z');
const PROFILE = { serverUrl: 'http://127.0.0.1:5000', userId: 'u1' };

/** Живой стор с загруженными personal и p1; p2 — в списке проектов, но не загружен. */
function makeStore(): CatalogStore {
  const store = new CatalogStore();
  store.beginProjectsLoad();
  store.applyProjects(1, [
    { id: 'p1', name: 'Альфа', sessionCount: 99 },
    { id: 'p2', name: 'Бета' },
  ]);
  store.beginScopeLoad(PERSONAL_SCOPE_KEY);
  store.applyScope(PERSONAL_SCOPE_KEY, 1, [
    { id: 'c0', name: 'Личный чат', projectId: null, updatedAt: '2026-12-01T10:00:00Z' },
  ]);
  store.beginScopeLoad(projectScopeKey('p1'));
  store.applyScope(projectScopeKey('p1'), 1, [
    { id: 'c1', name: 'Первый', projectId: 'p1', updatedAt: '2026-12-01T11:00:00Z' },
    { id: 'c2', projectId: 'p1', updatedAt: '2026-12-01T09:00:00Z' }, // без имени
  ]);
  return store;
}

function makeRecent(records: RecentOpenRecord[]): RecentSource {
  return {
    forProfile: () => [...records],
    record: () => {},
  };
}

function makeBinding(store: CatalogStore, records: RecentOpenRecord[] = []) {
  return bindCatalog({ catalog: store, recent: makeRecent(records), profile: PROFILE, now: () => NOW });
}

test('scope-строки: «Личное» первой, счётчик — загруженные чаты, не sessionCount DTO', () => {
  const b = makeBinding(makeStore());
  const scopes = b.scopes.peek();
  assert.equal(scopes[0]!.scopeKey, PERSONAL_SCOPE_KEY);
  assert.equal(scopes[0]!.name, 'Личное');
  // Порядок списка — «Личное» первой, дальше по имени.
  assert.deepEqual(scopes.map((s) => s.scopeKey), [PERSONAL_SCOPE_KEY, projectScopeKey('p1'), projectScopeKey('p2')]);
  const p1 = scopes.find((s) => s.scopeKey === projectScopeKey('p1'))!;
  assert.equal(p1.name, 'Альфа');
  // 99 из DTO — заглушка до загрузки; после загрузки — реальные 2 строки.
  assert.equal(p1.chatCount, 2);
  const p2 = scopes.find((s) => s.scopeKey === projectScopeKey('p2'))!;
  assert.equal(p2.chatCount, 0); // ни DTO-счётчика, ни чатов — честный 0
});

test('до загрузки scope счётчик — заглушка sessionCount из DTO', () => {
  const store = new CatalogStore();
  store.beginProjectsLoad();
  store.applyProjects(1, [{ id: 'p1', name: 'Альфа', sessionCount: 99 }]);
  const b = makeBinding(store);
  const p1 = b.scopes.peek().find((s) => s.scopeKey === projectScopeKey('p1'))!;
  assert.equal(p1.chatCount, 99);
});

test('чаты текущего scope: имена, «Без названия», время из updatedAt, порядок — как в сторе', () => {
  const b = makeBinding(makeStore());
  b.selectScope(projectScopeKey('p1'));
  assert.equal(b.selectedScope(), projectScopeKey('p1'));
  const chats = b.chats.peek();
  assert.deepEqual(chats.map((c) => c.id), ['c1', 'c2']); // updated_at сверху — порядок стора
  assert.equal(chats[0]!.name, 'Первый');
  assert.equal(chats[0]!.timeText, relTimeText('2026-12-01T11:00:00Z', NOW));
  assert.equal(chats[1]!.name, 'Без названия');
  assert.equal(chats[1]!.timeText, relTimeText('2026-12-01T09:00:00Z', NOW));
});

test('фильтр сужает текущий scope через filterScope', () => {
  const b = makeBinding(makeStore());
  b.selectScope(projectScopeKey('p1'));
  b.setFilter('первый');
  assert.deepEqual(b.chats.peek().map((c) => c.id), ['c1']);
  b.setFilter('');
  assert.equal(b.chats.peek().length, 2);
});

test('поиск: полный результат — complete=true; незагруженный scope — частичный остаётся частичным', () => {
  const store = makeStore();
  store.beginScopeLoad(projectScopeKey('p2'));
  store.applyScope(projectScopeKey('p2'), 1, []); // все известные scope загружены
  const b = makeBinding(store);
  const full = b.runSearch('первый');
  assert.ok(full.complete);
  assert.deepEqual(full.chatIds, ['c1']);
  const state = b.search.peek()!;
  assert.equal(state.outcome.complete, true);
  assert.deepEqual(state.rows.map((r) => r.chatId), ['c1']);
  assert.equal(state.rows[0]!.scopeName, 'Альфа');

  store.beginScopeLoad(projectScopeKey('p3')); // p3 появился, но не загружен → результат частичный
  const partial = b.runSearch('ч');
  assert.ok(!partial.complete);
  assert.equal(partial.scopesLoaded, 3);
  assert.equal(partial.scopesTotal, 4);
  assert.equal(b.search.peek()!.outcome.complete, false);
});

test('recent: только свои records текущего профиля и известные каталогу id', () => {
  const records: RecentOpenRecord[] = [
    { serverUrl: PROFILE.serverUrl, userId: PROFILE.userId, chatId: 'c1', projectId: 'p1', openedAt: '2026-12-01T11:30:00Z' },
    { serverUrl: PROFILE.serverUrl, userId: PROFILE.userId, chatId: 'нет-такого', projectId: 'p1', openedAt: '2026-12-01T11:29:00Z' },
    { serverUrl: PROFILE.serverUrl, userId: 'чужой', chatId: 'c0', projectId: null, openedAt: '2026-12-01T11:28:00Z' },
    { serverUrl: 'http://other', userId: PROFILE.userId, chatId: 'c0', projectId: null, openedAt: '2026-12-01T11:27:00Z' },
  ];
  const b = makeBinding(makeStore(), records);
  const rows = b.recent.peek();
  assert.deepEqual(rows.map((r) => r.chatId), ['c1']); // неизвестный id и чужой профиль пропущены
  assert.equal(rows[0]!.chatName, 'Первый');
  assert.equal(rows[0]!.projectName, 'Альфа');
});

test('recent: тот же текст фильтра сужает по имени чата и имени проекта строки', () => {
  const records: RecentOpenRecord[] = [
    { serverUrl: PROFILE.serverUrl, userId: PROFILE.userId, chatId: 'c1', projectId: 'p1', openedAt: '2026-12-01T11:30:00Z' },
    { serverUrl: PROFILE.serverUrl, userId: PROFILE.userId, chatId: 'c0', projectId: null, openedAt: '2026-12-01T11:29:00Z' },
  ];
  const b = makeBinding(makeStore(), records);
  b.setFilter('альфа'); // по имени проекта строки
  assert.deepEqual(b.recent.peek().map((r) => r.chatId), ['c1']);
  b.setFilter('личный'); // по имени чата
  assert.deepEqual(b.recent.peek().map((r) => r.chatId), ['c0']);
  b.setFilter('нет-такого');
  assert.equal(b.recent.peek().length, 0);
  b.setFilter('');
  assert.deepEqual(b.recent.peek().map((r) => r.chatId), ['c1', 'c0']);
});

test('recent личного чата: имя через chat(), проект — «Личное»', () => {
  const records: RecentOpenRecord[] = [
    { serverUrl: PROFILE.serverUrl, userId: PROFILE.userId, chatId: 'c0', projectId: null, openedAt: '2026-12-01T11:30:00Z' },
  ];
  const b = makeBinding(makeStore(), records);
  const rows = b.recent.peek();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.chatName, 'Личный чат');
  assert.equal(rows[0]!.projectName, 'Личное');
});

test('subscribe один раз на binding: повторный не плодит второго слушателя, изменения доходят', () => {
  const store = makeStore();
  const b = makeBinding(store);
  b.selectScope(projectScopeKey('p1'));
  b.subscribe();
  b.subscribe(); // повторный вызов не должен добавить слушателя
  let emissions = 0;
  effect(() => { b.chats(); emissions += 1; }); // baseline: 1
  store.applyRenamed(projectScopeKey('p1'), 'c1', 'Переименован');
  assert.equal(b.chats.peek()[0]!.name, 'Переименован');
  assert.equal(emissions, 2, `emissions=${emissions} — publish сработал больше одного раза`);
});

test('два быстрых выбора scope: строки только текущего; поздний сигнал стора его не перетирает', () => {
  const store = makeStore();
  const b = makeBinding(store);
  b.subscribe();
  b.selectScope(PERSONAL_SCOPE_KEY);
  b.selectScope(projectScopeKey('p1')); // второй выбор — сразу после первого
  assert.deepEqual(b.chats.peek().map((c) => c.id), ['c1', 'c2']);
  store.applyRenamed(PERSONAL_SCOPE_KEY, 'c0', 'Личный переименован'); // событие о прежнем scope
  assert.equal(b.selectedScope(), projectScopeKey('p1'));
  assert.deepEqual(b.chats.peek().map((c) => c.id), ['c1', 'c2']); // состав текущего scope не изменился
});

test('dispose идемпотентен; после него signal.set не происходит', () => {
  const store = makeStore();
  const b = makeBinding(store);
  b.selectScope(projectScopeKey('p1'));
  b.subscribe();
  b.dispose();
  b.dispose(); // повторный — без падения
  let emissions = 0;
  effect(() => { b.chats(); emissions += 1; }); // baseline: 1
  store.applyRenamed(projectScopeKey('p1'), 'c1', 'Переименован');
  assert.equal(emissions, 1, 'после dispose сигналы изменились');
  assert.equal(b.chats.peek()[0]!.name, 'Первый');
});

// CLI-TUI-19 (ревью 2871fcf3): прямой тест формата relTimeText. Сравнительные проверки выше
// сверяли вывод binding с вызовом той же функции: правка формата двигает обе стороны, и сам
// формат не держится ничем (мутация «вчера» → «вчера!» оставляла файл зелёным). Здесь — сам
// формат. Время локальное: now собран из локальных компонентов, iso-строки без «Z» (разбираются
// как локальные) — результат не зависит от TZ машины; даты подобраны с запасом от границы 300 дней.
test('relTimeText: сегодня — часы, вчера — «вчера», дальше — дата, старше 300 дней — год', () => {
  const now = new Date(2026, 11, 15, 12, 30); // локальные 15.12.2026 12:30
  assert.equal(relTimeText('2026-12-15T09:15', now), '09:15', 'сегодня не часами');
  assert.equal(relTimeText('2026-12-15T00:01', now), '00:01', 'сегодня у полуночи не часами');
  assert.equal(relTimeText('2026-12-14T23:00', now), 'вчера', 'вчера вечером не «вчера»');
  assert.equal(relTimeText('2026-12-14T00:30', now), 'вчера', 'вчера утром не «вчера»');
  assert.equal(relTimeText('2026-12-13T12:00', now), '13.12', 'два дня назад не датой');
  assert.equal(relTimeText('2026-12-01', now), '01.12', 'начало месяца не датой');
  assert.equal(relTimeText('2026-06-01T12:00', now), '01.06', 'в пределах 300 дней не датой');
  assert.equal(relTimeText('2026-01-01T12:00', now), '2026', 'за 300 дней не годом');
  assert.equal(relTimeText('2025-12-31T12:00', now), '2025', 'прошлый год не годом');
  assert.equal(relTimeText(null, now), '', 'null не пустой строкой');
  assert.equal(relTimeText('не дата', now), '', 'неразбираемое не пустой строкой');
});
