using System.Diagnostics;
using System.Diagnostics.Metrics;
using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// W4-DOCS: наблюдаемость уточнения в идущий ход (разрез 19ca5ac6 п. 9). Держим три вещи:
//  1) закрытый набор outcome (accepted | fallback_queue | unconfirmed | replayed | restored |
//     lost | cancelled) и сам инструмент ccs.mid_turn_steers в Meter ClaudeHomeServer.Core —
//     тег существующий outcome, AllowedTags не расширен;
//  2) владение точками: accepted/fallback_queue/unconfirmed — приём TurnIntake,
//     replayed/restored/lost/cancelled — только координатор FallbackLlmSessionAdapter после
//     ответа RestoreSteer; ни ClaudeSession, ни PendingQueueService второй точки не заводят
//     (сторож по исходникам продукта);
//  3) событийный счётчик не смешивается с уникальными id паспорта: повторный replay — два
//     события, SteersReplayed в паспорте — один.
//
// Класс идёт ОТДЕЛЬНОЙ коллекцией с DisableParallelization (ревью R-W4-DOCS, Major 1):
// MeterListener слушает process-wide Meter «ClaudeHomeServer.Core», а `ccs.mid_turn_steers` —
// общий счётчик продукта. Соседний TurnIntakeSteeringTests зовёт настоящий TurnIntake
// (allowMidTurnSteering: true) и рождает в том же счётчике `fallback_queue`; xUnit параллелит
// коллекции — и чужое измерение попадало в выборку этого теста (проверено: прогон пары классов,
// ожидали {restored}, получили {fallback_queue, restored}). Сериализация коллекции — единственный
// способ, чтобы в окно слушателя попадали только измерения этого класса: тег у записи один
// («outcome»), привязать измерение к сценарию отдельным полем нельзя (закрытый набор
// AllowedTags), а по отметке времени чужие измерения не отличить.
[CollectionDefinition("MidTurnSteerMetrics", DisableParallelization = true)]
public class MidTurnSteerMetricsCollection;

[Collection("MidTurnSteerMetrics")]
public class MidTurnSteeringMetricsTests
{
    private const string CsId = "csid-midturn-metrics";

    // Единые часы процесса: порядок «ответ RestoreSteer → событие счётчика» проверяется
    // сравнением отметок с одной шкалы (и в шве, и в слушателе метрик).
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    // Отметки — тики Stopwatch: метрика может родиться в той же миллисекунде, что и ответ шва,
    // порядок «ответ → событие» различим только на высокой шкале.
    private sealed record Sample(string Meter, string Instrument, long Value, long AtTick,
        IReadOnlyDictionary<string, object?> Tags);

