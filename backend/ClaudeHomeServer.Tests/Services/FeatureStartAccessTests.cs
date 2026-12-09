using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Гейты tasks_start_feature (B1 разреза «Персоны заводят фичи сами», критерий c1):
/// Coordinator и назначенный помощник с Write проходят; Planner, ReadOnly, Custom-запрет,
/// делегированный ход, WriteContent-редактор общего проекта, невалидный бриф и неподходящий
/// lead отклоняются с нулём операций/чатов/задач. Путь — HTTP MCP через /mcp/tasks/{sessionId},
/// как у продуктового вызова; актор хода и делегированность ставятся по образцу
/// SessionManagerHierarchyTests (реестр хода — единый источник актора).
/// </summary>
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class FeatureStartAccessTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public FeatureStartAccessTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "feature_start_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private FeatureStartStore Starts => _factory.Services.GetRequiredService<FeatureStartStore>();

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();

    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();

    private ProjectManager Projects => _factory.Services.GetRequiredService<ProjectManager>();

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();

    private UserStore Users => _factory.Services.GetRequiredService<UserStore>();

    private FeatureStartService FeatureStarts => _factory.Services.GetRequiredService<FeatureStartService>();

    // Проект + чат с персоной-вызывателем; руководитель проекта DefaultPersonaId (если lead) —
    // Coordinator-персона «Руководитель». Проект-предмет ребёнка? Нет: обычный проект владельца.
    private async Task<(string ProjectId, string SessionId, Persona Coordinator)> ArrangeAsync(
        string callerName = "Призыватель",
        PersonaSpecialty callerSpecialty = PersonaSpecialty.Coordinator,
        PersonaAccess callerAccess = PersonaAccess.Full,
        List<string>? callerDisallowed = null,
        string? leadSpecialtyName = null)
    {
        var tag = Guid.NewGuid().ToString("N")[..8];

        // Руководитель проекта — Coordinator по умолчанию; leadSpecialtyName переключает на другую
        var lead = Personas.Create(OwnerId, leadSpecialtyName is null ? "Руководитель" : leadSpecialtyName,
            null, null, null, null, null, PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: leadSpecialtyName is null ? PersonaSpecialty.Coordinator : PersonaSpecialty.Planner);
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = $"Фичи-{tag}", rootPath = _projectDir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Руководитель проекта — обязательный DefaultPersonaId (LeadDenied требует Coordinator)
        var proj = Projects.GetById(projectId)!;
        proj.DefaultPersonaId = lead.Id;

        var caller = Personas.Create(OwnerId, callerName, null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            access: callerAccess, disallowedTools: callerDisallowed, specialty: callerSpecialty);

        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        session.EnsureSuccessStatusCode();
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        return (projectId, sessionId, caller);
    }

    private async Task<(string Text, bool IsError)> CallToolAsync(string sessionId, object args) =>
        await CallToolAsync(_client, sessionId, args);

    private static async Task<(string Text, bool IsError)> CallToolAsync(HttpClient client, string sessionId, object args)
    {
        var resp = await client.PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = "tasks_start_feature", arguments = args },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "отказ инструмента — content-ошибка, не протокольная");
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var result = body.GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        var text = result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!;
        return (text, isError);
    }

    private static object ValidArgs(string projectId, string title = "Фича из MCP") => new
    {
        projectId,
        title,
        briefText = "Бриф фичи: переехать на новый экран настроек.",
    };

    private int RecordsFor(string projectId) =>
        Starts.All(OwnerId).Count(r => r.ProjectId == projectId);

    private int TasksFor(string tenant) => Tasks.GetByOwner(tenant).Count();

    // ─── Успех: Coordinator и назначенный помощник ──────────────────────────

    [Fact]
    public async Task Coordinator_Проходит_СагаЗапускается()
    {
        var (projectId, sessionId, _) = await ArrangeAsync();
        SetActor(Sessions, sessionId, OwnerId);

        var (text, isError) = await CallToolAsync(sessionId, ValidArgs(projectId));

        isError.Should().BeFalse(text);
        text.Should().Contain("started").And.Contain("chatId").And.Contain("epicId");
        // Сага создала чат lead'а и эпик под reserved GUID записи
        Starts.All(OwnerId).Should().ContainSingle(r => r.ProjectId == projectId);
        var record = Starts.All(OwnerId).Single(r => r.ProjectId == projectId);
        record.State.Should().Be(FeatureStartState.Accepted);
        record.ProjectId.Should().Be(projectId);
        Sessions.GetByProject(projectId).Should().ContainSingle(c => c.Id == record.ReservedChatId);
        Tasks.GetById(record.ReservedEpicId).Should().NotBeNull();
    }

    [Fact]
    public async Task ПовторТемЖеБрифом_ВозвращаетТуЖеОперацию()
    {
        var (projectId, sessionId, _) = await ArrangeAsync();
        SetActor(Sessions, sessionId, OwnerId);
        var args = ValidArgs(projectId);

        var (first, firstError) = await CallToolAsync(sessionId, args);
        var (second, secondError) = await CallToolAsync(sessionId, args);

        firstError.Should().BeFalse(first);
        secondError.Should().BeFalse(second);
        second.Should().Contain("deduplicated");
        Starts.All(OwnerId).Should().ContainSingle(r => r.ProjectId == projectId, "повтор не плодит операцию");
    }

    [Fact]
    public async Task ЛичныйПомощник_Проходит_ОперацияЗарезервирована()
    {
        // Ветка isAssistant (FeatureStartService.cs:183-186) была без теста (R-B1, Major 1):
        // регресс «сверка по AssistantPersonaId» или простое отключение ветки не заметил бы
        // ни один прогон. Specialty ≠ Coordinator — допуск проходит ТОЛЬКО через ветку
        // помощника: сверка DefaultPersonaId актора хода с персоной чата-вызывателя.
        var (projectId, sessionId, assistant) = await ArrangeAsync(
            callerName: "Помощник", callerSpecialty: PersonaSpecialty.Planner);
        Users.GetById(OwnerId)!.DefaultPersonaId = assistant.Id;
        SetActor(Sessions, sessionId, OwnerId);

        var tasksBefore = TasksFor(OwnerId);
        var chatsBefore = Sessions.GetByProject(projectId).Count;

        var (text, isError) = await CallToolAsync(sessionId, ValidArgs(projectId));

        isError.Should().BeFalse(text);
        text.Should().Contain("started");
        Starts.All(OwnerId).Should().ContainSingle(r => r.ProjectId == projectId);
        var record = Starts.All(OwnerId).Single(r => r.ProjectId == projectId);
        record.State.Should().Be(FeatureStartState.Accepted);
        // B2: сага материализует ровно один чат и один эпик; инициатор доставлен (started)
        Sessions.GetByProject(projectId).Count.Should().Be(chatsBefore + 1, "сага создаёт ровно один чат");
        TasksFor(OwnerId).Should().Be(tasksBefore + 1, "сага создаёт ровно один эпик");
    }

    // ─── Отказы: ноль операций/чатов/задач ──────────────────────────────────

    // Отказ проверяет: isError, ноль операций ЭТОГО проекта, счётчик задач не изменился
    private async Task DenyCheckedAsync(string sessionId, string projectId, object args, params string[] codes)
    {
        var tasksBefore = TasksFor(OwnerId);
        var (text, isError) = await CallToolAsync(sessionId, args);
        isError.Should().BeTrue($"ожидается отказ: {text}");
        text.Should().ContainAll(codes);
        RecordsFor(projectId).Should().Be(0, "отказ не пишет операцию");
        TasksFor(OwnerId).Should().Be(tasksBefore, "отказ не создаёт задач");
    }

    [Fact]
    public async Task Planner_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync(
            callerName: "Планировщик", callerSpecialty: PersonaSpecialty.Planner);

        await DenyCheckedAsync(sessionId, projectId, ValidArgs(projectId), "caller_not_allowed");
    }

    [Fact]
    public async Task ReadOnly_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync(
            callerAccess: PersonaAccess.ReadOnly);

        await DenyCheckedAsync(sessionId, projectId, ValidArgs(projectId), "caller_not_allowed");
    }

    [Fact]
    public async Task CustomЗапретChatsSend_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync(
            callerAccess: PersonaAccess.Custom,
            callerDisallowed: ["mcp__wsp__chats_send"]);

        await DenyCheckedAsync(sessionId, projectId, ValidArgs(projectId), "caller_not_allowed");
    }

    [Fact]
    public async Task ДелегированныйХод_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync();
        SetActor(Sessions, sessionId, OwnerId);
        var tasksBefore = TasksFor(OwnerId);

        SetDelegation(Sessions, sessionId, depth: 1);

        var (text, isError) = await CallToolAsync(sessionId, ValidArgs(projectId));

        isError.Should().BeTrue(text);
        text.Should().Contain("недоступно на делегированном ходу");
        RecordsFor(projectId).Should().Be(0, "отказ до записи; сравнение с projectId сценария, не с owner id");
        TasksFor(OwnerId).Should().Be(tasksBefore);
    }

    [Fact]
    public async Task НевалидныйБриф_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync();

        await DenyCheckedAsync(sessionId, projectId,
            new { projectId, title = "Фича", briefText = "текст", briefNoteId = "n1" },
            "invalid_brief");
    }

    [Fact]
    public async Task НеподходящийLead_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync(leadSpecialtyName: "Планировщик");
        SetActor(Sessions, sessionId, OwnerId);

        await DenyCheckedAsync(sessionId, projectId, ValidArgs(projectId), "project_orchestrator_missing");
    }

    [Fact]
    public async Task ЗапрещённыйАргумент_Отклонён()
    {
        var (projectId, sessionId, _) = await ArrangeAsync();

        await DenyCheckedAsync(sessionId, projectId,
            new { projectId, title = "Фича", briefText = "бриф", model = "glm-x" },
            "invalid_argument");
    }

    [Fact]
    public async Task WriteContentРедактор_Отклонён()
    {
        var (projectId, sessionId, editorId) = await PrepareSharedProjectAsync();
        var tasksBefore = TasksFor(OwnerId);

        // Ход агента редактора: токен арендатора + сессия в заголовке (как конфиг хода),
        // актор реестра — редактор. Гейт актора S2c-6 режет раньше сервиса.
        SetActor(Sessions, sessionId, editorId);
        Sessions.GetTurnActor(sessionId, OwnerId).Should().Be(editorId);

        var (text, isError) = await CallToolAsync(_client.AsCaller(sessionId), sessionId, ValidArgs(projectId));

        isError.Should().BeTrue(text);
        text.Should().Contain("у вашей роли нет права");
        RecordsFor(projectId).Should().Be(0, "сравнение с projectId сценария: при создании записи тест краснеет");
        TasksFor(OwnerId).Should().Be(tasksBefore);
    }

    [Fact]
    public async Task ЦелевойПроектБезWrite_Отклонён()
    {
        // DeniedForStart (FeatureOwnerGate.cs:109-117) не выполнялся ни в одном тесте (R-B1, Major 2):
        // WriteContentРедактор_Отклонён режет вызов ещё гейтом актора, поэтому сама ветка
        // «recordOwnerId != actor → Resolve(actor, target, Write)» была мёртвой в прогонах.
        // Через HTTP с известным актором ветка недостижима: гейт актора требует Write на проект
        // чата, а Write через IProjectAccess есть только у владельца чата, который и есть арендатор
        // (он проходит DeniedForStart тривиально). Поэтому сервис зовётся напрямую; сам отказ в
        // матрице даёт замок ProjectAccessService.cs:29 («участник Write не получает»), а редкий
        // путь «гейт актора режет раньше» — сторож-кейс WriteContentРедактор_Отклонён выше.
        var (projectId, sessionId, caller) = await ArrangeAsync();
        var tag = Guid.NewGuid().ToString("N")[..8];

        // Целевой проект B — второй проект владельца в своей папке (EnsureRootFree), с живым
        // Coordinator-руководителем: при мутации «DeniedForStart всегда null» вызов дошёл бы
        // до записи и тест краснеел бы и по коду отказа, и по нулю операций.
        var targetDir = Path.Combine(_factory.TempDir, $"feature_start_target_{tag}");
        Directory.CreateDirectory(targetDir);
        var target = await _client.PostAsJsonAsync("/api/projects",
            new { name = $"Цель-{tag}", rootPath = targetDir, createDirectory = true });
        target.EnsureSuccessStatusCode();
        var projectB = (await target.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        var leadB = Personas.Create(OwnerId, "Руководитель Цели", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var projB = Projects.GetById(projectB)!;
        projB.DefaultPersonaId = leadB.Id;

        // Актор — редактор (участник) проекта чата A и целевого B: ровно сетап R-B1 Major 2
        var editorId = Users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;
        Projects.SetMembers(projectId, [new ProjectMember { UserId = editorId, Role = ProjectRole.Editor, AddedBy = OwnerId }]);
        Projects.SetMembers(projectB, [new ProjectMember { UserId = editorId, Role = ProjectRole.Editor, AddedBy = OwnerId }]);
        SetActor(Sessions, sessionId, editorId);

        var tasksBefore = TasksFor(OwnerId);
        var chatsBefore = Sessions.GetByProject(projectId).Count;

        var outcome = await FeatureStarts.StartAsync(new FeatureStartService.StartRequest(
            TenantOwnerId: OwnerId,
            CallerSession: Sessions.GetById(sessionId)!,
            CallerPersona: caller,
            ProjectId: projectB,
            Title: "Фича в проекте B",
            BriefText: "Бриф фичи: право Write на целевой проект — только у владельца.",
            BriefNoteId: null, PreferredRoute: null));

        outcome.Ok.Should().BeFalse(outcome.Error);
        outcome.Error.Should().Contain(FeatureOwnerGate.ErrorCode);
        RecordsFor(projectB).Should().Be(0, "отказ не пишет операцию");
        TasksFor(OwnerId).Should().Be(tasksBefore, "отказ не создаёт задач");
        Sessions.GetByProject(projectId).Count.Should().Be(chatsBefore, "отказ не создаёт чатов");
    }

    // ─── Общий проект: участник-редактор не получает старт фичи ─────────────

    private HttpClient _editorClient = null!;

    private async Task<(string ProjectId, string SessionId, string EditorId)> PrepareSharedProjectAsync()
    {
        (await _client.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true }))
            .EnsureSuccessStatusCode();
        var tag = Guid.NewGuid().ToString("N")[..8];
        var project = await _client.PostAsJsonAsync("/api/projects", new { name = $"Общий-Фичи-{tag}" });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        // Руководитель — Coordinator владельца
        var lead = Personas.Create(OwnerId, "Руководитель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var proj = Projects.GetById(projectId)!;
        proj.DefaultPersonaId = lead.Id;

        // Чат ведёт Coordinator владельца; актор хода — редактор (StartTurnAsync ниже)
        var caller = Personas.Create(OwnerId, "Призыватель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        session.EnsureSuccessStatusCode();
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;

        var editorUser = _factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.SecondUsername)!;
        _factory.Services.GetRequiredService<ProjectManager>().SetMembers(projectId,
            [new ProjectMember { UserId = editorUser.Id, Role = ProjectRole.Editor, AddedBy = OwnerId }]);
        var editorId = editorUser.Id;
        _editorClient = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        return (projectId, sessionId, editorId);
    }

    // Делегированность хода для гейта: entry из private _sessions + NoteRunDelegation
    // (по образцу SessionManagerHierarchyTests; единый источник признака — реестр хода)
    private static void SetDelegation(SessionManager sessions, string sessionId, int depth)
    {
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(sessions)!;
        var entry = dict[sessionId]!;
        typeof(SessionStore).GetMethod("NoteRunDelegation",
                BindingFlags.NonPublic | BindingFlags.Static)!
            // Ф1: у NoteRunDelegation два новых хвостовых параметра (признаки хода-реакции) —
            // здесь не ход-реакция, хвост по умолчанию.
            .Invoke(null, [entry, depth, false, true, null, default(DateTime)]);
    }

    // Актор хода: entry из private _sessions + NoteTurnActor (по образцу TurnActorInherit).
    // Ход в тесте не идёт — признак «ход в полёте» ставим напрямую (Status=Working).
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
}
