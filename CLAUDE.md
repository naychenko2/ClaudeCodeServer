# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **Держи этот файл компактным.** CLAUDE.md загружается в контекст КАЖДОЙ сессии — это
> карта проекта, а не энциклопедия. Детальные описания подсистем живут в `docs/`;
> здесь — команды, архитектура, инварианты и короткие выжимки со ссылками. Новое крупное
> описание — сразу отдельным файлом в нужном разделе `docs/` плюс выжимка со ссылкой
> отсюда (формат — как у существующих разделов). Не раздувать этот файл обратно.
> Правило не пожелание, а гейт: размер карты и мёртвые ссылки в ней проверяет тест
> `ProjectMapHygieneGuardTests` (он зовёт сканер фичи «Уборка карты» на этом же файле).
>
> Раздел выбирается по роли документа: `architecture/` — как устроено, `operations/` —
> как запускать, `adr/` — почему решили так, `research/` — исследования и срезы во
> времени, `design/` — конвенция и прототипы. Карта корпуса — [docs/README.md](docs/README.md).

## Команды

> **Стандарт: сборка и прогон — в dev-контейнере**, а не на хосте (песочница для Claude плюс
> воспроизводимое окружение). Первый запуск и устройство контейнера —
> [docs/operations/docker.md](docs/operations/docker.md).

```powershell
# Контейнер (из корня проекта) — основной путь
docker compose -f docker-compose.claude.yml up -d --build              # сборка + запуск, :5000
docker compose -f docker-compose.claude.yml up -d --build claude-server # пересборка после правок
docker logs -f claude-server
```

```powershell
# Хостовый запуск (справочно, для быстрых локальных итераций)
cd backend; dotnet build
cd backend; dotnet run --project ClaudeHomeServer   # порт 5000
cd frontend; npm run dev       # порт 5173
cd frontend; npm run build     # production-сборка (tsc -b + vite)
```

Хостовый дев-стенд поднимаем **только через `dotnet run`** (или с явным `ASPNETCORE_ENVIRONMENT=Development`): порождённые процессы наследуют `Production`, а там `Kestrel:Endpoints` уводит стенд на занятый боевым инстансом :80, и `ASPNETCORE_URLS` это не чинит. Стенд :5000 раздаёт `frontend/dist` ПОСЛЕДНЕЙ сборки (`wwwroot` в репозитории не живёт). Разбор и фоновый запуск — [docs/operations/dev-stand-host.md](docs/operations/dev-stand-host.md).

Свежий worktree подготавливается скриптом `scripts/worktree-setup.sh` (symlink `frontend/node_modules` → primary checkout; без него `CodeGraph.Tests` падает). Чек-лист — [worktree.md](docs/operations/worktree.md). Ночная уборка и тревога о диске — `HygieneService` (`WorktreeCleanup`, режимы Off/DryRun/On, `Enabled=false` побеждает `Mode`): удаляет только `HygieneExecutor`, снос только `force:false`, ignored-файлы и сбой их проверки снос блокируют (fail-closed); устройство, REST `api/admin/hygiene` и файлы `data/hygiene/*` — [project-hygiene.md](docs/features/project-hygiene.md).

## Среда исполнения пользователей (local / container)

Изоляция per-**пользователь**: `User.ExecutionEnvironment` = `local` | `container` (общая
docker-песочница `cc-sandbox`); бэкенд всегда НА ХОСТЕ. Все запуски идут через
`ILauncherFactory.ForOwner(ownerId)`, системные one-shot — всегда local; домашние папки —
[UserHomeResolver.cs](backend/ClaudeHomeServer/Services/UserHomeResolver.cs). Инварианты:

- Бэкенд работает ТОЛЬКО с хостовыми путями, `IPathMapper` переводит их в контейнерные в
  момент запуска; смена `ExecutionEnvironment` при существующих чатах запрещена; токен
  подписки доставляется в песочницу per-exec, а не запекается при создании контейнера.
- Local-процессы изолированы по памяти systemd-scope'ом в `ccs-agents.slice`
  (`Execution:Isolation`): реюз узлов MSBuild внутри scope, сторож сирот при старте, прогрев
  свежего worktree — всё в `sandbox.md`.
- **Основная защита от OOM — жёсткий потолок cgroup на `ccs-agents.slice`**, а не гейт: лимит
  наследуется ВСЕМУ поддереву scope, включая сборки, которые агент запускает внутри хода своим
  Bash (ровно они дали инцидент 21.09). `BuildConcurrencyGate` считает только spec с меткой
  `ProcessSpec.Heavy` — дополнение, не замена лимитов; счётчик **единственный на процесс**,
  второй семафор где-то ещё делает потолок неправдой.
- **`MemoryHigh` не ставим ни на slice, ни per-scope** (разбор 2026-09-22): под systemd-oomd
  дроссель сам становится источником PSI-давления и убивает наш же scope. Почему именно так —
  [sandbox.md](docs/architecture/sandbox.md) и [deploy/systemd/README.md](deploy/systemd/README.md),
  там же правило расчёта машинно-специфичных значений; unit-файлы и drop-in'ы — в
  [deploy/systemd/](deploy/systemd/).

**Наблюдение за деревом файлов не подписывается на служебные каталоги.** Оба потребителя
(ватчер хода и `FileWatcherService`) наблюдают через Core-примитив
[RecursiveDirectoryWatcher](backend/ClaudeHomeServer.Core/Services/Files/RecursiveDirectoryWatcher.cs):
ОДИН экземпляр inotify на наблюдателя и слежка по перечню каталогов, а не на всё дерево
(`FileSystemWatcher` с `IncludeSubdirectories` ставил её на КАЖДЫЙ каталог — 16 390 на этом
репозитории при 438 неслужебных). Сбои различаются намеренно: потеря событий лечится
пересинхронизацией, смерть наблюдения — пересозданием (отказ на отдельном каталоге —
частичный и пересоздания не поднимает: ровно оно дало рекурсию 19.09).

