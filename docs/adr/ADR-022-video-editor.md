# ADR-022: Модуль «Видео» — сцены и фильм

- **Статус:** принят; панель «Видео» и фокус сцены/фильма как отдельный выбор **заменены [ADR-023](ADR-023-turn-context.md)** (виды `video-scene`/`video-film` строки контекста); реализация по блокам (1 — модуль и сцены, 2 — фильм и швы, 3 — агент, 4–5 — фронт).
  Ветка `feat/video-editor`, дата 2026-10-02
- **Основа:** архитектурный разрез Александра (задача `36c085f0`), макет
  [video-editor-v7](../mockups/video-editor-v7-proposal.md), [ADR-021](ADR-021-audio-editor-and-generation-panel.md)
  (каркас панели и образец вертикали), [ADR-014](ADR-014-internal-subsystems.md) (подсистемы, сторожа границ),
  [ADR-016](ADR-016-local-projects.md) (локальные проекты)

## Контекст

Андрей запускает редактор видео по макету v7. **Сцена** — один клип между кадром A и кадром B, у сцены есть
версии клипа; готовая сцена — самостоятельный mp4 в проекте. **Фильм** — список сцен со склейками (встык /
наплыв / затемнение) и музыкой, собирается без ИИ в `film.mp4`. Кадры — картинки редактора «Картинки»,
музыка — из редактора «Звук». Агент работает по сценам и может сам сохранять сцену и фильм в проект.

## Решения Андрея (входят в ADR)

1. Редактор называется **«Видео»**, ключ панели `videoEditor`, панель эфира переименована в **«Эфир»**.
   Namespace `ClaudeHomeServer.Services.VideoEditor`.
2. **Потолка трат агента нет.** Остаются правило «после сцены — спроси, подряд — только по „сними все“» в блоке
   хвоста хода, `Initiator = Agent` у трат и счётчик «Потрачено на фильм» как отображение.
3. Модуль пишет в проект только в `video/**` и `music/**`, включая кадры из «Картинок»
   (`video/<фильм>/кадры/`) и сочинённый трек (`music/`). Перезаписи нет, кроме `.film` под ревизией.
4. `.film` хранит снимок сцен (текст, кадры, модель) в формате §2.
5. Новый файл сцены сам встаёт в фильм с точкой «обновлена». Музыкой фильма становится первый готовый вариант.
   ~~local в личном чате в v1 закрыт.~~ **С 13.11 открыт** (см. «Снятие запрета на local в личной области»).
6. Тихие строки ленты: у человека «Вы сохранили/собрали/поправили …», у агента — тот же глагол без слова «Claude»
   («Сохранил/Собрал/Поправил …»): лицо даёт метка «✦ Claude» на фронте. Тексты — `VideoFeedTexts`.

## Что показала сверка с кодом

| Факт | Следствие |
|---|---|
| Ключ панели `video` и подпись «Видео» заняты панелью эфиров; namespace `Services.Video` занят | Ключ `videoEditor`, namespace `Services.VideoEditor`; эфир в рельсе — «Эфир» |
| Облачного видео в C# нет: у fal и Higgsfield только картинки и звук | Драйверы пишутся с нуля по образцу `FalAudioEngine` и `HiggsfieldAudioEngine` |
| Higgsfield умеет «кадр A → кадр B»: у многих моделей `models_explore type:video` есть роли `start_image` и `end_image` | Каталог Higgsfield собирается по ролям из живого ответа |
| Шва к local-media для видео нет, `LocalMediaService` — конкретный класс Images; шаблон `ImageToVideo` с `last_frame` есть | Новый шов `ILocalVideoMedia` в Core |
| ffmpeg зовёт только бэкенд на хосте и работает с `byte[]` | Для сборки — свой файловый `IVideoDsp` (блок 2) |
| «Новая версия картинки» — внутренние C#-события ImageEditor, наружу только SignalR | Связь кадров — шов и хаб событий в Core (блок 2) |
| `BackupSchema.Version = 9`, рабочие папки редакторов исключены константами Core | Видео — та же схема, версия остаётся 9 |

## Решение

### 1. Сборки и слои

Новая вертикаль — **динамический модуль `ClaudeHomeServer.VideoEditor`** по форме AudioEditor. Расширять Images,
ImageEditor или AudioEditor не стоит: у видео свои объекты (сцена, фильм), свой запуск (съёмка, сборка) и своё
отличие в правах — агент сохраняет.

- Namespace-корень `ClaudeHomeServer.Services.VideoEditor`, подсистема `VideoEditorSubsystem` (Key `videoeditor`),
  флаг `video-editor` (`Default: false`).
- Main ссылается с `ReferenceOutputAssembly="false"`, две цели копирования (`Build` и `Publish`) в
  `modules/video-editor/`, запись `DynamicModules[videoeditor]` в `appsettings.json`. Ссылка только на Core,
  своих пакетов нет.
- Папки: `Controllers/` (проектные и личные ручки, общее тело `VideoEditorEndpoints`, гейт `VideoEditScopeGate`),
  `Scenes/` (нити, фокус, жизненный цикл, восстановление), `Jobs/` (исполнитель съёмки), `Engines/`
  (`local`, `fal`, `higgsfield`), `Catalog/`, `Prefs/`, `Contracts/`; позже `Films/`, `Assembly/` (блок 2),
  `Mcp/`, `Chats/` (блок 3).
- Тесты — `ClaudeHomeServer.VideoEditor.Tests`; ручки, отключаемость и сторожа — в `ClaudeHomeServer.Tests`.

```mermaid
flowchart TD
  subgraph VE["ClaudeHomeServer.VideoEditor"]
    SC["Scenes · Jobs · Engines"]
    FI["Films · сборка (блок 2)"]
    MC["Mcp · Chats (блок 3)"]
  end
  subgraph Core["Core (спина)"]
    MD["Services.Media: ILocalVideoMedia, IVideoDsp ..."]
    CMP["ISpendCollector, IChatFeed, HiggsfieldMcpClient, SafeMediaDownloader"]
  end
  IMG["Images: LocalVideoMediaAdapter, FfmpegVideoDsp"]
  VE --> Core
  IMG -->|реализует| MD
```

### 2. Модель данных и хранилища

**Область — `VideoEditScope.Of`**: единственная точка сопоставления «чат ↔ область». У проекта это id проекта,
у личного чата — константа `personal` на владельца. У личной области `Project == null`; всё, что читает диск
проекта (фильмы, сохранение, файлы-кадры, local), отказывает до `RootPath`.

