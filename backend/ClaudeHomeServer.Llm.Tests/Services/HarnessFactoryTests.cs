using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Skills;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// ХАРН H2C · Контракт адаптера и фабрика по ключу (фича «Сменные харнессы CCS», эпик c4946503).
// Фабрика выбирает движок хода по ключу (LlmSessionContext.HarnessKey → HarnessContract):
// — отсутствие выбора (null или "claude-code") — прежний путь: ClaudeSession со своим фолбэком;
// — неизвестный или недоступный ключ (флаг выключен, адаптер не зарегистрирован, детский
//   маршрут, реестр вернул чужой движок) — явный отказ ДО запуска: ноль запусков, без
//   незаметной подмены Claude;
// — двум двойникам (qwen-code/opencode-v2) фолбэк и формат JSONL Claude не передаются:
//   адаптер из реестра возвращается как есть, контекст — без перехвата OnMessage.
// Оси независимы (c2): при одном назначении смена ключа не меняет пару/модель — резолв
// модели (владелец хода → слоты → явная пара) ключа харнесса не читает. Допуск —
// пересечение возможностей маршрута, адаптера и политики (LlmCapabilitiesAdmission.Admit):
// неподдерживаемое не объявляется доступным; несовместимая возможность — отказ до запуска.
// Конкурентность: FactoryRoute бессостоятелен — FactoryRace с барьером и разными
// владельцами проверяет, что два конкурентных запуска не делят снимок контекста.
// Ответы старой попытки отбрасываются — прежняя гарантия корреляции эха
// (ClaudeSessionReplayEchoCorrelationTests), H2C её не трогает.
public class HarnessFactoryTests
{
    // «Флаг включён» (только в тестах): пилоты доступны. Прод-гейт (H5B) читает флаг
    // alternate-harnesses по владельцу — здесь он упрощён до ключа: двойники видят его
    // независимо от владельца. По умолчанию (гейт не подан) пилоты отклоняются.
    private sealed class PilotGateImpl : IHarnessGate
    {
        public bool IsEnabled(string ownerId, string harnessKey) =>
            harnessKey is HarnessContract.QwenCode or HarnessContract.OpenCodeV2;
    }

    private static readonly IHarnessGate PilotGate = new PilotGateImpl();

    // --- Двойники пилотов: реализаций в проде пока нет (только двойники, H3A/H4A) ---

    // База двойника: считает ЗАПУСКИ (StartAsync зовёт TurnProcessHost после Create —
    // фабрика только создаёт экземпляры) и сохраняет контекст, поданный из фабрики,
    // как есть (ссылочная идентичность — доказательство «без перехвата и обёртки»).
    private abstract class PilotDoubleBase : ILlmSessionAdapter
    {
        protected PilotDoubleBase(Session session, LlmSessionContext context)
        {
            ReceivedSession = session;
            ReceivedContext = context;
        }

        public Session Info => ReceivedSession;
        public Session ReceivedSession { get; }
        public LlmSessionContext ReceivedContext { get; }

        public abstract string HarnessKey { get; }
        public abstract LlmCapabilities Capabilities { get; }

        public int StartCount { get; private set; }

        public int CurrentTurnAgentDepth => 0;
        public bool CurrentTurnSuppressTasksExecute => false;
        public bool HasLiveTurn => false;
        public bool HasQueuedTurn => false;
        public bool OrchestrationActive => false;
        public bool HasPendingBg => false;
        public bool HasTrackedBg => false;
        public bool HasTrackedCommandBg => false;
        public bool IsContinuationInFlight => false;

        public Task StartAsync() { StartCount++; return Task.CompletedTask; }

        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
            => Task.CompletedTask;

        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    // Пилот 1 (qwen-code): уточнение идущего хода и субагенты не поддерживаются —
    // в допуске эти возможности не должны объявиться доступными.
    private sealed class QwenDouble(Session session, LlmSessionContext context)
        : PilotDoubleBase(session, context)
    {
        public override string HarnessKey => HarnessContract.QwenCode;
        public override LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude with
        {
            HarnessKey = HarnessContract.QwenCode,
            SupportsMidTurnInput = false,
            SupportsAgents = false,
        };
    }

