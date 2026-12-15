namespace ClaudeHomeServer.Models;

// Сторонний LLM-провайдер с Anthropic-совместимым эндпоинтом (секция "LlmProviders":
// словарь key → конфиг). Чат работает через тот же claude CLI: на процесс хода
// выставляются env ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN и маппинг моделей.
// API-ключ — в appsettings.Local.json; пустой ключ = провайдер выключен
// (модели не попадают в каталог, создание сессии недоступно).
public class LlmProviderConfig
{
    // Ключ провайдера из словаря конфига — wire-токен для фронта ("deepseek", "glm").
    // Заполняется реестром при загрузке.
    public string Key { get; set; } = "";

    public string DisplayName { get; set; } = "";
    // Anthropic-совместимый эндпоинт для claude CLI (ANTHROPIC_BASE_URL)
    public string AnthropicBaseUrl { get; set; } = "";
    // Нативный API провайдера (баланс, GET /models); пусто — эти возможности недоступны
    public string ApiBaseUrl { get; set; } = "";
    public string ApiKey { get; set; } = "";
    // Модель для sonnet-слота (ANTHROPIC_DEFAULT_SONNET_MODEL); пусто — берётся
    // модель сессии. Без среднего слота алиас sonnet схлопывался в модель сессии,
    // и сильная/средняя персон у стороннего провайдера не различались
    public string MediumModel { get; set; } = "";
    // Модель для haiku-слота и субагентов (ANTHROPIC_DEFAULT_HAIKU_MODEL,
    // CLAUDE_CODE_SUBAGENT_MODEL); пусто — берётся модель сессии
    public string SmallModel { get; set; } = "";
    // Источник состояния аккаунта: "deepseek" (GET /user/balance), "moonshot"
    // (GET /users/me/balance) или "openrouter" (GET /credits) — деньги; "glm"
    // (GET BalanceUrl) — квота подписки Coding Plan в процентах; пусто — нет
    public string Balance { get; set; } = "";
    // Явный URL эндпоинта баланса/квоты — когда он не выводится из ApiBaseUrl
    // (у GLM монитор живёт вне /paas/v4). Пусто — URL строит сам обработчик источника
    public string BalanceUrl { get; set; } = "";
    // Cookie сессии консоли Alibaba Model Studio — для чтения квоты Coding Plan (Token Plan)
    // по шлюзу bailian: публичного API у Token Plan нет, квота отдаётся только web-сессии
    // консоли и авторизуется ЭТИМ cookie, а НЕ ApiKey. Секрет — только в appsettings.Local.json;
    // в отслеживаемом appsettings.json пусто. Источник Balance="alibaba".
    public string ConsoleCookie { get; set; } = "";
    // Полномочие чтения квоты у ЛОКАЛЬНОГО прокси (gpt-proxy): отдельный секрет, который
    // бэкенд несёт заголовком X-Quota-Token. Им НЕ является ApiKey: «dummy»-ключ gpt известен
    // песочнице и чатам — он уходит в env процесса CLI (LlmProviderRegistry.BuildCliEnv),
    // и квоту не защищает. Секрет — только в appsettings.Local.json (0600) и в конфиге
    // прокси; в env хода, в песочницу и браузер не отдаётся. Пустой — запроса квоты нет вовсе
    // (fail closed). Источник Balance="chatgpt".
    public string BalanceSecret { get; set; } = "";
    // Префикс id моделей провайдера — по нему резолвится провайдер для моделей
    // не из конфига (напр. пришедших из GET /models); пусто — используется Key
    public string ModelPrefix { get; set; } = "";
    // Несколько префиксов — для агрегаторов, где id несут имя первоисточника
    // ("anthropic/…", "openai/…", "z-ai/…" у OpenRouter) и общего префикса нет.
    // Задан — полностью заменяет ModelPrefix/Key при резолве по префиксу
    public List<string> ModelPrefixes { get; set; } = [];
    // Опрашивать ли GET {ApiBaseUrl}/models для пополнения каталога
    public bool QueryModelsApi { get; set; }
    public bool SupportsImages { get; set; } = true;
    // Дополнительные env процесса CLI (напр. API_TIMEOUT_MS у Z.ai)
    public Dictionary<string, string> ExtraEnv { get; set; } = [];
    public List<LlmModelConfig> Models { get; set; } = [];

