using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Ключи инсталляции медиа-шлюза (К2): ключ открывает ТОЛЬКО ручки шлюза, пользовательский
/// JWT — только свои; на диске хеш, не секрет; отзыв действует на следующем же запросе.
///
/// Хост с включённым MediaGateway:Enabled (по умолчанию рубильник выключен — схема
/// MediaGatewayKey не аутентифицирует ничего, и тесты мерили бы мёртвую схему).
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayAuthTests : IClassFixture<MediaGatewayAuthTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public Hosts() => ExtraConfig["MediaGateway:Enabled"] = "true";
    }

    private readonly Hosts _factory;

    public MediaGatewayAuthTests(Hosts factory) => _factory = factory;

    /// <summary>Выпуск ключа админом; возвращает ключ (он показывается один раз) и id записи.</summary>
    private async Task<(string Key, string Id)> IssueKeyAsync(HttpClient admin)
    {
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "тест-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("installation").GetProperty("id").GetString()!);
    }

    private HttpClient KeyClient(string key)
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);
        return client;
    }

    [Fact]
    public async Task КлючИнсталляции_НеОткрываетJwtРучки()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var (key, _) = await IssueKeyAsync(admin);

        // GET /api/projects под [Authorize] (дефолтный JwtBearer): заголовок MediaKey
        // для него не токен — 401, хотя ключ валиден
        using var keyClient = KeyClient(key);
        var projects = await keyClient.GetAsync("/api/projects");
        projects.StatusCode.Should().Be(HttpStatusCode.Unauthorized);

        // а вот шлюз он открывает — иначе проверять отзыв было бы не на чем
        var health = await keyClient.GetAsync("/api/media-gw/v1/health");
        health.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task Jwt_НеОткрываетРучкиШлюза()
    {
        // Пользовательский JWT (даже админский) на ручке со схемой MediaGatewayKey — 401
        var admin = _factory.CreateAuthenticatedClient();
        var health = await admin.GetAsync("/api/media-gw/v1/health");
        health.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [Fact]
    public async Task ВыданныйКлюч_НаДискеТолькоХешемИМеткой()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var (key, _) = await IssueKeyAsync(admin);

        // Формат ключа (§Д2): mgw_<id8>_<секрет>; разделитель — первый «_» после id8
        key.Should().StartWith(InstallationStore.KeyPrefixMarker);
        var separator = key.IndexOf('_', InstallationStore.KeyPrefixMarker.Length);
        separator.Should().Be(InstallationStore.KeyPrefixMarker.Length + 8, "id-часть метки — 8 символов");
        var prefix = key[..separator];
        var secret = key[(separator + 1)..];
        secret.Should().NotBeNullOrEmpty();

        var filePath = Path.Combine(_factory.TempDir, "media-gateway.json");
        File.Exists(filePath).Should().BeTrue();
        var content = await File.ReadAllTextAsync(filePath);

        // Секрета и ключа целиком на диске нет — только метка
        content.Should().NotContain(key);
        content.Should().NotContain(secret);
        content.Should().Contain(prefix);

        // Есть SHA-256 секрета (64 hex-символа, нижний регистр)
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret))).ToLowerInvariant();
        hash.Length.Should().Be(64);
        content.Should().Contain(hash);
    }

    [Fact]
    public async Task Отзыв_ПрекращаетДействиеКлючаСразу()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var (key, id) = await IssueKeyAsync(admin);

        using var keyClient = KeyClient(key);
        (await keyClient.GetAsync("/api/media-gw/v1/health")).StatusCode
            .Should().Be(HttpStatusCode.OK);

        var revoke = await admin.PostAsync($"/api/admin/media-gateway/installations/{id}/revoke", null);
        revoke.EnsureSuccessStatusCode();

        // На следующем же вызове — 401: кеш аутентификации отзыв не переживает
        (await keyClient.GetAsync("/api/media-gw/v1/health")).StatusCode
            .Should().Be(HttpStatusCode.Unauthorized);
    }

    [Fact]
    public async Task НеАдмин_НеУправляетКлючами()
    {
        var user = _factory.CreateAuthenticatedClient(TestWebApplicationFactory.SecondUsername,
            TestWebApplicationFactory.SecondPassword);
        var response = await user.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "чужая" });
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }
}