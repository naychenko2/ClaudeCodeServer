using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// В2-W1 (Major 1, вердикт R-В2-W1): инвариант «не будить, если у ключевого чата есть очередь»
// на БОЕВОМ пути. Раньше он держался только на подменённом справочнике (FakeSessions в
// FeatureWatchServiceTests): боевой SessionDirectoryAdapter не переопределял HasPendingMessage
// и получал DIM-заглушку «false» — проверка на боевом пути отсутствовала. Здесь справочник —
// боевой SessionDirectoryAdapter поверх настоящего SessionManager, очередь — настоящая
// (SessionManager.GetPending). Контроль (очередь пуста → 1 карточка) доказывает, что тест не
// проходит впустую: тот же сетап без сообщения в очереди будит.
public sealed class FeatureWatchLiveQueueTests : SessionManagerTestBase
{
    private sealed class RecordingSender : IKeyChatCardSender
    {
        public List<(string SessionId, string Text)> Sent { get; } = [];
        public Task<bool> TrySendAsync(string sessionId, string text)
        {
            Sent.Add((sessionId, text));
            return Task.FromResult(true);
        }
    }

    // Сторож с боевым справочником сессий (SessionDirectoryAdapter → настоящий SessionManager).
    private (FeatureWatchService Sut, RecordingSender Sender) BuildWatch(string suffix)
    {
        var dir = Path.Combine(_tempDir, "fw_" + suffix);
        Directory.CreateDirectory(dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
            })
            .Build();
        var sender = new RecordingSender();
        var sut = new FeatureWatchService(_taskStore,
            new FeatureJournalStore(Path.Combine(dir, "journal")),
            new ServiceCollection().BuildServiceProvider(),
            config,
            NullLogger<FeatureWatchService>.Instance)
        {
            Sender = sender,
            Sessions = new SessionDirectoryAdapter(_sut),
            States = new FeatureWatchStateStore(dir),
        };
        return (sut, sender);
    }

    // Ключевой чат фичи: проект + сессия (Active, простой 60 мин > Idle 30) + эпик с
    // ExecutorLaunchedBySessionId = сессия и todo-шагом. Возвращает сессию.
    private async Task<Session> MkKeyChatAsync(string suffix)
    {
        var dir = MkProjectDir("fw_" + suffix);
        var project = _projectManager.Create("FW-" + suffix, dir, TestUserId, TestUsername);
        var session = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        session.Status = SessionStatus.Active;
        session.UpdatedAt = DateTime.UtcNow.AddMinutes(-60);

        var epic = _taskStore.Create(null, TestUserId,
            new CreateTaskRequest("Фича " + suffix, Role: TaskRoles.Feature));
        epic.ExecutorLaunchedBySessionId = session.Id;

        var step = _taskStore.Create(null, TestUserId, new CreateTaskRequest("Шаг S1"));
        step.FeatureId = epic.Id;
        step.Role = TaskRoles.Step;
        step.StepRef = "S1";
        step.Order = 1;
        return session;
    }

    // Контроль: очередь пуста — сторож будит (1 карточка). Доказывает, что сетап в принципе
    // доходит до отправки, и тест с очередью ниже не проходит впустую.
    [Fact]
    public async Task БоевойАдаптер_ОчередьПуста_КарточкаЕсть()
    {
        await MkKeyChatAsync("control");
        var (sut, sender) = BuildWatch("control");

        await sut.TickAsync(DateTime.UtcNow);

        sender.Sent.Should().ContainSingle("очередь пуста — сторож будит оркестратора");
    }

    // Major 1: у ключевого чата есть сообщение в очереди — сторож НЕ будит (0 карточек).
    // Очередь — настоящая (Entry.Pending через EnqueueUser), адаптер — боевой.
    [Fact]
    public async Task БоевойАдаптер_ОчередьНеПуста_КарточекНет()
    {
        var session = await MkKeyChatAsync("queued");
        // Белое ящик (паттерн базы): сообщение встало в очередь, пока чат был занят.
        EnqueueUser(GetEntry(session.Id), "сообщение в очереди");
        _sut.GetPending(session.Id).Should().ContainSingle();
        new SessionDirectoryAdapter(_sut).HasPendingMessage(session.Id).Should().BeTrue(
            "боевой адаптер видит очередь через SessionManager.GetPending");

        var (sut, sender) = BuildWatch("queued");
        await sut.TickAsync(DateTime.UtcNow);

        sender.Sent.Should().BeEmpty("у ключевого чата есть очередь — её доставит сама очередь");
    }
}