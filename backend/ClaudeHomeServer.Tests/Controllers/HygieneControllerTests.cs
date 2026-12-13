using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// Проба docker-монтирований — заглушка (дефект 2eca7f17): тестовый хост не должен опрашивать
// настоящий docker-демон — на машине с десятками контейнеров каждый scan/plan/clean платил
// docker ps + inspect на контейнер (минуты под нагрузкой, таймаут HttpClient 100 с).
// Семантика — «docker CLI отсутствует»: контейнеров нет, монтирований нет, fail-closed нет.
internal sealed class NoDockerMountProbe : IDockerMountProbe
{
    public bool Available => false;
    public bool Complete => true;
    public bool IsBusy(string worktreePath) => false;
}

// Мутабельный источник конфигурации (S17): тест выставляет ключи ПОСЛЕ старта хоста —
// id проекта-фикстуры становится известен только после ProjectManager.Create, а
// конфигурация хоста собирается раньше. ConfigurationProvider читает живая коллекцию:
// правки видны контроллеру сразу (HygieneOptions.From(config) зовётся на каждый запрос).
public sealed class MutableConfigSource : IConfigurationSource
{
    public Dictionary<string, string?> Values { get; } = new(StringComparer.OrdinalIgnoreCase);

    public IConfigurationProvider Build(IConfigurationBuilder builder) => new Provider(this);

    private sealed class Provider(MutableConfigSource source) : ConfigurationProvider
    {
        public override void Load() { }
        public override bool TryGet(string key, out string? value) =>
            source.Values.TryGetValue(key, out value);
        public override IEnumerable<string> GetChildKeys(IEnumerable<string> earlierKeys, string? parentPath)
        {
            var prefix = string.IsNullOrEmpty(parentPath) ? "" : parentPath + ":";
            return source.Values.Keys
                .Where(k => k.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                            && k[prefix.Length..].IndexOf(':') < 0)
                .Select(k => k[prefix.Length..])
                .Concat(earlierKeys);
        }
    }
}

// Права админки гигиены: 6 ручек — обычный пользователь 403, admin 200. clean по пустому
// плану даёт 200 без побочных эффектов (нет деревьев-кандидатов — нет удалений).
[Trait("Category", "Host")]
public class HygieneControllerAccessTests : IClassFixture<HygieneControllerAccessTests.AccessFactory>
{
    // Фикстура-хост (дефект 2eca7f17): ВСЕ корни скана инвентаря — внутри временного
    // каталога фикстуры. Без подмены POST /scan админа обходил настоящий хост:
    // ~/.cache/ccs-mutation (гигабайты копий мутаций), data-каталог — тесты зависели
    // от состояния машины, один оборвался по таймауту HttpClient под нагрузкой.
    public sealed class AccessFactory : TestWebApplicationFactory
    {
        public AccessFactory() =>
            // S17: PUT mode=on разрешён только при непустом белом списке; план в этом
            // классе пуст (кандидатов нет) — достаточно любого id
            ExtraConfig["WorktreeCleanup:OnlyProjects:0"] = "p-any";
        public string TmpRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_access_tmp_" + Guid.NewGuid().ToString("N"));
        public string MutationRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_access_mut_" + Guid.NewGuid().ToString("N"));
        public string ObserveRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_access_obs_" + Guid.NewGuid().ToString("N"));

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            // Пути наблюдения (категории 12–13 инвентаря) — только каталог фикстуры
            builder.ConfigureAppConfiguration((_, cfg) => cfg.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["WorktreeCleanup:ObservePaths:0:Path"] = ObserveRoot,
                ["WorktreeCleanup:ObservePaths:0:Category"] = "12",
            }));
        }
    }

    private readonly AccessFactory _factory;

    public HygieneControllerAccessTests(AccessFactory factory)
    {
        _factory = factory;
        Directory.CreateDirectory(factory.TmpRoot);
        Directory.CreateDirectory(factory.MutationRoot);
        Directory.CreateDirectory(factory.ObserveRoot);
        var inv = factory.Services.GetRequiredService<HygieneInventory>();
        // Швы направляют все корни скана в фикстуру: /tmp — категория 5 (дефект 3f488c8e:
        // /tmp в бою изменчив), корень мутаций — категория 8, data-каталог — категория 14
        inv.TmpDirProvider = () => factory.TmpRoot;
        inv.MutationRootProvider = () => factory.MutationRoot;
        inv.DataDirProvider = () => factory.TempDir;
        // Проба docker — заглушка: настоящий демон машины не опрашивается (дефект 2eca7f17)
        inv.DockerProbeFactory = () => new NoDockerMountProbe();
        factory.Services.GetRequiredService<HygieneService>().DockerProbeFactory = () => new NoDockerMountProbe();
    }

    [Fact]
    public async Task Ручки_обычный_пользователь_403_админ_200()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        // Обычный пользователь: 403 на все 6 ручек
        (await admin.GetAsync("/api/admin/hygiene")).StatusCode.Should().Be(HttpStatusCode.OK);
        (await user.GetAsync("/api/admin/hygiene")).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        (await user.PostAsync("/api/admin/hygiene/scan", new StringContent("{}", Encoding.UTF8, "application/json")))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await user.PostAsync("/api/admin/hygiene/plan", new StringContent("{}", Encoding.UTF8, "application/json")))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await user.PostAsync("/api/admin/hygiene/clean", new StringContent("""{"planId":"x"}""", Encoding.UTF8, "application/json")))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await user.PutAsync("/api/admin/hygiene/settings", new StringContent("""{"mode":"dryrun"}""", Encoding.UTF8, "application/json")))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await user.GetAsync("/api/admin/hygiene/history")).StatusCode.Should().Be(HttpStatusCode.Forbidden);

        // Admin: 200 на все 6 ручек. clean требует режим On и валидный план — сначала
        // включаем режим и составляем пустой план (нет кандидатов — нет удалений).
        settings_SetMode(admin, "on");
        var plan = await admin.PostAsync("/api/admin/hygiene/plan", new StringContent("{}", Encoding.UTF8, "application/json"));
        plan.StatusCode.Should().Be(HttpStatusCode.OK);
        var planBody = JsonDocument.Parse(await plan.Content.ReadAsStringAsync()).RootElement;
        var planId = planBody.GetProperty("planId").GetString()!;
        var clean = await admin.PostAsync("/api/admin/hygiene/clean", new StringContent($$"""{"planId":"{{planId}}"}""", Encoding.UTF8, "application/json"));
        clean.StatusCode.Should().Be(HttpStatusCode.OK);
        settings_SetMode(admin, "dryrun");
    }

    private static void settings_SetMode(HttpClient client, string mode)
    {
        var put = client.PutAsync("/api/admin/hygiene/settings",
            new StringContent($$"""{"mode":"{{mode}}"}""", Encoding.UTF8, "application/json")).GetAwaiter().GetResult();
        put.EnsureSuccessStatusCode();
    }
}