**Перед правками в примитиве или у его потребителей — прочитай
[docs/architecture/file-watching.md](docs/architecture/file-watching.md)** (обход шириной под
потолком слежек, списки исключений, символические ссылки, пересинхронизация на переполнении
очереди, идемпотентность гашения, маска событий).

**Перед правками в `Services/Execution/`, `SandboxManager`, `UserHomeResolver` — прочитай
[docs/architecture/sandbox.md](docs/architecture/sandbox.md)** (монтирования, interrupt, MCP из песочницы, overrides).

## Локальные проекты (ADR-016)

Проект бывает серверным или **локальным** (`Project.DeviceId`): харнес и файлы живут на машине
пользователя под агентом устройства (`ClaudeHomeServer.DeviceAgent`), а всё внешнее
(LLM, MCP, выход в сеть) идёт через сервер. Инварианты:

- **Учётные данные сервера на клиент не едут никогда.** Шлюз `/gw/t/{turnId}/llm|mcp|egress`
  подставляет ключи сам. Токен хода знает только агент, он живёт столько же, сколько процесс
  CLI, и принимается только вместе с учёткой своего устройства. Подписки идут только
  `setup-token` и выключаются тумблером `LlmGateway:AllowSubscriptions`.
- **`ProjectCapabilities` — единственная точка правды** «что можно локальному проекту»:
  инлайновых `if (project.IsLocal)` не заводить. Серверная подсистема файловой группы
  отказывает ДО диска (сторож G10). Запуски — через `ILauncherFactory.ForProject`.
- **Ретранслятор чтения не умеет писать по построению**: в протоколе нет операций записи,
  запись — только агентом по localhost с машины проекта. Периметр localhost-API: один
  origin веб-морды (loopback-имена равны), билеты, сверка дескриптора (TOCTOU).
- Офлайн устройства: разовая автоматика ждёт («ждёт устройство»), периодическая пропускается;
  транскрипты локальных чатов живут только на устройстве. CLI на устройстве — своя копия,
  версию задаёт сервер.

**Перед правками — прочитай [ADR-016](docs/adr/ADR-016-local-projects.md) и
[device-agent-local-api.md](docs/architecture/device-agent-local-api.md)** (модель угроз,
билеты, ретранслятор, остаточный риск).

## Архитектура

```
Browser (React 18 + TypeScript)  →  SignalR WebSocket  →  ASP.NET Core 10 (:5000)
```

Слои бэкенда — `Controllers/`, `Hubs/SessionHub`, `Services/`,
`ClaudeHomeServer.Llm` (отдельная сборка — слой LLM-провайдеров),
`Core/Protocol/ServerMessage` (record-типы WS-событий); фронт — `pages/`, `components/`, `hooks/`,
`lib/` (`api.ts`, `signalr.ts`, `design.ts`), `types/`. Состав файлов смотри в дереве репозитория.

## Дизайн-система

**Полная конвенция — [docs/design/guidelines.md](docs/design/guidelines.md), обязательна
для ЛЮБЫХ изменений UI**; живой эталон — витрина UI-кита (`#/ui-kit` в dev). Макеты Claude
Design и их состав — [docs/design/audit.md](docs/design/audit.md). Железные правила:

- Цвета — только токены `C.*` из [design.ts](frontend/src/lib/design.ts); сырой hex в `.tsx` —
  дефект; значения тем — в [theme.css](frontend/src/lib/theme.css) (новый цвет — в ОБЕ темы).
  Размеры — из шкал `FS`, `SP`, `R`, `SHADOW`, `Z`, `MODAL_W`.
- Контролы — только из `frontend/src/components/ui/`; самодельные кнопки/модалки из div — дефект.
- **Проверяется линтом:** `cd frontend; npm run lint:design` обязан быть зелёным. Гейт стоит
  **перед коммитом**, а не после каждой правки; по ходу работы хватает `npx tsc -b`.
- Каждый экран живёт на мобиле (`useIsMobile`); ширины считать в CSS-пикселях, а не в
  паспортных — [docs/design/target-devices.md](docs/design/target-devices.md).
- Для заметного UI перед коммитом **предложить** прогон через субагента `designer` и
  дождаться ответа.

## LLM-провайдеры (ClaudeHomeServer.Llm)

Основной рантайм — claude CLI (`Llm/Claude/ClaudeSession`); сторонние провайдеры
(DeepSeek, GLM) подключаются env-оверрайдами процесса на каждый ход. Мимо CLI ходит только
локальный движок (`ILocalLlmClient` — Ollama или llama-server): назначенные на локаль фоновые
one-shot действия и разговор с исполнителем «Локальная» идут прямым HTTP-вызовом. Конфиг —
секция
`LlmProviders`, ключи в appsettings.Local.json (пустой `ApiKey` = провайдер выключен);
резолв, цены и возможности — `LlmProviderRegistry`. Фоновые one-shot действия (теги, сводки,
память, changelog…) считаются дёшево по маршруту `LocalActionRouter` + `CheapTextRunner`;
исполнителя каждого места выбирает админ в диалоге «Поставщики моделей». Инварианты:

- Профили CLI `data/claude-profiles/{key}` изолируют OAuth-логин `~/.claude` — иначе CLI
  пошлёт чужому эндпоинту токен подписки (401); креденшалы в профили не копируются никогда.
- На КАЖДОМ запуске из унаследованного env вычищаются `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR` и
  прочее: маршрут CLI задаёт только сервер, `CLAUDE_CODE_OAUTH_TOKEN` не трогается.
