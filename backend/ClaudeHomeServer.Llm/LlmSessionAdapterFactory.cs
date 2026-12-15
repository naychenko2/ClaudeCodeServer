using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Turn;
using Microsoft.Extensions.Options;

// Швы из Core, оставшиеся в namespace ClaudeHomeServer.Services.Skills после выноса
// SkillsService в отдельную вертикаль: используются полным именем, чтобы Llm не тащил
// using назад (иначе декомпозиция пробного проекта снова ломается).
using ICommandExpansion = ClaudeHomeServer.Services.Skills.ICommandExpansion;
using ISkillSnapshotSource = ClaudeHomeServer.Services.Skills.ISkillSnapshotSource;

namespace ClaudeHomeServer.Services.Llm;

public interface ILlmSessionAdapterFactory
{
    // Единственный рантайм — claude CLI; сторонний провайдер (по LlmProviderRegistry
    // из session.Model) подключается env-оверрайдами процесса
    ILlmSessionAdapter Create(Session session, LlmSessionContext context);
}

// Факты маршрута запуска, посчитанные фабрикой ДО создания адаптера пилота (H5B): движок,
// пара «модель × провайдер» и допуск возможностей. Адаптеру подаётся ЭФФЕКТИВНАЯ модель
// (резолв назначения владельца хода), а не «модель сервера по умолчанию»: пустая модель —
// отказ запуска, а не тихая подмена маршрута (инвариант OpenCodeSession/QwenSession).
public readonly record struct HarnessRouteFacts(
    string HarnessKey,
    string? ProviderKey,
    string? Model,
    LlmCapabilities Capabilities);

// Фабрика адаптера пилота (H2C, контракт HarnessRegistry): создаёт адаптер для известного
// ключа харнесса. Контекст подаётся КАК ЕСТЬ: пилот не получает ни обёртку фолбэка, ни
// перехват Claude-JSONL (перехват OnMessage — забота фолбэка claude-ветки). Запуск
// (StartAsync) выполняет TurnProcessHost после того, как Create вернул адаптер.
public delegate ILlmSessionAdapter HarnessAdapterFactory(Session session, LlmSessionContext context,
    HarnessRouteFacts route);

// Реестр харнессов (фича «Сменные харнессы CCS», шаг H2C): ключ → фабрика адаптера пилота.
// В проде зарегистрирован с H5B (LlmSubsystem): qwen-code (QwenSession.WithGateway) и
// opencode-v2 (OpenCodeSession). Доступность по-прежнему решает флаг alternate-harnesses
// (выключен по умолчанию): реестр «подключён», но при OFF FactoryRoute даёт явный отказ.
// Тесты наполняют его двойниками. Потокобезопасен: FactoryRace гоняет конкурентные ходы
// разных владельцев через один и тот же реестр.
public sealed class HarnessRegistry
{
    private readonly ConcurrentDictionary<string, HarnessAdapterFactory> _factories = new(StringComparer.Ordinal);

    public void Register(string key, HarnessAdapterFactory factory)
    {
        ArgumentNullException.ThrowIfNull(factory);
        _factories[key] = factory;
    }

    public bool TryGet(string key, out HarnessAdapterFactory factory) =>
        _factories.TryGetValue(key, out factory!);
}

// Гейт доступности харнессов (рубильник пилотов, H5B-проводка): владелец + ключ движка →
// доступен. Прод-реализация читает флаг alternate-harnesses (per-user override через
// FeatureFlagGateAdapter); гейт не подан (тесты без DI) — флаг ВЫКЛЮЧЕН по умолчанию:
// FactoryRoute даёт явный отказ, а не тихую подмену Claude. Шов интерфейсный (а не
// Func<owner,key,bool>) ради DI: прод-контейнер резолвит FeatureFlagHarnessGate сам.
public interface IHarnessGate
{
    bool IsEnabled(string ownerId, string harnessKey);
}

public sealed class FeatureFlagHarnessGate(IFeatureFlagGate? flags = null) : IHarnessGate
{
    // Умолчание fail-closed: нет стора флагов — флаг выключен, пилоты недоступны.
    public bool IsEnabled(string ownerId, string harnessKey) =>
        flags?.IsEnabled(ownerId ?? "", FeatureFlagKeys.AlternateHarnesses) == true;
}