// Основные проверки S4 (c2–c5): plan_stale, занятый объект, «scan/plan/settings не удаляют»,
// гонка clean по одному плану. На настоящем git: temp-репозиторий с деревьями-кандидатами
// (ветка влита в main строго-предком, дерево чисто, простой > IdleHours из конфига фабрики).
[Trait("Category", "Host")]
public class HygieneControllerTests : IClassFixture<HygieneControllerTests.HygieneApiFactory>
{
    public sealed class HygieneApiFactory : TestWebApplicationFactory
    {
        public string RepoRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_api_" + Guid.NewGuid().ToString("N"));
        // Изолированный /tmp для инвентаря: скан хоста не должен трогать настоящий /tmp
        public string TmpRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_api_tmp_" + Guid.NewGuid().ToString("N"));
        // Корни категорий 8 и 12 — каталоги фикстуры (дефект 2eca7f17: по умолчанию скан
        // обходил настоящий хост — ~/.cache/ccs-mutation гигабайтами, тесты шли минутами)
        public string MutationRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_api_mut_" + Guid.NewGuid().ToString("N"));
        public string ObserveRoot { get; } = Path.Combine(Path.GetTempPath(), "hygiene_api_obs_" + Guid.NewGuid().ToString("N"));
        // S17: белый список хоста — PUT mode=on разрешён только при непустом списке;
        // id проекта-фикстуры выставляется после Create (см. конструктор класса)
        public MutableConfigSource Whitelist { get; } = new();

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            builder.ConfigureAppConfiguration((_, cfg) =>
            {
                cfg.AddInMemoryCollection(new Dictionary<string, string?>
                {
                    // Порог простоя 1 ч: деревья, постаренные тестом на 3 ч, проходят гейт планировщика
                    ["WorktreeCleanup:IdleHours"] = "1",
                    // Порог /tmp задан явно (S18-д, минор 2): тест сверяет tmpMaxAgeHours
                    // именно с ним, а не с «любое положительное»
                    ["WorktreeCleanup:TmpMaxAgeHours"] = "3",
                    // Пути наблюдения (категории 12–13 инвентаря) — только каталог фикстуры
                    ["WorktreeCleanup:ObservePaths:0:Path"] = ObserveRoot,
                    ["WorktreeCleanup:ObservePaths:0:Category"] = "12",
                });
                cfg.Add(Whitelist);
            });
        }
    }

    private readonly HygieneApiFactory _factory;
    private readonly GitService _git = new(new LocalOnlyLauncherFactory());

    public HygieneControllerTests(HygieneApiFactory factory)
    {
        _factory = factory;
        Directory.CreateDirectory(factory.RepoRoot);
        // Скан инвентаря не должен трогать настоящий хост: швы направляют ВСЕ корни в
        // фикстуру — /tmp (дефект 3f488c8e: /tmp в бою изменчив), корень мутаций и
        // data-каталог (дефект 2eca7f17: по умолчанию скан обходил настоящий хост)
        Directory.CreateDirectory(factory.TmpRoot);
        Directory.CreateDirectory(factory.MutationRoot);
        Directory.CreateDirectory(factory.ObserveRoot);
        var inv = factory.Services.GetRequiredService<HygieneInventory>();
        inv.TmpDirProvider = () => factory.TmpRoot;
        inv.MutationRootProvider = () => factory.MutationRoot;
        inv.DataDirProvider = () => factory.TempDir;
        // Проба docker — заглушка: настоящий демон машины не опрашивается (дефект 2eca7f17:
        // docker ps + inspect на каждый контейнер в каждом scan/plan/clean)
        inv.DockerProbeFactory = () => new NoDockerMountProbe();
        factory.Services.GetRequiredService<HygieneService>().DockerProbeFactory = () => new NoDockerMountProbe();
        _git.InitAsync(null, factory.RepoRoot, default).GetAwaiter().GetResult();
        File.WriteAllText(Path.Combine(factory.RepoRoot, "base.txt"), "a");
        _git.StageAllAsync(null, factory.RepoRoot, default).GetAwaiter().GetResult();
        CommitAllowNothingToCommit(factory.RepoRoot, "начальный коммит", 3);
        // Проект в тестовом хосте: иначе план пуст (сбор кандидатов идёт по проектам хоста)
        var userId = GetUserId();
        var projects = factory.Services.GetRequiredService<ProjectManager>();
        var fixture = projects.GetByOwner(userId).FirstOrDefault(p => p.RootPath == factory.RepoRoot)
            ?? projects.Create("Hygiene api test", factory.RepoRoot, userId, TestWebApplicationFactory.TestUsername,
                createDirectory: false);
        // S17: белый список хоста — id проекта-фикстуры известен только после Create
        _factory.Whitelist.Values["WorktreeCleanup:OnlyProjects:0"] = fixture.Id;
    }

    private sealed class LocalOnlyLauncherFactory : ILauncherFactory
    {
        public IProcessLauncher Local => LocalProcessRunner.Instance;
        public IProcessLauncher ForOwner(string? ownerId) => Local;
        public IProcessLauncher ForProject(Project project) => Local;
    }

    // Дерево-кандидат RemoveWorktree: ветка с коммитом, ff-влита в main и head — строго-предок
    // кончика (после merge в main добавлен ещё один коммит), дерево чисто. Простое выставляет
    // MakeIdle — ПОСЛЕ всех git-операций: git может обновлять индекс соседнего дерева, и
    // «постаренное» заранее дерево омолаживается — гейт простоя отсекает его от плана.
    private async Task<string> AddMergedTreeAsync(string name)
    {
        var path = Path.Combine(_factory.RepoRoot, "wt-" + name);
        Run(_factory.RepoRoot, "worktree", "add", "-b", "feat/" + name, path);
        File.WriteAllText(Path.Combine(path, name + ".txt"), "x");
        CommitOld(path, "коммит дерева " + name, 3);
        Run(_factory.RepoRoot, "merge", "--ff-only", "feat/" + name);
        File.WriteAllText(Path.Combine(_factory.RepoRoot, "base-" + name + ".txt"), "y");
        CommitOld(_factory.RepoRoot, "база после " + name, 3);
        return path;
    }

    // Постарить дерево на 3 ч (каталог, .git-файл, gitdir HEAD/index/logs) — гейт простоя
    // (IdleHours=1 из конфига фабрики) перестаёт его отсекать.
    private static void MakeIdle(string treePath, string repo)
    {
        MakeTreeIdle(treePath, repo);
    }

    private static void Run(string dir, params string[] args) => Run(dir, env: null, args);

    private static string RunCapture(string dir, params string[] args)
    {
        var psi = new System.Diagnostics.ProcessStartInfo("git")
        {
            WorkingDirectory = dir,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var proc = System.Diagnostics.Process.Start(psi)!;
        var @out = proc.StandardOutput.ReadToEnd();
        var err = proc.StandardError.ReadToEnd();
        if (!proc.WaitForExit(30_000)) throw new InvalidOperationException("git не завершился: " + string.Join(' ', args));
        if (proc.ExitCode != 0) throw new InvalidOperationException($"git {string.Join(' ', args)}: {err}");
        return @out;
    }

    private static void Run(string dir, IReadOnlyDictionary<string, string>? env, params string[] args)
    {
        var psi = new System.Diagnostics.ProcessStartInfo("git")
        {
            WorkingDirectory = dir,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        if (env is not null) foreach (var (k, v) in env) psi.Environment[k] = v;
        using var proc = System.Diagnostics.Process.Start(psi)!;
        var @out = proc.StandardOutput.ReadToEnd();
        var err = proc.StandardError.ReadToEnd();
        if (!proc.WaitForExit(30_000)) throw new InvalidOperationException("git не завершился: " + string.Join(' ', args));
        if (proc.ExitCode != 0)
            throw new InvalidOperationException($"git {string.Join(' ', args)}: {err} | stdout: {@out}");
    }

    // Коммит со старой дата (committer+author): с S11 время коммита репозитория — не сигнал
    // простоя дерева, но старая дата держит фикстуру детерминированной.
    // Дата с явным Z: без суффикса git трактует её как локальное время машины, и «3 ч назад»
    // на машине в западном часовом поясе уезжает В БУДУЩЕЕ — деревья отсекает гейт простоя.
    private static void CommitOld(string dir, string message, int hoursAgo)
    {
        var date = DateTime.UtcNow.AddHours(-hoursAgo).ToString("yyyy-MM-ddTHH:mm:ssZ", System.Globalization.CultureInfo.InvariantCulture);
        Run(dir, new Dictionary<string, string>
        {
            ["GIT_AUTHOR_DATE"] = date,
            ["GIT_COMMITTER_DATE"] = date,
            ["GIT_AUTHOR_NAME"] = "fixture",
            ["GIT_AUTHOR_EMAIL"] = "fixture@example.com",
            ["GIT_COMMITTER_NAME"] = "fixture",
            ["GIT_COMMITTER_EMAIL"] = "fixture@example.com",
        }, "add", "-A");
        Run(dir, new Dictionary<string, string>
        {
            ["GIT_AUTHOR_DATE"] = date,
            ["GIT_COMMITTER_DATE"] = date,
            ["GIT_AUTHOR_NAME"] = "fixture",
            ["GIT_AUTHOR_EMAIL"] = "fixture@example.com",
            ["GIT_COMMITTER_NAME"] = "fixture",
            ["GIT_COMMITTER_EMAIL"] = "fixture@example.com",
        }, "commit", "-m", message);
        // nothing-to-commit не бросаем
    }

    // Идемпотентный CommitOld-шаг: конструктор класса выполняется на каждый тест, а репо
    // одно на класс — повторный «начальный коммит» уже закоммичен и git отвечает
    // «nothing to commit» (stdout, exit 1): это НЕ ошибка, пропуск.
    private static void CommitAllowNothingToCommit(string dir, string message, int hoursAgo)
    {
        try { CommitOld(dir, message, hoursAgo); }
        catch (InvalidOperationException ex) when (ex.Message.Contains("nothing to commit")) { }
    }

    // Дерево выглядит простаивающим для LastActivityUtc: mtime каталога дерева, .git-файла
    // и gitdir-файлов (HEAD/index/logs) сдвинуты на 3 ч назад. Reflog старится и по
    // СОДЕРЖИМОМУ: LastActivityUtc (S11) берёт время из строки записи, а не из mtime файла.
    private static void MakeTreeIdle(string treePath, string repo)
    {
        var stamp = DateTime.UtcNow.AddHours(-3);
        Directory.SetLastWriteTimeUtc(treePath, stamp);
        var gitFile = Path.Combine(treePath, ".git");
        if (!File.Exists(gitFile)) return;
        File.SetLastWriteTimeUtc(gitFile, stamp);
        var line = File.ReadLines(gitFile).FirstOrDefault(l => l.StartsWith("gitdir:", StringComparison.Ordinal));
        var gitDir = line?["gitdir:".Length..].Trim();
        if (string.IsNullOrEmpty(gitDir)) return;
        foreach (var f in new[] { "HEAD", "index", "logs/HEAD" })
            if (File.Exists(Path.Combine(gitDir, f))) File.SetLastWriteTimeUtc(Path.Combine(gitDir, f), stamp);
        AgeReflogContent(Path.Combine(gitDir, "logs", "HEAD"), stamp);
    }

    // В строках reflog (<old> <new> <имя> <email> <unix> <tz>\t<сообщение>) заменяем unix-токен
    private static void AgeReflogContent(string reflogPath, DateTime at)
    {
        if (!File.Exists(reflogPath)) return;
        var unix = new DateTimeOffset(at).ToUnixTimeSeconds()
            .ToString(System.Globalization.CultureInfo.InvariantCulture);
        var lines = File.ReadAllLines(reflogPath);
        for (var i = 0; i < lines.Length; i++)
        {
            var tab = lines[i].IndexOf('\t');
            var meta = tab >= 0 ? lines[i][..tab] : lines[i];
            var sp = meta.LastIndexOf(' ');
            if (sp < 0) continue;
            var sp2 = meta.LastIndexOf(' ', sp - 1);
            if (sp2 < 0) continue;
            lines[i] = meta[..(sp2 + 1)] + unix + meta[sp..];
        }
        File.WriteAllText(reflogPath, string.Join('\n', lines) + (lines.Length > 0 ? "\n" : ""));
    }

    private string GetUserId()
    {
        var client = _factory.CreateAuthenticatedClient();
        var me = client.GetAsync("/api/auth/me").GetAwaiter().GetResult();
        me.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(me.Content.ReadAsStringAsync().GetAwaiter().GetResult()).RootElement;
        return body.GetProperty("userId").GetString()!;
    }

    private static async Task<HttpResponseMessage> PostJsonAsync(HttpClient client, string url, object body)
    {
        return await client.PostAsJsonAsync(url, body);
    }

    // План по текущему инвентарю: (planId, пути объектов). Перед планом ВСЕГДА свежий скан:
    // POST /plan строится из снимка инвентаря (быстрый путь — дефект «Почистить не даёт
    // отклика»); без скана только что созданное тестом дерево в снимок не попало бы и план
    // был бы пуст. Сканы и план ничего не удаляют — снос остаётся только за clean.
    private async Task<(string PlanId, string[] Paths)> CreatePlanAsync(HttpClient client)
    {
        var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
        scan.EnsureSuccessStatusCode();
        var response = await PostJsonAsync(client, "/api/admin/hygiene/plan", new { });
        response.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement;
        var paths = body.GetProperty("items").EnumerateArray()
            .Select(i => i.GetProperty("treePath").GetString()!).ToArray();
        return (body.GetProperty("planId").GetString()!, paths);
    }

    private static async Task SetModeAsync(HttpClient client, string mode)
    {
        var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode });
        put.EnsureSuccessStatusCode();
    }

    // c2: план старше часа — clean 409 plan_stale, план не исполняется (дерево цело).
    // Часы стора планов — шов тестов: сдвиг на 2 ч.
    [Fact]
    public async Task Clean_план_старше_часа_409_plan_stale_удалений_нет()
    {
        var treeA = await AddMergedTreeAsync("stale");
        MakeIdle(treeA, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        await SetModeAsync(client, "on");
        var (planId, _) = await CreatePlanAsync(client);

        var store = _factory.Services.GetRequiredService<HygienePlanStore>();
        var realNow = store.UtcNow;
        store.UtcNow = () => DateTime.UtcNow.AddHours(2);
        try
        {
            var clean = await PostJsonAsync(client, "/api/admin/hygiene/clean", new { planId });
            clean.StatusCode.Should().Be(HttpStatusCode.Conflict);
            var body = JsonDocument.Parse(await clean.Content.ReadAsStringAsync()).RootElement;
            body.GetProperty("error").GetString().Should().Be("plan_stale");
            Directory.Exists(treeA).Should().BeTrue("старый план не исполняется — удалений 0");
        }
        finally
        {
            store.UtcNow = realNow;
            await SetModeAsync(client, "dryrun");
        }
    }

    // c3: дерево, занятое между планом и чисткой, — пропуск с причиной, остальные объекты
    // плана исполняются (ошибка одного не роняет план).
    [Fact]
    public async Task Clean_занятый_объект_пропуск_с_причиной_остальные_исполняются()
    {
        var treeBusy = await AddMergedTreeAsync("busy");
        var treeFree = await AddMergedTreeAsync("free");
        MakeIdle(treeBusy, _factory.RepoRoot);
        MakeIdle(treeFree, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        await SetModeAsync(client, "on");
        var (planId, planPaths) = await CreatePlanAsync(client);
        planPaths.Should().BeEquivalentTo(new[] { treeBusy, treeFree }, "оба дерева — кандидаты до подмены пробы");

        // Между планом и чисткой дерево заняли процессом: подмена пробы процессов хоста
        var hygiene = _factory.Services.GetRequiredService<HygieneService>();
        var oldProbeFactory = hygiene.ProcessProbeFactory;
        hygiene.ProcessProbeFactory = () => new BusyProbe(treeBusy);
        try
        {
            var clean = await PostJsonAsync(client, "/api/admin/hygiene/clean", new { planId });
            clean.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = JsonDocument.Parse(await clean.Content.ReadAsStringAsync()).RootElement;
            var removed = body.GetProperty("removed").EnumerateArray().Select(x => x.GetString()).ToList();
            var skipped = body.GetProperty("skipped").EnumerateArray().ToList();
            removed.Should().Contain(treeFree).And.NotContain(treeBusy);
            skipped.Should().HaveCount(1);
            skipped[0].GetProperty("path").GetString().Should().Be(treeBusy);
            skipped[0].GetProperty("reason").GetString().Should().Contain("занят процессом");
            Directory.Exists(treeFree).Should().BeFalse("свободный кандидат снесён");
            Directory.Exists(treeBusy).Should().BeTrue("занятый кандидат пропущен");
        }
        finally
        {
            hygiene.ProcessProbeFactory = oldProbeFactory;
            await SetModeAsync(client, "dryrun");
        }
    }

    // Проба процессов: busy — только указанное дерево.
    private sealed class BusyProbe(string busyPath) : IWorktreeProcessProbe
    {
        public bool Available => true;
        public bool IsBusy(string worktreePath) =>
            PathNormalizer.NormalizePath(worktreePath) == PathNormalizer.NormalizePath(busyPath);
    }

    // c4: scan, plan, settings ничего не удаляют — список деревьев до и после вызова
    // совпадает (сравнение вывода git worktree list --porcelain).
    [Fact]
    public async Task Scan_plan_settings_ничего_не_удаляют()
    {
        var treeA = await AddMergedTreeAsync("noop");
        MakeIdle(treeA, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        // Режим On на весь тест: при мутации «вызвать executor из scan» скан снёс бы дерево
        // (иначе мутация не краснеет — исполнитель гейтится режимом и молча отказывает)
        await SetModeAsync(client, "on");
        try
        {
            var before = RunCapture(_factory.RepoRoot, "worktree", "list", "--porcelain");

            var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
            scan.StatusCode.Should().Be(HttpStatusCode.OK);
            RunCapture(_factory.RepoRoot, "worktree", "list", "--porcelain").Should().Be(before);

            var plan = await PostJsonAsync(client, "/api/admin/hygiene/plan", new { });
            plan.StatusCode.Should().Be(HttpStatusCode.OK);
            RunCapture(_factory.RepoRoot, "worktree", "list", "--porcelain").Should().Be(before);
            var planBody = JsonDocument.Parse(await plan.Content.ReadAsStringAsync()).RootElement;
            var items = planBody.GetProperty("items").EnumerateArray().ToList();
            items.Should().NotBeEmpty("план обязан видеть дерево-кандидата");
            items.Should().Contain(i => i.GetProperty("treePath").GetString() == treeA);

            var status = await client.GetAsync("/api/admin/hygiene");
            status.StatusCode.Should().Be(HttpStatusCode.OK);
            var statusBody = JsonDocument.Parse(await status.Content.ReadAsStringAsync()).RootElement;
            statusBody.GetProperty("mode").GetString().Should().Be("On");
            RunCapture(_factory.RepoRoot, "worktree", "list", "--porcelain").Should().Be(before);
        }
        finally
        {
            await SetModeAsync(client, "dryrun");
        }
    }

    // Дефект 2eca7f17: скан инвентаря обязан оставаться в пределах временного каталога
    // фикстуры. Сентинелы в корнях фикстуры доказывают, что скан читает ИХ (категории
    // 5, 8, 12, 14 — по записи на каждую), а не настоящий хост; все пути деревьев
    // снимка — под RepoRoot фикстуры.
    [Fact]
    public async Task Скан_инвентаря_остаётся_в_пределах_фикстуры()
    {
        // Сентинелы: старая копия мутаций (категория 8 — старше 24 ч), запись /tmp
        // с подходящим префиксом (категория 5), каталоги наблюдения и data-каталога
        // уже созданы фикстурой (категории 12 и 14)
        var oldCopy = Path.Combine(_factory.MutationRoot, "old-copy");
        Directory.CreateDirectory(oldCopy);
        Directory.SetLastWriteTimeUtc(oldCopy, DateTime.UtcNow.AddHours(-48));
        Directory.CreateDirectory(Path.Combine(_factory.TmpRoot, "smgr_sentinel"));

        var client = _factory.CreateAuthenticatedClient();
        var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
        scan.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonDocument.Parse(await scan.Content.ReadAsStringAsync()).RootElement;

        var counts = body.GetProperty("categories").EnumerateArray()
            .ToDictionary(c => c.GetProperty("id").GetInt32(), c => c.GetProperty("count").GetInt32());
        counts[5].Should().BeGreaterThanOrEqualTo(1, "сентинел /tmp лежит в каталоге фикстуры");
        counts[8].Should().BeGreaterThanOrEqualTo(1, "старая копия мутаций лежит в каталоге фикстуры");
        counts[12].Should().BeGreaterThanOrEqualTo(1, "каталог наблюдения — каталог фикстуры");
        counts[14].Should().BeGreaterThanOrEqualTo(1, "data-каталог — TempDir фикстуры");

        // Все деревья снимка — под каталогом фикстуры: скан не вышел за её пределы
        var rootNorm = PathNormalizer.NormalizePath(_factory.RepoRoot);
        foreach (var project in body.GetProperty("projects").EnumerateArray())
            foreach (var tree in project.GetProperty("trees").EnumerateArray())
            {
                var path = PathNormalizer.NormalizePath(tree.GetProperty("path").GetString()!);
                path.Should().StartWith(rootNorm, "скан не покидает каталог фикстуры");
            }
    }

    // Дефект «Почистить не даёт отклика»: POST /plan строится из снимка инвентаря — ответ
    // несёт source="snapshot" и scannedAt снимка; решение снимка (дерево-кандидат) видно в
    // плане без повторного полного обхода. Мутация «вернуть план на CollectCoreAsync» →
    // source="collect" и этот тест краснеет.
    [Fact]
    public async Task Plan_БерётсяИзСнимкаИнвентаря_ИсточникSnapshot()
    {
        var tree = await AddMergedTreeAsync("fastpath");
        MakeIdle(tree, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
        scan.EnsureSuccessStatusCode();
        var scanBody = JsonDocument.Parse(await scan.Content.ReadAsStringAsync()).RootElement;
        var scannedAt = scanBody.GetProperty("scannedAt").GetDateTime();

        var plan = await PostJsonAsync(client, "/api/admin/hygiene/plan", new { });
        plan.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonDocument.Parse(await plan.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("source").GetString().Should().Be("snapshot",
            "снимок инвентаря есть — план строится по нему, без полного обхода проектов");
        body.GetProperty("scannedAt").GetDateTime().Should().Be(scannedAt,
            "панель показывает возраст снимка, с которого построен план");
        body.GetProperty("items").EnumerateArray()
            .Select(i => i.GetProperty("treePath").GetString())
            .Should().Contain(tree, "решение снимка — дерево-кандидат — попало в план");
    }

    // Ревью 05541a60 major 2: свежесть снимка. Снимок старше HygieneService.SnapshotMaxAge
    // не доверяется: решения и HEAD заморожены на момент скана, днём в «влитое» дерево
    // мог закоммититься невлитый коммит — план по протухшему снимку привёл бы к сносу.
    // POST /plan откатывается к полному сбору (source=collect). Снимок старится правкой
    // файла inventory.json (ScannedAt — единственная отметка возраста); исходные байты
    // восстанавливаются. Мутация «убрать гейт свежести» → source=snapshot, красный.
    [Fact]
    public async Task Plan_СнимокСтаршеПорогаСвежести_ОткатКПолномуСборуCollect()
    {
        var tree = await AddMergedTreeAsync("stalesnap");
        MakeIdle(tree, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
        scan.EnsureSuccessStatusCode();

        var path = _factory.Services.GetRequiredService<HygieneService>().InventoryPath();
        var original = File.ReadAllText(path);
        try
        {
            var snapshot = JsonSerializer.Deserialize<InventorySnapshot>(original)!;
            var stale = snapshot with
            {
                ScannedAt = DateTime.UtcNow - HygieneService.SnapshotMaxAge - TimeSpan.FromMinutes(1),
            };
            File.WriteAllText(path, JsonSerializer.Serialize(stale));

            var plan = await PostJsonAsync(client, "/api/admin/hygiene/plan", new { });
            plan.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = JsonDocument.Parse(await plan.Content.ReadAsStringAsync()).RootElement;
            body.GetProperty("source").GetString().Should().Be("collect",
                "снимок старше порога свежести — план строится полным обходом");
            body.GetProperty("scannedAt").ValueKind.Should().Be(JsonValueKind.Null,
                "plan не построен по снимку — возраста снимка в ответе нет");
        }
        finally
        {
            File.WriteAllText(path, original);
        }
    }

    // S9: GET /api/admin/hygiene отдаёт рядом с freeBytes полный объём диска totalBytes
    // (тот же DriveInfo, что у тревоги — второй расчёт не заводим). freeBytes и
    // belowThreshold не меняются. Мутация «убрать totalBytes из ответа» → краснеет.
    [Fact]
    public async Task Get_отдаёт_totalBytes_рядом_с_freeBytes()
    {
        var client = _factory.CreateAuthenticatedClient();
        var get = await client.GetAsync("/api/admin/hygiene");
        get.EnsureSuccessStatusCode();
        var disk = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement
            .GetProperty("disk");
        disk.GetProperty("freeBytes").GetInt64().Should().BeGreaterThan(0);
        disk.GetProperty("totalBytes").GetInt64().Should().BeGreaterThan(0,
            "полный объём диска бэкенда отдаётся панелью v2");
        disk.GetProperty("totalBytes").GetInt64()
            .Should().BeGreaterThanOrEqualTo(disk.GetProperty("freeBytes").GetInt64());
        disk.GetProperty("minFreeGb").GetInt32().Should().BeGreaterThan(0);
        disk.GetProperty("belowThreshold").GetBoolean();
    }

    // S9 (c2): GET отдаёт ownerName проекта-фикстуры (владелец — тестовый пользователь
    // хоста) и прежние поля на месте: mode, enabled, disk.belowThreshold, 15 категорий
    // (S25: реестр дополнен категорией 15), lastPass. Мутация «убрать ownerName из
    // снимка» → краснеет.
    [Fact]
    public async Task Get_снимок_отдаёт_ownerName_и_прежние_поля_целы()
    {
        var client = _factory.CreateAuthenticatedClient();
        var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
        scan.EnsureSuccessStatusCode();

        var get = await client.GetAsync("/api/admin/hygiene");
        get.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;

        // Прежние поля не изменились
        body.GetProperty("mode").GetString().Should().NotBeNullOrEmpty();
        body.GetProperty("enabled").GetBoolean();
        body.GetProperty("disk").GetProperty("belowThreshold").GetBoolean();
        body.GetProperty("categories").EnumerateArray().Count().Should().Be(15, "реестр категорий (S25: +15)");
        body.TryGetProperty("lastPass", out _).Should().BeTrue("запись истории на месте (может быть null)");
        // S18: порог возраста /tmp виден панели — охват глобальной чистки не сюрприз.
        // S18-д (минор 2): сверяем со значением конфига фикстуры, а не «любое > 0»
        body.GetProperty("tmpMaxAgeHours").GetInt32().Should().Be(3,
            "порог задан конфигом фикстуры (WorktreeCleanup:TmpMaxAgeHours=3)");

        // Проект-фикстура: ownerName — имя владельца (логин тестового пользователя)
        var projects = body.GetProperty("projects").EnumerateArray().ToList();
        var fixture = projects.Single(p => p.GetProperty("projectName").GetString() == "Hygiene api test");
        fixture.GetProperty("ownerName").GetString().Should().NotBeNullOrEmpty(
            "владелец проекта-фикстуры — пользователь тестового хоста");
    }

    // c5: два параллельных clean одного плана — ровно один 200, второй 409 plan_used;
    // удалено не больше числа объектов плана.
    [Fact]
    public async Task Гонка_clean_одного_плана_один_200_второй_409_plan_used()
    {
        var treeA = await AddMergedTreeAsync("race");
        MakeIdle(treeA, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        await SetModeAsync(client, "on");
        var (planId, planPaths) = await CreatePlanAsync(client);

        // Два независимых клиента — два параллельных clean одного planId
        var c1 = _factory.CreateAuthenticatedClient();
        var c2 = _factory.CreateAuthenticatedClient();
        var t1 = c1.PostAsJsonAsync("/api/admin/hygiene/clean", new { planId });
        var t2 = c2.PostAsJsonAsync("/api/admin/hygiene/clean", new { planId });
        await Task.WhenAll(t1, t2);
        var responses = new[] { await t1, await t2 };

        responses.Should().Contain(r => r.StatusCode == HttpStatusCode.OK);
        responses.Should().Contain(r => r.StatusCode == HttpStatusCode.Conflict);
        responses.Where(r => r.StatusCode == HttpStatusCode.Conflict)
            .Should().OnlyContain(r => JsonDocument.Parse(r.Content.ReadAsStringAsync().Result)
                .RootElement.GetProperty("error").GetString() == "plan_used");

        var ok = responses.First(r => r.StatusCode == HttpStatusCode.OK);
        var okBody = JsonDocument.Parse(await ok.Content.ReadAsStringAsync()).RootElement;
        okBody.GetProperty("removed").EnumerateArray().Count().Should().BeLessThanOrEqualTo(planPaths.Length);
        Directory.Exists(treeA).Should().BeFalse("план исполнился ровно один раз — дерево снесено");
        await SetModeAsync(client, "dryrun");
    }

    // S4-д major 2: PUT /settings не снимает паузу молча. pauseUntil различает «поле не
    // прислано» и «явный null»: смена режима без pauseUntil паузу сохраняет, явный null
    // снимает, мусорное значение — 400 bad_pause_until. Мутация «SetPause(null) на
    // отсутствующем поле» краснит шаг 2 этого теста.
    [Fact]
    public async Task Settings_смена_режима_не_снимает_паузу_явный_null_снимает()
    {
        var client = _factory.CreateAuthenticatedClient();
        var pauseIso = DateTime.UtcNow.AddHours(2).ToString("o");
        try
        {
            // 1) пауза ставится через PUT с датой
            var put1 = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on", pauseUntil = pauseIso });
            put1.EnsureSuccessStatusCode();
            JsonDocument.Parse(await put1.Content.ReadAsStringAsync()).RootElement
                .GetProperty("pauseUntil").GetString().Should().NotBeNull();

            // 2) смена режима БЕЗ pauseUntil паузу не снимает
            var put2 = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "dryrun" });
            put2.EnsureSuccessStatusCode();
            JsonDocument.Parse(await put2.Content.ReadAsStringAsync()).RootElement
                .GetProperty("pauseUntil").GetString().Should().NotBeNull("смена режима не снимает паузу");

            // 3) явный null снимает (raw JSON: null-поле должно присутствовать в теле)
            var put3 = await client.PutAsync("/api/admin/hygiene/settings",
                new StringContent("""{"pauseUntil":null}""", Encoding.UTF8, "application/json"));
            put3.EnsureSuccessStatusCode();
            JsonDocument.Parse(await put3.Content.ReadAsStringAsync()).RootElement
                .GetProperty("pauseUntil").GetString().Should().BeNull();

            // 4) мусорное значение — 400 bad_pause_until (не «молча снять»)
            var put4 = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { pauseUntil = "не дата" });
            put4.StatusCode.Should().Be(HttpStatusCode.BadRequest);
            JsonDocument.Parse(await put4.Content.ReadAsStringAsync()).RootElement
                .GetProperty("error").GetString().Should().Be("bad_pause_until");
        }
        finally
        {
            // Не протекать в соседние тесты класса: пауза снята, режим dryrun
            await client.PutAsync("/api/admin/hygiene/settings",
                new StringContent("""{"pauseUntil":null}""", Encoding.UTF8, "application/json"));
            await SetModeAsync(client, "dryrun");
        }
    }

    // S4-д major 3 через REST: кандидат CleanArtifacts (ветка не влита, есть bin/obj) —
    // clean возвращает путь в cleaned[], НЕ в removed[]; дерево живо, мусор снесён.
    // Мутация «CleanArtifacts → removedPaths» краснит этот тест.
    [Fact]
    public async Task Clean_CleanArtifacts_путьВCleaned_неВRemoved()
    {
        var treeArt = await AddUnmergedTreeWithArtifactsAsync("art");
        var client = _factory.CreateAuthenticatedClient();
        await SetModeAsync(client, "on");
        try
        {
            var (planId, paths) = await CreatePlanAsync(client);
            var planDump = string.Join("; ", paths);
            paths.Should().Contain(treeArt,
                $"дерево с артефактами и не влитой веткой — кандидат CleanArtifacts. Собрано: [{planDump}]");

            var clean = await PostJsonAsync(client, "/api/admin/hygiene/clean",
                new { planId });
            clean.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = JsonDocument.Parse(await clean.Content.ReadAsStringAsync()).RootElement;
            var removed = body.GetProperty("removed").EnumerateArray().Select(x => x.GetString()).ToList();
            var cleaned = body.GetProperty("cleaned").EnumerateArray().Select(x => x.GetString()).ToList();
            removed.Should().NotContain(treeArt, "removed[] — только реально снесённые деревья");
            cleaned.Should().Contain(treeArt);
            Directory.Exists(treeArt).Should().BeTrue("CleanArtifacts сносит только мусор, дерево живо");
            Directory.Exists(Path.Combine(treeArt, "backend", "Proj", "bin")).Should().BeFalse("артефакты снесены");
        }
        finally
        {
            await SetModeAsync(client, "dryrun");
        }
    }

    // S14: ручная чистка пишет историю — в passes.jsonl ложится запись trigger="manual"
    // той же формы HygienePassRecord, что у ночного прохода, и она становится lastPass
    // в GET /api/admin/hygiene. Мутация «убрать вызов AppendManualPass» → краснеет.
    [Fact]
    public async Task Clean_пишетПроходTriggerManual_ВИсториюИLastPass()
    {
        var tree = await AddMergedTreeAsync("manualpass");
        MakeIdle(tree, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        await SetModeAsync(client, "on");
        try
        {
            var (planId, _) = await CreatePlanAsync(client);
            var before = (await GetPassesAsync(client))
                .Count(p => p.GetProperty("trigger").GetString() == "manual");

            var clean = await PostJsonAsync(client, "/api/admin/hygiene/clean", new { planId });
            clean.StatusCode.Should().Be(HttpStatusCode.OK);
            var cleanBody = JsonDocument.Parse(await clean.Content.ReadAsStringAsync()).RootElement;

            var passes = await GetPassesAsync(client);
            passes.Count(p => p.GetProperty("trigger").GetString() == "manual")
                .Should().Be(before + 1, "ручная чистка дописала запись в историю");
            var last = passes[^1];
            last.GetProperty("trigger").GetString().Should().Be("manual");
            last.GetProperty("mode").GetString().Should().Be("On");
            last.GetProperty("scanned").GetInt32().Should().BeGreaterThan(0,
                "план содержал деревья-кандидаты");
            // Счётчики записи совпадают с ответом clean: freedBytes — тот же freed исполнителя,
            // removed (число) — число путей в removed[] ответа
            last.GetProperty("freedBytes").GetInt64()
                .Should().Be(cleanBody.GetProperty("freedBytes").GetInt64());
            last.GetProperty("removed").GetInt32()
                .Should().Be(cleanBody.GetProperty("removed").EnumerateArray().Count());

            var status = JsonDocument.Parse(
                await (await client.GetAsync("/api/admin/hygiene")).Content.ReadAsStringAsync()).RootElement;
            status.GetProperty("lastPass").GetProperty("trigger").GetString().Should().Be("manual",
                "ручная запись — последний проход (lastPass = LastOrDefault)");
        }
        finally
        {
            await SetModeAsync(client, "dryrun");
        }
    }

    private static async Task<List<JsonElement>> GetPassesAsync(HttpClient client)
    {
        var resp = await client.GetAsync("/api/admin/hygiene/history");
        resp.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(await resp.Content.ReadAsStringAsync()).RootElement;
        return body.GetProperty("passes").EnumerateArray().ToList();
    }

    // Дерево-кандидат CleanArtifacts: ветка с коммитом НЕ влита в main (без merge), дерево
    // содержит только артефакты из белого списка: backend/Proj/{bin,obj} — так их видит
    // InTreeDirs. Постарено MakeIdle ПОСЛЕ git-операций и создания артефактов.
    private async Task<string> AddUnmergedTreeWithArtifactsAsync(string name)
    {
        var path = Path.Combine(_factory.RepoRoot, "wt-" + name);
        Run(_factory.RepoRoot, "worktree", "add", "-b", "feat/" + name, path);
        File.WriteAllText(Path.Combine(path, name + ".txt"), "x");
        CommitOld(path, "коммит дерева " + name, 3);
        Directory.CreateDirectory(Path.Combine(path, "backend", "Proj", "bin"));
        Directory.CreateDirectory(Path.Combine(path, "backend", "Proj", "obj"));
        File.WriteAllText(Path.Combine(path, "backend", "Proj", "bin", "a.dll"), "x");
        File.WriteAllText(Path.Combine(path, "backend", "Proj", "obj", "a.cache"), "x");
        // LastActivityUtc меряет и mtime каталогов артефактов — постарить их тоже, иначе
        // гейт простоя отсекает дерево («правки моложе порога»)
        var stamp = DateTime.UtcNow.AddHours(-3);
        Directory.SetLastWriteTimeUtc(Path.Combine(path, "backend", "Proj", "bin"), stamp);
        Directory.SetLastWriteTimeUtc(Path.Combine(path, "backend", "Proj", "obj"), stamp);
        MakeIdle(path, _factory.RepoRoot);
        return path;
    }

    // Хвост R-S17-д, п.1: ручной план без белого списка (OnlyProjects пуст) — охват
    // «все проекты» (панель требует явного подтверждения перед чисткой), сужение
    // projectIds — охват «selected». Ручная чистка НЕ блокируется (вариант (б):
    // охват показан, а не отказан). Мутация «подменить kind в ответе» краснит
    // этот тест (проверено: kind=whitelist → «Expected all but whitelist»).
    [Fact]
    public async Task План_без_белого_списка_охватВсеПроекты_чисткаНеЗаблокирована()
    {
        var treeA = await AddMergedTreeAsync("scope");
        MakeIdle(treeA, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        // S17: PUT mode=on без белого списка — 409, поэтому On включается при списке,
        // а затем список убирается из конфига (путь «файл панели + позже убрали
        // OnlyProjects»): опции перечитываются на каждый запрос, Apply режим не понижает
        const string whitelistKey = "WorktreeCleanup:OnlyProjects:0";
        var whitelisted = _factory.Whitelist.Values[whitelistKey];
        await SetModeAsync(client, "on");
        // План строится из снимка: свежий скан при белом списке (проект-фикстура в него
        // попадает), затем список убираем — план по снятку охватит весь парк
        var scan = await PostJsonAsync(client, "/api/admin/hygiene/scan", new { });
        scan.EnsureSuccessStatusCode();
        _factory.Whitelist.Values.Remove(whitelistKey);
        try
        {
            var plan = await PostJsonAsync(client, "/api/admin/hygiene/plan", new { });
            plan.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = JsonDocument.Parse(await plan.Content.ReadAsStringAsync()).RootElement;
            var scope = body.GetProperty("scope");
            scope.GetProperty("kind").GetString().Should().Be("all",
                "OnlyProjects пуст — план покрывает весь парк");
            scope.GetProperty("projects").GetInt32().Should().BeGreaterThanOrEqualTo(1,
                "проект-фикстура — серверный проект (FilesOnServer, RootPath)");

            // Сужение projectIds — охват «selected»: число сверяется с фактическим
            // набором (S23, nit R-S17-пл) — "no-such-id" не совпал с проектом, охват 0
            var narrowed = await PostJsonAsync(client, "/api/admin/hygiene/plan",
                new { projectIds = new[] { "no-such-id" } });
            narrowed.StatusCode.Should().Be(HttpStatusCode.OK);
            var narrowedScope = JsonDocument.Parse(await narrowed.Content.ReadAsStringAsync()).RootElement
                .GetProperty("scope");
            narrowedScope.GetProperty("kind").GetString().Should().Be("selected");
            narrowedScope.GetProperty("projects").GetInt32().Should().Be(0,
                "id не совпал с серверным проектом — план ничего не покрывает");

            // Чистка без белого списка не блокируется (вариант (б)): план исполняется
            var planId = body.GetProperty("planId").GetString()!;
            var clean = await PostJsonAsync(client, "/api/admin/hygiene/clean", new { planId });
            clean.StatusCode.Should().Be(HttpStatusCode.OK);
        }
        finally
        {
            _factory.Whitelist.Values[whitelistKey] = whitelisted;
            await SetModeAsync(client, "dryrun");
        }
    }

    // Хвост R-S17-д, п.1: DescribePlanScope — охват «whitelist». Провязка
    // контроллера для всех видов одна (единственный вызов), а OnlyProjects
    // работающего хоста в рантайме не подменить, — белый список проверяется
    // на уровне сервиса. Пустой список — то же, что null: весь парк.
    // S23 (nit R-S17-пл): число сверяется с фактическим набором — считаются
    // реально существующие серверные проекты (FilesOnServer, RootPath); id,
    // не совпавшие с проектом, не считаются, «selected» — сужение поверх
    // белого списка. Шов ProjectsProvider подменяется на время теста и
    // восстанавливается: синглтон хоста не должен протечь в соседние тесты.
    [Fact]
    public void DescribePlanScope_белыйСписок_охватПоКонфигу()
    {
        var svc = _factory.Services.GetRequiredService<HygieneService>();
        var fixtureId = _factory.Whitelist.Values["WorktreeCleanup:OnlyProjects:0"]!;
        var prev = svc.ProjectsProvider;
        try
        {
            svc.ProjectsProvider = () =>
            [
                new Project { Id = fixtureId, Name = "Фикстура", RootPath = _factory.RepoRoot },
                new Project { Id = "device-1", Name = "Устройство", RootPath = "/device", DeviceId = "dev-1" },
            ];
            var wl = svc.DescribePlanScope(new HygieneOptions { OnlyProjects = new[] { fixtureId, "no-such" } }, null);
            wl.Kind.Should().Be("whitelist");
            wl.Projects.Should().Be(1, "белый список считается по реально существующим серверным проектам: no-such не считается");
            var selected = svc.DescribePlanScope(
                new HygieneOptions { OnlyProjects = new[] { fixtureId } }, new[] { fixtureId, "no-such" });
            selected.Kind.Should().Be("selected");
            selected.Projects.Should().Be(1, "selected — сужение поверх белого списка: no-such не считается");
            var outside = svc.DescribePlanScope(
                new HygieneOptions { OnlyProjects = new[] { "other" } }, new[] { fixtureId });
            outside.Projects.Should().Be(0, "id вне белого списка планом не покрыт");
            var all = svc.DescribePlanScope(new HygieneOptions { OnlyProjects = Array.Empty<string>() }, null);
            all.Kind.Should().Be("all", "пустой список — то же, что null: весь парк");
            all.Projects.Should().Be(1, "проект-устройство (DeviceId) — не серверный (G10)");
        }
        finally
        {
            svc.ProjectsProvider = prev;
        }
    }

    // Ревью 1ff65ada, п.1: связка «контроллер clean → yieldToHeavyBuilds: false»
    // (HygieneController.cs) не была покрыта — тест уровня исполнителя (c4 в
    // HygieneTriggersTests) остаётся зелёным без признака в контроллере. Здесь связка
    // проверяется целиком: гейт с занятыми слотами, POST clean обязан удалить объект
    // плана. Мутация «убрать yieldToHeavyBuilds: false в контроллере» краснит этот
    // тест: проход обрывается уступкой, removed[] пуст, дерево живо. Гейт исполнитель-
    // синглтон хоста подменяется на время теста и восстанавливается.
    [Fact]
    public async Task Clean_ПриЗанятомГейтеНеУступает_УдаляетОбъектПлана()
    {
        var tree = await AddMergedTreeAsync("noyield");
        MakeIdle(tree, _factory.RepoRoot);
        var client = _factory.CreateAuthenticatedClient();
        await SetModeAsync(client, "on");
        var (planId, paths) = await CreatePlanAsync(client);
        paths.Should().Contain(tree, "дерево — кандидат RemoveWorktree до подмены гейта");

        // Оба слота гейта исполнителя заняты: авто-проход здесь уступил бы
        var exec = _factory.Services.GetRequiredService<HygieneExecutor>();
        var prevGate = exec.Gate;
        var gate = new BuildConcurrencyGate(2);
        gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true }).Should().NotBeNull();
        gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true }).Should().NotBeNull();
        gate.Available.Should().Be(0);
        exec.Gate = gate;
        try
        {
            var clean = await PostJsonAsync(client, "/api/admin/hygiene/clean", new { planId });
            clean.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = JsonDocument.Parse(await clean.Content.ReadAsStringAsync()).RootElement;
            body.GetProperty("aborted").ValueKind.Should().Be(JsonValueKind.Null,
                "ручной проход не уступает тяжёлым сборкам");
            var removed = body.GetProperty("removed").EnumerateArray().Select(x => x.GetString()).ToList();
            removed.Should().Contain(tree, "объект плана удалён при занятом гейте");
            Directory.Exists(tree).Should().BeFalse("дерево реально снесено");
        }
        finally
        {
            exec.Gate = prevGate;
            await SetModeAsync(client, "dryrun");
        }
    }
}

// S12: режим и пауза переживают рестарт — PUT сначала атомарно пишет
// data/hygiene/settings.json, потом обновляет память; DELETE сбрасывает на конфиг;
// GET отдаёт источник режима/паузы и автора записи. Свой подкласс фабрики: хост
// класса пишет в свой TempDir, файл настроек не протекает в соседние классы.
[Trait("Category", "Host")]
public class HygieneControllerSettingsTests : IClassFixture<HygieneControllerSettingsTests.SettingsFactory>
{
    public sealed class SettingsFactory : TestWebApplicationFactory
    {
        public SettingsFactory() =>
            // S17: PUT mode=on разрешён только при непустом белом списке (план в этом
            // классе не составляется — достаточно любого id)
            ExtraConfig["WorktreeCleanup:OnlyProjects:0"] = "p-any";
    }

    private readonly SettingsFactory _factory;

    public HygieneControllerSettingsTests(SettingsFactory factory) => _factory = factory;

    private string SettingsPath => Path.Combine(_factory.TempDir, "hygiene", "settings.json");

    // c2: PUT on → режим из файла (modeSource=panel, файл записан); DELETE → 200,
    // режим из конфига, файла нет. Мутация «DELETE не удаляет файл» краснит этот тест.
    [Fact]
    public async Task Delete_СбрасываетРежимНаКонфиг_ФайлаНет()
    {
        var client = _factory.CreateAuthenticatedClient();
        var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on" });
        put.EnsureSuccessStatusCode();

        var get1 = await client.GetAsync("/api/admin/hygiene");
        get1.EnsureSuccessStatusCode();
        var body1 = JsonDocument.Parse(await get1.Content.ReadAsStringAsync()).RootElement;
        body1.GetProperty("mode").GetString().Should().Be("On");
        body1.GetProperty("modeSource").GetString().Should().Be("panel");
        File.Exists(SettingsPath).Should().BeTrue("PUT записывает файл настроек");

        var del = await client.DeleteAsync("/api/admin/hygiene/settings");
        del.StatusCode.Should().Be(HttpStatusCode.OK);
        var delBody = JsonDocument.Parse(await del.Content.ReadAsStringAsync()).RootElement;
        delBody.GetProperty("mode").GetString().Should().Be("DryRun", "после сброса действует режим конфига");

        var get2 = await client.GetAsync("/api/admin/hygiene");
        get2.EnsureSuccessStatusCode();
        var body2 = JsonDocument.Parse(await get2.Content.ReadAsStringAsync()).RootElement;
        body2.GetProperty("mode").GetString().Should().Be("DryRun");
        body2.GetProperty("modeSource").GetString().Should().Be("config");
        File.Exists(SettingsPath).Should().BeFalse("DELETE убирает файл настроек");
    }

    // GET дополнительно отдаёт configMode, modeSource, pauseSource, settingsUpdatedAt,
    // settingsUpdatedBy (S12). До PUT — источник конфиг, паузы нет; после PUT с паузой —
    // источник панель, автор — логин админа.
    [Fact]
    public async Task Get_ОтдаётПоляИсточникаРежимаИПаузы()
    {
        var client = _factory.CreateAuthenticatedClient();
        try
        {
            var get = await client.GetAsync("/api/admin/hygiene");
            get.EnsureSuccessStatusCode();
            var body = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;
            body.GetProperty("configMode").GetString().Should().Be("DryRun");
            body.GetProperty("modeSource").GetString().Should().Be("config");
            body.GetProperty("pauseSource").ValueKind.Should().Be(JsonValueKind.Null, "паузы нет");
            body.GetProperty("settingsUpdatedAt").ValueKind.Should().Be(JsonValueKind.Null, "файла нет");
            body.GetProperty("settingsUpdatedBy").ValueKind.Should().Be(JsonValueKind.Null);

            var pauseIso = DateTime.UtcNow.AddHours(2).ToString("o");
            var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings",
                new { mode = "on", pauseUntil = pauseIso });
            put.EnsureSuccessStatusCode();

            var get2 = await client.GetAsync("/api/admin/hygiene");
            get2.EnsureSuccessStatusCode();
            var body2 = JsonDocument.Parse(await get2.Content.ReadAsStringAsync()).RootElement;
            body2.GetProperty("modeSource").GetString().Should().Be("panel");
            body2.GetProperty("pauseSource").GetString().Should().Be("panel");
            body2.GetProperty("settingsUpdatedAt").ValueKind.Should().NotBe(JsonValueKind.Null);
            body2.GetProperty("settingsUpdatedBy").GetString().Should().Be(TestWebApplicationFactory.TestUsername,
                "автор записи — логин админа, выполнившего PUT");
        }
        finally
        {
            // Не протекать в соседние тесты класса: сброс на конфиг
            await client.DeleteAsync("/api/admin/hygiene/settings");
        }
    }
}

