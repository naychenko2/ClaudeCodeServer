# Репро ленты CLI-W3-1: обрезка истории и прокрутка (2026-12)

Задача: зафиксировать оба дефекта ленты фактами ДО правки. Продуктовый код в этом шаге
не правился — только красные репро-тесты и этот отчёт. Дерево: `feat/cli-wave3`,
база `239c14a4d`.

## Дефект 1. Открытие чата даёт ленте только хвост истории

**Гипотеза 1 — подтверждена.** Трассa:

1. `controller.open` читает историю и возвращает её вызывающему: `readHistory(session)` →
   `return { history, sameChat }` (`cli/src/session/controller.ts:1036-1043`). В снимник
   при этом уходит только дедупликация ключей — `applySnapshotKeys(history)`
   (`cli/src/session/controller.ts:1038`); `feedLines` при смене чата снимается (`:1033`),
   полной историей лента не заполняется.
2. Печатает историю вызывающий: `openThroughLive` → `printOpened(c, session, opened.history)`
   (`cli/src/terminal/commands.ts:399`) → `printHistory(c, history, OPEN_HISTORY_COUNT)`
   (`cli/src/terminal/commands.ts:422`), где `OPEN_HISTORY_COUNT = 4`
   (`cli/src/terminal/commands.ts:44`) и срез — последние `count` записей
   (`history.slice(Math.max(0, history.length - count))`, `cli/src/terminal/commands.ts:427`).
3. В TUI эти строки входят в ленту через `FeedBackedRenderer` → `live.presentExternal`
   (путь сборки — `cli/test/helpers/jsvision-harness.ts:408`), и `FeedView.draw` рисует
   ровно `snapshot().feed` (`cli/src/tui/jsvision/feed-view.ts:203`). Итог для пользователя:
   из 60 записей в ленте 4 строки хвоста и заголовок «История: последние 4 из 60.».

**Факт прогона.** `npm test -- tui-jsvision-feed` → `test/tui-jsvision-feed.test.ts`:

```text
not ok 8 - репро CLI-W3-1: открытие чата с 60 записями — в ленте должны быть все 60, а не хвост
  error: в ленте 4 записей из 60 — открытая история в ленту не попала целиком
  expected: 60 / actual: 4
# pass 7 / fail 1
```

**Мутация.** В копии (`scripts/mutation-copy.sh`) `OPEN_HISTORY_COUNT = 4` → `60`
(`cli/src/terminal/commands.ts:44`) — файл становится `8 pass / 0 fail`. Причина — ровно
этот срез и этот путь печати; тест измеряет её, а не что-то рядом.

## Дефект 2. Ленту нельзя листать клавишами

**Гипотеза 2 — подтверждена.** Три звена:

1. **Фокус после сборки — на композере**: `loop.focusView(this.memo)`
   (`cli/src/tui/jsvision/app.ts:533`); `memo` — `ComposerMemo`, область `'composer'`
   (`cli/src/tui/jsvision/app.ts:658,667`).
2. **`Scroller` листается клавишами только когда событие до него доходит**: `onEvent` →
   `handleKey('pageup') → scrollByY(-(vpH-1))`
   (`node_modules/@jsvision/ui/dist/scroll/scroller.js:145-193`). Маршрутизация ключей
   (`node_modules/@jsvision/ui/dist/event/dispatch.js:144-169`): pre-process-sweep собирает
   только view с флагом `preProcess` (`dispatch.js:10-22`), фаза 2 — цепь фокуса от
   композера вверх, post-sweep — только с `postProcess`. У `Scroller` этих флагов нет
   (в `scroller.js` их нет вовсе), и он не в цепи фокуса композера — `pageup` до него не
   доходит. `jvKeymap` тоже не биндит `pageup` (`cli/src/tui/jsvision/commands.ts:62-83`).
