using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6M, остаток О1 независимой QA (задача 639b1eec): доказательство «0 внешних соединений
// в приватном профиле» обязано воспроизводиться ИЗ РЕПОЗИТОРИЯ, а не из самоотчёта. Здесь
// сырые трассы шести аудитов (docs/operations/harness-stand-lock/audits/<runId>/strace.txt)
// разбираются как факт: приватные — ноль внешних connect() и при этом настоящий выход на
// маршрут 127.0.0.1:18022 (а не пустая трасса --help/--version); аудиты умолчаний — внешние
// попытки есть. Строки harness-runs.jsonl сверяются с трассой по порядку и содержанию:
// externalConnections = число connect(), attempts[] = те же ip:port/result/host в том же
// порядке, portZeroProbes = адреса connect() на порт 0. Вердикт аудита обязан следовать за сетью.
//
// Дополнительно (C-D-H6M, блокер 1): заголовки Authorization в трассах обязаны быть
// замаскированы (Basic и Bearer). Тест проверяет не git HEAD, а рабочее дерево:
// HarnessCaseSet.RepoFile поднимается от AppContext.BaseDirectory и читает файлы
// с диска — в CI рабочее дерево совпадает с коммитом, локально — это рабочая копия,
// незакоммиченные правки тесту видны. В истории ветки (74c7daa22, ff3e9543f) сырые
// Basic-значения остались (эфемерные пароли opencode serve) — история намеренно
// не переписывалась, решение о переписывании/принятии риска — до мержа в master
// (шапка манифеста H6M).
//
// Мутация: заменить приватную трассу на лог --version (без connect), добавить в неё внешний
// connect, поменять порядок attempts[] или вернуть base64 в Authorization — тест краснеет.
public sealed class HarnessAuditEvidenceTests
{
    private const string AuditsRoot = "docs/operations/harness-stand-lock/audits";

    // runId аудитов H6M и их режим (сверено с harness-runs.jsonl).
    private static readonly (string RunId, string Mode)[] Audits =
    [
        ("h6m-20261214T061444Z-claude-audit-private", "private"),
        ("h6m-20261214T061500Z-qwen-audit-defaults", "defaults"),
        ("h6m-20261214T061730Z-qwen-audit-private", "private"),
        ("h6m-20261214T061800Z-opencode-audit-private", "private"),
        ("h6m-20261214T061826Z-claude-audit-defaults", "defaults"),
        ("h6m-20261214T061845Z-opencode-audit-defaults", "defaults"),
    ];

    // Начало строки connect() к AF_INET: pid, порт и адрес. Хвост (результат `= 0`/`= -1`
    // либо `<unfinished ...>`) разбирается отдельно — см. ParseLines.
    private static readonly Regex ConnectHead = new(
        @"^(?<pid>\d+)\s+connect\(\d+, \{sa_family=AF_INET, sin_port=htons\((?<port>\d+)\), sin_addr=inet_addr\(""(?<ip>[0-9.]+)""\)\},\s*\d+",
        RegexOptions.Compiled);

    private static readonly Regex ConnectResult = new(@"=\s*(?<ret>-?\d+)", RegexOptions.Compiled);

    // Продолжение прерванного connect(): strace режет вывод на `<unfinished ...>` (адрес уже
    // напечатан) и `<... connect resumed>) = <результат>` (адреса во второй строке уже нет).
    private static readonly Regex ResumedConnect = new(
        @"^(?<pid>\d+)\s+<\.\.\. connect resumed>\)\s*=\s*(?<ret>-?\d+)",
        RegexOptions.Compiled);

    // SNI из TLS ClientHello: в дампе sendto имя сервера идёт печатной строкой сразу после
    // октета длины (`\0\0\21api.anthropic.com` => "api.anthropic.com"). По нему сверяется host.
    private static readonly Regex SniHost = new(
        @"\\0\\0\\[0-7]{1,3}(?<host>[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)",
        RegexOptions.Compiled);

    // Basic — base64 пары «пользователь:пароль»; Bearer — токен. Оба обязаны быть замаскированы.
    private static readonly Regex UnmaskedBasic = new(
        @"Authorization:\s*Basic\s+[A-Za-z0-9+/=]{8,}", RegexOptions.Compiled);
    private static readonly Regex UnmaskedBearer = new(
        @"Authorization:\s*Bearer\s+[A-Za-z0-9._~+/=-]{8,}", RegexOptions.Compiled);

