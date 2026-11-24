using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

// Управление маршрутом фоновых действий (локаль/claude) — эндпоинт только для админов.
// Хост класса настраивает провайдер с карточкой модели: форма 8 («голое имя модели из каталога»)
// и «место с картинками на зрячей модели» проверяются на модели, которая в каталоге есть.
// Прежним примером служил алиас Claude из статического Fallback — с 23.11.2026
// (ModelCatalog:ShowClaude=false, решение Андрея: аккаунт Claude не используется) группа Claude
// из выдачи каталога исключена, и алиас больше не член каталога: валидатор маршрута
// (LocalActionRouteValidator) отклоняет его как «не найдена среди доступных» — согласованно с тем,
// что его нет и в списке выбора. Форма 8 при этом не отменена: она про любую модель каталога.
[Trait("Category", "Host")]
public class LocalActionsAdminControllerTests : IClassFixture<LocalActionsAdminControllerTests.Hosts>
{
    // Карточка одного облачного провайдера: id для формы 8 и зрячая модель для мест с картинками.
    // Зрение — на записи модели, провайдерский флаг не задан (слепой): та же форма, что у glm на проде.
    public sealed class Hosts : TestWebApplicationFactory
    {
        public Hosts()
        {
            ExtraConfig["LlmProviders:test-model:DisplayName"] = "Тест-модель";
            ExtraConfig["LlmProviders:test-model:ApiKey"] = "sk-test-model";
            ExtraConfig["LlmProviders:test-model:AnthropicBaseUrl"] = "https://test-model.invalid";
            // Флаг провайдера гасится явно: у LlmProviderConfig он true по умолчанию, а здесь
            // проверяется именно переопределение карточкой модели
            ExtraConfig["LlmProviders:test-model:SupportsImages"] = "false";
            ExtraConfig["LlmProviders:test-model:Models:0:Id"] = TestModelId;
            ExtraConfig["LlmProviders:test-model:Models:0:DisplayName"] = "Тест Модель";
            ExtraConfig["LlmProviders:test-model:Models:0:SupportsImages"] = "true";
        }
    }

    private const string TestModelId = "test-model-1";

    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _admin;
    private readonly HttpClient _user;

    public LocalActionsAdminControllerTests(Hosts factory)
    {
        _factory = factory;
        _admin = factory.CreateAuthenticatedClient();
        _user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    [Fact]
    public async Task ОбычныйПользовательНеМожетМенятьМаршрут()
    {
        var put = await _user.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "claude" });
        put.StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var del = await _user.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
        del.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [Fact]
    public async Task АдминПереключаетМаршрутИВидитЭтоВUsage()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "claude" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("source").GetString().Should().Be("admin");
        // Легаси-значение одиночной «модели по умолчанию» нормализуется в средний слот:
        // в ответ уходит слот, а не эхо ввода — селектор в UI знает только слоты и модели
        body.GetProperty("route").GetString().Should().Be("tier:medium");

        // Экран «Использование» отдаёт тот же источник — тумблер в UI будет отмечен как переопределённый
        var usage = await _admin.GetFromJsonAsync<JsonElement>("/api/usage");
        var action = usage.GetProperty("ollama").GetProperty("actions").EnumerateArray()
            .First(a => a.GetProperty("key").GetString() == LocalActionCatalog.NotesTags);
        action.GetProperty("source").GetString().Should().Be("admin");

