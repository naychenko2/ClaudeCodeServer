using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Services.Images;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace ClaudeHomeServer.Tests.Controllers;

// Аватар специальности через HTTP (эпик 95956633, шаг 3): все пять операций — admin-only
// (не-админ получает 403), операции меняют только выбранную специальность, неизвестный
// ключ и «Не задана» — 404, чтение текущей картинки открыто всем аутентифицированным.
// Значок и цвет записей реестра по-прежнему проверяются белыми списками
// SpecialtyCatalog.AllowedIcons/AllowedColors (сторожит SpecialtyRegistryStore —
// проверяется здесь же на входе ручок, чтобы критерий шага был виден целиком).
//
// Вето «inherited-путь не вызывает генерацию/backfill» проверяется двумя кейсами:
// создание проектной персоны БЕЗ явного autoAvatar ничего не генерирует и не ставит
// в очередь (её аватар — у специальности), а явная генерация аватара специальности
// не трогает очередь догоняющей генерации персон.
[Trait("Category", "Host")]
public class SpecialtyAvatarEndpointsTests : IClassFixture<SpecialtyAvatarEndpointsTests.FakeGeneratorFactory>
{
    // Минимальный «PNG»: валидная сигнатура + произвольный хвост (валидация — по magic bytes)
    private static byte[] FakePng() =>
        [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5, 6, 7, 8];

