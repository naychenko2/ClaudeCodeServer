using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// GET /api/chats со scope (хвост «По проектам» в мобильном хабе «Чаты»):
//  • scope=all — все чаты владельца (проектные + внепроектные), владение проектного чата
//    резолвится через проект (GetAllOwnedVisibleBy, S2d-4a): чужой чат не виден ни при каком
//    scope, чужой приватный — тем более;
//  • scope=mine и без параметра — прежнее поведение: только чаты вне проекта;
//  • projectId/projectName на wire: у проектного чата заполнены, у внепроектного — полей нет
//    (MVC-опции пропускают null; projectName дописывает SessionJsonConverter на границе
//    сериализации). Потолок списка — в отдельном классе (ChatsListCapTests): фикстура класса
//    общая, и 501 чат теста потолка протёк бы в остальные проверки этого класса.
[Trait("Category", "Host")]
public class ChatsScopeListTests(TestWebApplicationFactory factory) : IClassFixture<TestWebApplicationFactory>
{
    private readonly HttpClient _client = factory.CreateAuthenticatedClient();

    private SessionManager Sessions => factory.Services.GetRequiredService<SessionManager>();
    private UserStore Users => factory.Services.GetRequiredService<UserStore>();
    private ProjectManager Projects => factory.Services.GetRequiredService<ProjectManager>();

    private string OwnerId => Users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
    private string SecondOwnerId => Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;

    private HttpClient SecondClient => factory.CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    private async Task<string> CreateChatAsync(string ownerId, string name)
        => (await Sessions.CreateChatAsync(ownerId, ClaudeMode.AcceptEdits, name: name)).Id;

