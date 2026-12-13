using System.IO;

namespace ClaudeHomeServer.Services;

/// <summary>
/// frontend/node_modules в свежем git worktree: символическая ссылка на зависимости основного
/// дерева. Каталог в .gitignore, в worktree его нет, а Node-экстрактору графа кода
/// (frontend/scripts/codegraph-extractor.mjs) нужен пакет typescript — без него TS-снапшот
/// пуст, и граф по дереву шага не строится вообще (инцидент pilot-graph, 11.12.2026).
///
/// Один корень правды для двух потребителей: пул слотов ревью (ReviewTreePool) и деревья
/// чатов/задач (ChatWorktree). Раньше ссылку ставил только пул ревью, а дерево шага
/// оставалось без зависимостей.
///
/// Идемпотентно: уже стоящую ссылку и реальную папку (npm ci в самом worktree) не трогает;
/// нет зависимостей в основном дереве или каталога frontend/ в worktree — тихо ничего не делает
/// (штатная ситуация для бэкендовых веток). Символические ссылки не разыменовываются.
/// </summary>
public static class WorktreeNodeModulesLink
{
    private const string FrontendDir = "frontend";
    private const string ModulesDir = "node_modules";

    /// <summary>
    /// Связать frontend/node_modules worktree с основным деревом.
    /// true — ссылка уже стоит либо поставлена (связывать было нечего — тоже true);
    /// false — сбой, причина в <paramref name="error"/>.
    /// <paramref name="targetPathForCli"/> переводит хостовый путь источника в путь глазами CLI
    /// владельца: у container-владельца процесса видит песочную раскладку (/projects/…),
    /// а не хостовую.
    /// </summary>
    public static bool TryEnsureLinked(
        string mainRoot, string worktreePath, Func<string, string> targetPathForCli, out string? error)
    {
        error = null;
        try
        {
            var source = Path.Combine(mainRoot, FrontendDir, ModulesDir);
            var target = Path.Combine(worktreePath, FrontendDir, ModulesDir);

            // Нет зависимостей в основном дереве — связывать нечего (npm ci там не прогоняли).
            if (!Directory.Exists(source)) return true;
            // В этом дереве нет frontend/ — например, ветка без фронтовой части.
            if (!Directory.Exists(Path.GetDirectoryName(target)!)) return true;
            // Уже стоит ссылка (в т.ч. битая) или реальная папка — не трогаем.
            if (Directory.Exists(target) || new DirectoryInfo(target).LinkTarget is not null) return true;

            Directory.CreateSymbolicLink(target, targetPathForCli(source));
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }
}
