# Поиск по чатам (ChatSearch)

Отключаемая вертикаль `ClaudeHomeServer.ChatSearch` — производный текстовый индекс
содержимого чатов на SQLite FTS5. Источники истины не переносим: текст остаётся в
`data/sessions/{key}/history.json`, названия/права читаются живыми (`Session`/`Project`),
SQLite держит только производный индекс. Разрез с проверенной фактурой и решениями —
заметка «Архитектурный разрез — быстрый поиск по чатам» (2026-11) и ADR-043 (созревает
на шагах фичи CS-1…CS-7).

## Состояние (CS-1, каркас)

- Вертикаль заведена: `backend/ClaudeHomeServer.ChatSearch` (Web SDK, Library), ссылки —
  только `ClaudeHomeServer.Core` + `Microsoft.Data.Sqlite`; строка `Boundaries` и
  форс-загрузка у сторожей границ, ключ `chat-search` в матрице отключения и фронтовом
  реестре ключей.
- Core-швы: `IChatSearchSource` (источник данных индексера: перечень сессий с hints,
  штамп (mtime, length) файла истории, толерантное чтение) и `IChatSearchChangeSink`
  (уведомление «история изменилась/удалилась»; реализация — вертикаль, подключение в
  `ChatHistoryService` — опциональной зависимостью на шаге индексера CS-3).
- Main-адаптер `ChatSearchSourceAdapter` (Services/Composition/): только делегирование
  `SessionStore`/`ChatHistoryService`; путь `data/sessions/{key}/history.json` зеркалит
  правило конструктора `ChatHistoryService` (DataPath → sessions/{key}/history.json),
  ключ валидируется `SessionIdGuard.IsSafe`. Регистрация — безусловная, в
  `CoreSeamsGlue.AddCoreSeams` (шов живёт при любом гейте).
- Регистрация через `SubsystemGate` (`Subsystems:chat-search:Enabled`, дефолт true),
  `Register` вертикали пока пуст (SQLite-драйвер — CS-2, индексер — CS-3, контроллер —
  CS-4): при выключении обязательных зависимостей от вертикали вне неё нет, шов
  `IChatSearchSource` — Main-адаптер, зарегистрированный вне Register.
- **У вертикали ещё нет привязанной ручки** (контроллер — CS-2): строка `chat-search`
  в стороже полноты матрицы (`SubsystemDisableMatrixTests.SkeletonKeys`) временно
  исключена; появление контроллера снимает строку из списка, и сторож снова мерит ключ.
- Замер корпуса — ниже; схема FTS, индексер, REST и клиенты — CS-2…CS-7.

## Замер корпуса history (прод-инстанс, /srv/ccs/data, 2026-12-01)

Агрегаты по `sessions.json` (2294 записи) и `data/sessions/**/history.json`:

| Метрика | Значение |
|---|---|
| Чатов в sessions.json | 2294 |
| history.json отсутствует / пуст (0 байт) | 97 / 0 |
| Чатов с читаемой history | 2197 |
| Всего записей history | 1 298 129 |
| Searchable (user-текст без SystemDirective/StaffNote + text без сабагента + error) | 131 824 (10,2 %) |
| — user_message обычные | 25 084 |
| — user_message systemDirective | 1 418 |
| — user_message staffNote | 16 849 |
| — text без parentToolUseId (не сабагент) | 105 455 |
| — text С parentToolUseId (сабагент, не индексируем) | 5 504 |
| — error | 1 285 |
| Размер history.json p50/p90/p99/max | 0,41 / 3,33 / 21,0 / 147,8 MiB |
| Суммарный объём history.json | 3,61 ГБ |
| Записей на чат p50/p90/p99/max | 96 / 1 041 / 8 946 / 29 565 |

kind-профиль корпуса — `file_changed` 634 222 (48,9 %),
`tool_use` 312 233 (24,1 %), `text` 110 949 (8,5 %), `thinking` 101 318 (7,8 %),
`session_started` 45 958, `user_message` 43 349, `result` 40 838, `ask_question` 2 743,
`module_record` 1 400, `error` 1 286, `model_switched` 1 047, `interrupted` 882.
Не индексируются 89,8 % корпуса (thinking/tool_use/file_changed/result/...), поэтому
FTS-корпус ~132 тыс. записей — на два порядка меньше общего числа записей.

