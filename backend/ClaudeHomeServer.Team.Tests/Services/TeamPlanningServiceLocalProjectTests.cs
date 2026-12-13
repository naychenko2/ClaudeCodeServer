using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Team;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Доработка по блокеру финала карточки 650303a4: CreatePlanAsync звал cheap.RunAsync без
// признака локального проекта — текст запроса и подсказка проекта из чата локального проекта
// могли дойти до исполнителя места «План командной реализации» (шаг маршрута, админский
// оверрайд) и модели персоны-планировщика (фолбэк на claude-шаге), если те резолвятся
// в провайдера с флагом HiddenInLocalProjects. Стенд — по образцу
// CheapTextRunnerLocalProjectTests: реальный CheapTextRunner, маршрут места и фолбэк
// персоны на модели запрещённого провайдера; RecordingOneShot на запрещённой модели
// отвечает мусором вместо плана (парс обязан упасть), на остальных — валидным планом.
// Так видно ОБА исхода: в локальном проекте план собирает разрешённый шаг цепочки
// (claude-дефолт), в серверном проекте и глобальном чате мусор доходит до парсера.
public class TeamPlanningServiceLocalProjectTests : IDisposable
{
    private const string HiddenModel = "glm-5.2";
    private const string PlainModel = "other-model";
    private const string OwnerId = "user-1";
    private const string ProjectId = "project-1";

    private readonly string _tempDir;
    private readonly PersonaManager _personas;

    public TeamPlanningServiceLocalProjectTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "teamplan_local_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            })
            .Build();
        _personas = new PersonaManager(config);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
        GC.SuppressFinalize(this);
    }

    private Persona MakePersona(string name, string? role, PersonaSpecialty specialty = PersonaSpecialty.None,
        string? model = null) => _personas.Create(OwnerId, name, role, description: null, systemPrompt: null,
        model: model, effort: null, PersonaScope.Project, ProjectId, color: null, greeting: null,
        memoryEnabled: false, specialty: specialty);

    private static Session MakeSession(string? personaId, string? projectId = ProjectId,
        List<string>? executors = null, string? plannerId = null) => new()
        {
            ProjectId = projectId,
            OwnerId = OwnerId,
            PersonaId = personaId,
            TeamImplement = new SessionTeamImplement
            {
                CoordinatorPersonaId = personaId,
                PlannerPersonaId = plannerId,
                ExecutorPersonaIds = executors ?? [],
            },
        };

    // Конфиг с двумя CLI-провайдерами (образец CheapTextRunnerLocalProjectTests):
    // glm — запрещён в локальных проектах, other — как у всех. Флаг заводится через
    // реальную привязку секции LlmProviders:<key> (образец B1-тестов).
    private static Dictionary<string, string?> ProviderConfigDict() => new()
    {
        ["LlmProviders:glm:DisplayName"] = "GLM",
        ["LlmProviders:glm:ApiKey"] = "glm-key",
        ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
        ["LlmProviders:glm:HiddenInLocalProjects"] = "true",
        ["LlmProviders:glm:Models:0:Id"] = HiddenModel,
        ["LlmProviders:other:DisplayName"] = "Other",
        ["LlmProviders:other:ApiKey"] = "other-key",
        ["LlmProviders:other:AnthropicBaseUrl"] = "https://other.example.com/anthropic",
        ["LlmProviders:other:Models:0:Id"] = PlainModel,
    };

    private static IConfiguration ConfigWithProviders()
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var d = ProviderConfigDict();
        d["DataPath"] = Path.Combine(dir, "projects.json");
        return new ConfigurationBuilder().AddInMemoryCollection(d).Build();
    }

    private sealed class NullHttpFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new();
    }

    // Фейк one-shot-раннера: записывает модель каждого вызова — по ней видно, достиг
    // ли шаг запрещённого провайдера. На запрещённой модели — мусор вместо плана,
    // на остальных — валидный план с реальным исполнителем devId.
    private sealed class RecordingOneShot(string devId) : IOneShotRunner
    {
        public List<string?> Models { get; } = [];
        public string? NormalizeModel(string? model) => model;

        private string Answer(string? model) =>
            model == HiddenModel ? "это вовсе не план" : Plan();

        private string Plan() => $$"""
            {"summary":"Экспорт","subtasks":[{"title":"API","executorPersonaId":"{{devId}}","executorRationale":"бэкенд его","wave":1}]}
            """;

        public Task<string> RunAsync(string prompt, string? model = null, TimeSpan? timeout = null,
            CancellationToken ct = default, string? ownerId = null, string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult(Answer(model));
        }

        public Task<OneShotResult> RunDetailedAsync(string prompt, string? model = null,
            TimeSpan? timeout = null, CancellationToken ct = default, string? ownerId = null,
            string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult(new OneShotResult(Answer(model), null, 0));
        }
    }

    // Проект через шов IProjectManager: GetById возвращает его для любого id.
    private static IProjectManager ProjectsOf(Project? project)
    {
        var mock = new Mock<IProjectManager>();
        mock.Setup(m => m.GetById(It.IsAny<string>())).Returns(project);
        return mock.Object;
    }

    private static Project LocalProject() => new() { DeviceId = "device-1" };

    private static Project ServerProject() => new() { DeviceId = null };

    // Стенд по образцу Stand из CheapTextRunnerLocalProjectTests, но место —
    // TeamImplementPlan, и проект чата подставляется через IProjectManager.
    // routeModel null — оверрайд не ставим (сценарий фолбэка персоны-планировщика).
    private (TeamPlanningService Planner, RecordingOneShot OneShot) Stand(
        string? routeModel, Project? project, string devId)
    {
        var config = ConfigWithProviders();
        var registry = new LlmProviderRegistry(config);
        var store = new LocalActionOverridesStore(config, NullLogger<LocalActionOverridesStore>.Instance);
        if (routeModel is not null) store.Set(LocalActionCatalog.TeamImplementPlan, routeModel);
        var ollama = new OllamaClient(new NullHttpFactory(), config, NullLogger<OllamaClient>.Instance);
        var cloud = new CloudCheapClient(new NullHttpFactory(), config, registry,
            NullLogger<CloudCheapClient>.Instance);
        var router = new LocalActionRouter(ollama, store, config, NullLogger<LocalActionRouter>.Instance);
        var oneShot = new RecordingOneShot(devId);
        var availability = new LlmProviderAvailability(registry, new ClaudeSubscriptionPool(config), config);
        var cheap = new CheapTextRunner(router, ollama, cloud, oneShot,
            NullLogger<CheapTextRunner>.Instance, providers: registry, availability: availability);
        var sut = new TeamPlanningService(_personas, cheap, projects: ProjectsOf(project));
        return (sut, oneShot);
    }

    // --- маршрут места «План командной реализации» на запрещённой модели ---

    [Fact]
    public async Task CreatePlanAsync_ЛокальныйПроект_ЗапрещённыйМаршрутНеВызывается()
    {
        var coord = MakePersona("Алекс", "Тимлид");
        var dev = MakePersona("Денис", "Бэкенд");
        var (planner, oneShot) = Stand(HiddenModel, LocalProject(), dev.Id);
        var session = MakeSession(coord.Id);

        var result = await planner.CreatePlanAsync(session, OwnerId, "Экспорт в CSV", "CCS");

        // Шаг запрещённого провайдера пропущен — модель не ушла ни в один вызов
        oneShot.Models.Should().NotContain(HiddenModel);
        // План собрал разрешённый шаг цепочки (claude-дефолт): ответ разобрался в план
        result.Failure.Should().Be(TeamPlanningService.Failure.None);
        result.Plan!.Subtasks.Should().ContainSingle()
            .Which.ExecutorPersonaId.Should().Be(dev.Id);
    }

    [Fact]
    public async Task CreatePlanAsync_СерверныйПроект_МаршрутИдётКакРаньше()
    {
        var coord = MakePersona("Алекс", "Тимлид");
        var dev = MakePersona("Денис", "Бэкенд");
        var (planner, oneShot) = Stand(HiddenModel, ServerProject(), dev.Id);
        var session = MakeSession(coord.Id);

        var result = await planner.CreatePlanAsync(session, OwnerId, "Экспорт в CSV", "CCS");

        // Без признака (серверный проект) шаг маршрута идёт как раньше — модель вызван
        oneShot.Models.Should().Contain(HiddenModel);
        // и его мусор дошёл до парсера плана
        result.Plan.Should().BeNull();
    }

    // Вне проекта явный выбор исполнителей единственный путь к кандидатам —
    // и такой чат тоже не локальный проект: шаг маршрута идёт как раньше.
    [Fact]
    public async Task CreatePlanAsync_ГлобальныйЧат_МаршрутИдётКакРаньше()
    {
        var coord = MakePersona("Алекс", "Тимлид");
        var dev = MakePersona("Денис", "Бэкенд");
        var (planner, oneShot) = Stand(HiddenModel, project: null, devId: dev.Id);
        var session = MakeSession(coord.Id, projectId: null, executors: [dev.Id]);

        var result = await planner.CreatePlanAsync(session, OwnerId, "Экспорт в CSV", "CCS");

        oneShot.Models.Should().Contain(HiddenModel);
        result.Plan.Should().BeNull();
    }

    // --- модель персоны-планировщика — запрещённый провайдер (фолбэк claude-шага) ---

    // Маршрут места не тронут (дефолт), запрещённая модель приходит фолбэком от персоны-
    // планировщика: в локальном проекте claude-шаг с ней идёт дефолтной моделью CLI.
    [Fact]
    public async Task CreatePlanAsync_ЛокальныйПроект_МодельПланировщикаЗапрещённая_ДеградируетВДефолт()
    {
        var coord = MakePersona("Алекс", "Тимлид");
        var dev = MakePersona("Денис", "Бэкенд");
        MakePersona("Софья", "Продакт", PersonaSpecialty.Planner, model: HiddenModel);
        var (planner, oneShot) = Stand(routeModel: null, LocalProject(), dev.Id);
        var session = MakeSession(coord.Id);

        var result = await planner.CreatePlanAsync(session, OwnerId, "Экспорт в CSV", "CCS");

        // Запрещённая модель фолбэка деградировала в дефолт CLI — модель не ушла в вызов
        oneShot.Models.Should().NotContain(HiddenModel);
        // и план собрал дефолтный claude-шаг
        result.Failure.Should().Be(TeamPlanningService.Failure.None);
        result.Plan!.Subtasks.Should().ContainSingle()
            .Which.ExecutorPersonaId.Should().Be(dev.Id);
    }

    [Fact]
    public async Task CreatePlanAsync_СерверныйПроект_МодельПланировщикаИдётКакРаньше()
    {
        var coord = MakePersona("Алекс", "Тимлид");
        var dev = MakePersona("Денис", "Бэкенд");
        MakePersona("Софья", "Продакт", PersonaSpecialty.Planner, model: HiddenModel);
        var (planner, oneShot) = Stand(routeModel: null, ServerProject(), dev.Id);
        var session = MakeSession(coord.Id);

        var result = await planner.CreatePlanAsync(session, OwnerId, "Экспорт в CSV", "CCS");

        // Серверный проект — фолбэк персоны идёт как раньше, на модель запрещённого провайдера
        oneShot.Models.Should().Contain(HiddenModel);
        result.Plan.Should().BeNull();
    }

    // --- регресс-контроль запрета ---

    [Fact]
    public async Task CreatePlanAsync_ЛокальныйПроект_РазрешённыйПровайдерИдётКакРаньше()
    {
        var coord = MakePersona("Алекс", "Тимлид");
        var dev = MakePersona("Денис", "Бэкенд");
        var (planner, oneShot) = Stand(PlainModel, LocalProject(), dev.Id);
        var session = MakeSession(coord.Id);

        await planner.CreatePlanAsync(session, OwnerId, "Экспорт в CSV", "CCS");

        // Флаг запрещает только HiddenInLocalProjects: провайдер без флага в том же
        // локальном проекте ходит как прежде
        oneShot.Models.Should().Contain(PlainModel);
    }
}
