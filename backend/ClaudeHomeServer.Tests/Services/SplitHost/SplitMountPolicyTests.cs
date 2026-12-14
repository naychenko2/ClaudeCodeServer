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
    private const string SocketDir = "/stand/sockets/owner/s-abc123def456";
    private const string ClaudeBinary = "/stand/bin/claude";
    private const string StubScript = "/stand/bin/split-claude-stub.mjs";
    private const string OpencodeConfig = "/stand/config/opencode";
    private const string Owner = "owner";

    private static readonly SplitMountContext Ctx =
        new(StandRoot, ProfilesRoot, ProjectRoot, SocketDir, ClaudeBinary, StubScript, OpencodeConfig);

    // Тот же стенд в форме Windows: политика лексическая и сверяет чужие хостовые строки,
    // поэтому диск-префикс проверяется на любой ОС раннера (bd2ce99b п.9). Пути не трогают ФС.
    private const string WinStandRoot = @"C:\stand";
    private static readonly SplitMountContext WinCtx = new(
        WinStandRoot,
        @"C:\stand\profiles",
        @"C:\stand\projects\chat-1",
        @"C:\stand\sockets\owner\s-abc123def456",
        @"C:\stand\bin\claude",
        @"C:\stand\bin\split-claude-stub.mjs",
        @"C:\stand\config\opencode");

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

    // --- топология Х: сокет — только наружной роли, копия бинарника — только внутренней (OC-2A1) ---

    [Fact]
    public void СокетТолькоНаружной()
    {
        // Топология (Х) отчёта OC-1A: брокер на хосте, каталог сокета сессии монтируется
        // РОВНО наружной роли (её заглушка подключается к слушателю); во внутренней кода моста
        // нет, поэтому внутренняя роль обязана остаться без тома сокета. Мутация M2A1 —
        // «добавить каталог сокета внутренней роли в таблицу» — краснит ровно этот тест.
        var outer = SplitMountPolicy.AllowedMounts(SplitHostRole.Outer, Ctx, Owner);
        outer.Should().ContainSingle(m => m.HostPath == Ctx.SocketDir,
            "наружной роли — ровно один том с каталогом сокета сессии (Х, У3)");
        var socket = outer.Single(m => m.HostPath == Ctx.SocketDir);
        socket.ContainerPath.Should().Be(SplitMountPolicy.SocketContainerPath);
        socket.ReadOnly.Should().BeTrue("заглушка только подключается к сокету: том — только чтение");

        SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, Owner)
            .Should().NotContain(m => m.HostPath == Ctx.SocketDir,
                "внутренней роли каталог сокета не монтируется: во внутреннем нет кода моста (OC-1A §6)");

        // Тома сверх таблицы внутренней роли нет и в собранном наборе: том сокета — отказ
        var socketVolume = new[] { "-v", $"{Ctx.SocketDir}:{SplitMountPolicy.SocketContainerPath}:ro" };
        SplitMountPolicy.CheckDockerArgs(socketVolume, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "сокет — только наружная роль (Х)");
        SplitMountPolicy.CheckDockerArgs(socketVolume, SplitHostRole.Outer, Ctx, Owner).Should().BeNull(
            "наружной роли каталог сокета — штатный том таблицы");
    }

    [Fact]
    public void БинарникКопииТолькоВнутренней()
    {
        // У9: внутренняя роль исполняет копию бинарника Claude из корня стенда, поэтому файл
        // монтируется ровно ей (RO). Наружной роли — 0 томов с ним.
        var inner = SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, Owner);
        inner.Should().ContainSingle(m => m.HostPath == Ctx.ClaudeBinaryPath);
        inner.Single(m => m.HostPath == Ctx.ClaudeBinaryPath).ReadOnly.Should().BeTrue(
            "копия бинарника — только чтение");

        SplitMountPolicy.AllowedMounts(SplitHostRole.Outer, Ctx, Owner)
            .Should().NotContain(m => m.HostPath == Ctx.ClaudeBinaryPath,
                "бинарник Claude — только внутренней роли (У9)");

        var volume = new[] { "-v", $"{Ctx.ClaudeBinaryPath}:{SplitMountPolicy.ClaudeContainerPath}:ro" };
        SplitMountPolicy.CheckDockerArgs(volume, SplitHostRole.Outer, Ctx, Owner).Should().NotBeNull(
            "копия бинарника наружной роли — том сверх таблицы (У9)");
        SplitMountPolicy.CheckDockerArgs(volume, SplitHostRole.Inner, Ctx, Owner).Should().BeNull();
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

    [Theory]
    [InlineData("a/../b")]
    [InlineData("./x")]
    public void RawTraversalOwner_Отказ(string ownerId)
    {
        // Guard по СЫРОЙ строке ownerId до Split (RP-1r): «a/../b» не схлопывается в «b»,
        // а «./x» в «x» в обход per-owner-границы — путь, совпадающий с нормализованным
        // профилем, штатным считаться не должен
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{ownerId}", "/profile", false),
            SplitHostRole.Inner, Ctx, ownerId).Should().NotBeNull(
            $"ownerId «{ownerId}» — не строгий один сегмент пути (У13)");
    }

    [Fact]
    public void OwnSubdir_Отказ()
    {
        // РЕГРЕССИОННЫЙ сторж (RP-1t п.7): на дореформенной базе проходил и дифференциала
        // RP-1r не даёт — оставлен как страж отката per-owner-границы.
        // Подкаталог СВОГО профиля (RP-1r): внутренней роли — точный каталог владельца,
        // без вложенных путей
        var args = new[] { "-v", $"{ProfilesRoot}/{Owner}/sub:/profile" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().NotBeNull(
            "профиль монтируется точно, без подкаталогов (У13)");
    }

    [Fact]
    public void DotOwner_Отказ()
    {
        // РЕГРЕССИОННЫЙ сторж (RP-1t п.7): на дореформенной базе проходил и дифференциала
        // RP-1r не даёт — оставлен как страж отката per-owner-границы.
        // ownerId «.» не определяет владельца даже при валидном пути профиля (У13)
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{Owner}", "/profile", false),
            SplitHostRole.Inner, Ctx, ".").Should().NotBeNull(
            "ownerId «.» — не строгий сегмент (У13)");
    }

    [Fact]
    public void TrailingSlashOwner_Отказ()
    {
        // ownerId «owner/» (RP-1r): Split вернул бы его как один сегмент «owner» и
        // пропустил штатный маунт — отбраковка по сырой строке
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{Owner}", "/profile", false),
            SplitHostRole.Inner, Ctx, "owner/").Should().NotBeNull(
            "ownerId «owner/» с разделителем — граница не определима (У13)");
    }

    [Fact]
    public void СвойПрофильССуффиксомRw_Проходит()
    {
        // Контракт (RP-1t п.2): необязательный режим «:rw» в спецификаторе тома не мешает
        // разбору хостовой части и проходит наравне с «:ro» (RP-1r). Ветка снятия «:rw»
        // удалена как мёртвая — питала только недостижимую проверку контейнерного пути;
        // тест остаётся сторажом того, что суффикс по-прежнему не ломает разбор
        var args = new[] { "-v", $"{ProfilesRoot}/{Owner}:/profile:rw" };
        SplitMountPolicy.CheckDockerArgs(args, SplitHostRole.Inner, Ctx, Owner).Should().BeNull(
            "свой профиль с :rw — штатно (У13)");
    }

    [Theory]
    [InlineData(" ")]
    [InlineData("  \t ")]
    [InlineData("")]
    public void ПробельныйOwnerId_Отказ(string ownerId)
    {
        // RP-1t п.4: пустой и пробельный ownerId отвергается ОБЕИМИ точками — AllowedMounts
        // бросает при сборке таблицы (fail-fast), CheckMount отказывает текстом у маунта
        // под ProfilesRoot (граница per-owner не определима). Причина в обеих точках
        // названа текстом: пинится не только факт отказа, но и формулировка «пустой/пробельный»
        Action table = () => SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, ownerId);
        table.Should().Throw<ArgumentException>(
                $"ownerId «{ownerId}» — таблица внутренней роли не собирается (У13)")
            .WithMessage("*пустой/пробельный*");

        var refusal = SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{ownerId}", "/profile", false),
            SplitHostRole.Inner, Ctx, ownerId);
        refusal.Should().NotBeNull(
            $"ownerId «{ownerId}» — пустой/пробельный, граница не определима (У13)");
        refusal.Should().Contain("пустой/пробельный",
            "текст отказа CheckMount называет причину — вторая точка (RP-1t п.4)");
    }

    [Fact]
    public void ПробелВOwnerId_Проходит()
    {
        // Обратная сторона RP-1t п.4 (SplitMountPolicy.IsStrictOwnerSegment): отвергается
        // пробельный ЦЕЛИКОМ ownerId, но пробел ВНУТРИ сегмента («my owner») допущен —
        // законное имя каталога, per-owner-граница определима: свой профиль проходит
        // через CheckMount, таблица внутренней роли собирается
        const string ownerId = "my owner";
        var profile = $"{ProfilesRoot}/{ownerId}";

        SplitMountPolicy.CheckMount(new SplitMount(profile, "/profile", false),
            SplitHostRole.Inner, Ctx, ownerId).Should().BeNull(
            "ownerId с пробелом внутри сегмента — законное имя каталога (У13)");

        // Ожидаемый HostPath берём той же сборкой, что и продакшен — Path.Combine
        // (AllowedMounts, RP-1y): на Windows Combine ставит «\», и сравнение со
        // слэш-константой давало бы ложный красный
        SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, ownerId)
            .Should().ContainSingle(m => m.HostPath == Path.Combine(ProfilesRoot, ownerId),
                "таблица внутренней роли собирается по профилю владельца");
    }

    [Fact]
    public void ОтносительнаяХостЧастьВТома_Отказ()
    {
        // RP-1t п.8: «a:/x» диск-префиксом не называется — у него нет второго двоеточия,
        // поэтому разделитель host/container не определяется, а хост-часть не абсолютна.
        // Отказ называет причину и форму своим именем.
        const string spec = "a:/x";
        var refusal = SplitMountPolicy.CheckDockerArgs(
            ["-v", spec], SplitHostRole.Inner, Ctx, Owner);
        refusal.Should().NotBeNull("неабсолютная хост-часть в спецификаторе тома — отказ (У9)");
        refusal.Should().Contain("не абсолютна", "отказ называет причину: хост-часть не абсолютна");
        refusal.Should().Contain("относительных", "отказ называет форму своим именем (RP-1t п.8)");
        refusal.Should().Contain(spec, "отказ повторяет полученный спецификатор");
    }

    [Fact]
    public void ДискПрефиксБезКонтейнернойЧасти_ОтказПоФорме()
    {
        // RP-2A1e канд.3: «C:\stand» и «C:/x» — диск-префиксные хостовые пути без контейнерной
        // части. Прежний отказ называл причину «форма относительных путей» — неверно: у такой
        // строки нет границы host/container, потому что для неё нужно второе двоеточие.
        // Отказ обязан назвать именно это, а не относительную форму (последствие — текст
        // отказа и журнал). Форма «a:/x» (RP-1t п.8) не ослаблена: отказ остаётся, а текст
        // называет обе возможные причины — по строке эти две формы неразличимы.
        foreach (var spec in new[] { @"C:\stand", @"C:/x" })
        {
            var refusal = SplitMountPolicy.CheckDockerArgs(["-v", spec], SplitHostRole.Inner, WinCtx, Owner);
            refusal.Should().NotBeNull($"«{spec}» без второго двоеточия — отказ (У9)");
            refusal.Should().Contain("контейнерной части",
                "причина для диск-префикса — нет контейнерной части, а не относительная форма");
            refusal.Should().Contain(spec, "отказ повторяет полученный спецификатор");
        }
    }

    [Fact]
    public void ДискПрефиксWindows_ШтатныйТом()
    {
        // bd2ce99b п.9: на Windows любой штатный том строится от хостового пути с
        // диск-префиксом («C:\...»), а прежний разбор принимал первое двоеточие за границу
        // host/container и отвергал КАЖДЫЙ том — на Windows-раннере, при зелёном Linux-CI.
        // Теперь «X:\»/«X:/» — часть хостовой части, разделитель ищется после неё.
        var project = $@"{WinCtx.ProjectRoot}:/work";
        SplitMountPolicy.CheckDockerArgs(["-v", project], SplitHostRole.Outer, WinCtx, Owner)
            .Should().BeNull("windows-путь внутри корня стенда — штатный том таблицы (У9)");

        // Обе роли целиком: спецификаторы собираются из самой таблицы, каким бы разделителем
        // Path.Combine ни склеил профиль (на Linux — «/»), разбор обязан их принять.
        foreach (var role in Roles)
            foreach (var mount in SplitMountPolicy.AllowedMounts(role, WinCtx, Owner))
                SplitMountPolicy.CheckDockerArgs(
                        ["-v", $"{mount.HostPath}:{mount.ContainerPath}{(mount.ReadOnly ? ":ro" : "")}"],
                        role, WinCtx, Owner)
                    .Should().BeNull($"том {mount.ContainerPath} роли {role} — из таблицы (OC-2A1)");

        // Прежние отказы сохранены: путь вне корня стенда и том сверх таблицы.
        SplitMountPolicy.CheckDockerArgs(
                ["-v", @"C:\profiles\owner:/profile"], SplitHostRole.Inner, WinCtx, Owner)
            .Should().NotBeNull("хост-путь вне корня стенда — отказ (У9)");
        SplitMountPolicy.CheckDockerArgs(
                ["-v", $@"{WinStandRoot}\scratch:/scratch"], SplitHostRole.Outer, WinCtx, Owner)
            .Should().NotBeNull("том вне таблицы роли — отказ (OC-2A1)");

        // Корень сравнивается сегментами: чужой диск не «склеивается» с корнем стенда.
        SplitMountPolicy.CheckDockerArgs(
                ["-v", @"D:\stand\projects\chat-1:/work"], SplitHostRole.Outer, WinCtx, Owner)
            .Should().NotBeNull("другой диск — не корень стенда (У9)");
    }

    [Fact]
    public void РегистрДиска_ОднаКаноническаяФорма()
    {
        // Кан.5 RP-2A1e: сверки корня (CheckMountPath) и таблицы (VolumeRefusalOf) — Ordinal,
        // а буква диска на Windows регистронезависима. Конвенция: политика лексическая и сравнивает строки как
        // есть, а ОДНУ форму строк поставляет менеджер пары — корень контекста и хостовые пути
        // маунтов идут из его канонизации (BuildPlan: RealPath → SafePath.Canonical,
        // CheckedMounts: CanonicalMount), поэтому внутри плана регистр не расходится и ложного
        // «вне корня стенда» на живом Windows нет. Тест закрепляет обе половины конвенции.

        // (1) Стенд, у которого буква диска в нижнем регистре ВО ВСЕХ путях (одна форма —
        // как после канонизации из одного источника): тома обеих ролей штатные.
        var lower = new SplitMountContext(
            @"c:\stand",
            @"c:\stand\profiles",
            @"c:\stand\projects\chat-1",
            @"c:\stand\sockets\owner\s-abc123def456",
            @"c:\stand\bin\claude",
            @"c:\stand\bin\split-claude-stub.mjs",
            @"c:\stand\config\opencode");
        foreach (var role in Roles)
            foreach (var mount in SplitMountPolicy.AllowedMounts(role, lower, Owner))
                SplitMountPolicy.CheckDockerArgs(
                        ["-v", $"{mount.HostPath}:{mount.ContainerPath}{(mount.ReadOnly ? ":ro" : "")}"],
                        role, lower, Owner)
                    .Should().BeNull($"стенд целиком в одном регистре диска — том {mount.ContainerPath} роли {role} из таблицы");

        // Разделители на проверку пути не влияют: Split режет по «/» и «\», сегменты те же.
        // Сверка с таблицей остаётся посимвольной — одну форму разделителей даёт менеджер
        // (Path.Combine), поэтому здесь проверяется именно путь, а не равенство спецификатора.
        SplitMountPolicy.CheckMount(
                new SplitMount(@"C:\stand/projects\chat-1", "/work", false), SplitHostRole.Outer, WinCtx, Owner)
            .Should().BeNull("обратные/смешанные разделители не меняют сегменты пути внутри корня стенда");
        SplitMountPolicy.CheckMount(
                new SplitMount("C:/stand/projects/chat-1", "/work", false), SplitHostRole.Outer, WinCtx, Owner)
            .Should().BeNull("прямые разделители — те же сегменты внутри корня стенда");

        // (2) Сырая строка с ДРУГИМ регистром корня политикой отвергается — и это ровно тот
        // вход, который согласованность канонизации до политики не пропускает: и корень, и
        // маунт приходят из одной канонической формы (см. комментарий IsFullyQualifiedHostPath).
        // Отказ, а не приём: сверка остаётся лексической и регистрозависимой.
        var mismatch = SplitMountPolicy.CheckDockerArgs(
            ["-v", @"c:\stand\projects\chat-1:/work"], SplitHostRole.Outer, WinCtx, Owner);
        mismatch.Should().NotBeNull("сверка корня лексическая: другая форма строки — отказ");
        mismatch.Should().Contain("вне корня стенда", "причина отказа — несовпадение строки корня, а не форма тома");
    }

    [Fact]
    public void AllowedMounts_НестрогийOwnerId_Отказ()
    {
        // ownerId валидируется до Path.Combine (RP-1r): абсолютное значение отбрасывает
        // ProfilesRoot, составное строит путь за границей — таблица не собирается
        Action absoluteOwner = () => SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, "/etc");
        absoluteOwner.Should().Throw<ArgumentException>("абсолютный ownerId отбрасывает ProfilesRoot (У13)");

        Action compositeOwner = () => SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, "a/b");
        compositeOwner.Should().Throw<ArgumentException>("составной ownerId строит путь за границей (У13)");

        // штатный ownerId — таблица собирается как прежде
        SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, Ctx, Owner)
            .Should().ContainSingle(m => m.HostPath == $"{ProfilesRoot}/{Owner}");
    }

    [Theory]
    [InlineData("a/b")]
    [InlineData(" ")]
    [InlineData("..")]
    public void НестрогийOwnerId_ВнеПрофилей_НеВлияет(string ownerId)
    {
        // Контракт ленивости CheckMount (RP-1t п.5): ownerId проверяется ТОЛЬКО у хостовых
        // путей под ProfilesRoot — там он определяет границу per-owner. Для путей ВНЕ
        // ProfilesRoot (проект наружной роли, иной каталог стенда) нестрогий ownerId
        // на результат не влияет: null, а не отказ и не ArgumentException
        SplitMountPolicy.CheckMount(new SplitMount(ProjectRoot, "/work", false),
            SplitHostRole.Outer, Ctx, ownerId).Should().BeNull(
            $"проект наружной роли не под ProfilesRoot: ownerId «{ownerId}» не проверяется");

        SplitMountPolicy.CheckMount(new SplitMount($"{StandRoot}/scratch", "/scratch", false),
            SplitHostRole.Inner, Ctx, ownerId).Should().BeNull(
            $"каталог стенда вне профилей: ownerId «{ownerId}» не проверяется");

        // Контраст: тот же ownerId под ProfilesRoot — отказ. Ленивость именно про «вне
        // профилей»: внутри граница per-owner проверяется всегда. Контрастный путь строим
        // от ТОГО ЖЕ ownerId, а не из константы Owner (RP-1y): путь из чужого ownerId
        // отбивался бы несовпадением с границей по SequenceEqual, и мутация «снята
        // строгая проверка ownerId» оставила бы тест зелёным
        SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{ownerId}", "/profile", false),
            SplitHostRole.Inner, Ctx, ownerId).Should().NotBeNull(
            $"под ProfilesRoot граница проверяется: ownerId «{ownerId}» → отказ (У13)");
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

    [Fact]
    public void ГенераторыКлючейПрофиля_НеСекретныеКаталоги()
    {
        // Сторож SecretDirectories (RP-1u п.8): согласованность с генераторами ключей
        // изначально держалась только комментарием; с RP-1z (п.1) перечень читается из
        // продакшена (internal, IVT на тестовую сборку) — сторож и перебор не держат
        // копию. Перечень имён генераторов ниже ВЕДЁТСЯ ВРУЧНУЮ — это снимок, а не
        // автоматическая сверка с
        // реестром (LlmProviderRegistry: ключ реестра «claude»/«claude-N», подписки пула
        // «sub-{key}»; песочница — «default» или имя профиля хоста, то есть снова ключ
        // реестра). Предел снимка (RP-1x п.2): семейство «claude-N» покрыто выборочно —
        // только «claude», «claude-1», «claude-2»; claude-N при N≥3 в списке нет, и
        // автоматической сверки с реестром не бывает — ключи приходят из конфигурации
        // и пула, статичного перечня у реестра нет. Для непокрытых N столкновение
        // невозможно по форме: все SecretDirectories начинаются с точки — префикс
        // сторожится тестом СекретныеКаталоги_ТочечныйПрефиксУВсех (RP-1z п.1), а
        // имена генераторов — нет («claude-N», «sub-{key}», «default»). Новый генератор,
        // не нумерованный вариант существующих семейств (новый префикс), сам в этот
        // тест не попадёт — его имя нужно дописать в список руками. Зато столкновение
        // имени генератора с секретным каталогом тест поймает — проверка явная,
        // а не комментарием
        var generatorNames = new[] { "claude", "claude-1", "claude-2", "sub-anthropic", "sub-claude", "default" };
        foreach (var name in generatorNames)
        {
            SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{name}", "/profile", false),
                SplitHostRole.Inner, Ctx, name).Should().BeNull(
                $"ключ генератора «{name}» — не секретный каталог: маунт профиля владельца проходит");
        }

        // Fail-closed в обратную сторону (RP-1z п.2): все секреты перечня — отказ любой
        // роли (У9). Раньше проверялся только «.ssh»: удаление любого из остальных четырёх
        // из боевого перечня тест не заметил бы. Теперь перебирается весь боевой перечень
        // (internal, IVT) в обеих ролях, а количество зафиксировано снимком: пять
        // элементов. Удаление или добавление секрета осознанно обновляет перечень
        // и этот тест — расхождение с снимком красит именно эту проверку.
        // Точечный префикс здесь НЕ перепроверяется: секрет без точки — работа сторожа
        // СекретныеКаталоги_ТочечныйПрефиксУВсех (RP-1z п.1), а этот тест при такой
        // мутации намеренно остаётся зелёным
        SplitMountPolicy.SecretDirectories.Should().HaveCount(5,
            "снимок SecretDirectories: пять секретов — удаление/добавление обновляет перечень и тест (RP-1z п.2)");
        foreach (var secret in SplitMountPolicy.SecretDirectories)
            foreach (var role in Roles)
                SplitMountPolicy.CheckMount(new SplitMount($"{ProfilesRoot}/{secret}", "/profile", false),
                    role, Ctx, secret).Should().NotBeNull(
                    $"каталог с ключами и учётными данными «{secret}» не монтируется роли {role} (У9)");
    }

    [Fact]
    public void СекретныеКаталоги_ТочечныйПрефиксУВсех()
    {
        // Сторож обоснования снимка (RP-1z п.1): утверждение «имена генераторов
        // столкнуться не могут» (см. ГенераторыКлючейПрофиля_НеСекретныеКаталоги выше)
        // держится только пока все SecretDirectories начинаются с точки — семейства
        // «claude-N»/«sub-{key}»/«default» ведущей точки не имеют. Секрет без точки
        // (например «ssh») тихо сломает обоснование: имя генератора без точки могло бы
        // с ним столкнуться. Сторож читает боевой перечень (internal, IVT), а не копию
        // из теста: мутация «секрет без точки» в строке перечня красит ровно этот тест —
        // fail-closed-перебор ходит по боевому перечню уже с мутированным именем, а
        // мутированное имя остаётся секретом и отвергается, поэтому он зелёный
        SplitMountPolicy.SecretDirectories.Should().NotBeEmpty(
            "пустой перечень вакуумно удовлетворяет проверке префикса: пустоту ловит fail-closed-перебор по количеству");
        foreach (var secret in SplitMountPolicy.SecretDirectories)
            secret.Should().StartWith(".",
                $"секрет «{secret}» без точечного префикса — обоснование предела снимка сломано (RP-1z п.1)");
    }
}
