using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Единый читатель стадии штаба (ADR-043 §2, шаг C1a): легаси-фолбэк на сохранённый Stage,
// проекция от фактической фазы (Phase), теневое сравнение с логом и счётчиком расхождения
// и запись Phase под локом записи сессии (гонка двух одновременных смен).
//
// Швы (ITeamHistoryStore/ITeamRunState) — настоящие: internal-интерфейсы Moq не проксирует
// (нет InternalsVisibleTo("DynamicProxyGenAssembly2")), а конвенция вертикали Team —
// настоящий SessionManager (как в TeamWaveServiceTests/TeamBlockerResolveTests). Легаси-тест
// проверяет «швы не тронуты» подменой их null: любой вызов дал бы NRE.
public class TeamStageReaderTests : IClassFixture<TeamStageReaderTests.Fixture>
{
    private readonly Fixture _fx;

    public TeamStageReaderTests(Fixture fx) => _fx = fx;

    // === Легаси-фолбэк: FeatureId == null → сохранённый Stage ===

    [Fact]
    public void Легаси_БезФичи_ЧитаетСохранённыйStage()
    {
        var team = new SessionTeamImplement { FeatureId = null, Stage = TeamImplementStage.Wave };
        // Швы — null: легаси-ветка обязана вернуть Stage, не трогая ни карточки, ни
        // планирование, ни задачи (любой вызов — NRE, тест покраснел бы).
        TeamStageReader.Read("chat-1", team, null!, null!, null, NullLogger.Instance)
            .Should().Be(TeamImplementStage.Wave);
    }

    // === Штаб-фича: стадия — проекция от фактической фазы ===

    [Fact]
    public async Task ШтабФича_ФазаИнтервьюСтаршеСохранённойСтадии()
    {
        // Записан Stage=Wave (старая машина), но Phase=Interview: читатель отдаёт
        // проекцию (правило 2 — интервью), а не сохранённую стадию. Phase — источник правды.
        var session = await MakeTeamAsync("interview", "feat-1",
            TeamImplementStage.Wave, TeamImplementPhase.Interview);

        var stage = TeamStageReader.Read(session.Id, session.TeamImplement!,
            (ITeamHistoryStore)_fx.Sessions, (ITeamRunState)_fx.Sessions, null, NullLogger.Instance);

        stage.Should().Be(TeamImplementStage.Interview);
    }

    [Fact]
    public async Task ШтабФича_РешающаяКарточкаСтаршеФазы()
    {
        // Открытая карточка Blocker при Phase=None: правило 1 (ждёт решения) старше остальных.
        // Карточка публикуется настоящим швом: у сессии задан ClaudeSessionId, поэтому карточка
        // ложится в историю на диске и синхронный читатель её видит.
        var session = await MakeTeamAsync("card", "feat-1",
            TeamImplementStage.Planning, TeamImplementPhase.None, resumeSessionId: "csid-card");
        await ((ITeamHistoryStore)_fx.Sessions).PublishTeamEscalationAsync(session.Id,
            new TeamEscalation { Kind = TeamEscalationKind.Blocker, Title = "Блокер" });

        var stage = TeamStageReader.Read(session.Id, session.TeamImplement!,
            (ITeamHistoryStore)_fx.Sessions, (ITeamRunState)_fx.Sessions, null, NullLogger.Instance);

        stage.Should().Be(TeamImplementStage.AwaitingDecision);
    }

    [Fact]
    public async Task ШтабФича_ПланированиеВПолёте_ПроекцияPlanning()
    {
        // Планирование в полёте (шв ITeamRunState), Phase=None, карточек нет: правило 3 —
        // Planning. Записан Stage=Wave — проекция обязана победить сохранённую стадию.
        var session = await MakeTeamAsync("planning", "feat-1",
            TeamImplementStage.Wave, TeamImplementPhase.None);
        ((ITeamRunState)_fx.Sessions).SetPlanningInFlight(session.Id, true);

        var stage = TeamStageReader.Read(session.Id, session.TeamImplement!,
            (ITeamHistoryStore)_fx.Sessions, (ITeamRunState)_fx.Sessions, null, NullLogger.Instance);

        stage.Should().Be(TeamImplementStage.Planning);
    }

