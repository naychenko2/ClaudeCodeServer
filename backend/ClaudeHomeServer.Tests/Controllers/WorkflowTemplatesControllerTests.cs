using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// B1c: REST CRUD шаблонов процесса (разрез §6 И8). Пути к инварианту, проверяемые здесь:
// аноним → 401; не-admin пишет глобальный → 403; участник общего проекта, не владелец, пишет
// проектный → 403; посторонний читает проектные → 404; владелец пишет проектный → 200.
// Плюс контракт версии: PUT без expectedVersion → 400 (стор не вызывается), два PUT с одним
// expectedVersion — второй 409 и в сторе остаётся первый.
[Trait("Category", "Host")]
public class WorkflowTemplatesControllerTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;

    public WorkflowTemplatesControllerTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
    }

    // Первый тестовый пользователь — admin (сид TestWebApplicationFactory), второй — обычный.
    private HttpClient Admin() => _factory.CreateAuthenticatedClient();
    private HttpClient User() => _factory.CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    private static string NewId() => Guid.NewGuid().ToString();

    private static object Body(string id, string name, object[] stages) =>
        new { id, name, description = "тестовый", stages };

    private static object[] Stage(string role, string presence = "on") =>
        [new { role, presence }];

    private async Task<string> CreateGlobalAsync(HttpClient client, string name = "Глобальный")
    {
        var id = NewId();
        var resp = await client.PostAsJsonAsync("/api/workflow-templates",
            Body(id, name, Stage("plan")));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        return id;
    }

    // Общий проект владельца (admin) со вторым пользователем в роли role; id проекта.
    private async Task<string> SharedProjectAsync(string role)
    {
        var owner = Admin();
        var member = User();
        foreach (var c in new[] { owner, member })
            (await c.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true }))
                .EnsureSuccessStatusCode();
        var dir = Path.Combine(_factory.TempDir, "wft_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var created = await owner.PostAsJsonAsync("/api/projects",
            new { name = "Шаблоны" + Guid.NewGuid().ToString("N")[..6], rootPath = dir });
        created.EnsureSuccessStatusCode();
        var id = JsonSerializer.Deserialize<JsonElement>(await created.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        if (role.Length > 0)
            (await owner.PostAsJsonAsync($"/api/projects/{id}/members",
                new { username = TestWebApplicationFactory.SecondUsername, role })).EnsureSuccessStatusCode();
        return id;
    }

    private async Task<JsonElement> GetJsonAsync(HttpClient client, string path)
    {
        var resp = await client.GetAsync(path);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        return await resp.Content.ReadFromJsonAsync<JsonElement>();
    }

    private static JsonElement FindTemplate(JsonElement list, string id) => list
        .EnumerateArray().First(e => e.GetProperty("template").GetProperty("id").GetString() == id);

    // ─── Аноним и чтение глобальных ────────────────────────────────────────────

    [Fact]
    public async Task Аноним_ЧитаетСписок_401()
    {
        (await _factory.CreateClient().GetAsync("/api/workflow-templates"))
            .StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        (await _factory.CreateClient().GetAsync("/api/workflow-templates/builtin-full-cycle"))
            .StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [Theory]
    [InlineData("full-cycle", "Полный цикл")]
    [InlineData("fast-track", "Быстрый трек")]
    public async Task ЛюбойЧитаетГлобальные_ВстроенныеВидны(string key, string name)
    {
        var list = await GetJsonAsync(User(), "/api/workflow-templates");
        var entry = FindTemplate(list, $"builtin-{key}");
        entry.GetProperty("scope").GetString().Should().Be("global");
        entry.GetProperty("template").GetProperty("name").GetString().Should().Be(name);
    }

    // ─── B08: мета списка ──────────────────────────────────────────────────────

    [Fact]
    public async Task Список_ПроектнаяКопия_BasedOnLatestVersion_ЭтоТекущаяВерсияГлобального()
    {
        var gid = await CreateGlobalAsync(Admin(), "Исходный");
        // три правки поднимают глобальный с v1 до v4
        for (var v = 1; v <= 3; v++)
        {
            var put = await Admin().PutAsJsonAsync($"/api/workflow-templates/{gid}", new
            {
                name = "Исходный", stages = Stage("plan"), expectedVersion = v,
            });
            put.StatusCode.Should().Be(HttpStatusCode.OK);
        }
        var projectId = await SharedProjectAsync("");
        var copyId = NewId();
        var created = await Admin().PostAsJsonAsync($"/api/workflow-templates?projectId={projectId}", new
        {
            id = copyId, name = "Копия", stages = Stage("plan"), basedOn = new { templateId = gid, version = 3 },
        });
        created.StatusCode.Should().Be(HttpStatusCode.OK);

        var entry = FindTemplate(await GetJsonAsync(Admin(), $"/api/workflow-templates?projectId={projectId}"), copyId);
        entry.GetProperty("basedOnLatestVersion").GetInt32().Should().Be(4);
        var basedOn = entry.GetProperty("basedOn");
        basedOn.GetProperty("templateId").GetString().Should().Be(gid);
        basedOn.GetProperty("name").GetString().Should().Be("Исходный");
        basedOn.GetProperty("version").GetInt32().Should().Be(3);
        entry.GetProperty("stageCount").GetInt32().Should().Be(1);
        entry.GetProperty("diffFromPreset").ValueKind.Should().Be(JsonValueKind.Null);

        // удалили оригинал — basedOnLatestVersion null
        (await Admin().DeleteAsync($"/api/workflow-templates/{gid}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        var after = FindTemplate(await GetJsonAsync(Admin(), $"/api/workflow-templates?projectId={projectId}"), copyId);
        after.GetProperty("basedOnLatestVersion").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public async Task Список_UsageCount_СчитаетФичиСПодтверждённымМаршрутомЭтогоШаблона()
    {
        var gid = await CreateGlobalAsync(Admin(), "Для фич");
        var otherId = await CreateGlobalAsync(Admin(), "Другой");
        var tasks = _factory.Services.GetRequiredService<TaskManager>();
        var ownerId = _factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        foreach (var template in new[] { gid, gid, otherId })
        {
            var epic = tasks.Create(null, ownerId, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
            tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow { TemplateId = template, Scope = "global", ConfirmedVersion = 1 });
        }

        var list = await GetJsonAsync(Admin(), "/api/workflow-templates");
        FindTemplate(list, gid).GetProperty("usageCount").GetInt32().Should().Be(2);
        FindTemplate(list, otherId).GetProperty("usageCount").GetInt32().Should().Be(1);
        FindTemplate(list, "builtin-fast-track").GetProperty("usageCount").GetInt32().Should().Be(0);
        // чужой пользователь эпиков админа не видит
        FindTemplate(await GetJsonAsync(User(), "/api/workflow-templates"), gid)
            .GetProperty("usageCount").GetInt32().Should().Be(0);
    }

    // ─── Запись глобальных: только admin ───────────────────────────────────────

    [Fact]
    public async Task НеАдминПишетГлобальный_403_СторНеТронут()
    {
        var put = await User().PostAsJsonAsync("/api/workflow-templates",
            Body(NewId(), "Чужой глобальный", Stage("plan")));
        put.StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var list = await GetJsonAsync(User(), "/api/workflow-templates");
        list.EnumerateArray().Should().NotContain(e =>
            e.GetProperty("template").GetProperty("name").GetString() == "Чужой глобальный");
    }

    [Fact]
    public async Task АдминСоздаётГлобальный_200_Версия1_ЛюбойЧитаетКарточку()
    {
        var id = await CreateGlobalAsync(Admin(), "Видимый всем");

        var created = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        created.GetProperty("version").GetInt32().Should().Be(1);
        created.GetProperty("builtInKey").ValueKind.Should().Be(JsonValueKind.Null);

        // карточку глобального шаблона читает и не-admin
        await GetJsonAsync(User(), $"/api/workflow-templates/{id}");
    }

    [Fact]
    public async Task СозданиеСУжеСуществующимId_409_АНеТихаяПерезапись()
    {
        var id = await CreateGlobalAsync(Admin(), "Первый");
        var again = await Admin().PostAsJsonAsync("/api/workflow-templates",
            Body(id, "Второй поверх", Stage("plan")));
        again.StatusCode.Should().Be(HttpStatusCode.Conflict);

        var kept = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        kept.GetProperty("name").GetString().Should().Be("Первый");
    }

    // ─── Круговой проезд графа (G1, доработка B1c): id/after/lane доезжают туда и обратно ───

    [Fact]
    public async Task ПолядляГрафа_IdAfterLane_КругомЧерезPostИGet_ИЧерезPut()
    {
        var id = NewId();
        object[] stages =
        [
            new { role = "plan", presence = "on", id = "plan" },
            new { role = "step", presence = "on", id = "step-back", after = new[] { "plan" }, lane = "back" },
            new { role = "step", presence = "on", id = "step-front", after = new[] { "plan" }, lane = "front" },
            new { role = "review", presence = "on", id = "review", after = new[] { "step-back", "step-front" } },
        ];
        var post = await Admin().PostAsJsonAsync("/api/workflow-templates", Body(id, "Граф", stages));
        post.StatusCode.Should().Be(HttpStatusCode.OK);

        var saved = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        AssertGraph(saved);

        // Правка шаблона (PUT) эти же поля не теряет: стор пишет модель целиком.
        var put = await Admin().PutAsJsonAsync($"/api/workflow-templates/{id}",
            new { id, name = "Граф правка", stages, expectedVersion = 1 });
        put.StatusCode.Should().Be(HttpStatusCode.OK);
        AssertGraph(await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}"));

        static void AssertGraph(JsonElement template)
        {
            var got = template.GetProperty("stages").EnumerateArray().ToList();
            got.Select(s => s.GetProperty("id").GetString()).Should().Equal("plan", "step-back", "step-front", "review");
            got[0].TryGetProperty("after", out var rootAfter).Should().BeTrue();
            (rootAfter.ValueKind == JsonValueKind.Null).Should().BeTrue("у этапа без After поле остаётся null — «после предыдущего»");
            got[1].GetProperty("after").EnumerateArray().Select(a => a.GetString()).Should().Equal("plan");
            got[1].GetProperty("lane").GetString().Should().Be("back");
            got[2].GetProperty("lane").GetString().Should().Be("front");
            got[3].GetProperty("after").EnumerateArray().Select(a => a.GetString())
                .Should().Equal("step-back", "step-front");
        }
    }

    [Fact]
    public async Task ГрафНеПрошёлПравила_400_ШаблонНеСохранён()
    {
        var id = NewId();
        // step-back никто не ждёт — висящая ветка (Г1).
        object[] stages =
        [
            new { role = "plan", presence = "on", id = "plan" },
            new { role = "step", presence = "on", id = "step-back", after = new[] { "plan" }, lane = "back" },
            new { role = "review", presence = "on", id = "review", after = new[] { "plan" } },
        ];

        var post = await Admin().PostAsJsonAsync("/api/workflow-templates", Body(id, "Битый граф", stages));

        post.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await Admin().GetAsync($"/api/workflow-templates/{id}")).StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // ─── Версия: expectedVersion (c5, c6) ──────────────────────────────────────

    [Fact]
    public async Task ПравкаБезExpectedVersion_400_ШаблонНеТронут()
    {
        var id = await CreateGlobalAsync(Admin(), "До правки");

        var put = await Admin().PutAsJsonAsync($"/api/workflow-templates/{id}",
            new { id, name = "После правки", stages = Stage("plan") });
        put.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        var kept = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        kept.GetProperty("name").GetString().Should().Be("До правки");
        kept.GetProperty("version").GetInt32().Should().Be(1);
    }

    [Fact]
    public async Task ДваПуткаСОднимExpectedVersion_Второй409_ВСтореПервый()
    {
        var id = await CreateGlobalAsync(Admin(), "Исходный");
        var version = (await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}"))
            .GetProperty("version").GetInt32();

        var first = await Admin().PutAsJsonAsync($"/api/workflow-templates/{id}",
            new { id, name = "Первая правка", stages = Stage("plan"), expectedVersion = version });
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        (await first.Content.ReadFromJsonAsync<JsonElement>())
            .GetProperty("version").GetInt32().Should().Be(version + 1);

        // тот же expectedVersion — устаревшая версия: отказ, а не перезапись первой правки
        var second = await Admin().PutAsJsonAsync($"/api/workflow-templates/{id}",
            new { id, name = "Вторая правка", stages = Stage("plan"), expectedVersion = version });
        second.StatusCode.Should().Be(HttpStatusCode.Conflict);

        var kept = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        kept.GetProperty("name").GetString().Should().Be("Первая правка");
        kept.GetProperty("version").GetInt32().Should().Be(version + 1);
    }

    // ─── Валидатор: 400 со списком ─────────────────────────────────────────────

    [Fact]
    public async Task НевалидныйШаблон_400СоСпискомОшибок()
    {
        var resp = await Admin().PostAsJsonAsync("/api/workflow-templates",
            new
            {
                id = NewId(),
                name = "Битый",
                stages = new object[]
                {
                    new { role = "нет-такой-роли", presence = "on" },
                    new { role = "plan", presence = "on" },
                    new { role = "plan", presence = "off" },
                },
            });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("errors").GetArrayLength().Should().BeGreaterThanOrEqualTo(2);
    }

    // ─── Проектные: читает имеющий доступ, пишет только владелец (И8) ──────────

    [Fact]
    public async Task ВладелецПишетПроектный_200_УчастникЧитаетНоНеПишет()
    {
        var projectId = await SharedProjectAsync("editor");
        var id = NewId();

        var created = await Admin().PostAsJsonAsync($"/api/workflow-templates?projectId={projectId}",
            Body(id, "Проектный шаблон", Stage("step")));
        created.StatusCode.Should().Be(HttpStatusCode.OK);

        // участник проекта читает проектные — список с меткой области и карточка
        var list = await GetJsonAsync(User(), $"/api/workflow-templates?projectId={projectId}");
        FindTemplate(list, id).GetProperty("scope").GetString().Should().Be("project");
        (await GetJsonAsync(User(), $"/api/workflow-templates/{id}?projectId={projectId}"))
            .GetProperty("name").GetString().Should().Be("Проектный шаблон");

        // но не пишет: ни созданием, ни правкой (право Configure — только владелец)
        (await User().PostAsJsonAsync($"/api/workflow-templates?projectId={projectId}",
            Body(NewId(), "Чужой проектный", Stage("step"))))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await User().PutAsJsonAsync($"/api/workflow-templates/{id}?projectId={projectId}",
            new { id, name = "Чужая правка", stages = Stage("step"), expectedVersion = 1 }))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var kept = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}?projectId={projectId}");
        kept.GetProperty("name").GetString().Should().Be("Проектный шаблон");
    }

    [Fact]
    public async Task ПостороннийЧитаетПроектные_404_ИСписокИКарточка()
    {
        var projectId = await SharedProjectAsync(role: ""); // без участников
        var id = await CreateGlobalAsync(Admin());

        (await User().GetAsync($"/api/workflow-templates?projectId={projectId}"))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await User().GetAsync($"/api/workflow-templates/{id}?projectId={projectId}"))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task УдалениеПроектного_Владелец204_Участник403()
    {
        var projectId = await SharedProjectAsync("editor");
        var id = NewId();
        (await Admin().PostAsJsonAsync($"/api/workflow-templates?projectId={projectId}",
            Body(id, "К удалению", Stage("step")))).EnsureSuccessStatusCode();

        (await User().DeleteAsync($"/api/workflow-templates/{id}?projectId={projectId}"))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);
        (await Admin().DeleteAsync($"/api/workflow-templates/{id}?projectId={projectId}"))
            .StatusCode.Should().Be(HttpStatusCode.NoContent);
        (await Admin().GetAsync($"/api/workflow-templates/{id}?projectId={projectId}"))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // ─── Встроенные: удалить нельзя, сбросить — admin, версия+1 ────────────────

    [Fact]
    public async Task ВстроенныйУдалитьНельзя_403_СбросАдминомДаётВерсиюПлюсОдин()
    {
        var before = (await GetJsonAsync(Admin(), "/api/workflow-templates/builtin-full-cycle"))
            .GetProperty("version").GetInt32();

        (await Admin().DeleteAsync("/api/workflow-templates/builtin-full-cycle"))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);

        // не-admin сбросить не может
        (await User().PostAsync("/api/workflow-templates/builtin-full-cycle/reset", null))
            .StatusCode.Should().Be(HttpStatusCode.Forbidden);

        var reset = await Admin().PostAsync("/api/workflow-templates/builtin-full-cycle/reset", null);
        reset.StatusCode.Should().Be(HttpStatusCode.OK);
        var after = await reset.Content.ReadFromJsonAsync<JsonElement>();
        after.GetProperty("version").GetInt32().Should().Be(before + 1);
        after.GetProperty("name").GetString().Should().Be("Полный цикл");
    }

    [Fact]
    public async Task СбросНеВстроенного_400_ЧужойId_404()
    {
        var id = await CreateGlobalAsync(Admin(), "Не встроенный");
        (await Admin().PostAsync($"/api/workflow-templates/{id}/reset", null))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await Admin().PostAsync($"/api/workflow-templates/{NewId()}/reset", null))
            .StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // ─── Фича 446f75cc: REST-предпросмотр подсказки (разрез §1, c5) ─────────────
    // Та же OrchestratorReportHint.Build на синтетической задаче; 0 записей, 0 ходов.
    // Тумблер доставки в конфиге фабрики ВЫКЛЮЧЕН (дефолт false) — и предпросмотр всё равно
    // отдаёт текст: deliveryEnabled: true внутри эндпоинта (единственная точка обхода).

    private static Task<HttpResponseMessage> PreviewAsync(HttpClient client, object body) =>
        client.PostAsJsonAsync("/api/workflow-templates/report-hint-preview", body);

    private static object PreviewBody(string role, string sample, string? onReportPrompt = null,
        string stageId = "step-1", string? title = null, string? lane = null) =>
        new { role, stageId, title, lane, onReportPrompt, sample };

    [Fact]
    public async Task Предпросмотр_Авторизованный_ТекстETапаВСинтетическойЗадаче()
    {
        var resp = await PreviewAsync(Admin(),
            PreviewBody("step", "done", "текст этапа", stageId: "review-x", title: "Сборка", lane: "back"));

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var text = (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("text").GetString()!;
        text.Should().Contain("### Подсказка по докладу");
        text.Should().Contain("текст этапа", "секция текста этапа берётся из запроса");
        text.Should().Contain("Текст этапа (Оркестратору после доклада):");
        text.Should().Contain("роль: step");
        text.Should().Contain("этап: review-x");
        text.Should().Contain("линия: back");
        text.Should().Contain("Фича предпросмотра");
        text.Should().Contain("сдача ≠ приёмка", "правило step без вердикта (И4)");
    }

    [Theory]
    [InlineData("returned", "ОДНУ доработку")]
    [InlineData("accepted", "принято: сверь обязательные замечания")]
    public async Task Предпросмотр_ПримерыПоВердикту_ПравилоРевью(string sample, string expected)
    {
        var resp = await PreviewAsync(User(), PreviewBody("review", sample, "проверь доработку"));

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var text = (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("text").GetString()!;
        text.Should().Contain(expected);
        text.Should().Contain("исход: " + (sample == "returned" ? "returned" : "accepted"));
    }

    [Fact]
    public async Task Предпросмотр_Поиск_ПравилоПоискаБезSeverityReturnedВердикт()
    {
        // И2 (c5): в поисковой подсказке нет слов severity/returned/«вердикт» — только
        // «проверь тех же целей»; исход поиска — «сдана», суждение не угадывается.
        var resp = await PreviewAsync(User(), PreviewBody("review", "search", "проверь выборку"));

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var text = (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("text").GetString()!;
        text.Should().Contain("передай проверке тех же целей");
        text.Should().Contain("исход: сдана");
        var lower = text.ToLowerInvariant();
        lower.Should().NotContain("severity");
        lower.Should().NotContain("returned");
        lower.Should().NotContain("вердикт", "И2: в поисковой подсказке нет суждений (b5504198)");
    }

    [Theory]
    [InlineData(600, true)]
    [InlineData(601, false)]
    public async Task Предпросмотр_ГраницаДлиныТекста_ЖёсткийЛимит(int len, bool expectedOk)
    {
        var resp = await PreviewAsync(Admin(),
            PreviewBody("step", "done", new string('я', len)));

        resp.StatusCode.Should().Be(expectedOk ? HttpStatusCode.OK : HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task Предпросмотр_MergeSTекстом_400_БезТекста_200()
    {
        (await PreviewAsync(Admin(), PreviewBody("merge", "done", "текст"))).StatusCode
            .Should().Be(HttpStatusCode.BadRequest);
        (await PreviewAsync(Admin(), PreviewBody("merge", "done"))).StatusCode
            .Should().Be(HttpStatusCode.OK, "у merge нет адресата реакции, но сам текст пуст — правил нет, база есть");
    }

    [Fact]
    public async Task Предпросмотр_НеизвестнаяРольИПример_400()
    {
        (await PreviewAsync(User(), PreviewBody("секретарь", "done"))).StatusCode
            .Should().Be(HttpStatusCode.BadRequest);
        (await PreviewAsync(User(), PreviewBody("step", "провал"))).StatusCode
            .Should().Be(HttpStatusCode.BadRequest);
    }

    [Fact]
    public async Task Предпросмотр_Аноним_401()
    {
        (await _factory.CreateClient().PostAsJsonAsync("/api/workflow-templates/report-hint-preview",
            PreviewBody("step", "done"))).StatusCode.Should().Be(HttpStatusCode.Unauthorized);
    }

    [Fact]
    public async Task Предпросмотр_НичегоНеПишетСписокШтатных()
    {
        var beforeCount = (await GetJsonAsync(Admin(), "/api/workflow-templates")).EnumerateArray().Count();

        var resp = await PreviewAsync(Admin(), PreviewBody("step", "done", "текст этапа"));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var afterCount = (await GetJsonAsync(Admin(), "/api/workflow-templates")).EnumerateArray().Count();
        afterCount.Should().Be(beforeCount, "предпросмотр — 0 записей: список шаблонов не изменился");
    }

    // ─── Продолжение фичи 446f75cc (контракт v1 §4–5, B2b): предпросмотр v2 — исход,
    // ─── варианты по исходам, цели, noTurnReason. Старый формат с sample — как прежде.

    [Fact]
    public async Task ПредпросмотрV2_ТотЖеВыборЧтоВДоставке()
    {
        var resp = await PreviewAsync(Admin(), new
        {
            role = "review",
            stageId = "review-1",
            title = "Проверка",
            onReportPrompt = "общий текст",
            onReportPromptsByOutcome = new
            {
                accepted = "маркер-А",
                accepted_with_remarks = "маркер-В",
                returned = "маркер-Б",
                no_verdict = "маркер-Г",
            },
            outcome = "returned",
            goals = 6,
        });

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var json = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var text = json.GetProperty("text").GetString()!;
        text.Should().NotBeEmpty("пример виден и при выключенной доставке — сборщик включён принудительно");
        text.Should().Contain("маркер-Б", "взят ровно ключ запрошенного исхода — тот же выбор, что в доставке");
        text.Should().NotContain("маркер-А").And.NotContain("маркер-В").And.NotContain("общий текст",
            "точный ключ приоритетнее прочих вариантов и общего текста");
        json.GetProperty("source").GetString().Should().Be("outcome");
        json.GetProperty("outcome").GetString().Should().Be("returned");
        json.GetProperty("deliveryEnabled").GetBoolean().Should().BeFalse(
            "deliveryEnabled — фактическое значение Tasks:ReportHints:Enabled (тумблер выключен по умолчанию)");
        json.GetProperty("goalsShown").GetInt32().Should().Be(6);
        json.GetProperty("goalsTotal").GetInt32().Should().Be(6);
        json.GetProperty("truncated").GetBoolean().Should().BeFalse("места в блоке хватает — сокращения сводки нет");
    }

    [Fact]
    public async Task Предпросмотр_СтарыйФорматЗапросаРаботает()
    {
        var resp = await PreviewAsync(User(), PreviewBody("review", "returned", "текст этапа"));

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var json = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var text = json.GetProperty("text").GetString()!;
        text.Should().Contain(OrchestratorReportHint.Header).And.Contain("текст этапа",
            "старый запрос с sample — прежний блок и прежний выбор общего текста");
        json.GetProperty("outcome").GetString().Should().Be("returned");
        json.GetProperty("source").GetString().Should().Be("stage",
            "вариантов нет — взята общая текст этапа");
    }

    // Снимок файлового следа стенда: путь:длина каждого файла TempDir — покрывает задачи
    // (projects.json), журнал (feature-journal), сессии и ходы. Мутация «предпросмотр пишет»
    // (шаблон, задача, журнал) делает этот тест красным.
    private List<string> SnapshotFiles() => Directory
        .EnumerateFiles(_factory.TempDir, "*", SearchOption.AllDirectories)
        .Select(p => Path.GetRelativePath(_factory.TempDir, p) + ":" + new FileInfo(p).Length)
        .Order(StringComparer.Ordinal)
        .ToList();

    [Fact]
    public async Task Предпросмотр_НичегоНеПишет()
    {
        // Разогрев: первый GET мог бы записать кэш/индекс — снимок берём после разогрева.
        var tasksBefore = _factory.Services.GetRequiredService<TaskManager>().GetAll().Count;
        var before = SnapshotFiles();

        var resp = await PreviewAsync(Admin(), new
        {
            role = "review",
            stageId = "review-1",
            onReportPrompt = "общий текст",
            onReportPromptsByOutcome = new { returned = "маркер-Б" },
            outcome = "returned",
            goals = 3,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        SnapshotFiles().Should().Equal(before,
            "предпросмотр ничего не пишет: ни записей журнала, ни задач, ни ходов");
        _factory.Services.GetRequiredService<TaskManager>().GetAll().Count
            .Should().Be(tasksBefore, "задач предпросмотр не создаёт");
    }

    [Theory]
    [InlineData("step", null, "search", "search у step — не ключ step")]
    [InlineData("review", true, "accepted", "accepted у этапа поиска — единственный ключ search")]
    [InlineData("review", null, "search", "search без режима поиска — у review ключи вердикта")]
    [InlineData("merge", null, "done", "у merge исходов нет — пример невозможен")]
    [InlineData("qa", null, "done", "done — не ключ qa")]
    [InlineData("step", null, "банан", "неизвестный исход")]
    public async Task ПредпросмотрV2_НевозможныйПример_400(string role, bool? noVerdict, string outcome, string note)
    {
        (await PreviewAsync(User(), new { role, noVerdict, outcome })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, note);
    }

    [Fact]
    public async Task ПредпросмотрV2_ВариантНеСтрокой_400ДоСборки()
    {
        var content = new StringContent(
            """{"role":"step","outcome":"done","onReportPromptsByOutcome":{"done":5}}""",
            System.Text.Encoding.UTF8, "application/json");

        (await Admin().PostAsync("/api/workflow-templates/report-hint-preview", content)).StatusCode
            .Should().Be(HttpStatusCode.BadRequest,
                "не-строковое значение варианта отклоняется разбором тела ([ApiController]) — до сборки");
    }

    [Theory]
    [InlineData("step", null, "done", "неизвестный", "у step ключей нет, кроме done/rework_done")]
    [InlineData("review", null, "returned", "done", "ключ step у review не допустим")]
    [InlineData("design", null, "done", "done", "у design ключей нет вовсе")]
    public async Task ПредпросмотрV2_КлючВариантаНеДляРоли_400(string role, bool? noVerdict,
        string outcome, string key, string note)
    {
        (await PreviewAsync(User(), new
        {
            role,
            noVerdict,
            outcome,
            onReportPromptsByOutcome = new Dictionary<string, string> { [key] = "текст" },
        })).StatusCode.Should().Be(HttpStatusCode.BadRequest, note);
    }

    [Fact]
    public async Task ПредпросмотрV2_ВариантДлиннееЛимита_400()
    {
        (await PreviewAsync(Admin(), new
        {
            role = "step",
            outcome = "done",
            onReportPromptsByOutcome = new Dictionary<string, string> { ["done"] = new string('я', 601) },
        })).StatusCode.Should().Be(HttpStatusCode.BadRequest,
            "линия значения варианта — та же, что у общего текста (контракт v1 §1)");
    }

    [Theory]
    [InlineData(13)]
    [InlineData(-1)]
    public async Task ПредпросмотрV2_ЦелиВнеПотолка_400(int goals)
    {
        (await PreviewAsync(Admin(), new { role = "step", outcome = "done", goals })).StatusCode
            .Should().Be(HttpStatusCode.BadRequest, "goals — 0–12 (контракт v1 §5)");
    }

    [Theory]
    [InlineData("plan", null, "result_card", "plan при Show по умолчанию — результат карточкой, нового хода нет")]
    [InlineData("design", true, "result_card", null)]
    [InlineData("design", false, null, "Show=off — прежний путь доклада, ход есть")]
    [InlineData("interview", null, "no_delivery_path", "интервью ведётся в основном чате — пути доставки нет")]
    [InlineData("step", null, null, null)]
    public async Task ПредпросмотрV2_NoTurnReason_ПоРолиИShow(string role, bool? show,
        string? expected, string? note)
    {
        var resp = await PreviewAsync(Admin(), new { role, show });

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var prop = (await resp.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("noTurnReason");
        if (expected is null)
            prop.ValueKind.Should().Be(JsonValueKind.Null, note);
        else
            prop.GetString().Should().Be(expected, note);
    }

    [Fact]
    public async Task ПредпросмотрV2_ReworkDone_ЗадачаReworkЭтапStep()
    {
        var resp = await PreviewAsync(Admin(), new
        {
            role = "step",
            stageId = "step-1",
            outcome = "rework_done",
            onReportPrompt = "общий текст",
            onReportPromptsByOutcome = new { done = "маркер-А", rework_done = "маркер-Б" },
        });

        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var json = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var text = json.GetProperty("text").GetString()!;
        // Выбор варианта здесь не проверяется (его сторожит ПредпросмотрV2_ТотЖеВыборЧтоВДоставке):
        // смысл теста — маппинг «ключ задаёт роль задачи примера», контракт v1 §5.
        text.Should().Contain("роль: rework", "rework_done — задача примера rework");
        text.Should().Contain("этап: step-1", "доработку забирает этап step: маршрут и слепок — step");
        json.GetProperty("outcome").GetString().Should().Be("rework_done",
            "исход примера — ключ rework_done (ResolveOutcome у роли rework)");
    }

    // ─── Контракт v1 §4 (B2b, c4): PUT без поля — сохраняет прежде полученные варианты
    // ─── этапа; явный {} — явная очистка.

    private static object VariantStage() =>
        new { id = "step-1", role = "step", onReportPromptsByOutcome = new { done = "текст-А", rework_done = "текст-Б" } };

    [Fact]
    public async Task Варианты_PUTБезПоляСохраняетПреждеПолученные()
    {
        var id = NewId();
        (await Admin().PostAsJsonAsync("/api/workflow-templates",
            Body(id, "С вариантами", [VariantStage()]))).EnsureSuccessStatusCode();

        // Правка без поля вариантов: тот же id этапа, роль и режим поиска не сменились —
        // стор восстанавливает прежде полученные варианты и перепроверяет их валидацией.
        var put = await Admin().PutAsJsonAsync($"/api/workflow-templates/{id}", new
        {
            name = "С вариантами",
            stages = new object[] { new { id = "step-1", role = "step", title = "Шаг" } },
            expectedVersion = 1,
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var got = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        var variants = got.GetProperty("stages")[0].GetProperty("onReportPromptsByOutcome");
        variants.GetProperty("done").GetString().Should().Be("текст-А");
        variants.GetProperty("rework_done").GetString().Should().Be("текст-Б");
    }

    [Fact]
    public async Task Варианты_PUTПустойОбъектОчищает()
    {
        var id = NewId();
        (await Admin().PostAsJsonAsync("/api/workflow-templates",
            Body(id, "С вариантами", [VariantStage()]))).EnsureSuccessStatusCode();

        // Явный {} — намеренная очистка: тело приоритетно, восстановление варианты не трогает.
        var put = await Admin().PutAsJsonAsync($"/api/workflow-templates/{id}", new
        {
            name = "С вариантами",
            stages = new object[]
            {
                new { id = "step-1", role = "step", onReportPromptsByOutcome = new { } },
            },
            expectedVersion = 1,
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK);

        var got = await GetJsonAsync(Admin(), $"/api/workflow-templates/{id}");
        got.GetProperty("stages")[0].TryGetProperty("onReportPromptsByOutcome", out _)
            .Should().BeFalse("очистка записана: пустой словарь в файл не пишется (WhenWritingNull)");
    }
}
