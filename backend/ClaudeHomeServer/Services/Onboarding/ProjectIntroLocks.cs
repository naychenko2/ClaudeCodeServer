using System.Collections.Concurrent;

namespace ClaudeHomeServer.Services.Onboarding;

/// <summary>
/// Замок проверки-и-записи состояния знакомства проекта (D2): /preset, /intro/decline,
/// /intro/restore. Контроллер per-request, гонка межзапросная — реестр статический, семафор
/// по id проекта (не по экземпляру контроллера). Образец — OnboardingController.Locks.
/// </summary>
public static class ProjectIntroLocks
{
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> Locks = new();

    public static SemaphoreSlim For(string projectId) =>
        Locks.GetOrAdd(projectId, _ => new SemaphoreSlim(1, 1));
}