| Что | Где | Бэкап |
|---|---|---|
| Нить сцены и фокус чата | `data/video-threads/{owner}/{session}.json`, ревизия на запись, `409` со свежим состоянием | да |
| Версии клипа — mp4 вариантов | рабочая папка `data/video-editor/{owner}/{job}/` | нет (`VideoEditorPaths.WorkspaceDirName`, строка в `BackupPaths`, тест) |
| Выбор человека (поставщик, модель, длительность, число) | `data/video-editor-prefs/{owner}/{scope}.json` | да |
| Описание фильма | файл проекта `video/<фильм>/<фильм>.film` | нет, это файл проекта |
| Траты по сценам фильма, пометки «✦ Claude» | `data/video-films/{owner}/{projectId}/{filmKey}.json` (блок 2) | да |

`BackupSchema.Version` остаётся 9: всё аддитивно.

**Кадр** — `image{threadId, versionId, follow}` (нить редактора картинок) или `file{path}` (картинка проекта; в
личном чате — загруженная в рабочую папку). **Версия клипа** несёт поставщика, модель, длительность, размер,
звук, лицензию, цену в своей валюте, `initiator` и снимок входов, по которому считается «кадр/текст изменён
после съёмки». Карточки ленты — `module_record` с `module: "videoeditor"`; жизненный цикл нити — на
`session/deleted` и `session/branched`.

**Волна правок после приёмки (2026-10-03).** «Устарел» — признак фильма целиком: `FilmStateDto.stale` (тот же
`FilmStaleness.IsStale`, что и `FilmSummaryDto.stale`). **Новый фильм — отдельная операция** `POST films`
(`FilmCreateRequest`), а не «первый патч по несуществующему пути»: патч всегда идёт под ревизией существующего файла, а
создание — `CreateNew` (занятое имя — `name_taken`, чужой фильм не затирается). Кадр личного чата отдаётся
`GET frames/{name}`, человеческое имя файла лежит рядом (`{id}.name`) и едет в `FrameRef.fileName`.

**Строка правки фильма в ленте.** Текст человеческий («Вы переставили сцены», «Вы поменяли склейку 1 → 2 на наплыв»,
«Вы подрезали сцену 1», «Вы добавили сцену 3», «Вы поставили музыку «тема»»; у агента то же без «Вы»). Обновляемой
записи в ленте нет: история пишется только вперёд, живая пара `module_record` — только добавление, а ради неё
пришлось бы менять Core и полиморфизм ленты на фронте. Поэтому серия частых правок одного фильма одним инициатором в
одном чате копится в `FilmPatchFeed` и пишется **одной строкой после серии** — когда человек затих на 5 с, но не
позже 60 с от первой правки («Вы поправили фильм: переставили сцены, подрезали сцену 1»); остаток при остановке
сервера дописывается. Цена: строка появляется с задержкой до 5 с после последней правки, а не мгновенно.

**Формат `.film`** — JSON с версией схемы, ссылается на **файлы**, не на нити. `items[].scene` — снимок сцены
для «Сценария» и «Переснять» из чата, где этой сцены нет. `builds[].sourceHash` — хеш сборки: признаки «устарел»
и «● обновлена» вычисляются из него. `cuts.length == items.length − 1`, иначе файл невалиден; неизвестная
`schema` — только чтение. Пометки «✦ Claude» и деньги в git не едут.

### 3. Швы между вертикалями

Все швы лежат в Core, namespace `Services.Media`. Параметры конструкторов модуля от отключаемых вертикалей —
только nullable.

| Связь | Шов | Реализация |
|---|---|---|
| Видео → local-media | **`ILocalVideoMedia`**: `Configured`, `Available`, `QueueLengthAsync`, `EtaSeconds`, `SubmitAsync`, `PollAsync`, `CancelAsync` | `LocalVideoMediaAdapter` в Images, напрямую в `ComfyClient` с шаблоном `ImageToVideo` (`last_frame`), **мимо `LocalMediaCollector`**; белые списки, лимиты и ETA — статикой из `LocalMediaService` |
| Видео → fal | шва нет, драйвер в модуле | `FalVideoEngine`: `queue.fal.run`, цена из `models/pricing` (единица — секунда), граница задачи ~20 мин, скачивание через `SafeMediaDownloader` с `VideoMaxBytes` (~300 МБ) |
| Видео → Higgsfield | Core `HiggsfieldMcpClient` + `IHiggsfieldAccess` | `HiggsfieldVideoEngine`: `get_cost` → `generate_video` (`params`, `use_unlim: false`, `medias` с ролями `start_image`/`end_image`) → `jobs_wait`; каталог — живой `models_explore type:video`, кеш 30 мин; повтор — только до создания задания |
| Видео ↔ Картинки, Звук, ffmpeg | `IImageFrameSource`, `IAudioTrackSource`, `IMediaEvents`, `IVideoDsp` | блок 2 |

Видео никогда не читает `data/image-threads` и `data/audio-threads` напрямую.

### 4. Сборка фильма (блок 2)

ffmpeg на хосте, всегда перекодирование; запуск `Heavy` под единым `BuildConcurrencyGate`; CPU, не GPU;
итог — `CreateNew` `film.mp4` → `film.v2.mp4`. Подробности блока — в его комментариях и CLAUDE.md модуля.

**Шов `IVideoDsp` — файловый** (клипы весят сотни МБ, `byte[]` не годится): `ProbeAsync`, `FilmstripAsync`,
`LastFrameAsync`, `AssembleAsync(FilmPlan, outPath, progress, ct)`; реализация `FfmpegVideoDsp` в Images, общий
`Detect` с `FfmpegAudioDsp`. План сборки: `trim` → `scale`+`pad` под общий размер → `fps` → `format=yuv420p`;
клип без звука получает `anullsrc` его длины; склейки — `xfade`+`acrossfade` (наплыв), `fade` (затемнение через
чёрное), `concat` (встык); музыка — `volume`+`afade`+`amix` без нормализации; выход `libx264 -preset veryfast`, `aac`,
`+faststart`, прогресс по `-progress pipe:1`. Наплыв и затемнение не длиннее половины меньшего соседа. Запись — во
временный файл рядом, переименование целой (`CreateNew`); отмена и отказ шва удаляют temp. Размер кадра — по
`aspect` (16:9 → 1280×720), частота 24.

