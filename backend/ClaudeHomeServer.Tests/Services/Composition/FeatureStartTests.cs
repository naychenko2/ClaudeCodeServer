using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services.Composition;

/// <summary>
/// B1 (ADR-043 §3): старт штаба = старт фичи в текущем чате. Включение режима стартует
/// эпик в этом чате (чат-руководитель не создаётся); два одновременных включения дают
/// ОДИН эпик (замок по чату внутри старта — проигравший находит факт); повторное
/// включение поверх активного режима (M4) не стартует заново и возвращает тот же эпик.
/// </summary>
[Trait("Category", "Host")]
public class FeatureStartTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly string _projectDir;

    public FeatureStartTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _projectDir = Path.Combine(factory.TempDir, "feature_start_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();

    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();

    private ProjectManager Projects => _factory.Services.GetRequiredService<ProjectManager>();

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();

    // Проект + чат с персоной-координатором (гард B2 приёмки требует координатора)
    private async Task<(string ProjectId, string SessionId, Persona Coordinator)> ArrangeAsync()
    {
        var tag = Guid.NewGuid().ToString("N")[..8];
        var coordinator = Personas.Create(OwnerId, "Координатор-" + tag, null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var project = Projects.Create("Штаб-" + tag, _projectDir, OwnerId, TestWebApplicationFactory.TestUsername);
        var session = await Sessions.CreateAsync(project.Id, ClaudeMode.Auto, personaId: coordinator.Id);
        return (project.Id, session.Id, coordinator);
    }

    private List<TaskItem> TeamEpics(string projectId, string sessionId) =>
        Tasks.GetByProject(projectId)
            .Where(t => t.Role == TaskRoles.Feature && t.SourceSessionId == sessionId)
            .ToList();

    // c1: два одновременных включения штаба — один эпик. Замок по чату внутри старта:
    // проигравший находит уже созданный эпик и возвращает тот же id. Барьер и тест-шов
    // TestBeforeEpicCreate гарантируют, что оба потока оказались в ядре одновременно:
    // с замком второй ждёт замок (один эпик), без замка оба видят «эпика нет» —
    // мутация «снять CAS» краснеет.
    [Fact]
    public async Task ДваПараллельныхВключенияШтаба_ОдинЭпик()
    {
        var (projectId, sessionId, coordinator) = await ArrangeAsync();
        var starts = _factory.Services.GetRequiredService<FeatureStartService>();
        var barrier = new ManualResetEventSlim(false);
        Task<Session?> Run() => Task.Run(async () =>
        {
            barrier.Wait();
            return await Sessions.SetTeamImplementAsync(sessionId, true,
                coordinatorPersonaId: coordinator.Id, userId: OwnerId);
        });
        // Шов расширяет окно «проверка → запись» внутри замка (см. TestBeforeEpicCreate)
        starts.TestBeforeEpicCreate = () => Thread.Sleep(100);
        try
        {
            var first = Run();
            var second = Run();
            barrier.Set();
            var results = await Task.WhenAll(first, second);

            results.Should().OnlyContain(r => r != null, "оба включения отработали");
            TeamEpics(projectId, sessionId).Should().HaveCount(1,
                "два одновременных включения дают один эпик (замок по чату)");
            Sessions.GetById(sessionId)!.TeamImplement!.FeatureId
                .Should().Be(TeamEpics(projectId, sessionId)[0].Id);
        }
        finally
        {
            starts.TestBeforeEpicCreate = null;
        }
    }

    // Повторное включение поверх активного режима (M4) — правка настроек, а не рестарт:
    // второй эпик не создаётся, привязка фичи та же.
    [Fact]
    public async Task ПовторноеВключениеШтаба_ТотЖеЭпик()
    {
        var (projectId, sessionId, coordinator) = await ArrangeAsync();

        await Sessions.SetTeamImplementAsync(sessionId, true,
            coordinatorPersonaId: coordinator.Id, userId: OwnerId);
        var first = Sessions.GetById(sessionId)!.TeamImplement!.FeatureId;
        first.Should().NotBeNull("включение стартует фичу в текущем чате");

        await Sessions.SetTeamImplementAsync(sessionId, true,
            coordinatorPersonaId: coordinator.Id, userId: OwnerId);

        TeamEpics(projectId, sessionId).Should().HaveCount(1, "повторный старт не создаёт второй эпик");
        Sessions.GetById(sessionId)!.TeamImplement!.FeatureId.Should().Be(first);
    }
}