    // Хост, где единственный драйвер картинок отдаёт готовые байты (без внешних сервисов)
    public sealed class FakeGeneratorFactory : TestWebApplicationFactory
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IImageGenerator>();
                services.AddSingleton<IImageGenerator, FixedImageGenerator>();
            });
        }
    }

    private sealed class FixedImageGenerator : IImageGenerator
    {
        public string Key => "fal";
        public string DisplayName => "fal";
        public bool Enabled => true;
        public IReadOnlyList<ImageModelInfo> Models => [];

        public Task<ImageGenerationResult> GenerateManyAsync(
            string prompt, int count, string? model, CancellationToken ct = default,
            string? ownerId = null, string? projectId = null) =>
            Task.FromResult(new ImageGenerationResult(
                Enumerable.Range(0, count).Select(_ => new GeneratedImage(FakePng(), "image/png")).ToList(),
                (string?)null));
    }

    private readonly FakeGeneratorFactory _factory;
    private readonly HttpClient _admin;
    private readonly HttpClient _user;

    public SpecialtyAvatarEndpointsTests(FakeGeneratorFactory factory)
    {
        _factory = factory;
        _admin = factory.CreateAuthenticatedClient();
        _user = factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    private static string Unique(string hint) => "z" + hint + Guid.NewGuid().ToString("N")[..10];

    private string AvatarDir(string key) => Path.Combine(_factory.TempDir, "specialty-avatars", key);

    // Кастом-запись реестра с уникальным ключом и подписью: под аватар подходит и она
    // (ключ реестра допустим для аватара наравне со встроенной специальностью)
    private async Task<string> CreateCustomAsync(string icon = "shield", string color = "red")
    {
        var key = Unique("cust");
        var response = await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", new
        {
            label = "Подпись " + Guid.NewGuid().ToString("N")[..8],
            @base = "reviewer",
            icon,
            color,
        });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        return key;
    }

    private async Task CleanupCustomAsync(string key)
    {
        await _admin.PostAsync($"/api/specialties/{key}/avatar/reset", null);
        await _admin.DeleteAsync($"/api/specialties/custom/{key}");
    }

    private static MultipartFormDataContent UploadForm(byte[] original, byte[] cropped,
        string contentType = "image/png", string crop = """{"scale":2,"offsetX":10,"offsetY":-5}""")
    {
        var form = new MultipartFormDataContent();
        var originalContent = new ByteArrayContent(original);
        originalContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(contentType);
        form.Add(originalContent, "original", "original.png");
        var croppedContent = new ByteArrayContent(cropped);
        croppedContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(contentType);
        form.Add(croppedContent, "cropped", "avatar.png");
        form.Add(new StringContent(crop), "crop");
        return form;
    }

    private static MultipartFormDataContent RecropForm(byte[] cropped,
        string contentType = "image/png", string crop = """{"scale":1.5}""")
    {
        var form = new MultipartFormDataContent();
        var content = new ByteArrayContent(cropped);
        content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(contentType);
        form.Add(content, "cropped", "avatar.png");
        form.Add(new StringContent(crop), "crop");
        return form;
    }

    // --- Доступ: 403 не-админу, 401 анониму ---

    [Fact]
    public async Task НеАдмин_403_НаВсеПятьОпераций()
    {
        var key = Unique("auth");

        (await _user.PostAsync($"/api/specialties/{key}/avatar/upload", UploadForm(FakePng(), FakePng())))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden, "upload пишет только admin");
        (await _user.PostAsync($"/api/specialties/{key}/avatar/recrop", RecropForm(FakePng())))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden, "recrop пишет только admin");
        (await _user.PostAsJsonAsync($"/api/specialties/{key}/avatar/generate", new { count = 2 }))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden, "generate пишет только admin");
        (await _user.PostAsJsonAsync($"/api/specialties/{key}/avatar/select", new { file = "cand-x.png" }))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden, "select пишет только admin");
        (await _user.PostAsync($"/api/specialties/{key}/avatar/reset", null))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden, "reset пишет только admin");

        // Отказы ничего не поменяли: состояния нет
        (await _admin.GetAsync($"/api/specialties/{key}/avatar")).StatusCode
            .Should().Be(HttpStatusCode.NotFound);
        Directory.Exists(AvatarDir(key)).Should().BeFalse();
    }

    [Fact]
    public async Task Аноним_401_НаРучкахРедактора()
    {
        var anon = _factory.CreateClient();

        (await anon.GetAsync("/api/specialties/designer/avatar")).StatusCode
            .Should().Be(HttpStatusCode.Unauthorized);
        (await anon.PostAsync("/api/specialties/designer/avatar/reset", null)).StatusCode
            .Should().Be(HttpStatusCode.Unauthorized);
    }

    // --- Загрузка ---

    [Fact]
    public async Task Admin_Upload_КладётФайлыIPишетСостояние()
    {
        var key = await CreateCustomAsync();
        try
        {
            var response = await _admin.PostAsync($"/api/specialties/{key}/avatar/upload",
                UploadForm(FakePng(), FakePng()));

            response.StatusCode.Should().Be(HttpStatusCode.OK);
            var state = await response.Content.ReadFromJsonAsync<JsonElement>();
            state.GetProperty("custom").GetBoolean().Should().BeTrue();
            var file = state.GetProperty("file").GetString()!;
            file.Should().StartWith("avatar-").And.EndWith(".png");
            state.GetProperty("hasOriginal").GetBoolean().Should().BeTrue();
            File.Exists(Path.Combine(AvatarDir(key), file)).Should().BeTrue();

            // Поле карточки каталога видит переопределение
            var list = await (await _user.GetAsync("/api/specialties")).Content.ReadFromJsonAsync<JsonElement[]>();
            list!.First(e => e.GetProperty("key").GetString() == key)
                .GetProperty("avatar").GetProperty("file").GetString().Should().Be(file);
        }
        finally { await CleanupCustomAsync(key); }
    }

    [Fact]
    public async Task Upload_НеизвестныйКлючIKlyuchNeZadana_404()
    {
        (await _admin.PostAsync("/api/specialties/nosuchkey1/avatar/upload", UploadForm(FakePng(), FakePng())))
            .StatusCode.Should().Be(HttpStatusCode.NotFound, "ключа нет ни в каталоге, ни в реестре");
        (await _admin.PostAsync("/api/specialties/none/avatar/upload", UploadForm(FakePng(), FakePng())))
            .StatusCode.Should().Be(HttpStatusCode.NotFound, "у «Не задана» нет карточки роли");
    }

    [Fact]
    public async Task Upload_НеИзображение_400()
    {
        var key = await CreateCustomAsync();
        try
        {
            var response = await _admin.PostAsync($"/api/specialties/{key}/avatar/upload",
                UploadForm(FakePng(), FakePng(), contentType: "text/plain"));

            response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
            (await _admin.GetAsync($"/api/specialties/{key}/avatar")).StatusCode
                .Should().Be(HttpStatusCode.NotFound, "отказ не оставляет состояния");
        }
        finally { await CleanupCustomAsync(key); }
    }

    // --- Чтение текущей картинки ---

    [Fact]
    public async Task GetAvatar_ПослеЗагрузки_ОтдаётФайл_ИДоступенНеАдмину()
    {
        var key = await CreateCustomAsync();
        try
        {
            await _admin.PostAsync($"/api/specialties/{key}/avatar/upload", UploadForm(FakePng(), FakePng()));

            var asAdmin = await _admin.GetAsync($"/api/specialties/{key}/avatar");
            var asUser = await _user.GetAsync($"/api/specialties/{key}/avatar");

            asAdmin.StatusCode.Should().Be(HttpStatusCode.OK);
            asUser.StatusCode.Should().Be(HttpStatusCode.OK, "текущую картинку карточки видят все");
            (await asAdmin.Content.ReadAsByteArrayAsync()).Should().HaveCount(FakePng().Length);
        }
        finally { await CleanupCustomAsync(key); }
    }

    // Контракт ?v=<file> (эпик 95956633, хвосты плана v2): запрос с версией-именем
    // отдаёт именно этот файл — кэш-бастинг на смене аватара; URL без параметра
    // работает как прежде. Черновики (original-*) через ?v не отдаются.
    [Fact]
    public async Task GetAvatar_SParametromV_OtdayotUkazannyyFile_IBezParametraNeLomaetsya()
    {
        var key = await CreateCustomAsync();
        try
        {
            var first = await _admin.PostAsync($"/api/specialties/{key}/avatar/upload",
                UploadForm(FakePng(), FakePng()));
            first.StatusCode.Should().Be(HttpStatusCode.OK);
            var file1 = (await first.Content.ReadFromJsonAsync<JsonElement>())
                .GetProperty("file").GetString()!;

            // URL без параметра — как раньше: файл и тот же кэш-заголовок
            var plain = await _user.GetAsync($"/api/specialties/{key}/avatar");
            plain.StatusCode.Should().Be(HttpStatusCode.OK);
            plain.Headers.CacheControl!.ToString().Should().Contain("immutable",
                "ответ кэшируется как и прежде");
            var plainBytes = await plain.Content.ReadAsByteArrayAsync();

            // ?v=<текущий файл> — тот же файл, не-админу доступен
            var withV = await _user.GetAsync($"/api/specialties/{key}/avatar?v={Uri.EscapeDataString(file1)}");
            withV.StatusCode.Should().Be(HttpStatusCode.OK);
            (await withV.Content.ReadAsByteArrayAsync()).Should().Equal(plainBytes);

            // Смена аватара: старый файл удалён — ?v=старый 404, ?v=новый отдаёт свежий
            var tail = FakePng();
            tail[^1] = 42;
            var second = await _admin.PostAsync($"/api/specialties/{key}/avatar/upload",
                UploadForm(tail, tail));
            var file2 = (await second.Content.ReadFromJsonAsync<JsonElement>())
                .GetProperty("file").GetString()!;
            file2.Should().NotBe(file1, "имя файла уникально для содержимого");

            var fresh = await _user.GetAsync($"/api/specialties/{key}/avatar?v={Uri.EscapeDataString(file2)}");
            fresh.StatusCode.Should().Be(HttpStatusCode.OK);
            (await fresh.Content.ReadAsByteArrayAsync()).Should().Equal(tail);

            (await _user.GetAsync($"/api/specialties/{key}/avatar?v={Uri.EscapeDataString(file1)}")).StatusCode
                .Should().Be(HttpStatusCode.NotFound, "старый файл при смене удалён");

            // URL без параметра после смены — текущий файл (поведение не сломано)
            var plainAfter = await _user.GetAsync($"/api/specialties/{key}/avatar");
            (await plainAfter.Content.ReadAsByteArrayAsync()).Should().Equal(tail);

            // Черновик редактора через ?v не выдаётся: original-* живёт за admin-ручкой
            var originalName = Directory.EnumerateFiles(AvatarDir(key))
                .Select(Path.GetFileName)
                .Single(n => n!.StartsWith("original-", StringComparison.Ordinal))!;
            (await _user.GetAsync($"/api/specialties/{key}/avatar?v={Uri.EscapeDataString(originalName)}"))
                .StatusCode.Should().Be(HttpStatusCode.NotFound, "исходник — admin-ручка GET avatar/original");

            // path-traversal и мусорное имя — 404, ничего не открывают
            (await _user.GetAsync($"/api/specialties/{key}/avatar?v=..")).StatusCode
                .Should().Be(HttpStatusCode.NotFound);
        }
        finally { await CleanupCustomAsync(key); }
    }

    [Fact]
    public async Task GetAvatarOriginal_ИCandidate_ТолькоAdmin()
    {
        var key = await CreateCustomAsync();
        try
        {
            await _admin.PostAsync($"/api/specialties/{key}/avatar/upload", UploadForm(FakePng(), FakePng()));

            (await _admin.GetAsync($"/api/specialties/{key}/avatar/original")).StatusCode
                .Should().Be(HttpStatusCode.OK);
            (await _user.GetAsync($"/api/specialties/{key}/avatar/original")).StatusCode
                .Should().Be(HttpStatusCode.Forbidden, "исходник — черновик редактора, только admin");
            (await _user.GetAsync($"/api/specialties/{key}/avatar/candidate/cand-x.png")).StatusCode
                .Should().Be(HttpStatusCode.Forbidden, "кандидаты — черновики редактора, только admin");
        }
        finally { await CleanupCustomAsync(key); }
    }

    // --- Кроп ---

    [Fact]
    public async Task Recrop_БезОригинала_400()
    {
        var key = await CreateCustomAsync();
        try
        {
            var response = await _admin.PostAsync($"/api/specialties/{key}/avatar/recrop", RecropForm(FakePng()));
            response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        }
        finally { await CleanupCustomAsync(key); }
    }

    [Fact]
    public async Task Recrop_ПослеЗагрузки_МеняетФайл()
    {
        var key = await CreateCustomAsync();
        try
        {
            var up = await (await _admin.PostAsync($"/api/specialties/{key}/avatar/upload",
                UploadForm(FakePng(), FakePng()))).Content.ReadFromJsonAsync<JsonElement>();
            var before = up!.GetProperty("file").GetString();

            var rc = await _admin.PostAsync($"/api/specialties/{key}/avatar/recrop", RecropForm(FakePng()));
            rc.StatusCode.Should().Be(HttpStatusCode.OK);
            var after = (await rc.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("file").GetString();

            after.Should().NotBe(before);
            File.Exists(Path.Combine(AvatarDir(key), before!)).Should().BeFalse();
            (await _admin.GetAsync($"/api/specialties/{key}/avatar/original")).StatusCode
                .Should().Be(HttpStatusCode.OK, "исходник переживает перекроп");
        }
        finally { await CleanupCustomAsync(key); }
    }

    // --- Генерация и выбор ---

    [Fact]
    public async Task Generate_ВыборIPишетGETCandidate_ОчередьНеРастёт()
    {
        var key = await CreateCustomAsync();
        try
        {
            var gen = await _admin.PostAsJsonAsync($"/api/specialties/{key}/avatar/generate", new { count = 2 });
            gen.StatusCode.Should().Be(HttpStatusCode.OK);
            var candidates = (await gen.Content.ReadFromJsonAsync<JsonElement>())
                .GetProperty("candidates").EnumerateArray().Select(e => e.GetString()!).ToList();
            candidates.Should().HaveCount(2);

            // До выбора состояние не менялось
            (await _admin.GetAsync($"/api/specialties/{key}/avatar")).StatusCode
                .Should().Be(HttpStatusCode.NotFound);

            (await _admin.GetAsync($"/api/specialties/{key}/avatar/candidate/{candidates[0]}")).StatusCode
                .Should().Be(HttpStatusCode.OK);

            var sel = await _admin.PostAsJsonAsync($"/api/specialties/{key}/avatar/select",
                new { file = candidates[0] });
            sel.StatusCode.Should().Be(HttpStatusCode.OK);
            var chosen = (await sel.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("file").GetString();
            File.Exists(Path.Combine(AvatarDir(key), chosen!)).Should().BeTrue();
            (await _admin.GetAsync($"/api/specialties/{key}/avatar")).StatusCode
                .Should().Be(HttpStatusCode.OK, "выбранный кандидат — текущая картинка");

            // Явная генерация НЕ ставит заявку в очередь догоняющей генерации
            var queue = _factory.Services.GetRequiredService<ImageBackfillStore>();
            queue.All.Should().BeEmpty("генерация специальностей не использует backfill");
        }
        finally { await CleanupCustomAsync(key); }
    }

    [Fact]
    public async Task Select_НеизвестныйКандидат_404()
    {
        var key = await CreateCustomAsync();
        try
        {
            var response = await _admin.PostAsJsonAsync($"/api/specialties/{key}/avatar/select",
                new { file = "cand-nope.png" });
            response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        }
        finally { await CleanupCustomAsync(key); }
    }

    // --- Сброс и изоляция ---

    [Fact]
    public async Task Reset_VozvratKshtatnoyISosedneyNeTrogayet()
    {
        var key1 = await CreateCustomAsync();
        var key2 = await CreateCustomAsync();
        try
        {
            await _admin.PostAsync($"/api/specialties/{key1}/avatar/upload", UploadForm(FakePng(), FakePng()));
            await _admin.PostAsync($"/api/specialties/{key2}/avatar/upload", UploadForm(FakePng(), FakePng()));

            var reset = await _admin.PostAsync($"/api/specialties/{key1}/avatar/reset", null);
            reset.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = await reset.Content.ReadFromJsonAsync<JsonElement>();
            body.GetProperty("custom").GetBoolean().Should().BeFalse();

            // Сброшенная — штатная картинка, файлы удалены
            (await _admin.GetAsync($"/api/specialties/{key1}/avatar")).StatusCode
                .Should().Be(HttpStatusCode.NotFound);
            Directory.Exists(AvatarDir(key1)).Should().BeFalse();

            // Соседняя специальность не тронута
            (await _admin.GetAsync($"/api/specialties/{key2}/avatar")).StatusCode
                .Should().Be(HttpStatusCode.OK);
            Directory.Exists(AvatarDir(key2)).Should().BeTrue();
        }
        finally
        {
            await CleanupCustomAsync(key1);
            await CleanupCustomAsync(key2);
        }
    }

    // --- Записи реестра: admin-only и белые списки оформления ---

    [Fact]
    public async Task Custom_НеAdmin_403_ИНеверныйЗначокИлиЦвет_400()
    {
        var key = Unique("cust");
        static object Body(string icon, string color) => new
        {
            label = "Подпись " + Guid.NewGuid().ToString("N")[..8],
            @base = "reviewer",
            icon,
            color,
        };

        (await _user.PostAsJsonAsync($"/api/specialties/custom/{key}", Body("shield", "red")))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden, "реестр пишет только admin");

        (await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", Body("no-such-icon", "red")))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "значок — только из AllowedIcons");
        (await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", Body("shield", "no-such-color")))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "цвет — только из AllowedColors");

        // Валидная запись создаётся — и у неё может быть свой аватар
        var created = await _admin.PostAsJsonAsync($"/api/specialties/custom/{key}", Body("shield", "red"));
        created.StatusCode.Should().Be(HttpStatusCode.OK);
        try
        {
            var up = await _admin.PostAsync($"/api/specialties/{key}/avatar/upload",
                UploadForm(FakePng(), FakePng()));
            up.StatusCode.Should().Be(HttpStatusCode.OK, "ключ реестра допустим для аватара");
        }
        finally
        {
            await _admin.PostAsync($"/api/specialties/{key}/avatar/reset", null);
            await _admin.DeleteAsync($"/api/specialties/custom/{key}");
        }
    }

    // --- Вето «inherited-путь не вызывает генерацию/backfill» ---

    [Fact]
    public async Task ПроектнаяПерсонаБезAutoAvatar_ГенерацияIBackfillNeZapuskautsa()
    {
        // Проектная персона с рождения наследует аватар (PersonaInheritance.DefaultFor,
        // волна 1). Создание БЕЗ явного autoAvatar — не запуск генерации: очередь
        // догоняющей генерации не растёт, аватар остаётся инициалами и показ
        // берёт его у специальности (решение точки отображения, шаг 2 плана эпика)
        var project = await _admin.PostAsJsonAsync("/api/projects", new { name = $"sp-{Guid.NewGuid():N}" });
        project.StatusCode.Should().BeOneOf(HttpStatusCode.OK, HttpStatusCode.Created);
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        var created = await _admin.PostAsJsonAsync("/api/personas",
            new { name = "Наследующая" + Guid.NewGuid().ToString("N")[..4], scope = "project", projectId });
        created.StatusCode.Should().Be(HttpStatusCode.OK);
        var persona = await created.Content.ReadFromJsonAsync<JsonElement>();
        var id = persona.GetProperty("id").GetString()!;

        // признак наследования аватара записан (проверка предпосылки, а не поведения)
        persona.GetProperty("inheritance").GetProperty("avatar").GetBoolean().Should().BeTrue();

        var queue = _factory.Services.GetRequiredService<ImageBackfillStore>();
        queue.Find(ImageBackfillKinds.PersonaAvatar, id).Should().BeNull(
            "наследующий аватар не догоняется фоном: генерация — только по явному действию");
        persona.GetProperty("avatar").GetProperty("kind").GetString().Should().Be("initials");
    }
}