    // Тройки моделей провайдера для слотов сильная/средняя/слабая ("Поставщики моделей v2").
    // Заполняются из конфига; null — слот не назначен, UI прячет чипсу.
    public string? TierStrong { get; set; }
    public string? TierMedium { get; set; }
    public string? TierWeak { get; set; }

    // Локальный провайдер (vLLM/llama.cpp на своей машине) — без API-ключа.
    // Признак используется не только для Enabled: этап 2 (проба живости эндпоинта,
    // скрытие блока баланса, исключение из егресс-логики) повесит на него ещё три места.
    public bool IsLocal { get; set; }

    // Скрывать провайдера в локальных проектах (фича «Запрещённые провайдеры в локальных
    // проектах», фича-флаг 12.12.2026): true — провайдер не допускается ТОЛЬКО в проектах,
    // привязанных к устройству (Project.DeviceId != null, ADR-016); в серверных проектах
    // флаг не действует. Дефолт false — облачные провайдеры не задеты. Единая точка
    // проверки — LlmProviderAvailability.IsAllowedInProject, дублировать правило
    // в потребителях нельзя. НЕ смешивать с IsLocal: там — где жив движок провайдера
    // (своя машина vs облако), здесь — в каких проектах он запрещён. Два независимых признака.
    public bool HiddenInLocalProjects { get; set; }

    // Локальный движок делит видеокарту с медиа-заданиями (ComfyUI на той же GPU под арбитром,
    // например Gemma на Video): задание картинки, отданное посреди хода такого провайдера, выгрузило
    // бы модель и оборвало ход. Локальный драйвер картинок ждёт конца таких ходов (IMediaGpuYieldGate).
    public bool YieldsGpuToMedia { get; set; }

    // Гейт допуска ходов к локальному движку (LocalEngineBusyTracker.AcquireAsync), только для
    // IsLocal. Потолок строго меньше max_num_seqs движка: один ход шлёт параллельные запросы
    // субагентами. Сверх потолка ход ждёт в очереди не дольше TurnQueueTimeout; очередь полна
    // или время вышло — ход завершается ошибкой «движок занят». Значения машинно-специфичны —
    // правятся в appsettings.Local.json.
    public int MaxConcurrentTurns { get; set; } = 3;
    public int MaxQueuedTurns { get; set; } = 8;
    public TimeSpan TurnQueueTimeout { get; set; } = TimeSpan.FromMinutes(15);

    // Секция статистики локального движка (фича «Статистика локальных моделей»):
    // тип движка (vllm|llama-server|ollama) и URL /metrics. Пусто (null) — движок
    // не задаётся, источник метрик = заглушка (NullEngineMetricsSource), автоугадывания нет.
    public LlmProviderStatsConfig? Stats { get; set; }

    // Статистическая дорожка ходов этого провайдера (фича «Локальные модели: Qwen 27B на Video, vLLM», B1):
    // значение — имя дорожки без префикса `LocalEngines:` (например, `gemma` для секции
    // `LocalEngines:gemma`); ходы провайдера пишутся в статистику этого
    // именованного движка (потребители значения — B5 счётчик хода и B7 контроллер).
    // Пусто — не явная: «main», если провайдер — основной локальный (первый IsLocal с
    // Stats, то же правило, что MainLocalProvider в LocalModelStatsController), иначе
    // статистики нет. Решает LlmProviderRegistry.StatsTrackOf.
    public string? StatsEngine { get; set; }

    public bool Enabled =>
        (IsLocal || !string.IsNullOrWhiteSpace(ApiKey) || Accounts.Any(a => a.Enabled))
        && !string.IsNullOrWhiteSpace(AnthropicBaseUrl);

    // Дополнительные аккаунты (подписки/ключи) того же провайдера — резерв основного ApiKey.
    // Порядок — приоритет: ход идёт на первый аккаунт не на паузе (основной, затем Accounts по
    // порядку), исчерпанный/негодный аккаунт уходит на паузу один, а не весь провайдер.
    // Каталог моделей, эндпоинт и профиль CLI общие: транскрипт при смене аккаунта не переносится.
    public List<LlmProviderAccount> Accounts { get; set; } = [];

    // Разделитель ключа аккаунта: «opencode-go#2». Основной аккаунт — ключ самого провайдера,
    // поэтому у провайдера с одним ключом пауза ключуется ровно как раньше.
    public const char AccountSeparator = '#';

