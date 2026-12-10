using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// Ячейки усилия персоны (фича tier-effort): REST PUT /api/personas/{id} и MCP personas_update.
// Значение сохраняется в стор (нижний регистр), без поля — не меняется, "" — очищает,
// незнакомое значение — 400. Отдельно: старый personas.json без полей усилия читается —
// три поля null, чат с такой персоной ведётся как прежде (сессия берёт persona.Effort).
[Trait("Category", "Host")]
public class PersonaEffortCellsApiTests : IClassFixture<PersonaEffortCellsApiTests.Hosts>
{
    // Хост на класс: конфигурация одна (храповик HostPerClassRatchet), каждый тест заводит
    // свою персону — пересечений между тестами нет. Фикстура сеет СТАРЫЙ personas.json
    // (формат до фичи tier-effort: полей effortStrong/effortMedium/effortWeak в нём нет)
    // до подъёма хоста — PersonaManager читает его в конструкторе (PersonaManager.Load).
    public sealed class Hosts : TestWebApplicationFactory
    {
        public const string SeededPersonaId = "seeded-old-persona-effort";

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            // users.json пишет база (Id у testuser случайный) — читаем его и сеём personas.json
            // старым форматом. Персона принадлежит testuser — видна через REST.
            using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(TempDir, "users.json")));
            var ownerId = doc.RootElement.GetProperty("users").EnumerateArray()
                .First(u => u.GetProperty("Username").GetString() == TestUsername)
                .GetProperty("Id").GetString()!;
            File.WriteAllText(Path.Combine(TempDir, "personas.json"), $$"""
                [
                  {
                    "Id": "{{SeededPersonaId}}",
                    "OwnerId": "{{ownerId}}",
                    "Name": "Старая персона",
                    "Role": "Роль",
                    "Scope": "global",
                    "Effort": "high",
                    "TierStrong": "sonnet",
                    "TierMedium": "haiku"
                  }
                ]
                """);
        }
    }

    private readonly Hosts _factory;
    private readonly HttpClient _client;

    public PersonaEffortCellsApiTests(Hosts hosts)
    {
        _factory = hosts;
        _client = _factory.CreateAuthenticatedClient();
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();

    // Стор персон на диске: путь тот же, что у PersonaManager (каталог DataPath = TempDir)
    private string StorePath => Path.Combine(_factory.TempDir, "personas.json");

    private async Task<string> CreateAsync(object body)
    {
        var resp = await _client.PostAsJsonAsync("/api/personas", body);
        resp.EnsureSuccessStatusCode();
        return (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
    }

    private async Task<HttpResponseMessage> PutAsync(string id, object body) =>
        await _client.PutAsJsonAsync($"/api/personas/{id}", body);

    // --- Старый файл без полей усилия (критерий Ш2: поведение прежнее) ---

    [Fact]
    public async Task СтарыйФайлБезПолейУсилия_ЧитаетсяИЧатВедётсяКакПрежде()
    {
        // Хост поднялся: стор прочитан, персона из старого файла жива
        var resp = await _client.GetAsync($"/api/personas/{Hosts.SeededPersonaId}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var persona = await resp.Content.ReadFromJsonAsync<JsonElement>();

        // Трёх полей усилия в файле не было — читаются как null (отсутствие ≠ ошибка)
        foreach (var field in new[] { "effortStrong", "effortMedium", "effortWeak" })
            (!persona.TryGetProperty(field, out var value) || value.ValueKind == JsonValueKind.Null)
                .Should().BeTrue($"{field}: в старом файле поля нет — чтение даёт null");

        // Старые поля сохранены — поведение прежнее
        persona.GetProperty("effort").GetString().Should().Be("high");
        persona.GetProperty("tierStrong").GetString().Should().Be("sonnet");

        // Чат с персоной пишется как прежде: сессия берёт Effort персоны (ChatCreation:
        // Effort = persona.Effort) — пустые ячейки усилия на это поведение не влияют
        var chat = await _client.PostAsJsonAsync($"/api/personas/{Hosts.SeededPersonaId}/chats",
            new { mode = "auto" });
        chat.EnsureSuccessStatusCode();
        var session = await chat.Content.ReadFromJsonAsync<JsonElement>();
        session.GetProperty("effort").GetString().Should().Be("high");
    }

    // --- REST: PUT /api/personas/{id} ---

    [Fact]
    public async Task Update_EffortStrong_СохраняетсяВСтореИВОтвете()
    {
        var id = await CreateAsync(new { name = "Денис" });

        var resp = await PutAsync(id, new { effortStrong = "high" });
        resp.EnsureSuccessStatusCode();

        Personas.Get(id, OwnerId)!.EffortStrong.Should().Be("high");
        // Поле доходит до ответа GET
        var fresh = await _client.GetFromJsonAsync<JsonElement>($"/api/personas/{id}");
        fresh.GetProperty("effortStrong").GetString().Should().Be("high");
    }

    [Fact]
    public async Task Update_БезПолейУсилия_СохранённоеНеЗатирает()
    {
        var id = await CreateAsync(new { name = "Денис", effortStrong = "high", effortMedium = "medium" });

        // Устаревший запрос без новых полей (только роль): null означает «не менять»,
        // записанное усилие не затирается
        var resp = await PutAsync(id, new { role = "Backend" });
        resp.EnsureSuccessStatusCode();

        var persona = Personas.Get(id, OwnerId)!;
        persona.EffortStrong.Should().Be("high", "null в DTO — «не менять», а не «очистить»");
        persona.EffortMedium.Should().Be("medium");
    }

    [Fact]
    public async Task Update_ПустаяСтрока_СбрасываетВNull()
    {
        var id = await CreateAsync(new { name = "Денис", effortStrong = "high" });

        var resp = await PutAsync(id, new { effortStrong = "" });
        resp.EnsureSuccessStatusCode();

        Personas.Get(id, OwnerId)!.EffortStrong.Should().BeNull();
    }

    [Fact]
    public async Task Update_ВерхнийРегистр_ХранитсяВНижнем()
    {
        var id = await CreateAsync(new { name = "Денис" });

        var resp = await PutAsync(id, new { effortStrong = "HIGH" });
        resp.EnsureSuccessStatusCode();

        // Валидация без учёта регистра, хранение в нижнем регистре (ModelCellRules)
        Personas.Get(id, OwnerId)!.EffortStrong.Should().Be("high");
    }

    [Fact]
    public async Task Update_Мусор_Отказ400()
    {
        var id = await CreateAsync(new { name = "Денис" });

        var resp = await PutAsync(id, new { effortStrong = "сверхмощный" });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        Personas.Get(id, OwnerId)!.EffortStrong.Should().BeNull("отказ не оставляет полуправку");
    }

    [Fact]
    public async Task Create_МусорВЯчейкеУсилия_Отказ400()
    {
        var resp = await _client.PostAsJsonAsync("/api/personas",
            new { name = "Денис", effortWeak = "не-шкала" });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // --- MCP: personas_update (тот же PersonasCrudService, что у REST) ---

    private async Task<string> ProjectChatAsync()
    {
        var project = await _client.PostAsJsonAsync("/api/projects", new { name = $"pt-{Guid.NewGuid():N}" });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        return (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
    }

    // arguments — полная модель вызова, включая id персоны
    private async Task<JsonElement> McpUpdateAsync(string sessionId, object arguments)
    {
        var resp = await _client.AsCaller(sessionId).PostAsJsonAsync($"/mcp/personas/{sessionId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new { name = "personas_update", arguments },
        });
        resp.EnsureSuccessStatusCode();
        return (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("result");
    }

    private static bool IsError(JsonElement r) => r.TryGetProperty("isError", out var e) && e.GetBoolean();

    [Fact]
    public async Task Mcp_Update_EffortStrong_ЗаписываетИОчищает()
    {
        var sessionId = await ProjectChatAsync();
        var id = await CreateAsync(new { name = "Денис" });

        var result = await McpUpdateAsync(sessionId, new { id, effortStrong = "high" });
        IsError(result).Should().BeFalse();
        Personas.Get(id, OwnerId)!.EffortStrong.Should().Be("high");

        // Поле в personas.json совпадает с ожидаемым (стор пишется PersonaManager.Save)
        using var store = JsonDocument.Parse(await File.ReadAllTextAsync(StorePath));
        var record = store.RootElement.EnumerateArray()
            .Single(p => p.GetProperty("Id").GetString() == id);
        record.GetProperty("EffortStrong").GetString().Should().Be("high");

        // "" — явный сброс (ContainsKey + StringArg, не OptionalArg)
        var cleared = await McpUpdateAsync(sessionId, new { id, effortStrong = "" });
        IsError(cleared).Should().BeFalse();
        Personas.Get(id, OwnerId)!.EffortStrong.Should().BeNull();
    }

    [Fact]
    public async Task Mcp_Update_БезПоляУсилия_НеМеняет()
    {
        var sessionId = await ProjectChatAsync();
        var id = await CreateAsync(new { name = "Денис", effortStrong = "high" });

        var result = await McpUpdateAsync(sessionId, new { id, role = "Backend" });

        IsError(result).Should().BeFalse();
        Personas.Get(id, OwnerId)!.EffortStrong.Should().Be("high");
    }

    // ── Ячейки усилия специальности (признак готовности Ш2: «сохраняется и читается через REST») ──
    // У SpecialtiesController нет своего DTO: провод — типы стора SpecialtySettingsLayer/
    // SpecialtyTemplateSettings (поля Effort* с Ш1), валидация шкалы и нормализация в нижний
    // регистр — в сторе (ValidateTemplateSettings/NormalizeTemplate). Тест закрепляет REST-оборот.
    [Fact]
    public async Task Speciality_Settings_EffortCells_ZapisyvaysyaIChitayutsya()
    {
        var put = await _client.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>
            {
                ["backendExecutor"] = new { tierStrong = "sonnet", effortStrong = "HIGH" },
            },
        });
        put.EnsureSuccessStatusCode();

        var get = await _client.GetFromJsonAsync<JsonElement>("/api/specialties/settings");
        var spec = get.GetProperty("global").GetProperty("specialties").GetProperty("backendExecutor");
        spec.GetProperty("effortStrong").GetString().Should().Be("high", "хранение в нижнем регистре");
        spec.GetProperty("tierStrong").GetString().Should().Be("sonnet");

        // Незнакомое усилие — та же шкала, что у ячеек персоны: 400, запись не меняется
        var bad = await _client.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>
            {
                ["backendExecutor"] = new { effortStrong = "сверхмощный" },
            },
        });
        bad.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    // ── Прямая сверка гейта тела ChangesModelSettings (КП-Б1) ─────────────────────────────
    // Для участника гейт через REST недостижим: в обычном общем проекте дверь атрибута
    // (ConfigurePersonas) отсекает Editor раньше гейта тела (строка «сменить ячейку усилия»
    // матрицы SharedProjectPersonaRightsTests держит именно атрибут — код project_scope),
    // а куратор проекта-предмета исключён из сверки модельных полей намеренно (модель и
    // уровни — его право). Поэтому состав полей закреплён прямым вызовом: мутация «убрать
    // effortStrong из ChangesModelSettings» краснит этот тест, e2e-строки — нет.

    private static UpdatePersonaRequest Req(string? effortStrong = null, string? effortMedium = null,
        string? effortWeak = null) => new(
        Name: null, Role: null, Description: null, SystemPrompt: null, Model: null, Effort: null,
        Scope: null, ProjectId: null, Color: null, Greeting: null, MemoryEnabled: null,
        EffortStrong: effortStrong, EffortMedium: effortMedium, EffortWeak: effortWeak);

    [Fact]
    public void ChangesModelSettings_ОтказываетПриСменеЯчеекУсилия()
    {
        var current = new Persona { Name = "Персона", EffortStrong = "high" };

        // Смена любой из трёх ячеек — изменение модельных полей владельца
        PersonasController.ChangesModelSettings(current, Req(effortStrong: "max")).Should().BeTrue(
            "смена effortStrong — поле владельца (КП-Б1)");
        PersonasController.ChangesModelSettings(current, Req(effortMedium: "low")).Should().BeTrue(
            "смена effortMedium — поле владельца (КП-Б1)");
        PersonasController.ChangesModelSettings(current, Req(effortWeak: "xhigh")).Should().BeTrue(
            "смена effortWeak — поле владельца (КП-Б1)");

        // Ячейка без изменения и отсутствие поля — не отказ (форма шлёт карточку целиком)
        PersonasController.ChangesModelSettings(current, Req(effortStrong: "high")).Should().BeFalse(
            "значение не изменилось — не отказ");
        // «HIGH» при «high» — не смена: ячейка нормализуется в нижний регистр при записи,
        // запись дала бы то же значение (хвост R1 п.4) — 403 не нужен
        PersonasController.ChangesModelSettings(current, Req(effortStrong: "HIGH")).Should().BeFalse(
            "то же значение ячейки в ином регистре — не смена (КП-Б1)");
        PersonasController.ChangesModelSettings(current, Req()).Should().BeFalse(
            "поля не переданы — не менять, не отказ");
        // "" при пустой текущей ячейке — сброс в null, изменения нет
        PersonasController.ChangesModelSettings(new Persona { Name = "Пустая" }, Req(effortStrong: ""))
            .Should().BeFalse("пустая ячейка и \"\" — одно состояние");
    }
}