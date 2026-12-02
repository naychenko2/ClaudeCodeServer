using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// D2: кэш готовых UTF-8 байтов ответа GET /api/tasks/features/index — эндпоинт-половина.
// Чистая (ключ/хеш/ведро/LRU) — FeatureIndexCacheTests в Tasks.Tests. Здесь — то, чего без
// хоста не проверить:
//  • попадание в кэш: неизменный опрос отдаёт то же тело и тот же тег без второго построения
//    (шов FeatureIndexTestHooks.AfterBuild считает построения — точечный, хоста этого класса);
//  • правка задачи (Title/голос) — новый ключ, новое тело, старый тег не даёт 304 (c1);
//  • видимость: два владельца и участник общего проекта получают раздельные тела, чужое тело
//    и чужой тег не отдаются (c2);
//  • гонка мутации↔публикации: пролёт с расхождением ревизии не публикуется, один повтор,
//    тело изменилось — другой тег, не 304 (c4);
//  • 503 выключенной подсистемы — до кэша (c5).
// Тесты класса параллельны другим классам, дёргающим тот же эндпоинт (ChatListConditionalGetTests):
// шов — точечный DI-сервис хоста этой фикстуры (TasksController.FeatureIndexTestHooks через
// ExtraServices, доработка R-2 D2): хост на класс, тесты класса последовательны — счётчики
// построений/мутаций считают только запросы этого класса.
[Trait("Category", "Host")]
public class FeatureIndexByteCacheTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;

    // Тестовый шов — синглтон хоста этой фикстуры (доработка R-2 D2): хост на класс, тесты класса
    // последовательны — AfterBuild ставится и снимается каждым тестом явно. Запросы других классов
    // идут в своих хостах и до этого экземпляра не доходят.
    internal static TasksController.FeatureIndexTestHooks Hooks { get; } = new();

    public FeatureIndexByteCacheTests(TestWebApplicationFactory factory)
    {
        // Рубильник общих проектов — тесту участника (образец — ChatListConditionalGetTests).
        factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
        // Регистрация действует только на первом билде хоста (первый тест): последующие вызовы
        // конструктора хост не пересобирают — синглтон уже в контейнере, тот же экземпляр.
        factory.ExtraServices = s => s.AddSingleton(Hooks);
        _factory = factory;
    }

    private HttpClient Client => _factory.CreateAuthenticatedClient();
    private HttpClient Second => _factory.CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private ProjectManager Projects => _factory.Services.GetRequiredService<ProjectManager>();
    private UserStore Users => _factory.Services.GetRequiredService<UserStore>();

    private string OwnerId => Users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
    private string SecondOwnerId => Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;

    private async Task<string> CreateFeatureAsync(HttpClient client, string title)
    {
        var resp = await client.PostAsJsonAsync("/api/tasks", new { title, role = "feature" });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<string> CreateProjectAsync(string name)
    {
        var dir = Path.Combine(_factory.TempDir, "fibc_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var resp = await Client.PostAsJsonAsync("/api/projects", new { name, rootPath = dir });
        resp.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private static async Task<(HttpStatusCode Status, byte[] Body, string? Etag)> GetIndexRawAsync(
        HttpClient client, string? ifNoneMatch = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "/api/tasks/features/index");
        if (ifNoneMatch is not null) req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        var resp = await client.SendAsync(req);
        var body = resp.StatusCode == HttpStatusCode.NotModified ? [] : await resp.Content.ReadAsByteArrayAsync();
        return (resp.StatusCode, body, resp.Headers.ETag?.ToString());
    }

    private static JsonElement RowOf(byte[] body, string featureId) =>
        JsonSerializer.Deserialize<JsonElement>(body).GetProperty("features").EnumerateArray()
            .Single(f => f.GetProperty("featureId").GetString() == featureId);

    private static bool BodyHasTitle(byte[] body, string title) =>
        JsonSerializer.Deserialize<JsonElement>(body).GetProperty("features").EnumerateArray()
            .Any(f => f.GetProperty("title").GetString() == title);

    // ─── Попадание в кэш (тот же ключ → те же байты, без построения) ──────────────────────────

    [Fact]
    public async Task Кэш_НеизменныйОпрос_ТотЖеТег_БезВторогоПостроения()
    {
        FeatureIndexCache.Clear();
        var builds = 0;
        Hooks.AfterBuild = () => builds++;
        try
        {
            await CreateFeatureAsync(Client, "D2: неизменный опрос");

            var (s1, b1, t1) = await GetIndexRawAsync(Client);
            s1.Should().Be(HttpStatusCode.OK);
            t1.Should().NotBeNullOrEmpty();
            builds.Should().Be(1, "первый ответ строится");

            var (s2, b2, t2) = await GetIndexRawAsync(Client);
            s2.Should().Be(HttpStatusCode.OK);
            b2.Should().Equal(b1, "тот же ключ — те же байты из кэша");
            t2.Should().Be(t1, "одинаковое тело — одинаковый тег");
            builds.Should().Be(1, "второй ответ — из кэша: построения не было");

            var (s3, b3, _) = await GetIndexRawAsync(Client, t1);
            s3.Should().Be(HttpStatusCode.NotModified);
            b3.Should().BeEmpty("304 уходит без тела — прежняя логика ETagJsonResult");
            builds.Should().Be(1);
        }
        finally { Hooks.AfterBuild = null; }
    }

    // ─── c1: правка Title/голоса — новый ключ, новое тело, старый тег не 304 ──────────────────

    [Fact]
    public async Task Кэш_ПравкаTitle_НовоеТело_СтарыйТегНе304()
    {
        FeatureIndexCache.Clear();
        var epicId = await CreateFeatureAsync(Client, "D2: правка заголовка");
        var (_, _, tag1) = await GetIndexRawAsync(Client);

        Tasks.Update(epicId, new UpdateTaskRequest(Title: "D2: правка заголовка (переименована)"));

        var (s2, b2, tag2) = await GetIndexRawAsync(Client, tag1);
        s2.Should().Be(HttpStatusCode.OK, "содержимое изменилось — 304 отдал бы устаревшее тело");
        tag2.Should().NotBe(tag1);
        BodyHasTitle(b2, "D2: правка заголовка (переименована)").Should().BeTrue();
    }

    // Голос фичи (SetFeatureNote с оценкой) — правка, не касающаяся индексного ключа: видима
    // телу строки индекса через eta (FeatureBrief.EtaOf, источник note). Тело и тег меняются.
    // Штамп голоса — текущий (stage "cut": фича без задач стоит на cut, FeatureBrief.cs:417;
    // категория — из самой строки): иначе StaleOf гасит оценку и eta не доходит до ответа.
    [Fact]
    public async Task Кэш_ПравкаГолоса_НовоеТело_СтарыйТегНе304()
    {
        FeatureIndexCache.Clear();
        var epicId = await CreateFeatureAsync(Client, "D2: правка голоса");
        var (_, b0, tag1) = await GetIndexRawAsync(Client);
        RowOf(b0, epicId).GetProperty("eta").ValueKind.Should().Be(JsonValueKind.Null,
            "оценки нет — срока в строке нет");
        var kindNow = RowOf(b0, epicId).GetProperty("kind").GetString();
        kindNow.Should().NotBeNull("состояние новой фичи в таблице KindByState — категория строки есть");

        Tasks.SetFeatureNote(epicId, "идём по плану", null, false, "cut", kindNow!,
            new FeatureEstimate(["шаг"], 30, "проверка кэша голоса", 3)).Should().NotBeNull();

        var (s2, b2, tag2) = await GetIndexRawAsync(Client, tag1);
        s2.Should().Be(HttpStatusCode.OK);
        tag2.Should().NotBe(tag1, "голос меняет тело строки (eta) — и тег");
        RowOf(b2, epicId).GetProperty("eta").ValueKind.Should().NotBe(JsonValueKind.Null,
            "оценка голоса дошла до ответа");
    }

    // ─── c2: два владельца и участник общего проекта — раздельные тела ─────────────────────────

    [Fact]
    public async Task Кэш_ДваВладельцаИУчастник_РаздельныеТела_ЧужоеНеОтдаётся()
    {
        FeatureIndexCache.Clear();
        var projectId = await CreateProjectAsync("D2: общий проект");
        await CreateFeatureAsync(Client, "D2: фича первого владельца");
        var (_, ownerBody, ownerTag) = await GetIndexRawAsync(Client);
        BodyHasTitle(ownerBody, "D2: фича первого владельца").Should().BeTrue();

        // Второй владелец: своя личная фича и участникство в проекте первого.
        await CreateFeatureAsync(Second, "D2: фича второго владельца");
        Projects.SetMembers(projectId, [new ProjectMember { UserId = SecondOwnerId, Role = ProjectRole.Editor }]);
        Users.SetFeatureFlag(SecondOwnerId, FeatureFlagKeys.SharedProjects, true);

        var (s2, secondBody, secondTag) = await GetIndexRawAsync(Second);
        s2.Should().Be(HttpStatusCode.OK);
        BodyHasTitle(secondBody, "D2: фича второго владельца").Should().BeTrue("своё тело на месте");
        BodyHasTitle(secondBody, "D2: фича первого владельца").Should().BeFalse(
            "индекс per-owner: чужая фича не попадает, и участникство её не добавляет");
        secondTag.Should().NotBe(ownerTag, "разные тела — разные теги");

        // Чужой тег на своей ручке: 304 не может отдать чужое тело.
        var (s3, crossBody, _) = await GetIndexRawAsync(Second, ownerTag);
        s3.Should().Be(HttpStatusCode.OK);
        BodyHasTitle(crossBody, "D2: фича первого владельца").Should().BeFalse();
    }

    // ─── c4: гонка мутации↔публикации ─────────────────────────────────────────────────────────

    // Шов ставит мутацию между построением+сериализацией и перепроверкой ревизии:
    // 1-й пролёт видит первую мутацию → не публикуется; 2-й пролёт того же запроса видит
    // вторую → отдаётся без кэша; третий запрос строит по спокойному содержимому.
    // Мутация «снять перепроверку ревизии» (if (tasks.ContentRevision == contentRevision) →
    // всегда true): пролёт 1 публикуется под старым ключом, третий запрос берёт его из кэша —
    // builds==2, красный.
    [Fact]
    public async Task Кэш_ГонкаМутации_ПролётНеПубликуется_ОдинПовтор_Не304НаУстаревшее()
    {
        FeatureIndexCache.Clear();
        var epicId = await CreateFeatureAsync(Client, "D2: гонка");

        var mutations = 0;
        Hooks.AfterBuild = () =>
        {
            // Первая мутация — после первого построения (тот построил старое содержимое);
            // вторая — после второго построения того же запроса (тот построил после первой).
            if (++mutations <= 2)
                Tasks.Update(epicId, new UpdateTaskRequest(Title: $"D2: гонка (m{mutations})"));
        };
        try
        {
            var (s1, b1, tag1) = await GetIndexRawAsync(Client);
            s1.Should().Be(HttpStatusCode.OK);
            mutations.Should().Be(2, "расхождение ревизии → один повтор построения");
            BodyHasTitle(b1, "D2: гонка (m1)").Should().BeTrue(
                "ответ построен после первой мутации — и не отдан из кэша");

            Hooks.AfterBuild = null;

            // Третий запрос: содержимое (m2) спокойное → строится заново (провалы не кэшированы).
            var (s2, b2, tag2) = await GetIndexRawAsync(Client, tag1);
            s2.Should().Be(HttpStatusCode.OK, "тело изменилось относительно tag1 — 304 на устаревшем недопустим");
            tag2.Should().NotBe(tag1);
            BodyHasTitle(b2, "D2: гонка (m2)").Should().BeTrue();

            // И теперь ответ стабилен: повтор даёт тот же тег (провал не отравил кэш).
            var (s3, _, tag3) = await GetIndexRawAsync(Client, tag2);
            s3.Should().Be(HttpStatusCode.NotModified);
            tag3.Should().Be(tag2);
        }
        finally { Hooks.AfterBuild = null; }
    }

    // ─── c5: 503 выключенной подсистемы — до кэша ─────────────────────────────────────────────

    [Fact]
    public void Кэш_503ДоКэша_ВыключеннаяПодсистемаНеЧитаетИНеПишет()
    {
        // Посадим тело в кэш под этим зрителем: 503 обязан быть раньше любого обращения к нему.
        FeatureIndexCache.Clear();
        FeatureIndexCache.Put(
            new FeatureIndexCache.Key(OwnerId, null, 1, "hash", 1, FeatureIndexCache.FormatVersion),
            [1, 2, 3]);

        var controller = new TasksController(
            tasks: null!, broadcaster: null!, ai: null!, projects: null!,
            personas: null!, executor: null!, bindings: null!, sessions: null!, spheres: null!,
            noteSync: null, features: null);

        var result = controller.GetFeaturesIndex(null);

        result.Should().BeOfType<ObjectResult>().Which.StatusCode.Should().Be(503);
        FeatureIndexCache.CountForTests(OwnerId).Should().Be(1,
            "503 не читает и не пишет кэш: единственный вход — посаженный тестом");
    }
}
