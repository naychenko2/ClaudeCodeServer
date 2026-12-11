using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using Microsoft.Extensions.DependencyInjection;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Controllers;

// B1b: CRUD записей реестра специальностей-данных (api/specialties/custom) — единственный
// путь записи, под ролью admin. Валидация §2 разреза (8 причин 400), 409 на занятый ключ,
// удаление вместе с записью настроек, конкурентные сценарии и разбор specialty у персоны.
[Trait("Category", "Host")]
public class SpecialtiesCustomControllerTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _admin;
    private readonly HttpClient _user;

    public SpecialtiesCustomControllerTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _admin = factory.CreateAuthenticatedClient();
        _user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    private SpecialtyRegistryStore Registry() =>
        _factory.Services.GetRequiredService<SpecialtyRegistryStore>();

    private static string Unique(string hint) =>
        "z" + hint + Guid.NewGuid().ToString("N")[..10];

    private static SpecialtyDefinition Definition(string key, string? label = null) => new()
    {
        Key = key,
        Label = label ?? "Подпись " + key,
        Description = "Пилот",
        Base = PersonaSpecialty.Reviewer,
        Icon = "shield",
        Color = "red",
    };

    private void Seed(string key, string? label = null) =>
        Registry().Upsert(key, Definition(key, label)).Should().BeNull();

    private static object Body(string? label = "Подпись", string baseKey = "reviewer",
        string icon = "shield", string color = "red", object[]? promptSections = null) => new
    {
        label,
        description = "Описание",
        @base = baseKey,
        icon,
        color,
        promptSections,
    };

    // --- CRUD happy path ---

    [Fact]
    public async Task CRUD_СозданиеПравкаЧтениеУдаление()
    {
        var key = Unique("crud");
        try
        {
            var create = await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", Body("Подпись CRUD"));
            create.StatusCode.Should().Be(HttpStatusCode.OK);
            var created = await create.Content.ReadFromJsonAsync<JsonElement>();
            created.GetProperty("key").GetString().Should().Be(key);
            created.GetProperty("custom").GetBoolean().Should().BeTrue();
            created.GetProperty("base").GetString().Should().Be("reviewer");
            created.GetProperty("icon").GetString().Should().Be("shield");

            // Каталог: запись видна с custom:true, base, contract, promptSections
            var list = (await (await _user.GetAsync("/api/specialties")).Content
                .ReadFromJsonAsync<JsonElement>()).EnumerateArray()
                .ToDictionary(i => i.GetProperty("key").GetString()!);
            list.Should().ContainKey(key);
            list[key].GetProperty("custom").GetBoolean().Should().BeTrue();
            list[key].GetProperty("base").GetString().Should().Be("reviewer");
            list[key].TryGetProperty("contract", out _).Should().BeTrue();

            // Одна специальность
            var one = await (await _user.GetAsync($"/api/specialties/{key}")).Content
                .ReadFromJsonAsync<JsonElement>();
            one.GetProperty("label").GetString().Should().Be("Подпись CRUD");
            one.GetProperty("custom").GetBoolean().Should().BeTrue();

            // Правка
            var put = await _admin.PutAsJsonAsync($"/api/specialties/custom/{key}", Body("Подпись CRUD v2"));
            put.StatusCode.Should().Be(HttpStatusCode.OK);
            (await put.Content.ReadFromJsonAsync<JsonElement>())
                .GetProperty("label").GetString().Should().Be("Подпись CRUD v2");

            // Удаление
            (await _admin.DeleteAsync($"/api/specialties/custom/{key}")).StatusCode
                .Should().Be(HttpStatusCode.NoContent);
            var after = (await (await _admin.GetAsync("/api/specialties")).Content
                .ReadFromJsonAsync<JsonElement>()).EnumerateArray()
                .Select(i => i.GetProperty("key").GetString()).ToList();
            after.Should().NotContain(key);
        }
        finally
        {
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task Create_ОтказыПоТаблицеПричин()
    {
        var cases = new (string Name, string Key, object Body)[]
        {
            ("key", "Bad_Key", Body()),
            ("label", Unique("lbl"), Body(label: "")),
            ("base", Unique("bs"), Body(baseKey: "none")),
            ("icon", Unique("ic"), Body(icon: "no-such-icon")),
            ("color", Unique("cl"), Body(color: "no-such-color")),
            ("section id", Unique("sc"), Body(promptSections: [new { id = "no-such", enabled = true }])),
            ("text>1024", Unique("tx"),
                Body(promptSections: [new { id = "roleRules", enabled = true, text = new string('x', 1025) }])),
        };

        foreach (var (name, key, body) in cases)
        {
            var response = await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", body);
            response.StatusCode.Should().Be(HttpStatusCode.BadRequest, $"причина «{name}» обязана дать 400");
            var error = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString();
            error.Should().NotBeNullOrWhiteSpace();
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task Create_ПятьдесятПерваяЗапись_400()
    {
        var registry = Registry();
        // Состояние реестра в классе не должно влиять на потолок: начинаем с пустого
        foreach (var existing in registry.All()) registry.Delete(existing.Key);

        var keys = Enumerable.Range(0, SpecialtyRegistryStore.MaxEntries)
            .Select(i => Unique("bulk") + "x" + i)
            .ToList();
        try
        {
            foreach (var key in keys)
                registry.Upsert(key, Definition(key)).Should().BeNull();

            var fiftyFirst = Unique("over");
            var response = await _admin.PostAsJsonAsync($"/api/specialties/custom/{fiftyFirst}", Body());
            response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
            (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString()
                .Should().Contain(SpecialtyRegistryStore.MaxEntries.ToString());
        }
        finally
        {
            foreach (var key in keys) registry.Delete(key);
        }
    }

    // --- 409 и удаление вместе с настройками ---

    [Fact]
    public async Task Delete_ЗанятогоКлюча_409_СЧисломПерсон()
    {
        var key = Unique("busy");
        Seed(key);
        var name = "Занятая персона " + key;
        var created = await _user.PostAsJsonAsync("/api/personas", new { name, specialty = key });
        created.StatusCode.Should().Be(HttpStatusCode.OK);
        var personaId = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        try
        {
            var response = await _admin.DeleteAsync($"/api/specialties/custom/{key}");
            response.StatusCode.Should().Be(HttpStatusCode.Conflict);
            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            body.GetProperty("personas").GetInt32().Should().Be(1);
            body.GetProperty("names").EnumerateArray().Select(n => n.GetString())
                .Should().Contain(name);
        }
        finally
        {
            await _user.DeleteAsync($"/api/personas/{personaId}");
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task Delete_СвободногоКлюча_УдаляетЗаписьНастроек_ДругиеЦелы()
    {
        var key = Unique("set");
        Seed(key);
        try
        {
            var layer = new
            {
                specialties = new Dictionary<string, object>
                {
                    [key] = new { access = "readOnly" },
                    ["analyst"] = new { access = "readOnly" },
                },
                presets = Array.Empty<object>(),
            };
            (await _admin.PutAsJsonAsync("/api/specialties/settings/global", layer)).StatusCode
                .Should().Be(HttpStatusCode.OK);

            (await _admin.DeleteAsync($"/api/specialties/custom/{key}")).StatusCode
                .Should().Be(HttpStatusCode.NoContent);

            var settings = await (await _admin.GetAsync("/api/specialties/settings")).Content
                .ReadFromJsonAsync<JsonElement>();
            var specialties = settings.GetProperty("global").GetProperty("specialties");
            specialties.TryGetProperty(key, out _).Should().BeFalse("запись настроек удалена вместе с реестром");
            specialties.TryGetProperty("analyst", out _).Should().BeTrue("данные других ключей целы");
        }
        finally
        {
            await _admin.PutAsJsonAsync("/api/specialties/settings/global", new
            {
                specialties = new Dictionary<string, object>(),
                presets = Array.Empty<object>(),
            });
            Registry().Delete(key);
        }
    }

    // --- Конкурентность ---

    [Fact]
    public async Task Delete_ДваждыПараллельно_ОдинУспех_ВторойБезИсключения()
    {
        var key = Unique("race");
        Seed(key);
        try
        {
            var url = $"/api/specialties/custom/{key}";
            var first = _admin.DeleteAsync(url);
            var second = _admin.DeleteAsync(url);
            var statuses = (await Task.WhenAll(first, second)).Select(r => r.StatusCode).ToList();

            statuses.Count(s => s == HttpStatusCode.NoContent).Should().Be(1, "успех ровно один");
            statuses.Should().OnlyContain(s => s == HttpStatusCode.NoContent
                || s == HttpStatusCode.NotFound || s == HttpStatusCode.Conflict,
                "второй получает 404/409, а не 500");
            Registry().TryGetByKey(key, out _).Should().BeFalse("файл реестра не разошёлся с ответом");
            var settings = await (await _admin.GetAsync("/api/specialties/settings")).Content
                .ReadFromJsonAsync<JsonElement>();
            settings.GetProperty("global").GetProperty("specialties").TryGetProperty(key, out _)
                .Should().BeFalse("запись настроек тоже удалена");
        }
        finally
        {
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task Delete_ПараллельноССозданиемПерсоны_КлючБезопасенКакNone()
    {
        var key = Unique("racep");
        Seed(key);
        var name = "Гонка " + key;
        string? personaId = null;
        try
        {
            var createTask = _user.PostAsJsonAsync("/api/personas", new { name, specialty = key });
            var deleteTask = _admin.DeleteAsync($"/api/specialties/custom/{key}");
            var created = await createTask;
            var deleted = await deleteTask;

            created.StatusCode.Should().BeOneOf(HttpStatusCode.OK, HttpStatusCode.BadRequest);
            deleted.StatusCode.Should().BeOneOf(HttpStatusCode.NoContent, HttpStatusCode.Conflict,
                HttpStatusCode.NotFound);

            if (created.StatusCode == HttpStatusCode.OK)
            {
                personaId = (await created.Content.ReadFromJsonAsync<JsonElement>())
                    .GetProperty("id").GetString()!;
                // Персона с неизвестным ключом ведёт себя как None — исключения нет (fail-closed)
                var personas = _factory.Services.GetRequiredService<PersonaManager>();
                var registry = _factory.Services.GetRequiredService<ISpecialtyRegistry>();
                var stored = personas.GetAllInternal().Single(p => p.Id == personaId);
                var persona = personas.Get(personaId, stored.OwnerId);
                persona.Should().NotBeNull();
                var resolved = registry.Resolve(persona!);
                if (!Registry().TryGetByKey(key, out _))
                    resolved.Behaviour.Should().Be(PersonaSpecialty.None,
                        "удалённый ключ читается как None, а не как исключение");
            }
        }
        finally
        {
            if (personaId is not null) await _user.DeleteAsync($"/api/personas/{personaId}");
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task НастройкиДляУдалённогоКлюча_400_ДругиеКлючиЦелы()
    {
        var key = Unique("orphan");
        Seed(key);
        try
        {
            // Настройка для ключа реестра принимается (ключ известен)
            var withCustom = new
            {
                specialties = new Dictionary<string, object>
                {
                    [key] = new { access = "readOnly" },
                    ["analyst"] = new { access = "readOnly" },
                },
                presets = Array.Empty<object>(),
            };
            (await _admin.PutAsJsonAsync("/api/specialties/settings/global", withCustom)).StatusCode
                .Should().Be(HttpStatusCode.OK);

            // Запись реестра исчезла (гонка с DELETE) — ключ становится неизвестным
            Registry().Delete(key).Should().BeNull();

            // PUT с осиротевшим ключом отвергается валидацией
            var orphaned = await _admin.PutAsJsonAsync("/api/specialties/settings/global", withCustom);
            orphaned.StatusCode.Should().Be(HttpStatusCode.BadRequest);

            // Осиротевшая запись в сторе других ключей не теряет
            var settings = await (await _admin.GetAsync("/api/specialties/settings")).Content
                .ReadFromJsonAsync<JsonElement>();
            settings.GetProperty("global").GetProperty("specialties").TryGetProperty("analyst", out _)
                .Should().BeTrue("сохранённые данные других ключей целы");
        }
        finally
        {
            await _admin.PutAsJsonAsync("/api/specialties/settings/global", new
            {
                specialties = new Dictionary<string, object>(),
                presets = Array.Empty<object>(),
            });
            Registry().Delete(key);
        }
    }

    // --- Разбор specialty у персоны (REST-путь; MCP идёт через тот же CrudService) ---

    [Fact]
    public async Task Persona_СозданиеСКлючомРеестра_СтавитSpecialtyKey()
    {
        var key = Unique("pers");
        Seed(key);
        var name = "Ревьюер данных " + key;
        string? personaId = null;
        try
        {
            var response = await _user.PostAsJsonAsync("/api/personas", new { name, specialty = key });
            response.StatusCode.Should().Be(HttpStatusCode.OK);
            var persona = await response.Content.ReadFromJsonAsync<JsonElement>();
            personaId = persona.GetProperty("id").GetString()!;
            persona.GetProperty("specialty").GetString().Should().Be("none", "Д1: ключ ⇒ enum None");
            persona.GetProperty("specialtyKey").GetString().Should().Be(key);

            // Смена на встроенную — ключ снимается, enum пишется
            var updated = await _user.PutAsJsonAsync($"/api/personas/{personaId}", new { specialty = "reviewer" });
            updated.StatusCode.Should().Be(HttpStatusCode.OK);
            var back = await updated.Content.ReadFromJsonAsync<JsonElement>();
            back.GetProperty("specialty").GetString().Should().Be("reviewer");
            back.GetProperty("specialtyKey").ValueKind.Should().Be(JsonValueKind.Null);
        }
        finally
        {
            if (personaId is not null) await _user.DeleteAsync($"/api/personas/{personaId}");
            Registry().Delete(key);
        }
    }

    [Fact]
    public async Task Persona_НеизвестнаяСпециальность_400СоСписком()
    {
        var response = await _user.PostAsJsonAsync("/api/personas",
            new { name = "Неизвестная " + Unique("gh"), specialty = "ghostSpecialty" });

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var error = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("error").GetString();
        error.Should().Contain("Неизвестная специальность: ghostSpecialty");
        error.Should().Contain("reviewer", "отказ перечисляет известные ключи");
    }
}
