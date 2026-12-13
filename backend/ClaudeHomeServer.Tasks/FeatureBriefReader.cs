using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Services.Tasks;

// Реализация шва IFeatureBriefReader (Core) для TaskExecutionService (root, S-IV
// доработка после ревью 5a46e812, M2): логика BuildInterviewBriefText до доработки —
// проверка роли, ссылка на эпик, FeatureInterviewBrief.Read (последний Done-артефакт
// interview; при skipped/отсутствии — вводная старта с пометкой). Бриф в задачу НЕ
// копируется (второй точки правды нет); стор в Core не выносится.
public sealed class FeatureBriefReader(TaskManager tasks, FeatureStartStore? starts = null)
    : IFeatureBriefReader
{
    public string? ReadBriefText(TaskItem task)
    {
        if (task.Role is not (TaskRoles.Cut or TaskRoles.Design or TaskRoles.Plan)) return null;
        if (task.FeatureId is not { } featureId) return null;
        if (tasks.GetById(featureId) is not { } epic) return null;
        return FeatureInterviewBrief.Read(epic, tasks, starts)?.Text;
    }
}