    /// <summary>
    /// Слушает Meter Core ровно время действия и возвращает измерения ccs.mid_turn_steers.
    /// Выборка содержит только свои измерения потому, что класс сериализован отдельной
    /// коллекцией (MidTurnSteerMetricsCollection выше): слушатель process-wide, и соседний
    /// класс, зовущий настоящий TurnIntake, дописал бы в тот же счётчик свой исход.
    /// </summary>
    private static async Task<List<Sample>> CaptureSteersAsync(Func<Task> action)
    {
        var samples = new List<Sample>();

        void Add(Instrument instrument, long value, ReadOnlySpan<KeyValuePair<string, object?>> tags, object? state)
        {
            if (instrument.Name != "ccs.mid_turn_steers") return;
            var dict = new Dictionary<string, object?>();
            foreach (var t in tags) dict[t.Key] = t.Value;
            lock (samples) samples.Add(new Sample(instrument.Meter.Name, instrument.Name, value,
                Clock.ElapsedTicks, dict));
        }

        using var listener = new MeterListener();
        listener.InstrumentPublished = (instrument, l) =>
        {
            if (instrument.Meter.Name == ServerMetrics.MeterName) l.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<long>(Add);
        listener.Start();
        try
        {
            await action();
        }
        finally
        {
            listener.Dispose();
        }
        return samples;
    }

    private static string OutcomeOf(Sample s) => s.Tags["outcome"] as string ?? "";

    // ── 1. Закрытый набор и инструмент ────────────────────────────────────────────────────

    [Fact]
    public async Task MidTurnSteers_SevenOutcomes_InstrumentIsInCoreMeter()
    {
        // Закрытый набор — сам enum. Лишнего значения привнести нельзя; Cancelled добавлен
        // W5-BLOCKERS п.3: «Стоп» — терминальный исход недоказанного, отдельно от Lost.
        // Unconfirmed добавлен C-D-H4B-3 (ревью b2af50ef п.3): попытка с неподтверждённым
        // исходом учитывается, отдельно от FallbackQueue — прежней очереди у неё нет.
        Enum.GetNames<ServerMetrics.MidTurnSteerOutcome>().Should().BeEquivalentTo(
            nameof(ServerMetrics.MidTurnSteerOutcome.Accepted),
            nameof(ServerMetrics.MidTurnSteerOutcome.FallbackQueue),
            nameof(ServerMetrics.MidTurnSteerOutcome.Replayed),
            nameof(ServerMetrics.MidTurnSteerOutcome.Restored),
            nameof(ServerMetrics.MidTurnSteerOutcome.Lost),
            nameof(ServerMetrics.MidTurnSteerOutcome.Cancelled),
            nameof(ServerMetrics.MidTurnSteerOutcome.Unconfirmed));

        var samples = await CaptureSteersAsync(async () =>
        {
            foreach (var outcome in Enum.GetValues<ServerMetrics.MidTurnSteerOutcome>())
                ServerMetrics.RecordMidTurnSteer(outcome);
            await Task.CompletedTask;
        });

        samples.Should().HaveCount(7, "ровно по одному событию на каждое значение");
        samples.Should().OnlyContain(s => s.Meter == ServerMetrics.MeterName,
            "инструмент зарегистрирован в Meter ClaudeHomeServer.Core");
        samples.Should().OnlyContain(s => s.Instrument == "ccs.mid_turn_steers");
        samples.Should().OnlyContain(s => s.Value == 1);
        // Тег — существующий outcome, нового в записях нет (AllowedTags не расширен).
        samples.Should().OnlyContain(s => s.Tags.Keys.SequenceEqual(new[] { "outcome" }));
        samples.Select(s => s.Tags["outcome"] as string).ToList().Should().BeEquivalentTo(
            new[] { "accepted", "fallback_queue", "replayed", "restored", "lost", "cancelled",
                "unconfirmed" });
        ServerMetrics.AllowedTags.Should().Contain("outcome");
    }

    // ── 2. Владение точками: только TurnIntake и Fallback (сторож по исходникам) ──────────

    [Fact]
    public void MidTurnSteers_CallSites_BelongToIntakeAndFallbackOnly()
    {
        var backendDir = FindBackendDir();
        var outcomes = new (string Id, string Marker)[]
        {
            ("accepted", "MidTurnSteerOutcome.Accepted"),
            ("fallback_queue", "MidTurnSteerOutcome.FallbackQueue"),
            ("unconfirmed", "MidTurnSteerOutcome.Unconfirmed"),
            ("replayed", "MidTurnSteerOutcome.Replayed"),
            ("restored", "MidTurnSteerOutcome.Restored"),
            ("lost", "MidTurnSteerOutcome.Lost"),
            ("cancelled", "MidTurnSteerOutcome.Cancelled"),
        };

        var owners = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var file in Directory.EnumerateFiles(backendDir, "*.cs", SearchOption.AllDirectories))
        {
            var rel = Path.GetRelativePath(backendDir, file).Replace('\\', '/');
            // Продуктовый код без сборок тестов и без bin/obj: сторож держит вызывающие продукта.
            if (rel.Contains("/obj/") || rel.Contains("/bin/") || rel.Contains(".Tests")) continue;
            var text = File.ReadAllText(file);
            if (!text.Contains("MidTurnSteerOutcome.")) continue;
            owners[rel] = [.. outcomes.Where(o => text.Contains(o.Marker)).Select(o => o.Id)];
        }

        // Разрешённые места ровно три: определение+отображение (Core) и две точки учёта.
        owners.Keys.Should().BeEquivalentTo(
            "ClaudeHomeServer.Core/Telemetry/ServerMetrics.cs",
            "ClaudeHomeServer/Services/Sessions/TurnIntake.cs",
            "ClaudeHomeServer.Llm/FallbackLlmSessionAdapter.cs");

        // Владение по исходам (п. 9): приём — accepted/fallback_queue/unconfirmed
        // (unconfirmed — C-D-H4B-3, ревью b2af50ef п.3), координатор — остальное.
        owners["ClaudeHomeServer/Services/Sessions/TurnIntake.cs"]
            .Should().BeEquivalentTo("accepted", "fallback_queue", "unconfirmed");
        owners["ClaudeHomeServer.Llm/FallbackLlmSessionAdapter.cs"]
            .Should().BeEquivalentTo("replayed", "restored", "lost", "cancelled");

        // Явный запрет второй точки: ни ClaudeSession, ни PendingQueueService.
        owners.Should().NotContainKey("ClaudeHomeServer.Llm/Claude/ClaudeSession.cs");
        owners.Should().NotContainKey("ClaudeHomeServer/Services/Sessions/PendingQueueService.cs");
    }

