using System.Diagnostics;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Tests;

// Заглушка фабрики драйверов среды исполнения: запуск всегда локальный, но среда объявлена
// изолированной (IIsolatedProcessLauncher). Гейт запуска пилота читает ТИП среды (D-H2E,
// вердикт C-H2E блокер 1: раньше сигналом было `launcher is not null` — всегда true), и
// тестовому хосту пилотный чат в изоляции отказывать не должен; поведение же везде прежнее —
// полная делегация LocalProcessRunner (GitService/OneShotClaudeRunner и прочие потребители
// TestLauncherFactory разницы не видят).
internal sealed class TestLauncherFactory : ILauncherFactory
{
    public static readonly TestLauncherFactory Instance = new();
    public IProcessLauncher Local => LocalProcessRunner.Instance;
    public IProcessLauncher ForOwner(string? ownerId) => SandboxedLocalLauncher.Instance;
    public IProcessLauncher ForProject(ClaudeHomeServer.Models.Project project) => SandboxedLocalLauncher.Instance;
}

// Локальный запуск с маркером изолированной среды: все членные состояния делегуются
// LocalProcessRunner.Instance, маркер IIsolatedProcessLauncher — единственный признак,
// которым отличается эта заглушка от локального раннера.
internal sealed class SandboxedLocalLauncher : IProcessLauncher, IIsolatedProcessLauncher
{
    public static readonly SandboxedLocalLauncher Instance = new();

    private static readonly IProcessLauncher Inner = LocalProcessRunner.Instance;

    public bool IsSandboxed => Inner.IsSandboxed;
    public bool TargetIsWindows => Inner.TargetIsWindows;
    public IPathMapper Paths => Inner.Paths;
    public string ClaudeCliCommand => Inner.ClaudeCliCommand;
    public string HostTempDir => Inner.HostTempDir;
    public string? McpApiUrlOverride => Inner.McpApiUrlOverride;
    public bool LocalModelsPaused => Inner.LocalModelsPaused;

    public Process Start(ProcessSpec spec) => Inner.Start(spec);
    public void Kill(Process process, string? turnId = null) => Inner.Kill(process, turnId);
    public int EstimateCommandLineLength(ProcessSpec spec) => Inner.EstimateCommandLineLength(spec);
}
