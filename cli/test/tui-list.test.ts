// ListNavigator: выбор в живом списке по stable id (CLI-TUI-7).
// Список — функция-источник: тест меняет массив под открытым выбором (перестановка,
// укорочение, рост) и проверяет, что selectedId и окно остаются собой.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ListNavigator, LIST_WINDOW } from '../src/tui/list-navigator.ts';
import { mapTuiEvent, TuiInput, type TuiEvent } from '../src/tui/input.ts';
import { TuiModalStack, type TuiIntent } from '../src/tui/focus.ts';

function makeIds(count: number, prefix = 'chat'): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`);
}

function nav(ids: string[], options = {}): { n: ListNavigator; set: (next: string[]) => void } {
  let current = ids;
  return {
    n: new ListNavigator(() => current, options),
    set: (next) => { current = next; },
  };
}

test('базовая навигация: ↑/↓ по пунктам, край не оборачивается', () => {
  const ids = makeIds(5);
  const { n } = nav(ids);
  assert.equal(n.selectedId(), 'chat-1'); // начальный выбор — первый пункт
  assert.equal(n.move(1), 'chat-2');
  assert.equal(n.move(1), 'chat-3');
  assert.equal(n.move(-1), 'chat-2');
  assert.equal(n.move(-1), 'chat-1');
  assert.equal(n.move(-1), 'chat-1'); // за началом — без оборота
  assert.equal(n.selectedIndex(), 0);
});

test('PgUp/PgDn и ←/→ — страница (окно); за границей — крайний пункт', () => {
  const ids = makeIds(20);
  const { n } = nav(ids);
  assert.equal(n.page(1), `chat-${1 + LIST_WINDOW}`);
  assert.equal(n.page(1), `chat-${1 + 2 * LIST_WINDOW}`);
  assert.equal(n.page(-1), `chat-${1 + LIST_WINDOW}`);
  assert.equal(n.page(10), 'chat-20'); // за концом — последний, не заворот
  assert.equal(n.page(-10), 'chat-1'); // за началом — первый
});

test('Home/End — края списка; явный select по id', () => {
  const ids = makeIds(12);
  const { n } = nav(ids);
  n.move(1);
  assert.equal(n.edge('end'), 'chat-12');
  assert.equal(n.edge('start'), 'chat-1');
  assert.equal(n.select('chat-7'), 'chat-7');
  assert.equal(n.selectedIndex(), 6);
  assert.equal(n.select('нет-такого'), 'chat-7'); // чужой id — выбор не меняется
});

test('перестановка списка под выбором: selectedId жив, позиция перечитана', () => {
  const ids = makeIds(10);
  const { n, set } = nav(ids);
  n.select('chat-5');
  // Живой каталог переставил список (rename/пересчёт порядка).
  const reordered = [ids[9]!, ...ids.slice(0, 9)]; // chat-10 встал первым
  set(reordered);
  assert.equal(n.selectedId(), 'chat-5'); // id живёт, несмотря на новый порядок
  assert.equal(n.selectedIndex(), 5); // его новая позиция в переставленном списке
  n.move(1);
  assert.equal(n.selectedId(), 'chat-6');
});

test('укорочение списка: выбранный id жив — окно clamp’ится, id остаётся видимым', () => {
  const ids = makeIds(20);
  const { n, set } = nav(ids);
  n.select('chat-17');
  assert.ok(n.windowStart() > 0); // окно ушло вглубь списка
  // Снимок меньшей длины: хвост списка удалён, но выбранный id в нём.
  set(ids.slice(0, 18));
  assert.equal(n.selectedId(), 'chat-17');
  const visible = n.visibleIds();
  assert.ok(visible.includes('chat-17')); // выбранный id остаётся видимым
  assert.ok(visible.length <= LIST_WINDOW);
  const position = n.selectedIndex();
  assert.ok(n.windowStart() <= position && position < n.windowStart() + LIST_WINDOW);
});

test('удаление выбранного id: сосед по старой позиции, не сброс на первый пункт', () => {
  const ids = makeIds(10);
  const { n, set } = nav(ids);
  n.select('chat-5');
  set(ids.filter((id) => id !== 'chat-5')); // chat-5 удалён из каталога
  assert.equal(n.selectedId(), 'chat-6'); // ближайший сосед по старой позиции

  // При укорочении до конца — последний пункт, не первый.
  const { n: tail, set: setTail } = nav(makeIds(5));
  tail.select('chat-5');
  setTail(makeIds(2));
  assert.equal(tail.selectedId(), 'chat-2');
});

test('окно — страница: шаг внутри страницы окно не двигает, за её край — следующая целая страница', () => {
  const ids = makeIds(30);
  const { n } = nav(ids);
  n.select('chat-5');
  const start = n.windowStart();
  assert.equal(start, 0); // начало кратно размеру окна — тот же счёт, что у индикатора страницы
  assert.ok(start <= 4 && 4 < start + LIST_WINDOW); // выбор внутри окна
  n.move(1); // шаг внутри страницы — окно не сдвинулось
  assert.equal(n.windowStart(), start);
  // Дойти до нижнего края страницы: следующий шаг открывает следующую целую страницу.
  while (n.selectedIndex() < start + LIST_WINDOW - 1) n.move(1);
  n.move(1);
  assert.equal(n.windowStart(), start + LIST_WINDOW);
  // Окно и индикатор не могут разойтись при любом способе выбора: начало окна кратно
  // его размеру, и выбранный пункт всегда внутри окна (CLI-TUI-11, M1).
  for (const id of ['chat-1', 'chat-9', 'chat-17', 'chat-30']) {
    n.select(id);
    assert.equal(n.windowStart() % LIST_WINDOW, 0, `окно после select(${id}) не кратна странице`);
    const position = n.selectedIndex();
    assert.ok(n.windowStart() <= position && position < n.windowStart() + LIST_WINDOW);
  }
});

test('пустой список: null и пустое окно; возврат непустого — выбор с первого пункта', () => {
  const { n, set } = nav(makeIds(3));
  n.select('chat-2');
  set([]);
  assert.equal(n.selectedId(), null);
  assert.deepEqual(n.visibleIds(), []);
  assert.equal(n.windowStart(), 0);
  assert.equal(n.move(1), null);
  assert.equal(n.edge('end'), null);
  set(makeIds(3));
  assert.equal(n.selectedId(), 'chat-1'); // старый id исчез: первый пункт
});

test('рост списка под выбором: новые id не трогают выбранный и окно', () => {
  const ids = makeIds(10);
  const { n, set } = nav(ids);
  n.select('chat-3');
  const startBefore = n.windowStart();
  set([...ids, 'chat-11', 'chat-12']); // новые пункты — в конце
  assert.equal(n.selectedId(), 'chat-3');
  assert.equal(n.windowStart(), startBefore); // окно не сдвинулось
});

test('end-to-end: дробленый ввод → move/page → выбор по id (декодер и навигатор — один путь)', () => {
  // Тот же путь, что будет в TUI: байты → TuiEvent → TuiAction → TuiIntent → ListNavigator.
  const events: TuiEvent[] = [];
  const input = new TuiInput({ onEvent: (event) => { events.push(event); } });
  const ids = makeIds(20);
  const { n } = nav(ids);
  const stack = new TuiModalStack();
  stack.setFocus('chats');
  input.push('\x1b['); input.push('B'); // ↓, разрезанная пополам
  input.push('\x1b[6~'); // PgDn
  input.push('\r'); // Enter
  const actions = events.map(mapTuiEvent);
  const intents = actions
    .map((action) => stack.route(action))
    .filter((intent): intent is TuiIntent => intent !== null);
  for (const intent of intents) {
    if (intent.type === 'move') n.move(intent.delta);
    if (intent.type === 'page') n.page(intent.delta);
    if (intent.type === 'open') {
      const current = n.selectedId();
      if (current !== null) n.select(current); // «открыть» = текущий id
    }
  }
  assert.deepEqual(intents.map((intent) => intent.type), ['move', 'page', 'open']);
  // ↓ с chat-1 даёт chat-2, PgDn — страницу вниз: chat-10.
  assert.equal(n.selectedId(), 'chat-10');
});
