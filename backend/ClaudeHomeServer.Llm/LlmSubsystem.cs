using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services.Llm;

// Подсистема Llm — модельный слой продукта: вся работа с LLM-провайдерами
// (Claude через cli, GLM/OpenRouter напрямую, локальные Ollama/llama-server),
// one-shot раннеры и дешёвые текстовые операции, реестры провайдеров/балансов/
// контекстных ёмкостей, файлы наблюдаемости (логи ходов и сабагентов, egress-probe),
// а также «не-LLM» карточка `PlanMapService` (визуальная развертка плана — место
// `plan-map`), живущая в `Services.Llm`. `ChatDigestService` уехал в спину
// (`Services/ChatDigestService.cs`) — см. шапку того файла.
//
// Зарегистрировано здесь (ранее жило блоком в Program.cs:~156-355, 454, 457):
// 1) `UserModelTierResolver` — слоты моделей (strong/medium/weak) per-user,
//    глобальная таблица назначений LocalActionCatalog. Шов к слою персон.
// 2) (свободно) — `GlmModelAliasMigration` уехала в спину (`Services/GlmModelAliasMigration.cs`,
//    регистрация в Program.cs рядом с PersonaProjectBindingsMigration): разовая уборка
//    данных в сторах, а не модельный слой, и единственная в вертикали мутация ядра.
// 3) `OneShotClaudeRunner` + `IOneShotRunner` (форвард) — основной раннер
//    дешёвых ходов через claude CLI. Опора на `ClaudeSubscriptionPool` и
//    `SubscriptionActivityTracker` (ротация подписок).
// 4) Локальный стек: `OllamaClient`, `LlamaServerClient`, фабрика
//    `ILocalLlmClient` по `LocalLlm:Provider`, плюс тихие HTTP-клиенты на оба
//    имени (QuietHttpLogger, см. Services/Http). Локальная модель опциональна,
//    погашенная локаль — штатная ситуация, а не авария.
// 4a) `LocalEndpointProbe` + тихий HTTP-клиент на его имя — pre-flight проба
//     локального эндпоинта (vLLM/llama.cpp); читается реестром ниже и
//     FallbackLlmSessionAdapter для ранней диагностики «локальная модель не запущена».
// 5) `OllamaActionRankService` — бесплатное ранжирование действий локальной
//    моделью Ollama для роутинга через LocalActionRouter.
// 6) `CloudCheapClient` — прямой HTTP-адаптер бесплатных моделей OpenRouter
//    для one-shot задач (второй транспорт рядом с провайдером через claude CLI).
// 7) `LocalActionOverridesStore` (админские тумблеры маршрута из UI,
//    слой поверх Ollama:Actions) + `LocalActionRouter` (роутинг фоновых действий
//    локаль(Ollama)/claude).
// 8) `ModelAssignmentResolver` — резолвер моделей агентных мест (явная модель
//    → назначение админа → слот тира).
// 9) `FallbackSettingsStore` — стор настроек фолбэк-оркестрации (ADR-007 §4).
// 10) `LocalActionPresetService` — пресеты автоподбора исполнителя фоновых действий.
// 11) `ICheapTextRunner` → `CheapTextRunner` — единый «дешёвый» текстовый раннер
//     с фолбэком на Ollama/Claude.
// 12) `LlmProviderRegistry` — реестр провайдеров и их прайсов; читается
//     ModuleRegistry (динамический слой LocalActionCatalog), LlmProviderRegistry
//     отдаёт `GetProviderProjectsDirs()`/`ProfilesDir` для пост-билд инициализации
//     WorkflowAgentParser (Services/Composition/
//     StartupWarmup.cs:29-48). Принимает `ILocalEndpointProbe` и
//     подставляет живое `max_model_len` в `CLAUDE_CODE_MAX_CONTEXT_TOKENS` для
//     локального провайдера (см. ADR-007 §4 — окно контекста из живого `/v1/models`).
// 13) `ProviderBalanceService` + `IProviderBalanceService` (форвард на тот же
//     singleton) — остаток баланса у внешнего провайдера, обязательный контракт
//     «интерфейс и конкретный тип указывают на ОДИН инстанс» (форвардер, не
//     `AddSingleton<IProviderBalanceService, ProviderBalanceService>` — был бы
//     второй экземпляр и расхождение данных).
// 14) `ProviderHealthRegistry` — кулдаун недоступности провайдера (in-memory).
// 15) `ContextCapacityRegistry` — наблюдаемая ёмкость окна модели (ContextOverflow).
// 16) `FileChangeAttributor` — атрибуция file_changed чату-источнику при параллельных
//     ходах одного проекта.
// 17) `ILlmSessionAdapterFactory` → `LlmSessionAdapterFactory` — фабрика адаптеров
//     хода (fallback-логика ADR-007).
// 18) `Claude.SubagentRunLog.Create` + `Llm.TurnRunLog.Create` — паспорта
//     прогонов сабагентов и ходов. Рестарт инстанса уносит с собой память API —
//     чтобы серия прогонов и «что ломалось за сутки» пережили рестарт, оба стора
//     пишут зеркало в `data/logs/subagent-runs-*.jsonl` и `data/logs/turn-runs-*.jsonl`.
// 19) `IEgressProbe` → `EgressProbe` — проба исходящего HTTP(S)_PROXY для
//     разведения отказа провайдера и отказа канала наружу.
// 20) `PlanMapService` (место `plan-map`, визуальный разворот плана).
//     `ChatDigestService` (место `chat-digest`) отсюда уехал в спину — он про
//     чаты и заметки, а не про модель; регистрация в Program.cs.
// 21) Волна 4B, шаг 2 — переселение в `Services.Llm`:
//   - `SpecialtySettingsStore` + `SpecialtySettingsLayer` (ADR-007 §2): матрицы
//     моделей по уровням, пресеты-цепочки и DefaultTier для специальностей; все
//     потребители (`ModelAssignmentResolver`, `LocalActionRouter`, `PresetStore`)
//     уже в `Llm`. `SpecialtyPromptPresets`/`SpecialtyCatalog`/`SpecialtyTemplatesService`
//     остаются в корне (не часть модели).
//   - `UsageService`: учёт расхода токенов/стоимости по аккаунтам подписок;
//     читается `ModelsController`/`UsageController` и самим `ClaudeSubscriptionPool`
//     для восстановления пометок исчерпания из снапшота.
//   - `ClaudeSubscriptionPool` + `SubscriptionActivityTracker` +
//     `SubscriptionWindowMismatchGuard` (с `ISubscriptionAlertNotifier` форвардером) +
//     `SubscriptionUsageWarmupService` (gated hosted) +
//     `SubscriptionOAuthUsageService` (gated hosted): ротация подписок пула —
//     часть механики фолбэка хода; три главных потребителя
//     (`FallbackLlmSessionAdapter`, `LlmSessionAdapterFactory`, `OneShotClaudeRunner`)
//     уже здесь.
//   - `WorkflowAgentParser`/`WorkflowWatcher`/`WorkflowMetaResolver` — статические
//     парсеры транскриптов; DI не нужны, логгер и кеш инициализируются в Program.cs
//     после Build (поэтому просто наличие файлов в `Services.Llm` достаточно).
//
// Итого 38 регистраций (в их числе два тихих HTTP-клиента Ollama/llama-server и
// два gated hosted сервиса подписок). Волна 4B, шаг 2 прибавил +8 регистраций
// (SpecialtySettingsStore/UsageService/ClaudeSubscriptionPool/SubscriptionActivityTracker/
// ISubscriptionAlertNotifier+SubscriptionAlertNotifier/SubscriptionWindowMismatchGuard/
// SubscriptionUsageWarmupService/SubscriptionOAuthUsageService+AddGatedHostedFrom от него)
// и перенесла их из Program.cs — net −8 в композиционном корне.
// Мерж master → ветка: ещё +2 (тихий HTTP-клиент LocalEndpointProbe +
// ILocalEndpointProbe → LocalEndpointProbe), LlmProviderRegistry теперь
// фабрикой через пробу. Все три добавки — из линии «локальная Qwen как
// CLI-провайдер», они закрывают pre-flight «локальная модель не запущена».
//
// Шов `services.Memory` (`MemoryWriteResolver`) лежит ВНЕ `Services.Llm`,
// поэтому НЕ переносится сюда — отдельная вертикаль Memory; его регистрация —
// в самой вертикали (MemorySubsystem.cs:124, перенесена из Program.cs в S6-2).
//
// Шов `Services.Hubs` не нужен: Llm-слой пишет события через SessionManager
// (который держит IHubContext<SessionHub>), не напрямую.
//
// ⚠ Биллинг-сервисы `FalCostService`/`FalAccountService`/`GlifAccountService`
// живут В КОРНЕ `ClaudeHomeServer.Services` и НЕ переезжают в LlmSubsystem —
// они часть слоя биллинга, не модели. Их регистрации остаются в Program.cs.
//
// ⚠ `PersonaAskService` (one-shot ответы персон от их лица через IOneShotRunner)
// живёт в корне Services и НЕ переезжает: это персональный фасад, не модельный
// сервис; его перенос — отдельная задача волны 4.
//
// Шов к модели через формат `provider:x/model:y` (или просто алиас провайдера) —
// текст выбора идёт из `LocalActionCatalog`/`TierMatrix`/`PresetStore`. Эти
// компоненты лежат ВНУТРИ `Services.Llm` (префикс открыт через собственный
// `NamespaceRoot`), поэтому при `Vertical_НеСсылаетсяНаДругиеВертикали(Llm)`
// страж границ их не флагает.
//
// Прогрев после Build:
// - `LlmProviderRegistry` резолвится в стартовом ряду
//   (Services/Composition/StartupWarmup.cs:38-48) для регистрации корней
//   провайдеров в TranscriptRoots и установки `TranscriptRoots.ProfilesRoot`.
// - Прогрев локальной модели делает `LocalLlmWarmupService` (IHostedService
//   из этой подсистемы, см. Register выше). Условие запуска — внутри сервиса.
public sealed class LlmSubsystem : IAppSubsystem
{
    public string Key => "llm";

