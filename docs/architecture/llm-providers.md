# LLM-провайдеры (Services/Llm)

> Подробная документация подсистемы. Выжимка и инварианты — в [CLAUDE.md](../../CLAUDE.md),
> раздел «LLM-провайдеры». Читать перед правками в `Services/Llm/`, конфиге `LlmProviders`,
> фоновых one-shot действиях и всём, что касается запуска claude CLI.

## Локальный LLM-движок (Ollama / llama-server)

Для бесплатных фоновых one-shot задач и голосового режима «Локальная» используется
локальный движок. Два бэкенда под единым интерфейсом `ILocalLlmClient`
(`Services/Llm/LocalLlm.cs`):

- **Ollama** (`OllamaClient`) — диалект `POST /api/chat`, NDJSON-стрим, схема через
  `format: <schema>`, `think:false`, `keep_alive`, `options.num_ctx/num_predict`.
  Ветка отката: конфиг читается из `Ollama:*` (прежние ключи) или `LocalLlm:*`
  (новая секция).
- **llama-server** (`LlamaServerClient`) — диалект `POST /v1/chat/completions`,
  SSE-стрим (`data: …`, терминатор `[DONE]`), `response_format: json_schema` (либо
  `json_object` для строки `"json"`), `chat_template_kwargs: {enable_thinking:false}`
  для подавления размышлений + страховка `ThinkingStripper` срезает `<think>…</think>`
  из ответа. `numCtx` НЕ передаётся — контекст фиксируется ключом `-c` при старте
  сервера; `Ollama:Profiles:*:NumCtx` игнорируется (один warning при старте).

**Инвариант: `reasoning_format:"none"` несовместим с грамматикой `json_schema`.**
Вместе они роняют llama-server ещё ДО генерации — 400 «Failed to initialize samplers:
Unexpected empty grammar stack after accepting piece: `<think>`»: грамматика схемы не
допускает токен `<think>`, который Qwen3 всё равно эмитит при `reasoning_format:none`.
Симптом был бы незаметным и дорогим — каждое фоновое действие со строгой схемой
(`OllamaActionRankService` и все места с `jsonFormat`) молча уходило бы в платный
фолбэк на claude. Поэтому ключ шлётся ТОЛЬКО когда грамматики нет: свободный текст,
`json_object`, разговорный ход. Подавление размышлений при этом не теряется —
`enable_thinking:false` справляется сам. Проверено на живом сервере (b10666, Qwen3 14B,
29.08), сторож — `LlamaServerClientTests.ChatJsonAsync_СоСхемой_НеШлётReasoningFormat`.

Выбор движка — `LocalLlm:Provider`: `ollama` (по умолчанию) или `llama-server`.
`LocalLlmOptions.Read(IConfiguration)` — единственная точка чтения транспорта с
приоритетом `LocalLlm:*` → `Ollama:*` → дефолт. Потребители (`CheapTextRunner`,
`LocalActionRouter`, `LocalActionPresetService`, `OllamaActionRankService`,
`SessionManager`, `UsageController`) держат `ILocalLlmClient` — смена движка для
них бесплатна.

Регистрация — `Program.cs`: обе реализации как singleton, `ILocalLlmClient` —
фабрика, выбирающая по `LocalLlmOptions.Provider`. Тихие HTTP-логгеры на оба
имени (`QuietHttpClient`); прогрев `WarmUpAsync` идёт через интерфейс. Учёт расхода
— `SpendRecord.Provider = "llama-server"` (добавлено в `SpendSources.IsFree`),
стоимость 0; UI получает активный движок через `OllamaUsageInfo.Provider`
(имя DTO не переименовано, контракт публичный).

Маршрутизация действий (`Ollama:Actions`, `Ollama:Profiles`, `LocalActionOverridesStore`,
пресеты) — НЕ зависит от движка: это «куда идёт действие», а не «как разговаривать
с локалью».

## Сторонние облачные LLM-провайдеры