// S12 c5: сбой записи файла (по пути settings.json — КАТАЛОГ: атомарная запись
// File.Move об него падает) → PUT 500 settings_not_saved, память не изменилась
// (GET отдаёт режим конфига). Мутация «игнорировать сбой записи» краснит этот тест.
[Trait("Category", "Host")]
public class HygieneControllerSettingsSaveFailureTests : IClassFixture<HygieneControllerSettingsSaveFailureTests.BrokenFactory>
{
    public sealed class BrokenFactory : TestWebApplicationFactory
    {
        public BrokenFactory() =>
            // S17: белый список, чтобы PUT mode=on доходил до записи файла (гейт — раньше)
            ExtraConfig["WorktreeCleanup:OnlyProjects:0"] = "p-any";

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            Directory.CreateDirectory(Path.Combine(TempDir, "hygiene", "settings.json"));
        }
    }

    private readonly BrokenFactory _factory;

    public HygieneControllerSettingsSaveFailureTests(BrokenFactory factory) => _factory = factory;

    [Fact]
    public async Task СбойЗаписи_500_settings_not_saved_ПамятьНеИзменилась()
    {
        var client = _factory.CreateAuthenticatedClient();
        var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on" });
        put.StatusCode.Should().Be(HttpStatusCode.InternalServerError);
        JsonDocument.Parse(await put.Content.ReadAsStringAsync()).RootElement
            .GetProperty("error").GetString().Should().Be("settings_not_saved");

        var get = await client.GetAsync("/api/admin/hygiene");
        get.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("mode").GetString().Should().Be("DryRun", "память не изменилась — действует режим конфига");
        body.GetProperty("modeSource").GetString().Should().Be("config");
    }
}