**Слот и scope.** Спека сборки — `ProcessSpec { Heavy = true }`, слот единого `BuildConcurrencyGate.Instance`
берётся **до** старта процесса и держится до его выхода (внутри `FfmpegVideoDsp`, второго семафора нет); запуск —
`ILauncherFactory.Local` (системный local-запуск). Поверх слота — потолок модуля в `FilmBuildRegistry`: 1 сборка на
владельца, 2 на инстанс (ждущая слот считается). Лимиты: до 50 сцен, клип до 300 МБ, таймаут процесса
`VideoEditor:AssembleTimeoutMinutes` (20). Нет ffmpeg — `503 dsp_unavailable`; выключенная images сборку не
отнимает — шов регистрирует `Program.AddMediaDsp` вне её гейта (МД, R-МП, 11.12). Сборка пишет
трату с нулём (`Label` «сборка фильма», источник `free`, провайдер `ffmpeg`).

**Проверка (блок 2, 2026-10-02).** Системный local-запуск **уходит в `ccs-agents.slice`**: `LauncherFactory.Local` —
это `LocalProcessRunner.Instance`, а он при `Execution:Isolation:Enabled` оборачивает КАЖДЫЙ запуск (тяжёлый или
нет) в `systemd-run --user --scope --slice=… --property=MemoryMax=…`. Свидетельство: живой тест
`VideoAssembleIsolationTests` запускает настоящую `FfmpegVideoDsp.AssembleAsync` и читает `/proc/<pid>/cgroup` —
`…/user@1000.service/ccs.slice/ccs-isotest.slice/ccs-run-….scope`, слот гейта занят (`Available == 0`) всё время
работы и возвращается при отмене. Отдельный `Process.Start` с `MemoryMax` не понадобился; `MemoryHigh` не ставится
(разбор 2026-09-22). Оговорка: в `appsettings.json` изоляция по умолчанию выключена — на боевом инстансе она
включается в `appsettings.Local.json`, без неё сборка идёт процессом напрямую и держится только слотом гейта.
**ffmpeg на бою:** Марк проверил боевой Linux (задача `b4c5d5fe`): ffmpeg 8.0.1 с `libx264`, `aac`, `xfade`,
`acrossfade`, `amix`, пробное кодирование прошло — риск «нет ffmpeg» закрыт.

**Связи с соседями (блок 2).** `IMediaEvents` — in-memory хаб в Core (падение подписчика гасится и логируется);
`ImageEditor` и `AudioEditor` публикуют `ImageVersionAdded` / `AudioVersionAdded` ПОСЛЕ записи версии в нить, из
асинхронного пути исполнителя, а не из синхронного `Report` прогресса. «Видео» подписано через
`FilmMediaSubscriber`: кадр с `follow` переходит на новую версию нити (клип уже снят — «Кадр изменён — переснять»,
тихая строка в ленте и запись в журнал хода); нить «Сочинить под фильм…» запоминается у фильма, первая готовая
версия ложится в `music/<фильм>.mp3` (`CreateNew`, занятое — `.v2`) и в `.film`. Кадры читаются швом
`IImageFrameSource` (нить ищется среди чатов владельца по `threadId`: чат нити не обязан быть чатом сцены),
музыка — `IAudioTrackSource`. Хранилищ соседей модуль не читает: сторож `VideoModuleIsolationGuardTests`.

### 5. Агент (блок 3)

Тулсет `video-editor`, состав `tools/list` зависит только от сессии, флага и `VideoEditor:AgentLaunch`.
Делегированный ход — fail-closed. **Потолка трат агента нет** (решение Андрея): правило «после сцены — спроси,
подряд — только по „сними все“» держит блок хвоста хода; траты пишутся с `Initiator = Agent`; счётчик «Потрачено
на фильм» — отображение. Агент пишет в проект только в `video/**` и `music/**` и только `CreateNew`; единственный
файл, переписываемый на месте, — `.film` под ревизией.

**Трата** пишется при принятии задачи поставщиком, на владельца, в своей валюте (`CostUsd` fal, `CostCredits`
Higgsfield, 0 local), с `Initiator`. Сбой после принятия — минус; остановленное до принятия не списывается.
**Тихого перехода на другого поставщика нет**: отказ возвращает `RetryQuote`, запускает его только человек.

**Реализация блока 3 (2026-10-02).** Тулсет `Mcp/VideoEditorToolset` (11 инструментов), блок хвоста хода
`Chats/VideoEditorStateContributor` (ключ `video-editor-state`, `InTurnTail`, порядок 707), сервер `video-editor` в трёх
точках сборки `LlmSessionContext` (`BuildVideoEditorContext`), автодопуск — `Core/Services/VideoEditor/VideoEditorAgentTools`.
Решения, которых в §5 не было:

- **Операции над сценами вынесены в `VideoSceneService`** (`Scenes/`): проверки папки и кадров, запись нити, якорь сцены
  в ленте и рассылка раньше жили в контроллере. Ручка человека и инструмент агента зовут один метод — иначе «те же
  карточки» держались бы на честном слове. Ревизию агент не передаёт (`null` — без сверки), `.film` правит только под
  ревизией из `video_state`.
- **Тихие строки ленты в одном лице**: человек — «Вы сохранили / Вы запустили / Вы поправили …», агент — «Сохранил …»
  без слова «Claude» (лицо даёт метка на строке, решение Андрея №6).
- **Сервер в три точки, а не одну**: `StartNewSessionAsync` и обе ветки `EnsureProcessCoreAsync` (вне проекта и проект) —
  иначе после перезапуска процесса личный чат теряет сервер.
- **Ожидание съёмки — `video_wait` (2026-10-03, приёмка 2, M1).** Съёмка идёт минутами и дольше хода, а «сними все» обязано
  довести дело до «снято, сохранено, собрано»: агенту нечем было дождаться, и третью сцену он доснимал «по таймеру», а
  потом отвечал устаревшим «осталось 4 минуты». Выбран инструмент `video_wait(jobIds?, timeoutSeconds ≤ 15)` по образцу
  `local_jobs_wait` / `jobs_wait`: опрос задач каждые 0,5 с под потолком 15 с, ответ `allDone` + состояние задач; не готово —
  агент зовёт его снова циклом внутри хода. `jobIds` не указаны — все идущие съёмки чата; чужая задача неотличима от
  несуществующей. Только чтение: гейта делегированного хода нет, в автодопуске, в `ReadOnlyTools` не входит (без
  `AgentLaunch` съёмок нет и ждать нечего), в `tools/list` стоит всегда при `AgentLaunch` — состав от хода не зависит.
  Цена: один инструмент в составе (и строка в `AutoAllowTools`), каждый вызов — ход модели (токены кэша на ожидание
  минутной съёмки ≈ 4–8 вызовов); потолок 15 с выбран, чтобы вызов укладывался в таймаут MCP-клиента. Отвергнуто: ждать
  внутри `video_shoot` (держит ход до минут и рвётся таймаутом клиента), будить чат по событию завершения (`watch_start`
  держит один терминальный будильник на чат, а не цепочку «снял → сохранил → собрал»). Правило хвоста `PaceRule`:
  «Сними все» = снять оставшиеся, сохранить (`video_save_scene`) и собрать (`video_film_build`) без вопросов.
