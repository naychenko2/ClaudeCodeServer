using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Pre-flight проба локального эндпоинта: отличает «локальный llama.cpp/vLLM выключен» от
/// «облачный провайдер упал». При Down стартовая пара не тратит попытку: есть живой шаг
/// цепочки — ход стартует на нём; живых шагов нет — честный финал LocalModelDown (только
/// тогда смена модели не поможет, эндпоинт у локальных шагов один).
/// </summary>
public class FallbackLocalDownTests
{
    private readonly List<ServerMessage> _downstream = [];

    private sealed class FakeLocalProbe(LocalProbeOutcome outcome, int knownWindow = 0) : ILocalEndpointProbe
    {
        public LocalProbeOutcome Outcome { get; } = outcome;
        public int KnownWindow { get; } = knownWindow;
        public int Calls { get; private set; }
        public Task<LocalProbeOutcome> CheckAsync(LlmProviderConfig provider, CancellationToken ct = default)
        {
            Calls++;
            return Task.FromResult(Outcome);
        }
        public bool TryGetKnownContextWindow(string providerKey, out int window)
        {
            window = KnownWindow;
            return KnownWindow > 0;
        }
        public void Invalidate(string providerKey) { }
    }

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
        // Хук OnInterrupt из соседних фейков (FallbackEgressDownTests,
        // FallbackLlmSessionAdapterTests) здесь не нужен: этим тестам достаточно
        // счётчика. Заводить его обратно — только вместе с использующим тестом.
        public void Interrupt() { Interrupts++; }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private static ClaudeSubscriptionPool BuildPool(params string[] keys)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var key in keys) dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    private static LlmProviderRegistry BuildProviders(bool localIsLocal = true)
    {
        var dict = new Dictionary<string, string?>
        {
            // local-qwen — локальный провайдер с заполненным каталогом (проба найдёт модель)
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:8080",
            ["LlmProviders:local-qwen:IsLocal"] = localIsLocal ? "true" : "false",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen38-27b",
            ["LlmProviders:local-qwen:Models:0:ContextWindow"] = "57344",
            // glm — облачный сосед (на случай цепочки)
            ["LlmProviders:glm:ApiKey"] = "zai-key",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://api.z.ai/api/anthropic",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
            // deepseek — второй облачный шаг для теста пропуска мёртвой локали посреди цепочки (c2)
            ["LlmProviders:deepseek:ApiKey"] = "sk-ds",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://ds.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    private (FallbackLlmSessionAdapter Sut, FakeInnerAdapter Inner) BuildSut(
        ClaudeSubscriptionPool pool, ILocalEndpointProbe? localProbe,
        string? provider = "local-qwen", string? model = "qwen38-27b",
        string[]? chain = null, ProviderHealthRegistry? health = null)
    {
        // `Session.Model` nullable, а `Provider` — нет (дефолт "claude"). Подставляем
        // тот же дефолт, что и сама модель: ни один тест сюда null не передаёт, но
        // молча писать null в non-nullable поле нельзя.
        var session = new Session { Model = model, Provider = provider ?? "claude" };
        var inner = new FakeInnerAdapter(session);
        var sut = new FallbackLlmSessionAdapter(inner,
            () => session.Model,
            msg => { lock (_downstream) _downstream.Add(msg); return Task.CompletedTask; },
            pool, BuildProviders(), Path.GetTempPath(), launcher: null, initialProfileRoot: null,
            isChildTurn: () => false,
            effectiveChain: chain is null ? null : () => chain,
            health: health,
            egressRetryDelay: TimeSpan.FromMilliseconds(10),
            localProbe: localProbe);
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

    // API-ошибка CLI: subtype=success + is_error=true с кодом в api_error_status
    private static ResultMessage ApiError(string status) =>
        new("success", 100, 1, null, null, ApiErrorStatus: status);

    [Fact]
    public async Task ЛокальныйМёртв_ЖивыхШаговНет_СразуFailБезЗапускаПроцесса()
    {
        // Pre-flight проба показала Down, а в цепочке живых шагов нет (здесь она одношаговая):
        // inner.SendMessageAsync НЕ вызван, в ленту ушла понятная красная карточка LocalModelDown,
        // финальный result ошибочный. Идти некуда — попытка не тратится.
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var chain = new[] { "qwen38-27b" };  // одношаговая цепочка — живого шага нет
        var (sut, inner) = BuildSut(pool, probe, chain: chain);

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty("pre-flight проба сказала Down — процесс CLI не запускается");
        probe.Calls.Should().Be(1);
        var error = Downstream().OfType<ErrorMessage>().Single();
        error.Text.Should().Be(TurnFailureText.LocalModelDown);
        var result = Downstream().OfType<ResultMessage>().Single();
        result.Subtype.Should().Be("error", "ход не состоялся — статус чата обязан это показать (P29)");
    }

    // Дефект a2d547e6: стартовая локаль в Down, а в цепочке есть живой облачный шаг. Мёртв
    // эндпоинт, а не разговор: ход стартует на шаге цепочки, LocalModelDown не показывается.
    // После хода модель и провайдер чата восстанавливаются (чат не залипает на подмене).
    [Fact]
    public async Task СтартоваяЛокальМёртва_ХодСтартуетНаЖивомШагеЦепочки()
    {
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var chain = new[] { "qwen38-27b", "glm-5.2" };
        var (sut, inner) = BuildSut(pool, probe, chain: chain);
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        await WaitForAsync(() => !sut.FallbackTurnActive, "завершение оркестрации (restore в finally)");

        inner.Attempts.Should().ContainSingle("мёртвая стартовая локаль попытку не получает — ход идёт на живом шаге (c1)")
            .Which.Should().Be(("glm", "glm-5.2"));
        var switched = Downstream().OfType<ProviderSwitchedMessage>().Single();
        switched.Provider.Should().Be("glm");
        switched.Model.Should().Be("glm-5.2");
        switched.Auto.Should().BeTrue("это выбор стартовой точки, а не реакция на ошибку");
        switched.Label.Should().Be("Старт на «glm-5.2»: локальная модель не запущена");
        switched.Reason.Should().Be("unreachable", "локальный эндпоинт не отвечает — фронт покажет готовую причину");
        Downstream().OfType<ErrorMessage>().Should().BeEmpty("живой шаг найден — финала LocalModelDown нет (c1)");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
        // c3: подмена стартовой точки не переписывает модель чата навсегда.
        inner.Info.Model.Should().Be("qwen38-27b", "модель чата восстанавливается после хода");
        inner.Info.Provider.Should().Be("local-qwen", "провайдер чата восстанавливается после хода");
    }

    // Та же стартовая локаль в Down, но единственный облачный шаг — в кулдауне: живых шагов
    // нет, остаётся прежний LocalModelDown (c2).
    [Fact]
    public async Task СтартоваяЛокальМёртва_ОблачныйШагВКулдауне_ПрежнийLocalModelDown()
    {
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var health = new ProviderHealthRegistry();
        health.MarkUnavailable("glm");
        var chain = new[] { "qwen38-27b", "glm-5.2" };
        var (sut, inner) = BuildSut(pool, probe, chain: chain, health: health);

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty("остывший шаг — не живой: попытка не тратится");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty("подмены нет — старт не на чем");
        Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.LocalModelDown);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // Все шаги цепочки локальные и мертвы — тоже «живых шагов нет» (c2).
    [Fact]
    public async Task СтартоваяЛокальМёртва_ВсеШагиЛокальныеМертвы_ПрежнийLocalModelDown()
    {
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var chain = new[] { "qwen38-27b", "qwen38-27b" };
        var (sut, inner) = BuildSut(pool, probe, chain: chain);

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().BeEmpty("оба локальных шага в Down — попытки нет");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        Downstream().OfType<ErrorMessage>().Single().Text.Should().Be(TurnFailureText.LocalModelDown);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    [Fact]
    public async Task ЛокальныйAlive_ПробаОдинРаз_ХодИдёт()
    {
        // Probe Alive — проба вызвана, затем обычный путь: процесс запущен, ответ пришёл.
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Alive);
        var (sut, inner) = BuildSut(pool, probe);
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        probe.Calls.Should().Be(1);
        inner.Attempts.Should().HaveCount(1, "процесс запущен, попытка одна");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    [Fact]
    public async Task ОблачныйПровайдер_ПробаНеЗовётся()
    {
        // Провайдер НЕ помечен IsLocal — pre-flight проба не применяется (NotApplicable),
        // даже если бы пробник был задан. Тест защищает регресс «проба дёргается для всех».
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var (sut, inner) = BuildSut(pool, probe,
            provider: "glm", model: "glm-5.2");
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        probe.Calls.Should().Be(0, "облачный провайдер не подлежит pre-flight пробе локального эндпоинта");
        inner.Attempts.Should().HaveCount(1);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    [Fact]
    public async Task ПробаНеСконфигурирована_СтароеПоведениеБезИзменений()
    {
        // null-пробник (тесты без DI или pre-flight ещё не подключён) — проба пропускается,
        // ход идёт штатным путём через inner. Защита от регресса «внезапно все ходы
        // валятся на pre-flight».
        var pool = BuildPool("acc-a");
        var (sut, inner) = BuildSut(pool, localProbe: null!);  // null — проба выключена
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(1);
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }

    // Дефект b11741fb: у локального провайдера кулдауна после local_down нет намеренно, поэтому
    // StepUnavailable мёртвую локаль не видит — и шаг цепочки на неё уходил: 502 «Upstream
    // недоступен: Connection refused» с карточкой «Модель перегружена» и «Ни одна из доступных
    // моделей не ответила». Цепочка [облачная, локальная], облачная отдаёт 429: проба локали
    // Down → шаг пропускается БЕЗ попытки, живых шагов нет — ход завершается честной ошибкой
    // (attempts=1, подмены на локальную нет).
    [Fact]
    public async Task ШагНаМёртвуюЛокаль_Пропускается_ХодЗавершаетсяЧестнойОшибкой()
    {
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var chain = new[] { "glm-5.2", "qwen38-27b" };
        var (sut, inner) = BuildSut(pool, probe,
            provider: "glm", model: "glm-5.2", chain: chain);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));  // glm — RateLimit, фолбэк к шагу цепочки

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().ContainSingle("мёртвый шаг цепочки не получает попытку (c1)");
        inner.Attempts[0].Provider.Should().Be("glm", "попытка одна — на облачном старте");
        probe.Calls.Should().Be(1, "проба локального шага — единственный вызов (pre-flight облачной не зовётся)");
        // Подмен на локаль нет: маркер provider_switched остался бы в ленте
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty();
        // Честная ошибка хода (P29), а не «успех» с ошибкой внутри
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("error");
    }

    // Та же проба на шаге цепочки: локальный шаг пропущен, ход уходит на следующий облачный
    // шаг и завершается успехом. Кулдаун на local_down по-прежнему не ставится: если живой
    // шаг найден — ход состоялся.
    [Fact]
    public async Task ШагНаМёртвуюЛокаль_Пропущен_ХодИдётНаСледующийОблачный()
    {
        var pool = BuildPool("acc-a");
        var probe = new FakeLocalProbe(LocalProbeOutcome.Down);
        var chain = new[] { "glm-5.2", "qwen38-27b", "deepseek-chat" };
        var (sut, inner) = BuildSut(pool, probe,
            provider: "glm", model: "glm-5.2", chain: chain);
        inner.Scripts.Enqueue(() => inner.Emit(ApiError("429")));      // glm — RateLimit
        inner.Scripts.Enqueue(() => inner.Emit(new ResultMessage("success", 10, 1, null, null)));  // deepseek — успех

        await sut.SendMessageAsync("сделай что-нибудь");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        inner.Attempts.Should().HaveCount(2, "локальный шаг пропущен без попытки, ход идёт на deepseek (c2)");
        inner.Attempts[1].Provider.Should().Be("deepseek");
        // Подмена на deepseek помечена в ленте, на локаль — не доходит
        Downstream().OfType<ProviderSwitchedMessage>().Should().ContainSingle()
            .Which.Provider.Should().Be("deepseek");
        Downstream().OfType<ResultMessage>().Single().Subtype.Should().Be("success");
    }
}
