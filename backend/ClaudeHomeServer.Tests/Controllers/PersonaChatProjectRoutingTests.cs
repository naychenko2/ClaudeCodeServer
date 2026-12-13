using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// И-6 на общей двери «новый чат»: POST /api/chats — фабрика чата ВНЕ проекта, но с personaId
/// в теле. Проектная персона, созданная через неё, молча получала ProjectId = null и теряла
/// проектный контекст: системный промпт и права проекта, граф кода (BuildCodeGraphContext
/// требует projectId), tests/dev. Дефект поймал пилот ревью 11.12.2026: восемь чатов Ильи и
/// Ники родились вне проекта, и codegraph не доехал ни в один — хотя профиль local-qwen и
/// KeepMcpTools его разрешают. Теперь фабрика маршрутизирует проектную персону в её проект
/// (как CreatePersonaChatAsync), а глобальная персона по-прежнему получает чат вне проекта.
/// </summary>
[Trait("Category", "Host")]
public class PersonaChatProjectRoutingTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;

    public PersonaChatProjectRoutingTests(TestWebApplicationFactory factory) => _factory = factory;

    private HttpClient Client() => _factory.CreateAuthenticatedClient();

    private Session Stored(string sessionId) =>
        _factory.Services.GetRequiredService<SessionManager>().GetById(sessionId)!;

    private static string IdOf(string json) =>
        JsonSerializer.Deserialize<JsonElement>(json).GetProperty("id").GetString()!;

    /// <summary>Личный проект владельца + проектная персона этого проекта.</summary>
    private async Task<(HttpClient Client, string ProjectId, string PersonaId)> ProjectWithPersonaAsync()
    {
        var client = Client();
        var dir = Path.Combine(_factory.TempDir, "route_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);

        var project = await client.PostAsJsonAsync("/api/projects",
            new { name = "Маршрут-" + Guid.NewGuid().ToString("N")[..6], rootPath = dir });
        project.EnsureSuccessStatusCode();
        var projectId = IdOf(await project.Content.ReadAsStringAsync());

        var persona = await client.PostAsJsonAsync("/api/personas",
            new { name = "Илья-" + Guid.NewGuid().ToString("N")[..6], scope = "project", projectId });
        persona.EnsureSuccessStatusCode();
        var personaId = IdOf(await persona.Content.ReadAsStringAsync());
        return (client, projectId, personaId);
    }

    [Fact]
    public async Task ПроектнаяПерсона_ЧерезPOSTchats_ПопадаетВСвойПроект()
    {
        var (client, projectId, personaId) = await ProjectWithPersonaAsync();

        var r = await client.PostAsJsonAsync("/api/chats", new { mode = "auto", personaId });

        r.StatusCode.Should().Be(HttpStatusCode.Created);
        var chatId = IdOf(await r.Content.ReadAsStringAsync());
        Stored(chatId).ProjectId.Should().Be(projectId,
            "проектная персона не создаёт чат вне своего проекта (И-6): без ProjectId ход теряет "
            + "промпт проекта, его права и проектные серверы MCP");
    }

    [Fact]
    public async Task ПроектнаяПерсона_ЧерезPOSTchats_ГрафКодаДоступенХоду()
    {
        var (client, _, personaId) = await ProjectWithPersonaAsync();

        var created = await client.PostAsJsonAsync("/api/chats", new { mode = "auto", personaId });
        created.EnsureSuccessStatusCode();
        var sessionId = IdOf(await created.Content.ReadAsStringAsync());

        // Тем же путём, что в конфиге хода: ClaudeSession кладёт X-Caller-Session-Id,
        // тулсет резолвит по нему сессию-вызывателя и её проект.
        client.DefaultRequestHeaders.Add("X-Caller-Session-Id", sessionId);
        var list = await client.PostAsJsonAsync($"/mcp/codegraph/{sessionId}",
            new { jsonrpc = "2.0", id = 1, method = "tools/list" });
        list.EnsureSuccessStatusCode();
        var doc = JsonSerializer.Deserialize<JsonElement>(await list.Content.ReadAsStringAsync());
        var tools = doc.GetProperty("result").GetProperty("tools").EnumerateArray()
            .Select(t => t.GetProperty("name").GetString()!).ToList();

        tools.Should().Contain("codegraph_find",
            "чат проектной персоны живёт в проекте — граф кода должен резолвиться, "
            + "а не отвечать «граф доступен только в чате проекта»");
    }

    [Fact]
    public async Task ГлобальнаяПерсона_ЧерезPOSTchats_ОстаётсяВнеПроекта()
    {
        var client = Client();
        var persona = await client.PostAsJsonAsync("/api/personas",
            new { name = "Глобальная-" + Guid.NewGuid().ToString("N")[..6], scope = "global" });
        persona.EnsureSuccessStatusCode();
        var personaId = IdOf(await persona.Content.ReadAsStringAsync());

        var r = await client.PostAsJsonAsync("/api/chats", new { mode = "auto", personaId });

        r.StatusCode.Should().Be(HttpStatusCode.Created, "поведение глобальной персоны не менялось");
        var chatId = IdOf(await r.Content.ReadAsStringAsync());
        Stored(chatId).ProjectId.Should().BeNull("у глобальной персоны нет своего проекта");
    }
}
