using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// W2-INTAKE: путь приёма уточнения идущего хода (mid-turn steering) и шов восстановления.
// Инварианты, которые держат тесты этого файла:
//  • единственный предикат допуска живёт в TurnIntake.SendMessageCoreAsync и применяется ДО
//    потолка/разморозки/постановки в очередь; ломается ровно один гейт — уточнения нет,
//    и весь путь совпадает с прежним (очередь/исключение TurnWaiter), TrySteerAsync не зовётся;
//  • Accepted — только запись в stdin: история и live появляются ПОСЛЕ, и restore этого steerId
//    до их завершения ничего не публикует;
//  • восстановление идёт новой обычной доставкой, HistoryRecorded/LivePublished пропускают
//    только то, что уже реально сделано (историю — по HistoryRecorded, live/наблюдателя — по
//    LivePublished), а реестр занятых steerId живёт с SessionEntry, поэтому поздние вердикты
//    старого прогона не создают вторую доставку;
//  • (W3-REGRESS, дефект b585f956) дыру приёма — незаписанную историю или недоставленный live —
//    закрывает сервер сам, без слова адаптера о доставке: такая дописывающая доставка модель
//    не трогает, а поздний вызов адаптера («не доказано») поднимает её до полной replay.
public sealed class TurnIntakeSteeringTests : SessionManagerTestBase
{
    private const string SteerText = "уточнение в идущий ход";

    // Гейты матрицы: ломается РОВНО один, остальные валидны.
    public enum SteerGate
    {
        Allow, Auto, SystemDirective, Persona, Depth, Attachments, Waiting, WorkLoop,
        TeamImplement, TurnWaiter, Group, Voice, Pending, QueueFrozen, Compaction,
        Zone, ChildOwner, ChildRoute, NoProcess,
    }

    private static SessionEntry EntryAs(object entry) => (SessionEntry)entry;

    private SessionEntry EntryOf(string sessionId) => (SessionEntry)GetEntry(sessionId);

    private TurnProcessHost ProcessHost => (TurnProcessHost)OwnerOf("RestoreSteerCoreAsync");

    private object IntakeOwner => OwnerOf("SteeringAdapterFor");

