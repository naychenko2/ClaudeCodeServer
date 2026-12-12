using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Дефолты гейтов этапа (разрез d605d245 §1.7): ЕДИНСТВЕННЫЙ резолвер Presence/Show/Approval/
// Executor подтверждённого маршрута. Маршруты заморожены при подтверждении (И7), но записи до v2
// не несут новых полей RouteStage — их отсутствие разворачивается здесь в сегодняшнее поведение:
//   - plan штаб-фичи — Show+Approval;
//   - прочие этапы — Show без Approval;
//   - Executor — staff у штаб-фичи, task у прочих.
// Штабность определяет ВЫЗЫВАЮЩИЙ параметром `staff` (доработка P2-1, пункт 1): фича привязана
// к штабу привязкой сессии (SessionTeamImplement.FeatureId), а маршрут мог быть подтверждён
// заранее из другого шаблона (builtin-full-cycle или проектный форк builtin-team) — id шаблона
// признаком штаба не является. Вызывающий слоя Team привязку знает и передаёт её; вызывающий
// без знания о привязке передаёт false явно (fail-closed). Явные поля RouteStage подтверждённого
// маршрута не переписываются: дефолты — только через `??` ниже.
// В бизнес-логике `if (route.Stages…Approval)` не заводим: читаем StageGates.For. Исключение —
// явный признак «Approval задан ЯВНО» (IsApprovalExplicit): он нужен S-AP для правила
// добавочного плана и читается из сырого RouteStage.Approval, а не из резолвера.
public static class StageGates
{
    // Разрешённые гейты этапа: Presence — словарь WorkflowStagePresence; Executor —
    // WorkflowStageExecutors.
    public sealed record Gates(string Presence, bool Show, bool Approval, string Executor);

    // Гейты этапа маршрута; null — этапа нет в маршруте (вызывающий решает сам).
    // staff — фактическая привязка фичи к штабу (см. комментарий выше).
    public static Gates? For(FeatureWorkflow workflow, string stageId, bool staff)
    {
        var stage = workflow.Stages.FirstOrDefault(s => s.Id == stageId);
        return stage is null ? null : For(stage, staff);
    }

    // Явный признак «Approval задан ЯВНО» (S-AP, правило добавочного плана): читается из
    // сырого RouteStage.Approval — резолвер его не даёт (дефолт false неотличим от явного).
    public static bool IsApprovalExplicit(RouteStage? stage) => stage?.Approval is true;

    private static Gates For(RouteStage stage, bool staff)
    {
        var isPlan = stage.Role == TaskRoles.Plan;
        return new Gates(
            Presence: stage.Presence ?? WorkflowStagePresence.On,
            Show: stage.Show ?? true,
            Approval: stage.Approval ?? (staff && isPlan),
            Executor: stage.Executor ?? (staff ? WorkflowStageExecutors.Staff : WorkflowStageExecutors.Task));
    }
}