    private static string FindBackendDir()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "backend", "ClaudeHomeServer", "ClaudeHomeServer.csproj")))
                return Path.Combine(dir.FullName, "backend");
        }
        throw new DirectoryNotFoundException("Не нашли backend/ от тестовой сборки");
    }

    // ── 3–5. Точки Fallback: ответ RestoreSteer → событие; суффикс → событие на id ────────

    private readonly List<ServerMessage> _downstream = [];
    private readonly List<(string Text, string Id, long AtTick)> _restoreCalls = [];
    private bool _restoreOk = true; // ответ шва: true — поставлено (дедуп тоже), false — отказ (QueueFull)
    private bool _restoreEnabled = true; // false — шва нет (тесты без SessionManager)

    // Фейковый внутренний адаптер — тот же контракт, что в FallbackSteerJournalTests:
    // скрипты событий на попытку; Accepted с записью строки.
    private sealed class FakeSteerInner(Session info) : ILlmSessionAdapter
    {
        public Session Info { get; } = info;
        public Func<ServerMessage, Task>? Sink;
        public Queue<Action> Scripts { get; } = new();
        public List<(string Provider, string? Model)> Attempts { get; } = [];
        public List<string> TurnTexts { get; } = [];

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
            TurnTexts.Add(text);
            if (Scripts.Count > 0) Scripts.Dequeue()();
            return Task.CompletedTask;
        }

        public void Emit(ServerMessage msg) => Sink?.Invoke(msg).GetAwaiter().GetResult();

        public Task<SteerOutcome> TrySteerAsync(string text, string steerId) =>
            Task.FromResult(SteerOutcome.Accepted);

        public bool HasSteerEcho(string steerId) => false;

        public Task StartAsync() => Task.CompletedTask;
        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private sealed class Harness
    {
        public FallbackLlmSessionAdapter Sut = null!;
        public FakeSteerInner Inner = null!;
        public string ProfileRoot = "";
        public string Cwd = "";
    }

    private static ClaudeSubscriptionPool BuildPool(params string[] keys)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var key in keys)
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Реестр — как в боевом конфиге (тот же приём, что у FallbackSteerJournalTests):
    // «sonnet» в реестре нет — остаётся нативной моделью пула.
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

    private static string NewTempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs_mtm_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private Harness BuildSut(ClaudeSubscriptionPool pool, ITurnEventBus? events = null)
    {
        var h = new Harness();
        h.ProfileRoot = NewTempDir();
        h.Cwd = Path.Combine(h.ProfileRoot, "cwd-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(h.Cwd);

        var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = CsId };
        h.Inner = new FakeSteerInner(session);

        var downstream = _downstream;
        h.Sut = new FallbackLlmSessionAdapter(h.Inner,
            () => session.Model,
            msg => { lock (downstream) downstream.Add(msg); return Task.CompletedTask; },
            pool, BuildProviders(), h.Cwd, launcher: null, initialProfileRoot: h.ProfileRoot,
            isChildTurn: () => false,
            events: events,
            egressRetryDelay: TimeSpan.FromMilliseconds(10),
            restoreSteer: _restoreEnabled
                ? (text, id) =>
                {
                    lock (_restoreCalls) _restoreCalls.Add((text, id, Clock.ElapsedTicks));
                    return Task.FromResult(_restoreOk);
                }
                : null);
        h.Inner.Sink = h.Sut.HandleMessageAsync;
        return h;
    }

    private List<ServerMessage> Downstream() { lock (_downstream) return [.. _downstream]; }
    private List<(string Text, string Id, long AtTick)> Restores() { lock (_restoreCalls) return [.. _restoreCalls]; }

    private static ResultMessage Primary() => new("success", 120, 1,
        new UsageInfo(100, 50, 0, 0), 1.0, DurationApiMs: 10);

    private static async Task WaitForAsync(Func<bool> condition, string what, int timeoutMs = 10000)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (condition()) return;
            await Task.Delay(20);
        }
        throw new TimeoutException($"Не дождался: {what}");
    }

    private static async Task QuietAsync() => await Task.Delay(200);

    private static string NewId() => Guid.NewGuid().ToString("N");

    // Ход с одной недоказанной добавкой: start → Accepted → primary → вердикт Unproven →
    // финализация (ротации нет: одна подписка в пуле → restore). Возвращает события счётчика.
    private async Task<List<Sample>> RunRestoreScenarioAsync()
    {
        var id = NewId();
        return await CaptureSteersAsync(async () =>
        {
            var h = BuildSut(BuildPool("acc-a"));
            await h.Sut.SendMessageAsync("база");
            await WaitForAsync(() => h.Inner.Attempts.Count >= 1, "подача первой попытки");
            (await h.Sut.TrySteerAsync("добавка", id)).Should().Be(SteerOutcome.Accepted);

            h.Inner.Emit(Primary());
            await QuietAsync();
            await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([], [id], null));
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        });
    }

    [Fact]
    public async Task FallbackFlow_RestoreTrue_CountsRestoredAfterTheAnswer()
    {
        _restoreEnabled = true;
        _restoreOk = true;

        var samples = await RunRestoreScenarioAsync();

        samples.Select(OutcomeOf).Should().BeEquivalentTo(["restored"],
            "ровно одно событие на id, и только после ответа RestoreSteer=true");
        Restores().Should().ContainSingle();
        // Порядок наблюдаем одной шкалой: событие — ПОСЛЕ ответа шва (тики, не миллисекунды).
        samples[0].AtTick.Should().BeGreaterThan(Restores()[0].AtTick);
    }

    [Fact]
    public async Task FallbackFlow_RestoreFalse_CountsLostOnce()
    {
        _restoreEnabled = true;
        _restoreOk = false; // отказ постановки (QueueFull) — id считается Lost

        var samples = await RunRestoreScenarioAsync();

        samples.Should().ContainSingle("потеря не удваивается и не притворяется успехом");
        samples.Select(OutcomeOf).Should().BeEquivalentTo(["lost"]);
        Restores().Should().ContainSingle();
    }

    [Fact]
    public async Task FallbackFlow_NoRestoreSeam_CountsLostWithoutAttempt()
    {
        _restoreEnabled = false; // шва нет — недоказанные считаются Lost без попытки

        var samples = await RunRestoreScenarioAsync();

        samples.Select(OutcomeOf).Should().BeEquivalentTo(["lost"]);
        Restores().Should().BeEmpty("без шва нет ни восстановления, ни события-имитации попытки");
    }

    [Fact]
    public async Task FallbackFlow_ReplayedCountsEvents_PassportCountsUniqueIds()
    {
        _restoreEnabled = false; // шва нет: после третьей попытки id честно уходит в loss
        var id = NewId();
        var events = new List<TurnCompleted>();

        var samples = await CaptureSteersAsync(async () =>
        {
            // Три подписки: две ротации возможны (дефолтный потолок подмен 4) — id переносится
            // суффиксом дважды, а в паспорте он один.
            var bus = new TurnEventBus();
            bus.OnNotification<TurnCompleted>(e => { lock (events) events.Add(e); return Task.CompletedTask; });
            var h = BuildSut(BuildPool("acc-a", "acc-b", "acc-c"), bus);

            await h.Sut.SendMessageAsync("база");
            await WaitForAsync(() => h.Inner.Attempts.Count >= 1, "подача первой попытки");
            (await h.Sut.TrySteerAsync("добавка", id)).Should().Be(SteerOutcome.Accepted);

            h.Inner.Emit(Primary());
            await QuietAsync();
            var secondEmitted = false;
            h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
            await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([], [id], null));
            await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка с суффиксом");
            h.Inner.TurnTexts[1].Should().Be("база\n\nдобавка", "суффикс фактически в тексте попытки");

            await WaitForAsync(() => secondEmitted, "второй primary обработан");
            var thirdEmitted = false;
            h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); thirdEmitted = true; });
            await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([], [id], null));
            await WaitForAsync(() => h.Inner.Attempts.Count == 3, "третья попытка с повторным суффиксом");
            h.Inner.TurnTexts[2].Should().Be("база\n\nдобавка");

            await WaitForAsync(() => thirdEmitted, "третий primary обработан");
            await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([], [id], null));
            await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
            await WaitForAsync(() => { lock (events) return events.Count > 0; }, "turn/completed");
        });

        // События: два replay (один id перенесён двумя попытками) + один loss в финале.
        samples.Select(OutcomeOf).Should().BeEquivalentTo(["replayed", "replayed", "lost"]);
        // Паспорт: уникальные id — один replay, а не два: событийный счётчик с паспортом не смешивается.
        var passport = events[0].Passport!;
        passport.SteersAccepted.Should().Be(1);
        passport.SteersReplayed.Should().Be(1);
        passport.SteersLost.Should().Be(1);
    }
}