    // Пилот 2 (opencode-v2): режим плана не поддерживается — сессия в Plan получает
    // явный отказ до запуска (тихого понижения режима нет).
    private sealed class OpenCodeDouble(Session s, LlmSessionContext c)
        : PilotDoubleBase(s, c)
    {
        public override string HarnessKey => HarnessContract.OpenCodeV2;
        public override LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude with
        {
            HarnessKey = HarnessContract.OpenCodeV2,
            SupportsPlanMode = false,
        };
    }

    // --- Сборка фабрики (тот же набор зависимостей, что в LlmSessionAdapterFactoryTests) ---

    private static LlmSessionAdapterFactory BuildFactory(IConfiguration config,
        HarnessRegistry? registry = null, bool gateOn = false,
        ModelAssignmentResolver? assignments = null) =>
        new(config,
            new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)),
            new LlmProviderRegistry(config),
            new ClaudeSubscriptionPool(config),
            assignments,
            harnesses: registry,
            harnessGate: gateOn ? PilotGate : null);

    // Фабрика с назначением по слотам (по образцу LlmSessionAdapterFactoryTests):
    // личный слот владельца — kimi-k3, глобальные слоты инстанса — instance-opus/instance-medium.
    private static (LlmSessionAdapterFactory Factory, string OwnerId) BuildFactoryWithOwnerSlot(
        IConfiguration config, HarnessRegistry? registry = null, bool gateOn = false)
    {
        var appSettings = new AppSettingsService(config);
        appSettings.Save(new AppSettings
        {
            ModelTierStrong = "instance-opus",
            ModelTierMedium = "instance-medium",
        });
        var users = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(),
            NullLogger<UserStore>.Instance);
        var owner = users.Add("owner", "p", "user");
        users.SetModelTiers(owner.Id, strong: "kimi-k3", null, null);
        var assignments = new ModelAssignmentResolver(appSettings, new LocalActionOverridesStore(config),
            new UserModelTierResolver(users, appSettings));
        var factory = new LlmSessionAdapterFactory(config,
            new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)),
            new LlmProviderRegistry(config),
            new ClaudeSubscriptionPool(config),
            assignments,
            harnesses: registry,
            harnessGate: gateOn ? PilotGate : null);
        return (factory, owner.Id);
    }

    private static IConfiguration ConfigWithProviders(string tempDir) =>
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tempDir, "projects.json"),
            ["LlmProviders:kimi:AnthropicBaseUrl"] = "https://kimi.example.com",
            ["LlmProviders:kimi:Models:0:Id"] = "kimi-k3",
            ["LlmProviders:kimi:ApiKey"] = "sk-kimi",
            ["LlmProviders:glm:ApiKey"] = "sk-test",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
        }).Build();

    private static LlmSessionContext Ctx(string tempDir, string? ownerId, string? harnessKey = null) => new(
        RootPath: tempDir,
        OnMessage: _ => Task.CompletedTask,
        RawSystemPrompt: null,
        BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
        PermissionRules: null,
        TasksMcp: null)
    { OwnerId = ownerId, HarnessKey = harnessKey };

    private static string NewTempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs_harness_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    // --- c1: FactoryRoute — выбор, отказы, двойники без фолбэка ---

    [Fact]
    public void FactoryRoute_BezVyboruDvizhka_PrevnyClaudeSFollbekom()
    {
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var qwenCalls = 0;
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => { qwenCalls++; return new QwenDouble(s, c); });
            var factory = BuildFactory(config, registry, gateOn: true);

            // Выбор отсутствует (HarnessKey=null) — прежний путь: Claude с фолбэком.
            var route = factory.FactoryRoute(new Session(), Ctx(tempDir, null));
            route.HarnessKey.Should().Be(HarnessContract.ClaudeCode);
            route.UseFallback.Should().BeTrue("отсутствие выбора — прежний Claude со своим фолбэком");
            route.PilotAdapter.Should().BeNull();

            // Явный ключ эталонного движка — тот же прежний путь.
            var explicitRoute = factory.FactoryRoute(new Session(),
                Ctx(tempDir, null, HarnessContract.ClaudeCode));
            explicitRoute.UseFallback.Should().BeTrue();
            explicitRoute.PilotAdapter.Should().BeNull();

            var adapter = factory.Create(new Session(), Ctx(tempDir, null));
            adapter.Should().BeOfType<FallbackLlmSessionAdapter>();
            qwenCalls.Should().Be(0, "claude-ветка не ходит в реестр харнессов");
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_NeizvestnyKlyuch_OshibkaINolZapuskov()
    {
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var qwenCalls = 0;
            var openCalls = 0;
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => { qwenCalls++; return new QwenDouble(s, c); });
            registry.Register(HarnessContract.OpenCodeV2, (s, c, _) => { openCalls++; return new OpenCodeDouble(s, c); });
            var factory = BuildFactory(config, registry, gateOn: true);

            // Неизвестный ключ — явный отказ, НЕ подмена Claude и ноль запусков:
            // фабрики реестра не звались, адаптеры не создавались.
            var act = new Action(() => factory.Create(new Session(), Ctx(tempDir, null, "gpt-code")));

            act.Should().Throw<HarnessNotAvailableException>().WithMessage("*Неизвестный ключ*gpt-code*");
            qwenCalls.Should().Be(0);
            openCalls.Should().Be(0);
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_FlagVyklyuchen_PilotNedostupen_OshibkaINolZapuskov()
    {
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var qwenCalls = 0;
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => { qwenCalls++; return new QwenDouble(s, c); });
            // Фабрика БЕЗ гейта: флаг по умолчанию выключен — пилот недоступен, хотя
            // адаптер в реестре есть. Ноль запусков.
            var factory = BuildFactory(config, registry, gateOn: false);

            var act = new Action(() => factory.Create(new Session(),
                Ctx(tempDir, null, HarnessContract.QwenCode)));

            act.Should().Throw<HarnessNotAvailableException>().WithMessage("*флаг выключен*");
            qwenCalls.Should().Be(0);
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_FlagVklyuchenBezRegistratora_OshibkaINolZapuskov()
    {
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            // Флаг включён, но адаптер пилота не зарегистрирован (в проде так до H3A/H4A):
            // явный отказ и ноль запусков.
            var factory = BuildFactory(config, registry: new HarnessRegistry(), gateOn: true);

            var act = new Action(() => factory.Create(new Session(),
                Ctx(tempDir, null, HarnessContract.QwenCode)));

            act.Should().Throw<HarnessNotAvailableException>().WithMessage("*не зарегистрирован*");
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_DetskiyMarshrutSPilotom_YavnyOtkaz()
    {
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => new QwenDouble(s, c));
            var factory = BuildFactory(config, registry, gateOn: true);

            // Детский маршрут в первой волне остаётся на эталонном движке: пилот —
            // явный отказ, а не незаметная подмена.
            var ctx = Ctx(tempDir, null, HarnessContract.QwenCode) with
            {
                ChildPolicyProvider = () => new ChildPolicySnapshot("owner-1", null, false),
            };

            var act = new Action(() => factory.Create(new Session(), ctx));

            act.Should().Throw<HarnessNotAvailableException>().WithMessage("*детском маршруте*");
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void Create_DvaDvoynika_VozvraschayutsyaKakEst_BezFollbekaIBezClaudeJsonl()
    {
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var qwen = new List<QwenDouble>();
            var open = new List<OpenCodeDouble>();
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => { var d = new QwenDouble(s, c); qwen.Add(d); return d; });
            registry.Register(HarnessContract.OpenCodeV2, (s, c, _) => { var d = new OpenCodeDouble(s, c); open.Add(d); return d; });
            var factory = BuildFactory(config, registry, gateOn: true);

            var qwenCtx = Ctx(tempDir, null, HarnessContract.QwenCode);
            var openCtx = Ctx(tempDir, null, HarnessContract.OpenCodeV2);

            var qwenAdapter = factory.Create(new Session(), qwenCtx);
            var openAdapter = factory.Create(new Session(), openCtx);

            // Двойникам НЕ передаются фолбэк и формат JSONL Claude: адаптер из реестра
            // возвращается как есть (не FallbackLlmSessionAdapter, не ClaudeSession),
            // контекст — без перехвата OnMessage (ссылочная идентичность).
            qwenAdapter.Should().BeSameAs(qwen.Single());
            qwenAdapter.Should().NotBeOfType<FallbackLlmSessionAdapter>();
            qwenAdapter.Should().NotBeOfType<ClaudeSession>();
            qwen.Single().ReceivedContext.Should().BeSameAs(qwenCtx);
            openAdapter.Should().BeSameAs(open.Single());
            openAdapter.Should().NotBeOfType<FallbackLlmSessionAdapter>();
            openAdapter.Should().NotBeOfType<ClaudeSession>();
            open.Single().ReceivedContext.Should().BeSameAs(openCtx);
            // Создание экземпляра — не запуск: StartAsync ещё не звался.
            qwen.Single().StartCount.Should().Be(0);
            open.Single().StartCount.Should().Be(0);
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    // --- c2: оси независимы — смена ключа не меняет пару; допуск = пересечение ---

    [Fact]
    public void FactoryRoute_VladelcaHoda_SmenaKlyuchaNEvivaetParuISlota()
    {
        // Одиночное назначение: личный слот владельца хода — kimi-k3. Пары двух чатов
        // (без выбора и с пилотным ключом) совпадают: резолв модели ключ харнесса не читает.
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => new QwenDouble(s, c));
            var (factory, ownerId) = BuildFactoryWithOwnerSlot(config, registry, gateOn: true);

            var sessionNoKey = new Session { ProjectId = "p1", OwnerId = null, Model = null, Provider = "glm" };
            var sessionPilot = new Session { ProjectId = "p1", OwnerId = null, Model = null, Provider = "glm" };

            var routeNoKey = factory.FactoryRoute(sessionNoKey, Ctx(tempDir, ownerId));
            var routePilot = factory.FactoryRoute(sessionPilot, Ctx(tempDir, ownerId, HarnessContract.QwenCode));

            routeNoKey.ProviderKey.Should().Be("kimi", "пара чинится по модели личного слота владельца хода");
            routeNoKey.Model.Should().Be("kimi-k3");
            routePilot.ProviderKey.Should().Be(routeNoKey.ProviderKey,
                "смена ключа движка при одном назначении не меняет пару");
            routePilot.Model.Should().Be(routeNoKey.Model,
                "effort/аккаунт резолвятся ниже тем же вводом (usageKey, модель, владелец) — без ключа харнесса");
            // Self-heal пары одинаков у обоих чатов.
            sessionNoKey.Provider.Should().Be("kimi");
            sessionPilot.Provider.Should().Be(sessionNoKey.Provider);
            // Пилотный маршрут: без фолбэка, движок из реестра.
            routePilot.UseFallback.Should().BeFalse();
            routePilot.HarnessKey.Should().Be(HarnessContract.QwenCode);
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_InstantskiySlot_SmenaKlyuchaNEvivaetParu()
    {
        // Путь «слот»: чат без владельца хода — глобальный слот инстанса. Пара от ключа
        // не зависит так же, как у владельца.
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => new QwenDouble(s, c));
            var (factory, _) = BuildFactoryWithOwnerSlot(config, registry, gateOn: true);

            var sessionNoKey = new Session { Provider = "glm", Model = null };
            var sessionPilot = new Session { Provider = "glm", Model = null };

            var routeNoKey = factory.FactoryRoute(sessionNoKey, Ctx(tempDir, null));
            var routePilot = factory.FactoryRoute(sessionPilot, Ctx(tempDir, null, HarnessContract.QwenCode));

            routeNoKey.Model.Should().NotBeNullOrWhiteSpace("слот инстанса задан (instance-*)");
            routePilot.Model.Should().Be(routeNoKey.Model);
            routePilot.ProviderKey.Should().Be(routeNoKey.ProviderKey);
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_YavnayaPara_SmenaKlyuchaNEvivaetParu()
    {
        // Путь «явная пара»: согласованные Provider×Model доезжают до маршрута как есть —
        // при любом ключе движка.
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => new QwenDouble(s, c));
            var factory = BuildFactory(config, registry, gateOn: true);

            var sessionNoKey = new Session { Model = "glm-5.2", Provider = "glm" };
            var sessionPilot = new Session { Model = "glm-5.2", Provider = "glm" };

            var routeNoKey = factory.FactoryRoute(sessionNoKey, Ctx(tempDir, null));
            var routePilot = factory.FactoryRoute(sessionPilot, Ctx(tempDir, null, HarnessContract.QwenCode));

            routeNoKey.ProviderKey.Should().Be("glm");
            routeNoKey.Model.Should().Be("glm-5.2");
            routePilot.ProviderKey.Should().Be(routeNoKey.ProviderKey);
            routePilot.Model.Should().Be(routeNoKey.Model);
            sessionPilot.Provider.Should().Be("glm", "согласованная пара — guard молчит при любом ключе");
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void Admit_DopuskPeresechenieVozmozhnostei_NepodderzhivaemoeNeDostupno()
    {
        // Допуск — пересечение: маршрут (ось модель×провайдер) ∩ адаптер (движок) ∩ политика.
        var route = LlmCapabilitiesCatalog.Claude with { Provider = "glm", DisplayName = "GLM" };
        var adapter = LlmCapabilitiesCatalog.Claude with
        {
            HarnessKey = HarnessContract.QwenCode,
            Provider = "ne-adapterovskaya-provery", // ось модели перекрывается маршрутом
            SupportsMidTurnInput = false,
            SupportsAgents = false,
        };
        var policy = LlmCapabilitiesCatalog.Claude with { SupportsMcp = false };

        var admitted = LlmCapabilitiesAdmission.Admit(route, adapter, policy);
        admitted.SupportsMidTurnInput.Should().BeFalse("адаптер не поддерживает — не объявляется доступным");
        admitted.SupportsAgents.Should().BeFalse();
        admitted.SupportsMcp.Should().BeFalse("политика не разрешает");
        admitted.SupportsPlanMode.Should().BeTrue("все три источника поддерживают");
        admitted.SupportsCompact.Should().BeTrue();
        admitted.HarnessKey.Should().Be(HarnessContract.QwenCode, "движок хода — из адаптера");
        admitted.Provider.Should().Be("glm", "ось модели — из маршрута, движок модель не решает");
        admitted.DisplayName.Should().Be("GLM");
        admitted.TierStrong.Should().Be(route.TierStrong);

        var noPolicy = LlmCapabilitiesAdmission.Admit(route, adapter);
        noPolicy.SupportsMcp.Should().BeTrue("без политики — возможность маршрута");
        noPolicy.SupportsMidTurnInput.Should().BeFalse("пересечение без политики держится");
    }

    [Fact]
    public void FactoryRoute_PilotDopuskIntersectSMozhnostyamiAdaptera()
    {
        // Допуск пилотного маршрута: возможности маршрута, пересечённые с адаптером —
        // неподдерживаемое двойником не объявляется доступным.
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.QwenCode, (s, c, _) => new QwenDouble(s, c));
            var factory = BuildFactory(config, registry, gateOn: true);

            var route = factory.FactoryRoute(new Session(),
                Ctx(tempDir, null, HarnessContract.QwenCode));

            route.Capabilities.HarnessKey.Should().Be(HarnessContract.QwenCode);
            route.Capabilities.SupportsMidTurnInput.Should().BeFalse("QwenDouble не поддерживает уточнение хода");
            route.Capabilities.SupportsAgents.Should().BeFalse();
            route.Capabilities.SupportsPlanMode.Should().BeTrue("маршрут и адаптер поддерживают");
            route.Capabilities.SupportsCompact.Should().BeTrue();
            route.UseFallback.Should().BeFalse();
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    [Fact]
    public void FactoryRoute_NepodderzhivaemayaVozmozhnost_OtkazDoPuska()
    {
        // Несовместимость возвращается ДО запуска: сессия в Plan, харнесс без режима
        // плана — отказ; StartAsync не звался (ноль запусков). Claude-ветка с Plan не
        // страдает: каталог claude-возможностей режим плана поддерживает.
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var open = new List<OpenCodeDouble>();
            var registry = new HarnessRegistry();
            registry.Register(HarnessContract.OpenCodeV2, (s, c, _) => { var d = new OpenCodeDouble(s, c); open.Add(d); return d; });
            var factory = BuildFactory(config, registry, gateOn: true);

            var act = new Action(() => factory.Create(new Session { Mode = ClaudeMode.Plan },
                Ctx(tempDir, null, HarnessContract.OpenCodeV2)));

            act.Should().Throw<HarnessIncompatibleException>().WithMessage("*план*");
            open.Single().StartCount.Should().Be(0, "отказ до запуска: прогон не поднимался");

            var claudeAdapter = factory.Create(new Session { Mode = ClaudeMode.Plan }, Ctx(tempDir, null));
            claudeAdapter.Should().BeOfType<FallbackLlmSessionAdapter>();
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }

    // --- c3: конкурентность — FactoryRace с барьером и разными владельцами ---

    [Fact]
    public async Task FactoryRace_DvaVladelcaSBarrerom_SnimkiNeSmeivayutsya()
    {
        // Два конкурентных запуска разных владельцев через ОДИН реестр: барьер внутри
        // фабрик-двойников требует, чтобы оба вызова были одновременно (послеовательное
        // выполнение упирается в тайм-аут и краснеет). Каждый владелец обязан получить
        // СВОЙ снимок контекста и СВОЙ адаптер: FactoryRoute бессостоятелен.
        var tempDir = NewTempDir();
        try
        {
            var config = ConfigWithProviders(tempDir);
            var registry = new HarnessRegistry();
            var arrivedA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var arrivedB = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            QwenDouble? qwenSeen = null;
            OpenCodeDouble? openSeen = null;
            var barrierWaitA = false;
            var barrierWaitB = false;
            registry.Register(HarnessContract.QwenCode, (s, c, _) =>
            {
                arrivedA.TrySetResult();
                barrierWaitA = arrivedB.Task.Wait(TimeSpan.FromSeconds(5));
                qwenSeen = new QwenDouble(s, c);
                return qwenSeen;
            });
            registry.Register(HarnessContract.OpenCodeV2, (s, c, _) =>
            {
                arrivedB.TrySetResult();
                barrierWaitB = arrivedA.Task.Wait(TimeSpan.FromSeconds(5));
                openSeen = new OpenCodeDouble(s, c);
                return openSeen;
            });
            var factory = BuildFactory(config, registry, gateOn: true);

            const string ownerA = "owner-a-harness-race";
            const string ownerB = "owner-b-harness-race";
            var ctxA = Ctx(tempDir, ownerA, HarnessContract.QwenCode);
            var ctxB = Ctx(tempDir, ownerB, HarnessContract.OpenCodeV2);

            var results = await Task.WhenAll(
                Task.Run(() => factory.Create(new Session { Id = "race-a" }, ctxA)),
                Task.Run(() => factory.Create(new Session { Id = "race-b" }, ctxB)));

            barrierWaitA.Should().BeTrue("второй вызов обязан прибыть конкурентно (барьер)");
            barrierWaitB.Should().BeTrue();
            // Независимые снимки: каждый владелец получил СВОЙ контекст и СВОЙ адаптер.
            results[0].Should().BeSameAs(qwenSeen);
            results[1].Should().BeSameAs(openSeen);
            qwenSeen!.ReceivedContext.Should().BeSameAs(ctxA);
            openSeen!.ReceivedContext.Should().BeSameAs(ctxB);
            qwenSeen.ReceivedContext.OwnerId.Should().Be(ownerA);
            qwenSeen.ReceivedContext.HarnessKey.Should().Be(HarnessContract.QwenCode);
            openSeen.ReceivedContext.OwnerId.Should().Be(ownerB);
            openSeen.ReceivedContext.HarnessKey.Should().Be(HarnessContract.OpenCodeV2);
        }
        finally { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
    }
}