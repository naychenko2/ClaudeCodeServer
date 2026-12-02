// TuiModalStack: фокус, модальный приоритет и одиночный получатель Enter (CLI-TUI-7).
// Реального TTY и настоящего приложения нет: действия (TuiAction) подаются напрямую,
// проверяется, кому из них стек их отдаёт.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { TuiAction } from '../src/tui/input.ts';
import { FOCUS_CYCLE, TuiModalStack, type TuiIntent } from '../src/tui/focus.ts';

const act = (action: TuiAction): TuiAction => action;

test('модальный приоритет: текст верхнего слоя не доходит до composer', () => {
  const stack = new TuiModalStack(); // фокус по умолчанию — composer
  stack.openLayer('help');
  // В help свободных клавиш нет: текст не становится строкой composer.
  assert.equal(stack.route(act({ type: 'text', text: 'q' })), null);
  // И Esc закрывает верхний слой — это closeTop, не Interrupt и не редактирование.
  assert.deepEqual(stack.route(act({ type: 'closeModal' })), { type: 'closeTop' });
  // После закрытия тот же текст читается composer'ом.
  assert.deepEqual(stack.route(act({ type: 'text', text: 'q' })), { type: 'edit', op: 'insert', text: 'q' });
});

test('старшинство слоёв: Enter имеет ровно одного получателя — верхний', () => {
  const stack = new TuiModalStack();
  const drawer = stack.openLayer('drawer');
  const permission = stack.openLayer('permission');
  // Оба слоя открыты, focus — composer: confirm идёт верхнему (permission), не ниже.
  assert.deepEqual(stack.route(act({ type: 'confirm' })), { type: 'submit' });
  // Закрыть свой слой по ключу: чужой/старый ключ ничего не снимает.
  stack.closeLayer(drawer); // нижний снят — верхний остался
  assert.equal(stack.top, 'permission');
  stack.closeLayer(drawer); // повторный «закрыть старый» — без эффекта
  assert.equal(stack.top, 'permission');
  stack.closeLayer(permission);
  assert.equal(stack.top, null);
});

test('событие внешнего закрытия гасит поздний «закрыть старое»: новый слой цел', () => {
  const stack = new TuiModalStack();
  const old = stack.openLayer('permission'); // запрос A
  stack.closeExternal('permission'); // ответил другой клиент — слой A снят
  assert.equal(stack.top, null);
  const fresh = stack.openLayer('permission'); // новый запрос B
  stack.closeLayer(old); // поздний «закрыть A» — не трогает B
  assert.equal(stack.top, 'permission');
  stack.closeLayer(fresh);
  assert.equal(stack.top, null);
});

test('Esc закрывает верхний слой и нигде не становится Interrupt', () => {
  const stack = new TuiModalStack();
  stack.openLayer('search');
  const closed = stack.route(act({ type: 'closeModal' }));
  assert.deepEqual(closed, { type: 'closeTop' });
  assert.notDeepEqual(closed, { type: 'interrupt' });
  // При пустом стеке Esc без слоёв: composer — clearDraft (очистка черновика, макет),
  // списки и лента — без действия (и это не Interrupt).
  const bare = new TuiModalStack();
  for (const region of FOCUS_CYCLE) {
    bare.setFocus(region);
    const intent = bare.route(act({ type: 'closeModal' }));
    if (region === 'composer') assert.deepEqual(intent, { type: 'clearDraft' });
    else assert.equal(intent, null);
  }
  // Interrupt — только Ctrl+C, и он работает при любом фокусе и открытом слое.
  for (const region of FOCUS_CYCLE) {
    bare.setFocus(region);
    assert.deepEqual(bare.route(act({ type: 'interrupt' })), { type: 'interrupt' });
  }
  const withLayer = new TuiModalStack();
  withLayer.openLayer('permission');
  assert.deepEqual(withLayer.route(act({ type: 'interrupt' })), { type: 'interrupt' });
});

test('Tab/Shift+Tab: цикл фокуса по FOCUS_CYCLE, край не оборачивается', () => {
  const stack = new TuiModalStack();
  assert.equal(stack.focus, 'composer');
  const expected = ['feed', 'chats', 'recent', 'projects']; // Shift+Tab от composer до края цикла
  for (const region of expected) {
    assert.deepEqual(stack.route(act({ type: 'cycleFocus', delta: -1 })), { type: 'cycleFocus', delta: -1 });
    assert.equal(stack.focus, region);
  }
  // Край (projects): следующий Shift+Tab — без движения.
  assert.equal(stack.route(act({ type: 'cycleFocus', delta: -1 })), null);
  assert.equal(stack.focus, 'projects');
  // Tab вперёд — обратно по циклу.
  assert.deepEqual(stack.route(act({ type: 'cycleFocus', delta: 1 })), { type: 'cycleFocus', delta: 1 });
  assert.equal(stack.focus, 'recent');
});