// Явный отказ ключа харнесса (H2C): неизвестный ключ, не зарегистрированный, флаг выключен,
// детский маршрут или реестр вернул чужой движок — всё ДО запуска (StartAsync не звался,
// ноль запусков). Не маскируется под Claude: на явно запрошенный неподдерживаемый выбор —
// отказ, а незаметная подмена.
public sealed class HarnessNotAvailableException(string message) : InvalidOperationException(message)
{
}

// Несовместимость до запуска (H2C): сессия требует возможность, которой нет в допуске
// (маршрут ∩ адаптер). Возвращается до запуска — ноль запусков, без тихого понижения
// режима и без подмены «похожим» харнессом.
public sealed class HarnessIncompatibleException(string message) : InvalidOperationException(message)
{
}

// Маршрут запуска (результат FactoryRoute, H2C): движок, пара модели, допуск возможностей
// и — для пилотов — уже созданный адаптер (возвращается КАК ЕСТЬ, без фолбэка и без
// ClaudeSession/Claude-JSONL). По состоянию не зависит: каждый вызов считает свой снимок —
// конкурентные ходы разных владельцев (FactoryRace) общего состояния не делят. В стор не
// пишется: ключ за чатом закрепит H2D, допуск запуска посчитает H2E.
internal sealed record HarnessRoute(
    string HarnessKey,
    bool UseFallback,                     // claude-code → true (FallbackLlmSessionAdapter); пилот → false
    string? ProviderKey,                  // пара модели: ключ провайдера (null — подписка/пул claude)
    string? Model,                        // эффективная модель по назначению владельца хода
    LlmCapabilities Capabilities,         // допуск: пилот → маршрут ∩ адаптер; claude → возможности маршрута
    ILlmSessionAdapter? PilotAdapter);    // пилот: адаптер из реестра (у claude — null)