- **Состав `tools/list`**: одиннадцать при `VideoEditor:AgentLaunch` (по умолчанию), пять без него; в личном чате те же одиннадцать,
  фильмовые отвечают отказом на вызове. Сторож — `McpToolsetStabilityTests` (в том числе по исходнику: тело `ToolsFor`
  не читает фокус, сцены, нити и фильмы).
- **Матричный тест** `VideoEditorToolsetFeedParityTests`: каждый пишущий инструмент против настоящего контроллера
  модуля; мутация «инструмент пишет ленту сам» краснеет.
- **Приоритет `video_*`**: `local_*_to_video`, `generate_video` Higgsfield и fal не скрываются из состава — приоритет
  держит текст блока хвоста, а парную фразу в правиле «локальная модель по умолчанию» правит `LocalMediaDefaultContributor`
  (при доставленном сервере `video-editor` видео идёт через `video_shoot`, прямые генераторы — только по явной просьбе).

### 6. Инварианты и сторожа

| Инвариант | Что держит |
|---|---|
| Модуль ссылается только на Core | строка `VideoEditor` в `Boundaries` без дубля (число тестов растёт); `typeof(VideoEditorSubsystem).Assembly` в статических конструкторах трёх сторожей |
| Своих пакетов нет | `DynamicModulePackagesGuardTests` |
| Отключаемость: `DynamicModules[videoeditor].Enabled=false` и `Subsystems:VideoEditor:Enabled=false` — 404, не 500 | `VideoEditorDisabledTests` |
| Личная область: нет фильмов, нет проектных путей — отказ до `RootPath`; local с 13.11 пускается | тесты гейта |
| Локальный проект (ADR-016) отказывает через `ProjectCapabilities` | тест гейта, инлайнового `IsLocal` нет |
| Трата при принятии, на владельца, своя валюта, `Initiator` | тесты исполнителя |
| После рестарта бегущий запуск → `interrupted`, готовые версии на месте | `VideoThreadRecovery` + тест |
| `recordType` ленты не удаляются никогда | константы `VideoThreadRecordTypes` с комментарием |
| Контракты не расходятся с ADR | `VideoContractExamplesTests` (примеры ниже ↔ DTO, туда и обратно) |

### 7. Расхождения v7 с кодом каркаса

Пункт рельса эфира — «Эфир», редактор — «Видео», ключ `videoEditor`. Остальные расхождения (вкладки с явным
`tab`, `ExecutorList`, расширение `GenerationFoot`, `preset`/`returnTo`, `ByClaude`) — на стороне фронта,
блоки 4–5.

### 8. Нарезка на блоки

1. Модуль и сцены (бэкенд). 2. Фильм, сборка, швы (бэкенд). 3. Агент (бэкенд). 4. Каркас и соседи (фронт).
5. Фича «Видео» (фронт). Первый коммит блока 1 — этот ADR и `Contracts/`, чтобы остальные шли параллельно.

## Контракты

JSON ниже — единственное описание формы для фронта и тест `VideoContractExamplesTests`: каждый пример
десериализуется в тип из заголовка и сериализуется обратно в тот же JSON; в тесте перечислены все типы, у каждого
обязан быть пример. Переименовал поле в коде — тест краснеет. Строки заголовков `####` — имена C#-типов
(в скобках — вариант примера). Даты — UTC, `camelCase`, `null` не выводится. Правка после КТ-1 — отдельным
коммитом `refactor(videoEditor): контракт …` и строкой в доклад.

Маршруты (`VideoEditorRoutes`; `Price.Unit` — `usd` | `credits` | `free`): проектные `api/projects/{projectId}/video-editor/sessions/{sessionId}/…` и общие
`…/catalog`, `…/prefs`, `…/quote`, `…/jobs`; личные `api/video-editor/chats/{sessionId}/…`. Хвосты: `state`,
`scenes`, `scenes/focus`, `scenes/{sceneId}/settings|current|save`, `scenes/{sceneId}/versions/{versionId}/file`,
`films` (`GET` список, `POST` создать пустой фильм — `FilmCreateRequest` → 201 `FilmStateDto`, занятое имя — 409 `name_taken`), `films/state?path=`, `films/build?path=`; только личные — `frames/{name}` (`GET` байты кадра рабочей папки, `name` строго `<32 hex>.<png|jpg|webp>`, `Content-Type` по сигнатуре, чужой чат или файла нет — 404) и `frames/upload`
(`POST` multipart, поле `file`: png/jpg/webp по сигнатуре, до 20 МБ → `FrameRef` вида `file` с путём `frames/<id>.<ext>` и `fileName` — человеческим именем исходного файла
(лежит рядом с кадром, превью — `GET frames/<id>.<ext>`) в рабочей папке владельца; 404 — чужой чат, 400 — не картинка, 413 — больше лимита). В проектном чате кадр кладёт
фронт через `files/upload` в `video/<фильм>/кадры/`. Коды ошибок (`VideoEditorErrors`): `name_taken`,
`revision_conflict`, `dsp_unavailable`, `personal_scope_no_films`, ~~`local_unavailable_personal`~~ (убран 13.11),
`project_local_unsupported`, `outside_allowed_folders`, `film_invalid`, `film_schema_unsupported`, а также общие
`invalid_request`, `provider_unavailable`, `quote_not_found`, `too_many_jobs`, `heavy_busy`, `chat_not_found`,
`scene_not_found`, `version_not_found`, `job_not_found`, `file_not_found`, `frame_unavailable`.
События: `video_thread_changed`, `video_film_changed`, `video_prefs_changed`, `video_edit_progress|completed|failed`.
`recordType` ленты: `video_scene`, `video_launch_versions`, `video_saved`, `video_film_built`, `video_note`.

#### FrameRef (image)

```json
{ "kind": "image", "threadId": "t-1", "versionId": "v-3", "follow": true }
```

Необязательное `initiator` (`human` | `agent`) кладёт только `FilmFrameFollower`, когда кадр с `follow` перешёл на новую версию
нити: оно говорит, кто сделал версию. Фронт ставит «✦ Claude» на кадр только при `initiator: "agent"`.

#### FrameRef (file)

```json
{ "kind": "file", "path": "video/утро/кадры/кадр-3.png", "fileName": "кадр-а.png" }
```

