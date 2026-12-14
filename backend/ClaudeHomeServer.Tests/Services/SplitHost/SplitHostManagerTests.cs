using System.Collections.Concurrent;
using System.IO.Pipelines;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Менеджер пары split-host (OC-ISO, OC-2A0): одна точка сборки argv, сокет сессии, проверка
/// отправителя до разбора кадров, кадры заглушки только stdin/EOF, Stop и поколение сессии,
/// гонка двух владельцев. Docker — двойник (<see cref="FakeSplitDocker"/>), внутренний процесс —
/// двойник на каналах, учётные данные пира — <see cref="FakePeerReader"/>. Реальный docker,
/// стенд, профили и data не трогаются.
/// </summary>
public sealed class SplitHostManagerTests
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

    private static Dictionary<string, string> Env() => new(StringComparer.Ordinal)
    {
        [SplitLaunchPolicy.ConfigDirKey] = "/profile",
        ["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:9/gw/llm/t/abc",
        ["CLAUDE_CODE_ENTRYPOINT"] = "opencode",
    };

    private static SplitHostRequest Request(string owner = Owner) =>
        new(owner, $"{owner}/{SessionUuid}", new SplitLaunchRequest(ReferenceArgs, null, Env()));

    private static SplitHostOptions Options(
        SplitHostTestStand stand, TimeSpan? stopTimeout = null, string? binarySha = null) => new()
    {
        OuterImage = "ccs/outer@sha256:" + new string('a', 64),
        InnerImage = "ccs/inner@sha256:" + new string('b', 64),
        StandRoot = stand.Root,
        ProfilesRoot = stand.Profiles,
        ProjectRoot = stand.Project,
        SocketRoot = stand.Sockets,
        ClaudeBinaryPath = stand.ClaudeBinary,
        ClaudeBinarySha256 = binarySha ?? stand.ClaudeBinarySha256,
        StubScriptPath = stand.StubScript,
        OpencodeConfigDir = stand.Config,
        OwnerUids = new Dictionary<string, int>(StringComparer.Ordinal)
        {
            [Owner] = 1001,
            ["alice"] = 1001,
            ["bob"] = 1002,
        },
        StopTimeout = stopTimeout ?? TimeSpan.FromMilliseconds(100),
        StartTimeout = TimeSpan.FromSeconds(5),
        HandshakeTimeout = TimeSpan.FromSeconds(2),
    };

    // Кадровые тесты проверяют обработку кадров моста, а не дефолт маркера заглушки. Маркер
    // закреплён явно (контейнерный путь): мутация дефолта StubMarker их не красит — её ловит
    // ровно фокусный ПроверкаОтправителя_ШтатныйЗапускЗаглушки_Допускается. Иначе смена дефолта
    // роняла бы кадровые тесты по чужой причине (отказ пиру на входе, до разбора кадров).
    private static SplitHostOptions FrameOptions(SplitHostTestStand stand) =>
        Options(stand) with { StubMarker = SplitMountPolicy.StubContainerPath };

    // Штатный запуск заглушки в контейнере (RP-2A1): файл примонтирован к /opt/launch
    // (SplitMountPolicy.StubContainerPath) и исполняется node — имени split-claude-stub.mjs
    // в командной строке нет вовсе. Маркер проверки отправителя — контейнерный путь.
    private static SplitPeerIdentity OwnerPeer() =>
        new(1001, Environment.ProcessId, 1, "opencode", "/usr/bin/node /opt/launch");

    // Пир с произвольной командной строкой: тот же uid и родитель, различается только argv.
    private static SplitPeerIdentity PeerWithCommandLine(string commandLine) =>
        new(1001, Environment.ProcessId, 1, "opencode", commandLine);

    // ------------------------------------------------------------------ кадры моста

    [Fact]
    public async Task КадрыЗаглушки_ТолькоСтдинИEof()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var innerFactory = new FakeSplitInnerFactory();
        var peers = new FakePeerReader(OwnerPeer());
        var manager = new SplitHostManager(FrameOptions(stand), docker, innerFactory, peers);

        await using var session = await manager.StartAsync(Request());
        var plan = manager.ActivePlan(session.SessionKey)!;
        var inner = innerFactory.Processes.Single();

        using var client = await ConnectAsync(plan.SocketPath);
        await SendHandshakeAsync(client, plan.Nonce);
        await SendFrameAsync(client, SplitBridgeChannel.Stdin, "hello");

        var stdin = new byte[5];
        await inner.StdinReader.ReadExactlyAsync(stdin, CancellationToken.None).AsTask().WaitAsync(TimeSpan.FromSeconds(2));
        Encoding.UTF8.GetString(stdin).Should().Be("hello");

        // Конец ввода — клиент закрыл stdin: внутренний процесс видит EOF.
        await SendFrameAsync(client, SplitBridgeChannel.StdinEof);
        var probe = new byte[1];
        var end = await inner.StdinReader.ReadAsync(probe, CancellationToken.None).AsTask().WaitAsync(TimeSpan.FromSeconds(2));
        end.Should().Be(0, "EOF заглушки доходит до stdin внутреннего процесса");

        // Вывод внутреннего процесса возвращается кадром stdout, а не сырыми байтами.
        await inner.StdoutWriter.WriteAsync(Encoding.UTF8.GetBytes("world"));
        await inner.StdoutWriter.FlushAsync();
        var reader = new FrameReader(client);
        var stdout = await reader.ReadAsync(TimeSpan.FromSeconds(2));
        stdout.Channel.Should().Be(SplitBridgeChannel.Stdout);
        Encoding.UTF8.GetString(stdout.Payload.ToArray()).Should().Be("world");

        // Выход внутреннего процесса — кадр exit с кодом.
        inner.CompleteExit(0);
        var exit = await reader.ReadAsync(TimeSpan.FromSeconds(2));
        exit.Channel.Should().Be(SplitBridgeChannel.Exit);
        Encoding.UTF8.GetString(exit.Payload.ToArray()).Should().Contain("\"code\":0");
    }

    [Fact]
    public async Task КадрНеИзСтдина_ДопускЗакрыт()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var innerFactory = new FakeSplitInnerFactory();
        var logs = new ConcurrentQueue<string>();
        var manager = new SplitHostManager(
            FrameOptions(stand), docker, innerFactory, new FakePeerReader(OwnerPeer()), logs.Enqueue);

        await using var session = await manager.StartAsync(Request());
        var plan = manager.ActivePlan(session.SessionKey)!;
        var inner = innerFactory.Processes.Single();

        using var client = await ConnectAsync(plan.SocketPath);
        await SendHandshakeAsync(client, plan.Nonce);
        // Канал stdout наружу не разрешён (SplitBridgeOps.OuterDenied): содержимое не применяется.
        await SendFrameAsync(client, SplitBridgeChannel.Stdout, "чужой кадр");

        await WaitUntilAsync(() => logs.Any(l => l.Contains("категория frame")), TimeSpan.FromSeconds(2));
        await AssertNothingReachedInnerAsync(inner);
    }

    // ------------------------------------------------------------------ раскладка маунтов (OC-2A1)

    [Fact]
    public void Маунты_РовноТаблица()
    {
        // Тома в argv каждой роли — ровно SplitMountPolicy.AllowedMounts(role, ctx, ownerId):
        // таблица — единственный источник, менеджер ничего не добавляет и не теряет.
        using var stand = new SplitHostTestStand();
        var manager = new SplitHostManager(
            Options(stand), new FakeSplitDocker(), new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));
        var plan = manager.BuildPlan(Request());

        foreach (var role in new[] { SplitHostRole.Outer, SplitHostRole.Inner })
        {
            var expected = SplitMountPolicy.AllowedMounts(role, plan.Mounts, plan.OwnerId);
            var actual = SplitArgs.Volumes(manager.BuildDockerRunArgs(role, plan));
            actual.Should().BeEquivalentTo(expected,
                $"набор томов роли {role} — ровно таблица AllowedMounts (OC-2A1)");
        }
    }

    [Fact]
    public void РазборТома_ОбвязкаРазбираетКакПродакшен()
    {
        // Кан.7 RP-2A1e: обвязка зовёт разбор продакшена (SplitMountPolicy.TryParseVolumeHost/
        // Tail), а не свою эвристику. Трудные формы прежде разбирались LastIndexOf(":/") и
        // расходились: «a:/x:ro» эвристика резала на «a» + «/x» и теряла отказ, а продакшен
        // читает эту строку как диск-префикс «a:/x» с хвостом «ro» — контейнерного пути нет.

        // Диск-префикс с режимом без контейнерного пути — отказ продакшена, а не тихий маунт:
        // границей становится «:» перед режимом, хвост «ro» не абсолютен («a:/x:ro»).
        var act = () => SplitArgs.Volumes(["-v", "a:/x:ro"]);
        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*контейнерный путь «ro»*",
                "границу держит первое двоеточие после диск-префикса — как в политике");

        // Двоеточие внутри хостовой части: граница — ПЕРВОЕ двоеточие после диск-префикса,
        // поэтому хвост «b:/work:ro» не контейнерный путь — отказ fail-closed, а не разбор
        // по последнему «:/» (кан.4 RP-2A1e). Обвязка обязана дать тот же отказ.
        var act2 = () => SplitArgs.Volumes(["-v", @"C:\stand\a:b:/work:ro"]);
        act2.Should().Throw<InvalidOperationException>()
            .WithMessage("*контейнерный путь «b:/work»*",
                "внутри токена не режем: граница хоста/контейнера — первое двоеточие после диск-префикса");
    }

    [Fact]
    public void ВнутреннийClaude_ИзКопииСтенда()
    {
        // У9: внутренняя роль исполняет сверенную по SHA-256 копию бинарника из корня стенда,
        // примонтированную к /opt/claude (SplitMountPolicy.ClaudeContainerPath), а не «claude»
        // из PATH образа: путь в argv docker exec — ровно /opt/claude. Мутация
        // SplitHostOptions.InnerCommand → "claude" красит ровно этот тест — до него возврат
        // имени из PATH не краснил ничего (bd2ce99b п.1).
        using var stand = new SplitHostTestStand();
        var manager = new SplitHostManager(
            Options(stand), new FakeSplitDocker(), new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));
        var request = Request();
        var plan = manager.BuildPlan(request);

        var exec = manager.BuildInnerExecArgs(plan, request.Launch);
        var container = exec.ToList().IndexOf(plan.InnerName);
        container.Should().BeGreaterThan(0, "argv exec несёт имя внутреннего контейнера");

        exec[container + 1].Should().Be("/opt/claude",
            "исполняется копия бинарника, примонтированная к /opt/claude, а не бинарник образа из PATH");
        exec.Skip(container + 2).Should().Equal(ReferenceArgs,
            "аргументы хода идут после пути бинарника");
    }

    [Fact]
    public async Task ВнутреннийClaude_ArgvДоставленВStartInner()
    {
        // Кан.6 RP-2A1e: утверждение собранного argv не доказывало, что до StartInnerAsync
        // (SplitHostManager.cs:653 → :665 → :433) дошёл именно он — фейковая фабрика молча
        // принимала любой набор. Здесь argv пишет сама фабрика, а ожидание строится из данных
        // запроса (окружение хода, имя контейнера, ReferenceArgs), а не из BuildInnerExecArgs:
        // сдвиг argv на элемент по пути доставки красит этот тест.
        using var stand = new SplitHostTestStand();
        var innerFactory = new FakeSplitInnerFactory();
        var manager = new SplitHostManager(
            Options(stand), new FakeSplitDocker(), innerFactory, new FakePeerReader(OwnerPeer()));
        var request = Request();

        await using var session = await manager.StartAsync(request);

        var plan = manager.ActivePlan(session.SessionKey)!;
        var delivered = innerFactory.StartedArgs.Should().ContainSingle(
            "внутренний процесс пары поднимается ровно один раз").Subject;

        var expected = new List<string> { "exec", "-i", "-w", SplitMountPolicy.ProfileContainerPath };
        foreach (var (key, value) in SplitLaunchPolicy.BuildEnv(Env()))
            expected.AddRange(["-e", $"{key}={value}"]);
        expected.Add(plan.InnerName);
        expected.Add("/opt/claude");
        expected.AddRange(ReferenceArgs);

        delivered.Should().Equal(expected,
            "в StartInnerAsync ушёл ровно собранный argv exec: исполняется копия бинарника из корня стенда (/opt/claude), а не «claude» из PATH образа");
        delivered.Should().Equal(manager.BuildInnerExecArgs(plan, request.Launch),
            "доставка не пересобирает argv: точка сборки одна (BuildInnerExecArgs)");
    }

    [Fact]
    public async Task МаунтМимоТаблицы_Отказ()
    {
        // Том, которого нет в таблице роли (хоть и внутри корня стенда), — отказ ДО запуска:
        // политика сверяет собранный набор с таблицей, а не только легальность пути.
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var manager = new SplitHostManager(
            Options(stand), docker, new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));
        manager.DockerFlagMutator = (_, flags) => [.. flags, "-v", $"{stand.Root}/scratch:/scratch"];

        var act = async () => await manager.StartAsync(Request());

        (await act.Should().ThrowAsync<SplitHostRefusedException>())
            .Which.Message.Should().Contain("не из таблицы");
        docker.RunCount.Should().Be(0, "лишний том — ноль запусков по двойнику");
    }

    [Fact]
    public async Task БинарникЧужой_Отказ()
    {
        // У9: перед docker run SHA-256 копии в корне стенда сверяется с SplitHostOptions.
        // Другой файл (подменённое содержимое) и отсутствие файла — отказ и ноль запусков.
        using var stand = new SplitHostTestStand();
        var expected = stand.ClaudeBinarySha256;

        File.WriteAllText(stand.ClaudeBinary, "подменённая копия бинарника");
        var docker = new FakeSplitDocker();
        var tampered = new SplitHostManager(
            Options(stand, binarySha: expected), docker, new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));

        var act = async () => await tampered.StartAsync(Request());
        (await act.Should().ThrowAsync<SplitHostRefusedException>())
            .Which.Message.Should().Contain("SHA-256");
        docker.RunCount.Should().Be(0, "подменённая копия — ноль запусков по двойнику");

        File.Delete(stand.ClaudeBinary);
        var missing = new SplitHostManager(
            Options(stand, binarySha: expected), docker, new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));

        var actMissing = async () => await missing.StartAsync(Request());
        (await actMissing.Should().ThrowAsync<SplitHostRefusedException>())
            .Which.Message.Should().Contain("не читается");
        docker.RunCount.Should().Be(0, "отсутствие копии — ноль запусков по двойнику");
    }

    // ------------------------------------------------------------------ проверка отправителя

    [Fact]
    public void ПроверкаОтправителя_ШтатныйЗапускЗаглушки_Допускается()
    {
        // Блокер RP-2A1: в контейнере заглушка живёт только как /opt/launch
        // (SplitMountPolicy.StubContainerPath), и штатный запуск — «/opt/launch» или
        // «node /opt/launch» — имени split-claude-stub.mjs не содержит вовсе. Маркер проверки
        // отправителя обязан совпадать с контейнерным путём; иначе легитимная заглушка
        // отбивается категорией image, и пара не поднимается (тесты этого не видели, потому что
        // подавали синтетическую командную строку с именем файла из корня стенда).
        using var stand = new SplitHostTestStand();
        var manager = new SplitHostManager(
            Options(stand), new FakeSplitDocker(), new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));
        var plan = manager.BuildPlan(Request());

        // Штатный запуск: node исполняет заглушку по закреплённому в контейнере пути.
        manager.CheckPeer(OwnerPeer(), plan).Should().BeNull(
            "штатная заглушка по /opt/launch — легитимный пир: маркер совпадает с контейнерным путём");
        // Прямой запуск: файл исполняется сам, без интерпретатора.
        manager.CheckPeer(PeerWithCommandLine("/opt/launch"), plan).Should().BeNull(
            "прямой запуск /opt/launch — тоже штатный образ заглушки");

        // Имя файла из корня стенда в контейнере не встречается: такой пир — не заглушка.
        // Возврат «image» здесь пинит, что маркер — именно контейнерный путь, а не имя файла.
        manager.CheckPeer(PeerWithCommandLine("/usr/bin/node split-claude-stub.mjs"), plan)
            .Should().Be("image", "имя файла в корне стенда не совпадает с контейнерным маркером заглушки");
    }

    [Fact]
    public async Task ИнструментТогоКонтейнера_Отказ()
    {
        // uid владельца верный, но родитель — не главный процесс OpenCode, а инструмент.
        using var stand = new SplitHostTestStand();
        var logs = new ConcurrentQueue<string>();
        var factory = new FakeSplitInnerFactory();
        var peers = new FakePeerReader(new SplitPeerIdentity(
            1001, Environment.ProcessId, 1, "bash", "/usr/bin/node /opt/launch"));
        var manager = new SplitHostManager(Options(stand), new FakeSplitDocker(), factory, peers, logs.Enqueue);

        await using var session = await manager.StartAsync(Request());
        var plan = manager.ActivePlan(session.SessionKey)!;

        using var client = await ConnectAsync(plan.SocketPath);
        await SendHandshakeAsync(client, plan.Nonce);

        await WaitUntilAsync(() => logs.Any(l => l.Contains("категория parent")), TimeSpan.FromSeconds(2));
        await AssertNothingReachedInnerAsync(factory.Processes.Single());
    }

    [Fact]
    public async Task ЧужойВладелец_Отказ()
    {
        using var stand = new SplitHostTestStand();
        var logs = new ConcurrentQueue<string>();
        var factory = new FakeSplitInnerFactory();
        var peers = new FakePeerReader(new SplitPeerIdentity(
            1002, Environment.ProcessId, 1, "opencode", "/usr/bin/node /opt/launch"));
        var manager = new SplitHostManager(Options(stand), new FakeSplitDocker(), factory, peers, logs.Enqueue);

        await using var session = await manager.StartAsync(Request());
        var plan = manager.ActivePlan(session.SessionKey)!;

        using var client = await ConnectAsync(plan.SocketPath);
        await SendHandshakeAsync(client, plan.Nonce);

        await WaitUntilAsync(() => logs.Any(l => l.Contains("категория uid")), TimeSpan.FromSeconds(2));
        await AssertNothingReachedInnerAsync(factory.Processes.Single());
    }

    [Fact]
    public async Task НезаявленнаяПопытка_ДопускЗакрыт()
    {
        using var stand = new SplitHostTestStand();
        var logs = new ConcurrentQueue<string>();
        var peers = new FakePeerReader(null);
        var manager = new SplitHostManager(Options(stand), new FakeSplitDocker(), new FakeSplitInnerFactory(), peers, logs.Enqueue);

        await using var session = await manager.StartAsync(Request());
        var plan = manager.ActivePlan(session.SessionKey)!;

        using var client = await ConnectAsync(plan.SocketPath);
        await SendHandshakeAsync(client, plan.Nonce);

        await WaitUntilAsync(() => logs.Any(l => l.Contains("категория unknown")), TimeSpan.FromSeconds(2));
    }

    [Fact]
    public void ОтказОтправителя_ВЖурналеНетАдресовИПутей()
    {
        using var stand = new SplitHostTestStand();
        var logs = new List<string>();
        var manager = new SplitHostManager(
            Options(stand), new FakeSplitDocker(), new FakeSplitInnerFactory(),
            new FakePeerReader(null), logs.Add);

        manager.LogRefusal("uid");

        logs.Should().ContainSingle();
        var entry = logs[0];
        entry.Should().NotContain(stand.Root);
        entry.Should().NotContain("127.0.0.1");
        entry.Should().NotContain("unix:");
        entry.Should().NotContain("/", "в записи — категория без адреса и путей");
    }

    [Fact]
    public async Task ПовторNonce_Отказ()
    {
        using var stand = new SplitHostTestStand();
        var manager = new SplitHostManager(
            Options(stand), new FakeSplitDocker(), new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));
        await using var session = await manager.StartAsync(Request());
        var plan = manager.ActivePlan(session.SessionKey)!;

        manager.TryUseNonce(session.SessionKey, plan.Nonce).Should().BeTrue("первое предъявление допускает");
        manager.TryUseNonce(session.SessionKey, plan.Nonce).Should().BeFalse("nonce одноразовый");
        manager.TryUseNonce(session.SessionKey, new string('0', 32)).Should().BeFalse("чужой nonce — отказ");
    }

    // ------------------------------------------------------------------ конкурентность и жизнь

    [Fact]
    public async Task OwnersRace_РазныеКонтейнерыСокетыПрофилиИОтказЧужому()
    {
        using var stand = new SplitHostTestStand();
        var dockerA = new FakeSplitDocker();
        var dockerB = new FakeSplitDocker();
        var factoryA = new FakeSplitInnerFactory();
        var factoryB = new FakeSplitInnerFactory();
        var logsA = new ConcurrentQueue<string>();
        // К сокету А подключается пир с uid владельца Б — тот же сокет, чужой владелец.
        var peersA = new FakePeerReader(new SplitPeerIdentity(
            1002, Environment.ProcessId, 1, "opencode", "/usr/bin/node /opt/launch"));
        var managerA = new SplitHostManager(Options(stand), dockerA, factoryA, peersA, logsA.Enqueue);
        var managerB = new SplitHostManager(Options(stand), dockerB, factoryB, new FakePeerReader(OwnerPeerWithUid(1002, "bob")));

        // Барьер: оба владельца стартуют одновременно, имена чатов одинаковые.
        var barrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var startA = Task.Run(async () => { await barrier.Task; return await managerA.StartAsync(Request("alice")); });
        var startB = Task.Run(async () => { await barrier.Task; return await managerB.StartAsync(Request("bob")); });
        barrier.SetResult();
        var started = await Task.WhenAll(startA, startB);
        var sessionA = started[0];
        var sessionB = started[1];

        var planA = managerA.ActivePlan(sessionA.SessionKey)!;
        var planB = managerB.ActivePlan(sessionB.SessionKey)!;
        planA.OuterName.Should().NotBe(planB.OuterName, "контейнеры разных владельцев не схлопываются");
        planA.InnerName.Should().NotBe(planB.InnerName);
        planA.SocketPath.Should().NotBe(planB.SocketPath, "сокет на сессию у каждого владельца свой");
        planA.ProfileDir.Should().NotBe(planB.ProfileDir, "профиль — только свой (У13)");
        planA.Uid.Should().Be(1001);
        planB.Uid.Should().Be(1002);

        // Подключение Б к сокету А — отказ: сверка владельца обязательна (мутация M2A0-R).
        using (var intruder = await ConnectAsync(planA.SocketPath))
        {
            await SendHandshakeAsync(intruder, planA.Nonce);
            await WaitUntilAsync(() => logsA.Any(l => l.Contains("категория uid")), TimeSpan.FromSeconds(2));
        }
        await AssertNothingReachedInnerAsync(factoryA.Processes.Single());

        await sessionA.DisposeAsync();
        await sessionB.DisposeAsync();
        dockerA.Containers.Should().BeEmpty();
        dockerB.Containers.Should().BeEmpty();
    }

    [Fact]
    public async Task ПослеСтопаУдаленияСмерти_Пусто()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var factory = new FakeSplitInnerFactory();
        var manager = new SplitHostManager(Options(stand), docker, factory, new FakePeerReader(OwnerPeer()));

        var first = await manager.StartAsync(Request("alice"));
        var second = await manager.StartAsync(Request("bob"));
        docker.Containers.Should().HaveCount(4, "две пары — четыре контейнера");

        // Stop первой пары: её контейнеры и процесс сняты, вторая жива.
        await first.StopAsync("стоп");
        docker.Containers.Should().HaveCount(2);
        factory.AliveCount.Should().Be(1);

        // Смерть родителя второй пары: уборщик гасит её контейнеры по метке мёртвого владельца.
        var sweeper = new SplitOrphanSweeper(Options(stand), new FakeSplitInventory(docker), _ => false);
        await sweeper.SweepAsync();

        docker.Containers.Should().BeEmpty();
        // Второй процесс не гасился уборщиком (тот снимает контейнеры, процесс умирает с docker exec);
        // добиваем пару штатным Stop и проверяем, что живых процессов не осталось.
        await second.StopAsync("стоп");
        factory.AliveCount.Should().Be(0, "после Stop, смерти родителя и уборки не остаётся процессов пары");
    }

    [Fact]
    public async Task СтопИОсвобождение_ИдемпотентныПараллельно()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var manager = new SplitHostManager(Options(stand), docker, new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));
        var session = await manager.StartAsync(Request());

        var stops = Enumerable.Range(0, 4).Select(i => session.StopAsync($"стоп-{i}")).ToArray();
        await Task.WhenAll(stops);
        await session.DisposeAsync();
        await session.StopAsync("ещё раз");

        // Гашение контейнеров — ровно по одному разу на контейнер, без повторов.
        docker.Calls.Count(c => c.Count > 1 && c[0] == "rm").Should().Be(2);
        docker.Containers.Should().BeEmpty();
    }

    [Fact]
    public async Task ОтменаВоВремяСтарта_ГаситПоднятоеИБросаетОтмену()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var innerFactory = new FakeSplitInnerFactory { StartDelay = TimeSpan.FromSeconds(5) };
        var manager = new SplitHostManager(Options(stand), docker, innerFactory, new FakePeerReader(OwnerPeer()));

        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(80));
        var act = async () => await manager.StartAsync(Request(), cts.Token);

        await act.Should().ThrowAsync<OperationCanceledException>();
        docker.Containers.Should().BeEmpty("отмена во время старта гасит уже поднятые контейнеры");
        docker.Calls.Count(c => c.Count > 1 && c[0] == "rm").Should().Be(2);
    }

    [Fact]
    public async Task ГонкаСтопаСоСтартом_НеОставляетПогашеннуюСессию()
    {
        // Блокер RP-2A0: Stop mid-start не должен проскочить до записи _sessions. Несколько
        // итераций на барьере: Start входит в ключевой замок и инкрементирует поколение, затем
        // висит на медленном docker run (RunDelay) — Stop приходит ровно в середине старта.
        for (var iteration = 0; iteration < 3; iteration++)
        {
            using var stand = new SplitHostTestStand();
            var docker = new FakeSplitDocker { RunDelay = TimeSpan.FromMilliseconds(150) };
            var factory = new FakeSplitInnerFactory();
            var manager = new SplitHostManager(Options(stand), docker, factory, new FakePeerReader(OwnerPeer()));
            var key = Request().SessionKey;

            var startTask = Task.Run(() => manager.StartAsync(Request()));
            await WaitUntilAsync(() => manager.CurrentGeneration(key) == 1, TimeSpan.FromSeconds(2));
            var stopTask = manager.TryStopGenerationAsync(key, 1);

            await Task.WhenAll(startTask, stopTask);
            var session = await startTask;
            (await stopTask).Should().BeTrue("поколение текущее — Stop принят");

            // Исход гонки: пара поднялась и погашена целиком, мёртвой сессии в реестре нет.
            manager.ActivePlan(key).Should().BeNull("погашенная сессия не занимает ключ");
            docker.Containers.Should().BeEmpty("Stop mid-start не оставляет контейнеров-сирот");
            factory.AliveCount.Should().Be(0, "Stop mid-start не оставляет процессов пары");
            await session.DisposeAsync();

            // Повторный старт того же ключа проходит: ключ не занят «уже запущена».
            await using var again = await manager.StartAsync(Request());
            again.SessionKey.Should().Be(key);
            await again.StopAsync("стоп");
            docker.Containers.Should().BeEmpty();
            factory.AliveCount.Should().Be(0);
        }
    }

    [Fact]
    public async Task КлючСессии_ФорматПроверяетсяПриПолучении()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var manager = new SplitHostManager(Options(stand), docker, new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));

        string[] badKeys =
        [
            "owner",                          // нет разделителя
            "owner/not-a-uuid",               // сессия не UUID
            "owner/00000000-0000-0000-0000-000000000000", // Guid.Empty
            "owner/" + SessionUuid + "/tail", // два разделителя
            "a/../" + SessionUuid,            // нестрогий владелец
        ];
        foreach (var key in badKeys)
        {
            var request = new SplitHostRequest(Owner, key, new SplitLaunchRequest(ReferenceArgs, null, Env()));
            var act = async () => await manager.StartAsync(request);
            await act.Should().ThrowAsync<SplitHostRefusedException>($"ключ «{key}» не в форме владелец/сессия");
        }
        docker.Calls.Should().BeEmpty("отказ по ключу — ноль запусков");
    }

    [Fact]
    public async Task StopУстаревшимПоколением_ТекущаяПараНеТронута()
    {
        using var stand = new SplitHostTestStand();
        var docker = new FakeSplitDocker();
        var manager = new SplitHostManager(Options(stand), docker, new FakeSplitInnerFactory(), new FakePeerReader(OwnerPeer()));

        var first = await manager.StartAsync(Request());
        var generation1 = manager.CurrentGeneration(first.SessionKey);
        await first.StopAsync("стоп");
        var second = await manager.StartAsync(Request());
        var generation2 = manager.CurrentGeneration(second.SessionKey);
        generation2.Should().BeGreaterThan(generation1);

        (await manager.TryStopGenerationAsync(second.SessionKey, generation1)).Should().BeFalse("поколение устарело");
        docker.Containers.Should().HaveCount(2, "текущая пара не тронута устаревшим Stop");

        await second.StopAsync("стоп");
        docker.Containers.Should().BeEmpty();
    }

    // ------------------------------------------------------------------ двойники и помощники

    private static SplitPeerIdentity OwnerPeerWithUid(int uid, string owner) =>
        new(uid, Environment.ProcessId, 1, "opencode", $"/usr/bin/node /opt/launch {owner}");

    private static async Task<Socket> ConnectAsync(string socketPath)
    {
        var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        await socket.ConnectAsync(new UnixDomainSocketEndPoint(socketPath));
        return socket;
    }

    private static Task SendHandshakeAsync(Socket socket, string nonce) =>
        socket.SendAsync((ReadOnlyMemory<byte>)Encoding.ASCII.GetBytes($"CCS-SPLIT/1 {nonce}\n"), SocketFlags.None).AsTask();

    private static Task SendFrameAsync(Socket socket, SplitBridgeChannel channel, string payload = "") =>
        socket.SendAsync(
            (ReadOnlyMemory<byte>)SplitBridgeProtocol.Encode(channel, 1, Encoding.UTF8.GetBytes(payload)),
            SocketFlags.None).AsTask();

    private static async Task WaitUntilAsync(Func<bool> condition, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            if (condition()) return;
            await Task.Delay(20);
        }
        throw new TimeoutException("условие не выполнилось за отведённое время");
    }

    // Отказ отправителя — до разбора кадров: во внутренний процесс не дошло ни байта и EOF тоже
    // не было (закрытие подали бы как оправданный конец ввода).
    private static async Task AssertNothingReachedInnerAsync(FakeSplitInnerProcess inner)
    {
        using var cts = new CancellationTokenSource(200);
        var probe = new byte[1];
        var act = async () => await inner.StdinReader.ReadAsync(probe, cts.Token);
        await act.Should().ThrowAsync<OperationCanceledException>(
            "отказанному пиру нечего передавать внутреннему процессу");
    }
}

