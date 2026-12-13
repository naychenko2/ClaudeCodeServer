using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Маунты и флаги docker пары split-host (OC-ISO, У5/У8/У9/У13): для каждой из двух ролей
/// сокет движка, --privileged, --pid=host, --network=host, ports и --add-host — отказ;
/// профиль Claude наружной роли не монтируется; внутреннему — только точный профиль
/// своего владельца (per-owner-граница У13); хостовые пути — только внутри корня стенда.
/// Двойники: политика чистая, docker не вызывается.
/// </summary>
public sealed class SplitMountPolicyTests
{
    private const string StandRoot = "/stand";
    private const string ProfilesRoot = "/stand/profiles";
    private const string ProjectRoot = "/stand/projects/chat-1";
    private const string Owner = "owner";

    private static readonly SplitMountContext Ctx = new(StandRoot, ProfilesRoot, ProjectRoot);

    private static readonly SplitHostRole[] Roles = [SplitHostRole.Outer, SplitHostRole.Inner];

    // Запрещённые обеим ролям наборы docker-аргументов (разрез §4.3, У8/У9)
    public static TheoryData<string, string[]> ForbiddenArgs
    {
        get
        {
            var data = new TheoryData<string, string[]>();
            data.Add("-v docker.sock (У9)", ["-v", "/var/run/docker.sock:/var/run/docker.sock"]);
            data.Add("--privileged (У9)", ["--privileged"]);
            data.Add("--pid=host (У9)", ["--pid=host"]);
            data.Add("--pid host двумя токенами (У9)", ["--pid", "host"]);
            data.Add("--network=host (У8)", ["--network=host"]);
            data.Add("--network host двумя токенами (У8)", ["--network", "host"]);
            data.Add("-p port-маппинг (У8)", ["-p", "8080:80"]);
            data.Add("--publish (У8)", ["--publish", "8080:80"]);
            data.Add("--add-host (У8)", ["--add-host", "internal:10.0.0.5"]);
            return data;
        }
    }

    [Theory]
    [MemberData(nameof(ForbiddenArgs))]
    public void DockerSockПривилегииХостоваяСеть_Отказ(string sample, string[] dockerArgs)
    {
        // Один и тот же запрет для обеих ролей: изоляция держится конфигурацией пары
        foreach (var role in Roles)
        {
            SplitMountPolicy.CheckDockerArgs(dockerArgs, role, Ctx, Owner).Should().NotBeNull(
                $"набор «{sample}» запрещён роли {role}");
        }
    }

    [Fact]
    public void ПрофильКладаНаружнойРоли_НольМаунтов()
    {
        // Таблица §2.1: профиль и история Claude — только внутренней роли, по владельцу
        SplitMountPolicy.AllowedMounts(SplitHostRole.Outer, Ctx, Owner)
            .Should().NotContain(m => m.HostPath.StartsWith(ProfilesRoot, StringComparison.Ordinal),
                "у наружной роли 0 маунтов профиля Claude (У5)");
        SplitMountPolicy.AllowedMounts(SplitHostRole.Outer, Ctx, Owner)
            .Should().ContainSingle(m => m.HostPath == ProjectRoot);

        SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, Owner)
            .Should().ContainSingle(m => m.HostPath == $"{ProfilesRoot}/{Owner}");