#### VideoSceneSettingsDto

```json
{
  "frameA": { "kind": "image", "threadId": "t-1", "versionId": "v-3", "follow": true },
  "frameB": { "kind": "file", "path": "video/утро/кадры/кадр-3.png" },
  "text": "Камера медленно приближается к окну",
  "provider": "fal",
  "model": "veo-3.1",
  "durationSec": 8,
  "aspect": "16:9",
  "sound": true,
  "count": 2,
  "format": { "mode": "aspect", "aspect": "16:9", "tier": "high", "by": "human", "at": "2026-10-06T12:00:00Z" },
  "frameFit": { "anchor": "left" }
}
```

`format` — желание «Формата» ([ADR-025](ADR-025-media-format.md)); `aspect` остаётся зеркалом `format.aspect` (его пишут оба пути, читает `FilmSceneSaver`
и старый фронт). `frameFit.anchor` — рамка подрезки кадров A/B под формат сцены (`left | center | right | top | bottom`, не указан — по центру).

#### VideoClipVersionDto

```json
{
  "versionId": "ver-1",
  "number": 1,
  "jobId": "job-7",
  "variant": 0,
  "provider": "fal",
  "model": "veo-3.1",
  "durationSec": 8,
  "sizeBytes": 5242880,
  "hasSound": true,
  "license": "watermark",
  "cost": { "currency": "usd", "amount": 3.2 },
  "initiator": "human",
  "inputs": { "text": "Камера медленно приближается к окну", "frameA": "image:t-1:v-3", "frameB": "file:video/утро/кадры/кадр-3.png" },
  "createdAt": "2026-10-02T15:00:00Z",
  "width": 2528,
  "height": 1440
}
```

`width` и `height` — размер ролика, если драйвер его знает (local — всегда). Увеличение «Макс» local H3 не удалось (ошибка или отмена), версия — съёмка 768p как есть:
`"width": 1344, "height": 768, "upscaleError": "Увеличение до 1440p не удалось: ComfyUI завершил задачу ошибкой"` — поле `upscaleError` и есть пометка «увеличение не удалось». Если увеличение отменил человек, рядом `"upscaleCancelled": true` (текст `upscaleError` — «Увеличение отменено»);
у сбоя поля нет. Клиент различает «отменено» и «не удалось» по `upscaleCancelled`, а не по тексту. «Повторить увеличение» принимает версию с любым `upscaleError`.

#### VideoLaunchDto

```json
{
  "jobId": "job-7",
  "at": "2026-10-02T15:00:00Z",
  "status": "interrupted",
  "interrupted": true,
  "initiator": "agent",
  "provider": "higgsfield",
  "model": "kling3_0",
  "count": 2,
  "prompt": "Камера медленно приближается к окну",
  "license": "CC BY-NC",
  "error": "Сервер перезапущен"
}
```

#### VideoSceneStaleDto

```json
{ "text": false, "frameA": true, "frameB": false, "versionId": "ver-1" }
```

#### VideoFocusDto

```json
{ "sceneId": "scene-1", "filmPath": "video/утро/утро.film" }
```

#### VideoPrefsDto

```json
{ "provider": "fal", "model": "veo-3.1", "durationSec": 8, "aspect": "16:9", "sound": false, "count": 1, "format": { "mode": "aspect", "aspect": "16:9", "tier": "standard", "by": "agent", "at": "2026-10-06T12:00:00Z" } }
```

#### VideoCatalogDto

```json
{
  "providers": [
    {
      "key": "fal",
      "label": "fal.ai",
      "priceUnit": "usd",
      "available": false,
      "reason": "Нет ключа fal",
      "models": [
        { "id": "veo-3.1", "label": "Veo 3.1", "durations": [4, 6, 8], "aspects": ["16:9", "9:16"], "sound": true, "lastFrame": true, "license": "watermark",
          "format": {
            "modelLabel": "Veo 3.1", "aspects": ["16:9", "9:16"],
            "tiers": [
              { "tier": "standard", "label": "720p", "sizes": { "16:9": { "w": 1280, "h": 720 }, "9:16": { "w": 720, "h": 1280 } }, "wireValue": "720p", "priceFactor": 1 },
              { "tier": "high", "label": "1080p", "sizes": { "16:9": { "w": 1920, "h": 1080 }, "9:16": { "w": 1080, "h": 1920 } }, "wireValue": "1080p", "priceFactor": 1 }
            ],
            "wireParam": "resolution"
          } }
      ]
    },
    {
      "key": "local",
      "label": "Локальные модели",
      "priceUnit": "free",
      "available": true,
      "models": [
        { "id": "sana-video-2.5", "label": "SANA-Video 2.5", "durations": [5], "aspects": ["16:9"], "sound": true, "lastFrame": false,
          "experimental": true, "textOnly": true }
      ]
    }
  ],
  "autoModelId": "auto",
  "maxCount": 4,
  "autoProviders": ["local", "fal", "higgsfield"]
}
```

`textOnly` — модель снимает только по тексту: кадры A и B не принимает. Признак стоит у моделей, не берущих кадр;
у остальных поле не пишется — формат старых записей каталога не меняется.

#### VideoSceneDto

```json
{
  "sceneId": "scene-1",
  "name": "Сцена 5",
  "folder": "video/утро",
  "settings": {
    "frameA": { "kind": "image", "threadId": "t-1", "versionId": "v-3", "follow": true },
    "frameB": { "kind": "file", "path": "video/утро/кадры/кадр-3.png" },
    "text": "Камера медленно приближается к окну",
    "provider": "fal",
    "model": "veo-3.1",
    "durationSec": 8,
    "aspect": "16:9",
    "sound": true,
    "count": 2
  },
  "versions": [
    {
      "versionId": "ver-1", "number": 1, "jobId": "job-7", "variant": 0, "provider": "fal", "model": "veo-3.1",
      "durationSec": 8, "sizeBytes": 5242880, "hasSound": true, "license": "watermark",
      "cost": { "currency": "usd", "amount": 3.2 }, "initiator": "human",
      "inputs": { "text": "Камера медленно приближается к окну", "frameA": "image:t-1:v-3", "frameB": "file:video/утро/кадры/кадр-3.png" },
      "createdAt": "2026-10-02T15:00:00Z"
    }
  ],
  "currentVersionId": "ver-1",
  "launches": [
    { "jobId": "job-7", "at": "2026-10-02T15:00:00Z", "status": "done", "interrupted": false, "initiator": "human", "provider": "fal", "model": "veo-3.1", "count": 2, "prompt": "Камера медленно приближается к окну", "license": "watermark", "error": "нет" }
  ],
  "stale": { "text": false, "frameA": true, "frameB": false, "versionId": "ver-1" },
  "savedFiles": [ { "versionId": "ver-1", "path": "video/утро/scene-02.mp4" } ],
  "filmRef": { "path": "video/утро/утро.film", "position": 1 },
  "createdAt": "2026-10-02T14:00:00Z",
  "lockedBy": { "filmPath": "video/утро/утро.film", "aspect": "16:9" },
  "formatMismatch": true,
  "framesCropped": { "aspect": "9:16", "frameA": "16:9", "anchor": "center" }
}
```