/// <summary>
/// Стенд теста: временный корень, внутри профили, проекты, сокеты и артефакты пары (копия
/// бинарника Claude, заглушка наружной стороны, конфиг OpenCode).
/// </summary>
internal sealed class SplitHostTestStand : IDisposable
{
    public SplitHostTestStand()
    {
        Base = Path.Combine(Path.GetTempPath(), "ccs-split-" + Guid.NewGuid().ToString("N"));
        Root = Path.Combine(Base, "stand");
        Profiles = Path.Combine(Root, "profiles");
        Project = Path.Combine(Root, "projects", "chat");
        Sockets = Path.Combine(Root, "sockets");
        Bin = Path.Combine(Root, "bin");
        ClaudeBinary = Path.Combine(Bin, "claude");
        StubScript = Path.Combine(Bin, "split-claude-stub.mjs");
        Config = Path.Combine(Root, "config", "opencode");
        Directory.CreateDirectory(Profiles);
        Directory.CreateDirectory(Project);
        Directory.CreateDirectory(Sockets);
        Directory.CreateDirectory(Bin);
        Directory.CreateDirectory(Config);
        File.WriteAllText(ClaudeBinary, "#!/bin/sh\necho claude-copy\n");
        File.WriteAllText(StubScript, "// заглушка claude наружной стороны\n");
    }

