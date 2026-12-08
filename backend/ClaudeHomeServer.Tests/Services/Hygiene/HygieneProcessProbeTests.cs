using System.ComponentModel;
using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Проба монтирования docker-контейнеров: «docker CLI нет» и «docker есть, но список не
// прочитан» — РАЗНЫЕ случаи (ревью R-S1, major 3). Первое — контейнеров нет, монтирования
// не нужны; второе — контейнеры могут работать, и проект fail-closed (только категория 1).
// Склеенные случаи раньше давали снос worktree, смонтированного в живой контейнер.
public class HygieneProcessProbeTests
{
    [Fact]
    public void DockerEstNoSpisokNePoluchen_FailClosed()
    {
        // docker ps завершился с ошибкой (например, нет прав на сокет): список не получен
        var probe = new DockerMountProbe(_ => new DockerMountProbe.RunOutcome(DockerMountProbe.RunKind.Failed, null));

        probe.Available.Should().BeFalse();
        probe.Complete.Should().BeFalse("docker есть, но список не прочитан — держателя исключить нельзя");
    }

    [Fact]
    public void DockerCliNet_KonteynerovNet_NeFailClosed()
    {
        // docker CLI отсутствует (код 127): контейнеров нет по построению
        var probe = new DockerMountProbe(_ => new DockerMountProbe.RunOutcome(DockerMountProbe.RunKind.CliMissing, null));

        probe.Available.Should().BeFalse();
        probe.Complete.Should().BeTrue("CLI нет — контейнеров нет, монтирования не нужны");
    }

    [Fact]
    public void DockerPsUspeh_MontirovaniyaChitayutsya()
    {
        var wt = "/srv/stand/rs-1/backend/wt-x";
        var probe = new DockerMountProbe(args => args[0] == "ps"
            ? new DockerMountProbe.RunOutcome(DockerMountProbe.RunKind.Ok, "abc\n")
            : new DockerMountProbe.RunOutcome(DockerMountProbe.RunKind.Ok,
                $$"""[{"Type":"bind","Source":"{{wt}}"}]"""));

        probe.Available.Should().BeTrue();
        probe.Complete.Should().BeTrue();
        probe.IsBusy(wt).Should().BeTrue("дерево смонтировано в контейнер");
        probe.IsBusy("/srv/stand/rs-1/backend/wt-y").Should().BeFalse();
    }

    [Fact]
    public void DockerInspectNeChitan_FailClosed()
    {
        // Контейнер есть (ps отработал), но монтирования не прочитаны
        var probe = new DockerMountProbe(args => args[0] == "ps"
            ? new DockerMountProbe.RunOutcome(DockerMountProbe.RunKind.Ok, "abc\n")
            : new DockerMountProbe.RunOutcome(DockerMountProbe.RunKind.Failed, null));

        probe.Available.Should().BeTrue();
        probe.Complete.Should().BeFalse("монтирования контейнера не прочитаны");
    }

    [Fact]
    public void DockerNeozhidannySBroy_FailClosed()
    {
        // Любое неожиданное исключение при опросе docker — fail-closed, не «контейнеров нет»
        var probe = new DockerMountProbe(_ => throw new InvalidOperationException("сбой шва"));

        probe.Complete.Should().BeFalse();
    }

    [Fact]
    public void KodVozvrataDocker_OtrazhaetsyaVKind()
    {
        DockerMountProbe.ClassifyExit(0).Should().Be(DockerMountProbe.RunKind.Ok);
        DockerMountProbe.ClassifyExit(127).Should().Be(DockerMountProbe.RunKind.CliMissing);
        DockerMountProbe.ClassifyExit(1).Should().Be(DockerMountProbe.RunKind.Failed);
        DockerMountProbe.ClassifyExit(2).Should().Be(DockerMountProbe.RunKind.Failed);
    }

    [Fact]
    public void DockerNeZapustilsyaEnoent_KonteynerovNet()
    {
        // Прямой запуск без шелла: отсутствующий docker CLI — это исключение запуска (ENOENT),
        // а не код 127. Тот же смысл, что и 127: контейнеров нет.
        var probe = new DockerMountProbe(new EnoentLauncherFactory());

        probe.Available.Should().BeFalse();
        probe.Complete.Should().BeTrue("процесс docker не стартовал (ENOENT) — контейнеров нет");
    }

    private sealed class EnoentLauncherFactory : ILauncherFactory
    {
        public IProcessLauncher Local => new EnoentLauncher();
        public IProcessLauncher ForOwner(string? ownerId) => Local;
        public IProcessLauncher ForProject(Project project) => Local;

        private sealed class EnoentLauncher : IProcessLauncher
        {
            public bool IsSandboxed => false;
            public bool TargetIsWindows => false;
            public IPathMapper Paths => new IdentityPathMapper();
            public string ClaudeCliCommand => "claude";
            public string HostTempDir => "";
            public string? McpApiUrlOverride => null;
            // Так выглядит запуск отсутствующего исполняемого файла на Linux (ENOENT = 2)
            public Process Start(ProcessSpec spec) => throw new Win32Exception(2);
            public void Kill(Process process, string? turnId = null) { }
            public int EstimateCommandLineLength(ProcessSpec spec) => 0;
        }
    }

    private sealed class IdentityPathMapper : IPathMapper
    {
        public string ToRuntime(string hostPath) => hostPath;
        public string ToHost(string runtimePath) => runtimePath;
    }
}