    // Один connect() к AF_INET: адрес, порт и результат сисколла (0 — установлено,
    // отрицательный — `-1 EINPROGRESS`; завершение неблокирующего connect трасса не показывает).
    private readonly record struct Conn(string Ip, int Port, int Result);

    private static string TracePath(string runId) => $"{AuditsRoot}/{runId}/strace.txt";

    private static IReadOnlyList<Conn> Parse(string file) =>
        ParseLines(File.ReadAllLines(HarnessCaseSet.RepoFile(file)));

    /// <summary>
    /// Разбор connect() из строк трассы. Устойчив к переносу syscall'а на две строки: адрес
    /// берётся из `<unfinished ...>`, результат — из `<... connect resumed>`; полная строка
    /// (`= <результат>` в той же строке) разбирается как есть.
    /// </summary>
    private static IReadOnlyList<Conn> ParseLines(IEnumerable<string> lines)
    {
        var result = new List<Conn>();
        var pending = new Dictionary<string, Conn>(StringComparer.Ordinal);

        foreach (var line in lines)
        {
            var resumed = ResumedConnect.Match(line);
            if (resumed.Success)
            {
                if (pending.Remove(resumed.Groups["pid"].Value, out var head))
                    result.Add(head with { Result = int.Parse(resumed.Groups["ret"].Value) });
                continue;
            }

            var headMatch = ConnectHead.Match(line);
            if (!headMatch.Success) continue;

            var conn = new Conn(
                headMatch.Groups["ip"].Value,
                int.Parse(headMatch.Groups["port"].Value),
                0);

            if (line.Contains("<unfinished", StringComparison.Ordinal))
            {
                pending[headMatch.Groups["pid"].Value] = conn;
                continue;
            }

            var tail = ConnectResult.Match(line, headMatch.Length);
            if (tail.Success)
                conn = conn with { Result = int.Parse(tail.Groups["ret"].Value) };
            result.Add(conn);
        }

        return result;
    }

    private static bool IsLoopback(string ip) => ip.StartsWith("127.", StringComparison.Ordinal);

    private static IReadOnlyList<Conn> External(IReadOnlyList<Conn> conns) =>
        conns.Where(c => !IsLoopback(c.Ip) && c.Port > 0).ToArray();

    // Результат сисколла в словаре attempts[]: `= 0` — соединение установлено,
    // отрицательный (`-1 EINPROGRESS`) — неблокирующий connect ещё не завершён.
    private static string ResultLabel(int ret) => ret == 0 ? "connected" : "inprogress";

    // Регистрируемый домен (последние два ярлыка): «api.opencode.ai» и «models.opencode.ai»
    // ведут на один сервис вендора; точное имя из SNI тоже засчитывается.
    private static string RegistrableDomain(string host)
    {
        var labels = host.Trim().Split('.', StringSplitOptions.RemoveEmptyEntries);
        return labels.Length <= 2 ? string.Join('.', labels) : string.Join('.', labels[^2..]);
    }

    // SNI из TLS ClientHello в трассе (null — трасса без рукопожатия, как у локальных прогонов).
    private static string? ParseSniHost(string file) =>
        File.ReadAllLines(HarnessCaseSet.RepoFile(file))
            .Where(l => l.Contains("sendto(", StringComparison.Ordinal)
                        && l.Contains(@"\26\3\1", StringComparison.Ordinal))
            .Select(l => SniHost.Match(l))
            .Where(m => m.Success)
            .Select(m => m.Groups["host"].Value)
            .FirstOrDefault();

    // В файле два варианта строк: H6M (runId) и замеры драйвера H6P (runVersion). Аудит
    // сверяет только H6M-строки с закоммиченными трассами — строки драйвера отбираются.
    private static Dictionary<string, JsonObject> LoadRows() =>
        File.ReadAllLines(HarnessCaseSet.RepoFile("docs/research/harness-runs.jsonl"))
            .Where(l => !string.IsNullOrWhiteSpace(l))
            .Select(l => JsonNode.Parse(l)!.AsObject())
            .Where(r => r["runId"] is not null)
            .ToDictionary(r => r["runId"]!.GetValue<string>(), StringComparer.Ordinal);