Единственный рантайм — claude CLI (`Llm/Claude/ClaudeSession`). Сторонние провайдеры
с Anthropic-совместимым эндпоинтом (DeepSeek, GLM) подключаются env-оверрайдами
процесса на каждый ход: `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
`ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_OPUS_MODEL` (= модель сессии),
`ANTHROPIC_DEFAULT_SONNET_MODEL` (= `MediumModel`, пусто — модель сессии),
`ANTHROPIC_DEFAULT_HAIKU_MODEL`/`CLAUDE_CODE_SUBAGENT_MODEL` (= `SmallModel`),
плюс `ExtraEnv` провайдера (у GLM — `API_TIMEOUT_MS`). Весь функционал CLI (скиллы,
субагенты, workflow, план, compact, MCP, permissions, resume) работает одинаково
у всех провайдеров.

**Форс модели сабагента и потолок Workflow (CLI 2.1.300).** `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`
— булев флаг (значение `"1"`; CLI 2.1.299 разбирает переменную как bool — истина только
`1`/`true`/`yes`/`on`, id модели молча выключает форс): включённый форс гонит ВСЕ сабагенты
на `CLAUDE_CODE_SUBAGENT_MODEL` (= `SmallModel`), игнорируя `model:` во frontmatter агента
и per-spawn override, а CLI при форсе убирает параметр `model` из схемы инструмента Agent:
у стороннего/локального провайдера чужой пин (opus/конкретный id) уехал бы на его эндпоинт
и дал 401. У родного Claude форс не ставится (`BuildCliEnv = null`) — пин haiku/sonnet
агентом легален. `CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`
(1–256) — потолок параллельных агентов Workflow; ставится только локальным провайдерам
(vLLM: три prefill по 63k душат decode соседей, выше трёх отдача почти не растёт —
ключ провайдера задаётся в `appsettings.Local.json` (формат: `LlmProviders:<ключ>:WorkflowMaxConcurrentAgents=3`), облачные не трогаем.
`CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` — явная модель субагентов Workflow (пусто — CLI
применяет `CLAUDE_CODE_SUBAGENT_MODEL`). Все три ключа в `ProviderEnvKeys`: унаследованное
значение с машины вычищается на каждом запуске.

- **Конфиг** — секция `LlmProviders` (словарь key → провайдер): `DisplayName`,
  `AnthropicBaseUrl` (для CLI), `ApiBaseUrl` (нативный API — баланс, GET /models),
  `ApiKey` (в appsettings.Local.json; пустой = провайдер выключен и модели скрыты),
  `MediumModel` (соннет-слот CLI; пусто — модель сессии), `SmallModel` (haiku-слот
  и субагенты), `Balance` (вид источника баланса: `deepseek` = GET /user/balance;
  пусто — без баланса, как у GLM), `QueryModelsApi`, `SupportsImages`, `Models`
  (Id/DisplayName/ContextWindow/цены $ за 1M — по ним считается стоимость хода).
- **`LlmProviderRegistry`** — резолв провайдера из `Session.Model` (по каталогу
  моделей, затем по префиксу ключа; провайдер не персистится), `CapabilitiesFor`,
  `BuildCliEnv`, `ComputeCost` (на стороннем эндпоинте total_cost_usd от CLI
  считается по ценам Anthropic — пересчитываем по ценам конфига; без цен — null).
- **Guard**: смена провайдера отказывает на идущем ходе. Контекст живёт у эндпоинта,
  но транскрипт CLI локальный, поэтому переезд — это его копия в профиль цели
  (`MigrateProviderAsync`, одна точка на настройки чата и кнопку «Продолжить на …»).
  Транскрипт не найден — переносить нечего, смена проходит; найден, но не скопировался — 400.
  Ограничение ветки «переносить нечего»: `ClaudeSessionId` чата при этом остаётся, и `--resume`
  в целевом профиле файла не найдёт («No conversation found»). Регрессией это не является —
  в исходном профиле resume был сломан ровно так же, — но ветка стала штатной, поэтому
  ограничение названо явно, а не подразумевается.
  Отдельный отказ — десктопный чат на стороннего провайдера: в его транскрипте кадры рабочего
  стола (ADR-008). Ротация внутри пула подписок Claude при этом разрешена.
  Модель, которой нет ни у одного провайдера, — честный 400 («не найдена среди настроенных»)
  независимо от того, настроен ли пул подписок: родную модель от мусорного id отличает форма
  id (`LlmProviderRegistry.IsNativeClaudeModel`), а не наличие аккаунтов.
- **Аккаунт пула у чата не переставляем без нужды.** Смена модели в пределах родного Claude
  оставляет `Session.Provider` как есть, пока текущий аккаунт модель тянет (`SupportsModel`):
  транскрипт лежит в профиле именно этого аккаунта, а `Pick` при равных тарифах тай-брейкает
  случайно. `Pick` зовётся, только когда аккаунт модель не тянет (Opus на плане без Opus) или
  чат возвращается со стороннего провайдера. Переезд между аккаунтами пула по автовыбору идёт
  без разделителя в ленте — ротация подписок тихая, маркер только при смене типа поставщика.
- **Перенос чатов детского предмета при смене маршрута (Т2e/Т2e2).** `PUT child-profile` приводит
  поля чатов предмета (персона, поставщик, модель) к ЖИВОМУ маршруту через
  `ProviderMigration.RepinChildSubjectAsync`; при смене поставщика транскрипт копируется в профиль
  нового (общий `MoveTranscript` с `MigrateProviderAsync`). Цель — ровно `ProviderKey` предмета,
  `Pick` не зовётся никогда (И2′). Очередь одна на процесс, маршрут читается на каждый чат. Чат с
  идущим ходом пропускается (копия неполного транскрипта потеряла бы хвост) и догоняется следующим
  PUT; сбой одного чата — лог, остальные переносятся.
- **Слоты моделей и таблица назначений** (уровень 2 и 3 диалога «Поставщики моделей»).
  Слоты **двухуровневые**: личный per-user слот (`User.ModelTierStrong|Medium|Weak`) поверх
  глобального инстанса (`AppSettings.ModelTierStrong|Medium|Weak`,
  `AppSettingsService.TierModel(tier)`; пустой слот → null, решает CLI). Таблица назначений
  мест — **глобальная** (админ решает, каким слотом идёт каждое место), но слот в ней
  разрешается в модель **по владельцу действия** через
  `UserModelTierResolver.ModelFor(tier, ownerId)` — единственную точку склейки личного и
  глобального слота (её вызывают и `ModelAssignmentResolver`, и `CheapTextRunner`; дублировать
  её логику нельзя). Каждое место применения — запись `LocalActionCatalog`; выбор админа
  живёт в `LocalActionOverridesStore` значением `tier:strong|medium|weak` | id модели |
  `local` (легаси `claude`/`default` читаются как средняя). Дефолт записи — `Tier` или
  профиль сложности (`LocalActionCatalog.EffectiveDefaultTier`: Small/Text → слабая,
  Large → средняя).
  - **Агентные места** (`Agentic: true`, группа «Чаты и персоны»): `chat-new`, `chat-persona`,
    `tasks-executor`, `subagent-consultant`, `modules-llm`. Резолвит
    `ModelAssignmentResolver.Resolve(usageKey, explicitModel, ownerId)`: явная модель → назначение
    админа → слот каталога → null. Локаль и `direct:`-модели им непригодны (нужны
    инструменты CLI) — отклоняются в админском API и игнорируются при резолве. Пресеты
    автоподбора агентные места не трогают.
  - **Голосовой разговор — единственное неагентное чатовое место** (`chat-voice`): ходы
    `Session.VoiceMode` без инструментов, поэтому локаль ему доступна. Назначено
    «Локальная» → реплики разговора идут прямым HTTP-вызовом Ollama (`OllamaClient.ChatTurnAsync`)
    мимо claude CLI: ответ за секунды вместо старта подпроцесса. Ответ приходит
    синтетическими ServerMessage через общий конвейер `OnMessageAsync` (аккумулятор,
    статусы, очередь, бродкаст). История разговора пишется в общую ленту (до первого
    CLI-хода — под id чата), при возврате на CLI ходу дописывается сводка разговора
    (`BuildCliTurnText`): транскрипт CLI реплик локали не знает. Гейт —
    `SessionManager.ShouldRunLocalVoice`: только ходы человека без вложений, без
    цикла «до готово» и штаба; авто-ходы и персонные слои памяти — через CLI. Фолбэка
    на CLI при сбое локали нет (тихий 15-секундный старт в разговоре хуже видимой
    ошибки), «Стоп» отменяет HTTP-вызов по CTS (`SessionEntry.LocalVoiceCts`).
  - **Точки применения**: `SessionManager.ResolveDefaultModel` (создание чата/чата персоны/
    группового; ключ места — `UsageKeyFor`: исполнитель задач → персона → чат; кроме resume,
    у него своя модель и провайдер), `PersonaAskService`, `PersonaAgentFileSync` (пин тира
    в frontmatter сабагента) и **шлюз на границе запуска процесса** —
    `ClaudeSession.EffectiveModel` (ключ места из сессии) и `OneShotClaudeRunner.ResolveModel`
    (генеричный one-shot без контекста места → слот «средняя»).
  - Шлюз резолвит модель ДО `BuildCliEnv`, иначе модель стороннего провайдера из слота уехала
    бы на эндпоинт Anthropic; `NormalizeModel` — ПОСЛЕ, чтобы слот на провайдер без ключа
    деградировал в дефолт CLI, а не ронял вызов. В сессии значение НЕ фиксируется:
    `Model = null` резолвится на каждом ходу, поэтому смена настройки подхватывается без
    пересоздания чата. У персон и групповых чатов пустая `Persona.Model` наследует назначение —
    включая назначение персоны в неначатый чат (`SwitchSpeaker` не затирает подставленную
    модель). Пины пантеона OmO — явные модели, они сильнее назначений.
  - **Уровень у задачи и персоны.** Кроме назначения места, слот можно попросить точечно:
    `TaskItem.ModelTier` (ставит постановщик — обычно персона через MCP `tasks_create`) и
    `Persona.ModelTier`. Цепочку выбирает `TaskExecutionService.ResolveExecutorModel`:
    уровень задачи → конкретная `Persona.Model` → уровень персоны → null (место решает само).
    Уровень едет в `SessionManager.CreateAsync` маркером `tier:*`, который разворачивает
    `ModelAssignmentResolver.Resolve` (склейка слотов не дублируется — она в
    `UserModelTierResolver`). В `Session.Model` оседает уже конкретная модель, поэтому маркер
    не попадает ни в `--model`, ни на wire; пустой слот — как будто уровень не задавали.
    **Приоритет намеренный:** уровень задачи сильнее явной `Persona.Model` — задача более
    частный контекст, чем персона, и постановщик вправе поднять уровень под конкретную
    работу. Побочный эффект принят: персона, настроенная на стороннего провайдера, в такой
    задаче уедет на модель Claude-слота.
  - **Где уровень персоны применяется.** Везде, где персона получает модель, — через
    `ModelAssignmentResolver.PersonaModel(persona, ownerId)` (своя модель → уровень → null):
    чат с персоной и групповой чат (`SessionManager.CreatePersonaChatAsync` /
    `CreateGroupChatAsync`), назначение персоны в существующий чат (`SwitchSpeaker`),
    разовый вопрос (`PersonaAskService`) и пин тира в frontmatter файла сабагента
    (`PersonaAgentFileSync`). `ownerId` во всех точках резолвится по владельцу действия
    (в сессиях — только `SessionManager.ResolveOwnerId`: у проектной сессии `Session.OwnerId`
    равен null, владелец живёт у проекта, иначе личный слот подменялся бы глобальным).
  - Миграция v1→v2: одиночная `DefaultChatModel` из `app-settings.json` при загрузке переезжает
    в слот «средняя» и очищается (одноразово, `AppSettingsService.Load`).
- **Профили CLI** — `data/claude-profiles/{key}` (CLAUDE_CONFIG_DIR): изоляция от
  OAuth-логина ~/.claude (иначе CLI шлёт провайдеру токен подписки → 401); туда же
  докладываются общие настройки пользователя по белому списку (CLAUDE.md,
  settings.json, rules/skills/agents/commands; креденшалы — никогда), источник —
  `ClaudeUserProfileDir` (дефолт ~/.claude), троттлинг 5 мин.
- **Иммунитет к системному окружению** — маршрут CLI задаёт только сервер. На КАЖДОМ запуске
  claude (ход чата, one-shot, каталог моделей) из унаследованного окружения выбрасываются
  `ANTHROPIC_BASE_URL/AUTH_TOKEN/API_KEY/MODEL/DEFAULT_*`, `CLAUDE_CONFIG_DIR`,
  `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`
  (`LlmProviderRegistry.ProviderEnvKeys` → `ProcessSpec.ClearEnv` → `Remove` в
  `LocalProcessRunner` ДО применения `Env`, так что оверрайд провайдера всегда сильнее).
  Иначе глобально заданная переменная (мастер-рубильник «весь Claude Code на GLM», забытый
  `setx`) молча увела бы чат «на Claude» к чужому эндпоинту с токеном подписки. Выброс
  пишется в лог по разу на ключ; `CLAUDE_CODE_OAUTH_TOKEN` не трогается (на нём вход по
  подписке); вернуть наследование — `Claude:InheritSystemEnv=true`. В docker-среде
  вычищать нечего: окружение контейнера собирается с нуля и уезжает через `-e`.
- **Баланс** — `ProviderBalanceService`, `GET /api/providers/{key}/balance|usage`
  (кэш 5 мин; снапшоты 8 дней в data/provider-usage-{key}.json, legacy
  deepseek-usage.json читается; точки чужой валюты отбрасываются — смена ряда
  USD→% у Kimi) — попап контекст-бейджа шапки чата + вкладка
  провайдера на экране «Использование». Источники по ключу `Balance`:
  `deepseek`/`moonshot`/`openrouter` — деньги; `glm` — квота Coding Plan
  (%, 5-ч окно); `kimi` — квота Kimi for Coding, `GET {ApiBaseUrl}/usages`
  (недокументир.: основное — самое короткое окно из `limits[]` = 5-ч, недельное
  `usage` уезжает в `Secondary*`-поля `ProviderBalance`; числа приходят строками);
  `freellm` — MCP-ручка `/mcp` (tools/call `provider_health` + `usage_summary`):
  окно юнита `alive` «N/M живых платформ» и `Health` (трафик за 24ч). Юнит `alive` — не
  `count`: числитель — живые платформы, чем больше, тем лучше; окно никогда не считается
  исчерпанным, пул без живых платформ закрывает флаг `Available`.
- **Каталог моделей** — `ModelCatalogService`: записи `Models` конфига + при
  `QueryModelsApi` опрос `GET {ApiBaseUrl}/models` (новые модели с дефолтами).

Возможности провайдера (`LlmCapabilities`: displayName/plan/compact/mcp/effort/images/…)
отдаются фронту в блоке `providers` из `GET /api/models` и в `session_started`;
у CLI-провайдеров всё как у Claude, кроме `SupportsImages` (из конфига; DeepSeek — false).
UI скрывает недоступное (`useModelCaps` в `lib/models.ts`), брендинг (assistantName,
плашка стоимости/баланса, группы ModelPicker) — по `displayName`. Общие хелперы:
`TurnFileWatcher` (file_changed на время хода), `AttachmentInliner` (инлайн вложений),
`TasksServerLocator`. Модель Claude-исполнителя задач — `Tasks:ExecutorModel`; AI-генерация
описания/подзадач — `Tasks:AiModel`; сводки «Что нового» — `Changelog:Model` (везде
валидна модель любого провайдера: one-shot идёт через claude --print с теми же env).
Локальные one-shot — с `--safe-mode` (CLI 2.1.169+): юзерские кастомизации ~/.claude
(CLAUDE.md, скиллы, плагины, хуки) не грузятся в контекст — минус ~половина входных
токенов на вызов; CLAUDE_CONFIG_DIR память НЕ отсекает, а `--bare` ломает OAuth.
Плюс **`--no-session-persistence` во ВСЕХ средах** (работает только с `--print` — ровно
режим one-shot): транскрипт одноразового вызова мертв с рождения (`--resume` по нему никто
не делает), а CLI писал по `.jsonl` на вызов — замер дал ~287 файлов за сутки на одном
инстансе, и лежали они до плановой уборки CLI (~30 дней). Ходов чата это НЕ касается: там
транскрипт и есть память разговора. Состав флагов собирает `OneShotClaudeRunner.BuildArgs`
(вынесен из запуска, чтобы покрываться тестом — CLI валидирует аргументы и падает с кодом 1
на незнакомом, роняя разом все фоновые задачи). На такой отказ есть **авто-деградация**:
`LooksLikeUnknownSessionFlag` распознает «unknown option --no-session-persistence» в выводе,
и раннер повторяет вызов без флага, запомнив это до конца жизни процесса (образ песочницы
собирается отдельно от хоста и может нести CLI старее — работающие фоновые задачи важнее
экономии файлов). Ручной дублер — `Claude:PersistOneShotSessions=true`.

**Дефект `tool_use.input` у провайдера (`NormalizeToolInputArrays`).** MiniMax-M3 в боевом
чате отдал массив аргумента MCP-инструмента обёрткой `{"item": [...]}` (fal `submit_job` →
422). У провайдера с этим флагом серверный ход идёт не напрямую, а через шлюз LLM
(`/gw/t/{turnId}/llm`, [ADR-016](../adr/ADR-016-local-projects.md) §2, пункт про серверный
ход): `ToolInputNormalizer` разворачивает обёртку, сверяясь с `input_schema` инструмента
из запроса, SSE-фильтр копит только `input_json_delta` tool_use-блоков, текст идёт без
задержки. Каждое срабатывание — `LogWarning` категории `ClaudeHomeServer.LlmGateway`: нет
срабатываний — флаг снимать. Требует `LlmGateway:Enabled=true`, иначе ход идёт напрямую
с предупреждением. Для разбора `LlmGateway:DumpNormalizedRequestsDir` сохраняет тело
запроса, ответ на который пришлось чинить (в теле весь разговор — вне `data/`, только на
время разбора). One-shot вызовы (`OneShotClaudeRunner`) через шлюз не ходят.

**Дефект late tool additions у провайдера (`ScrubLateToolBlocks`).** CLI ≥2.1.325 при
resume-сессии, чей toolset отстал от текущего (после выкатки новых MCP-инструментов),
инжектит в `messages` role:system-сообщение с блоками `tool_addition`/`tool_removal` (beta
`mid-conversation-tool-changes`). Сторонний API без поддержки этих block-типов (Kimi K3.1,
дефект d22fc75c, 21.11.2026) отвечает generic 400 «Invalid request Error» без маркеров
(`header_rejected`, «cannot yet be defined in a message»), по которым встроенный фолбэк CLI
(объявление новых инструментов через ToolSearch или inline tools) смог бы откатиться. У
провайдера с флагом серверный ход идёт через шлюз LLM (тем же условием, что и
`NormalizeToolInputArrays`), `LateToolBlockFilter` вычищает эти два block-типа из `messages`
(пустое role:system-сообщение удаляется целиком, не-system получает text-заглушку). Каждое
срабатывание — `LogWarning` категории `ClaudeHomeServer.LlmGateway` и дамп в
`LlmGateway:DumpNormalizedRequestsDir`. Требует `LlmGateway:Enabled=true`, иначе ход идёт
напрямую с предупреждением. One-shot вызовы через шлюз не ходят.

## BareMode: короткая карта вместо полной CLAUDE.md

> **На локальной модели облегчённый контекст включается ВСЕГДА** (решение 19.11.2026,
> [ADR-042](../adr/ADR-042-local-model-light-profile-always.md)). Единая точка —
> `LlmProviderRegistry.LightProfileFor(model, persona)`: ход на локальную модель (`IsLocal`) со
> своим профилем идёт по профилю провайдера при любом значении `Persona.LightContext` — флаг на
> ней не действует. Причина не в размере окна, а в том, что модель хода уезжает на локальную
> мимо воли человека: подмена фолбэком по цепочке, смена модели чата, исполнитель на слабом
> слоте, шаблоны персон. Замер 19.11 на Strata: у 12 персон «Русской Strava» флаг был выключен,
> и их сессии на `local-qwen` шли с 532 инструментами и ~135 тыс. токенов промпта — старт
> 157 тыс. токенов, 46 таких чтений за день, 5,1 млн токенов, ~7 % времени прода. Вне
> локальной модели правило прежнее: чат без персоны идёт по провайдеру модели, как описано
> ниже; чат с персоной решает `Persona.LightContext`: выкл → полный контекст (окно
> 262k вмещает CLAUDE.md, ход лишь медленнее); вкл → профиль провайдера, а у модели без своего
> профиля, Opus/Sonnet, — общая секция
> `LlmProviders:LightProfile` (значения перенесены из local-qwen). Через неё
> обязаны идти ВСЕ потребители: состав MCP, финальная обрезка серверов, карта и `BareTools`,
> хвостовой recall (`ClaudeSession`) и фильтр инструментов `McpToolWhitelist` — рассинхрон даёт
> «No such tool available». Потери профиля на локальной модели (фоновые процессы, `local-media`,
> запись в командную память) и почему их не компенсируют расширением профиля — ADR-042.
> Привязанное к провайдеру (`promptSuggestionsActive`, effort, NO_PROXY
> локального провайдера, слот локального движка) на профиль НЕ переводится. Общий профиль не
> подставляет серверную карту (`ServerMapFallback=false`): без проектной `docs/CLAUDE-local.md`
> ход идёт без карты, но с отключённой автозагрузкой CLAUDE.md и урезанными инструментами.
> Миграция `PersonaLightContextMigration` один раз выставляет `LightContext=true` персонам, чья
> модель уходит в провайдер с профилем. Сторож первого хода (`BareModeFixedOverheadTokens`)
> откалиброван на qwen и на Opus живьём не проверялся — он только пишет WARN.

Для локальных моделей с маленьким окном (vLLM/llama.cpp/qwen3.8-27b на 65–245 КБ)
полная автозагрузка CLAUDE.md проекта съедает десятки тысяч входных токенов
(замер 2026-09-05: 95 070 токенов при полной CLAUDE.md против ~2 400 при
`BareMode` + краткой карте в SystemPrompts/CLAUDE-local.md) и тормозит ход.
Цифра ~2 400 — срез того дня, когда карта была на порядок меньше: на 2026-09-21
при карте 13,7 КБ первый ход `local-qwen` стоит **15 802–18 091 токена**
(лог прода 19–21.09), потому что в базу входят ещё схемы шести `BareTools` и пяти
MCP-серверов из `KeepMcpServers`. Экономия против полной CLAUDE.md сохраняется.
Провайдер с `LlmProviderConfig:BareMode=true` запускает CLI с
`--system-prompt-file <путь>` (явная короткая карта проекта). Автозагрузка
CLAUDE.md отключается переменной окружения `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`
(задача 2026-09-15: замена флага `--bare`, который также глушил MCP и ограничивал
тулсет до `Bash/Edit/Read/PowerShell`). Переменная не документирована в
`claude --help` — найдена строкой в бинарнике CLI 2.1.270.

**Инструменты (замер 2026-09-15, CLI 2.1.270):**

| Вариант | Инструменты | MCP | CLAUDE.md | Символов |
|---|---|---|---|---|
| `--bare` (до 2026-09-15) | Bash, Edit, PowerShell, Read | есть | выкл | 10 032 |
| `--safe-mode` | +Write | **НЕТ — глушит** | выкл | 22 306 |
| без флагов | +Write | есть | **вкл, 64 576** | 76 147 |
| **`DISABLE_CLAUDE_MDS=1` + 6 инструментов** (сейчас) | Bash, Edit, Read, Write, Glob, Grep | **есть** | **выкл** | **17 580** |

Цена перехода — примерно +2 150 токенов на ход (1,6% окна 131К).
`PowerShell` снят: схема стоит 9 284 символа (~2 650 токенов), а локальная
модель не вызвала его ни разу за 2 000 вызовов — всегда берёт Bash.

**Файл карты** — `backend/ClaudeHomeServer/SystemPrompts/CLAUDE-local.md` (несколько
килобайт; замер 2026-09-05). Поставляется с продуктом, лежит в
репозитории/публикации бэкенда. В `appsettings.json` —
`LlmProviders:local-qwen:SystemPromptFile: "SystemPrompts/CLAUDE-local.md"`.
`<None>` в csproj копирует файл и в `bin/` (для `dotnet run`), и в `/app/` для
Docker-публикации (`CopyToOutputDirectory` + `CopyToPublishDirectory`).

**Цепочка резолва** (per-project):

1. **`docs/CLAUDE-local.md` в корне проекта чата** — приоритет. Если файл существует
   и не больше 16 КБ (потолок против раздувания входа) — берётся он. Так чужие
   проекты с собственной картой не получают серверную (на случай если BareMode
   включён дефолтом продукта), а наш репо получает специфику ClaudeHomeServer
   из `docs/CLAUDE-local.md`.
2. **Серверный дефолт** — `bin/SystemPrompts/CLAUDE-local.md`, путь резолвится от
   `AppContext.BaseDirectory` (прокинут через `LlmSessionContext.ContentRootPath`).
   Резолв от `AppContext.BaseDirectory` — лечение ревью 2026-09-05: в любом другом
   проекте локальная модель была мертва на старте (`System prompt file not found`,
   exit=1, без единого события stream-json → `TurnErrorClassifier:Unreachable` →
   ложная цепь фолбэка).
3. **Ничего не нашли** — `--system-prompt-file` и переменная
   `CLAUDE_CODE_DISABLE_CLAUDE_MDS` снимаются, ход идёт обычным путём
   (CLI сам подтянет CLAUDE.md проекта). Лучше пусть модель получит полный
   CLAUDE.md, чем упадёт с exit=1 без диагностики. Предупреждение уходит в
   stderr через out-параметр `BuildBareModeArgs(..., out warning)`.

Сейчас путь идёт через `ClaudeSession.BuildBareModeArgs` — чистая static-функция
под тестом.

**SafeJoin за пределы корня** (например `../etc/passwd`) — ловится
`UnauthorizedAccessException` в BuildArgs, ход продолжается без BareMode
(ранее исключение вылетало без диагностики и валило ход).

**Сторож на пропажу `CLAUDE_CODE_DISABLE_CLAUDE_MDS`** (`_bareModeWatchdogFired`,
`ClaudeSession.TrackContextTokens`). Переменной нет в `claude --help`, и обновление
CLI может её убрать молча — тогда CLAUDE.md проекта снова поедет в контекст.
Сравниваем вход ПЕРВОГО хода с **производной** базой, а не с константой:

```
база   = размер карты в байтах / 3
       + BareModeFixedOverheadTokens (12 000: системный промпт CLI, схемы BareTools,
         MCP из KeepMcpServers)
       + (--append-system-prompt + текст хода) / 3