    [Fact]
    public async Task ШтабФича_НезакрытаяЗадачаФичи_Волна()
    {
        // Step-задача чата-штаба не Done: правило 5 — волна. Задача создаётся в настоящем
        // TaskManager с SourceSessionId — покрыта проводка задач читателя (не null-ветка).
        var session = await MakeTeamAsync("wave", "feat-1",
            TeamImplementStage.Planning, TeamImplementPhase.None);
        var dir = Path.Combine(Path.GetTempPath(), "team_stage_reader_tasks_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(dir, "tasks.json"),
                    // Синхронная запись стора: без фонового таймера, чистый тест.
                    ["Tasks:SaveDebounceMs"] = "0",
                })
                .Build();
            var tasks = new TaskManager(config);
            // Step требует живой эпика (ValidateFeatureFields): сначала epic, потом step.
            var epic = tasks.Create(null, "user-1", new CreateTaskRequest(
                Title: "фича", Role: TaskRoles.Feature));
            tasks.Create(null, "user-1", new CreateTaskRequest(
                Title: "шаг волны", FeatureId: epic.Id, SourceSessionId: session.Id,
                Role: TaskRoles.Step, Status: TaskItemStatus.Todo));

            var stage = TeamStageReader.Read(session.Id, session.TeamImplement!,
                (ITeamHistoryStore)_fx.Sessions, (ITeamRunState)_fx.Sessions, tasks, NullLogger.Instance);