// S4-д major 1: мастер-выключатель Enabled=false из конфига побеждает runtime-оверрайд:
// GET отдаёт enabled=false и mode=Off, clean отклонён по режиму — удалений 0.
// S17-d (R-S17 major 1, путь 2): PUT {"mode":"on"} при Enabled=false и пустом белом
// списке — 409 only_projects_required. Лазейка: раньше гейт смотрел только на Enabled,
// и PUT писал mode=On в settings.json; файл переживал рестарт, и позднее включение
// Enabled без списка давало On с пустым белым списком. Мутация «вернуть условие
// Enabled в гейт PUT» краснит этот тест; мутация «убрать гашение Enabled в Apply» —
// проверку mode=Off.
[Trait("Category", "Host")]
public class HygieneControllerEnabledOffTests : IClassFixture<HygieneControllerEnabledOffTests.EnabledOffFactory>
{
    public sealed class EnabledOffFactory : TestWebApplicationFactory
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            builder.ConfigureAppConfiguration((_, cfg) => cfg.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["WorktreeCleanup:Enabled"] = "false",
            }));
        }
    }

    private readonly EnabledOffFactory _factory;

    public HygieneControllerEnabledOffTests(EnabledOffFactory factory) => _factory = factory;

    [Fact]
    public async Task EnabledFalse_PUT_on_режимОстаётсяOff_clean409()
    {
        var client = _factory.CreateAuthenticatedClient();
        var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on" });
        put.StatusCode.Should().Be(HttpStatusCode.Conflict,
            "S17-d: гейт не зависит от Enabled — PUT mode=on при пустом белом списке отклоняется, " +
            "ловушка mode=On в settings.json не пишется");
        JsonDocument.Parse(await put.Content.ReadAsStringAsync()).RootElement
            .GetProperty("error").GetString().Should().Be("only_projects_required");

        var get = await client.GetAsync("/api/admin/hygiene");
        get.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("mode").GetString().Should().Be("Off");
        body.GetProperty("enabled").GetBoolean().Should().BeFalse();
        body.GetProperty("modeSource").GetString().Should().Be("disabled",
            "Enabled=false — источник режима «отключено» независимо от файла");

        // clean отклонён по режиму ДО занятия плана (planId фиктивный: отказ по режиму
        // план не сжигает) — удалений 0
        var clean = await client.PostAsJsonAsync("/api/admin/hygiene/clean", new { planId = "x" });
        clean.StatusCode.Should().Be(HttpStatusCode.Conflict);
        JsonDocument.Parse(await clean.Content.ReadAsStringAsync()).RootElement
            .GetProperty("error").GetString().Should().Be("mode_not_on");
    }
}

