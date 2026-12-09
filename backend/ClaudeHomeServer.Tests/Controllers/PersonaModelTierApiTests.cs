using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// Persona.ModelTier — живое поле цепочки уровней резолва (решение 09.12.2026: решение
// 15.08.2026 «вывести из цепочки» отменено). PUT /api/personas и MCP personas_update:
// значение сохраняется в стор, без поля — не меняется, "" — сброс в null, мусор — 400.
[Trait("Category", "Host")]
public class PersonaModelTierApiTests : IClassFixture<PersonaModelTierApiTests.Hosts>
{
    // Хост на класс: конфигурация одна (храповик HostPerClassRatchet), каждый тест
    // заводит свою персону и проект сам — пересечений между тестами нет
    public sealed class Hosts : TestWebApplicationFactory
    {
    }

    private readonly Hosts _factory;
    private readonly HttpClient _client;

    public PersonaModelTierApiTests(Hosts hosts)
    {
        _factory = hosts;
        _client = _factory.CreateAuthenticatedClient();
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();

    private async Task<string> CreateAsync(object body)
    {
        var resp = await _client.PostAsJsonAsync("/api/personas", body);
        resp.EnsureSuccessStatusCode();
        return (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
    }

    private async Task<HttpResponseMessage> PutAsync(string id, object body) =>
        await _client.PutAsJsonAsync($"/api/personas/{id}", body);

    // --- REST: PUT /api/personas/{id} ---

    [Fact]
    public async Task Update_ModelTierWeak_СохраняетсяВСторе()
    {
        var id = await CreateAsync(new { name = "Денис" });

        var resp = await PutAsync(id, new { modelTier = "weak" });
        resp.EnsureSuccessStatusCode();

        Personas.Get(id, OwnerId)!.ModelTier.Should().Be(ModelTier.Weak);
        // Поле доходит до ответа GET
        var fresh = await _client.GetFromJsonAsync<JsonElement>($"/api/personas/{id}");
        fresh.GetProperty("modelTier").GetString().Should().Be("weak");
    }

    [Fact]
    public async Task Update_БезПоляModelTier_ЗначениеНеМеняет()
    {
        var id = await CreateAsync(new { name = "Денис", modelTier = "weak" });

        var resp = await PutAsync(id, new { role = "Backend" });
        resp.EnsureSuccessStatusCode();

        Personas.Get(id, OwnerId)!.ModelTier.Should().Be(ModelTier.Weak);
    }

    [Fact]
    public async Task Update_ПустаяСтрока_СбрасываетВNull()
    {
        var id = await CreateAsync(new { name = "Денис", modelTier = "strong" });

        var resp = await PutAsync(id, new { modelTier = "" });
        resp.EnsureSuccessStatusCode();

        Personas.Get(id, OwnerId)!.ModelTier.Should().BeNull();
    }

    [Fact]
    public async Task Update_Мусор_Отказ400()
    {
        var id = await CreateAsync(new { name = "Денис" });

        var resp = await PutAsync(id, new { modelTier = "сверхмощный" });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // --- MCP: personas_update (тот же PersonasCrudService, что у REST) ---

    private async Task<string> ProjectChatAsync()
    {
        var project = await _client.PostAsJsonAsync("/api/projects", new { name = $"pt-{Guid.NewGuid():N}" });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        return (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
    }

    // arguments — полная модель вызова, включая id персоны
    private async Task<JsonElement> McpUpdateAsync(string sessionId, object arguments)
    {
        var resp = await _client.AsCaller(sessionId).PostAsJsonAsync($"/mcp/personas/{sessionId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new { name = "personas_update", arguments },
        });
        resp.EnsureSuccessStatusCode();
        return (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("result");
    }

    private static bool IsError(JsonElement r) => r.TryGetProperty("isError", out var e) && e.GetBoolean();

    [Fact]
    public async Task Mcp_Update_ModelTierWeak_СохраняетсяВСторе()
    {
        var sessionId = await ProjectChatAsync();
        var id = await CreateAsync(new { name = "Денис" });

        var result = await McpUpdateAsync(sessionId, new { id, modelTier = "weak" });

        IsError(result).Should().BeFalse();
        Personas.Get(id, OwnerId)!.ModelTier.Should().Be(ModelTier.Weak);
    }

    [Fact]
    public async Task Mcp_Update_БезПоляModelTier_ЗначениеНеМеняет()
    {
        var sessionId = await ProjectChatAsync();
        var id = await CreateAsync(new { name = "Денис", modelTier = "weak" });

        var result = await McpUpdateAsync(sessionId, new { id, role = "Backend" });

        IsError(result).Should().BeFalse();
        Personas.Get(id, OwnerId)!.ModelTier.Should().Be(ModelTier.Weak);
    }

    [Fact]
    public async Task Mcp_Update_ПустаяСтрока_СбрасываетВNull()
    {
        var sessionId = await ProjectChatAsync();
        var id = await CreateAsync(new { name = "Денис", modelTier = "strong" });

        var result = await McpUpdateAsync(sessionId, new { id, modelTier = "" });

        IsError(result).Should().BeFalse();
        Personas.Get(id, OwnerId)!.ModelTier.Should().BeNull();
    }

    [Fact]
    public async Task Mcp_Update_Мусор_Отказ()
    {
        var sessionId = await ProjectChatAsync();
        var id = await CreateAsync(new { name = "Денис" });

        var result = await McpUpdateAsync(sessionId, new { id, modelTier = "сверхмощный" });

        IsError(result).Should().BeTrue();
        Personas.Get(id, OwnerId)!.ModelTier.Should().BeNull("отказ не оставляет полуправку");
    }
}