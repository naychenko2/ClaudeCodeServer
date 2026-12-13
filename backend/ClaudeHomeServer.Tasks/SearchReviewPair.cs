using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// B1 (ревью-пара «поиск → проверка», эпик 61b051c8): единый структурный признак и единая
// защита от суждения о коде у этапа поиска. Признак — ЯВНЫЙ флаг WorkflowStage.NoVerdict
// (WorkflowRules: допустим только у review), замороженный в RouteStage при подтверждении
// маршрута (WorkflowGraph.Resolve) и скопированный в StageSnapshot при создании задачи
// (TaskManager.BuildStageSnapshot). Ни имя, ни модель, ни персона не читаются; структурное
// правило «review → review» НЕ применяется — оно ловит pilot-double-local-review (у
// проверяющего там настоящий вердикт) и перечитывает старые accepted ретроспективно.
// Слепки до фичи флага не содержат: читаются как «не поиск» — прежняя семантика без миграции.
public static class SearchReviewPair
{
    // Структурный признак этапа поиска: роль review и ЯВНО выставленный флаг в слепке этапа.
    // Задачам без слепка и слепкам без флага признак не присваивается.
    public static bool IsSearchStage(TaskItem task)
    {
        ArgumentNullException.ThrowIfNull(task);
        return task.Role == TaskRoles.Review && task.Stage is { NoVerdict: true };
    }

    // Явный отказ присланным вердиктам-суждениям поиска (поправка 13.12, п.3: accepted молча
    // НЕ нормализуем): вызывающий получает внятный отказ ДО мутации, запись не происходит.
    // Поиск закрывается без вердикта; withdrawn — административное снятие, не суждение о коде,
    // разрешено. Вызывается из единственных точек до мутации (TaskManager.UpdateCore/Create),
    // покрывая все пути закрытия (RestDone/UpdateDone/CompleteDone/RouteDone/BornDone;
    // TailWithdrawn вердикт поиска не шлёт вовсе — снимает хвост шагов).
    public static void EnsureNoJudgmentVerdict(TaskItem task, TaskVerification? verification)
    {
        if (verification is null) return;
        if (!IsSearchStage(task)) return;
        if (verification.Verdict is not (TaskVerdicts.Accepted or TaskVerdicts.AcceptedWithRemarks
                or TaskVerdicts.Returned))
            return;
        throw new InvalidOperationException(
            "Этап поиска закрывается без вердикта-суждения: поиск не принимает и не возвращает код, "
            + $"суждение выносит проверка пары. Присланный вердикт «{verification.Verdict}» для поиска "
            + "отклонён; закрытие — без вердикта, снятие (withdrawn) разрешено.");
    }
}