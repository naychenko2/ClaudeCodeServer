# Редактор видео (ClaudeHomeServer.VideoEditor)

> Этот файл — вынесенная часть корневого `CLAUDE.md`: он загружается, только когда идёт работа с файлами этой папки.

Сцены и фильм прямо в чате — проекта или личном вне проекта: **сцена** — один клип между кадром A и кадром B
с версиями-вариантами, поставщики `local` (своя видеокарта), fal и Higgsfield. **Фильм** (`.film`, сборка
ffmpeg без ИИ) и швы к «Картинкам» и «Звуку» — блок 2 (`Films/`, `Assembly/`); агент `video-editor` — блок 3 (`Mcp/`, `Chats/`).
Решение — [ADR-022](../../docs/adr/ADR-022-video-editor.md), там же
**раздел «Контракты»** с JSON-примерами каждого DTO: его сверяет `VideoContractExamplesTests`, правка контракта
после КТ-1 — отдельным коммитом `refactor(videoEditor): контракт …`.

**Форма — динамический модуль, как AudioEditor**: Main ссылается с `ReferenceOutputAssembly="false"`, dll
копируется в `modules/video-editor/` двумя целями (`Build` и `Publish`), `ModuleLoader` грузит её по записи
`DynamicModules` с ключом `videoeditor`. Ссылка — **только на Core**, своих пакетов нет
(`DynamicModulePackagesGuardTests`). Выключается `DynamicModules[videoeditor].Enabled=false` или
`Subsystems:VideoEditor:Enabled=false` — ручки тогда 404 (`VideoEditorDisabledTests`).

Состав: `Contracts/` (DTO, маршруты `VideoEditorRoutes`, события, коды `VideoEditorErrors`, `recordType`
ленты), `Controllers/` (проектные `api/projects/{id}/video-editor/*`, личные `api/video-editor/chats/{sessionId}/*`;
тело ручек общее — `VideoEditorEndpoints`, гейт — `VideoEditScopeGate`), `Scenes/` (нити, фокус, жизненный цикл
по шине, `VideoThreadRecovery`), `Jobs/` (исполнитель `VideoEditJobService`, следы в нитях и ленте
`VideoJobThreads`, чтение кадров `VideoFrameReader`, рабочая папка), `Engines/` (драйверы `IVideoEngine`:
`LocalVideoEngine`, `FalVideoEngine`, `HiggsfieldVideoEngine`), `Catalog/` (порядок поставщиков, «Авто», подбор
модели; каталоги fal и Higgsfield), `Prefs/`. Тесты — `ClaudeHomeServer.VideoEditor.Tests`; ручки,
отключаемость и сторожа — в `ClaudeHomeServer.Tests`.

**Область — `VideoEditScope.Of`**, единственная точка сопоставления «чат ↔ область»: у проекта — id проекта,
у личного чата — константа `personal` на владельца (не на чат: ветвление копирует нити). У личной области
`Project == null`, и всё, что читает диск проекта (кадры-файлы, папки, фильмы, сохранение, local), отказывает
ДО `RootPath`. Локальный проект (ADR-016) закрыт атрибутом `ProjectCapability(FileBound)` на проектном
контроллере и `ProjectCapabilities` в `LocalVideoEngine` — инлайнового `IsLocal` не заводить. Хранилища: нити
`data/video-threads/{owner}/{session}.json` (в бэкапе, TTL не чистит), рабочая папка
`data/video-editor/{owner}/{job}/{variant}/clip.mp4` (7 дней, клипы версий живых сцен держатся; исключена из
бэкапа константой `VideoEditorPaths.WorkspaceDirName` в Core), префы `data/video-editor-prefs/{owner}/{scope}.json`
(одна запись на область, режимов нет). `BackupSchema.Version` остаётся 9.

Инварианты:

- **Тихого перехода на другого поставщика нет.** Запуск — только по котировке и ровно на её паре «поставщик +
  модель»; отказ возвращает `RetryQuote` соседа, запускает его только человек. Явно выбранного поставщика не
  подменяем; «Авто» перебирает `VideoCatalog.AutoCandidates` — **единственную точку порядка**,
  local первым по настройке «по умолчанию локальная модель» (см. [local-media.md](../../docs/features/local-media.md)).
- **Деньги — только quote → job**: котировка живёт 10 минут, одноразовая, выписана на сцену и пару «поставщик +
  модель». Трата пишется в момент **принятия** задачи поставщиком (`VideoProgress.Accepted`), на владельца, в
  своей валюте (`CostUsd` fal, `CostCredits` Higgsfield, 0 у local), с `Initiator`. Отчёт очереди локальной
  карты деньгами не считается; остановленное до принятия не списывается; «не списано» от поставщика после
  принятия — запись с минусом. Потолка трат агента нет (решение Андрея): «Потрачено на фильм» — отображение.
