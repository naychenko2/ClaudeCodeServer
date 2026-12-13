using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Ф1 orchestrator-guard: след молчания хода-реакции на доклад задачи фичи.
// Подписчик DelegatorReactionSubscriber по событию turn/delegator-reaction пишет report_silent
// в журнал фичи и ставит «ждёт человека» на эпике (через SetAwaitingHuman, не перетирая чужую
// причину). Окно активности — half-open [WindowStart, WindowEnd): тест на границе обязателен
// (правило half-open интервалов проекта).
public class DelegatorReactionSubscriberTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly FeatureJournalStore _journal;
    private readonly TurnEventBus _bus;
    private readonly DelegatorReactionSubscriber _subscriber;

    public DelegatorReactionSubscriberTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "drs_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _tasks = new TaskManager(config, journal: _journal);
        _bus = new TurnEventBus();
        // Подписчик сам подписывается на шину в конструкторе; Append синхронный —
        // await PublishAsync дожидается записи, отдельного WaitForDrainAsync не нужно.
        _subscriber = new DelegatorReactionSubscriber(_tasks, _journal, _bus);
    }

    public void Dispose()
    {
        _tasks.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // Эпик фичи (Role=feature) + дочерний шаг, привязанный к нему.
    private (TaskItem Epic, TaskItem Step) CreateFeatureAndStep(string title = "шаг B1",
        string owner = "u")
    {
        var epic = _tasks.Create(null, owner, new CreateTaskRequest("фича X", Role: TaskRoles.Feature));
        var step = _tasks.Create(null, owner, new CreateTaskRequest(title,
            FeatureId: epic.Id, Role: TaskRoles.Step));
        return (epic, step);
    }

    // Событие конца хода-реакции: окно [start, start + 10 c], Silent по параметру.
    private static DelegatorReactionCompleted Reaction(TaskItem step, bool silent,
        DateTime start) => new(
        new TurnContext("chat-реакции", "u", 1, 0),
        step.Id, silent, start, start.AddSeconds(10));

    // ─── Молчание без мутаций: report_silent + «ждёт человека» ────────────────────

    [Fact]
    public async Task МолчаниеБезМутаций_ПишетReportSilentИСтавитОжиданиеНаЭпике()
    {
        var (epic, step) = CreateFeatureAndStep();
        var start = DateTime.UtcNow;

        await _bus.PublishAsync(Reaction(step, silent: true, start));

        var silent = _journal.Read("u", epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_silent").Which;
        silent.TaskId.Should().Be(step.Id);
        silent.SessionId.Should().Be("chat-реакции");
        silent.At.Should().Be(start.AddSeconds(10));
        var epicAfter = _tasks.GetById(epic.Id)!;
        epicAfter.AwaitingHumanSince.Should().NotBeNull();
        epicAfter.AwaitingHumanReason.Should().Contain("шаг B1");
    }

    // ─── Мутация задач фичи в окне — реакция была делом, следа молчания нет ───────

    [Fact]
    public async Task CreatedВОкне_НеПишетReportSilent_НеСтавитОжидание()
    {
        var (epic, step) = CreateFeatureAndStep();
        var start = DateTime.UtcNow;

        // Действие трекера посреди хода-реакции: создан следующий шаг.
        _journal.Append("u", epic.Id, new FeatureJournalEntry
        {
            At = start.AddSeconds(5), Kind = "created", TaskId = step.Id,
        });

        await _bus.PublishAsync(Reaction(step, silent: true, start));

        _journal.Read("u", epic.Id).Entries.Should().NotContain(e => e.Kind == "report_silent");
        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().BeNull();
    }

    // ─── Границы half-open окна: At == start входит, At == end не входит ──────────

    [Fact]
    public async Task МутацияНаНачалеОкна_СчитаетсяАктивностью_НеПишетReportSilent()
    {
        var (epic, step) = CreateFeatureAndStep();
        var start = DateTime.UtcNow;

        _journal.Append("u", epic.Id, new FeatureJournalEntry
        {
            At = start, Kind = "status", TaskId = step.Id,
        });

        await _bus.PublishAsync(Reaction(step, silent: true, start));

        _journal.Read("u", epic.Id).Entries.Should().NotContain(e => e.Kind == "report_silent",
            "мутация ровно на момент постановки хода — во время хода");
    }

    [Fact]
    public async Task МутацияНаКонцеОкна_НеСчитаетсяАктивностью_ПишетReportSilent()
    {
        var (epic, step) = CreateFeatureAndStep();
        var start = DateTime.UtcNow;

        _journal.Append("u", epic.Id, new FeatureJournalEntry
        {
            At = start.AddSeconds(10), Kind = "verdict", TaskId = step.Id,
        });

        await _bus.PublishAsync(Reaction(step, silent: true, start));

        _journal.Read("u", epic.Id).Entries.Should().ContainSingle(e => e.Kind == "report_silent",
            "мутация ровно на конец хода — уже после него (half-open [start, end))");
    }

    // ─── Чужая причина ожидания не перетирается ────────────────────────────────────

    [Fact]
    public async Task ЭпикУжеЖдёт_ПричинаНеМеняется_ReportSilentПишется()
    {
        var (epic, step) = CreateFeatureAndStep();

        // Чужая причина: эпик уже ждёт ответа человека по другому поводу.
        _tasks.SetAwaitingHuman(epic.Id, "исполнитель ждёт ответа по блокеру");
        var start = DateTime.UtcNow;

        await _bus.PublishAsync(Reaction(step, silent: true, start));

        // След молчания пишется (это факт о ходе), а причина ожидания остаётся чужой.
        _journal.Read("u", epic.Id).Entries.Should().ContainSingle(e => e.Kind == "report_silent");
        _tasks.GetById(epic.Id)!.AwaitingHumanReason.Should().Be("исполнитель ждёт ответа по блокеру");
    }

    // ─── Не-молчание и не-фичевые задачи следа не пишут ───────────────────────────

    [Fact]
    public async Task ХодСТекстом_НеПишетНеСтавит()
    {
        var (epic, step) = CreateFeatureAndStep();

        await _bus.PublishAsync(Reaction(step, silent: false, DateTime.UtcNow));

        _journal.Read("u", epic.Id).Entries.Should().NotContain(e => e.Kind == "report_silent");
        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().BeNull();
    }

    [Fact]
    public async Task ЗадачаБезФичи_НеПишет()
    {
        var tasksManager = _tasks;
        var plain = tasksManager.Create(null, "u", new CreateTaskRequest("обычная задача"));

        await _bus.PublishAsync(Reaction(plain, silent: true, DateTime.UtcNow));

        // Журнала у задачи без фичи нет: каталог журнала не должен появиться вовсе
        // (Append мог бы создать его пустую структуру — след неверной записи).
        var journalDir = Path.Combine(_dir, "feature-journal");
        Directory.Exists(journalDir).Should().BeFalse(
            "задача без фичи не создаёт журнала");
    }

    [Fact]
    public async Task ЭпикКакЗадача_НеПишет()
    {
        var (epic, _) = CreateFeatureAndStep();

        // Событие про сам эпик (ReportTaskId = эпик): у эпика FeatureId null — выхода нет.
        var epicAsTask = _tasks.GetById(epic.Id)!;
        await _bus.PublishAsync(Reaction(epicAsTask, silent: true, DateTime.UtcNow));

        _journal.Read("u", epic.Id).Entries.Should().NotContain(e => e.Kind == "report_silent");
    }

    [Fact]
    public async Task НесуществующаяЗадача_НеПадает()
    {
        var start = DateTime.UtcNow;
        await _bus.PublishAsync(new DelegatorReactionCompleted(
            new TurnContext("chat", "u", 1, 0), "ghost-task", true, start, start.AddSeconds(10)));
    }

    // ─── Причина «ждёт человека» укладывается в лимит ask ──────────────────────────

    [Fact]
    public void ДлинноеНазваниеЗадачи_AskОбрезаетсяПодЛимит()
    {
        var (_, step) = CreateFeatureAndStep(title: new string('х', 300));

        var ask = DelegatorReactionSubscriber.AskText(step);

        ask.Length.Should().BeLessThanOrEqualTo(TaskManager.AwaitingAskMaxLength);
        ask.Should().StartWith("Оркестратор не принял решения по докладу «");
        ask.Should().EndWith("…»");
    }

    [Fact]
    public void КороткоеНазваниеЗадачи_AskЦеликом()
    {
        var (_, step) = CreateFeatureAndStep(title: "шаг с деталями");

        DelegatorReactionSubscriber.AskText(step).Should()
            .Be("Оркестратор не принял решения по докладу «шаг с деталями»");
    }

    // ─── report_hint (фича 446f75cc): вне ActivityKinds — след молчания не гасит ───

    [Fact]
    public async Task ReportHintВОкнеНеГаситReportSilent()
    {
        var (epic, step) = CreateFeatureAndStep();
        var start = DateTime.UtcNow;

        // След доставки подсказки в окне хода-реакции: report_hint — не действие фичи,
        // в DelegatorReactionSubscriber.ActivityKinds его нет. Эпик/этап/источник передаются
        // явно — вызывающий захватывает их до await отправки (доработка 52f0bb64).
        _tasks.AppendReportHintJournal(step, epic.Id, "step-1", "base", 420);

        await _bus.PublishAsync(Reaction(step, silent: true, start));

        var entries = _journal.Read("u", epic.Id).Entries;
        entries.Should().ContainSingle(e => e.Kind == "report_silent",
            "report_hint вне ActivityKinds: молчаливый ход остаётся следом молчания");
        var hint = entries.Single(e => e.Kind == "report_hint");
        hint.TaskId.Should().Be(step.Id);
        hint.Stage.Should().Be("step-1");
        hint.Reason.Should().Be("base", "источник записи: base/stage/stale");
        hint.HintLength.Should().Be(420);
    }
}