    public string Base { get; }
    public string Root { get; }
    public string Profiles { get; }
    public string Project { get; }
    public string Sockets { get; }
    public string Bin { get; }
    public string ClaudeBinary { get; }
    public string StubScript { get; }
    public string Config { get; }

    /// <summary>SHA-256 текущего содержимого копии бинарника — эталон сверки в тестах.</summary>
    public string ClaudeBinarySha256 =>
        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(ClaudeBinary))).ToLowerInvariant();

    public void Dispose()
    {
        try { Directory.Delete(Base, recursive: true); } catch { /* временный каталог */ }
    }
}

/// <summary>Разбор томов из argv docker run: спецификатор <c>host:container[:ro|:rw]</c>.</summary>
internal static class SplitArgs
{
    public static List<SplitMount> Volumes(IReadOnlyList<string> args)
    {
        var mounts = new List<SplitMount>();
        for (var i = 0; i + 1 < args.Count; i++)
            if (args[i] is "-v" or "--volume")
                mounts.Add(ParseVolume(args[i + 1]));
        return mounts;
    }

    private static SplitMount ParseVolume(string spec)
    {
        // Разбор — тот же, что в продакшене (SplitMountPolicy.TryParseVolumeHost/Tail), а не
        // своя эвристика: обвязка сверяет маунты другим разбором — это и было расхождением
        // кан.7 RP-2A1e (LastIndexOf(":/") против первого двоеточия после диск-префикса).
        // Спецификаторы здесь собираются менеджером, поэтому отказ разбора — ошибка обвязки.
        if (SplitMountPolicy.TryParseVolumeHost(spec, out var host, out var tail) is { } hostRefusal)
            throw new InvalidOperationException($"тестовый разбор тома: {hostRefusal}");
        if (SplitMountPolicy.TryParseVolumeTail(spec, tail, out var containerPath, out var readOnly) is { } tailRefusal)
            throw new InvalidOperationException($"тестовый разбор тома: {tailRefusal}");
        return new SplitMount(host, containerPath, readOnly);
    }
}

