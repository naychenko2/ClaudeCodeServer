# Spend Analytics v2 — API-контракт бэкенда

Бэкенд фичи «Аналитика использования токенов v2» (спека
`.omc/specs/deep-interview-token-spend-analytics-v2.md`, прототип
`docs/design/mockups/spend-analytics-v2-prototype.html`). Метрика — токены; стоимость $
собирается в данных про запас, но API на экраны её не отдаёт.

## Общее

- Все эндпоинты под `[Authorize]`. База: `/api/spend`.
- **Роли**: не-админ видит только своё — `scope=all`, фильтр `user` с чужим id и разрез
  `user` возвращают **403**. Админ с `scope=all` видит всех (цифры и названия; содержимое
  сообщений не существует в хранилище by design).
- **Период**: `from`/`to` в `yyyy-MM-dd` (UTC-дни), дефолт — последние 30 дней.
- **Фильтры** (все опциональны, значения — id): `user`, `project`, `chat` (id сессии),
  `task`, `persona`, `provider`, `model`, `source`. Пустая строка `""` — узел «без значения»
  (вне проектов / фоновые вызовы без чата / без персоны / модель по умолчанию).
- **Источники** (`source`): `chat-turn` (ходы чатов/задач), `one-shot` (фоновые вызовы),
  `fal` (генерации fal.ai — токенов нет, счётчик `generations`), `free` (бесплатные модели:
  ollama, openrouter-direct, модели `*:free`; токены есть, стоимость 0).
- **Гибридная глубина**: детальные записи ходов — последние `Spend:DetailDays` дней
  (конфиг, дефолт 30), старше — только дневные агрегаты. Границу отдают `detailDays` +
  `windowStart` в обзоре и флаги `aggregated` (день) / `hasDetail` (узел).
- Токены везде объектом: `{ input, output, cacheRead, cacheCreation, total }`.

## Режим токенов

Мера веса токенов — параметр чтения `tokens` у четырёх ручек раздела. Без параметра —
`full`: прежние числа (обратная совместимость). Допустимы `tokens=full` и
`tokens=effective`; любое другое значение, включая пустое, — `400` с телом
`{ "error": "Неизвестный режим токенов: X" }`, а не тихий полный режим: опечатка не
должна молча менять цифры.

**Формула** (одна на весь продукт — Core `SpendTokenWeight`):

| Режим | Вес строки |
|---|---|
| `full` | `input + output + cacheRead + cacheCreation` |
| `effective` | `input + output + cacheCreation` — чтение кэша весит 0 |

В `effective` компонента `cacheRead` в ответе равна 0, `total` — сумма компонент. Сумма
компонент равна `total` в обоих режимах, поэтому арифметика фронта (доли, стеки,
проценты) работает без знания формулы. Отрицательные токены (сбой CLI) клампятся в 0 по
каждой компоненте на входе: эффективный вес никогда не превышает полный.

| Ручка | `tokens` | Что зависит от режима |
|---|---|---|
| `GET /api/spend/overview` | да | `totals`, `byDay[].total/bySource/byTier`, `cards[].tokens` и порядок, `topTurns[].tokens` и порядок |
| `GET /api/spend/pivot` | да | `nodes[].tokens` и порядок |
| `GET /api/spend/turns` | да | `items[].tokens` и порядок при `sort=tokens` |
| `GET /api/spend/turns/{id}` | да | `turn.tokens`, `neighbors[].total` |
| `GET /api/spend/widget` | нет | всегда полные |
| `GET /api/spend/sessions/{id}/badge` | нет | всегда полные |
| `GET /api/spend/tasks/{id}/prompt` | нет | не расход (символы промпта) |
| `GET /api/spend/answer-speed` | нет | диагностика, полный вес |

Форма ответа от режима не меняется ни на одно поле. Пример `totals` при
`tokens=effective`:

```jsonc
{ "input": 1000, "output": 200, "cacheRead": 0, "cacheCreation": 500, "total": 1700 }
```

те же данные при `tokens=full` дали бы `"cacheRead": 40000, "total": 41700`.

Не зависят от режима ни в каком виде: деньги (стоимость, ₽, кредиты), генерации
fal/glif, число ходов (`turns`), периоды и окно детализации, гейт доступа, ценовые
классы.

**Где считается.** Режим применяется на чтении, в одной точке: `SpendFilter.TokenMode`
едет в вызов аналитики, а сервис проецирует каждую детальную запись и каждую дневную
агрегатную строку через `SpendTokenWeight.Project`; сортировки `topTurns`,
`turns?sort=tokens` и соседей паспорта — по тому же весу. Хранилище расхода не меняется:
эффективные значения не материализуются, миграции и инкремента `BackupSchema.Version`
нет.

**Хранение выбора.** Выбор пользователя лежит в профиле: `User.SpendTokenMode`
(`null` = `full`). `GET /api/auth/me` отдаёт нормализованный `spendTokenMode`;
`PUT /api/auth/spend-token-mode` с телом `{ "mode": "full"|"effective" }` меняет только
свой профиль (id из токена) и возвращает фактически сохранённое значение
`{ "spendTokenMode": … }`; неизвестное значение — 400, профиль не тронут. Аналитические
ручки профиль **не читают**: режим передаётся явно параметром — эндпоинты остаются
stateless, и ключ offline-кэша (URL) не расходится с фактическим режимом.

