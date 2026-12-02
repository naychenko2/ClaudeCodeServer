# Поиск по чатам (ChatSearch)

Отключаемая вертикаль `ClaudeHomeServer.ChatSearch` — производный текстовый индекс
содержимого чатов на SQLite FTS5. Источники истины не переносим: текст остаётся в
`data/sessions/{key}/history.json`, названия/права читаются живыми (`Session`/`Project`),
SQLite держит только производный индекс. Разрез с проверенной фактурой и решениями —
заметка «Архитектурный разрез — быстрый поиск по чатам» (2026-11) и ADR-043 (созревает
на шагах фичи CS-1…CS-7).

## Состояние (CS-4, REST)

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
- Регистрация через `SubsystemGate` (`Subsystems:chat-search:Enabled`, дефолт true):
  `Register` поднимает `ChatSearchIndex` (FTS-драйвер, CS-2), `ChatSearchIndexer`
  (очередь и reconcile, CS-3) и `ChatSearchService` (REST, CS-4). Обязательных
  зависимостей от вертикали вне неё нет: при выключении Register не вызывается, шов
  `IChatSearchSource` — Main-адаптер вне Register, а контроллер отвечает гейтом 503.
- **Привязанная ручка — `GET /api/chats/search` (CS-4)**: строка `chat-search` снята из
  `SubsystemDisableMatrixTests.SkeletonKeys`, и сторож полноты снова мерит её маршрут.
- Замер корпуса — ниже; схема FTS, индексер и REST — CS-2…CS-4; клиенты (веб/CLI) —
  CS-5…CS-7.

## Замер корпуса history (прод-инстанс, /srv/ccs/data, 2026-12-01)

Все числа сняты одним скриптом за один проход по корпусу (команда — в конце раздела):
таблицы сходятся между собой по построению. Корпус живой — цифры дрейфуют в течение дня,
замер воспроизводится командой ниже.

| Метрика | Значение |
|---|---|
| Чатов в sessions.json | 2307 |
| history.json отсутствует / пуст (0 байт) | 104 / 0 |
| Чатов с читаемой history | 2203 |
| Всего записей history | 1 296 116 |
| Размер history.json p50/p90/p99/max | 0,42 / 3,32 / 21,02 / 147,83 MiB |
| Суммарный объём history.json | 3,62 ГБ |
| Записей на чат p50/p90/p99/max | 96 / 1 030 / 8 946 / 29 565 |

Разбивка записей (тот же проход; в индекс едет только «да»):

| Вид записи | Записей | В индекс |
|---|---|---|
| user_message обычные | 25 103 | да |
| user_message systemDirective | 1 418 | нет |
| user_message staffNote | 16 869 | нет |
| text без parentToolUseId | 105 744 | да |
| text с parentToolUseId (сабагент) | 5 490 | нет |
| error | 1 278 | да |
| **Searchable-итог** (user_message обычные + text без сабагента + error) | **132 125** (10,2 %) | — |

kind-профиль корпуса (сумма строк ровно «Всего записей»): `file_changed` 630 853 (48,7 %),
`tool_use` 313 017 (24,2 %), `text` 111 234 (8,6 %), `thinking` 101 493 (7,8 %),
`session_started` 46 001 (3,5 %), `user_message` 43 390 (3,3 %), `result` 40 877 (3,2 %),
`ask_question` 2 745 (0,2 %), `module_record` 1 393 (0,1 %), `error` 1 278 (0,1 %),
`model_switched` 1 052 (0,1 %), `interrupted` 883 (0,1 %); каждый < 0,1 %:
`compact_boundary` 625, `work_loop_stopped` 320, `fal_cost` 309, `team_escalation` 293,
`team_plan` 127, `workflow_progress` 115, `context_pruned` 43, `glif_cost` 34, `plan_review` 31,
`branched_from` 3. В профиле «user_message» и «text» — целиком, все варианты разбивки выше:
25 103 + 1 418 + 16 869 = 43 390; 105 744 + 5 490 = 111 234. Не индексируются 89,8 %
корпуса (thinking/tool_use/file_changed/result/…), поэтому FTS-корпус ~132 тыс. записей —
на порядок меньше общего числа записей (1,3 млн / 132 тыс. ≈ 9,8×).

Проектный приёмочный ориентир (не обещание по текущим данным): 10 тыс. чатов,
1–5 млн индексируемых записей. Фактический searchable-корпус на порядок меньше:
~132 тыс. записей / ~2203 чата — FTS5 с запасом.

### Как снять замер

Числа раздела сняты этой командой (stdout скрипта — таблицы выше):

