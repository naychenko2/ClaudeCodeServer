using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// P2-2 (разрез d605d245 §1.1): исходы интервью-этапа. Строки, а не enum (урок
// WorkflowStagePresence): откат кода ломает чтение enum'а, незнакомую строку старый код
// при чтении просто игнорирует.
public static class InterviewBriefOutcomes
{
    // Интервью проведено: ResultMarkdown — бриф (текст вводной с учётом ответов).
    public const string Held = "held";
    // Интервью пропущено (только optional-этап): причина 1..200 символов живёт в брифе
    // и на карточке; обязательный этап (Presence=on) пропуска не допускает.
    public const string Skipped = "skipped";
}

// Чтение брифа интервью фичи (P2-2 пункт 3): последний Done-артефакт interview.
// Бриф НЕ копируется в задачи-наследники — читается по ссылке на эпик (разрез §1:
// «Бриф не копируется в задачи-наследники: читается по ссылке на эпик»). Если артефакта
// нет или интервью пропущено — отдаётся вводная старта (FeatureStartStore.Snapshot.Brief)
// с пометкой, что интервью не было/пропущено.
//
// Писатель брифа один — TaskManager.RecordInterviewBrief (инвариант P2-2): этот класс
// только читает и размечает. Метка пропуска (SkippedMarker) живёт в ResultMarkdown
// артефакта: по ней читатель отличает пропущенное интервью от проведённого.
public sealed class FeatureInterviewBrief
{
    // Метка пропущенного интервью в ResultMarkdown interview-артефакта.
    public const string SkippedMarker = "<!-- ccs-interview-outcome:skipped -->";
    // Префикс строки причины пропуска (после метки, одной строкой).
    public const string ReasonPrefix = "Причина пропуска: ";
    // Лимиты причины пропуска (контракт P2-2: 1..200 символов).
    public const int ReasonMinLength = 1;
    public const int ReasonMaxLength = 200;

    // Источник брифа: артефакт интервью, вводная старта или ничего нет.
    public enum BriefSource
    {
        Interview,
        StartBrief,
        None,
    }

    // Прочитанный бриф: текст, признак пропуска, причина (для skipped) и источник.
    public sealed record Result(string Text, bool Skipped, string? Reason, BriefSource Source);

    // Бриф фичи по ссылке на эпик. null — ни артефакта, ни вводной старта нет
    // (легаси-фича без записи старта): читатель решает сам, что делать с пустотой.
    public static Result? Read(TaskItem epic, TaskManager tasks, FeatureStartStore? starts)
    {
        // Последний Done-артефакт interview фичи (артефакт на фичу один — WorkflowRules
        // держит не больше одного interview-этапа; сортировка — на случай истории).
        var last = tasks.GetAll()
            .Where(t => t.FeatureId == epic.Id && t.Role == TaskRoles.Interview
                && t.Status == TaskItemStatus.Done)
            .OrderBy(t => t.CompletedAt ?? t.CreatedAt)
            .LastOrDefault();

        if (last is not null && last.ResultMarkdown?.Contains(SkippedMarker, StringComparison.Ordinal) != true)
            return new Result(last.ResultMarkdown ?? "", false, null, BriefSource.Interview);

        // Артефакта нет или он пропущен — вводная старта с пометкой.
        var start = starts?.FindByEpic(epic.OwnerId ?? "", epic.Id);
        var startText = start?.Snapshot.Brief.Text;
        if (string.IsNullOrWhiteSpace(startText)) return null;

        var note = last is null
            ? "Интервью не проводилось — вводная старта:"
            : $"Интервью пропущено ({ParseReason(last.ResultMarkdown ?? "")}) — вводная старта:";
        return new Result(note + "\n" + startText.Trim(), last is not null,
            last is null ? null : ParseReason(last.ResultMarkdown ?? ""), BriefSource.StartBrief);
    }

    // Причина пропуска из ResultMarkdown артефакта (строка после ReasonPrefix).
    // Пустая строка — метка есть, причины нет (повреждённая запись): читатель не падает.
    internal static string ParseReason(string resultMarkdown)
    {
        foreach (var raw in resultMarkdown.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (line.StartsWith(ReasonPrefix, StringComparison.Ordinal))
                return line[ReasonPrefix.Length..].Trim();
        }
        return "";
    }
}