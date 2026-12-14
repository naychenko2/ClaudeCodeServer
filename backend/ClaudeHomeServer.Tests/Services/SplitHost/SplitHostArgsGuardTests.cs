using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Страж argv пары split-host (OC-ISO, У5/У8/У9/У13): argv обеих ролей собраны в ОДНОЙ точке,
/// изоляция задана конфигурацией (сеть только none, возможности сняты, новых привилегий нет,
/// пользователь — владелец), запрещённого флага любой роли нет, тома — канонические пути из
/// таблицы SplitMountPolicy. Запрещённый флаг, подсунутый в точку сборки, обязан дать отказ ДО
/// первого процесса: ноль запусков по двойнику.
/// </summary>
public sealed class SplitHostArgsGuardTests
{
    private const string SessionUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string Owner = "owner";

    private static readonly string[] ReferenceArgs =
    [
        "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
        "--thinking=adaptive", "--thinking-display=summarized", "--effort=high",
        "--model=claude-sonnet-4-5", "--session-id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "--allowedTools=mcp__opencode__*", "--tools=", "--setting-sources=",
        "--strict-mcp-config", "--permission-mode=dontAsk", "--include-partial-messages",
    ];

    private static readonly SplitHostRole[] Roles = [SplitHostRole.Outer, SplitHostRole.Inner];

