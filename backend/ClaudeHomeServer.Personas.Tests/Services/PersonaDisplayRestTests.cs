using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// REST-половина единой точки отображаемых значений (эпик 95956633, шаг 2):
// GET-ручки персон отдают role/avatar, посчитанные PersonaDisplayResolver'ом —
// унаследованная роль проектной персоны показывается подписью специальности,
// own-записи не меняются, name не подменяется. Унаследованные значения НЕ
// материализуются: запись personas.json остаётся в своей форме.
[Trait("Category", "Host")]
public class PersonaDisplayRestTests : IClassFixture<PersonaDisplayRestTests.Hosts>
{
    // Хост на КЛАСС (храповик HostPerClassRatchetGuardTests): конфигурация одна,
    // каждый тест заводит свои проект и персону — общего изменяемого состояния нет
    public sealed class Hosts : TestWebApplicationFactory;

    private readonly Hosts _factory;

    public PersonaDisplayRestTests(Hosts hosts) => _factory = hosts;

    private async Task<string> CreateProjectAsync(HttpClient client, string name)
    {
        var resp = await client.PostAsJsonAsync("/api/projects",
            new { name, createDirectory = true, rootPath = Path.Combine(_factory.TempDir, name) });
        resp.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
        return doc.RootElement.GetProperty("id").GetString()!;
    }

