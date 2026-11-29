using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// W1-ADAPTER (разрез 19ca5ac6, п. 2): контракт уточнения идущего хода в ILlmSessionAdapter.
// DIM в интерфейсе — гарантия совместимости: существующие реализации и моки компилируются
// без правок и отвечают fail-closed: адаптер, не знающий про уточнение, — Unsupported/false,
// вызывающий уходит на прежний путь (очередь следующего хода).
public class SteerContractTests
{
    // Заглушка «старого» адаптера: только обязательные члены интерфейса — ни HasLiveBgAgents/
    // SubmittedTurnSeq, ни новых TrySteerAsync/HasSteerEcho. Компилируется — значит DIM
    // закрывает контракт для всех существующих реализаций.
    private sealed class LegacyAdapter(Session info) : ILlmSessionAdapter
    {
        public Session Info { get; } = info;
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

        public Task StartAsync() => Task.CompletedTask;
        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null) =>
            Task.CompletedTask;
        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    [Fact]
    public async Task ЗаглушкаБезНовыхЧленовОтвечаетUnsupportedIFalse()
    {
        // через тип интерфейса: DIM-члены в concrete-тип не привязываются
        ILlmSessionAdapter adapter = new LegacyAdapter(new Session());
        (await adapter.TrySteerAsync("уточнение", "steer-1")).Should().Be(SteerOutcome.Unsupported);
        adapter.HasSteerEcho("steer-1").Should().BeFalse();
        // существующие DIM-члены не сломались: HasLiveBgAgents → HasPendingBg = false
        adapter.HasLiveBgAgents.Should().BeFalse();
        adapter.SubmittedTurnSeq.Should().Be(0);
    }

    [Fact]
    public async Task МокБезSetupОтвечаетUnsupportedIFalse()
    {
        // Moq перехватывает DIM-методы и отдаёт default(T) — поэтому Unsupported стоит первым
        // в enum: default(SteerOutcome) = Unsupported, и мок без Setup отвечает тот же
        // fail-closed, что боевая заглушка (замер 2026-11-28: при Accepted первым мок
        // отвечал Accepted — тест краснел).
        var adapter = new Mock<ILlmSessionAdapter>().Object;
        (await adapter.TrySteerAsync("уточнение", "steer-2")).Should().Be(SteerOutcome.Unsupported);
        adapter.HasSteerEcho("steer-2").Should().BeFalse();
    }

    // Порядок членов enum — часть контракта, а не деталь реализации: на нём держится
    // fail-closed моков выше. Перестановка молча сделала бы «неподдерживающий» адаптер
    // поддерживающим, и вызывающий перестал бы ставить текст в очередь следующего хода.
    [Fact]
    public void Unsupported_ПервыйЧлен_Ноль()
    {
        ((int)SteerOutcome.Unsupported).Should().Be(0);
        default(SteerOutcome).Should().Be(SteerOutcome.Unsupported);
    }

    // Реальный ClaudeSession (W2-STDIN, хвост 7231d060): unsupported-вход — Unsupported, а не
    // Accepted и не исключение. Ветка здесь — транскрипт не на сервере (локальный проект: своего
    // файла транскрипта мы не видим, доказать доставку нельзя никогда). Живого прогона здесь нет,
    // но отказ именно Unsupported, а не TurnEnded: «хода нет» — про очередь следующего хода,
    // «не чем доказать» — про то, что и следующий путь с этим провайдером не даст доказательства.
    // Вторая ветка отказа (provider без возможности) сейчас не достижима боевым конфигом: все,
    // кто идёт через Claude CLI, наследуют SupportsMidTurnInput (LlmProviderRegistry.cs:524) —
    // она закрыта DIM-умолчанием интерфейса (мок/заглушка выше).
    private static ClaudeSession NewClaudeSession(bool transcriptOnServer)
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-steer-contract-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return new ClaudeSession(new Session(), new LlmSessionContext(
            RootPath: dir,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: "",
            PermissionRules: null,
            TasksMcp: null,
            TranscriptOnServer: transcriptOnServer));
    }

    [Fact]
    public async Task РеальныйClaudeSession_БезТранскриптаНаСервере_Unsupported()
    {
        var session = NewClaudeSession(transcriptOnServer: false);
        session.Capabilities.SupportsMidTurnInput.Should().BeTrue(
            "родной Claude умеет mid-turn input — отказ здесь только по транскрипту");
        (await session.TrySteerAsync("уточнение", "steer-3")).Should().Be(SteerOutcome.Unsupported);
        session.HasSteerEcho("steer-3").Should().BeFalse();
    }
}
