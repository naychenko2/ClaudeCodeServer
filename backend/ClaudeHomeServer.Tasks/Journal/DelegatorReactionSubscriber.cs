using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Turn;

namespace ClaudeHomeServer.Services.Tasks.Journal;

// Ф1 orchestrator-guard: след молчания хода-реакции на доклад задачи фичи.
// Ход-реакция закончился без видимого текста и без мутаций задач фичи в окне хода →
// запись report_silent (TaskId, SessionId) в журнал фичи и «ждёт человека» на эпике
// (SetAwaitingHuman), если эпик ещё не ждёт (чужую причину не перетираем).
// Ход с текстом или ход-действие следа не требуют: реакция видна.
//
// Издатель — TurnCompletion (Main): граница подсистем держится шиной (CLAUDE.md
// «Внутренние подсистемы»), вертикаль Tasks вертикаль Main не видит. Запись синхронная:
// события редки, Append хранилища сам глотает сбои; свой try/catch держит наш код.
public sealed class DelegatorReactionSubscriber : IHostedService
{
    private readonly TaskManager _tasks;
    private readonly FeatureJournalStore _journal;
    private readonly ILogger<DelegatorReactionSubscriber>? _log;

    public DelegatorReactionSubscriber(TaskManager tasks, FeatureJournalStore journal,
        ITurnEventBus bus, ILogger<DelegatorReactionSubscriber>? log = null)
    {
        _tasks = tasks;
        _journal = journal;
        _log = log;
        bus.OnNotification<DelegatorReactionCompleted>(Handle, "Tasks.DelegatorReaction");
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    // Приём мутаций задач фичи: записи журнала, порождаемые действиями трекера
    // (tasks_create/tasks_update). Проверка по окну — FeatureChangedInWindow.
    internal static readonly string[] ActivityKinds = ["created", "status", "waiting", "verdict"];

    // Причина «ждёт человека» (постановка Ф1): название задачи внутри. Ask длиной 1–120
    // (TaskManager.AwaitingAskMaxLength): длинное название обрезаем с многоточием, чтобы
    // SetAwaitingHuman не бросил InvalidOperationException.
    internal static string AskText(TaskItem task)
    {
        var prefix = "Оркестратор не принял решения по докладу «";
        var ask = prefix + task.Title + "»";
        if (ask.Length <= TaskManager.AwaitingAskMaxLength) return ask;

        var budget = TaskManager.AwaitingAskMaxLength - prefix.Length - "…»".Length;
        return prefix + task.Title[..budget] + "…»";
    }

    // Одно событие → одна попытка записи. Задача не шаг фичи — выхода нет: журнал по «задаче»
    // без FeatureId не ведётся, эпик исключён (у него FeatureId null по построению).
    private Task Handle(DelegatorReactionCompleted e)
    {
        try
        {
            var task = _tasks.GetById(e.TaskId);
            if (task is null || task.FeatureId is null || task.Role == TaskRoles.Feature) return Task.CompletedTask;
            var ownerId = task.OwnerId ?? "";
            var featureId = task.FeatureId;

            if (e.Silent && !FeatureChangedInWindow(ownerId, featureId, e.WindowStart, e.WindowEnd))
            {
                _journal.Append(ownerId, featureId, new FeatureJournalEntry
                {
                    At = e.WindowEnd,
                    Kind = "report_silent",
                    TaskId = task.Id,
                    SessionId = e.Turn.SessionId,
                });
                // «Ждёт человека» — только если эпик ещё не ждёт: SetAwaitingHuman перезаписывает
                // (последний побеждает), а чужую причину (например «исполнитель ждёт ответа»)
                // не перетираем (постановка Ф1, конкурентность п.3).
                var epic = _tasks.GetById(featureId);
                if (epic is not null && epic.AwaitingHumanSince is null)
                    _tasks.SetAwaitingHuman(epic.Id, AskText(task));
            }
        }
        catch (Exception ex)
        {
            // Notification-шина сама гасит исключения подписчиков; держим и свой код.
            _log?.LogWarning(ex, "След молчания: не удалось записать по докладу задачи {TaskId}", e.TaskId);
        }
        return Task.CompletedTask;
    }

    // Была ли мутация задач фичи в окне хода — half-open [start, end): мутация ровно на момент
    // постановки хода считается «во время хода» (>= start), ровно на его конец — уже нет (< end).
    // Правило одно (постановка Ф1): журнал фичи — источник правды; приём записи журнала —
    // действия трекера: created/status/waiting/verdict.
    private bool FeatureChangedInWindow(string ownerId, string featureId, DateTime start, DateTime end) =>
        _journal.Read(ownerId, featureId).Entries.Any(x =>
            ActivityKinds.Contains(x.Kind)
            && x.At >= start && x.At < end);
}