test('Tab в composer — completion; Shift+Tab — назад к спискам; в модальном слое — без получателя', () => {
  const stack = new TuiModalStack();
  assert.deepEqual(stack.route(act({ type: 'cycleFocus', delta: 1 })), { type: 'complete', delta: 1 });
  assert.deepEqual(stack.route(act({ type: 'cycleFocus', delta: -1 })), { type: 'cycleFocus', delta: -1 });
  assert.equal(stack.focus, 'feed');
  const modal = new TuiModalStack();
  modal.openLayer('search');
  assert.equal(modal.route(act({ type: 'cycleFocus', delta: 1 })), null); // Tab — локальная клавиша слоя
});

test('NO_LINE: пустой Enter и «закрыть верхний» при пустом стеке не становятся строкой', () => {
  const stack = new TuiModalStack();
  // Пустой текст в composer — не событие text: пустая строка не набранная.
  // Enter без слоёв — submit (получатель — composer), а «?»-справка — знание владельца
  // строки (app решает по пустоте draft), не здесь.
  assert.deepEqual(stack.route(act({ type: 'confirm' })), { type: 'submit' });
  // «Закрыть верхний» при пустом стеке из composer — clearDraft: очистка пустой
  // черновой строки безвредна (макет: «Esc — … очистить ввод»).
  assert.deepEqual(stack.route(act({ type: 'closeModal' })), { type: 'clearDraft' });
});

test('текстовый модальный ввод занят: глобальные Ctrl+K/Ctrl+F уступают, вне него — работают', () => {
  const stack = new TuiModalStack();
  assert.deepEqual(stack.route(act({ type: 'searchOpen' })), { type: 'searchOpen' });
  const search = stack.openLayer('search');
  // В открытом поиске набранный символ — его запрос, Ctrl+F не плодит второй слой, а
  // Ctrl+K (CS-6) ставит охват на текущий контекст и перезапускает выдачу того же слоя.
  assert.deepEqual(stack.route(act({ type: 'text', text: 'кот' })), { type: 'edit', op: 'insert', text: 'кот' });
  assert.deepEqual(stack.route(act({ type: 'searchOpen' })), { type: 'searchOpen' });
  assert.equal(stack.route(act({ type: 'filterOpen' })), null);
  // Не-текстовый слой (help) глобальные не занимает: поиск остаётся доступен.
  const help = new TuiModalStack();
  help.openLayer('help');
  assert.deepEqual(help.route(act({ type: 'searchOpen' })), { type: 'searchOpen' });
  assert.deepEqual(help.route(act({ type: 'filterOpen' })), { type: 'filterOpen' });
  void search;
});

test('поиск/фильтр как слои: текст, курсор, страницы и Enter — их; не строки composer', () => {
  const stack = new TuiModalStack();
  stack.openLayer('filter');
  assert.deepEqual(stack.route(act({ type: 'text', text: 'а' })), { type: 'edit', op: 'insert', text: 'а' });
  assert.deepEqual(stack.route(act({ type: 'paste', text: 'аб' })), { type: 'edit', op: 'insert', text: 'аб' });
  assert.deepEqual(stack.route(act({ type: 'clearLine' })), { type: 'edit', op: 'backspace' });
  assert.deepEqual(stack.route(act({ type: 'cursor', delta: -1 })), { type: 'edit', op: 'cursor', delta: -1 });
  assert.deepEqual(stack.route(act({ type: 'page', delta: 1 })), { type: 'page', delta: 1 });
  assert.deepEqual(stack.route(act({ type: 'confirm' })), { type: 'submit' });
  // И Enter по-прежнему ровно один: после закрытия слоя — только composer'у.
  stack.closeExternal('filter');
  assert.deepEqual(stack.route(act({ type: 'confirm' })), { type: 'submit' });
});

test('фокус в списке: навигационные клавиши — списку, Enter — «открыть» региона; текст не печатается', () => {
  const stack = new TuiModalStack();
  stack.setFocus('projects');
  assert.deepEqual(stack.route(act({ type: 'move', delta: -1 })), { type: 'move', delta: -1 });
  assert.deepEqual(stack.route(act({ type: 'page', delta: 1 })), { type: 'page', delta: 1 });
  assert.deepEqual(stack.route(act({ type: 'cursor', delta: 1 })), { type: 'sectionSwitch', region: 'chats' }); // ←/→ — секции
  assert.equal(stack.focus, 'chats');
  stack.setFocus('projects');
  assert.deepEqual(stack.route(act({ type: 'cursor', delta: -1 })), null); // из проектов ← — край
  assert.deepEqual(stack.route(act({ type: 'edge', edge: 'end' })), { type: 'edge', edge: 'end' });
  assert.deepEqual(stack.route(act({ type: 'confirm' })), { type: 'open', region: 'projects' });
  assert.equal(stack.route(act({ type: 'text', text: 'x' })), null); // в списке нет текстового поля
  assert.deepEqual(stack.route(act({ type: 'wheel', delta: -1, x: 4, y: 2 })), { type: 'wheel', delta: -1, x: 4, y: 2 });
});