    // Аккаунты с ключом в порядке приоритета. Основной — первым, если у него есть ключ
    // (или провайдер локальный: ключ ему не нужен).
    public IReadOnlyList<LlmProviderAccountRef> EffectiveAccounts()
    {
        var list = new List<LlmProviderAccountRef>();
        if (IsLocal || !string.IsNullOrWhiteSpace(ApiKey))
            list.Add(new LlmProviderAccountRef(Key, ApiKey, DisplayName));
        foreach (var a in Accounts)
            if (a.Enabled && !string.IsNullOrWhiteSpace(a.Id))
                list.Add(new LlmProviderAccountRef(
                    $"{Key}{AccountSeparator}{a.Id.Trim()}", a.ApiKey,
                    string.IsNullOrWhiteSpace(a.DisplayName) ? $"{DisplayName} · {a.Id.Trim()}" : a.DisplayName));
        return list;
    }

    // Копия конфига под один аккаунт: свой ключ доступа, ключ «opencode-go#2» и подпись аккаунта.
    // Нужна потребителям, которые ходят к провайдеру ОТ ИМЕНИ аккаунта (опрос лимитов в «Расходе»);
    // остальное (эндпоинты, каталог моделей) у аккаунтов общее.
    public LlmProviderConfig ForAccount(LlmProviderAccountRef account)
    {
        var copy = (LlmProviderConfig)MemberwiseClone();
        copy.Key = account.Key;
        copy.ApiKey = account.ApiKey;
        copy.DisplayName = account.Label;
        return copy;
    }

    // Ключ провайдера из ключа аккаунта («opencode-go#2» → «opencode-go»); прочее — как есть.
    public static string ProviderKeyOf(string accountKey)
    {
        var i = accountKey.IndexOf(AccountSeparator);
        return i < 0 ? accountKey : accountKey[..i];
    }

    // Список усилий рассуждений, которые Anthropic-совместимый эндпойнт провайдера реально
    // принимает в поле effort. Пустой — реестр не трогает значение (fail-open для glm/kimi/
    // minimax, у которых effort не валидируется). Заданный список срабатывает по правилу
    // «ближайший поддерживаемый СНИЗУ» по шкале low < medium < high < xhigh < max: незнакомый
    // провайдеру уровень (CLI заведёт новый) уедет как есть и вернёт 400, поэтому при
    // отсутствии в списке подменяем ближайшим, который провайдер точно примет.
    public List<string> SupportedEfforts { get; set; } = [];

    // Явная карта подмены reasoning effort: EffortMap[запрошенный] → подменённое. Приоритет
    // ВЫШЕ SupportedEfforts — конфигурация доверенная, и «high → medium» декларативнее правила
    // «ближайший снизу» (тот же результат в большинстве случаев, но карта прозрачна при разборе
    // инцидентов). Пустая — работает только SupportedEfforts. vLLM/llama.cpp принимают только
    // low/medium/xhigh (high→400); у local-qwen карта сознательно жмёт high/medium → low:
    // effort у Qwen3.8 управляет длиной размышлений, и на low ход отвечает за секунды.
    public Dictionary<string, string> EffortMap { get; set; } = [];

    // Лимит токенов на блок thinking (env MAX_THINKING_TOKENS — имя по документации CLI;
    // CLAUDE_CODE_MAX_THINKING_TOKENS в бинарнике 2.1.241 отсутствует). null/0 — CLI решает
    // сам. Оговорка: на стороннем провайдере CLI по этой переменной лишь убирает параметр
    // thinking из запроса, бюджет сервером не режется — длиной размышлений у Qwen3.8 на деле
    // управляет effort (см. EffortMap), а эта переменная только страхует от лишнего параметра.
    public int? MaxThinkingTokens { get; set; }

    // Потолок параллельных агентов Workflow (env CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS,
    // 1–256). null/0 — CLI решает сам (облачные провайдеры не трогаем). Для локального vLLM
    // ставим 3: три потока prefill по 63k душат decode соседей до 12 ток/с (замер 23.09),
    // выше трёх отдача почти не растёт (max_num_seqs=4, пятый запрос в очередь).
    public int? WorkflowMaxConcurrentAgents { get; set; }

    // Модель для субагентов Workflow (env CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL). Пусто —
    // CLI применяет CLAUDE_CODE_SUBAGENT_MODEL (см. BuildCliEnv). Задан — явная модель,
    // которой Workflow ведёт всех своих агентов.
    public string WorkflowSubagentModel { get; set; } = "";

