using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Harness;
using FluentAssertions;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// H6E (эпик «Сменные харнессы», карточка 4a58367d): живой стенд замеров.
//
// Зачем: протокол H6S (§2, §5) требует, чтобы 20 сценариев шли ПОВЕРХНОСТЯМИ CCS, а не «CLI в
// синтетическом репозитории» (причина блокера H6M). Здесь стенд описан как код и проверен:
//   • граница стенда допускает конфигурацию HEAD (Testing, пустой временный DataPath, два
//     синтетических владельца/проекта, токены stand-*, аренда stand:model-route) и отказывает
//     при Production, занятом DataPath, адресе модели вне 127.0.0.1:18022 и соседнем сегменте
//     шлюза («/gatewayX» — не /gw, C-H6E п.1) (c1);
//   • паспорт поверхностей покрывает все 20 сценариев cases.json: поверхность §2, тестовый сид,
//     проверяющая ручка/инструмент и КАНАЛ исполнения; каждая ручка исполняется своим каналом
//     и проверяет свой артефакт (c2, доработка D-H6E п.8);
//   • приватный профиль Claude Code (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1) задан тестовой
//     конфигурацией стенда вне data/ и боевого appsettings.Local.json (c3);
//   • живой дым (SkippableFact, включается CCS_HARNESS_LIVE_STAND=1): настоящий Claude Code
//     2.1.345 идёт через шлюз /gw к локальной модели 127.0.0.1:18022; окружение ребёнка —
//     ровно отфильтрованный набор (psi.Environment чистится, блокер C-H6E), аудит strace видит
//     write*/send*/connect и DNS, дерево процессов проверяется по ppid, строка kind=smoke
//     пишется ВНЕ отслеживаемого файла (c4).
//
// Стенд читает ТОЛЬКО тестовую конфигурацию docs/operations/harness-stand-live.json; боевая
// конфигурация не подключается и не пишется (её mtime до/после шага сверяется в живом дыме и
// сторожем-ловушкой скрипта). Сеть в обычных тестах не открывается: заглушка поверхности —
// TestServer, живой дым — только 127.0.0.1:18022. Мутации — только в копии scripts/mutation-copy.sh.
public sealed class HarnessLiveStandTests
{
    private static readonly JsonSerializerOptions CaseInsensitive =
        new() { PropertyNameCaseInsensitive = true };

