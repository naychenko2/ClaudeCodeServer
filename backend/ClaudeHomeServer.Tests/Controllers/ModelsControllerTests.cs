using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

[Trait("Category", "Host")]
public class ModelsControllerTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;

    public ModelsControllerTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        // Рубильник инстанса «Общие проекты» (образец — SharedProjectChatCreateTests): нужен
        // тестам хвоста FIN3 — приватным делают только чат общего проекта. Флаг пользователя
        // включяется там же, в SharedProjectWithMemberAsync; без него общие проекты выключены
        // и остальные тесты класса не меняются.
        _factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
    }

    private string GetSecondUserId() =>
        _factory.Services.GetRequiredService<ClaudeHomeServer.Services.UserStore>()
            .GetAll().Single(u => u.Username == TestWebApplicationFactory.SecondUsername).Id;

    private string GetAdminUserId() =>
        _factory.Services.GetRequiredService<ClaudeHomeServer.Services.UserStore>()
            .GetAll().Single(u => u.Username == TestWebApplicationFactory.TestUsername).Id;

    [Fact]
    public async Task Get_WithoutToken_Returns401()
    {
        var client = _factory.CreateClient();
        var response = await client.GetAsync("/api/models");
        response.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    // Строка версий claude CLI — только админу. Без refresh: иначе в CI запустился бы
    // настоящий `claude --version` с таймаутом 15 с.
    [Fact]
    public async Task ClaudeCli_NonAdmin_Returns403()
    {
        var userClient = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var response = await userClient.GetAsync("/api/models/claude-cli");
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [Fact]
    public async Task ClaudeCli_Admin_ReturnsStatusShape()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var response = await admin.GetAsync("/api/models/claude-cli");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        body.TryGetProperty("current", out _).Should().BeTrue();
        body.TryGetProperty("latest", out _).Should().BeTrue();
        body.TryGetProperty("updateAvailable", out _).Should().BeTrue();
        body.TryGetProperty("checkedAt", out _).Should().BeTrue();
        // Список изменений и новые модели: в тестовом хосте сторож в сеть не ходит — пусто
        body.GetProperty("newModels").GetArrayLength().Should().Be(0);
        body.GetProperty("changes").GetArrayLength().Should().Be(0);
        body.GetProperty("hiddenCount").GetInt32().Should().Be(0);
        body.GetProperty("truncated").GetBoolean().Should().BeFalse();
    }

    [Fact]
    public async Task Get_AssignmentsRespectUserTierOverrides()
    {
        // Основной тестовый пользователь — admin (TestUsername), второй — user
        var admin = _factory.CreateAuthenticatedClient();
        var userClient = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        // Гарантируем известное состояние: у admin — личный strong, у user — наследование
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "admin-opus", medium = "", weak = "" });
        await userClient.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });

        // GET /api/models отдаёт resolved assignments с учётом caller-id
        var response = await admin.GetAsync("/api/models");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        var assignments = body.GetProperty("assignments");
        assignments.GetProperty("chat-new").GetString().Should().Be("admin-opus");

        // У второго пользователя личного слота нет — назначение chat-new должно совпадать
        // с глобальным (null, если глобальный тоже пуст)
        var userResponse = await userClient.GetAsync("/api/models");
        userResponse.StatusCode.Should().Be(HttpStatusCode.OK);
        var userBody = JsonSerializer.Deserialize<JsonElement>(await userResponse.Content.ReadAsStringAsync());
        var userAssignments = userBody.GetProperty("assignments");
        userAssignments.GetProperty("chat-new").GetString().Should().BeNull();
    }

    // Контракт /api/models: у каждого провайдера есть признак локальности
    // (providers[].isLocal) — фронт по нему узнаёт, что провайдер локальный, даже если
    // его ключ («local-test») фронту неизвестен. У облачного провайдера и у claude — false.
    [Fact]
    public async Task Get_ПризнакЛокальностиПровайдера()
    {
        using var factory = new TestWebApplicationFactory
        {
            ExtraConfig =
            {
                ["LlmProviders:local-test:DisplayName"] = "Локальный тестовый",
                ["LlmProviders:local-test:IsLocal"] = "true",
                ["LlmProviders:local-test:AnthropicBaseUrl"] = "http://127.0.0.1:8123",
                ["LlmProviders:cloud-test:DisplayName"] = "Облачный тестовый",
                ["LlmProviders:cloud-test:ApiKey"] = "test-key",
                ["LlmProviders:cloud-test:AnthropicBaseUrl"] = "https://api.example.com/anthropic",
            },
        };
        var client = factory.CreateAuthenticatedClient();

        var response = await client.GetAsync("/api/models");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        var providers = body.GetProperty("providers");

        providers.GetProperty("local-test").GetProperty("isLocal").GetBoolean().Should().BeTrue();
        providers.GetProperty("cloud-test").GetProperty("isLocal").GetBoolean().Should().BeFalse();
        providers.GetProperty("claude").GetProperty("isLocal").GetBoolean().Should().BeFalse();
    }

    // Контракт /api/models: ценовой класс провайдера (providers[].costTier).
    // На нём держится пилюля «дорого» на карточке подписки (дефект 401e7e56):
    // claude → дорого. Правило класса — в Core (SpendCostTiers).
    [Fact]
    public async Task Get_ЦеновойКлассПровайдера()
    {
        using var factory = new TestWebApplicationFactory();
        var client = factory.CreateAuthenticatedClient();

        var response = await client.GetAsync("/api/models");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        var providers = body.GetProperty("providers");

        providers.GetProperty("claude").GetProperty("costTier").GetString().Should().Be("expensive");
    }

    // Контракт /api/models (Р29): providers[].available — «провайдер может провести ход»
    // (единая точка LlmProviderAvailability). Пикер композера (Р30) скрывает группы с
    // available=false. Инцидент стенда RR: модели Claude висели в пикере без подписки
    // Anthropic, любой ход падал «Not logged in».
    [Fact]
    public async Task Get_ПризнакДоступностиПровайдера()
    {
        using var factory = new TestWebApplicationFactory
        {
            ExtraConfig =
            {
                ["LlmProviders:cloud-test:DisplayName"] = "Облачный тестовый",
                ["LlmProviders:cloud-test:ApiKey"] = "test-key",
                ["LlmProviders:cloud-test:AnthropicBaseUrl"] = "https://api.example.com/anthropic",
                // Запись без ключа (не локальный) — ход не пройдёт
                ["LlmProviders:empty-test:DisplayName"] = "Без ключа",
                ["LlmProviders:empty-test:AnthropicBaseUrl"] = "https://api.example.com/anthropic",
            },
        };
        var client = factory.CreateAuthenticatedClient();

        var response = await client.GetAsync("/api/models");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        var providers = body.GetProperty("providers");

        providers.GetProperty("cloud-test").GetProperty("available").GetBoolean().Should().BeTrue();
        providers.GetProperty("empty-test").GetProperty("available").GetBoolean().Should().BeFalse();

        // Тестовый хост: пул подписок пуст, профиль CLI пуст (TestWebApplicationFactory),
        // appsettings.Testing.json токенов не задаёт → claude недоступен. Env-токен
        // CLAUDE_CODE_OAUTH_TOKEN (если прод-машина экспортировала его в шелл) — вне
        // контроля теста, поэтому проверка claude срабатывает только на чистом env.
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN")))
            providers.GetProperty("claude").GetProperty("available").GetBoolean().Should().BeFalse();

        // Подписка в конфиге → claude доступен (то же правило, что в юнит-тестах
        // LlmProviderAvailabilityTests, но через живой ответ эндпоинта)
        using var factoryWithSub = new TestWebApplicationFactory
        {
            ExtraConfig = { ["ClaudeSubscriptions:second:OAuthToken"] = "tok-setup" },
        };
        var clientWithSub = factoryWithSub.CreateAuthenticatedClient();
        var responseWithSub = await clientWithSub.GetAsync("/api/models");
        responseWithSub.StatusCode.Should().Be(HttpStatusCode.OK);
        var bodyWithSub = JsonSerializer.Deserialize<JsonElement>(await responseWithSub.Content.ReadAsStringAsync());
        bodyWithSub.GetProperty("providers").GetProperty("claude").GetProperty("available")
            .GetBoolean().Should().BeTrue();
    }

    [Fact]
    public async Task Preview_ЯчейкаПерсоныБезУровня_ИдётМодельюЯчейки()
    {
        // п.3 (запись tierStrong через API) + п.1 (preview): персона с заполненной ячейкой,
        // без явного уровня, в чате персоны идёт моделью своей ячейки (source=persona-cell).
        var admin = _factory.CreateAuthenticatedClient();

        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Тест-превью",
            tierStrong = "persona-opus",
        });
        create.StatusCode.Should().Be(HttpStatusCode.OK);
        var persona = JsonSerializer.Deserialize<JsonElement>(await create.Content.ReadAsStringAsync());
        var personaId = persona.GetProperty("id").GetString()!;
        // Ячейка сохранена и отдаётся в ответе (п.3 — проброс полей)
        persona.GetProperty("tierStrong").GetString().Should().Be("persona-opus");

        var resp = await admin.GetAsync($"/api/models/preview?place=chat-persona&personaId={personaId}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var d = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        d.GetProperty("model").GetString().Should().Be("persona-opus");
        d.GetProperty("source").GetString().Should().Be("persona-cell");
        d.GetProperty("tier").GetString().Should().Be("strong");
        d.GetProperty("tierOrigin").GetString().Should().Be("place");
    }

    [Fact]
    public async Task PresetUsage_СчитаетМестаПоСторам()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var presetId = "pu-" + Guid.NewGuid().ToString("N");

        // Общий пресет
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Где я", steps = new[] { "tier:strong" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        // Ставим пресет в личный слот strong текущего админа
        (await admin.PutAsJsonAsync("/api/me/model-tiers",
            new { strong = $"preset:{presetId}", medium = "", weak = "" }))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var resp = await admin.GetAsync($"/api/models/presets/{presetId}/usage");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("presetId").GetString().Should().Be(presetId);
        body.GetProperty("count").GetInt32().Should().BeGreaterThan(0);
        var kinds = body.GetProperty("usages").EnumerateArray()
            .Select(u => u.GetProperty("kind").GetString()).ToList();
        kinds.Should().Contain("owner-slot");
    }

    [Fact]
    public async Task Preview_СпециальностьБезПерсоны_ПоАпи()
    {
        var admin = _factory.CreateAuthenticatedClient();
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>
            {
                ["backendExecutor"] = new { tierStrong = "spec-opus", defaultTier = "strong" },
            },
            presets = Array.Empty<object>(),
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        // Без personaId/place — превью карточки специальности: модель из ячейки специальности
        var resp = await admin.GetAsync("/api/models/preview?specialty=backendExecutor");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var d = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        d.GetProperty("model").GetString().Should().Be("spec-opus");
        d.GetProperty("source").GetString().Should().Be("specialty-cell");
        d.GetProperty("tier").GetString().Should().Be("strong");
        d.GetProperty("tierOrigin").GetString().Should().Be("specialty");
    }

    // B1a (приёмка c4): персона с ключом специальности-данных и Specialty=None. Превью
    // обязано резолвиться записью ключа в слое настроек — модель и усилие ячейки, источник
    // specialty-cell: иначе карточка показывала бы слот владельца, а ход пошёл бы иначе.
    [Fact]
    public async Task Preview_СпециальностьДанных_РезолвитсяЯчейкойКлюча()
    {
        using var factory = new TestWebApplicationFactory();
        var admin = factory.CreateAuthenticatedClient();
        var ownerId = factory.Services.GetRequiredService<UserStore>().GetAll()
            .Single(u => u.Username == TestWebApplicationFactory.TestUsername).Id;

        // Реестр специальностей-данных и запись настроек её ключа — те же синглтоны, что
        // видит контроллер превью (ключ реестра для валидации слоя — известный, И8).
        factory.Services.GetRequiredService<SpecialtyRegistryStore>().Upsert(
            "localCorrectnessReviewer", new SpecialtyDefinition
            {
                Key = "localCorrectnessReviewer",
                Label = "Локальный ревьюер корректности",
                Base = PersonaSpecialty.Reviewer,
                Icon = "shield",
                Color = "red",
            }, "test").Should().BeNull();
        factory.Services.GetRequiredService<SpecialtySettingsStore>().SetGlobal(new SpecialtySettingsLayer
        {
            Specialties =
            {
                ["localCorrectnessReviewer"] = new SpecialtyTemplateSettings
                {
                    DefaultTier = ModelTier.Strong,
                    TierStrong = "key-opus",
                    EffortStrong = "high",
                },
            },
        }).Should().BeNull();

        var persona = factory.Services.GetRequiredService<PersonaManager>().Create(
            ownerId, "Илья", role: null, description: null, systemPrompt: null,
            model: null, effort: null, scope: PersonaScope.Global, projectId: null,
            color: null, greeting: null, memoryEnabled: true,
            specialty: PersonaSpecialty.None, specialtyKey: "localCorrectnessReviewer");

        var resp = await admin.GetAsync($"/api/models/preview?place=chat-persona&personaId={persona.Id}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var d = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());

        d.GetProperty("model").GetString().Should().Be("key-opus");
        d.GetProperty("source").GetString().Should().Be("specialty-cell");
        d.GetProperty("tier").GetString().Should().Be("strong");
        d.GetProperty("tierOrigin").GetString().Should().Be("specialty");
        d.GetProperty("effort").GetString().Should().Be("high");
        d.GetProperty("effortSource").GetString().Should().Be("specialty-cell");
    }

    // --- Контекст задачи (дефект A1): превью = боевая формула ExecutorModel ---

    private static JsonElement D(HttpResponseMessage r)
    {
        // 200 (GET/PUT/DELETE) и 201 (POST-создания) — оба валидные успехи
        r.StatusCode.Should().BeOneOf(HttpStatusCode.OK, HttpStatusCode.Created);
        return JsonSerializer.Deserialize<JsonElement>(r.Content.ReadAsStringAsync().Result);
    }

    [Fact]
    public async Task Preview_Задача_УровеньРазворачиваетсяПоМатрицеПерсоныИсполнителя()
    {
        // Дефект A1: у задачи с уровнем strong и персоной-исполнителем с ячейкой «сильная»
        // подпись раньше показывала модель слота ВЛАДЕЛЬЦА. Превью обязано совпадать с боевой
        // формулой (ExecutorModel: уровень задачи → матрица персоны), а не со слотом.
        var admin = _factory.CreateAuthenticatedClient();
        // Слот владельца — заведомо другой модели, чтобы поймать регрессию «взял слот»
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "owner-slot-opus", medium = "", weak = "" });

        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Исполнитель превью",
            specialty = "backendExecutor",
            tierStrong = "persona-opus",
        });
        var persona = D(create);
        var personaId = persona.GetProperty("id").GetString()!;

        var taskResp = await admin.PostAsJsonAsync("/api/tasks", new
        {
            title = "Превью задачи",
            personaId,
            modelTier = "strong",
        });
        var task = D(taskResp);
        var taskId = task.GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?taskId={taskId}"));
        d.GetProperty("model").GetString().Should().Be("persona-opus",
            "уровень задачи разворачивается по матрице ПЕРСОНЫ-исполнителя (боевая формула ExecutorModel)");
        d.GetProperty("source").GetString().Should().Be("persona-cell");
        d.GetProperty("tier").GetString().Should().Be("strong");
        d.GetProperty("tierOrigin").GetString().Should().Be("task");
    }

    [Fact]
    public async Task Preview_Задача_УровеньСильнееЯвнойМоделиПерсоны()
    {
        // Боевая формула: при заданном уровне задачи явная модель персоны НЕ участвует —
        // превью не должно её показывать (дефект «подпись врёт», аудит §2 «Задача»).
        var admin = _factory.CreateAuthenticatedClient();

        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Персона с моделью",
            model = "persona-explicit-glm",
            tierWeak = "persona-haiku",
        });
        var personaId = D(create).GetProperty("id").GetString()!;

        var taskResp = await admin.PostAsJsonAsync("/api/tasks", new
        {
            title = "Уровень сильнее модели",
            personaId,
            modelTier = "weak",
        });
        var taskId = D(taskResp).GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?taskId={taskId}"));
        d.GetProperty("model").GetString().Should().Be("persona-haiku",
            "уровень задачи (weak) берёт слабую ячейку персоны, а не её явную модель");
        d.GetProperty("tierOrigin").GetString().Should().Be("task");
    }

    [Fact]
    public async Task Preview_ЗадачаБезУровня_МодельПерсоны()
    {
        // Без уровня задачи боевой ExecutorModel берёт модель персоны, без — её уровень
        // с дефолтом места tasks-executor (Strong).
        var admin = _factory.CreateAuthenticatedClient();

        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Персона без уровня задачи",
            model = "persona-explicit-glm",
        });
        var personaId = D(create).GetProperty("id").GetString()!;

        var taskResp = await admin.PostAsJsonAsync("/api/tasks", new
        {
            title = "Без уровня",
            personaId,
        });
        var taskId = D(taskResp).GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?taskId={taskId}"));
        d.GetProperty("model").GetString().Should().Be("persona-explicit-glm");
        d.GetProperty("source").GetString().Should().Be("persona-model");
    }

    [Fact]
    public async Task Preview_ЗадачаБезПерсоныИУровня_НазначениеМеста()
    {
        // Задача без персоны и уровня: боевая формула отдаёт null → сессия берёт модель
        // по назначению места tasks-executor. Превью падает туда же (с заглушкой-персоной).
        var admin = _factory.CreateAuthenticatedClient();
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "owner-slot-opus", medium = "", weak = "" });

        var taskResp = await admin.PostAsJsonAsync("/api/tasks", new { title = "Простая задача" });
        var taskId = D(taskResp).GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?taskId={taskId}"));
        d.GetProperty("model").GetString().Should().Be("owner-slot-opus",
            "без персоны и уровня задача идёт слотом владельца дефолта места (Strong)");
        d.GetProperty("source").GetString().Should().Be("owner-slot");
    }

    [Fact]
    public async Task Preview_ЗадачаЧужая_404()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        var taskResp = await admin.PostAsJsonAsync("/api/tasks", new { title = "Чужая задача" });
        var taskId = D(taskResp).GetProperty("id").GetString()!;

        (await user.GetAsync($"/api/models/preview?taskId={taskId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужая задача не раскрывается");
    }

    // --- Контекст чата (C1): превью = модель следующего хода сессии ---

    [Fact]
    public async Task Preview_Чат_ЗамороженнаяМодельИПутьЦепочки()
    {
        var admin = _factory.CreateAuthenticatedClient();
        // Слот strong = пресет: цепочка чата разворачивается в его шаги (B5 — путь цепочки)
        var presetId = "chat-" + Guid.NewGuid().ToString("N");
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Рабочий каскад", steps = new[] { "opus", "glm-5.2", "deepseek" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = $"preset:{presetId}", medium = "", weak = "" });

        // Новый чат: модель не задана явно → резолв по месту chat-new... под флагом
        // default-personas создаётся персона; спрашиваем превью без модели и проверяем
        // заморозку/цепочку на сессии с ЯВНОЙ моделью.
        var chatResp = await admin.PostAsJsonAsync("/api/chats", new { mode = "auto", model = "glm-5.2" });
        var chat = D(chatResp);
        var chatId = chat.GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?sessionId={chatId}"));
        // Явная модель чата заморожена (C1): путь = модель + хвост её тира (слот strong =
        // пресет «opus, glm-5.2, deepseek», glm-5.2 — второй шаг → хвост после неё)
        d.GetProperty("model").GetString().Should().Be("glm-5.2");
        d.GetProperty("frozen").GetBoolean().Should().BeTrue();
        d.GetProperty("source").GetString().Should().Be("explicit");
        var chain = d.GetProperty("chain").EnumerateArray().Select(c => c.GetString()).ToList();
        chain.Should().ContainInOrder(new[] { "glm-5.2", "deepseek" },
            "хвост тира: шаги цепочки слота strong после позиции glm-5.2");
    }

    [Fact]
    public async Task Preview_ЧатСоПустымиСлотами_Незаморожен_РешаетCLI()
    {
        var admin = _factory.CreateAuthenticatedClient();
        // Все слоты пусты (личные сброшены, глобальные не заданы): модель места не
        // резолвится — Session.Model остаётся пустой, чат НЕ заморожен (C1), ход решает CLI
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });

        var chatResp = await admin.PostAsJsonAsync("/api/chats", new { mode = "auto", model = (string?)null });
        var chatId = D(chatResp).GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?sessionId={chatId}"));
        d.GetProperty("model").GetString().Should().BeNull("пустые слоты — модель не определена, решает CLI");
        d.GetProperty("frozen").GetBoolean().Should().BeFalse("нечего замораживать: сессия без модели");
    }

    [Fact]
    public async Task Preview_ЧужойЧат_404()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        var chatResp = await admin.PostAsJsonAsync("/api/chats", new { mode = "auto", model = "glm-5.2" });
        var chatId = D(chatResp).GetProperty("id").GetString()!;

        (await user.GetAsync($"/api/models/preview?sessionId={chatId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужая сессия не раскрывается");
    }

    // --- Усилие в превью «Сейчас пойдёт» (фича tier-effort, Ш4) ---
    // Wire-имена: effort (сырое значение из ячейки/Persona.Effort), effortSource
    // (persona-cell | specialty-cell | persona-effort | null), effortApplied
    // (единственная подгонка EffortFor — ровно то, что уедет в --effort хода).

    [Fact]
    public async Task Preview_EffortApplied_EffortForPodnimaetZnachenieYacheiki()
    {
        // Провайдер с SupportedEfforts [low, medium, xhigh]: усилие ячейки «max»
        // подгоняется ближайшим снизу — «xhigh». effort — сырое значение ячейки,
        // effortApplied — результат той же единственной точки EffortFor.
        using var factory = new TestWebApplicationFactory
        {
            ExtraConfig =
            {
                ["LlmProviders:local-test:Models:0:Id"] = "test-effort-model",
                ["LlmProviders:local-test:SupportedEfforts:0"] = "low",
                ["LlmProviders:local-test:SupportedEfforts:1"] = "medium",
                ["LlmProviders:local-test:SupportedEfforts:2"] = "xhigh",
            },
        };
        var admin = factory.CreateAuthenticatedClient();
        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Превью усилия",
            tierStrong = "test-effort-model",
            effortStrong = "max",
        });
        var persona = D(create);
        var personaId = persona.GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?place=chat-persona&personaId={personaId}"));
        d.GetProperty("model").GetString().Should().Be("test-effort-model");
        d.GetProperty("effort").GetString().Should().Be("max", "сырое значение ячейки персоны");
        d.GetProperty("effortSource").GetString().Should().Be("persona-cell");
        d.GetProperty("effortApplied").GetString().Should().Be("xhigh",
            "EffortFor: ближайший снизу по шкале для SupportedEfforts [low, medium, xhigh]");
    }

    [Fact]
    public async Task Preview_EffortYacheikiPersonySileysheEffortPoUmolchaniyu()
    {
        // У персоны заданы и ячейка усилия «сильная» («high»), и усилие по умолчанию
        // («medium»). Превью обязано показывать значение выигравшей ячейки (persona-cell),
        // а не фолбэк Persona.Effort — иначе мутация «вернуть persona.Effort» прошла бы.
        var admin = _factory.CreateAuthenticatedClient();
        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Ячейка усилия",
            tierStrong = "persona-opus",
            effortStrong = "high",
            effort = "medium",
        });
        var persona = D(create);
        var personaId = persona.GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?place=chat-persona&personaId={personaId}"));
        d.GetProperty("model").GetString().Should().Be("persona-opus");
        d.GetProperty("effort").GetString().Should().Be("high",
            "усилие выигравшей ячейки, а не усилие по умолчанию персоны");
        d.GetProperty("effortSource").GetString().Should().Be("persona-cell");
        d.GetProperty("effortApplied").GetString().Should().Be("high",
            "модель не известна провайдеру — EffortFor отдаёт значение как есть");
    }

    [Fact]
    public async Task Preview_EffortParitetSSessieejSozdannoyPersonoy()
    {
        // Паритет (разрез §3 «сверка швов»): превью effort для персоны побайтно равно
        // Session.Effort, записанному CreatePersonaChatAsync (POST /api/personas/{id}/chats)
        // в той же конфигурации. Персона с явной моделью и усилием по умолчанию:
        // резолв отдаёт Persona.Effort (persona-effort) — та же ветка, что у фабрики чатов.
        var admin = _factory.CreateAuthenticatedClient();
        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Паритет усилия",
            model = "glm-5.2",
            effort = "high",
        });
        var persona = D(create);
        var personaId = persona.GetProperty("id").GetString()!;

        var chatResp = await admin.PostAsJsonAsync($"/api/personas/{personaId}/chats", new { });
        var chat = D(chatResp);
        var sessionEffort = chat.GetProperty("effort").GetString();
        sessionEffort.Should().Be("high", "фабрика чатов записывает усилие персоны в сессию");

        var d = D(await admin.GetAsync($"/api/models/preview?place=chat-persona&personaId={personaId}"));
        d.GetProperty("effortSource").GetString().Should().Be("persona-effort");
        d.GetProperty("effort").GetString().Should().Be(sessionEffort,
            "превью effort побайтно равно Session.Effort, записанному CreatePersonaChatAsync");
    }

    [Fact]
    public async Task Preview_ZamorozhennyChatPokazyvaetZapisannyEffortPosleSmenyNastroek()
    {
        // Замороженный чат показывает фактическое записанное Session.Effort, а не
        // пересчёт из настроек: даже если усилие персоны и её ячейка с тех пор изменились.
        var admin = _factory.CreateAuthenticatedClient();
        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Заморозка усилия",
            model = "glm-5.2",
            effort = "high",
        });
        var persona = D(create);
        var personaId = persona.GetProperty("id").GetString()!;

        var chatResp = await admin.PostAsJsonAsync($"/api/personas/{personaId}/chats", new { });
        var chat = D(chatResp);
        var chatId = chat.GetProperty("id").GetString()!;
        chat.GetProperty("effort").GetString().Should().Be("high");

        // Настройки персоны меняются ПОСЛЕ создания чата: усилие по умолчанию и ячейка
        (await admin.PutAsJsonAsync($"/api/personas/{personaId}", new
        {
            effort = "medium",
            effortStrong = "xhigh",
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        var d = D(await admin.GetAsync($"/api/models/preview?sessionId={chatId}"));
        d.GetProperty("frozen").GetBoolean().Should().BeTrue("модель чата записана при создании");
        d.GetProperty("effort").GetString().Should().Be("high",
            "записанное усилие чата, а не изменившиеся настройки персоны");
        d.GetProperty("effortSource").GetString().Should().BeNull(
            "значение — факт сессии, источник текущего резолва не подставляется");
    }

    [Fact]
    public async Task Preview_NezamorozhennyChat_BezPersony_PokazyvaetZapisannySessionEffort()
    {
        // Сверка швов (в) п.3: незамороженный чат (пустая Model) без персоны в запросе —
        // превью обязано показывать записанный Session.Effort: ход берёт Info.Effort
        // (ClaudeSession.cs:4218), усилие чата ходом никогда не перерезолвится.
        // Мутация «вернуть .WithEffort только в frozen-ветку» — этот тест краснеет.
        var admin = _factory.CreateAuthenticatedClient();
        // Все слоты пусты: модель чата не резолвится — чат НЕ заморожен (тот же приём,
        // что у Preview_ЧатСоПустымиСлотами_Незаморожен_РешаетCLI)
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });

        var chatResp = await admin.PostAsJsonAsync("/api/chats",
            new { mode = "auto", model = (string?)null, effort = "high" });
        var chatId = D(chatResp).GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?sessionId={chatId}"));
        d.GetProperty("frozen").GetBoolean().Should().BeFalse("модели чата нет — замораживать нечего");
        d.GetProperty("effort").GetString().Should().Be("high",
            "записанный Session.Effort — то же значение, которое возьмёт ход");
        d.GetProperty("effortSource").GetString().Should().BeNull(
            "значение — факт сессии, источник текущего резолва не подставляется");
    }

    [Fact]
    public async Task Preview_Задача_EffortPersonyBezYacheek_RavenEffortIspolnitelya()
    {
        // R2-Ш4 (major 1): превью задачи копирует Persona.Effort. Персона-исполнитель с
        // effort="high" и пустыми Effort*-ячейками: боевой ExecutorRoute падает на фолбэк
        // persona.Effort (ModelAssignmentResolver.cs:92,544) и TaskExecutionService пишет
        // его в Session.Effort сессии исполнителя (TaskExecutionService.cs:405,411).
        // Превью ?taskId= обязано показывать то же значение — инвариант «что уедет в ход,
        // то и показано». Мутация «убрать Effort = persona.Effort из снимка TaskPreview»
        // — этот тест краснеет (effort станет null).
        var admin = _factory.CreateAuthenticatedClient();
        // Слот strong — известная модель: у персоны нет ячеек, уровень задачи не задан,
        // разворот падает на слот владельца (модель в превью есть — усилие рядом с ней)
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "owner-slot-opus", medium = "", weak = "" });

        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Усилие без ячеек",
            effort = "high",
        });
        var personaId = D(create).GetProperty("id").GetString()!;

        var taskResp = await admin.PostAsJsonAsync("/api/tasks", new
        {
            title = "Паритет усилия исполнителя",
            personaId,
        });
        var taskId = D(taskResp).GetProperty("id").GetString()!;

        var d = D(await admin.GetAsync($"/api/models/preview?taskId={taskId}"));
        d.GetProperty("effort").GetString().Should().Be("high",
            "фолбэк Persona.Effort — превью задачи не теряет усилие персоны без ячеек");
        d.GetProperty("effortSource").GetString().Should().Be("persona-effort");

        // Паритет с Session.Effort исполнителя: боевой запуск пишет в сессию усилие
        // ExecutorRoute (TaskExecutionService.cs:405→411) — тот же резолвер, что у превью
        var resolver = _factory.Services
            .GetRequiredService<ClaudeHomeServer.Services.Llm.ModelAssignmentResolver>();
        var tasks = _factory.Services.GetRequiredService<ClaudeHomeServer.Services.Tasks.TaskManager>();
        var personas = _factory.Services.GetRequiredService<PersonaManager>();
        var stored = tasks.GetById(taskId)!;
        var (_, execEffort) = resolver.ExecutorRoute(
            stored, personas.Get(personaId, stored.OwnerId!), stored.OwnerId!);
        execEffort.Should().Be(d.GetProperty("effort").GetString(),
            "превью effort побайтно равен усилию, которое исполнитель запишет в Session.Effort");
    }

    // --- Переименование и удаление пресетов (спец. блок 6) ---

    [Fact]
    public async Task Пресет_ПереименованиеИУдалениеСМестамиИспользования()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var presetId = "own-" + Guid.NewGuid().ToString("N");
        // Пресет один — общий для инстанса (ADR-012), правит его админ
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Черновик", steps = new[] { "opus" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        // Переименование
        var rename = await admin.PutAsJsonAsync($"/api/models/presets/{presetId}/name",
            new { name = "Рабочая цепочка" });
        rename.StatusCode.Should().Be(HttpStatusCode.OK);
        var renamed = JsonSerializer.Deserialize<JsonElement>(await rename.Content.ReadAsStringAsync());
        renamed.GetProperty("name").GetString().Should().Be("Рабочая цепочка");

        // Имя видно в объединённом списке настроек
        var settings = D(await admin.GetAsync("/api/specialties/settings"));
        settings.GetProperty("presets").EnumerateArray()
            .First(p => p.GetProperty("id").GetString() == presetId)
            .GetProperty("name").GetString().Should().Be("Рабочая цепочка");

        // Удаление: пресет выбран в личном слоте strong → ответ отдаёт места использования
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = $"preset:{presetId}", medium = "", weak = "" });
        var del = await admin.DeleteAsync($"/api/models/presets/{presetId}");
        del.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await del.Content.ReadAsStringAsync());
        body.GetProperty("preset").GetProperty("name").GetString().Should().Be("Рабочая цепочка");
        body.GetProperty("scope").GetString().Should().Be("global");
        body.GetProperty("count").GetInt32().Should().BeGreaterThanOrEqualTo(1);
        body.GetProperty("usages").EnumerateArray()
            .Any(u => u.GetProperty("kind").GetString() == "owner-slot").Should().BeTrue();

        // Пресет удалён и невидим — usage больше не отдаёт его места (видимость = Find,
        // изоляция M2), а осиротевшая ссылка остаётся в слоте: удаление пресета не чистит
        // сторы (fail-open, ADR-007 §3)
        (await admin.GetAsync($"/api/models/presets/{presetId}/usage")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "удалённый пресет невиден — usage отдаёт 404");
        var tiers = D(await admin.GetAsync("/api/me/model-tiers"));
        tiers.GetProperty("strong").GetString().Should().Be($"preset:{presetId}",
            "ссылка в личном слоте осталась битой — удаление пресета не чистит сторы");
        // Слот чистим, чтобы не фонить в соседние тесты класса (стор один на фабрику)
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });
    }

    [Fact]
    public async Task Пресет_ОбщийТолькоАдминПереименовываетИУдаляет()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var presetId = "glob-" + Guid.NewGuid().ToString("N");
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Общий", steps = new[] { "tier:strong" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        // Не-админ не трогает общий пресет
        (await user.PutAsJsonAsync($"/api/models/presets/{presetId}/name", new { name = "Взлом" }))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await user.DeleteAsync($"/api/models/presets/{presetId}"))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);

        // Админ может и переименовать, и удалить
        (await admin.PutAsJsonAsync($"/api/models/presets/{presetId}/name", new { name = "Общий 2" }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        (await admin.DeleteAsync($"/api/models/presets/{presetId}"))
            .StatusCode.Should().Be(HttpStatusCode.OK);
    }

    [Fact]
    public async Task Пресет_УдалениеНеРоняетПревью_БитаяСсылкаБезопасна()
    {
        // ADR-007 §3: удаление оставляет битые ссылки fail-open. Превью места с битой
        // ссылкой не падает — показывает «пресет удалён» (broken) вместо модели.
        var admin = _factory.CreateAuthenticatedClient();
        var presetId = "broken-" + Guid.NewGuid().ToString("N");
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Ломаем", steps = new[] { "opus" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        var create = await admin.PostAsJsonAsync("/api/personas", new
        {
            name = "Персона с пресетом",
            tierStrong = $"preset:{presetId}",
        });
        var personaId = D(create).GetProperty("id").GetString()!;

        (await admin.DeleteAsync($"/api/models/presets/{presetId}")).StatusCode.Should().Be(HttpStatusCode.OK);

        var d = D(await admin.GetAsync($"/api/models/preview?place=chat-persona&personaId={personaId}"));
        d.GetProperty("preset").GetProperty("broken").GetBoolean().Should().BeTrue();
        d.GetProperty("model").GetString().Should().BeNull();
    }

    // --- Изоляция usage-эндпоинта (дефект M2 ревью 15.08) ---

    [Fact]
    public async Task PresetUsage_НеадминуТолькоСвоиИОбщиеМеста()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var presetId = "iso-" + Guid.NewGuid().ToString("N");
        var secondId = GetSecondUserId();

        // Общий пресет, выбранный: слотом админа, слотом юзера, глобальной ячейкой
        // специальности и персоной админа
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>
            {
                ["backendExecutor"] = new { tierStrong = $"preset:{presetId}" },
            },
            presets = new[] { new { id = presetId, name = "Общая изоляция", steps = new[] { "opus" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = $"preset:{presetId}", medium = "", weak = "" });
        await user.PutAsJsonAsync("/api/me/model-tiers", new { strong = $"preset:{presetId}", medium = "", weak = "" });
        (await admin.PostAsJsonAsync("/api/personas", new { name = "Персона админа", tierStrong = $"preset:{presetId}" }))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        // Не-админ: свои места и общие — без чужих ownerId, имён коллег и их персон
        var userResp = D(await user.GetAsync($"/api/models/presets/{presetId}/usage"));
        var userUsages = userResp.GetProperty("usages").EnumerateArray().ToList();
        userUsages.Should().NotBeEmpty();
        userUsages.Should().OnlyContain(u =>
            u.GetProperty("ownerId").ValueKind == JsonValueKind.Null
            || u.GetProperty("ownerId").GetString() == secondId,
            "не-админу видны только свои места (ownerId = свой) и общие (null)");
        userUsages.Should().NotContain(u => u.GetProperty("kind").GetString()!.StartsWith("persona"),
            "чужие персоны не раскрываются не-админу");
        userUsages.Should().Contain(u => u.GetProperty("label").GetString() == "Мои модели · Сильная",
            "свой слот подписан «Мои модели», не именем пользователя");

        // Админ: полный список — слоты обоих пользователей, своя персона
        var adminResp = D(await admin.GetAsync($"/api/models/presets/{presetId}/usage"));
        var adminUsages = adminResp.GetProperty("usages").EnumerateArray().ToList();
        adminUsages.Should().Contain(u => u.GetProperty("label").GetString() == $"Модели · {TestWebApplicationFactory.SecondUsername} · Сильная",
            "админ видит слоты коллег по имени");
        adminUsages.Should().Contain(u => u.GetProperty("kind").GetString() == "persona-cell",
            "админ видит свои персоны");

        // Уборка (стор один на фабрику)
        await admin.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });
        await user.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });
        await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = Array.Empty<object>(),
        });
    }

    [Fact]
    public async Task PresetUsage_НесуществующийПресет_404()
    {
        // Usage по невидимому пресету не отдаётся вовсе: иначе угадыванием id можно было
        // прозондировать чужие настройки (M2)
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var presetId = "alien-" + Guid.NewGuid().ToString("N");

        (await user.GetAsync($"/api/models/presets/{presetId}/usage")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "неизвестный пресет невиден — usage отдаёт 404");

        // Заведённый общий пресет виден всем — и владельцу инстанса, и рядовому
        (await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Общий", steps = new[] { "opus" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);
        (await admin.GetAsync($"/api/models/presets/{presetId}/usage")).StatusCode
            .Should().Be(HttpStatusCode.OK);
        (await user.GetAsync($"/api/models/presets/{presetId}/usage")).StatusCode
            .Should().Be(HttpStatusCode.OK, "общий пресет виден всем");
        await admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = Array.Empty<object>(),
        });
    }

    // --- Минор ревью: единая проверка владельца сессии у ветки subagentChip превью ---

    [Fact]
    public async Task Preview_ЧипСабагента_ЧужаяПроектнаяСессия_404()
    {
        // Проектная сессия без OwnerId: до правки чип был доступен любому пользователю
        // с собственной персоной (проверка смотрела только непустой OwnerId) — теперь
        // та же проверка, что у ветки чата: ResolveOwnerId (владелец проекта).
        var admin = _factory.CreateAuthenticatedClient();
        var user = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var dir = Path.Combine(Path.GetTempPath(), "ccs-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var project = D(await admin.PostAsJsonAsync("/api/projects", new { name = "Чип-проект", rootPath = dir }));
            var projectId = project.GetProperty("id").GetString()!;
            var session = D(await admin.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
                new { mode = "auto" }));
            var sessionId = session.GetProperty("id").GetString()!;

            var userPersona = D(await user.PostAsJsonAsync("/api/personas", new { name = "Персона чужака" }));
            var userPersonaId = userPersona.GetProperty("id").GetString()!;

            (await user.GetAsync($"/api/models/preview?sessionId={sessionId}&personaId={userPersonaId}")).StatusCode
                .Should().Be(HttpStatusCode.NotFound, "проектная сессия чужого проекта не раскрывается");
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    // --- Хвост FIN3 (дефект 6c037429): превью модели не раскрывает чужой приватный чат ---

    /// <summary>
    /// Общий проект с участником-редактором (образец — SharedProjectChatCreateTests):
    /// рубильник инстанса задан в конструкторе класса, флаг «Общие проекты» — здесь, у обоих
    /// участников. Без общего проекта приватность чата не существует: приватным делают
    /// только чат общего проекта (not_shared_project).
    /// </summary>
    private async Task<(HttpClient Owner, HttpClient Member, string ProjectId)> SharedProjectWithMemberAsync()
    {
        var owner = _factory.CreateAuthenticatedClient();
        var member = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        foreach (var c in new[] { owner, member })
            (await c.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true }))
                .EnsureSuccessStatusCode();

        var dir = Path.Combine(_factory.TempDir, "priv_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var projectId = D(await owner.PostAsJsonAsync("/api/projects",
            new { name = "Приватный-хвост", rootPath = dir })).GetProperty("id").GetString()!;
        (await owner.PostAsJsonAsync($"/api/projects/{projectId}/members",
            new { username = TestWebApplicationFactory.SecondUsername, role = "editor" }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        // W3-B4b: чат без personaId в общем проекте ведёт руководитель, а личная подмена —
        // право владельца; фикстуре, где чат создаёт участник, нужен руководитель проекта
        var leadId = D(await owner.PostAsJsonAsync("/api/personas",
            new { name = "Руководитель-" + Guid.NewGuid().ToString("N")[..6], scope = "project", projectId }))
            .GetProperty("id").GetString()!;
        (await owner.PostAsJsonAsync($"/api/personas/{leadId}/make-default", new { }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        return (owner, member, projectId);
    }

    /// <summary>Чат проекта вызывающего и его приватность (тумблер S2d-7a, автор — вызывающий).</summary>
    private async Task<string> ProjectChatAsync(HttpClient client, string projectId, string name, bool makePrivate)
    {
        var chatId = D(await client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "auto", name })).GetProperty("id").GetString()!;
        if (makePrivate)
            (await client.PutAsJsonAsync($"/api/chats/{chatId}/visibility", new { @private = true }))
                .StatusCode.Should().Be(HttpStatusCode.OK);
        return chatId;
    }

    // Приватный чат участника не раскрывается даже владельцу проекта (решение 28.10): ответ
    // неотличим от «нет такого чата» — 404 обеими ветками, контекста чата и чипа сабагента.
    // До правки обе ветки сверяли только арендатора (ResolveOwnerId), и владелец получал 200
    // с моделью чужого приватного чата.
    [Fact]
    public async Task Preview_ПриватныйЧатУчастника_ВладельцуПроекта_404()
    {
        var (owner, member, projectId) = await SharedProjectWithMemberAsync();
        var chatId = await ProjectChatAsync(member, projectId, "Приватный чат участника", makePrivate: true);

        (await owner.GetAsync($"/api/models/preview?sessionId={chatId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужой приватный чат неотличим от несуществующего");

        var personaId = D(await owner.PostAsJsonAsync("/api/personas",
            new { name = "Персона владельца проекта" })).GetProperty("id").GetString()!;
        (await owner.GetAsync($"/api/models/preview?sessionId={chatId}&personaId={personaId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чип сабагента на чужом приватном чате не раскрывает его");
    }

    // Инвариант той же правки: свой чат и общий чат проекта — превью работает как прежде,
    // обеими ветками. Отсечь чужой приватный — не значит закрыть проектную сессию её же
    // владельцу или закрыть общий чат проекта.
    [Fact]
    public async Task Preview_СвойИОбщийЧатПроекта_РаботаетКакПрежде()
    {
        var (owner, member, projectId) = await SharedProjectWithMemberAsync();

        // Свой чат арендатора в своём проекте: обе ветки — 200 и та же форма ответа
        var ownChatId = await ProjectChatAsync(owner, projectId, "Чат владельца", makePrivate: false);
        var personaId = D(await owner.PostAsJsonAsync("/api/personas",
            new { name = "Персона для чипа" })).GetProperty("id").GetString()!;

        var own = D(await owner.GetAsync($"/api/models/preview?sessionId={ownChatId}"));
        own.TryGetProperty("model", out _).Should().BeTrue("превью своего чата отвечает той же формой");
        var chip = D(await owner.GetAsync($"/api/models/preview?sessionId={ownChatId}&personaId={personaId}"));
        chip.TryGetProperty("subagentChip", out _).Should().BeTrue("чип сабагента своего чата — как прежде");

        // Общий чат участника (не приватный) виден владельцу проекта: 200, как прежде
        var sharedChatId = await ProjectChatAsync(member, projectId, "Общий чат участника", makePrivate: false);
        (await owner.GetAsync($"/api/models/preview?sessionId={sharedChatId}")).StatusCode
            .Should().Be(HttpStatusCode.OK, "общий чат проекта виден его владельцу");
    }

    // --- TAIL-PREVIEW-ACCESS (решение DEC-TAIL п.3): превью модели — ЧТЕНИЕ, резолв —
    // ключом боевого хода (арендатором). До правки обе ветки взяли гейт записи
    // GetOwnedVisible, и участник общего проекта получал 404 на превью СВОЕГО чата проекта.

    [Fact]
    public async Task Preview_ЧатУчастникаОбщегоПроекта_РезолвКлючомАрендатора()
    {
        var (owner, member, projectId) = await SharedProjectWithMemberAsync();

        // Известные разные слоты: у арендатора — каскад, у участника — своя модель.
        // Резолв чата проекта обязан идти каскадом проекта: в бою дефолт модели чата и
        // цепочка хода считаются владельцем проекта (SessionManager.CreateAsync / ResolveOwnerId).
        var presetId = "tail-" + Guid.NewGuid().ToString("N");
        (await owner.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[] { new { id = presetId, name = "Каскад проекта", steps = new[] { "tenant-a", "tenant-b", "tenant-c" } } },
        })).StatusCode.Should().Be(HttpStatusCode.OK);
        await owner.PutAsJsonAsync("/api/me/model-tiers", new { strong = $"preset:{presetId}", medium = "", weak = "" });
        await member.PutAsJsonAsync("/api/me/model-tiers", new { strong = "member-x", medium = "", weak = "" });
        try
        {
            // Свой чат участника в общем проекте: 200 и цепочка арендатора, не его личная
            var ownChatId = await ProjectChatAsync(member, projectId, "Чат участника", makePrivate: false);
            var own = D(await member.GetAsync($"/api/models/preview?sessionId={ownChatId}"));
            own.GetProperty("model").GetString().Should().Be("tenant-a",
                "дефолт модели чата проекта — слоты его арендатора");
            own.GetProperty("frozen").GetBoolean().Should().BeTrue("модель чата заморожена при создании");
            own.GetProperty("tier").GetString().Should().Be("strong", "тир — по слотам арендатора");
            var chain = own.GetProperty("chain").EnumerateArray().Select(c => c.GetString()).ToList();
            chain.Should().ContainInOrder(new[] { "tenant-a", "tenant-b", "tenant-c" },
                "хвост цепочки — каскад слота strong арендатора");
            chain.Should().NotContain("member-x", "личные слоты участника в резолв его чата не входят");

            // Чип сабагента своего чата — вторая ветка того же гейта чтения: и она открыта
            // участнику его же чата проекта
            var memberPersonaId = D(await member.PostAsJsonAsync("/api/personas",
                new { name = "Персона участника" })).GetProperty("id").GetString()!;
            var chipBody = D(await member.GetAsync(
                $"/api/models/preview?sessionId={ownChatId}&personaId={memberPersonaId}"));
            chipBody.GetProperty("subagentChip").TryGetProperty("kind", out _).Should().BeTrue(
                "чип сабагента своего чата проекта — 200 с чипом");

            // Общий чат проекта (не приватный): участник видит и его модель — 200
            var ownerChatId = await ProjectChatAsync(owner, projectId, "Чат владельца", makePrivate: false);
            var seen = D(await member.GetAsync($"/api/models/preview?sessionId={ownerChatId}"));
            seen.GetProperty("model").GetString().Should().Be("tenant-a");
        }
        finally
        {
            await owner.PutAsJsonAsync("/api/specialties/settings/global", new
            {
                specialties = new Dictionary<string, object>(),
                presets = Array.Empty<object>(),
            });
            await owner.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });
            await member.PutAsJsonAsync("/api/me/model-tiers", new { strong = "", medium = "", weak = "" });
        }
    }

    // Та же граница в обратную сторону: приватный чат владельца не раскрывается участнику —
    // 404, неотличимый от несуществующей сессии (обе ветки: контекст чата и чип сабагента).
    [Fact]
    public async Task Preview_ПриватныйЧатВладельца_УчастникуПроекта_404()
    {
        var (owner, member, projectId) = await SharedProjectWithMemberAsync();
        var chatId = await ProjectChatAsync(owner, projectId, "Приватный чат владельца", makePrivate: true);

        (await member.GetAsync($"/api/models/preview?sessionId={chatId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужой приватный чат неотличим от несуществующего");

        var memberPersonaId = D(await member.PostAsJsonAsync("/api/personas",
            new { name = "Персона участника" })).GetProperty("id").GetString()!;
        (await member.GetAsync($"/api/models/preview?sessionId={chatId}&personaId={memberPersonaId}")).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чип сабагента на чужом приватном чате не раскрывает его");
    }

    // --- B4: проектный каталог GET /api/models?projectId= (фича «Запрещённые
    // провайдеры в локальных проектах»): локальный проект — запрещённый провайдер
    // убран из providers/models, запрещённое назначение — null; серверный и запрос
    // без параметра — прежний контракт; параллельные проекции независимы.

    // Тестовый стенд: acme запрещён в локальных проектах (B1-флаг HiddenInLocalProjects),
    // glm — разрешённый контроль. Опрос CLI и API провайдеров каталог не делает —
    // TestWebApplicationFactory выключает их по умолчанию (Fallback + модели конфига).
    private static TestWebApplicationFactory HiddenProviderFactory() => new()
    {
        ExtraConfig =
        {
            ["LlmProviders:acme:DisplayName"] = "Акм",
            ["LlmProviders:acme:ApiKey"] = "acme-key",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
            ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
            ["LlmProviders:acme:Models:0:Id"] = "acme-model",
            ["LlmProviders:glm:DisplayName"] = "Глм",
            ["LlmProviders:glm:ApiKey"] = "glm-key",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
        },
    };

    // Локальный проект — через ProjectManager.CreateLocal (ставит DeviceId —
    // ProjectCapabilities.IsDeviceBound; образец — ProjectAdmissionWritePathsTests)
    private static string LocalProjectId(TestWebApplicationFactory factory, string suffix)
    {
        var owner = factory.Services.GetRequiredService<UserStore>().GetAll()
            .Single(u => u.Username == TestWebApplicationFactory.TestUsername).Id;
        return factory.Services.GetRequiredService<ProjectManager>()
            .CreateLocal("LOC-" + suffix, "/home/dev/proj-" + suffix, owner, "dev-1").Id;
    }

    private static string ServerProjectId(TestWebApplicationFactory factory, string suffix)
    {
        var owner = factory.Services.GetRequiredService<UserStore>().GetAll()
            .Single(u => u.Username == TestWebApplicationFactory.TestUsername).Id;
        var dir = Path.Combine(factory.TempDir, "srv_" + suffix + "_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        return factory.Services.GetRequiredService<ProjectManager>()
            .Create("SRV-" + suffix, dir, owner, "test-user").Id;
    }

    // Записей проверяемого провайдера в списке models (счётчики c3: 0/1/1)
    private static int ProviderModelEntries(JsonElement body, string providerKey) =>
        body.GetProperty("models").EnumerateArray()
            .Count(m => m.GetProperty("provider").GetString() == providerKey);

    private static (string Value, string? Provider) ModelKey(JsonElement m) =>
        (m.GetProperty("value").GetString()!, m.TryGetProperty("provider", out var p) ? p.GetString() : null);

    // c1: локальный запрос — 200; запрещённая строка providers убрана ЦЕЛИКОМ
    // (не available=false); available разрешённых строк не изменился
    [Fact]
    public async Task ProjectProviders_ЛокальныйПроект_ЗапрещённаяСтрокаУбранаЦеликом()
    {
        using var factory = HiddenProviderFactory();
        var client = factory.CreateAuthenticatedClient();
        var projectId = LocalProjectId(factory, "pp");

        var resp = await client.GetAsync($"/api/models?projectId={projectId}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var providers = body.GetProperty("providers");

        providers.TryGetProperty("acme", out _).Should().BeFalse(
            "запрещённый провайдер в ответе отсутствует вовсе (решение 12.12)");
        providers.GetProperty("glm").GetProperty("available").GetBoolean().Should().BeTrue(
            "available разрешённых строк не изменился");
        providers.TryGetProperty("claude", out _).Should().BeTrue(
            "строка claude сохраняется — флага у неё нет");
    }

    // c1: список models — моделей запрещённого провайдера 0; разрешённые сохранены
    // в прежнем порядке (локальный список = глобальный минус запрещённый провайдер)
    [Fact]
    public async Task ProjectModels_ЛокальныйПроект_НетМоделейЗапрещённогоПровайдера()
    {
        using var factory = HiddenProviderFactory();
        var client = factory.CreateAuthenticatedClient();
        var projectId = LocalProjectId(factory, "pm");

        var local = D(await client.GetAsync($"/api/models?projectId={projectId}"));
        var global = D(await client.GetAsync("/api/models"));

        var localModels = local.GetProperty("models").EnumerateArray().ToList();
        localModels.Should().NotContain(m => m.GetProperty("provider").GetString() == "acme",
            "модели запрещённого провайдера в локальном ответе — 0");
        localModels.Select(ModelKey).Should().Equal(
            global.GetProperty("models").EnumerateArray().Select(ModelKey)
                .Where(k => k.Provider != "acme"),
            "порядок разрешённых строк сохранён");
    }

    // c1: назначения — запрещённое назначение заменяется null («решает CLI»),
    // не другой моделью; стор слотов проекцией не переписывается
    [Fact]
    public async Task ProjectAssignments_ЛокальныйПроект_ЗапрещённоеНазначениеСтановитсяNull()
    {
        using var factory = HiddenProviderFactory();
        var client = factory.CreateAuthenticatedClient();
        var projectId = LocalProjectId(factory, "pa");

        // Личный слот strong владельца — запрещённая модель: глобальный Resolve
        // (chat-new) возвращает именно её
        (await client.PutAsJsonAsync("/api/me/model-tiers",
            new { strong = "acme-model", medium = "", weak = "" })).StatusCode.Should().Be(HttpStatusCode.OK);

        var local = D(await client.GetAsync($"/api/models?projectId={projectId}"));
        local.GetProperty("assignments").GetProperty("chat-new").ValueKind
            .Should().Be(JsonValueKind.Null, "запрещённое назначение заменяется null, а не подбором модели");

        // Глобальный ответ не тронут: подмена живёт только на время ответа
        var glob = D(await client.GetAsync("/api/models"));
        glob.GetProperty("assignments").GetProperty("chat-new").GetString().Should().Be("acme-model");
    }

    // Позитивный контроль обнуления: назначение РАЗРЕШЁННОГО провайдера в локальном
    // ответе сохраняется как есть — обнуление только по флагу запрета. Без него
    // выживает мутация «обнулять все назначения безусловно» (условие IsHiddenInProject
    // в ModelsController убрано): негативная и позитивная половины проверяются вместе.
    [Fact]
    public async Task ProjectAssignments_ЛокальныйПроект_РазрешённоеНазначениеСохраняется()
    {
        using var factory = HiddenProviderFactory();
        var client = factory.CreateAuthenticatedClient();
        var projectId = LocalProjectId(factory, "pa-ok");

        // Личный слот strong владельца — модель РАЗРЕШЁННОГО провайдера
        (await client.PutAsJsonAsync("/api/me/model-tiers",
            new { strong = "glm-5.2", medium = "", weak = "" })).StatusCode.Should().Be(HttpStatusCode.OK);

        var local = D(await client.GetAsync($"/api/models?projectId={projectId}"));
        local.GetProperty("assignments").GetProperty("chat-new").GetString().Should().Be("glm-5.2",
            "разрешённое назначение в локальном ответе сохраняется как есть");

        // Глобальный ответ — то же значение: локальная проекция ничего не переписала
        var glob = D(await client.GetAsync("/api/models"));
        glob.GetProperty("assignments").GetProperty("chat-new").GetString().Should().Be("glm-5.2");
    }

    // c2: запрос без параметра и доступный серверный проект — исходный контракт
    // и порядок; чужой без доступа и неизвестный projectId — 404 без каталога
    [Fact]
    public async Task GlobalCatalog_БезПараметраИСерверныйПроект_ПрежнийКонтракт()
    {
        using var factory = HiddenProviderFactory();
        var admin = factory.CreateAuthenticatedClient();
        var user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

        var global = D(await admin.GetAsync("/api/models"));
        global.GetProperty("providers").TryGetProperty("acme", out _).Should().BeTrue(
            "глобальный контракт: запрещённый провайдер виден (флаг действует только локально)");

        // Серверный проект: providers, models и assignments байт-в-байт с глобальным —
        // флаг не действует ни на один из трёх выходов
        var srvId = ServerProjectId(factory, "gc");
        var server = D(await admin.GetAsync($"/api/models?projectId={srvId}"));
        server.GetProperty("providers").GetRawText().Should().Be(global.GetProperty("providers").GetRawText());
        server.GetProperty("models").GetRawText().Should().Be(global.GetProperty("models").GetRawText());
        server.GetProperty("assignments").GetRawText().Should().Be(global.GetProperty("assignments").GetRawText());

        // Чужой проект: 404 — «чужое» и «несуществующее» неотличимы, каталог не выдаётся
        var dir = Path.Combine(factory.TempDir, "alien_gc");
        Directory.CreateDirectory(dir);
        var alienId = D(await user.PostAsJsonAsync("/api/projects",
            new { name = "Чужой", rootPath = dir })).GetProperty("id").GetString()!;
        var refused = await admin.GetAsync($"/api/models?projectId={alienId}");
        refused.StatusCode.Should().Be(HttpStatusCode.NotFound, "чужой проект неотличим от несуществующего");
        (await refused.Content.ReadAsStringAsync()).Should().NotContain("models",
            "отказ доступа не выдаёт каталог");

        // Неизвестный projectId — 404
        (await admin.GetAsync("/api/models?projectId=no-such-project")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
    }

    // c3: CatalogRace — одновременные локальный и серверный запросы с ОДНИМ исходным
    // кэшем, затем повторный глобальный: записей проверяемого провайдера 0, 1 и 1.
    // Проекция — независимый список: общий кэш каталога не портится, поздний ответ
    // не получает чужой снимок.
    [Fact]
    public async Task CatalogRace_ПараллельныеЗапросы_ПроекцииНезависимы()
    {
        using var factory = HiddenProviderFactory();
        var client = factory.CreateAuthenticatedClient();
        var localId = LocalProjectId(factory, "cr-l");
        var srvId = ServerProjectId(factory, "cr-s");

        // Тот же исходный кэш: прогрев глобального каталога (общий ModelCatalogService)
        var warm = D(await client.GetAsync("/api/models"));
        ProviderModelEntries(warm, "acme").Should().Be(1);

        // Параллельные локальный и серверный запросы — один кэш, две проекции
        var localTask = client.GetAsync($"/api/models?projectId={localId}");
        var serverTask = client.GetAsync($"/api/models?projectId={srvId}");
        await Task.WhenAll(localTask, serverTask);
        var local = D(await localTask);
        var server = D(await serverTask);

        ProviderModelEntries(local, "acme").Should().Be(0, "локальная проекция: запрещённый провайдер — 0 записей");
        ProviderModelEntries(server, "acme").Should().Be(1, "серверный запрос: провайдер виден");
        ProviderModelEntries(warm, "acme").Should().Be(1);

        // Поздний глобальный запрос: кэш цел — проекция общие структуры не трогала
        var after = D(await client.GetAsync("/api/models"));
        ProviderModelEntries(after, "acme").Should().Be(1,
            "глобальный ответ после гонки по-прежнему содержит провайдера");
    }
}
