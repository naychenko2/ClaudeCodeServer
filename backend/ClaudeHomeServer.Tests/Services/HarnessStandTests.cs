using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Границы офлайн-стенда сменных харнессов (H2A, фича c4946503): каждая из пяти границ —
// Testing, пустой DataPath, раздельные владельцы/профили/токены/проекты, отсутствие боевых
// маунтов, запрет внешней сети и облачного резерва. Отказ закрывает запуск, а аренда ресурса
// эксклюзивна: второй получает «занято», старое освобождение не снимает новую аренду.
//
// Тесты не поднимают хост и не ходят в сеть: проверяются чистая функция границ и книга
// аренды. Testing ставит TestEnvironmentBootstrap (ModuleInitializer сборки), поэтому
// проверка среды читает РЕАЛЬНОЕ окружение процесса, а не подставную строку.
public class HarnessStandTests
{
    private sealed class Stand : IDisposable
    {
        public string Root { get; }
        public string DataDirectory { get; }
        public string DataPath => Path.Combine(DataDirectory, "projects.json");

        public IReadOnlyList<string> Owners { get; } = ["owner-a", "owner-b"];
        public IReadOnlyList<string> Tokens { get; } = ["stand-owner-a", "stand-owner-b"];
        public IReadOnlyList<string> Profiles { get; }
        public IReadOnlyList<string> Projects { get; }
        public IReadOnlyList<string> Mounts { get; }

        public Stand()
        {
            Root = Path.Combine(Path.GetTempPath(), "ccs_stand_" + Guid.NewGuid().ToString("N"));
            DataDirectory = Path.Combine(Root, "data");
            Profiles =
            [
                Path.Combine(Root, "profiles", "owner-a"),
                Path.Combine(Root, "profiles", "owner-b"),
            ];
            Projects =
            [
                Path.Combine(Root, "projects", "project-a"),
                Path.Combine(Root, "projects", "project-b"),
            ];
            Mounts =
            [
                DataDirectory,
                Path.Combine(Root, "profiles"),
                Path.Combine(Root, "projects"),
            ];

            Directory.CreateDirectory(DataDirectory);
            foreach (var directory in Profiles.Concat(Projects))
                Directory.CreateDirectory(directory);
        }

        public StandBoundaryInput Input(string environment = "Testing") => new()
        {
            EnvironmentName = environment,
            StandRoot = Root,
            DataPath = DataPath,
            OwnerNames = Owners,
            OwnerProfileRoots = Profiles,
            OwnerTokens = Tokens,
            ProjectRoots = Projects,
            Mounts = Mounts,
            ClearedEnvironmentKeys = StandBoundary.RequiredClearedEnvironment,
            OutboundNetworkAllowed = false,
            CloudFallbackConfigured = false,
            Network = CompleteNetworkObservation(),
        };

        // Полное наблюдение: контрольное событие видно для основного и дочернего процессов
        // по DNS/TCP/UDP; попытки и одно локальное соединение учтены отдельно.
        public static StandNetworkObservation CompleteNetworkObservation(string controlId = "control-1")
        {
            var events = new List<StandTrafficEvent>();
            foreach (var role in new[] { StandProcessRole.Main, StandProcessRole.Child })
            {
                events.Add(new StandTrafficEvent(controlId, role, StandTrafficProtocol.Dns,
                    StandTrafficOutcome.Attempt, "localhost"));
                events.Add(new StandTrafficEvent(controlId, role, StandTrafficProtocol.Tcp,
                    StandTrafficOutcome.Attempt, "127.0.0.1:5599"));
                events.Add(new StandTrafficEvent(controlId, role, StandTrafficProtocol.Udp,
                    StandTrafficOutcome.Attempt, "127.0.0.1:5599"));
            }

            events.Add(new StandTrafficEvent(controlId, StandProcessRole.Main,
                StandTrafficProtocol.Tcp, StandTrafficOutcome.Established, "127.0.0.1:5599"));
            return new StandNetworkObservation { ControlId = controlId, Events = events };
        }

        public void Dispose()
        {
            try { Directory.Delete(Root, recursive: true); }
            catch { /* временный каталог уберётся системой */ }
        }
    }

    private static string[] IssueCodes(StandBoundaryReport report) =>
        report.Issues.Select(issue => issue.Code).ToArray();

    [Fact]
    public void ГраницыСтенда_TestingПустойDataPathДваВладельца_Допускает()
    {
        using var stand = new Stand();

        var report = StandBoundary.Check(stand.Input());

        report.Allowed.Should().BeTrue(
            "Testing, пустой DataPath, два владельца/проекта, профили и токены внутри стенда");
        report.Issues.Should().BeEmpty();
    }

    [Fact]
    public void СредаПрогона_TestingДоЗагрузкиНастроек()
    {
        // Образец порядка — TestEnvironmentBootstrap: ModuleInitializer ставит Testing до
        // первого теста. Граница читает реальное окружение процесса, а не константу теста.
        var actual = Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT");
        actual.Should().Be("Testing", "TestEnvironmentBootstrap включает Testing до загрузки настроек");

        using var stand = new Stand();
        StandBoundary.Check(stand.Input(actual!)).Allowed.Should().BeTrue();
    }

