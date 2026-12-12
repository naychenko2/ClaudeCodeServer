using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// B4c: подбор маршрута при агентском создании эпика (MCP tasks_create, role=feature) — зеркало
// Create_Эпик_ПодборФоном из TaskWorkflowControllerTests: та же фоновая точка EpicWorkflowRecommend.
[Trait("Category", "Host")]
public class TaskWorkflowToolsetTests : IClassFixture<TaskWorkflowControllerTests.Host>
{
    private const string FastTrack = "builtin-fast-track";
    private const string FullCycle = "builtin-full-cycle";
    private readonly TaskWorkflowControllerTests.Host _host;
    private readonly HttpClient _owner;

    public TaskWorkflowToolsetTests(TaskWorkflowControllerTests.Host host)
    {
        _host = host;
        _owner = host.CreateAuthenticatedClient();
    }

    private TaskManager Tasks => _host.Services.GetRequiredService<TaskManager>();

    private async Task<(JsonElement Answer, string? EpicId)> CreateEpicViaToolAsync()
    {
        var project = await _owner.PostAsJsonAsync("/api/projects", new { name = $"b4c-{Guid.NewGuid():N}" });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        var session = await _owner.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        var resp = await _owner.AsCaller(sessionId).PostAsJsonAsync($"/mcp/tasks/{sessionId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new { name = "tasks_create", arguments = new { title = "фича агента", role = TaskRoles.Feature } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var answer = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var result = answer.GetProperty("result");
        result.TryGetProperty("isError", out _).Should().BeFalse("создание не роняется подбором");
        var text = result.GetProperty("content")[0].GetProperty("text").GetString()!;
        var epicId = JsonSerializer.Deserialize<JsonElement>(text).GetProperty("id").GetString();
        return (answer, epicId);
    }

    [Fact]
    public async Task ToolCreate_Эпик_ПодборФоном_ПишетПредложение()
    {
        _host.Runner.Reset();
        _host.Runner.Text = """
            {"templateId":"builtin-fast-track","skipped":["plan"],"rationale":"малая правка"}
            """;

        var (_, epicId) = await CreateEpicViaToolAsync();

        TaskItem? epic = null;
        for (var i = 0; i < 40 && epic?.WorkflowProposal is null; i++)
        {
            epic = Tasks.GetById(epicId!);
            if (epic?.WorkflowProposal is null) await Task.Delay(50);
        }
        epic?.WorkflowProposal.Should().NotBeNull("агентское создание эпика запускает подбор фоном");
        epic!.WorkflowProposal!.TemplateId.Should().Be(FastTrack);
        epic.Workflow.Should().BeNull();
    }

    [Fact]
    public async Task ToolCreate_Эпик_СбойПодбора_ОтветЖивойМаршрутНеТронут()
    {
        _host.Runner.Reset();
        _host.Runner.Failure = new InvalidOperationException("model down");

        var (_, epicId) = await CreateEpicViaToolAsync();

        (await Task.WhenAny(_host.Runner.Entered.Task, Task.Delay(5000))).Should().Be(_host.Runner.Entered.Task,
            "подбор при агентском создании эпика не запущен");
        Tasks.GetById(epicId!).Should().NotBeNull();
        Tasks.GetById(epicId!)!.WorkflowProposal.Should().BeNull();
        Tasks.GetById(epicId!)!.Workflow.Should().BeNull();
    }

    // ─── B3: агентские двери при включённой оси (разрез 6c51a42a) ─────────────────────────
    // Ось per-owner: тест включает её для владельца и снимает в finally — OFF-тесты выше
    // обязаны остаться прежними. Мутации: убрать вызов StartOnFeatureConversion в TasksToolset
    // → краснеют Он_ToolUpdate_ПереводВФичу_* и Оф_… остаётся зелёным (там ничего и не было).

    private async Task SetAutoConfirmAsync(bool on) =>
        (await _owner.PutAsJsonAsync("/api/feature-flags/feature-workflow-auto-confirm", new { enabled = on }))
            .EnsureSuccessStatusCode();

    private async Task<JsonElement> CallToolAsync(string sessionId, string tool, object args)
    {
        var resp = await _owner.AsCaller(sessionId).PostAsJsonAsync($"/mcp/tasks/{sessionId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new { name = tool, arguments = args },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync()).GetProperty("result");
        result.TryGetProperty("isError", out _).Should().BeFalse($"{tool}: отказ тулсета");
        return JsonSerializer.Deserialize<JsonElement>(result.GetProperty("content")[0].GetProperty("text").GetString()!)!;
    }

    /// <summary>Проект с двумя чатами: A — штаб-источник (создаёт), B — чат редактора (правит).
    /// Именно эта пара проверяет, что update не переносит источник на своего вызывающего.</summary>
    private async Task<(string ProjectId, string ChatA, string ChatB)> ProjectWithTwoChatsAsync()
    {
        var project = await _owner.PostAsJsonAsync("/api/projects", new { name = $"b3-{Guid.NewGuid():N}" });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        return (projectId, await ChatAsync(projectId), await ChatAsync(projectId));
    }

    private async Task<string> ChatAsync(string projectId)
    {
        var session = await _owner.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        return JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
    }

    private static readonly string GoodAnswer =
        """{"templateId":"builtin-fast-track","skipped":[],"rationale":"малая правка","needsHuman":false}""";

    /// <summary>Ждём факта (появления маршрута) с верхним пределом, а не «поспим».</summary>
    private async Task<TaskItem?> WaitWorkflowAsync(string epicId)
    {
        for (var i = 0; i < 40; i++)
        {
            var epic = Tasks.GetById(epicId);
            if (epic?.Workflow is not null) return epic;
            await Task.Delay(50);
        }
        return Tasks.GetById(epicId);
    }

    /// <summary>МCP-создание эпика из штаба: ровно один подбор, источник — чат-штаб, карточка
    /// адресована ему (не «странице»). Мутация «не вызывать Start в tasks_create» краснит тест.</summary>
    [Fact]
    public async Task Он_ToolCreate_Эпик_Штаб_SourceSessionIdЦел_ОдинПодбор_ОтчётНаШтаб()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
            _host.Runner.Reset();
            _host.Runner.Text = GoodAnswer;

            var created = await CallToolAsync(chatA, "tasks_create", new { title = "фича штаба", role = "feature", projectId });
            var epic = await WaitWorkflowAsync(created.GetProperty("id").GetString()!);

            epic.Should().NotBeNull("MCP-создание при включённой оси даёт маршрут");
            epic!.SourceSessionId.Should().Be(chatA, "штаб — чат-источник, он и остаётся");
            epic.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);
            epic.WorkflowReport.Should().NotBeNull("есть чат-источник — карточка идёт в штаб");
            epic.WorkflowReport!.SourceSessionId.Should().Be(chatA);
            _host.Runner.Calls.Should().Be(1, "ровно один подбор на дверь");
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>tasks_update, превративший задачу в фичу, даёт ровно один подбор; чат-источник
    /// остаётся прежним (его создал штаб A), карточка — тоже ему, а не чату редактора B.</summary>
    [Fact]
    public async Task Он_ToolUpdate_ПереводЗадачиВФичу_ОдинПодбор_ШтабПрежний()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var (projectId, chatA, chatB) = await ProjectWithTwoChatsAsync();
            _host.Runner.Reset();
            _host.Runner.Text = GoodAnswer;

            var created = await CallToolAsync(chatA, "tasks_create", new { title = "была задачей", projectId });
            var id = created.GetProperty("id").GetString()!;
            Tasks.GetById(id)!.SourceSessionId.Should().Be(chatA);
            _host.Runner.Calls.Should().Be(0, "обычная задача модели не зовёт");

            await CallToolAsync(chatB, "tasks_update", new { id, role = "feature" });
            var epic = await WaitWorkflowAsync(id);

            epic!.Workflow.Should().NotBeNull("перевод в фичу получает тот же подбор, что создание");
            epic.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);
            epic.SourceSessionId.Should().Be(chatA, "update не перезаписывает чат-источник чатом редактора");
            epic.WorkflowReport.Should().NotBeNull();
            epic.WorkflowReport!.SourceSessionId.Should().Be(chatA, "карточка — исходному штабу");
            _host.Runner.Calls.Should().Be(1, "ровно один подбор на перевод");
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>Обычная правка уже-фичи ничего не подбирает: свой подбор был при создании,
    /// повтор не дублируется, маршрут не меняется.</summary>
    [Fact]
    public async Task Он_ToolUpdate_ОбычнаяПравкаФичи_НовогоПодбораНет()
    {
        await SetAutoConfirmAsync(true);
        try
        {
            var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
            _host.Runner.Reset();
            _host.Runner.Text = GoodAnswer;

            var created = await CallToolAsync(chatA, "tasks_create", new { title = "фича", role = "feature", projectId });
            var id = created.GetProperty("id").GetString()!;
            var before = await WaitWorkflowAsync(id);
            before!.Workflow.Should().NotBeNull();
            var calls = _host.Runner.Calls;
            var confirmedAt = before.Workflow!.ConfirmedAt;

            await CallToolAsync(chatA, "tasks_update", new { id, title = "фича, переименовали" });
            await Task.Delay(300); // верхний предел: фона с новым вызовом модели к этому моменту не было бы

            _host.Runner.Calls.Should().Be(calls, "обычная правка нового подбора не запускает");
            var after = Tasks.GetById(id)!;
            after.Workflow!.ConfirmedAt.Should().Be(confirmedAt, "маршрут правкой не менялся");
            after.Title.Should().Be("фича, переименовали");
        }
        finally { await SetAutoConfirmAsync(false); }
    }