3. **Автоследования нет вовсе**: `createFeedScroller` (`cli/src/tui/jsvision/feed-view.ts:230-239`)
   строит Scroller с extent-thunk и ничем больше — подписки на сигнал, которая двигала бы
   delta при новых строках, нет. Кадр-факт (зонд на 60 строках): вид стоит на верху ленты
   («строка 1–13»), а не на её конце.

**Факт прогона.** `npm test -- tui-jsvision-app` → `test/tui-jsvision-app.test.ts`:

```text
not ok 38 - репро CLI-W3-1: PgUp с фокуса композера должен поднимать ленту
  error: dy=0, ожидался сдвиг: PgUp с фокуса композера ленту не двинул
# pass 37 / fail 1
```

Тест поднимает пользователя в середину ленты колесом (это работает — см. гипотезу 3),
жмёт `PgUp` и сравнивает кадры: кадр после клавиши пословно равен кадру до неё — сдвиг
нулевой.

**Мутация.** В копии `createFeedScroller` добавляет `scroller.preProcess = true`
(`cli/src/tui/jsvision/feed-view.ts:230-239`) — Scroller попадает в pre-process-sweep,
`pageup` доходит до него; файл становится `38 pass / 0 fail`. Причина — ровно маршрутизация
клавиш; других сломанных тестов мутация не оставила.

## Гипотеза 3. Колесо — подтверждена: до Scroller доходит

`FeedView.onEvent` перешлёт wheel родителю (`cli/src/tui/jsvision/feed-view.ts:221-223`);
родитель FeedView — его Scroller (`new Scroller({ content: feed, … })`,
`cli/src/tui/jsvision/feed-view.ts:230-239`); `Scroller.onEvent` на wheel делает
`scrollByY(±3)` (`scroller.js:147-157`). Кадр-факт: после `wheel down ×5` по видимой строке
лента сдвинулась с «строка 1–13» на «строка 16–28» (окно 13 строки, сдвиг 15 = 5×3).
Тот же факт держит setup репро-теста в `tui-jsvision-app.test.ts` (строка «строка 20»
появляется в кадре до нажатия клавиши). То есть колесо — единственный работающий способ
прокрутки; клавиши — нет.

## Итог по гипотезам

| # | Гипотеза | Результат |
|---|----------|-----------|
| 1 | Обрезка: `OPEN_HISTORY_COUNT=4` + `printHistory` в `printOpened`; лента полной истории не получает | Подтверждена: в ленте 4 из 60; мутация константы зелёная |
| 2 | Клавиши: фокус на композере, `Scroller` вне маршрута ключей, автоследования нет | Подтверждена: `dy=0`; мутация `preProcess` зелёная; автоследования нет (кадр стоит на верху) |
| 3 | Колесо доходит до Scroller пересылкой из `FeedView.onEvent` | Подтверждена: кадр сдвигается колесом |

## Что править (не объём этого шага)

- Лента при открытии обязана получать полную историю (или её окно), а не хвост печати;
  путь — `controller.open`/`openThroughLive`, а не только `printOpened`.
- Прокрутка клавишами: привести `pageup`/`pagedown`/`home`/`end` (стрелки — на
  усмотрение дизайна) к ленте из любого фокуса — явный биндинг или явный owner прокрутки;
  при этом решить, что делает композер с этими клавишами (сейчас они ему не нужны).
- Автоследование нового содержимого — отдельное решение дизайна (сегодня его нет вовсе).

## Проверки этого шага

- `npm run typecheck` — чисто (exit 0).
- `npm test -- tui-jsvision-feed` — 8 tests: 7 pass / 1 fail (репро-тест красный, «4 из 60»).
- `npm test -- tui-jsvision-app` — 38 tests: 37 pass / 1 fail (репро-тест красный, «dy=0»).
- Полный каталог `cli/test` (24 файла): зелёный, кроме двух намеренных красных выше.
- Мутации — в копии `scripts/mutation-copy.sh` (удалена): M1 → feed 8/0; M2 → app 38/0.
- `git diff --stat -- cli/src` — пусто; изменены только `cli/test/**` и этот файл.
