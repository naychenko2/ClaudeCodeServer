using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// B1 (эпик «Этап поиска ревью-пары без вердикта „принято“»): шесть путей закрытия задачи-поиска
// не записывают вердикт-суждение ни в хранилище, ни в журнал. Двери (по образцу
// TasksToolsetParityTests — состав и лимиты схем MCP не меняются):
// • RestDone     — PUT /api/tasks/{id} со status=done и verification.verdict=accepted;
// • UpdateDone   — MCP tasks_update со status=done и accepted_with_remarks;
// • CompleteDone — MCP tasks_complete с accepted: сдача (resultMarkdown) сохраняется, вердикт нет;
// • RouteDone    — внутренний вызов TaskManager.Update (путь TaskBridge/внутренних закрытий);
// • BornDone     — создание сразу закрытым (TaskManager.Create) с вердиктом;
// • TailWithdrawn — снятие хвоста при мерже: withdrawn СОХРАНЁН, не «успех».
// Предупреждение «нет вердикта» (FeatureVerdict.Warning) для поиска не дописывается: совет
// задать вердикт был бы ложной подсказкой против инварианта.
//
// Мутации: снять нормализацию в TaskManager.UpdateCore/Create (пути 1–5 краснеют); снять
// сохранение withdrawn у снятия хвоста (TailWithdrawn краснеет).
[Trait("Category", "Integration")]
[Trait("Category", "Host")]
public class SearchReviewPathsTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public SearchReviewPathsTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private FeatureJournalStore Journal => _factory.Services.GetRequiredService<FeatureJournalStore>();
    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    // ─── Фикстуры ───────────────────────────────────────────────────────────────────────────

    private async Task<(string ProjectId, string SessionId)> CreateProjectWithSessionAsync(string tag)
    {
        var dir = Path.Combine(_factory.TempDir, "search_paths_" + tag + "_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = "SearchPaths" + tag, rootPath = dir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits" });
        session.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        return (projectId, sessionId);
    }

    private async Task<(string Text, bool IsError)> CallToolAsync(string sessionId, string tool, object args)
    {
        var resp = await _client.AsCaller(sessionId).PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new { name = tool, arguments = args },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.StatusCode.Should().Be(HttpStatusCode.OK,
            "MCP отвечает 200 даже на отказ — isError=true в теле, а не HTTP-код");
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var result = body.GetProperty("result");
        var isError = result.TryGetProperty("isError", out var e) && e.GetBoolean();
        var text = result.GetProperty("content").EnumerateArray()
            .First().GetProperty("text").GetString()!;
        return (text, isError);
    }

    // Эпик с подтверждённым маршрутом пары «Поиск → Проверка» (ai-home-fast-track-local-review).
    private async Task<(string ProjectId, string SessionId, string EpicId, string StepId, string SearchId)>
        MkPairFeatureAsync(string tag)
    {
        var (projectId, sessionId) = await CreateProjectWithSessionAsync(tag);
        var epic = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            "Фича " + tag + " " + Guid.NewGuid().ToString("N")[..6], Role: TaskRoles.Feature));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["check"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var step = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            "Шаг S1", FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "S1", Lane: "back"))!;
        Tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            "Поиск кандидатов", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: "search", ReviewOf: [step.Id]))!;
        return (projectId, sessionId, epic.Id, step.Id, search.Id);
    }

    private List<FeatureJournalEntry> VerdictEntries(string epicId, params string[] taskIds) =>
        Journal.Read(OwnerId, epicId).Entries
            .Where(e => e.Kind == "verdict" && taskIds.Contains(e.TaskId!))
            .ToList();

    // ─── Пути закрытия ──────────────────────────────────────────────────────────────────────

    [Fact]
    public async Task RestDone_PUTЗакрытиемПоискаВердиктНеПишется()
    {
        var (_, _, epicId, _, searchId) = await MkPairFeatureAsync("rest");

        var resp = await _client.PutAsJsonAsync($"/api/tasks/{searchId}", new
        {
            status = "done",
            verification = new { verdict = "accepted", notes = "кандидаты выписаны" },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
        body.RootElement.TryGetProperty("warning", out _)
            .Should().BeFalse("поиск закрывается без вердикта намеренно — предупреждение ложное");

        var stored = Tasks.GetById(searchId)!;
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.Verification.Should().BeNull("PUT-путь: суждение о коде у поиска не записывается");
        VerdictEntries(epicId, searchId).Should().BeEmpty("в журнале ни одного вердикта поиска");
    }

    [Fact]
    public async Task UpdateDone_tasks_updateНеЗаписываетВердиктПоиска()
    {
        var (_, sessionId, epicId, _, searchId) = await MkPairFeatureAsync("update");

        var (text, isError) = await CallToolAsync(sessionId, "tasks_update", new
        {
            id = searchId,
            status = "done",
            verification = new { verdict = "accepted_with_remarks", notes = "кандидаты с пометками" },
        });
        isError.Should().BeFalse($"tasks_update не отказывает, а нормализует: {text}");

        var stored = Tasks.GetById(searchId)!;
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.Verification.Should().BeNull("tasks_update-путь: accepted_with_remarks снят");
        VerdictEntries(epicId, searchId).Should().BeEmpty();
    }

    [Fact]
    public async Task CompleteDone_tasks_completeСохраняетСдачуНоНеВердикт()
    {
        var (_, sessionId, epicId, _, searchId) = await MkPairFeatureAsync("complete");

        var (text, isError) = await CallToolAsync(sessionId, "tasks_complete", new
        {
            id = searchId,
            resultMarkdown = "список кандидатов: A, B, C",
            verification = new { verdict = "accepted" },
        });
        isError.Should().BeFalse($"tasks_complete не отказывает, а нормализует: {text}");

        var stored = Tasks.GetById(searchId)!;
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.Verification.Should().BeNull("tasks_complete-путь: accepted снят");
        stored.ResultMarkdown.Should().Contain("кандидатов", "сдача поиска (кандидаты) сохраняется");
        JsonDocument.Parse(text).RootElement.TryGetProperty("warning", out _)
            .Should().BeFalse("ответ без ложной подсказки задать вердикт");
        VerdictEntries(epicId, searchId).Should().BeEmpty();
    }

    [Fact]
    public void RouteDone_ВнутреннийUpdateНеЗаписываетВердиктПоиска()
    {
        // Внутренний путь закрытия (тот же вход TaskManager.Update, что зовут TaskBridge и
        // внутренние закрытия маршрута) — нормализация одна на все двери.
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Фича route " + Guid.NewGuid().ToString("N")[..6], Role: TaskRoles.Feature));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test", Scope = "global",
            Stages =
            [
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка" },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
            ],
            ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var step = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Шаг S1", FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "S1", Lane: "back"))!;
        Tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Поиск", FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "search", ReviewOf: [step.Id]))!;

        var closed = Tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                Verdict = TaskVerdicts.Accepted, VerifiedAt = DateTime.UtcNow, Notes = "внутренний путь",
            }));
        closed!.Status.Should().Be(TaskItemStatus.Done);
        closed.Verification.Should().BeNull();
        VerdictEntries(epic.Id, search.Id).Should().BeEmpty();
    }

    [Fact]
    public void BornDone_СозданиеЗакрытымБезВердиктаПоиска()
    {
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Фича born " + Guid.NewGuid().ToString("N")[..6], Role: TaskRoles.Feature));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test", Scope = "global",
            Stages =
            [
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка" },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
            ],
            ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var step = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Шаг S1", FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "S1", Lane: "back"))!;
        Tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var born = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Поиск рождённым закрытым", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: "search", ReviewOf: [step.Id], Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                Verdict = TaskVerdicts.Accepted, VerifiedAt = DateTime.UtcNow,
            }))!;
        born.Status.Should().Be(TaskItemStatus.Done);
        born.Verification.Should().BeNull("рождение закрытым не несёт вердикта поиска");
        VerdictEntries(epic.Id, born.Id).Should().BeEmpty();
    }

    [Fact]
    public void TailWithdrawn_СнятиеХвостаСохраняетWithdrawnНеУспех()
    {
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Фича tail " + Guid.NewGuid().ToString("N")[..6], Role: TaskRoles.Feature));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test", Scope = "global",
            Stages =
            [
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка" },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
            ],
            ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var step = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Шаг S1", FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "S1", Lane: "back"))!;
        Tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Поиск", FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "search", ReviewOf: [step.Id]))!;

        // Снятие хвоста при мерже: голова цепочки снимается вердиктом withdrawn (Origin=merge_tail).
        // Нормализация поиска его НЕ снимает: withdrawn — административное снятие, не суждение.
        var result = Tasks.WithdrawMergeTail(epic.Id, ["S1"], OwnerId);
        result.Withdrawn.Should().Contain(t => t.Id == step.Id, "хвост снят");

        var withdrawnStep = Tasks.GetById(step.Id)!;
        withdrawnStep.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        withdrawnStep.Verification.Origin.Should().Be(TaskVerificationOrigins.MergeTail);
        var searchStored = Tasks.GetById(search.Id)!;
        searchStored.Verification?.Verdict.Should().NotBe(TaskVerdicts.Accepted,
            "поиск не «успех»: принятия у него нет ни до, ни после снятия хвоста");
        VerdictEntries(epic.Id, search.Id).Should().BeEmpty("вердикт-принятия поиска в журнале нет");
        var stepVerdicts = VerdictEntries(epic.Id, step.Id);
        stepVerdicts.Should().ContainSingle(e => e.Verdict == TaskVerdicts.Withdrawn);
    }
}