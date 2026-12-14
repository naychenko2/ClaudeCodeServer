using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Services;

// Фолбэк-декоратор адаптера (ADR «Порядок резолва модели…» §2–4): ротация подписок
// пула при ошибках доставки, цепочка провайдеров уровнем 2, пара «модель × подписка»
// не повторяется, потолок 5 подмен, неизвестная ошибка = без фолбэка, interrupt
// пользователя = без фолбэка, исчерпание = финальный сбой со следом пар.
public class FallbackLlmSessionAdapterTests
{
    private readonly List<ServerMessage> _downstream = [];

    // Фейковый внутренний адаптер: скрипты событий на каждую попытку хода
    private sealed class FakeInnerAdapter(Session info) : ILlmSessionAdapter
    {
        public Session Info { get; } = info;
        public Func<ServerMessage, Task>? Sink;
        public Queue<Action> Scripts { get; } = new();
        // (Provider, Model) на момент запуска каждой попытки
        public List<(string Provider, string? Model)> Attempts { get; } = [];
        public int Interrupts;

        public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude;
        public int CurrentTurnAgentDepth => 0;
        public bool CurrentTurnSuppressTasksExecute => false;
        public bool HasLiveTurn => false;
        public bool HasQueuedTurn => false;
        public bool OrchestrationActive => false;
        public bool HasPendingBg => false;
    public bool HasTrackedBg => false;
    public bool HasTrackedCommandBg => false;
        public bool IsContinuationInFlight => false;
        // Номер поданных прогонам ходов (калька ClaudeSession.SubmittedTurnSeq): растёт на
        // каждой подаче. Тесты, которым метка не нужна, эмитят ExitedMessage() с TurnSeq=0 —
        // адаптер трактует такое exited как своё (fail-open), поведение прежнее.
        public long SubmittedTurnSeq { get; private set; }

        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
        {
            SubmittedTurnSeq++;
            Attempts.Add((Info.Provider ?? "", Info.Model));
            if (Scripts.Count > 0) Scripts.Dequeue()();
            return Task.CompletedTask;
        }

        // В тестах обработчик (перехват фолбэка + коллектор) отрабатывает синхронно
        public void Emit(ServerMessage msg) => Sink?.Invoke(msg).GetAwaiter().GetResult();