- **Драйвер не читает диск проекта**: кадры читает `VideoFrameReader` через `ProjectLinkGuard.ResolveInsideAs` и
  отдаёт байтами. Кадр из «Картинок» (`kind=image`) читает шов `IImageFrameSource`;
  нет файла — `frame_unavailable`.
- **Модуль пишет в проект только в `video/**` и `music/**`**; папка сцены вне них — `outside_allowed_folders`
  до записи. Перезаписи нет (кроме `.film` под ревизией — блок 2).
- **Повтор у Higgsfield — только до создания задания**; запуск с `use_unlim: false`, аргументы в `params`,
  каталог — живой `models_explore type:video` с кешем 30 минут, отбор по ролям `start_image` / `end_image`.
- **Версия клипа живёт столько же, сколько нить**: `VideoThreadStore.ReferencedJobs` удерживает рабочие
  задачи от чистки; запуск, оборванный рестартом, — `interrupted`, готовые версии остаются.
- `recordType` ленты (`VideoThreadRecordTypes`) не удалять и не переименовывать никогда.
- Потолки задач: 2 на владельца, 4 на инстанс, у local — одна съёмка за раз (GPU).
- **«Повторить увеличение»** (`VideoEditJobService.RetryUpscaleAsync`, ручка `POST …/versions/{versionId}/upscale`, у агента — `video_shoot` с `retryUpscaleOfVersionId`):
  вторая стадия «Макс» local H3 по живому тикету съёмки, новой задачей и тем же слотом GPU; удача — НОВАЯ версия 1440p, версия 768p не трогается,
  сбой и отмена версий не добавляют, траты и «соседа» у повтора нет. Контекст (тикет съёмки) — в памяти исполнителя, `ILocalVideoMedia.ShotTtl` = 12 ч, как у
  латента в адаптере: после рестарта или срока — `409 upscale_retry_unavailable`. Файлы съёмки в ComfyUI (латенты, первый кадр, копии латентов апскейла)
  адаптер убирает сам (`LocalVideoMediaAdapter.Sweep`, по таймеру `LocalMediaCollector`): только свои имена по точному имени, масок нет.
- **«Увеличить ×2/×4»** (`VideoEditJobService.EnhanceAsync`/`EnhanceQuote`, ручка `…/versions/{versionId}/enhance`, GET — варианты и время, POST `{scale}` — запуск):
  RelayVSR на локальной видеокарте над клипом ЛЮБОЙ версии проекта, не часть «Макс». Отдельная задача (стадия `upscaling`, отмена — «Отменить увеличение»), тот же потолок
  «одна тяжёлая на карту», без трат и «соседа» (флаг `UpscaleRetry`). Удача — НОВАЯ версия `provider=local`, `model=relayvsr-x2|x4`, `enhanceScale`, размер результата; исходная
  не трогается; сбой и отмена версий не добавляют; повторно увеличить увеличенную нельзя. Подробности адаптера — [local-media.md](../../docs/features/local-media.md).

**Формат (ADR-025).** Инварианты, которые по коду не восстановить:
- **Агент: `video_enhance` и `video_voice`** (те же кнопки «Увеличить ×2/×4» и «Озвучить сцену», локально и бесплатно, в проекте и в личном чате; гейт `AgentLaunch`, делегированный ход — отказ).
  `video_enhance {sceneId, versionId?, scale 2|4}` зовёт `EnhanceAsync` (те же отказы: уже увеличенная версия, вне замеров, `EnhanceRefusal`); отмена — `video_cancel`, ожидание — `video_wait`.
  `video_voice {sceneId, versionId?, text?, model?}` — шов `IVideoSceneVoice` (Core, реализация `AudioEditor.VideoSceneVoice`: черновик нити звука → котировка local `videoToAudio` → задача с вклейкой через `IVideoSceneSound`);
  `model` по умолчанию — «Авто» каталога звука (Foley XL). Задача озвучки живёт в модуле звука: `video_cancel` и `video_wait` берут её `jobId` (в `video_wait` — только явным списком `jobIds`). Нет шва — отказ `provider_unavailable`.
