using System.Text.Json;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Мета строки списка шаблонов (B08): чистые функции без хранилища — число этапов, колонки
// параллели и отличие встроенного шаблона от кодового пресета. Колонки считает тот же
// WorkflowGraph.Columns, что и граф процесса: второй реализации нет.
public static class WorkflowTemplateMeta
{
    private static readonly JsonSerializerOptions Cmp = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public static int StageCount(WorkflowTemplate t) => t.Stages.Count;

    // Число колонок графа, где два и более этапов (все этапы шаблона, независимо от presence).
    public static int ParallelColumns(WorkflowTemplate t)
    {
        var route = WorkflowGraph.Normalize(t.Stages.Cast<WorkflowStage?>().ToList())
            .Select(n => new RouteStage { Id = n.Id, Role = n.Role, After = n.After })
            .ToList();
        return WorkflowGraph.Columns(route).Values.GroupBy(c => c).Count(g => g.Count() >= 2);
    }

    // Для встроенного: сколько позиций этапов отличается от кодового пресета (любое поле этапа;
    // лишний или недостающий этап тоже считается). 0 — «как исходный». Не встроенный — null.
    public static int? DiffFromPreset(WorkflowTemplate t)
    {
        if (t.BuiltInKey is null || !WorkflowTemplateStore.BuiltInKeys.Contains(t.BuiltInKey)) return null;
        var preset = Canonical(WorkflowTemplateStore.BuiltInPreset(t.BuiltInKey));
        var actual = Canonical(t);
        var diff = 0;
        for (var i = 0; i < Math.Max(preset.Count, actual.Count); i++)
            if (i >= preset.Count || i >= actual.Count || preset[i] != actual[i]) diff++;
        return diff;
    }

    // Этап как строка с подставленными по умолчанию Id и After — запись «id = роль» и явный id равны.
    // Поля Show/Approval/Executor (разрез d605d245 §2.1), RequireRequirements (шаг 2A), NoVerdict
    // (этап поиска, 61b051c8) и варианты по исходам (продолжение фичи 446f75cc, контракт v1 §1)
    // входят в сравнение: правка их админом — отличие от пресета («Доступно обновление»), а не
    // «как исходный».
    private static List<string> Canonical(WorkflowTemplate t)
    {
        var nodes = WorkflowGraph.Normalize(t.Stages.Cast<WorkflowStage?>().ToList());
        return t.Stages.Select((s, i) => JsonSerializer.Serialize(new
        {
            s.Role, nodes[i].Id, nodes[i].After, s.Lane, s.Title, s.Presence, s.Specialty, s.PersonaId,
            s.Prompt, s.OnReportPrompt, s.NoVerdict, s.TierStrong, s.TierMedium, s.TierWeak, s.DefaultTier,
            s.DisallowedTools, s.McpAllow, s.StallMinutes, s.StallPolicy, s.Show, s.Approval, s.Executor,
            s.EffortStrong, s.EffortMedium, s.EffortWeak, s.RequireRequirements,
            OnReportPromptsByOutcome = SortedOutcomes(s.OnReportPromptsByOutcome),
        }, Cmp)).ToList();
    }

    // Словари сериализуются в порядке вставки, а сравнение — по СОДЕРЖИМОМУ (контракт v1 §1:
    // порядок ключей в JSON не значим): один и тот же словарь в разном порядке от клиента
    // не даёт отличия от пресета.
    private static Dictionary<string, string>? SortedOutcomes(Dictionary<string, string>? outcomes) =>
        outcomes is null ? null
            : outcomes.OrderBy(kv => kv.Key, StringComparer.Ordinal)
                .ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.Ordinal);

    // Совпадают ли наборы этапов двух шаблонов (канонические записи: Id/After подставлены,
    // все поля этапа сравнены). Строительный блок SameContent; самостоятельно стором не
    // используется — сравнение копии при обновлении v1→v2 ведётся по всему содержимому.
    internal static bool SameStages(WorkflowTemplate a, WorkflowTemplate b) =>
        Canonical(a).SequenceEqual(Canonical(b));

    // Совпадает ли СОДЕРЖИМОЕ двух шаблонов: этапы (SameStages) + имя + описание. Используется
    // стором при обновлении нетронутой копии v1 до v2 (WorkflowTemplateStore.EnsureBuiltIns):
    // «админ не правил» = всё содержимое совпадает с кодовой v1. Сравнения одних этапов
    // недостаточно (доработка P2-1, пункт 3): имя и описание встроенного шаблона правит админ
    // (WorkflowTemplatesEditor сохраняет их вместе с BuiltInKey) — копия, у которой поменяно
    // только имя или описание, при обновлении НЕ заменяется, иначе правка молча откатывается.
    internal static bool SameContent(WorkflowTemplate a, WorkflowTemplate b) =>
        (a.Name ?? "").Trim() == (b.Name ?? "").Trim()
        && (a.Description ?? "") == (b.Description ?? "")
        && SameStages(a, b);

    // Подавление B03 «шаблон изменился» (разрез d605d245 §1.7): между подтверждённым маршрутом
    // и текущей версией шаблона добавлен ТОЛЬКО interview-этап — состав остальных этапов не
    // менялся, предупреждение на живых фичах с v1 не показывается. Условие: все id маршрута
    // присутствуют в текущем Resolve, а добавившиеся id — этапы роли interview. Любое другое
    // расхождение (пропал, переименован, добавлен не-interview) — false: B03 работает как прежде.
    public static bool OnlyInterviewAdded(IReadOnlyList<RouteStage> frozen, WorkflowTemplate current,
        IReadOnlyList<string>? skipped)
    {
        var frozenIds = frozen.Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
        var currentRoute = WorkflowGraph.Resolve(current, skipped);
        var currentIds = currentRoute.Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
        if (!frozenIds.IsSubsetOf(currentIds)) return false;
        var added = currentIds.Except(frozenIds).ToList();
        return added.Count > 0
            && added.All(id => currentRoute.First(s => s.Id == id).Role == TaskRoles.Interview);
    }
}
