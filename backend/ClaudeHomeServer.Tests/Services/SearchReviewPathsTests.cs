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
// не несут вердикта-суждения ни в ответе, ни в хранилище, ни в журнале. Признак — ЯВНЫЙ флаг
// NoVerdict (замораживается в маршрут при подтверждении, копируется в слепок при создании);
// присланный вердикт-суждение ОТКЛОНЯЕТСЯ до мутации (поправка 13.12 п.3 — молча не
// нормализуется). Двери (по образцу TasksToolsetParityTests — состав и лимиты схем MCP не
// меняются, описание verification дополнено):
// • RestDone     — PUT /api/tasks/{id}: со status=done и accepted — 400 с текстом отказа;
//   без вердикта — 200, карточка закрыта, предупреждения нет;
// • UpdateDone   — MCP tasks_update: accepted_with_remarks — isError; без вердикта — штатно;
// • CompleteDone — MCP tasks_complete: accepted — isError; сдача (resultMarkdown) без
//   вердикта — сохраняется, ответа-предупреждения нет;
// • RouteDone    — внутренний вызов TaskManager.Update (путь TaskBridge/внутренних закрытий);
// • BornDone     — создание сразу закрытым (TaskManager.Create): с вердиктом — отказ,
//   карточка не создаётся;
// • TailWithdrawn — снятие хвоста при мерже: withdrawn СОХРАНЁН, не «успех».
// Предупреждение «нет вердикта» (FeatureVerdict.Warning) для поиска не выдаётся: совет задать
// вердикт был бы ложной подсказкой против инварианта (единственная точка — FeatureVerdict).
//
// Мутации: снять отказ в TaskManager.UpdateCore/Create (пути 1–5 краснеют); снять копию
// флага в BuildStageSnapshot/Resolve (признак гаснет — краснеют учёт и отказ); снять замок
// закрытия (CloseRace, Tasks.Tests); снять сохранение withdrawn у снятия хвоста (TailWithdrawn
// краснеет); снять подавление предупреждения в FeatureVerdict.Warning (RestDone/CompleteDone
// краснеют).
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

    // Эпик с подтверждённым маршрутом пары «Поиск → Проверка» (ai-home-fast-track-local-review):
    // у этапа поиска ЯВНЫЙ флаг NoVerdict — единственный признак (имя и рёбра не читаются).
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
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true, After = ["step"] },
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
        var (projectId, _, epicId, _, searchId) = await MkPairFeatureAsync("rest");

        // Колонка Done (перетаскивание): дверь маппит columnId в статус, отказ и штатное
        // закрытие идут тем же UpdateCore.
        var board = await _client.PutAsJsonAsync($"/api/projects/{projectId}/board-columns",
            new { columns = new[] { new { id = "done-col", name = "Done", category = "done" } } });
        board.EnsureSuccessStatusCode();
        var colDenied = await _client.PutAsJsonAsync($"/api/tasks/{searchId}", new
        {
            columnId = "done-col",
            verification = new { verdict = "accepted", notes = "кандидаты" },
        });
        colDenied.StatusCode.Should().Be(HttpStatusCode.BadRequest,
            "закрытие через колонку Done с вердиктом отклоняется так же, как по status");
        Tasks.GetById(searchId)!.Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");

        // Присланный accepted отклоняется ДО мутации: 400, карточка цела, журнал пуст.
        var denied = await _client.PutAsJsonAsync($"/api/tasks/{searchId}", new
        {
            status = "done",
            verification = new { verdict = "accepted", notes = "кандидаты выписаны" },
        });
        denied.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        var deniedBody = JsonDocument.Parse(await denied.Content.ReadAsStringAsync());
        deniedBody.RootElement.GetProperty("error").GetString()
            .Should().Contain("Этап поиска закрывается без вердикта-суждения");
        Tasks.GetById(searchId)!.Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");
        VerdictEntries(epicId, searchId).Should().BeEmpty("в журнале ни одного вердикта поиска");

        // Штатное закрытие через колонку Done — без вердикта: 200, предупреждения нет.
        var colClosed = await _client.PutAsJsonAsync($"/api/tasks/{searchId}", new
        {
            columnId = "done-col",
        });
        colClosed.StatusCode.Should().Be(HttpStatusCode.OK);
        JsonDocument.Parse(await colClosed.Content.ReadAsStringAsync()).RootElement
            .TryGetProperty("warning", out _).Should()
            .BeFalse("поиск закрывается без вердикта намеренно — предупреждение ложное");
        Tasks.GetById(searchId)!.Status.Should().Be(TaskItemStatus.Done, "колонка Done закрывает карточку");

        // Повторная запись в Done (status-путь) вердикта не добавляет.
        var resp = await _client.PutAsJsonAsync($"/api/tasks/{searchId}", new
        {
            status = "done",
            resultMarkdown = "список кандидатов: A, B, C",
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var stored = Tasks.GetById(searchId)!;
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.Verification.Should().BeNull("PUT-путь: суждение о коде у поиска не записывается");
        VerdictEntries(epicId, searchId).Should().BeEmpty("в журнале ни одного вердикта поиска");
    }

    [Fact]
    public async Task UpdateDone_tasks_updateНеЗаписываетВердиктПоиска()
    {
        var (_, sessionId, epicId, _, searchId) = await MkPairFeatureAsync("update");

        var (deniedText, deniedError) = await CallToolAsync(sessionId, "tasks_update", new
        {
            id = searchId,
            status = "done",
            verification = new { verdict = "accepted_with_remarks", notes = "кандидаты с пометками" },
        });
        deniedError.Should().BeTrue($"tasks_update отклоняет вердикт-суждение поиска: {deniedText}");
        deniedText.Should().Contain("Этап поиска закрывается без вердикта-суждения");
        Tasks.GetById(searchId)!.Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");

        var (text, isError) = await CallToolAsync(sessionId, "tasks_update", new
        {
            id = searchId,
            status = "done",
            resultMarkdown = "кандидаты с пометками",
        });
        isError.Should().BeFalse($"штатное закрытие без вердикта проходит: {text}");

        var stored = Tasks.GetById(searchId)!;
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.Verification.Should().BeNull("tasks_update-путь: вердикта-суждения у поиска нет");
        VerdictEntries(epicId, searchId).Should().BeEmpty();
    }

    [Fact]
    public async Task CompleteDone_tasks_completeСохраняетСдачуНоНеВердикт()
    {
        var (_, sessionId, epicId, _, searchId) = await MkPairFeatureAsync("complete");

        var (deniedText, deniedError) = await CallToolAsync(sessionId, "tasks_complete", new
        {
            id = searchId,
            verification = new { verdict = "accepted" },
        });
        deniedError.Should().BeTrue($"tasks_complete отклоняет вердикт-суждение поиска: {deniedText}");
        deniedText.Should().Contain("Этап поиска закрывается без вердикта-суждения");

        var (text, isError) = await CallToolAsync(sessionId, "tasks_complete", new
        {
            id = searchId,
            resultMarkdown = "список кандидатов: A, B, C",
        });
        isError.Should().BeFalse($"закрытие без вердикта проходит: {text}");

        var stored = Tasks.GetById(searchId)!;
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.Verification.Should().BeNull("tasks_complete-путь: вердикта-суждения у поиска нет");
        stored.ResultMarkdown.Should().Contain("кандидатов", "сдача поиска (кандидаты) сохраняется");
        JsonDocument.Parse(text).RootElement.TryGetProperty("warning", out _)
            .Should().BeFalse("ответ без ложной подсказки задать вердикт");
        VerdictEntries(epicId, searchId).Should().BeEmpty();
    }

    [Fact]
    public void RouteDone_ВнутреннийUpdateНеЗаписываетВердиктПоиска()
    {
        // Внутренний путь закрытия (тот же вход TaskManager.Update, что зовут TaskBridge и
        // внутренние закрытия маршрута) — отказ один на все двери.
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Фича route " + Guid.NewGuid().ToString("N")[..6], Role: TaskRoles.Feature));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test", Scope = "global",
            Stages =
            [
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка" },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true, After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
            ],
            ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var step = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Шаг S1", FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "S1", Lane: "back"))!;
        Tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Поиск", FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "search", ReviewOf: [step.Id]))!;

        var ex = Record.Exception(() => Tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                Verdict = TaskVerdicts.Accepted, VerifiedAt = DateTime.UtcNow, Notes = "внутренний путь",
            })));
        ex.Should().BeOfType<InvalidOperationException>();
        Tasks.GetById(search.Id)!.Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");

        var closed = Tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "кандидаты"));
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
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true, After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
            ],
            ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var step = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Шаг S1", FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "S1", Lane: "back"))!;
        Tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        // Рождение закрытым с вердиктом-суждением — отказ ДО вставки: карточка не создаётся.
        var ex = Record.Exception(() => Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Поиск рождённым закрытым", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: "search", ReviewOf: [step.Id], Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                Verdict = TaskVerdicts.Accepted, VerifiedAt = DateTime.UtcNow,
            })));
        ex.Should().BeOfType<InvalidOperationException>();

        var born = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            "Поиск рождённым закрытым", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: "search", ReviewOf: [step.Id], Status: TaskItemStatus.Done))!;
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
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true, After = ["step"] },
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
        // Отказ поиска его НЕ трогает: withdrawn — административное снятие, не суждение.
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