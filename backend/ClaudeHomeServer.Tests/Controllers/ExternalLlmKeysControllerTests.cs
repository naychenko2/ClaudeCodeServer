using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

// Админ-REST ключей площадок внешнего фасада (карточка Ф2): авторизация (c4 — 401 без JWT,
// 403 под обычным пользователем на всех ручках), выдача с секретом один раз (c1), гонка
// 32 параллельных POST (c2), мягкий отзыв, правка лимитов, валидация и usage.
// Стенд — TestWebApplicationFactory: стор ключей регистрируется боевым Program.cs и пишет
// в TempDir хоста, оттуда же тест читает keys.json.
[Trait("Category", "Host")]
public sealed class ExternalLlmKeysControllerTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;

    // Формат ключа из карточки Ф2: ccsk_<id:8 base32>_<32 байта base64url>.
    private static readonly Regex KeyFormat = new(@"^ccsk_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$");

    public ExternalLlmKeysControllerTests(TestWebApplicationFactory factory) => _factory = factory;

    private string KeysJsonPath => Path.Combine(_factory.TempDir, "external-llm", "keys.json");

    private HttpClient Admin() => _factory.CreateAuthenticatedClient();

    private HttpClient Ordinary() => _factory.CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    // ─── c4: авторизация ────────────────────────────────────────────────────────────

    [Theory]
    [InlineData("GET", "keys")]
    [InlineData("POST", "keys")]
    [InlineData("DELETE", "keys/abc12345")]
    [InlineData("PATCH", "keys/abc12345")]
    [InlineData("GET", "usage")]
    public async Task NoJwt_Returns401_OnEveryEndpoint(string method, string path)
    {
        var client = _factory.CreateClient(); // без JWT
        var response = Send(client, method, $"/api/admin/external-llm/{path}");
        response.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [Theory]
    [InlineData("GET", "keys")]
    [InlineData("POST", "keys")]
    [InlineData("DELETE", "keys/abc12345")]
    [InlineData("PATCH", "keys/abc12345")]
    [InlineData("GET", "usage")]
    public async Task OrdinaryUser_Returns403_OnEveryEndpoint(string method, string path)
    {
        var response = Send(Ordinary(), method, $"/api/admin/external-llm/{path}");
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // ─── c1: выдача — секрет один раз ───────────────────────────────────────────────

    [Fact]
    public async Task PostAdmin_ReturnsSecretOnce_NotInListNorFile()
    {
        var client = Admin();
        var response = await client.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name = "Площадка Б",
            allowedModels = new[] { "qwen3.8-27b" },
            monthlyTokenLimit = 1_000_000,
            dailyTokenLimit = 50_000,
            note = "внешний клиент",
        });
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var key = body.GetProperty("key").GetString()!;
        key.Should().MatchRegex(KeyFormat);

        var record = body.GetProperty("record");
        record.GetProperty("name").GetString().Should().Be("Площадка Б");
        record.GetProperty("prefix").GetString().Should().NotBeEmpty();
        // Хеш и секрет в ответе списка не живут; в теле выдачи — только ключ.
        record.GetProperty("id").GetString().Should().HaveLength(8);

        // Повторный GET списка: секрета нет ни в одном ответе (фикстура класса общая —
        // в списке могут лежать ключи других тестов, ищем свою запись по id).
        var listResponse = await client.GetAsync("/api/admin/external-llm/keys");
        var listText = await listResponse.Content.ReadAsStringAsync();
        listText.Should().NotContain(key);
        listText.Should().NotContain(key.Split('_', 3)[2]);
        var list = JsonSerializer.Deserialize<List<JsonElement>>(listText)!;
        var id = record.GetProperty("id").GetString()!;
        list.Should().Contain(k => k.GetProperty("id").GetString() == id);

        // keys.json: хеш есть, секрета нет.
        var file = await File.ReadAllTextAsync(KeysJsonPath);
        file.Should().NotContain(key);
        file.Should().NotContain(key.Split('_', 3)[2]);
        file.Should().Contain(id);
    }

    [Fact]
    public async Task PostEmptyName_Returns400()
    {
        var response = await Admin().PostAsJsonAsync("/api/admin/external-llm/keys", new { name = "  " });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // ─── c2: 32 параллельных POST ───────────────────────────────────────────────────

    [Fact]
    public async Task Post_32Parallel_KeysJsonParsesWith32UniqueIds()
    {
        var token = _factory.GetToken(TestWebApplicationFactory.TestUsername, TestWebApplicationFactory.TestPassword);
        var clients = Enumerable.Range(0, 32).Select(_ =>
        {
            var client = _factory.CreateClient();
            client.DefaultRequestHeaders.Authorization =
                new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
            return client;
        }).ToArray();

        var responses = await Task.WhenAll(clients.Select((client, i) =>
            client.PostAsJsonAsync("/api/admin/external-llm/keys", new { name = $"площадка-{i}" })));

        responses.Should().OnlyContain(r => r.StatusCode == HttpStatusCode.OK);

        // Файл парсится; среди его записей ровно 32 выданные этим тестом (имена
        // «площадка-N») с уникальными id. Фикстура класса общая — чужие ключи других
        // тестов в файле есть, поэтому считаем своих. При снятом lock стора выдача
        // терялась бы (снимок пересобирается из устаревших _keys) и счётчик стал бы < 32.
        var file = JsonSerializer.Deserialize<List<JsonElement>>(await File.ReadAllTextAsync(KeysJsonPath));
        file.Should().NotBeNull();
        var mine = file!.Where(k => k.GetProperty("name").GetString()?.StartsWith("площадка-") == true).ToList();
        mine.Count.Should().Be(32);
        mine.Select(k => k.GetProperty("id").GetString()).Distinct().Should().HaveCount(32);
    }

    // ─── отзыв, лимиты, usage ───────────────────────────────────────────────────────

    [Fact]
    public async Task Delete_Revoke_Soft_And_Idempotent()
    {
        var client = Admin();
        var id = await IssueAsync(client, "под отзыв");

        var first = await client.DeleteAsync($"/api/admin/external-llm/keys/{id}");
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        var again = await client.DeleteAsync($"/api/admin/external-llm/keys/{id}");
        again.StatusCode.Should().Be(HttpStatusCode.OK); // повторный отзыв идемпотентен

        var missing = await client.DeleteAsync("/api/admin/external-llm/keys/нет-такого");
        missing.StatusCode.Should().Be(HttpStatusCode.NotFound);

        // Надгробие в списке: revokedAt заполнен.
        var list = await (await client.GetAsync("/api/admin/external-llm/keys"))
            .Content.ReadFromJsonAsync<JsonElement>();
        var record = list.EnumerateArray().Single(k => k.GetProperty("id").GetString() == id);
        record.GetProperty("revokedAt").ValueKind.Should().NotBe(JsonValueKind.Null);
    }

    [Fact]
    public async Task Patch_Limits_UpdatesRecord()
    {
        var client = Admin();
        var id = await IssueAsync(client, "лимиты");

        var response = await client.PatchAsJsonAsync($"/api/admin/external-llm/keys/{id}",
            new { monthlyTokenLimit = 500, dailyTokenLimit = (long?)null });
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var record = await response.Content.ReadFromJsonAsync<JsonElement>();
        record.GetProperty("monthlyTokenLimit").GetInt64().Should().Be(500);
        record.GetProperty("dailyTokenLimit").ValueKind.Should().Be(JsonValueKind.Null);

        var missing = await client.PatchAsJsonAsync("/api/admin/external-llm/keys/нет-такого",
            new { monthlyTokenLimit = 1, dailyTokenLimit = (long?)null });
        missing.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task Patch_OnlyMonthlyLimit_DailyUntouched()
    {
        // Хвост ревью Ф2, п.5: отсутствие поля в теле ≠ явный null. Клиент, приславший
        // только monthlyTokenLimit, больше не снимает молча суточный лимит.
        var client = Admin();
        var id = await IssueAsync(client, "частичная правка");

        var both = await client.PatchAsJsonAsync($"/api/admin/external-llm/keys/{id}",
            new { monthlyTokenLimit = 500, dailyTokenLimit = 50L });
        both.StatusCode.Should().Be(HttpStatusCode.OK);

        var response = await client.PatchAsJsonAsync($"/api/admin/external-llm/keys/{id}",
            new { monthlyTokenLimit = 700 });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var record = await response.Content.ReadFromJsonAsync<JsonElement>();
        record.GetProperty("monthlyTokenLimit").GetInt64().Should().Be(700);
        record.GetProperty("dailyTokenLimit").GetInt64().Should().Be(50); // не снят

        // Пустое тело — ни один лимит не меняется.
        var empty = await client.PatchAsJsonAsync($"/api/admin/external-llm/keys/{id}", new { });
        empty.StatusCode.Should().Be(HttpStatusCode.OK);
        var after = await empty.Content.ReadFromJsonAsync<JsonElement>();
        after.GetProperty("monthlyTokenLimit").GetInt64().Should().Be(700);
        after.GetProperty("dailyTokenLimit").GetInt64().Should().Be(50);
    }

    [Fact]
    public async Task Usage_ReturnsZeroesBeforeFirstRequest()
    {
        var client = Admin();
        var id = await IssueAsync(client, "расход");

        var response = await client.GetAsync("/api/admin/external-llm/usage");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var usage = await response.Content.ReadFromJsonAsync<JsonElement>();
        // Фикстура класса общая — в выдаче строки и чужих ключей, ищем свою.
        var row = usage.EnumerateArray().Single(u => u.GetProperty("keyId").GetString() == id);
        row.GetProperty("monthTokens").GetInt64().Should().Be(0);
        row.GetProperty("dailyTokens").GetInt64().Should().Be(0);
        // Ревью R-Ф5, п.2: оценка обрывов видна админу отдельным полем (разрез §6, «≈»).
        row.GetProperty("estimatedTokens").GetInt64().Should().Be(0);
    }

    // Выдать ключ и вернуть его id.
    private static async Task<string> IssueAsync(HttpClient client, string name)
    {
        var response = await client.PostAsJsonAsync("/api/admin/external-llm/keys", new { name });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return body.GetProperty("record").GetProperty("id").GetString()!;
    }

    private static HttpResponseMessage Send(HttpClient client, string method, string url) =>
        method switch
        {
            "GET" => client.GetAsync(url).GetAwaiter().GetResult(),
            "POST" => client.PostAsJsonAsync(url, new { name = "не пройдёт" }).GetAwaiter().GetResult(),
            "DELETE" => client.DeleteAsync(url).GetAwaiter().GetResult(),
            "PATCH" => client.PatchAsJsonAsync(url, new { monthlyTokenLimit = 1 }).GetAwaiter().GetResult(),
            _ => throw new ArgumentOutOfRangeException(nameof(method)),
        };
}