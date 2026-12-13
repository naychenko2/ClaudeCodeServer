using System.Net;
using System.IdentityModel.Tokens.Jwt;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// входы-пути, не затирающие Acceptance эпика и финала (разрез «требования фичи и
// сходимость» §3, сторожа И1): MCP-подзадачи, теги wsp, мост заметок (срок и статус).
// На каждый путь — свой сторож: сравнение списка критериев ДО/ПОСЛЕ (подписи включают
// Covers). Мутация «обнуление списка» в слиянии Update (newAcceptance ?? [] в
// TaskManager.UpdateCore) краснит каждый из этих сторожей; откат — зелёный.
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class AcceptanceEntryPathsTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public AcceptanceEntryPathsTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "acceptance_paths_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    // Одна папка — один проект на владельца (образец — TasksAcceptanceGateTests)
    private string? _projectId;

    private async Task<string> CreateSessionAsync()
    {
        if (_projectId is null)
        {
            var project = await _client.PostAsJsonAsync("/api/projects",
                new { name = "AcceptanceEntryPaths", rootPath = _projectDir, createDirectory = true });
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

    private async Task<(string Text, bool IsError)> CallToolAsync(string sessionId, string url, string tool, object args)
    {
        var resp = await _client.PostAsync(url,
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

    private Task<(string Text, bool IsError)> TasksCallAsync(string sessionId, string tool, object args) =>
        CallToolAsync(sessionId, $"/mcp/tasks/{sessionId}", tool, args);

    private async Task<(string Text, bool IsError)> WspCallAsync(string sessionId, string tool, object args)
    {
        // wsp-дверь требует заголовок вызывающего (образец — WorkspaceHttpChatsSendWaitingTests)
        var resp = await _client.AsCaller(sessionId).PostAsJsonAsync($"/mcp/wsp/{sessionId}", new
        {
            jsonrpc = "2.0", id = 1, method = "tools/call",
            @params = new { name = tool, arguments = args },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var result = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync()).GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        return (result.GetProperty("content").EnumerateArray().First().GetProperty("text").GetString()!, isError);
    }

    private async Task<JsonElement> GetTaskAsync(string taskId)
    {
        var resp = await _client.GetAsync($"/api/tasks/{taskId}");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
    }

    // Подпись списка критериев: id | text | covers — покрывает сравнение «до/после, включая Covers».
    private static List<string> AcceptanceSignature(JsonElement task) =>
        task.TryGetProperty("acceptance", out var acc) && acc.ValueKind == JsonValueKind.Array
            ? acc.EnumerateArray().Select(c =>
                $"{c.GetProperty("id").GetString()}|{c.GetProperty("text").GetString()}|" +
                (c.TryGetProperty("covers", out var cov)
                    ? string.Join(",", cov.EnumerateArray().Select(x => x.GetString()))
                    : "")).ToList()
            : [];

    // Эпик с требованиями R1, R2 и финал с автокритериями (R1, R2 + ручной c9).
    private async Task<(string EpicId, string FinalId)> EpicWithFinalAsync(string sessionId)
    {
        var (epicText, epicErr) = await TasksCallAsync(sessionId, "tasks_create", new
        {
            title = "Эпик с требованиями",
            role = "feature",
            acceptance = new[]
            {
                new { id = "R1", text = "первое требование" },
                new { id = "R2", text = "второе требование" },
            },
        });
        epicErr.Should().BeFalse(epicText);
        var epicId = JsonSerializer.Deserialize<JsonElement>(epicText).GetProperty("id").GetString()!;

        var (finalText, finalErr) = await TasksCallAsync(sessionId, "tasks_create", new
        {
            title = "Финальная проверка",
            featureId = epicId,
            role = "final",
            acceptance = new[] { new { id = "c9", text = "ручной критерий" } },
        });
        finalErr.Should().BeFalse(finalText);
        var finalId = JsonSerializer.Deserialize<JsonElement>(finalText).GetProperty("id").GetString()!;

        // Автокритерии действительно на месте (иначе сторожу нечего защищать).
        AcceptanceSignature(await GetTaskAsync(finalId)).Should().HaveCount(3);
        return (epicId, finalId);
    }

    // Путь 1: MCP tasks_add_subtask / tasks_toggle_subtask (TasksToolset.cs:1134,1165 —
    // Update только со списком Subtasks) не затирают Acceptance эпика и финала.
    [Fact]
    public async Task Mcp_ПодзадачиНеЗатираютAcceptanceЭпикаИФинала()
    {
        var sessionId = await CreateSessionAsync();
        var (epicId, finalId) = await EpicWithFinalAsync(sessionId);
        var epicBefore = AcceptanceSignature(await GetTaskAsync(epicId));
        var finalBefore = AcceptanceSignature(await GetTaskAsync(finalId));
        epicBefore.Should().NotBeEmpty("сторожу есть что защищать");
        finalBefore.Should().NotBeEmpty();

        var (addText, addErr) = await TasksCallAsync(sessionId, "tasks_add_subtask",
            new { taskId = epicId, title = "подзадача эпика" });
        addErr.Should().BeFalse(addText);
        var (addText2, addErr2) = await TasksCallAsync(sessionId, "tasks_add_subtask",
            new { taskId = finalId, title = "подзадача финала" });
        addErr2.Should().BeFalse(addText2);

        var (togText, togErr) = await TasksCallAsync(sessionId, "tasks_toggle_subtask",
            new { taskId = finalId, subtaskTitle = "подзадача финала", isDone = true });
        togErr.Should().BeFalse(togText);

        // Acceptance — без изменений, включая Covers.
        AcceptanceSignature(await GetTaskAsync(epicId)).Should().Equal(epicBefore);
        AcceptanceSignature(await GetTaskAsync(finalId)).Should().Equal(finalBefore);

        // Путь отработал по-настоящему: подзадачи созданы, отметка стоит.
        var finalCard = await GetTaskAsync(finalId);
        var subtasks = finalCard.GetProperty("subtasks").EnumerateArray().ToList();
        subtasks.Should().ContainSingle(s => s.GetProperty("title").GetString() == "подзадача финала"
            && s.GetProperty("isDone").GetBoolean());
    }

    // Путь 2: wsp tags_apply / tags_remove (WorkspaceToolset.cs:669,747 — Update только
    // со списком Labels) не затирают Acceptance эпика и финала.
    [Fact]
    public async Task Wsp_ТегиНеЗатираютAcceptanceЭпикаИФинала()
    {
        var sessionId = await CreateSessionAsync();
        var (epicId, finalId) = await EpicWithFinalAsync(sessionId);
        var epicBefore = AcceptanceSignature(await GetTaskAsync(epicId));
        var finalBefore = AcceptanceSignature(await GetTaskAsync(finalId));

        var (applyText, applyErr) = await WspCallAsync(sessionId, "tags_apply",
            new { entityType = "task", entityId = epicId, tags = new[] { "метка-фичи" } });
        applyErr.Should().BeFalse(applyText);
        var (applyText2, applyErr2) = await WspCallAsync(sessionId, "tags_apply",
            new { entityType = "task", entityId = finalId, tags = new[] { "метка-финала" } });
        applyErr2.Should().BeFalse(applyText2);
        var (removeText, removeErr) = await WspCallAsync(sessionId, "tags_remove",
            new { entityType = "task", entityId = finalId, tags = new[] { "метка-финала" } });
        removeErr.Should().BeFalse(removeText);

        // Acceptance — без изменений, включая Covers.
        AcceptanceSignature(await GetTaskAsync(epicId)).Should().Equal(epicBefore);
        AcceptanceSignature(await GetTaskAsync(finalId)).Should().Equal(finalBefore);

        // Путь отработал: метка эпика прижилась, метка финала снята.
        var epicLabels = (await GetTaskAsync(epicId)).GetProperty("labels").EnumerateArray()
            .Select(l => l.GetString()).ToList();
        epicLabels.Should().Contain("метка-фичи");
        var finalLabels = (await GetTaskAsync(finalId)).GetProperty("labels").EnumerateArray()
            .Select(l => l.GetString()).ToList();
        finalLabels.Should().NotContain("метка-финала");
    }

    // Путь 3: мост заметок (NoteTaskSyncService SetDueAsync/ToggleAsync зовут
    // TaskBridge.Update с NoteTaskUpdateRequest(Status, DueDate) — TaskBridge.cs:23,49):
    // связь после создания (промоут из строки заметки), срок и статус не затирают Acceptance.
    [Fact]
    public async Task NoteTaskBridge_СвязьПослеСозданияСрокИСтатусНеЗатираютAcceptance()
    {
        var userId = new JwtSecurityTokenHandler()
            .ReadJwtToken(_client.DefaultRequestHeaders.Authorization!.Parameter).Subject;
        var tasks = _factory.Services.GetRequiredService<TaskManager>();
        // Реальный боевой мост: тот же TaskManager, что стоит за REST/MCP дверями.
        var bridge = new TaskBridge(tasks);
        const string NoteId = "note-acceptance-paths";

        // Связь после создания: промоут из строки заметки — задача с SourceNoteId.
        var created = bridge.Create(null, userId, new NoteTaskCreateRequest(
            Title: "задача из заметки", DueDate: null, Status: NoteTaskStatus.Todo,
            SourceNoteId: NoteId, SourceNoteLine: 2, Recurrence: null, CreatedByHuman: true));
        created.Id.Should().NotBeNullOrEmpty();
        var linked = tasks.GetById(created.Id)!;
        linked.SourceNoteId.Should().Be(NoteId);
        linked.SourceNoteLine.Should().Be(2);

        // Постановщик выдаёт задаче критерий (человеческий REST-путь).
        var put = await _client.PutAsJsonAsync($"/api/tasks/{created.Id}", new
        {
            acceptance = new[] { new { id = "c1", text = "критерий задачи" } },
        });
        put.StatusCode.Should().Be(HttpStatusCode.OK, await put.Content.ReadAsStringAsync());
        var before = AcceptanceSignature(await GetTaskAsync(created.Id));
        before.Should().Equal("c1|критерий задачи|");

        // Срок через мост (путь SetDueAsync): DueDate применился, Acceptance — нет.
        var dueUpdated = bridge.Update(userId, created.Id,
            new NoteTaskUpdateRequest(NoteTaskStatus.Todo, "2026-12-31"));
        dueUpdated.Should().NotBeNull();
        tasks.GetById(created.Id)!.DueDate.Should().Be("2026-12-31");
        AcceptanceSignature(await GetTaskAsync(created.Id)).Should().Equal(before);

        // Статус через мост (путь ToggleAsync): закрытие с гейтом критериев — сначала
        // свидетельство постановщика, затем Done; Acceptance не затёрт.
        var evPut = await _client.PutAsJsonAsync($"/api/tasks/{created.Id}", new
        {
            evidence = new[] { new { criterionId = "c1", how = "прогон", result = "ок" } },
        });
        evPut.StatusCode.Should().Be(HttpStatusCode.OK, await evPut.Content.ReadAsStringAsync());

        var doneUpdated = bridge.Update(userId, created.Id, new NoteTaskUpdateRequest(NoteTaskStatus.Done));
        doneUpdated!.Status.Should().Be(NoteTaskStatus.Done);
        tasks.GetById(created.Id)!.Status.Should().Be(TaskItemStatus.Done, "путь отработал: статус применился");
        AcceptanceSignature(await GetTaskAsync(created.Id)).Should().Equal(before);
    }
}