    /// <summary>Под выключенной осью перевод в фичу ничего не подбирает: этой точки до B3 не
    /// было, и под OFF она осталась прежней (create выше — тоже прежний фон).</summary>
    [Fact]
    public async Task Оф_ToolUpdate_ПереводЗадачиВФичу_ПодбораНет()
    {
        var (projectId, chatA, chatB) = await ProjectWithTwoChatsAsync();
        _host.Runner.Reset();
        _host.Runner.Text = GoodAnswer;

        var created = await CallToolAsync(chatA, "tasks_create", new { title = "была задачей", projectId });
        var id = created.GetProperty("id").GetString()!;
        await CallToolAsync(chatB, "tasks_update", new { id, role = "feature" });

        (await Task.WhenAny(_host.Runner.Entered.Task, Task.Delay(1500))).Should()
            .NotBe(_host.Runner.Entered.Task, "под выключенной осью перевод модели не зовёт");
        var epic = Tasks.GetById(id)!;
        epic.Workflow.Should().BeNull();
        epic.WorkflowProposal.Should().BeNull();
        epic.SourceSessionId.Should().Be(chatA);
    }

    // ─── M4 (разрез 6fa30f10 §3): tasks_change_route — агентская дверь к маршруту ────────────
    // Инвариант: агент меняет маршрут ТОЛЬКО по активному мандату и только в недегированном ходе
    // владельца. Проверка покрытия до записи не доверяется — ApplyWorkflowChange (M2) перепроверяет
    // мандат и правила под замком; отсюда тест на гонку двух применений. Мандаты выдаются напрямую
    // TaskManager.IssueMandate: REST-дверь выдачи — соседний шаг (M3), этот шаг от неё не зависит.

