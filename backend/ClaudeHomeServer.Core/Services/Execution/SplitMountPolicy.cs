namespace ClaudeHomeServer.Services.Execution;

// Маунты и флаги docker пары split-host (OC-ISO, разрез §2.2 У5/У8/У9, §4.3). Топология (Х)
// подтверждена ревизией прототипа (OC-1A, §6) и закреплена шагом OC-2A1: брокер на хосте,
// каталог сокета — только наружной роли, внутренняя получает копию бинарника Claude из корня
// стенда. Argv контейнеров собирает в одной точке менеджер пары (OC-2A0) по таблице ролей;
// политика сверяет собранный набор: флаг не из таблицы, путь вне корня стенда, том сверх
// таблицы роли, профиль не своей роли — отказ ДО docker run. Сокет движка, --privileged,
// --pid=host, --network=host, ports и --add-host в таблицу не входят, поэтому запрещены
// обеим ролям; профиль Claude — только внутренней, и по владельцу.

/// <summary>Роль контейнера пары: Outer — наружный (OpenCode), Inner — внутренний (Claude).</summary>
public enum SplitHostRole
{
    Outer,
    Inner,
}

/// <summary>Маунт: хостовый путь → путь в контейнере.</summary>
public sealed record SplitMount(string HostPath, string ContainerPath, bool ReadOnly);

/// <summary>
/// Контекст маунтов: корень стенда, внутренние каталоги и артефакты стенда (каталог сокета
/// сессии, копия бинарника Claude, заглушка наружной стороны, конфиг OpenCode). Всё, что стенд
/// монтирует, живёт внутри <see cref="StandRoot"/>: корень стенда — не боевой <c>data/</c> и не
/// домашний каталог. Каталог сокета — на сессию (У3): в контекст его подставляет менеджер пары
/// (OC-2A0) из <c>SplitHostOptions.SocketRoot</c>.
/// </summary>
public sealed record SplitMountContext(
    string StandRoot,
    string ProfilesRoot,
    string ProjectRoot,
    string SocketDir,
    string ClaudeBinaryPath,
    string StubScriptPath,
    string OpencodeConfigDir);

public static class SplitMountPolicy
{
    /// <summary>Контейнерный путь проекта наружной роли.</summary>
    public const string ProjectContainerPath = "/work";

    /// <summary>Контейнерный путь профиля владельца внутренней роли.</summary>
    public const string ProfileContainerPath = "/profile";

    /// <summary>Контейнерный путь каталога сокета сессии: только наружная роль (Х, У3).</summary>
    public const string SocketContainerPath = "/wire";

    /// <summary>Контейнерный путь заглушки <c>claude</c> наружной стороны.</summary>
    public const string StubContainerPath = "/opt/launch";

    /// <summary>Контейнерный путь конфига OpenCode, который пишет сервер (У10).</summary>
    public const string ConfigContainerPath = "/home/node/.config/opencode";

    /// <summary>Контейнерный путь копии бинарника Claude: только внутренняя роль (У9).</summary>
    public const string ClaudeContainerPath = "/opt/claude";

    /// <summary>
    /// Каталоги с ключами и учётками: не монтируются ни одной роли (образец —
    /// <c>AgentForbiddenPaths</c> DeviceAgent). Проверка идёт по всем сегментам пути,
    /// включая сегмент владельца, — и ложного отказа легитимному ключу нет (RP-1 п.2):
    /// генераторы ключей сервера не порождают имён этого списка. Профиль провайдера —
    /// ключ реестра «claude»/«claude-N» (LlmProviderRegistry, claude-profiles/{key}),
    /// подписки пула — «sub-{key}» (LlmProviderRegistry.ProfileDir("sub-"+key)),
    /// песочница — «default» или имя профиля хоста (DockerProcessRunner.RewriteProfileEnv):
    /// точечных имён с точкой в начале здесь нет. Если шаг подключения пары (OC-2B/U10)
    /// введёт новый генератор ключей — сверить согласование заново: при столкновении ключ
    /// с именем из списка маунт профиля отвергается (fail-closed), а не монтируется.
    ///
    /// Инвариант (RP-1z п.1): все имена перечня начинаются с точки — у имён генераторов
    /// ведущей точки нет, и на этом держится обоснование предела снимка теста
    /// SplitMountPolicyTests: секрет без точки тихо сломает обоснование (имя генератора
    /// без точки могло бы с ним столкнуться). Инвариант сторожится тестом
    /// СекретныеКаталоги_ТочечныйПрефиксУВсех, читающим боевой перечень, а не копию:
    /// перечень — internal (IVT на тестовую сборку) и только чтение
    /// (Array.AsReadOnly по образцу SplitLaunchPolicy: перечень — это политика,
    /// тихая подмена не допускается).
    /// </summary>
    internal static readonly IReadOnlyList<string> SecretDirectories = Array.AsReadOnly(new[]
    {
        ".ssh", ".gnupg", ".aws", ".kube", ".claude",
    });