// Фабрика адаптеров: провайдеро-специфичные зависимости (MCP-конфиг, скиллы,
// реестр провайдеров) живут здесь, а не в SessionManager —
// он про жизненный цикл, не про провайдера.
public sealed class LlmSessionAdapterFactory : ILlmSessionAdapterFactory
{
    private readonly string? _mcpConfigPath;
    // Ключ HTTP MCP-сервера fal-ai (инжектится в конфиг хода в BuildTurnMcpConfig)
    private readonly string? _falMcpApiKey;
    // Токен HTTP MCP-сервера glif (инжектится там же, рядом с fal-ai)
    private readonly string? _glifMcpToken;
    private readonly string[] _disallowedTools;
    private readonly IAgentPromptSource _agentPrompt;
    // Шов разворота /skill в тексте хода (этап 5, Skills): null — тесты без DI, сообщение
    // идёт в ход неизменённым (прежнее поведение при skills=null)
    private readonly ICommandExpansion? _commandExpansion;
    // Шов каталога скиллов для снимка промпта (этап 5, Skills): null — тесты, секция Skills
    // в снимке не появляется
    private readonly ISkillSnapshotSource? _skillSnapshot;
    private readonly IWorkspaceDatasetLookup _workspaceStore;
    private readonly LlmProviderRegistry _providers;
    private readonly ClaudeSubscriptionPool _subscriptionPool;
    private readonly FileWatcherOptions _fileWatcherOptions;
    private readonly TimeSpan? _bgLingerTimeout;
    // Резолвер назначений: сессия без своей модели идёт на модель своего места (слоты
    // тиров), поэтому и провайдер резолвится по эффективной модели, а не по пустой Model
    private readonly ModelAssignmentResolver? _assignments;
    // Атрибуция file_changed чату-источнику — singleton на процесс, общий для всех сессий;
    // null — в тестах фабрики, собранных без него (фильтрация тогда просто выключена)
    private readonly FileChangeAttributor? _fileChangeAttributor;
    // Стор настроек фолбэк-оркестрации (потолок подмен per-owner → global → дефолт).
    // null (тесты без DI) — адаптер идёт по дефолту FallbackSettingsStore.DefaultMaxSubstitutions.
    private readonly FallbackSettingsStore? _fallbackSettings;
    // Кулдаун недоступности провайдера (волна 2): провайдер, вернувший Unreachable/ProviderError,
    // помечается недоступным на TTL — фолбэк пропускает его шаги цепочки. null (тесты) — выключен.
    private readonly ProviderHealthRegistry? _health;
    // Наблюдаемая ёмкость окна модели (ContextOverflow): модель, не принявшая контекст, не
    // получает следующие ходы с контекстом ≥ N. null (тесты) — fail-open. Singleton на процесс.
    private readonly ContextCapacityRegistry? _capacity;
    // История чата — фолбэк оценки контекста при ContextOverflow (адаптер:530). Живое значение
    // (ClaudeSession.LastContextTokens) теряется при обрыве хода до assistant-сообщения, рестарте
    // сервера и холодном старте чата; последнее StoredResultMessage.ContextTokens переживает и то,
    // и другое. null (тесты без DI) — фолбэк на историю выключен, оценка идёт только живая.
    // Шов IChatHistoryLoader, а не ChatHistoryService: Llm читает историю, но не пишет её.
    private readonly IChatHistoryLoader? _chatHistory;
    // Логгер фолбэк-оркестрации: без него подмены нечем отлаживать (что
    // классифицировали, куда переключились, почему кандидат отвергнут). null в тестах
    // без DI — адаптер пишет в Console.Error, чтобы не терять диагностику совсем.
    private readonly ILogger? _log;
    // Категоризированный логгер сессии ClaudeSession — для BareMode-диагностики
    // под своей категорией (раньше лог «BareMode: взята карта» шёл под категорией
    // фабрики, см. L-6 ревью 2026-09-05). null (тесты без DI) — ClaudeSession
    // использует свой `_log` как fallback.
    private readonly ILogger<Claude.ClaudeSession>? _sessionLog;
    // Проба выхода в сеть: отличает «эндпоинт вендора недоступен» от «канал наружу лёг».
    // null (тесты без DI) — прежнее поведение фолбэка.
    private readonly IEgressProbe? _egress;
    // Pre-flight проба локального эндпоинта (LocalEndpointProbe): при выключенном llama.cpp/vLLM
    // ход стартует на первом живом шаге цепочки, а если живых шагов нет — сразу с понятной
    // красной карточкой. null (тесты) — выключена.
    private readonly ILocalEndpointProbe? _localProbe;
    // Серверный ход провайдера с NormalizeToolInputArrays через шлюз LLM (ADR-016 §2). null —
    // тесты без DI: ход провайдера идёт напрямую, как раньше.
    private readonly Gateway.ServerTurnGateway? _serverGateway;
    // Тумблер статистики локальной модели (LocalModelStats:Enabled) — ход локальной модели
    // идёт через шлюз, когда метрики включены (счётчику хода нужна копия потока).
    private readonly IOptionsMonitor<LocalModelStatsOptions>? _localModelStats;
    // Шов утечки вызова инструмента в текст: ClaudeSession сообщает о детекте, счётчик хода
    // локальной модели (LocalModelTurnMeter) копит. null — тесты/без DI: счётчик не копит.
    // Lazy<> — разрыв DI-цикла (ADR-014, подраздел «DI-цикл через фабрики»): LocalModelTurnMeter
    // (реализация шва) тянет ISessionDirectory = SessionManager, а SessionManager строит эту
    // фабрику — прямой резолв в конструкторе замыкал цикл. Ленивый резолв переносит его в
    // Create() (во время хода, когда SessionManager уже построен).
    private readonly Lazy<IToolCallLeakSink>? _leakSink;
    // Единый предикат проектного допуска (фича «Запрещённые провайдеры в локальных проектах»,
    // B1): IsAllowedInProject по ключу провайдера. Нужен Create() для замыкания projectPolicy,
    // которое получает фолбэк-адаптер (шаг B2). null (тесты без DI) — проверок допуска нет.
    private readonly LlmProviderAvailability? _availability;
    // Реестр харнессов (фича «Сменные харнессы CCS», шаг H2C): ключ → фабрика адаптера
    // пилота. В проде с H5B регистрируется (LlmSubsystem: qwen-code, opencode-v2); null —
    // пилоты недоступны (явный отказ в FactoryRoute).
    private readonly HarnessRegistry? _harnesses;
    // Гейт доступности харнессов (рубильник пилотов, H2C): владелец + ключ → доступен.
    // null — флаг ВЫКЛЮЧЕН (умолчание): любой ключ кроме claude-code недоступен. Флаг
    // alternate-harnesses заводит H2D (FeatureFlag.cs), прод-проводку делает H5B
    // (FeatureFlagHarnessGate в DI — по владельцу хода, тот же источник, что у стора).
    private readonly IHarnessGate? _harnessGate;