    internal static string RepoFile(string relativePath)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 12 && dir is not null; i++, dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, relativePath);
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException("не найден файл репозитория от " + AppContext.BaseDirectory, relativePath);
    }

    // ─── Конфигурация стенда (тестовая, вне data/ и боевого Local.json) ──────────────────────

    public sealed class LiveStandConfigFile
    {
        public LiveStandConfig? HarnessLiveStand { get; set; }
    }

    public sealed class LiveStandConfig
    {
        public string Environment { get; set; } = "Testing";
        public string LeaseResource { get; set; } = "stand:model-route";
        public List<string> Owners { get; set; } = [];
        public List<string> Tokens { get; set; } = [];
        public List<string> Projects { get; set; } = [];
        public LiveModelRoute ModelRoute { get; set; } = new();
    }

    public sealed class LiveModelRoute
    {
        // Модель стенда — из тестовой конфигурации, а не из литерала теста (C-H6E п.7):
        // дым сверяет её с фактическим маршрутом токена и с моделью ответа.
        public string Model { get; set; } = "qwen3.8-27b-video";
        public string UpstreamBaseUrl { get; set; } = StandModelRoute.RequiredUpstream;
        public bool ViaGateway { get; set; } = true;
        public string GatewayPath { get; set; } = StandModelRoute.GatewayRoot;
        public Dictionary<string, string> ProviderExtraEnv { get; set; } = [];
    }

    private static LiveStandConfig LoadConfig()
    {
        var path = RepoFile("docs/operations/harness-stand-live.json");
        var file = JsonSerializer.Deserialize<LiveStandConfigFile>(File.ReadAllText(path), CaseInsensitive);
        file?.HarnessLiveStand.Should().NotBeNull("тестовая конфигурация стенда обязана существовать");
        return file!.HarnessLiveStand!;
    }

    // Маршрут модели из конфигурации стенда с подменённым адресом: через него дым прогоняет
    // endpoint из переменной окружения той же границей, что и конфигурацию (C-H6E п.6).
    private static StandModelRoute RouteFor(LiveStandConfig config, string upstream,
        string? gatewayPath = null) => new()
    {
        UpstreamBaseUrl = upstream,
        ViaGateway = config.ModelRoute.ViaGateway,
        GatewayPath = gatewayPath ?? config.ModelRoute.GatewayPath,
        ProviderExtraEnv = config.ModelRoute.ProviderExtraEnv,
    };

    // Стенд на диске: временный корень, пустой каталог данных, раздельные профили и проекты.
    // Всё специфичное (владельцы, токены, маршрут) — из тестовой конфигурации.
    private sealed class LiveStand : IDisposable
    {
        public string Root { get; }
        public string DataDirectory { get; }
        public string DataPath => Path.Combine(DataDirectory, "projects.json");
        public LiveStandConfig Config { get; }
        public IReadOnlyList<string> Profiles { get; }
        public IReadOnlyList<string> Projects { get; }
        public IReadOnlyList<string> Mounts { get; }

        public LiveStand(LiveStandConfig config)
        {
            Config = config;
            Root = Path.Combine(Path.GetTempPath(), "ccs_livestand_" + Guid.NewGuid().ToString("N"));
            DataDirectory = Path.Combine(Root, "data");
            Directory.CreateDirectory(DataDirectory);
            Profiles = config.Owners.Select(o => Path.Combine(Root, "profiles", o)).ToArray();
            Projects = config.Projects.Select(p => Path.Combine(Root, "projects", p)).ToArray();
            foreach (var d in Profiles.Concat(Projects)) Directory.CreateDirectory(d);
            Mounts = [DataDirectory, Path.Combine(Root, "profiles"), Path.Combine(Root, "projects")];
        }

        public StandModelRoute Route(string? upstream = null, bool? viaGateway = null,
            IReadOnlyDictionary<string, string>? extraEnv = null, string? gatewayPath = null) => new()
        {
            UpstreamBaseUrl = upstream ?? Config.ModelRoute.UpstreamBaseUrl,
            ViaGateway = viaGateway ?? Config.ModelRoute.ViaGateway,
            GatewayPath = gatewayPath ?? Config.ModelRoute.GatewayPath,
            ProviderExtraEnv = extraEnv ?? Config.ModelRoute.ProviderExtraEnv,
        };

        public StandBoundaryInput Input(string? environment = null, StandModelRoute? route = null) => new()
        {
            EnvironmentName = environment ?? Config.Environment,
            StandRoot = Root,
            DataPath = DataPath,
            OwnerNames = Config.Owners,
            OwnerProfileRoots = Profiles,
            OwnerTokens = Config.Tokens,
            ProjectRoots = Projects,
            Mounts = Mounts,
            ClearedEnvironmentKeys = StandBoundary.RequiredClearedEnvironment,
            OutboundNetworkAllowed = false,
            CloudFallbackConfigured = false,
            Network = CompleteObservation(),
            ModelRoute = route ?? Route(),
        };

        // Полное наблюдение: контроль виден основному и дочернему процессу по DNS/TCP/UDP;
        // попытки и одно локальное соединение учтены отдельно (контроль полноты наблюдения).
        public static StandNetworkObservation CompleteObservation(string controlId = "stand-control") =>
            new()
            {
                ControlId = controlId,
                Events =
                [
                    .. new[] { StandProcessRole.Main, StandProcessRole.Child }.SelectMany(role => new[]
                    {
                        new StandTrafficEvent(controlId, role, StandTrafficProtocol.Dns,
                            StandTrafficOutcome.Attempt, "127.0.0.1"),
                        new StandTrafficEvent(controlId, role, StandTrafficProtocol.Tcp,
                            StandTrafficOutcome.Attempt, "127.0.0.1:18022"),
                        new StandTrafficEvent(controlId, role, StandTrafficProtocol.Udp,
                            StandTrafficOutcome.Attempt, "127.0.0.1:18022"),
                    }),
                    new StandTrafficEvent(controlId, StandProcessRole.Main, StandTrafficProtocol.Tcp,
                        StandTrafficOutcome.Established, "127.0.0.1:18022"),
                ],
            };

        public void Dispose()
        {
            try { Directory.Delete(Root, recursive: true); } catch { /* система уберёт */ }
        }
    }

    private static string[] Codes(StandBoundaryReport report) =>
        report.Issues.Select(issue => issue.Code).ToArray();

    // ─── c1: границы стенда ──────────────────────────────────────────────────────────────────

    [Fact]
    public void ГраницыСтенда_HEADКонфигурация_Допускает()
    {
        using var stand = new LiveStand(LoadConfig());

        var report = StandBoundary.Check(stand.Input());

        report.Allowed.Should().BeTrue(
            "Testing, пустой DataPath, синтетические владельцы/токены stand-*, маршрут 127.0.0.1:18022 через /gw");
        report.Issues.Should().BeEmpty();
    }

    [Fact]
    public void ГраницаСреды_Production_ОтказЗакрываетЗапуск()
    {
        using var stand = new LiveStand(LoadConfig());
        var leases = new StandLeaseBook();
        var resource = stand.Config.LeaseResource;

        var decision = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input("Production"), resource, stand.Config.Owners[0]), leases);

        decision.Started.Should().BeFalse("не Testing — стенд не подтверждён");
        decision.RefusalCode.Should().Be(StandLaunch.BoundaryRefused);
        decision.Issues.Select(i => i.Code).Should().Contain("environment_not_testing");
        leases.Current(resource).Should().BeNull("отказ не занимает ресурс");
    }

    [Fact]
    public void ПустойDataPath_Занятый_Отказ()
    {
        using var stand = new LiveStand(LoadConfig());
        File.WriteAllText(Path.Combine(stand.DataDirectory, "users.json"), "{}");

        var report = StandBoundary.Check(stand.Input());

        report.Allowed.Should().BeFalse();
        Codes(report).Should().Contain("data_path_not_empty");
    }

    [Fact]
    public void МаршрутМодели_Вне18022_Отказ()
    {
        using var stand = new LiveStand(LoadConfig());

        var report = StandBoundary.Check(stand.Input(route: stand.Route(upstream: "http://10.1.2.3:18022")));

        report.Allowed.Should().BeFalse("адрес модели стенда — только 127.0.0.1:18022");
        Codes(report).Should().Contain("model_route_not_local");
    }

    [Fact]
    public void МаршрутМодели_БезПриватногоПрофиля_Отказ()
    {
        // Мутация H6E (проверка допуска Claude): провайдер стенда без
        // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 → ход стучится на api.anthropic.com мимо /gw.
        using var stand = new LiveStand(LoadConfig());
        var noEnv = new Dictionary<string, string>(StringComparer.Ordinal);

        var report = StandBoundary.Check(stand.Input(route: stand.Route(extraEnv: noEnv)));

        report.Allowed.Should().BeFalse("приватный профиль Claude Code обязателен");
        Codes(report).Should().Contain("model_route_env_missing");
    }

    // D7-H6E п.7: ключи профиля стенда (HOME/CLAUDE_CONFIG_DIR/TMPDIR) и очищаемый набор хода
    // в ProviderExtraEnv затёрли бы профиль песочницы или вернули снятый маршрут — граница
    // конфигурации обязана отказать, а не молча пропустить.
    [Theory]
    [InlineData("HOME")]
    [InlineData("CLAUDE_CONFIG_DIR")]
    [InlineData("TMPDIR")]
    [InlineData("ANTHROPIC_BASE_URL")]
    public void МаршрутМодели_КонфликтующееОкружениеПровайдера_Отказ(string key)
    {
        using var stand = new LiveStand(LoadConfig());
        var env = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [StandModelRoute.NonessentialTrafficKey] = "1",
            [key] = "conflict",
        };

        var report = StandBoundary.Check(stand.Input(route: stand.Route(extraEnv: env)));

        report.Allowed.Should().BeFalse($"ключ {key} подменяет профиль/маршрут стенда");
        Codes(report).Should().Contain("model_route_env_conflict");
    }

    [Fact]
    public void МаршрутМодели_МимоШлюза_Отказ()
    {
        using var stand = new LiveStand(LoadConfig());

        var report = StandBoundary.Check(stand.Input(route: stand.Route(viaGateway: false)));

        report.Allowed.Should().BeFalse("ход движка обязан идти через /gw");
        Codes(report).Should().Contain("model_route_bypasses_gateway");
    }

    // C-H6E п.1: «начинается с /gw» пропускало соседние маршруты. Путь шлюза сравнивается
    // по сегменту: только /gw или /gw/…; «/gatewayX», «/gw-other» и «gw» — чужие маршруты.
    [Theory]
    [InlineData("/gatewayX")]
    [InlineData("/gw-other")]
    [InlineData("/gwproxy")]
    [InlineData("gw")]
    public void МаршрутМодели_СоседнийСегментМимоGw_Отказ(string gatewayPath)
    {
        using var stand = new LiveStand(LoadConfig());

        var report = StandBoundary.Check(stand.Input(route: stand.Route(gatewayPath: gatewayPath)));

        report.Allowed.Should().BeFalse($"«{gatewayPath}» — не шлюз /gw, ход мимо него запрещён");
        Codes(report).Should().Contain("model_route_bypasses_gateway");
    }

    [Theory]
    [InlineData("/gw")]
    [InlineData("/gw/")]
    [InlineData("/gw/t/turn-1/llm")]
    public void МаршрутМодели_СегментGw_Допускается(string gatewayPath)
    {
        StandBoundary.IsGatewayPath(gatewayPath).Should().BeTrue($"«{gatewayPath}» — путь шлюза");
    }

    // C-H6E п.6: endpoint дыма приходит из переменной окружения — он обязан пройти ту же
    // границу маршрута, что и конфигурация, а не проскочить «потому что env».
    [Fact]
    public void ДымМаршрут_EndpointИзEnv_ПрогнанПоГраницеСтенда()
    {
        var config = LoadConfig();

        StandBoundary.CheckModelRoute(RouteFor(config, "http://127.0.0.1:18022")).Allowed
            .Should().BeTrue("адрес конфигурации стенда — допустимый endpoint дыма");
        StandBoundary.CheckModelRoute(RouteFor(config, StandModelRoute.RequiredUpstream)).Allowed
            .Should().BeTrue("endpoint дыма сверяется с RequiredUpstream");

        var external = StandBoundary.CheckModelRoute(RouteFor(config, "https://api.anthropic.com"));
        external.Allowed.Should().BeFalse("внешний адрес из env закрывает дым до запуска CLI");
        Codes(external).Should().Contain("model_route_not_local");

        var neighbour = StandBoundary.CheckModelRoute(RouteFor(config, "http://127.0.0.1:18023"));
        neighbour.Allowed.Should().BeFalse("соседний порт — другой маршрут, не модель стенда");
        Codes(neighbour).Should().Contain("model_route_not_local");
    }

    [Fact]
    public void Аренда_ВторойВладелецЗанято_ПоОсвобождениюСвободен()
    {
        using var stand = new LiveStand(LoadConfig());
        var leases = new StandLeaseBook();
        var resource = stand.Config.LeaseResource;
        var first = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input(), resource, stand.Config.Owners[0]), leases);
        first.Started.Should().BeTrue();

        var second = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input(), resource, stand.Config.Owners[1]), leases);

        second.Started.Should().BeFalse();
        second.RefusalCode.Should().Be(StandLaunch.StandBusy);
        second.Refusal.Should().Contain(stand.Config.Owners[0], "занято — видно держателя");

        leases.Release(first.Lease!).Should().BeTrue();
        StandLaunch.TryOpen(new StandLaunchRequest(stand.Input(), resource, stand.Config.Owners[1]), leases)
            .Started.Should().BeTrue("после освобождения ресурс свободен");
    }

    // C-H6E п.11: аренда обязана браться В ЖИВОМ ПУТИ дыма, а не только в синтетическом тесте.
    // Здесь повторена ровно последовательность дыма: допуск → занято параллельному → освобождение.
    [Fact]
    public void Аренда_ВЖивомПутиДыма_ПараллельныйПрогонОтказан()
    {
        using var stand = new LiveStand(LoadConfig());
        var leases = new StandLeaseBook();
        var resource = stand.Config.LeaseResource;

        var smoke = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input(), resource, "h6e-live-smoke"), leases);
        smoke.Started.Should().BeTrue($"допуск дыма через границы стенда: {smoke.Refusal}");

        var parallel = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input(), resource, "h6e-live-smoke-2"), leases);
        parallel.Started.Should().BeFalse("параллельный прогон не бьёт модель одновременно");
        parallel.RefusalCode.Should().Be(StandLaunch.StandBusy);

        leases.Release(smoke.Lease!).Should().BeTrue("дым освобождает ресурс после хода");
        StandLaunch.TryOpen(new StandLaunchRequest(stand.Input(), resource, "h6e-live-smoke-2"), leases)
            .Started.Should().BeTrue();
    }

    [Fact]
    public void КонфигурацияСтенда_ВнеDataИБоевогоЛокального()
    {
        // c3: тестовая конфигурация стенда живёт вне data/ и не является боевым appsettings.Local.json.
        var path = Path.GetFullPath(RepoFile("docs/operations/harness-stand-live.json"));
        path.Should().NotEndWith("appsettings.Local.json");
        path.Should().NotContain($"{Path.DirectorySeparatorChar}data{Path.DirectorySeparatorChar}");

        var config = LoadConfig();
        config.Environment.Should().Be("Testing");
        config.ModelRoute.UpstreamBaseUrl.Should().Be(StandModelRoute.RequiredUpstream);
        config.ModelRoute.ViaGateway.Should().BeTrue();
        config.ModelRoute.Model.Should().NotBeNullOrWhiteSpace("модель стенда — из конфигурации, не из литерала теста");
        config.ModelRoute.ProviderExtraEnv.Should()
            .ContainKey(StandModelRoute.NonessentialTrafficKey)
            .WhoseValue.Should().Be("1", "приватный профиль Claude Code задан конфигурацией стенда");
    }

    // H6X: живая поверхность реальных движков — тот же интерфейс IHarnessCcsSurface, но
    // настоящий CLI через CCS-адаптер и /gw (не заглушка модели и не синтетический Apply).
    [Fact]
    public void ЖиваяПоверхность_РеальныхДвижков_ЧерезАдаптерИШлюзБезЗаглушки()
    {
        typeof(IHarnessCcsSurface).IsAssignableFrom(typeof(HarnessCcsRealSurface))
            .Should().BeTrue("реальная поверхность реализует тот же интерфейс драйвера");
        HarnessCcsRealSurface.SurfaceName.Should().Be("ccs-real");
        HarnessRunMeasureContract.Surfaces.Should().Contain(HarnessCcsRealSurface.SurfaceName,
            "строка поверхности реальных движков допустима контрактом");
        HarnessCcsRealSurface.SurfaceName.Should()
            .NotBe(HarnessRunMeasureContract.StubSurface)
            .And.NotBe(HarnessRunMeasureContract.LiveSurface);

        var source = File.ReadAllText(RepoFile(
            "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/HarnessCcsRealSurface.cs"));
        source.Should().NotContain("StubModelUpstream", "модель стенда — настоящая, не in-process заглушка");
        source.Should().NotContain("_fixture.SendModelAsync");
        source.Should().Contain(".MapLlmGateway()", "ход идёт через шлюз /gw");
        source.Should().Contain("new ClaudeSession(");
        source.Should().Contain("QwenSession.WithGateway(");
        source.Should().Contain("new OpenCodeSession(");
    }

    // ─── c2: паспорт поверхностей (§2 протокола) ─────────────────────────────────────────────

    private sealed class SurfacePassportFile
    {
        public string Version { get; set; } = "";
        public List<string> Surfaces { get; set; } = [];
        public List<PassportRow> Cases { get; set; } = [];
    }

    private sealed class PassportRow
    {
        public string CaseId { get; set; } = "";
        public string Surface { get; set; } = "";
        public string Seed { get; set; } = "";
        public string Handle { get; set; } = "";
        public string Executor { get; set; } = "";
    }

    private static SurfacePassportFile LoadPassport() =>
        JsonSerializer.Deserialize<SurfacePassportFile>(
            File.ReadAllText(RepoFile("docs/operations/harness-stand-live/surface-passport.json")),
            CaseInsensitive)!;

    /// <summary>Канал исполнения обязан соответствовать виду проверяемого результата
    /// cases.json: иначе паспорт и контракт замера разойдутся молча.</summary>
    private static bool ExecutorFitsKind(string executor, string kind) => executor switch
    {
        "model" => kind == "answer-contains",
        "files" => kind is "file-diff" or "note-diff",
        "process" => kind is "test-green" or "test-run",
        "policy:persona-access" => kind is "permission-denied" or "persona-blocked",
        "engine:parallel-tools" => kind == "subagents",
        "engine:slow-delivery" => kind == "clarification",
        "engine:resume-state" => kind == "state-restored",
        _ when executor.StartsWith("mcp:", StringComparison.Ordinal) =>
            kind is "notes-found" or "task-found" or "task-created" or "knowledge-hit"
                or "mcp-call" or "tool-error",
        _ => false,
    };

    [Fact]
    public async Task ПаспортПоверхностей_Все20Сценариев_СидИРучкаОтветПолучен()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var passport = LoadPassport();

        // 1. Полнота: 20 сценариев, 10 поверхностей §2, каждый сид совпадает с cases.json.
        passport.Cases.Should().HaveCount(20, "паспорт обязан покрывать все сценарии cases.json");
        passport.Cases.Select(r => r.CaseId).Should().BeEquivalentTo(set.Cases.Select(c => c.Id));
        passport.Cases.Select(r => r.CaseId).Should().OnlyHaveUniqueItems();
        passport.Cases.Select(r => r.Surface).Distinct().Should()
            .BeEquivalentTo(passport.Surfaces, "названы все поверхности §2 протокола");
        passport.Surfaces.Should().HaveCount(10);
        foreach (var row in passport.Cases)
        {
            var c = set.Cases.Single(x => x.Id == row.CaseId);
            row.Seed.Should().Be(c.StartSnapshot, $"сценарий {row.CaseId}: тестовый сид из cases.json");
            row.Handle.Should().NotBeNullOrWhiteSpace($"сценарий {row.CaseId}: проверяющая ручка/инструмент");
            row.Executor.Should().NotBeNullOrWhiteSpace($"сценарий {row.CaseId}: канал исполнения ручки");
            seeds.Seeds.Should().Contain(s => s.Name == row.Seed, $"сид {row.Seed} существует");
        }

        // 2. «Ответ получен»: каждый сценарий исполняется поверхностью стенда (CCS на заглушках),
        //    данные — синтетические сиды (разворот в памяти), изоляция — через поверхность.
        await using var surface = new HarnessCcsStubSurface();
        foreach (var c in set.Cases)
        {
            var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);
            var row = await surface.RunCaseAsync(c, seed, "qwen-code/tools.eager", "cold", "h6e-passport-2026-12-14");
            row.Verdict.Should().Be(HarnessRunVerdict.Success,
                $"сценарий {c.Id}: поверхность вернула ответ (сид {c.StartSnapshot})");
            row.Proof.Should().NotBeNull($"сценарий {c.Id}: RouteProof по журналу /gw");
            row.SnapshotDigest.Should().NotBeNullOrWhiteSpace($"сценарий {c.Id}: сид развёрнут из тестовых данных");
        }
    }

    // D-H6E п.8 (кандидат 12 C-H6E): ручка паспорта ИСПОЛНЯЕТСЯ своим каналом, а не проверяется
    // на непустоту. 20 сценариев идут не одним generic-потоком: у каждого свой исполнитель
    // (model/mcp/files/process/policy/engine) и свой артефакт, который проверяется.
    [Fact]
    public async Task ПаспортПоверхностей_КаждаяРучкаИсполняетсяСвоимКаналом()
    {
        var set = HarnessCaseSet.Load();
        var seeds = HarnessSeedSet.LoadAll();
        var passport = LoadPassport();
        var tempRoot = Path.Combine(Path.GetTempPath(), "h6e-handles-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);

        try
        {
            await using var surface = new HarnessCcsStubSurface();
            var kinds = new HashSet<string>(StringComparer.Ordinal);
            foreach (var row in passport.Cases)
            {
                var c = set.Cases.Single(x => x.Id == row.CaseId);
                var kind = c.CheckableResult["kind"]!.GetValue<string>();
                ExecutorFitsKind(row.Executor, kind).Should().BeTrue(
                    $"сценарий {c.Id}: канал «{row.Executor}» не соответствует виду ручки «{kind}»");
                var seed = seeds.Seeds.Single(s => s.Name == c.StartSnapshot);

                var result = await PassportHandleRunner.RunAsync(c, seed, row.Executor, surface,
                    "h6e-passport-handles-2026-12-14", tempRoot);

                result.CaseId.Should().Be(c.Id);
                result.Executor.Should().Be(row.Executor);
                result.Artifact.Should().NotBeNullOrWhiteSpace(
                    $"сценарий {c.Id}: у исполненной ручки обязан быть артефакт, а не пустота");
                kinds.Add(result.Artifact);
            }

            // Разные каналы дают разные артефакты: «один generic-поток на 20 сценариев» больше
            // не проходит — сравниваем число видов артефактов с числом каналов паспорта.
            var channels = passport.Cases.Select(r => r.Executor).Distinct().Count();
            kinds.Count.Should().BeGreaterOrEqualTo(5,
                $"артефакты разных каналов обязаны различаться (каналов {channels})");
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { /* система уберёт */ }
        }
    }

    // ─── окружение CLI: блокер C-H6E ─────────────────────────────────────────────────────────

    // ProcessStartInfo.Environment при первом доступе копирует окружение родителя, а cliEnv —
    // лишь словарь переопределений. Без Clear 13 из 24 ключей RequiredClearedEnvironment
    // наследуются из раннера и уводят ход мимо /gw.
    //
    // D5-H6E, блокер C9: тест больше НЕ пишет в окружение общего процесса. Раньше он ставил
    // 24 ключа (включая CLAUDE_CODE_OAUTH_TOKEN) через Environment.SetEnvironmentVariable, а
    // класс идёт вне [Collection] при parallelizeTestCollections=true — ключи жили в хосте
    // параллельно с ChildRouteTests (тот же токен) и ModelsControllerTests (условная ассерция
    // по нему): ложные красные и ложно-зелёные. Теперь фейковые значения подаются ИСТОЧНИКОМ
    // в BuildCleanCliEnv, а «унаследованность» psi.Environment — прямой записью в его словарь
    // запуска. Окружение хоста не трогается вовсе — гонки нет по построению.
    [Fact]
    public void ОкружениеCli_Все24КлючаОтсутствуют_ДажеЕслиЗаданыВИсточнике()
    {
        var profile = Path.Combine(Path.GetTempPath(), "h6e-env-" + Guid.NewGuid().ToString("N"));
        var source = HostEnvironment();
        foreach (var key in StandBoundary.RequiredClearedEnvironment)
            source[key] = "parent-value-" + key;

        // psi несёт «унаследованные» ключи прямо в своём словаре запуска — ровно то состояние,
        // в котором его оставлял унаследованный env. Это локальный словарь, а не окружение хоста.
        var psi = new ProcessStartInfo("cli") { UseShellExecute = false };
        foreach (var key in StandBoundary.RequiredClearedEnvironment)
            psi.Environment[key] = "parent-value-" + key;
        psi.Environment[StandBoundary.RequiredClearedEnvironment[0]].Should().Be(
            "parent-value-" + StandBoundary.RequiredClearedEnvironment[0],
            "psi.Environment несёт унаследованные ключи — ровно это и есть блокер C-H6E");

        var env = BuildCleanCliEnv(profile, source);
        ApplyCleanEnvironment(psi, env);

        foreach (var key in StandBoundary.RequiredClearedEnvironment)
        {
            // Значение из источника не проходит ни для одного ключа. Ключ, который лаунчер
            // задаёт САМ (CLAUDE_CONFIG_DIR — профиль стенда), обязан нести профиль, а не
            // исходное значение; остальные ключи в дочернем окружении отсутствуют.
            if (psi.Environment.TryGetValue(key, out var actual))
                actual.Should().NotBe("parent-value-" + key,
                    $"унаследованное значение {key} не должно дойти до CLI");
        }
        psi.Environment.Keys.Should().BeEquivalentTo(env.Keys,
            "дочернее окружение — ровно отфильтрованный набор, а не родитель плюс переопределения");
        psi.Environment["HOME"].Should().Be(profile);
        psi.Environment["CLAUDE_CONFIG_DIR"].Should().Be(profile,
            "профиль стенда — единственное легальное значение CLAUDE_CONFIG_DIR");
    }

    // Регрессия на гонку C9 (D5-H6E): пока «соседняя коллекция» непрерывно читает те же ключи
    // (как ChildRouteTests/ModelsControllerTests), стенд строит чистое окружение. Хост обязан
    // показывать прежние значения — ни «parent-value-…», ни утечки фейкового токена после
    // восстановления: стенд не пишет в общее окружение процесса.
    [Fact]
    public async Task ОкружениеCli_ПараллельноеЧтениеХоста_ФейковыхКлючейНеВидит()
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var violations = new System.Collections.Concurrent.ConcurrentBag<string>();
        // Ожидание — по СОБЫТИЯМ, а не по числу итераций (D8-H6E): число проходов читателя
        // зависит от голодания пула и давало флак. Нужны два факта: полный проход по 24 ключам
        // ДО первой записи стенда и полный проход ВО ВРЕМЯ записи.
        var firstPass = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var passDuringWrite = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var writing = 0;
        var reader = Task.Run(() =>
        {
            try
            {
                while (!cts.IsCancellationRequested)
                {
                    foreach (var key in StandBoundary.RequiredClearedEnvironment)
                    {
                        var value = Environment.GetEnvironmentVariable(key);
                        if (value is not null && value.StartsWith("parent-value-", StringComparison.Ordinal))
                            violations.Add(key);
                        Thread.Yield();
                    }
                    firstPass.TrySetResult();
                    if (Volatile.Read(ref writing) == 1) passDuringWrite.TrySetResult();
                }
            }
            catch (Exception ex)
            {
                // Сбой читателя обязан всплыть ИСХОДНОЙ ошибкой, а не TimeoutException ожидания.
                firstPass.TrySetException(ex);
                passDuringWrite.TrySetException(ex);
            }
        });

        try
        {
            // Читатель обязан активно вращаться ДО первой записи стенда — иначе наблюдение пустое.
            await firstPass.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Volatile.Write(ref writing, 1);

            // Пишем, пока читатель не сделает полный проход при включённой записи. Число
            // итераций ни на что не влияет; срок — только против настоящего голодания пула.
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (!passDuringWrite.Task.IsCompleted && DateTime.UtcNow < deadline)
            {
                var source = HostEnvironment();
                foreach (var key in StandBoundary.RequiredClearedEnvironment)
                    source[key] = "parent-value-" + key;
                var env = BuildCleanCliEnv(Path.Combine(Path.GetTempPath(), "h6e-env-par"), source);
                foreach (var key in StandBoundary.RequiredClearedEnvironment)
                    if (env.TryGetValue(key, out var value))
                        value.Should().NotBe("parent-value-" + key,
                            $"ключ {key} обязан быть отфильтрован из дочернего окружения");
            }
            await passDuringWrite.Task.WaitAsync(TimeSpan.FromSeconds(10));
        }
        finally
        {
            cts.Cancel();
            await reader;
        }
        violations.Should().BeEmpty("стенд не кладёт фейковые ключи в общее окружение процесса");
        // Проверяем именно утечку НАШИХ фейковых значений (утечка после restore): другие
        // тесты сборки пишут в эти же ключи свои значения, поэтому сверка с внешним снимком
        // была бы гоночной, а префикс «parent-value-» пишет только стенд.
        foreach (var key in StandBoundary.RequiredClearedEnvironment)
            (Environment.GetEnvironmentVariable(key) ?? "")
                .StartsWith("parent-value-", StringComparison.Ordinal).Should().BeFalse(
                    $"фейковое значение {key} не утекло в окружение хоста после прогона");
    }

    // Источник окружения для BuildCleanCliEnv: по умолчанию — реальный снимок процесса.
    // Параметр даёт тесту подать фейковые значения БЕЗ записи в общее окружение (блокер C9).
    internal static Dictionary<string, string> BuildCleanCliEnv(string profileRoot,
        IReadOnlyDictionary<string, string?>? source = null)
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, raw) in source ?? HostEnvironment())
        {
            if (StandBoundary.RequiredClearedEnvironment.Contains(key, StringComparer.OrdinalIgnoreCase)) continue;
            env[key] = raw ?? "";
        }
        env["HOME"] = profileRoot;
        env["CLAUDE_CONFIG_DIR"] = profileRoot;
        env["TMPDIR"] = profileRoot;
        return env;
    }

    internal static Dictionary<string, string?> HostEnvironment()
    {
        var env = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables())
            env[(string)e.Key] = (string?)e.Value;
        return env;
    }

    // Дочернее окружение — Clear + заполнение из отфильтрованного набора. Добавлять поверх
    // унаследованного нельзя: именно добавление и дало блокер C-H6E.
    internal static void ApplyCleanEnvironment(ProcessStartInfo psi, IReadOnlyDictionary<string, string> env)
    {
        psi.Environment.Clear();
        foreach (var (key, value) in env) psi.Environment[key] = value;
    }

    // ─── c3: наблюдение сети на границе (контроль и внешние попытки) ─────────────────────────

    [Fact]
    public void НаблюдениеСети_КонтрольИНольВнешних_Допуск()
    {
        using var stand = new LiveStand(LoadConfig());
        // Его CompleteObservation — контроль по Main/Child × DNS/TCP/UDP, только loopback.
        var report = StandBoundary.Check(stand.Input());

        report.Allowed.Should().BeTrue("контроль виден, внешних попыток и соединений нет");
        Codes(report).Should().NotContain("network_external_attempt")
            .And.NotContain("network_external_established");
    }

    [Fact]
    public void НаблюдениеСети_ВнешняяПопыткаОтличаетсяОтСоединения_Отказ()
    {
        using var stand = new LiveStand(LoadConfig());
        var observation = LiveStand.CompleteObservation();
        observation = observation with
        {
            Events = [.. observation.Events,
                new StandTrafficEvent(observation.ControlId, StandProcessRole.Child,
                    StandTrafficProtocol.Tcp, StandTrafficOutcome.Attempt, "8.8.8.8:443")],
        };

        var report = StandBoundary.Check(stand.Input() with { Network = observation });

        report.Allowed.Should().BeFalse("внешняя попытка закрывает стенд, даже без соединения");
        Codes(report).Should().Contain("network_external_attempt")
            .And.NotContain("network_external_established", "попытка и соединение считаются отдельно");
    }

    // ─── c4: живой дым эталона через чат CCS → /gw → ответ модели ────────────────────────────

    private sealed class ModelRequestCounter : DelegatingHandler
    {
        private int _requests;
        public int ModelRequests => Volatile.Read(ref _requests);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.Method == HttpMethod.Post &&
                (request.RequestUri?.AbsolutePath.Contains("v1/messages", StringComparison.Ordinal) ?? false))
                Interlocked.Increment(ref _requests);
            return base.SendAsync(request, ct);
        }
    }

    // Схема-пустышка для стенда: устройства нет, вход шлюза берёт серверную ветку токена хода.
    private sealed class NoopDeviceAuthHandler(
        IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
        : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync() =>
            Task.FromResult(AuthenticateResult.NoResult());
    }

    [SkippableFact]
    [Trait("Category", "Host")]
    public async Task Дым_ЖивойЦикл_ЧерезШлюз_НольВнешних_СтрокаЗамеров()
    {
        Skip.If(Environment.GetEnvironmentVariable("CCS_HARNESS_LIVE_STAND") is not "1",
            "CCS_HARNESS_LIVE_STAND!=1 — живой стенд не подключён, дым не выполняется");

        var config = LoadConfig();
        var model = config.ModelRoute.Model;
        model.Should().NotBeNullOrWhiteSpace("модель стенда объявлена конфигурацией, а не литералом теста");

        // Endpoint из env проходит ту же границу маршрута, что и конфигурация (C-H6E п.6).
        var routeFromEnv = Environment.GetEnvironmentVariable("CCS_HARNESS_LIVE_ROUTE");
        var endpoint = string.IsNullOrWhiteSpace(routeFromEnv)
            ? config.ModelRoute.UpstreamBaseUrl
            : routeFromEnv;
        var endpointBoundary = StandBoundary.CheckModelRoute(RouteFor(config, endpoint));
        endpointBoundary.Allowed.Should().BeTrue(
            "endpoint дыма обязан пройти границу маршрута: " +
            string.Join("; ", endpointBoundary.Issues.Select(i => i.Text)));

        // Аренда ресурса маршрута берётся в ЖИВОМ пути до запуска CLI (C-H6E п.11).
        using var stand = new LiveStand(config);
        var leases = new StandLeaseBook();
        var launch = StandLaunch.TryOpen(
            new StandLaunchRequest(stand.Input(), config.LeaseResource, "h6e-live-smoke"), leases);
        launch.Started.Should().BeTrue($"допуск дыма через границы стенда: {launch.Refusal}");

        Process? cliProcess = null;
        // Метка прогона для артефакта сбоя гашения: имя с фиксированным значением оставляло в
        // /tmp устаревший файл, который человек принимал за свежий (D8-H6E).
        var runTag = "h6e-" + DateTimeOffset.UtcNow.ToString("yyyyMMddTHHmmssZ") + "-" +
                     Guid.NewGuid().ToString("N")[..6];
        try
        {
            // Боевая конфигурация не трогается: mtime до шага фиксируем и сверяем после. Файла
            // нет — контроль О2 НЕВОЗМОЖЕН, и это отказ, а не молчаливый успех null==null
            // (D5-H6E п.7). Путь задаёт скрипт через CCS_HARNESS_PROD_LOCAL, иначе — литерал.
            var prodLocal = Environment.GetEnvironmentVariable("CCS_HARNESS_PROD_LOCAL") is { Length: > 0 } overridePath
                ? overridePath
                : "/home/an/Sources/ClaudeCodeServer/backend/ClaudeHomeServer/appsettings.Local.json";
            File.Exists(prodLocal).Should().BeTrue(
                $"контроль О2 невозможен: боевой appsettings.Local.json не найден ({prodLocal}); задайте CCS_HARNESS_PROD_LOCAL");
            var prodBefore = File.GetLastWriteTimeUtc(prodLocal);

            var providerConfig = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(Path.GetTempPath(), "h6e-live-" + Guid.NewGuid().ToString("N")),
                ["LlmProviders:live-stand:DisplayName"] = "H6E live stand",
                ["LlmProviders:live-stand:AnthropicBaseUrl"] = endpoint,
                ["LlmProviders:live-stand:ApiKey"] = "h6e-stand-placeholder",
                ["LlmProviders:live-stand:IsLocal"] = "true",
                ["LlmProviders:live-stand:Models:0:Id"] = model,
                ["LlmProviders:live-stand:ExtraEnv:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1",
            }).Build();

            var usage = new UsageService(providerConfig);
            var pool = new ClaudeSubscriptionPool(providerConfig, usage);
            var providers = new LlmProviderRegistry(providerConfig);
            var options = new MutableOptionsMonitor<LlmGatewayOptions>(
                new LlmGatewayOptions { Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = endpoint });
            var selector = new UpstreamSelector(pool, providers, options);
            var tokens = new TurnTokenService(new TurnEventBus());
            var counter = new ModelRequestCounter();

            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            // Порт 0: фактический адрес берём у Kestrel после старта — окна TOCTOU между
            // «нашли свободный порт» и «заняли его» нет (C-H6E п.14).
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Services.AddRouting();
            // Вход шлюза по токену хода проверяет схему устройства через AuthenticateAsync; на стенде
            // устройства нет — регистрируем схему-пустышку, чтобы вход взял серверную ветку (токен без устройства).
            builder.Services.AddAuthentication(DesktopProtocol.DeviceTokenScheme)
                .AddScheme<AuthenticationSchemeOptions, NoopDeviceAuthHandler>(
                    DesktopProtocol.DeviceTokenScheme, _ => { });
            builder.Services.AddSingleton<IOptionsMonitor<LlmGatewayOptions>>(options);
            builder.Services.AddSingleton(tokens);
            builder.Services.AddSingleton(selector);
            builder.Services.AddSingleton(new SubscriptionLimitRecorder(usage, pool));
            builder.Services.AddHttpClient(LlmGatewayEndpoints.HttpClientName).AddHttpMessageHandler(() => counter);

            await using var app = builder.Build();
            app.MapLlmGateway();
            await app.StartAsync();
            var port = new Uri(app.Urls.First()).Port;

            var start = selector.StartTurn(tokens, "stand-owner-a", "stand-chat", deviceId: null, model);
            start.Token.Should().NotBeNull($"маршрут «{model}» обязан найтись: {start.FailureText}");
            var grant = start.Token!.Grant;
            grant.Route!.ProviderKey.Should().Be("live-stand");
            grant.Route.Model.Should().Be(model, "маршрут токена обязан вести на модель конфигурации стенда");

            // Фактический upstream маршрута — из резолвера, а не литералом (C-H6E п.8).
            var resolved = selector.ResolveUpstream(grant.Route);
            resolved.Upstream.Should().NotBeNull($"маршрут обязан резолвиться в upstream: {resolved.FailureText}");
            var actualEndpoint = resolved.Upstream!.BaseUrl.TrimEnd('/');

            // Окружение CLI: чистое (как в ходе CCS), адрес — /gw, токен хода — заголовком,
            // приватный профиль Claude Code — из тестовой конфигурации стенда.
            var profileRoot = Path.Combine(Path.GetTempPath(), "h6e-cli-home-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(profileRoot);
            var traceLog = Path.Combine(profileRoot, "client.strace");
            var cliEnv = BuildCleanCliEnv(profileRoot);
            cliEnv["ANTHROPIC_BASE_URL"] = $"http://127.0.0.1:{port}/gw/t/{grant.TurnId}/llm";
            cliEnv["ANTHROPIC_AUTH_TOKEN"] = "h6e-stand-placeholder";
            cliEnv["ANTHROPIC_API_KEY"] = "h6e-stand-placeholder";
            // Модель CLI — родной алиас Claude ("sonnet"), а не id локальной модели: CLI валидирует
            // имя модели (unrecognized_model), а фактический upstream подставляет шлюз по маршруту
            // токена (RewriteModel → модель провайдера live-stand). Это ровно путь хода CCS.
            cliEnv["ANTHROPIC_MODEL"] = "sonnet";
            cliEnv["ANTHROPIC_DEFAULT_OPUS_MODEL"] = "sonnet";
            cliEnv["ANTHROPIC_DEFAULT_SONNET_MODEL"] = "sonnet";
            cliEnv["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = "haiku";
            cliEnv["ANTHROPIC_DEFAULT_FABLE_MODEL"] = "sonnet";
            cliEnv["CLAUDE_CODE_SUBAGENT_MODEL"] = "haiku";
            cliEnv["ANTHROPIC_CUSTOM_HEADERS"] = $"{TurnTokenEndpointFilter.HeaderName}: {start.Token.Token}";
            // Приватный профиль и прочие ключи провайдера — из тестовой конфигурации стенда, а не
            // литералом (D5-H6E п.8): связь ProviderExtraEnv → окружение ребёнка провязана.
            foreach (var (key, value) in config.ModelRoute.ProviderExtraEnv) cliEnv[key] = value;
            cliEnv["NO_PROXY"] = "127.0.0.1,localhost";
            cliEnv.Remove("HTTP_PROXY");
            cliEnv.Remove("HTTPS_PROXY");
            cliEnv.Remove("ALL_PROXY");

            // strace: connect/send* — соединения и попытки; write/writev/sendfile/sendmmsg —
            // данные на уже открытых сокетах; -yy печатает адрес сокета у fd (C-H6E п.10).
            // Запуск под `setsid -w`: strace уходит в НОВУЮ сессию и становится её лидером, а
            // setsid ждёт его и отдаёт его код возврата. Наблюдатель трекает сессию ребёнка —
            // double-fork, потерявший родителя (pid 1), остаётся в ней и виден (D5-H6E п.13).
            var setsidPath = "/usr/bin/setsid";
            // Без setsid трекинг молча деградировал бы до ppid и потерял double-fork, ушедший
            // к pid 1 (D7-H6E п.9): документ обещает сессионный трекинг — требуем его, а не
            // делаем вид. Дым живёт только на Linux (strace), где setsid из util-linux есть.
            File.Exists(setsidPath).Should().BeTrue(
                $"сессионный трекинг дерева процессов требует {setsidPath}: без него дым тихо деградирует до ppid");
            // Дальше — только сессионная ветка: мёртвых альтернатив после жёсткого отказа не
            // держим (D8-H6E).
            var psi = new ProcessStartInfo(setsidPath)
            {
                WorkingDirectory = profileRoot,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
            };
            psi.ArgumentList.Add("-w");
            psi.ArgumentList.Add("/usr/bin/strace");
            foreach (var arg in new[]
                     {
                         "-f", "-s", "200", "-yy",
                         "-e", "trace=connect,sendto,sendmsg,sendmmsg,write,writev,sendfile",
                         "-o", traceLog, "--", "claude",
                         "--print", "--output-format", "stream-json", "--verbose",
                         "Ответь одним словом: ок",
                     })
                psi.ArgumentList.Add(arg);
            // Ребёнку — РОВНО отфильтрованный набор: Clear + заполнение (блокер C-H6E).
            ApplyCleanEnvironment(psi, cliEnv);

            using var treeWatch = new ProcessTreeWatch();
            var sw = Stopwatch.StartNew();
            cliProcess = Process.Start(psi)!;
            treeWatch.Watch(cliProcess.Id, sessionScoped: true);
            var process = cliProcess;
            var stdout = await process.StandardOutput.ReadToEndAsync().WaitAsync(TimeSpan.FromMinutes(3));
            var stderr = await process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(30));
            sw.Stop();

            // Полный вывод для диагностики живого прогона (вне репозитория, обезличенный каталог).
            File.WriteAllText(Path.Combine(Path.GetTempPath(), "h6e-smoke-last-stdout.txt"), stdout);
            File.WriteAllText(Path.Combine(Path.GetTempPath(), "h6e-smoke-last-stderr.txt"), stderr);

            process.ExitCode.Should().Be(0,
                $"CLI завершился штатно; stderr: {Truncate(stderr)}; stdout: {Truncate(stdout)}");
            var (isError, assistantText, observedModel) = ParseCliStream(stdout);
            isError.Should().BeFalse($"ответ модели без ошибки; вывод: {Truncate(stdout)}");
            assistantText.Should().NotBeNullOrWhiteSpace("ответ модели получен через /gw");
            // RouteProof: модель, которую назвал САМ ответ, совпадает с моделью фактического
            // маршрута токена — шлюз действительно сходил к ней (C-H6E п.7).
            observedModel.Should().Be(grant.Route.Model,
                "ответ шлюза обязан прийти от модели фактического маршрута, а не от подменённого провайдера");

            counter.ModelRequests.Should().BeInRange(1, 3, "не больше трёх запросов к модели на дым (c4)");

            // Наблюдение сети: клиентский лог дыма + серверный лог (если скрипт страсит dotnet test —
            // CCS_HARNESS_SERVER_TRACE). Внешних попыток/соединений — ноль; контроль — CLI → шлюз.
            var traceLogs = new List<string> { traceLog };
            var serverTrace = Environment.GetEnvironmentVariable("CCS_HARNESS_SERVER_TRACE");
            if (!string.IsNullOrWhiteSpace(serverTrace) && File.Exists(serverTrace))
                traceLogs.Add(serverTrace);
            var audit = TraceAudit.Audit(traceLogs, port);
            audit.TraceStatus.Should().Be(TraceCompleteness.Complete,
                "трасса дыма обязана быть полной (маркер завершения strace), иначе сеть не измерена");
            audit.ControlSeen.Should().BeTrue("контрольное событие (CLI → шлюз) обязано быть видно в трассе");
            audit.ExternalAttempts.Should().Be(0, $"внешние попытки: {string.Join(", ", audit.ExternalTargets)}");
            audit.ExternalConnections.Should().Be(0, $"внешние соединения: {string.Join(", ", audit.ExternalTargets)}");

            // Ноль живых процессов дерева CLI (по ppid-дереву и сессии, а не по подстроке
            // cmdline — C-H6E п.18, D5-H6E п.13).
            var survivors = await treeWatch.StopAsync(TimeSpan.FromSeconds(5));
            survivors.Should().BeEmpty("после хода дерево процессов (по ppid и сессии) погашено");

            // Боевая конфигурация не тронута. Файл исчез между замерами — внятный отказ, а не
            // FileNotFoundException из недр чтения (D7-H6E п.6).
            File.Exists(prodLocal).Should().BeTrue(
                $"контроль О2 повторно невозможен: боевой appsettings.Local.json исчез между замерами ({prodLocal})");
            var prodAfter = File.GetLastWriteTimeUtc(prodLocal);
            prodAfter.Should().Be(prodBefore, "mtime боевого appsettings.Local.json не меняется");

            // Строка дыма (kind=smoke) ВНЕ отслеживаемого файла замеров (C-H6E п.13):
            // провайдер и endpoint — из фактического маршрута (C-H6E п.8), модель — из ответа.
            WriteSmokeRow(grant.Route.ProviderKey!, actualEndpoint, observedModel,
                counter.ModelRequests, sw.ElapsedMilliseconds, audit, port);

            await app.StopAsync();
        }
        finally
        {
            // Дерево процесса гасим ДО освобождения аренды: падение/таймаут между стартом и
            // чтением не должен оставить strace/claude живыми под уже свободной арендой (D5-H6E п.5).
            // Сбой гашения виден в артефакте вне репозитория (D7-H6E п.5), а не проглочен; имя
            // артефакта — с меткой прогона, успешный прогон своего артефакта не оставляет (D8-H6E).
            var killArtifact = Path.Combine(Path.GetTempPath(), "h6e-smoke-kill-failure-" + runTag + ".txt");
            var killFailure = cliProcess is not null ? KillProcessTree(cliProcess) : null;
            if (killFailure is not null)
                File.WriteAllText(killArtifact, $"runId={runTag}\n{killFailure}");
            else if (File.Exists(killArtifact))
                File.Delete(killArtifact);
            leases.Release(launch.Lease!);
        }
    }

    // Гасит дерево процесса, если оно ещё живо. На нормальном выходе процесс уже завершён —
    // вызов ничего не делает (только Dispose). На таймауте снимает strace и его детей.
    // Сбой гашения НЕ глотается (D7-H6E п.5): возвращается описанием, которое дым пишет в
    // артефакт — strace не должен остаться жив под уже освобождённой арендой без следа.
    internal static string? KillProcessTree(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                if (!process.WaitForExit(TimeSpan.FromSeconds(10)))
                    return $"процесс {process.Id} не завершился за 10 с после Kill";
            }
            return null;
        }
        catch (Exception ex)
        {
            // Процесс завершился между проверкой и Kill — это не сбой; всё прочее — сбой гашения.
            return process.HasExited ? null : $"Kill процесса {process.Id} не удался: {ex.GetType().Name}: {ex.Message}";
        }
        finally { process.Dispose(); }
    }

    // Ответ CLI приходит из ДВУХ мест: финального кадра result.result и text-блоков assistant.
    // Это те же символы — суммировать их нельзя (двойной счёт, D5-H6E п.4): берём текст assistant
    // (он же идёт в поток), а при его отсутствии — result.result.
    internal static (bool isError, string assistantText, string observedModel) ParseCliStream(string stdout)
    {
        // is_error накапливается: поздний кадр с false не затирает ранний true (C-H6E п.9).
        var isError = false;
        var assistantText = new StringBuilder();
        string? resultText = null;
        string? model = null;
        foreach (var line in stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            if (!line.TrimStart().StartsWith('{')) continue;
            JsonDocument doc;
            try { doc = JsonDocument.Parse(line); } catch { continue; }
            using (doc)
            {
                var root = doc.RootElement;
                if (root.TryGetProperty("is_error", out var err) && err.ValueKind == JsonValueKind.True)
                    isError = true;
                if (root.TryGetProperty("type", out var type) && type.GetString() == "result")
                {
                    if (root.TryGetProperty("result", out var result) && result.ValueKind == JsonValueKind.String)
                        resultText ??= result.GetString();
                    // modelUsage: ключи — фактически использованные модели ответа.
                    if (root.TryGetProperty("modelUsage", out var usage) && usage.ValueKind == JsonValueKind.Object)
                        foreach (var prop in usage.EnumerateObject())
                            model ??= prop.Name;
                }
                if (root.TryGetProperty("type", out var mt) && mt.GetString() == "assistant" &&
                    root.TryGetProperty("message", out var message))
                {
                    if (message.TryGetProperty("model", out var mm) && mm.ValueKind == JsonValueKind.String)
                        model ??= mm.GetString();
                    if (message.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
                        foreach (var block in content.EnumerateArray())
                            if (block.TryGetProperty("type", out var bt) && bt.GetString() == "text" &&
                                block.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                                assistantText.Append(t.GetString());
                }
            }
        }
        // Пробельный assistant не должен отбрасывать содержательный result (D7-H6E п.4):
        // «непустой после Trim», а не «длиной больше нуля».
        var fromAssistant = assistantText.ToString().Trim();
        var text = fromAssistant.Length > 0 ? fromAssistant : (resultText ?? "").Trim();
        return (isError, text, model ?? "");
    }

    // ─── строка дыма: фактические провайдер/endpoint и путь ВНЕ репозитория ───────────────────

    // Строка дыма в отслеживаемый docs/research/harness-runs.jsonl не пишется (C-H6E п.13):
    // файл задаёт скрипт (CCS_HARNESS_SMOKE_OUT), иначе — временный файл вне дерева.
    // Значение приходит ПАРАМЕТРОМ: окружение хоста читает только дым, а тест пути в общее
    // окружение не пишет (D7-H6E п.11) — тот же принцип, что и у BuildCleanCliEnv.
    internal static string ResolveSmokeOutputPath(string? fromEnv) =>
        string.IsNullOrWhiteSpace(fromEnv)
            ? Path.Combine(Path.GetTempPath(), "h6e-smoke-" + Guid.NewGuid().ToString("N") + ".jsonl")
            : fromEnv;

    private static void WriteSmokeRow(string provider, string endpoint, string model,
        int requests, long elapsedMs, NetworkAudit audit, int gatewayPort)
    {
        var to = DateTimeOffset.UtcNow;
        var row = BuildSmokeRow(provider, endpoint, model, requests, elapsedMs, audit, gatewayPort, to);
        var text = row.ToJsonString();
        var errors = HarnessMeasureContract.ValidateRow(row);
        errors.Should().BeEmpty("строка дыма обязана быть годной: " + string.Join("; ", errors));
        // Обезличивание уже проверено контрактом; страхуемся от «/home/» в деталях.
        text.Should().NotContain("/home/");

        var path = ResolveSmokeOutputPath(Environment.GetEnvironmentVariable("CCS_HARNESS_SMOKE_OUT"));
        File.AppendAllText(path, (File.Exists(path) && new FileInfo(path).Length > 0 ? "\n" : "") + text);
    }

    // Провайдер и endpoint — параметры фактического маршрута, а не литералы (C-H6E п.8):
    // строка замера обязана называть того, кто ответил, и тот адрес, куда шлюз сходил.
    internal static JsonObject BuildSmokeRow(string provider, string endpoint, string model,
        int requests, long elapsedMs, NetworkAudit audit, int gatewayPort, DateTimeOffset to)
    {
        var from = to.AddMilliseconds(-elapsedMs);
        var metrics = new JsonObject
        {
            ["firstEntryMs"] = null,
            ["ttftMs"] = null,
            ["finalMs"] = elapsedMs,
            ["cacheReadShare"] = null,
            ["requests"] = requests,
            ["retries"] = 0,
            ["toolCalls"] = 0,
            ["toolSuccessRate"] = null,
            ["inputTokens"] = null,
            ["outputTokens"] = null,
            ["costUsd"] = 0,
            ["kvPeak"] = null,
        };
        var unknown = new JsonArray();
        // Строка дыма — вариант «замер» единой схемы: его набор метрик (12), а не
        // объединённый (15) — иначе в unknown попали бы поля, которых в строке нет.
        foreach (var name in HarnessMeasureContract.MeasureMetricNames)
            if (metrics[name] is null) unknown.Add(name);

        return new JsonObject
        {
            // runId до секунды не уникален: два прогона в одну секунду слились бы при джойне H6P
            // (D5-H6E п.10). Суффикс — короткий случайный, время остаётся читаемым.
            ["runId"] = "h6e-" + to.ToString("yyyyMMddTHHmmssZ") + "-" +
                        Guid.NewGuid().ToString("N")[..6] + "-smoke-claude-live",
            ["engine"] = "claude-code",
            ["engineVersion"] = "2.1.345",
            ["phase"] = "smoke",
            ["kind"] = "smoke",
            ["pair"] = "claude-code",
            ["mode"] = "cold",
            ["window"] = new JsonObject { ["from"] = from.ToString("O"), ["to"] = to.ToString("O") },
            ["route"] = new JsonObject
            {
                ["provider"] = provider,
                ["model"] = model,
                ["endpoint"] = endpoint,
                ["revision"] = "llama.cpp GGUF IQ4_XS 4.25bpw, n_ctx=262144",
            },
            ["routeProof"] = new JsonObject
            {
                ["provider"] = provider, ["model"] = model, ["source"] = "gateway-response",
            },
            ["limits"] = new JsonObject
            {
                ["turns"] = 1, ["inputTokens"] = 200000, ["outputTokens"] = 16000, ["seconds"] = 600,
            },
            ["contention"] = "общий движок: аренда stand:model-route взята на ход, одиночный прогон",
            ["metrics"] = metrics,
            ["unknown"] = unknown,
            ["network"] = new JsonObject
            {
                ["externalConnections"] = audit.ExternalConnections,
                ["externalAttempts"] = audit.ExternalAttempts,
                ["controlSeen"] = audit.ControlSeen,
                ["destinations"] = new JsonArray($"127.0.0.1:{gatewayPort}"),
                ["attempts"] = new JsonArray(audit.ExternalTargets.Select(t => JsonValue.Create(t)).ToArray()),
            },
            ["verdict"] = "Success",
        };
    }

    // ─── аудит трассы на РЕАЛЬНЫХ строках strace 6.8 (фикстуры Fixtures/Harness) ─────────────
    //
    // Строки в фикстурах сняты живой strace 6.8 вне репозитория (команда — в шапке файлов):
    // смешанный sendmmsg одной строкой, writev/write с адресом в payload, UNIX-STREAM:[…],
    // UNIX:[…], старый UNIX:/path, NETLINK:[ROUTE:pid], pipe, TCPv6/::1 и внешний connect.
    // Те же файлы прогоняет CLI общего разборщика (shell-путь), поэтому фикстуры одни на обе
    // стороны — выдуманных строк в проверках формата больше нет.

    private static string TempTrace(params string[] lines)
    {
        var path = Path.Combine(Path.GetTempPath(), "h6e-trace-" + Guid.NewGuid().ToString("N") + ".log");
        // Полная трасса strace заканчивается маркером выхода (гейт полноты D13-H6P-NET);
        // пустой вызов остаётся пустым файлом — проверка «пустая трасса не измерена».
        File.WriteAllLines(path, lines.Length == 0
            ? lines
            : [.. lines, "2338256 +++ exited with 0 +++"]);
        return path;
    }

    private static string HarnessFixture(string name) =>
        RepoFile(Path.Combine("backend", "ClaudeHomeServer.Tests", "Fixtures", "Harness", name));

    // Блокер C-D7-H6E п.1: в sendmmsg несколько sockaddr в ОДНОЙ строке; построчный фильтр
    // shell снимал её целиком, если там был хоть один loopback. Теперь разбирается каждый адрес.
    [Fact]
    public void АудитТрассы_СмешанныйSendmmsg_ВнешнийНайден()
    {
        var audit = TraceAudit.Audit([HarnessFixture("sendmmsg-mixed.log")], 18022);

        audit.ExternalAttempts.Should().Be(1, "в смешанной строке внешний 93.184.216.34:53 обязан быть найден");
        audit.ExternalConnections.Should().Be(0, "sendmmsg — отправка, не соединение");
        audit.ExternalTargets.Should().ContainSingle().Which.Should().Be("93.184.216.34:53",
            "loopback-адрес той же строки внешним не считается");
        audit.ControlSeen.Should().BeFalse("connect/шлюз в этой строке нет");
    }

    // Блокер C-D7-H6E п.2: у writev payload идёт как iov_base="…", а не после ', "'. Старый
    // shell не отрезал его и ловил <TCP:[…->внешний]> в тексте — ложный красный.
    [Fact]
    public void АудитТрассы_WritevСАдресомВPayload_НеВнешний()
    {
        var audit = TraceAudit.Audit([HarnessFixture("writev-payload.log")], 18022);

        audit.ExternalAttempts.Should().Be(0, "iov_base — payload, а не аннотация сокета");
        audit.ExternalTargets.Should().BeEmpty();
    }

    // Блокер C-D5-H6E в форме write(2): в payload и sockaddr-текст с inet_addr, и аннотация
    // <TCP:[…->93.184.216.34:443]>; запись в файл сетью не является.
    [Fact]
    public void АудитТрассы_WriteВФайлСАдресомВPayload_НеВнешний()
    {
        var audit = TraceAudit.Audit([HarnessFixture("write-file-payload.log")], 18022);

        audit.ExternalAttempts.Should().Be(0, "запись в файл — не сеть: адрес в payload не считается");
        audit.ExternalConnections.Should().Be(0);
        audit.ExternalTargets.Should().BeEmpty();
    }

    // Блокер C-D7-H6E п.3: реальные форматы unix-аннотации — UNIX-STREAM:[inode->inode] (вид с
    // дефисом) и старый UNIX:/path — раньше не матчились и уходили в fail-closed. Плюс netlink
    // NETLINK:[ROUTE:pid] и pipe: локальный IPC и ядро, не внешняя сеть.
    [Fact]
    public void АудитТрассы_UnixИNetlinkРеальныхФорматов_ЛожногоОтказаНет()
    {
        var audit = TraceAudit.Audit([HarnessFixture("unix-netlink-clean.log")], 18022);

        audit.ControlSeen.Should().BeFalse("unix-сокет — не шлюз на loopback");
        audit.ExternalAttempts.Should().Be(0, "unix/netlink/pipe — локальный IPC, а не внешняя сеть");
        audit.ExternalTargets.Should().BeEmpty();
    }

    // Живая серверная трасса: у IPv6-аннотации адреса сами в скобках —
    // TCPv6:[[::ffff:127.0.0.1]:47462->[…]:40617]. Тело до ПЕРВОЙ `]` обрывалось на адресе и
    // давало fail-closed на loopback; теперь тело берётся до последней `]` перед `>`.
    [Fact]
    public void АудитТрассы_Tcpv6АдресаВСкобкахТела_НеВнешний()
    {
        var audit = TraceAudit.Audit([HarnessFixture("tcpv6-brackets-clean.log")], 18022);

        audit.ExternalAttempts.Should().Be(0, "::ffff:127.0.0.1 — loopback, а не «неразобранный адрес»");
        audit.ExternalTargets.Should().BeEmpty();
    }

    // Живой IPv6-loopback: аннотация TCPv6 и sockaddr `inet_pton(AF_INET6, "::1", …)` —
    // адрес из IPv6-формы, а не «неразобранный».
    [Fact]
    public void АудитТрассы_Ipv6Loopback_НеВнешний()
    {
        var audit = TraceAudit.Audit([HarnessFixture("ipv6-loopback.log")], 18022);

        audit.ExternalAttempts.Should().Be(0, "::1 — loopback, даже если порт не шлюза");
        audit.ExternalTargets.Should().BeEmpty();
    }

    // Честный внешний connect (живой strace): EINPROGRESS — попытка, не установленное соединение.
    [Fact]
    public void АудитТрассы_ЖивойВнешнийConnect_ПопыткаНайдена()
    {
        var audit = TraceAudit.Audit([HarnessFixture("external-connect.log")], 18022);

        audit.ExternalAttempts.Should().Be(1);
        audit.ExternalConnections.Should().Be(0, "EINPROGRESS — соединение ещё не установлено");
        audit.ExternalTargets.Should().Contain("93.184.216.34:443");
    }

    [Fact]
    public void АудитТрассы_SendtoВнешний_ПопыткаНеСоединение()
    {
        var log = TempTrace(
            "10 connect(3, {sa_family=AF_INET, sin_port=htons(18022), sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0",
            "10 sendto(4, \"q\", 1, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr(\"8.8.8.8\")}, 16) = 1");

        var audit = TraceAudit.Audit([log], 18022);

        audit.ControlSeen.Should().BeTrue("соединение CLI со шлюзом на loopback — контрольное событие");
        audit.ExternalAttempts.Should().Be(1);
        audit.ExternalConnections.Should().Be(0, "sendto — отправка без соединения, не Established");
        audit.ExternalTargets.Should().Contain("8.8.8.8:53");
    }

    // Живая трасса CLI: sendto по соединённому сокету приходит с NULL вместо sockaddr, а адрес
    // есть в аннотации -yy. Это не неразобранный адрес — fail-closed тут давал ложный отказ дыма.
    [Fact]
    public void АудитТрассы_SendtoСNullАдресом_АдресИзАннотацииСокета()
    {
        var log = TempTrace(
            "10 sendto(13<TCP:[127.0.0.1:39586->127.0.0.1:42007]>, \"POST\", 4, MSG_DONTWAIT, NULL, 0) = 4");

        var audit = TraceAudit.Audit([log], 42007);

        audit.ExternalAttempts.Should().Be(0, "loopback-адрес взят из аннотации сокета");
        audit.ExternalTargets.Should().BeEmpty();
    }

    [Fact]
    public void АудитТрассы_SendtoСNullАдресомНаВнешнийСокет_Попытка()
    {
        var log = TempTrace(
            "10 sendto(13<TCP:[127.0.0.1:39586->93.184.216.34:443]>, \"POST\", 4, MSG_DONTWAIT, NULL, 0) = 4");

        var audit = TraceAudit.Audit([log], 42007);

        audit.ExternalAttempts.Should().Be(1);
        audit.ExternalConnections.Should().Be(0);
        audit.ExternalTargets.Should().Contain("93.184.216.34:443");
    }

    [Fact]
    public void АудитТрассы_WriteНаВнешнийСокет_Попытка()
    {
        var log = TempTrace(
            "10 write(5<TCP:[127.0.0.1:51000->93.184.216.34:443]>, \"GET /\", 5) = 5",
            "10 write(1, \"ok\", 2) = 2");

        var audit = TraceAudit.Audit([log], 18022);

        audit.ExternalAttempts.Should().Be(1, "данные ушли на внешний сокет");
        audit.ExternalConnections.Should().Be(0, "write — отправка по существующему сокету");
        audit.ExternalTargets.Should().Contain("93.184.216.34:443");
    }

    [Fact]
    public void АудитТрассы_НеразобранныйАдрес_ЗакрытFailClosed()
    {
        var log = TempTrace(
            "10 connect(6, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"\")}, 16) = 0");

        var audit = TraceAudit.Audit([log], 18022);

        audit.ExternalAttempts.Should().Be(1, "неразобранный адрес — «не увидели» не равно «не было»");
        audit.ExternalTargets.Should().Contain(t => t.StartsWith("неразобранный", StringComparison.Ordinal));
    }

    // Неизвестное семейство в сетевом вызове — fail-closed с ИМЕНЕМ семейства, а не тихий пропуск.
    [Fact]
    public void АудитТрассы_НеизвестноеСемейство_ЗакрытFailClosedСИменем()
    {
        var log = TempTrace(
            "10 sendto(7<WEIRD:[1->2]>, \"x\", 1, 0, NULL, 0) = 1");

        var audit = TraceAudit.Audit([log], 18022);

        audit.ExternalAttempts.Should().Be(1);
        audit.ExternalTargets.Should().Contain(t => t.StartsWith("неразобранное семейство WEIRD", StringComparison.Ordinal));
    }

    [Fact]
    public void АудитТрассы_КлиентИСервер_ПопыткаСервераВидна()
    {
        var client = TempTrace(
            "10 connect(3, {sa_family=AF_INET, sin_port=htons(18022), sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0");
        var server = TempTrace(
            "20 connect(9, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"140.82.121.4\")}, 16) = -1 EINPROGRESS");

        var audit = TraceAudit.Audit([client, server], 18022);

        audit.ControlSeen.Should().BeTrue();
        audit.ExternalAttempts.Should().Be(1, "внешняя попытка серверной стороны обязана быть видна");
        audit.ExternalConnections.Should().Be(0, "EINPROGRESS — попытка, не установленное соединение");
        audit.ExternalTargets.Should().Contain("140.82.121.4:443");
    }

    [Fact]
    public void АудитТрассы_ConnectСУспехомВнешний_Соединение()
    {
        var log = TempTrace(
            "10 connect(4, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"1.2.3.4\")}, 16) = 0");

        var audit = TraceAudit.Audit([log], 18022);

        audit.ExternalAttempts.Should().Be(1);
        audit.ExternalConnections.Should().Be(1, "connect с кодом 0 — установленное соединение");
    }

    [Fact]
    public void АудитТрассы_ПустойЛог_КонтрольНеВиден()
    {
        var log = TempTrace();

        var audit = TraceAudit.Audit([log], 18022);

        audit.TraceStatus.Should().Be(TraceCompleteness.Incomplete,
            "пустой файл — отказ strace-attach, а не полная трасса (D13-H6P-NET, minor 7)");
        audit.ControlSeen.Should().BeFalse("пустая трасса не доказывает наблюдение");
        audit.ExternalAttempts.Should().Be(0);
    }

    [Fact]
    public void АудитТрассы_БезМаркераЗавершения_Неизмеренное()
    {
        var path = Path.Combine(Path.GetTempPath(), "h6e-trace-" + Guid.NewGuid().ToString("N") + ".log");
        File.WriteAllLines(path,
            ["10 connect(4, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"1.2.3.4\")}, 16) = 0"]);
        try
        {
            var audit = TraceAudit.Audit([path], 18022);

            audit.TraceStatus.Should().Be(TraceCompleteness.Incomplete,
                "нет маркера завершения strace — трасса не измерена");
            audit.ExternalAttempts.Should().Be(0, "неполная трасса чисел не даёт");
            audit.ExternalConnections.Should().Be(0);
            audit.ControlSeen.Should().BeFalse();
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void АудитТрассы_СмесьПолнойИОтсутствующей_Неполная()
    {
        var log = TempTrace(
            "10 connect(3, {sa_family=AF_INET, sin_port=htons(18022), sin_addr=inet_addr(\"127.0.0.1\")}, 16) = 0");
        try
        {
            var audit = TraceAudit.Audit(
                [log, Path.Combine(Path.GetTempPath(), "h6e-no-such-" + Guid.NewGuid().ToString("N"))], 18022);

            audit.TraceStatus.Should().Be(TraceCompleteness.Incomplete,
                "одна сторона трассы отсутствует — трасса неполна, а не «чисто»");
            audit.ExternalAttempts.Should().Be(0);
        }
        finally
        {
            File.Delete(log);
        }
    }

    [Fact]
    public void РазборСтрок_ТолькоПереводыСтрокLFИCRLF()
    {
        TraceAudit.SplitLines("a\rb\r\nc\nd").Should().Equal(new[] { "a\rb", "c", "d" },
            "одиночный \\r внутри payload не разделяет строку — только \\n и \\r\\n (minor 11)");
    }

    // ─── shell-путь: CLI общего разборщика на тех же фикстурах (c4) ──────────────────────────

    // Ровно та команда, которой пользуется scripts/harness-live-stand.sh: общего разборщика
    // зовут как отдельный процесс. Так регрессия shell-слоя ловится автоматикой, а не живым
    // прогоном: строка `dotnet run` и коды возврата — контракт CLI (D8-H6E).
    private static async Task<(int ExitCode, string StdOut, string StdErr)> RunTraceAuditCliAsync(
        params string[] cliArguments)
    {
        var project = RepoFile(Path.Combine("scripts", "harness-trace-audit", "HarnessTraceAudit.csproj"));
        var psi = new ProcessStartInfo("dotnet")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(project)!,
        };
        foreach (var arg in new[] { "run", "--project", project, "--" }) psi.ArgumentList.Add(arg);
        foreach (var arg in cliArguments) psi.ArgumentList.Add(arg);

        using var process = Process.Start(psi)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromMinutes(3));
        return (process.ExitCode, await stdout, await stderr);
    }

    [Fact]
    public async Task РазборТрассыКли_ЧистыеФикстуры_НольВнешних()
    {
        var (exitCode, stdout, stderr) = await RunTraceAuditCliAsync(
            "--trace", HarnessFixture("unix-netlink-clean.log"),
            "--trace", HarnessFixture("writev-payload.log"),
            "--trace", HarnessFixture("write-file-payload.log"),
            "--trace", HarnessFixture("ipv6-loopback.log"),
            "--trace", HarnessFixture("tcpv6-brackets-clean.log"));

        exitCode.Should().Be(0, $"чистые фикстуры обязаны проходить; stderr: {stderr}");
        stdout.Should().NotContain("93.184.216.34", "payload и unix в вывод не попадают");
    }

    [Fact]
    public async Task РазборТрассыКли_ВнешнийАдрес_КрасныйИЦельВStdout()
    {
        var (exitCode, stdout, stderr) = await RunTraceAuditCliAsync(
            "--trace", HarnessFixture("sendmmsg-mixed.log"),
            "--trace", HarnessFixture("external-connect.log"));

        exitCode.Should().Be(1, $"внешние адреса — код 1; stderr: {stderr}");
        stdout.Should().Contain("93.184.216.34:53", "смешанный sendmmsg разобран по адресам");
        stdout.Should().Contain("93.184.216.34:443", "живой внешний connect найден");
    }

    [Fact]
    public async Task РазборТрассыКли_НеполнаяТрасса_Код2FailClosed()
    {
        var incomplete = Path.Combine(Path.GetTempPath(), "h6e-trace-" + Guid.NewGuid().ToString("N") + ".log");
        File.WriteAllLines(incomplete,
            ["10 connect(4, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"93.184.216.34\")}, 16) = 0"]);
        try
        {
            var (exitCode, _, stderr) = await RunTraceAuditCliAsync("--trace", incomplete);

            exitCode.Should().Be(2, "неполная трасса (нет маркера завершения) — fail-closed, а не PASS");
            stderr.Should().Contain("неполна");
        }
        finally
        {
            File.Delete(incomplete);
        }
    }

    [Fact]
    public async Task РазборТрассыКли_НеразобранныйАдресИНетФайла_FailClosed()
    {
        var unparsed = TempTrace(
            "10 connect(6, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"\")}, 16) = 0");

        var (exitCode, stdout, stderr) = await RunTraceAuditCliAsync("--trace", unparsed);
        exitCode.Should().Be(1, "неразобранный адрес — внешняя цель, а не PASS");
        stdout.Should().Contain("неразобранный", "причина внятная, а не пустой вывод");
        stderr.Should().NotContain("Unhandled exception");

        var (missingExit, _, _) = await RunTraceAuditCliAsync("--trace", Path.Combine(Path.GetTempPath(), "h6e-no-such-" + Guid.NewGuid().ToString("N")));
        missingExit.Should().Be(2, "нет файла трассы — ошибка вызова (fail-closed), а не PASS");
    }

    // Структурный сторож: shell-ветка больше не реализует свою логику разбора — только зовёт
    // общий CLI. Вернувшийся grep/sed-разбор адресов обязан покраснеть здесь, а не в живом дыме.
    [Fact]
    public void СтендСкрипт_РазборТрассы_ТолькоОбщийРазборщик()
    {
        var script = File.ReadAllText(RepoFile("scripts/harness-live-stand.sh"));

        script.Should().Contain("scripts/harness-trace-audit",
            "серверный гейт обязан звать общий разборщик (D8-H6E)");
        script.Should().NotContain("inet_addr",
            "своей grep/sed-логики разбора адресов в shell больше нет — иначе две реализации");
        script.Should().NotContain("FdAnnotation",
            "аннотации fd разбирает только общий разборщик");
    }

    // ─── разбор потока CLI ──────────────────────────────────────────────────────────────────

    [Fact]
    public void РазборПотока_ПозднийFalseНеЗатираетРаннийTrue()
    {
        var stdout =
            "{\"type\":\"result\",\"is_error\":true}\n" +
            "{\"type\":\"result\",\"is_error\":false,\"result\":\"ок\"}\n";

        var (isError, text, _) = ParseCliStream(stdout);

        isError.Should().BeTrue("ранний is_error=true не затирается поздним false (C-H6E п.9)");
        text.Should().Be("ок");
    }

    // D7-H6E п.4: пробельный text-блок assistant не должен отбрасывать содержательный
    // result.result — иначе пустой Trim и красный на валидном ответе.
    [Fact]
    public void РазборПотока_ПробельныйAssistant_БерётСодержательныйResult()
    {
        var stdout =
            "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"  \\n \"}]}}\n" +
            "{\"type\":\"result\",\"result\":\"ок\",\"is_error\":false}\n";

        var (isError, text, _) = ParseCliStream(stdout);

        isError.Should().BeFalse();
        text.Should().Be("ок", "пробельный assistant не затирает содержательный result");
    }

    // ─── дерево процессов по ppid ───────────────────────────────────────────────────────────

    [Fact]
    public async Task ДеревоПроцессов_ПоРрid_ДетиНайденыНаблюдением()
    {
        Skip.IfNot(OperatingSystem.IsLinux(), "дерево /proc проверяется только на Linux");

        using var process = Process.Start(new ProcessStartInfo("/bin/sh")
        {
            RedirectStandardOutput = true,
            UseShellExecute = false,
            ArgumentList = { "-c", "sleep 30 & sleep 30" },
        })!;

        try
        {
            var deadline = DateTime.UtcNow.AddSeconds(5);
            IReadOnlySet<int> tree = new HashSet<int>();
            while (DateTime.UtcNow < deadline)
            {
                tree = ProcessTree.Snapshot(process.Id);
                if (tree.Count >= 2) break;
                await Task.Delay(50);
            }

            tree.Should().Contain(process.Id, "корень дерева — сам процесс");
            tree.Should().HaveCountGreaterOrEqualTo(2,
                "потомок найден по ppid-дереву, а не по подстроке cmdline (C-H6E п.18)");
        }
        finally
        {
            process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync();
        }
    }

    // ─── строка дыма: фактические значения и путь ───────────────────────────────────────────

    [Fact]
    public void СтрокаДыма_ProviderИEndpointИзМаршрута_НеЛитералы()
    {
        var to = DateTimeOffset.UnixEpoch.AddHours(1);
        var audit = new NetworkAudit(true, 0, 0, []);

        var row = BuildSmokeRow("live-stand", "http://127.0.0.1:18022", "qwen3.8-27b-video",
            requests: 1, elapsedMs: 1234, audit: audit, gatewayPort: 5555, to: to);

        row["route"]!["provider"]!.GetValue<string>().Should().Be("live-stand",
            "провайдер — из фактического маршрута токена, а не литерал local-anthropic");
        row["route"]!["endpoint"]!.GetValue<string>().Should().Be("http://127.0.0.1:18022");
        row["routeProof"]!["model"]!.GetValue<string>().Should().Be("qwen3.8-27b-video");
        row["network"]!["controlSeen"]!.GetValue<bool>().Should().BeTrue();
    }

    // D5-H6E п.10: два прогона в одну секунду давали ОДИН runId, и H6P джойнил их как один.
    [Fact]
    public void СтрокаДыма_RunIdУникаленДажеВОднуСекунду()
    {
        var to = DateTimeOffset.UnixEpoch.AddHours(1);
        var audit = new NetworkAudit(true, 0, 0, []);

        var first = BuildSmokeRow("live-stand", "http://127.0.0.1:18022", "qwen3.8-27b-video",
            requests: 1, elapsedMs: 1, audit: audit, gatewayPort: 5555, to: to);
        var second = BuildSmokeRow("live-stand", "http://127.0.0.1:18022", "qwen3.8-27b-video",
            requests: 1, elapsedMs: 1, audit: audit, gatewayPort: 5555, to: to);

        first["runId"]!.GetValue<string>().Should().NotBe(second["runId"]!.GetValue<string>(),
            "runId обязан различаться даже при одинаковой метке времени");
    }

    [Fact]
    public void СтрокаДыма_ПутьПоУмолчанию_ВнеОтслеживаемогоФайла()
    {
        // Значение подаётся параметром, а не через окружение хоста (D7-H6E п.11): тест не
        // пишет в общий env, даже в ключ вне 24 — принцип тот же, что у BuildCleanCliEnv.
        var path = ResolveSmokeOutputPath(null);
        Path.IsPathRooted(path).Should().BeTrue();
        path.Should().NotContain("docs/research",
            "дым не дописывает в отслеживаемый harness-runs.jsonl (C-H6E п.13)");
        path.Should().StartWith(Path.GetTempPath(), "по умолчанию — временный файл вне дерева");
    }

    // ─── вспомогательное ────────────────────────────────────────────────────────────────────

    private static string Truncate(string value) =>
        value.Length <= 4000 ? value : value[..4000] + "…";

    private sealed class MutableOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue { get; } = value;
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }
}

