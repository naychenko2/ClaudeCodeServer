using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// M1: построение маршрута для ручки confirm (TaskWorkflowController). Чистая функция: без стора
// и без TaskManager — вызывающий передаёт каталог шаблонов и эпик, все отказы возвращаются
// текстом (ручка картырует их в 400), ничего не пишется.
// Г1: граф подтверждённого маршрута строит только WorkflowGraph.Resolve, и единственная точка
// его вызова на пути confirm после выноса — Build: ручка Resolve не зовёт.
public static class WorkflowRouteBuilder
{
    // Итог построения: Fail — текст отказа (ручка отвечает 400), Done — данные для записи
    // FeatureWorkflow. Entry — шаблон, который реально лежит в сторе (область пишется его,
    // а не той, что прислал клиент).
    public abstract record Result
    {
        public sealed record Fail(string Error) : Result;

        public sealed record Done(WorkflowTemplateEntry Entry, List<RouteStage> Stages,
            List<string> Skipped, Dictionary<string, StageGateOverride>? AppliedGates) : Result;
    }

    public static Result Build(WorkflowTemplateStore templates, TaskItem epic, string templateId,
        List<string>? skipped, Dictionary<string, StageGateOverride>? gates)
    {
        // Каталог эпика: глобальные шаблоны плюс его проекта — тот же список, что отдаётся
        // рекомендательу.
        var entry = templates.List(epic.ProjectId).FirstOrDefault(e => e.Template.Id == templateId);
        if (entry is null)
            return new Result.Fail($"Шаблон «{templateId}» среди доступных этому проекту не найден.");

        // Белый список пропуска: снять можно только этап Presence=optional выбранного шаблона,
        // ключ — id этапа (у линейных шаблонов он равен роли). id несъёмного или чужого этапа —
        // 400: молча снять несъёмное или проигнорировать опечатку нельзя (тот же список, что у B4a).
        var optional = entry.Template.Stages
            .Where(s => s.Presence == WorkflowStagePresence.Optional)
            .Select(s => string.IsNullOrWhiteSpace(s.Id) ? s.Role : s.Id!)
            .ToHashSet(StringComparer.Ordinal);

        // B03: клиент skipped не прислал (null) и маршрут уже подтверждён — обновление версии
        // берёт прежние пропуски. Из них остаются те, что и в новой версии шаблона съёмные:
        // этап, ставший обязательным или исчезнувший, молча не снимаем и 400 на человеке не
        // вешаем. Явный [] — решение человека «ничего не снимать» и наследованием не подменяется.
        var requested = skipped ?? (epic.Workflow is { } prev && prev.TemplateId == templateId
            ? prev.Skipped.Where(optional.Contains).ToList() : []);
        var skippedIds = requested.Select(s => string.IsNullOrWhiteSpace(s) ? "" : s.Trim())
            .Where(s => s.Length > 0).Distinct(StringComparer.Ordinal).ToList();
        if (skippedIds.FirstOrDefault(s => !optional.Contains(s)) is { } notSkippable)
            return new Result.Fail($"Снять можно только этап с Presence=optional: «{notSkippable}» не снимается.");

        // Г1: единственная точка построения графа подтверждённого маршрута. Resolve возвращает
        // НОВЫЙ список этапов — оверрайды гейтов правят копии, шаблон в сторе не мутируется.
        var stages = WorkflowGraph.Resolve(entry.Template, skippedIds);

        // F-A2-back (ADR-045 §2): гейты человека (Show/Approval) меняются только в диалоге
        // подтверждения маршрута. С гейтами — оверрайды запроса: ApplyGates валидирует и правит
        // копии этапов. Без гейтов и тем же templateId — наследование прежних оверрайдов (так же,
        // как Skipped, B03): остаются только этапы, которые есть в новом маршруте и интерактивны;
        // пропавшие молча отбрасываются, без 400. Неподтверждённый эпик или другой шаблон —
        // оверрайдов нет, значения шаблона.
        Dictionary<string, StageGateOverride>? appliedGates = null;
        if (gates is not null)
        {
            // Прямой путь (доработка F-A2-back): явный оверрайд запроса — прямо противоречивое
            // требование (в том числе частичный show:false на этапе с Approval=true шаблона)
            // отклоняется 400, маршрут не записывается.
            if (WorkflowGraph.ApplyGates(stages, gates, WorkflowGraph.GateApplyMode.Direct) is { } gateError)
                return new Result.Fail(gateError);
            appliedGates = gates.Count > 0 ? new Dictionary<string, StageGateOverride>(gates, StringComparer.Ordinal) : null;
        }
        else if (epic.Workflow is { } confirmed && confirmed.TemplateId == templateId && confirmed.Gates is { Count: > 0 })
        {
            var inherited = new Dictionary<string, StageGateOverride>(StringComparer.Ordinal);
            foreach (var (id, gate) in confirmed.Gates)
            {
                var stage = stages.FirstOrDefault(s => s.Id == id);
                if (stage is not null && WorkflowRules.GatesRoles.Contains(stage.Role))
                    inherited[id] = gate;
            }
            if (inherited.Count > 0)
            {
                // Путь наследования (доработка F-A2-back): оверрайд, унаследованный с
                // подтверждённого маршрута при обновлении шаблона, — итоговая пара выравнивается
                // (Show=true), ответ прежний — 200.
                if (WorkflowGraph.ApplyGates(stages, inherited, WorkflowGraph.GateApplyMode.Inherited) is { } gateError)
                    return new Result.Fail(gateError);
                appliedGates = inherited;
            }
        }

        return new Result.Done(entry, stages, skippedIds, appliedGates);
    }
}