    /// <summary>Путь сокета движка контейнеров: не монтируется ни одной роли (У9).</summary>
    private const string DockerSocketPath = "/var/run/docker.sock";

    /// <summary>Единственная разрешённая сеть контейнеров (У8): изоляцию держит конфигурация.</summary>
    public const string NetworkNoneFlag = "--network=none";

    /// <summary>
    /// Таблица флагов docker run пары (разрез §4.3): сеть только none, возможности
    /// сняты, новых привилегий нет, пользователь, метки, имя, рабочий каталог и тома.
    /// Флагов вне таблицы (<c>--privileged</c>, <c>--pid</c>, <c>-p</c>, <c>--add-host</c>,
    /// <c>--restart</c>, <c>--cap-add</c> и любые незнакомые, в том числе приписной формы
    /// <c>-p8080:80</c>) у пары нет — отказ. Семантику значений <c>--user</c>,
    /// <c>--label</c>, <c>--name</c>, <c>--workdir</c> держит менеджер (OC-2A0); политика
    /// сверяет имена флагов, пути томов и значения сети/возможностей/привилегий.
    /// </summary>
    private static readonly IReadOnlyList<string> AllowedDockerFlags =
        ["--network", "--cap-drop", "--security-opt", "--user", "--label", "--name", "--workdir", "-v", "--volume"];

    /// <summary>
    /// Таблица маунтов по ролям сверх §2.1 (OC-2A1, топология Х по отчёту OC-1A):
    /// наружной — проект (RW), каталог сокета сессии (RO), заглушка <c>claude</c> (RO) и
    /// конфиг OpenCode, который пишет сервер (RO); внутренней — профиль владельца с его
    /// историей Claude (RW) и копия бинарника Claude из корня стенда (RO, У9). Сокет
    /// движка, секреты, боевой <c>data/</c>, чужие профили и код моста не монтируются
    /// никому; каталог сокета не монтируется внутренней роли (во внутреннем нет кода
    /// моста — отчёт OC-1A §6). Таблица — единственный источник томов менеджера пары
    /// (OC-2A0): <see cref="CheckDockerArgs"/> отвергает и том сверх таблицы.
    ///
    /// Контракт отказа (RP-1t п.5, для OC-2A0): режимы расходятся осознанно. Таблицу
    /// собирает код — нестрогий ownerId здесь ошибка программиста на точке сборки,
    /// <see cref="AllowedMounts"/> бросает <see cref="ArgumentException"/> ДО Path.Combine
    /// (fail-fast). <see cref="CheckMount"/> — барьер над ДАННЫМИ (собранным набором
    /// argv): отказ возвращается текстом (null — допустимо), а ownerId проверяется там,
    /// где граница per-owner имеет смысл: у хостовых путей под ProfilesRoot. У путей ВНЕ
    /// ProfilesRoot нестрогий ownerId на <see cref="CheckMount"/> не влияет.
    /// </summary>
    public static IReadOnlyList<SplitMount> AllowedMounts(SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (role == SplitHostRole.Outer)
            return
            [
                new SplitMount(ctx.ProjectRoot, ProjectContainerPath, ReadOnly: false),
                new SplitMount(ctx.SocketDir, SocketContainerPath, ReadOnly: true),
                new SplitMount(ctx.StubScriptPath, StubContainerPath, ReadOnly: true),
                new SplitMount(ctx.OpencodeConfigDir, ConfigContainerPath, ReadOnly: true),
            ];

        // ownerId валидируется ДО Path.Combine: абсолютное значение отбрасывает ProfilesRoot,
        // составное строит путь за границей — таблица внутренней роли не собирается (У13).
        // Пустой и пробельный ownerId тоже отвергается (RP-1t п.4)
        if (!IsStrictOwnerSegment(ownerId))
            throw new ArgumentException(
                $"ownerId «{ownerId}» пустой/пробельный или не строгий один сегмент пути — профиль внутренней роли не собирается (У13)",
                nameof(ownerId));

        return
        [
            new SplitMount(Path.Combine(ctx.ProfilesRoot, ownerId), ProfileContainerPath, ReadOnly: false),
            new SplitMount(ctx.ClaudeBinaryPath, ClaudeContainerPath, ReadOnly: true),
        ];
    }

