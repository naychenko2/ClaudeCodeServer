using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Controllers;

// Фабрика с предсказуемой доступностью генераторов: fal настроен, glif — нет,
// local (LocalImageGenerator, К7) — тоже нет: тумблер LocalMedia:Enabled не задан
// (LocalMediaOptions.IsEnabled по умолчанию false). Без этого «выключенный провайдер»
// зависел бы от переменных окружения машины (FalImageService читает FAL_KEY,
// GlifImageGenerator — Glif:McpToken).
public class ImageProvidersFactory : TestWebApplicationFactory
{
    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.ConfigureAppConfiguration((_, config) =>
        {
            config.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Fal:ApiKey"] = "test-fal-key",
                ["Glif:McpToken"] = "",
            });
        });
    }
}

// Настройка генератора картинок для вкладки «Применение»: по месту (аватар персоны —
// иконка проекта ушла к SVG-значкам, ADR-009), чтение — всем, запись — админам.
[Trait("Category", "Host")]
public class ImageGenerationControllerTests : IClassFixture<ImageProvidersFactory>
{
    private const string Url = "/api/image-generation";
    private const string Avatar = "persona-avatar";
    // Умолчание редактора картинок (ADR-017): то же место настройки, что у аватара
    private const string ImageEditorPlace = "image-editor";

    private readonly HttpClient _admin;
    private readonly HttpClient _user;

    public ImageGenerationControllerTests(ImageProvidersFactory factory)
    {
        _admin = factory.CreateAuthenticatedClient();
        _user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    // Сброс к дефолтам: тесты класса делят один стор, порядок методов xUnit не гарантирует
    private async Task ResetAsync()
    {
        var empty = new
        {
            provider = "",
            models = new Dictionary<string, string?> { ["fal"] = "", ["glif"] = "" },
        };
        var response = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object> { [Avatar] = empty },
        });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    private static JsonElement Place(JsonElement body, string key) =>
        body.GetProperty("places").EnumerateArray().First(p => p.GetProperty("key").GetString() == key);

    private static string? ModelOf(JsonElement body, string place, string provider) =>
        Place(body, place).GetProperty("models").GetProperty(provider).GetString();

    [Fact]
    public async Task ФормаНастройкиЧитаетсяЛюбымПользователем()
    {
        await ResetAsync();

        var response = await _user.GetAsync(Url);
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();

        // Каталог провайдеров — в порядке auto-выбора: сначала glif, потом fal.
        // local (К7, аватары персон через ComfyUI) в ProviderOrder нет намеренно
        // (ImageGenerationOptions.ProviderOrder) — уезжает в конец каталога.
        var providers = body.GetProperty("providers").EnumerateArray().ToList();
        providers.Select(p => p.GetProperty("key").GetString()).Should().Equal("glif", "fal", "local");
        providers[0].GetProperty("enabled").GetBoolean().Should().BeFalse();

        var fal = providers[1];
        fal.GetProperty("enabled").GetBoolean().Should().BeTrue();
        fal.GetProperty("displayName").GetString().Should().NotBeNullOrWhiteSpace();
        var models = fal.GetProperty("models").EnumerateArray().ToList();
        models.Should().NotBeEmpty();
        models[0].GetProperty("id").GetString().Should().NotBeNullOrWhiteSpace();
        models[0].GetProperty("displayName").GetString().Should().NotBeNullOrWhiteSpace();

        // local — законный провайдер места persona-avatar (ADR-044): в каталоге с
        // курируемым списком моделей, но выключен — тумблер LocalMedia:Enabled не задан
        var local = providers[2];
        local.GetProperty("enabled").GetBoolean().Should().BeFalse();
        local.GetProperty("displayName").GetString().Should().NotBeNullOrWhiteSpace();
        var localModels = local.GetProperty("models").EnumerateArray().ToList();
        localModels.Should().NotBeEmpty();
        localModels[0].GetProperty("id").GetString().Should().NotBeNullOrWhiteSpace();

        // Место — с названием, режимом и вычисленным активным провайдером
        body.GetProperty("places").EnumerateArray()
            .Select(p => p.GetProperty("key").GetString()).Should().Equal(Avatar, ImageEditorPlace);
        foreach (var key in new[] { Avatar, ImageEditorPlace })
        {
            var place = Place(body, key);
            place.GetProperty("title").GetString().Should().NotBeNullOrWhiteSpace();
            place.GetProperty("provider").GetString().Should().Be("auto");
            // auto = первый доступный по порядку glif → fal; glif в этой фабрике выключен
            place.GetProperty("activeProvider").GetString().Should().Be("fal");
            place.GetProperty("enabled").GetBoolean().Should().BeTrue();
        }

        // Место persona-avatar знает local в Effective-моделях (пикер по провайдерам
        // места), а auto-цепь его не трогает: activeProvider у места — fal (см. выше)
        Place(body, Avatar).GetProperty("models").EnumerateObject()
            .Select(p => p.Name).Should().Contain("local");
    }