    private WorkflowTemplateStore Templates => _host.Services.GetRequiredService<WorkflowTemplateStore>();

    private string OwnerId => _host.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private string SecondId => _host.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;

    private HttpClient StrangerClient() => _host.CreateAuthenticatedClient(
        TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);

    private static string IdOf(string json) =>
        JsonSerializer.Deserialize<JsonElement>(json).GetProperty("id").GetString()!;

    /// <summary>Фича проекта с подтверждённым маршрутом (через REST-дверь confirm — она не меняется).</summary>
    private async Task<string> ConfirmedFeatureAsync(string projectId, string templateId, string[] skipped)
    {
        var epic = await _owner.PostAsJsonAsync($"/api/projects/{projectId}/tasks",
            new { title = "фича под смену маршрута", role = TaskRoles.Feature });
        epic.EnsureSuccessStatusCode();
        var epicId = IdOf(await epic.Content.ReadAsStringAsync());
        var confirm = await _owner.PostAsJsonAsync($"/api/tasks/{epicId}/workflow/confirm",
            new { templateId, scope = "global", skipped });
        confirm.EnsureSuccessStatusCode();
        return epicId;
    }

    /// <summary>Выдача мандата «снять ещё {allowedSkips} с текущего шаблона» напрямую TaskManager
    /// (REST-дверь выдачи — M3; этот шаг от неё не зависит). Цель строится тем же WorkflowRouteBuilder.</summary>
    private string IssueSkipMandate(string epicId, string[] allowedSkips)
    {
        var epic = Tasks.GetById(epicId)!;
        var current = epic.Workflow!;
        var built = (WorkflowRouteBuilder.Result.Done)WorkflowRouteBuilder.Build(Templates, epic,
            current.TemplateId, [.. current.Skipped, .. allowedSkips], null);
        var target = new FeatureWorkflow
        {
            TemplateId = built.Entry.Template.Id,
            Scope = built.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = built.Stages,
            Skipped = built.Skipped,
            Gates = built.AppliedGates,
            ConfirmedVersion = built.Entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
        };
        var mandate = new FeatureWorkflowMandate
        {
            IssuedAt = DateTime.UtcNow,
            IssuedByUserId = OwnerId,
            ExpiresAt = DateTime.UtcNow.AddHours(24),
            BaseFingerprint = WorkflowChangeRules.Fingerprint(current),
            // TargetTemplateId=null — мандат на тот же шаблон, разрешены только пропуски
            AllowedSkips = [.. allowedSkips],
        };
        var issued = Tasks.IssueMandate(epicId, target, mandate);
        issued.Applied.Should().BeTrue(issued.Error ?? "выдача мандата");
        return mandate.Id;
    }

