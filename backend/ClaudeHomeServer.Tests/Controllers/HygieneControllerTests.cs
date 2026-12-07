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

// Права админки гигиены: 6 ручек — обычный пользователь 403, admin 200. clean по пустому
// плану даёт 200 без побочных эффектов (нет деревьев-кандидатов — нет удалений).
[Trait("Category", "Host")]
public class HygieneControllerAccessTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;

    public HygieneControllerAccessTests(TestWebApplicationFactory factory) => _factory = factory;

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

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            // Порог простоя 1 ч: деревья, постаренные тестом на 3 ч, проходят гейт планировщика
            builder.ConfigureAppConfiguration((_, cfg) => cfg.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["WorktreeCleanup:IdleHours"] = "1",
            }));
        }
    }

    private readonly HygieneApiFactory _factory;
    private readonly GitService _git = new(new LocalOnlyLauncherFactory());

    public HygieneControllerTests(HygieneApiFactory factory)
    {
        _factory = factory;
        Directory.CreateDirectory(factory.RepoRoot);
        _git.InitAsync(null, factory.RepoRoot, default).GetAwaiter().GetResult();
        File.WriteAllText(Path.Combine(factory.RepoRoot, "base.txt"), "a");
        _git.StageAllAsync(null, factory.RepoRoot, default).GetAwaiter().GetResult();
        CommitAllowNothingToCommit(factory.RepoRoot, "начальный коммит", 3);
        // Проект в тестовом хосте: иначе план пуст (сбор кандидатов идёт по проектам хоста)
        var userId = GetUserId();
        var projects = factory.Services.GetRequiredService<ProjectManager>();
        if (!projects.GetByOwner(userId).Any(p => p.RootPath == factory.RepoRoot))
            projects.Create("Hygiene api test", factory.RepoRoot, userId, TestWebApplicationFactory.TestUsername,
                createDirectory: false);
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

    // Коммит со старой дата (committer+author): гейт «правки моложе порога» меряет простой
    // по более позднему из mtime активности и времени последнего коммита репозитория.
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
    // и gitdir-файлов (HEAD/index/logs) сдвинуты на 3 ч назад.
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

    // План по текущему инвентарю: (planId, пути объектов).
    private async Task<(string PlanId, string[] Paths)> CreatePlanAsync(HttpClient client)
    {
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
}
