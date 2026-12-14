using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Execution;

// Менеджер пары контейнеров на сессию (OC-ISO, OC-2A0; раскладка Х подтверждена отчётом OC-1A
// и закреплена OC-2A1). Одна точка сборки argv обеих ролей: готовый набор флагов сверяется
// SplitMountPolicy.CheckDockerArgs, argv и окружение внутреннего Claude — SplitLaunchPolicy.Check,
// и всё это ДО первого процесса: отказ — SplitHostRefusedException и ноль запусков. Docker в этом
// шаге — двойник (интерфейсы ниже); реальные образы, корни и артефакты стенда — OC-2D.
//
// Доверие. Наружная сторона (заглушка claude в контейнере OpenCode) недоверенна: она шлёт в мост
// только кадры stdin и EOF (SplitBridgeOps), а к сокету сессии допускается лишь по учётным данным
// пира — uid контейнера владельца, родитель = главный процесс OpenCode, командная строка = заглушка
// и одноразовый nonce. Отказ — до разбора кадров; в журнал пишется категория без адресов и путей.
//
// Жизнь пары. StopAsync/DisposeAsync идемпотентны и безопасны параллельно (RP-1 п.11): после
// первого завершённого вызова пара погашена. У каждой сессии своё поколение: Stop устаревшим
// поколением не трогает текущую пару (поздний кадр после закрытия не применяется). Отмена во время
// StartAsync гасит поднятое и бросает OperationCanceledException.
//
// Старт и Stop по поколению идут под ОДНИМ ключевым замком (RP-2A0, блокер гонки): Stop mid-start
// не может проскочить между инкрементом поколения и записью _sessions, поэтому погашенная сессия
// в реестр не попадает, ключ освобождается, а уже записанная сессия гасится целиком. Пока идёт
// гашение, замок держится — повторный старт того же ключа ждёт конца уборки, а не видит мёртвую пару.

/// <summary>Итог одной docker-команды (двойник в тестах, docker CLI в бою).</summary>
internal readonly record struct SplitDockerResult(int Code, string StdOut, string StdErr);

/// <summary>Шов docker для менеджера пары: run/rm и прочие короткие команды.</summary>
internal interface ISplitDocker
{
    Task<SplitDockerResult> RunAsync(IReadOnlyList<string> args, CancellationToken cancellationToken);
}

/// <summary>Внутренний процесс Claude пары: stdio и жизненный цикл (docker exec -i в бою).</summary>
internal interface ISplitInnerProcess : IAsyncDisposable
{
    Stream Stdin { get; }
    Stream Stdout { get; }
    Stream Stderr { get; }
    Task<int> WaitExitAsync(CancellationToken cancellationToken);
    void Kill();
}

/// <summary>Шов запуска внутреннего процесса (двойник в тестах, docker exec в бою).</summary>
internal interface ISplitInnerProcessFactory
{
    Task<ISplitInnerProcess> StartAsync(IReadOnlyList<string> args, CancellationToken cancellationToken);
}

/// <summary>
/// Учётные данные пира Unix-сокета. <see cref="CommandLine"/> — сырой argv процесса-отправителя
/// (по нему проверяется образ заглушки), <see cref="ParentName"/> — имя родителя (главный процесс
/// OpenCode). null — аттестовать пира не удалось: допуск закрыт.
/// </summary>
internal sealed record SplitPeerIdentity(int Uid, int Pid, int ParentPid, string? ParentName, string? CommandLine);

/// <summary>Шов проверки отправителя: читает учётные данные подключившегося пира.</summary>
internal interface ISplitPeerReader
{
    SplitPeerIdentity? Read(Socket connection);
}

/// <summary>
/// Менеджер пары контейнеров на сессию. Реализует <see cref="ISplitHostLauncher"/>.
/// </summary>
public sealed class SplitHostManager : ISplitHostLauncher, IAsyncDisposable
{
    // Рукопожатие заглушки до кадров: «CCS-SPLIT/1 <nonce>\n», не длиннее этой границы.
    private const string HandshakePrefix = "CCS-SPLIT/1 ";
    private const int MaxHandshakeBytes = 80;

    // Потолок пути Unix-сокета: sun_path держит 108 байт вместе с завершающим NUL.
    private const int MaxSocketPathBytes = 100;

    private readonly SplitHostOptions _options;
    private readonly ISplitDocker _docker;
    private readonly ISplitInnerProcessFactory _innerFactory;
    private readonly ISplitPeerReader _peers;
    private readonly Action<string> _log;
    private readonly string _instanceId = Guid.NewGuid().ToString("N");
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _keyLocks = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SplitHostSession> _sessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, long> _generations = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, string> _unusedNonces = new(StringComparer.Ordinal);

    /// <summary>Боевая сборка: docker CLI и проверка пира по ядру (SO_PEERCRED и /proc).</summary>
    public SplitHostManager(SplitHostOptions options, Action<string>? log = null)
        : this(options, new DockerCliSplitRunner(), new DockerCliInnerFactory(), new UnixPeerReader(), log)
    {
    }

    // Шов для тестов: двойники docker, внутреннего процесса и проверки отправителя.
    internal SplitHostManager(
        SplitHostOptions options,
        ISplitDocker docker,
        ISplitInnerProcessFactory innerFactory,
        ISplitPeerReader peers,
        Action<string>? log = null)
    {
        _options = options;
        _docker = docker;
        _innerFactory = innerFactory;
        _peers = peers;
        _log = log ?? (_ => { });
    }

    /// <summary>
    /// Шов для теста стража argv (SplitHostArgsGuardTests): подменить собранный набор флагов
    /// одной роли ДО политики. По умолчанию — тождество; добавленный запрещённый флаг обязан
    /// дать отказ до первого процесса (0 запусков по двойнику).
    /// </summary>
    internal Func<SplitHostRole, List<string>, List<string>> DockerFlagMutator { get; set; } = (_, flags) => flags;