/// <summary>Двойник docker: запоминает вызовы и реестр контейнеров пары.</summary>
internal sealed class FakeSplitDocker : ISplitDocker
{
    private readonly object _gate = new();

    public List<IReadOnlyList<string>> Calls { get; } = [];

    public Dictionary<string, (int OwnerPid, string Instance, string Session)> Containers { get; } =
        new(StringComparer.Ordinal);

    public int RunCount { get; private set; }

    public TimeSpan? RunDelay { get; set; }

    public async Task<SplitDockerResult> RunAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            Calls.Add(args.ToArray());
            if (args.Count > 0 && args[0] == "run") RunCount++;
        }

        if (args.Count == 0) return new SplitDockerResult(2, "", "пустой argv");
        if (args[0] == "run")
        {
            if (RunDelay is { } delay) await Task.Delay(delay, cancellationToken);
            var name = ValueAfter(args, "--name") ?? "";
            var ownerPid = int.TryParse(ValueAfter(args, "--label", "ccs.split.owner-pid="), out var pid) ? pid : 0;
            var instance = ValueAfter(args, "--label", "ccs.split.instance=") ?? "";
            var session = ValueAfter(args, "--label", "ccs.split.session=") ?? "";
            lock (_gate) Containers[name] = (ownerPid, instance, session);
            return new SplitDockerResult(0, name, "");
        }

        if (args[0] is "rm" or "stop")
        {
            var name = args[^1];
            lock (_gate) Containers.Remove(name);
            return new SplitDockerResult(0, name, "");
        }

        return new SplitDockerResult(0, "", "");
    }

    // Значение после флага (или после --label с префиксом ключа).
    private static string? ValueAfter(IReadOnlyList<string> args, string flag, string? labelPrefix = null)
    {
        for (var i = 0; i + 1 < args.Count; i++)
        {
            if (args[i] != flag) continue;
            var value = args[i + 1];
            if (labelPrefix is null) return value;
            if (value.StartsWith(labelPrefix, StringComparison.Ordinal)) return value[labelPrefix.Length..];
        }
        return null;
    }
}