    public string Title => "Модельный слой LLM";

    // Ядро (CanDisable=false, финал фичи «Внутренняя оптимизация AI Home», блокер 1 ревью):
    // ядро сессий берёт сервисы этой вертикали обязательными зависимостями: фасад держит
    // LlmProviderRegistry параметром конструктора (Services/SessionManager.cs:282); роли ядра
    // из регистрации AddSessionCore (Services/Sessions/SessionCoreRegistration.cs) резолвят
    // через GetRequiredService LlmProviderRegistry, ClaudeSubscriptionPool, ModelAssignmentResolver,
    // SubscriptionLimitRecorder и ILlmSessionAdapterFactory: TurnCostLedger (:59-68), CliRoute (:75-86),
    // ProviderMigration (:113-119), ChatSettings (:147-158), ChatCreation (:318-327),
    // TurnProcessHost (:255-276). Без них SessionManager не активируется. Панель «Компоненты»
    // показывает её группой ядра, без тумблера.
    public bool CanDisable => false;

    // Фабрика пилота qwen-code (D-H5B-2, ремонт блокера C-H5B-1): тело прод-регистрации
    // реестра, вынесенное из лямбды ради проверяемости тестами вертикали. Маршрут хода —
    // шлюз; запуск — из среды чата (LauncherProcessSpawner внутри WithGateway). ЭФФЕКТИВНАЯ
    // модель маршрута (HarnessRouteFacts.Model — резолв назначения владельца хода) подаётся
    // адаптеру: контракт H2C обещает адаптеру именно её, а не «модель сервера по
    // умолчанию» — при session.Model=null и модели из назначения ход ранее падал в
    // «Модель не задана» (блокер C-H5B-1). Нет шлюза — явный отказ ДО создания адаптера
    // (fail-closed: прямого адреса к провайдеру у пилота нет).
    internal static Qwen.QwenSession CreateQwenPilot(Session session, LlmSessionContext context,
        HarnessRouteFacts route, Gateway.ServerTurnGateway? gateway, IConfiguration? config)
    {
        if (gateway is null)
            throw new HarnessNotAvailableException(
                "Харнесс «qwen-code» недоступен: шлюз хода (ServerTurnGateway) не "
                + "зарегистрирован — маршрут через /gw собрать нельзя.");
        var profileBaseDir = config?["Harnesses:Qwen:ProfileDir"];
        return Qwen.QwenSession.WithGateway(session, context, gateway, profileBaseDir, route.Model);
    }

