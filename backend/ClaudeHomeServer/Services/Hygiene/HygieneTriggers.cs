using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Hygiene;

// Событийный слой гигиены (S3): подписки на TaskManager.TaskCompleted/TaskDeleted.
//
// Инвариант: обработчик события — ТОЛЬКО чтение полей задачи и запись запроса в HygieneQueue
// (Channel.TryWrite). Ни I/O, ни await, ни исключений наружу в потоке события: событие
// синхронное, поток TaskManager не блокируем и не роняем. Исполняет фоновый цикл HygieneService
// (подключение — после коммита S2); ошибка прохода бьёт по журналу и логу, не по подписчику.
//
// Объём по триггеру (разрез §4):
//   step/rework → StepClosed:    только категория 1 (артефакты), дерево фичи НЕ сносим;
//   epic/merge  → FeatureClosed: категории 2–3 (снос дерева по гейтам) и 7 (слоты волны
//                                 только через ReviewTreePool.RemoveSlotsOfWaveAsync);
//   удаление    → TaskDeleted:   освобождение аренды ревью, снос — по общим правилам ночью.
// Прочие роли и задачи без роли → TaskClosed (S7): тоже только категория 1, но в истории
// проходов отдельный триггер — закрытие обычной задачи видно в журнале отдельно от шага.
public sealed class HygieneTriggers
{
    private readonly HygieneQueue _queue;
    private readonly TaskManager? _tasks;
    private readonly ILogger<HygieneTriggers> _log;

    // Шов тестов: часы метки запроса.
    internal Func<DateTime> UtcNow { get; set; } = () => DateTime.UtcNow;

    public HygieneTriggers(HygieneQueue queue, TaskManager? tasks, ILogger<HygieneTriggers> log)
    {
        _queue = queue;
        _tasks = tasks;
        _log = log;
    }

    // Подписки ставятся один раз при старте (Program.cs). TaskManager живёт в отключаемой
    // вертикали Tasks: null — задач нет, подписок нет (ADR-014, как у ReviewTreePool/HygieneClaims).
    public void Attach()
    {
        if (_tasks is null) return;
        _tasks.TaskCompleted += OnTaskCompleted;
        _tasks.TaskDeleted += OnTaskDeleted;
    }

    // Задача закрыта: роль выбирает триггер, запрос — в очередь. Полей задачи достаточно:
    // ProjectId/Role/Id читаются без I/O.
    private void OnTaskCompleted(TaskItem task)
    {
        try
        {
            if (task.ProjectId is not { } projectId) return;
            _queue.Enqueue(new HygieneRequest(projectId, task.Id, MapCompletedTrigger(task.Role), UtcNow()));
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Гигиена: обработчик TaskCompleted упал на задаче {TaskId}", task.Id);
        }
    }

    // Задача удалена: снос по общим правилам ночью, сейчас — только запрос (аренду снимает
    // TaskExecutionService.ReleaseReviewTree; здесь запрос нужен для слотов волны и учёта).
    private void OnTaskDeleted(TaskItem task)
    {
        try
        {
            if (task.ProjectId is not { } projectId) return;
            _queue.Enqueue(new HygieneRequest(projectId, task.Id, HygieneTrigger.TaskDeleted, UtcNow()));
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Гигиена: обработчик TaskDeleted упал на задаче {TaskId}", task.Id);
        }
    }

    // Роль → триггер. feature/merge — снос дерева фичи разрешён; step/rework — StepClosed;
    // все прочие роли (review/qa/consult/…) и задачи без роли — TaskClosed (S7): оба объёма
    // консервативны (только категория 1, дерево не сносим), но в истории триггеры различимы.
    internal static HygieneTrigger MapCompletedTrigger(string? role) => role?.Trim().ToLowerInvariant() switch
    {
        "feature" or "merge" => HygieneTrigger.FeatureClosed,
        "step" or "rework" => HygieneTrigger.StepClosed,
        _ => HygieneTrigger.TaskClosed,
    };
}