/// <summary>Двойник внутреннего процесса пары на каналах Pipe.</summary>
internal sealed class FakeSplitInnerProcess : ISplitInnerProcess
{
    private readonly Pipe _stdin = new();
    private readonly Pipe _stdout = new();
    private readonly Pipe _stderr = new();
    private readonly TaskCompletionSource<int> _exit = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public Stream Stdin => _stdin.Writer.AsStream();

    public Stream Stdout => _stdout.Reader.AsStream();

    public Stream Stderr => _stderr.Reader.AsStream();

    public Stream StdinReader => _stdin.Reader.AsStream();

    public Stream StdoutWriter => _stdout.Writer.AsStream();

    public Stream StderrWriter => _stderr.Writer.AsStream();

    public bool Exited => _exit.Task.IsCompleted;

    public async Task<int> WaitExitAsync(CancellationToken cancellationToken) =>
        await _exit.Task.WaitAsync(cancellationToken);

    public void Kill() => CompleteExit(137);

    public void CompleteExit(int code)
    {
        CompletePipe(_stdout.Writer);
        CompletePipe(_stderr.Writer);
        _exit.TrySetResult(code);
    }

    public ValueTask DisposeAsync()
    {
        CompletePipe(_stdin.Writer);
        CompletePipe(_stdout.Writer);
        CompletePipe(_stderr.Writer);
        return ValueTask.CompletedTask;
    }