    public LlmSessionAdapterFactory(IConfiguration config, IAgentPromptSource agentPrompt,
        IWorkspaceDatasetLookup workspaceStore, LlmProviderRegistry providers,
        ClaudeSubscriptionPool subscriptionPool, ModelAssignmentResolver? assignments = null,
        FileChangeAttributor? fileChangeAttributor = null,
        FallbackSettingsStore? fallbackSettings = null,
        ProviderHealthRegistry? health = null,
        ContextCapacityRegistry? capacity = null,
        IChatHistoryLoader? chatHistory = null,
        ILogger<LlmSessionAdapterFactory>? log = null,
        IEgressProbe? egress = null,
        ILocalEndpointProbe? localProbe = null,
        ILoggerFactory? loggerFactory = null,
        ICommandExpansion? commandExpansion = null,
        ISkillSnapshotSource? skillSnapshot = null,
        Gateway.ServerTurnGateway? serverGateway = null,
        IOptionsMonitor<LocalModelStatsOptions>? localModelStats = null,
        Lazy<IToolCallLeakSink>? leakSink = null,
        LlmProviderAvailability? availability = null,
        HarnessRegistry? harnesses = null,
        IHarnessGate? harnessGate = null)
    {
        _availability = availability;
        _harnesses = harnesses;
        _harnessGate = harnessGate;
        _serverGateway = serverGateway;
        _localModelStats = localModelStats;
        _leakSink = leakSink;
        _assignments = assignments;
        _fileChangeAttributor = fileChangeAttributor;
        _fallbackSettings = fallbackSettings;
        _health = health;
        _capacity = capacity;
        _chatHistory = chatHistory;
        _log = log;
        _egress = egress;
        _localProbe = localProbe;
        _sessionLog = loggerFactory?.CreateLogger<Claude.ClaudeSession>();
        _mcpConfigPath = config["McpConfigPath"];
        _falMcpApiKey = config["Fal:McpApiKey"];
        _glifMcpToken = config["Glif:McpToken"];
        _disallowedTools = config.GetSection("Claude:DisallowedTools").Get<string[]>() ?? [];
        // Шумоподавление ватчера изменений файлов (секция FileWatcher) — пустые списки
        // в конфиге дают дефолты, отдельные ключи переопределяют только себя
        var fw = config.GetSection("FileWatcher");
        var d = FileWatcherOptions.Default;
        _fileWatcherOptions = new FileWatcherOptions(
            IgnoreDirs: fw.GetSection("IgnoreDirs").Get<string[]>() is { Length: > 0 } dirs ? dirs : d.IgnoreDirs,
            IgnoreFilePatterns: fw.GetSection("IgnoreFilePatterns").Get<string[]>() is { Length: > 0 } pats ? pats : d.IgnoreFilePatterns,
            RespectGitignore: fw.GetValue("RespectGitignore", d.RespectGitignore),
            MaxWatches: fw.GetValue("MaxWatches", d.MaxWatches));
        // Потолок доживания процесса с фоновыми агентами после конца хода (минуты) —
        // прокидываем в каждый адаптер, а не мутируем глобальный static
        if (int.TryParse(config["Claude:BgLingerMinutes"], out var lingerMin) && lingerMin > 0)
            _bgLingerTimeout = TimeSpan.FromMinutes(lingerMin);
        _agentPrompt = agentPrompt;
        _commandExpansion = commandExpansion;
        _skillSnapshot = skillSnapshot;
        _workspaceStore = workspaceStore;
        _providers = providers;
        _subscriptionPool = subscriptionPool;
    }