- **Подрезка кадров A/B — только по явному желанию «Формата»** (`format` в запросе, сцене или префах; в котировке — `Quote.FormatExplicit`). Желание, собранное из прежнего поля `aspect`, кадр не трогает и растр (`dsp_unavailable`) не требует: старый UI всегда шлёт `aspect`, и портретный кадр иначе молча резался бы до 16:9.
- **Хранится желание, а не подмена**; арифметика ступеней и «ближайшего» — только `MediaFormatResolver`. Размер в частных `params` (`resolution`, `size`) отказ: его задаёт только `quality`. Ступень без размера модели серая с причиной (у fal H3 «Макс» — 2K/4K это увеличение, не родной размер); умолчание без желания — `VideoFormatCatalog.DefaultTier`.
- **Фильм собирается в формате первой сцены**; замок пропорций фильма держит сервер (`VideoSceneService.SettingsAsync` → `409 film_format_locked`, `force`), одинаково для ручки и агента. `video_shoot` с `aspect`/`quality` пишет формат в сцену тем же путём, что `video_scene_set`.
- **✦ только за явный выбор агента**: формат, унаследованный из префов, не перештамповывается (`VideoSceneFormat.SameWish` — без автора и времени).

**Фильм (блок 2, ADR-022 §2–§4).** `Films/`: формат `.film` (`FilmFormat`: `cuts = items − 1`, неизвестная `schema` —
только чтение), атомарная запись под ревизией (`FilmStore`: temp + rename, ревизия — хеш содержимого, чужая правка —
`409 revision_conflict`; единственное место, где модуль переписывает существующий файл проекта), патч
(`FilmPatcher`: `add`/`remove`/`move`/`cut`/`trim`/`music`, всё или ничего), `FilmService` (список, состояние, патч,
пометки, траты), «Сохранить сцену» (`FilmSceneSaver`: `scene-NN.mp4` → `.v2` → … `CreateNew`, кадры-нити в `кадры/`,
сама встаёт в фильм), подписки на соседей (`FilmFrameFollower`, `FilmMusicComposer`, `FilmMediaSubscriber`),
регистрация одной строкой `AddFilms()` (`FilmRegistration`). `Assembly/`: `FilmAssembler` и `FilmBuildRegistry`.
Ручки — `FilmController` (проектные) и `PersonalFilmController` (те же маршруты у личного чата отвечают
`personal_scope_no_films`).

- **Писать можно только в `video/**` и `music/**`**, каждый путь — через `FilmService.ResolveInside`
  (`ProjectLinkGuard.ResolveInside`): символическая ссылка наружу — `outside_allowed_folders`. Фильм — `video/<папка>/*.film`.
- **«Устарел» и «● обновлена» не хранятся**: `FilmStaleness` считает их из `builds[].sourceHash` (отпечаток входов:
  aspect, строки с размером файла, склейки, музыка) и из mtime файла сцены против времени последней сборки. «Переснять»
  у строки — из нити сцены (`VideoStale`), чей `SavedFiles` содержит файл строки.
- **Состояние вне файла** — `data/video-films/{owner}/{projectId}/{filmKey}.json` (`FilmSideStore`, `filmKey` — хеш
  пути): траты версий сцен фильма (копятся, не убывают, потолка нет; «GPU-секунды» — время локального запуска с
  очередью, оценка), пометки «✦ Claude», нить звука, из которой фильм ждёт музыку.
- **Сборка**: `IVideoDsp.AssembleAsync` берёт слот единого `BuildConcurrencyGate` ДО старта и запускает `Heavy`-спеку
  через `ILauncherFactory.Local` (в `ccs-agents.slice` при включённой изоляции); второго семафора нет, поверх слота —
  потолок модуля в `FilmBuildRegistry` (1 на владельца, 2 на инстанс). Итог `film.mp4` → `film.v2.mp4`, в `.film`
  дописывается `builds[]` с хешем входов НА МОМЕНТ плана (правка за время сборки делает фильм устаревшим).
- **Соседи — только швы и события Core**: `IImageFrameSource`, `IAudioTrackSource`, `IMediaEvents`, `IVideoDsp` —
  все необязательные параметры (нет «Картинок»/«Звука» — `provider_unavailable`, не 500). `IVideoDsp` (ffmpeg)
  регистрирует Program (`AddMediaDsp`) вне гейта images: без ffmpeg — `dsp_unavailable`, выключенная images
  сборку не отнимает.
  Хранилищ `image-threads` и `audio-threads` модуль не читает никогда — сторож `VideoModuleIsolationGuardTests`
  (строки и типы в тексте кода плюс ссылки сборки).
