using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Б3: быстрый проход знакомства проекта «под ключ» (POST /api/projects/{id}/intro/quick).
/// Руководитель без модели, каркас через ProjectPresetService, финализация через общий метод Б2
/// (PersonasCrudService.FinalizeOnboardingAsync), идемпотентность под ProjectIntroLocks:
/// два параллельных quick → одна персона, второй 409. Провижн не на GET.
/// </summary>
[Trait("Category", "Host")]
public class ProjectQuickIntroTests(ProjectQuickIntroTests.Host host)
    : IClassFixture<ProjectQuickIntroTests.Host>
{
    // Заглушка устройства для локального пути создания: устройство с exec — проект-локальный
    // (каркас к нему неприменим: файлы на устройстве). Как в ProjectIntroControllerTests.
    private sealed class FakeDeviceExec : IDeviceExecChannel
    {
        public DeviceExecStatus? GetStatus(string ownerId, string deviceId) =>
            deviceId == "dev-exec"
                ? new DeviceExecStatus("dev-exec", "home", true, "linux-x64",
                    "1.0.0", "2.0.0", "2.0.0", [DeviceCapabilities.Exec], true, null)
                : null;

        public Task<IDeviceExecStream> OpenAsync(string ownerId, string deviceId, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    public sealed class Host : TestWebApplicationFactory
    {
        public Host()
        {
            ExtraServices = s => s.AddSingleton<IDeviceExecChannel>(new FakeDeviceExec());
        }
    }

    private HttpClient Owner() => host.CreateAuthenticatedClient();

    private async Task<string> CreateServerProjectAsync(HttpClient client, string name = "Быстрый")
    {
        var dir = Path.Combine(host.TempDir, "quick_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var response = await client.PostAsJsonAsync("/api/projects", new { name, rootPath = dir });
        response.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<JsonElement> GetProjectAsync(HttpClient client, string id) =>
        JsonSerializer.Deserialize<JsonElement>(
            await (await client.GetAsync($"/api/projects/{id}")).Content.ReadAsStringAsync());

    private async Task<int> CountProjectPersonasAsync(HttpClient client, string projectId)
    {
        var list = JsonSerializer.Deserialize<JsonElement>(
            await (await client.GetAsync($"/api/personas?scope=project&projectId={projectId}"))
                .Content.ReadAsStringAsync());
        return list.EnumerateArray().Count();
    }

    // c1: серверный проект quick {dev} → руководитель создан, presetKey='dev', introState='done',
    // introCompletedVia='quick', OnboardingSessionId=null; повтор → 409 (ярык стора IntroState=done).
    [Fact]
    public async Task Quick_ServerProject_LeaderAndPreset_IntroDone_Repeat409()
    {
        var owner = Owner();
        var id = await CreateServerProjectAsync(owner);

        var response = await owner.PostAsJsonAsync($"/api/projects/{id}/intro/quick",
            new { presetKey = "dev" });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        var leadId = body.GetProperty("leadPersonaId").GetString()!;
        leadId.Should().NotBeNullOrEmpty("быстрый проход создаёт руководителя без модели");
        body.GetProperty("preset").ValueKind.Should().Be(JsonValueKind.Object,
            "dev — настоящий пресет: вызван ProjectPresetService.Apply с отчётом created/skipped");

        var project = await GetProjectAsync(owner, id);
        project.GetProperty("presetKey").GetString().Should().Be("dev");
        project.GetProperty("introState").GetString().Should().Be("done");
        project.GetProperty("introCompletedVia").GetString().Should().Be("quick");
        project.GetProperty("onboardingSessionId").ValueKind.Should().Be(JsonValueKind.Null,
            "интервью не было — чистить нечего, ссылка отсутствует");
        project.GetProperty("defaultPersonaId").GetString().Should().Be(leadId);

        (await CountProjectPersonasAsync(owner, id)).Should().Be(1,
            "быстрый проход создаёт ровно одного руководителя");

        // Повтор → 409: IntroState=done — ярык стора, что быстрый проход уже прошёл
        (await owner.PostAsJsonAsync($"/api/projects/{id}/intro/quick", new { presetKey = "dev" }))
            .StatusCode.Should().Be(HttpStatusCode.Conflict);
    }

    // c2: локальный проект quick {dev} → 200, presetKey='none', каркас НЕ применён: Apply не
    // вызывается (единственная точка Б1 ProjectCapabilities.InitialPresetKey → None), папок
    // пресета на диске 0, отчёт preset=null.
    [Fact]
    public async Task Quick_LocalProject_PresetNone_NoFoldersOnDisk()
    {
        var owner = Owner();
        // rootPath — серверная temp-папка: у локального проекта она «на устройстве», но сервер
        // в неё не пишет (каркас неприменим), поэтому папка обязана остаться пустой.
        var dir = Path.Combine(host.TempDir, "quick-local-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var created = await owner.PostAsJsonAsync("/api/projects",
            new { name = "Локальный быстрый", rootPath = dir, deviceId = "dev-exec" });
        created.StatusCode.Should().Be(HttpStatusCode.Created);
        var id = JsonSerializer.Deserialize<JsonElement>(await created.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var quick = await owner.PostAsJsonAsync($"/api/projects/{id}/intro/quick",
            new { presetKey = "dev" });
        quick.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await quick.Content.ReadAsStringAsync());
        body.GetProperty("preset").ValueKind.Should().Be(JsonValueKind.Null,
            "каркас неприменим локальному проекту — Apply не вызван, отчёта нет");

        var project = await GetProjectAsync(owner, id);
        project.GetProperty("presetKey").GetString().Should().Be("none");
        project.GetProperty("introState").GetString().Should().Be("done");
        project.GetProperty("introCompletedVia").GetString().Should().Be("quick");

        // Папок и файлов пресета на диске 0: сервер к папке локального проекта не обращался
        Directory.GetDirectories(dir).Should().BeEmpty("каркас к локальному проекту не применён");
        Directory.GetFiles(dir).Should().BeEmpty("каркас к локальному проекту не применён");
    }

    // c2: leadPersonaId не из команды проекта → 400 (руководителем — только персона этого проекта).
    [Fact]
    public async Task Quick_LeadPersonaIdForeignTeam_400()
    {
        var owner = Owner();
        var projectA = await CreateServerProjectAsync(owner, "A");
        var projectB = await CreateServerProjectAsync(owner, "B");

        // Руководитель проекта B (создан быстрым проходом на B)
        var quickB = await owner.PostAsJsonAsync($"/api/projects/{projectB}/intro/quick",
            new { presetKey = "none" });
        quickB.StatusCode.Should().Be(HttpStatusCode.OK);
        var leadB = JsonSerializer.Deserialize<JsonElement>(await quickB.Content.ReadAsStringAsync())
            .GetProperty("leadPersonaId").GetString()!;

        // quick на проект A с руководителем чужого проекта B → 400 (не из команды A)
        (await owner.PostAsJsonAsync($"/api/projects/{projectA}/intro/quick",
            new { leadPersonaId = leadB, presetKey = "none" }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // c3: два параллельных quick (Barrier выпускает одновременно) → ровно одна персона,
    // ответы 200 и 409. Мутация «снять ProjectIntroLocks в quick» → краснеет здесь: без замка
    // оба проходят проверку IntroState=null и создают по персоне.
    [Fact]
    public async Task Quick_TwoParallel_OnePersona_200And409()
    {
        var owner = Owner();
        var id = await CreateServerProjectAsync(owner);

        // Задачи создаются через Task.Run СНАЧАЛА (массив материализуется до SignalAndWait) —
        // тот же приём, что в гонке /preset (Б1): блокирующий Barrier внутри ленивой проекции
        // Select заблокировал бы создание остальных задач.
        using var barrier = new Barrier(2);
        var tasks = Enumerable.Range(0, 2).Select(_ => Task.Run(async () =>
        {
            barrier.SignalAndWait();
            return await owner.PostAsJsonAsync($"/api/projects/{id}/intro/quick",
                new { presetKey = "dev" });
        })).ToArray();
        var responses = await Task.WhenAll(tasks);

        responses.Count(r => r.StatusCode == HttpStatusCode.OK).Should().Be(1,
            "замок выпускает по одному: второй получает 409 по текущему состоянию");
        responses.Count(r => r.StatusCode == HttpStatusCode.Conflict).Should().Be(1);
        (await CountProjectPersonasAsync(owner, id)).Should().Be(1,
            "два параллельных quick — одна персона: проверка-и-запись под ProjectIntroLocks");
    }

    // c4: GET /api/projects/{id} и GET /api/auth/me на проекте без руководителя — число персон
    // не меняется (инвариант «провижн не на GET»: руководитель создаётся только POST /intro/quick).
    [Fact]
    public async Task Get_NoProvisioning_PersonaCountUnchanged()
    {
        var owner = Owner();
        var id = await CreateServerProjectAsync(owner);

        var before = await CountProjectPersonasAsync(owner, id);
        (await owner.GetAsync($"/api/projects/{id}")).EnsureSuccessStatusCode();
        (await owner.GetAsync("/api/auth/me")).EnsureSuccessStatusCode();
        var after = await CountProjectPersonasAsync(owner, id);

        before.Should().Be(0, "у нового проекта нет персон");
        after.Should().Be(before, "GET — чтение: провижн руководителя на чтении не запускается");
    }
}