    // Урезать состав MCP-серверов до минимума (false — обычный состав). Для провайдеров с
    // маленькимом окном (vLLM/llama.cpp, qwen3.8-27b на 65k) описания MCP-инструментов
    // едят десятки тысяч токенов служебного контекста — на local-qwen замерено 46 480
    // токенов только на MCP при общем 245 760 окне (замер 2026-09-05, окно CTX=huge; прежний
    // замер 26 557 устарел после добавления watch и личного реестра серверов). false по
    // умолчанию — родной Claude и облачные провайдеры работают как раньше. Состав зависит
    // только от свойства сессии (EffectiveModel → провайдер), не от хода:
    // McpToolsetStabilityTests остаётся зелёным, сигнатура запуска стабильна в пределах одной
    // сессии. Точечное исключение описывается полем KeepMcpServers ниже.
    public bool TrimMcpServers { get; set; }

    // Белый список ключей MCP-серверов, которые ОСТАЮТСЯ при TrimMcpServers=true. Пусто —
    // прежнее поведение «всё или ничего» (гасится всё, кроме desktop). Решает
    // «выключить почти всё, оставить только нужное локальному исполнителю»: на local-qwen
    // оставляем только tasks, без него исполнитель не закрывает задачу через tasks_complete.
    // Ключи — те же, что в сборке `servers` BuildTurnMcpConfig: задаются с тем же регистром,
    // сравнение по OrdinalIgnoreCase (см. ClaudeSession.BuildTurnMcpConfig, блок if (trimMcp)).
    // Категории user/external сбрасываются скопом (это многосерверные группы, ключи внутри
    // произвольные), consultants/modules — единые флаги из той же логики. desktop всегда
    // остаётся: десктопные чаты работают через эту грань, и стоит он дёшево.
    public string[] KeepMcpServers { get; set; } = [];

    // Белый список ИМЁН ИНСТРУМЕНТОВ внутри оставленного сервера: ключ — имя сервера (тот же,
    // что в KeepMcpServers и в сегменте маршрута /mcp/{name}), значение — инструменты, которые
    // сервер отдаёт этому провайдеру. Гранулярность нужна там, где сервер нужен целиком, а
    // отдельные его инструменты — нет: у tasks это tasks_delete (необратимое удаление) и
    // tasks_run_executor (порождение исполнителя), у memory — team_memory_* (запись в общее
    // знание команды, которое читают ВСЕ персоны). Плюс цена: замер 2026-09-06 показал, что
    // memory целиком стоит +2 984 токена промпта (+19.9%), а по делу из его 17 инструментов
    // нужны 8.
    //
    // Семантика: список для сервера задан → остаётся ТОЛЬКО перечисленное; не задан (или
    // пуст — пустой массив в конфиге неотличим от отсутствующего ключа) → сервер целиком,
    // как раньше. Сравнение имён — OrdinalIgnoreCase, как у KeepMcpServers. Неизвестное имя
    // в списке просто ничего не добавляет: состав — пересечение, а не объединение.
    //
    // Ключ — имя ТУЛСЕТА (сегмент /mcp/{name}), а не ключ сервера в конфиге хода: у памяти
    // это значит, что «memory» режет заодно все pmem_<handle> консультантов — они ходят тем
    // же маршрутом /mcp/memory/{personaId}/{projectId}. Ограничение: список работает только
    // на MCP-over-HTTP (продуктовые серверы); ветка отката на stdio (Mcp:HttpTransport=false)
    // и серверы личного реестра идут мимо контроллера и не фильтруются.
    //
    // Применяется В ОДНОЙ точке — McpTransportController (tools/list фильтрует состав,
    // tools/call отбивает отфильтрованный инструмент fail-closed); сами тулсеты о нём не знают.
    // Работает независимо от TrimMcpServers: это разные оси (какие серверы поднимать и что
    // отдаёт поднятый). Инвариант стабильности состава не нарушен — провайдер выводится из
    // EffectiveModel, свойства СЕССИИ, а не хода.
    public Dictionary<string, string[]> KeepMcpTools { get; set; } = [];

    // Запускать CLI в режиме --bare: без автозагрузки CLAUDE.md, хуков, LSP,
    // плагинов и авто-памяти. Контекст подаётся явно через SystemPromptFile.
    // Дефолт false — родной Claude и облачные провайдеры не задеты.
    public bool BareMode { get; set; }