    /// <summary>Вызов тулсета, возвращающий и отказ (isError + текст), и разбор ответа.</summary>
    private static async Task<(string Text, bool IsError, JsonElement? Answer)> CallRawAsync(
        HttpClient client, string sessionId, string tool, object args)
    {
        var resp = await client.AsCaller(sessionId).PostAsJsonAsync($"/mcp/tasks/{sessionId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new { name = tool, arguments = args },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "отказ — content-ошибка, не протокольная");
        var result = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        var text = result.GetProperty("content")[0].GetProperty("text").GetString()!;
        return (text, isError, isError ? null : JsonSerializer.Deserialize<JsonElement>(text));
    }

    private Task<(string, bool, JsonElement?)> ChangeRouteAsync(string sessionId, string epicId,
        string? templateId = null, string[]? skipped = null, string reason = "пользователю не нужен qa")
    {
        var args = new Dictionary<string, object?> { ["featureId"] = epicId, ["reason"] = reason };
        if (templateId is not null) args["templateId"] = templateId;
        if (skipped is not null) args["skipped"] = skipped;
        return CallRawAsync(_owner, sessionId, "tasks_change_route", args);
    }

    /// <summary>Без мандата — только заявка: маршрут и отпечаток не изменились, ровно одно
    /// уведомление владельцу kind=claude с диплинком на страницу фичи. Цель — снятие optional
    /// в ТОМЖЕ шаблоне: смена шаблона на fast-track правила §4 законно режет (у fast-track нет
    /// interview/plan с Show) и дошла бы до отказа, а не до заявки.</summary>
    [Fact]
    public async Task ChangeRoute_БезМандата_Requested_МаршрутНеИзменился_РовноОдноУведомление()
    {
        var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        var before = Tasks.GetById(epicId)!;
        var fingerprintBefore = WorkflowChangeRules.Fingerprint(before.Workflow!);

        var (text, isError, answer) = await ChangeRouteAsync(chatA, epicId, null, ["design", "qa"]);

        isError.Should().BeFalse(text);
        answer!.Value.GetProperty("outcome").GetString().Should().Be("requested");
        var requestId = answer.Value.GetProperty("requestId").GetString();
        requestId.Should().NotBeNullOrEmpty();
        answer.Value.GetProperty("diff").GetProperty("template").GetProperty("to").GetString()
            .Should().Be(FullCycle);
        answer.Value.GetProperty("diff").GetProperty("skipped").GetProperty("to").EnumerateArray()
            .Select(s => s.GetString()).Should().Equal("design", "qa");

        var after = Tasks.GetById(epicId)!;
        WorkflowChangeRules.Fingerprint(after.Workflow!)
            .Should().Be(fingerprintBefore, "маршрут не изменился — только заявка");
        after.WorkflowChangeRequest.Should().NotBeNull();
        after.WorkflowChangeRequest!.State.Should().Be("pending");
        after.WorkflowChangeRequest.Id.Should().Be(requestId);
        after.WorkflowHistory.Should().BeNull("заявка — не смена маршрута");

        var store = _host.Services.GetRequiredService<NotificationStore>();
        var notifs = await store.GetListAsync(OwnerId);
        var mine = notifs.Where(n => n.Type == "route_change_request" && n.TaskId == epicId).ToList();
        mine.Should().HaveCount(1, "владельцу уходит ровно одно уведомление о заявке");
        mine[0].Kind.Should().Be("claude");
        mine[0].Url.Should().Contain($"/project/{projectId}/feature/{epicId}");
    }

    /// <summary>Покрытие мандатом — применение сразу: журнал Source=agent, мандат used,
    //  route в ответе — новый; task_changed по эпику доезжает до владельца.</summary>
    [Fact]
    public async Task ChangeRoute_СМандатом_Applied_ЖурналАгент_МандатUsed_ТaskChanged()
    {
        var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        var mandateId = IssueSkipMandate(epicId, ["qa"]);
        _host.Bc.Clear();

        var (text, isError, answer) = await ChangeRouteAsync(chatA, epicId, null, ["design", "qa"],
            "пользователь попросил без qa");

        isError.Should().BeFalse(text);
        answer!.Value.GetProperty("outcome").GetString().Should().Be("applied");
        var changeId = answer.Value.GetProperty("changeId").GetString();
        changeId.Should().NotBeNullOrEmpty();
        answer.Value.GetProperty("mandateId").GetString().Should().Be(mandateId);
        answer.Value.GetProperty("route").GetProperty("skipped").EnumerateArray()
            .Select(s => s.GetString()).Should().Equal("design", "qa");

        var after = Tasks.GetById(epicId)!;
        after.Workflow!.Skipped.Should().Equal("design", "qa");
        after.Workflow.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Agent);
        after.Workflow.ConfirmedByUser.Should().BeFalse("agent — не решение человека");
        after.Workflow.AutoConfirmed.Should().BeFalse("agent — НЕ автоподбор (разрез §1)");
        after.WorkflowMandate!.State.Should().Be("used", "мандат одноразовый");
        after.WorkflowMandate.UsedChangeId.Should().Be(changeId);
        after.WorkflowHistory.Should().NotBeNull("журнал пишется при агентской смене");
        var history = after.WorkflowHistory!;
        history.Last().Source.Should().Be(WorkflowConfirmationSources.Agent);
        history.Last().MandateId.Should().Be(mandateId);
        history.Last().Reason.Should().Be("пользователь попросил без qa");
        history.Last().Previous.Skipped
            .Should().BeEquivalentTo(new[] { "design" }, "откат вернёт прежний маршрут");
        _host.Bc.Owner
            .Any(o => o.Message is TaskChangedMessage tc && tc.Task.Id == epicId)
            .Should().BeTrue("смена маршрута вещается доской");
    }