        // Сброс возвращает действие к дефолту каталога
        var del = await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
        del.StatusCode.Should().Be(HttpStatusCode.OK);
        var after = await del.Content.ReadFromJsonAsync<JsonElement>();
        after.GetProperty("source").GetString().Should().Be("default");
    }

    [Fact]
    public async Task АдминНазначаетМестуСлотТира()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "tier:strong" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("route").GetString().Should().Be("tier:strong");
        body.GetProperty("source").GetString().Should().Be("admin");

        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
    }

    [Fact]
    public async Task НеизвестноеДействие404()
    {
        var put = await _admin.PutAsJsonAsync("/api/admin/local-actions/bogus-action", new { route = "local" });
        put.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task АдминПрименяетTiersПресеты()
    {
        var tiers = await _admin.PostAsJsonAsync("/api/admin/local-actions/preset", new { preset = "tiers" });
        tiers.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await tiers.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("preset").GetString().Should().Be("tiers");

        var tiersLocal = await _admin.PostAsJsonAsync("/api/admin/local-actions/preset", new { preset = "tiers-local" });
        tiersLocal.StatusCode.Should().Be(HttpStatusCode.OK);
        body = await tiersLocal.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("preset").GetString().Should().Be("tiers-local");
    }

    [Fact]
    public async Task НесуществующаяМодель400()
    {
        // Опечатка в id модели должна отлавливаться при сохранении, а не всплывать
        // при первом фоновом вызове через полчаса
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "нет-такой-модели" });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        // Текст — утверждённый route.unknownModel (docs/features/model-route-format-validation.md):
        // слово «каталог» из прежней формулировки убрано — человеку оно ничего не говорит
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString()!.Should().Contain("не найдена среди доступных");
        body.GetProperty("error").GetString()!.Should().Contain("«нет-такой-модели»");
    }

    // --- Восемь допустимых форм значения маршрута (ADR-009 §1). Места, где это проверяется
    //     в других тестах: claude (АдминПереключаетМаршрутИВидитЭтоВUsage), tier:strong
    //     (АдминНазначаетМестуСлотТира), preset:{id} (ПресетДопустимМестуКаталога_ПриНаличииВСторе).
    //     Здесь — остальные формы, включая «голое имя обычной модели» (форма 8). ---

    [Fact]
    public async Task Форма_Local_ПринимаетсяДляНеагентногоМеста()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "local" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("route").GetString().Should().Be("local");
        body.GetProperty("source").GetString().Should().Be("admin");
        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
    }

    [Fact]
    public async Task Форма_Default_ПринимаетсяИНормализуетсяВСреднийСлот()
    {
        // Легаси-значение «default» (v1) трактуется как tier:medium (LocalActionRouter.Parse)
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "default" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("route").GetString().Should().Be("tier:medium");
        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
    }

    [Theory]
    [InlineData("tier:medium")]
    [InlineData("tier:weak")]
    public async Task Форма_TierСлот_Принимается(string route)
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("route").GetString().Should().Be(route);
        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
    }

    [Fact]
    public async Task Форма_ОбычнаяМодель_Принимается()
    {
        // Форма 8: голое имя модели из каталога (здесь — карточка настроенного провайдера хоста,
        // см. Hosts). ADR-009 §1: обычная модель — допустимое значение; голое имя валидно.
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = TestModelId });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("route").GetString().Should().Be(TestModelId);
        body.GetProperty("source").GetString().Should().Be("admin");
        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.NotesTags}");
    }

    [Fact]
    public async Task ПустойМаршрут400()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "   " });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task ПресетДопустимМестуКаталога_ПриНаличииВСторе()
    {
        // Создаём общий пресет (ADR-007 §3): место «Кто что выполняет» обязано принимать preset:{id}
        var presetId = "ps-" + Guid.NewGuid().ToString("N");
        var layer = new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[]
            {
                new { id = presetId, name = "Тест-цепочка", steps = new[] { "tier:strong", "glm-5.2" } },
            },
        };
        (await _admin.PutAsJsonAsync("/api/specialties/settings/global", layer)).StatusCode
            .Should().Be(HttpStatusCode.OK);

        // preset:{id} принимается местом каталога (раньше падал в «Модель отсутствует в каталоге»)
        var ok = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.ChatPersona}", new { route = $"preset:{presetId}" });
        ok.StatusCode.Should().Be(HttpStatusCode.OK);

        // Несуществующий id пресета — 400 (опечатка ловится при сохранении, как у моделей)
        var bad = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.ChatNew}", new { route = "preset:нет-такого-пресета" });
        bad.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task Describe_PresetМаршрут_ОтдаётПресетСИменем()
    {
        var presetId = "ds-" + Guid.NewGuid().ToString("N");
        (await _admin.PutAsJsonAsync("/api/specialties/settings/global", new
        {
            specialties = new Dictionary<string, object>(),
            presets = new[]
            {
                new { id = presetId, name = "Цепочка", steps = new[] { "tier:strong", "glm-5.2" } },
            },
        })).StatusCode.Should().Be(HttpStatusCode.OK);

        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.ChatNew}", new { route = $"preset:{presetId}" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        // preset раскрыт именем и шагами — UI показывает «Цепочка», а не первый шаг
        var preset = body.GetProperty("preset");
        preset.GetProperty("id").GetString().Should().Be(presetId);
        preset.GetProperty("name").GetString().Should().Be("Цепочка");
        preset.GetProperty("steps").EnumerateArray().Select(s => s.GetString())
            .Should().Equal(new[] { "tier:strong", "glm-5.2" });
        // Существующие поля на месте (обратная совместимость — «Сейчас пойдёт» и старый UI)
        body.GetProperty("route").GetString().Should().NotBeNull();
        body.GetProperty("source").GetString().Should().NotBeNull();
    }

    [Fact]
    public async Task Describe_НеПresetМаршрут_PresetNull()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "tier:strong" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("preset").ValueKind.Should().Be(JsonValueKind.Null);
        body.GetProperty("route").GetString().Should().Be("tier:strong");
    }

    // --- Места с картинками на входе (ADR-027 §2, шаг 12а) ---

    [Theory]
    [InlineData("local")]
    [InlineData("direct:какая-то-модель")]
    [InlineData("preset:любой")]
    [InlineData("face-pose")]
    public async Task МестоСКартинками_СлепойМаршрут400(string route)
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoEmotion}", new { route });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task FacePose_НаМестеРакурса_Принят()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoAngle}", new { route = "face-pose" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("route").GetString().Should().Be("face-pose");
        body.GetProperty("source").GetString().Should().Be("admin");

        var usage = await _admin.GetFromJsonAsync<JsonElement>("/api/usage");
        usage.GetProperty("ollama").GetProperty("actions").EnumerateArray()
            .First(x => x.GetProperty("key").GetString() == LocalActionCatalog.CharacterPhotoAngle)
            .GetProperty("route").GetString().Should().Be("face-pose");

        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoAngle}");
    }

    [Theory]
    [InlineData(LocalActionCatalog.CharacterPhotoEmotion)]
    [InlineData(LocalActionCatalog.CharacterSceneParse)]
    [InlineData(LocalActionCatalog.NotesTags)]
    public async Task FacePose_НаДругихМестах_400(string key)
    {
        var put = await _admin.PutAsJsonAsync($"/api/admin/local-actions/{key}", new { route = "face-pose" });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        await _admin.DeleteAsync($"/api/admin/local-actions/{key}");
    }

    [Fact]
    public async Task МестоСКартинками_ТекстОтказаДляLocal()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoAngle}", new { route = "local" });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString().Should()
            .Be("Эта модель не видит картинки — для разметки фото не подойдёт.");
    }

    [Theory]
    // Зрение по записи модели (провайдер хоста слепой, карточка зрячая — см. Hosts): та же форма,
    // что на проде у glm-5.3-flash. «haiku» как пример больше не годится: алиас Claude скрыт из
    // каталога (ShowClaude=false) и отклоняется уже валидатором маршрута, а не проверкой зрения.
    [InlineData(TestModelId)]
    [InlineData("tier:weak")]
    public async Task МестоСКартинками_МодельСоЗрением_Принимается(string route)
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoEmotion}", new { route });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoEmotion}");
    }

    [Fact]
    public async Task ТекстовоеМесто_LocalПоПрежнемуПринимается()
    {
        var put = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterSceneParse}", new { route = "local" });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        await _admin.DeleteAsync($"/api/admin/local-actions/{LocalActionCatalog.CharacterSceneParse}");
    }

    [Fact]
    public async Task Describe_ОтдаётInputИFacePose()
    {
        var angle = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoAngle}", new { route = "tier:weak" });
        var a = await angle.Content.ReadFromJsonAsync<JsonElement>();
        a.GetProperty("input").GetString().Should().Be("images");
        a.GetProperty("facePose").GetBoolean().Should().BeTrue();

        var emotion = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.CharacterPhotoEmotion}", new { route = "tier:weak" });
        var e = await emotion.Content.ReadFromJsonAsync<JsonElement>();
        e.GetProperty("input").GetString().Should().Be("images");
        e.GetProperty("facePose").GetBoolean().Should().BeFalse();

        var text = await _admin.PutAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.NotesTags}", new { route = "tier:weak" });
        (await text.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("input").GetString().Should().Be("text");

        var usage = await _admin.GetFromJsonAsync<JsonElement>("/api/usage");
        var item = usage.GetProperty("ollama").GetProperty("actions").EnumerateArray()
            .First(x => x.GetProperty("key").GetString() == LocalActionCatalog.CharacterPhotoAngle);
        item.GetProperty("input").GetString().Should().Be("images");
        item.GetProperty("facePose").GetBoolean().Should().BeTrue();
        item.GetProperty("group").GetString().Should().Be("Персонажи");

        foreach (var k in new[] { LocalActionCatalog.CharacterPhotoAngle,
                     LocalActionCatalog.CharacterPhotoEmotion, LocalActionCatalog.NotesTags })
            await _admin.DeleteAsync($"/api/admin/local-actions/{k}");
    }

    [Fact]
    public void ValidateImageRoute_МодельПровайдераБезЗрения_Отказ()
    {
        var cfg = TestConfig.Build(new Dictionary<string, string?>
        {
            ["LlmProviders:blind:DisplayName"] = "Blind",
            ["LlmProviders:blind:ApiKey"] = "k",
            ["LlmProviders:blind:AnthropicBaseUrl"] = "https://example.invalid",
            ["LlmProviders:blind:SupportsImages"] = "false",
            ["LlmProviders:blind:Models:0:Id"] = "blind-1",
            ["LlmProviders:sighted:DisplayName"] = "Sighted",
            ["LlmProviders:sighted:ApiKey"] = "k",
            ["LlmProviders:sighted:AnthropicBaseUrl"] = "https://example.invalid",
            ["LlmProviders:sighted:SupportsImages"] = "true",
            ["LlmProviders:sighted:Models:0:Id"] = "sighted-1",
        });
        var providers = new LlmProviderRegistry(cfg);

        LocalActionsAdminController.ValidateImageRoute("blind-1", providers).Should().NotBeNull();
        LocalActionsAdminController.ValidateImageRoute("sighted-1", providers).Should().BeNull();
        LocalActionsAdminController.ValidateImageRoute("haiku", providers).Should().BeNull();
    }

    // Провайдер без зрения, но запись модели его включает (deepseek-flash при слепой deepseek-v4-pro):
    // маршрут разметки фото годится зрячей модели и отклоняется для слепой того же провайдера
    [Fact]
    public void ValidateImageRoute_ЗрениеМодели_ПерекрываетПровайдера()
    {
        var cfg = TestConfig.Build(new Dictionary<string, string?>
        {
            ["LlmProviders:mixed:DisplayName"] = "Mixed",
            ["LlmProviders:mixed:ApiKey"] = "k",
            ["LlmProviders:mixed:AnthropicBaseUrl"] = "https://example.invalid",
            ["LlmProviders:mixed:SupportsImages"] = "false",
            ["LlmProviders:mixed:Models:0:Id"] = "mixed-flash",
            ["LlmProviders:mixed:Models:0:SupportsImages"] = "true",
            ["LlmProviders:mixed:Models:1:Id"] = "mixed-pro",
        });
        var providers = new LlmProviderRegistry(cfg);

        LocalActionsAdminController.ValidateImageRoute("mixed-flash", providers).Should().BeNull();
        LocalActionsAdminController.ValidateImageRoute("mixed-pro", providers).Should().NotBeNull();
    }

    // --- unit DescribePreset: через HTTP битую ссылку не смоделировать (валидация Set
    //     отсекает несуществующий id), поэтому пробуем логику напрямую. ---

    // Сериализуем descriptor в wire-формат (camelCase, как отдаёт ASP.NET) — чтобы unit-проверка
    // видела те же имена полей, что и фронт (id/name/steps), а не PascalCase дефолта S.T.J.
    private static readonly JsonSerializerOptions WireOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private static JsonElement DescriptorAsJson(object? obj) =>
        JsonSerializer.Deserialize<JsonElement>(JsonSerializer.Serialize(obj!, WireOptions));

    [Fact]
    public void DescribePreset_ВалиднаяСсылка_ИмяИШаги()
    {
        var presets = new[]
        {
            new ModelRoutePreset { Id = "p1", Name = "Рабочая", Steps = ["opus", "glm-5.2"] },
        };
        var d = DescriptorAsJson(LocalActionsAdminController.DescribePreset("preset:p1", presets));
        d.GetProperty("id").GetString().Should().Be("p1");
        d.GetProperty("name").GetString().Should().Be("Рабочая");
        d.GetProperty("steps").EnumerateArray().Select(s => s.GetString())
            .Should().Equal(new[] { "opus", "glm-5.2" });
    }

    [Fact]
    public void DescribePreset_БитаяСсылка_NameNullStepsПусто()
    {
        // Битая ссылка (пресет удалён, файл правили руками) → { id, name=null, steps=[] }.
        var d = DescriptorAsJson(LocalActionsAdminController.DescribePreset("preset:ghost", Array.Empty<ModelRoutePreset>()));
        d.GetProperty("id").GetString().Should().Be("ghost");
        d.GetProperty("name").ValueKind.Should().Be(JsonValueKind.Null);
        d.GetProperty("steps").GetArrayLength().Should().Be(0);
    }

    [Fact]
    public void DescribePreset_НеСсылка_Null()
    {
        LocalActionsAdminController.DescribePreset("tier:strong", Array.Empty<ModelRoutePreset>())
            .Should().BeNull();
        LocalActionsAdminController.DescribePreset(null, Array.Empty<ModelRoutePreset>())
            .Should().BeNull();
    }

    // --- Исполнители-движки места (W2b, PUT {key}/executors). Стор и его валидатор —
    //     LocalActionExecutorsStore (W2a); здесь — HTTP-контракт ручки: форма отказа и его
    //     текст, неизменность файла при 400, «пресеты список не трогают» (И3, путь 7) и
    //     сброс пустым списком. Живой движок в тестовом хосте один: «local» — LocalEngines:*
    //     в Testing не заданы, и любая чужая форма отвергается как чужая. ---

    // Файл стора — тот же путь, что строит LocalActionExecutorsStore от DataPath фабрики
    // (TestWebApplicationFactory.cs:115). null — файла нет.
    private string? ExecutorsFileContent()
    {
        var path = Path.Combine(_factory.TempDir, "local-action-executors.json");
        return File.Exists(path) ? File.ReadAllText(path) : null;
    }

    private Task<HttpResponseMessage> PutExecutors(HttpClient client, string key, object body) =>
        client.PutAsJsonAsync($"/api/admin/local-actions/{key}/executors", body);

    [Theory]
    // И3, путь 5 на HTTP: каждая чужая форма называется своей причиной. «haiku» — строка, которую
    // соседняя ручка маршрута принимала как обычную модель (алиас Claude): здесь она отвергается
    // как неизвестный движок, а не молча подменяется локалью. С 23.11.2026 её отвергает и соседняя
    // ручка (группа Claude скрыта из каталога) — проверка остаётся на той же строке: список
    // движков места живёт своим валидатором, независимо от того, что принято маршрутом.
    [InlineData("direct:minimax-m2")]
    [InlineData("tier:strong")]
    [InlineData("preset:11111111-1111-1111-1111-111111111111")]
    [InlineData("haiku")]
    public async Task ИсполнительНеЛокальныйДвижок_400_ФайлНеИзменён(string engine)
    {
        var before = ExecutorsFileContent();
        var put = await PutExecutors(_admin, LocalActionCatalog.WikiNightly,
            new { maxTotal = 2, executors = new[] { new { engine } } });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        // Админ видит, ЧТО именно не принято, а не «запрос отклонён»
        body.GetProperty("errors").EnumerateArray().Select(e => e.GetString()!)
            .Should().Contain(e => e.Contains(engine));
        ExecutorsFileContent().Should().Be(before);
    }

    [Fact]
    public async Task МестоБезParallelExecutors_400()
    {
        // Список разрешён только месту с флагом каталога; «wiki-triage» — из того же
        // каталога, без флага (LocalActionCatalog.cs:262).
        var before = ExecutorsFileContent();
        var put = await PutExecutors(_admin, LocalActionCatalog.WikiTriage,
            new { maxTotal = 2, executors = new[] { new { engine = "local" } } });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("errors").EnumerateArray().Select(e => e.GetString()!)
            .Should().Contain(e => e.Contains("ParallelExecutors"));
        ExecutorsFileContent().Should().Be(before);
    }

    [Fact]
    public async Task НеАдминНеМожетМенятьИсполнителей()
    {
        var put = await PutExecutors(_user, LocalActionCatalog.WikiNightly,
            new { maxTotal = 2, executors = new[] { new { engine = "local" } } });
        put.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [Theory]
    // Тело правят и руками: null вместо списка или null-элемент в нём доходит до ручки
    // (десериализация ставит null поверх инициализаторов) — 400 с текстом, не 500, и файл
    // остаётся тем, что в нём было (дельта-ревью W2a).
    [InlineData("""{"maxTotal":2,"executors":null}""")]
    [InlineData("""{"maxTotal":2,"executors":[null]}""")]
    public async Task NullВСпискеИсполнителей_400СТекстом(string rawBody)
    {
        var before = ExecutorsFileContent();
        var put = await _admin.PutAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.WikiNightly}/executors",
            new StringContent(rawBody, Encoding.UTF8, "application/json"));
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        var errors = body.GetProperty("errors").EnumerateArray()
            .Select(e => e.GetString()).ToList();
        errors.Should().NotBeEmpty();
        foreach (var e in errors) e.Should().NotBeNullOrWhiteSpace();
        ExecutorsFileContent().Should().Be(before);
    }

    [Fact]
    public async Task ПустойСписокСбрасываетККлючу_УспешныйОтвет_СохранённоеСостояние()
    {
        var put = await PutExecutors(_admin, LocalActionCatalog.WikiNightly,
            new { maxTotal = 2, executors = new[] { new { engine = "local", parallel = 1 } } });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        // 200 — то, что после записи отдаёт стор: ключ, потолок и список с parallel
        body.GetProperty("key").GetString().Should().Be(LocalActionCatalog.WikiNightly);
        body.GetProperty("maxTotal").GetInt32().Should().Be(2);
        var saved = body.GetProperty("executors").EnumerateArray().ToList();
        saved.Should().HaveCount(1);
        saved[0].GetProperty("engine").GetString().Should().Be("local");
        saved[0].GetProperty("parallel").GetInt32().Should().Be(1);

        // Пустой список = снять ключ: место идёт по своему маршруту, как до фичи (миграции нет)
        var reset = await PutExecutors(_admin, LocalActionCatalog.WikiNightly,
            new { maxTotal = 0, executors = Array.Empty<object>() });
        reset.StatusCode.Should().Be(HttpStatusCode.OK);
        var after = await reset.Content.ReadFromJsonAsync<JsonElement>();
        after.GetProperty("maxTotal").GetInt32().Should().Be(0);
        after.GetProperty("executors").GetArrayLength().Should().Be(0);
        (ExecutorsFileContent() ?? "").Should().NotContain(LocalActionCatalog.WikiNightly);
    }

    [Fact]
    public async Task МассовыйПресетНеТрогаетСписокИсполнителей()
    {
        // И3, путь 7: массовый пресет меняет маршрут места (оверрайды), но не список
        // движков — это разные слои одной настройки.
        var put = await PutExecutors(_admin, LocalActionCatalog.WikiNightly,
            new { maxTotal = 2, executors = new[] { new { engine = "local", parallel = 1 } } });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        var saved = ExecutorsFileContent();
        saved.Should().NotBeNull().And.Contain(LocalActionCatalog.WikiNightly);

        (await _admin.PostAsJsonAsync("/api/admin/local-actions/preset", new { preset = "tiers" }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        ExecutorsFileContent().Should().Be(saved);

        // Сброс: тест не оставляет состояния для следующих
        (await PutExecutors(_admin, LocalActionCatalog.WikiNightly,
            new { maxTotal = 0, executors = Array.Empty<object>() }))
            .StatusCode.Should().Be(HttpStatusCode.OK);
    }

    // ─── Ручная проба судьи вики (S1) ───────────────────────────────────────────────
    //
    // Ручка статическая: POST /api/admin/local-actions/wiki-judge/probe. Общего {key}/probe
    // нет — проба есть ровно у одного места, и «чужой ключ» в пути не должен ни во что
    // попадать. Авторизация остаётся admin-only на классе.

    [Fact]
    public async Task ПробаСудьиВики_ОбычномуПользователюЗапрещена()
    {
        var response = await _user.PostAsJsonAsync(
            "/api/admin/local-actions/wiki-judge/probe", new { });

        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [Fact]
    public async Task ПробаСудьиВики_ЧужойКлючНеМаршрутизируется()
    {
        // Статический маршрут, а не {key}/probe: попытка подставить другое место в путь
        // не находит action вовсе.
        var response = await _admin.PostAsJsonAsync(
            $"/api/admin/local-actions/{LocalActionCatalog.WikiNightly}/probe", new { });

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // В тестовом хосте шов ICheapTextRunner застаблен и на RunDetailedAsync бросает
    // NotSupportedException: проба обязана остаться честным 200 с ok=false и причиной
    // (отказ модели — не 500), а ответ — нести все поля контракта.
    [Fact]
    public async Task ПробаСудьиВики_ОтветНесётВсеПоляКонтракта()
    {
        var response = await _admin.PostAsJsonAsync(
            "/api/admin/local-actions/wiki-judge/probe", new { });

        response.StatusCode.Should().Be(HttpStatusCode.OK,
            "отказ модели внутри пробы — это ok=false и error, а не необработанное 500");
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();

        body.TryGetProperty("ok", out var ok).Should().BeTrue("поле ok есть всегда");
        ok.GetBoolean().Should().BeFalse("стаб тестового хоста вызов не поддерживает");
        body.GetProperty("route").GetString().Should().Be("stub",
            "route — эффективный маршрут, его называет шов");
        body.GetProperty("model").GetString().Should().Be("unknown",
            "ответа не было — фактическая модель неизвестна");
        body.TryGetProperty("costUsd", out var cost).Should().BeTrue("поле costUsd есть всегда");
        cost.ValueKind.Should().Be(JsonValueKind.Null, "стоимости без ответа нет");
        body.GetProperty("error").GetString().Should().NotBeNullOrWhiteSpace(
            "причина отказа обязана называть себя");
    }
}
