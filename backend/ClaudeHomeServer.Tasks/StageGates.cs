using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Дефолты гейтов этапа (разрез d605d245 §1.7): ЕДИНСТВЕННЫЙ резолвер Presence/Show/Approval/
// Executor подтверждённого маршрута. Маршруты заморожены при подтверждении (И7), но записи до v2
// не несут новых полей RouteStage — их отсутствие разворачивается здесь в сегодняшнее поведение:
//   - plan штаб-фичи — Show+Approval;
//   - прочие этапы — Show без Approval;
//   - Executor — staff у штаб-фичи (builtin-team), task у прочих.
// В бизнес-логике `if (route.Stages…Approval)` не заводим: читаем StageGates.For. Исключение —
// явный признак «Approval задан ЯВНО» (IsApprovalExplicit): он нужен S-AP для правила
// добавочного плана и читается из сырого RouteStage.Approval, а не из резолвера.
public static class StageGates
{
    // Id шаблона штаб-фичи: план такой фичи — Show+Approval, Executor=staff. Производный от
    // ключа стора, чтобы не разъезжаться при переименовании.
    public static readonly string StaffTemplateId = $"builtin-{WorkflowTemplateStore.TeamKey}";

    // Разрешённые гейты этапа: Presence — словарь WorkflowStagePresence; Executor —
    // WorkflowStageExecutors.
    public sealed record Gates(string Presence, bool Show, bool Approval, string Executor);

    // Гейты этапа маршрута; null — этапа нет в маршруте (вызывающий решает сам).
    public static Gates? For(FeatureWorkflow workflow, string stageId)
    {
        var stage = workflow.Stages.FirstOrDefault(s => s.Id == stageId);
        return stage is null ? null : For(stage, workflow.TemplateId);
    }

    // Явный признак «Approval задан ЯВНО» (S-AP, правило добавочного плана): читается из
    // сырого RouteStage.Approval — резолвер его не даёт (дефолт false неотличим от явного).
    public static bool IsApprovalExplicit(RouteStage? stage) => stage?.Approval is true;

    private static Gates For(RouteStage stage, string templateId)
    {
        var staff = templateId == StaffTemplateId;
        var isPlan = stage.Role == TaskRoles.Plan;
        return new Gates(
            Presence: stage.Presence ?? WorkflowStagePresence.On,
            Show: stage.Show ?? true,
            Approval: stage.Approval ?? (staff && isPlan),
            Executor: stage.Executor ?? (staff ? WorkflowStageExecutors.Staff : WorkflowStageExecutors.Task));
    }
}