// S17 (c2/c3, инцидент 09.12.2026): PUT /settings mode=on — панель не включает снос
// по ВСЕМУ парку. Хост без белого списка: 409 only_projects_required, режим не меняется,
// файл настроек не пишется. Мутация «убрать гейт» краснит этот тест.
[Trait("Category", "Host")]
public class HygieneControllerOnlyProjectsGuardTests : IClassFixture<HygieneControllerOnlyProjectsGuardTests.NoWhitelistFactory>
{
    public sealed class NoWhitelistFactory : TestWebApplicationFactory { }

    private readonly NoWhitelistFactory _factory;

    public HygieneControllerOnlyProjectsGuardTests(NoWhitelistFactory factory) => _factory = factory;

    [Fact]
    public async Task Put_on_БезБелогоСписка_409_only_projects_required_РежимНеИзменён()
    {
        var client = _factory.CreateAuthenticatedClient();
        var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on" });
        put.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var body = JsonDocument.Parse(await put.Content.ReadAsStringAsync()).RootElement;
        body.GetProperty("error").GetString().Should().Be("only_projects_required");

        var get = await client.GetAsync("/api/admin/hygiene");
        get.EnsureSuccessStatusCode();
        var status = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;
        status.GetProperty("mode").GetString().Should().Be("DryRun",
            "режим остаётся конфигным: гейт отказал ДО записи файла настроек");
        status.GetProperty("modeSource").GetString().Should().Be("config");
    }
}