    /// <summary>
    /// Проверка флагов docker run (имя образа и команда контейнера в список не входят —
    /// их менеджер собирает отдельно). Null — набор допустим, иначе — текст отказа.
    /// </summary>
    public static string? CheckDockerArgs(
        IReadOnlyList<string> dockerArgs, SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        for (var i = 0; i < dockerArgs.Count; i++)
        {
            var token = dockerArgs[i];
            if (!token.StartsWith("-", StringComparison.Ordinal))
                return $"Аргумент «{token}» не флаг: политика сверяет флаги, образ и команда собираются менеджером (У9)";

            var eq = token.IndexOf('=');
            var flag = eq >= 0 ? token[..eq] : token;
            string? inline = eq >= 0 ? token[(eq + 1)..] : null;

            if (!AllowedDockerFlags.Contains(flag))
                return $"Флаг docker {flag} не в таблице пары (У9): --network none, --cap-drop ALL, без портов и mounts хоста";

            var value = inline ?? (i + 1 < dockerArgs.Count ? dockerArgs[++i] : null);

            switch (flag)
            {
                case "--network" when value != "none":
                    return $"Сеть контейнеров только --network=none (У8), получено «{value ?? "<нет значения>"}»";
                case "--cap-drop" when value != "ALL":
                    return $"Возможности только --cap-drop ALL (У9), получено «{value ?? "<нет значения>"}»";
                case "--security-opt" when value != "no-new-privileges":
                    return $"Только --security-opt no-new-privileges (У9), получено «{value ?? "<нет значения>"}»";
                case "-v":
                case "--volume":
                    if (value is null)
                        return $"Флаг {flag} без спецификатора тома";
                    if (VolumeRefusalOf(value, role, ctx, ownerId) is { } volumeRefusal)
                        return volumeRefusal;
                    break;
            }
        }

        return null;
    }

    // Спецификатор тома «host:container[:ro]»: хостовая часть — теми же правилами, что
    // у явного маунта; docker.sock в спецификаторе — отказ лексически, до всякого разбора.
    // Затем том сверяется с таблицей роли (OC-2A1): том сверх таблицы — отказ ДО docker run,
    // поэтому набор томов менеджера — ровно AllowedMounts(role, ctx, ownerId). Контейнерный
    // путь и режим нужны именно для этой сверки (раньше они не разбирались как мёртвые).
    // Порядок проверок (форма → хост → хвост → таблица) задаёт и то, какой текст отказа
    // увидит человек при двух ошибках сразу; сам разбор формы вынесен в
    // TryParseVolumeHost/TryParseVolumeTail — их же зовёт тестовая обвязка (RP-2A1e канд.7).
    private static string? VolumeRefusalOf(string spec, SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (spec.Contains(DockerSocketPath, StringComparison.Ordinal))
            return $"Сокет движка контейнеров ({DockerSocketPath}) не монтируется ни одной роли (У9)";

        if (TryParseVolumeHost(spec, out var host, out var tail) is { } formRefusal)
            return formRefusal;

        if (CheckMountPath(host, role, ctx, ownerId) is { } pathRefusal)
            return pathRefusal;

        if (TryParseVolumeTail(spec, tail, out var containerPath, out var readOnly) is { } tailRefusal)
            return tailRefusal;

        IReadOnlyList<SplitMount> table;
        try
        {
            table = AllowedMounts(role, ctx, ownerId);
        }
        catch (ArgumentException)
        {
            // Нестрогий ownerId ловится и в CheckMountPath у профиля; до сюда доходит только
            // том вне ProfilesRoot — таблицу внутренней роли собрать всё равно нельзя (У13)
            return $"ownerId «{ownerId}» не строгий один сегмент пути — таблица томов роли {role} не собирается (У13)";
        }

        if (table.Any(m =>
                string.Equals(m.HostPath, host, StringComparison.Ordinal) &&
                string.Equals(m.ContainerPath, containerPath, StringComparison.Ordinal) &&
                m.ReadOnly == readOnly))
            return null;

        return $"Том «{spec}» не из таблицы роли {role} (OC-2A1): набор томов пары — ровно SplitMountPolicy.AllowedMounts, лишний том запрещён (У5/У9)";
    }