    /// <summary>План запущенной сессии (nonce, сокет, имена) — для тестов и уборки.</summary>
    internal SplitHostPlan? ActivePlan(string sessionKey) =>
        _sessions.TryGetValue(sessionKey, out var session) ? session.Plan : null;

    /// <inheritdoc />
    public async Task<ISplitHostSession> StartAsync(SplitHostRequest request, CancellationToken cancellationToken = default)
    {
        var plan = BuildPlan(request);

        // Блокировка по КЛЮЧУ сессии, а не по экземпляру менеджера: два владельца с одинаковыми
        // именами чатов идут параллельно (ключи разные), повторный старт того же ключа — отказ.
        var gate = _keyLocks.GetOrAdd(request.SessionKey, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_sessions.ContainsKey(request.SessionKey))
                throw new SplitHostRefusedException(
                    $"Сессия «{request.SessionKey}» уже запущена: пару на ключ поднимают один раз");

            var generation = _generations.AddOrUpdate(request.SessionKey, 1, (_, g) => g + 1);
            var session = new SplitHostSession(this, plan, request.Launch, generation);
            try
            {
                await session.StartAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // Отмена потребителя (RP-1 п.11): гасим поднятое и пробрасываем отмену как есть.
                await session.AbortAsync().ConfigureAwait(false);
                throw;
            }
            catch (SplitHostRefusedException)
            {
                await session.AbortAsync().ConfigureAwait(false);
                throw;
            }
            catch (Exception ex)
            {
                await session.AbortAsync().ConfigureAwait(false);
                throw new SplitHostRefusedException($"Пара сессии не поднялась: {ex.Message}");
            }

            _sessions[request.SessionKey] = session;
            _unusedNonces[request.SessionKey] = plan.Nonce;
            return session;
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// План пары для запроса — одна точка разбора ключа, проверки политик и канонизации путей.
    /// Чистая относительно ФС настолько, насколько её требует канонизация ссылок: процессов не
    /// запускает. Отказ — <see cref="SplitHostRefusedException"/>.
    /// </summary>
    internal SplitHostPlan BuildPlan(SplitHostRequest request)
    {
        var (ownerId, sessionId) = ParseSessionKey(request.SessionKey);

        if (!_options.OwnerUids.TryGetValue(ownerId, out var uid))
            throw new SplitHostRefusedException(
                $"Владелец «{ownerId}» не имеет uid контейнеров (SplitHostOptions.OwnerUids) — пара не собирается");

        // Политика запуска — ДО первого процесса (У1/У2): argv, окружение и файловые аргументы.
        if (SplitLaunchPolicy.Check(request.Launch) is { } launchRefusal)
            throw new SplitHostRefusedException(launchRefusal);

        EnsurePinnedImage(_options.OuterImage, "наружный");
        EnsurePinnedImage(_options.InnerImage, "внутренний");

        var stand = RealPath(_options.StandRoot, "StandRoot");
        var profiles = RealPath(_options.ProfilesRoot, "ProfilesRoot");
        var project = RealPath(_options.ProjectRoot, "ProjectRoot");
        var sockets = RealPath(_options.SocketRoot, "SocketRoot");
        EnsureStrictlyBelow(profiles, stand, "ProfilesRoot");
        EnsureStrictlyBelow(project, stand, "ProjectRoot");
        EnsureStrictlyBelow(sockets, stand, "SocketRoot");

        // Пути маунтов — канонические (реальные пути вместо связанных, RP-1 п.3): симлинк,
        // ведущий из корня стенда наружу, отвергается здесь, до docker run.
        var profileDir = RealPath(SafeJoin(profiles, ownerId), "профиль владельца");
        EnsureStrictlyBelow(profileDir, stand, "профиль владельца");

        // Каталог сокета — короткий якорь из хеша ключа: sun_path держит 108 байт, и полный
        // UUID в пути на длинном корне стенда не влезал. Имя по-прежнему строится из ключа.
        var socketDir = RealPath(
            SafeJoin(sockets, Path.Combine(ownerId, "s-" + HashKey(request.SessionKey))), "каталог сокета");
        EnsureStrictlyBelow(socketDir, stand, "каталог сокета");
        var socketPath = Path.Combine(socketDir, "bridge");
        if (Encoding.UTF8.GetByteCount(socketPath) > MaxSocketPathBytes)
            throw new SplitHostRefusedException(
                "Путь сокета сессии длиннее потолка Unix-сокета — сократите SplitHostOptions.SocketRoot");

        // Артефакты стенда (OC-2A1): копия бинарника Claude, заглушка наружной стороны и конфиг
        // OpenCode. Все три обязаны лежать СТРОГО внутри корня стенда (У9): файл из домашнего
        // каталога или боевого data/ в контейнер не поедет. Бинарник сверяется по SHA-256 до
        // docker run — контейнер исполняет ровно проверенную копию.
        var binary = RealPath(_options.ClaudeBinaryPath, "копия бинарника Claude");
        EnsureStrictlyBelow(binary, stand, "копия бинарника Claude");
        VerifyClaudeBinary(binary);
        var stub = RealPath(_options.StubScriptPath, "заглушка наружной стороны");
        EnsureStrictlyBelow(stub, stand, "заглушка наружной стороны");
        if (!File.Exists(stub))
            throw new SplitHostRefusedException(
                $"Заглушка наружной стороны «{stub}» не найдена — наружная роль не соберётся");
        var config = RealPath(_options.OpencodeConfigDir, "конфиг OpenCode");
        EnsureStrictlyBelow(config, stand, "конфиг OpenCode");
        if (!Directory.Exists(config))
            throw new SplitHostRefusedException(
                $"Каталог конфига OpenCode «{config}» не найден — наружная роль не соберётся");

        var context = new SplitMountContext(stand, profiles, project, socketDir, binary, stub, config);

        // Таблица ролей — единственный источник томов пары (OC-2A1); каждый маунт сверяется
        // CheckMount по КАНОНИЧЕСКОМУ пути (симлинк, выносящий путь из корня, отвергается здесь),
        // а в argv идёт путь таблицы: набор томов остаётся ровно таблицей.
        var outerMounts = CheckedMounts(SplitHostRole.Outer, context, ownerId);
        var innerMounts = CheckedMounts(SplitHostRole.Inner, context, ownerId);

        return new SplitHostPlan(
            ownerId, sessionId, request.SessionKey, uid,
            ContainerName(SplitHostRole.Outer, ownerId, sessionId),
            ContainerName(SplitHostRole.Inner, ownerId, sessionId),
            socketDir, socketPath,
            NewNonce(), context, outerMounts, innerMounts, profileDir);
    }

    // Копия бинарника Claude сверяется по SHA-256 до docker run (У9): другой файл или отсутствие
    // файла — отказ, а не запуск «чего нашлось». Значение сверки — SplitHostOptions.ClaudeBinarySha256.
    private void VerifyClaudeBinary(string path)
    {
        var expected = _options.ClaudeBinarySha256?.Trim().ToLowerInvariant() ?? "";
        if (expected.Length != 64 || !expected.All(Uri.IsHexDigit))
            throw new SplitHostRefusedException(
                "SHA-256 копии бинарника Claude не задана (SplitHostOptions.ClaudeBinarySha256 — 64 hex)");

        string actual;
        try
        {
            using var stream = File.OpenRead(path);
            actual = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            throw new SplitHostRefusedException(
                $"Копия бинарника Claude «{path}» не читается — внутренняя роль не запустится (У9)");
        }

        if (!string.Equals(actual, expected, StringComparison.Ordinal))
            throw new SplitHostRefusedException(
                "SHA-256 копии бинарника Claude не совпадает с SplitHostOptions.ClaudeBinarySha256 (У9): запуск копии из корня стенда запрещён");
    }

    /// <summary>
    /// Полный argv docker run роли — ОДНА точка сборки. Набор флагов (без «run -d», образа и
    /// команды) сверяется <see cref="SplitMountPolicy.CheckDockerArgs"/>. Изоляция задаётся
    /// конфигурацией: сеть только none, возможности сняты, новых привилегий нет, пользователь —
    /// владелец; портов, --add-host, --restart и сокета docker в наборе нет.
    /// </summary>
    internal IReadOnlyList<string> BuildDockerRunArgs(SplitHostRole role, SplitHostPlan plan)
    {
        IReadOnlyList<SplitMount> mounts = role == SplitHostRole.Outer
            ? plan.OuterMounts
            : plan.InnerMounts;
        var flags = new List<string>
        {
            "--name", role == SplitHostRole.Outer ? plan.OuterName : plan.InnerName,
        };
        // Сеть задаётся по ролям отдельной строкой (M2A0): снятие строки ОДНОЙ роли краснит
        // ровно её проверку в SplitHostArgsGuardTests, а не обе. Значение одно — none (У8).
        switch (role)
        {
            case SplitHostRole.Outer:
                flags.AddRange(["--network", "none"]);
                break;
            case SplitHostRole.Inner:
                flags.AddRange(["--network", "none"]);
                break;
        }
        flags.AddRange(
        [
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--user", plan.Uid.ToString(CultureInfo.InvariantCulture),
            "--label", $"ccs.split.role={RoleLabel(role)}",
            "--label", $"ccs.split.owner={plan.OwnerId}",
            "--label", $"ccs.split.session={plan.SessionId}",
            "--label", $"ccs.split.owner-pid={Environment.ProcessId.ToString(CultureInfo.InvariantCulture)}",
            "--label", $"ccs.split.instance={_instanceId}",
            "--workdir", role == SplitHostRole.Outer
                ? SplitMountPolicy.ProjectContainerPath
                : SplitMountPolicy.ProfileContainerPath,
        ]);
        foreach (var mount in mounts)
            flags.AddRange(["-v", $"{mount.HostPath}:{mount.ContainerPath}{(mount.ReadOnly ? ":ro" : "")}"]);

        flags = DockerFlagMutator(role, flags);
        if (SplitMountPolicy.CheckDockerArgs(flags, role, plan.Mounts, plan.OwnerId) is { } refusal)
            throw new SplitHostRefusedException(refusal);

        var image = role == SplitHostRole.Outer ? _options.OuterImage : _options.InnerImage;
        var command = role == SplitHostRole.Outer ? _options.OuterContainerCommand : _options.InnerContainerCommand;
        return ["run", "-d", .. flags, image, .. command];
    }

    /// <summary>
    /// Полный argv docker exec внутреннего Claude: окружение собирается по allow-list
    /// (<see cref="SplitLaunchPolicy.BuildEnv"/>) и из того же <see cref="SplitHostPlan"/>, что и
    /// маунты. <c>CLAUDE_CONFIG_DIR</c> — контейнерный путь профиля, и он обязан совпасть с
    /// маунтом: значение и маунт расходятся — отказ, а не тихий пустой профиль во внутреннем
    /// контейнере (У2/У13).
    /// </summary>
    internal IReadOnlyList<string> BuildInnerExecArgs(SplitHostPlan plan, SplitLaunchRequest launch)
    {
        // Копия в изменяемый словарь: BuildEnv отдаёт только чтение, а CLAUDE_CONFIG_DIR
        // менеджер выставляет сам из того же контекста, что и маунт профиля.
        var env = new Dictionary<string, string>(SplitLaunchPolicy.BuildEnv(launch.ServerEnv), StringComparer.Ordinal);
        var profileContainerPath = SplitMountPolicy.ProfileContainerPath;
        if (env.TryGetValue(SplitLaunchPolicy.ConfigDirKey, out var dir) &&
            !string.Equals(dir, profileContainerPath, StringComparison.Ordinal))
            throw new SplitHostRefusedException(
                $"CLAUDE_CONFIG_DIR «{dir}» не совпадает с контейнерным путём профиля «{profileContainerPath}»: окружение и маунты собираются из одного контекста (У2/У13)");
        env[SplitLaunchPolicy.ConfigDirKey] = profileContainerPath;

        var args = new List<string> { "exec", "-i", "-w", profileContainerPath };
        foreach (var (key, value) in env)
        {
            args.Add("-e");
            args.Add($"{key}={value}");
        }
        args.Add(plan.InnerName);
        args.Add(_options.InnerCommand);
        args.AddRange(launch.Args);
        return args;
    }

    /// <summary>
    /// Проверка отправителя до разбора кадров (У3): uid контейнера владельца, родитель — главный
    /// процесс OpenCode, командная строка — заглушка. Маркер командной строки —
    /// <see cref="SplitHostOptions.StubMarker"/>, контейнерный путь заглушки
    /// (<see cref="SplitMountPolicy.StubContainerPath"/>, <c>/opt/launch</c>), а не имя файла в
    /// корне стенда: штатный запуск заглушки в контейнере идёт по закреплённому пути (RP-2A1).
    /// null — пир допустим; иначе категория отказа без адресов и путей (её и пишем в журнал).
    /// </summary>
    internal string? CheckPeer(SplitPeerIdentity? peer, SplitHostPlan plan)
    {
        if (peer is null) return "unknown";
        if (peer.Uid != plan.Uid) return "uid";
        if (peer.ParentName is null ||
            !string.Equals(peer.ParentName, _options.OuterProcessName, StringComparison.OrdinalIgnoreCase))
            return "parent";
        if (peer.CommandLine is null ||
            peer.CommandLine.IndexOf(_options.StubMarker, StringComparison.Ordinal) < 0)
            return "image";
        return null;
    }

    /// <summary>Одноразовый nonce сессии: первое предъявление допускает, повтор — отказ.</summary>
    internal bool TryUseNonce(string sessionKey, string nonce)
    {
        if (!_unusedNonces.TryGetValue(sessionKey, out var expected)) return false;
        if (!CryptographicOperations.FixedTimeEquals(
                Encoding.UTF8.GetBytes(expected), Encoding.UTF8.GetBytes(nonce)))
            return false;
        return _unusedNonces.TryRemove(new KeyValuePair<string, string>(sessionKey, expected));
    }

    /// <summary>Запись отказа отправителю: только категория — ни пути сокета, ни адреса.</summary>
    internal void LogRefusal(string category) =>
        _log($"split-host: отказ отправителю (категория {category})");

    /// <summary>Запись события моста (тип исключения, без адресов и путей).</summary>
    internal void Log(string message) => _log(message);

    /// <summary>
    /// Остановка по поколению (RP-1 п.11, У13): false — поколение устарело, текущая пара не тронута.
    /// Берёт тот же ключевой замок, что и <see cref="StartAsync"/>, и держит его до конца гашения:
    /// Stop mid-start либо дождётся записи сессии и погасит её целиком, либо (старт отказал или
    /// отменён) не найдёт пары и ничего не оставит — поднятая «на половину» сессия в _sessions не
    /// попадает, ключ не занимает.
    /// </summary>
    internal async Task<bool> TryStopGenerationAsync(string sessionKey, long generation, CancellationToken cancellationToken = default)
    {
        var gate = _keyLocks.GetOrAdd(sessionKey, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (!_generations.TryGetValue(sessionKey, out var current) || current != generation) return false;
            if (_sessions.TryGetValue(sessionKey, out var session))
                await session.StopAsync("stop-generation").ConfigureAwait(false);
            return true;
        }
        finally
        {
            gate.Release();
        }
    }

    internal bool IsCurrentGeneration(string sessionKey, long generation) =>
        _generations.TryGetValue(sessionKey, out var current) && current == generation;

    /// <summary>Текущее поколение ключа (0 — ключ ещё не запускался); для тестов и остановки.</summary>
    internal long CurrentGeneration(string sessionKey) =>
        _generations.TryGetValue(sessionKey, out var generation) ? generation : 0;

    internal Task<SplitDockerResult> RunDockerAsync(IReadOnlyList<string> args, CancellationToken cancellationToken) =>
        _docker.RunAsync(args, cancellationToken);

    internal Task<ISplitInnerProcess> StartInnerAsync(IReadOnlyList<string> args, CancellationToken cancellationToken) =>
        _innerFactory.StartAsync(args, cancellationToken);

    internal ISplitPeerReader Peers => _peers;

    internal SplitHostOptions Options => _options;

    internal async Task RemoveContainerAsync(string name)
    {
        try
        {
            await _docker.RunAsync(["rm", "-f", name], CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // Гашение идемпотентно: контейнера нет или docker недоступен — повторит уборщик.
        }
    }

    internal void ForgetSession(SplitHostSession session)
    {
        // Снять ключ может только та сессия, что в нём записана: поздняя уборка старой пары не
        // должна ни оставить в реестре чужую (новую) сессию, ни снять её nonce — иначе рукопожатие
        // следующего поколения по этому ключу не пройдёт.
        if (!_sessions.TryRemove(new KeyValuePair<string, SplitHostSession>(session.SessionKey, session)))
            return;
        _unusedNonces.TryRemove(session.SessionKey, out _);
    }

    /// <inheritdoc />
    public async ValueTask DisposeAsync()
    {
        var sessions = _sessions.Values.ToArray();
        await Task.WhenAll(sessions.Select(s => s.StopAsync("dispose"))).ConfigureAwait(false);
    }

    // Ключ сессии: «владелец/сессия»; владелец — строгий один сегмент, сессия — канонический
    // UUID D-формы (36 символов с дефисами, не Guid.Empty). Из ключа строятся имя контейнера,
    // сокет и пути маунтов, поэтому формат проверяется при получении (RP-1 п.12).
    private static (string OwnerId, string SessionId) ParseSessionKey(string sessionKey)
    {
        var slash = sessionKey.IndexOf('/');
        if (slash <= 0 || slash != sessionKey.LastIndexOf('/'))
            throw new SplitHostRefusedException(
                $"Ключ сессии «{sessionKey}» не в форме «владелец/сессия»: владелец и сессия — по одному сегменту");
        var owner = sessionKey[..slash];
        var session = sessionKey[(slash + 1)..];
        if (string.IsNullOrWhiteSpace(owner)
            || owner.Contains('\\', StringComparison.Ordinal)
            || owner == "." || owner == "..")
            throw new SplitHostRefusedException(
                $"Владелец «{owner}» не строгий один сегмент пути — граница владельца не определима (У13)");
        if (!Guid.TryParseExact(session, "D", out var parsed) || parsed == Guid.Empty)
            throw new SplitHostRefusedException(
                $"Сессия «{session}» — не канонический UUID D-формы: из ключа строятся имя контейнера, сокет и маунты");
        return (owner, session);
    }

    private static void EnsurePinnedImage(string image, string role)
    {
        if (string.IsNullOrWhiteSpace(image) || image.IndexOf("@sha256:", StringComparison.Ordinal) < 0)
            throw new SplitHostRefusedException(
                $"{role} образ пары не закреплён по digest (repo@sha256:…) — тег плавает, запуск запрещён");
    }

    // Канонический реальный путь; null из SafePath.Canonical (цикл ссылок) — fail-closed.
    private static string RealPath(string path, string what)
    {
        if (string.IsNullOrWhiteSpace(path))
            throw new SplitHostRefusedException($"{what} не задан");
        return SafePath.Canonical(path)
               ?? throw new SplitHostRefusedException($"{what} не разбирается (цикл символических ссылок)");
    }

    private static string SafeJoin(string root, string relative)
    {
        try
        {
            return SafePath.Join(root, relative);
        }
        catch (UnauthorizedAccessException)
        {
            throw new SplitHostRefusedException(
                $"Путь «{relative}» выходит за корень «{root}» — маунт пары невозможен (У9)");
        }
    }

    private static void EnsureStrictlyBelow(string path, string root, string what)
    {
        var trimmedPath = path.TrimEnd('/', '\\');
        var trimmedRoot = root.TrimEnd('/', '\\');
        if (trimmedPath.Length <= trimmedRoot.Length ||
            !trimmedPath.StartsWith(trimmedRoot + "/", StringComparison.Ordinal))
            throw new SplitHostRefusedException(
                $"{what} «{path}» вне корня стенда «{root}» — маунты пары живут только внутри него (У9)");
    }

    private static SplitMount CanonicalMount(SplitMount mount)
    {
        var host = SafePath.Canonical(mount.HostPath)
                   ?? throw new SplitHostRefusedException(
                       $"Хостовый путь маунта «{mount.HostPath}» не разбирается (цикл символических ссылок)");
        return mount with { HostPath = host };
    }

    // Таблица роли (OC-2A1) — единственный источник томов: каждый маунт проверяется политикой
    // по КАНОНИЧЕСКОМУ пути до сборки argv (симлинк, ведущий из корня стенда наружу, —
    // отказ), а в argv кладётся путь таблицы: набор томов остаётся ровно AllowedMounts.
    private static IReadOnlyList<SplitMount> CheckedMounts(
        SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        var mounts = SplitMountPolicy.AllowedMounts(role, ctx, ownerId);
        var result = new List<SplitMount>(mounts.Count);
        foreach (var mount in mounts)
        {
            var canonical = CanonicalMount(mount);
            if (SplitMountPolicy.CheckMount(canonical, role, ctx, ownerId) is { } refusal)
                throw new SplitHostRefusedException(refusal);
            result.Add(mount);
        }
        return result;
    }

    // Имя контейнера: читаемая часть (владелец/сессия) плюс короткий хеш ключа — имена разных
    // владельцев с одинаковыми именами чатов не схлопываются даже после санитизации.
    internal static string ContainerName(SplitHostRole role, string ownerId, string sessionId)
    {
        var slug = new StringBuilder();
        foreach (var ch in ownerId)
        {
            if (slug.Length >= 16) break;
            slug.Append(char.IsAsciiLetterOrDigit(ch) ? char.ToLowerInvariant(ch) : '-');
        }
        var ownerSlug = slug.ToString().Trim('-');
        if (ownerSlug.Length == 0) ownerSlug = "owner";
        var hash = Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes(ownerId + "/" + sessionId)))[..8].ToLowerInvariant();
        var suffix = role == SplitHostRole.Outer ? "out" : "in";
        return $"ccs-split-{ownerSlug}-{sessionId[..8]}-{hash}-{suffix}";
    }

