using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// CP-MCP (c5): smoke инструментов обычного чата на изолированном стенде — живой бэкенд
/// с пилотским профилем (тот же LightProfile, что в машинном конфиге дерева волны).
/// LightContext-чат может звать ядро сценария: tasks_complete (tasks), run_tests (tests),
/// build (dev), codegraph_find (codegraph); вне сценария (tasks_run_executor) срезано
/// белым списком. Контроль без LightContext не режется вовсе.
///
/// Срез на уровне серверов (весь профиль, включая notes/memory, и отсутствие медиа) живёт
/// в конфиге хода и держится KeepMcpServersTests на настоящем конфиге дерева; здесь —
/// уровень инструментов: тулсеты оставленных серверов отдают ровно то, что зовёт когорта.
///
/// Хост включает отгружаемый пресет той же ручкой, что и стенд волны. Машинный
/// appsettings.Local.json в среде Testing не загружается.
/// </summary>
[Trait("Category", "Host")]
public class PilotProfileToolsetSmokeTests : IClassFixture<PilotProfileToolsetSmokeTests.PilotHost>
{
    // Модель когорты: не принадлежит ни одному провайдеру (родной Claude) — профиль ей даёт
    // только флаг LightContext персоны
    private const string CloudModel = "pilot-cloud-model";

    public sealed class PilotHost : IDisposable
    {
        public TestWebApplicationFactory Factory { get; } = new();

        public PilotHost()
        {
            Factory.ExtraConfig["LlmProviders:LightProfile:McpPilot:Enabled"] = "true";
        }

        public void Dispose() => Factory.Dispose();
    }

    private readonly PilotHost _hosts;

    public PilotProfileToolsetSmokeTests(PilotHost hosts) => _hosts = hosts;

    // Обычный чат проекта с персоной: проект → персона (LightContext по условию) → сессия.
    // Имя персоны уникально на тест: общий хост класса не прощает дубля.
    private async Task<(HttpClient Client, string SessionId, string PersonaId, string ProjectId)> ChatAsync(bool lightContext)
    {
        var client = _hosts.Factory.CreateAuthenticatedClient();

        var project = await client.PostAsJsonAsync("/api/projects",
            new { name = "Пилот-проект-" + Guid.NewGuid().ToString("N")[..8], createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var persona = await client.PostAsJsonAsync("/api/personas",
            new { name = "Пилот-" + Guid.NewGuid().ToString("N")[..8], lightContext });
        persona.EnsureSuccessStatusCode();
        var personaId = JsonSerializer.Deserialize<JsonElement>(await persona.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var created = await client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", model = CloudModel, personaId });
        created.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(await created.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        // Заголовок сессии-вызывателя кладёт в фильтр хода сам ClaudeSession; здесь повторяем
        // его руками — тулсет резолвит профиль по той же цепочке (McpToolWhitelist).
        client.DefaultRequestHeaders.Add("X-Caller-Session-Id", sessionId);
        return (client, sessionId, personaId, projectId);
    }

    // Транспорт параметризованных тулсетов — POST /mcp/{name}/{хвост}, как в конфиге хода
    // (McpEndpoints.EndpointFor): хвост — id сессии; у memory — {personaId}/{projectId}
    // (McpEndpoints.MemoryTail). Без хвоста — честный 404 (mcp_route_not_found).
    private static async Task<IReadOnlyList<string>> ToolsAsync(HttpClient client, string server, string tail)
    {
        var resp = await client.PostAsJsonAsync($"/mcp/{server}/{tail}", new { jsonrpc = "2.0", id = 1, method = "tools/list" });
        resp.EnsureSuccessStatusCode();
        var doc = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        return [.. doc.GetProperty("result").GetProperty("tools").EnumerateArray()
            .Select(t => t.GetProperty("name").GetString()!)];
    }

    [Fact]
    public async Task ПилотскийЧат_ИнструментыСценарияДоступны_ВнесценарияСрезано()
    {
        var (client, sessionId, _, _) = await ChatAsync(true);

        var tasks = await ToolsAsync(client, "tasks", sessionId);
        tasks.Should().Contain("tasks_complete", "когорта закрывает задачу через tasks_complete");
        tasks.Should().NotContain("tasks_run_executor",
            "запуск исполнителя — не сценарий когорты: срезан белым списком профиля");

        (await ToolsAsync(client, "tests", sessionId)).Should().Contain("run_tests", "тесты — только через tests");
        (await ToolsAsync(client, "dev", sessionId)).Should().Contain("build", "сборки — только через dev");
        (await ToolsAsync(client, "codegraph", sessionId)).Should().Contain("codegraph_find", "поиск типов");
        (await ToolsAsync(client, "wsp", sessionId)).Should().BeEquivalentTo(
            "context_list", "files_tree", "files_read", "files_search");
        using var denied = await client.PostAsJsonAsync($"/mcp/wsp/{sessionId}", new
        {
            jsonrpc = "2.0", id = 2, method = "tools/call",
            @params = new { name = "files_write", arguments = new { } },
        });
        denied.EnsureSuccessStatusCode();
        using var response = JsonDocument.Parse(await denied.Content.ReadAsStringAsync());
        var result = response.RootElement.GetProperty("result");
        result.GetProperty("isError").GetBoolean().Should().BeTrue();
        result.GetProperty("content")[0].GetProperty("text").GetString()
            .Should().Contain("недоступен в этом чате");
        // notes/memory — присутствие серверов в конфиге хода держит KeepMcpServersTests
        // (состав сервера — не уровень тулсета); здесь — ровно ядро сценария c5.
    }

    [Fact]
    public async Task КонтрольБезLightContext_НеРежется()
    {
        var (client, sessionId, _, _) = await ChatAsync(false);

        var tasks = await ToolsAsync(client, "tasks", sessionId);
        tasks.Should().Contain("tasks_complete").And.Contain("tasks_run_executor").And.Contain("tasks_delete",
            "контроль когорты не фильтруется общей секцией вовсе — полный состав сервера");
        (await ToolsAsync(client, "wsp", sessionId)).Should().Contain("files_write");
    }
}