- **Лента — одна точка записи на действие для человека и агента** (требование Андрея 2026-10-02): сохранение сцены
  (`FilmSceneSaver` → `video_saved`), правка (`FilmService.PatchAsync` → `video_note`) и сборка (`FilmAssembler` →
  `video_film_built`, отказ — `video_note`) пишут `module_record` сами, а не контроллер; `recordType` одинаков при
  `initiator = human` и `agent`, различие только в `data.initiator`. Чат для записи — необязательный `sessionId`
  (query у PATCH и POST build; чужой чат игнорируется). Тулсет блока 3 обязан звать эти же методы. Сторож —
  `FilmFeedParityTests`.
- Потолки: до 50 сцен, клип до 300 МБ (сохранение и сборка), `VideoEditor:AssembleTimeoutMinutes` = 20.

**Агент (блок 3, ADR-022 §5).** `Mcp/VideoEditorToolset` — MCP-сервер `video-editor`, `Chats/VideoEditorStateContributor` —
блок хвоста хода `video-editor-state`. Описание — [video-editor.md](../../docs/features/video-editor.md).

- **У тулсета нет своего пути исполнения.** Каждый инструмент зовёт тот же сервис, что REST-ручка человека
  (`VideoSceneService`, `VideoEditJobService`, `FilmSceneSaver`, `FilmService`, `FilmAssembler`), а запись ленты пишут
  сервисы. Тулсет НЕ пишет `module_record` сам и не заводит своих `recordType`; различие — только `initiator = agent`.
  Сторож — `VideoEditorToolsetFeedParityTests` (каждый инструмент против настоящего контроллера).
- **Потолка трат и лимита запусков за ход нет** (решение Андрея): `MaxLaunchesPerTurn` из звука не переносить; темп
  держит правило «после сцены — спроси» в блоке хвоста.
- **Состав `tools/list`** — только сессия, выбор владельца (провайдер) и `VideoEditor:AgentLaunch`; пять пишущих и тратящих
  (`shoot`, `cancel`, `save_scene`, `film_edit`, `film_build`; `video_wait` — только чтение) идут через `IDelegatedTurnGate` в `CallAsync`, не в составе.
- **Запись агента** — только `video/**` и `music/**`, `CreateNew`, `.film` под ревизией (её агент берёт из `video_state`).
- Новая операция над нитями сцен — в `VideoSceneService`, а не в контроллере: иначе ручка и инструмент разойдутся.

Граница блока 3: постера версии нет ни в маршрутах, ни на фронте.

**Контекст чата (ADR-023, КТ-5; флаг `composer-context-row` снят, поведение безусловно).** `ChatContext/VideoContextKind` объявляет виды
`video-scene` (`{sceneId}`) и `video-film` (`{filmPath}`) — оба основные; сцена принимает кадры ролями `frame-a`/`frame-b`
(виды `image` с версией и `project-file`), фильм референсов не принимает. Составной фокус `{sceneId, filmPath}`
распадается: `VideoJobThreads.Tracked` зеркалит смену фокуса в стор (основным становится выбранное последним, при смене
обоих разом — сцена), `Dto` проецирует фокус обратно из основного объекта, агент пишет `By = Agent` только по явной просьбе человека, а тот же объект, уже основной, не трогает (версию и `By` человека не стирает; `claim` у видео нет). «До» для `Sync` — проекция контекста, а не сырой `Focus` нити. Съёмка и сборка по ревизии — `VideoContextLaunch` (единственная точка чтения входов из стора):
`ContextRevision` в `VideoQuoteRequest`/`VideoLaunchRequest`/`films/build?contextRevision=`, сцена и кадры берутся из
контекста, поля сцены и тела игнорируются, текст поля ввода — `Params.request` (дописывается к тексту сцены, сцену не
меняет), не совпавшая ревизия (со стором или с котировкой) — `409 context_changed` со свежим DTO. Кадры из «Картинок» —
только через `IImageFrameSource` (граница вертикалей). `VideoSavedFiles` отдаёт `IChatSavedFiles` для «Зафиксировать только
этот чат». Блок хвоста `video-editor-state` без «В работе»/«Открыт фильм»/«Выбор человека»: остаются траты фильма, правила и журнал.

**Читатели хода берут фокус из контекста, не из записи нити.** `video_state`, умолчания `video_focus`/`video_film_build` и ответы
инструментов идут через `VideoJobThreads.View`/`Dto`, «Потрачено на фильм» в `VideoEditorStateContributor` — через
`ChatContextFocusMirror.ProjectFocus` (`FilmKey`); сырой `Focus` нити остаётся внутренним «до/после» для `Sync` и источником
засева. Асимметрия с картинкой и звуком сознательная: видео зовёт `Sync` без `claim`, поэтому сцену, снятую человеком (✕), агент
повторным `video_focus` основной не вернёт.
