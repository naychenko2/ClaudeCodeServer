using System.Net;
using System.IdentityModel.Tokens.Jwt;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// Критерии приёмки: один гейт в TaskManager, одинаковый отказ через MCP (Deny) и REST (400).
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class TasksAcceptanceGateTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public TasksAcceptanceGateTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "tasks_acceptance_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    // Одна папка — один проект на владельца: проект заводим один раз, сессий в нём можно несколько
    private string? _projectId;

    private async Task<string> CreateSessionAsync()
    {
        if (_projectId is null)
        {
            var project = await _client.PostAsJsonAsync("/api/projects",
                new { name = "TasksAcceptance", rootPath = _projectDir, createDirectory = true });
            project.EnsureSuccessStatusCode();
            _projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
                .GetProperty("id").GetString()!;
        }
        var projectId = _projectId;
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private async Task<(string Text, bool IsError)> CallToolAsync(string sessionId, string tool, object args)
    {
        var resp = await _client.PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = args },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync()).GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        return (result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!, isError);
    }

    private async Task<string> CreateTaskWithThreeCriteriaAsync(string sessionId)
    {
        var (text, isError) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "С критериями",
            acceptance = new[] { new { text = "первый" }, new { text = "второй" }, new { text = "третий" } },
        });
        isError.Should().BeFalse(text);
        return JsonSerializer.Deserialize<JsonElement>(text).GetProperty("id").GetString()!;
    }

    [Fact]
    public async Task Complete_БезСвидетельств_DenyСПеречнем_ИЗаТемЗакрываетсяСТремя()
    {
        var sessionId = await CreateSessionAsync();
        var id = await CreateTaskWithThreeCriteriaAsync(sessionId);

        var (denyText, isError) = await CallToolAsync(sessionId, "tasks_complete", new { id });
        isError.Should().BeTrue();
        denyText.Should().Contain("c1").And.Contain("c2").And.Contain("c3");

        var (okText, okErr) = await CallToolAsync(sessionId, "tasks_complete", new
        {
            id,
            evidence = new[]
            {
                new { criterionId = "c1", how = "тест", result = "зелёный" },
                new { criterionId = "c2", how = "тест", result = "зелёный" },
                new { criterionId = "c3", how = "тест", result = "зелёный" },
            },
        });
        okErr.Should().BeFalse(okText);
        JsonSerializer.Deserialize<JsonElement>(okText).GetProperty("evidence").GetArrayLength().Should().Be(3);
    }

    [Fact]
    public async Task Complete_ЭпикСПометкойClosedWithoutCheck_ЗакрываетсяБезСвидетельств_ШагСПометкойОтказ()
    {
        // Ревью 08597a4f (п.3): outcome у tasks_complete принимается только у дефекта и эпика
        // (TasksToolset.cs:789). Мутация «убрать || task.Role == TaskRoles.Feature» должна
        // краснить первую половину: без неё outcome эпика отбрасывается и гейт отказывает.
        var sessionId = await CreateSessionAsync();
        var (epicText, epicErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Эпик с критериями",
            role = "feature",
            acceptance = new[] { new { text = "первый" }, new { text = "второй" } },
        });
        epicErr.Should().BeFalse(epicText);
        var epicId = JsonSerializer.Deserialize<JsonElement>(epicText).GetProperty("id").GetString()!;

        var (okText, okErr) = await CallToolAsync(sessionId, "tasks_complete",
            new { id = epicId, outcome = "closedWithoutCheck" });
        okErr.Should().BeFalse(okText);
        var epic = JsonSerializer.Deserialize<JsonElement>(okText);
        epic.GetProperty("status").GetString().Should().Be("done");
        epic.GetProperty("outcome").GetString().Should().Be("closedWithoutCheck");

        // Шаг с outcome — по-прежнему отказ с перечнем критериев (outcome отбрасывается)
        var stepId = await CreateTaskWithThreeCriteriaAsync(sessionId);
        var (denyText, denied) = await CallToolAsync(sessionId, "tasks_complete",
            new { id = stepId, outcome = "closedWithoutCheck" });
        denied.Should().BeTrue(denyText);
        denyText.Should().Contain("c1").And.Contain("c2").And.Contain("c3");
    }

    [Fact]
    public async Task Rest_ЗакрытиеБезСвидетельств_400СТемЖеПеречнем()
    {
        var sessionId = await CreateSessionAsync();
        var id = await CreateTaskWithThreeCriteriaAsync(sessionId);

        var resp = await _client.PutAsJsonAsync($"/api/tasks/{id}", new { status = "done" });

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var body = await resp.Content.ReadAsStringAsync();
        body.Should().Contain("c1").And.Contain("c2").And.Contain("c3");

        var ok = await _client.PutAsJsonAsync($"/api/tasks/{id}", new
        {
            status = "done",
            evidence = new[]
            {
                new { criterionId = "c1", how = "h", result = "r" },
                new { criterionId = "c2", how = "h", result = "r" },
                new { criterionId = "c3", how = "h", result = "r" },
            },
        });
        ok.StatusCode.Should().Be(HttpStatusCode.OK, await ok.Content.ReadAsStringAsync());
    }

    // Сессия, РЕАЛЬНО привязанная к задаче (Session.TaskId) — чат-исполнитель
    private void BindToTask(string sessionId, string taskId) =>
        _factory.Services.GetRequiredService<SessionManager>().GetById(sessionId)!.TaskId = taskId;

    // Клиент с сервисным JWT того же владельца (как у окружения исполнителя, CCS_HOOK_TOKEN)
    private HttpClient ServiceClient(string? callerSessionId)
    {
        var userId = new JwtSecurityTokenHandler()
            .ReadJwtToken(_client.DefaultRequestHeaders.Authorization!.Parameter)
            .Subject;
        var token = _factory.Services.GetRequiredService<JwtService>().IssueServiceToken(userId);
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (callerSessionId is not null) client.DefaultRequestHeaders.Add("X-Caller-Session-Id", callerSessionId);
        return client;
    }

    private static readonly object[] RewrittenCriteria =
        [new { id = "c1", text = "первый" }, new { id = "c2", text = "второй" }];

    [Fact]
    public async Task Mcp_Исполнитель_НеМеняетКритерии_ПостановщикМеняет()
    {
        var setter = await CreateSessionAsync();
        var executor = await CreateSessionAsync();
        var id = await CreateTaskWithThreeCriteriaAsync(setter);
        BindToTask(executor, id);

        var (denyText, denied) = await CallToolAsync(executor, "tasks_update", new { id, acceptance = RewrittenCriteria });
        denied.Should().BeTrue(denyText);
        denyText.Should().Contain("acceptance");
        var (clearText, clearDenied) = await CallToolAsync(executor, "tasks_update", new { id, acceptance = Array.Empty<object>() });
        clearDenied.Should().BeTrue(clearText);

        var (okText, isError) = await CallToolAsync(setter, "tasks_update", new { id, acceptance = RewrittenCriteria });
        isError.Should().BeFalse(okText);
        JsonSerializer.Deserialize<JsonElement>(okText).GetProperty("acceptance").GetArrayLength().Should().Be(2);
    }

    [Fact]
    public async Task Rest_СервисныйТокен_ИсполнительИБезСессии_400_ПостановщикИЧеловек_200()
    {
        var setter = await CreateSessionAsync();
        var executor = await CreateSessionAsync();
        var id = await CreateTaskWithThreeCriteriaAsync(setter);
        BindToTask(executor, id);
        var body = new { acceptance = RewrittenCriteria };

        // исполнитель: сервисный токен + сессия, привязанная к задаче
        (await ServiceClient(executor).PutAsJsonAsync($"/api/tasks/{id}", body))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);
        // fail-closed: сервисный токен без заголовка и с несуществующей сессией
        (await ServiceClient(null).PutAsJsonAsync($"/api/tasks/{id}", body))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await ServiceClient("нет-такой").PutAsJsonAsync($"/api/tasks/{id}", body))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // постановщик: сервисный токен + сессия без привязки к задаче
        var ok = await ServiceClient(setter).PutAsJsonAsync($"/api/tasks/{id}", body);
        ok.StatusCode.Should().Be(HttpStatusCode.OK, await ok.Content.ReadAsStringAsync());
        // человек: пользовательский JWT, заголовка нет
        var human = await _client.PutAsJsonAsync($"/api/tasks/{id}", new { acceptance = new[] { new { id = "c1", text = "первый" } } });
        human.StatusCode.Should().Be(HttpStatusCode.OK, await human.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task СменаТекстаКритерия_СбрасываетЕгоСвидетельство()
    {
        var sessionId = await CreateSessionAsync();
        var id = await CreateTaskWithThreeCriteriaAsync(sessionId);
        var evidence = new[]
        {
            new { criterionId = "c1", how = "тест", result = "зелёный" },
            new { criterionId = "c2", how = "тест", result = "зелёный" },
            new { criterionId = "c3", how = "тест", result = "зелёный" },
        };
        var (e1, err1) = await CallToolAsync(sessionId, "tasks_update", new { id, evidence });
        err1.Should().BeFalse(e1);

        var (u, err2) = await CallToolAsync(sessionId, "tasks_update", new
        {
            id,
            acceptance = new[]
            {
                new { id = "c1", text = "первый" }, new { id = "c2", text = "второй, но другой смысл" },
                new { id = "c3", text = "третий" },
            },
        });
        err2.Should().BeFalse(u);
        JsonSerializer.Deserialize<JsonElement>(u).GetProperty("evidence").GetArrayLength().Should().Be(2);

        var (denyText, isError) = await CallToolAsync(sessionId, "tasks_complete", new { id });
        isError.Should().BeTrue();
        denyText.Should().Contain("c2").And.NotContain("c1:").And.NotContain("c3:");
    }

    [Fact]
    public async Task Rest_СервисныйТокен_СессияЧужогоВладельца_Исполнитель_400()
    {
        var setter = await CreateSessionAsync();
        var foreign = await CreateSessionAsync();
        var id = await CreateTaskWithThreeCriteriaAsync(setter);
        // Сессия чужого владельца (вне проекта), к задаче не привязана: по ней нельзя «стать постановщиком»
        var info = _factory.Services.GetRequiredService<SessionManager>().GetById(foreign)!;
        info.ProjectId = null;
        info.OwnerId = "чужой-владелец";

        var resp = await ServiceClient(foreign).PutAsJsonAsync($"/api/tasks/{id}", new { acceptance = RewrittenCriteria });

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest, "fail-closed: чужая сессия не смягчает правило");
    }

    // Причина возврата: одинаковые правила на MCP (Deny) и REST (400), валидная причина сохраняется
    [Fact]
    public async Task ПричинаВозврата_McpИRest_ОдинаковыеПравила()
    {
        var sessionId = await CreateSessionAsync();
        async Task<string> NewTaskId()
        {
            var (t, err) = await CallToolAsync(sessionId, "tasks_create", new { title = "ревью" });
            err.Should().BeFalse(t);
            return JsonSerializer.Deserialize<JsonElement>(t).GetProperty("id").GetString()!;
        }

        // MCP: причина при accepted и вне списка — отказ; returned + size — сохраняется
        var id = await NewTaskId();
        var (t1, e1) = await CallToolAsync(sessionId, "tasks_complete", new { id, verification = new { verdict = "accepted", returnReason = "size" } });
        e1.Should().BeTrue(t1);
        var (t2, e2) = await CallToolAsync(sessionId, "tasks_complete", new { id, verification = new { verdict = "returned", returnReason = "придумал" } });
        e2.Should().BeTrue(t2);
        var (t3, e3) = await CallToolAsync(sessionId, "tasks_complete", new { id, verification = new { verdict = "returned", returnReason = "contract", notes = "n" } });
        e3.Should().BeFalse(t3);
        JsonSerializer.Deserialize<JsonElement>(t3).GetProperty("verification").GetProperty("returnReason").GetString().Should().Be("contract");

        // REST: те же отказы и то же сохранение
        var rid = await NewTaskId();
        (await _client.PutAsJsonAsync($"/api/tasks/{rid}", new { status = "done", verification = new { verdict = "accepted", returnReason = "size" } }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await _client.PutAsJsonAsync($"/api/tasks/{rid}", new { status = "done", verification = new { verdict = "returned", returnReason = "other" } }))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "other требует notes");
        var ok = await _client.PutAsJsonAsync($"/api/tasks/{rid}", new { status = "done", verification = new { verdict = "returned", returnReason = "quality" } });
        ok.StatusCode.Should().Be(HttpStatusCode.OK, await ok.Content.ReadAsStringAsync());
        JsonSerializer.Deserialize<JsonElement>(await ok.Content.ReadAsStringAsync())
            .GetProperty("verification").GetProperty("returnReason").GetString().Should().Be("quality");
    }

    // ─── Требования фичи (R1…Rn) и Covers: разрез «требования фичи и сходимость» §1–§2 ───

    // Полная карточка задачи (REST, владелец) — acceptance в JSON с covers.
    private async Task<JsonElement> GetTaskAsync(string taskId)
    {
        var resp = await _client.GetAsync($"/api/tasks/{taskId}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
    }

    // Эпик с требованиями R1, R2 (id явные — формат требований фичи).
    private async Task<string> CreateEpicWithRequirementsAsync(string sessionId)
    {
        var (text, isError) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Эпик с требованиями",
            role = "feature",
            acceptance = new[]
            {
                new { id = "R1", text = "первое требование" },
                new { id = "R2", text = "второе требование" },
            },
        });
        isError.Should().BeFalse(text);
        return JsonSerializer.Deserialize<JsonElement>(text).GetProperty("id").GetString()!;
    }

    // Финал фичи с ручным критерием c9: автокритерии (R1, R2) ставит TaskManager.Create.
    private async Task<string> CreateFinalAsync(string sessionId, string epicId)
    {
        var (text, isError) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Финальная проверка",
            featureId = epicId,
            role = "final",
            acceptance = new[] { new { id = "c9", text = "ручной критерий" } },
        });
        isError.Should().BeFalse(text);
        return JsonSerializer.Deserialize<JsonElement>(text).GetProperty("id").GetString()!;
    }

    [Fact]
    public async Task Mcp_СозданиеФинала_АвтокритерииRПиРучной_ИCходимостьПриЗакрытии()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);
        var finalId = await CreateFinalAsync(sessionId, epicId);

        // На каждый R — один критерий: тот же id/текст, Covers=[id]; ручной c9 дополняет.
        var acceptance = (await GetTaskAsync(finalId)).GetProperty("acceptance").EnumerateArray().ToList();
        acceptance.Should().HaveCount(3);
        acceptance[0].GetProperty("id").GetString().Should().Be("R1");
        acceptance[0].GetProperty("text").GetString().Should().Be("первое требование");
        acceptance[0].GetProperty("covers").EnumerateArray().Single().GetString().Should().Be("R1");
        acceptance[1].GetProperty("id").GetString().Should().Be("R2");
        acceptance[1].GetProperty("covers").EnumerateArray().Single().GetString().Should().Be("R2");
        acceptance[2].GetProperty("id").GetString().Should().Be("c9");
        acceptance[2].TryGetProperty("covers", out _).Should().BeFalse("ручной критерий трассировку не несёт");

        // Сходимость: нет ни одного свидетельства — закрытие отклонено с перечнем R.
        var (denyText, denied) = await CallToolAsync(sessionId, "tasks_complete", new { id = finalId });
        denied.Should().BeTrue(denyText);
        denyText.Should().Contain("R1").And.Contain("R2").And.Contain("c9");

        // Полный комплект свидетельств — закрывается.
        var (okText, okErr) = await CallToolAsync(sessionId, "tasks_complete", new
        {
            id = finalId,
            evidence = new[]
            {
                new { criterionId = "R1", how = "тест", result = "зелёный" },
                new { criterionId = "R2", how = "тест", result = "зелёный" },
                new { criterionId = "c9", how = "тест", result = "зелёный" },
            },
        });
        okErr.Should().BeFalse(okText);
        JsonSerializer.Deserialize<JsonElement>(okText).GetProperty("status").GetString().Should().Be("done");
    }

    [Fact]
    public async Task Rest_ПодменаСпискаФинала_НеУбираетR()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);
        var finalId = await CreateFinalAsync(sessionId, epicId);

        // Человек присылает список без R-копий: R-набор защищён (TaskManager.Update),
        // меняется только ручная часть.
        var put = await _client.PutAsJsonAsync($"/api/tasks/{finalId}", new
        {
            acceptance = new[] { new { id = "c9", text = "ручной, другой смысл" } },
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK, await put.Content.ReadAsStringAsync());

        var acceptance = (await GetTaskAsync(finalId)).GetProperty("acceptance").EnumerateArray().ToList();
        acceptance.Select(c => c.GetProperty("id").GetString()).Should().Equal("R1", "R2", "c9");
        acceptance[2].GetProperty("text").GetString().Should().Be("ручной, другой смысл");
    }

    [Fact]
    public async Task Rest_ЧеловекМеняетREpic_ОткрытыйФиналСинхронизируется()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);
        var finalId = await CreateFinalAsync(sessionId, epicId);

        // Человек меняет текст требования R1 и добавляет R3 — PUT эпика.
        var put = await _client.PutAsJsonAsync($"/api/tasks/{epicId}", new
        {
            acceptance = new[]
            {
                new { id = "R1", text = "первое требование, другой смысл" },
                new { id = "R2", text = "второе требование" },
                new { id = "R3", text = "третье требование" },
            },
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK, await put.Content.ReadAsStringAsync());

        // Открытый финал синхронизирован: R1 — новый текст, R3 добавлен, ручной c9 на месте.
        var acceptance = (await GetTaskAsync(finalId)).GetProperty("acceptance").EnumerateArray().ToList();
        acceptance.Select(c => c.GetProperty("id").GetString()).Should().Equal("R1", "R2", "R3", "c9");
        acceptance[0].GetProperty("text").GetString().Should().Be("первое требование, другой смысл");
        acceptance[0].GetProperty("covers").EnumerateArray().Single().GetString().Should().Be("R1");
    }

    [Fact]
    public async Task Covers_ИсполнительНеМеняет_ПостановщикИЧеловекМеняют()
    {
        var setter = await CreateSessionAsync();
        var executor = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(setter);

        // Шаг с критерием и трассировкой на R1 (REST: covers есть в модели, MCP-схема — 2B).
        var post = await _client.PostAsJsonAsync("/api/tasks", new
        {
            title = "Шаг с covers-критерием",
            featureId = epicId,
            role = "step",
            acceptance = new[] { new { id = "c1", text = "критерий", covers = new[] { "R1" } } },
        });
        post.StatusCode.Should().Be(HttpStatusCode.OK, await post.Content.ReadAsStringAsync());
        var stepId = JsonSerializer.Deserialize<JsonElement>(await post.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        BindToTask(executor, stepId);

        // Исполнитель (сервисный токен + сессия, привязанная к задаче): подмена Covers — 400.
        var swap = new { acceptance = new[] { new { id = "c1", text = "критерий", covers = new[] { "R1", "R2" } } } };
        (await ServiceClient(executor).PutAsJsonAsync($"/api/tasks/{stepId}", swap))
            .StatusCode.Should().Be(HttpStatusCode.BadRequest, "исполнитель не меняет требования, включая Covers");

        // Постановщик (сервисный токен, сессия без привязки) — та же подмена проходит.
        var byPoster = await ServiceClient(setter).PutAsJsonAsync($"/api/tasks/{stepId}", swap);
        byPoster.StatusCode.Should().Be(HttpStatusCode.OK, await byPoster.Content.ReadAsStringAsync());

        // Человек — тоже.
        var byHuman = await _client.PutAsJsonAsync($"/api/tasks/{stepId}", new
        {
            acceptance = new[] { new { id = "c1", text = "критерий, другой смысл", covers = new[] { "R1", "R2" } } },
        });
        byHuman.StatusCode.Should().Be(HttpStatusCode.OK, await byHuman.Content.ReadAsStringAsync());
        var acceptance = (await GetTaskAsync(stepId)).GetProperty("acceptance").EnumerateArray().Single();
        acceptance.GetProperty("covers").EnumerateArray().Select(c => c.GetString()).Should().Equal("R1", "R2");

        // Исполнитель не меняет и acceptance ЭПИКА (MCP, сессия привязана к эпику).
        BindToTask(executor, epicId);
        var (denyText, denied) = await CallToolAsync(executor, "tasks_update", new
        {
            id = epicId,
            acceptance = new[] { new { id = "R1", text = "подмена требования" }, new { id = "R2", text = "второе требование" } },
        });
        denied.Should().BeTrue(denyText);
        denyText.Should().Contain("acceptance");
    }

    // ─── Шаг 2B: covers и planSteps[].acceptance через двери MCP ───
    // (разрез «требования фичи и сходимость» §1: трассировка «требование → критерий/шаг»;
    // схемы статичны, неизвестный R отклоняется, complete связи не стирает)

    [Fact]
    public async Task Mcp_СхемыCreateUpdate_СодержатCoversКритериевИAcceptanceШагов()
    {
        // Схемы — часть сигнатуры запуска CLI: covers/acceptance объявлены у acceptance и
        // planSteps в tasks_create и tasks_update (вложенные свойства; состав инструментов
        // и лимиты описаний держит McpToolsetStabilityTests)
        var tools = ClaudeHomeServer.Services.Mcp.Http.TasksToolset.ProjectChatTools
            .Where(t => t.Name is "tasks_create" or "tasks_update")
            .ToList();
        tools.Should().HaveCount(2, "сверяются обе двери записи");
        foreach (var tool in tools)
        {
            var props = tool.InputSchema["properties"]!.AsObject();
            var covers = props["acceptance"]!.AsObject()["items"]!.AsObject()["properties"]!["covers"]!.AsObject();
            covers["type"]!.GetValue<string>().Should().Be("array");
            covers["items"]!["type"]!.GetValue<string>().Should().Be("string",
                "covers — список id требований эпика (R1…Rn)");
            var stepAcceptance = props["planSteps"]!.AsObject()["items"]!.AsObject()["properties"]!["acceptance"]!.AsObject();
            stepAcceptance["type"]!.GetValue<string>().Should().Be("array");
            stepAcceptance["items"]!["type"]!.GetValue<string>().Should().Be("string");
        }
    }

    [Fact]
    public async Task Mcp_CoversИAcceptanceШагов_ЗаписьИЧтение_ВозвращаютИсходныеR()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);

        // Запись 1: критерий с covers (acceptance[].covers)
        var (stepText, stepErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Шаг с покрытием",
            featureId = epicId,
            role = "step",
            acceptance = new[] { new { id = "c1", text = "критерий", covers = new[] { "R1", "R2" } } },
        });
        stepErr.Should().BeFalse(stepText);
        var stepId = JsonSerializer.Deserialize<JsonElement>(stepText).GetProperty("id").GetString()!;

        // Чтение после записи: исходные R — и в ответе создания, и в полной карточке
        JsonSerializer.Deserialize<JsonElement>(stepText).GetProperty("acceptance")[0]
            .GetProperty("covers").EnumerateArray().Select(x => x.GetString())
            .Should().Equal(new[] { "R1", "R2" }, "ответ создания возвращает covers как записали");
        (await GetTaskAsync(stepId)).GetProperty("acceptance")[0]
            .GetProperty("covers").EnumerateArray().Select(x => x.GetString())
            .Should().Equal(new[] { "R1", "R2" }, "чтение после записи возвращает исходные R");

        // Запись 2: planSteps[].acceptance — связи шагов плана на требования эпика
        var (planText, planErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "План шагов",
            featureId = epicId,
            role = "plan",
            planSteps = new[]
            {
                new { stepRef = "B1", title = "Бэкенд", lane = "back", acceptance = new[] { "R1" } },
                new { stepRef = "F1", title = "Фронт", lane = "front", acceptance = new[] { "R2" } },
            },
        });
        planErr.Should().BeFalse(planText);
        var planId = JsonSerializer.Deserialize<JsonElement>(planText).GetProperty("id").GetString()!;
        var planSteps = (await GetTaskAsync(planId)).GetProperty("planSteps").EnumerateArray().ToList();
        planSteps.Should().HaveCount(2, "порядок шагов сохранён, привязка — по stepRef");
        planSteps[0].GetProperty("stepRef").GetString().Should().Be("B1");
        planSteps[0].GetProperty("acceptance").EnumerateArray().Select(x => x.GetString()).Should().Equal("R1");
        planSteps[1].GetProperty("stepRef").GetString().Should().Be("F1");
        planSteps[1].GetProperty("acceptance").EnumerateArray().Select(x => x.GetString()).Should().Equal("R2");

        // Чтение после второй записи (update): связи шагов не потеряны
        var (updText, updErr) = await CallToolAsync(sessionId, "tasks_update", new
        {
            id = planId,
            title = "План шагов (правка)",
        });
        updErr.Should().BeFalse(updText);
        (await GetTaskAsync(planId)).GetProperty("planSteps").EnumerateArray().ToList()
            .Should().HaveCount(2, "правка заголовка не трогает связи шагов");
    }

    [Fact]
    public async Task Mcp_НеизвестныйR_ОтклоняетсяКритериямиИШагамиПлана_БезЗаписи()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);

        // covers с неизвестным R — отказ TaskManager.ValidateCovers (путь критериев)
        var (denyText, denied) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Шаг с чужим R",
            featureId = epicId,
            role = "step",
            acceptance = new[] { new { id = "c1", text = "критерий", covers = new[] { "R9" } } },
        });
        denied.Should().BeTrue(denyText);
        denyText.Should().Contain("R9", "в отказе названо неизвестное требование");

        // planSteps.acceptance с неизвестным R — отказ сверки на двери (путь шагов плана)
        var (denyText2, denied2) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "План с чужим R",
            featureId = epicId,
            role = "plan",
            planSteps = new[] { new { stepRef = "B1", title = "шаг", acceptance = new[] { "R9" } } },
        });
        denied2.Should().BeTrue(denyText2);
        denyText2.Should().Contain("R9");

        // Ссылки без фичи — отказ (трассировка только внутри фичи)
        var (denyText3, denied3) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "План без фичи",
            role = "plan",
            planSteps = new[] { new { stepRef = "B1", title = "шаг", acceptance = new[] { "R1" } } },
        });
        denied3.Should().BeTrue(denyText3);
        denyText3.Should().Contain("featureId");

        // Update: невалидная ссылка отклоняется, ХРАНИМОЕ не меняется (без частичной записи)
        var (planText, planErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "План со связями",
            featureId = epicId,
            role = "plan",
            planSteps = new[] { new { stepRef = "B1", title = "шаг", acceptance = new[] { "R1" } } },
        });
        planErr.Should().BeFalse(planText);
        var planId = JsonSerializer.Deserialize<JsonElement>(planText).GetProperty("id").GetString()!;

        var (updDeny, updDenied) = await CallToolAsync(sessionId, "tasks_update", new
        {
            id = planId,
            planSteps = new[] { new { stepRef = "B1", title = "шаг", acceptance = new[] { "R9" } } },
        });
        updDenied.Should().BeTrue(updDeny);
        updDeny.Should().Contain("R9");
        (await GetTaskAsync(planId)).GetProperty("planSteps")[0]
            .GetProperty("acceptance").EnumerateArray().Select(x => x.GetString())
            .Should().Equal(new[] { "R1" }, "отказ не оставил частичной записи");
    }

    [Fact]
    public async Task Mcp_Complete_НеСтираетСвязи()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);
        var (stepText, stepErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Шаг со связями",
            featureId = epicId,
            role = "step",
            acceptance = new[] { new { id = "c1", text = "критерий", covers = new[] { "R1" } } },
        });
        stepErr.Should().BeFalse(stepText);
        var id = JsonSerializer.Deserialize<JsonElement>(stepText).GetProperty("id").GetString()!;

        // tasks_complete не принимает acceptance — список и связи переживают закрытие
        var (okText, okErr) = await CallToolAsync(sessionId, "tasks_complete", new
        {
            id,
            evidence = new[] { new { criterionId = "c1", how = "прогон", result = "зелёный" } },
        });
        okErr.Should().BeFalse(okText);
        var closed = JsonSerializer.Deserialize<JsonElement>(okText);
        closed.GetProperty("status").GetString().Should().Be("done");
        // Ответ complete короткий — связи читаем из полной карточки после закрытия
        (await GetTaskAsync(id)).GetProperty("acceptance")[0].GetProperty("covers")
            .EnumerateArray().Select(x => x.GetString()).Should().Equal(new[] { "R1" });
    }

    [Fact]
    public async Task Mcp_BезСсылок_ФорматПрежний()
    {
        var sessionId = await CreateSessionAsync();
        var epicId = await CreateEpicWithRequirementsAsync(sessionId);

        // Критерий без covers: поле в ответе отсутствует (WhenWritingNull — формат прежний)
        var (stepText, stepErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "Шаг без ссылок",
            featureId = epicId,
            role = "step",
            acceptance = new[] { new { id = "c1", text = "критерий" } },
        });
        stepErr.Should().BeFalse(stepText);
        var criterion = JsonSerializer.Deserialize<JsonElement>(stepText).GetProperty("acceptance")[0];
        criterion.TryGetProperty("covers", out _).Should().BeFalse("критерий без трассировки — covers не сериализуется");

        // Шаг плана без acceptance: поле у шага отсутствует
        var (planText, planErr) = await CallToolAsync(sessionId, "tasks_create", new
        {
            title = "План без ссылок",
            featureId = epicId,
            role = "plan",
            planSteps = new[] { new { stepRef = "B1", title = "шаг" } },
        });
        planErr.Should().BeFalse(planText);
        var step = JsonSerializer.Deserialize<JsonElement>(planText).GetProperty("planSteps")[0];
        step.TryGetProperty("acceptance", out _).Should().BeFalse("шаг без ссылок — acceptance не сериализуется");
        step.GetProperty("stepRef").GetString().Should().Be("B1");
    }
}