    public void Register(IServiceCollection services, IConfiguration config)
    {
        // Слоты моделей (strong/medium/weak) per-user + глобальная таблица
        // назначений LocalActionCatalog. Шов к слою персон (UserStore),
        // AppSettingsService и доменному ModelTier (из Models).
        services.AddSingleton<UserModelTierResolver>();

        // Основной раннер дешёвых one-shot ходов через claude CLI: держит
        // ClaudeSubscriptionPool и SubscriptionActivityTracker (ротация подписок —
        // отдельный модуль, здесь только потребитель пула). `IOneShotRunner` —
        // форвард на ТОТ ЖЕ singleton (интерфейс мокируется в тестах).
        services.AddSingleton<OneShotClaudeRunner>();
        services.AddSingleton<IOneShotRunner>(sp => sp.GetRequiredService<OneShotClaudeRunner>());

        // AI-хаб: локальная LLM (Ollama или llama-server, выбор по LocalLlm:Provider).
        // Обе реализации регистрируются как конкретные синглтоны (тестам и прямому
        // прогреву они нужны под своим типом), а ILocalLlmClient — тот, кого держат
        // потребители (CheapTextRunner, LocalActionRouter, SessionManager и т.д.).
        services.AddSingleton<OllamaClient>();
        services.AddSingleton<LlamaServerClient>();
        services.AddSingleton<ILocalLlmClient>(sp =>
        {
            var config = sp.GetRequiredService<IConfiguration>();
            var options = LocalLlmOptions.Read(config);
            ILocalLlmClient inner = options.Provider == LocalLlmOptions.LlamaServer
                ? sp.GetRequiredService<LlamaServerClient>()
                : sp.GetRequiredService<OllamaClient>();
            // Слот в общем счётчике движка под ключом провайдера, с которым клиент делит движок
            // (LocalLlm:EngineKey; не задан — свой ключ, то есть отдельный движок). Потолок —
            // MaxConcurrentTurns этого провайдера; реестр берём лениво, из конструктора фабрики
            // он не нужен (цикл в графе DI).
            var key = TrackedLocalLlmClient.ReadEngineKey(config);
            var logger = sp.GetRequiredService<ILogger<TrackedLocalLlmClient>>();
            var warned = 0;
            return new TrackedLocalLlmClient(inner, LocalEngineBusyTracker.Instance, key,
                () =>
                {
                    // Реестр на старте ещё не готов — проверяем при первом использовании ключа
                    var registry = sp.GetService<LlmProviderRegistry>();
                    if (Interlocked.Exchange(ref warned, 1) == 0)
                        TrackedLocalLlmClient.WarnIfEngineKeyUnknown(config, registry, logger);
                    return registry?.GetByKey(key)?.MaxConcurrentTurns ?? TrackedLocalLlmClient.DefaultLimit;
                },
                logger,
                // Потолок ожидания слота для цепочек без облачной страховки (ночной разбор,
                // ступень 2): ТЕ ЖЕ очередь и то же время, что у допуска ходов CLI этого же
                // провайдера — отдельного «своего» потолка для ночи не заводим (WN-4).
                () => sp.GetService<LlmProviderRegistry>()?.GetByKey(key) is { } provider
                    ? new LocalSlotWaitPolicy(provider.MaxQueuedTurns, provider.TurnQueueTimeout)
                    : LocalSlotWaitPolicy.Default);
        });
        // Тихие HTTP-логгеры на оба имени: каждая реализация пишет в свою категорию,
        // и одна мёртвая зависимость не глушит жалобы другой. Без них каждый вызов
        // даёт Error со стектрейсом на весь экран.
        services.AddQuietHttpClient(
            OllamaClient.HttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.Ollama",
                Subject: "локальной моделью Ollama",
                Consequence: "Фоновые действия уйдут облачной модели."));
        services.AddQuietHttpClient(
            LlamaServerClient.HttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.LlamaServer",
                Subject: "локальной моделью llama-server",
                Consequence: "Фоновые действия уйдут облачной модели."));
        // Pre-flight проба локального эндпоинта (LocalEndpointProbe): GET /v1/models
        // с парсингом JSON по статусу модели. Шум гасится — проба стоит на горячем
        // пути каждого хода на локальной модели, без тишины лог заспамит Error-ами
        // «connection refused» за минуту.
        services.AddQuietHttpClient(
            LocalEndpointProbe.HttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.LocalEndpointProbe",
                Subject: "локальным движком модели (vLLM/llama.cpp)",
                Consequence: "Ход на локальной модели завершится сразу «локальная модель не запущена»."));

        // Именованные локальные движки (LocalEngines:*) — дежурные llama-server рядом с
        // основным LocalLlm (например, Gemma 4 на машине «Video» под арбитром GPU). Проба
        // готовности — тихий клиент: движок выгружен штатно, а не сломан.
        services.AddSingleton<NamedLocalEngines>();
        services.AddQuietHttpClient(
            NamedLocalEngines.HttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.LocalEngines",
                Subject: "арбитром именованного локального движка",
                Consequence: "Место уйдёт дальше по своей цепочке (страховка или claude)."));
        // /metrics именованных движков (дорожка статистики LocalModelStatsPoller, Б2b): тихий
        // клиент со своей категорией — выгруженный арбитром стенд не должен spamить Error-ами
        // каждый тик, и его тишина не глушит жалобы на основной стенд (и наоборот).
        services.AddQuietHttpClient(
            LocalModelStatsPoller.EngineMetricsHttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.LocalEngineMetrics",
                Subject: "метриками именованного локального движка (llama-server)",
                Consequence: "Панель «Локальные модели» не обновит снимок движка до следующего опроса."));

        // Клиент состояния арбитра GPU (/state) для движков с `StateUrl`: опрос по запросу,
        // фонового цикла нет — его зовут дорожка статистики (статус «уступила») и блок «Дежурство».
        services.AddSingleton<LocalEngineStateClient>();
        // Читатель состояния для поллера дорожек (Б3b): ТОТ ЖЕ инстанс клиента —
        // по образцу ILocalModelStatsReader → LocalModelStatsPoller.
        services.AddSingleton<IEngineArbiterStateReader>(sp => sp.GetRequiredService<LocalEngineStateClient>());

        // Бесплатное ранжирование действий локальной Ollama для роутинга
        // через LocalActionRouter.
        services.AddSingleton<OllamaActionRankService>();

        // Фоновый прогрев активной локальной LLM (грузим веса в память заранее;
        // best-effort). Регистрируется IHostedService — раньше жил строкой
        // в Program.cs и срабатывал на каждом старте безусловно. Условие запуска
        // (локаль включена И есть маршрут на локаль) — внутри самого сервиса.
        services.AddGatedHostedService<LocalLlmWarmupService>(config, Key);

        // Прямой HTTP-адаптер бесплатных моделей OpenRouter для one-shot задач
        // (второй транспорт рядом с провайдером через claude CLI; модели —
        // курируемый список OpenRouter:DirectModels).
        services.AddSingleton<CloudCheapClient>();

        // Признак «на локальном движке идёт ход исполнителя»: ставит ClaudeSession, читает
        // LocalActionRouter. Регистрируем ТОТ ЖЕ статический Instance — ClaudeSession создаётся
        // руками и берёт его напрямую, а второй трекер сделал бы признак неправдой.
        services.AddSingleton(LocalEngineBusyTracker.Instance);

        // Роутинг фоновых действий локаль(Ollama)/claude + единый «дешёвый»
        // текстовый раннер с фолбэком.
        // Журнал вызовов мест к именованным движкам: «кто сейчас на модели» и ответы за час
        // (блок «Дежурство», разрез v2 §4, шаг Б5). Синглтон в DI, живёт с контейнером;
        // на диск ничего не пишется. Писатель один — CheapTextRunner, и только цепочек,
        // где маршрут дал движок.
        services.AddSingleton<EngineCallLedger>();
        services.AddSingleton<LocalActionOverridesStore>();
        // Стор исполнителей-движков места (разрез «ночь вики на нескольких локальных
        // исполнителях» §2, шаг W2a): настройки админа для мест с ParallelExecutors —
        // список локальных движков, их параллельность и потолок слотов одного владельца.
        // Рядом с оверрайдами маршрутов: это второй слой той же настройки места (кем идти),
        // и тот же круг зависимостей — имена и потолки берёт из NamedLocalEngines/реестра.
        services.AddSingleton<LocalActionExecutorsStore>();
        services.AddSingleton<LocalActionRouter>();
        // Сторож при старте: NumCtx именованного движка меньше NumCtx его мест — то, что
        // сейчас режет вход молча (разбор 8d66a3d3 §2–3), должно быть сказано прямым
        // текстом в журнале. Singleton + hosted через AddGatedHostedFrom: Mismatches
        // читаются с того же инстанса, что проверял (показ в UI админа — отдельный шаг).
        services.AddSingleton<LocalEngineContextGuard>();
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<LocalEngineContextGuard>(), Key);
        services.AddSingleton<ICheapTextRunner, CheapTextRunner>();
        // Шов разметки картинок моделью со зрением (ADR-027 §4): ImageEditor видит только интерфейс.
        services.AddSingleton<IImageLabeler, ImageLabeler>();

        // Резолвер моделей агентных мест (явная модель → назначение админа →
        // слот тира).
        services.AddSingleton<ModelAssignmentResolver>();

        // Стор настроек фолбэк-оркестрации (ADR-007 §4).
        services.AddSingleton<FallbackSettingsStore>();

        // Этап 5, шаг 4 (шов IPromptSectionProvider): Core-интерфейс под единственный
        // метод `EffectivePromptSectionStates` (полное состояние с Enabled), который
        // PromptSectionsContributor в Turn дёргает вместо прямой ссылки на Llm. Адаптер
        // лежит рядом со сторем — DI подтянет его по конструктору. Срез по включённым
        // делает потребитель: контрибьютору нужно и состояние для наложения/выдачи (P1d).
        services.AddSingleton<IPromptSectionProvider, SpecialtyPromptSectionProvider>();

        // Пресеты автоподбора исполнителя фоновых действий.
        services.AddSingleton<LocalActionPresetService>();

        // Pre-flight проба локального эндпоинта: при остановленном llama.cpp/vLLM ход
        // стартует на первом живом шаге цепочки, а если живых шагов нет — завершится
        // сразу понятной ошибкой (см. LocalEndpointProbe, FallbackLlmSessionAdapter).
        // Используется реестром ниже для подстановки живого max_model_len в
        // CLAUDE_CODE_MAX_CONTEXT_TOKENS.
        services.AddSingleton<ILocalEndpointProbe>(sp =>
            new LocalEndpointProbe(sp.GetRequiredService<IHttpClientFactory>(),
                logger: sp.GetService<ILoggerFactory>()?.CreateLogger<LocalEndpointProbe>()));

        // Живая идентичность движка для панели (S2): отдельная проба панели, не переиспользуя
        // CheckAsync (тот ищет только id из каталога и при смене served-model-name вернёт Down,
        // а панели нужен сам факт расхождения). Синглтон с кэшем и single-flight по BaseUrl —
        // иначе панельный опрос раз в секунды дал бы скрытую конкуренцию по сети.
        services.AddSingleton<ILocalEngineIdentityProbe>(sp =>
            new LocalEngineIdentityProbe(sp.GetRequiredService<IHttpClientFactory>()));

        // Реестр провайдеров: цены, профили CLI, projects-каталоги.
        // Зависит от ILocalEndpointProbe: подставляет живое max_model_len в
        // CLAUDE_CODE_MAX_CONTEXT_TOKENS для локального провайдера. Цикла нет: проба
        // живёт от IHttpClientFactory, не от реестра. До этой правки конфиг жил руками —
        // за сутки значение 71 680 → 61 440 → 65 536, и CLI считал по объявленному
        // (57345 + 8192 < 71680), не сжимал вовремя и ход падал на одном токене.
        // Резолвится в стартовом ряду (Services/Composition/StartupWarmup.cs:38-48)
        // для регистрации корней в TranscriptRoots.
        services.AddSingleton<LlmProviderRegistry>(sp =>
            new LlmProviderRegistry(
                sp.GetRequiredService<IConfiguration>(),
                sp.GetRequiredService<ILocalEndpointProbe>(),
                sp.GetRequiredService<ProviderHealthRegistry>()));

        // Медиа-задание после хода локального провайдера, делящего GPU с ComfyUI (YieldsGpuToMedia):
        // ждёт локальный драйвер картинок. Нет вертикали Llm — шлюза нет, драйвер шлёт задания сразу.
        services.AddSingleton<IMediaGpuYieldGate>(sp => new MediaGpuYieldGate(
            sp.GetRequiredService<LlmProviderRegistry>(), LocalEngineBusyTracker.Instance));

        // Этап 5, шаг 3 (шов IModelResolver): Core-интерфейс под единственный
        // метод `ResolveModelOrDefault`, который Spend дёргает у LlmProviderRegistry.
        // Адаптер лежит тут, в Main, рядом с LlmProviderRegistry — DI подтянет
        // его по конструктору автоматически.
        services.AddSingleton<IModelResolver, LlmModelResolverAdapter>();

        // Кулдаун недоступности провайдера (волна 2 ADR-007): in-memory, без персиста.
        services.AddSingleton<ProviderHealthRegistry>();
        services.AddSingleton<IProviderBalanceService>(sp => sp.GetRequiredService<ProviderBalanceService>());
        services.AddSingleton<ProviderBalanceService>();

        // Наблюдаемая ёмкость окна модели (ContextOverflow): модель, не принявшая
        // контекст, не получает следующие ходы с контекстом ≥ N. In-memory.
        services.AddSingleton<ContextCapacityRegistry>();

        // Атрибуция file_changed чату-источнику при параллельных ходах одного проекта.
        services.AddSingleton<FileChangeAttributor>();

        // Фабрика адаптеров хода (fallback-логика ADR-007): IOneShotRunner и
        // ILlmSessionAdapterFactory отдают разные интерфейсы разным потребителям,
        // обе реализации живут в OneShotClaudeRunner + FallbackLlmSessionAdapter.
        services.AddSingleton<ILlmSessionAdapterFactory, LlmSessionAdapterFactory>();

        // Паспорта прогонов сабагентов и ходов — память для API + зеркало в
        // data/logs/{subagent,turn}-runs-*.jsonl (рестарт инстанса не уносит серию).
        services.AddSingleton(sp => Claude.SubagentRunLog.Create(sp.GetRequiredService<IConfiguration>()));
        services.AddSingleton(sp => TurnRunLog.Create(sp.GetRequiredService<IConfiguration>()));

        // Жив ли исходящий прокси (HTTP(S)_PROXY): отличает отказ канала наружу
        // от отказа эндпоинта вендора — при первом смена модели не лечит ничего.
        services.AddSingleton<IEgressProbe>(sp => new EgressProbe(sp.GetRequiredService<IConfiguration>()));

        // Визуальная развертка плана (место plan-map). Карточка живёт в Services.Llm,
        // хоть и не про модель — перенос сюда согласован с архитектурой шага.
        // `ChatDigestService` рядом больше не стоит: он уехал в спину, DI в Program.cs.
        services.AddSingleton<PlanMapService>();

        // === Волна 4B, шаг 2 — переселение из корня `Services` ===
        // Все три группы ниже уже лежали ВНУТРИ `Services.Llm` по потребителям (см.
        // inventory services-root, вердикт по вопросу 4): новые вертикали только
        // ради них заводить нерационально — это перенесённые папки, не модули.

        // Реестр специальностей-данных (B1a) регистрируется ДО стора настроек: стор
        // принимает ISpecialtyRegistry в конструкторе и спрашивает его про известность
        // ключей (И8) и поведение (Base записи). Синглтон один и тот же для шва и адаптера.
        services.AddSingleton<SpecialtyRegistryStore>();
        services.AddSingleton<ISpecialtyRegistry>(sp => sp.GetRequiredService<SpecialtyRegistryStore>());

        // Стор настроек специальностей и пресетов-цепочек выбора модели (ADR-007 §2).
        // SpecialtySettingsLayer — соседний класс в том же файле, отдельной регистрации
        // не требуется.
        services.AddSingleton<SpecialtySettingsStore>();

        // Учёт расхода токенов/стоимости по аккаунтам подписок. Читается
        // ModelsController/UsageController и ClaudeSubscriptionPool (восстановление
        // пометок исчерпания из снапшота после рестарта).
        services.AddSingleton<UsageService>();

        // Планы провайдеров/подписок и их прогнозы (разрез bbe6f109 §3, вариант Г): стор
        // data/provider-plans.json + чистая математика прогноза. Ридер расхода — опциональный
        // шов ISpendProviderReader? (прецедент ISpendCollector): выключенная Spend — «аналитика
        // выключена» в статусе, не отказ сервиса.
        services.AddSingleton<Plans.ProviderPlanStore>();
        services.AddSingleton<Plans.ProviderPlanService>();

        // Модель оплаты провайдера (фича ba1509e6, волна 2, шаг Б1): стор
        // data/provider-billing.json + одна точка круга кандидатов, админского среза и
        // записи выбора. Внешних запросов нет; предложение — только из необязательной
        // машинной конфигурации (ProviderBilling:Preview), на GET и при старте ничего не
        // пишется.
        services.AddSingleton<Plans.ProviderBillingStore>();
        services.AddSingleton<Plans.ProviderBillingResolver>();

        // Пул подписок с восстановлением пометок исчерпания из снапшотов usage.
        services.AddSingleton(sp => new ClaudeSubscriptionPool(
            sp.GetRequiredService<IConfiguration>(), sp.GetRequiredService<UsageService>()));

        // Единая точка «провайдер может провести ход» (Р29): providers[].available
        // в /api/models, по которому пикер композера скрывает недоступные группы.
        services.AddSingleton<LlmProviderAvailability>();

        // Время последней фактической активности аккаунта пула (живой ход / идл-пинг) —
        // делит SessionManager (RateLimitMessage живого хода) и SubscriptionUsageWarmupService.
        services.AddSingleton<SubscriptionActivityTracker>();

        // Сторож «чужого» setup-токена: расхождение сброса 5h-окна между setup-токеном
        // (probe/turn) и профильным логином (oauth) — алерт админам, без вывода из ротации.
        // Шов нотификатора — для юнит-тестов дедупа (как IKnowledgeAlertNotifier).
        // Регистрация реализации переехала в Program.cs рядом с другими адаптерами:
        // вертикаль Llm больше не резолвит спинной NotificationService.
        services.AddSingleton<SubscriptionWindowMismatchGuard>();

        // Стартовый прогрев + идл-пинг утилизации подписок (пробный ход на простаивающий
        // аккаунт).
        services.AddGatedHostedService<SubscriptionUsageWarmupService>(config);

        // Точная утилизация обоих окон (5ч + неделя) каждого аккаунта через
        // api/oauth/usage; singleton — статусы опроса per-аккаунт (токен не подходит /
        // ошибка) читает /api/usage.
        services.AddSingleton<SubscriptionOAuthUsageService>();
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<SubscriptionOAuthUsageService>());

        // Сторож обновлений claude CLI: раз в сутки сверяет версию хоста с npm latest и
        // уведомляет админов; singleton — снимок статуса читает /api/models/claude-cli.
        services.AddQuietHttpClient(
            Claude.ClaudeCliUpdateWatcher.HttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.ClaudeCliUpdate",
                Subject: "реестром npm (версия claude CLI)",
                Consequence: "Проверка обновлений claude CLI пропущена до следующего раза."));
        // CHANGELOG claude-code (~1 МБ) — список изменений и новые модели при отставании
        services.AddQuietHttpClient(
            Claude.ClaudeCliUpdateWatcher.ChangelogClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.ClaudeCliChangelog",
                Subject: "CHANGELOG claude-code на GitHub",
                Consequence: "Уведомление об обновлении claude CLI уйдёт без списка изменений."))
            .ConfigureHttpClient(c => c.MaxResponseContentBufferSize = 5 * 1024 * 1024);
        services.AddSingleton<Claude.ClaudeCliUpdateWatcher>();
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<Claude.ClaudeCliUpdateWatcher>());

        // Токен хода для шлюза LLM/MCP (ADR-016): в памяти, отзыв по turn/completed —
        // подписка в конструкторе, поэтому экземпляр создаётся при старте в Program.cs
        // (там же явный отзыв по удалению чата).
        services.AddSingleton(sp => new Gateway.TurnTokenService(
            sp.GetRequiredService<Turn.ITurnEventBus>(),
            log: sp.GetService<ILogger<Gateway.TurnTokenService>>()));
        // Счётчик хода локальной модели (статистика локальных моделей): реализует ILocalModelRequestSink
        // (шлюз отводит ему копию SSE) и подписан на шину хода (TurnCompleted/SessionDeleted).
        // Ленивая фабрика: подписка на шину (Subscribe) — в момент первого резолва, когда все
        // швы на месте. Если убрать фабрику (простая регистрация без Subscribe) — ходы не
        // собираются в итог: TurnCompleted не дойдёт до счётчика, OnTurn/GetLastTurn не вызовутся.
        // ILocalModelLiveSink (рассылка живых событий в чат) регистрируется в Main (шаг 19);
        // без него счётчик работает, события уходят в никуда. ISessionDirectory (Core-шов на
        // SessionManager) — название/проект чата для ActiveChats; без шва — null.
        // LlmProviderRegistry (седьмой шов) — дорожка хода по ProviderKey маршрута (StatsTrackOf); без реестра — «main».
        services.AddSingleton<LocalModelTurnMeter>(sp =>
        {
            var meter = new LocalModelTurnMeter(
                sp.GetRequiredService<Gateway.TurnTokenService>(),
                sp.GetRequiredService<IOptionsMonitor<LocalModelStatsOptions>>(),
                sp.GetRequiredService<TimeProvider>(),
                sp.GetService<ILocalModelStatsReader>(),
                sp.GetService<ILocalModelLiveSink>(),
                sp.GetService<ISessionDirectory>(),
                sp.GetService<LlmProviderRegistry>());
            meter.Subscribe(sp.GetRequiredService<Turn.ITurnEventBus>());
            return meter;
        });
        // Два имени одного singleton'а: ILocalModelRequestSink (шлюз отводит сюда копию
        // потока) и ILocalModelTurnMeter (панель «Локальные модели» в Main читает живые
        // чаты движка и итог последнего хода).
        services.AddSingleton<ILocalModelRequestSink>(sp => sp.GetRequiredService<LocalModelTurnMeter>());
        services.AddSingleton<ILocalModelTurnMeter>(sp => sp.GetRequiredService<LocalModelTurnMeter>());
        // Шов утечки вызова в текст: ClaudeSession (Llm) сообщает о детекте, счётчик хода копит.
        services.AddSingleton<IToolCallLeakSink>(sp => sp.GetRequiredService<LocalModelTurnMeter>());
        // Сборщик скорости ответа (фича «Скорость ответа»): отдельный singleton, НЕ часть счётчика
        // хода: его метрики живут по дорожкам и переживают конец хода, а LocalModelTurnMeter
        // выгружает сессию по idle-таймауту. Шлюз зовёт его теми же моментами запроса, что и
        // приёмник хода; панель читает агрегаты через ILocalModelAnswerSpeed.
        services.AddSingleton<ILocalModelAnswerSpeed, LocalModelAnswerSpeed>();
        // Шлюз MCP ходит в свой же Kestrel: без прокси (адрес локальный) и без таймаута —
        // streamable HTTP и долгие инструменты живут столько, сколько запрос клиента.
        // Логгеры HttpClient сняты: каждый вызов инструмента печатался бы строкой Information.
        services.AddHttpClient(Gateway.McpGatewayEndpoints.HttpClientName)
            .RemoveAllLoggers()
            .WithoutEgressProxy()
            .ConfigureHttpClient(c => c.Timeout = Timeout.InfiniteTimeSpan);

        // Шлюз LLM (ADR-016): тумблеры секции LlmGateway читаются живьём (IOptionsMonitor);
        // учёт лимитов — единая точка SubscriptionLimitRecorder, её же зовёт SessionManager.
        // Таймаута у клиента нет: SSE хода живёт столько, сколько генерирует модель.
        services.AddOptions<Gateway.LlmGatewayOptions>().Bind(config.GetSection(Gateway.LlmGatewayOptions.Section));
        services.AddSingleton<SubscriptionLimitRecorder>();
        services.AddSingleton<Gateway.UpstreamSelector>();
        // Туннель выхода CLI устройства (задача 2.9): SSRF-проверка и тот же прокси, что у серверного CLI
        services.AddSingleton<Gateway.EgressConnector>();
        services.AddSingleton<Gateway.EgressTunnelLimiter>();
        // Шов для удалённого раннера (Execution): выдача маршрута и токена хода на устройстве
        services.AddSingleton<ClaudeHomeServer.Services.Execution.IDeviceTurnGateway, Gateway.DeviceTurnGateway>();
        // Серверный ход провайдера с NormalizeToolInputArrays — тоже через шлюз (ADR-016 §2)
        services.AddSingleton<Gateway.ServerTurnGateway>();

        // === Пилотные харнессы (фича «Сменные харнессы CCS», шаг H5B) ===
        // Прод-гейт доступности: флаг alternate-harnesses (per-user override) по владельцу
        // хода. Фабрика адаптеров и стор чатов читают ОДИН И ТОТ ЖЕ источник (IFeatureFlagGate,
        // FeatureFlagGateAdapter в DI Main-проекта): отзыв флага блокирует и создание, и запуск.
        services.AddSingleton<IHarnessGate, FeatureFlagHarnessGate>();

        // Реестр пилотных адаптеров: оба пилота маршрутизируют ходы ТОЛЬКО через шлюз /gw
        // (ServerTurnGateway — та же четвёрка Start/End/IsAlive/CurrentRoute, что у эталона),
        // запуск — только через среду чата (context.Launcher; изоляция — H2E RefuseLaunch).
        // Пригодные реализации подключены здесь; недоступные (нет шлюза, нет среды) получают
        // явный отказ в FactoryRoute — незаметной подмены Claude нет. Доступность по-прежнему
        // решает флаг (выключен по умолчанию): реестр «подключён», но при OFF — явный отказ.
        services.AddSingleton(sp =>
        {
            var registry = new HarnessRegistry();
            var gateway = sp.GetService<Gateway.ServerTurnGateway>();
            var config = sp.GetService<IConfiguration>();
            registry.Register(HarnessContract.QwenCode,
                (session, context, route) => CreateQwenPilot(session, context, route, gateway, config));
            registry.Register(HarnessContract.OpenCodeV2, (session, context, route) =>
            {
                // opencode-v2 (H4A/H4B): изолированный сервер `opencode serve` на область чата.
                // Эффективная модель маршрута подаётся фактами (route.Model): пустая модель —
                // отказ запуска (умолчание сервера пилоту не выдаётся — тихая подмена маршрута).
                var executable = config?["Harnesses:OpenCode:Executable"];
                var apiBaseUrl = config?["Harnesses:OpenCode:ApiBaseUrl"];
                return new OpenCode.OpenCodeSession(session, context, gateway,
                    executable: string.IsNullOrWhiteSpace(executable) ? OpenCode.OpenCodeSession.DefaultExecutable : executable,
                    apiBaseUrlOverride: apiBaseUrl,
                    resolvedModel: route.Model);
            });
            return registry;
        });
        services.AddHttpClient(Gateway.LlmGatewayEndpoints.HttpClientName, c => c.Timeout = Timeout.InfiniteTimeSpan);
        // OCR страницы локальной Qwen (фича «руки без UIA», этап A, шаг A1): картинка → текст.
        // Именованный HttpClient без таймаута: таймаут страницы держит сам сервис (CTS под PageTimeoutSec).
        services.AddHttpClient(Gateway.LocalOcrService.HttpClientName, c => c.Timeout = Timeout.InfiniteTimeSpan);
        services.AddSingleton<Gateway.LocalOcrService>();
        // Шов для стора материалов (КИ1a): интерфейс указывает на ТОТ ЖЕ экземпляр —
        // форвардер, не второй синглтон (семафор сервиса = один слот GPU на экземпляр).
        services.AddSingleton<Gateway.ILocalPageOcr>(sp => sp.GetRequiredService<Gateway.LocalOcrService>());

        // WorkflowAgentParser / WorkflowWatcher / WorkflowMetaResolver — статические
        // парсеры транскриптов; DI не нужны (логгеры и разрешённые корни ставит
        // стартовый ряд Services/Composition/StartupWarmup.cs:29-53 после Build).

        // === Фича «Статистика локальных моделей»: поллер метрик стенда + видеокарты ===
        // Опции читаются через IOptionsMonitor ВНУТРИ поллера (тумблер подсистемы не нужен):
        // LocalModelStats:Enabled=false — поллер не ходит в сеть, цикл ждёт и перечитывает.
        services.AddOptions<LocalModelStatsOptions>()
            .Bind(config.GetSection(LocalModelStatsOptions.Section));
        // Именованный тихий HttpClient для /metrics: перед vLLM стоит прокси, и мёртвый
        // стенд (ECONNREFUSED) не должен заспамить консоль Error-ами — одна строка Warning.
        services.AddQuietHttpClient(
            LocalModelStatsPoller.HttpClientName,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.LocalModelStats",
                Subject: "метриками локального стенда (vLLM)",
                Consequence: "Панель «Локальные модели» не обновит снимок до следующего опроса."));
        // Поллер — hosted (фоновый цикл) + singleton; читатель (ILocalModelStatsReader) —
        // ТОТ ЖЕ инстанс (инвариант «интерфейс и конкретный тип — один объект»).
        // Hosted — AddGatedHostedFrom (фабрика резолвит singleton): БЕЗ второго
        // AddSingleton<LocalModelStatsPoller>, иначе дубль Singleton (гейт
        // DuplicateSingletonRegistrationTests).
        services.AddSingleton<LocalModelStatsPoller>();
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<LocalModelStatsPoller>());
        services.AddSingleton<ILocalModelStatsReader>(sp => sp.GetRequiredService<LocalModelStatsPoller>());
        services.AddSingleton<ILocalEngineStatsDirectory>(sp => sp.GetRequiredService<LocalModelStatsPoller>());
        // Сэмплер видеокарт (nvidia-smi на хосте): по запросу, не в фоне. Кэш на GpuCacheTtl.
        services.AddSingleton<IGpuSampler>(sp => new GpuSampler(
            sp.GetRequiredService<TimeProvider>(),
            sp.GetRequiredService<IOptionsMonitor<LocalModelStatsOptions>>().CurrentValue.GpuCacheTtl,
            sp.GetRequiredService<ILogger<GpuSampler>>()));

        // === Вкладка «Железо» (Б1): фоновый сэмплер датчиков + кольцо 1 ч + отчёт с уровнями ===
        // Источники ТОЛЬКО читаются (nvidia-smi — уже существующий вызов GpuSampler, файл помощника
        // ccs-gddr6, /sys/class/hwmon, /proc/meminfo). Singleton + hosted от того же экземпляра
        // (без второго AddSingleton<HardwareSampler>: гейт DuplicateSingletonRegistrationTests).
        services.AddSingleton(sp => new Gddr6HelperReader(sp.GetRequiredService<TimeProvider>()));
        // Узлы фермы: реестр HardwareNodes (URL агентов — только из IConfiguration), HTTP-клиент к
        // агентам тихий (мёртвый узел — не Error со стеком). Без секции — один узел worker/local.
        const string hardwareNodesClient = "HardwareNodes";
        services.AddQuietHttpClient(
            hardwareNodesClient,
            new QuietHttpClientProfile(
                Category: "ClaudeHomeServer.Llm.HardwareNodes",
                Subject: "агентом узла фермы (/v1/slice)",
                Consequence: "Узел покажется в статусе «не отвечает» до следующего опроса."));
        services.AddSingleton<HardwareSampler>(sp =>
        {
            var log = sp.GetRequiredService<ILogger<HardwareSampler>>();
            var time = sp.GetRequiredService<TimeProvider>();
            var stats = sp.GetRequiredService<IOptionsMonitor<LocalModelStatsOptions>>().CurrentValue;
            var registry = HardwareNodesOptions.FromConfiguration(sp.GetRequiredService<IConfiguration>());
            var effective = registry.EffectiveNodes();
            if (registry.Nodes.Count > 0 && effective.Count < registry.Nodes.Count)
                log.LogWarning("HardwareNodes: пропущено элементов с неверным Key/Source/дублем: {Skipped} из {Total}",
                    registry.Nodes.Count - effective.Count, registry.Nodes.Count);
            var nodes = effective.Select(def => new HardwareSamplerNode(def.Key,
                def.Source == "local"
                    ? new LocalReadingSource(sp.GetRequiredService<IGpuSampler>(), stats.Gddr6HelperFile, stats.IpmiHelperFile)
                    : new RemoteReadingSource(
                        sp.GetRequiredService<IHttpClientFactory>().CreateClient(hardwareNodesClient),
                        new Uri(def.Source), time))).ToList();
            return new HardwareSampler(
                sp.GetRequiredService<IOptionsMonitor<LocalModelStatsOptions>>(),
                nodes,
                sp.GetRequiredService<Gddr6HelperReader>(),
                time,
                log);
        });
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<HardwareSampler>());
        services.AddSingleton<IHardwareSampler>(sp => sp.GetRequiredService<HardwareSampler>());
        // ИБП фермы: upsd (NUT) по TCP раз в 10 с; без Ups:Host цикл сразу выходит, в сводке ups = null.
        services.AddOptions<UpsOptions>().Bind(config.GetSection(UpsOptions.Section));
        services.AddSingleton<UpsSampler>();
        services.AddGatedHostedFrom(config, sp => sp.GetRequiredService<UpsSampler>());
        services.AddSingleton<IUpsSampler>(sp => sp.GetRequiredService<UpsSampler>());
        services.AddSingleton<IHardwareReportService, HardwareReportService>();

        // Вкладка «Встречи» (Б1): читатель состояния конвейера транскрибации. Файлы конвейера
        // на этом узле читаются в момент запроса: поллера и хранилища нет. Путь — Transcription:PipelineRoot
        // (дефолт — установка на worker, в отслеживаемые appsettings не пишем).
        services.AddOptions<TranscriptionOptions>()
            .Bind(config.GetSection(TranscriptionOptions.Section));
        services.AddSingleton<ITranscriptionStateReader, TranscriptionStateReader>();

        // Счётчик допущенных внешних запросов фасада /ext/llm (фича «Ферма → LLM»,
        // разрез 29752e2a §1): не второй семафор — только считает, сколько запросов
        // каждой площадки сейчас у движка. Привязка дорожек — явный StatsEngine движка
        // фасада (ExternalLlm:Engines[].StatsEngine, читается IOptionsMonitor) + каталог
        // дорожек поллера (IsAttributed сверяется с ним, как ResolveTrack фасада).
        // Потребители: сам фасад (Begin/Dispose на допущенный запрос) и дорожка
        // статистики (TakePeak/ResetPeakAfterGap — шаг S3-track).
        // Каталог передаётся ленивым швом (Lazy<>, ADR-014 «DI-цикл через фабрики»):
        // реализацию держит LocalModelStatsPoller, а в S3-track поллер станет потребителем
        // счётчика — прямой резолв замкнул бы цикл poller → meter → каталог → poller.
        // Microsoft DI Lazy<T> сам не оборачивает, шов собирается здесь вручную; резолв
        // откладывается до первого IsAttributed (во время хода, контейнер уже построен).
        services.AddSingleton(sp => new External.ExternalLoadMeter(
            sp.GetRequiredService<IOptionsMonitor<External.ExternalLlmOptions>>(),
            new Lazy<ILocalEngineStatsDirectory>(() => sp.GetRequiredService<ILocalEngineStatsDirectory>())));
    }
}
