using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services.Composition;

/// <summary>
/// Сквозная приёмка B4 разреза «Персоны заводят фичи сами»: обе двери — HTTP MCP
/// (/mcp/tasks/{sessionId}, продуктовый путь) и stdio→внутренний REST (POST /api/tasks/start-feature
/// с X-Caller-Session-Id, путь node-обёртки) — идут через один InvokeAsync FeatureStartService:
/// started/deduplicated с фактическими ID, ответы обеих дверей паритетны; прямой REST-вызов без
/// чата-вызывателя или из чата без персоны отклонён до записи (метод персон, ноль эффектов);
/// preferredRoute — снимок в эпике и данными инициатору, маршрут он не подтверждает (гейт запуска
/// шагов держит); запуск cut до подтверждения маршрута запрещён прежним гейтом; после REST-подтверждения
/// маршрута при завершённом первом ходе продолжение (B3) доставлено ровно один раз с cut-инструкцией,
/// инициатор один, гейт запуска шагов снят.
/// </summary>
[Trait("Category", "Host")]
public class FeatureStartRouteAcceptanceTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public FeatureStartRouteAcceptanceTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "feature_route_acceptance_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private FeatureStartStore Starts => _factory.Services.GetRequiredService<FeatureStartStore>();
    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();
    private ProjectManager Projects => _factory.Services.GetRequiredService<ProjectManager>();
    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();
    private FeatureStartContinuationService Continuation =>
        _factory.Services.GetRequiredService<FeatureStartContinuationService>();

    // Проект с Coordinator-руководителем + чат-вызыватель с Coordinator-персоной; актор хода — владелец
    private async Task<(string ProjectId, string SessionId)> ArrangeAsync()
    {
        var tag = Guid.NewGuid().ToString("N")[..8];
        var lead = Personas.Create(OwnerId, "Руководитель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = $"Приёмка-{tag}", rootPath = _projectDir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        Projects.GetById(projectId)!.DefaultPersonaId = lead.Id;

        var caller = Personas.Create(OwnerId, "Призыватель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        session.EnsureSuccessStatusCode();
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        SetActor(Sessions, sessionId, OwnerId);
        return (projectId, sessionId);
    }

    // Сессия без персоны — сервисный путь: REST-создание чата инвариантом «новый чат
    // человека — только с персоной» персону назначает сам, нужный случай им не воспроизводится
    private async Task<string> ArrangeSessionWithoutPersonaAsync(string projectId)
    {
        var s = await Sessions.CreateAsync(projectId, ClaudeMode.AcceptEdits, personaId: null);
        return s.Id;
    }

    // Актор хода: тот же шов, что в FeatureStartSagaTests (реестр SessionManager)
    private static void SetActor(SessionManager sessions, string sessionId, string actorId)
    {
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        var entry = dict[sessionId]!;
        ((Session)entry.GetType().GetField("Info")!.GetValue(entry)!).Status = SessionStatus.Working;
        typeof(SessionManager).GetMethod("NoteTurnActor",
            BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(sessions, [entry, actorId, true]);
    }

    // Статус чата: Working — занят (подача уйдёт в очередь), Active — свободный (прямая подача)
    private static void SetStatus(SessionManager sessions, string sessionId, SessionStatus status)
    {
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        var entry = dict[sessionId]!;
        ((Session)entry.GetType().GetField("Info")!.GetValue(entry)!).Status = status;
    }

    // HTTP MCP-дверь: продуктовый путь вызова инструмента
    private async Task<(string Text, bool IsError, HttpStatusCode Code)> CallMcpAsync(
        string sessionId, object args)
    {
        var resp = await _client.PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = "tasks_start_feature", arguments = args },
            }), System.Text.Encoding.UTF8, "application/json"));
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var result = body.GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        var text = result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!;
        return (text, isError, resp.StatusCode);
    }

    // stdio-дверь: путь node-обёртки — POST /api/tasks/start-feature с X-Caller-Session-Id
    private async Task<HttpResponseMessage> CallRestAsync(string? sessionId, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/api/tasks/start-feature")
        {
            Content = new StringContent(JsonSerializer.Serialize(body), System.Text.Encoding.UTF8, "application/json"),
        };
        if (sessionId is not null) req.Headers.Add(McpEndpoints.CallerSessionHeader, sessionId);
        return await _client.SendAsync(req);
    }

    private static object ValidArgs(string projectId, string? route = null) => new
    {
        projectId,
        title = "Фича приёмки B4",
        briefText = "Бриф: сверить обе двери старта фичи.",
        preferredRoute = route,
    };

    // Детерминированное ожидание попытки продолжения (образец FeatureStartContinuationTests):
    // шов ставится до действия, ожидание — событие, не поллинг
    private FeatureStartRecord RecordOf(string epicId) => Starts.FindByEpic(OwnerId, epicId)!;

    // ─── c1: прямой REST без чата-вызывателя / из чата без персоны — отказ до записи ───

    [Fact]
    public async Task DirectRestWithoutCallerPersona_Denied()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        // Чат без персоны — тот же проект, тот же владелец: отказ должен дать именно
        // отсутствие персоны, а не чужое владение
        var noPersonaSession = await ArrangeSessionWithoutPersonaAsync(projectId);
        var chatsBefore = Sessions.GetByProject(projectId).Count;
        var tasksBefore = Tasks.GetByOwner(OwnerId).Count();
        var recordsBefore = Starts.All(OwnerId).Count();

        // Без заголовка: браузерный вызов — отказ
        var bare = await CallRestAsync(null, ValidArgs(projectId));
        bare.StatusCode.Should().Be(HttpStatusCode.BadRequest, "метод персон — не человеческая дверь");
        var bareText = await bare.Content.ReadAsStringAsync();
        bareText.Should().Contain("caller_not_allowed");

        // Живая сессия владельца, но без персоны — тот же отказ
        var noPersona = await CallRestAsync(noPersonaSession, ValidArgs(projectId));
        noPersona.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await noPersona.Content.ReadAsStringAsync()).Should().Contain("caller_not_allowed");

        Starts.All(OwnerId).Count.Should().Be(recordsBefore, "отказ не пишет операцию");
        Sessions.GetByProject(projectId).Count.Should().Be(chatsBefore, "отказ не создаёт чатов");
        Tasks.GetByOwner(OwnerId).Count().Should().Be(tasksBefore, "отказ не создаёт задач");
    }

    // ─── c1: REST-дверь (путь stdio) — started с фактическими ID; повтор — deduplicated ───

    [Fact]
    public async Task RestDoor_Started_СФактическимиId_ПовторДедуплицирован()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var args = ValidArgs(projectId);

        var resp = await CallRestAsync(sessionId, args);
        resp.StatusCode.Should().Be(HttpStatusCode.OK, await resp.Content.ReadAsStringAsync());
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        body.GetProperty("status").GetString().Should().Be("started");
        var chatId = body.GetProperty("chatId").GetString()!;
        var epicId = body.GetProperty("epicId").GetString()!;
        chatId.Should().NotBeEmpty();
        epicId.Should().NotBeEmpty();
        body.TryGetProperty("deduplicated", out var dedup).Should().BeTrue();
        dedup.GetBoolean().Should().BeFalse("первый вызов — не дедуп");
        // Хвост ревью R-B2 (п.3): разрез §1 — ответ несёт id руководителя и исход доставки
        body.GetProperty("orchestratorPersonaId").GetString()
            .Should().Be(Projects.GetById(projectId)!.DefaultPersonaId);
        body.GetProperty("dispatch").GetString().Should().NotBeNullOrEmpty();
        body.EnumerateObject().Select(p => p.Name).Should().BeEquivalentTo(
            new[] { "status", "chatId", "epicId", "deduplicated", "orchestratorPersonaId", "dispatch" },
            "форма ответа REST — та же, что у MCP-двери (единственная ResponseBody)");

        // Сущности: чат с lead'ом (Coordinator проекта), эпик Feature-роли, связанный с чатом
        var record = RecordOf(epicId);
        record.State.Should().Be(FeatureStartState.Accepted);
        var chat = Sessions.GetById(chatId)!;
        chat.PersonaId.Should().Be(Projects.GetById(projectId)!.DefaultPersonaId, "в чате сидит руководитель");
        var epic = Tasks.GetById(epicId)!;
        epic.Role.Should().Be(TaskRoles.Feature);
        epic.SourceSessionId.Should().Be(chatId);

        // Повтор тем же брифом через MCP-дверь: те же ID, deduplicated=true
        var (text, isError, _) = await CallMcpAsync(sessionId, args);
        isError.Should().BeFalse(text);
        var repeat = JsonSerializer.Deserialize<JsonElement>(text);
        repeat.GetProperty("status").GetString().Should().Be("started");
        repeat.GetProperty("chatId").GetString().Should().Be(chatId, "повтор возвращает фактические ID");
        repeat.GetProperty("epicId").GetString().Should().Be(epicId);
        repeat.GetProperty("deduplicated").GetBoolean().Should().BeTrue();
        repeat.GetProperty("orchestratorPersonaId").GetString()
            .Should().Be(Projects.GetById(projectId)!.DefaultPersonaId, "тот же руководитель чата");
        repeat.GetProperty("dispatch").GetString()
            .Should().Be(RecordOf(epicId).Delivery!.Outcome, "тот же записанный исход доставки");
        repeat.EnumerateObject().Select(p => p.Name).Should().BeEquivalentTo(
            new[] { "status", "chatId", "epicId", "deduplicated", "orchestratorPersonaId", "dispatch" },
            "форма ответа MCP — та же, что у REST-двери");
        Starts.All(OwnerId).Should().ContainSingle(r => r.ProjectId == projectId);
    }

    // ─── c3: preferredRoute — данными, не решением; запуск cut до маршрута запрещён ───

    [Fact]
    public async Task PreferredRoute_НеПодтверждаетМаршрут_CutДоПодтвержденияЗапрещён()
    {
        var (projectId, sessionId) = await ArrangeAsync();

        var (text, isError, _) = await CallMcpAsync(sessionId, ValidArgs(projectId,
            route: "Через разрез и план, без дизайна — потом человек решит."));
        isError.Should().BeFalse(text);
        var started = JsonSerializer.Deserialize<JsonElement>(text);
        var epicId = started.GetProperty("epicId").GetString()!;

        // Пожелание маршрута не подтверждает маршрут: Workflow нет
        var epic = Tasks.GetById(epicId)!;
        epic.Workflow.Should().BeNull("preferredRoute — пожелание, не решение маршрута");

        // Гейт запуска шагов держит: cut отклоняется прежним гейтом
        var cut = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            Title: "Разрез до маршрута", Role: TaskRoles.Cut, FeatureId: epicId));
        Tasks.FeatureRouteLaunchRefusal(cut).Should().NotBeNull(
            "до подтверждения маршрута запуск шага запрещён прежним гейтом");
        var exec = await _client.PostAsync($"/api/tasks/{cut.Id}/execute", null);
        exec.StatusCode.Should().Be(HttpStatusCode.BadRequest, "запуск cut без маршрута — отказ");
        (await exec.Content.ReadAsStringAsync()).Should().Contain("маршрут фичи не подтверждён");

        // Пожелание дошло до инициатора данными (снимок в эпике)
        epic.Description.Should().Contain("Через разрез и план, без дизайна");
        var record = RecordOf(epicId);
        var history = await Sessions.GetHistoryAsync(record.ReservedChatId);
        history.OfType<StoredUserMessage>().Single(m =>
            m.Text.Contains("ccs-feature-start:", StringComparison.Ordinal))
            .Text.Should().Contain("Через разрез и план, без дизайна");
    }

    // ─── c3: после подтверждения маршрута при завершённом первом ходе — одно продолжение ───

    [Fact]
    public async Task AfterConfirm_ОдинCutContinuation_ГейтСнят_ИнициаторОдин()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartViaMcpAsync(projectId, sessionId);
        // Первый ход завершён: чат свободен (не Working/Waiting)
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Подтверждение маршрута человеком через продуктовую REST-ручку: шов ставится до
        // вызова — событие confirm идёт синхронно, попытка продолжения уже может начаться
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Continuation.TestAfterTryDeliver = _ => tcs.TrySetResult();
        HttpResponseMessage confirm;
        try
        {
            confirm = await _client.PostAsJsonAsync($"/api/tasks/{epicId}/workflow/confirm",
                new { templateId = "builtin-full-cycle" });
            confirm.EnsureSuccessStatusCode();
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().BeSameAs(tcs.Task, "попытка продолжения не завершилась");
        }
        finally
        {
            Continuation.TestAfterTryDeliver = null;
        }

        // Продолжение доставлено ровно один раз, с cut-инструкцией
        var marker = FeatureStartContinuationService.Marker(epicId);
        var history = await Sessions.GetHistoryAsync(chatId);
        var continuations = history.OfType<StoredUserMessage>()
            .Where(m => m.Text.Contains(marker, StringComparison.Ordinal)).ToList();
        continuations.Should().ContainSingle("продолжение доставлено ровно один раз");
        continuations[0].Text.Should().Contain("cut").And.Contain(epicId);
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);

        // Второй инициатор не подаётся: маркер ccs-feature-start в истории один
        history.OfType<StoredUserMessage>().Count(m =>
            m.Text.Contains("ccs-feature-start:", StringComparison.Ordinal)).Should().Be(1);

        // Гейт запуска шагов снят: cut создаётся и гейт его пропускает
        var cut = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            Title: "Разрез после маршрута", Role: TaskRoles.Cut, FeatureId: epicId));
        Tasks.FeatureRouteLaunchRefusal(cut).Should().BeNull("после подтверждения маршрута запуск шага разрешён");

        // Сущности без дублей: чат один, эпик один, операция одна (счёт по СВОЕМУ проекту —
        // хост общий для класса, чужие фичи других тестов в выборку не должны попадать)
        Starts.All(OwnerId).Should().ContainSingle(r => r.ProjectId == projectId);
        Sessions.GetByProject(projectId).Count.Should().Be(2, "чат-вызыватель + чат фичи");
        Tasks.GetByOwner(OwnerId).Count(t => t.Role == TaskRoles.Feature && t.ProjectId == projectId)
            .Should().Be(1, "эпик фичи один");
    }

    // Хелпер старта через MCP-дверь (без preferredRoute) — как продуктовый вызов
    private async Task<(string ChatId, string EpicId)> StartViaMcpAsync(string projectId, string sessionId)
    {
        var (text, isError, _) = await CallMcpAsync(sessionId, ValidArgs(projectId));
        isError.Should().BeFalse(text);
        var body = JsonSerializer.Deserialize<JsonElement>(text);
        body.GetProperty("status").GetString().Should().Be("started");
        return (body.GetProperty("chatId").GetString()!, body.GetProperty("epicId").GetString()!);
    }
}
