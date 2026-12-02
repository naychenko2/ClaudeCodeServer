using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// Условный GET списков, которые клиент перечитывает опросом (шаг L2 волны 2 «Ускорение списка
// чатов»): ETagJsonResult считает тег по готовому телу, совпавший If-None-Match даёт 304 с
// пустым телом, любое изменение видимого поля (включая updatedAt и закрепление) — новый тег и
// 200. Инварианты:
//  • 304 только при точном совпадении тега ТЕКУЩЕГО авторизованного ответа: тело per-owner
//    (UserId), ETag одного владельца не отдаёт данные и 304 другого;
//  • межпользовательского кэша нет: у участника общего проекта своё тело (видимость приватных),
//    свой тег; личное ViewFor между пользователями не кэшируется;
//  • любое изменение видимого поля (включая updatedAt и закрепление) меняет тег — устаревшее
//    тело клиент не получит.
[Trait("Category", "Host")]
public class ChatListConditionalGetTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory factory;

    public ChatListConditionalGetTests(TestWebApplicationFactory factory)
    {
        // Рубильник общих проектов нужен тесту участника общего проекта (SharedProjectsGate):
        // без него участнику общий проект закрыт (404 project_scope). Ставится до первого
        // билда хоста — образец HistoryReadAccessTests.
        factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
        this.factory = factory;
    }

    private HttpClient Client => factory.CreateAuthenticatedClient();
    // Второй владелец для изоляции per-owner: свой список, свой ETag.
    private HttpClient Second => factory.CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    private SessionManager Sessions => factory.Services.GetRequiredService<SessionManager>();
    private ProjectManager Projects => factory.Services.GetRequiredService<ProjectManager>();
    private UserStore Users => factory.Services.GetRequiredService<UserStore>();
    private TaskManager Tasks => factory.Services.GetRequiredService<TaskManager>();

    private string OwnerId => Users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
    private string SecondOwnerId => Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;

    private async Task<string> CreateChatAsync(string ownerId, string name)
        => (await Sessions.CreateChatAsync(ownerId, ClaudeMode.AcceptEdits, name: name)).Id;

    private static Task<HttpResponseMessage> GetChatsAsync(HttpClient client, string? ifNoneMatch = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "/api/chats");
        if (ifNoneMatch is not null) req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        return client.SendAsync(req);
    }

    private static Task<HttpResponseMessage> GetIndexAsync(HttpClient client, string? ifNoneMatch = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "/api/tasks/features/index");
        if (ifNoneMatch is not null) req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        return client.SendAsync(req);
    }

    // Чат проекта для проектного списка (ETagJsonResult там уже стоял — шаг его не меняет).
    private async Task<string> CreateProjectChatAsync(string projectId)
    {
        var resp = await Client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "auto" });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<string> CreateProjectAsync(string name)
    {
        var dir = Path.Combine(factory.TempDir, "chatcondget_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var resp = await Client.PostAsJsonAsync("/api/projects", new { name, rootPath = dir });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<string> CreateFeatureAsync(string title)
    {
        var resp = await Client.PostAsJsonAsync("/api/tasks", new { title, role = "feature" });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    // ── Глобальный список чатов (GET /api/chats) ─────────────────────────────────────────────

    [Fact]
    public async Task ГлобальныйСписок_ПовторныйНеизменныйОтвет_Дает304СПустымТелом()
    {
        await CreateChatAsync(OwnerId, "Л1: неизменный опрос");

        var first = await GetChatsAsync(Client);
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        var etag = first.Headers.ETag?.ToString();
        etag.Should().NotBeNullOrEmpty("ручка обязана отдавать ETag");
        first.Headers.CacheControl!.NoCache.Should().BeTrue("браузер обязан ревалидировать");
        first.Headers.CacheControl.Private.Should().BeTrue("ответ персональный — общему кэшу не отдавать");
        (await first.Content.ReadAsByteArrayAsync()).Should().NotBeEmpty();

        var second = await GetChatsAsync(Client, etag);
        second.StatusCode.Should().Be(HttpStatusCode.NotModified);
        (await second.Content.ReadAsStringAsync()).Should().BeEmpty("304 уходит без тела");

        // Слабая форма тега — так его присылает браузер после сжатия ответа.
        var weak = await GetChatsAsync(Client, "W/" + etag);
        weak.StatusCode.Should().Be(HttpStatusCode.NotModified);
    }

    [Fact]
    public async Task ГлобальныйСписок_ИзменениеЧата_Дает200ИНовыйETag()
    {
        var chatId = await CreateChatAsync(OwnerId, "Л1: изменение чата");
        var etag = (await GetChatsAsync(Client)).Headers.ETag!.ToString();

        // Закрепление меняет видимое поле списка (updatedAt у закрепления намеренно не движется —
        // тег обязан измениться всё равно: он считается по готовому телу).
        Sessions.SetPinned(chatId, true);

        var after = await GetChatsAsync(Client, etag);
        after.StatusCode.Should().Be(HttpStatusCode.OK, "список изменился — 304 дал бы клиенту устаревшие данные");
        after.Headers.ETag!.ToString().Should().NotBe(etag);
        var item = JsonSerializer.Deserialize<JsonElement>(await after.Content.ReadAsStringAsync())
            .EnumerateArray().First(s => s.GetProperty("id").GetString() == chatId);
        item.GetProperty("isPinned").GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task ГлобальныйСписок_ДвижениеUpdatedAt_МеняетТег()
    {
        var chatId = await CreateChatAsync(OwnerId, "Л1: движение updatedAt");
        var etag = (await GetChatsAsync(Client)).Headers.ETag!.ToString();

        // На updatedAt держатся непрочитанность и сортировка списка — движение обязано менять тег.
        Sessions.GetById(chatId)!.UpdatedAt = DateTime.UtcNow.AddMinutes(5);

        var after = await GetChatsAsync(Client, etag);
        after.StatusCode.Should().Be(HttpStatusCode.OK);
        after.Headers.ETag!.ToString().Should().NotBe(etag);
    }

    [Fact]
    public async Task ГлобальныйСписок_ETagОдногоВладельца_НеОтдаётДанныеДругого()
    {
        var ownerChat = await CreateChatAsync(OwnerId, "Л1: чат владельца");
        var secondChat = await CreateChatAsync(SecondOwnerId, "Л1: чат второго");
        var ownerEtag = (await GetChatsAsync(Client)).Headers.ETag!.ToString();

        // Чужой тег на своей ручке не даёт 304: тело per-owner, теги не совпадают.
        var asSecond = await GetChatsAsync(Second, ownerEtag);
        asSecond.StatusCode.Should().Be(HttpStatusCode.OK, "межпользовательского кэша нет — 304 не может отдать чужое тело");
        var ids = JsonSerializer.Deserialize<JsonElement>(await asSecond.Content.ReadAsStringAsync())
            .EnumerateArray().Select(s => s.GetProperty("id").GetString()).ToList();
        ids.Should().Contain(secondChat, "свой чат на месте");
        ids.Should().NotContain(ownerChat, "чужой чат не виден");
    }

    // ── Проектный список (GET /api/projects/{id}/sessions — ETag был до шага, не меняем) ─────

    [Fact]
    public async Task ПроектныйСписок_ТегУчастникаОтличаетсяОтТегаВладельца()
    {
        var projectId = await CreateProjectAsync("Л1: общий");
        // Чат создаётся ДО участников: в общем проекте без руководителя провижн ассистента
        // владельцу запрещён (W4-B1a), чат без собеседника не создаётся.
        var chatId = await CreateProjectChatAsync(projectId);
        Projects.SetMembers(projectId, [new ProjectMember { UserId = SecondOwnerId, Role = ProjectRole.Editor }]);
        // Рубильник инстанса стоит в конструкторе; per-user флаг общих проектов — участнику
        // (Resolve требует gate.IsOn у участника: ProjectAccessService.cs:30).
        Users.SetFeatureFlag(SecondOwnerId, FeatureFlagKeys.SharedProjects, true);

        var ownerResp = await Client.GetAsync($"/api/projects/{projectId}/sessions");
        ownerResp.EnsureSuccessStatusCode();
        var ownerEtag = ownerResp.Headers.ETag!.ToString();
        var memberResp = await Second.GetAsync($"/api/projects/{projectId}/sessions");
        memberResp.StatusCode.Should().Be(HttpStatusCode.OK,
            $"участник-редактор проходит [ProjectScope]: {await memberResp.Content.ReadAsStringAsync()}");
        var memberEtag = memberResp.Headers.ETag!.ToString();

        // Ревалидация участника независима от владельца: повтор с СОБСТВЕННЫМ тегом участника
        // даёт 304 по его телу; изменение общего чата инвалидирует тег участника так же, как
        // тег владельца. Совпадение тегов при совпадении тел (приватных чатов нет — тела
        // идентичны) законно: кэша нет, тег считается от фактического тела каждого ответа.
        var memberCond = await Second.GetAsync($"/api/projects/{projectId}/sessions");
        memberCond.StatusCode.Should().Be(HttpStatusCode.OK);
        memberCond.Headers.ETag!.ToString().Should().Be(memberEtag, "неизменный список — тот же тег");

        Sessions.GetById(chatId)!.UpdatedAt = DateTime.UtcNow.AddMinutes(5);
        var afterChange = await Second.GetAsync($"/api/projects/{projectId}/sessions");
        afterChange.StatusCode.Should().Be(HttpStatusCode.OK);
        afterChange.Headers.ETag!.ToString().Should().NotBe(memberEtag,
            "изменение чата меняет тело и тег участника — 304 не отдаёт устаревший список");
    }

    [Fact]
    public async Task ПроектныйСписок_ПостороннемуПроекта_404()
    {
        var projectId = await CreateProjectAsync("Л1: чужой проект");
        // Посторонний (не участник) — прежний отказ [ProjectScope]: 404 без тела списка,
        // ETag тут ни при чём.
        var resp = await Second.GetAsync($"/api/projects/{projectId}/sessions");
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // ── Индекс фич (GET /api/tasks/features/index) ───────────────────────────────────────────

    [Fact]
    public async Task ИндексФич_100СериализацийНеизменногоВхода_БайтВБайт_И304()
    {
        var epicId = await CreateFeatureAsync("Л1: фича стабильности индекса");

        // 100 повторных построений и сериализаций неизменного входа — тела обязаны совпасть
        // байт в байт (замер L2: профиль docs/research/chat-perf-wave2-l2-profile-2026-11.md),
        // одинаковое тело — одинаковый тег.
        byte[]? firstBody = null;
        string? firstEtag = null;
        for (var i = 0; i < 100; i++)
        {
            var resp = await GetIndexAsync(Client);
            resp.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = await resp.Content.ReadAsByteArrayAsync();
            if (firstBody is null)
            {
                firstBody = body;
                firstEtag = resp.Headers.ETag!.ToString();
                continue;
            }
            body.Should().BeEquivalentTo(firstBody,
                "повторная сериализация неизменного входа обязана быть побайтово стабильной");
            resp.Headers.ETag!.ToString().Should().Be(firstEtag, "одинаковое тело — одинаковый тег");
        }

        var cond = await GetIndexAsync(Client, firstEtag);
        cond.StatusCode.Should().Be(HttpStatusCode.NotModified);
        (await cond.Content.ReadAsStringAsync()).Should().BeEmpty();

        // Изменение задачи (заголовок эпика) меняет тело и тег — старое тело не переиспользуется.
        // Через API стора (Update), а не прямую запись поля: кэш байтов индекса (D2) держит
        // ключ по ContentRevision, а её поднимает мутация TaskManager — прямая запись поля,
        // минующая API, для кэша невидима и в продкоде отсутствует.
        Tasks.Update(epicId, new UpdateTaskRequest(Title: "Л1: фича стабильности индекса (переименована)"));

        var after = await GetIndexAsync(Client, firstEtag);
        after.StatusCode.Should().Be(HttpStatusCode.OK);
        after.Headers.ETag!.ToString().Should().NotBe(firstEtag);
        // Кириллица на wire экранируется (\u04xx) — текстовым Contain не найти, разбираем JSON.
        var title = JsonSerializer.Deserialize<JsonElement>(await after.Content.ReadAsStringAsync())
            .GetProperty("features").EnumerateArray().Single()
            .GetProperty("title").GetString();
        title.Should().Be("Л1: фича стабильности индекса (переименована)",
            "старое тело не переиспользуется: ответ с новым заголовком");
    }

    [Fact]
    public async Task ИндексФич_ETagОдногоВладельца_НеОтдаётДанныеДругого()
    {
        await CreateFeatureAsync("Л1: фича первого");
        var ownerEtag = (await GetIndexAsync(Client)).Headers.ETag!.ToString();

        // Второй владелец — фич нет, своё (пустое) тело, свой тег: чужой тег не даёт 304.
        var asSecond = await GetIndexAsync(Second, ownerEtag);
        asSecond.StatusCode.Should().Be(HttpStatusCode.OK);
        asSecond.Headers.ETag!.ToString().Should().NotBe(ownerEtag);
        var index = JsonSerializer.Deserialize<JsonElement>(await asSecond.Content.ReadAsStringAsync());
        index.GetProperty("features").EnumerateArray()
            .Select(f => f.GetProperty("title").GetString())
            .Should().NotContain("Л1: фича первого");
    }
}