    /// <summary>Два агентских применения по одному мандату: второй отказ (мандат used / CAS —
    /// M2 перепроверяет под замком), журнал — ровно одна запись.</summary>
    [Fact]
    public async Task ChangeRoute_TwoParallelApplies_OneApplied()
    {
        var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        IssueSkipMandate(epicId, ["qa"]);

        // Два разных клиента: AsCaller правит DefaultRequestHeaders общего клиента
        var client1 = _host.CreateAuthenticatedClient();
        var client2 = _host.CreateAuthenticatedClient();
        var results = await Task.WhenAll(
            CallRawAsync(client1.AsCaller(chatA), chatA, "tasks_change_route",
                new { featureId = epicId, reason = "первое", skipped = new[] { "design", "qa" } }),
            CallRawAsync(client2.AsCaller(chatA), chatA, "tasks_change_route",
                new { featureId = epicId, reason = "второе", skipped = new[] { "design", "qa" } }));

        var applied = results.Count(r => !r.IsError && r.Answer!.Value.GetProperty("outcome").GetString() == "applied");
        applied.Should().Be(1, "мандат одноразовый: применение ровно одно");
        // Второй — либо отказ текстом (CAS/мандат под замком, если оба прошли предпроверку),
        // либо заявка (если прочитал уже израсходованный мандат). Второй записи нет ни там, ни там
        var notApplied = results
            .Where(r => r.IsError || r.Answer!.Value.GetProperty("outcome").GetString() != "applied")
            .ToList();
        notApplied.Should().HaveCount(1);
        (notApplied[0].IsError || notApplied[0].Answer!.Value.GetProperty("outcome").GetString() == "requested")
            .Should().BeTrue("второй вызов — отказ текстом или заявка, без второй записи");

        var after = Tasks.GetById(epicId)!;
        after.WorkflowHistory!.Should().HaveCount(1, "журнал — ровно одна запись смены");
        after.WorkflowMandate!.State.Should().Be("used");
    }

