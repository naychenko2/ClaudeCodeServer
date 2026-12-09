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
        // запросе держит канонический гейт: {home}/link-in/sub канонizуется в {home}/real/sub.
        list.GetArrayLength().Should().Be(1);
        Entry(list, 0).Name.Should().Be("sub");
        Entry(list, 0).Path.Should().Be(Path.Combine(Home, "link-in", "sub"));
    }

    // Недоступный каталог (chmod none) — 403 из постановки, а не 200 [], похожий на «папка пуста».
    [Fact]
    public async Task List_UnavailableDirectory_Returns403()
    {
        if (OperatingSystem.IsWindows()) return; // Unix-права на Windows нет; CI и дев-машины — Linux

        var locked = Path.Combine(Home, "locked-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(locked);
        File.SetUnixFileMode(locked, UnixFileMode.None);

        try
        {
            var response = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(locked)}");

            response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        }
        finally
        {
            // вернуть права — иначе recursive-delete TempDir фабрики споткнётся
            File.SetUnixFileMode(locked, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    // Регистр-сосед корня проекта (S8, Linux): сравнение Ordinal не принимает каталог
    // «root-x» за «внутри корня ROOT-x» — 403, а не содержимое соседа по регистру.
    [Fact]
    public async Task List_CaseNeighborOfProjectRoot_Returns403()
    {
        if (OperatingSystem.IsWindows()) return; // ФС Windows регистронезависима: соседа там нет

        var upper = Path.Combine(_factory.TempDir, "ROOT-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(upper);
        Directory.CreateDirectory(Path.Combine(upper, "inner"));
        var lower = upper.ToLowerInvariant();
        Directory.CreateDirectory(lower);
        var create = await _client.PostAsJsonAsync("/api/projects", new { name = "case-proj", rootPath = upper, createDirectory = false });
        create.EnsureSuccessStatusCode();

        var response = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(lower)}");

        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    // «..» поверх симлинка наружу: запрос {home}/l/../phys-side. Лексическая свёртка
    // GetFullPath до разыменования ссылки даёт {home}/phys-side — выдаётся он (каталог дома,
    // легальный), а физический путь ссылки наружу ({temp}/phys-side) не раскрыт.
    [Fact]
    public async Task List_DotDotOverSymlink_ResolvesLexically()
    {
        if (OperatingSystem.IsWindows()) return; // ссылка на каталог требует привилегий; CI и дев-машины — Linux

        var physRoot = Path.Combine(_factory.TempDir, "phys-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(physRoot);
        Directory.CreateDirectory(Path.Combine(physRoot, "phys-side")); // физический (наружный) смысл пути
        var link = Path.Combine(Home, "l-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateSymbolicLink(link, physRoot);
        var homeSide = Path.Combine(Home, "phys-side"); // лексический смысл запроса — в доме
        Directory.CreateDirectory(homeSide);
        Directory.CreateDirectory(Path.Combine(homeSide, "home-child"));

        var list = await ListAsync($"{link}/../phys-side");

        // выдан лексический каталог дома: ребёнок home-child, не phys-side наружу
        list.GetArrayLength().Should().Be(1);
        Entry(list, 0).Name.Should().Be("home-child");
        Entry(list, 0).Path.Should().Be(Path.Combine(homeSide, "home-child"));
    }

    // Корень проекта, который канонизовать не удалось (цикл ссылок на пути корня), пропускается:
    // листинг дома работает, а не 403 «разрешённые корни не удалось разобрать» на весь владелец.
    [Fact]
    public async Task List_BrokenProjectRoot_SkippedWithWarning()
    {
        if (OperatingSystem.IsWindows()) return; // ссылка на каталог требует привилегий; CI и дев-машины — Linux

        var baseDir = Path.Combine(_factory.TempDir, "brk-" + Guid.NewGuid().ToString("N")[..8]);
        var inner = Path.Combine(baseDir, "inner");
        Directory.CreateDirectory(inner);
        var create = await _client.PostAsJsonAsync("/api/projects", new { name = "broken-proj", rootPath = inner, createDirectory = false });
        create.EnsureSuccessStatusCode();

        // ломаем путь корня ПОСЛЕ создания: цикл ссылок «inner → inner» канонизации не поддаётся
        Directory.Delete(inner);
        Directory.CreateSymbolicLink(inner, "inner");

        var marker = "brk-marker-" + Guid.NewGuid().ToString("N")[..8];
        Directory.CreateDirectory(Path.Combine(Home, marker));

        var list = await ListAsync(); // дом: до правки здесь был 403 на весь листинг

        // листинг дома жив: форма массива сохранена и свой каталог-маркер виден
        var names = list.EnumerateArray().Select(e => e.GetProperty("name").GetString()).ToList();
        names.Should().Contain(marker);
    }

    // NUL в пути: ни один syscall его не примет, а .NET на GetFullPath/Canonical с NUL
    // на Unix бросает — контроллер отвергает раньше с текстом (400), не 500.
    [Fact]
    public async Task List_NulInPath_ReturnsError()
    {
        var poisoned = Path.Combine(Home, "nul\0poison");

        var response = await _client.GetAsync($"/api/projects/folders?path={Uri.EscapeDataString(poisoned)}");

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }
}