**Вне раздела — всегда полные** (граница фичи, не настройка): виджет «Домой», бейдж чата,
расход фичи/задачи (`ISpendFeatureReader`), «Скорость ответа» и планы провайдеров
(квоты и остатки LLM-вертикали). Режим до планов не доезжает: они читают сырые данные
через `ISpendProviderReader` и суммируют полную формулу токенов
(`ProviderPlanService.cs:516`), поэтому всегда полные.

Инварианты И1–И12 и их сторож-тесты — на фичевой странице
[spend-token-modes.md](../features/spend-token-modes.md).

## GET /api/spend/overview

Параметры: `from`, `to`, `scope=mine|all`, фильтры.

```jsonc
{
  "from": "2026-06-26", "to": "2026-07-25",
  "detailDays": 30, "windowStart": "2026-06-26",   // первый день детального окна
  "allUsers": false,                                // режим admin-scope=all
  "totals": { "input": 1, "output": 2, "cacheRead": 3, "cacheCreation": 4, "total": 10 },
  "turns": 123, "falGenerations": 12,
  "byDay": [                                        // полный ряд дней from..to, с нулями
    { "date": "2026-07-25", "aggregated": false,    // true — день уже свёрнут (за окном)
      "total": 4567,
      "bySource": { "chat-turn": 4000, "one-shot": 500, "free": 67 }, // токены по источникам
      "falGenerations": 2 }
  ],
  "cards": {                                        // топ-8 строк на разрез, по total убыв.
    "users":    [ /* только при allUsers */ ],
    "projects": [ { "key": "id|\"\"", "name": "…|null", "meta": null,
                    "tokens": { }, "turns": 5, "falGenerations": 0 } ],
    "models":   [ ], "chats": [ /* meta: "chat"|"task" */ ], "personas": [ ],
    "sources":  [ ], "providers": [ ]
  },
  "topTurns": [ /* до 10 самых дорогих ходов окна, SpendTurnDto (см. turns) */ ]
}
```

`name: null` — сущность удалена (фронт показывает «удалено»); `key: ""` — узлы
«Вне проектов» / «Фоновые вызовы» / «Без персоны» / «Модель по умолчанию» (имена уже
подставлены в `name`). `users` c `key: ""` — «Система» (фоновые вызовы без владельца).

## GET /api/spend/pivot

Узлы ОДНОГО уровня pivot-дерева. Параметры: `groupBy` (обязателен, один из
`user|project|chat|task|persona|provider|model|source`), `from`, `to`, `scope`, фильтры.

Разрез `task` ортогонален `chat`: у задачи-исполнителя ровно один чат, поэтому цепочка
`task → chat` вырождена — пресет «По задачам» идёт `task → persona → turn`. Пустой ключ
разреза (`key: ""`) — «Вне задач» (обычные чаты и фоновые вызовы).

Раскрытие узла = следующий вызов: `groupBy` — следующий уровень цепочки пользователя,
плюс фильтр по значению раскрытого узла (например раскрыли проект «AI Home» на уровне
`chat` → `groupBy=chat&project=<id>`). Порядок уровней целиком на фронте — бэкенду
цепочка не нужна. Терминальный уровень «ход» — отдельный вызов `/turns` с теми же фильтрами.

```jsonc
{ "nodes": [
  { "key": "opus", "name": "opus", "meta": null,
    "tokens": { }, "turns": 42, "falGenerations": 0,
    "hasDetail": true }   // false — все данные узла из дневных агрегатов (🔒: ходы недоступны)
] }
```

## GET /api/spend/turns

Листья-ходы среза (существуют только в детальном окне). Параметры: период + фильтры +
`limit` (дефолт 50, максимум 500), `offset`, `sort=tokens|time` (дефолт tokens).

```jsonc
{
  "total": 234,            // всего ходов среза (для пагинации)
  "windowClamped": true,   // в периоде были свёрнутые дни — их ходы недоступны
  "items": [ {             // SpendTurnDto
    "id": "…", "timestamp": "2026-07-25T09:15:00Z",
    "ownerId": "u1", "userName": "andrey",
    "sessionId": "…", "chatName": "…", "projectId": "…", "projectName": "…",
    "taskId": null, "taskTitle": null, "personaId": null, "personaName": null,
    "provider": "claude", "model": "opus", "source": "chat-turn",
    "label": null,          // подпись one-shot действия (ключ каталога), endpoint fal или метка генерации: image-generation | image-generation: без картинок | image-generation: сумма уточняется
    "tokens": { }, "generations": 0, "durationMs": 42000,
    "own": true             // ход текущего пользователя → фронт показывает «Открыть чат»
  } ]
}
```

## GET /api/spend/turns/{id}

Паспорт хода. Свой ход — владельцу, чужой — только админу (404 в остальных случаях).

