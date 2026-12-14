using System.Net;
using System.Net.Http.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// P2-4 (критерий c2): REST POST api/tasks — та же точка TaskManager.Create, что и MCP
// tasks_create. Публичная дверь не несёт флаг единственного писателя (staffPlanWriter),
// поэтому создание plan-задачи у штаб-фичи (маршрут builtin-team) отклоняется гейтом
// ValidateFeatureFields — 400, карточка в стор не попадает.
//
// Мутация «убрать гейт» красит этот тест: POST получает 200 вместо 400.
[Trait("Category", "Host")]
public class StaffPlanRestDoorTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public StaffPlanRestDoorTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    [Fact]
    public async Task Rest_СоздатьPlanУШтабной_400()
    {
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, CreatedByHuman: false));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "builtin-team",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Executor = WorkflowStageExecutors.Staff },
                new RouteStage { Id = "step", Role = TaskRoles.Step, After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);

        var resp = await _client.PostAsJsonAsync("/api/tasks", new
        {
            title = "план через REST",
            featureId = epic.Id,
            role = "plan",
        });

        resp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        Tasks.GetAll().Should().NotContain(
            t => t.Role == TaskRoles.Plan && t.FeatureId == epic.Id,
            "гейт отказывает до вставки в стор");
    }
}