тревога при  вход > база + BareModeAlarmMarginTokens (12 000)
```

Почему так, а не константой. Прежний порог 15 000 брался под карту в ~2 КБ и протух
вместе с её ростом до 13,7 КБ: за 16–21.09 он дал **58 срабатываний, все ложные**
(15 802–25 532 токена), то есть перестал что-либо ловить. Поднятой константы мало —
максимум наблюдавшегося легального входа уже 25 532, и она протухла бы снова при
следующем росте карты. Запас 12 000 выбран из зазора до настоящей поломки: она
добавляет CLAUDE.md проекта (64 КБ ≈ 18 000 токенов) поверх базы. Сообщение несёт
и факт, и базу («входные токены M при ожидаемых до N»). Пересчитывать
`BareModeFixedOverheadTokens` нужно при заметном изменении `BareTools`/
`KeepMcpServers`; рост самой карты порог отслеживает сам. Тесты —
`ClaudeSessionBareArgsTests`, секция «BareMode-сторож первого хода» (в том числе
прогон на фактуре прода).

**OAuth-инвариант (снят, задача 2026-09-15).** Раньше `--bare` ломал OAuth-авторизацию
CLI (пропускал чтение `~/.claude/.credentials.json`), и BareMode был безопасен
«структурно»: включался только если `ResolveByModel(EffectiveModel)` нашёл
не-родной провайдер. Переменной окружения `CLAUDE_CODE_DISABLE_CLAUDE_MDS` этот
риск не грозит — OAuth-авторизация не трогается. Проверяющую ветку в коде
(`bareProvider is { BareMode: true }`) пока НЕ снимаем (лишняя работа для этой
задачи), но фактически ограничение больше не действует.

**Контейнерная нога: пара «bind-mount ↔ правило маппера».** У container-владельцев
CLI живёт в песочнице, а карта — на хосте, поэтому файл обязан быть виден изнутри
по тому же пути, который бэкенд отдаёт в `--system-prompt-file`. Держится это ДВУМЯ
местами, которые обязаны совпадать:

| Сторона | Где | Что делает |
|---|---|---|
| Монтирование | `SandboxManager.BuildRunArgsForHost` | `-v <AppContext.BaseDirectory>/SystemPrompts:/app/SystemPrompts` (хост даёт `DefaultSystemPromptsHost()`) |
| Перевод пути | `DockerPathMapper` (правило `/app/SystemPrompts`) | `paths.ToRuntime(resolved)` в `BuildBareModeArgs` переводит хостовый путь карты в контейнерный |

Каталога нет на хосте — mount подавляется (иначе контейнер тащит пустой
`/app/SystemPrompts`), и факт его наличия входит в `ConfigHashForHost`: иначе
появление карты не пересоздаст живой контейнер. **Расхождение сторон рантайм не
ловит**: `ToRuntime` не бросит, mount отработает, а CLI получит путь, которого в
контейнере нет → `System prompt file not found`, exit=1, ноль событий stream-json →
`Unreachable` → ложная цепочка фолбэка у КАЖДОГО container-владельца при зелёных
тестах. Поэтому пара связана тестом
`DockerPathMapperTests.ХостПравилаSystemPrompts_СовпадаетСМонтируемымSandboxManager`
(ревью 2026-09-06, M-1), а `DefaultSystemPromptsHost` для этого сделан `internal`.

**Снимок промпта** при BareMode не показывает CLAUDE.md (`BuildCliLayerFiles`):
кладёт короткое пояснение «карта подаётся через --system-prompt-file», чтобы
пользователь не видел ~72 КБ, которых в промпте нет.

**Состав MCP под BareMode работает** (проверено ревью 2026-09-05) — флаг
не трогает `--mcp-config`. Тесты — `ClaudeSessionBareArgsTests` (полный набор
кейсов: файл от сервера, файл не существует, абсолютный путь, путь за корень,
пустой SystemPromptFile, BareTools задан/пуст/null, файл не найден и --tools,
потолок 16 КБ проектной карты с отступом к серверной, лог размера,
снимок промпта по эффективному применению).

**Состав MCP-инструментов локальной модели.** Поверх `TrimMcpServers`/`KeepMcpServers`
(целыми серверами) профиль режет инструменты внутри сервера — `KeepMcpTools`
(`McpToolWhitelist`, гейт и в `tools/list`, и в `tools/call`). У `local-qwen` состав ужат
по фактическому спросу (137 транскриптов за 14 дней до 2026-09-19):

| Сервер | Оставлено (вызовов) | Снято (вызовов) |
|---|---|---|
| tasks | `tasks_get` 49, `tasks_toggle_subtask` 37, `tasks_complete` 33, `tasks_add_subtask` 23, `tasks_create` 15, `tasks_update` 7 | `tasks_search` 5, `tasks_list` 4, `tasks_board_columns`/`tasks_list_projects`/`tasks_find_duplicate` 0 |
| memory | `memory_recall` 17, `memory_remember` 11, `team_memory_search` 5, `memory_search` 5 | `dossier_lookup` 4, `memory_list`/`team_memory_list`/`dossier_get` 0 |
| codegraph | `codegraph_find` 8 | `codegraph_neighbors`/`codegraph_hubs` 0 |
| websearch, watch | целиком (`web_search` 57, `web_read` 37; `watch_start` 6, `watch_cancel` 3) | — |

Фильтр берёт пересечение списка с настоящим составом и опечатку не замечает — неверное
имя молча выключило бы инструмент. Сторож — `KeepMcpToolsConfigTests`: каждое имя
отгружаемого конфига сверяется с полным составом тулсета, сервер без эталона в тесте —
отказ, состав `local-qwen` закреплён целиком.

**CP-MCP: пилот обычных чатов.** Пресет `LlmProviders:LightProfile:McpPilot` содержит оба
списка MCP и по умолчанию выключен. На изолированном стенде в `appsettings.Local.json`
выставить только `LlmProviders:LightProfile:McpPilot:Enabled=true`; если остались старые
пилотные `KeepMcpServers` / `KeepMcpTools` в общей секции `LightProfile`, удалить их оттуда.
Пресет заменяет оба общих списка целиком, не дополняет их. Он действует только там, где
`LightProfileFor` выбирает общий профиль: полный контекст и собственные профили моделей
не переключаются. Кодовый и конфигурационный дефолты общего профиля остаются прежними.

Пилот запускается со штатным MCP-over-HTTP (`Mcp:HttpTransport=true`): фильтр
инструментов работает в HTTP-диспетчере, а не в замороженных stdio-серверах.
У `wsp` в пилоте есть только `context_list`, `files_tree`, `files_read`, `files_search`.
Запись через workspace MCP не входит в замер; это настройка состава инструментов,
не режим «только чтение» для чата: встроенные инструменты и права не меняются.
Базовый `McpConfigPath` в пилоте не читается (даже одноимённый внешний сервер не подменяет
продуктовый), а `--strict-mcp-config` отключает неявную загрузку из настроек CLI.
Для остальных trim-профилей базовый файл проходит фильтр серверов; если итог пуст или
собрать его не удалось, исходный файл не передаётся CLI. Сторожа пилота читают отгружаемый
пресет, не зависят от машинного файла и выполняются в CI.

**Объявляемое CLI окно.** `LocalEndpointProbe` берёт `max_model_len` из `GET /v1/models`
стенда, а `LlmProviderRegistry.BuildCliEnv` подставляет в
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` не голое `max_model_len`, а
`max_model_len − CLAUDE_CODE_MAX_OUTPUT_TOKENS − WindowSafetyMargin`:
vLLM сверяет `prompt + max_tokens ≤ max_model_len` ДО генерации, поэтому
объявленное окно обязано оставлять место под ответ — иначе auto-compact не
успевает и ход падает мгновенным HTTP 400. Инцидент 2026-09-15: промпт 122881
+ резерв 8192 = 131073 > 131072 → отказ вместо сжатия контекста.

## Системный промпт файлом, а не аргументом (`Llm:SystemPromptViaFile`)

Собранный промпт хода уходит в CLI файлом `--append-system-prompt-file` (CLI ≥ 2.1.306), а не
аргументом `--append-system-prompt`: лимит командной строки (32 767 символов — потолок Windows,
применяемый и на Linux) больше не зависит от размера промпта. Поводом стал инцидент 21.10: три
хода персоны упали на 32 814 символах при бюджете 32 767.

- Файл `claude-prompt-{Guid:N}.md` пишется в `_launcher.HostTempDir` (UTF-8 без BOM), путь в args —
  через `_launcher.Paths.ToRuntime`, как у `--mcp-config` и `--agents`: у container-владельцев
  файл виден по тому же монтированию temp, нового bind-mount нет. Проводка —
  `ClaudeSession.PrepareTurnPromptFile`; удаляет файл финализация прогона (`CliRun.TurnPromptPath`),
  на same-process ходе — ветка штатного завершения; `DiedEmpty`-ветка файл не трогает. Осиротевшие
  после крэша добивает уборщик temp в `Program.cs` (старше 6 часов).
- Содержимое, порядок секций и снимки `prompt-snapshots` те же, что при передаче аргументом. В
  сигнатуру запуска промпт не входит ни в одном режиме (его нестабильные секции меняются каждый
  ход): флаг и путь исключены из `BuildLaunchSignature`, как `--agents`.
- Бюджет (`TurnPromptAssembler.ApplyBudget(promptFileLimit:)`): командную строку считаем только
  с короткой парой «флаг + путь» (`BudgetThreshold` 30 000 сохранён), текст — отдельным мягким
  потолком `PromptFileLimit` = 200 000 символов (на порядок выше нынешних ≈33 тыс., ≈55 тыс.
  токенов — сторож бесконечного роста). Превышение режется тем же `TruncationOrder`, затем
  `PromptOverflowException` (`promptFile: true`).
- Откат: `Llm:SystemPromptViaFile=false` — прежний путь аргументом (единственное место чтения —
  `SessionManager.SystemPromptViaFile`, в `LlmSessionContext`).

## Контракты файлов постановки хвостом первого хода (`contracts-tail`)

[ConsumersTailContributor](../../backend/ClaudeHomeServer.CodeGraph/Services/CodeGraph/CodeGraph/ConsumersTailContributor.cs)
добавляет в первый ход исполнителя задачи (`TaskExecution`, `MessageCount <= 1`) секцию
«Контракты файлов из постановки»: на файл три подраздела — Зависимости (исходящие Calls|References, «файл:строка»
объявления, у TS только файл), Сторожа по пути (`ContractGuardMap`, сжатием секции не режутся, свой потолок 10 строк и «ещё N») и Потребители; ≤ 20 строк на подраздел (у сторожей — 10), не больше
трёх файлов, ≤ 120 строк на секцию (режутся сперва зависимости, затем потребители); ответ графа не дольше 3 с, по потолку отменяются и запрос, и обход дерева;
сбой — молчание). Едет **хвостом хода** (`InTurnTail`), не системным блоком.

- **Секция идёт по ВСЕМ владельцам, включая local на Linux, где хук PreToolUse работает.**
  Хук срабатывает на `Edit|Write` и не видит правок через `Bash` (`printf >> file`) — ровно так
  пишет локальная модель; хвост закрывает эту дыру. Дубль «хук + хвост» принят: короткий, один раз
  на первом ходе, только файлы постановки, срабатывают в разные моменты. Признак
  `PromptSessionContext.ConsumersHookActive` остался диагностическим и секцию не гасит.
- **Файлы берутся из всего текста хода по порядку появления**, не больше `MaxFiles`; описание
  задачи идёт раньше правил, это держит тест. Принимаются пути от корня и bare-имена
  (`ClaudeRuntimeSettings.cs:247`): bare ищется одним обходом не глубже 6 каталогов без `.`-,
  `node_modules`, `bin`, `obj`, `dist`, `packages`; **два и больше совпадений — молчание**; для обхода берутся первые `MaxFiles` различных bare-имён,
  `C:\src\Lib.cs` и `Lib.cs.bak` bare-именем не считаются.
- Граф дерева ещё строится — ответ по основному дереву с пометкой `BuildingNote`.
- Каталоги отпечатков хука при старте чистятся по бинарю; уборка может задеть другой инстанс
  того же бинаря — безвредно: `EnsureFile` пересоздаёт.

## `RecallInTurnText`: нестабильные секции хвостом хода

Ручка `LlmProviderConfig.RecallInTurnText`
([LlmProviderConfig.cs](../../backend/ClaudeHomeServer.Core/Models/LlmProviderConfig.cs)) —
**дефолт `false`**; в отслеживаемых конфигах включена НИКОМУ больше — провайдер `local-qwen`
был единственным носителем этой ручки и снят 23.11.2026 (машинный `appsettings.Local.json` может
включить её для своего локального провайдера). У облачных провайдеров своя механика кэша
(`cache_control`), и трогать их незачем.

**Зачем.** Prefix cache движка ищет совпадение от начала контекста и обрывается на первом
изменившемся байте. Секции recall пересчитываются под текст КАЖДОГО хода, а стоят в середине
системного блока — то есть обнуляют кэш всей истории, которая идёт следом. Замер по снимкам
промптов прода 2026-09-16: у чатов локальной модели совпадало **8 356 символов из 17 274**,
обрыв приходился на `recall-notes` в **22 случаях из 38**. Хвост хода кэш не рвёт: текст хода
и так новый.

**Что едет хвостом** — пять секций, помеченных в сборке промпта `stable: false`
(`ClaudeSession.RunTurnAsync`):

| Ключ секции | Что это |
|---|---|
| `recall-notes` | заметки, подходящие к вопросу |
| `recall-memory` | что персона помнит по теме |
| `dossier-recall` | история решений по коду хода |
| `persona-bindings` | знания и правила, привязанные к персоне |
| `code-graph` | главные узлы кода проекта |

Стабильные соседи (`dossier-trailer`, `prompt-sections`, `persona-mentions`,
`code-navigation`) остаются в системном блоке всегда.

**Точка решения одна — локальная функция `Add` в `RunTurnAsync`.** При включённой ручке
секция с `stable: false` уходит не в `sections`, а в отдельный буфер с `Kind = "turn"`;
`TurnPromptAssembler.Combine` собирает системный блок из секций `Kind == "system"` и такую
секцию не видит по построению. Дублировать эту развилку где-то ещё нельзя — она ровно одна,
и сторож рассчитывает именно на это.

**Неизменившаяся склейка повторно не шлётся.** Тексты буфера склеиваются, от склейки берётся
SHA-256 и сравнивается с `ClaudeSession._lastTurnRecallHash`; совпало — склейка не вклеивается
в текст хода и не попадает в снимок промпта вовсе. Она уже лежит в транскрипте и доедет по
`--resume`. Поле живёт **в памяти процесса**: после рестарта первый ход пошлёт склейку заново —
это цена за отсутствие ещё одного стора, а не дефект.

**Сторож — `ClaudeSessionPromptSectionsOrderTests`**
([тесты](../../backend/ClaudeHomeServer.Llm.Tests/Services/ClaudeSessionPromptSectionsOrderTests.cs); исходный
класс разрезан по темам на четыре с общей фикстурой — хвост хода и состояния редакторов в `…TailTests`,
подсказки `run_tests`/`build` в `…HintsTests`, правило local-media в `…LocalMediaTests`):
один тест держит порядок секций в системном блоке и пустой хвост после слоя персоны, второй —
`[Theory]` по включённой и выключенной ручке: при включённой маркеры нестабильных секций
обязаны отсутствовать в фактическом аргументе `--append-system-prompt`, при выключенной —
присутствовать, а стабильная секция остаётся в обоих случаях. Проверяются четыре маркера из
пяти — `dossier-recall` в наборе `[Theory]` нет, и добавить его туда стоило бы.

## Режим «Авто» (`--permission-mode auto`) и его цена

В «Авто» CLI отправляет каждый вызов инструмента на серверный классификатор безопасности Anthropic: 10–120 с на вызов (p90 для `tasks_create` — 120 с), бывают отказы «classifier gave no verdict». Встроенные MCP (`BuiltInMcpServerPrefixes`) наш stdio-обработчик разрешает сам, поэтому выигрыша от классификатора там нет. По этой причине все новые чаты создаются в `acceptEdits` ([personas.md](personas.md)); явный «Авто» остаётся выбором человека.

## Рантайм-слой `--settings`: хуки, браузер, ретенция

На каждый запуск CLI в local-среде подкладывается эфемерный файл настроек
([ClaudeRuntimeSettings](../../backend/ClaudeHomeServer.Llm/Claude/ClaudeRuntimeSettings.cs),
`HooksOffArgs`). **В песочнице его нет вовсе** (`launcher.IsSandboxed` → пустой список
аргументов): путь к хостовому файлу внутри контейнера недоступен, а окон консоли там не бывает.
У файла четыре обязанности — `disableAllHooks`, гейт плагина браузера (`enabledPlugins`),
`cleanupPeriodDays` (ретенция транскриптов CLI, 3650 дней) и выключенный синк скиллов/
плагинов аккаунта claude.ai (`syncClaudeAiSkills`/`syncClaudeAiPlugins: false`): CLI ≥ 2.1.2xx
тянет их в каждую сессию с подписочным логином, и они съедают контекст. Для container-
владельцев, где `--settings` не передаётся, те же ключи выключает
`LlmProviderRegistry.EnsureClaudeAiSyncOff` в `settings.json` профиля CLI.

**Хуки гасятся только на Windows-хосте.** Гейт — `OperatingSystem.IsWindows()`, и он управляет
**значением** `disableAllHooks`, а не наличием файла: на Linux файл всё равно подкладывается,
но с `disableAllHooks: false`. Причина глушения на Windows: хуки плагинов
(oh-my-claudecode — `SessionStart`/`SessionEnd`/`UserPromptSubmit`/`PreToolUse`) на каждый ход
порождают дочерние `git`/`cmd`-процессы, каждый из которых открывает мелькающее окно консоли.
Сервер переехал на Linux — причина отпала, и там хуки нужны живыми: `PostToolUse` срабатывает
на каждый вызов и помогает локальной модели держать правила `CLAUDE-local.md`, которые к
сороковому шагу забываются. Плагины при этом остаются загружены в обоих случаях — скиллы
`/oh-my-claudecode:*` работают.