    /// <summary>
    /// Разбор начала спецификатора тома: где кончается хостовая часть (<paramref name="host"/>)
    /// и с чего начинается хвост «container[:ro|:rw]» (<paramref name="tail"/>). null — форма
    /// принята, иначе — текст отказа. Единственная точка этой арифметики: сверка томов в тестах
    /// ходит сюда же, а не своей эвристикой (RP-2A1e канд.7 — тестовая LastIndexOf(":/")
    /// расходилась с продакшеном на «a:/x:ro» и на хосте с «:» внутри).
    /// </summary>
    internal static string? TryParseVolumeHost(string spec, out string host, out string tail)
    {
        host = "";
        tail = "";

        // Разделитель host/container — двоеточие ПОСЛЕ диск-префикса Windows, если он есть
        // (bd2ce99b п.9): «C:\stand\proj:/work» отдаёт хосту «C:\stand\proj», а не «C».
        // Диск-префикс — только «X:\»/«X:/»: у относительного вида «a:/x» его нет (RP-1t п.8).
        var colon = spec.IndexOf(':');
        if (IsWindowsDriveRooted(spec))
        {
            var next = spec.IndexOf(':', 2);
            if (next > 0) colon = next;
        }
        if (colon <= 0)
            return $"Спецификатор тома «{spec}» неразбираем: нужен вид host:container[:ro]";

        // Одно двоеточие — граница host/container не определена, и по строке эти две формы
        // неразличимы: «C:\stand» — диск-префикс Windows без контейнерной части (RP-2A1e
        // канд.3: раньше отказ называл её «относительной формой», и причина была неверной),
        // «a:/x» — относительная хост-часть, у которой второе двоеточие отсутствует
        // (RP-1t п.8). Отказ называет обе возможные причины, а не выдаёт одну за другую.
        if (colon == 1 && char.IsAsciiLetter(spec[0]))
            return $"Спецификатор тома «{spec}» неразбираем: одного двоеточия мало для вида host:container[:ro]. Если это диск-префикс Windows — контейнерной части нет («C:\\stand»); если это граница host/container — хост-часть не абсолютна, и такая форма относительных путей («a:/x») запрещена: хостовый путь пары абсолютный внутри корня стенда (У9)";

        host = spec[..colon];
        tail = spec[(colon + 1)..];
        return null;
    }

    /// <summary>
    /// Разбор хвоста тома после хостовой части: контейнерный путь обязателен и абсолютен,
    /// режим — «ro», «rw» или отсутствует (тогда rw). Иное — отказ, а не тихое приведение.
    /// null — хвост принят. Общая точка разбора с тестовой обвязкой (RP-2A1e канд.7).
    /// </summary>
    internal static string? TryParseVolumeTail(string spec, string tail, out string containerPath, out bool readOnly)
    {
        containerPath = "";
        readOnly = false;
        var modeColon = tail.LastIndexOf(':');
        if (modeColon >= 0)
        {
            var mode = tail[(modeColon + 1)..];
            tail = tail[..modeColon];
            if (mode == "ro") readOnly = true;
            else if (mode != "rw")
                return $"Спецификатор тома «{spec}»: режим «{mode}» не «ro» и не «rw» — набор томов пары только из таблицы (OC-2A1)";
        }
        if (!tail.StartsWith('/'))
            return $"Спецификатор тома «{spec}»: контейнерный путь «{tail}» должен быть абсолютным";

        containerPath = tail;
        return null;
    }

