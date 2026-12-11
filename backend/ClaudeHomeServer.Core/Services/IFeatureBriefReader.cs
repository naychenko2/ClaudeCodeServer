using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Composition;

// S-IV (доработка после ревью 5a46e812, M2): узкий шов чтения «бриф интервью для задачи»
// для TaskExecutionService (root). Бриф читается по ссылке на эпик (FeatureInterviewBrief.Read
// — вертикаль Tasks); root-конструктор больше не держит FeatureStartStore. Образец —
// IFeatureChatLinks и швы конвейера фич (FeatureOrchestrationSeams): настоящая реализация
// регистрируется в TasksSubsystem, при выключенной Tasks — честный no-op в CoreRegistration.
// Неймспейс Composition — разрешённый список Core (CoreAllowedNamespaces), правки сторожей
// не требует.
public interface IFeatureBriefReader
{
    // Текст брифа для постановки исполнителя cut/design/plan: последний Done-артефакт
    // interview, при skipped/отсутствии — вводная старта с пометкой. null — брифа нет
    // или роль вне списка: блок в постановку не едет. В задачу бриф НЕ копируется
    // (второй точки правды нет).
    string? ReadBriefText(TaskItem task);
}

// IFeatureBriefReader при выключенной подсистеме tasks (TaskManager не зарегистрирован):
// задач нет — брифа нет. Настоящая реализация — Services.Tasks.FeatureBriefReader.
public sealed class NoFeatureBriefReader : IFeatureBriefReader
{
    public string? ReadBriefText(TaskItem task) => null;
}