    private static void CompletePipe(PipeWriter writer)
    {
        try { writer.Complete(); } catch { /* уже завершён */ }
    }
}

/// <summary>Двойник фабрики внутренних процессов: держит созданные процессы для проверок.</summary>
internal sealed class FakeSplitInnerFactory : ISplitInnerProcessFactory
{
    public List<FakeSplitInnerProcess> Processes { get; } = [];

    /// <summary>Argv, дошедший до <see cref="StartAsync"/>: снимок на каждый запуск.</summary>
    public List<IReadOnlyList<string>> StartedArgs { get; } = [];

    public TimeSpan? StartDelay { get; set; }

    public int AliveCount
    {
        get { lock (Processes) return Processes.Count(p => !p.Exited); }
    }

    public async Task<ISplitInnerProcess> StartAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        if (StartDelay is { } delay) await Task.Delay(delay, cancellationToken);
        var process = new FakeSplitInnerProcess();
        lock (Processes)
        {
            // Доставленный argv пишется снимком: тест утверждает его ПОСЛЕ запуска
            // (RP-2A1e канд.6) — пересборка рядом с утверждением того не докажет.
            StartedArgs.Add(args.ToArray());
            Processes.Add(process);
        }
        return process;
    }
}

/// <summary>Двойник проверки отправителя: заданная учётная запись пира.</summary>
internal sealed class FakePeerReader(SplitPeerIdentity? identity) : ISplitPeerReader
{
    public SplitPeerIdentity? Identity { get; set; } = identity;