    /// <summary>
    /// Проверка явного маунта (хостовый и контейнерный пути). <paramref name="ownerId"/> —
    /// владелец профиля для роли Inner: граница per-owner (У13) сверяется по нему.
    /// Контракт отказа (RP-1t п.5, для OC-2A0): возврат текста (null — набор допустим),
    /// не исключение — в отличие от <see cref="AllowedMounts"/>. ownerId проверяется
    /// лениво и только у хостовых путей под ProfilesRoot: там он определяет границу;
    /// для путей вне ProfilesRoot нестрогий ownerId на результат не влияет.
    /// </summary>
    public static string? CheckMount(SplitMount mount, SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (mount.ContainerPath.Contains(DockerSocketPath, StringComparison.Ordinal))
            return $"Сокет движка контейнеров ({DockerSocketPath}) не монтируется ни одной роли (У9)";
        return CheckMountPath(mount.HostPath, role, ctx, ownerId);
    }

    // Хостовый путь: абсолютный, строго внутри корня стенда, без секретных каталогов;
    // по ролям — профиль только внутренней, проект только наружной; профиль внутренней —
    // только точный каталог её владельца (У13). ФИЛЬТР НЕ ЗАМЕНЯЕТ таблицу §2.1: он
    // отбраковывает заведомо запрещённое, но пропускает и каталоги, которых в таблице
    // нет (например, иной каталог стенда) — полный набор маунтов пары собирает менеджер
    // (OC-2A0) строго по таблице (OC-2A1), фильтр — последний барьер, а не источник маунтов.
    //
    // Граница ЛЕКСИЧЕСКАЯ (RP-1 п.3): политика в ФС не ходит, поэтому симлинк внутри
    // корня стенда мог бы вынести путь наружу — отсутствие симлинков в корне и
    // канонизация путей (реальные пути вместо связанных) перед docker run ответственность
    // менеджера пары (OC-2A0): у него есть ФС, и argv он собирает из канонических путей
    private static string? CheckMountPath(
        string hostPath, SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (string.IsNullOrWhiteSpace(hostPath) || !IsFullyQualifiedHostPath(hostPath))
            return $"Путь тома «{hostPath}» должен быть абсолютным";

        var segments = Split(hostPath);
        var root = Split(ctx.StandRoot);
        if (root.Count == 0)
            return "Корень стенда не задан — маунты невозможны";

        // Строго внутри: сам корень стенда не монтируется — он держит профили всех владельцев
        if (segments.Count <= root.Count || !root.SequenceEqual(segments.Take(root.Count)))
            return $"Маунт «{hostPath}» вне корня стенда «{ctx.StandRoot}» (У9)";

        foreach (var segment in segments)
            if (SecretDirectories.Contains(segment, StringComparer.OrdinalIgnoreCase))
                return $"Каталог с ключами и учётными данными («{segment}») не монтируется (У9)";

        if (hostPath.Contains(DockerSocketPath, StringComparison.OrdinalIgnoreCase))
            return $"Сокет движка контейнеров ({DockerSocketPath}) не монтируется ни одной роли (У9)";

        var profiles = Split(ctx.ProfilesRoot);
        var project = Split(ctx.ProjectRoot);

        if (role == SplitHostRole.Outer && IsUnder(segments, profiles))
            return "Профиль Claude не монтируется в наружный контейнер: у наружной роли 0 маунтов профиля (У5)";

        if (role == SplitHostRole.Inner)
        {
            if (IsUnder(segments, project))
                return "Проект не монтируется во внутренний контейнер (таблица §2.1): файлы обрабатывает наружная сторона";

            if (IsUnder(segments, profiles))
            {
                // У13 per-owner-граница: внутренний контейнер получает ТОЛЬКО точный
                // каталог <ProfilesRoot>/<ownerId>. Сам корень ProfilesRoot, чужой
                // подкаталог, подкаталог СВОГО профиля и «нестрогий» ownerId — отказ.
                // Проверка по СЫРОЙ строке ownerId до Split (RP-1r): иначе «a/../b»
                // схлопнулось бы в «b», а «owner/» в «owner» в обход границы
                if (!IsStrictOwnerSegment(ownerId))
                    return $"ownerId «{ownerId}» пустой/пробельный или не строгий один сегмент пути (без разделителей, «.», «..») — per-owner-граница профиля не определима (У13)";
                var owner = ownerId;

                if (segments.Count < profiles.Count + 1)
                    return "Профиль монтируется по владельцу, а не весь каталог профилей (У13)";
                if (!segments.SequenceEqual(profiles.Append(owner)))
                    return $"Внутренней роли — только точный каталог профиля «{ctx.ProfilesRoot}/{owner}», без подкаталогов и чужих профилей: «{hostPath}» под эту границу не подходит (У13)";
            }
        }

        return null;
    }