// S17 (c3, второй путь): хост С белым списком в конфиге — PUT mode=on проходит (200),
// режим из панели. Мутация «отказывать всегда, независимо от списка» краснит этот тест.
[Trait("Category", "Host")]
public class HygieneControllerOnlyProjectsGuardWithListTests : IClassFixture<HygieneControllerOnlyProjectsGuardWithListTests.WhitelistFactory>
{
    public sealed class WhitelistFactory : TestWebApplicationFactory
    {
        public WhitelistFactory() => ExtraConfig["WorktreeCleanup:OnlyProjects:0"] = "p-any";
    }

    private readonly WhitelistFactory _factory;

    public HygieneControllerOnlyProjectsGuardWithListTests(WhitelistFactory factory) => _factory = factory;

    [Fact]
    public async Task Put_on_СБелымСписком_200_РежимOn()
    {
        var client = _factory.CreateAuthenticatedClient();
        try
        {
            var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on" });
            put.EnsureSuccessStatusCode();

            var get = await client.GetAsync("/api/admin/hygiene");
            get.EnsureSuccessStatusCode();
            var status = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;
            status.GetProperty("mode").GetString().Should().Be("On");
            status.GetProperty("modeSource").GetString().Should().Be("panel");
        }
        finally
        {
            // Не протекать в соседние тесты класса: сброс на конфиг
            await client.DeleteAsync("/api/admin/hygiene/settings");
        }
    }
}