        // Маунт профиля наружной ролью в собранных docker-аргументах — отказ
        var args = new[] { "-v", $"{ProfilesRoot}/{Owner}:/profile" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Outer, Ctx, Owner).Should().NotBeNull(
            "профиль Claude не монтируется в наружный контейнер");
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().BeNull(
            "внутренней роли профиль-owner и нужен");
    }

    [Fact]
    public void МаунтВнеКорняСтенда_Отказ()
    {
        // Хостовые пути пары — только внутри корня стенда (У9): боевой data/, домашний
        // каталог и система исключены; граница корня — по сегментам, а не по подстроке
        var outside = new[] { "-v", "/etc:/etc" };
        SplitMountPolicy.CheckDockerArgs(outside, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull();

        var lookalike = new[] { "-v", "/stand-evil/profiles:/profile" };
        SplitMountPolicy.CheckDockerArgs(lookalike, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "«/stand-evil» — не «/stand»: сравнение сегментов, а не префикс строки");

        var home = new[] { "-v", "/home/an/.claude:/root/.claude" };
        SplitMountPolicy.CheckDockerArgs(home, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "каталог с ключами и учётными данными не монтируется");

        var rootItself = new[] { "-v", $"{StandRoot}:{StandRoot}" };
        SplitMountPolicy.CheckDockerArgs(rootItself, SplitHostRole.Outer, Ctx, Owner).Should().NotBeNull(
            "весь корень стенда не монтируется: он держит профили всех владельцев");
    }

    [Fact]
    public void СетьТолькоNone_ИначеОтказ()
    {
        // У8: изоляцию держит конфигурация — сеть только «none»; любая иная (включая
        // bridge) — отказ до docker run
        SplitMountPolicy.CheckDockerArgs([SplitMountPolicy.NetworkNoneFlag], SplitHostRole.Inner, Ctx, Owner)
            .Should().BeNull();
        SplitMountPolicy.CheckDockerArgs([], SplitHostRole.Inner, Ctx, Owner).Should().BeNull();
        SplitMountPolicy.CheckDockerArgs(["--network=bridge"], SplitHostRole.Inner, Ctx, Owner)
            .Should().NotBeNull();
    }

    [Fact]
    public void ПроектВнутреннейРоли_Отказ()
    {
        // Таблица §2.1: проект работает наружная сторона (инструменты OpenCode),
        // внутреннему контейнеру он не монтируется
        var args = new[] { "-v", $"{ProjectRoot}:/work" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull();
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Outer, Ctx, Owner).Should().BeNull();
    }

    [Fact]
    public void ПрофилиВсемВладельцамВнутреннейРоли_Отказ()
    {
        // У13: профиль монтируется по владельцу; весь каталог профилей видел бы чужие
        // истории и сессии
        var args = new[] { "-v", $"{ProfilesRoot}:/profile" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "внутренней роли профиль-владелец, а не все профили");
    }

    // --- per-owner-граница профиля (У13, доработка по блокеру RP-1) ---

    [Fact]
    public void СвойПрофиль_Проходит()
    {
        // Внутренней роли разрешён ТОЛЬКО точный каталог <ProfilesRoot>/<ownerId>:
        // явный маунт и volume-спецификатор с ним проходят обеими точками проверки
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{Owner}", "/profile", false),
            SplitHostRole.Inner, Ctx, Owner).Should().BeNull("свой профиль — штатный маунт внутренней роли (У13)");

        var args = new[] { "-v", $"{ProfilesRoot}/{Owner}:/profile" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().BeNull(
            "свой профиль через volume-спецификатор — штатно (У13)");
    }

    [Fact]
    public void ЧужойПрофиль_Отказ()
    {
        // Per-owner-изоляция (У13): подкаталогProfilesRoot чужого владельца виден
        // внутренней стороне — отказ и в явном маунте, и в docker-аргументах
        var foreign = new SplitMount($"{ProfilesRoot}/another-owner", "/profile", false);
        SplitMountPolicy.CheckMount(foreign, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "профиль чужого владельца не монтируется внутренней стороне (У13)");

        var args = new[] { "-v", $"{ProfilesRoot}/another-owner:/profile" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "чужой профиль через volume-спецификатор — отказ (У13)");
    }

    [Fact]
    public void ОбщийКорень_Отказ()
    {
        // Сам корень ProfilesRoot держит профили всех владельцев — он не монтируется
        // ни при каком ownerId
        var root = new SplitMount(ProfilesRoot, "/profile", false);
        SplitMountPolicy.CheckMount(root, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "каталог профилей всех владельцев не монтируется (У13)");

        var args = new[] { "-v", $"{ProfilesRoot}:/profile" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "общий корень профилей через volume-спецификатор — отказ (У13)");
    }

    [Fact]
    public void TraversalOwner_Отказ()
    {
        // ownerId, не являющийся одним сегментом (разделители, «..», пусто), не даёт
        // определить per-owner-границу — любой маунт под ProfilesRoot в отказ,
        // даже если путь совпадает с ожидаемым ProfilesRoot/<ownerId>
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/a/b", "/profile", false),
            SplitHostRole.Inner, Ctx, "a/b").Should().NotBeNull(
            "ownerId с разделителем — граница не определима (У13)");
        SplitMountPolicy.CheckMount(new SplitMount(ProfilesRoot, "/profile", false),
            SplitHostRole.Inner, Ctx, "..").Should().NotBeNull(
            "ownerId-«..» — отказ, а не схлопывание сегментов в обход границы (У13)");
        SplitMountPolicy.CheckMount(new SplitMount(ProfilesRoot, "/profile", false),
            SplitHostRole.Inner, Ctx, "").Should().NotBeNull(
            "пустой ownerId — граница не определима (У13)");
    }

    [Fact]
    public void ЯвныйМаунт_ПроверяетсяТемЖеФильтром()
    {
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{Owner}", "/profile", false),
            SplitHostRole.Inner, Ctx, Owner).Should().BeNull();

        SplitMountPolicy.CheckMount(new SplitMount("/var/run/docker.sock", "/var/run/docker.sock", false),
            SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull("сокет движка — ни одной роли (У9)");

        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{Owner}", "/profile", false),
            SplitHostRole.Outer, Ctx, Owner).Should().NotBeNull("профиль — только внутренней роли (У5)");

        SplitMountPolicy.CheckMount(new SplitMount("relative/path", "/work", false),
            SplitHostRole.Outer, Ctx, Owner).Should().NotBeNull("путь тома — абсолютный");
    }
}