            stage.Should().Be(TeamImplementStage.Wave);
        }
        finally
        {
            TestFs.DeleteDirectoryResilient(dir);
        }
    }

    // === Теневое сравнение: счётчик расхождения ===

    [Fact]
    public async Task СовпадениеПроекцииСоСтадией_СчётчикРасхожденияНоль()
    {
        // Согласованная фикстура: Phase=None, карточек нет, планирования нет, задач нет —
        // проекция Idle, записанная стадия тоже Idle. Расхождения нет.
        var session = await MakeTeamAsync("agree", "feat-1",
            TeamImplementStage.Idle, TeamImplementPhase.None);

        var stage = TeamStageReader.Read(session.Id, session.TeamImplement!,
            (ITeamHistoryStore)_fx.Sessions, (ITeamRunState)_fx.Sessions, null, NullLogger.Instance);

        stage.Should().Be(TeamImplementStage.Idle);
        TeamStageReader.DivergenceCount(session.Id).Should().Be(0);
    }

    [Fact]
    public async Task РасхождениеПроекцииСоСтадией_ЛогируетсяИСчитается()
    {
        // Phase=None, задач нет — проекция Idle, а записана Stage=Wave: расхождение.
        var session = await MakeTeamAsync("diverge", "feat-1",
            TeamImplementStage.Wave, TeamImplementPhase.None);
        var log = new CollectingLogger();

        var stage = TeamStageReader.Read(session.Id, session.TeamImplement!,
            (ITeamHistoryStore)_fx.Sessions, (ITeamRunState)_fx.Sessions, null, log);

        stage.Should().Be(TeamImplementStage.Idle);
        TeamStageReader.DivergenceCount(session.Id).Should().Be(1);
        log.Lines.Should().ContainSingle().Which.Should().Contain("расхождение");
    }

    // === Гонка: Phase под локом записи сессии ===

    [Fact]
    public async Task ПараллельныеСменыФазы_БезПотери()
    {
        var session = await MakeTeamAsync("phase-race", null,
            TeamImplementStage.Planning, TeamImplementPhase.None);
        var state = GetTeamStateService(_fx.Sessions);

        var inTransaction = new ManualResetEventSlim(false);
        // Смена A: длинная транзакция под локом — имитация параллельной записи штаба
        // (точки записи Stage). Ставит фазу Interview.
        var a = Task.Run(() => state.WithTeamState(session.Id, t =>
        {
            inTransaction.Set();
            Thread.Sleep(200);
            t.Phase = TeamImplementPhase.Interview;
            return true;
        }));
        // A точно внутри лока (таймаут — страховка от зависания, если транзакция не
        // стартовала: тогда тест падает здесь, а не висит в CI вечно).
        inTransaction.Wait(TimeSpan.FromSeconds(5)).Should().BeTrue();
        // Смена B: SetPhase — обязана дождаться лока A, и её запись не потеряется.
        var b = Task.Run(() => state.SetPhase(session.Id, TeamImplementPhase.Confirming));
        var aApplied = await a;
        var bApplied = await b;

        aApplied.Should().BeTrue();
        bApplied.Should().BeTrue();
        // С локом: B ждёт A и пишет последней — итоговая фаза Confirming (обе смены
        // применены, запись B не потеряна).
        // Мутация «писать Phase без лока»: B пишет Confirming сразу, пока A спит,
        // и A перезатирает — запись B потеряна, итоговая фаза Interview.
        _fx.Sessions.GetById(session.Id)!.TeamImplement!.Phase
            .Should().Be(TeamImplementPhase.Confirming);
    }

    // Чат-штаб с привязанным состоянием режима. Состояние прикрепляется ВРУЧНУЮ: тесты
    // проверяют читатель и лок записи, а не flow включения (SetTeamImplementAsync тащит
    // гарды и старт фичи — здесь не нужны).
    private async Task<Session> MakeTeamAsync(string name, string? featureId,
        TeamImplementStage stage, TeamImplementPhase phase, string? resumeSessionId = null)
    {
        var created = await _fx.Sessions.CreateAsync(_fx.Project.Id, ClaudeMode.Auto,
            resumeSessionId: resumeSessionId);
        var session = _fx.Sessions.GetById(created.Id)!;
        session.TeamImplement = new SessionTeamImplement
        {
            FeatureId = featureId,
            Stage = stage,
            Phase = phase,
        };
        return session;
    }

    // Доступ к приватному полю _teamState фасада (white-box, паттерн TeamWaveServiceTests):
    // TeamStateService создаётся в конструкторе SessionManager и в DI не регистрируется.
    private static TeamStateService GetTeamStateService(SessionManager sessions) =>
        (TeamStateService)typeof(SessionManager)
            .GetField("_teamState", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(sessions)!;

    public sealed class Fixture : IDisposable
    {
        public readonly string Dir;
        public readonly SessionManager Sessions;
        public readonly ProjectManager Projects;
        public readonly Project Project;
        private readonly SessionCoreTestHost _host;

        public Fixture()
        {
            Dir = Path.Combine(Path.GetTempPath(), "team_stage_reader_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Dir);
            _host = SessionCoreTestHost.Build(Dir);
            Sessions = _host.Manager;
            Projects = _host.Services.GetRequiredService<ProjectManager>();
            // Корень проекта должен существовать до Create (как в TeamWaveServiceTests.MakeStabAsync).
            var projDir = Path.Combine(Dir, "proj");
            Directory.CreateDirectory(projDir);
            Project = Projects.Create("штаб-читатель", projDir, "user-1", "tester");
        }

        public void Dispose()
        {
            Sessions.KillAllProcesses();
            _host.Dispose();
            TestFs.DeleteDirectoryResilient(Dir);
            GC.SuppressFinalize(this);
        }
    }

    private sealed class CollectingLogger : ILogger
    {
        public List<string> Lines { get; } = [];

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (Lines) Lines.Add(formatter(state, exception));
        }
    }
}