// Дерево процессов по ppid: снимок строится ОТ корневого pid (BFS по /proc/<pid>/status),
// а не поиском подстроки в cmdline — потомок с чужим argv тоже попадает (C-H6E п.18).
internal static class ProcessTree
{
    public static IReadOnlySet<int> Snapshot(int rootPid)
    {
        var children = new Dictionary<int, List<int>>();
        if (!Directory.Exists("/proc")) return new HashSet<int> { rootPid };
        foreach (var dir in Directory.EnumerateDirectories("/proc"))
        {
            if (!int.TryParse(Path.GetFileName(dir), out var pid)) continue;
            var ppid = ReadPpid(dir);
            if (ppid is null) continue;
            if (!children.TryGetValue(ppid.Value, out var list)) children[ppid.Value] = list = [];
            list.Add(pid);
        }

        var result = new HashSet<int> { rootPid };
        var queue = new Queue<int>();
        queue.Enqueue(rootPid);
        while (queue.Count > 0)
        {
            var current = queue.Dequeue();
            if (!children.TryGetValue(current, out var kids)) continue;
            foreach (var kid in kids)
                if (result.Add(kid)) queue.Enqueue(kid);
        }
        return result;
    }

    public static bool IsAlive(int pid)
    {
        var path = Path.Combine("/proc", pid.ToString());
        if (!Directory.Exists(path)) return false;
        try
        {
            foreach (var line in File.ReadLines(Path.Combine(path, "status")))
                if (line.StartsWith("State:", StringComparison.Ordinal))
                    return !line.Contains('Z'); // зомби уже не жив
        }
        catch { return false; }
        return true;
    }

