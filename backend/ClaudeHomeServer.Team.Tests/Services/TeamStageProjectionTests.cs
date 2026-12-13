using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Team;
using FluentAssertions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Теневая проекция стадии штаба (ADR-043 §2, шаг A2): таблица семи исходов чистой функции,
// приоритеты правил, предикат «решающей» карточки, вывод фазы из стадии, счётчик расхождений
// под гонкой и дедуп лога. Поведение Stage теневой режим не меняет — здесь проверяется
// только сам расчёт и счётчик.
public class TeamStageProjectionTests
{
    private static TeamEscalation Card(TeamEscalationKind kind) => new() { Kind = kind };

    private static TaskItem TaskOf(string? role, TaskItemStatus status) =>
        new() { Role = role, Status = status };

    // === Таблица исходов ADR-043 §2: по строке на каждый из семи исходов ===

    // Коды фазы для MemberData: 0=None, 1=Interview, 2=Confirming. TeamConversationPhase —
    // internal (до поля Phase шага C1), а public-сигнатура теста internal-тип не принимает
    // (CS0051), поэтому в таблицу фаза едет кодом и кастуется в теле.
    private const int ФазаНет = 0;
    private const int ФазаИнтервьюКод = 1;
    private const int ФазаПодтвержденияКод = 2;

    public static IEnumerable<object?[]> ТаблицаИсходов()
    {
        // 1. Решающая открытая карточка → AwaitingDecision.
        yield return new object?[] { "РешающаяКарточка",
            ФазаНет, TeamEscalationKind.Blocker,
            false, Array.Empty<(string? Role, TaskItemStatus Status)>(),
            TeamImplementStage.AwaitingDecision };
        // 2. Фаза разговора — интервью.
        yield return new object?[] { "ФазаИнтервью",
            ФазаИнтервьюКод, null,
            false, Array.Empty<(string? Role, TaskItemStatus Status)>(),
            TeamImplementStage.Interview };
        // 3. Планирование в полёте ИЛИ plan-задача фичи InProgress → Planning (две строки).
        yield return new object?[] { "ПланированиеВПолёте",
            ФазаНет, null,
            true, Array.Empty<(string? Role, TaskItemStatus Status)>(),
            TeamImplementStage.Planning };
        yield return new object?[] { "PlanЗадачаВРаботе",
            ФазаНет, null,
            false, new (string?, TaskItemStatus)[] { (TaskRoles.Plan, TaskItemStatus.InProgress) },
            TeamImplementStage.Planning };
        // 4. Фаза разговора — карточка плана ждёт «Запустить».
        yield return new object?[] { "ФазаПодтверждения",
            ФазаПодтвержденияКод, null,
            false, Array.Empty<(string? Role, TaskItemStatus Status)>(),
            TeamImplementStage.Confirming };
        // 5. Есть step не Done → Wave.
        yield return new object?[] { "StepНеDone",
            ФазаНет, null,
            false, new (string?, TaskItemStatus)[] { (TaskRoles.Step, TaskItemStatus.Todo) },
            TeamImplementStage.Wave };
        // 6. Есть review/qa/final не Done → Checking (три строки — по одной на роль).
        yield return new object?[] { "ReviewНеDone",
            ФазаНет, null,
            false, new (string?, TaskItemStatus)[] { (TaskRoles.Review, TaskItemStatus.InProgress) },
            TeamImplementStage.Checking };
        yield return new object?[] { "QaНеDone",
            ФазаНет, null,
            false, new (string?, TaskItemStatus)[] { (TaskRoles.Qa, TaskItemStatus.Todo) },
            TeamImplementStage.Checking };
        yield return new object?[] { "FinalНеDone",
            ФазаНет, null,
            false, new (string?, TaskItemStatus)[] { (TaskRoles.Final, TaskItemStatus.InProgress) },
            TeamImplementStage.Checking };
        // 7. Иначе → Idle.
        yield return new object?[] { "ПустойСнимок",
            ФазаНет, null,
            false, Array.Empty<(string? Role, TaskItemStatus Status)>(),
            TeamImplementStage.Idle };
        yield return new object?[] { "ВсеЗадачиDone",
            ФазаНет, null,
            false,
            new (string?, TaskItemStatus)[]
                { (TaskRoles.Step, TaskItemStatus.Done), (TaskRoles.Review, TaskItemStatus.Done) },
            TeamImplementStage.Idle };
    }