    [Fact]
    public void ПриватныеАудиты_НольВнешнихИПриЭтомПолныйЦикл()
    {
        foreach (var (runId, mode) in Audits.Where(a => a.Mode == "private"))
        {
            var conns = Parse(TracePath(runId));

            External(conns).Should().BeEmpty(
                $"{runId}: в приватном профиле внешних connect() быть не должно");

            // Не пустая трасса --help/--version: движок реально пошёл на маршрут модели.
            conns.Should().Contain(c => c.Ip == "127.0.0.1" && c.Port == 18022,
                $"{runId}: полный цикл обязан показать выход на маршрут 127.0.0.1:18022");
        }
    }

    [Fact]
    public void АудитыУмолчаний_ВнешниеПопыткиЕсть()
    {
        foreach (var (runId, mode) in Audits.Where(a => a.Mode == "defaults"))
        {
            External(Parse(TracePath(runId))).Should().NotBeEmpty(
                $"{runId}: умолчания обязаны показать внешние попытки — иначе трасса не о том цикле");
        }
    }

    [Fact]
    public void СтрокиЗамеров_СовпадаютСТрассой()
    {
        var rows = LoadRows();

        foreach (var (runId, mode) in Audits)
        {
            var row = rows[runId];
            var network = row["network"]!.AsObject();
            var conns = Parse(TracePath(runId));
            var external = External(conns);

            // evidence указывает на закоммиченную трассу этого прогона.
            var evidence = network["evidence"]!.GetValue<string>();
            evidence.Should().Be(TracePath(runId), $"{runId}: evidence обязан указывать на трассу прогона");
            File.Exists(HarnessCaseSet.RepoFile(evidence)).Should().BeTrue($"{runId}: файл трассы существует");

            // H6L (пункт 1 хвоста 67721031): одна семантика с TraceAudit H6P —
            // externalAttempts = все внешние connect(), externalConnections = только
            // установленные (= 0), то есть EINPROGRESS попыткой остаётся, соединением нет.
            network["externalAttempts"]!.GetValue<int>().Should().Be(external.Count,
                $"{runId}: externalAttempts = число внешних connect()");
            network["externalConnections"]!.GetValue<int>().Should()
                .Be(external.Count(c => c.Result == 0),
                    $"{runId}: externalConnections = установленные connect() (= 0)");

            // attempts[] — по записи на каждый внешний connect(), В ПОРЯДКЕ ТРАССЫ, с теми же
            // ip/port/result. host обязан не пустовать и (где есть SNI) вести на тот же сервис.
            var attempts = network["attempts"]!.AsArray();
            attempts.Count.Should().Be(external.Count,
                $"{runId}: attempts[] — по записи на каждый внешний connect()");
            for (var i = 0; i < external.Count; i++)
            {
                var attempt = attempts[i]!.AsObject();
                attempt["ip"]!.GetValue<string>().Should().Be(external[i].Ip,
                    $"{runId}: attempts[{i}].ip = адрес connect() из трассы");
                attempt["port"]!.GetValue<int>().Should().Be(external[i].Port,
                    $"{runId}: attempts[{i}].port = порт connect() из трассы");
                attempt["syscall"]!.GetValue<string>().Should().Be("connect",
                    $"{runId}: attempts[{i}].syscall");
                attempt["result"]!.GetValue<string>().Should().Be(ResultLabel(external[i].Result),
                    $"{runId}: attempts[{i}].result = результат connect() ({external[i].Result})");
                attempt["host"]!.GetValue<string>().Should().NotBeNullOrWhiteSpace(
                    $"{runId}: attempts[{i}].host обязан быть указан");
            }

            var sni = ParseSniHost(TracePath(runId));
            if (sni is not null)
            {
                var domain = RegistrableDomain(sni);
                attempts.Select(a => RegistrableDomain(a!["host"]!.GetValue<string>()))
                    .Should().OnlyContain(d => d == domain,
                        $"{runId}: host попыток обязан вести на сервис из SNI трассы ({sni})");
            }

            // portZeroProbes — уникальные адреса connect() на порт 0 (выбор адреса источника,
            // не трафик). В трассе такие connect() повторяются (две волны проб), в строку идёт
            // уникальное множество адресов.
            var traceProbes = conns.Where(c => c.Port == 0).Select(c => c.Ip).Distinct()
                .OrderBy(x => x, StringComparer.Ordinal).ToArray();
            var recordedProbes = (network["portZeroProbes"]?.AsArray() ?? new JsonArray())
                .Select(x => x!.GetValue<string>())
                .OrderBy(x => x, StringComparer.Ordinal).ToArray();
            recordedProbes.Should().Equal(traceProbes,
                $"{runId}: portZeroProbes = адреса connect() на порт 0 из трассы");

            if (mode == "private")
                attempts.Should().BeEmpty($"{runId}: приватный профиль — attempts[] пуст");
        }
    }