    public ILlmSessionAdapter Create(Session session, LlmSessionContext context)
    {
        // Полный маршрут запуска (H2C): пара модели×провайдер прежним резолвом по владельцу
        // хода, затем движок по выбранному ключу (context.HarnessKey). Пилотный адаптер
        // из реестра возвращается КАК ЕСТЬ — без обёртки фолбэка и без ClaudeSession
        // (Claude-JSONL); допуск и требования возможностей проверены в FactoryRoute
        // (несовместимость возвращена до запуска — ноль запусков).
        var route = FactoryRoute(session, context);
        if (route.PilotAdapter is { } pilot)
            return pilot;
        return CreateClaudeWithFallback(session, context);
    }

    // Маршрут запуска (H2C): ось модели (прежний резолв пары по владельцу хода, guard
    // рассогласования и self-heal) + ось движка (ключ харнесса, реестр, гейт-флаг,
    // допуск возможностей). Оси независимы: смена ключа при одном назначении не меняет
    // пару/effort/аккаунт — резолв модели ниже ключа харнесса не читает. Метод
    // бессостоятелен: каждый вызов (в т.ч. конкурентные ходы разных владельцев,
    // FactoryRace) считает свой снимок контекста и маршрута.
    internal HarnessRoute FactoryRoute(Session session, LlmSessionContext context)
    {
        // Провайдер по явному полю Provider (приоритет), затем по Model — по ЭФФЕКТИВНОЙ:
        // пустая session.Model означает «по назначению места», и если назначение указывает
        // на стороннего провайдера, проверку настроенности надо проходить по нему.
        // Ключ места — как в ClaudeSession.UsageKey (исполнитель задач → персона → чат).
        // Ключ владельца — владелец хода (context.OwnerId), а не session.OwnerId: у проектной
        // сессии тот пуст по контракту, и резолв по нему шёл на общий слот инстанса, тогда как
        // сам ClaudeSession резолвит модель по _turnOwnerId (DEC-FALLBACK 3f2f33fb). Разъезд
        // концов и есть инцидент 14.08: модель из личного слота владельца × провайдер из общего.
        var turnOwnerId = context.OwnerId ?? session.OwnerId;
        LlmProviderConfig? provider = null;
        if (!string.IsNullOrEmpty(session.Provider) && session.Provider != "claude")
            provider = _providers.GetByKey(session.Provider);
        var usageKey = session.TaskExecution || session.TaskId is not null ? LocalActionCatalog.TasksExecutor
            : !string.IsNullOrWhiteSpace(session.PersonaId) ? LocalActionCatalog.ChatPersona
            : LocalActionCatalog.ChatNew;
        var childSnapshot = context.ChildPolicyProvider?.Invoke();
        string? ResolveModel() => _assignments?.Resolve(usageKey, session.Model, turnOwnerId) ?? session.Model;
        provider ??= _providers.ResolveByModel(ResolveModel());

        // Guard согласованности пары «модель × провайдер»: модель — единственный источник
        // правды (см. комментарий ResolveByModel), поле Provider вторично. Инцидент 14.08.2026:
        // смена модели до первого хода оставила в sessions.json пару (Claude-модель, ключ glm) —
        // CLI стартовал в профиле glm с моделью Anthropic → мгновенный 401 «OAuth session
        // expired». Несочетаемая пара не должна доезжать до запуска CLI: чиним по модели
        // (self-heal и старых записей), с warning — молча такое проглатывать нельзя.
        if (provider is not null)
        {
            var effectiveModel = ResolveModel();
            var byModelKey = _providers.ProviderKey(effectiveModel);
            if (provider.Key != byModelKey)
            {
                // И2′: пара ребёнка не самолечится и пул подписок не спрашивается (Pick) — отказ, как И1-бис.
                // Текст без обещания: этот отказ события не публикует — уведомления не будет никогда.
                if (childSnapshot is not null)
                    throw new ChildRouteRefusedException(ChildRoute.RefusedTextNoGuardians);
                _log?.LogWarning(
                    "Сессия {SessionId}: рассогласованная пара Model={Model} × Provider={Provider} — исправлена по модели на {FixedProvider}",
                    session.Id, effectiveModel ?? session.Model, session.Provider, byModelKey);
                session.Provider = byModelKey == "claude" ? _subscriptionPool.Pick(effectiveModel) : byModelKey;
                provider = byModelKey == "claude" ? null : _providers.GetByKey(byModelKey);
            }
        }

        if (provider is { Enabled: false })
            throw new ProviderNotConfiguredException(
                $"Провайдер «{provider.DisplayName}» не настроен: задай LlmProviders:{provider.Key}:ApiKey в appsettings.Local.json");

        // --- Ось движка (харнесса), H2C: ключ из контекста приходит готовым (H2D закрепит
        // его за чатом в сторе, H2E посчитает допуск запуска). Движок НЕ участвует в
        // резолве модели: пара выше от ключа не зависит — при одном назначении смена
        // ключа не меняет ни пару, ни effort/аккаунт: они резолвятся ниже (ClaudeSession,
        // пул подписок) тем же вводом (usageKey, модель, владелец хода), в котором
        // ключа харнесса нет.
        var harnessKey = string.IsNullOrWhiteSpace(context.HarnessKey)
            ? HarnessContract.ClaudeCode
            : context.HarnessKey.Trim();
        // H6W: режим инструментов серии — часть снимка запуска. Пара «движок ↔ режим»
        // проверяется ДО создания адаптера (и до claude-ветки): неизвестный режим или
        // режим чужого движка — HarnessIncompatibleException, ноль запусков, без тихой
        // подмены (умолчание null — прежний путь, H6W не меняет). Адаптеры пилотов
        // валидируют режим повторно у себя в конструкторах (fail-closed в обход фабрики).
        HarnessToolModes.Validate(harnessKey, HarnessToolModes.Normalize(context.HarnessToolMode));
        var routedModel = ResolveModel();
        var routeCaps = _providers.CapabilitiesFor(routedModel);
        if (harnessKey == HarnessContract.ClaudeCode)
            // Прежний путь: ClaudeSession со своим фолбэком (возврат ниже, в Create).
            // Возможности маршрута = то, что вернёт адаптер (ClaudeSession.Capabilities
            // = CapabilitiesFor(модель)) — каталог claude-возможностей потолок.
            return new HarnessRoute(
                HarnessKey: HarnessContract.ClaudeCode,
                UseFallback: true,
                ProviderKey: provider?.Key,
                Model: routedModel,
                Capabilities: routeCaps,
                PilotAdapter: null);

        if (!HarnessContract.IsKnown(harnessKey))
            throw new HarnessNotAvailableException(
                $"Неизвестный ключ харнесса «{harnessKey}»: известные — claude-code, qwen-code, " +
                "opencode-v2, opencode-claude-agent. Неподдерживаемый выбор не подменяется молча Claude.");
        if (childSnapshot is not null)
            throw new HarnessNotAvailableException(
                $"Харнесс «{harnessKey}» недоступен на детском маршруте: детский чат идёт только " +
                "эталонным движком (допуск запуска — H2E).");
        // Гейт спрашивается по владельцу хода (тот же ключ владельца, что у резолва пары):
        // флаг alternate-harnesses — ось владельца, per-user override читается FeatureFlagService.
        if (_harnessGate is null || !_harnessGate.IsEnabled(turnOwnerId ?? "", harnessKey))
            throw new HarnessNotAvailableException(
                $"Харнесс «{harnessKey}» недоступен: флаг выключен (умолчание). Пилоты включаются " +
                "флагом alternate-harnesses (H2D/H5B).");
        if (_harnesses is null || !_harnesses.TryGet(harnessKey, out var pilotFactory) || pilotFactory is null)
            throw new HarnessNotAvailableException(
                $"Харнесс «{harnessKey}» недоступен: адаптер не зарегистрирован (реестр не подан " +
                "фабрике — явный отказ до запуска).");

        // Адаптер пилота из реестра: контекст подан КАК ЕСТЬ — без обёртки фолбэка, без
        // ClaudeSession и Claude-JSONL; facts маршрута (эффективная модель, пара, допуск) —
        // отдельным аргументом (H5B): пилот не резолвит назначения сам. Создание экземпляра —
        // не запуск: StartAsync зовёт TurnProcessHost после возврата Create, а при отказе
        // ниже — ноль запусков.
        var adapter = pilotFactory(session, context,
            new HarnessRouteFacts(harnessKey, provider?.Key, routedModel, routeCaps));
        if (!string.Equals(adapter.HarnessKey, harnessKey, StringComparison.Ordinal))
            throw new HarnessNotAvailableException(
                $"Реестр по ключу «{harnessKey}» вернул движок «{adapter.HarnessKey}» — " +
                "несоответствие ключа движка: запуск отклонён.");
        // Допуск: маршрут ∩ адаптер (политика — H2E, здесь не подаётся): неподдерживаемое
        // никогда не объявляется доступным.
        var admitted = LlmCapabilitiesAdmission.Admit(routeCaps, adapter.Capabilities);
        // Несовместимость до запуска: сессия требует возможность, которой нет в допуске —
        // тихого понижения режима нет.
        if (session.Mode == ClaudeMode.Plan && !admitted.SupportsPlanMode)
            throw new HarnessIncompatibleException(
                $"Харнесс «{harnessKey}» не поддерживает режим плана, а сессия в режиме Plan: " +
                "несовместимо — запуск отклонён до старта.");
        return new HarnessRoute(
            HarnessKey: harnessKey,
            UseFallback: false,
            ProviderKey: provider?.Key,
            Model: routedModel,
            Capabilities: admitted,
            PilotAdapter: adapter);
    }