В [ADR-015](../adr/ADR-015-cli-profile-sync-zones.md) описан только гейт по песочнице
(«рантайм-слой всё равно ставит `disableAllHooks`») — платформенная половина живёт здесь.

Путь файла входит в сигнатуру прогона, поэтому режим обязан быть детерминирован по сессии
(он и считается по персоне и платформе, не по ходу) — иначе живой процесс перезапускался бы
между ходами. Имя файла повторяет состав (`hooks-off…`, `hooks-on…`, `-no-browser`): по
`cliArgs` снимка промпта видно, включены ли хуки, — содержимого там не видно.
Файлы лежат в `claude-runtime/<отпечаток>/` (хэш текстов скриптов, режима и пользователя ОС): инстансы с разной
сборкой делят temp и иначе перезаписывали бы файл друг друга, а у работающего CLI молча пропадал хук
(`Edit|Write` или `Bash` — гейт безопасности). Состояние хука потребителей — `hook-state/` рядом (0700, файлы
0600, имя `<префикс проекта>_<session_id>`); признак «файл правили» ставится только когда контекст реально отдан (200 с непустым списком;
файл вне графа не помечается), после сбоя сервера хук 30 с молчит без ожидания потолка. Каталоги отпечатков прежних сборок
чистит `CleanupHookState` по TTL (текущие — никогда). Признак держится на `session_id` CLI, а не на ходе: id хода
хук не получает (процесс CLI живёт между ходами), поэтому повторная правка файла в другом ходе той же сессии молчит.

**Изоляция по владельцу хука держится не каталогом отпечатка** (в нём `Environment.UserName`, а владельцы живут на одной машине под одним пользователем ОС), а `project_id` в имени файла состояния и сервисным токеном владельца в env процесса CLI: чужой проект сервер отвечает 403.

## Маппинг stream-json → ServerMessage

Разбор входящего потока CLI — `ClaudeSession.ProcessLineAsync`, один `switch` по полю `type`.
Указывать здесь номера строк бессмысленно: они протухают с каждым коммитом, **источник правды —
сам `switch`**. Фактический состав веток:

| Событие CLI | Что уходит в ленту |
|---|---|
| `system` / `init` | `SessionStarted` (id сессии, модель, режим, cwd, состав инструментов и MCP, возможности, worktree); побочно — снимок промпта фазы `Tools` |
| `system` / `compact_boundary` | `CompactBoundary` (триггер, токены до и после); счётчик контекста обнуляется |
| `system` / `status` | `CompactStatus` (идёт сжатие, итог или ошибка) |
| `system` / `task_started`, `background_tasks_changed` | `BgAgentsPresence` — присутствие фоновых агентов |
| `system` / `task_notification` | разбор структурированного уведомления фонового агента |
| `stream_event` → `content_block_start` (`tool_use`) | `ToolUse` (карточка инструмента, вход придёт дельтами) |
| `stream_event` → `content_block_delta` | `TextDelta`, `ThinkingDelta`, `ToolInputDelta` — по типу дельты |
| `assistant` | `RedactedThinking` и карточки `tool_use`; текст **не** дублируется — он уже пришёл дельтами `stream_event` |
| `user` | `ToolResult` (блоки `tool_result`); строковый content — уведомление задачи, в ленту не идёт |
| `sdk_control_request` | `PermissionRequest`; ответ пишется в stdin как `control_response` |
| `control_request` (`can_use_tool`) | `AskQuestion` (`AskUserQuestion`), `PlanReview` (`ExitPlanMode`), иначе — общий пайплайн разрешений. **Актуальные CLI шлют разрешения именно этим каналом**, а не `sdk_control_request` |
| `rate_limit_event` | `RateLimit` (`ClaudeRateLimitParser`) + отметка в телеметрии хода. Само событие — доказательство аутентификации, и пометку `auth-dead` с подписки снимает уже обработчик `RateLimitMessage` в `SessionManager`, а не эта ветка |
| `result` | `Error` (при `is_error` с текстом), затем `Result` (длительность, ходы, usage, стоимость, отказы, токены контекста) |
| `prompt_suggestion` | `PromptSuggestion` |

`Exited` шлётся **не из `result`**, а по фактической смерти процесса — иначе ход, чей CLI
умер без финального события, остался бы висеть.

### Корреляция `result` с ходом (эхо `--replay-user-messages`)

CLI ведёт собственные ходы между нашими: на `--resume` он сначала доигрывает «осиротевший»
task-notification прошлой сессии и выдаёт на него `result` (`numTurns=0`) **раньше**, чем возьмётся
за наше сообщение. Засчитанный ходу, он ставил `TurnDone` и закрывал stdin под настоящим ходом —
каждый `can_use_tool` падал «Stream closed», а процесс часами крутил инструменты при «завершённом»
ходе (инцидент 03.10.2026). Эвристика пустого `result` (`IsEmptyNoopResult`) тут не спасает — у
такого `result` бывает непустой usage.

- Каждое user-сообщение уходит в stdin с `uuid`, CLI запущен с `--replay-user-messages` и эхом
  возвращает строку `user` с `isReplay: true` и тем же `uuid` — когда реально берётся за сообщение
  (проверено на 2.1.287). Пока эха нет (`CliRun.PendingEchoUuid != null`), **любой `result`
  чужой** и пропускается (`result-skip(preEcho)`); эхо снимает ожидание и обнуляет `SkipResults`.
  Остальные `isReplay`-строки идут прежним путём (учёт task-notification).
- `SkipResults`/`ContinuationActive` остались: прежнее поведение при отсутствии ожидания эха
  (ре-аттемпт без submit — эха не будет, `PendingEchoUuid` не взводится). `result` до эха гасит один
  пропуск `SkipResults`, а не два.
- **Фолбэк «эхо не поддерживается».** Обновление CLI уже не раз молча убирало то, на что мы
  опираемся, а без эха `PendingEchoUuid` не снимался бы и настоящий `result` глотался как
  `preEcho` до IdleTimeout. Надёжного признака по событиям нет (`stream_event` даёт и сирота, и наш
  ход), поэтому — отсечка `ClaudeSession.EchoCutoff` (20 с: эхо идёт по приёму сообщения, но приём
  — после старта CLI, на resume это единицы секунд). Ожидание эха взводит `ArmEchoWait` (дедлайн
  вместе с `PendingEchoUuid`), цикл чтения зовёт `FallbackNoEchoAsync` по таймеру отсечки: одна
  `LogError` на прогон с версией CLI, `CliRun.EchoUnsupported=1` (на этом прогоне ожидание эха
  больше не взводится — прежняя корреляция `SkipResults`/`TurnDone`), а `result`, пропущенный как
  `preEcho` и не сопровождённый событиями модели (`PreEchoResultLine`), доигрывается как result
  нашего хода. Цена ложного срабатывания (сирота дольше отсечки) — возврат к поведению до фикса.
  В штатном случае (эхо есть) путь не меняется.
- Флаг постоянный в `args`, а не зависит от хода, — на сигнатуру запуска влияет одинаково у всех
  прогонов, перезапусков живых процессов не вызывает.
- **Второй контур:** `tool_use` основного агента при `TurnDone && StdinClosed` — аномалия (ответить
  на запрос прав некому): процесс убивается, ход получает `Error`. Тесты —
  `ClaudeSessionReplayEchoCorrelationTests`.
- Диагностика: `result` с `numTurns=0`, засчитанный ходу, логируется строкой `zero-turn-result`
  (subtype, usage, denials, session_id).

### Фактический маршрут прогона («учётка хода»)

При старте прогона вычисляется и сохраняется в `CliRun` фактический ключ апстрима:
`ClaudeSession.ComputeUpstreamProviderKey()` — `ResolveByModel(EffectiveModel)?.Key`; при
родной модели — `Info.Provider`, только если он не ключ стороннего провайдера, иначе `"claude"`.
При result через шлюз приоритетен текущий маршрут токена хода (`ProviderKey ?? SubscriptionKey`,
`Route.Model` — его переписал шлюз); токен отозван — резерв из `CliRun`. Поля
`ResultMessage.UpstreamProvider`/`UpstreamModel` несут маршрут в запись расхода; отчёт CLI
(`modelUsage`) — не источник правды. Правило записи, известный остаток и инварианты —
в [spend-price-classes.md](../features/spend-price-classes.md).

## Уточнение в идущий ход (`priority: next`)

Mid-turn steering (разрез 19ca5ac6): дописка, записанная в stdin живого CLI-прогона, — user-сообщение
с собственным `uuid` и `priority: next`, без прерывания прогона и без второго хода. Границы v1:
ручной ввод в обычном ходе одиночного владельца чата; межагентный путь (`deliver` в `chats_send`,
разрез 92e77822) добавлен позже — тот же приём с теми же гейтами, ниже и в [features.md](features.md),
«Межагентное уточнение»; прочие пути — прежняя очередь (гейты и
формулировка для пользователя — [features.md](features.md), «Очередь сообщений занятого чата»).
Точка приёма — `TurnIntake`. Единственный журнал доставки и единственный инициатор `RestoreSteer`
— `FallbackLlmSessionAdapter` (W3-JOURNAL); дописывающую постановку без слова адаптера — когда приём
закончился с незаписанной историей или недоставленным live — ставит сервер сам
(`TurnProcessHost.CompleteSteerIntakeAsync`, W3-REGRESS, дефект b585f956).

- **Флаг и `SupportsMidTurnInput` — независимые оси.** `mid-turn-steering` — ось владельца чата
  (резолвится в хабе по владельцу, не по вызывающему); `LlmCapabilities.SupportsMidTurnInput` —
  возможность адаптера. Поддержку определяет **CLI-адаптер, а не таблица моделей**: её проверяет
  сам адаптер на точке приёма (`ClaudeSession.TrySteerAsync` по capabilities и `TranscriptOnServer`);
  `LlmProviderRegistry` возможность по моделям не переопределяет. `TranscriptOnServer=false`
  (локальный проект, ADR-016: транскрипт на устройстве) — **выключено**: адаптер отвечает
  `Unsupported`, сообщение идёт прежним путём.
- **Accepted ≠ записано в продуктовую историю.** `Accepted` — только строка, принятая stdin.
  Историю и снимок пишет `TurnIntake` после; граница разрешения восстановления —
  **история+снимок → live → разрешение restore**. Ранний `RestoreSteer` (приём ещё не завершён)
  лишь отмечает потребность и ждёт `CompleteSteerIntakeAsync`; до того он **не виден drain** —
  очередь не увидит `SteerRestore` раньше, чем приём дописал историю и live.
- **Доказательство доставки — три точные durable-формы в ТОЧНОМ транскрипте прогона** (P1).
  Доказательство выносит batch-проба `TranscriptProbe.FindSteerProofIds` по пути
  `FindMainTranscriptExact` — `{profileRoot}/projects/<flat-cwd>/<csid>.jsonl` фактического прогона
  (CLAUDE_CONFIG_DIR этого хода). Форма проверяется полями записи, а не подстрокой; их ровно три:
  **1)** `type=user` + `uuid=id` — строку ЧИТАЛ процесс этой сессии (нативная форма родного CLI);
  **2)** `type=attachment` + `attachment.type=queued_command` + `attachment.source_uuid=id` — CLI
  принял строку в очередь; **3)** `type=queue-operation` + `operation=remove` +
  `reason=absorbed_mid_turn` + `commandUuid=id` — строка впиталась в идущий ход. Формы 2 и 3 —
  фактические записи сторонних CLI (по боевым транскрипторам 30.11.2026: `user.uuid=0`,
  `queued_command`/`absorbed_mid_turn` — по одной на каждый id); два вхождения одного id — две
  стороны одной доставки, а не повтор текста. **Не являются доказательством:** `enqueue`,
  `remove` с другой причиной, `assistant`, `api-request-blob` (в тексте запроса бывает и чужая
  вставка), эхо (`isReplay`-строка говорит только о приёме), `result` попытки с событиями хода
  и просто совпадение подстроки без точной структуры.
- **Поиск не имеет фиксированного потолка хвоста** (P1): batch-проба читает JSONL блоками с конца
  до доказательства всех id или до начала файла; границы блоков режут строки пополам — фрагменты
  склеиваются carry и парсятся целыми; строка без завершающего перевода на конце прочитанного
  может дописываться прямо сейчас — не доказательство. Ошибки ФС и битые строки оставляют id
  **Unproven**: недоказанное не считается доставленным (в сторону потери, не ложного «дошло»).
  Прежняя проба `ContainsUserUuid` (только `user.uuid`, окно 256 КиБ) — больше не граница
  доказательства: на боевых id она молчала и за пределами окна — двое из трёх id 2,1 МиБ-файла
  лежали вне последних 256 КиБ, в другом 2,5 МиБ-файле id стоял примерно в 1 МиБ от конца.
  Вызов вердикта и пред-проверки перед ротацией/«Стоп» переходят на batch-пробу — P2.
- **Точный профиль — часть доказательства, обход чужих профилей запрещён**: копия того же csid
  в чужом cwd или чужом профиле молчит об этой сессии; выбор первого совпавшего csid дал бы
  **ложный Completed** из чужого транскрипта. Нерезолвимый путь (нет профиля/cwd/csid, файла
  по соглашению) — весь набор в Unproven. Живой платный прогон в подтверждение этих форм
  не выполнялся и допустим только по отдельному явному согласию Андрея.
- **Флаги приёма вычисляет сервер.** Состояние приёма (`Recorded`/`LivePublished`) держит
  `TurnProcessHost` (`CompleteSteerIntakeAsync`): `Recorded` — история легла на диск,
  `LivePublished` — live реально доставлен (успешный await рассылки). Адаптер о них не знает и
  признака не передаёт. **Дедуп по `steerId` переживает dequeue** (`ClaimedSteerIds`): повторный
  restore того же id — no-op. Флаги переходят на постановку `SteerRestore` как
  `HistoryRecorded`/`LivePublished` (`SessionEntry.QueuedMessage`) и работают только на `replay`
  (`TurnIntake.SendDirectAsync`): он пропускает уже сделанное — запись истории по `HistoryRecorded`,
  live-баллон и вызов наблюдателей — по `LivePublished`.
- **Постановка restore — «поставить или поднять», один порядок на любую гонку** (W5-BLOCKERS п.1):
  CAS по `ClaimedSteerIds` живёт в `EnqueuePendingAsync`; общая операция `EnqueueOrUpgradeSteerAsync`
  применяется и вызовом адаптера, и `CompleteSteerIntakeAsync`. Первый пришедший ставит запись;
  поздний, требующий модели (`SteerModelReplay=true` — слово владельца доказательства), поднимает
  стоящую запись до полной replay-доставки — второй записи той же пары нет ни в каком порядке.
- **Состояние приёма живёт ровно до конца хода** (W5-BLOCKERS п.4): до терминала оно — носитель
  настоящих флагов для позднего вызова адаптера; `SessionEntry.ClearFinishedSteerIntakes` убирает
  завершённые состояния на терминале хода (`TurnCompletion`, всегда после этого вызова),
  незавершённые не трогая. `ClaimedSteerIds` при этом не снимается никогда.
- **Координатор restore один, инициаторов два.** Единственный координатор вердиктов `restored`/`lost`
  — журнал фолбэка (`FallbackLlmSessionAdapter`): ни `ClaudeSession`, ни `TurnIntake`, ни
  `PendingQueueService` вердикта не ставят, повторный вердикт тех же id — no-op (финализация одна).
  Инициаторов restore два (`426c0e470`): адаптер зовёт restore, когда доставка не доказана; сервер
  (`TurnProcessHost.CompleteSteerIntakeAsync`) при сбое записи истории или недоставленном live ставит
  дописывающее восстановление сам, не дожидаясь слова адаптера. Владение разделено: журнал адаптера —
  про доказанность доставки (доказанное не трогает), сервер — про факты истории и рассылки. Поздний
  вердикт адаптера поднимает стоящую в очереди запись до полной replay-доставки; один steerId — одна
  запись в очереди и один переход (второго баллона отправителю нет).