    // Жив ли ИМЕННО тот процесс: переиспользованный pid — это другой процесс (D5-H6E п.14).
    public static bool IsAlive(int pid, ulong startTime) =>
        ReadStartTime(pid) == startTime && IsAlive(pid);

    // Процессы сессии: double-fork, потерявший родителя (pid 1), выпадает из ppid-дерева, но
    // остаётся в сессии strace и виден здесь (D5-H6E п.13).
    public static IReadOnlySet<int> SnapshotSession(int sessionId)
    {
        var result = new HashSet<int>();
        if (!Directory.Exists("/proc")) return result;
        foreach (var dir in Directory.EnumerateDirectories("/proc"))
        {
            if (!int.TryParse(Path.GetFileName(dir), out var pid)) continue;
            if (ReadSessionId(pid) == sessionId) result.Add(pid);
        }
        return result;
    }

    // Первый прямой ребёнок pid (`setsid -w` форкает: strace — дитя setsid).
    public static int? DirectChild(int pid)
    {
        foreach (var dir in Directory.EnumerateDirectories("/proc"))
        {
            if (!int.TryParse(Path.GetFileName(dir), out _)) continue;
            if (ReadPpid(dir) == pid) return int.Parse(Path.GetFileName(dir));
        }
        return null;
    }

