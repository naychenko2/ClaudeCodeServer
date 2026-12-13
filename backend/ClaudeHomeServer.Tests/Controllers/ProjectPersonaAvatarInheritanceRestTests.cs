using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

// Проба Глеба по Major-вердикту ревью c3aa96b3 (эпик 95956633, доработка шага 1):
// «явный свой аватар и роль проектной персоны невидимы». Инвариант: явное действие
// человека побеждает наследование — upload аватара снимает источник «картинка»,
// явная непустая роль в create снимает источник «название роли», и собственное
// значение видно во всех точках чтения: ответ upload, Get и List.
//
// Мутации, на которых тест краснеет: вернуть в PersonaManager.SetAvatarUploaded/
// SetAvatarImage снятие Inheritance.Avatar — покраснеет проверка avatar=false в
// ответе upload (и Get/List); снять в Create снятие Inheritance.Role при непустой
// роли — покраснеет проверка role=false в ответе create.
[Trait("Category", "Host")]
public class ProjectPersonaAvatarInheritanceRestTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public ProjectPersonaAvatarInheritanceRestTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    // Минимальный «PNG»: валидная сигнатура + произвольный хвост (валидация — по magic bytes)
    private static byte[] FakePng() =>
        [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5, 6, 7, 8];

    private static MultipartFormDataContent UploadForm(byte[] original, byte[] cropped)
    {
        var form = new MultipartFormDataContent();
        var originalContent = new ByteArrayContent(original);
        originalContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/png");
        form.Add(originalContent, "original", "original.png");
        var croppedContent = new ByteArrayContent(cropped);
        croppedContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/png");
        form.Add(croppedContent, "cropped", "avatar.png");
        return form;
    }

    // Проект владельца + проектная персона в нём (создание — POST /api/personas
    // с scope=project; право владельца проходит без рубильника общих проектов)
    private async Task<(string ProjectId, string PersonaId, JsonElement Created)> CreateProjectPersonaAsync(
        string name, string? role = null)
    {
        var stamp = Guid.NewGuid().ToString("N")[..8];
        var dir = Directory.CreateDirectory(
            Path.Combine(_factory.TempDir, "prinh_" + stamp)).FullName;
        var project = await _client.PostAsJsonAsync("/api/projects", new { name = name + stamp, rootPath = dir });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("id").GetString()!;

        var persona = await _client.PostAsJsonAsync("/api/personas",
            new { name = name + stamp, scope = "project", projectId, role });
        persona.EnsureSuccessStatusCode();
        var body = await persona.Content.ReadFromJsonAsync<JsonElement>();
        return (projectId, body.GetProperty("id").GetString()!, body);
    }

    private static async Task<JsonElement> GetJsonAsync(HttpClient client, string url)
    {
        var response = await client.GetAsync(url);
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        return (await response.Content.ReadFromJsonAsync<JsonElement>())!;
    }

    [Fact]
    public async Task Upload_ПроектнаяПерсона_ЯвныйАватарВидитВUploadGetИList()
    {
        var (projectId, personaId, created) = await CreateProjectPersonaAsync("Наследник");

        // При создании проектная персона наследует оба источника («как у специальности»)
        var createdInh = created.GetProperty("inheritance");
        createdInh.GetProperty("role").GetBoolean().Should().BeTrue();
        createdInh.GetProperty("avatar").GetBoolean().Should().BeTrue();

        var uploaded = await _client.PostAsync($"/api/personas/{personaId}/avatar/upload",
            UploadForm(FakePng(), FakePng()));
        uploaded.StatusCode.Should().Be(HttpStatusCode.OK);
        var upBody = await uploaded.Content.ReadFromJsonAsync<JsonElement>();

        var upAvatar = upBody.GetProperty("avatar");
        upAvatar.GetProperty("kind").GetString().Should().Be("image",
            "ответ upload отдаёт явную картинку, а не инициалы");
        var imageFile = upAvatar.GetProperty("imageFile").GetString();
        imageFile.Should().NotBeNullOrWhiteSpace();
        upBody.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeFalse(
            "явная загрузка — действие человека, источник наследования снят");

        // Get — тот же imageFile, что в ответе upload
        var get = await GetJsonAsync(_client, $"/api/personas/{personaId}");
        get.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        get.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be(imageFile, "Get отдаёт ту же картинку, что upload");
        get.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeFalse();

        // List (команда проекта) — та же картинка и снятый источник
        var list = await GetJsonAsync(_client, $"/api/personas?scope=project&projectId={projectId}");
        var item = list.EnumerateArray().Single(x => x.GetProperty("id").GetString() == personaId);
        item.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        item.GetProperty("avatar").GetProperty("imageFile").GetString().Should().Be(imageFile);
        item.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeFalse();
    }

    [Fact]
    public async Task Create_ПроектнаяПерсонаСЯвнойРолью_РольВиднаВCreateGetИList()
    {
        var role = "Архитектор-" + Guid.NewGuid().ToString("N")[..6];
        var (projectId, personaId, created) = await CreateProjectPersonaAsync("Роль", role);

        // Явная непустая роль — значение человека: источник «название роли» снят,
        // аватар продолжает наследоваться (источники независимы)
        created.GetProperty("role").GetString().Should().Be(role);
        created.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeFalse(
            "явная роль — действие человека, источник наследования снят");
        created.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeTrue(
            "независимый источник не тронут");

        var get = await GetJsonAsync(_client, $"/api/personas/{personaId}");
        get.GetProperty("role").GetString().Should().Be(role, "Get отдаёт явную роль");
        get.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeFalse();

        var list = await GetJsonAsync(_client, $"/api/personas?scope=project&projectId={projectId}");
        var item = list.EnumerateArray().Single(x => x.GetProperty("id").GetString() == personaId);
        item.GetProperty("role").GetString().Should().Be(role);
        item.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeFalse();
    }
}