- **Primary result удерживается, tail result не идёт наружу.** Пока журнал жив, терминал попытки
  держится (`AttemptTcs`); наружу уходит **один агрегированный** `primary+tail` result и **один**
  паспорт с суммой usage primary и tail (хвостовой расход реален, даже когда доставка не доказана).
  При честной потере добавок агрегированный получает `subtype=error` — потеря названа в логе и
  паспорте, а не спрятана.
- **Суффикс XOR restore.** Есть недоказанные и ротация возможна → следующая попытка несёт их тексты
  суффиксом (от первой недоказанной в исходном порядке), `RestoreSteer` на этом пути не зовётся
  никогда. Ротации нет → каждый недоказанный восстанавливается ровно один раз до терминала.
  Расход сгоревших стир-ротаций не теряется (W5-BLOCKERS п.2): `primary+tail` каждой ротированной
  попытки и хвост последней складываются в единственный внешний result (`FallbackTurn.Unemitted`,
  `WithUnemittedCost` в каждом `Fail*`-финале, в `(а)/(в)` и в `SettleAsync` на пути «Стоп»,
  ревью п.4); исход (`subtype`) они не маскируют.
- **«Стоп» — терминальный `cancelled`, отдельно от `lost`** (W5-BLOCKERS п.3): на любом пути
  `turnOutcome=interrupted` недоказанные записи журнала переходят в `Cancelled`, их число —
  в паспорте (`SteersCancelled`). Автоматического восстановления новым ходом после «Стоп» нет
  по прежней семантике: шов `RestoreSteer` на этом пути не зовётся.
- **restore → drain → F5 без дубля.** Восстановленный текст ставится в серверную `Pending`
  (`PendingKind.SteerRestore`) раньше, чем очередь разберётся по result, — и доезжает до следующего
  хода без повторной истории и баллона (`HistoryRecorded`/`LivePublished`).
- **Измерение.** Счётчик `ccs.mid_turn_steers` (`ServerMetrics.RecordMidTurnSteer`), закрытый набор
  `outcome: accepted | fallback_queue | replayed | restored | lost | cancelled`. Считает **события**,
  а не id: повторный replay — отдельное событие; уникальные id хода — в паспорте (`SteersAccepted/
  Replayed/Restored/Lost/Cancelled`), и с событийным счётчиком не смешиваются. `accepted` — попытка
  принята адаптером (не запись истории); `fallback_queue` — только сорвавшаяся попытка:
  `TrySteerAsync` был и ответил не-`Accepted` (в т.ч. `Unsupported` — неподдерживающий адаптер),
  а обычная очередь без этой попытки не считается; `replayed` — id фактически включён в суффикс
  попытки; `restored` — только после `RestoreSteer=true` (серверный duplicate/no-op — тоже успех);
  `lost` — ответ шва false (в том числе отказ постановки: `RestoreSteerCoreAsync` → `QueueFull` —
  переполненная очередь), шва нет вовсе (`RestoreSteer` не передан: попытки нет, но id считается
  потерянным) или шов бросил исключение; без переполненной очереди потерь нет; `cancelled` —
  «Стоп» человека: недоказанное на момент прерывания, отказа восстановления не было.
  WARN по id выдаётся только когда шов был и не доставил; при отсутствии шва WARN по id нет,
  а событие `lost` считается так же (общий «часть добавок потеряна к финалу хода» — при любой
  потере).
- **Неохранимое уточнение видно человеку** (W5-BLOCKERS п.6): если и дописка `RepairSteerAsync`
  не записала реплику, в ленту и историю идёт видимая плашка `work_loop_stopped reason="steer_lost"`
  — «Уточнение не удалось сохранить, оно могло быть учтено в ответе.». Ход остаётся успешным;
  Durable-гарантии самому предупреждению нет (предмет предупреждения — сломанное хранилище):
  сбой сохранения гасит роль истории, live-карточка уходит и так.
- **Межагентное уточнение (`deliver` в `chats_send`, разрез 92e77822).** Агентская реплика идёт
  тем же приёмом `TurnIntake` → `TrySteerAsync` → журналом `FallbackLlmSessionAdapter`, с теми же
  гарантиями истории/live/восстановления и единственным агрегированным result — второй механизм
  доставки не заведён. Режим резолвится одной точкой (`SessionMessagingService.ResolveMode`):
  явный `deliver` старше legacy `preempt` (`true`→прерывание, `false`→очередь — прежняя семантика
  целиком); ничего не передано + доверенный живой вызыватель + флаг mid-turn-steering ВЛАДЕЛЬЦА
  ЦЕЛИ → `steer`, иначе прежний `preempt` (flag dark; сбой чтения флага — тоже сюда). Явный
  `deliver=steer` старше флага: он работает в awaited-ходе и при флаге OFF. Флаг —
  отдельная ось от `SupportsMidTurnInput`: разрешение владельца не заменяет проверку адаптера,
  она идёт на точке приёма как сейчас. На той же точке агентский предикат ветвится (разрез
  b5598943, доработка B2): awaited-ход (запущен `chats_send`/REST) требует живой `TurnWaiter`
  цели; ход **без ожидателя** — первый auto-ход исполнителя (`TaskExecutionService`,
  `auto:true`), его же ход после доставки из очереди и интерактивный ход человека — поддержан
  только при флаге цели, fenced-адаптере (`ITurnFencedSteeringAdapter`: снимок `SubmittedTurnSeq`
  снимается до всякого await и сверяется с номером прогона перед записью) и гейте актора
  `TurnActorAllowsSteer`: у хода с незаписанным актором (auto/drained) вправе любой доверенный
  агент, у хода с записанным актором — только его автор или владелец чата, `UnknownActor` —
  fail-closed. Без этих условий `Pending`, это принято и не ретраится.
  `Unsupported`/`TurnEnded`/`WriteFailed`/гонка/исключающий
  гейт — одна обычная `Pending` и ни одного `Interrupt`; `steer` никогда не прерывает `Waiting`.
  Принятое — `202 {status:"steered"}` (тот же MCP-ответ) и только немедленный ответ отправителю:
  отдельного ответа на реплику нет, `wait=turn` чужой текущий ход не ждёт, новый `TurnWaiter`
  не создаётся — существующий остаётся единственным владельцем одного агрегированного result.
- **Агентский restore — `AgentSteerRestore`, не человеческий `SteerRestore`.** `SteerIntakeState`
  несёт источник и полную атрибуцию (`senderPersonaId`/`senderOrigin`/`senderChatName`/
  `senderUserId`/`agentDepth`): человеческий путь обнуляет отправителя и глубину — для агента
  это потеря автора и опасное превращение восстановленной реплики в человеческую (WorkLoop,
  композер, QueueUser). Новый `PendingKind` добавлен в конец enum и не переиспользуется:
  агентская restore идёт через replay-ветку с сохранённой глубиной, не даёт `HumanMessageAccepted`
  и не будит цикл. Дедуп и гонка — те же `ClaimedSteerIds` + `EnqueueOrUpgradeSteerAsync`:
  один steerId — максимум одна restore-запись, одна история, один live, максимум один model
  replay; повторный restore после dequeue — no-op. Нового второго механизма дедупа нет.

## Модели родного Claude: храним семейство, версию выбирает CLI, окно — сервер

Во всех сторах (чаты, персоны, слоты, пресеты-цепочки, маршруты мест) модель родного Claude
хранится **только семейством**: `opus | fable | sonnet | haiku` (плюс `default`/пусто — решает
CLI). Ни номера версии, ни суффикса `[1m]` в сохранённом значении нет.

- **Версию выбирает CLI.** Алиас семейства CLI резолвит в последнюю версию сам (`opus` →
  claude-opus-5-5, `fable` → claude-fable-5-1). Каталог CLI (`initialize → models`) отдаёт
  смесь алиасов и версионных id (в 2.1.283 Fable приходит как `claude-fable-5-1[1m]`), и выбор
  версионного пункта раньше прибивал чат к версии. `ModelCatalogService.TryParseModels` сводит
  записи к семействам: `value` — семейство, подпись — имя семейства, версия — отдельным полем
  `resolvedVersion` («Opus 5.5», из описания CLI) только для показа. Контракт `/api/models`:
  у Claude `value ∈ {default, opus, fable, sonnet, haiku}`.
