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

// S-AP (пункт 4, A9): REST-дверь POST api/tasks/{id}/stage-decision — единственный
// HTTP-путь решения по результату этапа. Единственный писатель решения — человек:
// - не-владелец проекта → 403 feature_owner_only (FeatureOwnerGate.IsOwnerOf);
// - устаревшая версия → 409 stale_version (CAS внутри DecideStageResult);
// - returned без комментария → 400 (валидация DecideStageResult);
// - владелец, текущая версия → 200, решение записано.
// Сервисный токен отклоняется (решение принимает человек). MCP-инструмента нет — поля
// решения в tasks_update/tasks_complete не несутся (см. reflection-тест в Tasks.Tests).
//
// Мутация «убрать FeatureOwnerGate» красит НеВладелец_403; «убрать проверку версии» —
// СтараяВерсия_409; «принять пустой комментарий» — ВозвратБезКомментария_400.
[Trait("Category", "Host")]
public class StageDecisionRestDoorTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public StageDecisionRestDoorTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    // Эпик с маршрутом (plan, явный Approval=true) и артефакт, завершающийся ДО решения:
    // plan-задача режима task, доведённая до Done общим переходом (ApplyStageResultVersion →
    // pending при явном Approval). Штабной артефакт (RecordStaffPlan) рождается approved и
    // для проверки двери REST-решения не годится: DecideStageResult принимает только pending.
    private TaskItem PendingPlanArtifact()
    {
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, CreatedByHuman: false));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-door",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Approval = true },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        var task = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan"));
        Tasks.Update(task.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        return Tasks.GetById(task.Id)!;
    }

    [Fact]
    public async Task Владелец_ТекущаяВерсия_200_РешениеЗаписано()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        Tasks.GetById(artifact.Id)!.StageDecision!.By.Should().Be(OwnerId);
    }

    [Fact]
    public async Task НеВладелец_403()
    {
        var artifact = PendingPlanArtifact();
        var second = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
        var resp = await second.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("code").GetString().Should().Be(FeatureOwnerGate.ErrorCode);
        // Решение чужого актора не записано.
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
    }

    [Fact]
    public async Task СтараяВерсия_409()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 999, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("code").GetString().Should().Be("stale_version");
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
    }

    [Fact]
    public async Task ВозвратБезКомментария_400()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "returned" });
        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
    }

    [Fact]
    public async Task ВозвратСКомментарием_200_ЗадачаВРаботе()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "returned", comment = "переделать план" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var after = Tasks.GetById(artifact.Id)!;
        after.StageDecision!.State.Should().Be(StageDecisionStates.Returned);
        after.Status.Should().Be(TaskItemStatus.InProgress);
    }

    // === SA1: поле продолжения в ответе двери ===
    //
    // Фича БЕЗ штаба (у артефакта нет SourceSessionId и штабов по FeatureId нет):
    // continuation=none/no_staff — один ход в ключевой чат делает SA2. Поля task/outcome
    // прежние. Мутация «убрать вычисление continuation из ответа» красит оба теста.
    [Fact]
    public async Task Soglasovanie_PlanArtefaktBezShtaba_ContinuationNoneNoStaff()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "approved" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("outcome").GetString().Should().Be("applied");
        body.GetProperty("continuation").GetString().Should().Be("none");
        body.GetProperty("continuationReason").GetString().Should().Be("no_staff");
        Tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
    }

    // Возврат на доработку — продолжение не задумывалось: none без причины.
    [Fact]
    public async Task ВозвратРешения_ContinuationNone()
    {
        var artifact = PendingPlanArtifact();
        var resp = await _client.PostAsJsonAsync($"/api/tasks/{artifact.Id}/stage-decision",
            new { version = 1, decision = "returned", comment = "переделать план" });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("outcome").GetString().Should().Be("applied");
        body.GetProperty("continuation").GetString().Should().Be("none");
        body.GetProperty("continuationReason").ValueKind
            .Should().Be(JsonValueKind.Null, "у none без plan-контекста причины нет");
    }
}