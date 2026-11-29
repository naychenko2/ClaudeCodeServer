using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Tasks;

// B4b/B4c (разрез docs/research/ai-fabrika-workflow-cut-2026-11.md §5 «Запуск»): фоновый подбор
// маршрута при создании эпика — общий для всех дверей создания: личной и проектной веток REST
// (TasksController) и агентского tasks_create (TasksToolset).
// Best-effort: создание эпика не ждёт модель и не роняется её отказом. RecommendAsync сам не
// бросает (сбой модели или мусор ответа — «предложения нет» с его же логом); catch здесь — только
// то, что не доехало до него (нет DI, обрыв хоста), и оно не должно стать необработанным
// исключением фона. Ключ владельца — арендатор записи (task.OwnerId), а не вызывающий: эпик общего
// проекта ставит участник, предложение пишется владельцу. Пишется только epic.WorkflowProposal (И7),
// до экрана — штатным task_changed по эпику: другого канала у фона нет.
public static class EpicWorkflowRecommend
{
    // Дверь создания эпика (веб/MCP/штаб): fire-and-forget — создание фичи не ждёт модель.
    public static void Start(WorkflowRecommender? recommender, TaskManager tasks, ISessionBroadcaster broadcaster,
        ISessionDirectory? sessions, IProjectManager? projects, ILogger? log, TaskItem task)
    {
        if (recommender is not { } rec || task.Role != TaskRoles.Feature || task.OwnerId is not { } ownerId) return;
        _ = RunAsync(rec, tasks, broadcaster, sessions, projects, log, task.Id, ownerId, task.ProjectId);
    }

    // B1 (разрез 6c51a42a §2): общий awaitable конвейер подбора и авто-выбора — один на все двери.
    // Тот же путь, что запускает Start, но дождимый: явный повтор (REST recommend, шаг B3) обязан
    // видеть итог, а не гадать по рассылке. Возвращает итоговый эпик (null — его больше нет или
    // конвейер не дошёл до записи).
    //
    // Рассылка одна и после авто-выбора: экран получает уже итоговый маршрут. Под включённой осью
    // владельца авто-выбор — model/default (AutoConfirm), и default пишется даже когда предложения
    // нет (пустой ответ, сбой, мусор, чужой/удалённый шаблон). Под выключенной — прежний M3:
    // только очевидный маршрут без снятий и только при наличии предложения.
    public static async Task<TaskItem?> RunAsync(WorkflowRecommender rec, TaskManager tasks, ISessionBroadcaster broadcaster,
        ISessionDirectory? sessions, IProjectManager? projects, ILogger? log, string epicId, string ownerId, string? projectId)
    {
        try
        {
            var outcome = await rec.RecommendWithReasonAsync(epicId, ownerId, CancellationToken.None);
            if (tasks.WorkflowAutoConfirmEnabled(ownerId)) rec.AutoConfirm(epicId, ownerId, outcome.Proposal);
            else if (outcome.Proposal is { } proposal) rec.TryAutoConfirm(epicId, proposal);
            var epic = tasks.GetById(epicId);
            if (epic is null) return null;
            await broadcaster.ToTaskBoard(ownerId, projectId, new TaskChangedMessage("updated", epic), sessions, projects);
            return epic;
        }
        catch (Exception ex)
        {
            log?.LogWarning(ex, "feature-workflow-recommend {Epic}: фоновый подбор маршрута не дошёл до записи", epicId);
            return null;
        }
    }
}