    // Путь к краткой карте проекта для --system-prompt-file (при BareMode).
    // Пусто — флаг не ставится.
    public string? SystemPromptFile { get; set; }

    // Встроенные инструменты CLI, возвращаемые при BareMode (флаг --tools).
    // Важно: --tools только СУЖАЕТ встроенный набор — расширить его сверх того, что
    // CLI отдаёт под --bare, нельзя. Замерено 2026-09-05 на qwen3.8-27b локально:
    //   --bare без --tools    → Bash, Edit, PowerShell, Read
    //   --bare --tools default → Bash, Edit, PowerShell, Read
    //   --bare --tools "Bash Edit Read Write Glob Grep" → Bash, Edit, Read
    //   без --bare, тот же список → Bash, Edit, Glob, Grep, Read, Write
    // Т.е. Write/Glob/Grep под --bare НЕДОСТУПНЫ, их роль исполняет Bash
    // (printf > file, find, grep). Это совпадает с курсом CLI 2.1.116: Glob/Grep
    // удалены в пользу bfs/ugrep через Bash на macOS/Linux. Под --bare физический
    // потолок — Bash/Edit/Read/PowerShell. Задание BareTools=["Bash","Edit","Read"]
    // регрессирует против дефолта (отнимает PowerShell) — НЕ делать так.
    // Пусто — флаг --tools не ставится (CLI оставляет дефолтный набор --bare).
    public string[] BareTools { get; set; } = [];

    // Нестабильные секции промпта (recall заметок и памяти, досье, привязки персоны,
    // граф кода) доставлять не системным блоком, а хвостом — вклейкой в текст хода.
    //
    // Зачем: у vLLM prefix cache совпадение ищется от начала контекста и обрывается на
    // первом изменившемся байте. Эти секции пересчитываются под текст каждого хода и
    // стоят в СЕРЕДИНЕ системного блока, поэтому обнуляют кэш всей истории следом за
    // собой. Замер по снимкам промптов прода 2026-09-16: у чатов локальной модели
    // совпадало 8 356 символов из 17 274 (медиана), обрыв на recall-notes в 22 случаях
    // из 38. Хвост контекста кэш не рвёт: текст хода и так новый каждый ход.
    //
    // Повтор не шлём: если склейка не изменилась против прошлого хода, она уже лежит в
    // транскрипте и доедет по --resume (см. ClaudeSession._lastTurnRecallHash).
    //
    // Дефолт false — облачные провайдеры не задеты: у них своя механика кэша
    // (cache_control), и менять ей порядок секций ради чужого выигрыша незачем.
    //
    // Действует на любом ходе провайдера, в том числе у персоны с выключенным облегчённым
    // контекстом (Persona.LightContext = false): ручка — про кэш движка, а не про объём
    // контекста (LlmProviderRegistry.RecallInTurnTextFor).
    public bool RecallInTurnText { get; set; }

    // Провайдер отдаёт массивы аргументов инструментов обёрткой {"item": [...]} (дефект
    // MiniMax-M3, 29.09.2026) — ответ модели чинит шлюз LLM (ToolInputNormalizer). Ответ
    // CCS видит только на пути через шлюз, поэтому серверные ходы такого провайдера идут
    // через него же (ADR-016 §2, серверный ход провайдера). false — байты ответа как есть,
    // ход напрямую на AnthropicBaseUrl, как раньше.
    public bool NormalizeToolInputArrays { get; set; }

    // Upstream не понимает block-типы фичи CLI «late tool additions» (beta
    // mid-conversation-tool-changes): CLI при resume-сессии, чей toolset отстал от текущего
    // (после выкатки новых MCP-инструментов), инжектит в messages role:system-сообщение с
    // блоками tool_addition/tool_removal, и провайдер отвечает generic 400 «Invalid request»
    // без маркеров, по которым встроенный фолбэк CLI (объявление через ToolSearch или inline
    // tools) смог бы откатиться (дефект Kimi K3.1, 21.11.2026). Шлюз LLM вычищает такие блоки
    // из тела запроса. Ответ CCS видит только на пути через шлюз, поэтому серверные ходы
    // такого провайдера идут через него же, как и NormalizeToolInputArrays. false — байты
    // тела как есть.
    public bool ScrubLateToolBlocks { get; set; }

