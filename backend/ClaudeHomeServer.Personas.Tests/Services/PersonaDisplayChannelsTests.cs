using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Атрибуция уведомлений (SignalR-путь, эпик 95956633 шаг 2): NotificationService.Enrich
// берёт роль/аватар через PersonaDisplayResolver — тост, центр уведомлений и web-push
// показывают те же значения, что REST и Kestrel-MCP. Без хоста: широковещатель шлёт
// заглушка, стор и менеджер — настоящие на временном каталоге.
public class PersonaDisplayNotificationEnrichTests : IDisposable
{
    private const string Owner = "owner-1";
    private readonly string _tempDir;
    private readonly IConfiguration _config;
    private readonly PersonaManager _personas;
    private readonly NotificationService _sut;
    private readonly CapturingBroadcaster _broadcaster = new();

    public PersonaDisplayNotificationEnrichTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "psvc_enrich_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["PersonasPath"] = Path.Combine(_tempDir, "personas.json"),
            ["Ollama:Model"] = "",
        });
        _personas = new PersonaManager(_config);

        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var push = new PushService(_config, new PushSubscriptionStore(_config),
            new JwtService(_config, users, NullLogger<JwtService>.Instance), NullLogger<PushService>.Instance);
        var projects = new ProjectManager(_config, users, new AppSettingsService(_config));
        _sut = new NotificationService(
            new NotificationStore(_config, NullLogger<NotificationStore>.Instance),
            _broadcaster, push, _personas, projects,
            NullLogger<NotificationService>.Instance);
    }

    public void Dispose() => TestFs.DeleteDirectoryResilient(_tempDir);

    private sealed class CapturingBroadcaster : ISessionBroadcaster
    {
        public ServerMessage? Last { get; private set; }
        public Task ToSession(string sessionId, ServerMessage message) => Throw();
        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message) => Throw();
        public Task ToOwner(string ownerId, ServerMessage message) { Last = message; return Task.CompletedTask; }
        public Task ToProject(string projectId, ServerMessage message) => Throw();
        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) => Throw();
        private static Task Throw() => throw new NotSupportedException("В тесте шлётся только ToOwner");
    }

    [Fact]
    public async Task УнаследованнаяПерсона_АтрибуцияОтдаётОтображаемыеЗначения()
    {
        // Проекционная персона с specialty: волна 1 дала ей наследование обоих источников
        var persona = _personas.Create(Owner, "Майя", null, null, null, null, null,
            PersonaScope.Project, "p-1", null, null, true,
            specialty: PersonaSpecialty.Designer);

        await _sut.SendAsync(Owner, new CreateNotificationRequest
        {
            Kind = "claude",
            Title = "Новое сообщение",
            Body = "проверка",
            PersonaId = persona.Id,
        });

        var msg = _broadcaster.Last.Should().BeOfType<NotificationMessage>().Subject;
        msg.PersonaName.Should().Be("Майя", "имя денормализуется как есть");
        msg.PersonaRole.Should().Be("Дизайнер", "унаследованная роль — подпись специальности, как в REST");
        msg.PersonaColor.Should().Be("orange", "цвет роли из каталога");
        msg.PersonaHasAvatar.Should().BeFalse(
            "унаследованная картинка до хранилища специальностей — фолбэк «инициалы», фото нет");
    }

    [Fact]
    public async Task ЛичнаяПерсонаБезПризнака_АтрибуцияПрежняя()
    {
        var persona = _personas.Create(Owner, "Личная", "Свой автор", null, null, null, null,
            PersonaScope.Global, null, null, null, true);

        await _sut.SendAsync(Owner, new CreateNotificationRequest
        {
            Kind = "claude",
            Title = "Новое сообщение",
            Body = "проверка",
            PersonaId = persona.Id,
        });

        var msg = _broadcaster.Last.Should().BeOfType<NotificationMessage>().Subject;
        msg.PersonaRole.Should().Be("Свой автор", "запись без признака — собственные значения, поведение прежнее");
    }
}

// Kestrel-канал MCP (эпик 95956633, шаг 2): PersonasToolset читает PersonaManager мимо
// REST-контроллера, поэтому отображаемая проекция подключена у него отдельно — здесь
// доказывается согласованность с REST на настоящих ручках /mcp/personas/{sessionId}.
[Trait("Category", "Host")]
public class PersonaDisplayToolsetTests : IDisposable
{
    private readonly TestWebApplicationFactory _factory = new();

    public void Dispose() => _factory.Dispose();

    private async Task<(string ProjectId, string PersonaId, string SessionId)> ArrangeAsync(HttpClient client)
    {
        var project = await client.PostAsJsonAsync("/api/projects",
            new { name = "McpОтображение", createDirectory = true, rootPath = Path.Combine(_factory.TempDir, "mcp_root") });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var persona = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Майя",
            scope = "project",
            projectId,
            specialty = "designer",
            autoBindings = false,
        });
        persona.EnsureSuccessStatusCode();
        var personaId = JsonSerializer.Deserialize<JsonElement>(await persona.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var session = await client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        return (projectId, personaId, sessionId);
    }

    private async Task<JsonElement> CallAsync(string sessionId, string tool, object args)
    {
        var resp = await _factory.CreateAuthenticatedClient().PostAsync($"/mcp/personas/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = args },
            }), Encoding.UTF8, "application/json"));
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var text = body.GetProperty("result").GetProperty("content").EnumerateArray()
            .First().GetProperty("text").GetString()!;
        return JsonSerializer.Deserialize<JsonElement>(text);
    }

    [Fact]
    public async Task ToolsetListGet_ОтдаютОтображаемуюРольКакRest()
    {
        var client = _factory.CreateAuthenticatedClient();
        var (_, personaId, sessionId) = await ArrangeAsync(client);

        // personas_get
        var got = await CallAsync(sessionId, "personas_get", new { id = personaId });
        got.GetProperty("role").GetString().Should().Be("Дизайнер",
            "унаследованная роль в Kestrel-MCP — та же подпись специальности, что в REST");
        got.GetProperty("name").GetString().Should().Be("Майя", "name не подменяется");

        // personas_list scope=project
        var list = await CallAsync(sessionId, "personas_list", new { scope = "project" });
        var fromList = list.EnumerateArray()
            .Single(p => p.GetProperty("id").GetString() == personaId);
        fromList.GetProperty("role").GetString().Should().Be("Дизайнер");
    }
}