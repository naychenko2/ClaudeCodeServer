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

// R-P2-2 (критерий c1): REST-дверь закрытия задачи передаёт сессию-вызывающую в
// TaskManager.Update — штатный stdio-вызов (mcp/tasks-server, X-Caller-Session-Id на
// каждом вызове; ветка отката Mcp:HttpTransport=false) из ключевого чата завершает
// interview-задачу и записывает бриф. Запрос без допустимого контекста чата (нет
// заголовка — браузер, или чужая сессия) отклоняется 400, карточка цела.
// До правки TasksController.Update не прокидывал callerSessionId: переадресация
// RecordInterviewBrief отказывала «только ключевой чат фичи» даже из ключевого чата,
// и бриф не записывался ни из какого чата.
//
// Мутация «убрать callerSessionId: callerSession?.Id из вызова tasks.Update» красит
// этот тест: шаг 3 (stdio из ключевого чата) получает 400 вместо 200.
[Trait("Category", "Host")]
public class InterviewBriefRestDoorTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public InterviewBriefRestDoorTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();
    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private async Task<(string ProjectId, string SessionId)> ProjectWithSessionAsync(string name)
    {
        var dir = Directory.CreateDirectory(Path.Combine(_factory.TempDir,
            "interview_rest_" + Guid.NewGuid().ToString("N")[..8])).FullName;
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name, rootPath = dir });
        project.EnsureSuccessStatusCode();
        var projectId = JsonSerializer.Deserialize<JsonElement>(await project.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions", new { mode = "auto" });
        session.EnsureSuccessStatusCode();
        var sessionId = JsonSerializer.Deserialize<JsonElement>(await session.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        return (projectId, sessionId);
    }

    // Эпик с interview-этапом (SourceSessionId = ключевой чат — единственное звено цепочки)
    // и заведённая interview-задача: привязка к ключевому чату — предмет других тестов,
    // здесь она лишь контекст двери закрытия.
    private TaskItem EpicWithInterview(string keySessionId)
    {
        var epic = Tasks.Create(null, OwnerId, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, SourceSessionId: keySessionId, CreatedByHuman: false));
        Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "interview", Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional },
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, After = ["interview"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        return Tasks.RecordInterviewStart(epic.Id, "interview");
    }

    [Fact]
    public async Task RestДверь_StdioИзКлючевогоЧата_ПишетБриф_БезКонтекста_Отказ()
    {
        var (_, keySessionId) = await ProjectWithSessionAsync("Интервью REST");
        var interview = EpicWithInterview(keySessionId);
        interview.LinkedSessionId.Should().Be(keySessionId, "ключевой чат — единственное звено цепочки эпика");

        // 1) Без заголовка вызова (браузерный PUT) — нет допустимого контекста чата:
        //    отказ 400, карточка цела (переадресация fail-closed).
        var noHeader = await _client.PutAsJsonAsync($"/api/tasks/{interview.Id}",
            new { status = "done", resultMarkdown = "БРИФ" });
        noHeader.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        Tasks.GetById(interview.Id)!.Status.Should().Be(TaskItemStatus.InProgress);

        // 2) С заголовком чужой сессии — не ключевой чат: тот же отказ, карточка цела.
        var (_, otherSessionId) = await ProjectWithSessionAsync("Интервью REST 2");
        var foreignResp = await _client.AsCaller(otherSessionId)
            .PutAsJsonAsync($"/api/tasks/{interview.Id}", new { status = "done", resultMarkdown = "БРИФ" });
        foreignResp.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        Tasks.GetById(interview.Id)!.Status.Should().Be(TaskItemStatus.InProgress);

        // 3) Штатный stdio-вызов из ключевого чата — 200, бриф записан (версия результата).
        var ok = await _client.AsCaller(keySessionId)
            .PutAsJsonAsync($"/api/tasks/{interview.Id}", new { status = "done", resultMarkdown = "БРИФ" });
        ok.StatusCode.Should().Be(HttpStatusCode.OK);
        var written = Tasks.GetById(interview.Id)!;
        written.Status.Should().Be(TaskItemStatus.Done);
        written.ResultMarkdown.Should().Be("БРИФ");
        written.ResultVersion.Should().Be(1, "переход в Done инкрементирует версию результата этапа");
    }
}