// S26: WorktreeCleanup:AllowAllProjects=true в конфиге — осознанное разрешение
// уборки по всем серверным проектам при пустом белом списке: PUT mode=on
// разрешён (200), POST /plan отдаёт охват «all» (панель показывает его и требует
// галку — без правок фронта). Состояние (c) — флаг false + пустой список → 409 —
// покрыто HygieneControllerOnlyProjectsGuardTests (дефолт конфига: флаг выключен).
// Мутация «выключить учёт флага в гейте PUT» краснит первый тест (409 вместо 200).
[Trait("Category", "Host")]
public class HygieneControllerAllowAllProjectsTests : IClassFixture<HygieneControllerAllowAllProjectsTests.AllowAllFactory>
{
    public sealed class AllowAllFactory : TestWebApplicationFactory
    {
        public AllowAllFactory() => ExtraConfig["WorktreeCleanup:AllowAllProjects"] = "true";
    }

    private readonly AllowAllFactory _factory;

    public HygieneControllerAllowAllProjectsTests(AllowAllFactory factory) => _factory = factory;

    [Fact]
    public async Task Put_on_СПорднымФлагом_200_РежимOn()
    {
        var client = _factory.CreateAuthenticatedClient();
        try
        {
            var put = await client.PutAsJsonAsync("/api/admin/hygiene/settings", new { mode = "on" });
            put.EnsureSuccessStatusCode();

            var get = await client.GetAsync("/api/admin/hygiene");
            get.EnsureSuccessStatusCode();
            var status = JsonDocument.Parse(await get.Content.ReadAsStringAsync()).RootElement;
            status.GetProperty("mode").GetString().Should().Be("On");
            status.GetProperty("modeSource").GetString().Should().Be("panel");
        }
        finally
        {
            // Не протекать в соседние тесты класса: сброс на конфиг
            await client.DeleteAsync("/api/admin/hygiene/settings");
        }
    }

    [Fact]
    public async Task План_ПустойСписокСФлагом_ОхватAll()
    {
        var client = _factory.CreateAuthenticatedClient();
        var plan = await client.PostAsJsonAsync("/api/admin/hygiene/plan", new { });
        plan.EnsureSuccessStatusCode();
        var body = JsonDocument.Parse(await plan.Content.ReadAsStringAsync()).RootElement;
        var scope = body.GetProperty("scope");
        scope.GetProperty("kind").GetString().Should().Be("all",
            "OnlyProjects пуст + AllowAllProjects: план покрывает весь парк — панель требует галку");
        // Сканов на этом хосте не было — снимок инвентаря отсутствует, план откатывается
        // к полному сбору (прежний путь). Мутация «брать снимок всегда» → NRE на null
        // и 500 вместо 200.
        body.GetProperty("source").GetString().Should().Be("collect",
            "снимка инвентаря нет — откат к полному обходу проектов");
    }
}
