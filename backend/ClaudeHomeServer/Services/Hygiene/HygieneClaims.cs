using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Hygiene;

// Держатели дерева: кто не даёт ему быть снесённым. Пять видов — задачи (включая эпик),
// сессии (ВКЛЮЧАЯ архивные: архивный чат может быть resumed и снова держать дерево),
// аренды ревью (ReviewTreePool), процессы /proc, монтирования запущенных docker-контейнеров.
// Ядро — чистая функция (тестируется напрямую); сбор источников — из DI-сервисов.
public sealed class HygieneClaims
{
    private readonly Func<IEnumerable<TaskItem>> _tasks;
    private readonly Func<IEnumerable<Session>> _sessions;
    private readonly Func<IEnumerable<string>> _leases;
    private readonly IWorktreeProcessProbe _proc;
    private readonly IDockerMountProbe _docker;

    // TaskManager живёт в отключаемой вертикали Tasks: null — задач нет, держателей от задач не бывает.
    // Сессии и пул ревью в бою всегда зарегистрированы; null — только в тестах без хоста.
    public HygieneClaims(TaskManager? tasks, SessionManager? sessions, ReviewTreePool? pool,
        IWorktreeProcessProbe proc, IDockerMountProbe docker)
    {
        _tasks = tasks is null ? () => [] : () => tasks.GetAll();
        _sessions = sessions is null ? () => [] : () => sessions.GetAll();
        _leases = pool is null ? () => [] : pool.ActiveLeasePaths;
        _proc = proc;
        _docker = docker;
    }

    // Конструктор для тестов: источники задаются швами.
    internal HygieneClaims(Func<IEnumerable<TaskItem>> tasks, Func<IEnumerable<Session>> sessions,
        Func<IEnumerable<string>> leases, IWorktreeProcessProbe proc, IDockerMountProbe docker)
    {
        _tasks = tasks;
        _sessions = sessions;
        _leases = leases;
        _proc = proc;
        _docker = docker;
    }

    // Причина, по которой дерево защищено, или null — держателей нет.
    public string? ReasonFor(string projectId, string worktreePath)
    {
        var path = PathNormalizer.NormalizePath(worktreePath);
        return ReasonForPath(path,
            _tasks().Where(t => t.ProjectId == projectId && t.Status != TaskItemStatus.Done
                                && t.WorktreePath is { })
                .Select(t => PathNormalizer.NormalizePath(t.WorktreePath!)),
            _sessions().Where(s => s.WorktreePath is { })
                .Select(s => PathNormalizer.NormalizePath(s.WorktreePath!)),
            _leases().Select(PathNormalizer.NormalizePath),
            _proc, _docker);
    }

    // Чистое ядро: первый вид держателя, который нашёл дерево.
    public static string? ReasonForPath(string path,
        IEnumerable<string> taskPaths, IEnumerable<string> sessionPaths, IEnumerable<string> leasePaths,
        IWorktreeProcessProbe proc, IDockerMountProbe docker)
    {
        if (taskPaths.Contains(path)) return "держит задача";
        if (sessionPaths.Contains(path)) return "держит сессия";
        if (leasePaths.Contains(path)) return "аренда ревью";
        if (proc.Available && proc.IsBusy(path)) return "занят процессом";
        if (docker.IsBusy(path)) return "монтирование docker-контейнера";
        return null;
    }
}