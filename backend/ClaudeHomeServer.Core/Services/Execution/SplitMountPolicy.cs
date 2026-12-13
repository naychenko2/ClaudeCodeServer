namespace ClaudeHomeServer.Services.Execution;

// Маунты и флаги docker пары split-host (OC-ISO, разрез §2.2 У5/У8/У9, §4.3). Argv
// контейнеров собирает в одной точке менеджер пары (OC-2A) по таблице ролей; политика
// сверяет собранный набор: флаг не из таблицы, путь вне корня стенда, профиль не своей
// роли — отказ ДО docker run. Сокет движка, --privileged, --pid=host, --network=host,
// ports и --add-host в таблицу не входят, поэтому запрещены обеим ролям; профиль
// Claude — только внутренней, и по владельцу.

/// <summary>Роль контейнера пары: Outer — наружный (OpenCode), Inner — внутренний (Claude).</summary>
public enum SplitHostRole
{
    Outer,
    Inner,
}

/// <summary>Маунт: хостовый путь → путь в контейнере.</summary>
public sealed record SplitMount(string HostPath, string ContainerPath, bool ReadOnly);

/// <summary>
/// Контекст маунтов: корень стенда и внутренние каталоги. Всё, что стенд монтирует, живёт
/// внутри <see cref="StandRoot"/>: корень стенда — не боевой <c>data/</c> и не домашний
/// каталог.
/// </summary>
public sealed record SplitMountContext(string StandRoot, string ProfilesRoot, string ProjectRoot);

public static class SplitMountPolicy
{
    /// <summary>
    /// Каталоги с ключами и учётками: не монтируются ни одной роли (образец —
    /// <c>AgentForbiddenPaths</c> DeviceAgent). Проверка идёт по всем сегментам пути,
    /// включая сегмент владельца, — и ложного отказа легитимному ключу нет (RP-1 п.2):
    /// генераторы ключей сервера не порождают имён этого списка. Профиль провайдера —
    /// ключ реестра «claude»/«claude-N» (LlmProviderRegistry, claude-profiles/{key}),
    /// подписки пула — «sub-{key}» (LlmProviderRegistry.ProfileDir("sub-"+key)),
    /// песочница — «default» или имя профиля хоста (DockerProcessRunner.RewriteProfileEnv):
    /// точечных имён с точкой в начале здесь нет. Если OC-2A введёт новый генератор
    /// ключей — сверить согласование заново: при столкновении ключ с именем из списка
    /// маунт профиля отвергается (fail-closed), а не монтируется.
    /// </summary>
    private static readonly string[] SecretDirectories = [".ssh", ".gnupg", ".aws", ".kube", ".claude"];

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
    /// <c>--label</c>, <c>--name</c>, <c>--workdir</c> держит менеджер (OC-2A); политика
    /// сверяет имена флагов, пути томов и значения сети/возможностей/привилегий.
    /// </summary>
    private static readonly IReadOnlyList<string> AllowedDockerFlags =
        ["--network", "--cap-drop", "--security-opt", "--user", "--label", "--name", "--workdir", "-v", "--volume"];

    /// <summary>
    /// Таблица маунтов по ролям (разрез §2.1): наружной — только проект (RW); внутренней —
    /// только профиль владельца с его историей Claude (RW). Сокет моста, секреты, боевой
    /// <c>data/</c> и чужие профили не монтируются никому. Таблица — convenience-сборка
    /// менеджера; фильтрует всё равно <see cref="CheckMount"/>.
    /// </summary>
    public static IReadOnlyList<SplitMount> AllowedMounts(SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (role == SplitHostRole.Outer)
            return [new SplitMount(ctx.ProjectRoot, "/work", false)];

        // ownerId валидируется ДО Path.Combine: абсолютное значение отбрасывает ProfilesRoot,
        // составное строит путь за границей — таблица внутренней роли не собирается (У13)
        if (!IsStrictOwnerSegment(ownerId))
            throw new ArgumentException(
                $"ownerId «{ownerId}» не строгий один сегмент пути — профиль внутренней роли не собирается (У13)",
                nameof(ownerId));

        return [new SplitMount(Path.Combine(ctx.ProfilesRoot, ownerId), "/profile", false)];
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
    // у явного маунта; docker.sock в спецификаторе — отказ лексически, до всякого разбора
    private static string? VolumeRefusalOf(string spec, SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (spec.Contains(DockerSocketPath, StringComparison.Ordinal))
            return $"Сокет движка контейнеров ({DockerSocketPath}) не монтируется ни одной роли (У9)";

        var colon = spec.IndexOf(':');
        if (colon <= 0)
            return $"Спецификатор тома «{spec}» неразбираем: нужен вид host:container[:ro]";

        // Диск-префикс (вид «C:\...», RP-1r): первое двоеточие Windows-пути — часть диска,
        // разбор отдал бы хосту «C» и выдал ложный отказ «путь не абсолютен» — форма явно
        // запрещена: хостовые пути пары абсолютные и лежат внутри корня стенда
        if (colon == 1 && char.IsAsciiLetter(spec[0]))
            return $"Спецификатор тома «{spec}»: Windows-диск-префикс (вид «C:\\...») не поддерживается — хостовый путь пары абсолютный внутри корня стенда (У9)";

        var host = spec[..colon];
        var container = spec[(colon + 1)..];
        // необязательные режимы :ro и :rw — оба по три символа, снимаются с контейнерного пути
        var containerPath =
            container.EndsWith(":ro", StringComparison.Ordinal) || container.EndsWith(":rw", StringComparison.Ordinal)
                ? container[..^3]
                : container;
        if (containerPath.Contains(DockerSocketPath, StringComparison.Ordinal))
            return $"Сокет движка контейнеров ({DockerSocketPath}) не монтируется ни одной роли (У9)";

        return CheckMountPath(host, role, ctx, ownerId);
    }

    /// <summary>
    /// Проверка явного маунта (хостовый и контейнерный пути). <paramref name="ownerId"/> —
    /// владелец профиля для роли Inner: граница per-owner (У13) сверяется по нему.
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
    // (OC-2A) строго по таблице §2.1, фильтр — последний барьер, а не источник маунтов.
    //
    // Граница ЛЕКСИЧЕСКАЯ (RP-1 п.3): политика в ФС не ходит, поэтому симлинк внутри
    // корня стенда мог бы вынести путь наружу — отсутствие симлинков в корне и
    // канонизация путей (реальные пути вместо связанных) перед docker run ответственность
    // менеджера пары (OC-2A): у него есть ФС, и argv он собирает из канонических путей
    private static string? CheckMountPath(
        string hostPath, SplitHostRole role, SplitMountContext ctx, string ownerId)
    {
        if (string.IsNullOrWhiteSpace(hostPath) || !Path.IsPathFullyQualified(hostPath))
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
                    return $"ownerId «{ownerId}» не строгий один сегмент пути (без разделителей, «.», «..») — per-owner-граница профиля не определима (У13)";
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
    // (RP-1r): нормализация схлопнула бы «a/../b» в один «b» и приняла его за владельца
    private static bool IsStrictOwnerSegment(string ownerId) =>
        ownerId.Length > 0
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

    // path внутри base (или равен ему)
    private static bool IsUnder(List<string> path, List<string> @base) =>
        path.Count >= @base.Count && @base.SequenceEqual(path.Take(@base.Count));
}