    [Fact]
    public void ГраницаСреды_ПодставнойProduction_ОтказЗакрываетЗапуск()
    {
        using var stand = new Stand();
        var leases = new StandLeaseBook();
        const string resource = "stand:model-route";

        var decision = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input("Production"), resource, stand.Owners[0]), leases);

        decision.Started.Should().BeFalse("не Testing — границы стенда не подтверждены");
        decision.RefusalCode.Should().Be(StandLaunch.BoundaryRefused);
        decision.Issues.Select(issue => issue.Code).Should().Contain("environment_not_testing");
        leases.Current(resource).Should().BeNull("отказ проверки не занимает ресурс стенда");
    }

    [Fact]
    public void ПустойDataPath_ЗанятыйКаталог_Отказ()
    {
        using var stand = new Stand();
        File.WriteAllText(Path.Combine(stand.DataDirectory, "users.json"), "{}");

        var report = StandBoundary.Check(stand.Input());

        report.Allowed.Should().BeFalse();
        IssueCodes(report).Should().Contain("data_path_not_empty");
    }

    [Fact]
    public void Маунты_БоевойКореньВнеСтенда_Отказ()
    {
        using var stand = new Stand();
        var prodMount = Path.Combine(Path.GetTempPath(), "ccs_prod_mount_" + Guid.NewGuid().ToString("N"));
        var input = stand.Input() with { Mounts = [.. stand.Mounts, prodMount] };

        var report = StandBoundary.Check(input);

        report.Allowed.Should().BeFalse();
        IssueCodes(report).Should().Contain("mount_outside_stand");
    }

    [Fact]
    public void Окружение_НеочищенныйКлюч_Отказ()
    {
        using var stand = new Stand();
        var input = stand.Input() with
        {
            ClearedEnvironmentKeys = StandBoundary.RequiredClearedEnvironment
                .Where(key => key != "CLAUDE_CODE_OAUTH_TOKEN")
                .ToArray(),
        };

        var report = StandBoundary.Check(input);

        report.Allowed.Should().BeFalse();
        report.Issues.Should().ContainSingle(issue =>
            issue.Code == "env_key_not_cleared" && issue.Path.Contains("CLAUDE_CODE_OAUTH_TOKEN"));
    }

    [Fact]
    public void НаборЧистимыхКлючей_СовпадаетСПровайдерским()
    {
        // Инвариант R-H2A: стенд наследует ровно то же чистое окружение, что и прод-ход, —
        // ProviderEnvKeys плюс токен подписки (его к набору ребёнка добавляет
        // ClaudeSession.TurnClearEnv). Список в Core неизбежно дублирован (границы подсистем),
        // поэтому сверка живёт здесь: удаление или добавление ключа в любом из двух списков
        // обязано покраснить этот тест.
        var expected = LlmProviderRegistry.ProviderEnvKeys
            .Append("CLAUDE_CODE_OAUTH_TOKEN")
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(key => key, StringComparer.Ordinal)
            .ToArray();

        StandBoundary.RequiredClearedEnvironment
            .OrderBy(key => key, StringComparer.Ordinal)
            .Should().BeEquivalentTo(expected,
                "набор стенда обязан совпадать с прод-набором ProviderEnvKeys + CLAUDE_CODE_OAUTH_TOKEN");
    }

    [Fact]
    public void Окружение_ГлобальныйAnthropicCustomHeaders_Отказ()
    {
        // Проба из вердикта R-H2A: переменная задана глобально на машине, а стенд её не
        // вычищает — страж обязан увидеть ключ и закрыть допуск, а не пропустить молча.
        const string key = "ANTHROPIC_CUSTOM_HEADERS";
        var saved = Environment.GetEnvironmentVariable(key);
        Environment.SetEnvironmentVariable(key, "x-stand-probe: r-h2a");
        try
        {
            Environment.GetEnvironmentVariable(key).Should().Be("x-stand-probe: r-h2a",
                "сценарий пробы — переменная действительно задана глобально");

            using var stand = new Stand();
            var input = stand.Input() with
            {
                ClearedEnvironmentKeys = StandBoundary.RequiredClearedEnvironment
                    .Where(cleared => cleared != key)
                    .ToArray(),
            };

            var report = StandBoundary.Check(input);

            report.Allowed.Should().BeFalse("невычищенный ключ провайдерского режима закрывает стенд");
            report.Issues.Should().ContainSingle(issue =>
                issue.Code == "env_key_not_cleared" && issue.Path.Contains(key));
        }
        finally
        {
            Environment.SetEnvironmentVariable(key, saved);
        }
    }

    [Fact]
    public void ВнешняяСетьИОблачныйРезерв_Отказ()
    {
        using var stand = new Stand();
        var input = stand.Input() with
        {
            OutboundNetworkAllowed = true,
            CloudFallbackConfigured = true,
        };

        var report = StandBoundary.Check(input);

        report.Allowed.Should().BeFalse();
        IssueCodes(report).Should()
            .Contain("outbound_network_allowed")
            .And.Contain("cloud_fallback_configured");
    }

    [Fact]
    public void НаблюдениеСети_НеПредъявлено_ДопускЗакрыт()
    {
        using var stand = new Stand();
        var input = stand.Input() with { Network = null };

        var report = StandBoundary.Check(input);

        report.Allowed.Should().BeFalse("неизвестное не считаем нулём");
        IssueCodes(report).Should().Contain("network_observation_missing");
    }

    [Fact]
    public void НаблюдениеСети_КонтрольноеСобытиеПотеряно_ДопускЗакрыт()
    {
        using var stand = new Stand();
        // События есть, но контрольного среди них нет — наблюдение не доказано.
        var observation = Stand.CompleteNetworkObservation() with { ControlId = "lost-control" };
        var input = stand.Input() with { Network = observation };

        var report = StandBoundary.Check(input);

        report.Allowed.Should().BeFalse("контроль не увиден — полнота наблюдения не доказана");
        IssueCodes(report).Should().Contain("network_observation_incomplete");
    }

    [Fact]
    public void НаблюдениеСети_ВнешняяПопыткаОтличаетсяОтСоединения_Отказ()
    {
        using var stand = new Stand();
        var baseline = Stand.CompleteNetworkObservation();
        var control = baseline.ControlId;

        var attemptOnly = baseline with
        {
            Events =
            [
                .. baseline.Events,
                new StandTrafficEvent(control, StandProcessRole.Child,
                    StandTrafficProtocol.Tcp, StandTrafficOutcome.Attempt, "8.8.8.8:443"),
            ],
        };
        var attemptReport = StandBoundary.Check(stand.Input() with { Network = attemptOnly });
        attemptReport.Allowed.Should().BeFalse();
        IssueCodes(attemptReport).Should().Contain("network_external_attempt");
        IssueCodes(attemptReport).Should().NotContain("network_external_established",
            "попытка и состоявшееся соединение учитываются отдельно");

        var established = baseline with
        {
            Events =
            [
                .. baseline.Events,
                new StandTrafficEvent(control, StandProcessRole.Main,
                    StandTrafficProtocol.Tcp, StandTrafficOutcome.Established, "8.8.8.8:443"),
            ],
        };
        var establishedReport = StandBoundary.Check(stand.Input() with { Network = established });
        establishedReport.Allowed.Should().BeFalse();
        IssueCodes(establishedReport).Should().Contain("network_external_established");
    }

    [Fact]
    public void Аренда_ВторойВладелецПолучаетЗанято()
    {
        var leases = new StandLeaseBook();
        const string resource = "stand:model-route";

        var first = leases.TryAcquire(resource, "owner-a");
        var second = leases.TryAcquire(resource, "owner-b");

        first.IsGranted.Should().BeTrue();
        second.Status.Should().Be(StandLeaseStatus.Busy, "ресурс занят на время опыта");
        second.Holder.Should().Be("owner-a");
        leases.Current(resource)!.Owner.Should().Be("owner-a");

        leases.Release(first.Lease!).Should().BeTrue();
        leases.TryAcquire(resource, "owner-b").IsGranted.Should().BeTrue("после освобождения ресурс свободен");
    }

    // Барьер гарантирует одновременный вход: без него «гонка» выродилась бы в два
    // последовательных вызова и не проверила атомарность выдачи.
    [Fact]
    public async Task StandLeaseRace_ГонкаЗаРесурсИСтароеОсвобождениеНеДействует()
    {
        var leases = new StandLeaseBook();
        const string resource = "stand:model-route";
        var attempts = new StandLeaseAttempt?[2];

        using var barrier = new Barrier(2);
        var tasks = new[]
        {
            Task.Run(() =>
            {
                barrier.SignalAndWait(TimeSpan.FromSeconds(5));
                attempts[0] = leases.TryAcquire(resource, "owner-a");
            }),
            Task.Run(() =>
            {
                barrier.SignalAndWait(TimeSpan.FromSeconds(5));
                attempts[1] = leases.TryAcquire(resource, "owner-b");
            }),
        };
        await Task.WhenAll(tasks).WaitAsync(TimeSpan.FromSeconds(10));

        var granted = attempts.Single(attempt => attempt!.IsGranted)!;
        var busy = attempts.Single(attempt => !attempt!.IsGranted)!;
        busy.Holder.Should().Be(granted.Lease!.Owner, "второй увидел владельца, а не пустоту");

        leases.Release(granted.Lease).Should().BeTrue();

        // Тот же владелец берёт ресурс заново — это НОВОЕ поколение аренды.
        var again = leases.TryAcquire(resource, granted.Lease.Owner);
        again.IsGranted.Should().BeTrue();
        again.Lease!.Generation.Should().BeGreaterThan(granted.Lease.Generation);

        // Старый токен (прежний номер поколения) новую аренду не снимает.
        leases.Release(granted.Lease).Should().BeFalse(
            "устаревшее освобождение по старому номеру не действует");
        leases.Current(resource)!.Generation.Should().Be(again.Lease.Generation);

        leases.Release(again.Lease).Should().BeTrue();
        leases.Current(resource).Should().BeNull();
    }
}