```jsonc
{
  "turn": { /* SpendTurnDto */ },
  "neighbors": [             // все ходы той же сессии в окне (для спарклайна), по времени
    { "id": "…", "timestamp": "…", "total": 4567 }
  ]
}
```

## GET /api/spend/tasks/{taskId}/prompt

Разбивка постановки задачи по секциям — из чего сложился промпт, отправленный исполнителю.
Показывается при раскрытии узла разреза «Задача». Владелец задачи или админ, иначе 403;
задача не найдена — 404.

**Только размеры в символах.** Ни текста постановки, ни описания задачи, ни заметок из базы
знаний здесь нет и быть не может — стор (`data/spend/task-prompts.jsonl`) хранит исключительно
числа (инвариант `TaskPromptMetricsStore`, под тестом-сторожем). Файл в облачный бэкап
не едет: это наблюдение, а не настройка.

Пустой `runs` — задача запускалась до появления учёта: не ошибка, блок разбивки просто
не показывается.

```jsonc
{ "runs": [                      // новые сверху; несколько записей = несколько запусков
  { "at": "2026-08-09T10:00:00Z", "taskId": "…", "ownerId": "…",
    "projectId": "…", "sessionId": "…", "personaId": "…",
    "totalChars": 1283,          // весь промпт постановки + блок заметок
    "totalTokensEst": 320,       // грубая оценка chars/4: занижает на кириллице,
                                 // для абсолютных токенов брать SpendStore
    "task": 55, "expected": 0, "tools": 0, "rules": 787, "restrictions": 0,
    "delegation": 252, "omo": 0, "context": 31, "notes": 0 }
] }
```

## GET /api/spend/widget

Виджет «Домой», всегда текущий пользователь.

```jsonc
{
  "today": { /* tokens */ }, "week": { /* tokens за 7 дней */ },
  "todayTurns": 5, "weekTurns": 40, "weekFalGenerations": 3,
  "byDay": [ /* 7 дней, формат byDay обзора */ ]
}
```

## GET /api/spend/sessions/{sessionId}/badge

Бейдж чата (обновлять по `result`-событию хода). Владелец сессии или админ, иначе 403.

```jsonc
{
  "sessionId": "…",
  "total": { /* tokens за всю жизнь чата: детали + агрегаты */ },
  "turns": 87,
  "lastTurn": { /* SpendTurnDto последнего хода в окне | null */ }
}
```

## Сбор данных (для понимания семантики)

- **Ходы чатов**: запись на `result` каждого хода (SessionManager). Модель — фактическая
  доминирующая из `modelUsage` result'а (субагенты могли считать другой), фолбэк — модель
  сессии. Провайдер: подписки `sub-*` нормализуются в `claude`.
- **One-shot**: OneShotClaudeRunner теперь всегда просит `--output-format json` — usage
  есть у каждого фонового вызова; `label` = ключ действия каталога (через CheapTextRunner).
  Владелец — `ownerId` вызова, без него — «Система» (`ownerId: ""`).
- **fal.ai**: запись в момент резолва стоимости billing-events (счётчик `generations=1`,
  model/label = endpoint). Токенов нет.
- **Бесплатные**: Ollama (`prompt_eval_count`/`eval_count`) и OpenRouter-direct (`usage`
  ответа) пишут токены с cost 0; модели `*:free` через CLI также классифицируются `free`.
- **Backfill**: разовый импорт при первом старте из `data/sessions/*/history.json`
  (маркер `data/spend/backfill.done`). У сохранённых result'ов нет отметки времени —
  ходы сессии распределяются равномерно между `CreatedAt` и `UpdatedAt` сессии
  (по дням это правдоподобно; точная минута старых ходов не гарантируется).
- **Хранилище**: `data/spend/turns-YYYY-MM-DD.jsonl` (детали) + `data/spend/daily.json`
  (дневные агрегаты по полному составному ключу разрезов). Rollup — фоновый сервис
  (при старте и раз в час). День живёт либо в деталях, либо в агрегатах — двойного счёта нет.
- **Инициатор (`SpendRecord.Initiator`) зависит от транспорта MCP.** Асимметрия есть у обоих
  путей, где агент тратит на картинку: автоаватар `personas_create` и `personas_generate_avatar`.
  HTTP-тулсет (`PersonasToolset.cs:218` и `:489`) не знает, кто начал ход, и пишет `agent`
  всегда. Stdio-путь (`mcp/personas-server/index.js:832` и `:989` → REST `POST /api/personas` и
  `avatar/generate`, обе точки зовут `PersonasController.CallerSpendAttribution`) определяет
  инициатора по началу хода (защёлка `TurnFromHuman`): в ходе, начатом человеком, получится
  `human`. Это свойство транспорта, а не недоработка метода: одна и та же операция агента в
  человеческом ходе даёт `human` через stdio и `agent` через HTTP — решение дефекта `2e7f094f`,
  не баг. Аналитика поле сейчас не читает; когда появится разрез «человек/агент», срез по
  картинкам надо строить с оглядкой на эту асимметрию.