test('←/→ переключают секции проекты ↔ чаты; из recent и feed — к ближайшему списку', () => {
  const stack = new TuiModalStack();
  stack.setFocus('chats');
  assert.deepEqual(stack.route(act({ type: 'cursor', delta: -1 })), { type: 'sectionSwitch', region: 'projects' });
  assert.equal(stack.focus, 'projects');
  stack.setFocus('recent');
  assert.deepEqual(stack.route(act({ type: 'cursor', delta: 1 })), { type: 'sectionSwitch', region: 'chats' });
  assert.equal(stack.focus, 'chats');
  stack.setFocus('feed');
  assert.deepEqual(stack.route(act({ type: 'cursor', delta: -1 })), { type: 'sectionSwitch', region: 'projects' });
  assert.equal(stack.focus, 'projects');
  // Край: из чатов → — без оборота (та же логика, что у цикла Tab).
  stack.setFocus('chats');
  assert.equal(stack.route(act({ type: 'cursor', delta: 1 })), null);
});

test('↑/↓ из composer двигают выбор активного списка, фокус остаётся в composer (макет)', () => {
  const stack = new TuiModalStack();
  assert.equal(stack.focus, 'composer');
  // Первое ↓ уже двигает список проектов (по умолчанию — последний активный), но
  // фокус остаётся в composer: текст и Enter не уезжают из строки ввода.
  assert.deepEqual(stack.route(act({ type: 'move', delta: 1 })), { type: 'moveList', region: 'projects', delta: 1 });
  assert.equal(stack.focus, 'composer');
  // Активный список помнит последний активный: после чатов стрелки из composer идут в чаты.
  stack.setFocus('chats');
  stack.setFocus('composer');
  assert.deepEqual(stack.route(act({ type: 'move', delta: -1 })), { type: 'moveList', region: 'chats', delta: -1 });
  assert.equal(stack.focus, 'composer');
  // PgUp/PgDn из composer остаются сменой фокуса (не в постановке — не тронуто).
  assert.deepEqual(stack.route(act({ type: 'page', delta: 1 })), { type: 'cycleFocus', delta: -1 });
  assert.equal(stack.focus, 'feed');
});

test('? в composer — edit (символ): пустоту draft и справку решает app, не стек', () => {
  const stack = new TuiModalStack();
  assert.deepEqual(stack.route(act({ type: 'text', text: '?' })), { type: 'edit', op: 'insert', text: '?' });
  // В текстовом слое ? — тоже текст слоя (запрос/фильтр), а не жест справки.
  stack.openLayer('filter');
  assert.deepEqual(stack.route(act({ type: 'text', text: '?' })), { type: 'edit', op: 'insert', text: '?' });
});

test('click и wheel доходят до intents с координатами — hit-test делает сосед по тем же Rect', () => {
  const stack = new TuiModalStack();
  assert.deepEqual(stack.route(act({ type: 'click', x: 11, y: 6 })), { type: 'click', x: 11, y: 6 });
  assert.deepEqual(stack.route(act({ type: 'wheel', delta: 1, x: 0, y: 3 })), { type: 'wheel', delta: 1, x: 0, y: 3 });
});

test('один вход — один путь: ни один intent не несёт вызова команды или сессии (структура union)', () => {
  // Intents — данные, не вызовы: в них нет ссылок на CommandRegistry/LiveSession/API.
  const stack = new TuiModalStack();
  const actions: TuiAction[] = [
    { type: 'text', text: '/use' }, { type: 'confirm' }, { type: 'searchOpen' }, { type: 'filterOpen' },
    { type: 'move', delta: 1 }, { type: 'page', delta: 1 }, { type: 'edge', edge: 'start' },
    { type: 'clearLine' }, { type: 'deleteChar' }, { type: 'cursor', delta: 1 }, { type: 'cycleFocus', delta: 1 },
    { type: 'closeModal' }, { type: 'interrupt' }, { type: 'eof' }, { type: 'click', x: 1, y: 1 },
    { type: 'wheel', delta: 1, x: 1, y: 1 }, { type: 'paste', text: 'x' },
  ];
  const intents: (TuiIntent | null)[] = actions.map((action) => stack.route(action));
  for (const intent of intents) {
    if (intent === null) continue;
    // Ни у одного intent нет полей-функций и ссылок на транспорт: это план действия.
    for (const value of Object.values(intent)) {
      assert.notEqual(typeof value, 'function');
    }
  }
});