    [Fact]
    public void Трассы_НеСодержатНезамаскированныхAuthorization()
    {
        foreach (var (runId, _) in Audits)
        {
            var text = File.ReadAllText(HarnessCaseSet.RepoFile(TracePath(runId)));

            UnmaskedBasic.Matches(text).Should().BeEmpty(
                $"{runId}: Authorization: Basic — только <stub-redacted>, сырого base64 быть не должно");
            UnmaskedBearer.Matches(text).Should().BeEmpty(
                $"{runId}: Authorization: Bearer — только <stub-redacted>, сырого токена быть не должно");
        }

        // Маскировка именно выполнена, а не просто «секрета нет»: обе OpenCode-трассы несут маркер.
        var openCode = new[]
        {
            "h6m-20261214T061800Z-opencode-audit-private",
            "h6m-20261214T061845Z-opencode-audit-defaults",
        };
        foreach (var runId in openCode)
        {
            File.ReadAllText(HarnessCaseSet.RepoFile(TracePath(runId))).Should()
                .Contain("Authorization: Basic <stub-redacted>",
                    $"{runId}: Basic-заголовок замаскирован до <stub-redacted>");
        }
    }

    [Fact]
    public void ПарсерConnect_СобираетАдресИРезультатИзПеренесённойСтроки()
    {
        // strace режет прерванный connect() на две строки: адрес в `<unfinished ...>`,
        // результат в `<... connect resumed>` (в приватной трассе OpenCode это ровно так).
        var lines = new[]
        {
            @"2265156 connect(21, {sa_family=AF_INET, sin_port=htons(18022), sin_addr=inet_addr(""127.0.0.1"")}, 16 <unfinished ...>",
            @"2263652 <... sendto resumed>)           = 2055",
            @"2265156 <... connect resumed>)          = -1 EINPROGRESS (Operation now in progress)",
            @"2265061 connect(14, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(""104.18.11.66"")}, 16) = 0",
            @"2265061 connect(15, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(""104.18.10.66"")}, 16) = -1 EINPROGRESS (Operation now in progress)",
            @"2265061 connect(16, {sa_family=AF_UNIX, sun_path=""/var/run/nscd/socket""}, 110) = -1 ENOENT (No such file or directory)",
        };

        ParseLines(lines).Should().Equal(
            new Conn("127.0.0.1", 18022, -1),
            new Conn("104.18.11.66", 443, 0),
            new Conn("104.18.10.66", 443, -1));

        // Реальная трасса OpenCode: connect с `<unfinished>/<resumed>` обязан попасть в разбор.
        Parse(TracePath("h6m-20261214T061845Z-opencode-audit-defaults")).Should()
            .Contain(new Conn("127.0.0.1", 18022, -1),
                "перенесённый connect() на 18022 разобран вместе с результатом");
    }

    [Fact]
    public void ВердиктАудита_СледуетЗаСетью()
    {
        var allowed = new[] { "probe-ok", "audit-clean", "audit-blocked" };
        var rows = LoadRows().Values
            .Where(r => r["phase"]!.GetValue<string>() is "probe" or "audit")
            .ToArray();

        foreach (var row in rows)
        {
            var verdict = row["verdict"]!.GetValue<string>();
            verdict.Should().BeOneOf(allowed, $"runId {row["runId"]}: словарь verdict объявлен");

            if (row["phase"]!.GetValue<string>() != "audit") continue;

            var attempts = row["network"]!["externalAttempts"]!.GetValue<int>();
            verdict.Should().Be(attempts == 0 ? "audit-clean" : "audit-blocked",
                $"runId {row["runId"]}: audit-clean ⟺ 0 внешних попыток (соединения — отдельно)");
        }
    }

    [Fact]
    public void Манифест_ПеречисляетВсеАудиты()
    {
        var manifest = File.ReadAllText(HarnessCaseSet.RepoFile("docs/research/harness-audit-evidence-h6m.md"));
        foreach (var (runId, _) in Audits)
        {
            manifest.Should().Contain(runId, $"манифест обязан перечислять runId {runId}");
            manifest.Should().Contain($"{runId}/strace.txt",
                $"манифест обязан связывать {runId} с файлом трассы");
            File.Exists(HarnessCaseSet.RepoFile(TracePath(runId))).Should().BeTrue(
                $"{runId}: трасса закоммичена");
        }
    }
}