```bash
python3 - <<'PY'
# Профиль корпуса history.json: один проход по sessions.json +
# data/sessions/{ClaudeSessionId}/history.json. Без внешних зависимостей.
import json, os, math, sys

data = sys.argv[1] if len(sys.argv) > 1 else "/srv/ccs/data"
with open(os.path.join(data, "sessions.json"), encoding="utf-8") as f:
    sessions = json.load(f)

missing = empty = broken = 0
total_records = 0
sizes, per_chat, kinds = [], [], {}
um_plain = um_sysdir = um_staff = 0
text_main = text_sub = 0
errors = 0

for s in sessions:
    key = (s or {}).get("ClaudeSessionId")
    path = os.path.join(data, "sessions", str(key), "history.json") if key else None
    if not path or not os.path.exists(path):
        missing += 1
        continue
    size = os.path.getsize(path)
    if size == 0:
        empty += 1
        continue
    try:
        with open(path, encoding="utf-8") as f:
            h = json.load(f)
    except Exception:
        broken += 1
        continue
    if not isinstance(h, list):
        broken += 1
        continue
    sizes.append(size)
    per_chat.append(len(h))
    total_records += len(h)
    for r in h:
        k = r.get("kind") if isinstance(r, dict) else None
        if k is None:
            kinds["(без kind)"] = kinds.get("(без kind)", 0) + 1
        else:
            kinds[k] = kinds.get(k, 0) + 1
        if k == "user_message":
            if r.get("staffNote") is not None:
                um_staff += 1
            elif r.get("systemDirective") is True:
                um_sysdir += 1
            else:
                um_plain += 1
        elif k == "text":
            if r.get("parentToolUseId") is not None:
                text_sub += 1
            else:
                text_main += 1
        elif k == "error":
            errors += 1

def pctile(vals, p):
    if not vals:
        return 0
    s = sorted(vals)
    return s[max(0, math.ceil(p / 100 * len(s)) - 1)]

readable = len(sizes)
searchable = um_plain + text_main + errors

def fmt(n):
    return f"{n:,}".replace(",", " ")

print(f"Чатов в sessions.json: {fmt(len(sessions))}")
print(f"history.json отсутствует / пуст (0 байт) / битый JSON: {missing} / {empty} / {broken}")
print(f"Чатов с читаемой history: {fmt(readable)}")
print(f"Всего записей history: {fmt(total_records)}")
print(f"Размер history.json p50/p90/p99/max, MiB: "
      f"{pctile(sizes,50)/1048576:.2f} / {pctile(sizes,90)/1048576:.2f} / {pctile(sizes,99)/1048576:.2f} / {max(sizes)/1048576:.2f}")
print(f"Суммарный объём history.json: {sum(sizes)/1073741824:.2f} ГБ")
print(f"Записей на чат p50/p90/p99/max: "
      f"{fmt(pctile(per_chat,50))} / {fmt(pctile(per_chat,90))} / {fmt(pctile(per_chat,99))} / {fmt(max(per_chat))}")
print(f"user_message обычные: {fmt(um_plain)}")
print(f"user_message systemDirective: {fmt(um_sysdir)}")
print(f"user_message staffNote: {fmt(um_staff)}")
print(f"text без parentToolUseId: {fmt(text_main)}")
print(f"text с parentToolUseId (сабагент, не индексируем): {fmt(text_sub)}")
print(f"error: {fmt(errors)}")
print(f"Searchable = user_message обычные + text без сабагента + error: {fmt(searchable)} "
      f"({searchable/total_records*100:.1f} %)")
print("kind-профиль:")
for k, c in sorted(kinds.items(), key=lambda kv: -kv[1]):
    print(f"  {k}: {fmt(c)} ({c/total_records*100:.1f} %)")
PY
```

## Контракт REST `GET /api/chats/search` (CS-4, реализован)

`[Authorize]`, владелец только из JWT `sub`; Cache-Control: no-store. Ручка —
`ChatSearchController` в сборке вертикали (ApplicationPart), 503 `search_unavailable`
при выключенной подсистеме; rate-limit `chat-search` по `sub` (120/мин, ≤2 одновременно),
таймаут запроса 2 с.

### q

- обязателен логически: пустой → пустой ответ без обращения к FTS;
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

- `complete=false` — пока идёт первичный догон, есть ошибки индексации, достигнут
  candidate cap или страница усечена `limit`/есть `nextCursor`: частичность никогда не
  маскируется под полный пустой результат (title-ветка при этом полна, если все её
  совпадения на странице);
- `indexState` — состояние индекса на момент ответа (`ready` / indexing / degraded);
- `contentSearched=false` — content-ветка не применялась: q короче двух Unicode-символов,
  ответ — честный title-only. Недоступный SQL — отдельный 503 `search_unavailable`;
- `nextCursor` — opaque продолжение (fingerprint user/q/scope/archive + смещение в общем
  ordering; weak consistency при живом индексе) или null.
- Чужой/несуществующий projectId → 404; ошибки запроса → 400 `invalid_query` /
  `cursor_mismatch`; перегрузка → 429 + `Retry-After`; SQL недоступен → 503
  `search_unavailable`. Клиенты показывают честный title-only fallback.