`lockedBy` — замок формата: сцена фильма на позиции > 0 следует пропорциям фильма (их задала сцена 1), смена без `force` — `409 film_format_locked`.
`formatMismatch` — пропорции сцены не совпадают с фильмом (в склейке пойдут чёрные полосы; «Привести к 16:9» — смена формата сцены, переснимать или нет, решает человек).
`framesCropped` — кадры ПОСЛЕДНЕЙ съёмки подрезали под формат сцены; `frameA`/`frameB` — пропорции исходных кадров, `null` — кадр не подрезался. Превью до съёмки — `frames/preview`.

#### VideoThreadsStateDto

```json
{
  "focus": { "sceneId": "scene-1", "filmPath": "video/утро/утро.film" },
  "revision": 12,
  "scenes": [
    {
      "sceneId": "scene-1", "name": "Сцена 1", "folder": "video/утро",
      "settings": { "frameA": { "kind": "file", "path": "a.png" }, "frameB": { "kind": "file", "path": "b.png" }, "text": "т", "provider": "local", "model": "minimax-h3", "durationSec": 5, "aspect": "16:9", "sound": false, "count": 1 },
      "versions": [], "currentVersionId": "ver-0", "launches": [],
      "stale": { "text": true, "frameA": false, "frameB": false, "versionId": "ver-0" },
      "savedFiles": [], "filmRef": { "path": "video/утро/утро.film", "position": 0 }, "createdAt": "2026-10-02T14:00:00Z"
    }
  ]
}
```

#### VideoStateDto

```json
{
  "threads": { "focus": { "sceneId": "scene-1", "filmPath": "video/утро/утро.film" }, "revision": 1, "scenes": [] },
  "catalog": { "providers": [], "autoModelId": "auto", "maxCount": 4, "autoProviders": ["fal"] },
  "prefs": { "provider": "fal", "model": "veo-3.1", "durationSec": 8, "aspect": "16:9", "sound": false, "count": 1 }
}
```

#### VideoSceneCreateRequest

```json
{ "folder": "video/утро", "settings": { "frameA": { "kind": "file", "path": "a.png" }, "frameB": { "kind": "file", "path": "b.png" }, "text": "т", "provider": "fal", "model": "veo-3.1", "durationSec": 8, "aspect": "16:9", "sound": true, "count": 1 }, "name": "Сцена 7", "revision": 3 }
```

#### VideoSceneFocusRequest

```json
{ "focus": { "sceneId": "scene-1", "filmPath": "video/утро/утро.film" }, "revision": 3 }
```

#### VideoSceneSettingsRequest

```json
{ "settings": { "frameA": { "kind": "file", "path": "a.png" }, "frameB": { "kind": "file", "path": "b.png" }, "text": "т", "provider": "fal", "model": "veo-3.1", "durationSec": 8, "aspect": "16:9", "sound": true, "count": 1 }, "revision": 3, "force": true }
```

#### VideoFormatLockedError

```json
{
  "error": "Фильм «утро» — 16:9. Сцена в 9:16 даст чёрные полосы по бокам при склейке.",
  "code": "film_format_locked",
  "lockedBy": { "filmPath": "video/утро/утро.film", "aspect": "16:9" }
}
```

Тело `409 film_format_locked`: ручка `scenes/{sceneId}/settings` и инструменты агента отвечают одинаково; с `force: true` («Всё равно 9:16») замок снимается для этого запроса.

#### VideoFramesPreviewRequest

```json
{ "sessionId": "s-1", "sceneId": "scene-1", "aspect": "9:16", "anchor": "left" }
```

#### VideoFramesPreviewDto

```json
{
  "aspect": "9:16",
  "anchor": "left",
  "frameA": { "sourceWidth": 1920, "sourceHeight": 1080, "sourceAspect": "16:9", "cropped": true, "resultWidth": 608, "resultHeight": 1080, "x": 0, "y": 0, "w": 0.3166667, "h": 1 },
  "frameB": { "sourceWidth": 1080, "sourceHeight": 1920, "sourceAspect": "9:16", "cropped": false, "resultWidth": 1080, "resultHeight": 1920, "x": 0, "y": 0, "w": 1, "h": 1 }
}
```

`frames/preview` — dryRun подрезки кадров A/B: тот же расчёт `AspectCrop.Rect`, что у съёмки, ничего не пишет и не тратит; не указаны `aspect` и `anchor` — берутся из сцены.

#### VideoSceneCurrentRequest

```json
{ "versionId": "ver-1", "revision": 3 }
```

#### VideoJobDto

```json
{
  "jobId": "job-7", "scopeKey": "p-1", "status": "completed", "provider": "fal", "model": "veo-3.1", "count": 2,
  "variants": [1, 2], "cost": { "currency": "usd", "amount": 3.2 }, "outcome": "ok", "charged": true, "error": "нет",
  "queuePosition": 1, "etaSeconds": 120, "createdAt": "2026-10-02T15:00:00Z", "chatSessionId": "s-1", "sceneId": "scene-1",
  "initiator": "human", "license": "watermark", "upscaleEtaSeconds": 915, "variant": 1
}
```

`status` — `queued | running | upscaling | downloading | completed | failed | cancelled`. `upscaling` — вторая тяжёлая задача GPU: латентный апскейл «Макс» local H3
(съёмка `full` 1344×768 → 2528×1440); `etaSeconds` и процент в событии `video_edit_progress` на этой стадии — свои, отдельные от съёмки. `upscaleEtaSeconds` — время
апскейла, пока идёт съёмка («следом · ~15 мин»).

#### VideoQuoteRequest

```json
{ "sessionId": "s-1", "sceneId": "scene-1", "provider": "fal", "model": "veo-3.1", "count": 2, "durationSec": 8, "aspect": "16:9", "sound": true, "format": { "mode": "aspect", "aspect": "9:16", "tier": "max", "by": "human", "at": "2026-10-06T12:00:00Z" } }
```