    private static string RoleLabel(SplitHostRole role) =>
        role == SplitHostRole.Outer ? "outer" : "inner";

    private static string NewNonce() =>
        Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();

    // Короткий якорь каталога сокета: 12 hex от SHA-256 ключа. Уникален на ключ и влезает в
    // потолок пути Unix-сокета; сессия и владелец в пути остаются читаемыми по отдельности.
    private static string HashKey(string sessionKey) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sessionKey)))[..12].ToLowerInvariant();

    // ---------------------------------------------------------------- сессия пары

    /// <summary>План пары: всё, что зависит от ключа и параметров, но не от живого состояния.</summary>
    internal sealed record SplitHostPlan(
        string OwnerId,
        string SessionId,
        string SessionKey,
        int Uid,
        string OuterName,
        string InnerName,
        string SocketDir,
        string SocketPath,
        string Nonce,
        SplitMountContext Mounts,
        IReadOnlyList<SplitMount> OuterMounts,
        IReadOnlyList<SplitMount> InnerMounts,
        string ProfileDir);

    /// <summary>Запущенная пара: stdio внутреннего Claude и жизненный цикл.</summary>
    internal sealed class SplitHostSession : ISplitHostSession
    {
        private readonly SplitHostManager _manager;
        private readonly SplitLaunchRequest _launch;
        private readonly CancellationTokenSource _cts = new();
        private readonly object _stopGate = new();
        private Task? _stopTask;
        private Socket? _listener;
        private ISplitInnerProcess? _inner;
        private Task? _bridge;

        internal SplitHostSession(SplitHostManager manager, SplitHostPlan plan, SplitLaunchRequest launch, long generation)
        {
            _manager = manager;
            Plan = plan;
            _launch = launch;
            Generation = generation;
        }

        internal SplitHostPlan Plan { get; }

        internal long Generation { get; }

        public string SessionKey => Plan.SessionKey;

        // Потоки внутреннего Claude. Мост заглушки читает их же: в раскладке Х потребитель шва
        // ходит в OpenCode по API и stdio пары не занимает, поэтому двойного чтения нет.
        public Stream Stdin => Inner.Stdin;

        public Stream Stdout => Inner.Stdout;

        public Stream Stderr => Inner.Stderr;

        private ISplitInnerProcess Inner =>
            _inner ?? throw new InvalidOperationException("Внутренний процесс пары не поднят");

        internal async Task StartAsync(CancellationToken cancellationToken)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(_manager.Options.StartTimeout);
            try
            {
                PrepareSocketDirectory();
                _listener = CreateListener();

                // Оба argv собираются ДО первого процесса: запрещённый флаг любой роли даёт
                // отказ с нулём запусков (SplitHostArgsGuardTests, 0 вызовов двойника).
                var outerArgs = _manager.BuildDockerRunArgs(SplitHostRole.Outer, Plan);
                var innerArgs = _manager.BuildDockerRunArgs(SplitHostRole.Inner, Plan);
                var execArgs = _manager.BuildInnerExecArgs(Plan, _launch);

                var outer = await _manager.RunDockerAsync(outerArgs, timeout.Token).ConfigureAwait(false);
                if (outer.Code != 0)
                    throw new SplitHostRefusedException(
                        $"Наружный контейнер пары не поднялся (docker exit {outer.Code}): {Short(outer.StdErr)}");

                var inner = await _manager.RunDockerAsync(innerArgs, timeout.Token).ConfigureAwait(false);
                if (inner.Code != 0)
                    throw new SplitHostRefusedException(
                        $"Внутренний контейнер пары не поднялся (docker exit {inner.Code}): {Short(inner.StdErr)}");

                _inner = await _manager.StartInnerAsync(execArgs, timeout.Token).ConfigureAwait(false);
                _bridge = Task.Run(() => RunBridgeAsync(_cts.Token), CancellationToken.None);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                throw new SplitHostRefusedException(
                    $"Пара не поднялась за потолок StartTimeout ({_manager.Options.StartTimeout.TotalSeconds:0} с)");
            }
        }

        public async Task<int> WaitExitAsync(CancellationToken cancellationToken = default) =>
            await Inner.WaitExitAsync(cancellationToken).ConfigureAwait(false);

        public Task StopAsync(string reason, CancellationToken cancellationToken = default)
        {
            lock (_stopGate)
            {
                return _stopTask ??= StopCoreAsync();
            }
        }

        public ValueTask DisposeAsync() => new(StopAsync("dispose"));

        // Отмена или отказ во время старта: гасим уже поднятое безусловно (поколение ещё своё).
        internal async Task AbortAsync()
        {
            lock (_stopGate)
            {
                _stopTask ??= StopCoreAsync();
            }
            await _stopTask.ConfigureAwait(false);
        }

        private async Task StopCoreAsync()
        {
            // Устаревшее поколение: текущую пару этого ключа не трогаем (поздний Stop).
            // Ничего не чистим и не удаляем: каталог сокета принадлежит уже новой паре.
            if (!_manager.IsCurrentGeneration(Plan.SessionKey, Generation)) return;

            try { _cts.Cancel(); } catch { /* уже погашено */ }

            if (_inner is not null)
            {
                // Сначала мягко: закрываем stdin и ждём выхода до потолка; не вышел — Kill.
                try { _inner.Stdin.Close(); } catch { /* поток уже закрыт */ }
                try
                {
                    await _inner.WaitExitAsync(CancellationToken.None)
                        .WaitAsync(_manager.Options.StopTimeout).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    // Не вышел за потолок — добиваем и идём дальше: пара гасится целиком.
                    try { _inner.Kill(); } catch { }
                }
                catch
                {
                    // Выход уже случился или поток закрыт — гашение не отменяется.
                }
                try { _inner.Kill(); } catch { /* процесс уже вышел */ }
                try
                {
                    await _inner.WaitExitAsync(CancellationToken.None)
                        .WaitAsync(_manager.Options.StopTimeout).ConfigureAwait(false);
                }
                catch { /* потолок добивания: дальше только снятие контейнеров */ }
            }

            await _manager.RemoveContainerAsync(Plan.OuterName).ConfigureAwait(false);
            await _manager.RemoveContainerAsync(Plan.InnerName).ConfigureAwait(false);

            if (_inner is not null)
            {
                try { await _inner.DisposeAsync().ConfigureAwait(false); } catch { }
            }
            _inner = null;

            if (_bridge is not null)
            {
                try { await _bridge.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false); }
                catch { /* мост мог уже завершиться */ }
            }

            SafeDispose();
            _manager.ForgetSession(this);

            void SafeDispose()
            {
                try { _listener?.Dispose(); } catch { }
                _listener = null;
                try
                {
                    if (Directory.Exists(Plan.SocketDir)) Directory.Delete(Plan.SocketDir, recursive: true);
                }
                catch
                {
                    // Каталог сокета — временное состояние; недоступный на удаление не держит пару.
                }
            }
        }

        private void PrepareSocketDirectory()
        {
            Directory.CreateDirectory(Plan.SocketDir);
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(
                    Plan.SocketDir,
                    UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            if (File.Exists(Plan.SocketPath)) File.Delete(Plan.SocketPath);
        }

        private Socket CreateListener()
        {
            var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            try
            {
                socket.Bind(new UnixDomainSocketEndPoint(Plan.SocketPath));
                socket.Listen(4);
                return socket;
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        }

        private async Task RunBridgeAsync(CancellationToken cancellationToken)
        {
            Socket? peer = null;
            try
            {
                var listener = _listener ?? throw new InvalidOperationException("Слушатель пары не создан");
                peer = await listener.AcceptAsync(cancellationToken).ConfigureAwait(false);

                // Проверка отправителя — ДО разбора кадров и до рукопожатия: чужой пир не должен
                // успеть ничего прислать. Отказ закрывает допуск целиком.
                var category = _manager.CheckPeer(_manager.Peers.Read(peer), Plan);
                if (category is not null)
                {
                    _manager.LogRefusal(category);
                    return;
                }

                using var handshakeTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                handshakeTimeout.CancelAfter(_manager.Options.HandshakeTimeout);
                var stream = new NetworkStream(peer, ownsSocket: false);
                var nonce = await ReadHandshakeAsync(stream, handshakeTimeout.Token).ConfigureAwait(false);
                if (nonce is null || !_manager.TryUseNonce(Plan.SessionKey, nonce))
                {
                    _manager.LogRefusal("nonce");
                    return;
                }

                // Один пир на сессию: следующий connect получит отказ, а не второй мост.
                try { listener.Dispose(); } catch { }
                _listener = null;

                var sendGate = new SemaphoreSlim(1, 1);
                var pumps = Task.WhenAll(
                    PumpInnerAsync(stream, Inner.Stdout, SplitBridgeChannel.Stdout, sendGate, cancellationToken),
                    PumpInnerAsync(stream, Inner.Stderr, SplitBridgeChannel.Stderr, sendGate, cancellationToken));
                var innerExit = Inner.WaitExitAsync(CancellationToken.None);
                var outerClosed = ReadOuterAsync(stream, cancellationToken);

                var winner = await Task.WhenAny(innerExit, outerClosed).ConfigureAwait(false);
                if (winner == outerClosed)
                {
                    // Обрыв канала наружной стороны гасит пару без резервного запуска (У12).
                    try { Inner.Kill(); } catch { }
                }

                try { await pumps.ConfigureAwait(false); } catch { }
                int exitCode;
                try { exitCode = await innerExit.ConfigureAwait(false); }
                catch { exitCode = 1; }

                try
                {
                    var payload = JsonSerializer.SerializeToUtf8Bytes(new { code = exitCode });
                    await SendAsync(stream, SplitBridgeChannel.Exit, payload, 1, sendGate, CancellationToken.None)
                        .ConfigureAwait(false);
                }
                catch
                {
                    // Пир уже закрыл соединение — код выхода ему не нужен.
                }
            }
            catch (OperationCanceledException)
            {
                // Гашение пары — штатное завершение моста.
            }
            catch (Exception ex)
            {
                _manager.Log($"split-host: мост остановлен ({ex.GetType().Name})");
            }
            finally
            {
                try { peer?.Dispose(); } catch { }
            }
        }

        // Рукопожатие до кадров: «CCS-SPLIT/1 <nonce>\n». Кадры гонит уже поток; байт до «\n»
        // не больше MaxHandshakeBytes, иначе это не заглушка.
        private static async Task<string?> ReadHandshakeAsync(NetworkStream stream, CancellationToken cancellationToken)
        {
            var buffer = new byte[MaxHandshakeBytes];
            var length = 0;
            while (length < buffer.Length)
            {
                int read;
                try
                {
                    read = await stream.ReadAsync(buffer.AsMemory(length, 1), cancellationToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { return null; }
                catch (IOException) { return null; }
                if (read == 0) return null;
                if (buffer[length] == (byte)'\n')
                {
                    var line = Encoding.ASCII.GetString(buffer, 0, length);
                    if (!line.StartsWith(HandshakePrefix, StringComparison.Ordinal)) return null;
                    var nonce = line[HandshakePrefix.Length..];
                    return nonce.Length == 32 ? nonce : null;
                }
                length++;
            }
            return null;
        }

        // Кадры наружной стороны: только stdin и EOF (SplitBridgeOps.StdinOps); любой другой
        // канал закрывает допуск до применения содержимого (У4). Возврат — конец канала.
        private async Task ReadOuterAsync(NetworkStream stream, CancellationToken cancellationToken)
        {
            var buffer = new List<byte>();
            var chunk = new byte[16 * 1024];
            while (!cancellationToken.IsCancellationRequested)
            {
                while (true)
                {
                    var verdict = SplitBridgeProtocol.TryParseFrame(buffer.ToArray(), out var frame, out var consumed);
                    if (verdict == SplitBridgeProtocol.Parse.Incomplete) break;
                    if (verdict == SplitBridgeProtocol.Parse.Refused)
                    {
                        _manager.LogRefusal("frame");
                        return;
                    }
                    if (!SplitBridgeProtocol.IsFrameAllowed(SplitBridgeSide.Outer, frame))
                    {
                        _manager.LogRefusal("frame");
                        return;
                    }
                    await ApplyOuterFrameAsync(frame, cancellationToken).ConfigureAwait(false);
                    buffer.RemoveRange(0, consumed);
                }

                int read;
                try
                {
                    read = await stream.ReadAsync(chunk, cancellationToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { return; }
                catch (IOException) { return; }
                if (read == 0) return;
                buffer.AddRange(chunk.AsSpan(0, read).ToArray());
                if (buffer.Count > SplitBridgeProtocol.MaxPayloadBytes + SplitBridgeProtocol.HeaderBytes) return;
            }
        }

        private async Task ApplyOuterFrameAsync(SplitBridgeFrame frame, CancellationToken cancellationToken)
        {
            switch (frame.Channel)
            {
                case SplitBridgeChannel.Stdin:
                    await Inner.Stdin.WriteAsync(frame.Payload, cancellationToken).ConfigureAwait(false);
                    await Inner.Stdin.FlushAsync(cancellationToken).ConfigureAwait(false);
                    break;
                case SplitBridgeChannel.StdinEof:
                    try
                    {
                        await Inner.Stdin.FlushAsync(cancellationToken).ConfigureAwait(false);
                        Inner.Stdin.Close();
                    }
                    catch
                    {
                        // Поток уже закрыт — EOF идемпотентен.
                    }
                    break;
                default:
                    // IsFrameAllowed отсекает до входа сюда; ветка — defense-in-depth.
                    _manager.LogRefusal("frame");
                    break;
            }
        }

        private static async Task PumpInnerAsync(
            NetworkStream stream, Stream source, SplitBridgeChannel channel, SemaphoreSlim sendGate, CancellationToken cancellationToken)
        {
            var buffer = new byte[16 * 1024];
            ulong sequence = 1;
            try
            {
                while (true)
                {
                    var read = await source.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
                    if (read == 0) return;
                    await SendAsync(stream, channel, buffer.AsMemory(0, read), sequence++, sendGate, cancellationToken)
                        .ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) { }
            catch (ObjectDisposedException) { }
            catch (IOException) { }
        }

        private static async Task SendAsync(
            NetworkStream stream,
            SplitBridgeChannel channel,
            ReadOnlyMemory<byte> payload,
            ulong sequence,
            SemaphoreSlim sendGate,
            CancellationToken cancellationToken)
        {
            var frame = SplitBridgeProtocol.Encode(channel, sequence, payload.Span);
            await sendGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                await stream.WriteAsync(frame, cancellationToken).ConfigureAwait(false);
                await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                sendGate.Release();
            }
        }

        // Текст отказа docker для человека: первая строка stderr, без простыни.
        private static string Short(string text)
        {
            var first = text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .FirstOrDefault();
            return first ?? "без вывода";
        }
    }
}

/// <summary>Боевой docker-раннер пары: короткие команды (run -d, rm -f) синхронно через CLI.</summary>
internal sealed class DockerCliSplitRunner : ISplitDocker
{
    public async Task<SplitDockerResult> RunAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        var psi = new ProcessStartInfo("docker")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var arg in args) psi.ArgumentList.Add(arg);
        using var process = Process.Start(psi)
                            ?? throw new InvalidOperationException("docker не запустился");
        var stdout = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var stderr = process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
        return new SplitDockerResult(process.ExitCode, await stdout.ConfigureAwait(false), await stderr.ConfigureAwait(false));
    }
}

/// <summary>Боевой запуск внутреннего Claude: docker exec -i, stdio процесса — stdio пары.</summary>
internal sealed class DockerCliInnerFactory : ISplitInnerProcessFactory
{
    public Task<ISplitInnerProcess> StartAsync(IReadOnlyList<string> args, CancellationToken cancellationToken)
    {
        var psi = new ProcessStartInfo("docker")
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var arg in args) psi.ArgumentList.Add(arg);
        cancellationToken.ThrowIfCancellationRequested();
        var process = Process.Start(psi)
                      ?? throw new InvalidOperationException("docker exec не запустился");
        return Task.FromResult<ISplitInnerProcess>(new DockerCliInnerProcess(process));
    }
}

/// <summary>Процесс docker exec -i как внутренний процесс пары.</summary>
internal sealed class DockerCliInnerProcess(Process process) : ISplitInnerProcess
{
    public Stream Stdin => process.StandardInput.BaseStream;

    public Stream Stdout => process.StandardOutput.BaseStream;

    public Stream Stderr => process.StandardError.BaseStream;

    public async Task<int> WaitExitAsync(CancellationToken cancellationToken)
    {
        await process.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
        return process.ExitCode;
    }

    public void Kill()
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch
        {
            // Процесс уже вышел.
        }
    }

    public ValueTask DisposeAsync()
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch
        {
            // Процесс уже вышел.
        }
        process.Dispose();
        return ValueTask.CompletedTask;
    }
}