    // Ветка claude с фолбэком — тело прежнего Create (после резолва пары в FactoryRoute).
    // Изменения H2C не касается: оркестрация, перехват OnMessage и замыкания те же.
    private ILlmSessionAdapter CreateClaudeWithFallback(Session session, LlmSessionContext context)
    {
        // Фолбэк при рантайм-ошибках доставки (ADR «Порядок резолва модели…»): адаптер
        // оборачивается оркестратором, который видит все события хода через перехват
        // OnMessage и перезапускает ход на другой паре «модель × подписка» (уровень 1 —
        // ротация подписок пула, уровень 2 — цепочка сторонних провайдеров, потолок 5)
        FallbackLlmSessionAdapter? fallback = null;
        var innerContext = context with
        {
            OnMessage = msg => fallback is not null ? fallback.HandleMessageAsync(msg) : context.OnMessage(msg),
        };
        // Замыкание проектного допуска (фича «Запрещённые провайдеры в локальных проектах», B2):
        // ЕДИНЫЙ предикат — LlmProviderAvailability.IsAllowedInProject (B1), дублировать правило
        // в адаптере нельзя. Замыкание строится только для локального проекта и при поданном
        // предикате: серверный проект и тесты без DI получают null — проверок нет, старое
        // поведение. Ключ провайдера (аккаунтный — через ProviderKeyOf) в предикат отдаёт сам
        // адаптер (хвост ревью B1).
        Func<string?, bool>? projectPolicy = null;
        if (_availability is not null && context.IsLocalProject)
            projectPolicy = key => _availability.IsAllowedInProject(key, isLocalProject: true);
        var claudeSession = new Claude.ClaudeSession(session, innerContext, _mcpConfigPath, _agentPrompt,
            _commandExpansion, _skillSnapshot, _workspaceStore, _disallowedTools, _providers,
            _subscriptionPool, _fileWatcherOptions, _bgLingerTimeout, _falMcpApiKey,
            _glifMcpToken, _assignments, _fileChangeAttributor, _log, _sessionLog, _serverGateway,
            _localModelStats, _leakSink?.Value);
        fallback = new FallbackLlmSessionAdapter(claudeSession,
            () => claudeSession.EffectiveTurnModel,
            context.OnMessage, _subscriptionPool, _providers, context.RootPath,
            context.Launcher, context.CliConfigRoot, () => claudeSession.IsChildTurn, _fallbackSettings,
            () => claudeSession.EffectiveTurnChain, _health, _log, context.PersistSessions,
            _capacity, BuildContextEstimate(claudeSession),
            context.EnqueueBypass, context.OrchestrationDone,
            contextSource: BuildContextSource(claudeSession),
            cliRetryStats: () => claudeSession.CliRetryStats(),
            startTimings: () => claudeSession.GetStartTimings(),
            // Счётчики drain ватчера (CP2-00, вердикт a2026082/M4): дельта за ход от сессии.
            // null («ватчера не было») до паспорта не подменяется — отличаем от настоящего
            // нуля «ход был без drain'а»; в паспорте поля остаются null («не замерено»).
            drainTimings: () => claudeSession.GetTurnDrainStats(),
            egress: _egress, events: context.Events,
            localProbe: _localProbe,
            transcriptOnServer: context.TranscriptOnServer,
            turnOwnerId: claudeSession.TurnOwnerId,
            localGate: context.LocalEngineBusy ?? LocalEngineBusyTracker.Instance,
            // Шов восстановления — как есть, от поставившего его TurnProcessHost: сам адаптер
            // его не составляет и не обходит; зовёт его единственный владелец журнала.
            restoreSteer: context.RestoreSteer,
            // Проектный допуск провайдеров (B2): null — проверок нет (серверный проект, тесты)
            projectPolicy: projectPolicy);
        // Вердикты доставки обёрнутого прогона — подписчику-журналу (W3-JOURNAL): ClaudeSession
        // только считает доставку (она ни Pending, ни RestoreSteer не зовёт), решение «что делать
        // с недоставленным» — у журнала фолбэка.
        claudeSession.OnSteerDelivered = fallback.OnSteerVerdictAsync;
        return fallback;
    }