- **Окно 1M дописывает сервер при запуске.** `ClaudeSubscriptionPool.LaunchModel` добавляет
  `[1m]`, если семейство запускается с окном (`ClaudeModelFamily.Supports1M` = «запускать с
  окном [1m], если подписка тянет», а не «модель умеет 1M»: true у opus, fable, sonnet) И
  подписка хода тянет окно: ход чата — по плану его аккаунта (`Session.Provider`), фон — по пулу
  (`CanServeWindow1M`, затем `Pick` по модели с окном). haiku — Supports1M=false, хотя
  claude-haiku-5-5 (куда ведёт алиас haiku с CLI 2.1.2xx) умеет 1M: окно не включаем — порог
  auto-compact (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`) держим 200K, иначе тариф Haiku 5.5 ×5 за
  промпт свыше 100K. Pro без 1M получает голое семейство и объявленное окно 200K
  (`CLAUDE_CODE_MAX_CONTEXT_TOKENS` считается от того, что реально ушло в `--model`), CLI
  сожмёт контекст вовремя. Без пула (тесты, сборка без подписок) окно не дописывается.
  Проверено по реестру моделей CLI 2.1.299: fable-5-1, opus-5-5, sonnet-5 и haiku-5-5
  объявлены с окном 1e6 (`native_1m`), haiku-4-5 — 200K; суффикс к fable CLI принимает
  (`fable[1m]` есть в его списке алиасов).
- **Семейство не уходит в `ANTHROPIC_MODEL` никогда** — ни голое, ни с окном: из env алиас
  уезжает в API сырым id и валит ход «There's an issue with the selected model». Сторонним
  провайдерам `BuildCliEnv` маппит алиасы пина сабагента env-переменными, включая
  `ANTHROPIC_DEFAULT_FABLE_MODEL` (fable — сильный тир наравне с opus, маппится на основную
  модель провайдера).
- **Единственный список семейств — `ClaudeModelFamily`** (`ClaudeHomeServer.Llm`).
  `IsClaudeTierAlias`, `IsClaudeTierWindowAlias`/`StripClaudeWindowAlias`, `ModelTierAlias`,
  `IsNativeClaudeModel` и `ModelCatalogService.Fallback` — его делегаты; своих списков
  алиасов в коде не заводить. Новое семейство — одна строка в `ClaudeModelFamily.All`.
- **Сведение на записи** — `LlmProviderRegistry.CanonicalizeModel`: сперва `ResolveByModel`,
  поэтому модель стороннего провайдера (даже с id вида `claude-*`) не трогается. Его зовут
  сторы на записи (`SessionManager`, `PersonaManager`, `SpecialtySettingsStore`,
  `AppSettingsService`, `UserStore`, `LocalActionOverridesStore`); осевшие значения свела
  разовая миграция `ClaudeModelFamilyMigration` (маркер `model-families-migration-v1.done`,
  снимок `*.bak-*` каждого стора перед записью). Формат файлов не менялся — поменялись только
  значения строк, поэтому `BackupSchema.Version` не инкрементирован: старый архив
  восстанавливается как есть, а миграция сводит его значения на следующем старте.

Версия CLI на устройствах локальных проектов идёт за хостом: `DeviceHarnessPolicy` требует
версию `claude --version` сервера (`ClaudeCliVersion`, Core), а `DeviceAgent:CliVersion` —
только аварийный пин поверх неё.

**Новая модель = новая версия CLI.** Маппинг алиаса семейства в конкретную модель зашит в
сам claude CLI, поэтому продукт узнаёт о новой модели только после `claude update` на хосте.
Напоминает об этом сторож `ClaudeCliUpdateWatcher` (Llm, gated hosted): раз в сутки
(`ClaudeCliUpdate:Interval`) сверяет `ClaudeCliVersion` с npm `latest` пакета
`@anthropic-ai/claude-code` и шлёт всем админам (фич-флага нет) одно
уведомление на каждую новую версию (ссылка `/models` открывает «Модели и расход» →
«Расход», там строка версий из `GET /api/models/claude-cli`). Состояние —
`data/claude-cli-update.json`; версия помечается уведомлённой только при ≥1 доставке.
`ClaudeCliVersion` перечитывается (`RefreshAsync`: сторож и эндпоинт с `refresh=true`),
а не кэшируется на процесс: неудачный опрос известную версию не затирает, параллельные
опросы делят один процесс CLI. Смотрит только CLI хоста — у `cc-sandbox` своя копия.

При отставании сторож тянет `CHANGELOG.md` claude-code (raw GitHub, ~1 МБ) и разбирает
`ClaudeCliChangelog`: пункты версий (current, latest], новые модели — только по строгой
формуле объявления «Added Claude Sonnet 5.5 (`claude-sonnet-5-5`), now the default …»
(формат — не контракт Anthropic: сменят формулу — модели не выделятся, список останется).
Пункты с префиксом-меткой чужих продуктов (`[VSCode]`, `[Claude Tag]`, веб, Code Review,
Cloud sessions, IDE) скрыты, считается только их число; потолки — 15 версий и 400 пунктов,
старые версии отрезаются целиком. Модели называет заголовок уведомления (одна-две — по
имени, три и больше — числом). Файл качается вне `_lock`, результат сужается по
актуальному current; `DigestPair` — пара, для которой дайджест получен, `DigestFor` — пара,
для которой он полный (нашлась секция latest), без неё перекачивается на следующей проверке.

## Усилие рассуждений (`--effort`): единственная точка подгонки

Усилие хода приходит на запуск СЫРЫМ значением продуктовой шкалы
`ModelCellRules.EffortScale` (`low/medium/high/xhigh/max`) — из ячейки тира персоны или
специальности, из `Persona.Effort` либо из явного выбора в чате (`Session.Effort`).
В `Session.Effort` пишется именно сырое значение (при создании чата и при явной правке),
фронт показывает его как `effort` в превью, а не подогнанное.

Подгонку под конкретного провайдера делает **только** `LlmProviderRegistry.EffortFor`
(`backend/ClaudeHomeServer.Llm/LlmProviderRegistry.cs`): `EffortMap` провайдера →
точное совпадение с `SupportedEfforts` → ближайшее снизу значение шкалы. Оба места запуска
(`ClaudeSession`, `OneShotClaudeRunner`) обязаны звать её и не дублировать логику. Пустой
effort — не «не трогать», а «нет запроса»: у модели каталога берётся её `DefaultEffort`,
иначе для провайдера с `SupportedEfforts` — самый лёгкий поддерживаемый, иначе флаг
не ставится вовсе.

Поскольку в сессии хранится сырое значение, подгонка при фолбэке на модель другого
провайдера повторяется корректно: каждая модель подгоняет усилие под свои возможности,
а не получает уже подменённое под предыдущую. В превью модели это видно парой
`effort` (сырое) / `effortApplied` (результат `EffortFor` для первой модели хода).

## Аккаунты сторонних провайдеров (`LlmProviders:{key}:Accounts`)

Уровень 1 фолбэка (та же модель, другая подписка того же провайдера) есть у всех провайдеров, а
не только у пула Claude. У стороннего провайдера, кроме основного `ApiKey`, может быть список
резервных аккаунтов: `Accounts: [{ "Id": "2", "ApiKey": "…", "DisplayName": "…" }]`. Ключ
аккаунта — `{провайдер}#{Id}` (`opencode-go#2`), у основного это ключ самого провайдера.

- **Одна идентичность провайдера.** Каталог моделей, эндпоинт, профиль CLI
  (`claude-profiles/{key}`) и `Session.Provider` общие для всех аккаунтов. Поэтому при смене
  аккаунта транскрипт не переносится, а в ленте не бывает ни маркера, ни подмены.
- **Политика — «основной + резерв»** (решение 2026-12-04). `LlmProviderRegistry.PickAccount`
  берёт первый аккаунт по порядку, который не на паузе в `ProviderHealthRegistry`. Если на паузе
  все, берётся тот, чья пауза кончится раньше (fail-open). Через этот выбор идут оба пути:
  прямой запуск CLI (`BuildCliEnv`: ключ входит в env, env — в сигнатуру запуска, поэтому процесс
  поднимается заново сам) и шлюз `/gw` (`UpstreamSelector.ResolveUpstream`, выбор на каждый запрос).
- **Пауза ставится аккаунту, а не провайдеру.** `UsageLimit` (сюда же относится 402), `AuthFailure`
  и `RateLimit` (последний — только когда аккаунтов больше одного) ставят паузу аккаунту попытки.
  Аккаунт попытки запоминает запуск: `RememberAccount`/`AttemptAccountKey` по id сессии.
  `Unreachable`/`ProviderError` ставят паузу всем аккаунтам: эндпоинт у них общий. Успех снимает
  паузу только с аккаунта попытки.
- **Ротация в ходе.** Если у провайдера есть другой живой аккаунт, адаптер повторяет ту же пару
  (не больше N−1 раз за ход): шаг цепочки не тратится, `substitutions` не растёт. Провайдер
  считается выключенным для стартовой подмены и шагов цепочки, только когда на паузе ВСЕ его
  аккаунты (`IsProviderUnavailable`). У провайдера без `Accounts` всё работает как раньше.
- **Лимиты в «Расходе» — по аккаунту.** `GET /api/providers/{ключ аккаунта}/balance|usage`
  (`opencode-go#2`, в URL `%23`): `ProviderBalanceService.GetSupported` отдаёт копию конфига
  с ключом этого аккаунта (`LlmProviderConfig.ForAccount`), кэш и история у каждого свои
  (`provider-usage-opencode-go--2.json`). Список аккаунтов фронт берёт из `accounts` в
  возможностях провайдера (`/api/models`, только при двух и больше; ключей доступа там нет).
- **Пока не покрыто.** `GET /models` (`ModelCatalogService`) и дешёвые фоновые HTTP-вызовы
  (`CloudCheapClient`) видят только основной `ApiKey`.

## Пул подписок Claude и опрос usage

`ClaudeSubscriptionPool` (секция `ClaudeSubscriptions`) — несколько аккаунтов Claude на
одном сервере: новые чаты роутятся на аккаунт с высшим тарифом среди «в ротации»
(утилизация 5h-окна ниже `SoftThreshold`, дефолт 0.8, И утилизация недельного ниже
`WeeklyThreshold`, дефолт 0.95 — достаточно превышения по одному из окон, чтобы вывести
аккаунт из ротации), при равенстве — наименее загруженный по самому узкому окну
(`max(5h/SoftThreshold, неделя/WeeklyThreshold)`; снимок хода без числа не затирает
известную утилизацию того же окна); исчерпанные
(`rejected`/100% без overage) выведены до `resetsAt` (`MarkExhausted`/`IsExhausted`).
Пустой пул (ни одной подписки в конфиге) = локальный вход `~/.claude/.credentials.json`
под ключом `claude` (`PrimaryKey`). Пороги сравниваются как `>=`: значение ровно на пороге
считается выведенным из ротации.

- **Исчерпание считается только по известным окнам** — `ClaudeSubscriptionPool.IsExhaustionWindow`
  (белый список `five_hour`, `seven_day`) — и это ЕДИНСТВЕННАЯ точка проверки для всех трёх
  мест, которые правят состояние пула: обработчик `rate_limit_event` в `SessionManager`,
  `SubscriptionUsageWarmupService.RecordAndGuard`, `ClaudeSubscriptionPool.RestoreFromSnapshots`.
  Наблюдаемые в проде типы событий: `five_hour` и `seven_day` — базовые окна подписки;
  `seven_day_overage_included` — **транзитное**, приходит и со `status="rejected"`, хотя ходы
  на том же аккаунте продолжают проходить через полминуты (по нему НЕ маркируем);
  `seven_day_opus`/`sonnet`/… и `extra_usage` — из OAuth-опроса, всегда `allowed`. Статусы:
  `allowed`, `allowed_warning` (рабочий, не отказ — просто окно близко к краю), `rejected`.
  Неизвестное окно пишется в `UsageService` для экрана, но пул не трогает ни в какую сторону
  (ни бан, ни снятие бана). Инцидент 2026-08-02: одно `seven_day_overage_included` +
  `rejected` вывело живой аккаунт из ротации на пять суток и воскресало на каждом рестарте
  из снапшотов.
- **Самолечение на ходу** — `rate_limit_event` известного окна со `status != "rejected"` и
  утилизацией < 1 снимает пометку исчерпания с аккаунта чата (`pool.Reset`), зеркало
  `RecordAndGuard`: прошедший ход — сильнейший сигнал жизни. Идл-пинг такие аккаунты не
  проверяет (у них есть активность), поэтому без этого ложная пометка висела до `resetsAt`.
  Компромисс: `allowed` по 5h-окну снимет пометку и при реально выбранном недельном —
  следующий ход тут же перемаркирует.
- **Все аккаунты исчерпаны** — `Pick` берёт не случайного из наименее загруженных (при
  `rejected` CLI утилизацию не присылает, у всех выходит 0), а того, чьё окно сбросится
  раньше; сроки в пределах минуты считаются равными и решаются загрузкой.
- **Три источника снимков `UsageSnapshot`** (поле `Source`; подпись «источник · возраст»
  на вкладке аккаунта экрана «Использование», `UsageSnapshot.source` на фронте):
  `turn` — `rate_limit_event` живого хода чата (`SessionManager`); `probe` — идл-пинг
  простаивающего аккаунта (ниже); `oauth` — периодический опрос
  `SubscriptionOAuthUsageService`. `null` — снимки до появления поля (обратная
  совместимость со старым `usage.json`).
- **Идл-пинг** (`SubscriptionUsageWarmupService` + `SubscriptionActivityTracker`) —
  доступность/ротация держится на пробных ходах `--model haiku` по ПРОСТАИВАЮЩИМ
  аккаунтам, а не на протухающих OAuth access-токенах. `SubscriptionActivityTracker.Touch`
  отмечает момент последней ФАКТИЧЕСКОЙ активности по ключу — живой ход (`SessionManager`
  на `rate_limit_event`) или сама ПОПЫТКА пинга (не успех — иначе сбойный аккаунт
  долбился бы каждую минуту вместо раза в порог); OAuth-снимки таймер простоя не
  сбрасывают (поллер best-effort и не значит, что аккаунтом реально пользуются сейчас).
  Тик раз в минуту отбирает простаивающих дольше `ClaudeSubscriptions:IdlePingMinutes`
  (дефолт 5, `0` — механизм выключен), плюс стартовый прогрев по всем аккаунтам
  (`WarmupOnStartup`, дефолт true) и таймаут одного пробинга `WarmupTimeoutMs`
  (дефолт 60000 мс). Заменяет прежний периодический переопрос ВСЕХ выведенных аккаунтов
  (ключ `RecheckIntervalMinutes` — убран, код его больше не читает).
- **`SubscriptionOAuthUsageService`** — не про доступность/ротацию, а про точные проценты
  ВСЕХ окон разом (5h/7d/per-model/перерасход с временем сброса), в отличие от
  `rate_limit_event`, который приходит только по факту хода или пинга: опрос
  `GET api.anthropic.com/api/oauth/usage` раз в `ClaudeUsage:PollMinutes` (fallback —
  легаси `ClaudeSubscriptions:UsagePollMinutes`, дефолт 10), рефреш протухших
  access-токенов профилей по refresh-токену, backoff по 429. Роль в связке с идл-пингом
  не изменилась (best-effort источник, идл-таймер не трогает) — уточнилась только с
  появлением поля `Source`. Статус опроса per-аккаунт (`ok`/`unauthorized`/`rate_limited`/
  `refresh_rate_limited`/`error`) — блок `pollStatuses` в `/api/usage`. Рефреш ходит как сам
  CLI: `POST platform.claude.com/v1/oauth/token` с UA `axios/…` — с UA `claude-code/…`
  token-эндпоинт отвечает вечным 429 (продление молча стояло 2026-10-02..06); 429 продления —
  статус `refresh_rate_limited` и строка в логе, команду входа вкладка при нём не предлагает.
- **`LoginCommandFor(key)`** — готовая PowerShell-команда
  `$env:CLAUDE_CONFIG_DIR = "…"; claude login` в изолированный профиль аккаунта пула
  (`{ProfilesDir}/sub-{key}`), поле `loginCommand` у `SubscriptionUsage` в `/api/usage`.
  `null` — у аккаунта нет файлового профиля, куда логин имел бы смысл (primary НЕ в
  пуле, а его токен реально берётся из env/конфига — вход в файл профиля их не
  перекроет). Отдаётся всегда, не только при `unauthorized` — фронт сам решает, когда
  показать кнопку копирования. Экран «Использование»: плашка «нужен claude login» на
  вкладке аккаунта показывает команду моноширинным блоком с кнопкой «Скопировать»
  (текст меняется на «Скопировано» на 1.5 с, паттерн как в чате).

## Автообновление claude CLI хоста (`ClaudeCliUpdateWatcher`)

Сторож раз в сутки сверяет версию CLI хоста с npm `latest`; тумблер `ClaudeCliUpdate:AutoUpdate`
(по умолчанию **false**, образец — `appsettings.Local.example.json`) заставляет сервер обновлять
CLI сам. Встроенный автоапдейтер CLI не включается — обновляет только сервер; песочница
`cc-sandbox` идёт за хостом: запускает его нативный бинарь из смонтированного каталога версий
(«CLI с хоста» в [sandbox.md](sandbox.md)), npm-копия образа — лишь фолбэк.

- **Выдержка** `SoakDays` (2): ставим версию, только если она пролежала в `latest` не меньше срока.
  Отсчёт — от *первого наблюдения* версии как latest (`State.LatestSeenAt`), а не от `time[...]`
  из npm: тот документ весит мегабайты, а момент наблюдения не раньше публикации, то есть ошибка
  только в сторону осторожности. Выдержка важна: `DeviceHarnessPolicy.RequiredCliVersion` по
  умолчанию равна версии хоста, и обновление раскатывается на устройства.
- **Установка** — `claude install <X.Y.Z>` (не `claude update`), таймаут 5 мин, вне `_lock`.
- **Дым** (`ClaudeCliAutoUpdateOps.SmokeAsync`): ход `haiku` в пустой папке с очищенным env
  (`ProviderEnvKeys`) и `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`; нужен exit 0 и `result` без `is_error`.
  Проверка BareMode: в папке лежит `CLAUDE.md` с одноразовым маркером, модель просят назвать
  секретный код — утечка маркера означает, что переменная перестала работать. Признак односторонний:
  утечка — поломка наверняка, её отсутствие — «скорее всего работает».
- **Откат**: установка/дым не прошли → симлинк `~/.local/bin/claude` возвращается на прежнюю версию
  из `~/.local/share/claude/versions` (нет — `claude install <прежняя> --force`), версия попадает в
  `BadVersions` состояния `data/claude-cli-update.json` и повторно не ставится. Любой сбой
  (в т.ч. сетевой при установке) метит версию битой — осознанно: лучше дождаться следующей, чем
  долбить каждые сутки; снять метку можно правкой файла состояния.
- **Уведомления** админам: «обновил X → Y (+новые модели)» либо «не обновил Y: причина, откатил на X».
  При включённом тумблере подсказка «выполните claude update» не шлётся.
- Установка и дым идут вне `_lock`, параллельно с `RefreshCurrentAsync` из UI; одну установку за раз
  держит `_updateGate`. Тесты — через подменный `CliAutoUpdateOps`.

## Гейт допуска ходов к локальному провайдеру

Реальную нагрузку на локальный движок дают ходы CLI (замер 25–26.10: пик 7 при лимите движка
`parallel=5` (strata, `strata-prod.service`)). Потолок один на провайдера и живёт в единственном
счётчике `LocalEngineBusyTracker` (он же признак «движок занят» для `LocalActionRouter`).
Конфиг — `LlmProviders:{key}:MaxConcurrentTurns / MaxQueuedTurns / TurnQueueTimeout`.

- **Ходы** берёт `FallbackLlmSessionAdapter` — после пробы живости, на каждую попытку на
  локальной паре: сверх потолка ход ждёт в очереди FIFO; очередь полна или вышел таймаут —
  `error` с `TurnFailureText.LocalEngineBusy` (не `LocalModelDown`, без кулдауна и подмены).
- **One-shot** (`OneShotClaudeRunner` на модели с `IsLocal`) берёт ТОТ ЖЕ счётчик через
  `TryEnter`, **без ожидания**: нет свободного слота ИЛИ очередь непуста (`state.Queue.Count > 0`: чужую очередь не обгоняем, даже при свободных слотах) — `LocalEngineBusyException`, вызывающий
  идёт по своей цепочке (то же «не лезем в занятый движок», что и `LocalBlockedByTurn`).
  Второго семафора рядом заводить нельзя — потолок станет неправдой.
- **Ожидание видно человеку:** пока ход в очереди, в чат уходит `local_turn_queue`
  (позиция, «заняты N из M») **вне флага** `local-model-stats`; если строка была показана, при допуске, таймауте и «Стоп»
  приходит `position = 0` — строку снять (отказ по переполнению очереди строку не показывал — события не будет). Ожидание — нейтральная строка, «движок не отвечает»
  (`LocalModelDown`) — красная финальная карточка; смешивать их нельзя.
- **Один движок — один счётчик.** Всё, что ходит на физический движок, — ходы CLI, one-shot и прямой клиент `LocalLlm` — берёт слот в `LocalEngineBusyTracker` под ОДНИМ ключом. Прямой клиент делит движок с провайдером, указанным в `LocalLlm:EngineKey`; ключ не задан — у клиента свой ключ, то есть отдельный движок. Провайдер `local-qwen` снят 23.11.2026; в бою прямой клиент `LocalLlm` делит слот с активным локальным провайдером (Inkling, vLLM, порт 8000 на ai) — ключ `EngineKey` в `appsettings.Local.json` обязан совпадать с ключом этого провайдера: без него на движке два независимых потолка, и ни один не правда. **Ключ слота нормализуется как ключ провайдера:** `ReadEngineKey` приводит `LocalLlm:EngineKey` к нижнему регистру (реестр ищет без учёта регистра, а счётчик сравнивает ключи по `Ordinal`) — иначе `Local-Qwen` уводит слот клиента в другую корзину и на движке два потолка. Инвариант: ключ слота прямого клиента совпадает с ключом провайдера независимо от регистра; заданный, но не найденный в реестре ключ — ошибка настройки (предупреждение с названием ключа и применённым потолком `DefaultLimit`), а не «потолок 3 по умолчанию». Прямой клиент берёт слот без ожидания (`TryEnter`): занято — `null` и своя цепочка (разговорный ход отдаёт `ChatTurnResult.EngineBusy`, и интерактивный локальный голосовой ход пишет «Локальный движок занят — ход не запущен», а не «Локальная модель не ответила»); признак `Busy` его слот не взводит.
- **Единицы.** Лимит движка (`parallel` у strata, `max_num_seqs` у vLLM) — в ЗАПРОСАХ, потолок счётчика (`MaxConcurrentTurns`) — в СЛОТАХ (ход или прямой запрос). Ход шлёт больше одного запроса (субагенты), поэтому `MaxConcurrentTurns × k ≤ parallel − 1`, где `k` — запросов на ход по метрикам движка (замер 25–26.10: ≈ 1,3). Для движка с `parallel=5` это 3; значение машинное и живёт в `appsettings.Local.json`, дефолт кода (3) рассчитан на неизвестный движок.
- **Чего счётчик не лечит.** Он ограничивает очередь и вытеснение кэша, но не память движка: OOM процесса движка (26.10) случился при 0–2 ходах в полёте и лечится потолками systemd и настройками движка, а не здесь.

## Сбой хода в ленте чата

Правило одно: **красная карточка ошибки — только там, где ход реально не состоялся**, и
текст в ней человеческий. Всё техническое (ответ CLI, `ex.Message`) остаётся доступным, но
не в первом плане: под раскрывающимися «Подробностями» и в логе сервера.

- **Формулировки живут в одной точке** —
  [TurnFailureText.cs](../../backend/ClaudeHomeServer/Services/Llm/TurnFailureText.cs):
  `Generic` («Ход прервался — что-то пошло не так на стороне сервера…»), `PipeClosing`
  (новое сообщение пришло, пока предыдущий ход сворачивался — `IOException` записи в stdin
  закрывающегося CLI, распознаётся по HResult и по фразам), `Overloaded` («Модель
  перегружена…» — 529/5xx/overloaded в ответе CLI). Точечные `catch` по типам эту дыру не
  закрывали: после каждого нового исключения сырой .NET-текст снова приезжал в ленту, теперь
  фильтр стоит на выходе (`catch (Exception ex)` в `ClaudeSession` → `ForException`, ветка
  `is_error` результата → `ForCliError`). **Нераспознанный текст CLI показываем как есть** —
  выдуманная формулировка ослепила бы диагностику.
- **Ошибка везёт два текста**: `ErrorMessage(Text, ExpectResultFollows, Details)` — `Text`
  человеческий, `Details` сырой; персистится парой (`StoredErrorMessage.Details`), поэтому
  подробности переживают F5. Строку `Console.Error.WriteLine($"… {ex}")` с полным стектрейсом
  и id сессии **не убирать**: она единственный носитель стектрейса.
- **Промежуточная ошибка провайдера, за которой пошла подмена модели, в ленте не
  показывается вовсе.** `FallbackLlmSessionAdapter` задерживает `ErrorMessage
  { ExpectResultFollows: true }` вместе с result попытки (раньше текст уходил downstream
  сразу, ДО классификации, — замер по проду: 9 «ложных тревог» из 16 красных карточек в одном
  чате, за каждой следовал нормальный ответ на другой модели). Дальше решает исход:
  - **подмена состоялась** → сырой текст едет в `ProviderSwitchedMessage.ErrorDetails` и
    сворачивается в спокойный маркер подмены «⟳ {старая модель} был перегружен — ответ
    продолжен на {новая}» (`ModelSwitchedPill`, причина из `Reason` → `SWITCH_CAUSE`),
    внутри которого раскрываются «Подробности». История — `StoredModelSwitchedMessage.Details`;
  - **тихая ротация подписок пула** (маркера в ленте нет по определению) → текст только в лог
    подмены, иначе от него не осталось бы следа нигде;
  - **подмены не было** (`FailClosedAsync`/`FailExhaustedAsync`) → задержанная ошибка уходит
    downstream **строго перед** финальным result: инвариант «ход обязан завершиться `error`,
    а не штатным finished» и парная логика `SessionEntry.SkipNextTeamTurnEnd` сохраняются.
- **Классификатор смотрит только в сырой текст** (`RawErrorText`: `Details ?? Text`): по
  русской формулировке ни «overloaded», ни код 429 не распознаются, и ход, который обязан был
  уйти на подмену, завершился бы честной ошибкой класса `None`.
- **Фронт схлопывает пару и сам** (`appendModelSwitched` в
  [chatReducer.ts](../../frontend/src/lib/chatReducer.ts), окно 3 элемента хвоста): страховка
  для историй старых чатов, где пара «error → model_switched» уже записана, и для ошибки,
  которую бэкенд не погасил.

## Отказ выхода в сеть против отказа провайдера

`Unreachable` покрывает два разных корня, и лечатся они противоположно:

| Корень | Что чинит | Что делает продукт |
|---|---|---|
| Мёртв эндпоинт вендора | смена пары «модель × подписка» | ротация пула → шаги цепочки → кулдаун провайдеру |
| Мёртв **общий канал наружу** (прокси) | только повтор | один повтор той же пары → честная ошибка про сеть |

Разводит их проба [EgressProbe.cs](../../backend/ClaudeHomeServer/Services/Llm/EgressProbe.cs):
TCP-коннект к адресу прокси. Источников два — окружение сервера
(`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`, его наследует CLI у `local`-владельцев) и конфиг
`Sandbox:Proxy` (у `container`-владельцев прокси раздаётся контейнеру отдельно, и в env
бэкенда на хосте его нет вовсе). Спрашивается **только** при
классе `Unreachable` и **до** блока кулдауна — именно чтобы `MarkUnavailable` не сработал.
Прокси не задан или отвечает — поведение прежнее (fail-open); проба упала сама — тоже прежнее.

Поведение при лежащем канале (`FallbackLlmSessionAdapter`):

- **один повтор** той же пары через `EgressRetryDelay` (5 с) — цепочка не двигается,
  `substitutions` не тратится, кулдаун провайдеру не ставится. Паузу рвёт «Стоп» пользователя
  (`FallbackTurn.Interrupted`), а `SwallowCleanup` на это время НЕ выставляется: он проглотил бы
  `exited` убитого процесса, и прерывание оставило бы чат в `Working` навсегда — терминалы
  вместо этого копятся в `Held` и либо выбрасываются `BeginAttempt` повтора, либо закрывают
  прерванный ход;
- повтор не помог — `FailEgressAsync`: текст `TurnFailureText.EgressDown` («Нет связи с
  интернетом… Смена модели тут не поможет») с `ExpectResultFollows: true` плюс финальный
  `result` со `subtype: error`. Флаг обязателен: по паре «ошибка → result» `SessionManager`
  разбирает конец хода штаба ровно один раз, без него командный чат получил бы две карточки
  эскалации. Данные реальной попытки (`Usage`, стоимость) при этом сохраняются — отказной
  запрос мог потратить токены.
  Перебирать цепочку бессмысленно: её шаги ведут наружу тем же путём.

**Зачем это понадобилось.** Разбор суток 25.08.2026: 10 из 14 показанных человеку ошибок —
один `ConnectionRefused` сразу по трём вендорам (`claude`, `alibabacloud`, `glm`), то есть
общий канал, а не эндпоинты. Продукт при этом жёг шаги цепочки через мёртвый прокси, вешал
кулдаун на здорового стороннего провайдера и показывал «сервис не отвечает» — формулировку,
которая толкает человека менять модель, чего делать как раз не надо.

**Отказ среды исполнения — не фолбэк и не здоровье провайдера.** Замороженный slice изоляции
(`IsolationUnavailableException(Reason=SliceFrozen)`, окно бенча — [sandbox.md](sandbox.md),
раздел про fail-closed) — отказ СРЕДЫ на сервере, а не провайдера и не сети. Классификатор
относит его в класс `SliceFrozen` по маркеру `[Isolation:slice-frozen]` первым токеном
Details (по русской формулировке текста ход не распознать — тот же принцип, что у 429/529:
классификатор работает с сырым текстом). Ветка стоит ДО блока кулдауна:
`ProviderHealthRegistry` не трогается, пара «модель × подписка» не меняется, шаги цепочки
не тратятся — соседняя пара пойдёт тем же systemd-срезом и упрётся в тот же отказ. Ход
обязан завершиться `error` с фиксированным текстом `TurnFailureText.SliceFrozen`; в паспорте
хода исход несёт имя `slice_frozen`. У one-shot (`CheapTextRunner`) то же правило в другой
форме: первый упавший CLI-шаг цепочки не перебирает остальные CLI-шаги (тот же срез откажет
так же), но HTTP-движку `ILocalLlmClient` ответить разрешено — процессов он не порождает.

### Кто ждёт 429/529: CLI или наша цепочка (CLI 2.1.246+)

С 2.1.246 headless-сессии (`-p`) сами **дотягивают** ответ, оборванный ошибкой сервера,
потерей соединения или зависанием, и могут переждать 529 **минутами** внутри процесса
(до 21 повтора, watchdog спит без потолка на длинном `Retry-After`). Тогда `TurnErrorClassifier`
видит отказ поздно или не видит вовсе, а «мёртвый канал наружу», который мы лечим повтором той
же пары, CLI маскирует дотягиванием. **Владелец фолбэка — наша цепочка (ADR-007 §4), CLI
получает только короткий внутренний backoff**: на каждом запуске (и родному Claude, и
стороннему) `LlmProviderRegistry.RetryCeilings` ставит `CLAUDE_CODE_OVERLOADED_RETRY_*_MS`,
`CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS`, `CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES` и
**`CLAUDE_CODE_MAX_RETRIES`** — по умолчанию 2 с / 10 с / 30 с / 2 повтора / **2 повтора**,
значения — в конфиге `LlmProviders:Retry`, не в коде.

**Время до фолбэка задаёт ЧИСЛО повторов, а не паузы** (разбор 2026-12-03, CLI 2.1.335). Без
`CLAUDE_CODE_MAX_RETRIES` CLI делает 10 повторов с экспоненциальной паузой до 32 с (и дольше
по `Retry-After`), а окно headless-повторов — 20 минут. `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS`
это окно НЕ режет: CLI читает его только при включённом `CLAUDE_CODE_RETRY_WATCHDOG`, который мы
не ставим. На проде квотный 429 Kimi доходил до цепочки через 6 мин 39 с, GLM — через 3 мин 18 с,
при `numTurns=1`. Значение больше 15 CLI без watchdog молча режет до 15.

Ручки ставятся в ДВУХ точках запуска CLI: ход чата (`ClaudeSession`, сюда же штаб, исполнители
задач и workflow; субагенты наследуют env процесса) и фоновые one-shot действия
(`OneShotClaudeRunner.WithRetryCeilings`). Вторая точка раньше их не ставила вовсе, а
`ClearEnv` вычищал машинные значения — фон всегда шёл на 10 повторах CLI. В обеих точках
потолки накладываются ПОСЛЕ env маршрута: `ExtraEnv` провайдера их не перебивает. Прямой
HTTP (`direct:` → `CloudCheapClient`) своих повторов не делает и отказывает сразу.

Второй множитель — **класс ошибки**. Квота биллингового окна обязана классифицироваться как
`UsageLimit` (кулдаун провайдера, следующие ходы стартуют сразу на соседе), а не `RateLimit`:
иначе КАЖДЫЙ новый ход заново пережидает повторы. Узкие маркеры квоты спрашиваются ДО ветки
статусов, потому что провайдеры кладут 429 в `api_error_status`: GLM — `[1310] … Limit
Exhausted`, Kimi — `You've reached your … usage limit for this billing cycle`.

Третий множитель — **`Retry-After` провайдера**: CLI ждёт столько, сколько попросили, и ручки на
это у CLI нет (пауза = max(Retry-After, экспонента)). Kimi на исчерпанной месячной квоте отвечает
`Retry-After: 30`, и даже два повтора стоили минуту. Поэтому каждое событие `system/api_retry`
`ClaudeSession` отдаёт оркестратору служебным `ApiRetryMessage` (клиенту оно не уходит), и
`FallbackLlmSessionAdapter` обрывает попытку, если CLI собрался ждать не меньше
`LlmProviders:Retry:AbortRetryDelayMs` (5 с) на HTTP 429/5xx. Исход `RetryWaitTooLong`
классифицируется по статусу (429 → `RateLimit`, 5xx → `ProviderError` с кулдауном), а не как
«нет result» → `Unreachable`. Подписку пула Claude такой обрыв помечает исчерпанной на обещанную
паузу, а не на 30 минут по умолчанию. Процесс в паузе гасится до любой ветки (подмена,
исчерпанная цепочка), его `exited` глотается как уборка — иначе после финала хода пришёл бы
запоздалый `result`. Не обрываются: повтор без HTTP-кода (`no_response` — это ветка «лежит
канал»), повтор сабагента и ход локальной модели. Текст ошибки при этом обрыве недоступен, поэтому
квота Kimi по этому пути идёт как `RateLimit` без кулдауна: каждый новый ход на ней стоит
запуск CLI плюс один отказ.

Итог: 429/529 доходит до классификатора за **секунды, не минуты**, а passport хода
(`TurnRunPassport.CliRetries`/`CliRetryWaitMs`/`CliRetryLastStatus`) фиксирует ФАКТ: сколько раз
CLI сам переждал 429/529 внутри процесса (событие system/api_retry), суммарное ожидание (мс)
и последний HTTP-статус.

## Паспорта ходов (диагностика)

`TurnRunLog` — по образцу `SubagentRunLog`: последние 300 в памяти, дневной
`data/logs/turn-runs-YYYYMMDD.jsonl` на диске, удержание `Logging:File:RetainDays`.
Пишет один источник — `FallbackLlmSessionAdapter` в `finally` цикла (через него идёт каждый
ход, а веток выхода восемь — писать в каждой значило бы забыть одну).

В паспорте: исход — одна из **восьми** строк (`success` | `failed` | `egress_down` |
`local_down` | `window_1m_unavailable` | `interrupted` | `cancelled` | `crashed`; перечень
сверен с присваиваниями `turnOutcome` в `FallbackLlmSessionAdapter` 2026-09-22) — пара
«модель × провайдер» на старте и в конце, число попыток и подмен, повторы
из-за канала, цепочка хода, класс и текст последней ошибки, размер контекста,
и факт внутренних повторов CLI (`CliRetries`/`CliRetryWaitMs`/`CliRetryLastStatus`,
см. § «Кто ждёт 429/529»).
Плюс причина промаха prompt cache первого вызова хода — `CacheMissReason` (`systemChanged`,
`modelChanged`, `previousMessageNotFound`…) и `CacheMissedTokens` (сколько входа ушло мимо
кэша); берутся из `PromptCache` result последней попытки, у сторонних провайдеров пусты.
Метрика `ccs.prompt_cache.turns` считает только ХОДЫ по причинам — токены в OTel не едут (C4),
«во что обошёлся промах» смотрится здесь (правило алерта 09,
[overview.md](../observability/overview.md#сторож-prompt-cache)).

Исходы не `enum`, а строки, и новые появляются вместе с новыми ветками выхода: `local_down` —
локальный движок не ответил на pre-flight пробе, `window_1m_unavailable` — нет живой подписки
с доступом к окну 1M и транскрипт не перенесён (fail-closed, ход не стартует вовсе).
`Passport.Failed` считает провалом три из восьми (`failed`, `egress_down`, `crashed`) — прочие
описывают ход, который не состоялся не по вине пары «модель × провайдер». Перечень исходов
живёт в ДВУХ местах помимо кода — здесь и в [ADR-013](../adr/ADR-013-turn-event-bus.md);
заводя новый, правьте оба, иначе разойдутся (так и случилось с `local_down` и
`window_1m_unavailable`).
Отдаётся `GET /api/turns/runs` (админ) вместе со сводкой по исходам и классам ошибок.

Заводился ради одного вопроса — «что ломалось за сутки»: до него ответ собирался вручную из
серверного лога (коды выхода процессов без причины), лент чатов (тексты без контекста попыток)
и `sessions.json` (итоговый статус); разбор 25.08.2026 занял час.

## Бесплатные модели для фоновых задач (Ollama + OpenRouter)

Фоновые one-shot задачи (классификация, извлечение JSON, теги, суммаризация, память —
НЕ чаты) можно считать бесплатно вместо платного Claude — **тремя** исполнителями по
цепочке деградации: локальная Ollama, бесплатная модель OpenRouter (прямой HTTP-адаптер),
и как последний рубеж — claude CLI. Ollama идёт прямым HTTP (`OllamaClient.GenerateTextAsync`,
`/api/chat`, `think:false`), OpenRouter — прямым HTTP (`CloudCheapClient`, OpenAI-совместимый
`/chat/completions`), оба мимо claude CLI (старт CLI ~15с убил бы смысл «быстро и часто»).
Маршрутизация — per-action, исполнителя выбирает админ:

**`CheapHttpSources` — общий механизм, не только для бесплатных источников.** Помимо
`openrouter`/`freellmapi` тем же адаптером `CloudCheapClient` заведены и уже настроенные
ПЛАТНЫЕ провайдеры чата — `deepseek`, `glm`, `kimi`, `minimax` (секция `Provider` каждого
ключа `CheapHttpSources:{key}` указывает на обычную запись `LlmProviders:{key}`, `ApiKey` —
тот же, что и в чате). Выгода для платных источников — **скорость**, а не деньги: прямой
`/chat/completions` экономит старт CLI-подпроцесса (~15с) на каждый фоновый вызов, стоимость
вызова не меняется и продолжает считаться как обычно (`SpendRecord`, провайдер
`{key}-direct`). Выбор источника для конкретного места (действия) — обычный путь через
`LocalActionRouter`/UI «Поставщики моделей», отдельного кода не требуется: `direct:<modelId>`
попадает в маршрут места так же, как id любой другой модели каталога.
**Рассуждающая модель за этим адаптером отдаёт ход мысли ВНУТРИ `content`.** У MiniMax-M3
отдельного поля `reasoning` нет вовсе (в `message` приходят `content`/`role`/`name`/
`audio_content`), а рассуждение обёрнуто тегом `<think>…</think>` и занимает основную часть
`completion_tokens` (в замере 28.08.2026 — 556 из 746, признак есть в
`usage.completion_tokens_details.reasoning_tokens`). Отсюда два следствия, оба наблюдались
на проде на месте `changelog`: бюджет `max_tokens` надо считать с запасом на рассуждение
(8192 уходили в него целиком → `finish_reason: length`), а сам тег обязан сниматься на
границе адаптера (`CloudCheapClient.StripReasoning`) — иначе потребитель разбирает ход мысли
как ответ: `ExtractJsonArray` сводки хватала первую же квадратную скобку внутри рассуждения
и день уходил в fallback с сырыми коммитами. Ответ, состоящий из одного незакрытого
`<think>`, считается ОТСУТСТВУЮЩИМ — шаг цепочки отбрасывается, а расход всё равно пишется:
токены потрачены, и такой вызов не должен пропадать из статистики.

Известное ограничение на 12.08.2026: для `kimi` и `minimax` маршрут `/chat/completions`
подтверждён только структурой ответа 401 (не 404) на живом эндпоинте без ключа — финальная
проверка кодом 200 с реальным ключом не выполнена (детали и источники —
[appsettings.json](../../backend/ClaudeHomeServer/appsettings.json), секция `CheapHttpSources`).
- **Каталог** — [LocalActionCatalog.cs](../../backend/ClaudeHomeServer.Core/Services/Llm/LocalActionCatalog.cs)
  (переехал в сборку `Core` Этапом 3 ради выноса Skills; namespace прежний — `ClaudeHomeServer.Services.Llm`):
  все фоновые действия (ключ, группа, профиль вызова small/text/large, `DefaultLocal` —
  рекомендация). **changelog** («Что нового») входит — идёт через `RunDetailedAsync` (сохраняет
  usage/стоимость на claude-пути; на бесплатной модели usage=null, стоимость 0). НЕ входят:
  задача-исполнитель (агентная сессия, не one-shot), fal.ai (картинки), persona-ask (нужен
  `effort` персоны — всегда claude).
- **Бесплатные модели OpenRouter** — КУРИРУЕМЫЙ короткий список в конфиге (не полный `/models`:
  там 300+ моделей, много мусора и перегруженных upstream-провайдером): **агентские** для чата —
  `LlmProviders:openrouter:Models` (обычный путь провайдера через claude CLI); **для прямого
  адаптера** [CloudCheapClient.cs](../../backend/ClaudeHomeServer/Services/Llm/CloudCheapClient.cs)
  (HTTP, только фоновые) — `OpenRouter:DirectModels`, `ModelCatalogService.AppendOpenRouterDirect`
  добавляет их с префиксом `direct:` и `provider=openrouter-direct`. Два транспорта различаются
  в маршруте префиксом `direct:` (модель без него — через провайдер/CLI, с ним — через адаптер).
  ВАЖНО: у `:free` лимит 20 запросов/мин и 50/сутки на аккаунт (1000/сутки после разовой покупки
  кредитов на $10), плюс **upstream rate-limit провайдера модели** (429 посреди стрима — модель
  показывает thinking, но text не доходит; в чате выглядит как «висит»). Потому в список включены
  только проверенные на стабильный streaming (Nemotron 3 Ultra/Super, Laguna S 2.1, North Mini
  Code; Gemma/Muse Spark исключены как нестабильные). В агентском ModelPicker (чат/сессия/персона)
  `direct:`-модели СКРЫТЫ (проп `includeDirect`) — там нужны агентские вызовы.
- **Роутер** — [LocalActionRouter.cs](../../backend/ClaudeHomeServer/Services/Llm/LocalActionRouter.cs):
  `Resolve(key)` → `ActionRoute(Kind, Model, Source, Tier)`, где `Kind` — исполнитель ПЕРВОГО шага
  (`Local` | `Claude` | `Tier` со слотом | `Model` c id конкретной модели провайдера), а приоритет
  источников — **выбор админа → `Ollama:Actions` конфига → `DefaultLocal` каталога** (политика A —
  при настроенном Ollama рекомендованные действия начинаются с локали).
  **Дефолт для остальных — `Tier` со слотом по профилю сложности** (Small/Text → слабая,
  Large → средняя): слово «по умолчанию» означает одни и те же три модели в чатах и в фоне.
  Зашитая в потребителе модель действия (обычно `"haiku"`) при этом не исчезает — она фолбэк
  на случай пустого слота (`CheapTextRunner.EffectiveFallback`), чтобы ненастроенный инстанс
  не гонял теги и заголовки на дорогой модели.
  `Source` (`default|config|admin`) — по нему UI показывает, что переопределено, и даёт сброс.
  `UsesLocal(key)` = `Ollama.Enabled && Kind == Local` (нужен `RunLocalOnlyAsync` и ранжиру).
  Профиль (`num_ctx`/`num_predict`/таймауты) — из каталога, переопределяется `Ollama:Profiles`.
  `num_ctx` важен: дефолт Ollama (~4k) молча режет большой вход.
  **Таймаутов в профиле два — по маршруту** (`TimeoutMsFor(key)` роутера): `TimeoutMs` — локальный,
  калибровался под Ollama; `CloudTimeoutMs` — для облачных шагов (выбранная модель через CLI,
  `direct:`-адаптер, финальный claude), заметно больше (Small 120 с / Text 180 с / Large 300 с):
  облачная сильная модель на сложной задаче отвечает дольше локали, и локальный потолок её
  обрывал (прод 2026-08-04: планировщик «Командной реализации»).
- **Цепочка исполнения** (одна для всех действий): **выбранное → локальная модель → claude**.
  Выбранная модель с префиксом `direct:` идёт через `CloudCheapClient` (прямой HTTP-адаптер),
  без префикса — через провайдер (claude CLI). Шаг считается неудавшимся при исключении/429/
  пустом ответе (адаптер на 429 бесплатной модели тихо отдаёт null), шаг локали — при недоступности
  Ollama. **Последний шаг без страховки**: отказ claude уходит наверх исключением, и потребитель
  деградирует как раньше. Единственная страховка — **один повтор при таймауте**
  (`LlmTimeoutException` из `OneShotClaudeRunner`): обрыв по времени не приговор, повтор дешевле
  потерянной работы человека сверху; прочие ошибки и внешняя отмена ct повторяются не будут.
  Отмену `CancellationToken` по цепочке НЕ фолбэчим — это не сбой модели.
  При `Kind=Claude` шаг локали пропускается, иначе выбор «Claude» не отличался бы от «локаль».
- **Шаг локали пропускается, пока на локальном движке идёт ход исполнителя.** Признак ставит
  сам ход: `FallbackLlmSessionAdapter` на каждую попытку на провайдере с `IsLocal` держит слот
  [LocalEngineBusyTracker](../../backend/ClaudeHomeServer.Core/Services/Llm/LocalEngineBusyTracker.cs)
  (счётчик, а не флаг — ходов на одном движке бывает несколько; освобождение — на любом
  выходе попытки; см. «Гейт допуска ходов к локальному провайдеру»), решение принимает `LocalActionRouter.LocalBlockedByTurn`,
  исполняет `CheapTextRunner.LocalStepReady`. Действие при этом не теряется — оно идёт
  **дальше по своей цепочке**, к облачному шагу (исключение — режим «без облака» на локальном
  маршруте: там пропуск был бы потерей вызова, см. ниже). `HasFreeRoute` занятость НЕ
  учитывает: это вопрос «настроен ли бесплатный путь вообще», иначе возможность места мигала
  бы в UI у каждого хода.
  **Почему не очередь.** Живой прогон 2026-09-23 (`tools/thinking-strip-proxy/live-run-2026-09-23.md`,
  разбор промахов 9a7aeced): 14 фоновых запросов на 213k токенов за 49 минут ходили в vLLM
  параллельно с ходом исполнителя, по 23–33k каждый; кэшем они не пользуются, а KV-бюджет
  (307 698 токенов) занимают и вытесняют префикс чата — два из шести промахов кэша пришли
  через 100–130 мс после такого запроса. Отложенные в очередь действия к концу такого хода
  превратились бы в залп ровно в тот момент, когда человек начинает следующий ход (и очередь
  пришлось бы держать с промптами в памяти, с потолком и протуханием). Фолбэк по УЖЕ
  существующей цепочке ничего из этого не стоит.
  **Выбор админа** — `LocalLlm:BackgroundWhileTurn`: `fallback` (по умолчанию) — пропустить
  локаль; `local` — прежнее поведение (фон идёт в движок вместе с ходом, для инстансов, где
  важнее не платить). Незнакомое значение = дефолт плюс warning. Владельцев без локали правило
  не касается: шаг локали у них и так отсечён `ollama.Enabled`, а ход на локальном провайдере
  начать некому.
- **Исключение режима «без облака».** `RunLocalOrChosen*` на локальном маршруте
  (`allowCloudFallback=false` и `Kind=Local`, [CheapTextRunner.cs](../../backend/ClaudeHomeServer.Llm/CheapTextRunner.cs):370):
  облачного шага нет, и **пропуск = потеря вызова**, поэтому занятость движка там не спрашивается
  вовсе — запрос идёт в занятый движок (вариант А, 06.11). Отказ принимает не цепочка, а сам
  движок: [TrackedLocalLlmClient.cs](../../backend/ClaudeHomeServer.Llm/TrackedLocalLlmClient.cs)
  берёт слот через `TryEnter` БЕЗ ожидания и при полном счётчике отдаёт `null` — его ловит
  повтор вызывающего, а не фолбэк (для ночи — «повтор в окне», см.
  [llm-wiki-nightly](../features/llm-wiki-nightly.md)). Места этого режима: `wiki-nightly`
  (ночь и «Запустить сейчас»), `wiki-triage` (ступень 2), `chat-subjects` (периодический проход;
  его ручной «Разложить заново» отказывает сам, пока движок занят, — своя проверка до вызова,
  [ChatSubjectSweeper.cs](../../backend/ClaudeHomeServer/Services/ChatSubjectSweeper.cs):156),
  `action-rank`, `team-memory-compress`, `character-scene-parse`. Явный выбор облака, слота или
  модели для такого места возвращает полную цепочку: исключение касается только `Kind=Local`;
  к именованным движкам занятость основного и так не относится (см. ниже).
- **Именованные локальные движки** — [NamedLocalEngines.cs](../../backend/ClaudeHomeServer.Llm/NamedLocalEngines.cs):
  второй и далее llama-server рядом с основным `LocalLlm` (тот один на инстанс и делит GPU с
  ходами). Зачем: дежурная модель на другой машине (Qwen 27B на vLLM на «Video»,
  [deploy/video/local-llm](../../deploy/video/local-llm/README.md)) живёт под арбитром GPU и в любой
  момент бывает выгружена ради медиазадачи. Конфиг — `LocalEngines:{name}`: транспорт как у
  `LocalLlm` (`BaseUrl`, `Model`, `TextModel`, `TimeoutMs`, `DisableThinking`), `ReadyUrl` (GET,
  200 = готов; проба кэшируется 1 с — отказ мгновенный, а не таймаутом), `FallbackRoute`
  (только `direct:<model>` — страховка движка перед claude), `MetricsEngine` (формат `/metrics`: `vllm` | `llama-server`, по умолчанию `llama-server`; не путать со `Stats:Engine` основного провайдера), `EngineLabel`/`ModelLabel` (подписи движка и модели в панели), `Title` (короткое название модели на вкладке панели «Локальные модели»), `NumCtx` (окно слота движка —
  потолок обрезки промпта поверх профиля места), `Actions` (ключи мест каталога). Маршрут:
  `ActionRoute.Engine` при `Kind=Local`, источник `Config`, приоритет ниже выбора админа и
  `Ollama:Actions`, выше дефолта каталога. Чаты движка: `LlmProviders:{key}:StatsEngine` = имя движка привязывает ходы провайдера к его дорожке в статистике (без него не основной провайдер не виден ни в одной вкладке). Цепочка места с движком: **движок (если готов) →
  его `direct:`-страховка → claude**; в `RunLocalOrChosenAsync` страховки нет (она облачная).
  Занятость основного движка ходом (`LocalBlockedByTurn`) к именованным не относится.
  `DescribeRoute` показывает `local:{name}`; в UI такое место выглядит как «Локальная» из конфига.
- **Выбор админа** — [LocalActionOverridesStore.cs](../../backend/ClaudeHomeServer/Services/Llm/LocalActionOverridesStore.cs):
  `data/local-actions.json` (путь от `DataPath`), значение — `"local"` | `"claude"` | id модели;
  снимок в неизменяемом словаре заменяется целиком при записи. Старый формат (`bool`: true=локаль,
  false=claude) мигрируется при чтении. Роутер — singleton, но читает стор на каждом вызове,
  поэтому выбор действует **сразу, без рестарта**. API — `PUT|DELETE /api/admin/local-actions/{key}`
  (`[Authorize(Roles = "admin")]`); таблица назначений глобальная (не per-user) — но слот в
  ней разрешается в модель по владельцу действия (см. выше). PUT валидирует
  модель по `ModelCatalogService` и настроенности провайдера — опечатка в id иначе всплыла бы
  только при первом фоновом вызове.
- **Раннер** — [CheapTextRunner.cs](../../backend/ClaudeHomeServer/Services/Llm/CheapTextRunner.cs)
  (`ICheapTextRunner.RunAsync(actionKey, prompt, fallbackModel?, ownerId?, jsonFormat?)` +
  `RunDetailedAsync(...)` для changelog — тот же маршрут, но с usage и override таймаута/лимита):
  локаль по профилю; `jsonFormat` (обычно строка `"json"`) уводит локальный путь в
  `OllamaClient.ChatJsonAsync` — без него мелкая модель оборачивает JSON прозой, парсер падает
  и действие всё равно уходит в фолбэк; `direct:`-маршрут → `CloudCheapClient.GenerateTextAsync`
  (прямой HTTP); при недоступности/ошибке/429/пустом ответе — **фолбэк дальше по цепочке до
  `OneShotClaudeRunner`**. Ollama и OpenRouter выключены → сразу claude (нулевая регрессия).
  Потребители (NotesAiService, ChatTaskExtractionService, MemoryWriteResolver, TaskAiService,
  SessionSummaryService, GitAiService, Skill*Service, Persona/TeamMemory autolearn+consolidate,
  DailyBriefingService, OllamaActionRankService, ChangelogService) передают свой `actionKey` —
  разбирают ответ теми же парсерами, что и раньше ответ claude.
- **Конфиг** — секция `Ollama` (`Model`, опц. `TextModel`, `BaseUrl`, `KeepAlive`,
  `Actions` — словарь ключ→bool, `Profiles`), плюс `LocalLlm:BackgroundWhileTurn`
  (`fallback` | `local` — см. выше); секция `OpenRouter` (`Provider`, `AgenticMinContext`,
  `DirectMinContext`) + провайдер `LlmProviders:openrouter` (ключ/эндпоинт). Пустой `Ollama:Model`
  = локаль выключена; ненастроенный провайдер openrouter = облачный адаптер выключен.
- **UI** — вкладка «Локально» на экране «Использование» показывает ТОЛЬКО локальную модель Ollama
  (какая, адрес, сколько действий на ней). Слоты и назначения — в админском диалоге
  [ModelProvidersModal.tsx](../../frontend/src/components/ModelProvidersModal.tsx) («Поставщики
  моделей», пункт меню профиля, только `cc_role=admin`): уровень 2 «Три модели» (слоты
  сильная/средняя/слабая), уровень 3 «Кто что выполняет» — строки мест по разделам, в дропдауне
  сверху три слота, затем «Локальная» (скрыта у агентных мест), затем полный `ModelPicker`
  (у агентных — без `direct:`-моделей); у переопределённых — кнопка сброса к конфигу.
  Применяется на лету (оптимистично, с откатом). Пункт «По умолчанию» в пикерах чата/персон
  подписывается моделью СВОЕГО места — фронт берёт резолвнутые назначения из `GET /api/models`
  (поле `assignments`), слоты и оверрайды он не знает.