    [Theory]
    [MemberData(nameof(ТаблицаИсходов))]
    public void ТаблицаИсходов_ADR043_СемьРешений(
        string _,
        int phaseCode,
        TeamEscalationKind? card,
        bool planningInFlight,
        (string? Role, TaskItemStatus Status)[] tasks,
        TeamImplementStage expected)
    {
        var phase = (TeamStageProjection.TeamConversationPhase)phaseCode;
        IReadOnlyCollection<TeamEscalation> cards = card is { } kind ? [Card(kind)] : [];
        var items = tasks.Select(t => TaskOf(t.Role, t.Status)).ToList();

        TeamStageProjection.Of(phase, cards, planningInFlight, items).Should().Be(expected);
    }

    // === Приоритеты правил (порядок ADR-043 §2 значим: первое совпадение побеждает) ===

    [Fact]
    public void РешающаяКарточкаСтаршеИнтервью()
    {
        // Карточка открыта, но фаза — интервью: правило 1 старше правила 2.
        var cards = new[] { Card(TeamEscalationKind.TaskFailed) };
        TeamStageProjection.Of(TeamStageProjection.TeamConversationPhase.Interview, cards, false, [])
            .Should().Be(TeamImplementStage.AwaitingDecision);
    }

    [Fact]
    public void ПланированиеСтаршеПодтверждения()
    {
        // Планирование в полёте при фазе Confirming: правило 3 старше правила 4.
        TeamStageProjection.Of(TeamStageProjection.TeamConversationPhase.Confirming, [], true, [])
            .Should().Be(TeamImplementStage.Planning);
    }

    [Fact]
    public void StepСтаршеПроверки()
    {
        // Незакрытый step и незакрытый review одновременно: правило 5 (Wave) старше правила 6.
        var items = new[]
            { TaskOf(TaskRoles.Step, TaskItemStatus.InProgress), TaskOf(TaskRoles.Review, TaskItemStatus.InProgress) };
        TeamStageProjection.Of(TeamStageProjection.TeamConversationPhase.None, [], false, items)
            .Should().Be(TeamImplementStage.Wave);
    }

    [Fact]
    public void ЗакрытыйStepНеМешаетПроверке()
    {
        // Step Done, review не Done: правило 5 не срабатывает, работает правило 6.
        var items = new[] { TaskOf(TaskRoles.Step, TaskItemStatus.Done), TaskOf(TaskRoles.Qa, TaskItemStatus.Todo) };
        TeamStageProjection.Of(TeamStageProjection.TeamConversationPhase.None, [], false, items)
            .Should().Be(TeamImplementStage.Checking);
    }

    // === Предикат «решающей» карточки (ADR-043 §2: «не WaveAdded, не только блокер») ===

    [Theory]
    [InlineData(TeamEscalationKind.Blocker, true)]
    [InlineData(TeamEscalationKind.TaskFailed, true)]
    [InlineData(TeamEscalationKind.PlanDeviation, true)]
    [InlineData(TeamEscalationKind.CheckFailed, true)]
    [InlineData(TeamEscalationKind.ProductDecision, true)]
    [InlineData(TeamEscalationKind.WaveStalled, true)]
    [InlineData(TeamEscalationKind.WaveGate, true)]
    [InlineData(TeamEscalationKind.Stopped, true)]
    [InlineData(TeamEscalationKind.FeatureStalled, true)]
    [InlineData(TeamEscalationKind.WaveAdded, false)]           // информационная (IsInformational)
    // «Координатор крутится без прогресса» (12.12.2026): карточка информативна —
    // практику не останавливает, стадию в ожидание не переводит.
    [InlineData(TeamEscalationKind.CoordinatorSpinning, false)]
    [InlineData(TeamEscalationKind.NeedsClarification, false)]  // тупик ведёт в интервью, не в ожидание
    public void РешающаяКарточка_ТаблицаВидов(TeamEscalationKind kind, bool expected) =>
        TeamStageProjection.RequiresDecision(Card(kind)).Should().Be(expected);