    /// <summary>Делегированный ход (признак DelegatedTurnGate: глубина ≥ 1) с покрывающим
    /// мандатом — только заявка, даже несмотря на мандат.</summary>
    [Fact]
    public async Task ChangeRoute_ДелегированныйХод_СПокрывающимМандатом_ТолькоRequested()
    {
        var sessions = _host.Services.GetRequiredService<SessionManager>();
        var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        IssueSkipMandate(epicId, ["qa"]);

        // Ход, пришедший в чат из другого (agentDepth=1). Фейковый адаптер не завершает ход —
        // признак глубины держится в прогоне до конца теста
        try
        {
            await sessions.SendMessageAndWaitAsync(chatA, "делегированный ход", TimeSpan.Zero, agentDepth: 1);
        }
        catch { /* таймаут ожидания — ход уже подан, признак важнее */ }
        sessions.GetActiveTurnDelegation(chatA, OwnerId).AgentDepth
            .Should().BeGreaterThanOrEqualTo(1, "ход — делегированный");

        var (text, isError, answer) = await ChangeRouteAsync(chatA, epicId, null, ["design", "qa"],
            "исполнитель шага просит смену");

        isError.Should().BeFalse(text);
        answer!.Value.GetProperty("outcome").GetString().Should().Be("requested",
            "делегированный ход не применяет ничего, даже по мандату");
        var after = Tasks.GetById(epicId)!;
        after.Workflow!.Skipped
            .Should().BeEquivalentTo(new[] { "design" }, "маршрут не изменился");
        after.WorkflowMandate!.State.Should().Be("active", "мандат не израсходован");
        after.WorkflowChangeRequest!.State.Should().Be("pending");
    }