        public Task StartAsync() => Task.CompletedTask;
        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        // Что CLI досылает при убийстве процесса (уборка прерванной ротацией попытки):
        // колбэк вызывается из того же места, что и настоящий kill — после решения о ротации
        public Action? OnInterrupt;
        public void Interrupt() { Interrupts++; OnInterrupt?.Invoke(); }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private static ClaudeSubscriptionPool BuildPool(params string[] keys)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var key in keys)
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    private static LlmProviderRegistry BuildProviders()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Пул с DisplayName у части подписок: ключ → имя (пустое имя — подписка без DisplayName,
    // в ленте остаётся ключ). Для проверки, что пользовательский текст показывает имя, а не ключ.
    private static ClaudeSubscriptionPool BuildPoolWithNames(params (string Key, string DisplayName)[] subs)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var (key, name) in subs)
        {
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
            if (!string.IsNullOrWhiteSpace(name))
                dict[$"ClaudeSubscriptions:{key}:DisplayName"] = name;
        }
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Провайдер с DisplayName и моделью — чтобы проверить, что в ленту идёт имя провайдера.
    private static LlmProviderRegistry BuildProviderWithName(string key, string displayName, string modelId)
    {
        var dict = new Dictionary<string, string?>
        {
            [$"LlmProviders:{key}:ApiKey"] = "sk-test",
            [$"LlmProviders:{key}:AnthropicBaseUrl"] = "https://api.example.com",
            [$"LlmProviders:{key}:DisplayName"] = displayName,
            [$"LlmProviders:{key}:Models:0:Id"] = modelId,
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // N сторонних провайдеров p1..pN с моделями m1..mN — цепочка шагов, у каждого свой
    // провайдер и нет пула подписок. Каждый шаг цепочки = одна попытка = одна подмена
    // (IsProviderSwitch), поэтому потолок подмен здесь проверяется переходами по цепочке,
    // а не бесплатными ротациями пула (волна 2: только IsProviderSwitch тратит потолок).
    private static LlmProviderRegistry BuildChainProviders(int count)
    {
        var dict = new Dictionary<string, string?>();
        for (var i = 1; i <= count; i++)
        {
            dict[$"LlmProviders:p{i}:ApiKey"] = $"sk-{i}";
            dict[$"LlmProviders:p{i}:AnthropicBaseUrl"] = $"https://p{i}.example.com";
            dict[$"LlmProviders:p{i}:Models:0:Id"] = $"m{i}";
        }
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    private static string[] ChainModels(int count) =>
        Enumerable.Range(1, count).Select(i => $"m{i}").ToArray();

    // Сторонние провайдеры с ЗАЯВЛЕННЫМ окном моделей (LlmModelConfig.ContextWindow) — для
    // проверки фильтра ёмкости цепочки: кандидат с окном меньше контекста хода отсеивается.
    private static LlmProviderRegistry BuildWindowProviders(params (string Key, string Model, int Window)[] specs)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var (key, model, window) in specs)
        {
            dict[$"LlmProviders:{key}:ApiKey"] = $"sk-{key}";
            dict[$"LlmProviders:{key}:AnthropicBaseUrl"] = $"https://{key}.example.com";
            dict[$"LlmProviders:{key}:Models:0:Id"] = model;
            dict[$"LlmProviders:{key}:Models:0:ContextWindow"] = window.ToString();
        }
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Эмит «Prompt is too long» одной попытки: текст ошибки (ErrorText → ContextOverflow) +
    // result со статусом 400. Как на проде: CLI шлёт is_error-текст ПЕРЕД result.
    private static void EmitOverflow(FakeInnerAdapter inner, string text = "Prompt is too long.")
    {
        inner.Emit(new ErrorMessage(text, ExpectResultFollows: true));
        inner.Emit(ApiError("400"));
    }

    private (FallbackLlmSessionAdapter Sut, FakeInnerAdapter Inner) BuildSut(
        ClaudeSubscriptionPool pool, LlmProviderRegistry? providers = null,
        string model = "sonnet", string provider = "acc-a",
        int? modelFallbackMax = null, string? ownerId = null,
        string[]? chain = null,
        Func<string?>? effectiveModel = null,
        ProviderHealthRegistry? health = null,
        Action? persist = null,
        ContextCapacityRegistry? capacity = null,
        Func<int>? lastContextTokens = null,
        Func<string, string, IReadOnlyList<string>?, int, bool, Task>? enqueueBypass = null,
        Action<string>? orchestrationDone = null,
        Func<string>? contextSource = null,
        ILogger? log = null,
        IEgressProbe? egress = null,
        TurnRunLog? turnRuns = null,
        ITurnEventBus? events = null,
        Func<TurnStartTimings>? startTimings = null,
        Func<(int Calls, long MsTotal)?>? drainTimings = null,
        Func<bool>? isChildTurn = null)
    {
        var session = new Session { Model = model, Provider = provider, OwnerId = ownerId };
        var inner = new FakeInnerAdapter(session);
        // Прокидываем отдельный экземпляр стора с заданным потолком: тестам нужно
        // явно зафиксировать то или иное значение, иначе они зависели бы от файла
        // data/model-fallback.json на хостовой машине. На каждый SUT — свежая
        // временная папка, чтобы значения не утекали между тестами.
        FallbackSettingsStore? store = null;
        if (modelFallbackMax is { } v)
        {
            store = new FallbackSettingsStore(BuildTempConfiguration(out _), log: null);
            Assert.Null(store.SetGlobal(v));
        }
        var sut = new FallbackLlmSessionAdapter(inner,
            // По умолчанию эффективная модель следует за session.Model (обновляется ApplyTarget).
            // Явный effectiveModel имитирует продовое EffectiveModel = Resolve(...) — НАМЕРЕНИЕ
            // хода, которое не следует за подменой на шаг цепочки стороннего провайдера
            // (инцидент 2026-08-07: повторы одной пары до потолка).
            effectiveModel ?? (() => session.Model),
            msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            pool, providers, Path.GetTempPath(), launcher: null, initialProfileRoot: null,
            fallbackSettings: store,
            effectiveChain: chain is null ? null : () => chain,
            health: health,
            log: log,
            persist: persist,
            capacity: capacity,
            lastContextTokens: lastContextTokens,
            enqueueBypass: enqueueBypass,
            orchestrationDone: orchestrationDone,
            contextSource: contextSource,
            egress: egress,
            events: events,
            startTimings: startTimings,
            drainTimings: drainTimings,
            // конструктор требует признак; тест без признака — не ребёнок
            isChildTurn: isChildTurn ?? (() => false),
            // Пауза повтора при лежащем канале — миллисекунды: ждать продовые 5 с в тесте нельзя
            egressRetryDelay: TimeSpan.FromMilliseconds(10));
        inner.Sink = sut.HandleMessageAsync;
        return (sut, inner);
    }

    // Конфиг с уникальным DataPath во временной папке (как в SpecialtyTemplatesServiceTests):
    // стор пишет файл рядом, и без изоляции по путям один тест протёк бы в другой.
    private static IConfiguration BuildTempConfiguration(out string tempDir)
    {
        tempDir = Path.Combine(Path.GetTempPath(), "ccs_fb_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        return new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(tempDir, "projects.json"),
            }).Build();
    }

    private static ResultMessage Success() => new("success", 100, 1, null, null);
    private static ResultMessage ApiError(string status) => new("success", 100, 1, null, null, ApiErrorStatus: status);

    // Потолок 30 с — страховка от зависания под нагрузкой шарда, а не проверяемая скорость
    private static async Task WaitForAsync(Func<bool> condition, string what, int timeoutMs = 30000)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (condition()) return;
            await Task.Delay(20);
        }
        throw new TimeoutException($"Не дождался: {what}");
    }

    private List<ServerMessage> Downstream()
    {
        lock (_downstream) return [.. _downstream];
    }

    // Паспорт собирается в finally адаптера из фабрики замеров (единственный источник — шина
    // turn/completed). Новый тест TS-20 держит проводку именно здесь: убрать присвоение
    // SpawnToFirstByteMs/McpServerCount (или FirstContentMs/Spawned) в finally — краснеет он.
    [Fact]
    public async Task ПаспортНесётЗамерПервогоБайтаИЧислоMcpСерверов()
    {
        var pool = BuildPool("acc-a");
        var bus = new TurnEventBus();
        TurnRunPassport? captured = null;
        bus.OnNotification<TurnCompleted>(e => { captured = e.Passport; return Task.CompletedTask; });
        var (sut, inner) = BuildSut(pool, events: bus, startTimings: () => new TurnStartTimings(
            QueueWaitMs: 12, PromptAssemblyMs: 800, SpawnToInitMs: 2500, InitToFirstEventMs: 100, SlowSections: null)
        { FirstContentMs = 400, Spawned = true, SpawnToFirstByteMs = 1900, McpServerCount = 36 });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => captured is not null, "turn/completed с паспортом");

        captured!.SpawnToFirstByteMs.Should().Be(1900, "замер от спавна до первого байта доезжает до паспорта");
        captured.McpServerCount.Should().Be(36, "число MCP-серверов собранного конфига хода доезжает до паспорта");
        captured.FirstContentMs.Should().Be(400, "проводка TS-19 цела");
        captured.Spawned.Should().BeTrue("явный факт спавна доезжает до паспорта");
    }

    // CP-M1: замер recall-memory проводится в паспорт хода в finally адаптера — тем же путём,
    // что остальные замеры старта. Убрать присвоение RecallMemoryMs в finally — краснеет он;
    // без фабрики замеров поле остаётся null (не 0).
    [Fact]
    public async Task ПаспортНесётRecallMemoryИзТайминговСтарта()
    {
        var pool = BuildPool("acc-a");
        var bus = new TurnEventBus();
        TurnRunPassport? captured = null;
        bus.OnNotification<TurnCompleted>(e => { captured = e.Passport; return Task.CompletedTask; });
        var (sut, inner) = BuildSut(pool, events: bus, startTimings: () =>
            new TurnStartTimings(null, null, null, null, null) { RecallMemoryMs = 640 });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => captured is not null, "turn/completed с паспортом");

        captured!.RecallMemoryMs.Should().Be(640, "замер подбора личной памяти доезжает до паспорта хода");

        // Вторая половина: без фабрики замеров — null, а не 0.
        var bus2 = new TurnEventBus();
        TurnRunPassport? plain = null;
        bus2.OnNotification<TurnCompleted>(e => { plain = e.Passport; return Task.CompletedTask; });
        var (sut2, inner2) = BuildSut(pool, events: bus2);
        inner2.Scripts.Enqueue(() => inner2.Emit(Success()));

        await sut2.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => plain is not null, "turn/completed без замеров");

        plain!.RecallMemoryMs.Should().BeNull("замеров нет — null, не 0");
    }

    // B2 (карточка 348c6d65): пара «что запросили × что ушло в --effort» едет в паспорт тем же
    // швом startTimings. Убрать присвоение EffortRequested/EffortApplied в finally — краснеет он;
    // без фабрики замеров оба поля null (не пустая строка), то есть «не замерено».
    [Fact]
    public async Task ПаспортНесётПаруУсилияИзТайминговСтарта()
    {
        var pool = BuildPool("acc-a");
        var bus = new TurnEventBus();
        TurnRunPassport? captured = null;
        bus.OnNotification<TurnCompleted>(e => { captured = e.Passport; return Task.CompletedTask; });
        var (sut, inner) = BuildSut(pool, events: bus, startTimings: () =>
            new TurnStartTimings(null, null, null, null, null)
            { EffortRequested = "xhigh", EffortApplied = "medium" });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => captured is not null, "turn/completed с паспортом");

        captured!.EffortRequested.Should().Be("xhigh", "сырое Session.Effort доезжает до паспорта");
        captured.EffortApplied.Should().Be("medium", "подменённое EffortFor значение доезжает до паспорта");
        captured.Attempts.Should().Be(1, "ход прошёл с первого раза — пара не подменяет счётчик попыток");

        // Вторая половина: без фабрики замеров — null, а не пустая строка.
        var bus2 = new TurnEventBus();
        TurnRunPassport? plain = null;
        bus2.OnNotification<TurnCompleted>(e => { plain = e.Passport; return Task.CompletedTask; });
        var (sut2, inner2) = BuildSut(pool, events: bus2);
        inner2.Scripts.Enqueue(() => inner2.Emit(Success()));

        await sut2.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => plain is not null, "turn/completed без замеров");

        plain!.EffortRequested.Should().BeNull("замеров нет — null");
        plain.EffortApplied.Should().BeNull("замеров нет — null");
    }

    // Дельта drain в паспорте (CP2-00, вердикт a2026082/M4): замыкание вызывается ОДИН раз на
    // паспорт (оно обнуляет счётчики — второй вызов вернул бы нули), null («ватчера не было»)
    // до паспорта НЕ подменяется нулём, а настоящий (0, 0) доезжает. Убрать присвоение
    // DrainCalls/DrainMsTotal в finally (или вернуть подмену ?? (0, 0) в фабрике) — краснеет он.
    [Fact]
    public async Task ПаспортНесётДельтуDrain_ИОтличаетНетВатчера()
    {
        var pool = BuildPool("acc-a");
        var bus = new TurnEventBus();
        TurnRunPassport? captured = null;
        bus.OnNotification<TurnCompleted>(e => { captured = e.Passport; return Task.CompletedTask; });
        // Счётчик вызовов: дельта снимается одним Invoke на паспорт
        var invokes = 0;
        var (sut, inner) = BuildSut(pool, events: bus,
            drainTimings: () => { invokes++; return (3, 42L); });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("ход с сабагентами");
        await WaitForAsync(() => captured is not null, "turn/completed с паспортом");

        captured!.DrainCalls.Should().Be(3, "дельта drain за ход доезжает до паспорта");
        captured.DrainMsTotal.Should().Be(42L);
        invokes.Should().Be(1, "замыкание с обнулением зовётся один раз на паспорт");

        // Вторая половина: настоящий ноль (ход был без drain'а) — доезжает как (0, 0)
        var bus2 = new TurnEventBus();
        TurnRunPassport? zeroPassport = null;
        bus2.OnNotification<TurnCompleted>(e => { zeroPassport = e.Passport; return Task.CompletedTask; });
        var (sut2, inner2) = BuildSut(pool, events: bus2, drainTimings: () => (0, 0L));
        inner2.Scripts.Enqueue(() => inner2.Emit(Success()));

        await sut2.SendMessageAsync("ход без drain'а");
        await WaitForAsync(() => zeroPassport is not null, "turn/completed с нулевой дельтой");

        zeroPassport!.DrainCalls.Should().Be(0, "настоящий ноль доезжает, не превращаясь в null");
        zeroPassport.DrainMsTotal.Should().Be(0L);

        // Третья половина: без фабрики («ватчера не было») — null в паспорте, а не (0, 0)
        var bus3 = new TurnEventBus();
        TurnRunPassport? plain = null;
        bus3.OnNotification<TurnCompleted>(e => { plain = e.Passport; return Task.CompletedTask; });
        var (sut3, inner3) = BuildSut(pool, events: bus3);
        inner3.Scripts.Enqueue(() => inner3.Emit(Success()));

        await sut3.SendMessageAsync("ход без ватчера");
        await WaitForAsync(() => plain is not null, "turn/completed без фабрики drain");

        plain!.DrainCalls.Should().BeNull("ватчера не было — null, не (0, 0)");
        plain.DrainMsTotal.Should().BeNull("ватчера не было — null, не (0, 0)");
    }

    [Fact]
    public async Task Ошибка429_РотацияПодписки_ПовторУспешен()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage("API Error: 429 rate limit", ExpectResultFollows: true));
            inner.Emit(ApiError("429"));
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[0].Provider.Should().Be("acc-a");
        inner.Attempts[1].Provider.Should().Be("acc-b");
        pool.IsExhausted("acc-a").Should().BeTrue("подписка с 429 помечается исчерпанной");
        pool.IsExhausted("acc-b").Should().BeFalse();
        // Смена подписки того же пула Claude (уровень 1) — ТИХО: без ProviderSwitchedMessage,
        // пользователь видит один ход. Маркер только при смене типа поставщика (уровень 2).
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success");
        // Ход — одно сообщение пользователя, сколько бы попыток ни было
        inner.Info.MessageCount.Should().Be(1);
    }

    // Детский ход: ротация пула внутри хода разрешена (решение Андрея, ADR-041: при лимите урок
    // на один ход отвечает соседним аккаунтом того же пула), но чат остаётся на закреплении:
    // после хода Provider возвращается исходной подписке, транскрипт копируется обратно в её
    // профиль. Взрослый ход на тех же условиях (тест выше) остаётся на новой подписке — для него
    // тихая ротация не откатывается (тест «ТихаяРотацияПула…»).
    [Fact]
    public async Task Ошибка429_ДетскийХод_РотацияПула_ПослеХодаВозвратНаЗакрепление()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_kidrot_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-kid-rot";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var accAFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-a", "projects", flat, csid + ".jsonl");
            var accBFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-b", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid, OwnerId = "kid" };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => true,
                effectiveChain: () => new[] { "sonnet" });
            inner.Sink = sut.HandleMessageAsync;
            // acc-a — 429 → тихая ротация на acc-b (копия acc-a→acc-b). acc-b — успех + ответ CLI.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(accBFile, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("помоги с уроком");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
            await WaitForAsync(() => !sut.FallbackTurnActive, "возврат на закрепление (restore в finally)");

            inner.Attempts.Should().HaveCount(2, "ротация пула ребёнку разрешена внутри хода");
            inner.Attempts[0].Provider.Should().Be("acc-a");
            inner.Attempts[1].Provider.Should().Be("acc-b", "следующая попытка идёт на соседнем аккаунте того же пула");
            pool.IsExhausted("acc-a").Should().BeTrue("подписка с 429 помечается исчерпанной");
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "ротация внутри одного пула — тихая, маркера в ленте нет");
            // Чат остаётся на закреплении: Provider возвращён, модель та же — отличие от взрослого хода.
            session.Provider.Should().Be("acc-a", "после хода ребёнок возвращается на закреплённый аккаунт");
            session.Model.Should().Be("sonnet");
            // Транскрипт в исходном профиле: свежий ответ скопирован обратно из acc-b в acc-a —
            // следующий ход на --resume найдёт его там.
            File.ReadAllText(accAFile).Should().Contain("QUESTION");
            File.ReadAllText(accAFile).Should().Contain("ANSWER",
                "после детского хода транскрипт возвращён в закреплённый профиль");
            File.ReadAllText(accBFile).Should().Contain("ANSWER");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // --- Проводка фабрики: признак ребёнка для адаптера (LlmSessionAdapterFactory, isChildTurn) ---

    // Тест выше подаёт () => true прямо в адаптер и не покрывает проводку фабрики
    // (isChildTurn: () => claudeSession.IsChildTurn). Здесь адаптер собран ФАБРИКОЙ:
    // внутренний — живой ClaudeSession, его CLI подменён скриптом, печатающим result с
    // api_error_status=429 (паттерн ClaudeSessionDiedEmptyRetryTests: эхо user-сообщения с
    // тем же uuid, затем result). Счётчик рядом со скриптом: ПЕРВЫЙ запуск печатает 429,
    // каждый следующий — успех. Пул из двух записей (HasExtra). Ожидание: второй запуск
    // (ротация пула ребёнку разрешена), финал — успех, провайдер чата возвращён на закрепление.
    // Мутация «снять || childTurn в finally» красит тест: провайдер остаёт на claude-2;
    // мутация «вернуть !childTurn в условие ротации» тоже красит: второй запуск не случается,
    // финал — ошибка.
    // Успешный result — с текстом в поле result: пустой result читается ClaudeSession как
    // «пустой ответ» (DiedEmpty-логика, метка numTurns=1 при пустом result), и на нагруженном
    // прогоне класса это добавляло флейк.
    //
    // Скрипт живёт и ПОСЛЕ result (второе чтение stdin), как настоящий CLI: если он выходит
    // в тот же миг, что печатает result, событие Exited от ОС иногда опережает чтение последней
    // строки stdout (под нагрузкой параллельных шардов) — попытка решается как ProcessGone,
    // поздний result проходит downstream уже после вердикта, и в потоке два ResultMessage
    // (флак быстрых тестов предгейта 21.11). Пока процесс жив, гонки нет: его убивает
    // уборка теста.
    private static string WriteChild429CliScript(string dir)
    {
        var errLine = """{"type":"result","subtype":"success","duration_ms":1,"num_turns":1,"result":"","is_error":true,"api_error_status":429}""";
        var okLine = """{"type":"result","subtype":"success","duration_ms":1,"num_turns":1,"result":"ok","is_error":false}""";
        string script;
        if (OperatingSystem.IsWindows())
        {
            // Эхо user-сообщения (как в sh-ветке и в ClaudeSessionDiedEmptyRetryTests): читаем
            // строку stdin, достаём uuid и печатаем эхо с isReplay. Без эха result считается чужим.
            var text = "@echo off\r\nsetlocal enabledelayedexpansion\r\n"
                + "set /p L=\r\n"
                + "set \"L=!L:\"=#!\"\r\n"
                + "for /f \"tokens=8 delims=#\" %%U in (\"!L!\") do set \"U=%%U\"\r\n"
                + "echo {\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"x\"},\"uuid\":\"!U!\",\"isReplay\":true}\r\n"
                + "if exist \"%~dp0turn.count\" (echo " + okLine + ") else (type nul>\"%~dp0turn.count\" & echo " + errLine + ")\r\n"
                // Держим процесс до уборки теста: EOF stdin — выход (см. комментарий к тесту)
                + "set \"L=\"\r\n:hold\r\nset /p L=\r\nif not \"!L!\"==\"\" goto hold\r\n";
            script = Path.Combine(dir, "fake-cli-429.cmd");
            File.WriteAllText(script, text, System.Text.Encoding.ASCII);
        }
        else
        {
            var text = "#!/bin/sh\n"
                + "read -r L\n"
                + "U=$(printf '%s' \"$L\" | sed 's/.*\"uuid\":\"\\([^\"]*\\)\".*/\\1/')\n"
                + "echo \"{\\\"type\\\":\\\"user\\\",\\\"message\\\":{\\\"role\\\":\\\"user\\\",\\\"content\\\":\\\"x\\\"},\\\"uuid\\\":\\\"$U\\\",\\\"isReplay\\\":true}\"\n"
                + "C=\"$(dirname \"$0\")/turn.count\"\n"
                + "if [ -f \"$C\" ]; then echo '" + okLine + "'; else : > \"$C\"; echo '" + errLine + "'; fi\n"
                // Живём после result, как настоящий CLI между ходами. Иначе мгновенная смерть
                // процесса под нагрузкой класса опережает дочитывание stdout: Exited раньше
                // котировок, попытка resolves'ится ProcessGone, и поздний result чужой попытки
                // добавляет гонку (флейк StartCount в прогоне класса).
                + "sleep 2\n";
            script = Path.Combine(dir, "fake-cli-429.sh");
            File.WriteAllText(script, text, System.Text.Encoding.ASCII);
        }
        return script;
    }

    // Фейковый CLI-запуск: считает старты (ротация подписки в живом потоке — это второй старт)
    private sealed class CountingCliLauncher(string scriptPath, List<Process> processes) : IProcessLauncher
    {
        private int _starts;
        public int StartCount => Volatile.Read(ref _starts);
        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public Process Start(ProcessSpec spec)
        {
            Interlocked.Increment(ref _starts);
            var process = LocalProcessRunner.Instance.Start(new ProcessSpec
            {
                FileName = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh",
                Args = OperatingSystem.IsWindows() ? ["/c", scriptPath] : [scriptPath],
                WorkingDirectory = spec.WorkingDirectory,
                ClearEnv = spec.ClearEnv,
                StdioEncoding = spec.StdioEncoding,
                EnableRaisingEvents = spec.EnableRaisingEvents,
                RedirectStdin = spec.RedirectStdin,
                Track = false, // тестовый процесс: в реестр боевых PID его не пишем
            });
            lock (processes) processes.Add(process);
            return process;
        }

        public int EstimateCommandLineLength(ProcessSpec spec) =>
            (spec.FileName ?? string.Empty).Length + spec.Args.Sum(TurnPromptAssembler.ArgCost);

        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
        }
    }

    [Fact]
    public async Task ПроводкаФабрики_ДетскийХодНа429_РотацияПула_ВозвратНаЗакрепление()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "ccs_fb_child429_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var script = WriteChild429CliScript(tempDir);
        var processes = new List<Process>();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tempDir, "projects.json"),
            // Маршрут ребёнка — запись пула с API-ключом (И2′); вторая запись — та, на которую
            // ушла бы ротация, не стой запрет: HasExtra=true.
            [$"{ClaudeSubscriptionPool.Section}:kids-api:ApiKey"] = "sk-ant-kids",
            [$"{ClaudeSubscriptionPool.Section}:claude-2:OAuthToken"] = "oauth-2",
        }).Build();
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection().Build());
        var pool = new ClaudeSubscriptionPool(config);
        var factory = new LlmSessionAdapterFactory(config, new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), providers, pool);
        var launcher = new CountingCliLauncher(script, processes);
        var context = new LlmSessionContext(
            RootPath: tempDir,
            OnMessage: msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            RawSystemPrompt: null, BuiltInSystemPrompt: ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null, TasksMcp: null,
            Launcher: launcher, ContentRootPath: tempDir, OwnerId: "kid",
            ChildPolicyProvider: () => new ChildPolicySnapshot("kid", new ChildProfile
            {
                Enabled = true, ProviderKey = "kids-api", Model = "sonnet",
                // Согласие профиля на маршрут (И2″, решение 26): без него ChildRoute refuse'ит
                // запуск — уроки не стартуют вовсе.
                RouteRiskAcknowledgedAt = DateTimeOffset.UtcNow,
                Subjects = [new ChildSubject
                {
                    Id = "math", Label = "Математика", Enabled = true,
                }],
            }, false));
        var session = new Session
        {
            OwnerId = "kid", PersonaId = "tutor-1", ChildSpace = "lessons", ChildSubject = "math",
            Provider = "kids-api", Model = "sonnet",
        };

        try
        {
            var sut = factory.Create(session, context);
            await sut.SendMessageAsync("помоги с уроком");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
            await WaitForAsync(() => !((FallbackLlmSessionAdapter)sut).FallbackTurnActive, "возврат на закрепление");

            launcher.StartCount.Should().Be(2,
                "первый аккаунт дал 429 — вторая попытка на соседнем аккаунте пула (ротация ребёнку разрешена)");
            session.Provider.Should().Be("kids-api",
                "после хода ребёнок возвращается на закреплённый аккаунт, а не остаётся на claude-2");
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "ротация внутри одного пула — тихая");
            Downstream().OfType<ResultMessage>().Should().ContainSingle()
                .Which.Subtype.Should().Be("success", "соседний аккаунт ответил — ход состоялся");
            await sut.DisposeAsync();
        }
        finally
        {
            foreach (var p in processes)
            {
                try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                ProcessTestCleanup.SafeDispose(p);
            }
            try { Directory.Delete(tempDir, recursive: true); } catch { /* уже удалён */ }
        }
    }

    // --- Возврат ребёнка на закрепление: конкурентность (Б1c, И2″ «чат остаётся на закреплении») ---

    // Два хода одного детского чата подряд. Второй доставлен ПОСЛЕ финального result первого —
    // в том самом окне между SettleAsync и finally, где обратный перенос транскрипта ещё идёт
    // (файл подмены держится exclusive-хендлом — та же картина, что с незакрытым durable-хвостом
    // CLI, инцидент 2026-08-10). Доставка уходит в requeue (EnqueueBypass) и стартует только
    // после конца оркестрации: второй ход видит закреплённые Provider/Model и транскрипт в
    // исходном профиле — restore завершён до освобождения слота хода (_turn снимается в finally
    // только после restore и переноса). Мутация «освободить слот до restore» красит замеры
    // insideDone: в момент сигнала оркестрации Provider ещё подменный, ANSWER ещё в acc-b.
    [Fact]
    public async Task ДетскийХод_ВторойХодВоВремяRestore_СтартуетНаЗакреплении_СТранскриптомВИсходномПрофиле()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_kid2turn_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        FileStream? held = null;
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-kid-2turn";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var accAFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-a", "projects", flat, csid + ".jsonl");
            var accBFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-b", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid, OwnerId = "kid" };
            var inner = new FakeInnerAdapter(session);
            var requeued = 0;
            string? providerAtDone = null, modelAtDone = null, transcriptAtStart = null;
            FallbackLlmSessionAdapter sut = null!;
            sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => true,
                effectiveChain: () => new[] { "sonnet" },
                // Серверная Pending в тесте — счётчик requeue: доставленный под активной
                // оркестацией ход не идёт в _inner, а ждёт конца оркестрации (production-путь).
                enqueueBypass: (id, text, paths, depth, sup) => { lock (_downstream) requeued++; return Task.CompletedTask; },
                // Сигнал конца оркестрации (drain Pending): состояние чата замеряется ровно здесь —
                // на старте второго хода, сразу после освобождения слота.
                orchestrationDone: id =>
                {
                    lock (_downstream)
                    {
                        providerAtDone = session.Provider;
                        modelAtDone = session.Model;
                        transcriptAtStart = File.ReadAllText(accAFile);
                    }
                    _ = sut.SendMessageAsync("второй урок");
                });
            inner.Sink = sut.HandleMessageAsync;
            // acc-a — 429 → тихая ротация на acc-b (копия acc-a→acc-b). acc-b — успех + ответ CLI,
            // и файл подмены держится exclusive-хендлом: обратный перенос в finally упрётся в
            // занятый файл и будет его ждать (бэкоф), окно restore открыто.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(accBFile, "\nANSWER");
                held = new FileStream(accBFile, FileMode.Open, FileAccess.Read, FileShare.None);
                inner.Emit(Success());
            });
            // Попытка второго хода — успех на закреплённой паре.
            inner.Scripts.Enqueue(() => inner.Emit(Success()));

            await sut.SendMessageAsync("первый урок");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result первого хода");

            // Доставка второго хода — в окно между SettleAsync и finally: оркестрация ещё держит
            // слот (обратный перенос ждёт освобождения файла). Ход обязан уйти в requeue, а не в _inner.
            await sut.SendMessageAsync("второй урок");
            lock (_downstream) requeued.Should().Be(1, "доставка под активной оркестрацией возвращается в серверную очередь");
            inner.Attempts.Should().HaveCount(2, "второй ход ждёт конца оркестрации и ещё не подавался");

            // Отпускаем файл подмены — обратный перенос доходит на ближайшем ретрае, restore
            // завершается, слот освобождается, requeued-ход стартует (внутри orchestrationDone).
            held!.Dispose();
            await WaitForAsync(() => inner.Attempts.Count >= 3, "старт второго хода после restore");

            providerAtDone.Should().Be("acc-a", "второй ход стартует на закреплённом провайдере, а не на подписке");
            modelAtDone.Should().Be("sonnet");
            transcriptAtStart.Should().Contain("QUESTION");
            transcriptAtStart.Should().Contain("ANSWER", "к старту второго хода транскрипт уже перенесён в исходный профиль");
            inner.Attempts[2].Should().Be(("acc-a", "sonnet"), "попытка второго хода идёт на закреплённой паре");
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        }
        finally
        {
            held?.Dispose();
            if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true);
        }
    }

    // Сбой переноса транскрипта при детском restore: файл подмены недоступен для чтения к моменту
    // обратного переноса (диск/занятый файл — та же природа, что в взрослом тесте «ПровалОбратного
    // Переноса»). Чат всё равно возвращается на закрепление, провал не роняет ход и не проходит
    // молча: Warning с id сессии в логе, наружу — штатный success без необработанного исключения.
    [Fact]
    public async Task ДетскийХод_ПровалПереносаПриRestore_ЗакреплениеВозвращено_ИсключениеНаружуНеИдёт()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_kidfail_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        // Механизм сбоя переноса — доступ к файлу (chmod), он же на Linux и на Windows
        // (File.SetAccessControl на NTFS); на других ОС тест не имеет смысла.
        if (!OperatingSystem.IsWindows() && !OperatingSystem.IsLinux()) return;
        string? accBFile = null;
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-kid-fail";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var accAFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-a", "projects", flat, csid + ".jsonl");
            accBFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-b", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid, OwnerId = "kid" };
            var inner = new FakeInnerAdapter(session);
            var spy = new SpyLogger();
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => true,
                effectiveChain: () => new[] { "sonnet" }, log: spy);
            inner.Sink = sut.HandleMessageAsync;
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(accBFile, "\nANSWER");
                // К моменту обратного переноса файл подмены недоступен для чтения: доступ к файлу
                // закрыт (chmod 000 / deny-all на NTFS) — сам open источника даёт IOException
                // (UnauthorizedAccessException), ретрай бьётся до потолка (8 с) и провал уходит
                // в TryMigrate как false с причиной.
                DenyFileAccess(accBFile);
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("помоги с уроком");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Ход не роняется: результат доставлен успехом, поля чата возвращены на закрепление —
            // несмотря на то, что транскрипт перенести не удалось.
            Downstream().OfType<ResultMessage>().Should().ContainSingle()
                .Which.Subtype.Should().Be("success");
            session.Provider.Should().Be("acc-a", "провал переноса не отменяет возврата на закрепление");
            session.Model.Should().Be("sonnet");
            // Провал не прошёл молча: Warning с id сессии и признаком обратного переноса.
            spy.Entries.Should().Contain(e => e.Level == LogLevel.Warning
                && e.Message.Contains("Обратный перенос") && e.Message.Contains(csid),
                "провал обратного переноса пишется в лог с id сессии");
        }
        finally
        {
            // Закрытый доступ к файлу мешает рекурсивному удалению — возвращаем права до чистки.
            if (accBFile is not null) { try { AllowFileAccess(accBFile); } catch { /* уже убрано */ } }
            if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true);
        }
    }

    // Доступ к файлу закрыт для всех (open даёт IOException) и снова открыт — для теста
    // «провал переноса при restore». На Linux — mode 000, на Windows — deny-all access rule.
    private static void DenyFileAccess(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            var fi = new FileInfo(path);
            var acl = fi.GetAccessControl();
            acl.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
                System.Security.Principal.WindowsIdentity.GetCurrent().Name,
                System.Security.AccessControl.FileSystemRights.FullControl,
                System.Security.AccessControl.AccessControlType.Deny));
            fi.SetAccessControl(acl);
        }
        else
        {
            File.SetUnixFileMode(path, UnixFileMode.None);
        }
    }

    private static void AllowFileAccess(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            var fi = new FileInfo(path);
            var acl = fi.GetAccessControl();
            acl.RemoveAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
                System.Security.Principal.WindowsIdentity.GetCurrent().Name,
                System.Security.AccessControl.FileSystemRights.FullControl,
                System.Security.AccessControl.AccessControlType.Deny));
            fi.SetAccessControl(acl);
        }
        else
        {
            File.SetUnixFileMode(path,
                UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
    }

    // Устаревший ответ: событие завершения хода (turn/completed) выходит ПОСЛЕ restore — его
    // подписчик (SessionManager пишет TurnRunLog; тест читает состояние чата в момент события)
    // не может застать подменённый Provider и переписать чат обратно на подмену. Паспорт при
    // этом несёт фактическую пару попытки (FinalProvider — куда ход реально дошёл) — диагностика
    // не путается с состоянием чата. Мутация «опубликовать конец хода до restore» красит
    // providerAtEvent: в момент события Provider ещё подменный.
    [Fact]
    public async Task ДетскийХод_СобытиеЗавершенияПослеRestore_НеВозвращаетЧатНаПодмену()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var bus = new TurnEventBus();
        string? providerAtEvent = null;
        TurnRunPassport? passport = null;
        var done = new ManualResetEventSlim();
        var (sut, inner) = BuildSut(pool, isChildTurn: () => true, events: bus);
        // Состояние чата в момент события — то, что видит подписчик (SessionManager по нему
        // писал бы TurnRunLog/персист): если бы событие шло до restore, здесь был бы «acc-b».
        bus.OnNotification<TurnCompleted>(e =>
        {
            providerAtEvent = inner.Info.Provider;
            passport = e.Passport;
            done.Set();
            return Task.CompletedTask;
        });
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("помоги с уроком");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        done.Wait(TimeSpan.FromSeconds(30)).Should().BeTrue("turn/completed дошёл до подписчика");

        providerAtEvent.Should().Be("acc-a",
            "в момент события завершения чат уже на закреплении — подписчик не может вернуть его на подмену");
        passport!.FinalProvider.Should().Be("acc-b",
            "паспорт хода остаётся диагностикой фактической пары: он берётся до restore");
    }

    // --- Окно 1M недоступно (блокер ревью волны 3) ---

    // Пул, где ни одна подписка не тянет 1M-окно: план 200K задан явно, чтобы тест не держался
    // на дефолте Supports1M=true.
    private static ClaudeSubscriptionPool BuildPoolWithout1M(params string[] keys)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var key in keys)
        {
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
            dict[$"ClaudeSubscriptions:{key}:Supports1M"] = "false";
        }
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Главный блокер: недоступность окна 1M — отказ ТЕКУЩЕЙ ПАРЫ, а не всего хода. Раньше
    // pre-flight обрывал ход до первой попытки, не дав цепочке ни шанса, хотя в ней стоит
    // модель стороннего провайдера с большим окном — она бы прошла.
    [Fact]
    public async Task Окно1MНедоступно_ХодИдётПоЦепочке_АНеПадает()
    {
        var pool = BuildPoolWithout1M("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "opus[1m]", provider: "acc-a",
            chain: ["opus[1m]", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // шаг 2 отвечает с первой попытки

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle("на заведомо неспособной паре попытку не тратим");
        inner.Attempts[0].Should().Be(("deepseek", "deepseek-chat"), "старт сразу на шаге цепочки");
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty("ход состоялся — красной карточки быть не должно");
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Label.Should().Contain("окно 1M");
    }

    // Обратная сторона: текст про 1M человек видит только тогда, когда подхватить ход было
    // некому — цепочки нет вовсе (или в ней нет ни одного шага, способного взять окно).
    [Fact]
    public async Task Окно1MНедоступно_ЦепочкиНет_ЧестныйОтказСТекстомПро1M()
    {
        var pool = BuildPoolWithout1M("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "opus[1m]", provider: "acc-a",
            chain: ["opus[1m]"]);

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().BeEmpty("ход не стартует: способной пары нет ни у одного шага");
        Downstream().OfType<ErrorMessage>().Should().ContainSingle()
            .Which.Text.Should().Be(TurnFailureText.Window1MUnavailable);
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("error");
    }

    // Все шаги цепочки просят то же недоступное окно — подхватить некому, и отказ честный:
    // «остальные модели цепочки тоже не подошли» из текста относится ровно к этому случаю.
    [Fact]
    public async Task Окно1MНедоступно_ВсеШагиЦепочкиПросят1M_ЧестныйОтказ()
    {
        var pool = BuildPoolWithout1M("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "opus[1m]", provider: "acc-a",
            chain: ["opus[1m]", "sonnet[1m]"]);

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().BeEmpty();
        Downstream().OfType<ErrorMessage>().Should().ContainSingle()
            .Which.Text.Should().Be(TurnFailureText.Window1MUnavailable);
    }

    // Блокер 2, вид со стороны хода: одна пометка «пара недоступна» на единственной 1M-подписке
    // не имеет права закрывать окно всем. Ход обязан стартовать (и упасть уже по факту, если
    // модель и правда недоступна), а не отказать до попытки текстом про 1M.
    [Fact]
    public async Task ПометкаПарыНа1M_ОкноНеЗакрыто_ХодСтартует()
    {
        var pool = BuildPool("acc-a");   // единственная подписка, план тянет 1M
        pool.MarkModelUnavailable("acc-a", "opus[1m]", FallbackErrorClass.ModelNoAccess);
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "opus[1m]", provider: "acc-a",
            chain: ["opus[1m]"]);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle("пометка режет пару в выборе кандидата, а не окно у инстанса");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success");
        pool.IsModelUnavailable("acc-a", "opus[1m]").Should().BeFalse("успешный ход снял пометку пары");
    }

    [Fact]
    public async Task НеизвестнаяОшибка_ФолбэкНеЗапускается()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("418")));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result");

        inner.Attempts.Should().ContainSingle("неизвестная ошибка — fail-closed, без повтора");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.ApiErrorStatus.Should().Be("418");
        pool.IsExhausted("acc-a").Should().BeFalse("не лимитный класс — подписка не помечается");
    }

    // Признак «отказ по модели, а не исчерпание окна» — ТОЛЬКО текст ошибки хода (доводка
    // волны 1а). По полям rate_limit_event он не распознаётся: overageDisabledReason приходит
    // и на настоящем исчерпании окна у аккаунта с выключенным перерасходом, и признак по нему
    // глушил бы MarkExhausted всегда. Здесь — сцепка целиком: «requires usage credits» →
    // ModelOutOfCredits → помечена ПАРА (подписка × модель) + взведено подавление, а сама
    // подписка исчерпанной НЕ помечена (её Sonnet/Opus остаются в ротации).
    [Fact]
    public async Task ОтказПоКредитамМодели_ПомеченаПара_ПодпискаЖива_ПодавлениеВзведено()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, model: "fable");
        inner.Scripts.Enqueue(() =>
        {
            // Формулировка CLI: она же приезжает вместе с rate_limit_event status=rejected,
            // из-за которого волна 1 ложно ставила RateLimit до разбора текста.
            inner.Emit(new ErrorMessage("Fable requires usage credits. Switch to another model.",
                ExpectResultFollows: true));
            inner.Emit(ApiError("429"));
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        pool.IsExhausted("acc-a").Should().BeFalse("кончились кредиты МОДЕЛИ — это не лимит подписки");
        pool.IsModelUnavailable("acc-a", "fable").Should().BeTrue("помечена пара, а не подписка");
        pool.HadRecentModelRejection().Should()
            .BeTrue("поздний rate_limit_event этой же попытки не должен пометить подписку исчерпанной");
    }

    [Fact]
    public async Task ОбрывПотока_ПослеПервогоТокена_ПерезапускНаДругойПодписке()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new TextDeltaMessage("начал отвечать и"));   // поток оборвался посреди ответа
            inner.Emit(new ExitedMessage());                       // процесс умер без result
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2, "обрыв stream — ошибка доставки, ход перезапускается");
        inner.Attempts[1].Provider.Should().Be("acc-b");
        pool.IsExhausted("acc-a").Should().BeFalse("обрыв — не квота аккаунта, подписка не банится");
    }

    [Fact]
    public async Task InterruptПользователя_ФолбэкНеЗапускается()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            sut.Interrupt();                       // пользователь нажал «Стоп»
            inner.Emit(new ExitedMessage());       // процесс убит interrupt'ом
        });

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "exited");

        inner.Attempts.Should().ContainSingle("остановка пользователем — не ошибка доставки");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task ИсчерпаниеЦепочки_ФинальныйСбойСоСледомПар()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2);
        // Финал — ошибочный result: существующий путь TaskExecutionService пометит
        // задачу исполнителя сбоем и уведомит постановщика
        var final = Downstream().OfType<ResultMessage>().Should().ContainSingle().Subject;
        final.Subtype.Should().Be("error");
        var error = Downstream().OfType<ErrorMessage>().Should().ContainSingle().Subject;
        error.Text.Should().Contain("Ни одна из доступных моделей не ответила");
        // У подписок пула без DisplayName имя пустое — фолбэк «Аккаунт Claude», сырые
        // ключи acc-a/acc-b в пользовательский текст не попадают
        error.Text.Should().Contain("Аккаунт Claude");
        error.Text.Should().NotContain("acc-a").And.NotContain("acc-b");
        error.Text.Should().Contain("слишком много запросов", "429 → RateLimit → человекочитаемая причина");
        error.Text.Should().Contain("Попробуйте позже или выберите другую модель в настройках чата.");
    }

    // Инцидент 2026-10-26: на «acc-b» × opus висела пометка пары от отказа в ЧУЖОМ чате, а
    // «acc-a» упёрся в лимит. Без цепочки ход падал сразу, хотя acc-b тянула модель: пометка —
    // наблюдение, и последним шансом уровня 1 живая помеченная пара всё же пробуется.
    [Fact]
    public async Task ЛимитПодписки_СоседняяСПометкойПары_ПробуетсяПоследнимШансом()
    {
        var pool = BuildPool("acc-a", "acc-b");
        pool.MarkModelUnavailable("acc-b", "opus", FallbackErrorClass.ModelNoAccess);
        var (sut, inner) = BuildSut(pool, model: "opus", provider: "acc-a", chain: ["opus"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Provider.Should().Be("acc-b");
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success");
        pool.IsModelUnavailable("acc-b", "opus").Should().BeFalse("успешный ход снял пометку пары");
    }

    // Волна 2: потолок подмен тратится только на смену ТИПА поставщика (шаг цепочки), а
    // ротации подписок пула бесплатны. Поэтому потолок проверяется на цепочке сторонних
    // провайдеров (каждый шаг — отдельная подмена), а не на ротациях пула.
    [Fact]
    public async Task ПотолокПятьПодмен_ШестаяПопыткаНеЗапускается()
    {
        var providers = BuildChainProviders(7);
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "m1", provider: "p1",
            chain: ChainModels(7), modelFallbackMax: 5);
        for (var i = 0; i < 7; i++)
            inner.Scripts.Enqueue(() => inner.Emit(new ExitedMessage()));   // обрыв — не помечает пул

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(6, "1 стартовая + максимум 5 подмен (переходов по цепочке)");
        inner.Attempts.Select(a => a.Provider).Distinct().Should().HaveCount(6,
            "пара «модель × подписка» пробуется не более одного раза");
        // Каждый переход по цепочке — маркер; 5 переходов до упора в потолок
        Downstream().OfType<ProviderSwitchedMessage>().Should().HaveCount(5);
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("error");
    }

    [Fact]
    public async Task ПотолокНеЗадан_ДефолтЧетыреПодмены()
    {
        // Без стора (modelFallbackMax = null) потолок — дефолт 4 (FallbackSettingsStore.DefaultMaxSubstitutions).
        // Цепочка из 6 сторонних шагов, но больше 5 попыток (1 стартовая + 4 подмены) не пройдёт.
        var providers = BuildChainProviders(6);
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "m1", provider: "p1",
            chain: ChainModels(6));
        for (var i = 0; i < 6; i++)
            inner.Scripts.Enqueue(() => inner.Emit(new ExitedMessage()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(5, "1 стартовая + максимум 4 подмены по дефолту");
        Downstream().OfType<ProviderSwitchedMessage>().Should().HaveCount(4);
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("error");
        Downstream().OfType<ErrorMessage>().Should().ContainSingle()
            .Which.Text.Should().Contain("Ни одна из доступных моделей не ответила");
    }

    [Fact]
    public async Task ВнеДиапазона_КлампитсяКДефолту()
    {
        // Потолок 99 в файле выходит за жёсткий 1..5 — стор отвергает значение (валидация),
        // global остаётся null, и читается дефолт 4. Иначе жёсткий потолок ADR был бы обойдён.
        var providers = BuildChainProviders(6);
        var chain = ChainModels(6);
        var pool = BuildPool("acc-a");
        var store = new FallbackSettingsStore(BuildTempConfiguration(out _));
        Assert.Equal("Потолок подмен должен быть в диапазоне 1..5", store.SetGlobal(99));
        var session = new Session { Model = "m1", Provider = "p1", OwnerId = null };
        var inner = new FakeInnerAdapter(session);
        var sut = new FallbackLlmSessionAdapter(inner,
            () => session.Model,
            msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            pool, providers, Path.GetTempPath(), launcher: null, initialProfileRoot: null,
            isChildTurn: () => false,
            fallbackSettings: store,
            effectiveChain: () => chain);
        inner.Sink = sut.HandleMessageAsync;
        for (var i = 0; i < 6; i++)
            inner.Scripts.Enqueue(() => inner.Emit(new ExitedMessage()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(5, "99 отвергнут валидацией → global=null → дефолт 4 → 1 + 4 подмены");
    }

    [Fact]
    public async Task ЛичныйПотолокВладельцаБьётГлобальный()
    {
        // Глобально потолок 1, лично у владельца — 5. per-owner слой перебивает глобальный.
        var providers = BuildChainProviders(7);
        var chain = ChainModels(7);
        var pool = BuildPool("acc-a");
        var store = new FallbackSettingsStore(BuildTempConfiguration(out _));
        Assert.Null(store.SetGlobal(1));
        Assert.Null(store.SetOwner("owner-x", 5));
        var session = new Session { Model = "m1", Provider = "p1", OwnerId = "owner-x" };
        var inner = new FakeInnerAdapter(session);
        var sut = new FallbackLlmSessionAdapter(inner,
            () => session.Model,
            msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            pool, providers, Path.GetTempPath(), launcher: null, initialProfileRoot: null,
            isChildTurn: () => false,
            fallbackSettings: store,
            effectiveChain: () => chain);
        inner.Sink = sut.HandleMessageAsync;
        for (var i = 0; i < 7; i++)
            inner.Scripts.Enqueue(() => inner.Emit(new ExitedMessage()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(6, "per-owner 5 перебивает глобальный 1 → 1 + 5 подмен");
    }

    [Fact]
    public async Task ДругойВладелецНеВидитЛичныйПотолок()
    {
        // Личный потолок owner-x — 1, у другого владельца должна быть глобальная 5.
        // per-owner изоляция: значения одного владельца не должны просачиваться к другому.
        var providers = BuildChainProviders(7);
        var chain = ChainModels(7);
        var pool = BuildPool("acc-a");
        var store = new FallbackSettingsStore(BuildTempConfiguration(out _));
        Assert.Null(store.SetGlobal(5));
        Assert.Null(store.SetOwner("owner-x", 1));
        var session = new Session { Model = "m1", Provider = "p1", OwnerId = "owner-y" };
        var inner = new FakeInnerAdapter(session);
        var sut = new FallbackLlmSessionAdapter(inner,
            () => session.Model,
            msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            pool, providers, Path.GetTempPath(), launcher: null, initialProfileRoot: null,
            isChildTurn: () => false,
            fallbackSettings: store,
            effectiveChain: () => chain);
        inner.Sink = sut.HandleMessageAsync;
        for (var i = 0; i < 7; i++)
            inner.Scripts.Enqueue(() => inner.Emit(new ExitedMessage()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(6,
            "owner-y не имеет своей записи → global=5 → 1 + 5 подмен");
    }

    // Волна 2: ротации подписок того же пула бесплатны — потолок подмен на них не тратится.
    // Пул из 3 подписок, потолок 1, цепочка [sonnet, deepseek-chat]. Все три sonnet-подписки
    // перепробуются (ротации, бесплатно), и лишь переход к deepseek тратит единственную
    // подмену. Если бы ротации считались, после acc-b (sub=1>=1) ход упал бы, и acc-c/deepseek
    // не позвались бы — а они зовутся.
    [Fact]
    public async Task РотацияПулаБесплатна_ПотолокТолькоНаШагЦепочки()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a", "acc-b", "acc-c");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"], modelFallbackMax: 1);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a — исчерпан → ротация acc-b (бесплатно)
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-b — исчерпан → ротация acc-c (бесплатно)
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-c — исчерпан → шаг цепочки deepseek (sub=1)
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // deepseek — substitutions=1>=1 → финал

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // 4 попытки: 3 бесплатных ротации пула + 1 платный переход к deepseek.
        inner.Attempts.Should().HaveCount(4);
        inner.Attempts[3].Should().Be(("deepseek", "deepseek-chat"), "единственная подмена — шаг цепочки");
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle();
    }

    // --- Цепочка пресета (ADR-007 §4, §8) ---

    [Fact]
    public async Task Цепочка_СбойШага1_ИдётНаШаг2()
    {
        // §8: ход с цепочкой при ошибке перезапускается на модели ВТОРОГО шага, а не на
        // модели-эквиваленте автоподбора. Цепочка: sonnet (нативный claude) → deepseek-chat.
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "sonnet",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // шаг 1 (sonnet, acc-a) — сбой
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // шаг 2 (deepseek-chat) — успех

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        // restore модели выполняется в finally — после выпускания result. Ждём полного
        // завершения оркестрации, иначе Info читается до восстановления.
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[0].Should().Be(("acc-a", "sonnet"));
        inner.Attempts[1].Should().Be(("deepseek", "deepseek-chat"), "шаг 2 цепочки, а не автоподбор");
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Label.Should().Contain("Цепочка пресета");
        // Волна 2: подмена не персистится — после хода модель чата восстановлена в исходную.
        inner.Info.Model.Should().Be("sonnet");
    }

    [Fact]
    public async Task ЦепочкаИсчерпана_АвтоподборНеСрабатывает()
    {
        // §8: при цепочке автоподбор выключен — исчерпание цепочки = финальный сбой,
        // к сторонним провайдерам сами не уходим (уровень 2 не работает).
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
            ["LlmProviders:glm:ApiKey"] = "sk-glm",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com",
            ["LlmProviders:glm:Models:0:Id"] = "glm-4",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "deepseek-chat"]);
        // Все попытки — 429 (шаг 1 sonnet × acc-a, шаг 2 deepseek-chat)
        for (var i = 0; i < 5; i++)
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Ровно две попытки — цепочка исчерпана, к glm (автоподбор) НЕ ушли
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts.Should().NotContain(p => p.Provider == "glm",
            "автоподбор при цепочке выключен");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // Регресс-страховка дефекта be684c7b (этап 4): при исчерпании цепочки FailExhaustedAsync
    // шлёт наружу ErrorMessage("ни одна модель не ответила") и следом ResultMessage. Парный
    // result опирается на SkipNextTeamTurnEnd в SessionManager — флаг взводится ТОЛЬКО на
    // ErrorMessage{ExpectResultFollows: true}. Без него оба сообщения независимо дёргают
    // HandleTeamTurnEndAsync, и в командном чате штаб разбирает ход дважды (второй раз по
    // пустому turnText). Существующая пара ErrorMessage{ExpectResultFollows:true}+Result
    // уже проверена в SessionManagerTests; здесь — что FailExhaustedAsync отправляет свой
    // вердикт-ошибку именно с этим флагом.
    [Fact]
    public async Task ЦепочкаИсчерпана_ErrorMessageВердиктаИдётСExpectResultFollows()
    {
        var providers = BuildProviders();
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "deepseek-chat"]);
        for (var i = 0; i < 5; i++)
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Вердикт-ошибка «ни одна модель не ответила» обязана нести флаг ExpectResultFollows:
        // иначе SessionManager не взведёт SkipNextTeamTurnEnd, и парный result ниже пройдёт
        // через разбор хода штабом второй раз (дефект be684c7b).
        Downstream().OfType<ErrorMessage>()
            .Should().ContainSingle(e => e.ExpectResultFollows,
                "вердикт исчерпания идёт В ПАРЕ с финальным result — SessionManager должен "
                + "взвести SkipNextTeamTurnEnd на ошибке и пропустить разбор по result");
        // Сама пара: после такой ErrorMessage всегда идёт result с subtype=error.
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // Репро инцидента 2026-08-08 (волны 1+2): чат с замороженной opus (нативный claude), цепочка
    // пресета «Основной — Сильный»: opus → kimi-k3 → glm-5.2. Обе подписки Claude исчерпаны —
    // ход уходит на kimi-k3 (шаг 2 цепочки) одним маркером «Цепочка пресета: шаг 2», а не в
    // алфавитный автоподбор alibabacloud/qwen. Провайдеры вне цепочки не зовутся вовсе.
    [Fact]
    public async Task РепроИнцидента_ОбеПодпискиClaudeМертвы_ИдёмНаШагЦепочки()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:kimi:ApiKey"] = "sk-kimi",
            ["LlmProviders:kimi:AnthropicBaseUrl"] = "https://kimi.example.com",
            ["LlmProviders:kimi:Models:0:Id"] = "kimi-k3",
            // Сторонний провайдер ВНЕ цепочки — автоподбор не должен к нему уйти
            ["LlmProviders:alibabacloud:ApiKey"] = "sk-ali",
            ["LlmProviders:alibabacloud:AnthropicBaseUrl"] = "https://ali.example.com",
            ["LlmProviders:alibabacloud:Models:0:Id"] = "qwen-max",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("claude", "claude-2");   // обе подписки пула Claude
        var (sut, inner) = BuildSut(pool, providers, model: "opus", provider: "claude",
            chain: ["opus", "kimi-k3", "glm-5.2"], effectiveModel: () => "opus");
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // claude × opus — исчерпан
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // claude-2 × opus — исчерпан
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // kimi-k3 (шаг 2) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Две попытки opus (ротация подписок пула, бесплатно) → шаг 2 цепочки kimi-k3.
        // alibabacloud/qwen (автоподбор) НЕ зовётся — автоподбора больше нет.
        inner.Attempts.Should().HaveCount(3);
        inner.Attempts[0].Should().Be(("claude", "opus"));
        inner.Attempts[1].Should().Be(("claude-2", "opus"), "уровень 1: ротация подписок пула");
        inner.Attempts[2].Should().Be(("kimi", "kimi-k3"), "шаг 2 цепочки, а не автоподбор");
        inner.Attempts.Should().NotContain(p => p.Provider == "alibabacloud",
            "автоподбор удалён: провайдеры вне цепочки не зовутся");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Label.Should().Contain("Цепочка пресета: шаг 2");
        marker.Provider.Should().Be("kimi");
    }

    [Fact]
    public async Task RateLimitRejected_СнимаетСПаузыИРотирует()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
            inner.Emit(new RateLimitMessage("five_hour", ResetsAt: null, Status: "rejected")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Interrupts.Should().Be(1, "ход, вставший на паузу до сброса окна, снимается interrupt'ом");
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Provider.Should().Be("acc-b");
        pool.IsExhausted("acc-a").Should().BeTrue();
    }

    // Пул с записью ДВУМЯ ключами (SUB-2KEY, уровень 0): у первой — резервный API-ключ
    // поверх OAuth, остальные — обычные подписки одного пула (кандидаты ротации, если
    // уровень 0 выключен). Ключи — плейсхолдеры, не секреты.
    private static ClaudeSubscriptionPool BuildPoolTwoKey(string fallbackKey, params string[] plainKeys)
    {
        var dict = new Dictionary<string, string?>
        {
            [$"ClaudeSubscriptions:{fallbackKey}:OAuthToken"] = $"token-{fallbackKey}",
            [$"ClaudeSubscriptions:{fallbackKey}:FallbackApiKey"] = $"sk-ant-fallback-{fallbackKey}",
        };
        foreach (var key in plainKeys)
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Ядро фичи (обязательный пункт 1 ревью b5ef6e28): отказ RateLimit на OAuth-маршруте
    // записи с FallbackApiKey — следующая попытка на ТОМ ЖЕ ключе, по API-маршруту:
    // тот же профиль (транскрипт не переносится, история на месте), без ротации на другую
    // подписку и без маркера в ленте (IsProviderSwitch=false). Мутация «блок уровня 0
    // выключен» краснит этот тест: ход уходит на ротацию в acc-b.
    [Fact]
    public async Task Уровень0_RateLimitНаOAuth_ПродолжаетТемЖеКлючомПоApiМаршруту()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_level0_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPoolTwoKey("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-level0";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var accAFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-a", "projects", flat, csid + ".jsonl");
            var accBFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-b", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet" });
            inner.Sink = sut.HandleMessageAsync;
            // acc-a × OAuth — 429 (исчерпание окна). Уровень 0: следующая попытка — тот же
            // acc-a по API-маршруту; ответ CLI ложится В ТОТ ЖЕ профиль sub-acc-a.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(accAFile, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Следующая попытка — на том же ключе: без ротации на acc-b (уровень 0 выше уровня 1)
            inner.Attempts.Should().HaveCount(2);
            inner.Attempts[0].Should().Be(("acc-a", "sonnet"));
            inner.Attempts[1].Should().Be(("acc-a", "sonnet"),
                "уровень 0: следующая попытка на том же ключе по API-маршруту, а не ротация на acc-b");
            session.Provider.Should().Be("acc-a", "чат остаётся на своей подписке");
            session.Model.Should().Be("sonnet", "смена маршрута моделью не лечится и модель не меняет");
            // Маршрут действительно перевёлся в Api, креденшалы следующей попытки — резервный ключ
            pool.IsExhausted("acc-a").Should().BeTrue("отказ лимита пометил OAuth-маршрут записи");
            pool.ResolveRoute("acc-a").Should().Be(ClaudeSubRoute.Api);
            var auth = pool.ResolveAuth("acc-a")!;
            auth.Route.Should().Be(ClaudeSubRoute.Api);
            auth.ApiKey.Should().Be("sk-ant-fallback-acc-a");
            auth.OAuthToken.Should().BeEmpty("OAuth-токен в env API-маршрута не кладётся");
            // Смена маршрута тиха: маркера в ленте нет (IsProviderSwitch=false)
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "смена маршрута того же ключа не тип поставщика — маркер не показывается");
            // Транскрипт не переносился: копия в профиле acc-b не появилась, история в acc-a на месте
            File.Exists(accBFile).Should().BeFalse(
                "уровень 0 не переносит транскрипт — профиль тот же, переносить нечего");
            File.ReadAllText(accAFile).Should().Contain("ANSWER",
                "свежий ответ лёг в тот же профиль sub-acc-a — история чата на месте");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Тот же уровень 0 для auth-отказа (401): OAuth-маршрут помечен auth-dead, следующая
    // попытка — на том же ключе по API-маршруту. Мутация «блок уровня 0 выключен» краснит
    // этот тест: уровень 1 auth-dead-подписки пропускает, ход уходит по цепочке/финалу.
    [Fact]
    public async Task Уровень0_AuthFailureНаOAuth_ПродолжаетТемЖеКлючомПоApiМаршруту()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_level0_auth_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPoolTwoKey("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-level0-auth";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var accAFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-a", "projects", flat, csid + ".jsonl");
            var accBFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-b", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet" });
            inner.Sink = sut.HandleMessageAsync;
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("401")));   // acc-a × OAuth — auth-отказ
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(accAFile, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            inner.Attempts.Should().HaveCount(2);
            inner.Attempts[1].Should().Be(("acc-a", "sonnet"),
                "auth-отказ на OAuth-маршруте — тоже уровень 0: тот же ключ, API-маршрут");
            session.Provider.Should().Be("acc-a");
            pool.IsAuthDead("acc-a").Should().BeTrue("auth-отказ пометил OAuth-маршрут записи негодным");
            pool.ResolveRoute("acc-a").Should().Be(ClaudeSubRoute.Api,
                "резервный API-ключ жив — маршрут записи перевёлся в Api");
            var auth = pool.ResolveAuth("acc-a")!;
            auth.Route.Should().Be(ClaudeSubRoute.Api);
            auth.ApiKey.Should().Be("sk-ant-fallback-acc-a");
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "смена маршрута тиха — маркер не показывается");
            File.Exists(accBFile).Should().BeFalse("транскрипт не переносился — профиль тот же");
            File.ReadAllText(accAFile).Should().Contain("ANSWER");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Отказ хода на мёртвом маршруте записи (SUB-2KEY, находка 3 ревью 59eb0e06): раньше
    // отказ уходил как неизвестный класс (None → fail-closed), и чат, закреплённый на
    // исчерпанной подписке, вместо переезда на живую соседнюю получал отказ. Теперь —
    // класс RouteDead (маркер в Details ставит ClaudeSession), ротация уровня 1 уводит
    // ход на соседа тихо. Мутация «проверка маркера в классификаторе убрана» краснит
    // этот тест: попытка одна, ход завершается честным отказом вместо ротации.
    [Fact]
    public async Task ОтказМёртвогоМаршрута_РотируетНаЖивуюСоседнююПодписку()
    {
        var pool = BuildPoolTwoKey("acc-a", "acc-b");
        // Оба маршрута acc-a мертвы: OAuth-окно исчерпано и API-маршрут записи — на лимите.
        // ResolveAuth(acc-a) == null — ClaudeSession отказал бы ход до запуска CLI.
        pool.MarkExhausted("acc-a", DateTime.UtcNow.AddHours(2));
        pool.MarkApiExhausted("acc-a", DateTime.UtcNow.AddHours(1));
        pool.ResolveAuth("acc-a").Should().BeNull("предусловие: маршрут записи мёртв");

        var (sut, inner) = BuildSut(pool);
        // Отказ как его шлёт ClaudeSession: Text — человеческий, Details — с маркером.
        var refusalText = TurnFailureText.SubscriptionRouteDead("acc-a");
        inner.Scripts.Enqueue(() => inner.Emit(new ErrorMessage(refusalText,
            Details: TurnErrorClassifier.SubscriptionRouteDeadMarker + refusalText)));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Ротация уровня 1: ход ушёл на живую соседнюю подписку (в master тот же сценарий
        // с 429 переезжал тихо — поведение восстановлено).
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[0].Should().Be(("acc-a", "sonnet"));
        inner.Attempts[1].Should().Be(("acc-b", "sonnet"),
            "класс RouteDead — фолбэковый: ротация на живую соседнюю подписку пула");
        inner.Info.Provider.Should().Be("acc-b",
            "чат остаётся на аккаунте, где ход реально прошёл (тихая ротация, как при 429)");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
            "ротация подписок одного пула тиха — маркер не показывается");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty(
            "погашенный отказ провальной попытки в ленту не уходит — ход состоялся на соседе");
        var result = Downstream().OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("success");
    }

    // Единственная подписка пула с мёртвым маршрутом — соседа ротировать некуда: честный
    // отказ в ленту (тот же текст SubscriptionRouteDead, с ключом записи) и error-финал,
    // без маркера и без единой второй попытки.
    [Fact]
    public async Task ОтказМёртвогоМаршрута_ЕдинственнаяПодписка_ЧестныйОтказ()
    {
        var pool = BuildPoolTwoKey("acc-a");
        pool.MarkExhausted("acc-a", DateTime.UtcNow.AddHours(2));
        pool.MarkApiExhausted("acc-a", DateTime.UtcNow.AddHours(1));
        pool.ResolveAuth("acc-a").Should().BeNull("предусловие: маршрут записи мёртв");

        var (sut, inner) = BuildSut(pool);
        var refusalText = TurnFailureText.SubscriptionRouteDead("acc-a");
        inner.Scripts.Enqueue(() => inner.Emit(new ErrorMessage(refusalText,
            Details: TurnErrorClassifier.SubscriptionRouteDeadMarker + refusalText)));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Тупик сразу (соседей нет): одна попытка, честный отказ.
        inner.Attempts.Should().HaveCount(1, "ротировать некуда — второй попытки нет");
        var refusal = Downstream().OfType<ErrorMessage>().Single();
        refusal.Text.Should().Contain("не может его обслужить",
            "человеческая формулировка отказа доходит до ленты");
        refusal.Text.Should().Contain("acc-a", "ключ записи в тексте отказа");
        var result = Downstream().OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("error", "ход не состоялся — финал error, не finished");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
    }

    // M1: rate_limit_event приходит через SessionManager.OnMessageAsync, который
    // своим ходом ВЫЗЫВАЕТ _pool.MarkExhausted и TryPoolFailover. Под фолбэк-оркестрацией
    // ротацией владеет адаптер; если оба отреагируют — на одно событие уйдут ДВА
    // provider_switched, а Info.Provider уже сменён адаптером и поздний MarkExhausted
    // SessionManager'а банит только что выбранную здоровую подписку. Гард в SessionManager
    // (entry.Process is FallbackLlmSessionAdapter && fb.FallbackTurnActive → return) это
    // закрывает. Здесь проверяем сценарий «оркестратор сам пометил нужную подписку»:
    // на одну попытку с rate_limit оркестратор выставил ровно один provider_switched.
    [Fact]
    public async Task ГонкаСессионногоФейловера_НетДубляМаркера()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
            inner.Emit(new RateLimitMessage("five_hour", ResetsAt: null, Status: "rejected")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Подмена уровня 1 (ротация подписок того же пула) проходит тихо — маркера в ленте
        // нет вовсе, дублить нечего. На стороне SessionManager гард в тестах не симулируется
        // (этот SUT не SessionManager), но в проде при активном FallbackTurnActive он отрежет
        // свой MarkExhausted/ProviderSwitchedMessage.
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
    }

    // M1, продолжение: при оркестрации адаптер сам помечает исчерпанной ПРЕЖНЮЮ
    // подписку (ту, на которой пришёл rate_limit) и выбирает НОВУЮ. Проверяем:
    // 1) acc-a помечена исчерпанной, 2) acc-b — нет (только что выбрана),
    // 3) переключение пошло.
    [Fact]
    public async Task ГонкаСессионногоФейловера_ЗдороваяПодпискаНеБанится()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
            inner.Emit(new RateLimitMessage("five_hour", ResetsAt: null, Status: "rejected")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[0].Provider.Should().Be("acc-a");
        inner.Attempts[1].Provider.Should().Be("acc-b", "оркестратор выбрал acc-b, а не остался на acc-a");
        pool.IsExhausted("acc-a").Should().BeTrue("оркестратор сам пометил исчерпанную");
        pool.IsExhausted("acc-b").Should().BeFalse(
            "только что выбранная здоровая подписка не должна быть помечена исчерпанной");
    }

    // Классификация причины попадает в ProviderSwitchedMessage.Reason — фронт
    // по нему выбирает каноническую формулировку подсказки. RateLimit → rate_limit.
    // Проверяем на переходе по цепочке (смена типа поставщика): на уровне 1 маркера в ленте нет.
    [Fact]
    public async Task RateLimit_ПричинаВМаркере_RateLimit()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "sonnet",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() =>
            inner.Emit(new RateLimitMessage("five_hour", ResetsAt: null, Status: "rejected")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ProviderSwitchedMessage>().Any(), "маркер");

        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Reason.Should().Be("rate_limit");
    }

    // Обрыв потока посреди ответа: класс Unreachable → wire-имя unreachable.
    // Также переход по цепочке (смена типа поставщика) — на уровне 1 маркера в ленте нет.
    [Fact]
    public async Task ОбрывПотока_ПричинаВМаркере_Unreachable()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "sonnet",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new TextDeltaMessage("начал"));
            inner.Emit(new ExitedMessage());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ProviderSwitchedMessage>().Any(), "маркер");

        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Reason.Should().Be("unreachable");
    }

    // P31: AuthFailure на текущей подписке → MarkAuthDead. Уровень 1 не должен перебирать другие
    // auth-dead подписки пула — каждая попытка это запуск CLI + перенос транскрипта + гарантированный
    // отказ. Pick их исключает, но до фикса SubscriptionCandidates проверял лишь IsExhausted/
    // SupportsModel и гонял бы ход на заведомо мёртвые аккаунты. Теперь фильтрует IsAuthDead →
    // сразу шаг цепочки.
    [Fact]
    public async Task AuthFailure_Уровень1ПропускаетAuthDead_ИдётНаШагЦепочки()
    {
        var pool = BuildPool("acc-a", "acc-b", "acc-c");
        // acc-b/acc-c протухли ранее — уровень 1 обязан их пропустить
        pool.MarkAuthDead("acc-b");
        pool.MarkAuthDead("acc-c");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("401")));   // acc-a × sonnet — auth-отказ
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // deepseek-chat (шаг 2) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // acc-a помечена auth-dead по 401; acc-b/acc-c уже были — мимо них, сразу deepseek.
        inner.Attempts.Should().NotContain(p => p.Provider == "acc-b" || p.Provider == "acc-c",
            "auth-dead подписки отфильтрованы из ротации уровня 1");
        inner.Attempts.Should().Contain(p => p.Provider == "deepseek", "шаг цепочки вместо пустых попыток");
        pool.IsAuthDead("acc-a").Should().BeTrue("текущая подписка помечена auth-dead по 401");
    }

    // P31: AuthFailure на стороннем провайдере (стартовая/шаг цепочки) несёт в маркер причину
    // auth_failure — до фикса WireName возвращал null, и стартовая подмена подставляла «unreachable».
    [Fact]
    public async Task AuthFailure_ПричинаВМаркере_AuthFailure()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "sonnet",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("401")));   // acc-a × sonnet — auth-отказ
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // deepseek-chat — успех

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ProviderSwitchedMessage>().Any(), "маркер");

        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Reason.Should().Be("auth_failure");
    }

    // Ротация подписок того же пула (уровень 1) — модель не меняется, адаптер не
    // шлёт ProviderSwitchedMessage c Model (Label=null), сессионный фейловер мог
    // бы прислать свой. Маркера в ленте нет — это и есть «уровень 1 без пилюли».
    [Fact]
    public async Task ГонкаСессионногоФейловера_Уровень1_БезМаркера()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
            inner.Emit(new RateLimitMessage("five_hour", ResetsAt: null, Status: "rejected")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Уровень 1 (ротация подписок того же пула) — ТИХИЙ: ProviderSwitchedMessage не
        // шлётся вовсе, сессионный фейловер тут не идёт (мы не SessionManager). Маркеров
        // в ленте быть не должно — поэтому BeEmpty, а не «не больше одного»: иначе assertion
        // прошёл бы, даже если маркеры снова начнут слать.
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
    }

    // Волна 2 (ADR-007 §4): автоподбор удалён полностью. Цепочка из одной модели (хвоста нет,
    // слот пустой) после исчерпания пула завершается честной ошибкой — к сторонним провайдерам
    // сами не уходим. Это и есть удаление уровня 2: без настроенного хвоста магии нет.
    // Сторож продовому входу: ClaudeSession.EffectiveTurnChain всегда отдаёт минимум один
    // элемент, поэтому chain:["opus"] имитирует реальный ход с замороженной моделью персоны.
    [Fact]
    public async Task ЦепочкаОднойМодели_ПулИсчерпан_ФинальнаяОшибка_АвтоподборНеСрабатывает()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:alibabacloud:ApiKey"] = "sk-ali",
            ["LlmProviders:alibabacloud:AnthropicBaseUrl"] = "https://ali.example.com",
            ["LlmProviders:alibabacloud:Models:0:Id"] = "qwen-max",
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("claude-1");
        var (sut, inner) = BuildSut(pool, providers, model: "opus", provider: "claude-1",
            chain: ["opus"], effectiveModel: () => "opus");
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // claude-1/opus — исчерпан

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Одна попытка: пул claude исчерпан, цепочки (хвоста) нет → честная ошибка.
        // К сторонним провайдерам (alibabacloud/deepseek) сами не уходим — автоподбора нет.
        inner.Attempts.Should().ContainSingle();
        inner.Attempts.Should().NotContain(p => p.Provider == "alibabacloud" || p.Provider == "deepseek",
            "автоподбор удалён: Enabled не обходится");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
    }

    // Смена аккаунта внутри пула Claude (уровень 1) проходит ТИХО — без ProviderSwitchedMessage;
    // маркер появляется только при переходе по цепочке на стороннего провайдера.
    [Fact]
    public async Task СменаАккаунтаВнутриПула_БезМаркера_СменаТипа_СМаркером()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a — исчерпан → уровень 1 (acc-b, тихо)
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-b — исчерпан → шаг цепочки (deepseek, маркер)
        inner.Scripts.Enqueue(() => inner.Emit(Success()));         // deepseek — успех

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().HaveCount(3);
        inner.Attempts[0].Should().Be(("acc-a", "sonnet"));
        inner.Attempts[1].Should().Be(("acc-b", "sonnet"));
        inner.Attempts[2].Should().Be(("deepseek", "deepseek-chat"));
        // Ровно один маркер — только переход acc-b → deepseek (шаг цепочки, смена типа поставщика);
        // переход acc-a → acc-b внутри пула Claude прошёл без маркера.
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Provider.Should().Be("deepseek");
    }

    // Постановка «Человеческий текст ошибки»: в ленте нет служебных терминов
    // («фолбэк», «подмена», «потолок», «пара»), есть три блока (заголовок, попытки,
    // подсказка), разделённые пустой строкой; по строке на попытку. ChatItemView
    // рендерит переносы (white-space: pre-wrap), так что обходной « · » не нужен.
    // Модель в тексте не упоминается — только поставщик и причина.
    [Fact]
    public async Task Исчерпание_ЧеловеческийТекст_БезСлужебныхТерминов()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        var error = Downstream().OfType<ErrorMessage>().Should().ContainSingle().Subject;
        error.Text.Should().Contain("Ни одна из доступных моделей не ответила");
        error.Text.Should().Contain("Попробуйте позже или выберите другую модель в настройках чата.");
        // Служебных терминов и технических деталей в ленте нет — они ушли в лог
        error.Text.Should().NotContain("фолбэк");
        error.Text.Should().NotContain("Фолбэк");
        error.Text.Should().NotContain("подмен");
        error.Text.Should().NotContain("потолок");
        error.Text.Should().NotContain("пар:");
        error.Text.Should().NotContain("Последняя ошибка");
        // Модель попытки (sonnet) в пользовательском тексте не упоминается
        error.Text.Should().NotContain("sonnet");
        // Три блока, разделённые пустой строкой; по строке на попытку.
        var blocks = error.Text.Split("\n\n");
        blocks.Should().HaveCount(3, "заголовок / список попыток / подсказка");
        blocks[0].Should().StartWith("Ни одна из доступных моделей не ответила");
        var attemptLines = blocks[1].Split('\n');
        attemptLines.Should().HaveCount(2, "по строке на попытку");
        // Подписки пула без DisplayName → фолбэк «Аккаунт Claude» в каждой строке попытки;
        // сырых ключей acc-a/acc-b в пользовательском тексте нет
        attemptLines[0].Should().Contain("Аккаунт Claude");
        attemptLines[1].Should().Contain("Аккаунт Claude");
        error.Text.Should().NotContain("acc-a").And.NotContain("acc-b");
        blocks[2].Should().StartWith("Попробуйте позже");
        // Обходного разделителя « · » в сообщении больше нет
        error.Text.Should().NotContain(" · ");
    }

    // Имя поставщика вместо ключа: подписка с DisplayName показывается именем (ключ
    // acc-a не виден), без DisplayName — нейтральным фолбэком «Аккаунт Claude» (сырой
    // ключ acc-b в текст не попадает). DisplayName провайдера тоже подставляется.
    // Проверка постановки «Имя поставщика вместо ключа».
    [Fact]
    public async Task Исчерпание_ИмяПоставщикаВместоКлюча()
    {
        var pool = BuildPoolWithNames(("acc-a", "Claude 2 (Max)"), ("acc-b", ""));
        var providers = BuildProviderWithName("deepseek", "DeepSeek", "deepseek-chat");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a (Claude 2 Max) — RateLimit
        inner.Scripts.Enqueue(() => inner.Emit(new ExitedMessage()));// acc-b (без имени) — обрыв, Unreachable
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // deepseek (DeepSeek) — RateLimit

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        var error = Downstream().OfType<ErrorMessage>().Should().ContainSingle().Subject;
        // Подписка с DisplayName → имя, ключа acc-a в ленте нет
        error.Text.Should().Contain("Claude 2 (Max)");
        error.Text.Should().NotContain("acc-a");
        // Подписка без DisplayName → фолбэк «Аккаунт Claude», сырой ключ acc-b не виден
        error.Text.Should().Contain("Аккаунт Claude");
        error.Text.Should().NotContain("acc-b");
        // Провайдер с DisplayName → имя
        error.Text.Should().Contain("DeepSeek");
        // Человекочитаемые причины: 429 → RateLimit → «слишком много запросов»,
        // обрыв (ExitedMessage) → Unreachable → «сервис не отвечает»
        error.Text.Should().Contain("слишком много запросов").And.Contain("сервис не отвечает");
        inner.Attempts.Should().HaveCount(3);
    }

    // Подмена фолбэком меняет модель хода на локальную — облегчённый профиль локальной модели
    // и так включается по правилу провайдера (решение 19.11.2026), признак подмены для этого
    // больше не нужен. Проверяем, что подмена снимается: после хода модель чата восстановлена.
    [Fact]
    public async Task ПодменаФолбэком_МеняетМодельПопытки_ИСнимаетсяПослеХода()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        inner.Attempts.Select(a => a.Model).Should().Equal(new string?[] { "sonnet", "deepseek-chat" },
            "первая попытка — на модели человека, вторая — подмена фолбэком");
    }

    // Волна 2: подмена не переписывает модель чата навсегда. После хода с переходом по цепочке
    // Info.Model был переписан ApplyTarget в deepseek-chat, но в finally восстанавливается
    // исходная sonnet — чат не залипает на подмене (инцидент 2026-08-07: залипание на qwen).
    [Fact]
    public async Task ПослеХодаСПодменой_МодельЧатаВосстанавливается()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a → шаг цепочки deepseek
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // deepseek — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        // Внутри хода Info.Model был переписан в deepseek-chat, но в finally восстановлена
        // исходная sonnet — подмена не персистится в модель чата.
        inner.Info.Model.Should().Be("sonnet", "подмена восстанавливается после хода");
        inner.Info.Provider.Should().Be("acc-a", "провайдер восстанавливается после хода");
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("deepseek", "deepseek-chat"), "ход действительно шёл на deepseek");
    }

    // CAS: если во время хода модель сменили руками (Info != applied), finally НЕ восстанавливает —
    // выбор пользователя побеждает, подмена его не перетирает. Пользовательский ввод имитируем
    // перезаписью Info в скрипте успешной попытки (гонка с UI, пока оркестратор держит ход).
    [Fact]
    public async Task РучнаяСменаМоделиВоВремяХода_НеПеретираетсяCAS()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        var session = inner.Info;
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a → шаг цепочки deepseek
        inner.Scripts.Enqueue(() =>
        {
            // Во время успешной попытки пользователь сменил модель руками (гонка с UI):
            // Info переписан вручную, оркестратор этого не делал.
            session.Model = "manual-choice";
            session.Provider = "manual-prov";
            inner.Emit(Success());
        });

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        // CAS: Info != applied (manual-choice ≠ deepseek-chat) → finally не восстанавливает.
        session.Model.Should().Be("manual-choice", "ручной выбор пользователя не перетёрт подменой");
        session.Provider.Should().Be("manual-prov");
    }

    // --- Кулдаун недоступности провайдера (волна 2) ---

    // Кулдаун: шаг цепочки с провайдером в кулдауне пропускается, фолбэк идёт к следующему
    // живому шагу. Цепочка [sonnet, m-cooled, m-alive], p-cooled помечен недоступным заранее.
    [Fact]
    public async Task КулдаунПровайдера_ШагЦепочкиПропускается()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-cooled:ApiKey"] = "sk-c",
            ["LlmProviders:p-cooled:AnthropicBaseUrl"] = "https://c.example.com",
            ["LlmProviders:p-cooled:Models:0:Id"] = "m-cooled",
            ["LlmProviders:p-alive:ApiKey"] = "sk-a",
            ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
            ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        health.MarkUnavailable("p-cooled");   // шаг 2 цепочки — в кулдауне
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "m-cooled", "m-alive"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a → цепочка: шаг 2 (p-cooled) пропущен
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // m-alive (шаг 3) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Шаг 2 (m-cooled/p-cooled) в кулдауне — пропущен; попытка 2 = m-alive (шаг 3).
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-alive", "m-alive"), "шаг 2 в кулдауне пропущен");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 3");
    }

    // fail-open: ВСЕ шаги цепочки в кулдауне — берём первого остывшего (кулдаун — наблюдение,
    // а не запрет; эндпоинт мог уже подняться, а ход должен идти).
    [Fact]
    public async Task КулдаунПровайдера_FailOpen_БерётОстывшего()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-cooled:ApiKey"] = "sk-c",
            ["LlmProviders:p-cooled:AnthropicBaseUrl"] = "https://c.example.com",
            ["LlmProviders:p-cooled:Models:0:Id"] = "m-cooled",
            ["LlmProviders:p-alive:ApiKey"] = "sk-a",
            ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
            ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        health.MarkUnavailable("p-cooled");
        health.MarkUnavailable("p-alive");   // ВСЕ шаги цепочки в кулдауне
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "m-cooled", "m-alive"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a → цепочка: все в кулдауне → fail-open
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // m-cooled (первый остывший) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Все в кулдауне → fail-open берёт первого остывшего (m-cooled, шаг 2).
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-cooled", "m-cooled"), "fail-open: первый остывший шаг цепочки");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 2");
    }

    // Стартовый СТОРОННИЙ провайдер в кулдауне → стартуем сразу с первого живого шага цепочки
    // (маркер provider_switched, Reason=unreachable), не тратя попытку на мёртвый эндпоинт.
    // Подписки пула Claude кулдауном не помечаются (Major 2) — стартовую подмену проверяем
    // на стороннем провайдере, как и бывает в проде после фикса.
    [Fact]
    public async Task КулдаунСтартовогоПровайдера_СтартСЖивогоШага()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-dead:ApiKey"] = "sk-d",
            ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
            ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
            ["LlmProviders:p-alive:ApiKey"] = "sk-a",
            ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
            ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        health.MarkUnavailable("p-dead");   // стартовый сторонний провайдер в кулдауне
        var (sut, inner) = BuildSut(pool, providers, model: "m-dead", provider: "p-dead",
            chain: ["m-dead", "m-alive"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // старт на m-alive через стартовую подмену

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        // Стартовая подмена: p-dead в кулдауне → одна попытка сразу на m-alive, без расхода на p-dead.
        inner.Attempts.Should().ContainSingle();
        inner.Attempts[0].Should().Be(("p-alive", "m-alive"), "старт с живого шага, а не с кулдаунного p-dead");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Reason.Should().Be("unreachable");
        marker.Provider.Should().Be("p-alive");
    }

    // Minor 2 ревью: причина стартовой подмены берётся из реестра, а не захардкожена. При
    // исчерпанной квоте Reason=usage_limit (фронт покажет «Исчерпан лимит», не «Эндпоинт
    // недоступен»), при обрыве связи — unreachable. Label при этом нейтрален.
    [Fact]
    public async Task СтартоваяПодмена_ПричинаИзРеестра_НеЗахардкожена()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-dead:ApiKey"] = "sk-d",
            ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
            ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
            ["LlmProviders:p-alive:ApiKey"] = "sk-a",
            ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
            ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        health.MarkQuotaExhausted("p-dead");   // исчерпанная квота, не обрыв связи
        var (sut, inner) = BuildSut(pool, providers, model: "m-dead", provider: "p-dead",
            chain: ["m-dead", "m-alive"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // старт на m-alive через подмену

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Reason.Should().Be("usage_limit",
            "причина из реестра: исчерпанная квота, а не захардкоженный unreachable");
        marker.Label.Should().NotContain("недоступен",
            "Label нейтрален — точную формулировку фронт берёт из Reason");
    }

    // Исчерпанная квота СТОРОННЕГО провайдера (инцидент 2026-08-11, kimi: текст «usage limit»
    // при пустом статусе) помечает его в кулдауне длинным TTL — следующий ход стартует сразу
    // со следующего живого шага цепочки, не тратя попытку на исчерпанный провайдер.
    [Fact]
    public async Task ИсчерпаннаяКвотаСтороннего_КулдаунИСтартСоСледующегоШага()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-dead:ApiKey"] = "sk-d",
            ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
            ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
            ["LlmProviders:p-alive:ApiKey"] = "sk-a",
            ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
            ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, providers, model: "m-dead", provider: "p-dead",
            chain: ["m-dead", "m-alive"], health: health);
        // Ход 1: как в ленте инцидента — текст ошибки с «usage limit», result без статуса
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage(
                "Failed to authenticate. API Error: 403 You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle...",
                ExpectResultFollows: true));
            inner.Emit(Success());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // m-alive — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода 1");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации хода 1");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-alive", "m-alive"), "фолбэк ушёл на шаг 2 цепочки");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Reason.Should().Be("usage_limit");
        health.IsUnavailable("p-dead").Should().BeTrue("исчерпанная квота стороннего — кулдаун");

        // Ход 2: стартовая подмена — p-dead в кулдауне, попытку на него не тратим
        inner.Scripts.Enqueue(() => inner.Emit(Success()));
        await sut.SendMessageAsync("ещё раз");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Count() == 2, "финал хода 2");

        inner.Attempts.Should().HaveCount(3);
        inner.Attempts[2].Should().Be(("p-alive", "m-alive"),
            "следующий ход стартует со следующего живого шага цепочки");
    }

    // Инвариант ADR-007 §4.3: здоровье подписок пула Claude ведёт ClaudeSubscriptionPool.
    // UsageLimit у подписки помечает её исчерпанной в пуле и НЕ попадает в ProviderHealthRegistry.
    [Fact]
    public async Task ИсчерпаннаяКвотаПодпискиПула_ВКулдаунНеПопадает()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, BuildProviders(), health: health);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage("API Error: 403 usage limit reached", ExpectResultFollows: true));
            inner.Emit(Success());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Provider.Should().Be("acc-b", "ротация подписок пула — уровень 1");
        pool.IsExhausted("acc-a").Should().BeTrue("лимитный класс помечает подписку исчерпанной");
        health.IsUnavailable("acc-a").Should().BeFalse(
            "подписки пула кулдауном не помечаются — их здоровье ведёт ClaudeSubscriptionPool");
    }

    // Major ревью: кулдаун снимается успешным ходом на этом провайдере, а не только по TTL.
    // Сценарий: p-dead в кулдауне → fail-open остался на нём → ход успешен → кулдаун снят.
    // Иначе пополенный тариф или поднявшийся эндпоинт простаивал бы весь TTL (час для квоты).
    [Fact]
    public async Task Кулдаун_СнимаетсяУспешнымХодомНаПровайдере()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-dead:ApiKey"] = "sk-d",
            ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
            ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        health.MarkQuotaExhausted("p-dead");
        // Без цепочки — стартовую подмену применить некуда, fail-open остаётся на исходной паре
        var (sut, inner) = BuildSut(pool, providers, model: "m-dead", provider: "p-dead",
            chain: ["m-dead"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // успех на p-dead

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().ContainSingle();
        health.IsUnavailable("p-dead").Should().BeFalse(
            "успешный ход на провайдере снимает кулдаун — прямой сигнал «уже жив» сильнее TTL");
    }

    // --- Направление «сторонний → нативный»: шаг цепочки с claude-моделью (инцидент 25.08.2026) ---

    // Сторонний провайдер и нативная модель в его каталоге отсутствуют оба: чат живёт на GLM,
    // а следующий шаг цепочки — нативный opus. Ключ такого шага — ПОДПИСКА ПУЛА, а не «glm»,
    // на котором чат живёт сейчас (иначе CLI стартовал бы с моделью Opus на эндпоинте и в
    // профиле GLM).
    private static LlmProviderRegistry BuildGlmKimiProviders()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:glm:ApiKey"] = "sk-glm",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
            ["LlmProviders:kimi:ApiKey"] = "sk-kimi",
            ["LlmProviders:kimi:AnthropicBaseUrl"] = "https://kimi.example.com",
            ["LlmProviders:kimi:Models:0:Id"] = "kimi-k3",
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Ключевой репро инцидента 25.08.2026: чат на GLM, цепочка [glm-5.2, opus], 429 у GLM.
    // Шаг «opus» обязан уйти на подписку пула Claude. До фикса ProviderKeyFor отдавал для
    // нативной модели Info.Provider, то есть «glm» — пара получалась ("glm", "opus").
    [Fact]
    public async Task СторонийТекущий_НативныйШагЦепочки_УходитНаПодпискуПула()
    {
        var providers = BuildGlmKimiProviders();
        var pool = BuildPool("claude-2");   // единственная живая подписка — выбор Pick детерминирован
        var (sut, inner) = BuildSut(pool, providers, model: "glm-5.2", provider: "glm",
            chain: ["glm-5.2", "opus"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // glm-5.2 × glm — лимит
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // opus × claude-2 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("claude-2", "opus"),
            "нативная модель принадлежит пулу подписок, а не текущему стороннему провайдеру");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Label.Should().Contain("Цепочка пресета: шаг 2");
        marker.Provider.Should().Be("claude-2");
        marker.Model.Should().Be("opus");
        // Смена ТИПА поставщика → finally восстанавливает исходную пару чата (инвариант restore).
        inner.Info.Model.Should().Be("glm-5.2");
        inner.Info.Provider.Should().Be("glm");
    }

    // Кулдаун СТОРОННЕГО провайдера не отменяет нативный шаг: 529 у GLM помечает недоступным
    // «glm», а шаг «opus» живёт в пуле подписок и к здоровью GLM отношения не имеет. До фикса
    // ключом шага был «glm» — шаг отсеивался вместе с ним, и ход уезжал сразу на kimi-k3.
    [Fact]
    public async Task КулдаунСтороннего_НеСъедаетНативныйШагЦепочки()
    {
        var providers = BuildGlmKimiProviders();
        var pool = BuildPool("claude-2");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, providers, model: "glm-5.2", provider: "glm",
            chain: ["glm-5.2", "opus", "kimi-k3"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("529")));   // ProviderError → кулдаун «glm»
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // opus × claude-2 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        health.IsUnavailable("glm").Should().BeTrue("529 стороннего — кулдаун эндпоинта");
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("claude-2", "opus"),
            "кулдаун GLM не относится к нативному шагу — он идёт в пул подписок");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 2");
    }

    // Обратная сторона того же ключа: пул подписок мёртв (обе исчерпаны) — нативный шаг
    // «в кулдауне» и пропускается, ход уходит на следующий сторонний шаг, а не тратит попытку
    // о заведомо мёртвый пул. Здоровье нативного шага ведёт пул (ProviderHealthRegistry
    // подписок не знает вовсе).
    [Fact]
    public async Task НативныйШаг_ПриМёртвомПуле_Пропускается()
    {
        var providers = BuildGlmKimiProviders();
        var pool = BuildPool("claude", "claude-2");
        pool.MarkExhausted("claude");
        pool.MarkExhausted("claude-2");
        var (sut, inner) = BuildSut(pool, providers, model: "glm-5.2", provider: "glm",
            chain: ["glm-5.2", "opus", "kimi-k3"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // glm-5.2 × glm — лимит
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // kimi-k3 (шаг 3) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("kimi", "kimi-k3"), "шаг 2 (нативный) пропущен — пул мёртв");
        inner.Attempts.Should().NotContain(p => p.Model == "opus");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 3");
    }

    // Стартовая подмена по кулдауну в том же направлении: текущий сторонний провайдер в
    // кулдауне → стартуем сразу с нативного шага цепочки на подписке пула, не тратя попытку
    // на мёртвый эндпоинт. До фикса кандидат «opus» получал ключ «glm» и отсеивался вместе
    // с ним — стартовая подмена не находила живого шага вовсе.
    [Fact]
    public async Task СтартоваяПодмена_НативныйШаг_СтартуетНаПодпискеПула()
    {
        var providers = BuildGlmKimiProviders();
        var pool = BuildPool("claude-2");
        var health = new ProviderHealthRegistry();
        health.MarkUnavailable("glm");   // текущий сторонний провайдер в кулдауне
        var (sut, inner) = BuildSut(pool, providers, model: "glm-5.2", provider: "glm",
            chain: ["glm-5.2", "opus"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // старт сразу на opus × claude-2

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().ContainSingle();
        inner.Attempts[0].Should().Be(("claude-2", "opus"),
            "старт с живого нативного шага, а не с кулдаунного glm");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Provider.Should().Be("claude-2");
        marker.Reason.Should().Be("unreachable");
    }

    // Провайдеры боевой конфигурации инцидента: GLM с 1M-моделью чата, kimi и deepseek —
    // сторонние шаги цепочки пресета специальности reviewer/strong.
    private static LlmProviderRegistry BuildIncidentProviders()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:glm:ApiKey"] = "sk-glm",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.3[1m]",
            ["LlmProviders:kimi:ApiKey"] = "sk-kimi",
            ["LlmProviders:kimi:AnthropicBaseUrl"] = "https://kimi.example.com",
            ["LlmProviders:kimi:Models:0:Id"] = "kimi-k3",
            ["LlmProviders:deepseek:ApiKey"] = "sk-deepseek",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://deepseek.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-v4-pro",
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Боевая конфигурация инцидента 25.08.2026 целиком: пресет специальности reviewer/strong
    // с цепочкой ["glm-5.3[1m]", "opus[1m]", "kimi-k3", "deepseek-v4-pro"], чат живёт на GLM,
    // 429 у GLM, «claude» исчерпана, «claude-2» жива, «kimi» в кулдауне. Суть та же, что у
    // соседних тестов направления «сторонний → нативный»: нативный шаг цепочки принадлежит
    // ПУЛУ ПОДПИСОК, а не текущему стороннему провайдеру. Отличие от них — модель шага: тир-алиас
    // с суффиксом окна, и закрепляется ровно это. «opus[1m]» не принимается за модель стороннего
    // каталога (иначе ключом шага стал бы «glm»); суффикс доезжает до пары НЕИЗМЕНЁННЫМ — резать
    // его адаптер не вправе (тихая деградация длинного чата в 200K), он лишь сверяется со
    // способностью пула (CanServeWindow1M) и при её отсутствии уводит ход на шаг цепочки;
    // маршрут идёт в живую подписку пула мимо стороннего шага. Обе подписки здесь 1M-способны,
    // поэтому сверка проходит молча. Развилку Supports1M тут не видно (способная подписка
    // одна после исчерпания первой) — её закрепляет
    // соседний тест НативныйШагСОкном1M_УходитНаПодпискуС1M_АНеНаЛюбуюЖивую.
    [Fact]
    public async Task БоеваяЦепочкаРевьюера_НативныйШагСОкном1M_УходитНаЖивуюПодпискуПула()
    {
        // Обе подписки — max20 с Opus и 1M-окном (способность задаём явно: тест не должен
        // держаться на дефолте Supports1M=true).
        var poolCfg = new Dictionary<string, string?>();
        foreach (var key in new[] { "claude", "claude-2" })
        {
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:OAuthToken"] = $"token-{key}";
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:Tier"] = "max20";
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:SupportsOpus"] = "true";
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:Supports1M"] = "true";
        }
        var pool = new ClaudeSubscriptionPool(
            new ConfigurationBuilder().AddInMemoryCollection(poolCfg).Build());
        pool.MarkExhausted("claude");   // как на проде: первая подписка упёрлась в недельный лимит

        var health = new ProviderHealthRegistry();
        health.MarkUnavailable("kimi");   // шаг 3 в кулдауне — в инциденте он тоже пропускался

        var (sut, inner) = BuildSut(pool, BuildIncidentProviders(),
            model: "glm-5.3[1m]", provider: "glm",
            chain: ["glm-5.3[1m]", "opus[1m]", "kimi-k3", "deepseek-v4-pro"], health: health);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // «Weekly/Monthly Limit Exhausted» у GLM
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // opus[1m] × claude-2 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("claude-2", "opus[1m]"),
            "нативный шаг с суффиксом окна уходит на живую подписку пула, а не остаётся на «glm»");
        inner.Attempts.Should().NotContain(p => p.Model == "deepseek-v4-pro",
            "живой нативный шаг 2 нельзя проскочить ради стороннего шага 4");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Provider.Should().Be("claude-2");
        marker.Model.Should().Be("opus[1m]");
        marker.Label.Should().Contain("Цепочка пресета: шаг 2");
        pool.IsExhausted("claude-2").Should().BeFalse("429 относился к GLM — живую подписку он не банит");
    }

    // Развилка способности подписки к 1M-окну, вынесенная из теста выше: подписок ТРИ, живых из
    // них две — выбор определяется способностью, а не единственностью выжившего. «claude»
    // исчерпана (как в инциденте), «claude-2» жива, но без доступа к 1M-окну, «claude-3» жива и
    // с ним. Шаг «opus[1m]» обязан уехать на claude-3: Pick отсеивает неспособных через
    // SupportsModel. Фикстура дискриминирующая — переворот Supports1M у claude-3 (способных
    // живых не остаётся) уводит шаг на исчерпанную «claude», переворот у claude-2 делает живые
    // подписки равными, и ничью Pick разрешает случайно.
    [Fact]
    public async Task НативныйШагСОкном1M_УходитНаПодпискуС1M_АНеНаЛюбуюЖивую()
    {
        var poolCfg = new Dictionary<string, string?>();
        foreach (var (key, window1M) in new[] { ("claude", true), ("claude-2", false), ("claude-3", true) })
        {
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:OAuthToken"] = $"token-{key}";
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:Tier"] = "max20";
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:SupportsOpus"] = "true";
            poolCfg[$"{ClaudeSubscriptionPool.Section}:{key}:Supports1M"] = window1M ? "true" : "false";
        }
        var pool = new ClaudeSubscriptionPool(
            new ConfigurationBuilder().AddInMemoryCollection(poolCfg).Build());
        pool.MarkExhausted("claude");   // как на проде: первая подписка упёрлась в недельный лимит

        var (sut, inner) = BuildSut(pool, BuildIncidentProviders(),
            model: "glm-5.3[1m]", provider: "glm",
            chain: ["glm-5.3[1m]", "opus[1m]", "deepseek-v4-pro"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // лимит у GLM
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // opus[1m] × claude-3 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("claude-3", "opus[1m]"),
            "шаг с 1M-окном уходит на подписку С доступом к окну, а не на живую, но неспособную «claude-2»");
        inner.Attempts.Should().NotContain(p => p.Model == "deepseek-v4-pro",
            "живой нативный шаг 2 нельзя проскочить ради стороннего шага 3");
    }

    // Пул, где тариф решает доступ к Opus (Max с ним, Pro без него). Способность подписки
    // тянуть модель разводит кандидатов однозначно — выбор Pick перестаёт зависеть от
    // случайного разрешения ничьей, и тесты ключей воспроизводимы.
    private static ClaudeSubscriptionPool BuildPoolWithOpus(params (string Key, bool Opus)[] subs)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var (key, opus) in subs)
        {
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
            dict[$"ClaudeSubscriptions:{key}:SupportsOpus"] = opus ? "true" : "false";
        }
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Ключ ТЕКУЩЕЙ пары — «где ход реально идёт», и подписку для него не выбирает пул: чат
    // живёт на claude-1 (Pro, без Opus), а модель хода — opus. Выбор пула отдал бы здесь
    // claude-2, и 429 забанил бы ЖИВУЮ подписку на часы для всех чатов инстанса, оставив
    // упёршуюся в ротации (env хода при этом собирается из Info.Provider — ключ разошёлся
    // бы с фактом). Major 1 ревью 25.08.2026.
    [Fact]
    public async Task Ошибка429_ПометкаИсчерпанияИдётНаПодпискуХода_АНеНаВыбраннуюПулом()
    {
        var pool = BuildPoolWithOpus(("claude-1", false), ("claude-2", true));
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "opus", provider: "claude-1");
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // opus × claude-1 — лимит
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // ротация уровня 1 → claude-2

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[0].Should().Be(("claude-1", "opus"), "ход шёл на подписке чата");
        inner.Attempts[1].Should().Be(("claude-2", "opus"), "уровень 1 увёл на способную подписку");
        pool.IsExhausted("claude-1").Should().BeTrue("429 помечает ТУ подписку, на которой ход упёрся");
        pool.IsExhausted("claude-2").Should().BeFalse("живая подписка не банится за чужой лимит");
    }

    // Ключ нативного шага цепочки не должен указывать на исчерпанную текущую подписку: иначе
    // StepUnavailable признаёт шаг мёртвым и ход проскакивает мимо живой claude-2 сразу к
    // стороннему deepseek. Конфигурация: claude-1 (Max) упёрлась на opus, claude-2 (Pro) жива
    // и тянет sonnet. Major 2 ревью 25.08.2026.
    [Fact]
    public async Task ИсчерпаннаяТекущаяПодписка_НативныйШагУходитНаЖивуюПодписку()
    {
        var pool = BuildPoolWithOpus(("claude-1", true), ("claude-2", false));
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "opus", provider: "claude-1",
            chain: ["opus", "sonnet", "deepseek-chat"]);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // opus × claude-1 — лимит
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // шаг 2: sonnet × claude-2

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        pool.IsExhausted("claude-1").Should().BeTrue();
        inner.Attempts.Should().HaveCount(2);
        // Уровня 1 здесь нет: claude-2 не тянет opus — единственный путь лежит через шаг цепочки.
        inner.Attempts[1].Should().Be(("claude-2", "sonnet"),
            "шаг «sonnet» полностью жив на claude-2 — пропускать его и уезжать на deepseek нельзя");
        inner.Attempts.Should().NotContain(p => p.Model == "deepseek-chat");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 2");
    }

    // --- Переполнение контекста (ContextOverflow) ---
    // Репро инцидента 09.08: фолбэк ушёл на шаг цепочки, но ПРИНЯВШАЯ модель не переварила
    // контекст → ход умер с «Prompt is too long». Теперь overflow — шаг по цепочке, а не смерть хода.

    // Overflow уводит на следующий шаг цепочки, а не убивает ход. Подписка пула НЕ помечается
    // исчерпанной (окно — не квота), эндпоинт НЕ помечается недоступным (он ответил). skip уровня 1
    // (ротация подписок той же модели): у m2 нет окна в каталоге → fail-open → шаг происходит.
    [Fact]
    public async Task Overflow_УводитНаШагЦепочки_НеУбиваяХод()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p2", "m2", 1_000_000));
        var capacity = new ContextCapacityRegistry();
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m2"], capacity: capacity, lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet × acc-a — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m2 (шаг 2) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p2", "m2"), "overflow → шаг цепочки, а не смерть хода");
        // Наблюдение записано: модель не приняла ~100k токенов
        capacity.ObservedCeiling("sonnet").Should().Be(100_000);
        // Overflow — не квота и не мёртвый эндпоинт: подписка и здоровье не тронуты
        pool.IsExhausted("acc-a").Should().BeFalse("overflow — не лимит аккаунта");
        // Маркер подмены несёт reason=context_overflow (фронт покажет каноничную формулировку)
        Downstream().OfType<ProviderSwitchedMessage>().Single().Reason.Should().Be("context_overflow");
    }

    // Кандидат цепочки с ЗАЯВЛЕННЫМ окном меньше контекста хода — пропускается (модель точно
    // упадёт с тем же overflow). Цепочка [sonnet, m-small(50k), m-big(500k)], контекст 100k.
    [Fact]
    public async Task Overflow_КандидатСМеньшимОкном_Пропускается()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 50_000), ("p-big", "m-big", 500_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small", "m-big"], capacity: new(), lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-big — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // m-small (шаг 2, окно 50k) отсеян — контекст 100k; попытка 2 = m-big (шаг 3)
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-big", "m-big"), "шаг 2 (m-small, 50k) пропущен — идём к шагу 3");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 3");
    }

    // Наблюдение точнее конфига: m-small заявлено 200k (прошло бы по конфигу), но в прошлых ходах
    // модель упала на 80k → effective=min(200000, 80000)=80k < 100k → отсеивается по наблюдению.
    [Fact]
    public async Task Overflow_НаблюдениеТочнееКонфига_ОтсеиваетПоФакту()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 200_000), ("p-big", "m-big", 500_000));
        var capacity = new ContextCapacityRegistry();
        capacity.RecordOverflow("m-small", 80_000);   // в прошлом ходе m-small не принял 80k
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small", "m-big"], capacity: capacity, lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-big — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // m-small отсеян по наблюдению (заявленное 200k обрезано наблюдённым 80k), а не по конфигу
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-big", "m-big"), "m-small отсеян по наблюдению, не по конфигу");
    }

    // Fail-open при отсутствии оценки контекста: accessor контекста не задан (ContextEstimate=0) →
    // WouldFit всегда true → шаг происходит даже на заведомо малое окно. Лучше попробовать, чем сдаться.
    [Fact]
    public async Task Overflow_НетОценкиКонтекста_FailOpen_ШагНаМалоеОкно()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 50_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small"], capacity: new(), lastContextTokens: () => 0);  // оценки нет
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-small (50k) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Оценки контекста нет → фильтр по ёмкости выключен → шаг на m-small несмотря на малое окно
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-small", "m-small"), "fail-open: без оценки контекста шаг не отсеивается");
    }

    // Все шаги цепочки не вмещают контекст → финальный текст про окно (/compact / смена модели),
    // а не общее «модели не ответили». Без зацикливания: одна попытка, отсеянный шаг не пробуется.
    [Fact]
    public async Task Overflow_ВсеШагиНеВмещают_ФинальныйТекстПроОкно()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 50_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small"], capacity: new(), lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow; m-small (50k) отсеян → финал

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Только sonnet — m-small отсеян WouldFit, зацикливания нет
        inner.Attempts.Should().ContainSingle();
        // Финальный текст — про переполнение окна и действия, а не про лежащие эндпоинты
        var error = Downstream().OfType<ErrorMessage>().First(m => m.Text.Contains("/compact"));
        error.Text.Should().Contain("ни одна из доступных моделей не смогла");
        error.Text.Should().NotContain("Ни одна из доступных моделей не ответила");
        var final = Downstream().OfType<ResultMessage>().Should().ContainSingle().Subject;
        final.Subtype.Should().Be("error");
    }

    // Источник оценки контекста логируется при overflow (диагностика фолбэк-оценки): иначе следующий
    // провал пришлось бы снова ловить по «~0 токенов» в проде. contextSource — параллельный Func<string>,
    // собираемый фабрикой из того же замыкания, что и lastContextTokens («живая» / «из истории» / «нет»).
    [Fact]
    public async Task Overflow_ИсточникОценки_Логируется()
    {
        var spy = new SpyLogger();
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-big", "m-big", 1_000_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-big"], capacity: new(),
            lastContextTokens: () => 80_000,   // как если бы фабрика достала 80k из истории
            contextSource: () => "из истории", // живая оценка 0 → фолбэк на историю чата
            log: spy);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-big — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Наблюдение записалось с оценкой из истории (не 0), и лог донёс источник
        Downstream().OfType<ResultMessage>().Should().NotBeEmpty();
        spy.Entries.Should().Contain(e => e.Message.Contains("Переполнение контекста")
            && e.Message.Contains("оценка: из истории"),
            "источник оценки пишется в лог для диагностики фолбэк-оценки");
    }

    // --- Фиксы ревью ContextOverflow (Major 1–3, Minor-review) ---

    // Major 1: граница contextTokens == observed. m-small заявлено 200k (прошло бы по конфигу),
    // но в прошлых ходах упала на 100k → при повторе с тем же контекстом 100k её отсеивать ОБЯЗАНЫ.
    // Старый код сводил к min(200000, 100000)=100000 >= 100000 → пропускал отказавшую модель, и она
    // падала снова. После фикса observed сравнивается СТРОГО: contextTokens >= observed → отсеиваем.
    [Fact]
    public async Task Overflow_ГраницаКонтекстРавенНаблюдению_ОтсеиваетсяСтрого()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 200_000), ("p-big", "m-big", 500_000));
        var capacity = new ContextCapacityRegistry();
        capacity.RecordOverflow("m-small", 100_000);   // упала на 100k
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small", "m-big"], capacity: capacity, lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-big — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // m-small отсеян НА ГРАНИЦЕ (контекст 100k == наблюдению 100k), а не пропущен — попытка 2 = m-big.
        // При старом баге (min >= context) m-small прошёл бы, и попытка 2 упала бы на нём с тем же overflow.
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-big", "m-big"),
            "контекст == наблюдённому размеру отказа → модель отсеивается строго, не проходит по равенству");
    }

    // Major 3: фильтр по ёмкости применяется ТОЛЬКО при ContextOverflow. Для RateLimit размер
    // контекста ни при чём, а оценка измерена токенизатором прошлой модели — она не должна молча
    // выкидывать живого кандидата. Здесь m-small (50k) при контексте 100k на ошибке 429 ПРОБУЕТСЯ,
    // а не отсекается. При старом коде (фильтр для всех классов) она бы отсеклась → финал без попытки.
    [Fact]
    public async Task ФильтрЁмкости_ТолькоПриContextOverflow_RateLimitНеОтсекаетПоОкну()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 50_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small"], capacity: new(), lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // sonnet/acc-a — RateLimit (не overflow!)
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // m-small (50k) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // При RateLimit фильтр по ёмкости выключен: m-small (50k) пробуется несмотря на контекст 100k.
        // Старый код (фильтр для всех классов) отсёк бы её и завершил ход одной попыткой.
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-small", "m-small"),
            "RateLimit не имеет отношения к размеру окна — кандидат не отсекается по ёмкости");
    }

    // Д4 (инцидент 2026-08-10): наблюдённый потолок ObservedCeiling — точный факт отказа модели,
    // поэтому отсекает шаг цепочки при ЛЮБОМ классе ошибки, не только при ContextOverflow. На проде
    // при Unreachable ход ушёл на kimi-k3 с контекстом ~830K (наблюдение уже было от прошлого overflow)
    // → гарантированный «Prompt is too long» и впустую потраченная подмена. Здесь обрыв sonnet
    // (Unreachable), шаг 2 m-prev уже падал на 80k → отсеивается, идём к m-alive (шаг 3). Заявленные
    // окна не заданы — фильтр работает только по наблюдению.
    [Fact]
    public async Task НеOverflow_НаблюдённыйПотолокОтсекаетШагЦепочки()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:p-prev:ApiKey"] = "sk-prev",
            ["LlmProviders:p-prev:AnthropicBaseUrl"] = "https://prev.example.com",
            ["LlmProviders:p-prev:Models:0:Id"] = "m-prev",
            ["LlmProviders:p-alive:ApiKey"] = "sk-alive",
            ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://alive.example.com",
            ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var capacity = new ContextCapacityRegistry();
        capacity.RecordOverflow("m-prev", 80_000);   // в прошлом ходе m-prev не принял 80k
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-prev", "m-alive"], capacity: capacity, lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new TextDeltaMessage("начал"));   // поток оборвался — gotEvent
            inner.Emit(new ExitedMessage());             // процесс умер без result → Unreachable
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-alive (шаг 3) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // m-prev отсеян по наблюдению при Unreachable (80k ≤ контекста 100k) — попытка 2 = m-alive.
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-alive", "m-alive"),
            "наблюдённый потолок отсекает шаг цепочки при любом классе ошибки, не только при overflow");
        Downstream().OfType<ProviderSwitchedMessage>().Single().Label.Should().Contain("шаг 3");
    }

    // Д4 (продолжение): при не-overflow классе неточное ЗАЯВЛЕННОЕ окно каталога НЕ отсекает
    // кандидата (Major 3 сохранён) — отсекает только точное наблюдение. Тот же Unreachable, но у
    // m-small лишь заявленное окно 50k (< контекста 100k), а наблюдения нет → кандидат проходит.
    [Fact]
    public async Task НеOverflow_ЗаявленноеОкноНеОтсекает_FailOpenПоНаблюдению()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-small", "m-small", 50_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-small"], capacity: new(), lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new TextDeltaMessage("начал"));   // обрыв потока → Unreachable
            inner.Emit(new ExitedMessage());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-small (заявленное 50k) — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // m-small (заявленное 50k < контекста 100k) при Unreachable ПРОБУЕТСЯ — заявленное окно
        // отсекает только при ContextOverflow. Наблюдения нет → fail-open по нему.
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-small", "m-small"),
            "заявленное окно каталога не отсекает кандидата при не-overflow классе (Major 3 сохранён)");
    }

    // Major 3 (запас): заявленное окно, РАВНОЕ контексту, не проходит — нужен 10%-й запас на
    // расхождение токенизаторов. m-tight заявлено 100k, контекст 100k → отсеивается (100k < 110k),
    // идём к m-big. Без запаса (старое точное сравнение) модель «впритык» прошла бы и упала.
    [Fact]
    public async Task Overflow_ЗаявленноеОкноВпритык_ОтсекаетсяСЗапасом()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildWindowProviders(("p-tight", "m-tight", 100_000), ("p-big", "m-big", 500_000));
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet",
            chain: ["sonnet", "m-tight", "m-big"], capacity: new(), lastContextTokens: () => 100_000);
        inner.Scripts.Enqueue(() => EmitOverflow(inner));   // sonnet — overflow
        inner.Scripts.Enqueue(() => inner.Emit(Success()));  // m-big — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // m-tight (заявленное 100k == контексту 100k) отсеян с запасом 10% → попытка 2 = m-big.
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p-big", "m-big"),
            "заявленное окно «впритык» к контексту отсеивается — нужен запас на расхождение токенизаторов");
    }

    // --- Фиксы ревью Глеба (Major 1/2, Minor 4) ---

    // Major 1: restore модели в finally должен сопровождаться персистом — иначе финальный
    // result успевает сохранить sessions.json с ПОДМЕНЁННОЙ моделью (ApplyStatusAsync →
    // SaveSessions ДО finally), и рестарт сервера в окне залипил бы чат на подмене. Здесь
    // persist-колбэк пишет «стор» — проверяем, что после хода с подменой в нём исходная модель.
    [Fact]
    public async Task ПодменаМодели_PersistПослеВосстановления_ПишетИсходную()
    {
        var providers = BuildProviders();   // deepseek/deepseek-chat — сторонний шаг цепочки
        var pool = BuildPool("acc-a");
        var persisted = new List<(string? Model, string? Provider)>();
        FakeInnerAdapter? innerRef = null;
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"],
            persist: () => { if (innerRef is { } i) persisted.Add((i.Info.Model, i.Info.Provider)); });
        innerRef = inner;
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a → шаг цепочки deepseek
        inner.Scripts.Enqueue(() => inner.Emit(Success()));          // deepseek-chat — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "restore в finally");

        // Ход действительно уходил на подмену deepseek-chat…
        inner.Attempts[1].Should().Be(("deepseek", "deepseek-chat"));
        // …но persist после restore записал ИСХОДНУЮ модель (не подмену).
        persisted.Should().NotBeEmpty("restore в finally должен персистить восстановленные значения");
        persisted[^1].Model.Should().Be("sonnet", "persist пишет восстановленную модель, а не подмену");
        persisted[^1].Provider.Should().Be("acc-a");
        inner.Info.Model.Should().Be("sonnet");
    }

    // Major 2: кулдаун недоступности НЕ помечает подписки пула Claude — один 529 на нативной
    // подписке не должен уводить следующие ходы на сторонний шаг 2 мимо живой подписки пула.
    // Здесь: первый ход на opus/claude ловит 529 (ProviderError), ротация на claude-2 — успех.
    // Кулдаун на «claude» НЕ ставится → второй ход не уходит на kimi, а остаётся в пуле Claude.
    // После тихой ротации (IsProviderSwitch:false) Provider НЕ восстанавливается — ход реально
    // прошёл и свежий транскрипт записан на claude-2, поэтому второй ход стартует с claude-2.
    [Fact]
    public async Task Кулдаун_НеТрогаетПодпискиПула_СледующийХодНачинаетсяСНей()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:kimi:ApiKey"] = "sk-kimi",
            ["LlmProviders:kimi:AnthropicBaseUrl"] = "https://kimi.example.com",
            ["LlmProviders:kimi:Models:0:Id"] = "kimi-k3",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("claude", "claude-2");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, providers, model: "opus", provider: "claude",
            chain: ["opus", "kimi-k3"], effectiveModel: () => "opus", health: health);
        // Ход 1: claude × opus — 529 (ProviderError), ротация на claude-2 — успех.
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("529")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода 1");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение хода 1");

        // Кулдаун на ключе подписки пула НЕ поставлен (Major 2) — иначе второй ход ушёл бы на kimi.
        health.IsUnavailable("claude").Should().BeFalse("подписки пула не помечаются кулдауном");
        // Тихая ротация оставила чат на claude-2 (где прошёл ход и лежит свежий транскрипт).
        inner.Info.Provider.Should().Be("claude-2", "после тихой ротации Provider не восстанавливается");

        // Ход 2: стартовая подмена проверяет кулдаун «claude-2» → false → старт с opus/claude-2.
        inner.Scripts.Enqueue(() => inner.Emit(Success()));
        await sut.SendMessageAsync("ещё");
        await WaitForAsync(() => inner.Attempts.Count >= 3, "старт хода 2");

        // Последняя попытка — старт второго хода с claude-2 × opus (в пуле Claude), а не kimi-k3.
        inner.Attempts[^1].Should().Be(("claude-2", "opus"),
            "второй ход стартует с подписки пула (claude-2 после тихой ротации), а не со шага 2 цепочки");
    }

    // Minor 4: покомпонентный CAS restore. Пользователь сменил во время хода ТОЛЬКО модель
    // (провайдер остался подменённым) — модель не восстанавливаем (ручной выбор), а провайдер
    // восстанавливаем. Раньше попарный CAS блокировал восстановление провайдера из-за модели.
    [Fact]
    public async Task Restore_ПокомпонентныйCAS_ПровайдерВосстанавливаетсяНезависимо()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "deepseek-chat"]);
        var session = inner.Info;
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // acc-a → шаг цепочки deepseek
        inner.Scripts.Enqueue(() =>
        {
            // Во время успешной попытки пользователь сменил ТОЛЬКО модель (провайдер deepseek
            // остался подменённым applied). Покомпонентный CAS: модель не трогаем, провайдер вернём.
            session.Model = "manual-choice";   // ≠ deepseek-chat → модель не восстанавливается
            inner.Emit(Success());
        });

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
        await WaitForAsync(() => !sut.FallbackTurnActive, "restore в finally");

        // Модель — ручной выбор пользователя (не перетёрта), провайдер — восстановлен в acc-a.
        session.Model.Should().Be("manual-choice", "ручная модель не перетёрта (CAS по модели не прошёл)");
        session.Provider.Should().Be("acc-a", "провайдер восстановлен покомпонентно (CAS по провайдеру прошёл)");
    }

    // --- Сохранение свежего транскрипта хода при restore (регрессия волны 2) ---
    //
    // TranscriptMigrator.TryMigrate — это File.Copy, а не move: ход на профиле A поймал ошибку
    // → транскрипт скопирован A→B → финальный ответ CLI записан ТОЛЬКО в профиль B. Восстановить
    // Provider в A — и следующий ход на --resume с A не вспомнит свой ответ, а TryPoolFailover
    // ещё и затрёт свежий B устаревшей копией A→B. Поэтому restore различает тип последней подмены:
    //   • тихая ротация подписки того же пула — Provider оставляем новым (транскрипт там);
    //   • смена типа поставщика — Provider восстанавливаем, но перед этим копируем транскрипт обратно.

    // Провайдер deepseek с профилем во временной папке (claude-profiles/deepseek). ClaudeUserProfileDir
    // указывает на несуществующую папку → синк настроек из ~/.claude не идёт (чистый тестовый профиль).
    private static LlmProviderRegistry BuildProvidersInDir(string baseDir)
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(baseDir, "projects.json"),
            ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Цепочка сторонних провайдеров p1..pN (модели m1..mN), каждый со своим профилем во временной
    // папке (claude-profiles/p{i}). Нужна для тестов переноса транскрипта по цепочке подмен:
    // у каждого шага свой физический профиль, куда копируется транскрипт.
    private static LlmProviderRegistry BuildChainProvidersInDir(string baseDir, int count)
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(baseDir, "projects.json"),
            ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
        };
        for (var i = 1; i <= count; i++)
        {
            dict[$"LlmProviders:p{i}:ApiKey"] = $"sk-{i}";
            dict[$"LlmProviders:p{i}:AnthropicBaseUrl"] = $"https://p{i}.example.com";
            dict[$"LlmProviders:p{i}:Models:0:Id"] = $"m{i}";
        }
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Перехват логов адаптера: проверяем, что провал обратного переноса не прошёл молча.
    private sealed class SpyLogger : ILogger
    {
        public List<(LogLevel Level, string Message)> Entries { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
            => Entries.Add((logLevel, formatter(state, exception)));
    }

    // (а) Тихая ротация подписки того же пула: Provider остаётся новым, обратного переноса нет.
    // Ход на acc-a поймал 429 → ротация на acc-b (тихо, IsProviderSwitch:false) → успех на acc-b.
    // Свежий ответ записан в профиль acc-b, поэтому чат оставляем на acc-b (транскрипт консистентен).
    [Fact]
    public async Task ТихаяРотацияПула_ProviderОстаётсяНовым_ТранскриптНеКопируетсяНазад()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_silent_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-silent";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var subAccA = Path.Combine(baseDir, "claude-profiles", "sub-acc-a");
            var subAccB = Path.Combine(baseDir, "claude-profiles", "sub-acc-b");
            var accAFile = Path.Combine(subAccA, "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet" });
            inner.Sink = sut.HandleMessageAsync;
            var accBFile = Path.Combine(subAccB, "projects", flat, csid + ".jsonl");
            // acc-a — 429 → тихая ротация на acc-b (копия acc-a→acc-b). acc-b — успех + ответ CLI.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(accBFile, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Тихая ротация: Provider остался новым (acc-b) — там, где прошёл ход и лежит транскрипт.
            session.Provider.Should().Be("acc-b", "после тихой ротации Provider не восстанавливается");
            session.Model.Should().Be("sonnet");
            // Обратного переноса НЕ было: acc-a хранит исходный транскрипт без свежего ответа.
            File.ReadAllText(accAFile).Should().NotContain("ANSWER",
                "обратный перенос при тихой ротации не вызывается");
            // Свежий ответ остался в acc-b (там, где ход реально прошёл).
            File.ReadAllText(accBFile).Should().Contain("ANSWER");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // ADR-016 3.7: у локального проекта транскрипт живёт на устройстве, провайдера выбирает
    // шлюз — фолбэк не ищет и не копирует файл по серверному пути. Ловушка: одноимённый
    // транскрипт в профиле acc-a на сервере; ротация на acc-b обязана пройти без копии.
    [Fact]
    public async Task ЛокальныйПроект_РотацияПула_ТранскриптНеПереносится()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_local_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a", "acc-b");
            var rootPath = Path.Combine(baseDir, "workdir");
            const string csid = "csid-local";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var accAFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-a", "projects", flat, csid + ".jsonl");
            var accBFile = Path.Combine(baseDir, "claude-profiles", "sub-acc-b", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "TRAP");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet" }, transcriptOnServer: false);
            inner.Sink = sut.HandleMessageAsync;
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() => inner.Emit(Success()));

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            session.Provider.Should().Be("acc-b", "ротация проходит — переносить на сервере нечего");
            File.Exists(accBFile).Should().BeFalse("файл по серверному пути локальному чату чужой");
            File.ReadAllText(accAFile).Should().Be("TRAP");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // (б) Смена типа поставщика (шаг цепочки): Model/Provider восстановлены И транскрипт перенесён
    // обратно в профиль исходного провайдера. Проверяем факт наличия файла во временных профилях,
    // а не поле в памяти: acc-a после хода должен содержать свежий ответ, скопированный из deepseek.
    [Fact]
    public async Task СменаПоставщика_ModelProviderВосстановлены_ТранскриптПеренесёнНазад()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_switch_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-switch";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var subAccA = Path.Combine(baseDir, "claude-profiles", "sub-acc-a");
            var deepseek = Path.Combine(baseDir, "claude-profiles", "deepseek");
            var accAFile = Path.Combine(subAccA, "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet", "deepseek-chat" });
            inner.Sink = sut.HandleMessageAsync;
            var deepseekFile = Path.Combine(deepseek, "projects", flat, csid + ".jsonl");
            // acc-a — 429 → шаг цепочки deepseek (копия acc-a→deepseek). deepseek — успех + ответ CLI.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(deepseekFile, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Смена поставщика: Model и Provider восстановлены в исходные (иначе пара opus × kimi).
            session.Model.Should().Be("sonnet", "модель восстановлена после смены поставщика");
            session.Provider.Should().Be("acc-a", "провайдер восстановлен после смены поставщика");
            // Обратный перенос: свежий ответ скопирован из deepseek в профиль acc-a — иначе
            // следующий ход на --resume с acc-a не нашёл бы ответ модели.
            File.ReadAllText(accAFile).Should().Contain("ANSWER",
                "после restore транскрипт перенесён обратно в профиль исходного провайдера");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // (в) Провал обратного переноса не роняет ход и не проходит молча: Model/Provider восстановлены,
    // result доставлен, в логе — Warning с id сессии. Профиль deepseek пустеет до restore →
    // TranscriptMigrator.TryMigrate не находит транскрипт и возвращает false.
    [Fact]
    public async Task СменаПоставщика_ПровалОбратногоПереноса_НеРоняетХод_ПишетWarning()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_fail_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-fail";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var subAccA = Path.Combine(baseDir, "claude-profiles", "sub-acc-a");
            var deepseek = Path.Combine(baseDir, "claude-profiles", "deepseek");
            var accAFile = Path.Combine(subAccA, "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            File.WriteAllText(accAFile, "QUESTION");

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var spy = new SpyLogger();
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet", "deepseek-chat" }, log: spy);
            inner.Sink = sut.HandleMessageAsync;
            var deepseekFile = Path.Combine(deepseek, "projects", flat, csid + ".jsonl");
            // acc-a — 429 → шаг цепочки deepseek (копия acc-a→deepseek). deepseek — успех, НО транскрипт
            // в deepseek пропал к моменту restore (профиль удалили/диск упал) → обратный перенос не найдёт источник.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                if (File.Exists(deepseekFile)) File.Delete(deepseekFile);
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Ход не роняется: Model/Provider восстановлены, result доставлен успехом.
            session.Model.Should().Be("sonnet");
            session.Provider.Should().Be("acc-a");
            Downstream().OfType<ResultMessage>().Should().ContainSingle()
                .Which.Subtype.Should().Be("success");
            // Провал переноса не прошёл молча: Warning с id сессии и признаком обратного переноса.
            spy.Entries.Should().Contain(e => e.Level == LogLevel.Warning
                && e.Message.Contains("Обратный перенос") && e.Message.Contains(csid),
                "провал обратного переноса пишется в лог с id сессии");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // --- Стартовая подмена по кулдауну: перенос транскрипта (Major) ---

    // Major: стартовый сторонний провайдер в кулдауне → старт сразу с живого шага цепочки.
    // Транскрипт обязан переехать в профиль шага ДО подмены: иначе --resume не найдёт разговор,
    // ход упадёт (класс None), и чат встанет колом до TTL кулдауна, хотя оба провайдера живы.
    // Здесь: p-dead в кулдауне, история лежит в профиле p-dead → после стартовой подмены она
    // оказывается в профиле p-alive (куда пойдёт --resume), а свежий ответ копируется обратно в p-dead.
    [Fact]
    public async Task СтартоваяПодмена_Кулдаун_ПереноситТранскриптВПрофильШага()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_start_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            // p-dead / p-alive — сторонние провайдеры со своими профилями во временной папке.
            var dict = new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(baseDir, "projects.json"),
                ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
                ["LlmProviders:p-dead:ApiKey"] = "sk-d",
                ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
                ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
                ["LlmProviders:p-alive:ApiKey"] = "sk-a",
                ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
                ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
            };
            var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
            var pool = BuildPool("acc-a");
            var health = new ProviderHealthRegistry();
            health.MarkUnavailable("p-dead");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-start";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var deadDir = Path.Combine(baseDir, "claude-profiles", "p-dead", "projects", flat);
            var aliveDir = Path.Combine(baseDir, "claude-profiles", "p-alive", "projects", flat);
            Directory.CreateDirectory(deadDir);
            File.WriteAllText(Path.Combine(deadDir, csid + ".jsonl"), "HISTORY");

            var session = new Session { Model = "m-dead", Provider = "p-dead", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "m-dead", "m-alive" }, health: health);
            inner.Sink = sut.HandleMessageAsync;
            var aliveFile = Path.Combine(aliveDir, csid + ".jsonl");
            // Стартовая подмена (миграция p-dead→p-alive) выполняется до первой попытки, поэтому
            // первая попытка идёт на p-alive — туда и дописываем ответ CLI.
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(aliveFile, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Одна попытка — сразу на живом шаге p-alive (стартовая подмена сработала).
            inner.Attempts.Should().ContainSingle();
            inner.Attempts[0].Should().Be(("p-alive", "m-alive"), "старт с живого шага, а не с кулдаунного p-dead");
            // Транскрипт перенесён в профиль шага p-alive — иначе --resume не нашёл бы разговор.
            File.Exists(aliveFile).Should().BeTrue("транскрипт перенесён в профиль шага p-alive");
            File.ReadAllText(aliveFile).Should().Contain("HISTORY", "история переехала из p-dead в p-alive");
            // Свежий ответ скопирован обратно в профиль исходного провайдера (restore при смене поставщика).
            File.ReadAllText(Path.Combine(deadDir, csid + ".jsonl")).Should().Contain("ANSWER",
                "после restore ответ перенесён обратно в профиль p-dead");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Major, fail-open: при провале переноса транскрипта стартовая подмена НЕ применяется —
    // остаёмся на исходной паре, и ход идёт (кулдаун — наблюдение, а не запрет). Здесь транскрипт
    // есть в источнике, но приёмник заблокирован (по пути целевого файла лежит ДИРЕКТОРИЯ) →
    // копия падает → TryMigrateTranscript(false) → подмена отменяется, попытка уходит на p-dead.
    // (До фикса инцидента 14.08.2026 провалом считалось и «транскрипта нет в источнике» —
    // теперь это «переносить нечего», поэтому ошибку копии приходится устраивать блокировкой.)
    [Fact]
    public async Task СтартоваяПодмена_ПровалПереноса_FailOpen_ОстаётсяНаИсходнойПаре()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_open_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var dict = new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(baseDir, "projects.json"),
                ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
                ["LlmProviders:p-dead:ApiKey"] = "sk-d",
                ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
                ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
                ["LlmProviders:p-alive:ApiKey"] = "sk-a",
                ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
                ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
            };
            var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
            var pool = BuildPool("acc-a");
            var health = new ProviderHealthRegistry();
            health.MarkUnavailable("p-dead");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            // Транскрипт ЕСТЬ в источнике, но в приёмнике по пути целевого файла создана
            // ДИРЕКТОРИЯ {csid}.jsonl — копия упадёт на любой ОС → TryMigrateTranscript(false).
            const string csid = "csid-open";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var deadDir = Path.Combine(baseDir, "claude-profiles", "p-dead", "projects", flat);
            Directory.CreateDirectory(deadDir);
            File.WriteAllText(Path.Combine(deadDir, csid + ".jsonl"), "HISTORY");
            Directory.CreateDirectory(Path.Combine(baseDir, "claude-profiles", "p-alive", "projects", flat, csid + ".jsonl"));
            var session = new Session { Model = "m-dead", Provider = "p-dead", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "m-dead", "m-alive" }, health: health);
            inner.Sink = sut.HandleMessageAsync;
            inner.Scripts.Enqueue(() => inner.Emit(Success()));

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Подмена НЕ применена: попытка ушла на исходную пару p-dead × m-dead.
            inner.Attempts.Should().ContainSingle();
            inner.Attempts[0].Should().Be(("p-dead", "m-dead"), "провал переноса → остаёмся на исходной паре");
            // Стартовая пара не изменилась — маркера подмены нет.
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
            session.Model.Should().Be("m-dead");
            session.Provider.Should().Be("p-dead");
            Downstream().OfType<ResultMessage>().Should().ContainSingle()
                .Which.Subtype.Should().Be("success", "ход пошёл на исходной паре (fail-open)");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Инцидент 21.11 (GLM → Kimi, 400 Invalid request на каждом --resume): история,
    // отвеченная GLM, содержит провайдеро-специфичную пару mcp_tool_use/mcp_tool_result
    // (webReader). Стартовая подмена p-glm (кулдаун) → шаг цепочки p-kimi переносит
    // транскрипт с нормализацией — разные типы поставщика. В целевой копии блоки
    // tool_use/tool_result без server_name; соседние thinking/text и исходник не тронуты.
    [Fact]
    public async Task СтартоваяПодмена_McpИсторияGLM_НормализуетсяВПрофилеШага()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_norm_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var dict = new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(baseDir, "projects.json"),
                ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
                ["LlmProviders:p-glm:ApiKey"] = "sk-g",
                ["LlmProviders:p-glm:AnthropicBaseUrl"] = "https://glm.example.com",
                ["LlmProviders:p-glm:Models:0:Id"] = "m-glm",
                ["LlmProviders:p-kimi:ApiKey"] = "sk-k",
                ["LlmProviders:p-kimi:AnthropicBaseUrl"] = "https://kimi.example.com",
                ["LlmProviders:p-kimi:Models:0:Id"] = "m-kimi",
            };
            var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
            var pool = BuildPool("acc-a");
            var health = new ProviderHealthRegistry();
            health.MarkUnavailable("p-glm");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-norm";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var glmDir = Path.Combine(baseDir, "claude-profiles", "p-glm", "projects", flat);
            var kimiDir = Path.Combine(baseDir, "claude-profiles", "p-kimi", "projects", flat);
            Directory.CreateDirectory(glmDir);
            // Фикстура webReader GLM: пара mcp_tool_use/mcp_tool_result + соседние блоки
            var body =
                "{\"parentUuid\":\"u1\",\"type\":\"assistant\",\"message\":{\"id\":\"msg-glm\",\"role\":\"assistant\"," +
                "\"model\":\"m-glm\",\"content\":[" +
                "{\"type\":\"thinking\",\"thinking\":\"смотрю\",\"signature\":null}," +
                "{\"type\":\"mcp_tool_use\",\"id\":\"call_abc\",\"name\":\"webReader\",\"server_name\":\"web_reader\"," +
                "\"input\":{\"url\":\"https://example.com\"}}," +
                "{\"type\":\"text\",\"text\":\"Открываю\"}]}," +
                "\"timestamp\":\"2026-11-21T18:00:00.000Z\"}\n" +
                "{\"parentUuid\":\"u2\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[" +
                "{\"type\":\"mcp_tool_result\",\"tool_use_id\":\"call_abc\",\"content\":[{\"type\":\"text\",\"text\":\"страница\"}]}" +
                "]},\"timestamp\":\"2026-11-21T18:01:00.000Z\"}\n";
            File.WriteAllText(Path.Combine(glmDir, csid + ".jsonl"), body);

            var session = new Session { Model = "m-glm", Provider = "p-glm", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "m-glm", "m-kimi" }, health: health);
            inner.Sink = sut.HandleMessageAsync;
            // Ответ дописывается в kimi-профиль (туда идёт ход под подменой)
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(Path.Combine(kimiDir, csid + ".jsonl"), "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Стартовая подмена сработала: одна попытка — на p-kimi × m-kimi
            inner.Attempts.Should().ContainSingle();
            inner.Attempts[0].Should().Be(("p-kimi", "m-kimi"), "старт с живого шага цепочки");
            // Целевая копия (kimi-профиль) нормализована: tool_use/tool_result без server_name
            var kimiLines = File.ReadAllText(Path.Combine(kimiDir, csid + ".jsonl"));
            kimiLines.Should().NotContain("mcp_tool_use").And.NotContain("mcp_tool_result").And.NotContain("server_name");
            kimiLines.Should().Contain("\"type\":\"tool_use\"").And.Contain("\"type\":\"tool_result\"");
            // Соседние блоки пережили нормализацию
            kimiLines.Should().Contain("\"type\":\"thinking\"").And.Contain("\"type\":\"text\"");
            // Restore (обратный перенос p-kimi → p-glm) тоже нормализует — обе копии в форме,
            // которую принимает любой приёмник
            var glmLines = File.ReadAllText(Path.Combine(glmDir, csid + ".jsonl"));
            glmLines.Should().NotContain("mcp_tool_use").And.NotContain("server_name");
            glmLines.Should().Contain("\"type\":\"tool_use\"").And.Contain("ANSWER");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Управляемые часы для кулдауна реестра (тот же приём, что MutableTime в AudioEditJobServiceTests):
    // тест шагает TTL без sleep; боевой путь — системный UTC (конструктор без часов).
    private sealed class MutableTime : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UtcNow;
        public void Advance(TimeSpan by) => _now += by;
        public override DateTimeOffset GetUtcNow() => _now;
    }

    // ===== Аккаунты стороннего провайдера (LlmProviders:{key}:Accounts) =====
    // Инцидент 2026-12-04: у OpenCode Go кончился лимит (402), второй подписки провайдер не знал —
    // ход шёл сразу по цепочке. Теперь квота/auth/окно — свойство аккаунта: пауза ставится аккаунту
    // попытки, ход повторяется на соседнем аккаунте ТОЙ ЖЕ пары (тихо, без подмены и маркера).
    private static LlmProviderRegistry TwoAccountRegistry(ProviderHealthRegistry health) =>
        new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmProviders:opencode-go:ApiKey"] = "oc-main",
            ["LlmProviders:opencode-go:AnthropicBaseUrl"] = "https://oc.example.com",
            ["LlmProviders:opencode-go:Models:0:Id"] = "oc-model",
            ["LlmProviders:opencode-go:Accounts:0:Id"] = "2",
            ["LlmProviders:opencode-go:Accounts:0:ApiKey"] = "oc-second",
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        }).Build(), health: health);

    [Fact]
    public async Task АккаунтыПровайдера_402НаОсновном_ПовторНаВтором_БезПодменыИЦепочки()
    {
        var health = new ProviderHealthRegistry();
        var providers = TwoAccountRegistry(health);
        var (sut, inner) = BuildSut(BuildPool("acc-a"), providers, model: "oc-model", provider: "opencode-go",
            chain: ["oc-model", "deepseek-chat"], health: health);

        inner.Scripts.Enqueue(() => inner.Emit(ApiError("402")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().Equal([("opencode-go", "oc-model"), ("opencode-go", "oc-model")],
            "повтор той же пары на соседнем аккаунте, цепочка не тронута");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("ротация аккаунтов тихая");
        health.UnavailableReason("opencode-go").Should().Be("usage_limit", "пауза — основному аккаунту");
        health.IsUnavailable("opencode-go#2").Should().BeFalse("второй аккаунт ответил и жив");
        providers.IsProviderUnavailable("opencode-go", health).Should().BeFalse("провайдер жив, пока жив хоть один аккаунт");
        providers.PickAccount(providers.GetByKey("opencode-go")!)!.Key.Should().Be("opencode-go#2",
            "следующие ходы стартуют на живом аккаунте");
    }

    [Fact]
    public async Task АккаунтыПровайдера_ОбаИсчерпаны_ХодИдётПоЦепочке()
    {
        var health = new ProviderHealthRegistry();
        var providers = TwoAccountRegistry(health);
        var (sut, inner) = BuildSut(BuildPool("acc-a"), providers, model: "oc-model", provider: "opencode-go",
            chain: ["oc-model", "deepseek-chat"], health: health);

        inner.Scripts.Enqueue(() => inner.Emit(ApiError("402")));
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("402")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().Equal([("opencode-go", "oc-model"), ("opencode-go", "oc-model"), ("deepseek", "deepseek-chat")]);
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Reason.Should().Be("usage_limit");
        providers.IsProviderUnavailable("opencode-go", health).Should().BeTrue("оба аккаунта на паузе");
    }

    // ===== Пауза аккаунта RateLimit по сроку провайдера (инцидент 2026-12-08) =====

    [Fact]
    public async Task АккаунтыПровайдера_429ССроком_ПаузаПоСрокуАНеПятьМинут()
    {
        var health = new ProviderHealthRegistry();
        var providers = TwoAccountRegistry(health);
        var (sut, inner) = BuildSut(BuildPool("acc-a"), providers, model: "oc-model", provider: "opencode-go",
            chain: ["oc-model", "deepseek-chat"], health: health);
        // «Стоп» обрыву не нужен: Emit(Exited) по Interrupt завершает уборку мгновенно
        inner.OnInterrupt = () => inner.Emit(new ExitedMessage());

        // 429 с Retry-After 20 с (> дефолтного порога обрыва 12 с): оба аккаунта ушли на паузу,
        // ход продолжился на DeepSeek
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 20_000, "429", "rate limited")));
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 20_000, "429", "rate limited")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().Equal([("opencode-go", "oc-model"), ("opencode-go", "oc-model"), ("deepseek", "deepseek-chat")]);
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Reason.Should().Be("rate_limit");
        var now = DateTimeOffset.UtcNow;
        health.UnavailableUntil("opencode-go").Should().BeCloseTo(now.AddSeconds(20), TimeSpan.FromSeconds(5),
            "срок провайдера (Retry-After 20 с), а не фиксированные 5 минут");
        health.UnavailableUntil("opencode-go#2").Should().BeCloseTo(now.AddSeconds(20), TimeSpan.FromSeconds(5));
        (health.UnavailableUntil("opencode-go")!.Value - now).Should().BeLessThan(TimeSpan.FromMinutes(1),
            "пауза по сроку провайдера заметно короче прежних 5 минут");
    }

    // Без срока (result-based 429 без Retry-After) — прежние CooldownMinutes.
    [Fact]
    public async Task АккаунтыПровайдера_429БезСрока_ПрежниеПятьМинут()
    {
        var health = new ProviderHealthRegistry();
        var providers = TwoAccountRegistry(health);
        var (sut, inner) = BuildSut(BuildPool("acc-a"), providers, model: "oc-model", provider: "opencode-go",
            chain: ["oc-model", "deepseek-chat"], health: health);

        // 429 без срока: оба аккаунта уходят на паузу CooldownMinutes, ход продолжился на DeepSeek
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().Equal([("opencode-go", "oc-model"), ("opencode-go", "oc-model"), ("deepseek", "deepseek-chat")]);
        var now = DateTimeOffset.UtcNow;
        health.UnavailableUntil("opencode-go").Should().BeCloseTo(now.AddMinutes(ProviderHealthRegistry.CooldownMinutes),
            TimeSpan.FromMinutes(2), "срок провайдер не сообщал — прежний TTL");
        health.UnavailableUntil("opencode-go#2").Should().BeCloseTo(now.AddMinutes(ProviderHealthRegistry.CooldownMinutes),
            TimeSpan.FromMinutes(2));
    }

    // Провайдер с Retry-порогом 100 мс и «мёртвым» вторым шагом цепочки (без ApiKey):
    // после обрыва ожидания повтора цепочка кандидата не даёт — next is null.
    private static LlmProviderRegistry RetryProviderWithDeadStep() =>
        new(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmProviders:Retry:AbortRetryDelayMs"] = "100",
            ["LlmProviders:oc:ApiKey"] = "k",
            ["LlmProviders:oc:AnthropicBaseUrl"] = "https://oc.example.com",
            ["LlmProviders:oc:Models:0:Id"] = "oc-model",
            ["LlmProviders:dead:AnthropicBaseUrl"] = "https://dead.example.com",
            ["LlmProviders:dead:Models:0:Id"] = "dead-chat",
        }).Build(), health: null);

    // Последний живой шаг на короткой паузе RateLimit: цепочка кандидата не даёт (второй шаг
    // не настроен) — ход дожидается паузы и повторяет той же пары вместо «Ни одна не ответила».
    [Fact]
    public async Task ХодНаПоследнемШаге_КороткийRateLimit_ДожидаетсяИПовторяет()
    {
        var providers = RetryProviderWithDeadStep();
        var (sut, inner) = BuildSut(BuildPool("acc-a"), providers, model: "oc-model", provider: "oc",
            chain: ["oc-model", "dead-chat"]);
        inner.OnInterrupt = () => inner.Emit(new ExitedMessage());

        // 429 с Retry-After 150 мс (≥ Retry-порога 100 мс): обрыв → next is null → ожидание ~150 мс → повтор
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 150, "429", "rate limited")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().Equal([("oc", "oc-model"), ("oc", "oc-model")],
            "одна короткая пауза — дождаться и повторить той же пары");
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success", "ход состоялся, а не «Ни одна не ответила»");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмен не было");
    }

    // Пауза дольше порога (35 с > 30 с) — ждать нечего: честный финал, ожидания нет.
    [Fact]
    public async Task ХодНаПоследнемШаге_ДолгаяПаузаRateLimit_ЧестныйФиналБезОжидания()
    {
        var providers = RetryProviderWithDeadStep();
        var (sut, inner) = BuildSut(BuildPool("acc-a"), providers, model: "oc-model", provider: "oc",
            chain: ["oc-model", "dead-chat"]);
        inner.OnInterrupt = () => inner.Emit(new ExitedMessage());

        // 429 с Retry-After 35 с: больше RateLimitWaitThreshold — ход завершается ошибкой сразу
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 35_000, "429", "rate limited")));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(1, "долгую паузу не ждём — честный финал");
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("error");
    }

    // ===== GLM-Q1: [1310] Weekly/Monthly Limit Exhausted → UsageLimit → общий кулдаун GLM =====
    // Цепочка: glm-a → glm-b (ОДНА ключевая запись «glm», одна квота) → deepseek. Первая попытка
    // на GLM — боевой обезличенный [1310]… с статусом 429: класс UsageLimit → штатный
    // MarkQuotaExhausted(currentKey) → шаг glm-b остывший (тот же ключ) и пропускается —
    // подмена сразу на DeepSeek: ровно две попытки, второй GLM не вызывается. Следующий ход
    // внутри TTL стартует сразу с DeepSeek (стартовая подмена, Substitutions=0); после шага
    // часов за TTL первая попытка снова GLM.
    // До исправления (baseline): [1310] с 429 классифицировался как RateLimit, ключ GLM не
    // помечался — три попытки (glm-a, glm-b, deepseek), Substitutions=2, Reason маркера
    // «rate_limit», а не «usage_limit».
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task GlmQuotaExhausted1310_ОбщийКулдаунДвухGlm_ВторойНеВызывается(bool withPriorDiagnostic)
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:glm:ApiKey"] = "sk-glm",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com",
            ["LlmProviders:glm:Models:0:Id"] = "glm-a",
            ["LlmProviders:glm:Models:1:Id"] = "glm-b",
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
        var pool = BuildPool("acc-a");
        var clock = new MutableTime();
        var health = new ProviderHealthRegistry(clock);

        var bus = new TurnEventBus();
        var passports = new List<TurnRunPassport>();
        bus.OnNotification<TurnCompleted>(e =>
        {
            if (e.Passport is null) return Task.CompletedTask;
            lock (passports) passports.Add(e.Passport);
            return Task.CompletedTask;
        });

        var (sut, inner) = BuildSut(pool, providers, model: "glm-a", provider: "glm",
            chain: ["glm-a", "glm-b", "deepseek-chat"], health: health, events: bus);

        void EnqueueGlmFailure() => inner.Scripts.Enqueue(() =>
        {
            // Два сообщения проверяют склейку самим адаптером, а не только готовый ErrorText.
            if (withPriorDiagnostic)
                inner.Emit(new ErrorMessage("Предшествующая диагностика CLI", ExpectResultFollows: true));
            inner.Emit(new ErrorMessage("Квота исчерпана", ExpectResultFollows: true,
                Details: GlmQuotaSamples.ProductionError));
            inner.Emit(ApiError("429"));
        });
        void EnqueueSuccess() => inner.Scripts.Enqueue(() => inner.Emit(Success()));

        // Ход 1: GLM-A падает [1310] → остывший GLM-B пропущен → DeepSeek отвечает.
        // Скрипт ровно два: на исправленном коде их хватает; на baseline (до исправления)
        // второй GLM вызывался и забирал Success себе — тест краснеет на NotContain(glm-b).
        EnqueueGlmFailure();
        EnqueueSuccess();

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(2, "ровно две попытки: GLM-A → DeepSeek");
        inner.Attempts[0].Should().Be(("glm", "glm-a"));
        inner.Attempts.Should().NotContain(a => a.Model == "glm-b",
            "второй GLM той же квоты не вызывается: шаг остывшего ключа пропускается");
        inner.Attempts[1].Should().Be(("deepseek", "deepseek-chat"));

        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Reason.Should().Be("usage_limit", "причина подмены — исчерпание квоты, а не rate limit");

        var p1 = passports.Should().ContainSingle().Which;
        p1.Substitutions.Should().Be(1, "одна подмена по ошибке: GLM-A → DeepSeek");
        p1.LastErrorClass.Should().Be("usage_limit");

        // Ключ GLM помечен полным TTL; чужие ключи чистые: deepseek — другой провайдер,
        // подписка пула Claude — её здоровье ведёт пул, не реестр (ADR-007 §4.3).
        health.IsUnavailable("glm").Should().BeTrue();
        health.UnavailableReason("glm").Should().Be("usage_limit");
        health.IsUnavailable("deepseek").Should().BeFalse("независимый сторонний ключ не помечен");
        pool.IsExhausted("acc-a").Should().BeFalse("подписка пула Claude остаётся вне кулдауна");

        // Ход 2 внутри TTL: стартовая подмена — старт сразу с живого DeepSeek, ни одной
        // попытки на GLM; Substitutions=0 — стартовая подмена не тратит бюджет подмен.
        EnqueueSuccess();
        await sut.SendMessageAsync("сделай ещё");
        await WaitForAsync(() => passports.Count >= 2, "второй паспорт");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(3, "ход 2 — одна попытка");
        inner.Attempts[2].Should().Be(("deepseek", "deepseek-chat"), "старт внутри TTL — с живого шага");
        passports[1].Substitutions.Should().Be(0, "стартовая подмена — выбор стартовой точки, не подмена по ошибке");
        passports[1].Attempts.Should().Be(1);

        // Часы за TTL+1с: кулдаун истёк (half-open) — следующая попытка снова GLM.
        clock.Advance(TimeSpan.FromMinutes(ProviderHealthRegistry.QuotaCooldownMinutes) + TimeSpan.FromSeconds(1));
        health.IsUnavailable("glm").Should().BeFalse("после шага за TTL ключ остыл");

        EnqueueSuccess();
        await sut.SendMessageAsync("третий");
        await WaitForAsync(() => passports.Count >= 3, "третий паспорт");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации");

        inner.Attempts.Should().HaveCount(4, "ход 3 — одна попытка");
        inner.Attempts[3].Should().Be(("glm", "glm-a"), "после истечения TTL первая попытка снова GLM");
        Downstream().OfType<ProviderSwitchedMessage>().Should().HaveCount(2,
            "третий ход — без подмены (стартовая подмена была только во втором)");
    }

    // Несколько подмен подряд (шаг → шаг → шаг): обратный перенос в finally идёт из ПОСЛЕДНЕГО
    // профиля цепочки (где прошёл ход и записан свежий ответ), а не из первого/промежуточного.
    // Цепочка m1(p1) → m2(p2) → m3(p3); ответ CLI пишется только в профиль p3; после хода он
    // должен оказаться в p1 (исходный провайдер, куда вернётся --resume). Если бы копия шла из
    // p1/p2 — ответ бы в p1 не попал.
    [Fact]
    public async Task НесколькоПодменПодряд_КопияНазадИзПоследнегоПрофиляЦепочки()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_chain_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildChainProvidersInDir(baseDir, 3);   // p1/m1, p2/m2, p3/m3
            var pool = BuildPool("acc-a");   // одна подписка — m1 сторонний, ротаций пула нет
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-chain";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            string Profile(int i) => Path.Combine(baseDir, "claude-profiles", $"p{i}", "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(Profile(1))!);
            File.WriteAllText(Profile(1), "HISTORY");

            var session = new Session { Model = "m1", Provider = "p1", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "m1", "m2", "m3" });
            inner.Sink = sut.HandleMessageAsync;
            // m1/p1 — сбой → шаг m2/p2 (копия p1→p2). m2/p2 — сбой → шаг m3/p3 (копия p2→p3).
            // m3/p3 — успех + ответ CLI пишется ТОЛЬКО в профиль p3.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(Profile(3), "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Три попытки — по одной на каждый шаг цепочки.
            inner.Attempts.Should().HaveCount(3);
            inner.Attempts[0].Should().Be(("p1", "m1"));
            inner.Attempts[1].Should().Be(("p2", "m2"));
            inner.Attempts[2].Should().Be(("p3", "m3"));
            // Исходный провайдер восстановлен.
            session.Provider.Should().Be("p1");
            session.Model.Should().Be("m1");
            // Свежий ответ скопирован из ПОСЛЕДНЕГО профиля (p3) в исходный (p1) — иначе следующий
            // ход на --resume из p1 не нашёл бы ответ модели.
            File.ReadAllText(Profile(1)).Should().Contain("ANSWER",
                "обратный перенос идёт из последнего профиля цепочки (p3), где записан ответ");
            // Подтверждение, что ответ жил только в p3: в промежуточном p2 его нет.
            File.Exists(Profile(2)).Should().BeTrue("p2 получил копию при прямом переносе p1→p2");
            File.ReadAllText(Profile(2)).Should().NotContain("ANSWER",
                "ответ записан только в p3 — значит, копия в p1 пришла именно из p3");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Регрессия ревью 2026-08-08 (sticky-флаг): за ход БЫЛА смена типа поставщика (шаг цепочки,
    // IsProviderSwitch:true), а ЗА НЕЙ — тихая ротация подписки того же пула (IsProviderSwitch:false).
    // Раньше appliedProviderSwitch = next.IsProviderSwitch присваивал тип ПОСЛЕДНЕЙ подмены (false),
    // и finally НЕ восстанавливал Provider/Model и НЕ переносил транскрипт обратно — пара
    // Model=deepseek-chat × Provider=claude-2 персистилась, а следующий ход по модели уходил в профиль
    // deepseek, где свежего ответа нет → молчаливая потеря хода из контекста CLI. После фикса флаг
    // накапливается (|=), restore отрабатывает полностью.
    //
    // Цепочка [deepseek-chat, opus]: шаг 1 (deepseek, сторонний) — сбой → шаг цепочки opus на подписку
    // пула claude (нативная, IsProviderSwitch:true) → 429 → тихая ротация на claude-2 (free) → успех.
    // Ответ CLI пишется только в профиль sub-claude-2; после хода должен оказаться в sub-claude (origProvider).
    [Fact]
    public async Task ШагЦепочкиЗатемТихаяРотация_ModelProviderВосстановлены_ТранскриптИзПоследнейПары()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_sticky_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var dict = new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(baseDir, "projects.json"),
                ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
                ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
                ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
                ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
            };
            var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
            var pool = BuildPool("claude", "claude-2");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-sticky";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            string Profile(string key) => Path.Combine(baseDir, "claude-profiles", key, "projects", flat, csid + ".jsonl");

            var persisted = new List<(string? Model, string? Provider)>();
            // origProvider = claude (ключ пула), чтобы шаг цепочки opus резолвился на подписку пула.
            var session = new Session { Model = "deepseek-chat", Provider = "claude", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "deepseek-chat", "opus" },
                persist: () => persisted.Add((session.Model, session.Provider)));
            inner.Sink = sut.HandleMessageAsync;

            // История лежит в стартовом профиле deepseek (currentKey на старте = deepseek по модели).
            Directory.CreateDirectory(Path.GetDirectoryName(Profile("deepseek"))!);
            File.WriteAllText(Profile("deepseek"), "HISTORY");
            var claude2File = Profile("sub-claude-2");

            // deepseek × deepseek-chat — 429 → шаг цепочки opus (на подписку пула claude).
            // claude × opus — 429 → тихая ротация на claude-2 (IsProviderSwitch:false).
            // claude-2 × opus — успех + ответ CLI пишется в профиль sub-claude-2.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(claude2File, "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Три попытки. Первая — стартовая пара сессии: origProvider=claude (ключ пула) выбран
            // так, чтобы шаг цепочки opus резолвился на подписку пула, а не на сторонний deepseek.
            // Реальный профиль транскрипта первой попытки — deepseek (по модели deepseek-chat),
            // поэтому HISTORY лежит в Profile("deepseek"); Attempts пишут Info.Provider, а не профиль.
            inner.Attempts.Should().HaveCount(3);
            inner.Attempts[0].Should().Be(("claude", "deepseek-chat"));
            inner.Attempts[1].Should().Be(("claude", "opus"), "шаг цепочки на подписку пула (смена поставщика)");
            inner.Attempts[2].Should().Be(("claude-2", "opus"), "тихая ротация подписки того же пула");
            // Маркер подмены — ровно один (только шаг цепочки); тихая ротация прошла без маркера.
            Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle();

            // Sticky-флаг: после шага цепочки + тихой ротации ОБА поля восстановлены.
            session.Model.Should().Be("deepseek-chat", "модель восстановлена (sticky-флаг не сброшен тихой ротацией)");
            session.Provider.Should().Be("claude", "провайдер восстановлен (тихая ротация не сбросила накопленный флаг)");
            // Свежий ответ скопирован из профиля последней пары (sub-claude-2) в исходный профиль (sub-claude).
            File.ReadAllText(Profile("sub-claude")).Should().Contain("ANSWER",
                "обратный перенос идёт из актуального профиля последней пары (sub-claude-2)");
            // Persist вызван с восстановленными значениями.
            persisted.Should().NotBeEmpty("restore после sticky-флага персистит восстановленные значения");
            persisted[^1].Model.Should().Be("deepseek-chat");
            persisted[^1].Provider.Should().Be("claude");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Находка ревью 2026-08-10 №1: после успешного хода с подменой restore вызывает
    // TryCopyTranscriptBack с preserveLongerDestination=false. Приёмник (acc-a) на момент
    // restore короче источника (deepseek после записи CLI) — функция обязана перезаписать,
    // иначе следующий ход на --resume из acc-a не нашёл бы свежий ответ модели.
    [Fact]
    public async Task preserveLongerDestination_false_on_success_no_dangling_turn()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_preserve_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var providers = BuildProvidersInDir(baseDir);
            var pool = BuildPool("acc-a");
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            const string csid = "csid-preserve";
            var flat = TranscriptMigrator.FlattenCwd(rootPath);
            var subAccA = Path.Combine(baseDir, "claude-profiles", "sub-acc-a");
            var deepseek = Path.Combine(baseDir, "claude-profiles", "deepseek");
            var accAFile = Path.Combine(subAccA, "projects", flat, csid + ".jsonl");
            Directory.CreateDirectory(Path.GetDirectoryName(accAFile)!);
            // Приёмник (dst) короче источника на момент restore: 800 байт истории прошлого хода.
            File.WriteAllText(accAFile, new string('Q', 800));

            var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = csid };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "sonnet", "deepseek-chat" });
            inner.Sink = sut.HandleMessageAsync;
            var deepseekFile = Path.Combine(deepseek, "projects", flat, csid + ".jsonl");
            // acc-a — 429 → шаг цепочки deepseek (прямой перенос acc-a→deepseek, файл = 800 байт).
            // deepseek — успех, CLI дописывает 192 'A' + "\nANSWER" (200 байт) → deepseek = 1000 байт.
            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));
            inner.Scripts.Enqueue(() =>
            {
                File.AppendAllText(deepseekFile, new string('A', 193) + "\nANSWER");
                inner.Emit(Success());
            });

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            // Provider/Model восстановлены, и главное — приёмник переписан на 1000 байт источника
            // несмотря на то, что до restore он был короче (800 < 1000). preserveLongerDestination=false
            // на успешном ходе перезаписывает безусловно, иначе --resume из acc-a потерял бы ответ.
            session.Provider.Should().Be("acc-a");
            session.Model.Should().Be("sonnet");
            new FileInfo(accAFile).Length.Should().Be(1000,
                "приёмник перезаписан 1000-байтным источником: preserve=false на успехе не отказывает перезаписать, когда dst < src");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // === Привязка терминальных событий к прогону (починка прод-дефекта 2026-08-09) ===

    // Симптом 1: намеренное прерывание хода (Interrupt ради очереди / «Стоп») не должно
    // классифицироваться как обрыв (Unreachable) и запускать подмену провайдера. На проде ход,
    // уже получивший события (gotEvent=true — модель начала отвечать), при прерывании умирал без
    // result → ProcessGone → Unreachable → подмена (33 ложных подмены за 3 дня, выели квоту
    // qwen3.8-max). Interrupt выставляет _userInterrupted, и ход завершается без фолбэка;
    // дополнительно outcome несёт InterruptedByUser — второй эшелон на случай, если проверка
    // _userInterrupted в цикле проиграет гонку с поздним обрывом.
    [Fact]
    public async Task НамеренныйInterrupt_ПриХодеССобытиями_ПодменыПровайдераНет()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new TextDeltaMessage("начал отвечать"));  // gotEvent=true: ход жив, события были
            sut.Interrupt();                                     // намеренное прерывание (ради очереди)
            inner.Emit(new ExitedMessage());                     // процесс убит, result не пришёл
        });

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "exited убитого процесса");

        inner.Attempts.Should().ContainSingle("намеренное прерывание — не ошибка доставки, фолбэка нет");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмена провайдера не запускается");
        pool.IsExhausted("acc-a").Should().BeFalse("Interrupt — не квота, подписка не банится");
    }

    // Симптом 2: осиротевший ExitedMessage приходит, когда оркестрация фолбэка уже снята
    // (_turn=null — ход завершился, финал ушёл downstream). Это «хвост» доживающего/позднего
    // процесса; SessionManager уже разобрал очередь по первому терминалу. Раньше такой Exited
    // уходил вниз и давал повторный разбор очереди (дублирующиеся авто-ходы «Персона-исполнитель
    // завершила»). Теперь ExitedMessage при снятой оркестрации глотается адаптером.
    [Fact]
    public async Task ОсиротевшийExited_ПослеЗавершённогоХода_НеИдётВниз()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // ход завершился успешно

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result завершённого хода");

        // Оркестрация снята — _turn=null. Поздний Exited доживающего процесса:
        var before = Downstream().Count;
        inner.Emit(new ExitedMessage());

        // Exited фильтруется адаптером и НЕ уходит downstream — иначе SessionManager получил бы
        // повторный терминал и запустил разбор очереди ещё раз.
        Downstream().OfType<ExitedMessage>().Should().BeEmpty("осиротевший Exited глотается адаптером");
        Downstream().Count.Should().Be(before, "никаких новых событий вниз не ушло");
    }

    // Симптом 2 (дополнение): осиротевший Exited фильтруется только при снятой оркестрации.
    // При активном ходе (turn есть) Exited от текущего прогона обязан дойти до SessionManager —
    // по нему разбирается очередь после намеренного прерывания (DrainOnExitedRun). Проверка, что
    // фильтр не отрезал штатный путь: Exited при активном turn уходит вниз как обычно.
    [Fact]
    public async Task Exited_ПриАктивномХоде_ИдётВнизКакТерминал()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(Success());              // result текущего хода
            inner.Emit(new ExitedMessage());    // выход процесса — оба при активном turn
        });

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "exited при активном ходе");

        // SettleAsync выпускает оба задержанных сообщения (result + exited) — фильтр осиротевших
        // их не трогает, они ушли пока turn был активен.
        Downstream().OfType<ResultMessage>().Should().ContainSingle();
        Downstream().OfType<ExitedMessage>().Should().ContainSingle();
    }

    // П3: доставка под активной оркестрацией (повторный авто-ход в ещё занятый чат) раньше шла
    // байпасом в _inner — невидимая очередь _turnLock без дедупа и фолбэк-защиты. Теперь ход
    // возвращается в серверную Pending через колбэк EnqueueBypass и дождётся конца оркестрации,
    // а OrchestrationDone в finally адаптера сигнализирует SessionManager разобрать очередь.
    [Fact]
    public async Task БайпасАктивнойОркестрации_ВозвратВPending_Вместо_Inner()
    {
        var pool = BuildPool("acc-a");
        var firstStarted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var drainSignaled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var requeued = new List<string>();
        var (sut, inner) = BuildSut(pool,
            enqueueBypass: (_, text, _, _, _) => { lock (requeued) requeued.Add(text); return Task.CompletedTask; },
            orchestrationDone: _ => drainSignaled.TrySetResult(true));
        inner.Sink = sut.HandleMessageAsync;

        // Первый ход: стартует оркестрацию и «зависает» (не эмитит result) — _turn остаётся активен.
        inner.Scripts.Enqueue(() => firstStarted.TrySetResult(true));
        _ = sut.SendMessageAsync("ход-1");
        await firstStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        sut.OrchestrationActive.Should().BeTrue("первый ход под оркестрацией, result ещё не пришёл");

        // Второй ход приходит, пока оркестрация активна — уходит в серверную Pending (колбэк),
        // а НЕ в _inner (inner.Attempts не должен вырасти на этом ходе).
        await sut.SendMessageAsync("доклад-в-занятый-чат");
        lock (requeued) requeued.Should().ContainSingle().Which.Should().Be("доклад-в-занятый-чат");
        inner.Attempts.Should().HaveCount(1, "байпасный ход НЕ уходит в _inner — он ждёт в серверной Pending");

        // Завершаем первый ход: оркестрация сбрасывает _turn и в finally сигнализирует DrainNextPending.
        inner.Emit(Success());
        await WaitForAsync(() => !sut.OrchestrationActive, "сброс _turn после result");
        await drainSignaled.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    // Без колбэка EnqueueBypass (тесты без SessionManager) адаптер откатывается к прежнему байпасу
    // в _inner — чтобы не терять ходы. OrchestrationDone при этом не вызывается (нечего разбирать).
    [Fact]
    public async Task БайпасБезКолбэка_ОткатВ_Inner()
    {
        var pool = BuildPool("acc-a");
        var firstStarted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var (sut, inner) = BuildSut(pool); // без enqueueBypass/orchestrationDone
        inner.Sink = sut.HandleMessageAsync;
        inner.Scripts.Enqueue(() => firstStarted.TrySetResult(true));
        _ = sut.SendMessageAsync("ход-1");
        await firstStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        await sut.SendMessageAsync("ход-2-байпас");
        // inner получил второй ход напрямую (откат к байпасу при отсутствии колбэка)
        inner.Attempts.Should().HaveCount(2);

        inner.Emit(Success());
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result первого хода");
    }

    // Инцидент 2026-08-11: чат «Проверка MCP vdi» уехал с opus на glm-5.2 при живой подписке.
    // Ход человека пришёл через 4 с после result предыдущего хода, а ещё через 3 с штатно умер
    // ДОЖИВАВШИЙ процесс предыдущего прогона — его exited резолвил попытку нового хода как
    // ProcessGone → Unreachable → подмена модели. Решение вынесено чистой функцией: метка
    // прогона в exited против снимка на начало попытки.
    [Fact]
    public void IsOwnExited_ЧужойПрогонНеРезолвитПопытку_СвойРезолвит()
    {
        // Снимок на начало попытки = 7 (последний ход подан предыдущему прогону).
        // Его exited несёт ту же метку — терминал чужого прогона.
        FallbackLlmSessionAdapter.IsOwnExited(exitedTurnSeq: 7, attemptTurnSeq: 7)
            .Should().BeFalse("прогон обслуживал ход, поданный ДО попытки — его смерть не наш обрыв");
        FallbackLlmSessionAdapter.IsOwnExited(exitedTurnSeq: 6, attemptTurnSeq: 7)
            .Should().BeFalse("прогон ещё старше — тем более чужой");
        // Ход попытки подан после снимка, поэтому его прогон несёт метку строго больше.
        FallbackLlmSessionAdapter.IsOwnExited(exitedTurnSeq: 8, attemptTurnSeq: 7)
            .Should().BeTrue("прогон принял ход этой попытки — его смерть = обрыв доставки");
        // Метки нет (адаптер без прогонов, тесты) — прежнее поведение.
        FallbackLlmSessionAdapter.IsOwnExited(exitedTurnSeq: 0, attemptTurnSeq: 0)
            .Should().BeTrue("метка недоступна — fail-open, иначе попытка зависла бы навсегда");
    }

    // Репро инцидента целиком: попытка идёт, приходит exited ПРЕДЫДУЩЕГО прогона (метка = снимку),
    // затем нормальный result собственного хода. Подмены модели быть не должно.
    [Fact]
    public async Task ExitedПредыдущегоПрогона_ПриЖивойПопытке_ПодменыНет()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);

        // Первый ход: завершается result'ом, но его процесс ещё доживает (exited пока не пришёл).
        inner.Scripts.Enqueue(() => inner.Emit(Success()));
        await sut.SendMessageAsync("первый ход");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result первого хода");
        var firstRunSeq = inner.SubmittedTurnSeq;

        // Второй ход человека — и на нём штатно умирает процесс ПЕРВОГО прогона.
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ExitedMessage(firstRunSeq));   // чужой терминал: ход в нём подан раньше
            inner.Emit(Success());                        // собственный ход отвечает штатно
        });

        await sut.SendMessageAsync("второй ход");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Count() == 2, "result второго хода");

        inner.Attempts.Should().HaveCount(2, "чужой exited не должен перезапускать ход");
        inner.Attempts[1].Provider.Should().Be("acc-a", "подписка не менялась");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмены модели нет");
        Downstream().OfType<ResultMessage>().Should().OnlyContain(r => r.Subtype == "success");
    }

    // Та же асимметрия, что в ветке _turn is null (SettleAsync → foreach held): чужой ExitedMessage
    // не должен оседать в turn.Held — иначе при успешном Settle он уйдёт downstream лишним терминалом
    // и триггернет в SessionManager повторный разбор очереди (та же природа, что симптом 2
    // инцидента 2026-08-10 — дублирующиеся авто-ходы «Персона-исполнитель завершила»). Защита
    // обязана стоять ДО turn.Hold, поэтому проверяем итог после полного цикла хода, а не только
    // отсутствие подмены (это разные утверждения — дописывать в ExitedПредыдущегоПрогона_…
    // нельзя, иначе переплетаются сценарии).
    [Fact]
    public async Task ExitedПредыдущегоПрогона_НеУходитDownstream_ПриУспешномХоде()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);

        inner.Scripts.Enqueue(() => inner.Emit(Success()));
        await sut.SendMessageAsync("первый ход");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result первого хода");
        var firstRunSeq = inner.SubmittedTurnSeq;

        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ExitedMessage(firstRunSeq));   // чужой терминал, метка = снимку попытки
            inner.Emit(Success());                        // собственный ход отвечает штатно
        });

        await sut.SendMessageAsync("второй ход");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Count() == 2, "result второго хода");
        // SettleAsync отработал — если бы чужой exited сидел в held, он бы уже уехал downstream.
        // Дополнительно ждём снятия _turn (finally) на случай гонки foreach с проверкой.
        await WaitForAsync(() => !sut.OrchestrationActive, "завершение оркестрации");

        Downstream().OfType<ExitedMessage>().Should().BeEmpty(
            "чужой ExitedMessage глотается до Held, иначе SettleAsync выпустит его downstream лишним терминалом");
        Downstream().OfType<ResultMessage>().Should().HaveCount(2);
        Downstream().OfType<ResultMessage>().Should().OnlyContain(r => r.Subtype == "success");
    }

    // Обратная сторона: exited СОБСТВЕННОГО прогона (метка = метке хода) по-прежнему
    // резолвит попытку как ProcessGone — обрыв доставки, ход перезапускается на другой паре.
    [Fact]
    public async Task СвоёExited_РезолвитProcessGone_ХодПерезапускается()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new TextDeltaMessage("начал отвечать и"));
            inner.Emit(new ExitedMessage(inner.SubmittedTurnSeq));   // умер процесс ЭТОГО хода
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2, "обрыв своего прогона — ошибка доставки, ход перезапускается");
        inner.Attempts[1].Provider.Should().Be("acc-b");
    }

    // Своё exited ПОСЛЕ result не создаёт второго исхода: попытка уже разрешена result'ом,
    // exited остаётся обычным терминалом (существующая проверка AttemptResolved).
    [Fact]
    public async Task СвоёExitedПослеResult_НовогоИсходаНет()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(Success());
            inner.Emit(new ExitedMessage(inner.SubmittedTurnSeq));   // штатный выход после хода
        });

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "exited после result");

        inner.Attempts.Should().ContainSingle("успешный ход не перезапускается");
        Downstream().OfType<ResultMessage>().Should().ContainSingle();
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
    }

    // P29, боевой инцидент 2026-08-13: одна из двух подписок пула с протухшим OAuth, вторая жива.
    // Ход обязан пройти на живой — тихо, без следа в UI (маркер только при смене ТИПА поставщика).
    [Fact]
    public async Task AuthFailureПодпискиПула_ТихаяРотацияНаЖивую()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, provider: "acc-a");
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage(
                "Failed to authenticate: OAuth session expired and could not be refreshed",
                ExpectResultFollows: true));
            inner.Emit(Success());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // acc-b — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[0].Provider.Should().Be("acc-a");
        inner.Attempts[1].Provider.Should().Be("acc-b", "протухшая подписка проигнорирована, ход на живой");
        pool.IsAuthDead("acc-a").Should().BeTrue("подписка с протухшим OAuth помечена негодной");
        pool.IsExhausted("acc-a").Should().BeFalse("auth-dead — не квота, resetsAt не нужен");
        // Смена подписки того же пула — ТИХО: без маркера, пользователь видит один успешный ход
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("success");
    }

    // P29: обе подписки пула протухли — ход уходит на следующий шаг цепочки (свой ключ у другого
    // провайдера). Переход на шаг цепочки = смена ТИПА поставщика → С МАРКЕРОМ в ленте.
    [Fact]
    public async Task AuthFailureВсеПодпискиПулаМертвы_УходНаШагЦепочки_СМаркером()
    {
        var providers = BuildProviderWithName("glm", "GLM", "glm-5.2");
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "glm-5.2"]);
        // Обе подписки пула возвращают auth-отказ
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage("Failed to authenticate: OAuth session expired", ExpectResultFollows: true));
            inner.Emit(Success());
        });
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage("Failed to authenticate: OAuth session expired", ExpectResultFollows: true));
            inner.Emit(Success());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // glm-5.2 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(r => r.Subtype == "success"),
            "успех на шаге цепочки");

        inner.Attempts.Should().HaveCount(3, "обе подписки пула + шаг цепочки");
        inner.Attempts[2].Should().Be(("glm", "glm-5.2"), "финальный успех на шаге цепочки");
        pool.IsAuthDead("acc-a").Should().BeTrue();
        pool.IsAuthDead("acc-b").Should().BeTrue();
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle(
            "переход пул → цепочка = смена типа поставщика, нужен маркер");
        Downstream().OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("success");
    }

    // P29: единственная подписка с протухшим OAuth, цепочки нет — честная ошибка. Статус обязан
    // быть error, а не finished (исходная половина P29 — провал маскировался Active).
    [Fact]
    public async Task AuthFailureЕдинственнаяПодписка_БезЦепочки_ЧестнаяОшибка()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, provider: "acc-a");
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage("Failed to authenticate: OAuth session expired", ExpectResultFollows: true));
            inner.Emit(Success());
        });

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал");

        inner.Attempts.Should().ContainSingle("подписка одна, цепочки нет — повторять не на чем");
        pool.IsAuthDead("acc-a").Should().BeTrue();
        // P29: провал НЕ маскируется finished — финальный result ошибочный, а не success
        Downstream().OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("error");
    }

    // P29: auth-отказ у стороннего провайдера — помечает ЭТОТ ключ негодным (_health) и уводит
    // ход на следующий шаг цепочки (у него свой ключ). Смена модели auth не лечит, но у следующего
    // шага свой ключ — это и есть лечение.
    [Fact]
    public async Task AuthFailureСтороннегоПровайдера_КулдаунИУходНаШагЦепочки()
    {
        var providers = BuildChainProviders(2);   // p1/m1, p2/m2
        var pool = BuildPool();                    // без подписок пула — только цепочка
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, providers, model: "m1", provider: "p1",
            chain: ["m1", "m2"], health: health);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage("Unauthorized: invalid api key", ExpectResultFollows: true));
            inner.Emit(Success());
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // m2 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(r => r.Subtype == "success"),
            "успех на m2");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Should().Be(("p2", "m2"), "плохой ключ p1 обойдён через шаг цепочки");
        health.IsUnavailable("p1").Should().BeTrue("плохой ключ стороннего — кулдаун");
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle();
    }

    // Регрессия инцидента 14.08.2026 (прод, чат c20746b9): мгновенная AuthFailure (CLI умер за
    // секунды, не успев создать .jsonl) при живых шагах цепочки НЕ уходила на следующий шаг —
    // TryMigrateTranscript был fail-closed при отсутствии транскрипта и отсекал ВСЕХ кандидатов.
    // Теперь «транскрипта нет в источнике» = переносить нечего → кандидат допустим. Текст ошибки
    // — дословно продовый, apiErrorStatus пуст (классификация по тексту, TurnErrorClassifier).
    [Fact]
    public async Task AuthFailureМгновенная_ТранскриптНеСоздан_УходНаШагЦепочки()
    {
        var baseDir = Path.Combine(Path.GetTempPath(), "ccs_fb_auth_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(baseDir);
        try
        {
            var dict = new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(baseDir, "projects.json"),
                ["ClaudeUserProfileDir"] = Path.Combine(baseDir, "user-claude"),
                ["LlmProviders:p-dead:ApiKey"] = "sk-d",
                ["LlmProviders:p-dead:AnthropicBaseUrl"] = "https://d.example.com",
                ["LlmProviders:p-dead:Models:0:Id"] = "m-dead",
                ["LlmProviders:p-alive:ApiKey"] = "sk-a",
                ["LlmProviders:p-alive:AnthropicBaseUrl"] = "https://a.example.com",
                ["LlmProviders:p-alive:Models:0:Id"] = "m-alive",
            };
            var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
            var pool = BuildPool();                    // без подписок пула — только цепочка
            var health = new ProviderHealthRegistry();
            var rootPath = Path.Combine(baseDir, "workdir");
            Directory.CreateDirectory(rootPath);
            // ClaudeSessionId уже назначен (session_started пришёл), но файла транскрипта НЕТ
            // нигде — CLI умер от 401 до первой записи в .jsonl.
            var session = new Session { Model = "m-dead", Provider = "p-dead", ClaudeSessionId = "csid-auth" };
            var inner = new FakeInnerAdapter(session);
            var sut = new FallbackLlmSessionAdapter(inner, () => session.Model,
                msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
                pool, providers, rootPath, launcher: null, initialProfileRoot: null,
                isChildTurn: () => false,
                effectiveChain: () => new[] { "m-dead", "m-alive" }, health: health);
            inner.Sink = sut.HandleMessageAsync;
            inner.Scripts.Enqueue(() =>
            {
                inner.Emit(new ErrorMessage(
                    "Failed to authenticate: OAuth session expired and could not be refreshed",
                    ExpectResultFollows: true));
                inner.Emit(Success());   // apiErrorStatus пуст — как на проде
            });
            inner.Scripts.Enqueue(() => inner.Emit(Success()));   // m-alive — успех

            await sut.SendMessageAsync("сделай");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(r => r.Subtype == "success"),
                "успех на m-alive");
            await WaitForAsync(() => !sut.FallbackTurnActive, "restore");

            inner.Attempts.Should().HaveCount(2, "первый шаг + переход на живой шаг цепочки");
            inner.Attempts[1].Should().Be(("p-alive", "m-alive"),
                "AuthFailure уводит ход на следующий шаг цепочки — отсутствие транскрипта не блокирует");
            Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle(
                "шаг цепочки = смена поставщика, маркер обязателен");
            Downstream().OfType<ResultMessage>().Should().ContainSingle()
                .Which.Subtype.Should().Be("success");
        }
        finally { if (Directory.Exists(baseDir)) Directory.Delete(baseDir, recursive: true); }
    }

    // Сырой ответ CLI при перегрузке: ClaudeSession кладёт его в Details, а в Text — человеческую
    // формулировку. Классификация и «Подробности» работают именно с сырым текстом.
    private const string RawOverload =
        "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.";

    // Промежуточная ошибка провайдера + успешная подмена: красной карточки в ленте НЕТ —
    // ход состоялся на другой модели, человеку хватает спокойного маркера подмены. Сырой
    // текст не потерян: он переехал в ErrorDetails маркера («Подробности» внутри строки).
    // Замер по проду: 9 из 16 красных карточек в одном чате были такими «ложными тревогами».
    [Fact]
    public async Task ПерегрузкаПровайдера_ПодменаСостоялась_КарточкиОшибкиНет_ТекстВМаркере()
    {
        var providers = BuildProviderWithName("glm", "GLM", "glm-5.2");
        var pool = BuildPool("acc-a");   // одна подписка — уровень 1 недоступен, сразу шаг цепочки
        var (sut, inner) = BuildSut(pool, providers, model: "sonnet", provider: "acc-a",
            chain: ["sonnet", "glm-5.2"]);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage(TurnFailureText.Overloaded, ExpectResultFollows: true,
                Details: RawOverload));
            inner.Emit(ApiError("529"));
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));   // glm-5.2 — успех

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(r => r.Subtype == "success"),
            "успех на шаге цепочки");

        inner.Attempts.Should().HaveCount(2);
        Downstream().OfType<ErrorMessage>().Should().BeEmpty(
            "подмена состоялась — промежуточная ошибка в ленту не идёт");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle().Subject;
        marker.Reason.Should().Be("provider_error", "529 → ProviderError");
        marker.ErrorDetails.Should().Be(RawOverload, "сырой текст доступен под «Подробностями» маркера");
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success");
    }

    // Та же ошибка, но подменять не на что (одна подписка, цепочки нет): ход реально не
    // состоялся — ошибка уходит в ленту как есть и строго ПЕРЕД финальным result (по этой
    // паре SessionManager разбирает конец хода ровно один раз), финал — error, не finished.
    [Fact]
    public async Task ПерегрузкаПровайдера_ПодменыНеБыло_ОшибкаВЛентеПередResult()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, provider: "acc-a");
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ErrorMessage(TurnFailureText.Overloaded, ExpectResultFollows: true,
                Details: RawOverload));
            inner.Emit(ApiError("529"));
        });

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Attempts.Should().ContainSingle("повторять не на чем");
        var msgs = Downstream();
        var error = msgs.OfType<ErrorMessage>().Should().ContainSingle().Subject;
        error.Text.Should().Be(TurnFailureText.Overloaded);
        error.Details.Should().Be(RawOverload);
        error.ExpectResultFollows.Should().BeTrue();
        msgs.FindIndex(m => m is ErrorMessage).Should()
            .BeLessThan(msgs.FindIndex(m => m is ResultMessage), "порядок error→result инвариантен");
        msgs.OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("error");
    }

    // Уборка прерванной ротацией попытки: терминалы, которые CLI досылает после kill'а
    // (ошибка + exited), в ленту не идут — поведение прежнее, задержка ошибки его не меняет.
    [Fact]
    public async Task УборкаПрерваннойПопытки_ОшибкаИExitedВЛентуНеУходят()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, provider: "acc-a");
        // Процесс убивают ради снятия паузы rate-limit — терминалы приходят уже после
        // решения о ротации (SwallowCleanup)
        inner.OnInterrupt = () =>
        {
            inner.Emit(new ErrorMessage(TurnFailureText.Overloaded, ExpectResultFollows: true,
                Details: RawOverload));
            inner.Emit(new ExitedMessage(inner.SubmittedTurnSeq));
        };
        inner.Scripts.Enqueue(() =>
            inner.Emit(new RateLimitMessage("five_hour", ResetsAt: null, Status: "rejected")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Attempts.Should().HaveCount(2);
        Downstream().OfType<ErrorMessage>().Should().BeEmpty("терминалы выбывшей попытки — уборка");
        Downstream().OfType<ExitedMessage>().Should().BeEmpty();
        // Ротация подписок того же пула остаётся тихой — показывать нечего
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Should().ContainSingle()
            .Which.Subtype.Should().Be("success");
    }

    // «Стоп» завершает ход даже без терминала от CLI: в проде финал может прийти ОТЛИЧНО от Exited
    // (ResultMessage пришёл ДО Interrupt, но аккумулятор/карточка ещё не отрисованы — терминал
    // уже осел в Settle, и приход Exited позже не обязателен). Главное — _userInterrupted взведён
    // и ход должен закрыться с outcome=interrupted, а НЕ висеть до DisposeAsync.
    //
    // Сейчас адаптер висит: WaitAsync на attemptTcs ждёт ExitedMessage, которого нет, а _cts
    // (отменяется только в DisposeAsync) Interrupt не трогает. Это и есть причина инцидента
    // 2026-09-05: «Стоп» на стенде Вера → CLI виснет, turn/completed не публикуется.
    [Fact]
    public async Task InterruptБезТерминалаОтCli_ХодВсёРавноЗавершается()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, provider: "acc-a");
        inner.Scripts.Enqueue(() =>
        {
            // Симулируем «Стоп»: пользователь прервал, inner.Interrupt убил процесс, но ExitedMessage
            // до FallbackLlmSessionAdapter не дошёл (на стенде это и наблюдалось).
            sut.Interrupt();
            inner.Interrupts.Should().Be(1, "sut.Interrupt пробрасывает сигнал в inner");
        });

        await sut.SendMessageAsync("сделай");

        // Без ExitedMessage ход всё равно должен завершиться: ждём ExitedMessage, по которому
        // SessionManager снимает Working и разбирает Pending. Таймаут 3 с — на стенде «Стоп»
        // отрабатывал за <1 с.
        await WaitForAsync(
            () => Downstream().OfType<ExitedMessage>().Any(),
            "ExitedMessage финала хода (регрессия: без него ход висит до DisposeAsync, и queued, position=1)");

        // Итог: попытка ровно одна — подмены быть не должно (Interrupt = не ошибка доставки)
        inner.Attempts.Should().ContainSingle("остановка пользователем — не ошибка доставки, фолбэка нет");
    }

    // ===== ExtractWin32Code: разбор маркера "[Win32:NNN]" из Details (ревью dc641949, M3) =====

    // Метод приватный: он шов между Details ErrorMessage и Win32Code паспорта хода,
    // публиковать его наружу ради теста незачем — зовём рефлексией.
    private static int? CallExtractWin32Code(string? details)
    {
        var m = typeof(FallbackLlmSessionAdapter).GetMethod(
            "ExtractWin32Code",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        m.Should().NotBeNull("ExtractWin32Code — шов паспорта хода, переименование ломает разбор маркера");
        return (int?)m!.Invoke(null, [details]);
    }

    [Fact]
    public void ExtractWin32Code_МаркерПервым_ДаётКод()
    {
        // Штатный случай: ClaudeSession ставит маркер первым токеном Details.
        // Регрессия off-by-one: AsSpan(6, …) отдавал ":206" — int.TryParse возвращал false,
        // и паспорт хода терял Win32Code (перерасход cmdline выглядел безымянным сбоем).
        CallExtractWin32Code("[Win32:206] Слишком длинное имя файла").Should().Be(206);
        CallExtractWin32Code("[Win32:2] коротко").Should().Be(2);
        CallExtractWin32Code("[Win32:206]").Should().Be(206);
    }

    [Fact]
    public void ExtractWin32Code_МаркерНеПервым_НеРазбирается()
    {
        // Склейка через \n от HeldErrorDetails: ошибка попытки задержана и приклеена к
        // «Подробностям» маркера подмены. Маркер уехал с начала строки — по контракту
        // (StartsWith) разбирать нечего, и это правильно: код относится к ДРУГОЙ попытке.
        CallExtractWin32Code("ошибка первой попытки\n[Win32:206] вторая").Should().BeNull();
        CallExtractWin32Code(" [Win32:206]").Should().BeNull();
    }

    [Fact]
    public void ExtractWin32Code_БезМаркера_Null()
    {
        CallExtractWin32Code(null).Should().BeNull();
        CallExtractWin32Code("").Should().BeNull();
        CallExtractWin32Code("Модель перегружена, попробуйте позже").Should().BeNull();
        CallExtractWin32Code("[Win32 206]").Should().BeNull("нет двоеточия — это не наш маркер");
    }

    [Fact]
    public void ExtractWin32Code_НекорректныйКод_Null()
    {
        CallExtractWin32Code("[Win32:]").Should().BeNull("пустой код");
        CallExtractWin32Code("[Win32:abc] текст").Should().BeNull("не число");
        CallExtractWin32Code("[Win32:206 текст").Should().BeNull("нет закрывающей скобки");
        CallExtractWin32Code("[Win32:2 06]").Should().BeNull("пробел внутри числа");
    }

    // ===== StripWin32Marker: снятие маркера «[Win32:NNN]» с видимого текста Details =====
    //
    // Метод приватный: публиковать его наружу ради теста незачем — зовём рефлексией.
    // Мутация «вернуть text как есть» (без срезания префикса) должна ронять тест:
    // человек видит в «Подробностях» маркера подмены текст «[Win32:206] Промпт хода превысил…»,
    // а не «Промпт хода превысил…», и это лишний шум — код уже едет через ExtractWin32Code
    // в outcome.Win32ErrorCode и оттуда в TurnErrorClassifier.
    private static string? CallStripWin32Marker(string? text)
    {
        var m = typeof(FallbackLlmSessionAdapter).GetMethod(
            "StripWin32Marker",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        m.Should().NotBeNull("StripWin32Marker — шов Details ErrorMessage, переименование ломает видимый текст ошибки");
        return (string?)m!.Invoke(null, [text]);
    }

    [Fact]
    public void StripWin32Marker_МаркерПервым_Снимается()
    {
        // Штатный случай от FailPromptOverflowAsync: ClaudeSession кладёт [Win32:206] первым
        // токеном Details, StripWin32Marker обязан снять префикс и оставить осмысленный текст.
        CallStripWin32Marker("[Win32:206] Промпт хода превысил лимит 32 767 символов")
            .Should().Be(" Промпт хода превысил лимит 32 767 символов",
                "префикс [Win32:206] снят, остаток текста доходит до Details как есть");
    }

    [Fact]
    public void StripWin32Marker_МаркерНеПервым_НеТрогается()
    {
        // Маркер НЕ в начале — по контракту StartsWith не срабатывает, текст идёт целиком.
        // (Та же логика, что и у ExtractWin32Code: код относится к ДРУГОЙ попытке.)
        CallStripWin32Marker("ошибка первой попытки\n[Win32:206] вторая")
            .Should().Be("ошибка первой попытки\n[Win32:206] вторая",
                "StripWin32Marker режет только префикс; серединный маркер не его дело");
    }

    [Fact]
    public void StripWin32Marker_БезМаркера_ТекстЦеликом()
    {
        // Нет префикса — текст идёт как есть; иначе мы бы проглатывали нормальные сообщения.
        CallStripWin32Marker("Промпт хода превысил лимит").Should().Be("Промпт хода превысил лимит");
        CallStripWin32Marker(null).Should().BeNull("null на входе — null на выходе");
        CallStripWin32Marker("").Should().Be(string.Empty);
    }

    // ===== StripProcessStoppedByServerMarker: снятие маркера «[Process:stopped-by-server]» =====
    //
    // Маркер ставит ClaudeSession (ProcessDeathMessage, ветка disposing) первым токеном Details.
    // Классификатор по нему даёт None → FailClosedAsync; маркер нужен только классификатору,
    // в ленту человек его читать не должен. Мутация «не снимать маркер» (FailClosedAsync шлёт
    // ErrorMessage как есть) обязана покрасить тест: человек читал бы «[Process:stopped-by-server]
    // процесс агента остановлен сервером…» в «Подробностях».
    private static string? CallStripProcessStoppedByServerMarker(string? text)
    {
        var m = typeof(FallbackLlmSessionAdapter).GetMethod(
            "StripProcessStoppedByServerMarker",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        m.Should().NotBeNull("StripProcessStoppedByServerMarker — шов Details, переименование ломает видимый текст");
        return (string?)m!.Invoke(null, [text]);
    }

    [Fact]
    public void StripProcessStoppedByServerMarker_МаркерПервым_Снимается()
    {
        CallStripProcessStoppedByServerMarker(
                "[Process:stopped-by-server] процесс агента остановлен сервером (перезапуск или восстановление чата)")
            .Should().Be("процесс агента остановлен сервером (перезапуск или восстановление чата)",
                "префикс [Process:stopped-by-server] снят, остаток текста доходит до Details как есть");
    }

    [Fact]
    public void StripProcessStoppedByServerMarker_МаркерНеПервым_НеТрогается()
    {
        CallStripProcessStoppedByServerMarker("ошибка\n[Process:stopped-by-server] вторая")
            .Should().Be("ошибка\n[Process:stopped-by-server] вторая",
                "StartsWith: серединный маркер не снимается");
    }

    [Fact]
    public void StripProcessStoppedByServerMarker_БезМаркера_ТекстЦеликом()
    {
        CallStripProcessStoppedByServerMarker("процесс агента остановлен сервером")
            .Should().Be("процесс агента остановлен сервером");
        CallStripProcessStoppedByServerMarker(null).Should().BeNull("null на входе — null на выходе");
        CallStripProcessStoppedByServerMarker("").Should().Be(string.Empty);
    }

    // ===== Файл аргумента CLI не найден (инцидент 2026-10-16: Opus → MiniMax-M3 без спроса) =====
    // Per-run файл --agents / --mcp-config пропал: CLI упал с exit=1 до первого события, stderr
    // несёт «file not found». Локальная гонка, не мёртвый эндпоинт: смена пары «модель × подписка»
    // не лечит (тот же процесс на той же машине), а повтор той же пары (CLI пересоберёт файлы) —
    // лечит. Адаптер: один повтор той же пары, затем честная ошибка хода. Провайдер НЕ меняется.

    [Fact]
    public async Task FileNotFound_НеМеняетПровайдера_ОдинПовторТойЖеПары()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool);
        // Per-run файл --agents не найден: маркер [Local:file-missing] в Details → LocalFileMissing.
        var fileNotFound = new ErrorMessage(
            "Процесс модели завершился во время хода — ответ не был получен",
            Details: $"{TurnErrorClassifier.LocalFileMissingMarker} Error: --agents file not found: /tmp/claude-agents-abc123.json");
        // Первый прогон: файл не найден.
        inner.Scripts.Enqueue(() => inner.Emit(fileNotFound));
        // Повтор той же пары: файл снова не найден (гонка не устранилась) → честная ошибка хода.
        inner.Scripts.Enqueue(() => inner.Emit(fileNotFound));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Две попытки, обе на той же паре (acc-a): подмены на acc-b не было.
        inner.Attempts.Should().HaveCount(2, "один повтор той же пары, не смена подписки");
        inner.Attempts[0].Provider.Should().Be("acc-a");
        inner.Attempts[1].Provider.Should().Be("acc-a", "повтор той же пары, не смена подписки");
        // Маркер подмены (смена типа поставщика) в ленту не идёт: пара не менялась.
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
            "файл аргумента не найден — локальная гонка, смена провайдера не лечит");
        // Человек читает понятный текст про локальный сбой, а не «сервис не отвечает».
        Downstream().OfType<ErrorMessage>().Should().Contain(e =>
            e.Text == TurnFailureText.LocalFileMissing,
            "финал — честная ошибка хода с понятным текстом, а не «сервис не отвечает»");
    }

    // Повтор той же пары (не смена): маркер подмены в ленту не идёт, но сырой stderr остаётся
    // в «Подробностях» финальной ошибки — человек видит, какой файл не найден.
    [Fact]
    public async Task FileNotFound_СыройStderr_ОстаётсяВПодробностях()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool);
        var fileNotFound = new ErrorMessage(
            "Процесс модели завершился во время хода — ответ не был получен",
            Details: $"{TurnErrorClassifier.LocalFileMissingMarker} Error: --agents file not found: /tmp/claude-agents-abc123.json");
        inner.Scripts.Enqueue(() => inner.Emit(fileNotFound));
        inner.Scripts.Enqueue(() => inner.Emit(fileNotFound));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Маркер [Local:file-missing] снят из видимого текста, но сырой stderr после него остался.
        // Expression tree (Contain) не принимает «is not null» — используем «!= null».
        var details = Downstream().OfType<ErrorMessage>().Select(e => e.Details).ToList();
        details.Should().Contain(d =>
            d != null
            && d.Contains("file not found")
            && !d.StartsWith(TurnErrorClassifier.LocalFileMissingMarker),
            "маркер снят, сырой stderr «file not found» человек видит в «Подробностях»");
    }

    // ===== Обрыв долгого ожидания повтора CLI (ApiRetryMessage, разбор 2026-12-03) =====
    // Kimi на исчерпанной квоте отвечает 429 с Retry-After: 30, и CLI честно ждёт его перед каждым
    // повтором: даже при CLAUDE_CODE_MAX_RETRIES=2 подмена приходила через минуту. Ожидание длиннее
    // порога (LlmProviders:Retry:AbortRetryDelayMs, 12 с) обрывает попытку сервером.

    // Процесс, убитый обрывом, досылает exited — в ленту он не уходит (уборка)
    private static void ExitOnInterrupt(FakeInnerAdapter inner) =>
        inner.OnInterrupt = () => inner.Emit(new ExitedMessage(inner.SubmittedTurnSeq));

    [Fact]
    public async Task ДолгийRetryAfter_ОбрываетПопыткуИУходитПоЦепочке()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "deepseek-chat", provider: "deepseek",
            chain: ["deepseek-chat", "sonnet"]);
        ExitOnInterrupt(inner);
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 30_811, "429", "rate_limit")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Interrupts.Should().Be(1, "пауза CLI перед повтором снимается убийством процесса");
        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Model.Should().Be("sonnet", "следующий шаг цепочки");
        var marker = Downstream().OfType<ProviderSwitchedMessage>().Single();
        marker.Reason.Should().Be("rate_limit", "429 по статусу, а не Unreachable по «нет result»");
        marker.ErrorDetails.Should().Contain("30811");
        Downstream().OfType<ApiRetryMessage>().Should().BeEmpty("служебное — клиенту не уходит");
        Downstream().OfType<ExitedMessage>().Should().BeEmpty("exited убитой попытки — уборка");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty("подмена состоялась — красной карточки нет");
        Downstream().OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("success");
    }

    // Разовые сбои CLI переживает сам: пауза короче порога, и сетевой повтор без HTTP-кода
    // (no_response — его лечит своя ветка «лежит канал») попытку не обрывают.
    [Theory]
    [InlineData(1_500L, "429")]
    [InlineData(4_999L, "529")]
    [InlineData(5_153L, "503")] // инцидент 2026-12-12: Retry-After 5 с + джиттер CLI — под порогом
    [InlineData(11_900L, "503")] // просили 10–12 с — всё ещё переживёт CLI сам
    [InlineData(60_000L, null)]
    [InlineData(60_000L, "400")]
    public async Task КороткаяПаузаИлиБезСтатуса_ПопыткаНеОбрывается(long delayMs, string? status)
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "deepseek-chat", provider: "deepseek",
            chain: ["deepseek-chat", "sonnet"]);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ApiRetryMessage(1, delayMs, status, "rate_limit"));
            inner.Emit(Success());
        });

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Interrupts.Should().Be(0);
        inner.Attempts.Should().ContainSingle();
        Downstream().OfType<ApiRetryMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task ДолгийRetryAfter5xx_ProviderErrorИКулдаунПровайдера()
    {
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "deepseek-chat", provider: "deepseek",
            chain: ["deepseek-chat", "sonnet"], health: health);
        ExitOnInterrupt(inner);
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 20_000, "503", "server_error")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        Downstream().OfType<ProviderSwitchedMessage>().Single().Reason.Should().Be("provider_error");
        health.IsUnavailable("deepseek").Should().BeTrue("5xx стороннего провайдера — кулдаун, как и без обрыва");
        // Кулдаун — по сроку провайдера (Retry-After 20 с из обрывка), а не фиксированные
        // 5 минут: 503, просивший 20 с, больше не глушит модель на всё окно запросов (инцидент
        // 2026-12-12). Мутация «вернуть фиксированный кулдаун» краснит эту строку.
        var now = DateTimeOffset.UtcNow;
        var until = health.UnavailableUntil("deepseek");
        (until!.Value - now).Should().BeCloseTo(TimeSpan.FromSeconds(20), TimeSpan.FromSeconds(5),
            "кулдаун = срок провайдера, не CooldownMinutes");
        (until.Value - now).Should().BeLessThan(TimeSpan.FromMinutes(1),
            "пауза по сроку заметно короче прежних 5 минут");
    }

    // Сам инцидент (диагностика 5a31eb6e, разбор 12.12.2026): провайдер отвечает 503 с
    // Retry-After: 5, CLI планирует паузу 5153 мс (джиттер +3 %). Пауза короче порога — не
    // обрываем, CLI повторяет сам, модель не выключается. До правки: 5153 ≥ 5000 — обрыв,
    // ProviderError, фиксированный кулдаун 5 минут, за окно которого 43 % ходов стартовали
    // на другой модели, хотя движок был занят секунды.
    [Fact]
    public async Task ПятисекундныйRetryAfter503_CLIПереживаетСам_БезКулдауна()
    {
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "deepseek-chat", provider: "deepseek",
            chain: ["deepseek-chat", "sonnet"], health: health);
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ApiRetryMessage(1, 5_153, "503", "service unavailable"));
            inner.Emit(Success());
        });

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Interrupts.Should().Be(0, "пятисекундная просьба короче порога — CLI отсидит её сам");
        inner.Attempts.Should().ContainSingle("ход не ушёл с выбранной человеком модели");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмены нет");
        Downstream().OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("success");
        health.IsUnavailable("deepseek").Should().BeFalse("503 не смертен — кулдауна нет вовсе");
    }

    // Фолбэки-д2 (major ревью R-ПП, 2b5eea28): срок провайдера записывался только на ветке
    // обрыва, и при «повторился и снова 503» кулдаун снова становился 5 минут. CLI пережил
    // паузу 5153 мс (под порогом 12 с), повтор вернул финальный 503: до правки срок
    // пережившего api_retry отбрасывался, health-блок не получал срока и глушил модель на
    // фиксированные 5 минут, хотя движок был занят секунды. Мутация «не писать срок без
    // обрыва» краснит строку про кламп.
    [Fact]
    public async Task КороткийRetryAfter503_CLIПережилСам_Финальный503_КулдаунПоСрокуПровайдера()
    {
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "deepseek-chat", provider: "deepseek",
            chain: ["deepseek-chat", "sonnet"], health: health);
        // Инцидент 2026-12-12: CLI запланировал паузу 5153 мс (Retry-After 5 с + джиттер) —
        // под порогом, не обрываем. Затем провайдер на повторе вернул финальный 503
        // (ErrorMessage, не api_retry) — провайдер должен получить кулдаун по его сроку
        // (5153 мс, кламп 15 с), а не фиксированные 5 минут. Оба события — одна попытка,
        // поэтому один скрипт; второй скрипт — успешный ответ шага цепочки-замены.
        inner.Scripts.Enqueue(() =>
        {
            inner.Emit(new ApiRetryMessage(1, 5_153, "503", "service unavailable"));
            inner.Emit(new ErrorMessage("API Error: 503"));
        });
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        health.IsUnavailable("deepseek").Should().BeTrue("финальный 5xx стороннего провайдера — кулдаун");
        var now = DateTimeOffset.UtcNow;
        var until = health.UnavailableUntil("deepseek");
        (until!.Value - now).Should().BeCloseTo(TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(5),
            "кулдаун = срок провайдера (5153 мс с клампом до 15 с), не CooldownMinutes");
        (until.Value - now).Should().BeLessThan(TimeSpan.FromMinutes(1),
            "пауза по сроку заметно короче прежних 5 минут");
    }

    // Цепочка исчерпана: ход завершается честной ошибкой с текстом «просит подождать», а
    // процесс в паузе повтора гасится ДО финала — запоздалого result и exited в ленте нет.
    [Fact]
    public async Task ДолгийRetryAfter_ЦепочкаИсчерпана_ЧестнаяОшибкаБезХвоста()
    {
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, BuildProviders(), model: "deepseek-chat", provider: "deepseek",
            chain: ["deepseek-chat"]);
        ExitOnInterrupt(inner);
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 30_000, "429", "rate_limit")));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Interrupts.Should().Be(1, "процесс в паузе повтора гасится и без подмены");
        Downstream().OfType<ErrorMessage>().Should().ContainSingle()
            .Which.Text.Should().Contain("просит подождать 30 с");
        Downstream().OfType<ResultMessage>().Should().ContainSingle().Which.Subtype.Should().Be("error");
        Downstream().OfType<ExitedMessage>().Should().BeEmpty();
    }

    // Подписка пула Claude: обрыв помечает её исчерпанной на обещанную паузу, а не на
    // DefaultExhaustion (30 мин) — короткий 429 не выводит живой аккаунт из пула на полчаса.
    [Fact]
    public async Task ДолгийRetryAfter_ПодпискаПула_ПометкаНаОбещаннуюПаузу()
    {
        var pool = BuildPool("acc-a", "acc-b");
        var (sut, inner) = BuildSut(pool, BuildProviders(), provider: "acc-a");
        ExitOnInterrupt(inner);
        // 13 с — чуть выше порога обрыва (12 с): обрыв был бы и при старом пороге 5 с,
        // но 6 с уже не «долго» после подъёма порога
        inner.Scripts.Enqueue(() => inner.Emit(new ApiRetryMessage(1, 13_000, "429", "rate_limit")));
        inner.Scripts.Enqueue(() => inner.Emit(Success()));

        await sut.SendMessageAsync("сделай");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал хода");

        inner.Attempts.Should().HaveCount(2);
        inner.Attempts[1].Provider.Should().Be("acc-b", "ротация пула, как на rejected-окне");
        pool.IsExhausted("acc-a").Should().BeTrue();
        await WaitForAsync(() => !pool.IsExhausted("acc-a"), "пометка снимается по обещанной паузе", timeoutMs: 25_000);
    }
}
