using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// HarnessAuthRotationTests — D15-H6W (блокер вердикта C-H6W кандидат 9): ротация
// авторизации живого пилотного процесса. Продуктовая идиома — AuthVersion в отпечатке
// запуска (ClaudeSession.cs:1838-1840): адаптер держит отпечаток запечённых MCP-записей
// (OpenCodeSession.LaunchSnapshotStale — отпечаток HarnessSeriesMcp.AuthFingerprint,
// адаптерная сторона — HarnessSeriesTests в Llm.Tests), а хост
// (TurnProcessHost.EnsureProcessCoreAsync) до переиспользования помечает адаптер
// устаревшим и пересоздаёт его с новым снимком запуска — иначе истёкший baked-токен
// (OAuth-заголовок реестра, сервисный JWT 7 сут) оставил бы живой процесс с 401
// от MCP-вызовов до конца его жизни. Под живым ходом хост НЕ подменяет: прогон
// доживает на своём снимке, сверка — на следующем ходу.
public sealed class HarnessAuthRotationTests : SessionManagerTestBase
{
    private SessionEntry EntryOf(string sessionId) => (SessionEntry)GetEntry(sessionId);

    private TurnProcessHost ProcessHost => (TurnProcessHost)OwnerOf("RestoreSteerCoreAsync");

    private Mock<ILlmSessionAdapter> MkAdapter(Session session, bool snapshotStale,
        bool liveTurn = false, bool queuedTurn = false)
    {
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(p => p.Info).Returns(session);
        adapter.SetupGet(p => p.LaunchSnapshotStale).Returns(snapshotStale);
        adapter.SetupGet(p => p.HasLiveTurn).Returns(liveTurn);
        adapter.SetupGet(p => p.HasQueuedTurn).Returns(queuedTurn);
        adapter.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
        adapter.Setup(p => p.DisposeAsync()).Returns(ValueTask.CompletedTask);
        return adapter;
    }

    private Mock<ILlmSessionAdapterFactory> FactoryReturning(ILlmSessionAdapter adapter)
    {
        var factory = new Mock<ILlmSessionAdapterFactory>();
        factory.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Returns(adapter);
        return factory;
    }

    // Ротация замечена (LaunchSnapshotStale), живого хода нет: адаптер НЕ переиспользуется —
    // убирается и пересоздаётся с новым снимком запуска (новый конфиг получит новые заголовки
    // — содержимое конфига доказывает HarnessSeriesTests.РотацияТокенаСнимокУстаревает…).
    [Fact]
    public async Task РотацияСнимкаАдаптерНеПереиспользуетсяIPересоздаётся()
    {
        var (session, _) = await MkRunningTurnAsync("rot-recreate");
        var entry = EntryOf(session.Id);
        var stale = MkAdapter(session, snapshotStale: true);
        SetProcess(entry, stale.Object);
        var fresh = MkAdapter(session, snapshotStale: false);
        SetPrivateField(ProcessHost, "_adapters", FactoryReturning(fresh.Object).Object);

        await ProcessHost.EnsureProcessAsync(session.Id, entry);

        stale.Verify(p => p.DisposeAsync(), Times.Once,
            "устаревший адаптер убран (дерево scope'а погашено, токен отозван)");
        entry.Process.Should().BeSameAs(fresh.Object,
            "адаптер пересоздан с новым снимком запуска");
        fresh.Verify(p => p.StartAsync(), Times.Once);
    }

    // Без ротации: тёплый адаптер переиспользуется — ни уборки, ни нового создания
    // (тёплый процесс не ломаем).
    [Fact]
    public async Task БезРотации_ТёплыйАдаптерПереиспользуется()
    {
        var (session, _) = await MkRunningTurnAsync("rot-warm");
        var entry = EntryOf(session.Id);
        var warm = MkAdapter(session, snapshotStale: false);
        SetProcess(entry, warm.Object);
        var factory = FactoryReturning(MkAdapter(session, snapshotStale: false).Object);
        SetPrivateField(ProcessHost, "_adapters", factory.Object);

        await ProcessHost.EnsureProcessAsync(session.Id, entry);

        entry.Process.Should().BeSameAs(warm.Object, "без ротации тёплый процесс не тревожится");
        warm.Verify(p => p.DisposeAsync(), Times.Never);
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never,
            "переиспользование — новый адаптер не создаётся");
    }

    // Ротация под живым ходом: прогон доживает на своём снимке — подмены нет
    // (сверка на следующем ходу: ход завершится, HasLiveTurn сняется).
    [Fact]
    public async Task РотацияПодЖивымХодом_ПрогонНеПодменяется()
    {
        var (session, _) = await MkRunningTurnAsync("rot-live");
        var entry = EntryOf(session.Id);
        var live = MkAdapter(session, snapshotStale: true, liveTurn: true);
        SetProcess(entry, live.Object);
        var factory = FactoryReturning(MkAdapter(session, snapshotStale: false).Object);
        SetPrivateField(ProcessHost, "_adapters", factory.Object);

        await ProcessHost.EnsureProcessAsync(session.Id, entry);

        entry.Process.Should().BeSameAs(live.Object,
            "под живым ходом прогон доживает на своём снимке — подмена со следующего хода");
        live.Verify(p => p.DisposeAsync(), Times.Never);
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
    }

    // Ротация под ОЧЕРЕДЬЮ следующего хода (HasQueuedTurn — ветка TurnProcessHost.cs:194
    // !pilot.HasQueuedTurn, минор C-D15-H6W #6): прогон в очереди доживает на своём
    // снимке — уборка адаптера оборвала бы уже принятый движком ход-ожидание;
    // подмена — на следующем ходу (после доставки очереди).
    [Fact]
    public async Task РотацияПодОчередьюХода_ПрогонНеПодменяется()
    {
        var (session, _) = await MkRunningTurnAsync("rot-queued");
        var entry = EntryOf(session.Id);
        var queued = MkAdapter(session, snapshotStale: true, queuedTurn: true);
        SetProcess(entry, queued.Object);
        var factory = FactoryReturning(MkAdapter(session, snapshotStale: false).Object);
        SetPrivateField(ProcessHost, "_adapters", factory.Object);

        await ProcessHost.EnsureProcessAsync(session.Id, entry);

        entry.Process.Should().BeSameAs(queued.Object,
            "под очередью хода прогон доживает на своём снимке — подмена со следующего хода");
        queued.Verify(p => p.DisposeAsync(), Times.Never);
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
    }
}
