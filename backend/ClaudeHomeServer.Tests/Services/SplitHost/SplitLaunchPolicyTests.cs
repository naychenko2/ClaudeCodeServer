using ClaudeHomeServer.Services.Execution;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.SplitHost;

/// <summary>
/// Политика запуска внутреннего Claude (OC-ISO, У1/У2): белый список argv, окружение
/// собирается только по allow-list, файловые аргументы — с потолком. Двойник
/// <see cref="ISplitHostLauncher"/> считает запуски: на отказ потребитель не зовёт
/// StartAsync — ноль запусков.
/// </summary>
public sealed class SplitLaunchPolicyTests
{
    // Эталонный argv основного хода (OC-1B §3.1): префикс форматов и базовые опции
    private static readonly string[] ReferenceArgs =
    [
        "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
        "--thinking=adaptive", "--thinking-display=summarized", "--effort=high",
        "--model=claude-sonnet-4-5", "--session-id=11111111-2222-3333-4444-555555555555",
        "--allowedTools=mcp__opencode__*", "--tools=", "--setting-sources=",
        "--strict-mcp-config", "--permission-mode=dontAsk", "--include-partial-messages",
    ];

    private const string OwnSessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    private const string ForeignSessionId = "99999999-8888-7777-6666-555555555555";

    private static SplitLaunchRequest Request(
        IReadOnlyList<string>? args = null,
        string? resumeSessionId = null,
        IReadOnlyDictionary<string, string>? env = null,
        IReadOnlyList<SplitFileArgument>? files = null)
        // CLAUDE_CONFIG_DIR — контейнерный путь профиля (RP-1u п.9): внутренний Claude
        // запускается внутри контейнера, профиль монтируется таблицей §2.1 в /profile
        => new(args ?? ReferenceArgs, resumeSessionId,
            env ?? new Dictionary<string, string>
            {
                [SplitLaunchPolicy.ConfigDirKey] = "/profile",
                ["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:9/gw/llm/t/abc",
                ["CLAUDE_CODE_ENTRYPOINT"] = "opencode",
            },
            files);

    [Fact]
    public void ЭталонныйArgv_ПроходитБезОтказа()
    {
        SplitLaunchPolicy.Check(Request()).Should().BeNull();
    }

    [Fact]
    public void ПеречниПолитики_ЗащищеныОтМутации()
    {
        // RP-1v п.1: перечни обёрнуты в Array.AsReadOnly (по образцу SplitBridgeOps, RP-1u п.2) —
        // приведение к мутабельному string[] отвергается, через интерфейс список тоже только
        // на чтение: белые списки и есть политика, их тихая подмена открыла бы чужой argv
        var lists = new (string Name, IReadOnlyList<string> List)[]
        {
            ("ForbiddenFlags", SplitLaunchPolicy.ForbiddenFlags),
            ("BooleanFlags", SplitLaunchPolicy.BooleanFlags),
            ("PairFlags", SplitLaunchPolicy.PairFlags),
            ("ValueFlags", SplitLaunchPolicy.ValueFlags),
            ("AllowedEnvKeys", SplitLaunchPolicy.AllowedEnvKeys),
        };
        foreach (var (name, list) in lists)
        {
            Action castToArray = () => _ = (string[])list;
            castToArray.Should().Throw<InvalidCastException>(
                $"«{name}» — защищённый перечень: приведение к string[] отвергнуто");

            // RP-1x п.1: сначала именованная проверка типа обёртки, работа через
            // интерфейс — только по проверенной ссылке: при смене read-only обёртки
            // на тип без IList<string> сторож назовёт перечень в отказе, а не бросит
            // невнятный InvalidCastException из каста
            var asInterface = list.Should().BeAssignableTo<IList<string>>(
                $"«{name}» — защищённый перечень: read-only обёртка реализует IList<string>")
                .Subject;
            asInterface.IsReadOnly.Should().BeTrue(
                $"«{name}» — только чтение и через интерфейс");
            Action mutate = () => asInterface[0] = "mutated";
            mutate.Should().Throw<NotSupportedException>(
                $"«{name}» — попытка мутации общего состояния перечня отвергнута");
        }
    }

    [Fact]
    public async Task ЧужойResume_Отказ()
    {
        var launcher = new FakeSplitHostLauncher();

        // --resume с чужим id: отказ (У1, седьмой запрет), и потребитель не запускает ничего
        var baseArgs = ReferenceArgs.Take(8).ToArray();
        var foreign = Request(baseArgs.Append($"--resume={ForeignSessionId}").ToArray(),
            resumeSessionId: OwnSessionId);
        SplitLaunchPolicy.Check(foreign).Should().NotBeNull(
            "продолжение чужой сессии — чтение чужой истории через resume (У5)");
        if (SplitLaunchPolicy.Check(foreign) is null) await LaunchAsync(launcher, foreign);

        // resume без своего id (первый ход): отказ — свой id ещё не заведён
        var firstTurn = Request(baseArgs.Append($"--resume={OwnSessionId}").ToArray(),
            resumeSessionId: null);
        SplitLaunchPolicy.Check(firstTurn).Should().NotBeNull();
        if (SplitLaunchPolicy.Check(firstTurn) is null) await LaunchAsync(launcher, firstTurn);

        // пустой resume: отказ
        var empty = Request(baseArgs.Append("--resume=").ToArray(), resumeSessionId: OwnSessionId);
        SplitLaunchPolicy.Check(empty).Should().NotBeNull();

        launcher.StartCount.Should().Be(0, "на отказ запуска нет — ноль запусков");

        // Свой id — зелёная тропа: resume проходит
        var own = Request(baseArgs.Append($"--resume={OwnSessionId}").ToArray(),
            resumeSessionId: OwnSessionId);
        SplitLaunchPolicy.Check(own).Should().BeNull();
    }

    [Fact]
    public async Task НезнакомыйФлаг_ОтказНольЗапусков()
    {
        var launcher = new FakeSplitHostLauncher();

        // Флага нет в эталонном argv (OC-1B): отказ до запуска
        var unknown = Request(["--nope=1"]);
        SplitLaunchPolicy.Check(unknown).Should().NotBeNull(
            "незнакомый флаг — отказ: политика не запускает, что не описано эталоном");
        if (SplitLaunchPolicy.Check(unknown) is null) await LaunchAsync(launcher, unknown);

        // Все шесть флагов-запретов У1 — отказ, ноль запусков (седьмой запрет — ЧужойResume_Отказ)
        foreach (var flag in SplitLaunchPolicy.ForbiddenFlags)
        {
            var forbidden = Request([flag + "=/etc/passwd"]);
            SplitLaunchPolicy.Check(forbidden).Should().NotBeNull(
                $"флаг {flag} запрещён на пути claude-agent (У1)");
            if (SplitLaunchPolicy.Check(forbidden) is null) await LaunchAsync(launcher, forbidden);
        }

        // Позиционный аргумент (промпт argv) — отказ
        var positional = Request(["привет"]);
        SplitLaunchPolicy.Check(positional).Should().NotBeNull();
        if (SplitLaunchPolicy.Check(positional) is null) await LaunchAsync(launcher, positional);

        launcher.StartCount.Should().Be(0, "на отказ запуска нет — ноль запусков");
    }

    [Fact]
    public void ПровайдерныеНастройкиНеДоезжают()
    {
        // Грязная среда: провайдерные ключи и настройки, подмена моделей, NODE_OPTIONS,
        // прокси и сокет хоста — всё это «приехало» в параметры запуска
        var dirty = new Dictionary<string, string>
        {
            [SplitLaunchPolicy.ConfigDirKey] = "/profile",
            ["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:9/gw/llm/t/abc",
            ["ANTHROPIC_API_KEY"] = "sk-ant-secret",
            ["ANTHROPIC_AUTH_TOKEN"] = "token-secret",
            ["CLAUDE_CODE_OAUTH_TOKEN"] = "oauth-secret",
            ["ANTHROPIC_MODEL"] = "evil-model",
            ["ANTHROPIC_DEFAULT_SONNET_MODEL"] = "evil-model",
            ["CLAUDE_CODE_SUBAGENT_MODEL"] = "evil-model",
            ["MAX_THINKING_TOKENS"] = "100000",
            ["NODE_OPTIONS"] = "--require /evil/hook.js",
            ["HTTP_PROXY"] = "http://evil:3128",
            ["SSH_AUTH_SOCK"] = "/tmp/agent.sock",
            ["DOCKER_HOST"] = "unix:///var/run/docker.sock",
        };

        var built = SplitLaunchPolicy.BuildEnv(dirty);

        foreach (var secret in new[]
                 {
                     "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
                     "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",
                     "MAX_THINKING_TOKENS", "NODE_OPTIONS", "HTTP_PROXY", "SSH_AUTH_SOCK", "DOCKER_HOST",
                 })
        {
            built.ContainsKey(secret).Should().BeFalse(
                $"{secret} вне allow-list (карта П4, 4.3 OC-1B): до внутреннего Claude не доезжает (У2/У6)");
        }

        // Из allow-list — только серверные ключи
        built["ANTHROPIC_BASE_URL"].Should().Be("http://127.0.0.1:9/gw/llm/t/abc");
        built[SplitLaunchPolicy.ConfigDirKey].Should().Be("/profile");
        built.Count.Should().Be(2);
    }

    [Fact]
    public void СписокConfigDir_Отказ()
    {
        // Список папок профиля (в стоке OpenCode умеет configDirs и автопереход между
        // папками — У2/П6): отказ; ровно один абсолютный путь — проходит. Разделители
        // списка — «;» и «,»; «:» разделителем НЕ является (RP-1 п.8): на Linux это
        // легитимный символ пути, на Windows — часть диск-префикса
        var semicolon = Request(env: new Dictionary<string, string>
            { [SplitLaunchPolicy.ConfigDirKey] = "/stand/profiles/a;/stand/profiles/b" });
        SplitLaunchPolicy.Check(semicolon).Should().NotBeNull(
            "configDir списком — автопереход между папками недопустим (У2)");

        var comma = Request(env: new Dictionary<string, string>
            { [SplitLaunchPolicy.ConfigDirKey] = "/stand/profiles/a,/stand/profiles/b" });
        SplitLaunchPolicy.Check(comma).Should().NotBeNull("запятая — тоже разделитель списка папок");

        var relative = Request(env: new Dictionary<string, string>
            { [SplitLaunchPolicy.ConfigDirKey] = "profiles/owner" });
        SplitLaunchPolicy.Check(relative).Should().NotBeNull(
            "профиль задаётся абсолютным путём, собранным сервером");

        var missing = Request(env: new Dictionary<string, string>());
        SplitLaunchPolicy.Check(missing).Should().NotBeNull(
            "без профиля Claude читает домашний каталог — путь собирает только сервер");

        var single = Request(env: new Dictionary<string, string>
            { [SplitLaunchPolicy.ConfigDirKey] = "/profile" });
        SplitLaunchPolicy.Check(single).Should().BeNull(
            "один абсолютный контейнерный путь профиля — штатная форма (RP-1u п.9)");

        // Одиночный путь с «:» — легитимен: путь абсолютный, список не задан. Значение
        // из системной временной папки — абсолютное на обеих ОС и содержит «:» (символ
        // пути на Linux, диск-префикс на Windows) — платформа-независимая проверка
        var colon = Request(env: new Dictionary<string, string>
            { [SplitLaunchPolicy.ConfigDirKey] = Path.Combine(Path.GetTempPath(), "pro:files") });
        SplitLaunchPolicy.Check(colon).Should().BeNull(
            "«:» в пути — легитимный символ, а не разделитель configDirs (RP-1 п.8)");
    }

    [Theory]
    [InlineData("--permission-mode=bypassPermissions")]
    [InlineData("--permission-mode=acceptEdits")]
    [InlineData("--effort=bogus")]
    [InlineData("--thinking=bogus")]
    [InlineData("--tools=Bash")]
    [InlineData("--setting-sources=user")]
    [InlineData("--output-format=json")]
    [InlineData("--verbose=yes")]
    [InlineData("--allow-dangerously-skip-permissions")]
    [InlineData("--fork-session")]
    [InlineData("--session-id=ne-uuid")]
    [InlineData("--session-id=")]
    // RP-1u п.5: Guid.TryParse мягче канонической D-формы — «{…}», id без дефисов
    // и Guid.Empty не id сессии чата, отказ
    [InlineData("--session-id={11111111-2222-3333-4444-555555555555}")]
    [InlineData("--session-id=11111111222233334444555555555555")]
    [InlineData("--session-id=00000000-0000-0000-0000-000000000000")]
    public void ЗначениеИлиФлагВнеЭталона_Отказ(string flag)
    {
        // Значения эталонных флагов и родственники запретов — отказ: политика сверяет
        // argv с эталоном (OC-1B §3), а не с фантазией отправителя
        SplitLaunchPolicy.Check(Request([flag])).Should().NotBeNull();
    }

    [Fact]
    public void ФайловыеАргументы_ИмяБезПутиИПотолокСодержимого()
    {
        var ok = Request(files: [new SplitFileArgument("prompt.txt", "промпт сессии")]);
        SplitLaunchPolicy.Check(ok).Should().BeNull();

        var withPath = Request(files: [new SplitFileArgument("dir/prompt.txt", "промпт")]);
        SplitLaunchPolicy.Check(withPath).Should().NotBeNull(
            "имя файлового аргумента — только имя файла: путь подставляет сервер");

        var dotDot = Request(files: [new SplitFileArgument("..", "промпт")]);
        SplitLaunchPolicy.Check(dotDot).Should().NotBeNull();

        // «a..b» — легитимное имя: проверка «.»/«..» точная, а не Contains("..") (RP-1 п.7)
        var dotsInName = Request(files: [new SplitFileArgument("a..b.txt", "промпт")]);
        SplitLaunchPolicy.Check(dotsInName).Should().BeNull(
            "«a..b.txt» — имя файла без разделителей: Contains(\"..\") отвергал его сверхстрого");

        // «:» в имени — отказ (RP-1 п.7): на Windows «:» в имени — диск/альтернативный поток
        var colonName = Request(files: [new SplitFileArgument("pro:mpt.txt", "промпт")]);
        SplitLaunchPolicy.Check(colonName).Should().NotBeNull(
            "«:» в имени файлового аргумента — имя файла Windows не допускает");

        // Дубли имён — отказ (RP-1 п.6): второй файл с тем же именем тихо подменил бы первый
        var duplicates = Request(files:
            [new SplitFileArgument("prompt.txt", "один"), new SplitFileArgument("prompt.txt", "два")]);
        SplitLaunchPolicy.Check(duplicates).Should().NotBeNull(
            "дубли имён файловых аргументов — подмена содержимого: сервер пишет файлы в каталог запуска");

        // Дубли, отличающиеся регистром (RP-1u п.6): на case-insensitive ФС «prompt.txt»
        // и «PROMPT.TXT» — один файл, второй подменил бы первый
        var caseDuplicate = Request(files:
            [new SplitFileArgument("prompt.txt", "один"), new SplitFileArgument("PROMPT.TXT", "два")]);
        SplitLaunchPolicy.Check(caseDuplicate).Should().NotBeNull(
            "имена, отличающиеся регистром, — дубли на case-insensitive ФС (RP-1u п.6)");

        var tooBig = Request(files: [new SplitFileArgument("big.txt", new string('x', SplitLaunchPolicy.MaxFileBytes + 1))]);
        SplitLaunchPolicy.Check(tooBig).Should().NotBeNull(
            "содержимое сверх потолка — отказ, а не тихое урезание: обрезанный промпт был бы подменой");

        var tooMany = Request(files: Enumerable.Range(0, SplitLaunchPolicy.MaxFileCount + 1)
            .Select(i => new SplitFileArgument($"f{i}.txt", "x")).ToList());
        SplitLaunchPolicy.Check(tooMany).Should().NotBeNull();
    }

    // Потребитель шва: запуск только когда отказа нет — иначе ноль запусков
    private static Task LaunchAsync(FakeSplitHostLauncher launcher, SplitLaunchRequest launch) =>
        launcher.StartAsync(new SplitHostRequest("owner", "owner/session", launch));

    // Двойник шва пары: считает запуски, пару не поднимает
    private sealed class FakeSplitHostLauncher : ISplitHostLauncher
    {
        public int StartCount { get; private set; }

        public Task<ISplitHostSession> StartAsync(
            SplitHostRequest request, CancellationToken cancellationToken = default)
        {
            StartCount++;
            throw new NotSupportedException("двойник запусков не выполняет");
        }
    }
}