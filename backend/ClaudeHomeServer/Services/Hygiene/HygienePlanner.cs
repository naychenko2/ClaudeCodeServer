namespace ClaudeHomeServer.Services.Hygiene;

public enum HygieneAction { Skip, CleanArtifacts, RemoveWorktree }

public record HygieneDecision(HygieneAction Action, string Reason);

// Известное о worktree к моменту решения. IsMerged/IsClean — null, пока дорогая проверка
// через git не делалась или не удалась: «не знаем» никогда не равно «можно».
// IgnoredFiles — null, пока не считались или git не отказал: снос запрещён (fail-closed),
// «нет ignored-файлов» и «проверить не смогли» — разные утверждения.
// Claim — причина, по которой дерево держат (задача/сессия/аренда/процесс/контейнер),
// null — никто не держит.
public record HygieneFacts(
    string Path,
    bool IsPrimary,
    bool Exists,
    bool Locked,
    bool Busy,
    DateTime LastActivityUtc,
    bool HasArtifacts,
    bool? IsMerged = null,
    bool? IsClean = null,
    bool HasOpenTask = false,
    IReadOnlyList<string>? IgnoredFiles = null,
    DateTime LastCommitUtc = default,
    string? Claim = null);

// Выбор кандидатов — чистая логика без диска и git (тестируется напрямую). Два этапа,
// чтобы git-проверки (влито? чисто? ignored?) запускались только для того, что дожило до них.
// Цена ошибки несимметрична: лишний пропуск стоит гигабайты, лишнее удаление — правки.
public static class HygienePlanner
{
    // Белые списки каталогов игнорируемых файлов: воспроизводимые артефакты сборки.
    // Всё остальное (локальные конфиги, .cc-attachments, БД, QA-данные) — уникальные данные,
    // которые git worktree remove уносит молча: дерево с ними не кандидат.
    private static readonly HashSet<string> IgnoredWhitelistDirs = new(StringComparer.Ordinal)
        { "bin", "obj", "node_modules", "dist", "TestResults", ".vs" };

    /// <summary>
    /// Дешёвый этап: причина пропуска или null, если worktree — кандидат.
    /// Основное дерево, отсутствующее, занятое процессом, держимое и недавно менявшееся не трогаем.
    /// </summary>
    public static string? SkipReason(HygieneFacts f, DateTime nowUtc, TimeSpan idle)
    {
        if (f.IsPrimary) return "основное дерево";
        if (!f.Exists) return "каталога нет";
        if (f.Busy) return "занят процессом";
        if (f.Claim is { } claim) return claim;
        // Простой меряется по более позднему из двух: mtime активности и время последнего
        // коммита репозитория. Копия с сохранёнными mtime (миграция) выглядит забытой,
        // но свежий коммит репозитория опровергает это.
        var effective = f.LastCommitUtc > f.LastActivityUtc ? f.LastCommitUtc : f.LastActivityUtc;
        if (nowUtc - effective < idle) return "правки моложе порога";
        return null;
    }

    // Игнорируемый файл «белый список», если все его каталоги-родители воспроизводимые.
    public static bool IsIgnoredWhitelisted(string relPath)
    {
        var segments = relPath.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries);
        // Последний сегмент — имя файла; каталоги — всё до него
        return segments.Take(segments.Length - 1).Any(s => IgnoredWhitelistDirs.Contains(s));
    }

    // Первый игнорируемый файл вне белого списка (причина пропуска) или null.
    public static string? UnexpectedIgnored(IReadOnlyList<string> ignoredFiles)
    {
        foreach (var file in ignoredFiles)
            if (!IsIgnoredWhitelisted(file)) return file;
        return null;
    }

    public static HygieneDecision Decide(HygieneFacts f, DateTime nowUtc, TimeSpan idle, bool removeMerged)
    {
        if (SkipReason(f, nowUtc, idle) is { } reason) return new(HygieneAction.Skip, reason);

        // HasOpenTask — страховка планировщика; держатели задач в основном приходят через Claim
        if (removeMerged && !f.Locked && !f.HasOpenTask)
        {
            if (f.IsMerged == false)
                return f.HasArtifacts
                    ? new(HygieneAction.CleanArtifacts, "ветка не влита, простаивает")
                    : new(HygieneAction.Skip, "ветка не влита");
            if (f.IsMerged == true && f.IsClean == true)
            {
                // Игнорируемые файлы вне белого списка: снос унёс бы уникальные данные молча.
                // Гейт блокирует ТОЛЬКО снос, не очистку артефактов (m1): артефакты
                // воспроизводимы, а дерево с appsettings.Local.json должно чиститься ночью.
                // null — «не знаем» (сбой git или ещё не считались): fail-closed, без сноса.
                var ignoredBlock = f.IgnoredFiles switch
                {
                    null => "ignored не проверены",
                    { } list when UnexpectedIgnored(list) is { } ign => $"есть ignored: {ign}",
                    _ => (string?)null,
                };
                if (ignoredBlock is null)
                    return new(HygieneAction.RemoveWorktree, "ветка влита, дерево чистое");
                return f.HasArtifacts
                    ? new(HygieneAction.CleanArtifacts, ignoredBlock)
                    : new(HygieneAction.Skip, ignoredBlock);
            }
        }

        return f.HasArtifacts
            ? new(HygieneAction.CleanArtifacts, "простаивает")
            : new(HygieneAction.Skip, "артефактов нет");
    }
}