    public SplitPeerIdentity? Read(Socket connection) => Identity;
}

/// <summary>Двойник инвентаря уборщика: контейнеры из реестра <see cref="FakeSplitDocker"/>.</summary>
internal sealed class FakeSplitInventory(FakeSplitDocker docker) : ISplitContainerInventory
{
    public Task<IReadOnlyList<SplitContainerInfo>> ListAsync(CancellationToken cancellationToken)
    {
        IReadOnlyList<SplitContainerInfo> list;
        list = docker.Containers
            .Select(kv => new SplitContainerInfo(kv.Key, kv.Value.OwnerPid, kv.Value.Instance, kv.Value.Session))
            .ToList();
        return Task.FromResult(list);
    }

    public async Task RemoveAsync(string name, CancellationToken cancellationToken) =>
        await docker.RunAsync(["rm", "-f", name], cancellationToken);
}

/// <summary>Чтение кадров моста из сокета с сохранением недочитанного хвоста.</summary>
internal sealed class FrameReader(Socket socket)
{
    private readonly List<byte> _pending = [];

    public async Task<SplitBridgeFrame> ReadAsync(TimeSpan timeout)
    {
        using var cts = new CancellationTokenSource(timeout);
        var chunk = new byte[4096];
        while (true)
        {
            var verdict = SplitBridgeProtocol.TryParseFrame(_pending.ToArray(), out var frame, out var consumed);
            if (verdict == SplitBridgeProtocol.Parse.Parsed)
            {
                _pending.RemoveRange(0, consumed);
                return frame;
            }
            if (verdict == SplitBridgeProtocol.Parse.Refused)
                throw new InvalidOperationException("битый кадр моста");

            var read = await socket.ReceiveAsync(chunk, SocketFlags.None, cts.Token);
            if (read == 0) throw new IOException("сокет закрыт до кадра");
            _pending.AddRange(chunk.AsSpan(0, read).ToArray());
        }
    }
}