    /// <summary>Закрытая фича — отказ до записи: ни заявки, ни смены.</summary>
    [Fact]
    public async Task ChangeRoute_ЗакрытаяФича_ОтказБезЗаписи()
    {
        var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        var close = await _owner.PutAsJsonAsync($"/api/tasks/{epicId}",
            new { status = "done", outcome = "closedWithoutCheck" });
        close.EnsureSuccessStatusCode();

        var (text, isError, _) = await ChangeRouteAsync(chatA, epicId, FastTrack);

        isError.Should().BeTrue();
        text.Should().Contain("закрыта");
        var after = Tasks.GetById(epicId)!;
        after.WorkflowChangeRequest.Should().BeNull();
        after.Workflow!.TemplateId.Should().Be(FullCycle);
    }

    /// <summary>Чужой проект (эпик в другом проекте, чат в этом) — «фича не найдена», ничего
    /// не записано.</summary>
    [Fact]
    public async Task ChangeRoute_ЧужойПроект_ОтказБезЗаписи()
    {
        var (_, chatA, _) = await ProjectWithTwoChatsAsync();
        var (otherProjectId, _, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(otherProjectId, FullCycle, ["design"]);

        var (text, isError, _) = await ChangeRouteAsync(chatA, epicId, FastTrack);

        isError.Should().BeTrue();
        text.Should().Contain("не найдена");
        var after = Tasks.GetById(epicId)!;
        after.WorkflowChangeRequest.Should().BeNull("отказ — без записи");
        after.Workflow!.TemplateId.Should().Be(FullCycle);
    }

    /// <summary>Участник общего проекта (редактор, не владелец): строка ActorToolRights
    /// «только владелец» закрывает инструмент до всякой логики — отказ, маршрут цел.</summary>
    [Fact]
    public async Task ChangeRoute_УчастникОбщегоПроектаНеВладелец_ОтказБезЗаписи()
    {
        (await _owner.PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true }))
            .EnsureSuccessStatusCode();
        (await StrangerClient().PutAsJsonAsync("/api/feature-flags/shared-projects", new { enabled = true }))
            .EnsureSuccessStatusCode();