/// <summary>
/// Проверка отправителя по ядру: SO_PEERCRED даёт uid/pid пира, /proc — родителя и командную
/// строку. Вне Linux (или без доступа к /proc) аттестовать нельзя — null, допуск закрыт.
/// </summary>
internal sealed class UnixPeerReader : ISplitPeerReader
{
    // SO_PEERCRED Linux: struct ucred { pid_t pid; uid_t uid; gid_t gid; } — три int32.
    private const int SoPeerCred = 17;

    public SplitPeerIdentity? Read(Socket connection)
    {
        if (!OperatingSystem.IsLinux()) return null;
        try
        {
            Span<byte> raw = stackalloc byte[12];
            var length = connection.GetRawSocketOption((int)SocketOptionLevel.Socket, SoPeerCred, raw);
            if (length < 12) return null;

            var pid = BinaryPrimitives.ReadInt32LittleEndian(raw[..4]);
            var uid = BinaryPrimitives.ReadInt32LittleEndian(raw.Slice(4, 4));
            if (pid <= 0 || uid < 0) return null;

            var parentPid = ReadParentPid(pid);
            return new SplitPeerIdentity(uid, pid, parentPid, ReadComm(parentPid), ReadCommandLine(pid));
        }
        catch
        {
            return null;
        }
    }

    private static int ReadParentPid(int pid)
    {
        try
        {
            foreach (var line in File.ReadLines($"/proc/{pid}/status"))
                if (line.StartsWith("PPid:", StringComparison.Ordinal))
                    return int.TryParse(line[5..].Trim(), out var ppid) ? ppid : 0;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return 0;
    }

    private static string? ReadComm(int pid)
    {
        try
        {
            return File.Exists($"/proc/{pid}/comm") ? File.ReadAllText($"/proc/{pid}/comm").Trim() : null;
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    private static string? ReadCommandLine(int pid)
    {
        try
        {
            // cmdline — байты argv через NUL; склейка с пробелом достаточна для поиска образа.
            var raw = File.ReadAllText($"/proc/{pid}/cmdline");
            return raw.Replace('\0', ' ').Trim();
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }
}