#### VideoQuoteResponse

```json
{
  "quoteId": "q-1", "provider": "local", "model": "minimax-h3", "count": 1, "durationSec": 5,
  "price": { "amount": 0, "unit": "free", "approx": false, "source": "provider", "eta": 1245, "queueLength": 0, "upscaleEta": 915, "postStep": "upscale", "shotEta": 330 },
  "license": "watermark", "heavy": false, "expiresAt": "2026-10-02T15:10:00Z",
  "format": { "mode": "aspect", "aspect": "9:16", "tier": "max", "width": 1440, "height": 2528, "wireValue": "full", "postStep": "upscale", "substituted": false, "rounded": false }
}
```

У «Макс» local H3 `price.eta` = съёмка + апскейл, `price.shotEta` и `price.upscaleEta` — его части (замеры отдельно, разность на клиенте не считается), `price.postStep = "upscale"`.
Ролик, апскейл которого не замерен, — `eta` и `upscaleEta` без поля, `postStep` остаётся («время не замерено»); `shotEta` есть, если замерена съёмка.

**Котировка ничего не пишет** ни в префы, ни в сцену. `format.by` и `format.at` в запросе котировки необязательны и игнорируются: чтобы узнать цену и время
конкретной ступени, клиент шлёт `{ "format": { "mode": "aspect", "aspect": "16:9", "tier": "max" } }` — без автора и без времени.

#### RetryQuote

```json
{
  "provider": "higgsfield", "model": "kling3_0",
  "quote": {
    "quoteId": "q-2", "provider": "higgsfield", "model": "kling3_0", "count": 1, "durationSec": 5,
    "price": { "amount": 12, "unit": "credits", "approx": false, "source": "get_cost", "eta": 120, "queueLength": 0 },
    "license": "commercial", "heavy": false, "expiresAt": "2026-10-02T15:10:00Z"
  },
  "reason": "fal недоступен"
}
```

#### VideoLaunchRequest

```json
{ "quoteId": "q-1", "sessionId": "s-1", "sceneId": "scene-1", "initiator": "agent", "params": { "cfg": 0.5 }, "seed": 42 }
```

#### VideoLaunchResult

```json
{
  "jobId": "job-7",
  "errorCode": "provider_unavailable",
  "error": "fal недоступен",
  "retry": {
    "provider": "higgsfield", "model": "kling3_0",
    "quote": {
      "quoteId": "q-2", "provider": "higgsfield", "model": "kling3_0", "count": 1, "durationSec": 5,
      "price": { "amount": 12, "unit": "credits", "approx": false, "source": "get_cost", "eta": 120, "queueLength": 0 },
      "license": "commercial", "heavy": false, "expiresAt": "2026-10-02T15:10:00Z"
    },
    "reason": "fal недоступен"
  }
}
```

#### VideoUpscaleRetryResult

```json
{ "jobId": "job-8", "sourceVersionId": "ver-1" }
```

«Повторить увеличение»: `POST …/scenes/{sceneId}/versions/{versionId}/upscale` (проектный — с префиксом `sessions/{sessionId}/`), тело пустое, ответ `202`.
Работает у версии с `upscaleError` («Макс» local H3, съёмка 768p сохранена, а увеличение упало или отменено): сервер повторяет только апскейл
по живому тикету съёмки, без пересъёмки. Идёт стадия `upscaling` у **новой** задачи `jobId` (события `video_edit_*`, отмена — `DELETE jobs/{jobId}/upscale`),
тяжёлая задача GPU через ту же очередь. Удачный итог — **новая версия 1440p** (без `upscaleError`), версия 768p остаётся как была; сбой или отмена версий не добавляют.
Отказы — `{ "error", "code" }`: `409 upscale_retry_unavailable` «Повторить увеличение уже нельзя — переснимите сцену» (тикет съёмки недоступен: рестарт сервера или прошло
больше 12 ч), `400 invalid_request` — у версии нет `upscaleError` (отменённая и упавшая версии принимаются одинаково) или у модели нет увеличения, `404 scene_not_found` / `version_not_found`, `429 heavy_busy` — GPU занят другой тяжёлой задачей.

#### SaveSceneRequest

```json
{ "sessionId": "s-1", "sceneId": "scene-1", "versionId": "ver-1", "folder": "video/утро", "fileName": "scene-02.mp4", "filmPath": "video/утро/черновик.film" }
```

`filmPath` — необязательный полный путь открытого фильма (проходит `ResolveFilm`: `video/**`, `ProjectLinkGuard`). Есть — сцена встаёт именно в этот фильм, папка сцены = папка фильма, `folder` игнорируется; нет — прежнее правило (`<папка>/<имя папки>.film`). Нужен, потому что фильм можно создать с любым именем `.film`. Тот же параметр — у MCP-инструмента `video_save_scene`.

#### SaveSceneResult

```json
{ "path": "video/утро/scene-02.mp4", "framePaths": ["video/утро/кадры/кадр-2.png", "video/утро/кадры/кадр-3.png"], "addedToFilm": true }
```

#### FilmDocument

```json
{
  "schema": 1,
  "aspect": "16:9",
  "items": [
    {
      "file": "video/утро/scene-02.v2.mp4",
      "trim": [0, 7.5],
      "scene": { "text": "Камера у окна", "frameA": "video/утро/кадры/кадр-2.png", "frameB": "video/утро/кадры/кадр-3.png", "provider": "fal", "model": "veo-3.1", "durationSec": 8 }
    },
    { "file": "video/утро/scene-03.mp4", "trim": [0, 5], "scene": { "text": "Выход", "frameA": "a.png", "frameB": "b.png", "provider": "local", "model": "minimax-h3", "durationSec": 5 } }
  ],
  "cuts": [ { "type": "fade", "sec": 1 } ],
  "music": { "file": "music/утро.mp3", "volume": 60, "fadeOut": 4 },
  "builds": [ { "file": "video/утро/film.mp4", "sourceHash": "ab12cd", "at": "2026-10-02T16:00:00Z" } ]
}
```

#### FilmSummaryDto

```json
{ "path": "video/утро/утро.film", "name": "утро", "itemCount": 2, "durationSec": 12.5, "stale": true, "valid": true }
```

#### FilmStateDto