    [Fact]
    public async Task ОбычныйПользовательНеМожетМенятьНастройку()
    {
        var put = await _user.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object> { [Avatar] = new { provider = "fal" } },
        });
        put.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }

    [Fact]
    public async Task ВыключенныйПровайдер400()
    {
        await ResetAsync();

        // Явный выбор фолбэка не даёт — ненастроенный glif означал бы неработающую генерацию
        var put = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object> { [Avatar] = new { provider = "glif" } },
        });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString().Should().Contain("не настроен");

        // Настройка не изменилась
        var after = await _admin.GetFromJsonAsync<JsonElement>(Url);
        Place(after, Avatar).GetProperty("provider").GetString().Should().Be("auto");
    }

    [Fact]
    public async Task НеизвестныйПровайдер400()
    {
        var put = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object> { [Avatar] = new { provider = "midjourney" } },
        });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString().Should().Contain("midjourney");
    }

    [Fact]
    public async Task НеизвестноеМесто400_ИСоседнееНеСохраняется()
    {
        await ResetAsync();

        var put = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object>
            {
                [Avatar] = new { provider = "fal" },
                ["chat-background"] = new { provider = "fal" },
            },
        });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString().Should().Contain("chat-background");

        // Валидные места из того же запроса тоже не применились
        var after = await _admin.GetFromJsonAsync<JsonElement>(Url);
        Place(after, Avatar).GetProperty("provider").GetString().Should().Be("auto");
    }

    [Fact]
    public async Task НеизвестнаяМодель400()
    {
        var put = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object>
            {
                [Avatar] = new { models = new Dictionary<string, string?> { ["fal"] = "fal-ai/нет-такой-модели" } },
            },
        });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await put.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString().Should().Contain("нет-такой-модели");
    }

    [Fact]
    public async Task ПатчНеЗатираетСоседнееПоле()
    {
        await ResetAsync();

        // Только модель: провайдер прислан не был — остаётся auto
        var models = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object>
            {
                [Avatar] = new { models = new Dictionary<string, string?> { ["fal"] = "fal-ai/flux/dev" } },
            },
        });
        models.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await models.Content.ReadFromJsonAsync<JsonElement>();
        Place(body, Avatar).GetProperty("provider").GetString().Should().Be("auto");
        ModelOf(body, Avatar, "fal").Should().Be("fal-ai/flux/dev");

        // Только провайдер: модель не прислана — прежняя остаётся на месте
        var provider = await _admin.PutAsJsonAsync(Url, new
        {
            places = new Dictionary<string, object> { [Avatar] = new { provider = "fal" } },
        });
        provider.StatusCode.Should().Be(HttpStatusCode.OK);
        body = await provider.Content.ReadFromJsonAsync<JsonElement>();
        Place(body, Avatar).GetProperty("provider").GetString().Should().Be("fal");
        ModelOf(body, Avatar, "fal").Should().Be("fal-ai/flux/dev");

        // И то же самое после перечитывания
        body = await _admin.GetFromJsonAsync<JsonElement>(Url);
        Place(body, Avatar).GetProperty("provider").GetString().Should().Be("fal");
        ModelOf(body, Avatar, "fal").Should().Be("fal-ai/flux/dev");

        await ResetAsync();
    }

    [Fact]
    public async Task ПустойЗапрос400()
    {
        var put = await _admin.PutAsJsonAsync(Url, new { });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);
    }
}