    // ownerId — строгий один сегмент пути: проверка по СЫРОЙ строке, а не после Split
    // (RP-1r): нормализация схлопнула бы «a/../b» в один «b» и приняла его за владельца.
    // Пустой и пробельный ownerId отвергается (RP-1t п.4): пробельное имя каталога
    // профиля не определяет владельца, генераторы ключей сервера таких имён не порождают —
    // fail-closed. Пробел ВНУТРИ сегмента («my owner») допущен: это законное имя каталога,
    // IsNullOrWhiteSpace его не отвергает
    private static bool IsStrictOwnerSegment(string ownerId) =>
        !string.IsNullOrWhiteSpace(ownerId)
        && !ownerId.Contains('/', StringComparison.Ordinal)
        && !ownerId.Contains('\\', StringComparison.Ordinal)
        && ownerId != "."
        && ownerId != "..";

    // Сегменты пути для лексического сравнения без обращения к ФС: «..» схлопываются,
    // повторные разделители и «.» отбрасываются — как в AgentForbiddenPaths
    private static List<string> Split(string path)
    {
        var segments = new List<string>();
        foreach (var raw in path.Split(['/', '\\']))
        {
            if (raw.Length == 0 || raw == ".") continue;
            if (raw == "..")
            {
                if (segments.Count > 0) segments.RemoveAt(segments.Count - 1);
                continue;
            }
            segments.Add(raw);
        }
        return segments;
    }

    // Абсолютность хостового пути. Path.IsPathFullyQualified знает только пути текущей ОС,
    // поэтому диск-префикс Windows («C:\...», «C:/...») признаётся абсолютным в любом разборе:
    // политика сверяет чужие хостовые строки и не должна зависеть от ОС раннера (bd2ce99b п.9:
    // на Windows любой штатный том строился от пути с диск-префиксом и получал ложный отказ,
    // Linux-CI молчал). Ложного принятия нет: путь по-прежнему обязан лежать СТРОГО внутри
    // корня стенда, а сегмент «C:» не совпадёт с корнем иной формы. Регистр буквы диска
    // сравнение различает (сверки корня и таблицы — Ordinal): в живом прогоне ложного отказа
    // нет, потому что и корень контекста, и хостовые пути маунтов собирает менеджер пары из
    // ОДНОЙ канонизации (BuildPlan: RealPath, CheckedMounts: CanonicalMount) — форму совпадения
    // закрепляет SplitMountPolicyTests.РегистрДиска_ОднаКаноническаяФорма (RP-2A1e канд.5).
    private static bool IsFullyQualifiedHostPath(string path) =>
        Path.IsPathFullyQualified(path) || IsWindowsDriveRooted(path);

    // «X:\» или «X:/» — начало абсолютного Windows-пути: первое двоеточие здесь часть
    // хостовой части, а не граница host:container (разбор «C:\...:/work» и «a:/x» различает).
    private static bool IsWindowsDriveRooted(string path) =>
        path.Length >= 3
        && char.IsAsciiLetter(path[0])
        && path[1] == ':'
        && (path[2] == '\\' || path[2] == '/');

    // path внутри base (или равен ему)
    private static bool IsUnder(List<string> path, List<string> @base) =>
        path.Count >= @base.Count && @base.SequenceEqual(path.Take(@base.Count));
}