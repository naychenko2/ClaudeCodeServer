using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// GET /api/chats/{id}/history: без after — прежний плоский массив, с after — конверт докачки
// (Перф-2 B5). Логика курсора общая с проектной ручкой (ChatHistoryTail), здесь проверяется
// проводка и изоляция per-owner.
[Trait("Category", "Host")]
public class ChatsHistoryTailTests(TestWebApplicationFactory factory)
    : IClassFixture<TestWebApplicationFactory>
{
    private readonly HttpClient _client = factory.CreateAuthenticatedClient();

    private static List<StoredMessage> TwoTurns() =>
    [
        new StoredUserMessage("первый"),
        new StoredTextMessage("ответ 1"),
        new StoredResultMessage("success", 10, 1),
        new StoredUserMessage("второй"),
        new StoredTextMessage("ответ 2"),
        new StoredResultMessage("success", 20, 2),
    ];

    // Посев как в SessionsControllerTests: история кладётся под csid ДО создания чата, а чат
    // создаётся с resumeSessionId — аккумулятор поднимает её с диска, и ручка отдаёт именно её
    private async Task<string> CreateChatWithHistoryAsync()
    {
        var csid = "chat-tail-" + Guid.NewGuid().ToString("N")[..16];
        using (var scope = factory.Services.CreateScope())
            await scope.ServiceProvider.GetRequiredService<ChatHistoryService>().SaveAsync(csid, TwoTurns());

        var resp = await _client.PostAsJsonAsync("/api/chats", new { mode = "auto", resumeSessionId = csid });
        resp.EnsureSuccessStatusCode();
        var chat = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        return chat.GetProperty("id").GetString()!;
    }

    private async Task<JsonElement> GetJsonAsync(string url)
    {
        var resp = await _client.GetAsync(url);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task БезКурсора_ПлоскийМассив()
    {
        var id = await CreateChatWithHistoryAsync();

        var body = await GetJsonAsync($"/api/chats/{id}/history");

        body.ValueKind.Should().Be(JsonValueKind.Array);
        body.GetArrayLength().Should().Be(6);
    }

    [Fact]
    public async Task КурсорСоВпавшимОтпечатком_ТолькоХвост()
    {
        var id = await CreateChatWithHistoryAsync();
        var fp = ChatHistoryTail.PrefixFingerprint(TwoTurns(), 2);

        var body = await GetJsonAsync($"/api/chats/{id}/history?after=2&fp={fp}");

        body.GetProperty("reset").GetBoolean().Should().BeFalse();
        body.GetProperty("messages").GetArrayLength().Should().Be(3);
        body.GetProperty("anchorIndex").GetInt32().Should().Be(5);
    }

    [Fact]
    public async Task КурсорВКонцеИстории_ПустойХвост()
    {
        var id = await CreateChatWithHistoryAsync();
        var fp = ChatHistoryTail.PrefixFingerprint(TwoTurns(), 5);

        var body = await GetJsonAsync($"/api/chats/{id}/history?after=5&fp={fp}");

        body.GetProperty("reset").GetBoolean().Should().BeFalse();
        body.GetProperty("messages").GetArrayLength().Should().Be(0);
    }

    [Fact]
    public async Task НесходящийсяОтпечаток_ResetИПолнаяИстория()
    {
        var id = await CreateChatWithHistoryAsync();

        var body = await GetJsonAsync($"/api/chats/{id}/history?after=2&fp=0000000000000000");

        body.GetProperty("reset").GetBoolean().Should().BeTrue();
        body.GetProperty("messages").GetArrayLength().Should().Be(6);
    }

    [Fact]
    public async Task МинусОдин_ResetИЯкорьДляПервойЗагрузки()
    {
        var id = await CreateChatWithHistoryAsync();

        var body = await GetJsonAsync($"/api/chats/{id}/history?after=-1");

        body.GetProperty("reset").GetBoolean().Should().BeTrue();
        body.GetProperty("messages").GetArrayLength().Should().Be(6);
        body.GetProperty("anchorIndex").GetInt32().Should().Be(5);
        body.GetProperty("anchorFp").GetString().Should().NotBeNullOrEmpty();
    }

    [Fact]
    public async Task ЧужойИлиНесуществующийЧат_404_ДажеСКурсором()
    {
        var resp = await _client.GetAsync("/api/chats/нет-такого/history?after=2&fp=x");

        resp.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // --- Оконный контракт (W3 A1): паритет с проектной ручкой — limit у first/reset, окно,
    // ранние страницы с fp, after+before → 400 ---

    [Fact]
    public async Task ПервыйКадрЛимит_ХвостоваяСтраницаСОкном()
    {
        var id = await CreateChatWithHistoryAsync();

        var body = await GetJsonAsync($"/api/chats/{id}/history?after=-1&limit=2");

        body.GetProperty("reset").GetBoolean().Should().BeTrue();
        body.GetProperty("messages").GetArrayLength().Should().Be(2, "не больше limit");
        body.GetProperty("start").GetInt32().Should().Be(4);
        body.GetProperty("total").GetInt32().Should().Be(6);
        body.GetProperty("hasMore").GetBoolean().Should().BeTrue();
        body.GetProperty("cursor").GetInt32().Should().Be(4);
        body.GetProperty("anchorIndex").GetInt32().Should().Be(5);
    }

    [Fact]
    public async Task УспешныйХвостСЛимитом_НеРжется()
    {
        var id = await CreateChatWithHistoryAsync();
        var fp = ChatHistoryTail.PrefixFingerprint(TwoTurns(), 2);

        var body = await GetJsonAsync($"/api/chats/{id}/history?after=2&fp={fp}&limit=1");

        body.GetProperty("reset").GetBoolean().Should().BeFalse();
        body.GetProperty("messages").GetArrayLength().Should().Be(3, "хвост [3..6) целиком, несмотря на limit=1");
        body.GetProperty("start").GetInt32().Should().Be(3);
        body.GetProperty("total").GetInt32().Should().Be(6);
    }

    [Fact]
    public async Task РанняяСтраницаБезFp_ПрежняяПагинацияСОкном()
    {
        var id = await CreateChatWithHistoryAsync();

        var body = await GetJsonAsync($"/api/chats/{id}/history?limit=2&before=3");

        body.GetProperty("reset").GetBoolean().Should().BeFalse();
        body.GetProperty("messages").GetArrayLength().Should().Be(2);
        body.GetProperty("start").GetInt32().Should().Be(1);
        body.GetProperty("total").GetInt32().Should().Be(6);
        body.GetProperty("hasMore").GetBoolean().Should().BeTrue();
        body.GetProperty("cursor").GetInt32().Should().Be(1);
    }

    [Fact]
    public async Task РанняяСтраницаСFpЯкоря_Совпадение_Страница()
    {
        var id = await CreateChatWithHistoryAsync();
        var anchorFp = ChatHistoryTail.PrefixFingerprint(TwoTurns(), 5);

        var body = await GetJsonAsync($"/api/chats/{id}/history?limit=2&before=3&fp={anchorFp}");

        body.GetProperty("reset").GetBoolean().Should().BeFalse();
        body.GetProperty("messages").GetArrayLength().Should().Be(2);
        body.GetProperty("start").GetInt32().Should().Be(1);
    }

    [Fact]
    public async Task РанняяСтраницаСНевернымFp_ResetХвостовойСтраницей()
    {
        var id = await CreateChatWithHistoryAsync();

        var body = await GetJsonAsync($"/api/chats/{id}/history?limit=2&before=3&fp=0000000000000000");

        body.GetProperty("reset").GetBoolean().Should().BeTrue();
        body.GetProperty("messages").GetArrayLength().Should().Be(2, "хвост [4..6), не полная история");
        body.GetProperty("start").GetInt32().Should().Be(4);
        body.GetProperty("hasMore").GetBoolean().Should().BeTrue();
        body.GetProperty("cursor").GetInt32().Should().Be(4);
    }

    [Fact]
    public async Task AfterPlusBefore_400()
    {
        var id = await CreateChatWithHistoryAsync();

        var resp = await _client.GetAsync($"/api/chats/{id}/history?after=2&before=3");

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest, "окно не выбирается молча");
    }

    [Fact]
    public async Task BeforeЗаПределами_400()
    {
        var id = await CreateChatWithHistoryAsync();

        var resp = await _client.GetAsync($"/api/chats/{id}/history?limit=2&before=999");

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // ─── UTF-8 в отдаче history-ручек (W3 B2) ────────────────────────────────────────────────

    // Кириллица в wire-ответе — литералом UTF-8, ни одного \uXXXX-эскейпа, во всех ветках
    // (плоский/хвост/страница). camelCase и строковые дискриминаторы enum — прежние.
    [Fact]
    public async Task КириллицаЛитералом_ВсеВетки()
    {
        var id = await CreateChatWithHistoryAsync();
        var fp = ChatHistoryTail.PrefixFingerprint(TwoTurns(), 2);

        async Task<string> RawAsync(string url)
        {
            var resp = await _client.GetAsync(url);
            resp.StatusCode.Should().Be(HttpStatusCode.OK);
            var raw = await resp.Content.ReadAsStringAsync();
            JsonSerializer.Deserialize<JsonElement>(raw); // ответ обязан оставаться валидным JSON
            return raw;
        }

        var flat = await RawAsync($"/api/chats/{id}/history");
        flat.Should().Contain("\"первый\"", "кириллица — литералом UTF-8");
        flat.Should().NotContain("\\u04", "ни одного \\uXXXX-эскейпа");
        flat.Should().Contain("\"kind\":\"user_message\""); // конверт прежний

        var tail = await RawAsync($"/api/chats/{id}/history?after=2&fp={fp}");
        tail.Should().Contain("ответ 2").And.NotContain("\\u04");

        var page = await RawAsync($"/api/chats/{id}/history?limit=2&before=3");
        page.Should().Contain("ответ 1").And.NotContain("\\u04");
    }

    // Проектная сессия с той же посеянной историей, что у CreateChatWithHistoryAsync
    private async Task<string> CreateProjectSessionWithHistoryAsync(string projectId)
    {
        var csid = "chat-parity-" + Guid.NewGuid().ToString("N")[..16];
        using (var scope = factory.Services.CreateScope())
            await scope.ServiceProvider.GetRequiredService<ChatHistoryService>().SaveAsync(csid, TwoTurns());

        var resp = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "auto", resumeSessionId = csid });
        resp.EnsureSuccessStatusCode();
        var session = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        return session.GetProperty("id").GetString()!;
    }

    private async Task<string> CreateProjectAsync()
    {
        var dir = Path.Combine(factory.TempDir, "parity_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var resp = await _client.PostAsJsonAsync("/api/projects", new { name = "ParityProject", rootPath = dir });
        resp.EnsureSuccessStatusCode();
        var json = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        return json.GetProperty("id").GetString()!;
    }

    // Паритет веток (W3 A1) и общая кодировка (B2): одинаковая история и одинаковый запрос
    // к обеим ручкам — побайтово одинаковые тела: тот же конверт, та же литеральная UTF-8.
    [Fact]
    public async Task ПаритетСПроектнойРучкой_ТотЖеТелоПобайтно()
    {
        var chatId = await CreateChatWithHistoryAsync();
        var projectId = await CreateProjectAsync();
        var sessionId = await CreateProjectSessionWithHistoryAsync(projectId);
        var fp = ChatHistoryTail.PrefixFingerprint(TwoTurns(), 2);

        var chatRaw = await (await _client.GetAsync($"/api/chats/{chatId}/history?after=2&fp={fp}"))
            .Content.ReadAsStringAsync();
        var projectRaw = await (await _client.GetAsync(
            $"/api/projects/{projectId}/sessions/{sessionId}/history?after=2&fp={fp}"))
            .Content.ReadAsStringAsync();

        projectRaw.Should().Be(chatRaw, "один запрос к обеим ручкам — один и тот же конверт и кодировка");
        chatRaw.Should().Contain("ответ 2").And.NotContain("\\u04");
    }
}