Проектный приёмочный ориентир (не обещание по текущим данным): 10 тыс. чатов,
1–5 млн индексируемых записей. Фактический searchable-корпус на два порядка меньше:
~132 тыс. записей / ~2197 чатов — FTS5 с запасом.

## Контракт REST `GET /api/chats/search` (CS-4; здесь — форма контракта)

`[Authorize]`, владелец только из JWT `sub`; Cache-Control: no-store.

### q

- обязателен логически: пустой → пустой ответ без обращения к БД;
- потолок 200 символов; разбор на Unicode letters/digits, токены AND;
- prefix только у последнего токена длиной ≥3 (`поиск*` → «поиск», «Поисковая»);
- один Unicode-символ — только title substring, `contentSearched=false`;
- SQL всегда `WHERE messages_fts MATCH @q` с параметром; собранное FTS-выражение — тоже
  параметр, исходный q не интерполируется в SQL и в MATCH. Кавычки/скобки/`OR`/`NEAR`/`:`
  не образуют языка запросов в MVP.

### scope/archive

- `projectId` — текущий проект; `global=true` — все доступные проекты плюс «Личное»;
  без обоих — только личные чаты; `projectId + global=true` → 400.
- `archived=exclude|include|only` (default `exclude`); архив — производный признак
  (`IsArchived = ArchivedAt != null && UpdatedAt <= ArchivedAt`), читается живым.

### cursor

- `limit` 1..50 (default 20); `cursor` — opaque строка с fingerprint
  user/q/scope/archive + ordering tuple; слабая консистентность при живом индексе,
  клиент дедуплицирует по chatId; `total` не считаем.

### ranking

- Одна строка на чат: exact/prefix title → substring title → content; внутри content —
  `bm25`, затем recency, затем chatId. Служебные маркеры snippet() разбираются в `parts`
  на сервере, сырой HTML/markup клиенту не уходит. У `timestamp=null` порядок внутри
  истории определяет `ordinal`.

### complete/indexState/contentSearched/nextCursor

- `complete=false` — пока идёт первичный догон, есть ошибки индексации или достигнут
  candidate cap: частичность никогда не маскируется под полный пустой результат;
- `indexState` — состояние индекса на момент ответа (`ready` / indexing / degraded);
- `contentSearched=false` — content-ветка не применялась (один символ в q или индекс
  недоступен → честный title-only);
- `nextCursor` — opaque продолжение или null.
- Чужой/несуществующий projectId → 404; ошибки запроса → 400 `invalid_query` /
  `cursor_mismatch`; перегрузка → 429 + `Retry-After`; SQL недоступен → 503
  `search_unavailable`. Клиенты показывают честный title-only fallback.

## Швы и границы (ADR-014)

- Вертикаль — ProjectReference (не DynamicModule) по модели Plugins: контроллер CS-2
  в сборке вертикали автоматически попадает в MVC (ApplicationPart), при выключении
  отвечает честным 503 `search_unavailable`, а не случайным 404.
- Швы в Core (`ClaudeHomeServer.Services.ChatSearch` — namespace делят Core-швы и
  вертикаль, как у Plugins): `IChatSearchSource` (Main-адаптер делегирует
  SessionStore/ChatHistoryService) и `IChatSearchChangeSink` (реализация — вертикаль;
  подключение в ChatHistoryService — CS-3, опциональной зависимостью, вызов — enqueue
  строкового ключа без SQLite/файла/await в hot path записи).
- `BackupSchema.Version` не меняется: индекс — производный, вне бэкапа (исключение
  корня `chat-search/` в `BackupPaths` — CS-4), после restore пересобирается.

## Проверка CS-1

- `mcp__dev__build backend/ClaudeHomeServer.slnx` — 0 ошибок (ChatSearch в решении,
  ссылки только Core + Microsoft.Data.Sqlite).
- `run_tests Guards.Tests filter~SubsystemBoundary` — 50/50; `SubsystemDisableMatrix` —
  36 passed / 14 skipped (KnownViolations), строка chat-search зелёная.
- `run_tests Tests filter~ChatSearch` — 6/6: gate при Enabled=true/false (Register не
  вызывается при false, шов безусловен), адаптер (ListAll/Stamp/ReadTolerant + guard).
