using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// ADR-043 I2 (шаг C2C3): один будильник на фичу. Ключевой чат фичи в waiting по маркеру
// <waiting>: WorkLoop-тик молчит (ноль директив), будильник фичи (FeatureWatchService)
// доставляет одно пробуждение по сроку (WaitingSince + Loop:WaitingTickSeconds).
// Мутация c1 «снять пропуск в TickWaitingLoopsAsync» краснит первый тест.
public class UnifiedFeatureAlarmTests : SessionManagerTestBase
{
    // Швы будильника (C2C3): настоящая реализация шва привязок поверх заглушки хоста,
    // журнал фичи для сторожа — только в контейнере этого класса.
    protected override void ConfigureTestHost(IServiceCollection services)
    {
        services.AddSingleton<ISessionDirectory>(sp => sp.GetRequiredService<SessionManager>());
        services.AddSingleton<IFeatureChatLinks>(sp =>
            new FeatureChatLinks(sp.GetRequiredService<ISessionDirectory>(), _taskStore));
        services.AddSingleton(new FeatureJournalStore(Path.Combine(_tempDir, "feature-journal")));
    }

    [Fact]
    public async Task КлючевойЧат_Waiting_НольДирективWorkLoop_ОдноПробуждение()
    {
        // Свободный чат с циклом в waiting по маркеру — точная раскладка тика ожидания.
        var session = await MkBusySessionAsync("feat-alarm-c1", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        SetProcess(entry, adapter.Object);
        var loop = _sut.GetById(session.Id)!.WorkLoop!;
        loop.Phase = "waiting";
        loop.WaitingReason = "ответа с чужой сессии";
        loop.WaitingSince = DateTime.UtcNow.AddMinutes(-10);
        loop.WaitingTicks = 0;
        session.Status = SessionStatus.Active;
        SetLoopTurnInFlight(entry, false);
        SetWaitingTickInterval(TimeSpan.Zero);
        SetMaxWaitingTicks(5);

        // Фича с этим чатом как ключевым (цепочка: epic.SourceSessionId — второе звено
        // FeatureKeyChain, у детей ExecutorLaunchedBySessionId нет).
        var epic = _taskStore.Create(null, TestUserId, new CreateTaskRequest("Фича будильника",
            Role: TaskRoles.Feature));
        epic.SourceSessionId = session.Id;

        // Будильник с подменами: Sender подставной, Sessions — настоящий справочник (_sut);
        // шов движка в пустом контейнере null — шаг 2 пропускается, путь напоминания.
        var alarm = new AlarmSender();
        var fw = new FeatureWatchService(_taskStore, new FeatureJournalStore(
                System.IO.Path.Combine(_tempDir, "feature-journal")),
            new ServiceCollection().BuildServiceProvider(),
            new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = System.IO.Path.Combine(_tempDir, "projects.json"),
                }).Build(),
            NullLogger<FeatureWatchService>.Instance)
        { Sender = alarm, Sessions = _sut };

        ClearSent();
        await fw.TickAsync(DateTime.UtcNow);
        await _sut.TickWaitingLoopsAsync();

        // I2: тик ожидания молчит на ключевом чате фичи — ноль директив.
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("ТИК ОЖИДАНИЯ")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
        loop.WaitingTicks.Should().Be(0, "тик ожидания ключевой чат фичи не тикает");

        // Будильник доставил одно пробуждение по сроку <waiting>.
        var card = alarm.Sent.Should().ContainSingle().Subject;
        card.SessionId.Should().Be(session.Id);
        card.Text.Should().Contain("ждёт по маркеру");
        card.Text.Should().Contain("ответа с чужой сессии");

        // Бюджет фичи: одно пробуждение.
        var store = new FeatureWatchStateStore(System.IO.Path.Combine(_tempDir, "feature-watch"));
        store.Load(TestUserId).WakesUsed[epic.Id].Should().Be(1);
    }

    // Подставная доставка карточек будильника (IKeyChatCardSender).
    private sealed class AlarmSender : IKeyChatCardSender
    {
        public List<(string SessionId, string Text)> Sent { get; } = [];

        public Task<bool> TrySendAsync(string sessionId, string text)
        {
            Sent.Add((sessionId, text));
            return Task.FromResult(true);
        }
    }
}