    // Чат в нужном статусе с подставным адаптером: TrySteerAsync отвечает заданным исходом.
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter)>
        MkSteerChatAsync(string suffix, SessionStatus status = SessionStatus.Working,
            SteerOutcome outcome = SteerOutcome.Accepted)
    {
        var session = await MkBusySessionAsync(suffix, status);
        session.Name = "есть имя";
        var entry = EntryOf(session.Id);
        var adapter = StubAdapter(entry);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>())).ReturnsAsync(outcome);
        SetProcess(entry, adapter.Object);
        return (session, entry, adapter);
    }

    private int UserMessagesInHistory(SessionEntry entry) =>
        GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Count();

    private void AssertTrySteerNever(Mock<ILlmSessionAdapter> adapter) =>
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never);

    private void AssertModelNotCalled(Mock<ILlmSessionAdapter> adapter) =>
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never);

    // ─── Матрица гейтов: один сломанный — прежний исход, steering не зовётся ───────────

    [Theory]
    [InlineData(SteerGate.Allow)]
    [InlineData(SteerGate.Auto)]
    [InlineData(SteerGate.SystemDirective)]
    [InlineData(SteerGate.Persona)]
    [InlineData(SteerGate.Depth)]
    [InlineData(SteerGate.Attachments)]
    [InlineData(SteerGate.Waiting)]
    [InlineData(SteerGate.WorkLoop)]
    [InlineData(SteerGate.TeamImplement)]
    [InlineData(SteerGate.TurnWaiter)]
    [InlineData(SteerGate.Group)]
    [InlineData(SteerGate.Voice)]
    [InlineData(SteerGate.Pending)]
    [InlineData(SteerGate.QueueFrozen)]
    [InlineData(SteerGate.Compaction)]
    [InlineData(SteerGate.Zone)]
    [InlineData(SteerGate.ChildOwner)]
    [InlineData(SteerGate.ChildRoute)]
    [InlineData(SteerGate.NoProcess)]
    public async Task SteeringGateMatrix_OneBrokenGate_UsesPreviousOutcome(SteerGate gate)
    {
        var (session, entry, adapter) = await MkSteerChatAsync("gate-" + gate);
        var allow = true;
        var auto = false;
        var systemDirective = false;
        string? persona = null;
        var depth = 0;
        IReadOnlyList<string> paths = [];
        string? senderUserId = TestUserId;

        switch (gate)
        {
            case SteerGate.Allow:
                allow = false;
                break;
            case SteerGate.Auto:
                auto = true;
                break;
            case SteerGate.SystemDirective:
                systemDirective = true;
                break;
            case SteerGate.Persona:
                persona = "persona-x";
                break;
            case SteerGate.Depth:
                depth = 1;
                break;
            case SteerGate.Attachments:
                paths = ["/tmp/файл.txt"];
                break;
            case SteerGate.Waiting:
                session.Status = SessionStatus.Waiting;
                break;
            case SteerGate.WorkLoop:
                session.WorkLoop = new SessionWorkLoop();
                break;
            case SteerGate.TeamImplement:
                session.TeamImplement = new SessionTeamImplement();
                break;
            case SteerGate.TurnWaiter:
                entry.TurnWaiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
                break;
            case SteerGate.Group:
                session.Participants = ["один", "два"];
                break;
            case SteerGate.Voice:
                InstallLocalVoiceGate();
                session.VoiceMode = true;
                break;
            case SteerGate.Pending:
                EnqueueUser(entry, "старое сообщение");
                break;
            case SteerGate.QueueFrozen:
                SetQueueFrozen(entry, true);
                break;
            case SteerGate.Compaction:
                entry.CompactRun = entry.RunId;
                break;
            case SteerGate.Zone:
                SetPrivateField(IntakeOwner, "_settings", new SteeringSettingsProbe { ZoneRefusal = "вне зоны" });
                break;
            case SteerGate.ChildOwner:
                session.ChildSpace = "lessons";
                senderUserId = "другой-пользователь";
                break;
            case SteerGate.ChildRoute:
                session.ChildSpace = "lessons";
                SetPrivateField(IntakeOwner, "_settings", new SteeringSettingsProbe { ChildRouteRefusal = "маршрут не тот" });
                break;
            case SteerGate.NoProcess:
                entry.Process = null;
                break;
        }

        var historyBefore = UserMessagesInHistory(entry);
        var liveBefore = Sent<UserMessageMessage>().Count;

        SendUserOutcome? outcome = null;
        Exception? thrown = null;
        try
        {
            outcome = await _sut.SendMessageAsync(session.Id, SteerText, paths,
                auto: auto, systemDirective: systemDirective, senderPersonaId: persona,
                agentDepth: depth, senderUserId: senderUserId, allowMidTurnSteering: allow);
        }
        catch (Exception ex) { thrown = ex; }

        AssertTrySteerNever(adapter);

        switch (gate)
        {
            case SteerGate.TurnWaiter:
                // Слитая семантика master (дефект 583b48ae): живой ожидатель awaited-хода — занятость:
                // уточнение в awaited-ход не идёт, реплика встаёт в очередь без прерывания awaited-хода.
                outcome.Should().Be(SendUserOutcome.Queued, "живой TurnWaiter — занятость, реплика в очередь (master 583b48ae)");
                ((object?)entry.TurnWaiter).Should().NotBeNull("ожидатель жив и не разрешён");
                _sut.GetPending(session.Id).Should().ContainSingle("реплика в очереди при живом ожидателе");
                UserMessagesInHistory(entry).Should().Be(historyBefore);
                Sent<UserMessageMessage>().Should().HaveCount(liveBefore);
                AssertModelNotCalled(adapter);
                return;
            case SteerGate.Auto:
            case SteerGate.SystemDirective:
                // Прежний прямой ход: авто- и директивные подачи идут в SendDirectAsync, не в очередь.
                outcome.Should().Be(SendUserOutcome.Started);
                _sut.GetPending(session.Id).Should().BeEmpty();
                UserMessagesInHistory(entry).Should().Be(historyBefore + 1, "прежний путь пишет историю");
                Sent<UserMessageMessage>().Should().HaveCount(liveBefore + (gate == SteerGate.Auto ? 1 : 0),
                    "авто-ход шлёт live-баллон, системная директива — нет");
                return;
        }

        thrown.Should().BeNull();
        AssertModelNotCalled(adapter);
        // Waiting прежним путём прерывает ход (ждать нечего), остальные — обычная очередь.
        outcome.Should().BeOneOf([SendUserOutcome.Queued, SendUserOutcome.QueuedPreempted]);
        _sut.GetPending(session.Id).Should().HaveCount(gate == SteerGate.Pending ? 2 : 1,
            "сообщение уходит в прежнюю очередь, а не в stdin");
        UserMessagesInHistory(entry).Should().Be(historyBefore, "историю пишет только принятое уточнение");
        Sent<UserMessageMessage>().Should().HaveCount(liveBefore, "live-баллона на пути очереди нет");
    }

    // ─── Адаптер отказал: прежняя очередь, без истории/live/Started ─────────────────

    [Theory]
    [InlineData(SteerOutcome.Unsupported)]
    [InlineData(SteerOutcome.TurnEnded)]
    [InlineData(SteerOutcome.WriteFailed)]
    public async Task SteeringAdapterDeclines_FallsBackToPreviousQueue(SteerOutcome decline)
    {
        var (session, entry, adapter) = await MkSteerChatAsync("decline-" + decline, outcome: decline);
        var historyBefore = UserMessagesInHistory(entry);

        SendUserOutcome? declined = null;
        var act = async () => { declined = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true); };
        await act.Should().NotThrowAsync("исключение из хаба не улетает");
        declined.Should().BeOneOf([SendUserOutcome.Queued, SendUserOutcome.QueuedPreempted],
            "Started не возвращается: ход не стартовал");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once);
        AssertModelNotCalled(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle()
            .Which.Kind.Should().Be(PendingKind.User);
        UserMessagesInHistory(entry).Should().Be(historyBefore, "история на отказе адаптера не пишется");
        Sent<UserMessageMessage>().Should().BeEmpty("live-баллона на отказе нет");
    }

    // ─── Компакция: устаревшая метка допускает, активная — нет ──────────────────────

    [Fact]
    public async Task SteeringCompaction_StaleAllowed_ActiveRejected()
    {
        // Stale: CompactRun != RunId — ход не сворачивается, уточнение допускается.
        var (staleSession, staleEntry, staleAdapter) = await MkSteerChatAsync("compact-stale");
        staleEntry.RunId = 5;
        staleEntry.CompactRun = 4;

        var started = await _sut.SendMessageAsync(staleSession.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        started.Should().Be(SendUserOutcome.Started);
        staleAdapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once);
        _sut.GetPending(staleSession.Id).Should().BeEmpty();

        // Active: CompactRun == RunId != 0 — идёт свёртывание, уточнения нет.
        var (activeSession, activeEntry, activeAdapter) = await MkSteerChatAsync("compact-active");
        activeEntry.RunId = 5;
        activeEntry.CompactRun = 5;

        var queued = await _sut.SendMessageAsync(activeSession.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        queued.Should().BeOneOf(SendUserOutcome.Queued, SendUserOutcome.QueuedPreempted);
        AssertTrySteerNever(activeAdapter);
        _sut.GetPending(activeSession.Id).Should().ContainSingle();
    }

    // ─── Ранний restore ждёт IntakeCompleted: история и live блокированы ────────────

    [Fact]
    public async Task EarlyRestore_WaitsForHistoryAndLive()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("early-restore");
        var barrier = new BarrierHistory(SteerConfig());
        SwapHistory(barrier);
        var liveGate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _broadcaster.Gate = _ => liveGate.Task;

        var send = _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);

        // Приём дошёл до записи истории и завис на ней — steerId уже заведён.
        await barrier.SaveEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var steerId = entry.SteerIntakes.Keys.Should().ContainSingle().Subject;

        var restore = ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId);
        await Task.Delay(100); // restore успел пометить потребность и встать на ожидание

        // До завершения приёма restore ничего не публикует и ходов не запускает.
        _sut.GetPending(session.Id).Should().BeEmpty("ранний restore не публикует Pending");
        AssertModelNotCalled(adapter);

        barrier.Open();
        liveGate.TrySetResult(true);

        (await send).Should().Be(SendUserOutcome.Started);
        (await restore).Should().BeTrue();

        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);
        pending.HistoryRecorded.Should().BeTrue("история и снимок уже на диске к моменту IntakeCompleted");
        pending.LivePublished.Should().BeTrue("рассылка прошла после открытия гейта — live доставлен");
        pending.SenderConnectionId.Should().Be("conn-1", "исходное соединение переносится в SteerRestore");
        pending.SteerId.Should().Be(steerId);
        UserMessagesInHistory(entry).Should().Be(1);
        Sent<UserMessageMessage>().Should().ContainSingle();
    }

    // ─── Сбой записи истории: сервер ставит restore сам, replay пишет сам ─────────────

    [Fact]
    public async Task RestoreFailureOfHistory_ReplayRecordsNormally()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("restore-fail");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started, "строка уже в stdin — приём состоялся без истории");
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty("live не шёл: запись истории сорвалась");

        // Дыру приёма закрывает сервер сам (W3-REGRESS): standing в очереди уже есть, слова
        // адаптера о доставке для этого не нужно.
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);
        pending.HistoryRecorded.Should().BeFalse("запись не удалась — доставка обязана записать историю сама");
        pending.LivePublished.Should().BeFalse("live не пытался: он идёт только после записанной истории");
        pending.SteerModelReplay.Should().BeFalse("о доставке ничего не известно — новый прогон модели не ставится");

        pending.SteerId.Should().NotBeNull("ключ идемпотентности носит саму запись");

        // Поздний вызов адаптера («не доказано») поднимает стоящую запись до полной replay.
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, pending.SteerId!)).Should().BeTrue();
        pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.SteerModelReplay.Should().BeTrue("доставка не доказана — текст должен модели");

        // Replay обычной доставкой: история и live появляются ровно один раз.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        UserMessagesInHistory(entry).Should().Be(1, "replay записал историю вместо сорвавшегося приёма");
        Sent<UserMessageMessage>().Should().ContainSingle("live-баллон replay ровно один");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once);
    }

    // ─── Повтор restore после dequeue — no-op ───────────────────────────────────────

    [Fact]
    public async Task RestoreDuplicate_AfterDequeue_IsNoOp()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("restore-dup");
        await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        var steerId = entry.SteerIntakes.Keys.Should().ContainSingle().Subject;

        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue();
        QueuedMessage first;
        lock (entry.PendingLock)
        {
            first = entry.Pending.Should().ContainSingle().Subject;
            entry.Pending.RemoveAt(0); // drain изъял сообщение — реестр занятых ключ не отдаёт
        }

        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId))
            .Should().BeTrue("повтор после dequeue — дедуп, а не вторая доставка");
        _sut.GetPending(session.Id).Should().BeEmpty();

        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, first);

        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once, "модель получает текст ровно один раз");
        UserMessagesInHistory(entry).Should().Be(1, "дополнительных записей истории нет");
        Sent<UserMessageMessage>().Should().ContainSingle("второго баллона нет");
    }

    // ─── Сквозной F5: started → restore → replay-drain без дублей ────────────────────

    [Fact]
    public async Task Started_RestoreDrainF5_NoDuplicate()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("f5");
        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started);
        var steerId = entry.SteerIntakes.Keys.Should().ContainSingle().Subject;

        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue();
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.HistoryRecorded.Should().BeTrue();
        pending.LivePublished.Should().BeTrue();

        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        // F5: перечитывание истории и очереди не даёт второго баллона/сообщения.
        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredUserMessage>()
            .Should().ContainSingle("одно сообщение человека в истории");
        Sent<UserMessageMessage>().Should().ContainSingle("один баллон в ленте");
        _sut.GetPending(session.Id).Should().BeEmpty();
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains(SteerText)), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once, "текст модели доставлен ровно один раз");
    }

    // ─── Формат pending.json: старый читается, SteerRestore переживает round-trip ──

    [Fact]
    public void PendingJson_OldAndSteerRestore_RoundTrip()
    {
        const string key = "steer-json";
        var path = PendingFilePath(key);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, """
            {"frozen":false,"items":[
              {"id":"1","text":"агент","senderPersonaId":null,"senderOrigin":null,"agentDepth":0,
               "enqueuedAt":"2026-11-01T00:00:00Z","silent":false,"suppressTasksExecute":false,
               "senderChatName":null,"kind":"Agent","attachedPaths":null,"mode":null,
               "staffNote":null,"senderUserId":null},
              {"id":"2","text":"человек","senderPersonaId":null,"senderOrigin":null,"agentDepth":0,
               "enqueuedAt":"2026-11-01T00:00:00Z","silent":false,"suppressTasksExecute":false,
               "senderChatName":null,"kind":"User","attachedPaths":null,"mode":null,
               "staffNote":null,"senderUserId":null},
              {"id":"3","text":"доклад","senderPersonaId":null,"senderOrigin":null,"agentDepth":0,
               "enqueuedAt":"2026-11-01T00:00:00Z","silent":false,"suppressTasksExecute":false,
               "senderChatName":null,"kind":"Report","attachedPaths":null,"mode":null,
               "staffNote":null,"senderUserId":null}]}
            """);

        var old = _historyService.LoadPending(key)!;
        old.Items.Select(i => i.Kind).Should()
            .Equal([PendingKind.Agent, PendingKind.User, PendingKind.Report],
                "старый файл без новых полей читается как раньше");
        old.Items.Should().OnlyContain(i => i.SteerId == null && !i.HistoryRecorded && !i.LivePublished);

        _historyService.SavePending(key, new PendingQueueFile(false,
        [
            new QueuedMessage("s1", "восстановление", null, null, 0, DateTime.UtcNow,
                Kind: PendingKind.SteerRestore, SteerId: "steer-42", HistoryRecorded: true,
                LivePublished: true, SenderConnectionId: "conn-42"),
            // AG-4: агентская restore-запись — имена и глубина живут в файле ровно как в памяти.
            new QueuedMessage("s2", "агентское восстановление", "persona-9", "другое-место", 1,
                DateTime.UtcNow, Kind: PendingKind.AgentSteerRestore, SenderChatName: "чат-отправитель",
                SteerId: "steer-43", HistoryRecorded: false, LivePublished: false,
                SteerModelReplay: true, IntakeTimestampMs: 1_764_000_000_000L),
        ]));

        var reloaded = _historyService.LoadPending(key)!;
        var steer = reloaded.Items[0];
        steer.Kind.Should().Be(PendingKind.SteerRestore, "новое значение enum сериализуется строкой");
        steer.SteerId.Should().Be("steer-42");
        steer.HistoryRecorded.Should().BeTrue();
        // Флаги и соединение живут в файле ровно как в памяти: после рестарта replay обязан
        // пропустить то, что уже доставлено, и исключить исходного отправителя из повторного live.
        steer.LivePublished.Should().BeTrue();
        steer.SenderConnectionId.Should().Be("conn-42");

        var agent = reloaded.Items[1];
        agent.Kind.Should().Be(PendingKind.AgentSteerRestore);
        agent.SenderPersonaId.Should().Be("persona-9");
        agent.SenderOrigin.Should().Be("другое-место");
        agent.SenderChatName.Should().Be("чат-отправитель");
        agent.AgentDepth.Should().Be(1);
        agent.SteerId.Should().Be("steer-43");
        agent.SteerModelReplay.Should().BeTrue();
        agent.IntakeTimestampMs.Should().Be(1_764_000_000_000L);
    }

    // ─── Конкурентность: два ручных уточнения — два steerId, всё по разу ───────────

    [Fact]
    public async Task TwoSimultaneousManualSteers_BothAccepted()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("two-steers");

        var first = _sut.SendMessageAsync(session.Id, "первое", [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        var second = _sut.SendMessageAsync(session.Id, "второе", [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);

        (await Task.WhenAll(first, second)).Should().OnlyContain(o => o == SendUserOutcome.Started);
        entry.SteerIntakes.Keys.Should().HaveCount(2, "каждое уточнение — свой steerId");
        entry.SteerIntakes.Keys.Distinct().Should().HaveCount(2);
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Exactly(2));
        UserMessagesInHistory(entry).Should().Be(2, "история +2");
        Sent<UserMessageMessage>().Should().HaveCount(2, "live +2");
        _sut.GetPending(session.Id).Should().BeEmpty("Pending=0: ни одно не ушло в очередь");
    }

    // ─── W6-TIMESTAMP: история и live-баллон уточнения несут одну метку приёма ───────
    // userTs снимается один раз и едет и в StoredUserMessage (история), и в
    // UserMessageMessage (лента); после F5 уточнение остаётся на своём месте с той же меткой.

    [Fact]
    public async Task SteeringAccept_HistoryAndLiveCarryOneTimestamp()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w6-ts");

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started);
        UserMessagesInHistory(entry).Should().Be(1);

        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Should().ContainSingle().Subject;
        var live = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        stored.Timestamp.Should().Be(live.Timestamp, "история и лента несут одну метку приёма");
        stored.Timestamp.Should().BeGreaterThan(0);

        // F5: перечитанная история отдаёт ту же метку и тот же порядок: уточнение осталось
        // последним сообщением ленты, как его показала живая лента.
        var reloaded = await _sut.GetHistoryAsync(session.Id);
        reloaded.OfType<StoredUserMessage>().Should().ContainSingle()
            .Which.Timestamp.Should().Be(live.Timestamp);
        reloaded.Last().Should().BeSameAs(stored, "после F5 уточнение не смещается");
    }

    // ─── Отказ постановки restore (QueueFull) — false, без исключения ───────────────

    [Fact]
    public async Task RestoreQueueFull_ReturnsFalse()
    {
        var (session, entry, _) = await MkSteerChatAsync("restore-full");
        await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        var steerId = entry.SteerIntakes.Keys.Should().ContainSingle().Subject;

        // Очередь заполняется до потолка — поставить restore некуда.
        for (var i = 0; i < PendingQueueService.MaxPendingPerSession; i++)
            EnqueueAgent(entry, "заполнение " + i);

        var act = async () => await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId);
        var ok = await act.Should().NotThrowAsync("отказ постановки возвращается значением, не исключением");
        ok.Subject.Should().BeFalse("QueueFull — отказ постановки");
    }

    // ─── Вспомогательное ────────────────────────────────────────────────────────────

    private IConfiguration SteerConfig() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        })
        .Build();

    // Подмена ChatHistoryService у роли истории (white-box): нужен барьер/сбой записи
    // ровно в том сервисе, через который идёт снимок приёма.
    private void SwapHistory(ChatHistoryService replacement)
    {
        var host = (object)ProcessHost;
        var sessionHistory = host.GetType()
            .GetField("_sessionHistory", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(host)!;
        sessionHistory.GetType()
            .GetField("_history", BindingFlags.NonPublic | BindingFlags.Instance)!
            .SetValue(sessionHistory, replacement);
    }

    // Голосовой гейт: подмена роли LocalVoiceTurn на экземпляр, который реально видит
    // место chat-voice маршрутизированным на локаль (VoiceMode=true).
    private void InstallLocalVoiceGate()
    {
        var intake = IntakeOwner;
        var ollama = new Mock<ILocalLlmClient>();
        ollama.SetupGet(o => o.Enabled).Returns(true);
        var cfg = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Ollama:Actions:chat-voice"] = "true",
            })
            .Build();
        var router = new LocalActionRouter(ollama.Object, _actionOverrides, cfg,
            NullLogger<LocalActionRouter>.Instance);
        var store = intake.GetType().GetField("_store", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(intake);
        var completion = intake.GetType().GetField("_completion", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(intake);
        SetPrivateField(intake, "_voice", new LocalVoiceTurn(router, ollama.Object, _personaManager,
            (SessionStore)store!, (TurnCompletion)completion!));
    }

    // ─── R1-2: per-turn маркер auto-хода исполнителя ─────────────────────────────────
    // Маркер — единственный per-turn признак «это обычный auto-ход исполнителя задачи».
    // Взводится только при явной причине (TaskExecutor либо продолжение после паузы/рестарта)
    // и полном наборе условий: чат задачи с TaskId, auto, не директива, глубина 0, задачи не
    // подавлены. Direct и все прочие причины доказательством исполнителя не считаются.

    [Theory]
    // Явные причины auto-хода исполнителя при остальных выполненных условиях — маркер взведён.
    [InlineData(DeliveryCause.TaskExecutor, true, false, 0, false, true, "task-1", true)]
    [InlineData(DeliveryCause.HoldResume, true, false, 0, false, true, "task-1", true)]
    [InlineData(DeliveryCause.ServerRestartResume, true, false, 0, false, true, "task-1", true)]
    // Прочие причины — маркер не взводится (Direct специально не доказательство исполнителя).
    [InlineData(DeliveryCause.Direct, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.WorkLoop, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.QueueAgent, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.QueueUser, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.Unknown, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.SubagentNudge, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.HoldCard, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.ToolCallLeakNudge, true, false, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.User, true, false, 0, false, true, "task-1", false)]
    // Прочие условия-гейты: директива, глубина, подавление задач, не-исполнительский чат.
    [InlineData(DeliveryCause.TaskExecutor, false, true, 0, false, true, "task-1", false)]
    [InlineData(DeliveryCause.TaskExecutor, true, false, 1, false, true, "task-1", false)]
    [InlineData(DeliveryCause.TaskExecutor, true, false, 0, true, true, "task-1", false)]
    [InlineData(DeliveryCause.TaskExecutor, true, false, 0, false, false, "task-1", false)]
    [InlineData(DeliveryCause.TaskExecutor, true, false, 0, false, true, null, false)]
    // Ручной ход с той же причиной — не auto-ход исполнителя вовсе.
    [InlineData(DeliveryCause.TaskExecutor, false, false, 0, false, true, "task-1", false)]
    public async Task TaskExecutorAutoTurn_ExplicitCausesOnly(DeliveryCause cause, bool auto,
        bool systemDirective, int agentDepth, bool suppressTasksExecute, bool taskExecution,
        string? taskId, bool expected)
    {
        var session = await MkFreeSessionWithStubAsync("auto-turn-explicit");
        session.TaskExecution = taskExecution;
        session.TaskId = taskId;

        await _sut.SendMessageAsync(session.Id, "ход", [], auto: auto,
            systemDirective: systemDirective, cause: cause, agentDepth: agentDepth,
            suppressTasksExecute: suppressTasksExecute);

        EntryOf(session.Id).ActiveTaskExecutorAutoTurn.Should().Be(expected,
            $"причина {cause}, auto={auto}, systemDirective={systemDirective}, depth={agentDepth}, " +
            $"suppress={suppressTasksExecute}, taskExecution={taskExecution}, taskId={taskId ?? "null"}");
    }

    [Fact]
    public async Task TaskExecutorAutoTurn_ResetOnOtherTurns()
    {
        var session = await MkFreeSessionWithStubAsync("auto-turn-reset");
        session.TaskExecution = true;
        session.TaskId = "task-reset";
        var entry = EntryOf(session.Id);

        // Первый ход — обычный auto-ход исполнителя: маркер взведён.
        await _sut.SendMessageAsync(session.Id, "ход исполнителя", [], auto: true,
            cause: DeliveryCause.TaskExecutor);
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue("первый ход — auto-ход исполнителя");

        // Второй новый ход другой природы (прямой авто-ход) обязан снять чужой маркер.
        await _sut.SendMessageAsync(session.Id, "другой авто-ход", [], auto: true,
            cause: DeliveryCause.Direct);
        entry.ActiveTaskExecutorAutoTurn.Should().BeFalse("второй ход не наследует маркер первого");

        // Продолжение после паузы — снова ход исполнителя; системная директива — нет.
        await _sut.SendMessageAsync(session.Id, "продолжение после паузы", [], auto: true,
            cause: DeliveryCause.HoldResume);
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue("продолжение после паузы — ход исполнителя");
        await _sut.SendMessageAsync(session.Id, "директива цикла", [], systemDirective: true,
            cause: DeliveryCause.WorkLoop);
        entry.ActiveTaskExecutorAutoTurn.Should().BeFalse("директива маркер не получает и чужой снимает");

        // Awaited-ход (chats_send) — всегда новый ход другого рода: маркер снимается.
        await _sut.SendMessageAsync(session.Id, "снова исполнитель", [], auto: true,
            cause: DeliveryCause.TaskExecutor);
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue("ход исполнителя перед awaited-ходом");
        session.Status = SessionStatus.Active; // свободный чат: awaited-ход стартует новым ходом
        await _sut.SendMessageAndWaitAsync(session.Id, "awaited-ход", TimeSpan.Zero, agentDepth: 1);
        entry.ActiveTaskExecutorAutoTurn.Should().BeFalse("awaited-ход никогда не auto-ход исполнителя");
        SetTurnWaiter(entry, null);
    }

    // Ранний отказ — единственное место, где сброс маркера в SendDirectAsync решает: второй
    // обычный ход (ResetOnOtherTurns) доходит до взвода и присваивает маркер заново. Здесь после
    // хода исполнителя (маркер true) приходит сообщение, которое отказывает зона ДО старта хода,
    // — и маркер обязан остаться снятым: идущего auto-хода исполнителя больше нет.
    [Fact]
    public async Task TaskExecutorAutoTurn_ResetOnEarlyRefusal_DirectPath()
    {
        var session = await MkFreeSessionWithStubAsync("auto-turn-refusal-direct");
        session.TaskExecution = true;
        session.TaskId = "task-refusal";
        var entry = EntryOf(session.Id);

        await _sut.SendMessageAsync(session.Id, "ход исполнителя", [], auto: true,
            cause: DeliveryCause.TaskExecutor);
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue("первый ход — auto-ход исполнителя");

        // Отказ зоны в SendDirectAsync — до старта хода. auto-ход доходит туда мимо очереди,
        // поэтому статус настраивать не нужно.
        SetPrivateField(IntakeOwner, "_settings", new SteeringSettingsProbe { ZoneRefusal = "вне зоны" });
        var outcome = await _sut.SendMessageAsync(session.Id, "отказ зоны", [], auto: true,
            cause: DeliveryCause.Direct);

        outcome.Should().Be(SendUserOutcome.Refused);
        entry.ActiveTaskExecutorAutoTurn.Should().BeFalse(
            "отказ не начал новый ход, а маркер прошлого хода исполнителя не должен его пережить");
    }

    // Та же семантика в awaited-ветке: отказ детского чата (ответ вызывающему, а не запись в
    // ленту) случается ДО старта хода; маркер прошлого auto-хода исполнителя снимается в начале
    // приёма на свободном чате.
    [Fact]
    public async Task TaskExecutorAutoTurn_ResetOnEarlyRefusal_AwaitedPath()
    {
        var session = await MkFreeSessionWithStubAsync("auto-turn-refusal-awaited");
        session.TaskExecution = true;
        session.TaskId = "task-refusal-awaited";
        var entry = EntryOf(session.Id);

        await _sut.SendMessageAsync(session.Id, "ход исполнителя", [], auto: true,
            cause: DeliveryCause.TaskExecutor);
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue("первый ход — auto-ход исполнителя");

        session.Status = SessionStatus.Active; // свободный чат: awaited-путь доходит до отказа
        session.ChildSpace = "lessons";        // не владелец чата — ранний ChildTurnRefusal
        var result = await _sut.SendMessageAndWaitAsync(session.Id, "отказ детского чата",
            TimeSpan.Zero, senderUserId: "другой-пользователь");

        result.Should().BeOfType<SendAndWaitResult.Refused>();
        entry.ActiveTaskExecutorAutoTurn.Should().BeFalse(
            "отказ не начал новый ход, а маркер прошлого хода исполнителя не должен его пережить");
    }

    // Маркер при занятом чате не трогается: он означает ИДУЩИЙ ход исполнителя, а сообщение в
    // занятый чат уходит в очередь и нового хода не начинает. Снять его здесь значило бы отобрать
    // у R1-3 признак, по которому решается допуск к идущему ходу.
    [Fact]
    public async Task TaskExecutorAutoTurn_KeptWhileBusy()
    {
        var session = await MkFreeSessionWithStubAsync("auto-turn-busy");
        session.TaskExecution = true;
        session.TaskId = "task-busy";
        var entry = EntryOf(session.Id);

        await _sut.SendMessageAsync(session.Id, "ход исполнителя", [], auto: true,
            cause: DeliveryCause.TaskExecutor);
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue("ход исполнителя идёт");
        session.Status.Should().Be(SessionStatus.Working);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "в занятый чат", TimeSpan.Zero,
            agentDepth: 1, mode: DeliveryMode.Queue);

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        entry.ActiveTaskExecutorAutoTurn.Should().BeTrue(
            "сообщение в очереди нового хода не начинает — признак идущего хода сохраняется");
    }

    // ─── R1-3. Узкий auto-допуск fenced-steer в доказанный ход исполнителя ─────────────

    // Тот же занятый чат, но адаптер дополнительно реализует fenced-шов. As<> обязан идти ДО
    // первого обращения к Object (Moq добавляет интерфейс только до инициализации прокси),
    // поэтому StubAdapter здесь не переиспользуется — он отдаёт Object сразу.
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter,
        Mock<ITurnFencedSteeringAdapter> Fenced)> MkFencedSteerChatAsync(string suffix)
    {
        var session = await MkBusySessionAsync(suffix, SessionStatus.Working);
        session.Name = "есть имя";
        var entry = EntryOf(session.Id);
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(false);
        adapter.SetupGet(a => a.SubmittedTurnSeq).Returns(7L);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).Returns(Task.CompletedTask);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()))
            .ReturnsAsync(SteerOutcome.Accepted);
        var fenced = adapter.As<ITurnFencedSteeringAdapter>();
        SetProcess(entry, adapter.Object);
        return (session, entry, adapter, fenced);
    }

    // Доказанный auto-ход исполнителя идёт БЕЗ awaited-ожидателя, поэтому прежний агентский
    // предикат его не пускал. Новый допуск узкий: Working + маркер auto-хода (R1-2) + флаг цели
    // + fenced-адаптер. Принятие — Steered, без нового хода, очереди, прерывания и ожидателя.
    [Fact]
    public async Task TurnIntake_TaskExecutorAutoSteer_WorkingOnNoWaiter_Steered()
    {
        var (session, entry, adapter, fenced) = await MkFencedSteerChatAsync("auto-steer-on");
        entry.ActiveTaskExecutorAutoTurn = true;
        // Номер хода — то, чем добавка привязана к ходу, раз ожидателя, который сделал бы это
        // собой, здесь нет.
        long? seenSeq = null;
        fenced.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()))
            .Callback<string, string, long>((_, _, seq) => seenSeq = seq)
            .ReturnsAsync(SteerOutcome.Accepted);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, SteerText, TimeSpan.Zero,
            agentDepth: 1, mode: DeliveryMode.Steer, senderUserId: TestUserId,
            allowTaskExecutorAutoSteer: true);

        result.Should().BeOfType<SendAndWaitResult.Steered>("auto-ход исполнителя принял уточнение");
        fenced.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()),
            Times.Once, "fenced-шов вызван ровно один раз");
        seenSeq.Should().Be(7L, "fence получил снимок номера идущего хода");
        AssertTrySteerNever(adapter); // старый двухаргументный путь не зовётся
        _sut.GetPending(session.Id).Should().BeEmpty("Pending=0: сообщение не стояло в очереди");
        adapter.Verify(a => a.Interrupt(), Times.Never, "Interrupt=0: steer не рвёт рабочий ход");
        entry.Process!.SubmittedTurnSeq.Should().Be(7L, "уточнение не начинает новый ход");
        ((object?)GetTurnWaiter(entry)).Should().BeNull("ожидатель не заводится: его не было и не появилось");
        UserMessagesInHistory(entry).Should().Be(1, "принятое уточнение записывается в историю");
        Sent<UserMessageMessage>().Should().ContainSingle("live-баллон принятого уточнения");
    }

    [Fact]
    public async Task TurnIntake_TaskExecutorAutoSteer_FlagOff_Queued()
    {
        var (session, entry, adapter, fenced) = await MkFencedSteerChatAsync("auto-steer-off");
        entry.ActiveTaskExecutorAutoTurn = true;

        var result = await _sut.SendMessageAndWaitAsync(session.Id, SteerText, TimeSpan.Zero,
            agentDepth: 1, mode: DeliveryMode.Steer, senderUserId: TestUserId,
            allowTaskExecutorAutoSteer: false);

        result.Should().BeOfType<SendAndWaitResult.Queued>("флаг цели выключен — прежняя очередь");
        fenced.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()),
            Times.Never, "без разрешения флага fence не зовётся");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent);
        adapter.Verify(a => a.Interrupt(), Times.Never, "очередь steer'а ход не рвёт");
        ((object?)GetTurnWaiter(entry)).Should().BeNull("ожидатель не заводится и здесь");
    }

    // Нет fenced-адаптера — допуск закрыт целиком: одна Agent-запись, ни fenced-, ни старый
    // двухаргументный метод не зовутся. Unsupported здесь не «попытка стира»: добавка просто
    // идёт прежней очередью.
    [Fact]
    public async Task TurnIntake_TaskExecutorAutoSteer_NoFence_Queued()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("auto-steer-nofence");
        entry.ActiveTaskExecutorAutoTurn = true;

        var result = await _sut.SendMessageAndWaitAsync(session.Id, SteerText, TimeSpan.Zero,
            agentDepth: 1, mode: DeliveryMode.Steer, senderUserId: TestUserId,
            allowTaskExecutorAutoSteer: true);

        result.Should().BeOfType<SendAndWaitResult.Queued>("без fence — Unsupported, прежняя очередь");
        AssertTrySteerNever(adapter); // счётчик старого двухаргументного пути равен 0
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent,
            "ровно одна Agent-запись");
        adapter.Verify(a => a.Interrupt(), Times.Never);
    }

    private async Task InvokePrivateAsync(string name, params object?[] args)
    {
        var result = InvokePrivate(name, args);
        if (result is Task task) await task;
    }

    // ChatHistoryService с барьером/сбоем записи: держит live и историю приёма до открытия.
    private sealed class BarrierHistory(IConfiguration config) : ChatHistoryService(config)
    {
        private readonly TaskCompletionSource<bool> _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> SaveEntered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool ThrowOnSave { get; init; }
        public void Open() => _gate.TrySetResult(true);

        public override async Task SaveAsync(string id, List<StoredMessage> messages)
        {
            SaveEntered.TrySetResult(true);
            if (ThrowOnSave) throw new IOException("сбой записи истории (тест)");
            await _gate.Task;
            await base.SaveAsync(id, messages);
        }
    }

    // ChatSettings с подменёнными вердиктами зоны/детского маршрута: юниту не нужно поднимать
    // живую сферу и ребёнка, а гейт в приёме обязан сработать до записи в stdin.
    private sealed class SteeringSettingsProbe()
        : ChatSettings(null!, null!, null!, null!, null!, null!, null!, null!, null!, null!,
            NullLogger<ChatSettings>.Instance)
    {
        public string? ZoneRefusal { get; init; }
        public string? ChildRouteRefusal { get; init; }

        internal override string? ZoneRefusalForTurn(SessionEntry entry) => ZoneRefusal;
        internal override Task<bool> CatchUpChildChatAsync(string sessionId, string ownerId) =>
            Task.FromResult(true);
        internal override string? ChildTurnRefusalFor(string ownerId, Session session) => ChildRouteRefusal;
    }
}