    // Локальная thinking-модель на движке с байтовым префиксным кэшем (vLLM): CLI 2.1.337
    // шлёт первый запрос нового процесса (--resume после выгрузки/рестарта CCS) без
    // thinking-блоков истории, а после первого ответа возвращает их в последующие запросы —
    // рестарт процесса рвал префиксный кэш на первом assistant-сообщении с thinking
    // (дефект c5266392, замер на копии сессии: 0 → 197 блоков, расхождение на блоке 16 из 640).
    // Шлюз LLM вычищает thinking-блоки из messages, делая все запросы беседы префиксными
    // друг другу. Ответ CCS видит только на пути через шлюз, поэтому серверные ходы такого
    // провайдера идут через него же, как и ScrubLateToolBlocks. false — байты тела как есть.
    public bool ScrubHistoryThinking { get; set; }

    // Upstream не понимает block-тип tool_reference (beta tool-search Claude Code: CLI
    // оставляет ссылки на подгруженные инструменты в content истории). llama.cpp/Qwen3.8
    // отвечает 500 «Unexpected content part type tool_reference», из-за чего сценарии с MCP
    // не доходили до инструмента (H6P, стенд 15.12.2026). Шлюз заменяет такой блок текстом
    // «[tool_reference: имя]» — история хода сохраняется, шаблон доволен. Ответ CCS видит
    // только через шлюз, поэтому серверные ходы провайдера идут через него, как при
    // ScrubLateToolBlocks. false — байты тела как есть.
    public bool ScrubToolReferenceBlocks { get; set; }

    // Та же причина (дефект c5266392), обратное лечение: шлюз ВОССТАНАВЛИВАЕТ thinking-блоки
    // в первом запросе нового процесса CLI из транскрипта сессии (профиль провайдера,
    // projects/*/<session_id>.jsonl) — запрос совпадает с тем, что шлёт живой процесс, кэш
    // берёт историю целиком, а модель видит все свои рассуждения. Вместе со
    // ScrubHistoryThinking не включать: вычистка побеждает, восстановление не делается.
    public bool RestoreHistoryThinking { get; set; }

    public string EffectiveModelPrefix => string.IsNullOrWhiteSpace(ModelPrefix) ? Key : ModelPrefix;

    // Все префиксы для резолва по id модели (см. ModelPrefixes). Пустые строки
    // отбрасываем: такой «префикс» подошёл бы любой модели и увёл бы чужие ходы сюда
    public IReadOnlyList<string> EffectiveModelPrefixes =>
        ModelPrefixes.Where(p => !string.IsNullOrWhiteSpace(p)).ToList() is { Count: > 0 } list
            ? list : [EffectiveModelPrefix];

    public LlmModelConfig? FindModel(string? id) =>
        id is null ? null : Models.FirstOrDefault(m => string.Equals(m.Id, id, StringComparison.OrdinalIgnoreCase));

    // Запись каталога для флагов модели: точный id, иначе тот же id без суффикса окна «[1m]»
    // (glm-5.3-flash[1m] — то же GLM Flash с окном 1M, отдельной записи у него нет)
    public LlmModelConfig? FindModelIgnoringWindow(string? id)
    {
        if (FindModel(id) is { } exact) return exact;
        const string window = "[1m]";
        return id is not null && id.EndsWith(window, StringComparison.OrdinalIgnoreCase)
            ? FindModel(id[..^window.Length])
            : null;
    }

    // Зрение конкретной модели: своё значение записи каталога, иначе флаг провайдера
    public bool SupportsImagesFor(string? model) =>
        FindModelIgnoringWindow(model)?.SupportsImages ?? SupportsImages;
}