    public static int? ReadSessionId(int pid)
    {
        var tail = StatTail(pid);
        return tail.Length > 3 && int.TryParse(tail[3], out var sid) ? sid : null;
    }

    public static ulong? ReadStartTime(int pid)
    {
        var tail = StatTail(pid);
        return tail.Length > 19 && ulong.TryParse(tail[19], out var start) ? start : null;
    }

    // Поля /proc/<pid>/stat после последней ')': comm может содержать пробелы и скобки, поэтому
    // режем по последней ')'. Индексы после comm (0-based): 0 state, 1 ppid, 2 pgrp, 3 session,
    // …, 19 starttime.
    private static string[] StatTail(int pid)
    {
        try
        {
            var stat = File.ReadAllText(Path.Combine("/proc", pid.ToString(), "stat"));
            var close = stat.LastIndexOf(')');
            if (close < 0 || close + 2 > stat.Length) return [];
            return stat[(close + 1)..].Trim().Split(' ');
        }
        catch { return []; }
    }

    private static int? ReadPpid(string procDir)
    {
        try
        {
            foreach (var line in File.ReadLines(Path.Combine(procDir, "status")))
                if (line.StartsWith("PPid:", StringComparison.Ordinal) &&
                    int.TryParse(line["PPid:".Length..].Trim(), out var ppid))
                    return ppid;
        }
        catch { /* процесс завершился между перечислением и чтением */ }
        return null;
    }
}

