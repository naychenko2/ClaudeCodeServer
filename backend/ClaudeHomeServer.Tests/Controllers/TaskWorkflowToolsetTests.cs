using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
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
}