- `BareMode` гасит автозагрузку CLAUDE.md проекта **недокументированной** переменной
  `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, а не флагом CLI: обновление CLI может убрать её молча,
  поэтому в `ClaudeSession` стоит сторож на аномальный размер входа первого хода. Хуки, LSP,
  плагины и авто-память при этом живые.
- У container-владельцев пара «bind-mount `SystemPrompts` ↔ правило `DockerPathMapper`»
  обязана быть синхронной: расхождение рантайм не ловит, оно даёт exit=1 и ложный
  `Unreachable` у КАЖДОГО container-владельца при зелёных тестах.
- Нестабильные секции промпта (recall заметок и памяти, досье, привязки персоны, граф кода)
  при `RecallInTurnText` едут хвостом хода, а не системным блоком: иначе они обнуляют prefix
  cache всей истории следом за собой.
- Слот (strong/medium/weak) разворачивает в модель только `UserModelTierResolver.ModelFor(tier, ownerId)` — единственная точка склейки, дублировать её логику нельзя.
- Системный промпт хода едет файлом `--append-system-prompt-file` (`Llm:SystemPromptViaFile`, дефолт `true`): лимит cmdline 32 767 его не ограничивает, потолок файла — `PromptFileLimit` (200 000).
- **Фолбэк хода — только по цепочке**, автоподбора нет; `None` (неопознанная или
  содержательная ошибка) фолбэк НЕ запускает, но ход обязан завершиться `error`, а не штатным
  finished. Классификатор (`TurnErrorClassifier`) работает с СЫРЫМ текстом: по русской
  формулировке 429/529 не распознаются. Отказ ВЫХОДА В СЕТЬ отделён от отказа провайдера:
  мёртвый канал наружу лечится повтором той же пары, соседняя модель пойдёт тем же прокси.

**Перед правками в `ClaudeHomeServer.Llm/` — прочитай
[docs/architecture/llm-providers.md](docs/architecture/llm-providers.md)** (BareMode и карта
`CLAUDE-local.md`, `RecallInTurnText`, смена провайдера у начатого чата, тексты отказов,
паспорта ходов и разведение отказов сети); слоты и таблица назначений —
[model-presets-and-tiers.md](docs/features/model-presets-and-tiers.md), цепочки фолбэка —
[ADR-007](docs/adr/ADR-007-model-preset-chains.md) §4.

**Внешний доступ к локальной модели** — фасад `/ext/llm`: `POST /ext/llm/v1/messages` (Anthropic), `POST /ext/llm/v1/chat/completions` (OpenAI) под ключом площадки `ccsk_…` (`x-api-key` / `Authorization: Bearer`); прокси напрямую в vLLM, ключ до чтения тела, квота токенов на ключ (Europe/Moscow), слот из единственного `LocalEngineBusyTracker`; выдача/отзыв только админом (REST `api/admin/external-llm/*`, MCP нет), `ExternalLlm:Enabled` — выключенный отвечает 404; контракт, отказы, расход и ops-чек-лист — [local-model-external-access.md](docs/features/local-model-external-access.md).

## Генератор картинок (Services/Images)

Слой драйверов `IImageGenerator` (fal.ai, glif) за роутером `ImageGenerationService`; провайдера и
модель админ выбирает отдельно для каждого места `ImagePlaces`: `persona-avatar` и `image-editor` (у
редактора — лишь умолчание). **Явно выбранного провайдера не подменяем**, переход — только в
«Автоматически»; не нарисовалось — инициалы, догоняет `ImageBackfillService` ([image-generation.md](docs/features/image-generation.md)).
Локальная генерация (`Services/Images/LocalMedia`) — MCP-сервер `local-media`, ComfyUI на своей GPU; провайдера выбирает админ, облако при отказе — с согласия;
**граф — только из шаблонов `ComfyWorkflows`**: произвольный граф = запись файлов хоста ([local-media.md](docs/features/local-media.md)).
Аудио (музыка, голос, стемы) — там же, модели вне venv ComfyUI идут узлом `CcsAudioWorker` в общей очереди GPU1, веса — только при установке ([ADR-020](docs/adr/ADR-020-local-media-audio.md)).
Обучение LoRA персонажа — op `lora_train` того же узла в общей очереди GPU, одно на инстанс, запуск только кнопкой человека (инструмента у агента нет), веса только в `loras/ccs/<владелец>/`, видимость — только `LoraNamespace.VisibleTo` ([ADR-026](docs/adr/ADR-026-character-lora-training.md)).

## Редактор картинок (ClaudeHomeServer.ImageEditor)

Динамический модуль правки картинок проекта: fal, Higgsfield, локальные модели, правки без ИИ, чат картинки с агентом.
Инварианты и подробности — [backend/ClaudeHomeServer.ImageEditor/CLAUDE.md](backend/ClaudeHomeServer.ImageEditor/CLAUDE.md): файл подхватывается сам при работе с этой папкой.

## Редактор звука (ClaudeHomeServer.AudioEditor)

Динамический модуль озвучки, музыки и обработки звука в чате: fal, Higgsfield, Яндекс, локальные модели, монтаж и склейка без ИИ, «Голоса», агент ([ADR-021](docs/adr/ADR-021-audio-editor-and-generation-panel.md), [audio-editor.md](docs/features/audio-editor.md)).
Инварианты и подробности — [backend/ClaudeHomeServer.AudioEditor/CLAUDE.md](backend/ClaudeHomeServer.AudioEditor/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Раздел «Видео» (Services/Video)

Эфиры телеканалов и лента подписок YouTube за общим `IVideoProvider`; живой кадр рисуется оверлеем над страницами (панель, центральный остров, плавающее окно).
Инварианты и подробности — [backend/ClaudeHomeServer.Video/CLAUDE.md](backend/ClaudeHomeServer.Video/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

**Редактор видео** (сцены между двумя кадрами и фильм из них, `local` / fal / Higgsfield; выбор — вид `video-scene`/`video-film` строки контекста, эфир в рельсе — «Эфир») — отдельный динамический модуль `ClaudeHomeServer.VideoEditor` ([ADR-022](docs/adr/ADR-022-video-editor.md)); инварианты — [backend/ClaudeHomeServer.VideoEditor/CLAUDE.md](backend/ClaudeHomeServer.VideoEditor/CLAUDE.md), подхватывается сам при работе с папкой.

## Контекст хода (Services/ChatContext)

Строка над полем ввода и панель «Контекст» вместо полос «Картинки»/«Звук»/«Видео»; флаг `composer-context-row` снят ([ADR-023](docs/adr/ADR-023-turn-context.md)). Стор — `Services.ChatContext` (Core, ревизия, `409 context_changed`), виды объявляют вертикали слотом `context-kind`, агент — MCP `turn-context`; панель `chatContext` открывает только человек (`revealContextPanel`).
**Основной объект один на чат:** агент его по своей инициативе не меняет (тот же объект не трогает, другой — лишь по просьбе человека, с меткой ✦), усыновители `local_*` в контекст не пишут; выбор живёт в сторе, сырой `Focus` нити — только для `Sync` и засева. Тексты агенту — «строка контекста», без «полос».

## Формат картинок и видео (Services/Media)

Пропорции, ступень и «Точно…» результата, чип «Формат»; сквозная фича (Core, ImageEditor, VideoEditor, фронт) ([ADR-025](docs/adr/ADR-025-media-format.md), контракты — [ADR-025-contracts.md](docs/adr/ADR-025-contracts.md)).
**Арифметика только в `MediaFormatResolver`** (Core), фронт её не повторяет; **хранится желание, а не подмена**; схемы MCP статичны (пропорции модели в `enum` не попадают). Кадры видео подрезаются только по явному формату.

## Статистика локальных моделей

Панель админа «Локальные модели» (текст — vLLM, медиа — ComfyUI), живая скорость и очередь в кольце Ctx, строка ожидания GPU в карточках редакторов; живое — ~1 ч в памяти, история медиа — 7 дней на диске ([ADR-029](docs/adr/ADR-029-local-model-stats.md), [ADR-030](docs/adr/ADR-030-local-media-history.md), [local-model-stats.md](docs/features/local-model-stats.md)).
**Учёт за ход — только шлюз `/gw`** (`LocalModelStats:Enabled` плюс обязательный `LlmGateway:Enabled`, иначе ход идёт напрямую); **атрибуция медиа — только реестр prompt_id `ComfyPromptLedger`** с меткой `LocalJobOrigin` через швы Core.
Чужие чаты — «Чат другого пользователя» без названия и перехода, в карточку — только агрегаты; исключение — медиа-история (ADR-030): админу при серверном флаге видны чужие промпты, результаты и LoRA, файл — только по id записи через шов `IMediaHistoryResultSource`, журнал пишет один реестр и в бэкап не едет; события `local_model_*` в `history.json` не пишутся. **Медиа-шлюз v1** ([ADR-044](docs/adr/ADR-044-media-gateway.md)): площадка RR берёт картинки шлюзом операций шва `ILocalImageMedia` боевого инстанса, а не прокси перед ComfyUI — рубильник `MediaGateway:Enabled`, ключ per-install, журнал шлюза без промпта площадки; устройство — [local-media.md](docs/features/local-media.md).
**Ответы vLLM, ComfyUI и узла — недоверенные:** исключение из их разбора не должно выходить из `BackgroundService` (по умолчанию .NET гасит весь хост).

## Сферы (Services/Spheres, Core/Models/PersonaZone)

Сфера = группа проектов с уставом, командой персон и полкой памяти; за флагом `spheres` ([ADR-024](docs/adr/ADR-024-spheres.md), [spheres.md](docs/features/spheres.md)).
**Зона персоны — только через `PersonaZone` + `ISphereDirectory`** (fail-closed); состав сферы и зону её персон меняет **только человек**, MCP отказывает.

## Значок проекта (Services/ProjectIcons)

Значок от модели — **не картинка**: модель отдаёт имя иконки из белого списка lucide (`LucideGlyphs`), разметки от модели не приходит никогда; любой сбой молча оставляет инициалы. Своя картинка владельца (`Kind = Image`, загрузка с компа) живёт в `data/project-icon-images/`, **не в `project-icons/`** — тот каталог сносит стартовая миграция; показ только через `<img>`.
Контракт ответа, двухходовая схема подбора, белый список и форма хранения — [ADR-009](docs/adr/ADR-009-project-icon-glyph.md); тексты интерфейса — [docs/features/project-icon-glyphs.md](docs/features/project-icon-glyphs.md).

## Уборка карты проекта (Services/Docs)

Кнопка в настройках проекта проверяет корневой `CLAUDE.md` (размер, длинные секции, мёртвые ссылки, вложенные карты) и предлагает, что прибрать.
Запись — только по явной отметке человека, а **вынос секции кнопкой не делается никогда** (цена ошибки — потеря знания, оплаченного инцидентами), регулярной автоматики тоже нет.
Устройство двух фаз — [docs/features/project-map-hygiene.md](docs/features/project-map-hygiene.md), план — [project-map-hygiene-plan-2026-09.md](docs/research/project-map-hygiene-plan-2026-09.md).

## Раздел «Архитектура» (Viaduct)

C4-схема проекта в Viaduct (sandbox-iframe), модель — `docs/architecture/model.viaduct.json` под git; динамический модуль + MF-remote, фич-флага нет. **Код Viaduct здесь не правится.**
Инварианты и подробности — [backend/ClaudeHomeServer.Architecture/CLAUDE.md](backend/ClaudeHomeServer.Architecture/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Плагины (ClaudeHomeServer.Plugins) — в работе
Пакет владельца из существующих примитивов: навыки и команды — нативный формат CLI через `--plugin-dir`, панель — iframe без `allow-same-origin` с мостом v1, сеть — прокси `net:{host}`; флаги `plugins-mvp`, `plugins-build-yourself` ([ADR-031](docs/adr/ADR-031-plugins.md)). Пакеты — только в `data/plugins/{owner}`, не в общих каталогах CLI; ставит и выдаёт права только человек. Серверная вертикаль `ClaudeHomeServer.Plugins` (PluginStore, IPluginDirSource) — [CLAUDE.md](backend/ClaudeHomeServer.Plugins/CLAUDE.md); устройство и правила правок — [docs/architecture/plugins.md](docs/architecture/plugins.md).

## Внутренние подсистемы (Services/Composition)

Внутренние границы продукта — **подсистемы**, контракт
[`IAppSubsystem.cs`](backend/ClaudeHomeServer.Core/Services/Composition/IAppSubsystem.cs)
(`Key`/`Title`/`Register` плюс `AddSubsystems`). Не путать с **внешними модулями** YARP
(`Services/Modules`, `IModule`/`ModuleRegistry`): те живут в отдельном процессе за
реверс-прокси, эти — внутри Microsoft DI, без выгрузки и hot-plug. Общая инфраструктура —
`ClaudeHomeServer.Core` (ноль `PackageReference`), направление ссылок
`Main → Vertical → Core`; швы заводятся по фактической потребности, не впрок.

Курс — Этап 5: вынести в отдельные `.csproj` ВСЕ вертикали, критерий успеха — в `Services/`
не остаётся ни одной папки вертикали, Main = композиция + контроллеры + ядро сессий. Статус,
список вынесенного, метрика и разбор промахов оценки —
[ADR-014](docs/adr/ADR-014-internal-subsystems.md). Состав таблицы `Boundaries` в карте не
держим намеренно: источник правды — таблица в коде, а устаревший список хуже его отсутствия.

**Правило зависимостей:** вертикаль зависит от спины (`Microsoft.*`, `Models`,
`Services.Http`/`Composition`/`Mcp`) и от явных швов (например, `IDeviceExecChannel`), но
НИКОГДА от другой вертикали напрямую. Нужна связь — два пути: событие `TurnEventBus`
([ADR-013](docs/adr/ADR-013-turn-event-bus.md)) либо явный интерфейс-шов. Держат правило
сторожа `SubsystemBoundaryTests` и `SubsystemBoundaryCoverageTests` (default-deny +
точечный allow-list, источник правды — сборка) плюс регрессия IL-скана
`IlBoundaryRegressionTests`.

**Реестр, который наполняют разные слои, а читает REST-гейт, кладётся в спину, а не внутрь
питающей вертикали** — иначе из него вырастает цикл между вертикалями (так и родился
`Services/TranscriptRoots.cs`: реестр внутри `WorkflowAgentParser` дал цикл `Llm ⇄ Execution`).

Грабли, на которых сторож остаётся зелёным при сломанной границе:

- **Дубль записи в `Boundaries` не ловит ни один сторож**: `ToHashSet()` по `NamespaceRoot`
  схлопывает вторую запись, и покрытие считается выполненным. Видно только по расхождению
  числа тестов.
- **Без форс-загрузки сборок сторож проходит вакуумно** (мутацией доказано: 17/17 зелёных при
  нулевом наборе) — новая вертикаль обязана добавить строку `typeof(...).Assembly` в
  статические конструкторы сторожей.
- **Объём выноса меряется заглушками до сходимости, а не одной пробной сборкой**: Roslyn
  встаёт на фазе объявлений и не идёт в тела методов (на `Llm` первый прогон обещал 14 ошибок
  вместо настоящих 90). Скрытое чаще оказывается **спиной**, а она лечится переносом в Core с
  сохранением namespace, а не швом: ссылка `Vertical → Main` невозможна по построению.
- Чего IL-скан не видит и не увидит: `Reflection.Emit`, `Type.GetType(string)` и рефлексия,
  рантайм-резолвы по атрибутам. Устройство сторожей целиком — ADR-014, раздел «Устройство
  сторожей границ».

**Отключаемость подсистемы:** тумблер `Subsystems:{Key}:Enabled` (нет секции = включена),
единственная точка чтения — `SubsystemGate.IsEnabled`, инлайновых `config.GetValue` не
заводить. У выключенной подсистемы `Register` не вызывается, поэтому **обязательный параметр
конструктора от отключаемой вертикали вне её самой — дефект**; легальны `?.`/`?? []`, ранний
выход по `is null`, честный 503 с причиной; 500 и необработанное исключение — нет. Исключение
— `llm`: она не отключается, ядро сессий зависит от неё обязательно (ADR-014, «Неотключаемые
подсистемы»). Гейт ставится **на регистрацию**: пост-хок удаление дескрипторов не видит
регистрацию через `ImplementationFactory`. Маршруты с гейтом теряют только **динамические модули**
(шесть вертикалей + `__stub`, реестр `DynamicModules`): их часть подключается только загруженной (`ModuleLoader`). Прочие вертикали **с
контроллерами** (сейчас — plugins) — `ProjectReference`-сборки под Web SDK, их `ApplicationPart` автоподключается MSBuild, отказ — 503 в них; у
вертикалей без контроллеров — на уровне MCP-контекстов. Гейта удаления по имени сборки нет (fa922fe7c). Пилот (Notes) — ADR-014.

**Штаб (`Services/Team`) вынесен из `SessionManager`, но отдельным `.csproj` не выносится** —
десятки обращений к базовым операциям ядра, фасад на них дороже оставляемого. Швов ровно
**четыре** (`ITeamSessionDirectory`, `ITeamHistoryStore`, `ITeamRunState`, `ITeamTurnIntake`
в `Services/Team/TeamCoreSeams.cs`): новые не заводим, достраиваем существующие. Фактура —
[team-di-migration-2026-09.md](docs/research/team-di-migration-2026-09.md), решение и его
цена — ADR-014.

## Claude Code CLI subprocess

`ClaudeSession` запускает: `claude --print --output-format stream-json --input-format stream-json --include-partial-messages --permission-prompt-tool stdio [--resume <id>]`

WorkingDirectory = `project.RootPath`. Маппинг `stream-json` → `ServerMessage` —
[llm-providers.md](docs/architecture/llm-providers.md), раздел «Маппинг stream-json».

## MCP-серверы продукта (mcp/*)

Транспорта два. Продуктовые серверы живут в Kestrel по **MCP-over-HTTP**
([ADR-012](docs/adr/ADR-012-mcp-over-http-transport.md)): тулсет в `Services/Mcp/Http` плюс
общий `POST /mcp/{name}[/{хвост}]`, node-процесса нет вовсе. Хвост маршрута несёт контекст вызова
(сессия-вызыватель, у `memory` — персона и проект), по нему тулсет живьём резолвит
проект/персону/привязки; владелец берётся из claim `sub` сервисного JWT, не из маршрута.
На stdio остались только внешние модули;
у `watch`, `websearch` и `higgsfield` stdio-ветки отката нет вовсе. Замороженные
`mcp/*-server/index.js` — ветки отката под `Mcp:HttpTransport=false`.

- **Состав `tools/list` не зависит от ХОДА** (от свойств сессии — может): он входит в
  сигнатуру запуска CLI, и любая зависимость от свойства хода перезапускает процесс со ВСЕМИ
  MCP-серверами («Stream closed», «No such tool available»). Ограничения по ходу — на
  бэкенде (`[DenyOnDelegatedTurn]`, `DelegatedTurnGate` fail-closed); сторож —
  `McpToolsetStabilityTests`.
- **Транспорт — только `http` на адресе из `ResolveTasksApiUrl`**: по https CLI молча теряет
  инструмент. `NO_PROXY` бэкенд ставит на каждый ход, иначе локальный запрос уедет в прокси;
  заголовки контекста шлёт КЛИЕНТ — что не положено в `headers` конфига, до бэкенда не доедет.
- **Не плодить однокоренные имена инструментов** с пересекающейся семантикой (`execute` vs
  `complete` — LLM путает).

**Личный реестр MCP-серверов** (внешние серверы владельца) — **allow-list, единственная модель**: сервер не едет никуда, пока не включён в проекте чата ИЛИ выдан персоне чата; вне проекта — по `AllowOutsideProjects`. Каталог по официальному реестру — источник предложения, а не доверия: ссылка на него хранится как `McpCatalogRef`, а НЕ новым значением enum `Source` (откат кода унёс бы `mcp-servers.json` всех владельцев в `.corrupt`), и allow-list рантайм-флагов `uvx` ПУСТ — `--from`/`--with`/`--index*` подменяют источник пакета.

Состав инструментов, `websearch`, живучесть stdio-цикла и грабли HTTPS-деплоя («fetch failed» у всех инструментов при живом бэкенде → явный `McpTasksApiUrl`) — [docs/architecture/mcp-servers.md](docs/architecture/mcp-servers.md); реестр, каталог и вход по OAuth — [docs/architecture/mcp-registry.md](docs/architecture/mcp-registry.md).

## Заметки и Знания (Dify RAG)

Заметки — Obsidian-совместимый markdown-vault (`[[wikilinks]]`, backlinks, граф): настоящие
`.md` в личном vault `data/notes/{userId}` + `notes/` проектов. Знания — менеджер
Dify-датасетов, и Dify тут источник истины. Ключ Dify общий на инстанс, поэтому единственная
граница между владельцами — **проверка релевантности датасета на КАЖДОМ `{id}`-эндпоинте**
(иначе 403); контуры Dev/Prod на одном Dify разводит `Dify:Namespace` — без него дев-стенд
лезет в боевые датасеты.
**Перед правками — прочитай [docs/architecture/knowledge.md](docs/architecture/knowledge.md)**
(синк по хешам, lifecycle-каскады, реконсайлер упавших документов).

## Интеграция с мессенджерами (Max / Telegram) — не реализовано

Полноценный чат с Claude через мессенджер делать **не надо** — он не отрендерит diff/артефакты/виджеты; оправдывает интеграцию только уведомление о завершении задач и ответ на permission-запросы. **Max для ботов закрыт** (только верифицированные юрлица РФ). Исследование и архитектура — [docs/research/messenger-integration.md](docs/research/messenger-integration.md).

## Персоны

«Персоны = контакты, Чаты = разговоры»: персона — отдельная per-owner сущность
(`data/personas.json`, не .md-агент); чат с персоной = `Session.PersonaId`, слой персоны
пересобирается каждый ход. Инварианты: у задач `PersonaId != null ⇒ Assignee = Claude`
(`TaskManager.NormalizePersonaAssignee`); доступы — `Persona.Access` →
`PersonaAccessPolicy` (disallowed-инструменты), `Persona.Tools` гейтит tasks/notes/web.

**Перед правками в персонах (промпт, память, групповые чаты, пантеон OmO, аватары, MCP
personas/memory) — прочитай [docs/architecture/personas.md](docs/architecture/personas.md).**

## Канал устройства (ClaudeHomeServer.Devices)

Серверная половина агента локальных проектов ([ADR-016](docs/adr/ADR-016-local-projects.md)): реестр и сопряжение устройств, хаб `/hubs/devices`, канал исполнения; руки ADR-008 удалены 2026-09-30.
Инварианты и подробности — [backend/ClaudeHomeServer.Devices/CLAUDE.md](backend/ClaudeHomeServer.Devices/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Механики OmO в чатах

Тексты — переводы oh-my-openagent ([docs/omo/adoption.md](docs/omo/adoption.md)); рантайм —
`OmoPrompts*.cs` в `ClaudeHomeServer.Prompts` (генерируются скриптом docs/omo/gen-omo-prompts.ps1).
Главное — цикл «до готово»: фич-флага нет, работает у всех, включается тумблером поля ввода
(`SetWorkLoopAsync` → `Session.WorkLoop`). Детали —
[docs/architecture/features.md](docs/architecture/features.md), раздел «Механики OmO».

## REST API

Все эндпоинты (кроме `/api/auth/login`) и SignalR-хаб `/hubs/session` — под `[Authorize]`;
схема — **JWT Bearer**, токен выдаёт `POST /api/auth/login` по паре `{ username, password }`
(вход под rate-limit). Новая ручка без `[Authorize]` — дыра наружу.
Справочник эндпоинтов, методы хаба и события — [docs/architecture/api.md](docs/architecture/api.md)
(источник правды — контроллеры); удалённый доступ —
[docs/operations/remote-access.md](docs/operations/remote-access.md).

## Выкатка на бой из веб-морды (`Services/Deploy`)

Пункт меню «Выкатить на бой» — сигнал трей-раннеру именованным событием Windows (не путать с выкаткой прода из чата, ADR-010).

Инварианты и подробности — [backend/ClaudeHomeServer.Deploy/CLAUDE.md](backend/ClaudeHomeServer.Deploy/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Питание машины из веб-морды (`Services/Power`)

Пункт меню аватара «Питание компьютера» гасит, перезагружает или усыпляет машину, на которой
крутится продукт; команду отдаёт САМ бэкенд, трей-раннер тут ни при чём. Замков три и они
независимы: роль admin, `PowerControl:Enabled` (false по умолчанию) и платформа —
**скрывать пункт в UI без серверной проверки нельзя**, веб-морда торчит наружу.

Инварианты и подробности — [backend/ClaudeHomeServer/Services/Power/CLAUDE.md](backend/ClaudeHomeServer/Services/Power/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Пульт удалённых команд (`Services/RemoteCommands`)

Пункт меню аватара «Пульт управления» запускает и останавливает машинные процессы хоста
(туннель VS Code, Dify, службы Windows). Реестр действий живёт **только** в машинном
`appsettings.Local.json`: из веб-морды команды не заводятся никогда — поле произвольной
команды = RCE, по HTTP ездит один лишь `Key`. Замков два: роль admin и `RemoteCommands:Enabled`
(false по умолчанию).

Инварианты и подробности — [backend/ClaudeHomeServer/Services/RemoteCommands/CLAUDE.md](backend/ClaudeHomeServer/Services/RemoteCommands/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Observability (OpenTelemetry)

OpenTelemetry в двух режимах: dev → Aspire Dashboard, prod → SigNoz; алерты приезжают в уведомления, инциденты разбираются детерминированным кодом.

Инварианты и подробности — [backend/ClaudeHomeServer/Telemetry/CLAUDE.md](backend/ClaudeHomeServer/Telemetry/CLAUDE.md): файл подхватывается сам при работе с этой папкой; при правках со стороны фронтенда открой его руками.

## Реализовано

Ядро: вход по паре `{username, password}` с JWT (раздел «REST API»), проекты, сессии, чат (вложения/голос/режимы ⚡📋❓), файловый менеджер с diff/revert, empty states.

Поверх ядра: виджеты в чате (sandbox-iframe + строгая CSP), артефакты сессии, продуктовая история «Что нового», плагин oh-my-claudecode, задачи v3, бэкапы каталога `data`, панель
«Документация», панель «Сервисы» (дев-серверы проекта в iframe через прокси `/preview/**` —
**ключи и эндпоинты остались `preview`**, переименована только подпись), ридер ссылок
([ADR-005](docs/adr/ADR-005-link-reader-server.md)), голосовой режим чата и разговор без рук,
архив чатов, контекстные замечания к плану, серверные сторожа чатов.

Инварианты, которые по коду и по дереву репозитория не восстановишь:

- **Голосовой формат держат ДВЕ точки промпта** — секция `voice-mode` и оговорка последним
  блоком слоя персоны: без второй слот «Формат ответов» персоны перебивает правило, слой
  клеится после секций.
- **Маркер `<voice>` режется только ВНЕ блоков кода и остаётся в транскрипте**: иначе
  `--resume` теряет пример формата, а ответ, показывающий маркер примером, обрывается на
  экране навсегда — у всех, включая тех, у кого стиль выключен.
- **В петле разговора распознавание и озвучка не пересекаются никогда** — иначе эхо.
- Коды `POST /api/tts` 503 `not_configured` / 502 `upstream` — контракт фолбэка на голос
  браузера, менять осознанно.
- **Долгое ожидание внешнего события — только серверный сторож `watch_start`**: Monitor и
  `run_in_background` харнесса живут внутри процесса CLI и умирают вместе с ним
  ([ADR-013](docs/adr/ADR-013-server-chat-watchdogs.md)).

Командная работа — единый контур фичи: штаб «Командной реализации» привязан к фиче (`SessionTeamImplement.FeatureId`), стадия и волна вычисляются из задач, будильник у фичи один: у фич без штаба — накопительный бюджет пробуждений, у штабной — серия без продвижения задач (поправка ADR-043 §4, 12.12.2026) ([ADR-043](docs/adr/ADR-043-feature-team-unified-loop.md), подробности — [team-implement-mode.md](docs/architecture/team-implement-mode.md)).
Детали каждой фичи — [docs/architecture/features.md](docs/architecture/features.md).

## Фич-флаги (feature toggles)

Dark launch: фича коммитится выключенной и включается per-user в меню «Экспериментальные функции». Реестр (source of truth) — в коде: `FeatureFlagCatalog.All` ([Models/FeatureFlag.cs](backend/ClaudeHomeServer.Core/Models/FeatureFlag.cs)), там же у каждого ключа title и описание; хранение — override в `data/users.json`; фронт — стор [lib/featureFlags.ts](frontend/src/lib/featureFlags.ts), хук `useFeature(FLAGS.key)`.
Перечня флагов карта не держит: он протухает быстрее всего остального. Активные (6) — `workspace-destructive`, `spheres`, `plugins-mvp`, `plugins-build-yourself`, `shared-projects`, `llm-wiki`; снятые (24): chat-context, chat-branch, visual-plan, specialty-prompt-sections, chat-auto-archive, mcp-catalog, project-map-hygiene, image-editor, local-projects, local-media-default, audio-editor, midi-editor, image-panel-v5, video-editor, media-format, а в ноябре 2026 ещё 9 — character-smart-photos, character-face-swap, local-model-stats, turn-plan-feature-mode, features-overview, prompt-cache, change-dossiers-recall, turn-auto-resume, notes-wiki-unified (последний сведён к `llm-wiki`).
**Пометки «за флагом …» в доках — исторические**, актуальный состав только в каталоге кода (ADR-013, например, до сих пор описывает сторожей чатов как флажных — флаг снят 2026-09-01).

Флаги, снятые после dark launch, работают у всех безусловно: ассистент по умолчанию и
знакомство ([onboarding-intro.md](docs/architecture/onboarding-intro.md),
[project-onboarding-v2.md](docs/features/project-onboarding-v2.md)), фон проекта
([ADR-008](docs/adr/ADR-008-project-background-generation.md),
[project-backgrounds.md](docs/features/project-backgrounds.md)), карточка доклада о
завершённой задаче ([task-completion-report.md](docs/features/task-completion-report.md)),
серверные сторожа чатов ([ADR-013](docs/adr/ADR-013-server-chat-watchdogs.md)), руки (ADR-016 §7),
темы чатов проекта ([chat-subjects.md](docs/features/chat-subjects.md)) и встроенная интеграция Higgsfield — её доставка в ход, предохранитель «Отключить» и отсутствие тумблера
в интерфейсе разобраны в [mcp-registry.md](docs/architecture/mcp-registry.md).

**Как добавить новый флаг (3 шага):**
1. Бэк: добавить строку в `FeatureFlagCatalog.All` (`key`, `title`, `description`, `Default: false`, `stage`).
2. Фронт: добавить ключ в const `FLAGS` в `lib/featureFlags.ts`.
3. Обернуть фичу: `{ useFeature(FLAGS.myFeature) && <MyFeature /> }`.

Тумблер в модалке появится сам (рендерится из каталога). Ключи дублируются в двух местах
(C#-каталог и TS-`FLAGS`) — при переименовании править оба.

## Агенты (.claude/agents/)

Персоны-консультанты едут в per-run JSON-файле `--agents` (CLI ≥ 2.1.281); механизм,
откат (`Persona:AgentFiles`) и миграция — [personas.md](docs/architecture/personas.md#агенты--claudeagents).
Версионируются только общие проектные агенты (точечные `!`-исключения в .gitignore):

| Агент | Роль |
|---|---|
| `scout` | разведка по коду: «где в коде X», «кто ещё зовёт Y» — возвращает список файл:строка, читает вместо тебя, не засоряя твой контекст |
| `designer` | ревью UI-изменений по [docs/design/guidelines.md](docs/design/guidelines.md); запускается только по явному согласию — перед коммитом заметного UI его предлагают, а не вызывают молча |

## Конфигурация

Машинно-специфичные значения (локальные пути, секреты, локальные URL) **не правим в
отслеживаемых `appsettings*.json`** — только в `backend/ClaudeHomeServer/appsettings.Local.json`
(в `.gitignore`, у каждого свой; образец — `appsettings.Local.example.json`). Порядок загрузки
и подключение — [conventions.md](docs/architecture/conventions.md), раздел «Конфигурация».

## Соглашения

Полная версия с разбором граблей — [docs/architecture/conventions.md](docs/architecture/conventions.md).
Главное:

- **ВАЖНО: CI гоняет тесты на Linux** (`ubuntu-latest`), а разработка идёт на Windows — тесты
  обязаны быть платформонезависимыми: пути от `Path.GetTempPath()` + `Path.Combine`, ожидание
  **события** через `TaskCompletionSource`, а не `Task.Delay`. На итеративную правку —
  `dotnet test --filter "FullyQualifiedName~<Набор>"`, полный прогон — CI и гейт мержа (`docs/operations/testing.md`).
- **Тесты — наборы и шарды:** Fast = исключение категорий `Host`/`Slow`/`Integration`/`Node`/`Bench`;
  класс с `TestWebApplicationFactory` — `[Trait("Category","Host")]` (сторож), медленный метод без
  хоста — `Slow`; монолит режется по классам (CI, `run_tests` с `TestRuns:MonolithShards`), коллекции
  xunit определяются в самой тестовой сборке. Устройство и пределы — [testing.md](docs/operations/testing.md).
- **Мутацию доказывай в копии `scripts/mutation-copy.sh create`, по окончании — `remove`**; дерево руками в `/tmp` не копировать (холодная сборка мимо гейта и мусор) — [testing.md](docs/operations/testing.md#мутации-в-копии).
- **Одна папка — один проект на владельца** (`ProjectManager.EnsureRootFree`, 400 при повторе):
  датасет Dify ключуется по `RootPath`. У разных владельцев общая папка допустима.
- **Удаление чата уносит и транскрипт claude CLI** во всех профилях. Инвариант: только файл с
  точным именем `{csid}.jsonl`, никогда по маске и никогда сама папка (один `~/.claude` делят
  все инстансы плюс интерактивные сессии пользователя). `resumeSessionId` валидируется белым
  списком `^[A-Za-z0-9_-]{1,128}$` — иначе `".."` снёс бы всю папку `data`.
- **`UpdatedAt` не двигают ни настройки чата, ни архивация/возврат** — по нему идут сортировка,
  секции дерева и непрочитанность; признак архива производный
  (`IsArchived = ArchivedAt != null && UpdatedAt <= ArchivedAt`), поэтому любая активность
  возвращает чат из архива сама. Срок временного чата считается от `Session.ExpiryAnchor`.
- **Новое хранилище → сверься с бэкапом**: всё в `data/` попадает в архив по умолчанию, секреты —
  в `BackupPaths.SecretFileNames`, сторы вне `data/` — в `BackupCore.CopyDataTo`, ломающее
  изменение формата = инкремент `BackupSchema.Version`.
- **Единственные точки, которые нельзя дублировать своей реализацией:** `SafePath.Join` —
  защита от path traversal (из вертикали звать Core-примитив напрямую, обращение через
  форвардеры `FileService` сторож границ ловит как ссылку на чужую вертикаль); `MarkdownFence` —
  разбор ```-заборов; `AddQuietHttpClient` — HTTP-клиент к опциональной зависимости (дефолтный
  логгер печатает каждый провал как Error со стектрейсом и забивает консоль).
- Хранилище проектов — `data/projects.json`; метаданные сессий — `data/sessions.json`, история
  чата — `data/sessions/{claudeSessionId}/history.json`, resume через `--resume`.
- Комментарии в коде по-русски.

## Коммиты

**Conventional Commits** `type(scope): описание`, сообщения **по-русски**, атомарно — одно
логическое изменение на коммит; трейлер `Co-Authored-By: <модель> <noreply@<домен вендора>>`
(таблица вендоров — в [conventions.md](docs/architecture/conventions.md)).

`commit`/`push` — только по явной просьбе. **Исключение — цепочка задач-исполнителей в общем
worktree** (задача трекера с явно заданным `worktreePath`): исполнитель коммитит свои файлы
локально сам, как только его критерии зелёные, не дожидаясь просьбы (`push`, PR и мерж — всё
равно по просьбе). Причина — инцидент 2026-09-01: untracked-файлы не защищены ни git reflog,
ни `fsck`, и окно до коммита равно окну необратимой потери.