## Швы и границы (ADR-014)

- Вертикаль — ProjectReference (не DynamicModule) по модели Plugins: контроллер CS-4
  в сборке вертикали автоматически попадает в MVC (ApplicationPart), при выключении
  отвечает честным 503 `search_unavailable`, а не случайным 404.
- Швы в Core (`ClaudeHomeServer.Services.ChatSearch` — namespace делят Core-швы и
  вертикаль, как у Plugins): `IChatSearchSource` (Main-адаптер делегирует
  SessionStore/ChatHistoryService) и `IChatSearchChangeSink` (реализация — вертикаль;
  подключение в ChatHistoryService — CS-3, опциональной зависимостью, вызов — enqueue
  строкового ключа без SQLite/файла/await в hot path записи).
- `BackupSchema.Version` не меняется: индекс — производный, вне бэкапа (корень
  `chat-search/` исключён в `BackupPaths`, включая `-wal`/`-shm` — CS-4), после restore
  пересобирается.

## Проверка CS-1

- `mcp__dev__build backend/ClaudeHomeServer.slnx` — 0 ошибок (ChatSearch в решении,
  ссылки только Core + Microsoft.Data.Sqlite).
- `run_tests Guards.Tests filter~SubsystemBoundary` — 50/50; `SubsystemDisableMatrix` —
  36 passed / 14 skipped (KnownViolations), строка chat-search зелёная.
- `run_tests Tests filter~ChatSearch` — 6/6: gate при Enabled=true/false (Register не
  вызывается при false, шов безусловен), адаптер (ListAll/Stamp/ReadTolerant + guard).

## Проверка CS-4

- `run_tests ChatSearch.Tests` — 116/116; из них `ChatSearchControllerTests` 19/19:
  владелец/участник/посторонний, private, отзыв/добавление членства, рубильник общих
  проектов, orphan, пустой actor, 400/404/cursor, title→content ranking, одна строка на
  чат, candidate cap → `complete=false`, q=1 символ без FTS; отдельные классы —
  429 + `Retry-After` и 503 `search_unavailable` при выключенной подсистеме.
- Мутация «снять проверку `IProjectAccess.ResolveSession` в visible-set»
  (`ChatSearchService.VisibleSessions`) красит `Чужой_личный_чат_не_отдаётся`;
  откат — зелёный.
- `run_tests Tests filter~ChatSearch|BackupPathsTests|SubsystemDisableMatrix` — зелёные
  (включая `chat-search/index.db`, `-wal`, `-shm` → `ShouldInclude=false` и
  `SkeletonKeys` без `chat-search`); `Guards.Tests` — HostCategory 2/2,
  HostPerClassRatchet 4/4, SubsystemBoundary 50/50. `BackupSchema.Version` не менялся.

## Клиент CLI (JSVision, CS-6)

Поиск живёт в `cli/src/tui/jsvision/search.ts`: `SearchSession` (состояние, debounce,
epoch+abort) и `SearchRows` (список с подчёркиванием ровно на совпавшем сегменте).
Dialog собирает `app.ts`; транспорт — `ApiClient.searchChats` с JWT, поэтому честные
признаки ответа (`complete`, `contentSearched`) доходят до футера без подмены.
`indexState` кодом CLI не читается: неполноту выдачи футеру несёт `complete` (он
становится false и при догоне индекса), а само состояние индекса ничего пользовательского
экрана не добавляет. Слой — язык JSVision (Dialog/Input/сигналы/роли темы), старые
примитивы не тянутся.

- `Ctrl+K` — окно поиска в текущем охвате; пока сеть молчит, показан мгновенный
  title-fallback из `CatalogStore`, футер честно говорит «по названиям».
- `Ctrl+G` — охват «текущий проект/Личное ↔ все проекты»: внутри окна перезапрашивает
  выдачу, вне окна задаёт охват следующего `Ctrl+K` (выбор переживает закрытие).
- `PgUp/PgDn` — страницы выдачи; `PgDn` на последней загруженной строке догружает
  страницу по `nextCursor`, выбор переходит на первую новую строку.
- `↑/↓` — выбор (фокус остаётся в поле ввода), `Enter` — открыть, `Esc` — закрыть;
  `Ctrl+F` остаётся локальным фильтром списка и в сеть не ходит.
- Поздние ответы и ошибки прежних запросов отбрасываются по epoch и abort —
  `SearchEpoch_LateResponseIgnored` краснеет при снятии любой из двух защит.

Проверка: `npm run build`, `typecheck`, `lint`, `test` в `cli/` — код 0; тест
`cli/test/tui-jsvision-search.test.ts` покрывает клавиши, клик и колесо (один выбор,
догрузка по краю), потолок меты строки, футер, подчёркивание, отмену запроса и гонку
поздних ответов.