    // Оценка размера контекста хода как составной Func<int> (контракт адаптера — Func<int>,
    // НЕ трогаем). Точка склейки зависимостей: живое значение (ClaudeSession.LastContextTokens —
    // usage последнего assistant-сообщения) приоритет; при его отсутствии — фолбэк на историю
    // чата (LastContextFromHistory). Составная оценка НЕ живёт в ClaudeSession — обёртка
    // процесса не должна знать про персистентный стор истории (слойность).
    //
    // Ловушка занижения: значение из истории — от ПРЕДЫДУЩЕГО хода, а контекст растёт, поэтому
    // оно занижено относительно текущего. Для RecordOverflow («не принял хотя бы столько») это
    // приемлемо; для фильтра WouldFit — тоже: он применяется при ContextOverflow с запасом
    // ContextCapacityMargin (1.1), а альтернатива (0 → реестр не наполняется, фильтр fail-open)
    // хуже — следующий ход снова пойдёт на ту же модель и снова упадёт (инцидент 10–11.08:
    // 7 из 13 overflow на проде — с оценкой 0, наблюдение не записалось).
    private Func<int> BuildContextEstimate(Claude.ClaudeSession claudeSession) =>
        () => ResolveContext(claudeSession).Tokens;

    // Диагностический сигнал источника оценки (параллельный Func<string>, "из того же замыкания"):
    // иначе следующий пробел снова пришлось бы ловить по «~0 токенов» в проде. Значение — для
    // лога оркестратора (адаптер:530), наружу не идёт. Контракт Func<int> не меняется.
    private Func<string> BuildContextSource(Claude.ClaudeSession claudeSession) =>
        () => ResolveContext(claudeSession).Source;

    // Склейка источников оценки: живая → из истории → нет. Вынесена в чистую функцию для
    // тестирования композиции (живая приоритет, историю не затирает) без подъёма фабрики.
    internal static (int Tokens, string Source) ComposeContext(int live, int? fromHistory) =>
        live > 0 ? (live, "живая")
        : fromHistory is > 0 ? (fromHistory.Value, "из истории")
        : (0, "нет");

    private (int Tokens, string Source) ResolveContext(Claude.ClaudeSession claudeSession)
    {
        var live = claudeSession.LastContextTokens;
        if (live > 0) return (live, "живая");
        var fromHistory = _chatHistory?.LastContextFromHistory(claudeSession.Info.ClaudeSessionId ?? "");
        return ComposeContext(live, fromHistory);
    }
}
