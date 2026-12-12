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
using Microsoft.Extensions.DependencyInjection;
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
    public async Task ФлагСнят_СвоиЗначения_АтрибуцияОтдаётИх()
    {
        // Кросс-канальный контракт «явное значение побеждает наследование» (доработка
        // шага 2, ревью карточки c3aa96b3): после явного действия человека (своя роль +
        // своя картинка, флаги сняты) атрибуция уведомления отдаёт СОБСТВЕННЫЕ значения —
        // не подпись специальности и не фолбэк «инициалы».
        var persona = _personas.Create(Owner, "Майя", null, null, null, null, null,
            PersonaScope.Project, "p-1", null, null, true,
            specialty: PersonaSpecialty.Designer);

        // Явное действие человека: своя роль + своя картинка, флаги наследования сняты
        _personas.Update(persona.Id, Owner, null, "Своя роль", null, null, null, null, null, null,
            null, null, null,
            inheritance: new PersonaInheritance { Role = false, Avatar = false });
        _personas.SetAvatarImage(persona.Id, Owner, "avatar-own.png");

        await _sut.SendAsync(Owner, new CreateNotificationRequest
        {
            Kind = "claude",
            Title = "Новое сообщение",
            Body = "проверка",
            PersonaId = persona.Id,
        });

        var msg = _broadcaster.Last.Should().BeOfType<NotificationMessage>().Subject;
        msg.PersonaName.Should().Be("Майя");
        msg.PersonaRole.Should().Be("Своя роль",
            "флаг снят — атрибуция отдаёт явное значение, а не «Дизайнер» из каталога");
        msg.PersonaHasAvatar.Should().BeTrue(
            "своя картинка (kind=image + файл) видна в атрибуции, не фолбэк «инициалы»");
    }

    [Fact]
    public async Task ЛичнаяПерсонаБезПризнака_АтрибуцияПрежняя()
    {
        var persona = _personas.Create(Owner, "Личная", "Свой автор", null, null, null, null,
            PersonaScope.Global, null, null, null, true);

        // Legacy-запись (признака нет): собственная картинка видна в атрибуции —
        // тот же контракт для записей без поля
        _personas.SetAvatarImage(persona.Id, Owner, "avatar-legacy.png");

        await _sut.SendAsync(Owner, new CreateNotificationRequest
        {
            Kind = "claude",
            Title = "Новое сообщение",
            Body = "проверка",
            PersonaId = persona.Id,
        });

        var msg = _broadcaster.Last.Should().BeOfType<NotificationMessage>().Subject;
        msg.PersonaRole.Should().Be("Свой автор", "запись без признака — собственные значения, поведение прежнее");
        msg.PersonaHasAvatar.Should().BeTrue("своя картинка legacy-записи видна в атрибуции");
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

    // asCaller — заголовок X-Caller-Session-Id (как у настоящего CLI-вызова из чата):
    // без него CallerSessionId неизвестен и рамка хода fail-closed Narrow — глобальные
    // персоны при ней закрыты DESIGN'ом тулсета, не темой этих тестов
    private async Task<JsonElement> CallAsync(string sessionId, string tool, object args, bool asCaller = false)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, $"/mcp/personas/{sessionId}")
        {
            Content = new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = args },
            }), Encoding.UTF8, "application/json"),
        };
        if (asCaller) request.Headers.TryAddWithoutValidation("X-Caller-Session-Id", sessionId);
        var resp = await _factory.CreateAuthenticatedClient().SendAsync(request);
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var text = body.GetProperty("result").GetProperty("content").EnumerateArray()
            .First().GetProperty("text").GetString()!;
        try
        {
            return JsonSerializer.Deserialize<JsonElement>(text);
        }
        catch (JsonException ex)
        {
            // Не-JSON ответ тулсета — это текстовый отказ (Deny): показываем его в падении
            throw new InvalidOperationException($"Тулсет {tool} вернул не JSON: {text}", ex);
        }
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

    private (string OwnerId, PersonaManager Personas) ArrangeOwner()
    {
        var ownerId = _factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        return (ownerId, _factory.Services.GetRequiredService<PersonaManager>());
    }

    [Fact]
    public async Task ToolsetGetList_ФлагСнят_ОтдаётСвоиЗначенияКакRest()
    {
        // Kestrel-MCP-половина контракта «явное значение побеждает наследование»
        // (доработка шага 2, ревью карточки c3aa96b3): после явного действия человека
        // (своя роль + своя картинка, флаги сняты) personas_get/personas_list отдают
        // те же собственные значения, что REST. Upload-пробу не дублирую — её пишет
        // параллельная доработка шага 1; здесь — get/list: avatar.kind=image и тот же
        // imageFile (симметрично для роли).
        var client = _factory.CreateAuthenticatedClient();
        var (_, personaId, sessionId) = await ArrangeAsync(client);
        var (ownerId, personas) = ArrangeOwner();

        personas.Update(personaId, ownerId, null, "Своя роль", null, null, null, null, null, null,
            null, null, null,
            inheritance: new PersonaInheritance { Role = false, Avatar = false });
        personas.SetAvatarImage(personaId, ownerId, "avatar-own.png");

        // Опорная точка REST: GET отдаёт свои значения
        var rest = await client.GetAsync($"/api/personas/{personaId}");
        rest.EnsureSuccessStatusCode();
        using var restDoc = JsonDocument.Parse(await rest.Content.ReadAsStringAsync());
        restDoc.RootElement.GetProperty("role").GetString().Should().Be("Своя роль");
        restDoc.RootElement.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be("avatar-own.png");

        // personas_get: то же, что REST
        var got = await CallAsync(sessionId, "personas_get", new { id = personaId });
        got.GetProperty("role").GetString().Should().Be("Своя роль",
            "флаг снят — MCP отдаёт явное значение, а не подпись специальности");
        got.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        got.GetProperty("avatar").GetProperty("imageFile").GetString().Should().Be("avatar-own.png");

        // personas_list scope=project: то же
        var list = await CallAsync(sessionId, "personas_list", new { scope = "project" });
        var fromList = list.EnumerateArray()
            .Single(p => p.GetProperty("id").GetString() == personaId);
        fromList.GetProperty("role").GetString().Should().Be("Своя роль");
        fromList.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        fromList.GetProperty("avatar").GetProperty("imageFile").GetString().Should().Be("avatar-own.png");
    }

    [Fact]
    public async Task ToolsetGetList_LegacyЗаписьБезПризнака_ОтдаётСвоиЗначения()
    {
        // Запись БЕЗ признака наследования (legacy): собственные роль и картинка
        // видны через Kestrel-MCP согласованно с REST — та же проба, что у контроллера
        var client = _factory.CreateAuthenticatedClient();
        var (_, _, sessionId) = await ArrangeAsync(client);
        var (ownerId, personas) = ArrangeOwner();

        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Личная",
            role = "Свой автор",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        var personaId = JsonSerializer.Deserialize<JsonElement>(await created.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        personas.SetAvatarImage(personaId, ownerId, "avatar-legacy.png");

        // Вызов из чата (заголовок вызывающей сессии): личная глобальная персона —
        // Wide-рамка, как у настоящего CLI-клиента
        var got = await CallAsync(sessionId, "personas_get", new { id = personaId }, asCaller: true);
        got.GetProperty("role").GetString().Should().Be("Свой автор");
        got.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        got.GetProperty("avatar").GetProperty("imageFile").GetString().Should().Be("avatar-legacy.png");

        var list = await CallAsync(sessionId, "personas_list", new { scope = "all" }, asCaller: true);
        var fromList = list.EnumerateArray()
            .Single(p => p.GetProperty("id").GetString() == personaId);
        fromList.GetProperty("role").GetString().Should().Be("Свой автор");
        fromList.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        fromList.GetProperty("avatar").GetProperty("imageFile").GetString().Should().Be("avatar-legacy.png");
    }
}