// Наблюдение за деревом процессов живого прогона: снимки по ppid-дереву И по сессии собираются,
// пока процесс работает; после выхода проверяется, что ни один из записанных процессов не жив
// (по pid И времени старта). Сессионный трекинг включается, только когда сессия ребёнка
// отличается от нашей, — иначе в снимок попал бы весь тестовый процесс.
internal sealed class ProcessTreeWatch : IDisposable
{
    private readonly CancellationTokenSource _cts = new();
    private readonly Dictionary<int, ulong> _seen = []; // pid → starttime
    private readonly object _gate = new();
    private int _rootPid;
    private int? _trackSession;
    private bool _sessionScoped;
    private Task? _loop;

    // sessionScoped — запуск под `setsid -w`, где ребёнок (strace) живёт в новой сессии.
    public void Watch(int rootPid, bool sessionScoped)
    {
        _rootPid = rootPid;
        _sessionScoped = sessionScoped;
        _trackSession = ResolveSession();
        _loop = Task.Run(async () =>
        {
            var tick = 0;
            try
            {
                while (!_cts.IsCancellationRequested)
                {
                    try
                    {
                        Record(ProcessTree.Snapshot(rootPid));
                        _trackSession ??= ResolveSession();
                        // Сессию сканируем реже: полный обход /proc заметно дороже ppid-снимка.
                        if (_trackSession is { } sid && tick % 4 == 0)
                            Record(ProcessTree.SnapshotSession(sid));
                    }
                    catch { /* /proc под нагрузкой: следующий тик догонит */ }
                    tick++;
                    try { await Task.Delay(50, _cts.Token); }
                    catch (OperationCanceledException) { break; }
                }
            }
            // Dispose _cts мимо StopAsync (исключение между Watch и StopAsync) ронял фоновый
            // таск ObjectDisposedException — необслуженным. Ловим и IsCancellationRequested,
            // и Task.Delay: оба бросают после Dispose (D7-H6E п.10).
            catch (ObjectDisposedException) { }
        });
    }