        var dir = Directory.CreateDirectory(Path.Combine(_host.TempDir, "cr_" + Guid.NewGuid().ToString("N")[..8])).FullName;
        var project = await _owner.PostAsJsonAsync("/api/projects",
            new { name = "общий " + Guid.NewGuid().ToString("N")[..6], rootPath = dir });
        project.EnsureSuccessStatusCode();
        var projectId = IdOf(await project.Content.ReadAsStringAsync());
        (await _owner.PostAsJsonAsync($"/api/projects/{projectId}/members",
            new { username = TestWebApplicationFactory.SecondUsername, role = "editor" })).EnsureSuccessStatusCode();
        // Руководитель общего проекта — без него чат не создаётся никому (SessionsController:
        // no_project_persona; тот же приём, что у SharedProjectTaskWriteRightsTests)
        var leadResp = await _owner.PostAsJsonAsync("/api/personas",
            new { name = "Руководитель-" + Guid.NewGuid().ToString("N")[..6], scope = "project", projectId });
        leadResp.EnsureSuccessStatusCode();
        (await _owner.PostAsJsonAsync(
            $"/api/personas/{IdOf(await leadResp.Content.ReadAsStringAsync())}/make-default", new { }))
            .EnsureSuccessStatusCode();

        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        var chat = await _owner.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "auto" });
        chat.EnsureSuccessStatusCode();
        var chatId = IdOf(await chat.Content.ReadAsStringAsync());

        // Ход в общем чате запускает редактор: актор — он, как в SharedProjectTaskWriteRightsTests
        (await StrangerClient().PostAsJsonAsync($"/api/sessions/{chatId}/messages",
            new { text = "ход редактора", wait = "none" })).EnsureSuccessStatusCode();
        _host.Services.GetRequiredService<SessionManager>().GetTurnActor(chatId, OwnerId)
            .Should().Be(SecondId, "актор идущего хода — редактор");

        var (text, isError, _) = await ChangeRouteAsync(chatId, epicId, FastTrack);

        isError.Should().BeTrue();
        text.Should().Contain("у вашей роли нет права",
            "отказ даёт строка ActorToolRights OwnerOnly, а не логика инструмента");
        var after = Tasks.GetById(epicId)!;
        after.WorkflowChangeRequest.Should().BeNull("отказ — без записи");
        after.Workflow!.TemplateId.Should().Be(FullCycle);
    }

    /// <summary>Узкая рамка: чат вне проекта и вызов без X-Caller-Session-Id — отказ NarrowDenied,
    /// личная фича с подтверждённым маршрутом не тронута.</summary>
    [Fact]
    public async Task ChangeRoute_УзкаяРамкаЛичныйЧат_ОтказБезЗаписи()
    {
        var chat = await _owner.PostAsJsonAsync("/api/chats", new { mode = "auto" });
        chat.EnsureSuccessStatusCode();
        var chatId = IdOf(await chat.Content.ReadAsStringAsync());

        // Личная фича с подтверждённым маршрутом (через TaskManager: confirm-дверь у неё проектная)
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest("личная фича", Role: TaskRoles.Feature));
        var built = (WorkflowRouteBuilder.Result.Done)WorkflowRouteBuilder.Build(Templates, epic,
            FullCycle, ["design"], null);
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = built.Entry.Template.Id,
            Scope = built.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = built.Stages,
            Skipped = built.Skipped,
            Gates = built.AppliedGates,
            ConfirmedVersion = built.Entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
        }).Should().NotBeNull();

        // Вызов БЕЗ заголовка вызывающего: рамка fail-closed (Narrow), projectId=null → NarrowDenied
        var resp = await _owner.PostAsJsonAsync($"/mcp/tasks/{chatId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new
            {
                name = "tasks_change_route",
                arguments = new { featureId = epic.Id, reason = "из личного чата" },
            },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync())
            .GetProperty("result");
        (result.TryGetProperty("isError", out var e) && e.GetBoolean()).Should().BeTrue();
        result.GetProperty("content")[0].GetProperty("text").GetString()
            .Should().Contain("Недоступно в общем проекте");

        Tasks.GetById(epic.Id)!.Workflow!.TemplateId.Should().Be(FullCycle);
        Tasks.GetById(epic.Id)!.WorkflowChangeRequest.Should().BeNull();
    }

    /// <summary>Регрессия: tasks_update/tasks_create по-прежнему НЕ принимают поля маршрута —
    //  присланные templateId/skipped/workflow ни на что не влияют (записи маршрута нет).</summary>
    [Fact]
    public async Task ChangeRoute_Регрессия_UpdateИCreate_ПоляМаршрутаНеПроходят()
    {
        var (projectId, chatA, _) = await ProjectWithTwoChatsAsync();
        var epicId = await ConfirmedFeatureAsync(projectId, FullCycle, ["design"]);
        var before = Tasks.GetById(epicId)!;
        var fingerprintBefore = WorkflowChangeRules.Fingerprint(before.Workflow!);

        var (text, isError, _) = await CallRawAsync(_owner, chatA, "tasks_update", new
        {
            id = epicId,
            templateId = FastTrack,
            skipped = new[] { "design", "qa" },
            workflow = new { templateId = FastTrack },
        });
        isError.Should().BeFalse(text, "лишние поля не ломают обычный update");
        var after = Tasks.GetById(epicId)!;
        WorkflowChangeRules.Fingerprint(after.Workflow!).Should().Be(fingerprintBefore,
            "поля маршрута через tasks_update не проходят");
        after.WorkflowHistory.Should().BeNull();
        after.WorkflowChangeRequest.Should().BeNull();

        var created = await CallRawAsync(_owner, chatA, "tasks_create", new
        {
            title = "создание с чужими полями маршрута",
            role = TaskRoles.Feature,
            projectId,
            workflow = new { templateId = FastTrack },
            templateId = FastTrack,
        });
        created.IsError.Should().BeFalse(created.Text);
        var newEpic = Tasks.GetById(created.Answer!.Value.GetProperty("id").GetString()!)!;
        newEpic.Workflow.Should().BeNull("создание не подтверждает маршрут чужими полями");
    }
}