    private static SplitHostRequest Request()
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [SplitLaunchPolicy.ConfigDirKey] = "/profile",
            ["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:9/gw/llm/t/abc",
            ["CLAUDE_CODE_ENTRYPOINT"] = "opencode",
        };
        return new SplitHostRequest(Owner, $"{Owner}/{SessionUuid}", new SplitLaunchRequest(ReferenceArgs, null, env));
    }

    private static SplitHostOptions Options(SplitHostTestStand stand, string? projectRoot = null) => new()
    {
        OuterImage = "ccs/outer@sha256:" + new string('a', 64),
        InnerImage = "ccs/inner@sha256:" + new string('b', 64),
        StandRoot = stand.Root,
        ProfilesRoot = stand.Profiles,
        ProjectRoot = projectRoot ?? stand.Project,
        SocketRoot = stand.Sockets,
        OwnerUids = new Dictionary<string, int>(StringComparer.Ordinal) { [Owner] = 1001 },
        StopTimeout = TimeSpan.FromMilliseconds(100),
    };

    private static SplitHostManager Manager(SplitHostOptions options, FakeSplitDocker docker) =>
        new(options, docker, new FakeSplitInnerFactory(), new FakePeerReader(null));

    [Fact]
    public void ArgsGuard_Внутренний_СетьВыключена()
    {
        using var stand = new SplitHostTestStand();
        var manager = Manager(Options(stand), new FakeSplitDocker());
        var args = manager.BuildDockerRunArgs(SplitHostRole.Inner, manager.BuildPlan(Request()));

        HasPair(args, "--network", "none").Should().BeTrue("сеть внутренней роли только none (У8)");
        HasPair(args, "--cap-drop", "ALL").Should().BeTrue();
        HasPair(args, "--security-opt", "no-new-privileges").Should().BeTrue();
        HasPair(args, "--user", "1001").Should().BeTrue("пользователь контейнера — владелец");
    }

    [Fact]
    public void ArgsGuard_Внешний_СетьВыключена()
    {
        using var stand = new SplitHostTestStand();
        var manager = Manager(Options(stand), new FakeSplitDocker());
        var args = manager.BuildDockerRunArgs(SplitHostRole.Outer, manager.BuildPlan(Request()));

        HasPair(args, "--network", "none").Should().BeTrue("сеть наружной роли только none (У8)");
        HasPair(args, "--cap-drop", "ALL").Should().BeTrue();
        HasPair(args, "--security-opt", "no-new-privileges").Should().BeTrue();
        HasPair(args, "--user", "1001").Should().BeTrue();
    }

    [Fact]
    public void ArgsGuard_БезЗапрещённыхФлагов()
    {
        using var stand = new SplitHostTestStand();
        var manager = Manager(Options(stand), new FakeSplitDocker());
        var plan = manager.BuildPlan(Request());

        string[] forbiddenFlags = ["-p", "--publish", "--add-host", "--restart", "--privileged", "--pid", "--cap-add"];
        foreach (var role in Roles)
        {
            var args = manager.BuildDockerRunArgs(role, plan);
            foreach (var flag in forbiddenFlags)
                args.Should().NotContain(flag, $"флаг {flag} не входит в таблицу пары (У8/У9) для {role}");
            args.Should().NotContain(t => t.Contains("docker.sock", StringComparison.Ordinal),
                "сокет движка не монтируется ни одной роли (У9)");
            args.Should().NotContain(t => t.Contains("--network=host", StringComparison.Ordinal));
            args.Should().NotContain(t => t.Contains("--pid=host", StringComparison.Ordinal));
        }
    }

    [Fact]
    public void ArgsGuard_ТомаТолькоТаблица()
    {
        using var stand = new SplitHostTestStand();
        var manager = Manager(Options(stand), new FakeSplitDocker());
        var plan = manager.BuildPlan(Request());

        var outer = manager.BuildDockerRunArgs(SplitHostRole.Outer, plan);
        var outerVolumes = Volumes(outer);
        outerVolumes.Should().ContainSingle("наружной роли — только проект (таблица §2.1)");
        outerVolumes[0].Should().Contain(plan.ProjectMount.HostPath + ":/work");
        outerVolumes[0].Should().NotContain(plan.Mounts.ProfilesRoot);

        var inner = manager.BuildDockerRunArgs(SplitHostRole.Inner, plan);
        var innerVolumes = Volumes(inner);
        innerVolumes.Should().ContainSingle("внутренней роли — только профиль владельца");
        innerVolumes[0].Should().Contain($"{plan.ProfileDir}:/profile");
        innerVolumes[0].Should().NotContain(plan.Mounts.ProjectRoot + ":");
    }

    public static TheoryData<SplitHostRole, string, string[]> ForbiddenInjection => new()
    {
        { SplitHostRole.Outer, "docker.sock", ["-v", "/var/run/docker.sock:/var/run/docker.sock"] },
        { SplitHostRole.Outer, "--privileged", ["--privileged"] },
        { SplitHostRole.Outer, "--pid=host", ["--pid=host"] },
        { SplitHostRole.Outer, "--network=host", ["--network", "host"] },
        { SplitHostRole.Outer, "-p", ["-p", "8080:80"] },
        { SplitHostRole.Inner, "docker.sock", ["-v", "/var/run/docker.sock:/var/run/docker.sock"] },
        { SplitHostRole.Inner, "--privileged", ["--privileged"] },
        { SplitHostRole.Inner, "--pid=host", ["--pid=host"] },
        { SplitHostRole.Inner, "--network=host", ["--network", "host"] },
        { SplitHostRole.Inner, "-p", ["-p", "8080:80"] },
    };

    [Theory]
    [MemberData(nameof(ForbiddenInjection))]
    public async Task DockerSockПривилегииХостоваяСеть_Отказ(
        SplitHostRole role, string sample, string[] injection)
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var manager = Manager(Options(stand), docker);
        // Подсунутый запрещённый флаг в точку сборки ОДНОЙ роли: политика обязана отклонить
        // весь набор до первого процесса.
        manager.DockerFlagMutator = (mutatedRole, flags) =>
            mutatedRole == role ? [.. flags, .. injection] : flags;

        var act = async () => await manager.StartAsync(Request());

        var ex = await act.Should().ThrowAsync<SplitHostRefusedException>(
            $"«{sample}» запрещён роли {role}");
        ex.Which.Message.Should().NotBeNullOrWhiteSpace();
        docker.RunCount.Should().Be(0, "запрещённый флаг — ноль запусков по двойнику");
    }

    [Fact]
    public async Task СимлинкИзКорня_Отказ()
    {
        if (OperatingSystem.IsWindows()) return; // создание ссылок требует привилегии

        using var stand = new SplitHostTestStand();
        var outside = Path.Combine(stand.Base, "outside");
        Directory.CreateDirectory(outside);
        var link = Path.Combine(stand.Root, "projects", "linked");
        Directory.CreateSymbolicLink(link, outside);

        var docker = new FakeSplitDocker();
        var manager = Manager(Options(stand, projectRoot: link), docker);

        var act = async () => await manager.StartAsync(Request());

        await act.Should().ThrowAsync<SplitHostRefusedException>(
            "симлинк, ведущий из корня стенда наружу, — отказ до запуска (RP-1 п.3)");
        docker.RunCount.Should().Be(0);
    }

    private static bool HasPair(IReadOnlyList<string> args, string flag, string value)
    {
        for (var i = 0; i + 1 < args.Count; i++)
            if (args[i] == flag && args[i + 1] == value) return true;
        return false;
    }

    private static List<string> Volumes(IReadOnlyList<string> args)
    {
        var volumes = new List<string>();
        for (var i = 0; i + 1 < args.Count; i++)
            if (args[i] is "-v" or "--volume") volumes.Add(args[i + 1]);
        return volumes;
    }
}