    // Сессия для трекинга: сессия ребёнка setsid (strace), иначе — самого корня; null, если она
    // совпала с нашей (трекинг по сессии тогда включил бы весь тестовый процесс).
    private int? ResolveSession()
    {
        if (!_sessionScoped) return null;
        var self = ProcessTree.ReadSessionId(Environment.ProcessId);
        var child = ProcessTree.DirectChild(_rootPid);
        var session = child is { } c ? ProcessTree.ReadSessionId(c) : ProcessTree.ReadSessionId(_rootPid);
        return session is { } s && s != self ? s : null;
    }

    private void Record(IEnumerable<int> pids)
    {
        foreach (var pid in pids)
        {
            // Процесс без читаемого starttime уже завершился (или гонка чтения) — не записываем.
            if (ProcessTree.ReadStartTime(pid) is not { } startTime) continue;
            lock (_gate)
                if (!_seen.ContainsKey(pid)) _seen[pid] = startTime;
        }
    }

    public async Task<IReadOnlyList<int>> StopAsync(TimeSpan limit)
    {
        _cts.Cancel();
        if (_loop is not null) { try { await _loop; } catch (OperationCanceledException) { } }

        // Финальный снимок: осиротевшие после последнего тика дети уже не видны по ppid, но по
        // сессии ещё видны — закрываем слепое окно (D5-H6E п.14).
        Record(ProcessTree.Snapshot(_rootPid));
        if (_trackSession is { } sid) Record(ProcessTree.SnapshotSession(sid));

        var deadline = DateTime.UtcNow + limit;
        KeyValuePair<int, ulong>[] seen;
        lock (_gate) seen = [.. _seen];
        while (DateTime.UtcNow < deadline)
        {
            if (!seen.Any(kv => ProcessTree.IsAlive(kv.Key, kv.Value))) return [];
            await Task.Delay(50);
        }
        return seen.Where(kv => ProcessTree.IsAlive(kv.Key, kv.Value)).Select(kv => kv.Key).ToArray();
    }

    public void Dispose() => _cts.Dispose();
}