    private async Task<string> CreateProjectAsync(HttpClient client, string name)
    {
        var dir = Path.Combine(factory.TempDir, "chatscope_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var resp = await client.PostAsJsonAsync("/api/projects", new { name, rootPath = dir });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<string> CreateProjectChatAsync(HttpClient client, string projectId)
    {
        var resp = await client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "auto" });
        resp.StatusCode.Should().Be(HttpStatusCode.Created);
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private Task<HttpResponseMessage> GetChatsAsync(HttpClient client, string? scope = null) =>
        client.GetAsync(scope is null ? "/api/chats" : $"/api/chats?scope={scope}");

    private static async Task<List<JsonElement>> Body(HttpResponseMessage resp) =>
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .EnumerateArray().ToList();

    [Fact]
    public async Task ScopeAll_VozvrashchaetProektnyeIVneproektnyeChatyVladelca_SProjectName()
    {
        var projectId = await CreateProjectAsync(_client, "Проект для scope=all");
        var projectChatId = await CreateProjectChatAsync(_client, projectId);
        var projectlessId = await CreateChatAsync(OwnerId, "Чат вне проекта");

        var resp = await GetChatsAsync(_client, "all");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Headers.Contains(ChatsController.ChatListTruncationHeader).Should().BeFalse(
            "список мал — признак обрезки не ставится");
        var body = await Body(resp);

        var projectChat = body.Should().ContainSingle(s => s.GetProperty("id").GetString() == projectChatId).Subject;
        projectChat.GetProperty("projectId").GetString().Should().Be(projectId);
        projectChat.GetProperty("projectName").GetString().Should().Be("Проект для scope=all",
            "имя проекта нужно фронту для группировки без второго запроса");

        var projectless = body.Should().ContainSingle(s => s.GetProperty("id").GetString() == projectlessId).Subject;
        projectless.GetProperty("projectId").ValueKind.Should().Be(JsonValueKind.Null,
            "у чата вне проекта projectId — null");
        projectless.TryGetProperty("projectName", out _).Should().BeFalse(
            "внепроектному чату имя проекта не принадлежит (конвертер пишет поле только при ProjectId)");
    }

    [Fact]
    public async Task BezScope_i_Mine_TolkoVneproektnyeChaty()
    {
        var projectId = await CreateProjectAsync(_client, "Проект для проверки mine");
        var projectChatId = await CreateProjectChatAsync(_client, projectId);
        var projectlessId = await CreateChatAsync(OwnerId, "Внепроектный для mine");

        foreach (var scope in new string?[] { null, "mine" })
        {
            var resp = await GetChatsAsync(_client, scope);
            resp.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = await Body(resp);
            var ids = body.Select(s => s.GetProperty("id").GetString()).ToList();
            ids.Should().Contain(projectlessId, $"scope={scope ?? "(нет)"}: свой чат на месте");
            ids.Should().NotContain(projectChatId, $"scope={scope ?? "(нет)"}: проектный чат не входит");
            body.Should().OnlyContain(s =>
                !s.EnumerateObject().Any(p => p.Name == "projectId" && p.Value.ValueKind != JsonValueKind.Null),
                "в выдаче mine нет ни одного проектного чата");
        }
    }

    [Fact]
    public async Task ChuzhoiChatNeVidenNiPriKakomScope()
    {
        var myProjectlessId = await CreateChatAsync(OwnerId, "Мой внепроектный");
        var myProjectId = await CreateProjectAsync(_client, "Мой проект");
        await CreateProjectChatAsync(_client, myProjectId);

        // Второй владелец: свой чат вне проекта и свой проектный чат.
        var secondProjectlessId = await CreateChatAsync(SecondOwnerId, "Чужой внепроектный");
        var secondProjectId = await CreateProjectAsync(SecondClient, "Чужой проект");
        var secondProjectChatId = await CreateProjectChatAsync(SecondClient, secondProjectId);

        foreach (var scope in new string?[] { null, "mine", "all" })
        {
            var resp = await GetChatsAsync(_client, scope);
            resp.StatusCode.Should().Be(HttpStatusCode.OK);
            var ids = (await Body(resp)).Select(s => s.GetProperty("id").GetString()).ToList();
            ids.Should().NotContain(secondProjectlessId, $"scope={scope ?? "(нет)"}: чужой чат не виден");
            ids.Should().NotContain(secondProjectChatId, $"scope={scope ?? "(нет)"}: чужой проектный чат не виден");
            ids.Should().Contain(myProjectlessId, "свои чаты на месте");
        }

        // Второй владелец видит только своё — его scope=all симметричен.
        var asSecond = await GetChatsAsync(SecondClient, "all");
        var secondIds = (await Body(asSecond)).Select(s => s.GetProperty("id").GetString()).ToList();
        secondIds.Should().Contain(secondProjectlessId).And.Contain(secondProjectChatId);
        secondIds.Should().NotContain(myProjectlessId, "чужой чат не виден и второму");
    }

    // Доработка по ревью 5c2dcf77: «чужой не виден» выше проверяет только чужого ВЛАДЕЛЬЦА —
    // его чаты отсекаются уже по ResolveOwnerId. Здесь второй срез той же утечки: проектный чат,
    // созданный ДРУГИМ АВТОРОМ в проекте владельца и помеченный приватным (PrivateToUserId —
    // участник). На GetAllOwnedBy (ChatsController.GetAll, scope=all) он проходит резолв
    // владельца и утечёт владельцу — отрезает только фильтр VisibleTo у GetAllOwnedVisibleBy
    // (SessionAccess.CanSee: приватный виден только автору, решение 28.10).
    // Сид через сервисы (CreateAsync с privateToUserId, как PrivateChatListVisibilityTests):
    // проверяется отбор списка, а не доступ участника к проекту — рубильник SharedProjects
    // хосту не нужен, членство оформляется прямой записью ACL.
    [Fact]
    public async Task ChuzhoiPrivatnyProektnyChatNeVidenVladelcuPriScopeAll()
    {
        var projectId = await CreateProjectAsync(_client, "Проект с приватным чатом участника");
        Projects.SetMembers(projectId,
            [new ProjectMember { UserId = SecondOwnerId, Role = ProjectRole.Editor, AddedBy = OwnerId }]);
        var privateChat = await Sessions.CreateAsync(projectId, ClaudeMode.Auto,
            name: "Приватный чат участника", createdByUserId: SecondOwnerId, privateToUserId: SecondOwnerId);
        var openChat = await Sessions.CreateAsync(projectId, ClaudeMode.Auto,
            name: "Общий чат участника", createdByUserId: SecondOwnerId);

        var resp = await GetChatsAsync(_client, "all");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var ids = (await Body(resp)).Select(s => s.GetProperty("id").GetString()).ToList();
        ids.Should().NotContain(privateChat.Id,
            "приватный чат участника владельцу проекта не виден ни при каком scope (S2d-4a)");
        ids.Should().Contain(openChat.Id,
            "контроль: общий чат участника владельцу виден — тест различает приватность, а не пустой список");
    }

    [Fact]
    public async Task NedopustimyyScope_400()
    {
        var resp = await GetChatsAsync(_client, "bogus");
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("code").GetString().Should().Be("bad_scope");
    }
}

// Потолок списка (ListCap): отдельный класс — фикстура IClassFixture общая для класса, и
// 501 чат этого теста не должен протекать в проверки scope-семантики (ChatsScopeListTests).
[Trait("Category", "Host")]
public class ChatsListCapTests(TestWebApplicationFactory factory) : IClassFixture<TestWebApplicationFactory>
{
    private readonly HttpClient _client = factory.CreateAuthenticatedClient();
    private SessionManager Sessions => factory.Services.GetRequiredService<SessionManager>();
    private UserStore Users => factory.Services.GetRequiredService<UserStore>();
    private string OwnerId => Users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    [Fact]
    public async Task SpisokObrezaetsyaPoPotolku_SPrikaznomObrezki()
    {
        // Потолок + один чат сверх: ListCap+1 внепроектных чатов владельца.
        for (var i = 0; i < ChatsController.ListCap + 1; i++)
            await Sessions.CreateChatAsync(OwnerId, ClaudeMode.AcceptEdits, name: $"Потолочный {i:D4}");

        var resp = await _client.GetAsync("/api/chats?scope=all");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Headers.TryGetValues(ChatsController.ChatListTruncationHeader, out var values).Should().BeTrue(
            "список переполнен — признак обрезки обязана быть");
        values.Should().Equal("true");
        JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .EnumerateArray().Count().Should().Be(ChatsController.ListCap,
            "отдан ровно потолок, хвост обрезан");

        // Тот же потолок действует и для mine: список неограниченным не остаётся ни при каком scope.
        var mine = await _client.GetAsync("/api/chats?scope=mine");
        mine.Headers.TryGetValues(ChatsController.ChatListTruncationHeader, out var mineValues).Should().BeTrue();
        mineValues.Should().Equal("true");
        JsonSerializer.Deserialize<JsonElement>(await mine.Content.ReadAsStringAsync())
            .EnumerateArray().Count().Should().Be(ChatsController.ListCap);
    }
}
