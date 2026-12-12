using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Проектный допуск провайдеров в ходах (фича «Запрещённые провайдеры в локальных проектах»,
/// шаг B2; единый предикат — LlmProviderAvailability.IsAllowedInProject из B1). Запрещённая
/// пара не запускается: даже без health, пробы и цепочки — запрет проверяется ДО всех стартовых
/// веток; запрещённые шаги цепочки пропускаются ЖЁСТКО (запрет — настройка, а не наблюдение:
/// в ProviderHealthRegistry не пишем, fail-open кулдауна на него не распространяется).
/// Образец сборки — FallbackLocalDownTests.
/// </summary>
public class FallbackProjectPolicyTests
{
    private readonly List<ServerMessage> _downstream = [];

    private sealed class FakeInnerAdapter(Session info) : ILlmSessionAdapter
    {
        public Session Info { get; } = info;
        public Func<ServerMessage, Task>? Sink;
        public List<(string Provider, string? Model)> Attempts { get; } = [];
        public Queue<Action> Scripts { get; } = new();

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
        public long SubmittedTurnSeq { get; private set; }

        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
        {
            SubmittedTurnSeq++;
            Attempts.Add((Info.Provider ?? "", Info.Model));
            if (Scripts.Count > 0) Scripts.Dequeue()();
            return Task.CompletedTask;
        }

        public void Emit(ServerMessage msg) => Sink?.Invoke(msg).GetAwaiter().GetResult();
        public Task StartAsync() => Task.CompletedTask;
        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public int Interrupts;
        public void Interrupt() { Interrupts++; }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private static ClaudeSubscriptionPool BuildPool(params string[] keys)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var key in keys) dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Реестр: acme и minimax — запрещены в локальных проектах (HiddenInLocalProjects=true,
    // привязка через секцию LlmProviders:<key>), glm и deepseek — без флага (контроль),
    // local-qwen — ЛОКАЛЬНЫЙ провайдер (IsLocal) для pre-flight пробы (хвосты ревью B2).
    private static LlmProviderRegistry BuildProviders(string? dataPath = null)
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:acme:DisplayName"] = "Acme",
            ["LlmProviders:acme:ApiKey"] = "acme-key",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
            ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
            ["LlmProviders:acme:Models:0:Id"] = "acme-model",
            ["LlmProviders:minimax:DisplayName"] = "MiniMax",
            ["LlmProviders:minimax:ApiKey"] = "mm-key",
            ["LlmProviders:minimax:AnthropicBaseUrl"] = "https://mm.example.com/anthropic",
            ["LlmProviders:minimax:HiddenInLocalProjects"] = "true",
            ["LlmProviders:minimax:Models:0:Id"] = "minimax-model",
            ["LlmProviders:glm:ApiKey"] = "glm-key",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
            ["LlmProviders:deepseek:ApiKey"] = "ds-key",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:8080",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen38-27b",
        };
        if (dataPath is not null) dict["DataPath"] = dataPath;
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Проба локального эндпоинта с фиксированным исходом (образец — FallbackLocalDownTests)
    private sealed class FakeLocalProbe(LocalProbeOutcome outcome) : ILocalEndpointProbe
    {
        public Task<LocalProbeOutcome> CheckAsync(LlmProviderConfig provider, CancellationToken ct = default)
            => Task.FromResult(outcome);
        public bool TryGetKnownContextWindow(string providerKey, out int window) { window = 0; return false; }
        public void Invalidate(string providerKey) { }
    }

    // Проба с управляемым окном: CheckAsync по gated-ключу ставит флаг входа и висит до
    // результата из TCS — реальное await-окно для «Стопа» (Blocker 2 ревью B3). Не-gated
    // ключи отдают NotApplicable, чтобы StepLocalDownAsync в поисковом цикле адаптера
    // не завис на gate (не-локальные шаги должны считаться живыми).
    private sealed class GatedLocalProbe(string gatedKey,
        TaskCompletionSource<LocalProbeOutcome> gate) : ILocalEndpointProbe
    {
        public volatile bool Entered;
        public Task<LocalProbeOutcome> CheckAsync(LlmProviderConfig provider, CancellationToken ct = default)
        {
            if (provider.Key != gatedKey) return Task.FromResult(LocalProbeOutcome.NotApplicable);
            Entered = true;
            return gate.Task;
        }
        public bool TryGetKnownContextWindow(string providerKey, out int window) { window = 0; return false; }
        public void Invalidate(string providerKey) { }
    }

    // Предикат B1 через НАСТОЯЩИЙ LlmProviderAvailability (тот же шов, что строит
    // LlmSessionAdapterFactory.Create в DI): для локального проекта замыкание активно,
    // для серверного — null (проверок нет).
    private static Func<string?, bool>? BuildPolicy(bool isLocalProject,
        LlmProviderRegistry providers, ClaudeSubscriptionPool pool)
    {
        if (!isLocalProject) return null;
        var availability = new LlmProviderAvailability(providers, pool, new ConfigurationBuilder().Build());
        return key => availability.IsAllowedInProject(key, isLocalProject: true);
    }

    private (FallbackLlmSessionAdapter Sut, FakeInnerAdapter Inner) BuildSut(
        ClaudeSubscriptionPool pool, LlmProviderRegistry providers,
        bool isLocalProject, string provider = "acme", string model = "acme-model",
        string[]? chain = null, ProviderHealthRegistry? health = null,
        string? claudeSessionId = null, Action? persist = null,
        ILocalEndpointProbe? localProbe = null, Func<string?, bool>? policyOverride = null,
        ITurnEventBus? events = null)
    {
        var session = new Session
        {
            Model = model,
            Provider = provider,
            ClaudeSessionId = claudeSessionId,
        };
        var inner = new FakeInnerAdapter(session);
        var sut = new FallbackLlmSessionAdapter(inner,
            () => session.Model,
            msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            pool, providers, Path.GetTempPath(), launcher: null, initialProfileRoot: null,
            isChildTurn: () => false,
            effectiveChain: chain is null ? null : () => chain,
            health: health,
            egressRetryDelay: TimeSpan.FromMilliseconds(10),
            persist: persist,
            localProbe: localProbe,
            // Тот же шов, что строит LlmSessionAdapterFactory.Create (шаг B2); policyOverride —
            // хук тестов «Стоп» внутри первого запроса предиката (хвост ревью B2, п.2)
            projectPolicy: policyOverride ?? BuildPolicy(isLocalProject, providers, pool),
            events: events);
        inner.Sink = sut.HandleMessageAsync;
        return (sut, inner);
    }
    private List<ServerMessage> Downstream()
    {
        lock (_downstream) return [.. _downstream];
    }

    private async Task WaitForAsync(Func<bool> condition, string what)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (DateTime.UtcNow < deadline)
        {
            if (condition()) return;
            await Task.Delay(10);
        }
        throw new TimeoutException($"не дождались: {what}");
    }

    private static ResultMessage ApiError(string status) =>
        new("success", 100, 1, null, null, ApiErrorStatus: status);

    // --- StartPolicy / StartPaths (критерий c1) ---

    // Локальный чат с цепочкой [запрещённый, запрещённый, разрешённый]: стартовая пара не
    // стартует, ход уходит на первый разрешённый живой шаг ровно ОДИН раз, маркер штатный,
    // после хода исходная пара восстановлена.
    [Fact]
    public async Task ПроектныйЗапрет_ЦепочкаИзДвухЗапрещённых_СтартуетНаРазрешённомШаге()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var chain = new[] { "acme-model", "minimax-model", "glm-5.2" };
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acme", model: "acme-model", chain: chain);
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        inner.Attempts.Should().ContainSingle("запрещённые пары попытку не получают — ровно один запуск разрешённой (c1)")
            .Which.Should().Be(("glm", "glm-5.2"));
        var switched = Downstream().OfType<ProviderSwitchedMessage>().Single();
        switched.Provider.Should().Be("glm");
        switched.Auto.Should().BeTrue("выбор стартовой точки, а не реакция на ошибку");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty("разрешённый шаг найден — ошибки нет");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
        // Исходная пара чата восстановлена (подмена стартовой точки не переписывает чат)
        inner.Info.Model.Should().Be("acme-model");
        inner.Info.Provider.Should().Be("acme");
    }

    // Запрещённая пара, иди некуда: пустая цепочка → 0 запусков, честная ошибка (не успех).
    [Fact]
    public async Task ПроектныйЗапрет_ПустаяЦепочка_ЧестнаяОшибкаБезЗапуска()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acme", model: "acme-model");

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty("запрещённая пара не запускается даже без цепочки (c1)");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмены нет — старт не на чем");
        Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.ProviderForbiddenInProject);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error", "ход не состоялся — статус обязан это показать");
        // Исходная пара нетронута: отказ не трогает настройки чата
        inner.Info.Model.Should().Be("acme-model");
        inner.Info.Provider.Should().Be("acme");
    }

    // Все шаги цепочки запрещены → тот же честный отказ без единого запуска.
    [Fact]
    public async Task ПроектныйЗапрет_ВсеШагиЗапрещены_ЧестнаяОшибка()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var chain = new[] { "acme-model", "minimax-model" };
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acme", model: "acme-model", chain: chain);

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty("запрещённые шаги не запускаются (c1)");
        Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.ProviderForbiddenInProject);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // Разрешённый шаг нашёлся, но перенос транскрипта сорвался (приёмник непроходим):
    // fail-closed — запрещённый исходник не запускается, ход завершается ошибкой.
    [Fact]
    public async Task ПроектныйЗапрет_ПереносТранскриптаСорвался_ОшибкаБезЗапуска()
    {
        var tmp = Path.Combine(Path.GetTempPath(), "ccs-forbidden-migrate-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            var providers = BuildProviders(Path.Combine(tmp, "data", "projects.json"));
            var profiles = Path.Combine(tmp, "data", "claude-profiles");
            // Транскрипт в профиле источника (acme) — переносить есть что
            var srcDir = Path.Combine(profiles, "acme", "projects", "flat-cwd");
            Directory.CreateDirectory(srcDir);
            var csid = "csid-0001";
            File.WriteAllText(Path.Combine(srcDir, csid + ".jsonl"), "{\"type\":\"user\"}\n");
            // Приёмник непроходим: каталог projects уже занят ФАЙЛОМ — CreateDirectory падает
            var glmProjects = Path.Combine(profiles, "glm", "projects");
            Directory.CreateDirectory(Path.GetDirectoryName(glmProjects)!);
            File.WriteAllText(glmProjects, "не каталог");

            var pool = BuildPool("acc-a");
            var chain = new[] { "acme-model", "glm-5.2" };
            var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
                provider: "acme", model: "acme-model", chain: chain, claudeSessionId: csid);

            await sut.SendMessageAsync("сделай что-нибудь");
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

            inner.Attempts.Should().BeEmpty("при невозможности переноса запрещённый исходник не запускается (c1)");
            Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.ProviderForbiddenInProject);
            Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
        }
        finally { Directory.Delete(tmp, recursive: true); }
    }

    // --- RetryPaths (критерий c2) ---

    // Отказ первой разрешённой попытки: запрещённые промежуточные шаги цепочки ПРОПУЩЕНЫ
    // (жёсткий пропуск, до очереди остывших), повтор уходит на следующий разрешённый шаг.
    [Fact]
    public async Task ПроектныйЗапрет_ПовторПропускаетЗапрещённыеПромежуточныеШаги()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var chain = new[] { "glm-5.2", "acme-model", "minimax-model", "deepseek-chat" };
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "glm", model: "glm-5.2", chain: chain);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // glm — RateLimit, фолбэк по цепочке
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null))); // deepseek — успех

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Запусков вне штатных целей — 0: попытки ровно на glm и deepseek (c2)
        inner.Attempts.Should().HaveCount(2, "запрещённые шаги (acme, minimax) попытку не получают (c2)");
        inner.Attempts[0].Provider.Should().Be("glm");
        inner.Attempts[1].Should().Be(("deepseek", "deepseek-chat"));
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Provider.Should().Be("deepseek");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    // Единственный шаг цепочки после отказа — запрещённый: fail-open кулдауна его НЕ берёт
    // (запрет — настройка), ход завершается ошибкой без запуска.
    [Fact]
    public async Task ПроектныйЗапрет_ОстывшийЗапрещённыйНеБерётсяFailOpen()
    {
        var pool = BuildPool("acc-a");
        var health = new ProviderHealthRegistry();
        var providers = BuildProviders();
        var chain = new[] { "glm-5.2", "acme-model" };
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "glm", model: "glm-5.2", chain: chain, health: health);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle("повтор на запрещённый шаг не уходит (c2)");
        inner.Attempts[0].Provider.Should().Be("glm");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмены на запрещённую пару нет");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
        // Запрет не пишется в глобальный health registry (хвост ревью B1)
        health.UnavailableReason("acme").Should().BeNull("запрет — настройка, не наблюдение");
    }

    // --- ProjectTurnRace (критерии c3/c4) ---

    // Два параллельных хода на ОДНОМ ключе: серверный проект — запуск разрешён, локальный —
    // запрещён; записи о запрете в ProviderHealthRegistry отсутствуют; ходы независимы.
    [Fact]
    public async Task ProjectTurnRace_ОдинКлючСерверИЛокаль_ЗапускТолькоНаСервере_HealthЧист()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var health = new ProviderHealthRegistry();
        var chain = new[] { "acme-model" };
        var (server, serverInner) = BuildSut(pool, providers, isLocalProject: false,
            provider: "acme", model: "acme-model", chain: chain, health: health);
        var (local, localInner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acme", model: "acme-model", chain: chain, health: health);
        serverInner.Scripts.Enqueue(() => serverInner.Emit(new ResultMessage("success", 10, 1, null, null)));

        var serverTurn = server.SendMessageAsync("серверный ход");
        var localTurn = local.SendMessageAsync("локальный ход");
        await serverTurn; await localTurn;
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Count(r => r.Subtype is not null) >= 1
            && !server.FallbackTurnActive && !local.FallbackTurnActive, "оба хода завершились");

        serverInner.Attempts.Should().ContainSingle("серверный проект: флаг не действует, провайдер стартует (c3)");
        localInner.Attempts.Should().BeEmpty("локальный проект: запрещённый провайдер не стартует (c3)");
        // Записей о запрете в глобальном health registry — 0 (c3)
        health.IsUnavailable("acme").Should().BeFalse("запрет не пишется в health (c3)");
        health.UnavailableReason("acme").Should().BeNull();
    }

    // Восстановление пары в finally не затирает СВЕЖУЮ настройку, поставленную во время хода
    // (конкурирующая смена): CAS-проверка актуальности пары держит ручную правку (c4 —
    // мутация снимает именно эту проверку, тест обязан покраснеть).
    [Fact]
    public async Task ProjectTurnRace_КонкурирующаяСменаПарыНеЗатираетсяВосстановлением()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var chain = new[] { "glm-5.2", "deepseek-chat" };
        int persistCalls = 0;
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "glm", model: "glm-5.2", chain: chain, persist: () => persistCalls++);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // glm → подмена на deepseek
        // Вторая попытка: человек по ходу поменял пару — новая настройка свежее подмены
        inner.Scripts.Enqueue(() =>
        {
            inner.Info.Model = "manual-model";
            inner.Info.Provider = "manual-provider";
            inner.Emit(new ResultMessage("success", 10, 1, null, null));
        });

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        inner.Attempts.Should().HaveCount(2);
        // Свежая запись НЕ затёрта восстановлением (c3/c4)
        inner.Info.Model.Should().Be("manual-model", "ручная смена во время хода свежее подмены");
        inner.Info.Provider.Should().Be("manual-provider");
        // Без восстановления — без персиста восстановленных значений (он переписал бы стор)
        persistCalls.Should().Be(0);
    }

    // Серверный проект: тот же запрещённый флаг не действует — ход идёт штатно, даже если
    // провайдер скрыт (флаг действует ТОЛЬКО в локальных проектах, B1).
    [Fact]
    public async Task ПроектныйЗапрет_СерверныйПроектФлагНеДействует()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: false,
            provider: "acme", model: "acme-model");
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle().Which.Should().Be(("acme", "acme-model"));
        Downstream().OfType<ErrorMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    // Аккаунтный ключ («acme#2») через GetByKey не find-ится: предикат получает КЛЮЧ
    // ПРОВАЙДЕРА (хвост ревью B1) — пара на аккаунте запрещённого провайдера тоже не стартует.
    [Fact]
    public async Task ПроектныйЗапрет_АккаунтныйКлючКонвертируетсяЧерезProviderKeyOf()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        // Сессия «живёт» на аккаунте запрещённого провайдера
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acme#2", model: "acme-model");

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty("аккаунтный ключ запрещённого провайдера не обходит запрет (B1 review tail)");
        Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.ProviderForbiddenInProject);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // --- Хвосты ревью B2 (Ника): слабые тесты мутаций A/B и отменённый ход блока (0) ---

    // Мутация A (убрать ProviderKeyOf в ProviderForbidden): предыдущий тест зелёный и без
    // конверсии — CurrentProviderKey резолвит РЕЗОЛВНУЮ модель через ResolveByModel и сам
    // приходит в ключ провайдера, ветка конвертации не проходит. Здесь модель НЕ резолвится
    // («mystery-model» не начинается ни с одного ключа провайдера — ни точный id, ни
    // префиксный резолв): ключ пары берётся из Info.Provider как есть — «acme#2»,
    // и ТОЛЬКО ProviderKeyOf превращает его в ключ провайдера. Без конвертации пара стартует.
    [Fact]
    public async Task ПроектныйЗапрет_АккаунтныйКлючНерезолвленнаяМодельНеОбходитКонверсию()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acme#2", model: "mystery-model");
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty(
            "аккаунтный ключ «acme#2» при нерезолвленной модели конвертируется через ProviderKeyOf (мутация A)");
        Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.ProviderForbiddenInProject);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // Мутация B на пропуске :886 (проба Down, обход стартовой подмены): «мёртвая локаль +
    // запрещённый шаг» — без жёсткого пропуска запрещённого minimax стартовой точкой становится
    // именно он (он настроен, не локаль, не в кулдауне) — ход стартует на запрещённом провайдере.
    [Fact]
    public async Task ПроектныйЗапрет_МёртваяЛокаль_ЗапрещённыйШагНеСтартоваяТочка()
    {
        var pool = BuildPool("acc-a");
        var providers = BuildProviders();
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var chain = new[] { "qwen38-27b", "minimax-model", "glm-5.2" };
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "local-qwen", model: "qwen38-27b", chain: chain, localProbe: probe);
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle("запрещённый шаг попытку не получает — старт на живом разрешённом (мутация B, :886)")
            .Which.Should().Be(("glm", "glm-5.2"));
        var switched = Downstream().OfType<ProviderSwitchedMessage>().Single();
        switched.Provider.Should().Be("glm", "минимакс запрещён — минувшего шага в стартовой точке нет");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    // Мутация B на пропуске :1045 (окно 1M): «окно 1M + скрытый шаг» — без жёсткого пропуска
    // запрещённого minimaxwinIdx=1, fail-open окна увёл бы ход на запрещённую пару.
    // Пул: единственная подписка без 1M-плана — стартовая пара «opus[1m]» не может стартовать.
    [Fact]
    public async Task ПроектныйЗапрет_Окно1M_ЗапрещённыйШагНеБерётсяFailOpen()
    {
        var pool = new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?>
            {
                ["ClaudeSubscriptions:acc-a:OAuthToken"] = "token-acc-a",
                ["ClaudeSubscriptions:acc-a:Supports1M"] = "false",
            }).Build());
        var providers = BuildProviders();
        var chain = new[] { "opus[1m]", "minimax-model", "glm-5.2" };
        var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
            provider: "acc-a", model: "opus[1m]", chain: chain);
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle("окно 1M не берёт запрещённый шаг даже через fail-open (мутация B, :1045)")
            .Which.Should().Be(("glm", "glm-5.2"));
        var switched = Downstream().OfType<ProviderSwitchedMessage>().Single();
        switched.Provider.Should().Be("glm");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty();
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    // Хвост ревью B2, п.2: отменённый «Стоп» ход не оставляет ни маркер provider_switched,
    // ни копию транскрипта от блока (0) — «Стоп» приходит внутри первого запроса предиката
    // (в проде: человек жмёт «Стоп» между отправкой и стартовыми ветками хода).
    [Fact]
    public async Task ПроектныйЗапрет_ОтменённыйХодНеОставляетМаркерНиМиграции()
    {
        var tmp = Path.Combine(Path.GetTempPath(), "ccs-forbidden-cancel-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            var providers = BuildProviders(Path.Combine(tmp, "data", "projects.json"));
            var profiles = Path.Combine(tmp, "data", "claude-profiles");
            // Транскрипт в профиле источника (acme): блок (0) ПЕРЕНЁС бы его в профиль glm
            var srcDir = Path.Combine(profiles, "acme", "projects", "flat-cwd");
            Directory.CreateDirectory(srcDir);
            var csid = "csid-0001";
            File.WriteAllText(Path.Combine(srcDir, csid + ".jsonl"), "{\"type\":\"user\"}\n");

            var pool = BuildPool("acc-a");
            var chain = new[] { "acme-model", "glm-5.2" };
            var availability = new LlmProviderAvailability(providers, pool, new ConfigurationBuilder().Build());
            var fired = 0;
            FallbackLlmSessionAdapter? sutRef = null;
            // Хук политики: первый запрос запрета — момент «Стопа» (до переноса и маркера)
            Func<string?, bool> policy = key =>
            {
                if (Interlocked.Exchange(ref fired, 1) == 0) sutRef?.Interrupt();
                return availability.IsAllowedInProject(key, isLocalProject: true);
            };
            var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
                provider: "acme", model: "acme-model", chain: chain, claudeSessionId: csid,
                policyOverride: policy);
            sutRef = sut;

            await sut.SendMessageAsync("сделай что-нибудь");
            await WaitForAsync(() => Volatile.Read(ref fired) == 1, "«Стоп» внутри запроса предиката");
            await WaitForAsync(() => !sut.FallbackTurnActive, "оркестрация завершилась");

            inner.Attempts.Should().BeEmpty("отменённый ход не запускается");
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "отменённый ход не оставляет маркер provider_switched (хвост ревью B2, п.2)");
            var glmProjects = Path.Combine(profiles, "glm", "projects");
            Directory.Exists(glmProjects).Should().BeFalse(
                "отменённый ход не мигрирует транскрипт в профиль шага (хвост ревью B2, п.2)");
            // Пара чата нетронута: ни перенос, ни подмена, ни восстановление не сработали зря
            inner.Info.Model.Should().Be("acme-model");
            inner.Info.Provider.Should().Be("acme");
        }
        finally { Directory.Delete(tmp, recursive: true); }
    }

    // Blocker 2 ревью B3: существующий тест выше ловит «Стоп» в СИНХРОННОМ policy-хуке —
    // момент, которого в проде нет. Interrupt() лишь ставит флаг (_cts не отменяет), поэтому
    // await-окна стартовых блоков (проба CheckAsync, StepLocalDownAsync в поисковых циклах)
    // доезжают до конца: отменённый ход успевал исполнить побочные эффекты — перенос
    // транскрипта, запись Info.Model/Provider, маркер provider_switched. Здесь «Стоп»
    // приходит ПОКА проба висит в CheckAsync (реальный await, как в проде): после открытия
    // проба вернёт Down, адаптер найдёт живой шаг цепочки и ДО переносов и маркера обязан
    // выйти interrupted. Мутация «убрать проверку после await-окна блока (а1)» краснит тест.
    [Fact]
    public async Task ПроектныйЗапрет_СтопВРеальномAwaitОкнеПробы_БезМаркераБезМиграции()
    {
        var tmp = Path.Combine(Path.GetTempPath(), "ccs-forbidden-cancel-await-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            var providers = BuildProviders(Path.Combine(tmp, "data", "projects.json"));
            var profiles = Path.Combine(tmp, "data", "claude-profiles");
            // Транскрипт в профиле источника (local-qwen): без проверки ход перенёс бы его
            // в профиль glm на пути к подмене — тест видит и миграцию, и маркер
            var srcDir = Path.Combine(profiles, "local-qwen", "projects", "flat-cwd");
            Directory.CreateDirectory(srcDir);
            var csid = "csid-0001";
            File.WriteAllText(Path.Combine(srcDir, csid + ".jsonl"), "{\"type\":\"user\"}\n");

            var pool = BuildPool("acc-a");
            var gate = new TaskCompletionSource<LocalProbeOutcome>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            var probe = new GatedLocalProbe("local-qwen", gate);
            var chain = new[] { "qwen38-27b", "glm-5.2" };
            var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
                provider: "local-qwen", model: "qwen38-27b", chain: chain, claudeSessionId: csid,
                localProbe: probe);

            await sut.SendMessageAsync("сделай что-нибудь");
            await WaitForAsync(() => probe.Entered, "проба висит в CheckAsync (await-окно)");
            sut.Interrupt();
            gate.TrySetResult(LocalProbeOutcome.Down);
            await WaitForAsync(() => !sut.FallbackTurnActive, "оркестрация завершилась");

            inner.Attempts.Should().BeEmpty("отменённый ход не запускается");
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "отменённый ход не оставляет маркер provider_switched (Blocker 2)");
            var glmProjects = Path.Combine(profiles, "glm", "projects");
            Directory.Exists(glmProjects).Should().BeFalse(
                "отменённый ход не мигрирует транскрипт в профиль шага (Blocker 2)");
            // Пара чата нетронута: ни перенос, ни подмена, ни восстановление не сработали зря
            inner.Info.Model.Should().Be("qwen38-27b");
            inner.Info.Provider.Should().Be("local-qwen");
        }
        finally { Directory.Delete(tmp, recursive: true); }
    }

    // Blocker 2 ревью B3, круг 2: «Стоп» в окне пробы ПОИСКОВОГО ЦИКЛА (не стартового блока).
    // Пара источника РАЗРЕШЁННАЯ (glm), ход падает 429 БЕЗ resetsAt (пауза не срабатывает),
    // поисковый цикл доходит до локального шага цепочки (local-qwen), проба CheckAsync висит
    // на gate — реальное await-окно, которого у стартовых блоков нет. Interrupt() лишь ставит
    // флаг (_cts не отменяет), поэтому проба доезжает до конца. Две проверки краснеют ПОД
    // РАЗНЫМИ мутациями независимо: «убрать проверку после возврата resolve» → ход уходит в
    // failed-финал (Outcome="failed" вместо "interrupted"); «убрать проверку внутри resolve
    // после пробы» → миграция транскрипта успевает сработать до выхода.
    [Fact]
    public async Task ПроектныйЗапрет_СтопВОкнеПробыПоисковогоЦикла_InterruptedБезМиграции()
    {
        var tmp = Path.Combine(Path.GetTempPath(), "ccs-forbidden-scan-stop-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            var providers = BuildProviders(Path.Combine(tmp, "data", "projects.json"));
            var profiles = Path.Combine(tmp, "data", "claude-profiles");
            // Транскрипт в профиле источника (glm): под мутацией внутренней проверки
            // resolve перенёс бы его в профиль local-qwen на пути к подмене
            var srcDir = Path.Combine(profiles, "glm", "projects", "flat-cwd");
            Directory.CreateDirectory(srcDir);
            var csid = "csid-0001";
            File.WriteAllText(Path.Combine(srcDir, csid + ".jsonl"), "{\"type\":\"user\"}\n");

            var pool = BuildPool("acc-a");
            var bus = new TurnEventBus();
            TurnRunPassport? captured = null;
            bus.OnNotification<TurnCompleted>(e => { captured = e.Passport; return Task.CompletedTask; });
            var gate = new TaskCompletionSource<LocalProbeOutcome>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            var probe = new GatedLocalProbe("local-qwen", gate);
            var chain = new[] { "glm-5.2", "qwen38-27b" };
            var (sut, inner) = BuildSut(pool, providers, isLocalProject: true,
                provider: "glm", model: "glm-5.2", chain: chain, claudeSessionId: csid,
                localProbe: probe, events: bus);

            inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));   // glm — RateLimit без resetsAt: вход в цикл подмены

            await sut.SendMessageAsync("сделай что-нибудь");
            await WaitForAsync(() => probe.Entered, "проба поискового цикла висит в CheckAsync");
            sut.Interrupt();
            gate.TrySetResult(LocalProbeOutcome.Alive);
            await WaitForAsync(() => captured is not null, "turn/completed с паспортом");
            await WaitForAsync(() => !sut.FallbackTurnActive, "оркестрация завершилась");

            inner.Attempts.Should().ContainSingle().Which.Should().Be(("glm", "glm-5.2"));
            Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
                "прерванный ход не оставляет маркер provider_switched");
            Directory.Exists(Path.Combine(profiles, "local-qwen", "projects")).Should().BeFalse(
                "миграция транскрипта внутри resolve — за проверкой прерирования");
            captured!.Outcome.Should().Be("interrupted",
                "ход завершён честным прерыванием, а не failed-финалом");
            inner.Info.Model.Should().Be("glm-5.2");
            inner.Info.Provider.Should().Be("glm");
        }
        finally { Directory.Delete(tmp, recursive: true); }
    }
}