```json
{
  "path": "video/утро/утро.film",
  "revision": "9f2c",
  "document": {
    "schema": 1, "aspect": "16:9",
    "items": [ { "file": "video/утро/scene-02.mp4", "trim": [0, 5], "scene": { "text": "т", "frameA": "a.png", "frameB": "b.png", "provider": "fal", "model": "veo-3.1", "durationSec": 5 } } ],
    "cuts": [],
    "music": { "file": "music/утро.mp3", "volume": 60, "fadeOut": 4 },
    "builds": []
  },
  "spent": { "usd": 6.4, "credits": 12, "gpuSeconds": 300 },
  "marks": [ { "index": 0, "claude": true, "updated": true, "stale": false, "formatMismatch": true } ],
  "build": { "state": "running", "progress": 0.4, "file": "video/утро/film.mp4", "error": "нет", "startedAt": "2026-10-02T16:00:00Z" },
  "stale": true
}
```

#### FilmCreateRequest

```json
{ "path": "video/утро/утро.film", "aspect": "16:9" }
```

#### FilmPatch

```json
{
  "expectedRevision": "9f2c",
  "ops": [
    { "op": "add", "file": "video/утро/scene-04.mp4", "index": 1, "scene": { "text": "т", "frameA": "a.png", "frameB": "b.png", "provider": "fal", "model": "veo-3.1", "durationSec": 5 } },
    { "op": "move", "from": 0, "to": 1 },
    { "op": "cut", "index": 0, "cutType": "dissolve", "sec": 0.5 },
    { "op": "trim", "index": 1, "trim": [0.5, 4] },
    { "op": "music", "music": { "file": "music/утро.mp3", "volume": 50, "fadeOut": 2 } },
    { "op": "remove", "index": 2 }
  ]
}
```

#### FilmBuildStatusDto

```json
{ "state": "waiting", "progress": 0.5, "file": "video/утро/film.mp4", "error": "нет", "startedAt": "2026-10-02T16:00:00Z" }
```

#### FilmMusicRequest

```json
{ "sessionId": "s-1" }
```

#### FilmMusicDraftDto

```json
{
  "threadId": "t-1",
  "durationSec": 5,
  "minDurationSec": 10,
  "actualDurationSec": 10,
  "durationNote": "Модели музыки снимают не короче 10 с",
  "styleText": "Камера медленно приближается к окну; Крупный план рук"
}
```

#### VideoThreadChangedMessage

```json
{
  "type": "video_thread_changed",
  "sessionId": "s-1",
  "scopeKey": "personal",
  "revision": 3,
  "state": { "focus": { "sceneId": "scene-1", "filmPath": "video/утро/утро.film" }, "revision": 3, "scenes": [] }
}
```

#### VideoFilmChangedMessage

```json
{
  "type": "video_film_changed",
  "sessionId": "s-1",
  "scopeKey": "p-1",
  "path": "video/утро/утро.film",
  "state": {
    "path": "video/утро/утро.film", "revision": "9f2c",
    "document": { "schema": 1, "aspect": "16:9", "items": [], "cuts": [], "music": { "file": "m.mp3", "volume": 60, "fadeOut": 4 }, "builds": [] },
    "spent": { "usd": 0, "credits": 0, "gpuSeconds": 0 }, "marks": [],
    "build": { "state": "done", "progress": 1, "file": "film.mp4", "error": "нет", "startedAt": "2026-10-02T16:00:00Z" },
    "stale": false
  }
}
```

#### VideoPrefsChangedMessage

```json
{
  "type": "video_prefs_changed",
  "sessionId": "",
  "scopeKey": "p-1",
  "prefs": { "provider": "fal", "model": "veo-3.1", "durationSec": 8, "aspect": "16:9", "sound": false, "count": 1, "format": { "mode": "aspect", "aspect": "16:9", "tier": "standard", "by": "human", "at": "2026-10-06T12:00:00Z" } }
}
```

Уходит владельцу при любой записи префов области: ручка PUT человека и запись формата агентом. `sessionId` у этого события всегда пуст: событие на область, а не на чат.

#### VideoEditProgressMessage

```json
{
  "type": "video_edit_progress",
  "sessionId": "s-1",
  "jobId": "job-7",
  "scopeKey": "p-1",
  "sceneId": "scene-1",
  "stage": "upscaling",
  "etaSeconds": 915,
  "variant": 1,
  "count": 1,
  "initiator": "human",
  "percent": 0.4
}
```

`stage` — `queued | running | upscaling | downloading` (`VideoProgressStages`). `upscaling` — латентный апскейл «Макс» local H3 после съёмки, отдельные `etaSeconds` и `percent`;
во время съёмки того же запуска `upscaleEtaSeconds` говорит, сколько займёт увеличение следом.

## Снятие запрета на local в личной области (2026-11-13, Ф1)

**Было.** `LocalVideoEngine.ScopeRefusal` отказывал личной области («в личном чате им некуда положить ролик»), а
«Увеличить ×2/×4» (`EnhanceRefusal`) отвечал кодом `local_unavailable_personal`.

**Причина снятия.** Причина устарела: локальный движок возвращает клип байтами (`VideoFile`) в версию нити, как облако;
клип живёт в рабочей папке `VideoEditWorkspace` под своим `jobId`, проект ему не нужен. История таких прогонов идёт через
`VideoEditorHistorySource` (источник `video-editor`, данные в `data/`). Задачи без проекта у `LocalMediaHistorySource`
(источник `local-media`, файлы в проекте) теперь получают `missing`, а не ложный `project_gone`.

**Стало.** `ScopeRefusal` и `EnhanceRefusal` отказывают только локальному проекту (ADR-016, код `project_local_unsupported`);
код `local_unavailable_personal` и `VideoEditorErrors.LocalUnavailablePersonal` удалены. В личном чате работают съёмка
MiniMax H3 и Kandinsky 6 Lite, «Увеличить ×2/×4», «Макс» и «Озвучить сцену» (локальный звук по видео + `IVideoSceneSound`
работают по ключу области, а не по проекту). Фронт: замок и `PERSONAL_LOCAL_REASON` убраны из строк «Исполнителя» и
причин «Снять». Блок «Видео в этом чате» говорит агенту `video_shoot` с `provider local`.

**Остаётся на Ф2 (в личной области по-прежнему отказ, агенту это так и описано):** кадры из файлов проекта (первый кадр
берётся только из «Картинок» чата или загрузки), фильмы и «сохранить сцену» в проект (`personal_scope_no_films`),
персонажи, прямые инструменты `local_*_to_video`.

## Отвергнуто

- Расширить AudioEditor или ImageEditor — у видео свои объекты и права; «MediaEditor» отвергнут ещё в ADR-021.
- Серверный потолок трат агента — решение Андрея: потолка нет, держат правило в блоке хвоста хода и видимость трат.
- Ссылка фильма на нити сцен — фильм обязан жить между чатами и в git, поэтому только файлы и снимок сцены.