    [Fact]
    public async Task ПроектнаяПерсона_СпискиИЧтение_ОтдаютРольСпециальности()
    {
        var client = _factory.CreateAuthenticatedClient();
        var projectId = await CreateProjectAsync(client, "Проект_отображения");

        // Создание проектной персоны: specialty задана, явных значений нет —
        // волна 1 дала ей наследование обоих источников по умолчанию
        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Майя",
            scope = "project",
            projectId,
            specialty = "designer",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var createdDoc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = createdDoc.RootElement.GetProperty("id").GetString()!;

        // Ответ создания: role — отображаемая (подпись специальности), name — исходное имя
        var createdRole = createdDoc.RootElement.GetProperty("role").GetString();
        createdRole.Should().Be("Дизайнер", "унаследованная роль показывается подписью специальности");
        createdDoc.RootElement.GetProperty("name").GetString().Should().Be("Майя",
            "name не подменяется на «Роль (Имя)»");
        createdDoc.RootElement.GetProperty("avatar").GetProperty("kind").GetString()
            .Should().Be("initials", "унаследованная картинка до хранилища специальностей — штатный фолбэк");
        createdDoc.RootElement.GetProperty("inheritance").GetProperty("role").GetBoolean().Should().BeTrue();

        // Список проекта: та же роль, что в ответе создания
        var list = await client.GetAsync($"/api/personas?scope=project&projectId={projectId}");
        list.EnsureSuccessStatusCode();
        using var listDoc = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
        var fromList = listDoc.RootElement.EnumerateArray()
            .Single(p => p.GetProperty("id").GetString() == personaId);
        fromList.GetProperty("role").GetString().Should().Be("Дизайнер");

        // Одиночное чтение — те же значения
        var single = await client.GetAsync($"/api/personas/{personaId}");
        single.EnsureSuccessStatusCode();
        using var singleDoc = JsonDocument.Parse(await single.Content.ReadAsStringAsync());
        singleDoc.RootElement.GetProperty("role").GetString().Should().Be("Дизайнер");
        singleDoc.RootElement.GetProperty("name").GetString().Should().Be("Майя");

        // Картинка: своего файла у персоны нет — ручка аватара отвечает прежним 404
        // (путь чтения не менялся; отображаемая картинка — в поле avatar ответа)
        var avatar = await client.GetAsync($"/api/personas/{personaId}/avatar");
        avatar.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task УнаследованнаяКартинкаСпециальности_ВиднаВGetИListЧерезШов()
    {
        // Дефект fd0a06fb (эпик 95956633): шов specialtyAvatar подключён к боевому
        // резолверу контроллера — унаследованная картинка специальности попадает в
        // отображаемый аватар персоны в REST (состояние стора — как после upload в
        // SpecialtiesController; файлы на диск не пишутся, резолвер читает ТОЛЬКО имя).
        // Ключ tester — не designer: хост класса общий, остальные тесты класса
        // для designer проверяют фолбэк «инициалы»
        var client = _factory.CreateAuthenticatedClient();
        var store = _factory.Services.GetRequiredService<ClaudeHomeServer.Services.Images.SpecialtyAvatarStore>();
        store.Set(new ClaudeHomeServer.Services.Images.SpecialtyAvatarState
        {
            Key = "tester",
            ImageFile = "avatar-specialty.png",
        });

        var projectId = await CreateProjectAsync(client, "Проект_шов_картинки");
        // Проекционная персона specialty=tester: оба источника наследуются по умолчанию
        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Майя",
            scope = "project",
            projectId,
            specialty = "tester",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var createdDoc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = createdDoc.RootElement.GetProperty("id").GetString()!;

        // Ответ создания: аватар — картинка специальности, не фолбэк «инициалы»
        createdDoc.RootElement.GetProperty("avatar").GetProperty("kind").GetString()
            .Should().Be("image", "унаследованная картинка специальности видна через шов резолвера");
        createdDoc.RootElement.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be("avatar-specialty.png");
        createdDoc.RootElement.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeTrue();

        // Одиночное чтение — та же картинка
        var single = await client.GetAsync($"/api/personas/{personaId}");
        single.EnsureSuccessStatusCode();
        using var singleDoc = JsonDocument.Parse(await single.Content.ReadAsStringAsync());
        singleDoc.RootElement.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        singleDoc.RootElement.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be("avatar-specialty.png");

        // Список — те же значения
        var list = await client.GetAsync($"/api/personas?scope=project&projectId={projectId}");
        list.EnsureSuccessStatusCode();
        using var listDoc = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
        var fromList = listDoc.RootElement.EnumerateArray()
            .Single(p => p.GetProperty("id").GetString() == personaId);
        fromList.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        fromList.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be("avatar-specialty.png");
    }

    [Fact]
    public async Task УнаследованныеЗначения_НеМатериализуютсяВХранилище()
    {
        var client = _factory.CreateAuthenticatedClient();
        var projectId = await CreateProjectAsync(client, "Проект_материализации");

        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Кузьма",
            scope = "project",
            projectId,
            specialty = "backendExecutor",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var createdDoc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = createdDoc.RootElement.GetProperty("id").GetString()!;
        createdDoc.RootElement.GetProperty("role").GetString().Should().Be("Исполнитель (бэкенд)",
            "своей роли у персоны нет, источник — наследуемый: показывается подпись специальности");

        // Запись в сторе: подписи специальности в записи НЕТ ( резолвер только читает
        // и проекцирует в ответ), признаки-источники на месте
        var storePath = Path.Combine(_factory.TempDir, "personas.json");
        using var store = JsonDocument.Parse(await File.ReadAllTextAsync(storePath));
        var record = store.RootElement.EnumerateArray()
            .Single(p => p.GetProperty("Id").GetString() == personaId);
        (record.TryGetProperty("Role", out var role) && role.ValueKind != JsonValueKind.Null)
            .Should().BeFalse("унаследованная роль не материализуется в запись");
        record.GetProperty("Inheritance").GetProperty("Role").GetBoolean().Should().BeTrue();
        record.GetProperty("Name").GetString().Should().Be("Кузьма");
    }

    [Fact]
    public async Task ФлагСнят_СвоиЗначения_ЯвноеПобеждаетНаследованиеВGetИList()
    {
        // Кросс-канальный контракт «явное значение побеждает наследование» (доработка
        // шага 2, ревью карточки c3aa96b3): явное действие человека (своя роль + своя
        // картинка) снимает флаги наследования — отображение отдаёт собственные значения.
        // REST-половина пробы Глеба: Get и List — avatar.kind=image и тот же imageFile,
        // роль своя. Саму upload-пробу не дублирую — её пишет параллельная доработка шага 1.
        var client = _factory.CreateAuthenticatedClient();
        var ownerId = _factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        var personas = _factory.Services.GetRequiredService<PersonaManager>();
        var projectId = await CreateProjectAsync(client, "Проект_переопределения");

        // Проекционная персона специальности designer: оба источника наследуются по умолчанию
        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Майя",
            scope = "project",
            projectId,
            specialty = "designer",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var createdDoc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = createdDoc.RootElement.GetProperty("id").GetString()!;
        createdDoc.RootElement.GetProperty("role").GetString().Should().Be("Дизайнер",
            "до переопределения роль — наследуемая, источник — подпись специальности");

        // Явное действие человека: своя роль + своя картинка, флаги сняты
        personas.Update(personaId, ownerId, null, "Своя роль", null, null, null, null, null, null,
            null, null, null,
            inheritance: new PersonaInheritance { Role = false, Avatar = false });
        personas.SetAvatarImage(personaId, ownerId, "avatar-own.png");

        // GET: своя роль, своя картинка — не подпись специальности и не фолбэк «инициалы»
        var single = await client.GetAsync($"/api/personas/{personaId}");
        single.EnsureSuccessStatusCode();
        using var singleDoc = JsonDocument.Parse(await single.Content.ReadAsStringAsync());
        singleDoc.RootElement.GetProperty("role").GetString().Should().Be("Своя роль",
            "флаг снят — явное значение побеждает наследование");
        singleDoc.RootElement.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        singleDoc.RootElement.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be("avatar-own.png", "своя картинка отдаётся как есть");

        // Список: те же значения
        var list = await client.GetAsync($"/api/personas?scope=project&projectId={projectId}");
        list.EnsureSuccessStatusCode();
        using var listDoc = JsonDocument.Parse(await list.Content.ReadAsStringAsync());
        var fromList = listDoc.RootElement.EnumerateArray()
            .Single(p => p.GetProperty("id").GetString() == personaId);
        fromList.GetProperty("role").GetString().Should().Be("Своя роль");
        fromList.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        fromList.GetProperty("avatar").GetProperty("imageFile").GetString().Should().Be("avatar-own.png");
    }

    [Fact]
    public async Task ЛичнаяПерсонаБезПризнака_ОтдаётСвоиЗначенияКакРаньше()
    {
        var client = _factory.CreateAuthenticatedClient();

        var created = await client.PostAsJsonAsync("/api/personas", new
        {
            name = "Личная",
            role = "Свой автор",
            autoBindings = false,
        });
        created.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await created.Content.ReadAsStringAsync());
        var personaId = doc.RootElement.GetProperty("id").GetString()!;

        doc.RootElement.GetProperty("role").GetString().Should().Be("Свой автор",
            "запись без признака читается как собственные значения — поведение прежних персон не меняется");
        doc.RootElement.TryGetProperty("inheritance", out _)
            .Should().BeFalse("flag не выставляется личным персонам (WhenWritingNull)");

        // Legacy-запись (признака нет): собственная картинка видна согласованно —
        // тот же контракт «явное значение побеждает наследование» для записей без поля
        var ownerId = _factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        _factory.Services.GetRequiredService<PersonaManager>()
            .SetAvatarImage(personaId, ownerId, "avatar-legacy.png");

        var single = await client.GetAsync($"/api/personas/{personaId}");
        single.EnsureSuccessStatusCode();
        using var singleDoc = JsonDocument.Parse(await single.Content.ReadAsStringAsync());
        singleDoc.RootElement.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("image");
        singleDoc.RootElement.GetProperty("avatar").GetProperty("imageFile").GetString()
            .Should().Be("avatar-legacy.png");
    }
}