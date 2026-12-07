using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

// GET /api/projects/folders: листинг каталогов хоста для шторки выбора папки new project
// (шаг В3 мобильного «Нового проекта»). Граница — дом владельца + корни серверных проектов
// владельца, гейт по канонической форме пути (SafePath.Canonical разыменовывает симлинки):
// ссылка наружу — 403, ссылка внутрь корней — легальна, ReparsePoint-записи в выдачу не попадают.
[Trait("Category", "Host")]
public class ProjectsFoldersControllerTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    // Дом testuser: фабрика ставит DefaultProjectsPath = {TempDir}/projects, прослойка {username}
    private string Home => Path.Combine(_factory.TempDir, "projects", TestWebApplicationFactory.TestUsername);

    public ProjectsFoldersControllerTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        Directory.CreateDirectory(Home);
    }

    private async Task<JsonElement> ListAsync(string? path = null)
    {
        var url = "/api/projects/folders" + (path is null ? "" : $"?path={Uri.EscapeDataString(path)}");
        var response = await _client.GetAsync(url);
        response.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
    }

    // Форма ответа — фронтовый контракт browseFolders: массив {name, path} (features/projects/api.ts)
    private static (string Name, string Path) Entry(JsonElement list, int index) =>
        (list[index].GetProperty("name").GetString()!,
         list[index].GetProperty("path").GetString()!);

    // Дом общий на класс (fixture один, конструктор класса выполняется перед каждым тестом):
    // имя каталога уникально per-тест, проверка — по подмножеству, а не по всей выдаче
    [Fact]
    public async Task List_EmptyPath_ListsOwnerHome()
    {
        var a = "a-" + Guid.NewGuid().ToString("N")[..8];
        var b = "b-" + Guid.NewGuid().ToString("N")[..8];
        Directory.CreateDirectory(Path.Combine(Home, a));
        Directory.CreateDirectory(Path.Combine(Home, b));
        File.WriteAllText(Path.Combine(Home, "note.txt"), "x");

        var list = await ListAsync();

        var names = list.EnumerateArray().Select(e => e.GetProperty("name").GetString()).ToList();
        names.Should().Contain(new[] { a, b });
        names.Should().NotContain("note.txt"); // листинг — только директории
        Entry(list, 0).Name.Should().NotBeNullOrEmpty(); // форма {name, path} — контракт фронта
        var entryA = list.EnumerateArray().Single(e => e.GetProperty("name").GetString() == a);
        entryA.GetProperty("path").GetString().Should().Be(Path.Combine(Home, a));
    }

    [Fact]
    public async Task List_SortedByName()
    {
        Directory.CreateDirectory(Path.Combine(Home, "zeta-" + Guid.NewGuid().ToString("N")[..8]));
        Directory.CreateDirectory(Path.Combine(Home, "mike-" + Guid.NewGuid().ToString("N")[..8]));
        Directory.CreateDirectory(Path.Combine(Home, "alpha-" + Guid.NewGuid().ToString("N")[..8]));

        var list = await ListAsync();

        list.EnumerateArray().Select(e => e.GetProperty("name").GetString()).Should()
            .BeInAscendingOrder(StringComparer.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task List_EmptyDirectory_ReturnsEmptyArray()
    {
        var empty = Path.Combine(Home, "empty");
        Directory.CreateDirectory(empty);

        var list = await ListAsync(empty);

        list.GetArrayLength().Should().Be(0);
    }

    [Fact]
    public async Task List_NonExistentFolder_Returns404()
    {
        var ghost = Path.Combine(Home, "ghost");

        var response = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(ghost)}");

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task List_RelativePath_Returns400()
    {
        var response = await _client.GetAsync("/api/projects/folders?path=relative");

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task List_OutsideRoots_Returns403()
    {
        var outside = Path.Combine(_factory.TempDir, "outside-folders-test");
        Directory.CreateDirectory(outside);

        var response = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(outside)}");

        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [Fact]
    public async Task List_ProjectRootOutsideHome_Lists()
    {
        var root = Path.Combine(_factory.TempDir, "work-proj-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(root);
        Directory.CreateDirectory(Path.Combine(root, "inner"));
        var create = await _client.PostAsJsonAsync("/api/projects", new { name = "folders-proj", rootPath = root, createDirectory = false });
        create.EnsureSuccessStatusCode();

        var list = await ListAsync(root);

        list.GetArrayLength().Should().Be(1);
        Entry(list, 0).Name.Should().Be("inner");
        Entry(list, 0).Path.Should().Be(Path.Combine(root, "inner"));
        // родитель корня проекта — вне корней: не листингуется
        var parent = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(_factory.TempDir)}");
        parent.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Листинг произвольных каталогов — только local-владельцам: у изолированного папки
    // внутри песочницы, навигация по хосту ему не нужна (постановка В3). Реального docker
    // не требует: отказ срабатывает до любого файлового доступа.
    [Fact]
    public async Task List_ContainerUser_Returns403()
    {
        var username = "sbxuser_" + Guid.NewGuid().ToString("N")[..8];
        var create = await _client.PostAsJsonAsync("/api/users", new
        {
            username,
            password = "password12345",
            role = "user",
            executionEnvironment = "container",
        });
        create.EnsureSuccessStatusCode();

        var sbxClient = _factory.CreateClient();
        var login = await sbxClient.PostAsJsonAsync("/api/auth/login", new { username, password = "password12345" });
        login.EnsureSuccessStatusCode();
        var token = (await login.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("token").GetString();
        sbxClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);

        var response = await sbxClient.GetAsync("/api/projects/folders");

        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Симлинк наружу: в выдаче листинга дома он не показывается (ReparsePoint пропускается),
    // а прямой вход через него гейт отколет 403 — содержимое за границей не раскрывается ни так, ни так.
    // Windows: ссылка на каталог требует привилегий; CI и дев-машины — Linux (паттерн WikiPathsTests).
    [Fact]
    public async Task List_SymLinkOutsideRoots_HiddenInListingAnd403OnEnter()
    {
        if (OperatingSystem.IsWindows()) return; // ссылка на каталог требует привилегий; CI и дев-машины — Linux

        var outside = Path.Combine(_factory.TempDir, "link-target-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(outside);
        Directory.CreateDirectory(Path.Combine(outside, "secret"));
        var link = Path.Combine(Home, "link-out");
        Directory.CreateSymbolicLink(link, outside);

        var list = await ListAsync(); // дом: симлинк в выдаче отсутствует
        list.EnumerateArray().Select(e => e.GetProperty("name").GetString()).Should().NotContain("link-out");

        var enter = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(link)}");
        enter.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // Ссылка внутрь разрешённых корней — легальна: канонический гейт пропускает (цель в доме).
    [Fact]
    public async Task List_LinkInsideRoots_IsLegal()
    {
        if (OperatingSystem.IsWindows()) return; // ссылка на каталог требует привилегий; CI и дев-машины — Linux

        var target = Path.Combine(Home, "real");
        Directory.CreateDirectory(target);
        Directory.CreateDirectory(Path.Combine(target, "sub"));
        var link = Path.Combine(Home, "link-in");
        Directory.CreateSymbolicLink(link, target);

        var list = await ListAsync(link);

        // path в ответе — лексический (как запросили, через ссылку); границу при следующем
        // запросе держит канонический гейт: {home}/link-in/sub канонизуется в {home}/real/sub.
        list.GetArrayLength().Should().Be(1);
        Entry(list, 0).Name.Should().Be("sub");
        Entry(list, 0).Path.Should().Be(Path.Combine(Home, "link-in", "sub"));
    }
}