// Дополнительный аккаунт провайдера (LlmProviders:{key}:Accounts[]). Id — короткий суффикс
// ключа аккаунта («2» → «opencode-go#2»): по нему пауза, логи и паспорт хода.
public class LlmProviderAccount
{
    public string Id { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string ApiKey { get; set; } = "";
    public bool Enabled => !string.IsNullOrWhiteSpace(ApiKey);
}

// Развёрнутый аккаунт: ключ паузы (основной = ключ провайдера), ключ API, подпись.
public sealed record LlmProviderAccountRef(string Key, string ApiKey, string Label);

// Запись каталога моделей провайдера. Модели меняются (алиасы deepseek-chat/reasoner
// выведены 24.07.2026) — список строго из конфига, без хардкода в коде.
public class LlmModelConfig
{
    // Значение в каталоге моделей (хранится в Session.Model)
    public string Id { get; set; } = "";
    public string DisplayName { get; set; } = "";
    // Короткое собственное имя модели для строки пикера (Андрей, 08.12.2026): «Opus»,
    // «MiniMax M4», «GLM 5.3» — без роли и имени провайдера. DisplayName остаётся
    // «Роль (Провайдер)» — из него класс/тип серым; пусто — фронт берёт прежнюю
    // эвристику (имя из подписи либо описание).
    public string? Name { get; set; }
    // Короткое задаче-ориентированное описание для UI (для каких задач модель).
    // У Claude приходит из CLI; у сторонних API его нет — задаём здесь.
    public string? Description { get; set; }
    public int ContextWindow { get; set; } = 1_000_000;
    // Цены $/1M токенов — для расчёта стоимости из usage; 0 → стоимость не считаем
    public double PriceInMissPer1M { get; set; }
    public double PriceInHitPer1M { get; set; }
    public double PriceOutPer1M { get; set; }
    // Effort модели, когда человек уровень не выбрал (low…max). Без него CLI шлёт свой
    // дефолт high, а MiniMax-M3.1-Flash на high уходит в многоминутные рассуждения
    // (A/B 19.10.2026). Явный выбор человека не перебивает — поэтому поле каталога,
    // а не env CLAUDE_CODE_EFFORT_LEVEL: тот перекрывает и --effort. Читает EffortFor.
    public string? DefaultEffort { get; set; }

    // Зрение модели поверх флага провайдера: true/false — свой ответ, null — как у провайдера.
    // Нужно, когда в одном провайдере модели с разным зрением (проверено 22.11.2026: glm-5.3-flash
    // и deepseek-flash видят, glm-5.3 и deepseek-v4-pro — нет, причём glm-5.3 выдумывает ответ)
    public bool? SupportsImages { get; set; }

    // Свой состав MCP у записи модели поверх провайдера (семантика — KeepMcpServers /
    // KeepMcpTools провайдера). Нужен, когда один стенд обслуживает две записи с разным
    // окном и разной ролью (22.10.2026: qwen3.8-27b на 256K — исполнителям, узкий состав;
    // qwen3.8-flash-500k на 512K — ведущему фич, ему нужны tasks_run_executor и chats_send).
    // Второй провайдер под это не годится: группа в списке моделей — провайдер, а модель
    // одна. null/пусто — состав провайдера.
    public string[]? KeepMcpServers { get; set; }
    public Dictionary<string, string[]>? KeepMcpTools { get; set; }
}

// Секция статистики локального движка (фича «Статистика локальных моделей»).
// Движок задаётся ЯВНО: пусто = заглушка (NullEngineMetricsSource), автоугадывания нет.
// MetricsUrl задаётся явно (на деве/бое это http://127.0.0.1:18020/metrics: перед vLLM
// стоит прокси, поэтому корень ApiBaseUrl для метрик не используется).
public class LlmProviderStatsConfig
{
    // Тип движка: "vllm" | "llama-server" | "ollama". Пусто — заглушка.
    public string Engine { get; set; } = "";
    // URL Prometheus-метрик движка; пусто — источник не ходит в сеть.
    public string MetricsUrl { get; set; } = "";
    // Число карт тензор-параллелизма (vLLM --tensor-parallel-size). null — не задано:
    // панель «Текст» покажет число карт хоста (gpus.length), а не это значение.
    public int? TensorParallel { get; set; }

    // Подписи основного стенда на панели — только показ, на выбор парсера не влияют. Нужны,
    // когда Engine — формат метрик, а не сам движок: Strata за адаптером :18025 отдаёт метрики
    // с именами vLLM, поэтому Engine = "vllm", а настоящие движок и раскладку пишут сюда.
    // Model — название модели (иначе Id первой модели провайдера, а он бывает псевдонимом);
    // EngineLabel — движок в подстроке статуса (иначе Engine); Topology — раскладка по картам
    // вместо «TP=N» (например «разрез слоёв 26/22»).
    public string? Model { get; set; }
    public string? EngineLabel { get; set; }
    public string? Topology { get; set; }
    // Title — короткое название модели на вкладке панели «Локальные модели» (например «Flash-Next»);
    // пусто — «Основная».
    public string? Title { get; set; }
}