    [Fact]
    public void ИнформационнаяКарточкаНеДвигаетСтадию()
    {
        // WaveAdded открыт, больше ничего нет: проекция не даёт AwaitingDecision (правило 1 мимо).
        var cards = new[] { Card(TeamEscalationKind.WaveAdded) };
        TeamStageProjection.Of(TeamStageProjection.TeamConversationPhase.None, cards, false, [])
            .Should().Be(TeamImplementStage.Idle);
    }

    // === Вывод фазы из записанной стадии (до поля Phase, ADR-043 §2 / шаг C1) ===

    // Ожидаемая фаза — кодом (0=None, 1=Interview, 2=Confirming): internal-тип в
    // public-сигнатуре теста не объявляется (CS0051), каст — в теле.
    [Theory]
    [InlineData(TeamImplementStage.Interview, ФазаИнтервьюКод)]
    [InlineData(TeamImplementStage.Confirming, ФазаПодтвержденияКод)]
    [InlineData(TeamImplementStage.Planning, ФазаНет)]
    [InlineData(TeamImplementStage.Wave, ФазаНет)]
    [InlineData(TeamImplementStage.AwaitingDecision, ФазаНет)]
    [InlineData(TeamImplementStage.Checking, ФазаНет)]
    [InlineData(TeamImplementStage.Idle, ФазаНет)]
    public void PhaseOf_ИзСтадии(TeamImplementStage stage, int expectedCode) =>
        TeamStageProjection.PhaseOf(stage)
            .Should().Be((TeamStageProjection.TeamConversationPhase)expectedCode);

    // === Счётчик расхождений: гонка и дедуп лога (задача A2, «Конкурентность»/«Бюджеты») ===

    [Fact]
    public async Task ПараллельныеВызовыПроекции_СчётчикБезПотерь()
    {
        var sessionId = Guid.NewGuid().ToString();
        var before = TeamStageProjection.DivergenceCount(sessionId);

        // 1000 параллельных вызовов, каждый заведомо расходящийся: записано Wave, фазы нет,
        // карточек нет, планирования нет, задач нет — проекция даёт Idle. Без Interlocked
        // (cell.Count++) часть инкрементов теряется и дельта меньше 1000.
        await Task.WhenAll(Enumerable.Range(0, 1000).Select(_ => Task.Run(() =>
            TeamStageProjection.ShadowCore(sessionId, TeamImplementStage.Wave, [], false, [],
                NullLogger.Instance))));

        var after = TeamStageProjection.DivergenceCount(sessionId);
        (after - before).Should().Be(1000);
    }

    [Fact]
    public void ЛогРасхождения_НеЧащеОдинРазНаСвязку()
    {
        var sessionId = Guid.NewGuid().ToString();
        var log = new CollectingLogger();

        // Два одинаковых расхождения (чат, Wave, Idle) — лог один раз.
        TeamStageProjection.ShadowCore(sessionId, TeamImplementStage.Wave, [], false, [], log);
        TeamStageProjection.ShadowCore(sessionId, TeamImplementStage.Wave, [], false, [], log);
        log.Lines.Count.Should().Be(1);

        // Другая записанная стадия — другое расхождение, новый лог.
        TeamStageProjection.ShadowCore(sessionId, TeamImplementStage.Checking, [], false, [], log);
        log.Lines.Count.Should().Be(2);
    }

    [Fact]
    public void СовпадениеПроекцииСоСтадией_БезРасхождения()
    {
        var sessionId = Guid.NewGuid().ToString();
        var log = new CollectingLogger();
        var before = TeamStageProjection.DivergenceCount(sessionId);

        // Записано Idle, проекция тоже Idle — расхождения нет.
        TeamStageProjection.ShadowCore(sessionId, TeamImplementStage.Idle, [], false, [], log);

        log.Lines.Should().BeEmpty();
        TeamStageProjection.DivergenceCount(sessionId).Should().Be(before);
    }

    [Fact]
    public void СбойВходныхДанных_ГлотаетсяСЛогомИНеРоняетХод()
    {
        var log = new CollectingLogger();
        // Null вместо карточек — исключение внутри расчёта глотается, вызов не падает.
        var act = () => TeamStageProjection.ShadowCore("сбой", TeamImplementStage.Wave, null!, false, [], log);

        act.Should().NotThrow();
        log.Lines.Should().ContainSingle();
    }

    private sealed class CollectingLogger : ILogger
    {
        public List<string> Lines { get; } = [];

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (Lines) Lines.Add(formatter(state, exception));
        }
    }
}
