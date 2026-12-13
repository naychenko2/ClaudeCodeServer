using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// DELETE installations/{id} — удаление отозванных записей инсталляций (чистка временных
/// заглушек ручкой, а не правкой media-gateway.json с рестартом): удаляется только
/// отозванная запись — живая получает 400 «сначала отзовите ключ»; нет записи — 404;
/// успех — 204, и изменение видно живьём (список и файл стора).
///
/// Хост с включённым MediaGateway:Enabled (как у соседних админ-тестов шлюза).
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayAdminDeleteTests : IClassFixture<MediaGatewayAdminDeleteTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public Hosts() => ExtraConfig["MediaGateway:Enabled"] = "true";
    }

    private readonly Hosts _factory;

    public MediaGatewayAdminDeleteTests(Hosts factory) => _factory = factory;

    private static async Task<string[]> ListIdsAsync(HttpClient admin)
    {
        var response = await admin.GetAsync("/api/admin/media-gateway/installations");
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return [.. body.GetProperty("installations").EnumerateArray()
            .Select(i => i.GetProperty("id").GetString()!)];
    }

    /// <summary>Выпустить запись и тут же отозвать; возвращает id записи.</summary>
    private async Task<string> IssueAndRevokeAsync(HttpClient admin)
    {
        var issue = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "заглушка-" + Guid.NewGuid().ToString("N")[..8] });
        issue.EnsureSuccessStatusCode();
        var id = (await issue.Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("installation").GetProperty("id").GetString()!;

        var revoke = await admin.PostAsync($"/api/admin/media-gateway/installations/{id}/revoke", null);
        revoke.EnsureSuccessStatusCode();
        return id;
    }

    [Fact]
    public async Task ОтозваннаяИнсталляция_УдаляетсяИсчезаетИзСпискаИДиска()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var id = await IssueAndRevokeAsync(admin);

        var response = await admin.DeleteAsync($"/api/admin/media-gateway/installations/{id}");
        response.StatusCode.Should().Be(HttpStatusCode.NoContent);

        // Изменение видно живьём: пропала из списка
        (await ListIdsAsync(admin)).Should().NotContain(id);

        // ...и на диске: стор — единственный писатель media-gateway.json
        var content = await File.ReadAllTextAsync(Path.Combine(_factory.TempDir, InstallationStore.FileName));
        content.Should().NotContain(id);

        // Повторное удаление — 404
        var repeat = await admin.DeleteAsync($"/api/admin/media-gateway/installations/{id}");
        repeat.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task ЖиваяИнсталляция_НеУдаляется()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var issue = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "живая-" + Guid.NewGuid().ToString("N")[..8] });
        issue.EnsureSuccessStatusCode();
        var id = (await issue.Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("installation").GetProperty("id").GetString()!;

        var response = await admin.DeleteAsync($"/api/admin/media-gateway/installations/{id}");
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await response.Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("error").GetString().Should().Be("Сначала отзовите ключ");

        // Запись не тронута: в списке и на диске
        (await ListIdsAsync(admin)).Should().Contain(id);
        var content = await File.ReadAllTextAsync(Path.Combine(_factory.TempDir, InstallationStore.FileName));
        content.Should().Contain(id);
    }

    [Fact]
    public async Task НетЗаписи_404()
    {
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.DeleteAsync("/api/admin/media-gateway/installations/нет-такой");
        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task НеАдмин_НеУдаляет()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var id = await IssueAndRevokeAsync(admin);

        var user = _factory.CreateAuthenticatedClient(TestWebApplicationFactory.SecondUsername,
            TestWebApplicationFactory.SecondPassword);
        var response = await user.DeleteAsync($"/api/admin/media-gateway/installations/{id}");
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);

        // Заглушка не тронута чужой рукой: админское удаление всё ещё работает
        (await admin.DeleteAsync($"/api/admin/media-gateway/installations/{id}")).StatusCode
            .Should().Be(HttpStatusCode.NoContent);
    }
}