using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// B1 (эпик «Этап поиска ревью-пары без вердикта „принято“»): ревью-пара «Поиск → Проверка».
// Этап поиска не выносит суждения о коде: он только выписывает кандидатов, а вердикт «принято»
// выносит проверка (второй ревью пары) по тем же reviewOf.
//
// ОДИН структурный признак — IsSearchStage: review-задача, чей этап в ПОДТВЕРЖДЁННОМ маршруте
// эпика (слепок задачи Stage.StageId) имеет прямого наследника, который тоже review (ребро
// After). Признак не читает ни название, ни заголовок, ни модель, ни персону: порядок пар
// задаётся рёбрами (After), а не позицией в списке, поэтому пары параллельных линий каждая
// находит своим ребром. Запись без слепка (Stage == null или пустой StageId) или без
// подтверждённого маршрута поиском НЕ является — прежняя семантика обычного ревью сохраняется
// (миграции нет, старые данные не переписываются).
//
// ОДНА нормализация — NormalizeVerdict: суждения о коде (accepted / accepted_with_remarks /
// returned) у этапа поиска снимаются до любой записи в стор и журнал. withdrawn не снимается:
// это административное снятие (хвост при мерже), а не суждение о коде. Единственная точка
// вызова — TaskManager: Create (рождение закрытым) и UpdateCore (все публичные двери — REST
// PUT, tasks_update, tasks_complete — и внутренние закрытия). Запоздалая запись не восстановит
// снятый вердикт: актуальное состояние перечитывается под замком закрытия (TaskManager).
public static class SearchReviewPair
{
    // Структурный признак «этап поиска»: review-задача подтверждённого маршрута, у которой есть
    // прямой review-наследник (проверка пары). Роль и линия этапа сверяются со слепком задачи;
    // порядок — по рёбрам After (не по позиции в списке).
    public static bool IsSearchStage(TaskItem task, FeatureWorkflow? route)
    {
        ArgumentNullException.ThrowIfNull(task);
        if (task.Role != TaskRoles.Review) return false;
        // Слепок этапа пишет только TaskManager.Create; у записей без слепка (легаси) признак
        // не выводится — они остаются обычным ревью.
        if (task.Stage is not { } stage || string.IsNullOrEmpty(stage.StageId)) return false;
        var stages = route?.Stages;
        if (stages is null || stages.Count == 0) return false;
        // Свой этап в подтверждённом маршруте: Id — из слепка; роль и линия этапа должны
        // совпадать с ролью задачи и слепком (у review-этапа линия не задаётся — null с обеих сторон).
        var own = stages.FirstOrDefault(s => string.Equals(s.Id, stage.StageId, StringComparison.Ordinal));
        if (own is null || own.Role != TaskRoles.Review) return false;
        if (!string.Equals(own.Lane, stage.Lane, StringComparison.Ordinal)) return false;
        // Признак пары — ребро: существует прямой наследник, который тоже review (проверка).
        // Обычный ревью без review-наследника поиском не является.
        return stages.Any(s => s.Role == TaskRoles.Review
            && s.After.Contains(own.Id, StringComparer.Ordinal));
    }

    // Нормализация перед записью: вердикт-суждение о коде у этапа поиска снимается целиком
    // (null — вердикта нет ни в сторе, ни в журнале). Не поиск, либо вердикт не суждение
    // (withdrawn, null) — возвращается как есть. Вызывается ТОЛЬКО из TaskManager (Create и
    // UpdateCore) — второй точки записи суждения о коде у поиска быть не должно.
    public static TaskVerification? NormalizeVerdict(
        TaskItem task, FeatureWorkflow? route, TaskVerification? verification)
    {
        if (verification is null) return null;
        if (verification.Verdict is not (TaskVerdicts.Accepted or TaskVerdicts.AcceptedWithRemarks
                or TaskVerdicts.Returned))
            return verification;
        return IsSearchStage(task, route) ? null : verification;
    }
}