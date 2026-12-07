using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// Эхо срока в ответах tasks_create/tasks_update (задача 30f6a219): CLI хода идёт по
// CCS_CHAT_TZ (например America/New_York), а срок сервер считает в User.TimeZone.
// dueLocal/remindLocal показывают фактический момент пояса пользователя и остаток времени —
// модель видит расхождение с намерением и правит срок. Заодно фиксирует новое поле timeZone
// в GET /api/auth/me — источник пояса для stdio-ветки tasks-server.
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class TasksToolsetDueEchoTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly HttpClient _client;
    private readonly TestWebApplicationFactory _factory;
    private readonly string _projectDir;

    public TasksToolsetDueEchoTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "due_echo_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private async Task<(string ProjectId, string SessionId)> CreateProjectWithSessionAsync()
    {
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = "DueEcho" + Guid.NewGuid().ToString("N")[..6], rootPath = _projectDir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        return (projectId, sessionId);
    }

    private async Task<(string Text, bool IsError)> CallToolAsync(string sessionId, string tool, object args)
    {
        var resp = await _client.AsCaller(sessionId).PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = args },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var result = body.GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        return (result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!, isError);
    }

    // Пояс тест-владельца: через UserStore, как фронт PUT /api/auth/timezone
    private async Task SetOwnerTzAsync(string tz)
    {
        var me = await _client.GetFromJsonAsync<JsonObject>("/api/auth/me");
        var userId = me!["userId"]!.GetValue<string>();
        userId.Should().NotBeNullOrEmpty("GET /api/auth/me обязан отдавать userId");

        using var scope = _factory.Services.CreateScope();
        scope.ServiceProvider.GetRequiredService<ClaudeHomeServer.Services.UserStore>()
            .SetTimeZone(userId, tz).Should().BeTrue("владелец тест-хоста обязан существовать");
        // Заодно: /me теперь отдаёт пояс — новое поле, источник пояса для stdio-ветки
        var after = await _client.GetFromJsonAsync<JsonObject>("/api/auth/me");
        after!["timeZone"]!.GetValue<string>().Should().Be(tz);
    }

    private static JsonObject Parse(string text) => JsonNode.Parse(text)!.AsObject();

    [Fact]
    public async Task Create_НесётЭхоВПоясеПользователя()
    {
        var (_, sessionId) = await CreateProjectWithSessionAsync();
        await SetOwnerTzAsync("Europe/Moscow");

        var (text, err) = await CallToolAsync(sessionId, "tasks_create",
            new { title = "С сроком", dueDate = "2026-12-31", dueTime = "18:00" });
        err.Should().BeFalse(text);

        var card = Parse(text);
        var dueLocal = card["dueLocal"]!.GetValue<string>();
        dueLocal.Should().StartWith("сработает 2026-12-31 18:00 Europe/Moscow — ");
        card["remindLocal"].Should().BeNull("напоминание не настроено — поля нет");
    }

    [Fact]
    public async Task Update_НесётЭхоНовогоСрока()
    {
        var (_, sessionId) = await CreateProjectWithSessionAsync();
        await SetOwnerTzAsync("Europe/Moscow");

        var (text, err) = await CallToolAsync(sessionId, "tasks_create",
            new { title = "Переносимый срок" });
        err.Should().BeFalse(text);
        var id = Parse(text)["id"]!.GetValue<string>();

        var (upText, upErr) = await CallToolAsync(sessionId, "tasks_update",
            new { id, dueDate = "2026-12-25", dueTime = "10:00", reminderMinutes = 60 });
        upErr.Should().BeFalse(upText);

        var card = Parse(upText);
        card["dueLocal"]!.GetValue<string>().Should().StartWith("сработает 2026-12-25 10:00 Europe/Moscow — ");
        card["remindLocal"]!.GetValue<string>().Should().StartWith("напоминание 2026-12-25 09:00 Europe/Moscow — ");
    }

    [Fact]
    public async Task Create_ПрошедшийСрок_Говорит_«УжеВПрошлом»()
    {
        var (_, sessionId) = await CreateProjectWithSessionAsync();
        await SetOwnerTzAsync("Europe/Moscow");

        // Дата в прошлом — из модели видно «уже в прошлом», а не молчаливое сохранение
        var (text, err) = await CallToolAsync(sessionId, "tasks_create",
            new { title = "В прошлое", dueDate = "2026-01-01", dueTime = "12:00" });
        err.Should().BeFalse(text);
        Parse(text)["dueLocal"]!.GetValue<string>()
            .Should().Contain("уже в прошлом", "сдвиг пояса виден без сравнения вручную");
    }

    [Fact]
    public async Task Create_БезСрока_БезЭха()
    {
        var (_, sessionId) = await CreateProjectWithSessionAsync();
        await SetOwnerTzAsync("Europe/Moscow");

        var (text, err) = await CallToolAsync(sessionId, "tasks_create",
            new { title = "Без срока" });
        err.Should().BeFalse(text);
        Parse(text)["dueLocal"].Should().BeNull("срока нет — эхо не едет");
    }

    // Пояс владельца null (не задан) → ResolveTimeZone → UTC: эхо показывает UTC честно
    [Fact]
    public async Task Create_БезПоясаВладельца_ЭхоВUTC()
    {
        var (_, sessionId) = await CreateProjectWithSessionAsync();

        var (text, err) = await CallToolAsync(sessionId, "tasks_create",
            new { title = "UTC-пояс", dueDate = "2026-12-31", dueTime = "12:00" });
        err.Should().BeFalse(text);
        Parse(text)["dueLocal"]!.GetValue<string>()
            .Should().StartWith("сработает 2026-12-31 12:00 UTC — ");
    }
}