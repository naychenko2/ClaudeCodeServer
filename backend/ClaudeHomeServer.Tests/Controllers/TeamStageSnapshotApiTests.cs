using System.Net;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// REST-снимок чата-штаба несёт ВЫЧИСЛЕННУЮ стадию и волну (фикс fc375297, ADR-043 I5):
// GET /api/chats/{id} в узле teamImplement отдаёт stage/waveNumber/plannedWaves тем же
// путём (TeamStageReader), что и live-событие team_implement. Хранимого поля Stage нет —
// стадия считается из фазы и сырых фактов, поэтому тест волны (фаза None, стадия Wave по
// step-задачам) отсекает и наивную «сериализацию Phase как stage».
//
// Мутация-проверка: убрать в SessionJsonConverter вызов WriteTeamStage → тесты краснеют
// (GetProperty("stage") — ключ отсутствует).
[Trait("Category", "Host")]
public class TeamStageSnapshotApiTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    public TeamStageSnapshotApiTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
    }

    // Штаб-чат фичи (включённый режим, FeatureId проставлен). Возвращает id сессии.
    private async Task<string> MakeStaffChatAsync()
    {
        var users = _factory.Services.GetRequiredService<UserStore>();
        var ownerId = users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        var projects = _factory.Services.GetRequiredService<ProjectManager>();
        var personas = _factory.Services.GetRequiredService<PersonaManager>();
        var sessions = _factory.Services.GetRequiredService<SessionManager>();

        var dir = Path.Combine(_factory.TempDir, "proj_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        var project = projects.Create("stage-" + Guid.NewGuid().ToString("N")[..6], dir, ownerId,
            TestWebApplicationFactory.TestUsername);
        var coordinator = personas.Create(ownerId, "Алекс", "Тимлид", null, null, null, null,
            PersonaScope.Project, project.Id, null, null, memoryEnabled: false);

        var session = await sessions.CreateAsync(project.Id, ClaudeMode.Auto, personaId: coordinator.Id);
        await sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: ownerId);
        return session.Id;
    }

    private async Task<JsonElement> GetTeamImplementAsync(string sessionId)
    {
        var response = await _client.GetAsync($"/api/chats/{sessionId}");
        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        return body.GetProperty("teamImplement");
    }

    [Fact]
    public async Task СнимокЧата_ШтабВИнтервью_ОтдаётВычисленнуюСтадиюИВолну()
    {
        var sessionId = await MakeStaffChatAsync();
        var sessions = _factory.Services.GetRequiredService<SessionManager>();
        // Разговорная фаза — интервью (дефект fc375297: бейдж при открытии чата показывал
        // «ждёт задачу» вместо «интервью» — снимок не нёс стадию вовсе).
        ((ITeamRunState)sessions).WithTeamState(sessionId, t =>
        {
            t.Phase = TeamImplementPhase.Interview;
            return true;
        });

        var ti = await GetTeamImplementAsync(sessionId);

        // Стадия — проекция от фазы (правило 2 TeamStageProjection), не хранимое поле.
        ti.GetProperty("stage").GetString().Should().Be("interview");
        // Волна вычислена из step-задач: их нет — нули (EmptyWave читателя).
        ti.GetProperty("waveNumber").GetInt32().Should().Be(0);
        ti.GetProperty("plannedWaves").GetInt32().Should().Be(0);
    }

    [Fact]
    public async Task СнимокЧата_ШтабВВолне_СтадияИНомерВычисленыИзЗадачНеИзФазы()
    {
        var sessionId = await MakeStaffChatAsync();
        var sessions = _factory.Services.GetRequiredService<SessionManager>();
        var tasks = _factory.Services.GetRequiredService<TaskManager>();
        var users = _factory.Services.GetRequiredService<UserStore>();
        var ownerId = users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        var projectId = sessions.GetById(sessionId)!.ProjectId!;

        // Фаза вне разговора (None — штаб работает): стадия Wave обязана вычислиться из
        // step-задач (правило 5), а не из фазы — наивная сериализация Phase дала бы "none".
        ((ITeamRunState)sessions).WithTeamState(sessionId, t =>
        {
            t.Phase = TeamImplementPhase.None;
            return true;
        });
        var featureId = sessions.GetById(sessionId)!.TeamImplement!.FeatureId!;
        var taskA = tasks.Create(projectId, ownerId, new CreateTaskRequest(
            Title: "Эндпоинт экспорта",
            Role: TaskRoles.Step,
            FeatureId: featureId,
            SourceSessionId: sessionId));
        var taskB = tasks.Create(projectId, ownerId, new CreateTaskRequest(
            Title: "Кнопка «Экспорт»",
            Role: TaskRoles.Step,
            FeatureId: featureId,
            SourceSessionId: sessionId));
        tasks.GetById(taskB.Id)!.Stage = new StageSnapshot { After = [taskA.Id] };

        var ti = await GetTeamImplementAsync(sessionId);

        ti.GetProperty("stage").GetString().Should().Be("wave");
        // Волна 1 из двух (минимальный уровень среди незакрытых), плановое число — уровни графа.
        ti.GetProperty("waveNumber").GetInt32().Should().Be(1);
        ti.GetProperty("plannedWaves").GetInt32().Should().Be(2);
    }
}