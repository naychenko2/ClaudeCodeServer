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

// W3-REGRESS: регрессия прежних путей после mid-turn steering (разрез 19ca5ac6).
// Инварианты, которые держат тесты этого файла:
//  • ни один прежний путь (REST/MCP-отправка, авто-ход, цикл «до готово», доставка из
//    очереди и replay, локальный голос, Waiting, штаб, «Стоп»/preempt) не зовёт TrySteerAsync
//    и не меняет своего исхода, Pending, истории и live;
//  • флаг allow=true работает ровно на одном пути: ручной ввод хаба в обычный Working;
//  • HistoryRecorded и LivePublished разделены: replay пропускает историю только по
//    HistoryRecorded, а live/OnUserMessage — только по LivePublished; недостающее
//    дописывается ровно один раз, повторный live — КРОМЕ исходного отправителя;
//  • (W3-REGRESS, дефект b585f956) восстановление ставится и по «история/live не дописаны» —
//    без слова адаптера о доставке. Такая дописывающая доставка модель не трогает; поздний
//    вызов адаптера («не доказано») поднимает стоящую в очереди запись до полной replay.
//    Один steerId — одна запись в очереди и один переход: второго баллона отправителю нет.
public sealed class MidTurnSteeringPathTests : SessionManagerTestBase
{
    private const string SteerText = "уточнение в идущий ход";

    private SessionEntry EntryOf(string sessionId) => (SessionEntry)GetEntry(sessionId);

    private TurnProcessHost ProcessHost => (TurnProcessHost)OwnerOf("RestoreSteerCoreAsync");

    private TurnIntake Intake => (TurnIntake)OwnerOf("SteeringAdapterFor");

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

    private void AssertModelSent(Mock<ILlmSessionAdapter> adapter, int times) =>
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Exactly(times));

    private static int UserMessagesInHistoryStatic(SessionEntry entry) =>
        ((TurnAccumulator?)entry.GetType().GetField("Accumulator")!.GetValue(entry))?
            .GetAll().OfType<StoredUserMessage>().Count() ?? 0;

    private static void AssertModelNotCalledStatic(Mock<ILlmSessionAdapter> adapter) =>
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never);

    // Подписка на внутренний хук OnUserMessage (push-источники): счётчик вызовов для
    // сценариев «ровно одна доставка наблюдателя».
    private List<string> SubscribeUserMessageHook()
    {
        var seen = new List<string>();
        Func<Session, string, string?, Task> handler = (info, text, personaId) =>
        {
            lock (seen) seen.Add(text);
            return Task.CompletedTask;
        };
        // internal add-аксессор не публичный (AddEventHandler его не видит) — компиляторная
        // backing-поле события того же имени: дописываем делегат через неё.
        var field = typeof(TurnIntake).GetField("OnUserMessage", BindingFlags.NonPublic | BindingFlags.Instance)!;
        field.SetValue(Intake, Delegate.Combine((Delegate?)field.GetValue(Intake), handler));
        return seen;
    }

    private async Task<int> HookCountAsync(List<string> seen, int expected, TimeSpan timeout)
    {
        // Хук fire-and-forget: даём фоновой доставке дойти, затем возвращаем фактический счёт.
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline && seen.Count < expected) await Task.Delay(25);
        return seen.Count;
    }

    // ─── 1. Ручной ввод хаба при флаге: единственный путь, который steer'ит ──────────

    [Fact]
    public async Task SignalR_WorkingFlagOn_SteersOnceWithoutPending()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p1-flag-on");

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);

        outcome.Should().Be(SendUserOutcome.Started);
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once,
            "уточнение принято ровно один раз");
        UserMessagesInHistory(entry).Should().Be(1, "история +1");
        Sent<UserMessageMessage>().Should().ContainSingle("live +1");
        _sut.GetPending(session.Id).Should().BeEmpty("Pending=0: сообщение не стояло в очереди");
        // Из ревью 34f81a9a: на положительном пути запись очереди не публикуется —
        // карточка pending_messages не должна появляться ни на одном устройстве.
        Sent<PendingMessagesMessage>().Should().BeEmpty("на принятом уточнении pending_messages нет");
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 2. Флаг выключен — прежняя очередь, steering не зовётся ─────────────────────

    [Fact]
    public async Task SignalR_WorkingFlagOff_KeepsPreviousQueue()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p2-flag-off");

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: false);

        outcome.Should().Be(SendUserOutcome.Queued, "прежний исход занятого чата");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.User);
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 3. REST/MCP-отправка (chats_send, серверные подачи) — никогда не стирит ──────

    [Fact]
    public async Task RestOrMcpChatsSend_NeverSteers()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p3-rest-mcp");

        // chats_send (REST/MCP): тот же занятый чат, флаг не передаётся вовсе.
        var awaited = await _sut.SendMessageAndWaitAsync(session.Id, "сообщение агента",
            TimeSpan.FromMilliseconds(200));
        awaited.Should().BeOfType<SendAndWaitResult.Queued>("занятый чат — прежняя очередь");

        // Серверная подача (доклад/будильник): тоже без флага.
        var deferred = await _sut.SendOrEnqueueAsync(session.Id, "доклад исполнителя");
        deferred.Should().BeTrue("чат занят — сообщение отложено, как раньше");

        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().HaveCount(2);
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 4. Авто-вход (автоматизация/цикл) — никогда не стирит ───────────────────────

    [Fact]
    public async Task AutoInput_NeverSteers()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p4-auto");

        var outcome = await _sut.SendMessageAsync(session.Id, "авто-подача", [],
            auto: true, senderUserId: TestUserId, allowMidTurnSteering: true);

        outcome.Should().Be(SendUserOutcome.Started, "прежний прямой авто-ход");
        AssertTrySteerNever(adapter);
        UserMessagesInHistory(entry).Should().Be(1, "прежний путь пишет историю как раньше");
        Sent<UserMessageMessage>().Should().ContainSingle("авто-ход шлёт live-баллон как раньше");
        AssertModelSent(adapter, 1);
    }

    // ─── 5. Цикл «до готово» — никогда не стирит ─────────────────────────────────────

    [Fact]
    public async Task WorkLoop_NeverSteers()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p5-workloop");
        session.WorkLoop = new SessionWorkLoop();

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        outcome.Should().BeOneOf([SendUserOutcome.Queued, SendUserOutcome.QueuedPreempted],
            "прежний путь сообщения при живом цикле");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.User);
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 6. Доставка из очереди и replay — повторного steering нет ───────────────────

    [Fact]
    public async Task PendingDeliveryOrRestore_NeverSteersAgain()
    {
        // (а) FIFO замороженной очереди: голова доставляется обычной доставкой, свежее
        //     сообщение — в конец; ни та, ни другая не зовёт TrySteerAsync.
        var (frozenSession, frozenEntry, frozenAdapter) = await MkSteerChatAsync("p6-fifo",
            SessionStatus.Active);
        SetQueueFrozen(frozenEntry, true);
        EnqueueUser(frozenEntry, "старое сообщение");

        var fifo = await _sut.SendMessageAsync(frozenSession.Id, "новое сообщение", [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        fifo.Should().Be(SendUserOutcome.Queued, "голова очереди приоритнее свежего сообщения");
        AssertTrySteerNever(frozenAdapter);
        frozenAdapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("старое сообщение")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once, "голова доставлена прежним путём");
        _sut.GetPending(frozenSession.Id).Should().ContainSingle()
            .Which.Text.Should().Be("новое сообщение");

        // (б) replay восстановленного уточнения: доставка SteerRestore — тоже не новый steer.
        // Счёт live отдельный на фазу:Sent<T> — общий на фикстуру, фаза (а) уже дала свой баллон.
        ClearSent();
        var (session, entry, adapter) = await MkSteerChatAsync("p6-replay");
        var started = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        started.Should().Be(SendUserOutcome.Started);
        var steerId = entry.SteerIntakes.Keys.Should().ContainSingle().Subject;
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue();
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);

        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once,
            "единственный steer — приём; доставка и replay его не повторяют");
        UserMessagesInHistory(entry).Should().Be(1, "replay при HistoryRecorded=true историю не дублирует");
        Sent<UserMessageMessage>().Should().ContainSingle("replay при LivePublished=true баллон не дублирует");
        AssertModelSent(adapter, 1);
    }

    // ─── 7. Локальный голосовой ход — никогда не стирит ──────────────────────────────

    [Fact]
    public async Task LocalVoiceTurn_NeverSteers()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p7-voice");
        InstallLocalVoiceGate();
        session.VoiceMode = true;

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        outcome.Should().BeOneOf([SendUserOutcome.Queued, SendUserOutcome.QueuedPreempted],
            "локальный голосовой чат остаётся за бортом уточнения");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle();
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
    }

    // ─── 8. Waiting (ход на карточке разрешения) — никогда не стирит ─────────────────

    [Fact]
    public async Task Waiting_NeverSteers()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p8-waiting", SessionStatus.Waiting);

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        outcome.Should().Be(SendUserOutcome.QueuedPreempted,
            "прежний исход: ждущий ход прерывается, сообщение в очереди");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.User);
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 9. Штаб «Командной реализации» (TeamImplement) — никогда не стирит ──────────

    [Fact]
    public async Task TeamImplement_NeverSteers()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p9-team");
        session.TeamImplement = new SessionTeamImplement();

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);

        outcome.Should().BeOneOf([SendUserOutcome.Queued, SendUserOutcome.QueuedPreempted],
            "прежний путь сообщения при живой реализации");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.User);
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 10. «Стоп»/очередь/preempt не стирят; композер-контракт прежний ─────────────

    [Fact]
    public async Task StopPendingPreempt_NeverSteersAndKeepsComposerContract()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p10-stop");

        // Приём + restore — штатные (см. TurnIntakeSteeringTests), здесь они лишь создают
        // SteerRestore в очереди для проверки «Стоп»-контракта.
        var started = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        started.Should().Be(SendUserOutcome.Started);
        var steerId = entry.SteerIntakes.Keys.Should().ContainSingle().Subject;
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue();

        // Пользовательский вид SteerRestore: человеку он показывается как его же реплика.
        var visible = _sut.GetVisiblePending(session.Id);
        visible.Should().ContainSingle()
            .Which.Kind.Should().Be("user", "SteerRestore для клиента — обычное пользовательское сообщение");

        // «Стоп»: заморозка и возврат последнего пользовательского в композер — прежний
        // контракт, SteerRestore в нём неотличим от обычного сообщения.
        _sut.Interrupt(session.Id);
        var restores = await WaitForComposerRestoresAsync(1);
        restores.Should().ContainSingle().Which.Text.Should().Be(SteerText);

        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once,
            "«Стоп»/заморозка/возврат в композер сами уточнения не зовут");
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 11. Сбой снимка истории: replay дописывает историю И live ровно по разу ─────

    [Fact]
    public async Task AcceptedHistorySaveFails_RestoreReplayWritesHistoryAndLiveOnce()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p11-history-fail");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);
        var hookCalls = SubscribeUserMessageHook();

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started, "строка в stdin — приём состоялся без истории");
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty("live не пытался: он идёт только после истории");
        (await HookCountAsync(hookCalls, 1, TimeSpan.FromSeconds(1))).Should().Be(0,
            "наблюдатель ждёт реально доставленного live");

        // Приём закончился с дырой — сервер поставил restore сам, не зная о доставке
        // (W3-REGRESS, дефект b585f956): раньше на этом месте восстановление не появилось бы вовсе.
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);
        pending.HistoryRecorded.Should().BeFalse();
        pending.LivePublished.Should().BeFalse();
        pending.SenderConnectionId.Should().Be("conn-1", "исходное отправительское соединение перенесено");
        pending.SteerModelReplay.Should().BeFalse("о доставке ничего не известно — новый прогон модели не ставится");
        pending.SteerId.Should().NotBeNull("ключ идемпотентности носит саму запись");

        // Поздний вызов адаптера («не доказано») поднимает стоящую запись до полной replay-доставки:
        // текст ещё должен модели. Второй записи той же пары нет.
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, pending.SteerId!)).Should().BeTrue();
        pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.SteerModelReplay.Should().BeTrue("доставка не доказана — текст должен модели");

        // Конец хода и обычная доставка replay.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        UserMessagesInHistory(entry).Should().Be(1, "replay записал историю ровно один раз");
        // Одна live-публикация другим устройствам, отправителю — ни одного серверного баллона
        // (его оптимистичный баллон уже на экране).
        Sent<UserMessageMessage>().Should().ContainSingle();
        _broadcaster.Inner.SessionExcept.Should()
            .ContainSingle(e => e.ExceptConnectionId == "conn-1" && e.Message is UserMessageMessage);
        _broadcaster.Inner.Session.Should().NotContain(e => e.Message is UserMessageMessage,
            "отправителю повторного баллона нет");
        AssertModelSent(adapter, 1);
        (await HookCountAsync(hookCalls, 1, TimeSpan.FromSeconds(2))).Should().Be(1,
            "OnUserMessage ровно один раз — на доставленном replay live");
    }

    // ─── 12. Сбой live-рассылки: replay пропускает историю и допубляет live один раз ─

    [Fact]
    public async Task AcceptedLiveBroadcastFails_RestoreReplaySkipsHistoryAndPublishesLiveOnce()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p12-live-fail");
        var hookCalls = SubscribeUserMessageHook();
        // Первая попытка live-баллона бросает (упавший клиент, как SignalR при полном буфере);
        // остальные рассылки проходят.
        var liveAttempts = 0;
        _broadcaster.Gate = msg =>
        {
            if (msg is UserMessageMessage && Interlocked.Increment(ref liveAttempts) == 1)
                throw new IOException("сбой live-рассылки (тест)");
            return Task.CompletedTask;
        };

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started, "строка в stdin — приём состоялся");
        UserMessagesInHistory(entry).Should().Be(1, "история записана до рассылки");
        Sent<UserMessageMessage>().Should().BeEmpty("упавшая попытка — не доставка");
        (await HookCountAsync(hookCalls, 1, TimeSpan.FromSeconds(1))).Should().Be(0,
            "наблюдатель не будится несостоявшейся рассылкой");

        // Тот же новый порядок, что в 11: дыру приёма закрывает сервер сам.
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.HistoryRecorded.Should().BeTrue("история уже на диске");
        pending.LivePublished.Should().BeFalse("рассылка сорвалась — live не доставлен");
        pending.SteerModelReplay.Should().BeFalse("о доставке ничего не известно — новый прогон модели не ставится");
        pending.SteerId.Should().NotBeNull();

        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, pending.SteerId!)).Should().BeTrue();
        pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.SteerModelReplay.Should().BeTrue("доставка не доказана — текст должен модели");

        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        UserMessagesInHistory(entry).Should().Be(1, "повторной истории нет: HistoryRecorded пропущен");
        // Одна live-публикация другим — и снова КРОМЕ исходного отправителя.
        Sent<UserMessageMessage>().Should().ContainSingle();
        _broadcaster.Inner.SessionExcept.Should()
            .ContainSingle(e => e.ExceptConnectionId == "conn-1" && e.Message is UserMessageMessage);
        _broadcaster.Inner.Session.Should().NotContain(e => e.Message is UserMessageMessage,
            "отправителю повторного баллона нет");
        AssertModelSent(adapter, 1);
        (await HookCountAsync(hookCalls, 1, TimeSpan.FromSeconds(2))).Should().Be(1,
            "OnUserMessage ровно один раз — на дописанном live");
    }

    // ─── 13. Доказанная доставка при сбое истории: дописка пишет историю и live, хода не даёт ──

    [Fact]
    public async Task HistorySaveFailsDeliveryProved_RepairWritesHistoryAndLiveWithoutModel()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p13-repair");
        // Сбой ровно на первой записи (та же природа, что в дефекте: сбой transient, к концу
        // хода диск здоров) — иначе сама дописка уп бы на той же причине и проверка была бы
        // про повтор попытки, а не про восстановление.
        var barrier = new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 };
        SwapHistory(barrier);
        var hookCalls = SubscribeUserMessageHook();

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started, "строка в stdin — приём состоялся без истории");
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();

        // Адаптер — владелец доказательства — этого стира не звал: доставка доказана, RestoreSteer
        // к нему не приходит. До W3-REGRESS на этом месте всё и кончалось: запись терялась навсегда.
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);
        pending.HistoryRecorded.Should().BeFalse();
        pending.LivePublished.Should().BeFalse();
        pending.SteerModelReplay.Should().BeFalse("доказанная доставка не даёт права на новый прогон модели");

        // Конец хода и обычная drain-доставка восстановленного текста.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        UserMessagesInHistory(entry).Should().Be(1, "дописка записала историю ровно один раз");
        // Живая публикация не дублируется: один баллон другим устройствам, отправителю — ничего.
        Sent<UserMessageMessage>().Should().ContainSingle("live ровно один");
        _broadcaster.Inner.SessionExcept.Should()
            .ContainSingle(e => e.ExceptConnectionId == "conn-1" && e.Message is UserMessageMessage);
        _broadcaster.Inner.Session.Should().NotContain(e => e.Message is UserMessageMessage,
            "отправителю повторного баллона нет");
        AssertModelNotCalledStatic(adapter);
        (await HookCountAsync(hookCalls, 1, TimeSpan.FromSeconds(2))).Should().Be(1,
            "наблюдатель ровно один раз — на дописанном live");
        _sut.GetPending(session.Id).Should().BeEmpty("второй записи того же steerId нет");
    }

    // ─── 14. Дописка упала на той же причине: live не идёт, дублей нет ни в каком виде ──

    [Fact]
    public async Task HistorySaveFailsDeliveryProved_RepairFailsAgain_NoLiveNoDuplicate()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("p14-repair-fails");
        // Диск остаётся сломанным и к моменту дописки: та же причина второй попытки не лечится.
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);
        var hookCalls = SubscribeUserMessageHook();

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started);
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();

        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        // Реплика честно потеряна: ни записи в истории, ни баллона, которого нет в ленте
        // (он разъехался бы с F5), ни хода модели.
        UserMessagesInHistory(entry).Should().Be(0, "запись не удалась и здесь — реплики в истории нет");
        Sent<UserMessageMessage>().Should().BeEmpty("live за незаписанной историей не идёт");
        (await HookCountAsync(hookCalls, 1, TimeSpan.FromSeconds(1))).Should().Be(0);
        AssertModelNotCalledStatic(adapter);
        _sut.GetPending(session.Id).Should().BeEmpty("второй попытки того же steerId нет");
    }

    // ─── 15a. Гонка claim/upgrade, порядок «сначала адаптер»: его требование модели доезжает ──

    // W5-BLOCKERS п.1: вызов адаптера («не доказано») приходит ДО конца приёма — он лишь
    // отмечает потребность. Приём заканчивается с дырой: собственная постановка сервера
    // обязана нести признак модели (modelReplay = RestoreRequested), второй записи нет.
    [Fact]
    public async Task RaceAdapterFirst_OwnPlacementCarriesModelRequirement()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-race-adapter-first");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        // Приём держится в TrySteerAsync ровно пока тест не отпустит — окно гонки управляемо.
        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()))
            .Returns(async (string _, string __) => { await gate.Task; return SteerOutcome.Accepted; });
        var intakeTask = Task.Run(() => _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true));
        await WaitForConditionAsync(() => entry.SteerIntakes.Count == 1, TimeSpan.FromSeconds(5));
        var steerId = entry.SteerIntakes.Keys.Single();

        var restoreTask = Task.Run(() => ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId));
        await WaitForConditionAsync(
            () => { lock (entry.PendingLock) return entry.SteerIntakes[steerId].RestoreRequested; },
            TimeSpan.FromSeconds(5));
        _sut.GetPending(session.Id).Should().BeEmpty("до конца приёма restore невиден drain");

        gate.TrySetResult(true);
        var both = Task.WhenAll(intakeTask, restoreTask);
        if (await Task.WhenAny(both, Task.Delay(TimeSpan.FromSeconds(10))) != both)
            throw new TimeoutException("гонка не завершилась");
        await both;

        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);
        pending.SteerModelReplay.Should().BeTrue("владелец доказательства уже требовал модели");
        entry.SteerIntakes.Should().BeEmpty("состояние прочитано постановкой");
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 15b. Гонка claim/upgrade, порядок «сначала сервер»: поздний вызов поднимает запись ────

    // Тот же инвариант с другой стороны: поздний «не доказано» не создаёт второй записи и
    // поднимает стоящую — в том числе когда он столкнулся с постановкой приёма (окно между
    // завершением состояния и занятием ключа: состояние Finished, ключ ещё не занят).
    [Fact]
    public async Task RaceServerFirst_LateCallUpgradesStandingRecord()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-race-server-first");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        var started = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        started.Should().Be(SendUserOutcome.Started);
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.SteerModelReplay.Should().BeFalse("о доставке при постановке ничего не известно");
        var steerId = placed.SteerId!;

        // Состояние воссоздано таким, каким его застал бы поздний вызов в окне гонки:
        // Finished=true (приём прошёл lock), ключ занят постановкой.
        lock (entry.PendingLock)
            entry.SteerIntakes[steerId] = new SteerIntakeState(steerId, SteerText,
                TurnIntake.SteerSource.Human, "conn-1") { Finished = true };

        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue();

        placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.SteerModelReplay.Should().BeTrue("поздний вердик поднимает стоящую запись до полной replay");
        entry.SteerIntakes.Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 15c. Полная очередь и занятый ключ: стоящее уточнение не потеряно (ревью п.1) ────

    // Ревью W5-BLOCKERS (Major 1): «проверка ключа + подъём» решаются до постановки и под одним
    // PendingLock — потолок очереди до них не доходит. Прежний порядок (проверка жила в результате
    // EnqueuePendingAsync, т.е. ПОСЛЕ потолка) на полной очереди возвращал QueueFull вызову, чей
    // текст уже стоял: журнал писал lost о тексте, который в очереди и доедет. Мутация «вернуть
    // проверку в результат постановки» краснит ровно этот тест: false вместо true.
    [Fact]
    public async Task FullQueue_KeyAlreadyClaimed_LateCallUpgradesNotLost()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-full-queue-upgrade");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        // Сервер опередил в гонке: его собственная постановка стоит с modelReplay=false (та же
        // форма, что в 15b).
        var started = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        started.Should().Be(SendUserOutcome.Started);
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        var steerId = placed.SteerId!;

        // Очередь до потолка: остальные — обычные пользовательские (Working, разбора нет).
        for (var i = 0; i < PendingQueueService.MaxPendingPerSession - 1; i++)
            (await _sut.SendMessageAsync(session.Id, $"сообщение в очередь {i}", [],
                senderUserId: TestUserId)).Should().Be(SendUserOutcome.Queued);

        // Поздний вызов адаптера («не доказано») — состояние таким, каким его застал бы вызов
        // после собственной постановки приёма.
        lock (entry.PendingLock)
            entry.SteerIntakes[steerId] = new SteerIntakeState(steerId, SteerText,
                TurnIntake.SteerSource.Human, "conn-1") { Finished = true };

        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue(
            "ключ занят и текст стоит в очереди — полная очередь не отказ и не потеря");

        placed = _sut.GetPending(session.Id).Should().ContainSingle(p => p.Kind == PendingKind.SteerRestore).Subject;
        placed.SteerModelReplay.Should().BeTrue("стоящая запись поднята до полной replay");
        entry.SteerIntakes.Should().BeEmpty("состояние прочитано этим вызовом");
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 15d. Настоящая гонка при полной очереди: поздний вызов поднимает, а не теряет ─────

    // Тот же инвариант без реконструкции порядка: приём держится в TrySteerAsync, очередь набита
    // до потолка (девятерыми), поздний вызов адаптера ждёт IntakeCompleted. Отпущенный приём
    // заканчивается с дырой: его собственная постановка проходит последней свободной (CAS);
    // ожидающий вызов к этому моменту уже отметил RestoreRequested — поэтому модель в запись
    // несёт сама постановка приёма (modelReplay = RestoreRequested = true). Ожидающий просыпается
    // сразу за ней — и в починенном коде проверяет занятый ключ до постановки: потолок до него
    // не доходит, true без второй записи. Прежний порядок на этом месте давал QueueFull → false
    // → журнал писал lost о тексте, который уже стоял в очереди и доедет. Мутация «вернуть
    // проверку в результат постановки» краснит ровно этот тест: false вместо true.
    // Подъём стоящей записи здесь не проверяется (она поставлена сразу с true) — он в 15b и 15f.
    [Fact]
    public async Task RaceAtFullQueue_LateCallUpgradesStandingRecordNotLost()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-race-full-queue");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()))
            .Returns(async (string _, string __) => { await gate.Task; return SteerOutcome.Accepted; });
        var intakeTask = Task.Run(() => _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true));
        await WaitForConditionAsync(() => entry.SteerIntakes.Count == 1, TimeSpan.FromSeconds(5));
        var steerId = entry.SteerIntakes.Keys.Single();

        // Очередь до последней свободной, пока приём держится: ни одной steer-записи ещё нет.
        for (var i = 0; i < PendingQueueService.MaxPendingPerSession - 1; i++)
            (await _sut.SendMessageAsync(session.Id, $"сообщение в очередь {i}", [],
                senderUserId: TestUserId)).Should().Be(SendUserOutcome.Queued);

        // Поздний вызов начинается до конца приёма — встаёт на ожидании IntakeCompleted.
        var restoreTask = Task.Run(() => ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId));
        await WaitForConditionAsync(
            () => { lock (entry.PendingLock) return entry.SteerIntakes[steerId].RestoreRequested; },
            TimeSpan.FromSeconds(5));

        // Отпускаем приём: его собственная постановка занимает последний слот, ожидающий вызов
        // просыпается сразу за ней — своей постановки у него уже нет.
        gate.TrySetResult(true);
        var both = Task.WhenAll(intakeTask, restoreTask);
        if (await Task.WhenAny(both, Task.Delay(TimeSpan.FromSeconds(10))) != both)
            throw new TimeoutException("гонка не завершилась");
        await both;

        (await restoreTask).Should().BeTrue(
            "ключ занят и текст стоит в очереди — полная очередь не отказ и не потеря");
        var pending = _sut.GetPending(session.Id).Should().ContainSingle(p => p.Kind == PendingKind.SteerRestore).Subject;
        pending.SteerModelReplay.Should().BeTrue("постановка приёма прочитала RestoreRequested: запись несёт модель");
        entry.SteerIntakes.Should().BeEmpty();
        AssertModelNotCalledStatic(adapter);
    }

    // ─── 15e. Одна запись на пару, один прогон модели: поздний вызов не множит доставку ───

    // Ревью W5-BLOCKERS (Major 3): «одна запись / один вызов модели» — проверяемая доставка,
    // а не декларация. Сервер поставил свою запись (modelReplay=false), поздний «не доказано»
    // поднимает её (тот же порядок, что в 15b) — и поднятая запись доезжает до следующего хода
    // одной replay-доставкой: история ровно одна, модель ровно один раз, второй записи нет.
    // Мутация «не поднимать запись (убрать подъём совсем)»: здесь вместо одной model-доставки
    // краснеет AssertModelSent — запись осталась modelReplay=false и ушла дописыванием без
    // модели.
    [Fact]
    public async Task UpgradedRecord_DeliveredOnceWithModelOneModelCall()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-upgraded-delivery");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        var started = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        started.Should().Be(SendUserOutcome.Started);
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        var steerId = placed.SteerId!;
        lock (entry.PendingLock)
            entry.SteerIntakes[steerId] = new SteerIntakeState(steerId, SteerText,
                TurnIntake.SteerSource.Human, "conn-1") { Finished = true };
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, SteerText, steerId)).Should().BeTrue();
        // Подъём заменяет запись в очереди (record with) — доставляем перечитанную, поднятую.
        placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.SteerModelReplay.Should().BeTrue();

        // Штатная доставка поднятой записи: drain изымает её (тот же порядок, что в 13),
        // Deliver идёт replay-веткой (история недостаёт → дописывается).
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, placed);

        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entry) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entry).Should().Be(1, "история ровно одна");
        AssertModelSent(adapter, 1); // одна полная replay-доставка
        _sut.GetPending(session.Id).Should().BeEmpty("второй записи той же пары нет");
    }

    // ─── 15f. Оба прошли проверку ключа до любой постановки: поздний с моделью поднимает ─────

    // Ревью 2500323f (Major): проверка «ключ занят» живёт в хосте (TurnProcessHost),
    // CAS-занятие ключа — в EnqueuePendingAsync, в отдельном захвате того же PendingLock.
    // Между ними окно: оба вызова той же пары проходят Contains (ключ не занят), затем
    // CAS решает порядок. Если раньше занял вызов без требования модели (собственная
    // постановка приёма), поздний «не доказано» получает Duplicate и в прежнем коде
    // оставлял запись SteerModelReplay=false: журнал считал id Restored, а текст модели
    // не уходил. Барьер держит вызов с modelReplay=true ровно в этом окне — переплетение
    // детерминированно, без надежды на планировщик. Мутация «не поднимать на Duplicate»:
    // краснеет SteerModelReplay (запись остаётся false).
    [Fact]
    public async Task RaceBothPassedKeyCheckBeforeAnyAdd_LateModelCallUpgradesPlacedRecord()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-race-both-checked");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);
        // Роль очереди берётся полем фасада: OwnerOf вернёт SessionManager — в нём есть
        // своя фасадная обёртка того же имени.
        var queue = (PendingQueueService)typeof(SessionManager)
            .GetField("_pending", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(_sut)!;

        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var enter = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        queue.TestBarrierBeforeClaimAsync = (kind, _, modelReplay) =>
        {
            if (kind != PendingKind.SteerRestore || !modelReplay) return Task.CompletedTask;
            enter.TrySetResult(true);
            return gate.Task;
        };

        // Те же флаги, что у реальных вызовов этой гонки: собственная постановка приёма
        // (CompleteSteerIntakeAsync при RestoreRequested=false → modelReplay=false) и поздний
        // вердик адаптера (RestoreSteerCoreAsync → modelReplay=true). AG-4: оба вызова несут
        // одно состояние той же пары — из него берутся авторство и метка постановки.
        var method = typeof(TurnProcessHost)
            .GetMethod("EnqueueOrUpgradeSteerAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
        var pairState = new SteerIntakeState("w5-both-checked", SteerText,
            TurnIntake.SteerSource.Human, "conn-1") { Finished = true };
        async Task<bool> CallAsync(bool modelReplay)
        {
            var task = (Task<bool>)method.Invoke(ProcessHost, [session.Id, entry, pairState, modelReplay])!;
            await task;
            return task.Result;
        }
        var serverCall = Task.Run(() => CallAsync(false));
        var lateCall = Task.Run(() => CallAsync(true));

        // Порядок фиксируется барьером: поздний прошёл Contains и стоит до CAS — первый
        // проходит всю постановку (занял ключ, поставил запись) до подъёма.
        await WaitForConditionAsync(() => enter.Task.IsCompleted, TimeSpan.FromSeconds(5));
        (await serverCall).Should().BeTrue("первая постановка удалась");
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.SteerRestore);
        placed.SteerModelReplay.Should().BeFalse("поздний вызов ещё не поднимал");
        gate.TrySetResult(true);
        var both = Task.WhenAll(serverCall, lateCall);
        if (await Task.WhenAny(both, Task.Delay(TimeSpan.FromSeconds(10))) != both)
            throw new TimeoutException("гонка не завершилась");
        await both;
        queue.TestBarrierBeforeClaimAsync = null;

        (await lateCall).Should().BeTrue(
            "ключ занят и текст стоит в очереди — Duplicate не отказ и не потеря");
        placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.SteerModelReplay.Should().BeTrue(
            "поздний «не доказано» поднял поставленную запись до полной replay");

        // Конечное состояние полного цикла: поднятая запись доезжает одной replay-доставкой
        // (тот же порядок, что в 15e) — одна запись, один вызов модели.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, placed);
        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entry) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entry).Should().Be(1, "история ровно одна");
        AssertModelSent(adapter, 1); // одна полная replay-доставка
        _sut.GetPending(session.Id).Should().BeEmpty("второй записи той же пары нет");
    }

    // ─── 16. Состояние приёма не переживает свой финал (W5-BLOCKERS п.4) ────────────────

    [Fact]
    public async Task IntakeStateNoLeak_AfterRefusalAfterRestoreAfterFullIntake()
    {
        // (а) Отказ приёма: состояние убиралось и раньше — держим как инвариант.
        var (refusedSession, refusedEntry, _) = await MkSteerChatAsync("w5-state-refused",
            outcome: SteerOutcome.Unsupported);
        var refused = await _sut.SendMessageAsync(refusedSession.Id, SteerText, [],
            senderUserId: TestUserId, allowMidTurnSteering: true);
        refused.Should().Be(SendUserOutcome.Queued, "отказ — прежняя очередь");
        refusedEntry.SteerIntakes.Should().BeEmpty("после отказа состояние не нужно");

        // (б) Чтение restore: состояние убрано после постановки (прежний инвариант).
        var (readSession, readEntry, _) = await MkSteerChatAsync("w5-state-read");
        var readStart = await _sut.SendMessageAsync(readSession.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        readStart.Should().Be(SendUserOutcome.Started);
        var readId = readEntry.SteerIntakes.Keys.Single();
        (await ProcessHost.RestoreSteerCoreAsync(readSession.Id, SteerText, readId)).Should().BeTrue();
        readEntry.SteerIntakes.Should().BeEmpty("после чтения restore состояние не нужно");

        // (в) Полный успешный приём без restore: раньше состояние живело вечно. До конца хода
        // оно — носитель настоящих Recorded/LivePublished для позднего вызова адаптера
        // (тот же контракт, что в 6b/10), на терминале — убирается.
        var (fullSession, fullEntry, _) = await MkSteerChatAsync("w5-state-full");
        var fullStart = await _sut.SendMessageAsync(fullSession.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        fullStart.Should().Be(SendUserOutcome.Started);
        fullEntry.SteerIntakes.Should().ContainSingle("до терминала состояния — носитель флагов");
        await InvokeOnMessageAsync(fullSession.Id, GetAccumulator(fullEntry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        fullEntry.SteerIntakes.Should().BeEmpty("убрано на финале хода");

        // (г) Остаточный случай: Finish без собственной постановки (QueueFull) — убирается
        // на терминале хода, незавершённое состояние терминал не трогает.
        var (leftSession, leftEntry, _) = await MkSteerChatAsync("w5-state-left");
        var leftId = "left-" + Guid.NewGuid().ToString("N");
        var openId = "open-" + Guid.NewGuid().ToString("N");
        lock (leftEntry.PendingLock)
        {
            leftEntry.SteerIntakes[leftId] = new SteerIntakeState(leftId, "остаточное",
                TurnIntake.SteerSource.Human) { Finished = true };
            leftEntry.SteerIntakes[openId] = new SteerIntakeState(openId, "незавершённое",
                TurnIntake.SteerSource.Human);
        }
        await InvokeOnMessageAsync(leftSession.Id, GetAccumulator(leftEntry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        leftEntry.SteerIntakes.Should().NotContainKey(leftId, "завершённое снимается на финале хода");
        leftEntry.SteerIntakes.Should().ContainKey(openId,
            "незавершённое не трогается: его ещё допишет CompleteSteerIntakeAsync");
    }

    // ─── 17. WorkLoop-гейт различает виды SteerRestore (W5-BLOCKERS п.5, rework 29b14d7c Major) ─

    // Replay-запись (SteerModelReplay=true) — пользовательское продолжение: ход по ней поднимет
    // drain по result, поэтому директива продолжения в тот же процесс гейтом удерживается.
    // Ремонтная запись (false) на этом гейте не стоит — см. следующий тест.
    [Fact]
    public async Task WorkLoopGate_SteerRestoreReplayInQueue_HoldsContinuationDirective()
    {
        var session = await MkBusySessionAsync("w5-loop-gate", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = (SessionEntry)GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        lock (entry.PendingLock)
            entry.Pending.Add(new QueuedMessage(Guid.NewGuid().ToString("N"), "восстановленная реплика",
                null, null, 0, DateTime.UtcNow, Kind: PendingKind.SteerRestore,
                SteerId: "w5-gate-steer", SteerModelReplay: true));

        await InvokePrivateAsync("ContinueWorkLoopAsync", session.Id);

        GetLoopTurnInFlight(entry).Should().BeFalse("replay-запись держит директиву: гейт уступил");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never, "директива продолжения не ушла в модель");
        _sut.GetById(session.Id)!.WorkLoop.Should().NotBeNull("уступка — не остановка цикла");
    }

    // Ремонтная запись (SteerModelReplay=false, серверный ремонт 426c0e470) — реплика уже в
    // разговоре, ход из неё не нужен: гейт её пропускает и шлёт директиву как обычно, а сама
    // запись дожидается конца цикла — доставляет её RepairSteerAsync штатным разбором очереди
    // уже без цикла (SetWorkLoopAsync(false) гасит маркер и при свободном чате запускает
    // разбор). Мутация гейта «уступить на любом SteerRestore» краснит первую половину:
    // директива уступается и хода нет, ремонтная запись не дожидается конца цикла.
    [Fact]
    public async Task WorkLoopGate_RepairSteerRestoreNotHeld_DeliveredByRepairAfterLoopStop()
    {
        var session = await MkBusySessionAsync("w5-loop-gate-repair", SessionStatus.Active);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = (SessionEntry)GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        lock (entry.PendingLock)
            entry.Pending.Add(new QueuedMessage(Guid.NewGuid().ToString("N"), "ремонтная реплика",
                null, null, 0, DateTime.UtcNow, Kind: PendingKind.SteerRestore,
                SteerId: "w5-gate-repair")); // SteerModelReplay=false — дефолт

        // Гейт проходит мимо ремонтной записи: маркер взведён, директива продолжения ушла
        // (ход по ней — обычный путь TrySubmitContinuationAsync → SendDirectAsync).
        await InvokePrivateAsync("ContinueWorkLoopAsync", session.Id);
        GetLoopTurnInFlight(entry).Should().BeTrue("ремонтная запись не входит в состав гейта");
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("СИСТЕМНАЯ ДИРЕКТИВА — ЦИКЛ")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once, "директива ушла: реплика уже в разговоре, ход из неё не нужен");

        // Цикл доходит до конца (верификация/блокер/лимит): стоп при свободном чате гасит
        // маркер и запускает разбор очереди — ремонтную запись доставляет RepairSteerAsync
        // без хода модели. Очередь убирается до доставки: сначала ждём её опустение,
        // затем дописку истории и live-баллона. Директива цикла сама StoredUserMessage
        // (флаг systemDirective), поэтому ремонтную реплику в истории считаем по тексту.
        session.Status = SessionStatus.Active;
        ClearSent();
        var repairInHistory = () => GetAccumulator(entry).GetAll().OfType<StoredUserMessage>()
            .Count(m => m.Text == "ремонтная реплика");
        await _sut.SetWorkLoopAsync(session.Id, enabled: false, userId: TestUserId);
        await WaitForConditionAsync(() => _sut.GetPending(session.Id).Count == 0, TimeSpan.FromSeconds(5));
        await WaitForConditionAsync(() => repairInHistory() == 1, TimeSpan.FromSeconds(5));
        // live-баллон дописывается следом за историей — гонка в отдельном потоке:
        // ждём его так же детерминированно, а не сразу после истории.
        await WaitForConditionAsync(() => Sent<UserMessageMessage>().Count == 1, TimeSpan.FromSeconds(5));

        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Exactly(1), "repair ход модели не поднимает — директива была единственной отправкой");
        Sent<UserMessageMessage>().Should().ContainSingle("live-баллон ремонтной реплики дописан");
        repairInHistory().Should().Be(1, "история дописана repair'ом, ровно одна");
        GetLoopTurnInFlight(entry).Should().BeFalse("стоп цикла погасил маркер итерации");
        _sut.GetById(session.Id)!.WorkLoop.Should().BeNull("цикл снят стопом");
    }

    // ─── 18. Несохранимое уточнение видно человеку (W5-BLOCKERS п.6) ─────────────────────

    // Тест 14 оставил ровно эту дыру: человек видит ответ, но не свою реплику и не причину.
    // Ход при этом остаётся успешным; Durable-гарантии самому предупреждению нет (предмет
    // предупреждения и есть сломанное хранилище) — сбой сохранения гасит роль истории.
    [Fact]
    public async Task HistorySaveFailsDeliveryProved_RepairFailsAgain_VisibleWarningTurnStaysSuccess()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w5-warning");
        var barrier = new BarrierHistory(SteerConfig()) { ThrowOnSave = true };
        SwapHistory(barrier);

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started);

        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        UserMessagesInHistory(entry).Should().Be(0, "запись не удалась и здесь");
        var notice = Sent<WorkLoopStoppedMessage>().Should().ContainSingle().Subject;
        notice.Reason.Should().Be("steer_lost");
        notice.Text.Should().Be("Уточнение не удалось сохранить, оно могло быть учтено в ответе.");
        AssertModelNotCalledStatic(adapter);
        session.Status.Should().Be(SessionStatus.Active, "предупреждение — не ошибка хода");
    }

    // ─── 19. Живой цикл не перехватывает ремонтную запись (дефект 001bea6d) ────────────

    // Цепочка дефекта: result хода цикла видит ремонтную запись в очереди как «продолжение»
    // (HasContinuingPending шире, чем нужно) → drain по ней стартует, извлекает запись и
    // взводит маркер итерации → дописка (RepairSteerAsync) хода не поднимает, а маркер гасится
    // только result этого хода или стопом цикла — их нет, цикл встаёт до следующего сообщения
    // человека. Сузванный состав (в счёт только SteerRestore с SteerModelReplay=true, как в
    // гейте ContinueWorkLoopAsync): директива продолжения идёт как обычно, запись ждёт конца
    // цикла и доставляется допиской. Мутация «вернуть широкий состав» во всех трёх местах
    // краснит первую половину: директивы нет вовсе (гейт уступил записи), запись изъята
    // дописка-посреди-цикла, маркер остался взведённым.
    [Fact]
    public async Task ResultDuringLiveLoop_RepairSteerNotIntercepted_LoopContinues_RepairedAfterStop()
    {
        var session = await MkBusySessionAsync("w6-loop-stall", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = EntryOf(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        lock (entry.PendingLock)
            entry.Pending.Add(new QueuedMessage(Guid.NewGuid().ToString("N"), "ремонтная реплика",
                null, null, 0, DateTime.UtcNow, Kind: PendingKind.SteerRestore,
                SteerId: "w6-repair-intercept")); // SteerModelReplay=false — дефолт

        // Счётчик директив модели: продолжение цикла — его собственный ход.
        var sentDirective = 0;
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
                It.IsAny<int>(), It.IsAny<bool>()))
            .Callback<string, IReadOnlyList<string>?, int, bool, string?>((t, _, _, _, _) =>
            { if (t.Contains("СИСТЕМНАЯ ДИРЕКТИВА — ЦИКЛ")) sentDirective++; })
            .Returns(Task.CompletedTask);

        // Кончается живой ход цикла: маркер взведён (этот ход и был директивой), result гасит
        // его и передаёт продолжение самому циклу.
        entry.GetType().GetField("LoopTurnInFlight")!.SetValue(entry, true);
        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);

        // Цикл продолжается своей директивой (при широком составе гейт уступил бы записи, а
        // drain'а интересовала бы только дописка — хода не было бы вовсе).
        await WaitForConditionAsync(() => sentDirective >= 1, TimeSpan.FromSeconds(5));
        // Запись не изъята и дописки посреди цикла нет; маркер принадлежит директиве, а не
        // доставке (при широком составе запись была бы изъята, а маркер остался взведённым).
        _sut.GetPending(session.Id).Should().ContainSingle(
            "ремонтная запись не подхватывается drain'ом при живом цикле");
        Sent<UserMessageMessage>().Should().BeEmpty("дописка не идёт посреди цикла: запись ждёт его конца");
        GetLoopTurnInFlight(entry).Should().BeTrue("маркер взведён директивой продолжения, а не доставкой записи");

        // Конец цикла (стоп при свободном чате): штатный разбор доставляет запись допиской,
        // без хода модели. Очередь убирается до доставки — ждём сначала её опустение.
        session.Status = SessionStatus.Active;
        ClearSent();
        var repairInHistory = () => GetAccumulator(entry).GetAll().OfType<StoredUserMessage>()
            .Count(m => m.Text == "ремонтная реплика");
        await _sut.SetWorkLoopAsync(session.Id, enabled: false, userId: TestUserId);
        await WaitForConditionAsync(() => _sut.GetPending(session.Id).Count == 0, TimeSpan.FromSeconds(5));
        await WaitForConditionAsync(() => repairInHistory() == 1, TimeSpan.FromSeconds(5));
        await WaitForConditionAsync(() => Sent<UserMessageMessage>().Count == 1, TimeSpan.FromSeconds(5));

        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once,
            "repair ход модели не поднимает — директива была единственной отправкой");
        GetLoopTurnInFlight(entry).Should().BeFalse("стоп цикла погасил маркер итерации");
        _sut.GetById(session.Id)!.WorkLoop.Should().BeNull("цикл снят стопом");
    }

    // ─── 20. Дописанный баллон несёт метку приёма (дефект 51114522) ───────────────────

    // Суб-путь «история записана при приёме, live сорвался»: запись с HistoryRecorded=true.
    // Дописка историю не пишет (она на диске), но обязана взять ту же метку, что у неё уже
    // лежит: метка приёма перенесена в запись (QueuedMessage.IntakeTimestampMs) из состояния
    // приёма. Новая метка при дописке = баллон, разъехавшийся с history.json на первом F5.
    [Fact]
    public async Task AcceptedLiveBroadcastFails_RepairCarriesIntakeTimestamp()
    {
        var (session, entry, adapter) = await MkSteerChatAsync("w6-ts-repair");
        // Первая попытка live-баллона бросает (упавший клиент, как SignalR при полном буфере);
        // остальные рассылки проходят — дописке свой баллон должен дойти.
        var liveAttempts = 0;
        _broadcaster.Gate = msg =>
        {
            if (msg is UserMessageMessage && Interlocked.Increment(ref liveAttempts) == 1)
                throw new IOException("сбой live-рассылки (тест)");
            return Task.CompletedTask;
        };

        var outcome = await _sut.SendMessageAsync(session.Id, SteerText, [],
            senderConnectionId: "conn-1", senderUserId: TestUserId, allowMidTurnSteering: true);
        outcome.Should().Be(SendUserOutcome.Started, "строка в stdin — приём состоялся");
        UserMessagesInHistory(entry).Should().Be(1, "история записана до рассылки");
        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Should().ContainSingle().Subject;
        stored.Timestamp.Should().BeGreaterThan(0);
        Sent<UserMessageMessage>().Should().BeEmpty("упавшая попытка — не доставка");

        // Дыру приёма закрыл сервер сам: ремонтная запись несёт метку приёма — ту же,
        // что уже ушла в историю (заполнена при постановке из состояния приёма).
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.SteerRestore);
        pending.HistoryRecorded.Should().BeTrue("история уже на диске");
        pending.LivePublished.Should().BeFalse("рассылка сорвалась — live не доставлен");
        pending.SteerModelReplay.Should().BeFalse("адаптер этого стира не звал — модель не требуется");
        pending.IntakeTimestampMs.Should().Be(stored.Timestamp,
            "запись несёт ровно метку приёма, уже лежащую в истории");

        // Конец хода и дописывающая доставка (без подъёма адаптером — repair-путь).
        // Пауза — чтобы новая метка, снятая при дописке, была различима с меткой приёма
        // (без хранения метки тест краснеет на сравнении, а не на тайминге среды).
        session.Status = SessionStatus.Active;
        await Task.Delay(5);
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, pending);

        UserMessagesInHistory(entry).Should().Be(1, "повторной истории нет: HistoryRecorded пропущен");
        var live = Sent<UserMessageMessage>().Should().ContainSingle("live дописан").Subject;
        live.Timestamp.Should().Be(stored.Timestamp,
            "дописанный баллон и история несут одну метку приёма");
        // F5: перечитанная история отдаёт ту же метку — баллон и запись не разъехались.
        var reloaded = await _sut.GetHistoryAsync(session.Id);
        reloaded.OfType<StoredUserMessage>().Should().ContainSingle()
            .Which.Timestamp.Should().Be(live.Timestamp);
        AssertModelNotCalledStatic(adapter);
        _sut.GetPending(session.Id).Should().BeEmpty("второй записи того же steerId нет");
    }

    // ─── Вспомогательное (образцы TurnIntakeSteeringTests) ───────────────────────────

    // ─── 11. AG-3: доверенный агент (chats_send) — уточнение ИДУЩЕГО хода ─────────────
    //
    // AG-3 открыла существующий stdin steering доверенному агенту: режим доезжает до ядра из
    // единственного резолвера (SessionMessagingService), приём — общий с человеческим
    // (TrySteerIntakeAsync), ДО постановки в очередь. Инварианты раздела:
    //  • принято: ровно один TrySteerAsync, Pending=0, Interrupt=0, нового SendMessageAsync
    //    (нового хода модели) нет, исход — Steered;
    //  • отказ адаптера / Waiting / непустая очередь: ровно одна Agent-запись в очереди,
    //    Interrupt=0;
    //  • ожидатель один: его держит исходный вызов, второго ожидателя и второго result нет.

    private const string AgentSteerText = "уточнение от доверенного агента";

    [Fact]
    public async Task AgentSteer_WorkingAccepted_NoPendingNoInterrupt()
    {
        var (session, entry, adapter, _, sender) = await MkSteerAgentChatAsync("a1-accepted");

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, senderChatName: "чат-отправитель",
            mode: DeliveryMode.Steer);

        result.Should().BeOfType<SendAndWaitResult.Steered>("текст принят ИДУЩИМ ходом");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Once,
            "уточнение принято ровно один раз");
        _sut.GetPending(session.Id).Should().BeEmpty("Pending=0: сообщение не стояло в очереди");
        adapter.Verify(a => a.Interrupt(), Times.Never, "Interrupt=0: steer не рвёт рабочий ход");
        AssertModelNotCalledStatic(adapter); // нового хода модели нет: нового SendMessageAsync=0
        // История и live несут имена отправителя и одну метку (контракт соседей AG-3).
        UserMessagesInHistory(entry).Should().Be(1, "история +1");
        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Single();
        stored.SenderPersonaId.Should().Be(sender.Id, "имя отправителя дошло до истории");
        var live = Sent<UserMessageMessage>().Should().ContainSingle("live +1").Subject;
        live.SenderPersonaId.Should().Be(sender.Id);
        live.SenderChatName.Should().Be("чат-отправитель",
            "живая лента подписывает отправителя тем же именем, что и запись (S-SRV-5)");
        live.Timestamp.Should().Be(stored.Timestamp, "одна метка на историю и live");
        Sent<PendingMessagesMessage>().Should().BeEmpty("на принятом уточнении карточки очереди нет");
    }

    [Theory]
    [InlineData(SteerOutcome.Unsupported)]
    [InlineData(SteerOutcome.TurnEnded)]
    [InlineData(SteerOutcome.WriteFailed)]
    public async Task AgentSteer_Fallbacks_OneAgentPendingNoInterrupt(SteerOutcome decline)
    {
        var (session, entry, adapter, waiter, sender) =
            await MkSteerAgentChatAsync("a2-" + decline, outcome: decline);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, mode: DeliveryMode.Steer);

        result.Should().BeOfType<SendAndWaitResult.Queued>($"отказ {decline} — прежняя очередь");
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent,
            "ровно одна агентская запись: ни дубля, ни SteerRestore");
        adapter.Verify(a => a.Interrupt(), Times.Never, "отказ приёма steer тоже не рвёт ход");
        UserMessagesInHistory(entry).Should().Be(0, "отказанный приём историю не пишет");
        Sent<UserMessageMessage>().Should().BeEmpty("live-баллона на отказе нет");
        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(waiter,
            "отказ приёма чужой ожидатель не трогает");
    }

    [Fact]
    public async Task AgentSteer_Waiting_QueuesWithoutInterrupt()
    {
        var (session, entry, adapter, _, sender) =
            await MkSteerAgentChatAsync("a2-waiting", SessionStatus.Waiting);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, mode: DeliveryMode.Steer);

        result.Should().BeOfType<SendAndWaitResult.Queued>("Waiting не стирится: предикат пускает только Working");
        adapter.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()), Times.Never,
            "не-Working в stdin живого прогона не идёт");
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent);
        adapter.Verify(a => a.Interrupt(), Times.Never,
            "steer не рвёт и Waiting (разрез 92e77822 §2); в Waiting рвёт только Queue/Preempt");
    }

    [Fact]
    public async Task AgentSteer_AwaitedWorking_KeepsSingleWaiterAndResult()
    {
        var (session, entry, adapter, original, sender) = await MkSteerChatWithRealTurnAsync("a3-single");

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.FromSeconds(5),
            agentDepth: 1, senderPersonaId: sender.Id, mode: DeliveryMode.Steer);

        result.Should().BeOfType<SendAndWaitResult.Steered>(
            "отправителю — только Steered: результат чужого хода он не забирает");
        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(original,
            "нового ожидателя нет: результат держит исходный");
        // В модель ушёл только первый запрос: уточнение — не новый ход (первый вызов
        // SendMessageAsync здесь свой, он от первого вызова).
        adapter.Verify(a => a.SendMessageAsync(AgentSteerText, It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once(), "ровно один ход — первый");
        _sut.GetPending(session.Id).Should().BeEmpty();
        adapter.Verify(a => a.Interrupt(), Times.Never);

        // Штатный конец того же хода: его ожидатель резолвится ровно один раз — агрегированным
        // result, в котором уточнение уже часть разговора (оно в stdin и в истории).
        var acc = GetAccumulator(entry);
        await InvokeOnMessageAsync(session.Id, acc, new TextDeltaMessage("ответ с учётом уточнения"), TestRunId);
        await InvokeOnMessageAsync(session.Id, acc, new ResultMessage("success", 10, 1, null, null), TestRunId);

        ((object?)GetTurnWaiter(entry)).Should().BeNull("терминал снимает ожидателя");
        original.Task.IsCompleted.Should().BeTrue("исходный ожидатель разрешён, а не брошен");
        var turn = await original.Task;
        turn.Succeeded.Should().BeTrue();
        turn.Reply.Should().Contain("ответ с учётом уточнения",
            "один агрегированный result исходного хода");
        UserMessagesInHistory(entry).Should().Be(2,
            "первоначальный запрос + принятое уточнение: второго сообщения нет");
    }

    // Гейты — общие с человеческим путём: ни чужой Working-ход без ожидателя, ни непустая
    // очередь, ни цикл «до готово» агентскому уточнению не отдаются (список — тот же, что у
    // Section 3–10 для хаба).
    [Fact]
    public async Task AgentSteer_Gates_NoSteerWhenTurnNotAwaitedOrQueueBusy()
    {
        // (а) Working без живого ожидателя — ход человека: агентское уточнение в его stdin не идёт.
        var (plainSession, plainEntry, plainAdapter) = await MkSteerChatAsync("a4-no-waiter");
        var plain = await _sut.SendMessageAndWaitAsync(plainSession.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: null, mode: DeliveryMode.Steer);
        plain.Should().BeOfType<SendAndWaitResult.Queued>();
        AssertTrySteerNever(plainAdapter);
        plainAdapter.Verify(a => a.Interrupt(), Times.Never, "steer не рвёт и на отказе по гейту");
        _sut.GetPending(plainSession.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent);

        // (б) Непустая очередь: новое уточнение в неё же, в stdin не лезет.
        var (queuedSession, queuedEntry, queuedAdapter, _, _) = await MkSteerAgentChatAsync("a4-queue");
        EnqueueAgent(queuedEntry, "стоящий в очереди доклад");
        var queued = await _sut.SendMessageAndWaitAsync(queuedSession.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: null, mode: DeliveryMode.Steer);
        queued.Should().BeOfType<SendAndWaitResult.Queued>();
        AssertTrySteerNever(queuedAdapter);
        _sut.GetPending(queuedSession.Id).Should().HaveCount(2);

        // (в) Цикл «до готово»: сообщение ждёт конца ВСЕГО цикла, как раньше.
        var (loopSession, loopEntry, loopAdapter, _, _) = await MkSteerAgentChatAsync("a4-loop");
        loopSession.WorkLoop = new SessionWorkLoop();
        var loop = await _sut.SendMessageAndWaitAsync(loopSession.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: null, mode: DeliveryMode.Steer);
        loop.Should().BeOfType<SendAndWaitResult.Queued>();
        AssertTrySteerNever(loopAdapter);
        _sut.GetPending(loopSession.Id).Should().ContainSingle();
    }

    // AG-3-REWORK (дефект 0c9b0f78, ревью 712affd1): агентский стир минует маршрутный
    // вердикт — та же реплика человека ушла бы в очередь (матрица SteerGate: Zone,
    // ChildRoute), а агентский текст шёл прямо в stdin прогона. Ранний ChildTurnRefusal
    // в SendMessageAndWaitAsync (H-W4-73) гасит только детского автора; зона и живой
    // детский маршрут — ровно то, что миновалось. Вердикт теперь общий: та же
    // SteeringRefusalAsync, отказ → прежняя очередь без Interrupt и без записи в stdin.
    public enum AgentRouteGate { Zone, ChildRoute }

    [Theory]
    [InlineData(AgentRouteGate.Zone)]
    [InlineData(AgentRouteGate.ChildRoute)]
    public async Task AgentSteer_RouteRefusal_QueuesWithoutSteer(AgentRouteGate gate)
    {
        var (session, entry, adapter, waiter, sender) = await MkSteerAgentChatAsync("a5-" + gate);
        switch (gate)
        {
            case AgentRouteGate.Zone:
                SetPrivateField(Intake, "_settings", new SteeringSettingsProbe { ZoneRefusal = "вне зоны" });
                break;
            case AgentRouteGate.ChildRoute:
                // Владелец-отправитель (TestUserId = резолв владельца проекта) — ранний
                // авторский отказ его пропускает: отказ даёт именно маршрутный вердикт,
                // тот же сценарий, что SteerGate.ChildRoute для человека.
                session.ChildSpace = "lessons";
                SetPrivateField(Intake, "_settings", new SteeringSettingsProbe { ChildRouteRefusal = "маршрут не тот" });
                break;
        }

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, mode: DeliveryMode.Steer,
            senderUserId: TestUserId);

        result.Should().BeOfType<SendAndWaitResult.Queued>(
            $"отказ маршрута ({gate}) — прежняя очередь, не stdin: Steered невозможен");
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent,
            "ровно одна агентская запись: ни дубля, ни SteerRestore");
        adapter.Verify(a => a.Interrupt(), Times.Never, "отказ маршрута не рвёт чужой ход");
        UserMessagesInHistory(entry).Should().Be(0, "отказанный маршрут историю не пишет");
        Sent<UserMessageMessage>().Should().BeEmpty("live-баллона на отказе нет");
        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(waiter,
            "отказ маршрута чужой ожидатель не трогает");
    }

    // ─── AG-4. Restore агентского steer: авторство переживает восстановление ─────────

    // Инварианты раздела:
    //  • AgentSteerRestore — appended в конец enum, прежние числовые значения не сдвинуты;
    //  • restore, repair и model replay агентского стира несут ту же атрибуцию и метку, что
    //    были при приёме (persona/origin/chatName/depth/userTs), и не превращаются в
    //    человеческий SteerRestore: kind=agent, доставка — QueueAgent/agent replay;
    //  • repair (без требования модели) не поднимает хода и не зовёт модель;
    //  • два restore одного steerId — одна запись; поздний вызов после dequeue — no-op.
    // Ожидатель и result — прежние (никакого нового ожидателя agent replay не заводит).

    private const string Ag4Origin = "другое-место";
    private const string Ag4ChatName = "чат-отправитель";

    [Fact]
    public void AgentSteerRestore_EnumAppended()
    {
        ((int)PendingKind.Agent).Should().Be(0);
        ((int)PendingKind.User).Should().Be(1);
        ((int)PendingKind.Report).Should().Be(2);
        ((int)PendingKind.SteerRestore).Should().Be(3);
        ((int)PendingKind.AgentSteerRestore).Should().Be(4,
            "новое значение дописано в конец: прежние числа не сдвинуты (контракт соседей)");
    }

    // Полный путь агентского стира с дырой истории: собственный restore сервера (дописка) +
    // поздний вердик адаптера «не доказано» (подъём до model replay) + штатная доставка.
    // На каждом звене — одно авторство и одна метка; доставка — ровно одна model replay.
    [Fact]
    public async Task AgentSteerRestore_PreservesAttribution_ReplayOnce()
    {
        var (session, entry, adapter, waiter, sender) = await MkSteerAgentChatAsync("ag4-attribution");
        var barrier = new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 };
        SwapHistory(barrier);
        var acceptedEvents = SubscribeHumanMessageAccepted();

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, senderOrigin: Ag4Origin,
            senderChatName: Ag4ChatName, mode: DeliveryMode.Steer);
        result.Should().BeOfType<SendAndWaitResult.Steered>();

        // Собственная постановка приёма (история не записана): агентская restore-запись со
        // всей атрибуцией и меткой приёма — не человеческий SteerRestore.
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore);
        placed.SteerModelReplay.Should().BeFalse("о доставке ещё ничего не сказано");
        placed.SenderPersonaId.Should().Be(sender.Id);
        placed.SenderOrigin.Should().Be(Ag4Origin);
        placed.SenderChatName.Should().Be(Ag4ChatName);
        placed.AgentDepth.Should().Be(1);
        placed.IntakeTimestampMs.Should().BeGreaterThan(0, "метка приёма перенесена в запись");

        // Поздний вердик адаптера («не доказано») — поднимает стоящую запись, kind не меняет.
        var steerId = placed.SteerId!;
        lock (entry.PendingLock)
            entry.SteerIntakes[steerId] = new SteerIntakeState(steerId, AgentSteerText,
                TurnIntake.SteerSource.Agent, null, sender.Id, Ag4Origin, Ag4ChatName, null, 1) { Finished = true };
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, AgentSteerText, steerId)).Should().BeTrue();
        placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore, "подъём не перебивает kind");
        placed.SteerModelReplay.Should().BeTrue();
        entry.SteerIntakes.Should().BeEmpty("состояние прочитано этим вызовом");

        // Штатная доставка поднятой записи: agent replay.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, placed);

        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entry) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entry).Should().Be(1, "история ровно одна");
        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Single();
        stored.SenderPersonaId.Should().Be(sender.Id, "автор дошёл до истории");
        stored.SenderChatName.Should().Be(Ag4ChatName);
        stored.ViaAgent.Should().BeTrue("реплика осталась агентской и в истории");
        stored.SenderUserId.Should().BeNull("у агентской реплики нет автора-человека");
        stored.Timestamp.Should().Be(placed.IntakeTimestampMs,
            "метка истории — метка приёма, не момент доставки (W6-REPAIR)");
        var live = Sent<UserMessageMessage>().Should().ContainSingle("live ровно один").Subject;
        live.SenderPersonaId.Should().Be(sender.Id);
        live.SenderChatName.Should().Be(Ag4ChatName);
        live.Timestamp.Should().Be(stored.Timestamp, "одна метка на историю и live");
        AssertModelSent(adapter, 1); // ровно одна model replay
        _sut.GetPending(session.Id).Should().BeEmpty();
        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(waiter,
            "agent replay не заводит нового ожидателя: результат держит исходный");
        (await WaitForNoEventsAsync(acceptedEvents)).Should().BeEmpty(
            "HumanMessageAccepted нет: это не ответ человека");
    }

    // Repair без model replay: дописывается ровно недостающее, хода нет, модель не зовётся,
    // HumanMessageAccepted нет. Метка дописки — метка приёма (та же, что у истории).
    [Fact]
    public async Task AgentSteerRestore_Repair_DoesNotReplayModel()
    {
        var (session, entry, adapter, _, sender) = await MkSteerAgentChatAsync("ag4-repair");
        var barrier = new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 };
        SwapHistory(barrier);
        var acceptedEvents = SubscribeHumanMessageAccepted();

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, senderOrigin: Ag4Origin,
            senderChatName: Ag4ChatName, mode: DeliveryMode.Steer);
        result.Should().BeOfType<SendAndWaitResult.Steered>();
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore);
        placed.SteerModelReplay.Should().BeFalse();

        // Позднего вердикта адаптера нет — запись остаётся дописывающей. Штатная доставка.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, placed);

        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entry) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entry).Should().Be(1, "дописывается ровно недостающее");
        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Single();
        stored.SenderPersonaId.Should().Be(sender.Id);
        stored.ViaAgent.Should().BeTrue();
        stored.Timestamp.Should().Be(placed.IntakeTimestampMs, "дописка несёт метку приёма");
        var live = Sent<UserMessageMessage>().Should().ContainSingle("live дописан ровно один").Subject;
        live.SenderPersonaId.Should().Be(sender.Id);
        live.SenderChatName.Should().Be(Ag4ChatName);
        live.Timestamp.Should().Be(stored.Timestamp);
        AssertModelNotCalledStatic(adapter); // хода нет: модель не трогается
        session.Status.Should().Be(SessionStatus.Active, "repair не поднимает ход");
        (await WaitForNoEventsAsync(acceptedEvents)).Should().BeEmpty();
    }

    // Гонка двух restore одного steerId (собственная постановка приёма без модели vs поздний
    // «не доказано» с моделью): барьер фиксирует переплетение «оба прошли проверку ключа».
    // Итог — одна агентская запись, поднятая до model replay, и одна доставка.
    [Fact]
    public async Task AgentSteerRestore_RaceSameSteerId_SingleDelivery()
    {
        var (session, entry, adapter, _, sender) = await MkSteerAgentChatAsync("ag4-race");
        var queue = (PendingQueueService)typeof(SessionManager)
            .GetField("_pending", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(_sut)!;

        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var enter = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        queue.TestBarrierBeforeClaimAsync = (kind, _, modelReplay) =>
        {
            if (kind != PendingKind.AgentSteerRestore || !modelReplay) return Task.CompletedTask;
            enter.TrySetResult(true);
            return gate.Task;
        };

        var method = typeof(TurnProcessHost)
            .GetMethod("EnqueueOrUpgradeSteerAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
        // Одно состояние той же пары на оба вызова: из него берутся авторство и метка.
        var pairState = new SteerIntakeState("ag4-race-1", AgentSteerText,
            TurnIntake.SteerSource.Agent, null, sender.Id, Ag4Origin, Ag4ChatName, null, 1)
            { Finished = true, UserTs = 1_764_000_000_000L };
        async Task<bool> CallAsync(bool modelReplay)
        {
            var task = (Task<bool>)method.Invoke(ProcessHost, [session.Id, entry, pairState, modelReplay])!;
            await task;
            return task.Result;
        }
        var serverCall = Task.Run(() => CallAsync(false));
        var lateCall = Task.Run(() => CallAsync(true));

        await WaitForConditionAsync(() => enter.Task.IsCompleted, TimeSpan.FromSeconds(5));
        (await serverCall).Should().BeTrue("первая постановка удалась");
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore);
        placed.SteerModelReplay.Should().BeFalse("поздний вызов ещё не поднимал");
        gate.TrySetResult(true);
        var both = Task.WhenAll(serverCall, lateCall);
        if (await Task.WhenAny(both, Task.Delay(TimeSpan.FromSeconds(10))) != both)
            throw new TimeoutException("гонка не завершилась");
        await both;
        queue.TestBarrierBeforeClaimAsync = null;

        (await lateCall).Should().BeTrue("ключ занят — Duplicate не отказ и не потеря");
        placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore, "второй записи той же пары нет");
        placed.SteerModelReplay.Should().BeTrue("поздний поднял поставленную запись");
        placed.SenderPersonaId.Should().Be(sender.Id);
        placed.AgentDepth.Should().Be(1);
        placed.IntakeTimestampMs.Should().Be(1_764_000_000_000L,
            "метка первой постановки не переписана поздним вызовом");

        // Конечное состояние полного цикла: одна agent replay-доставка.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, placed);
        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entry) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entry).Should().Be(1, "история ровно одна");
        GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Single()
            .Timestamp.Should().Be(1_764_000_000_000L, "та же метка, что в записи");
        AssertModelSent(adapter, 1);
        _sut.GetPending(session.Id).Should().BeEmpty();
    }

    // Поздний restore после dequeue (запись уже изъята drain'ом): ключ занят — no-op под
    // любой полнотой очереди. Pending/history/live/model replay не прибавляются, ложного
    // отказа нет. Очередь набита до потолка: без проверки ключа поздний вызов дошёл бы до
    // QueueFull и вернул false — «потерянное» о тексте, который уже прошёл свою доставку
    // (тот же Major W5-BLOCKERS, что держит FullQueue_KeyAlreadyClaimed_LateCallUpgradesNotLost).
    // Мутация «снять проверку ClaimedSteerIds в EnqueueOrUpgradeSteerAsync»: краснеет ровно
    // этот тест (BeTrue → false).
    [Fact]
    public async Task AgentSteerRestore_RepeatedRestoreAfterDequeue_NoOp()
    {
        var (session, entry, adapter, _, sender) = await MkSteerAgentChatAsync("ag4-noop");
        var barrier = new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 };
        SwapHistory(barrier);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, senderChatName: Ag4ChatName, mode: DeliveryMode.Steer);
        result.Should().BeOfType<SendAndWaitResult.Steered>();
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        var steerId = placed.SteerId!;

        // Очередь до последней свободной ( Working, разбора нет), затем запись изъята drain'ом
        // и очередь добита до потолка: поздний вызов проверяется на полной очереди, где
        // «текст уже ушёл» не должен стать QueueFull.
        for (var i = 0; i < PendingQueueService.MaxPendingPerSession - 1; i++)
            (await _sut.SendMessageAsync(session.Id, $"сообщение в очередь {i}", [],
                senderUserId: TestUserId)).Should().Be(SendUserOutcome.Queued);
        lock (entry.PendingLock) entry.Pending.RemoveAt(0); // штатное изъятие перед доставкой
        (await _sut.SendMessageAsync(session.Id, "последняя свободная", [],
            senderUserId: TestUserId)).Should().Be(SendUserOutcome.Queued);
        _sut.GetPending(session.Id).Should().HaveCount(PendingQueueService.MaxPendingPerSession);

        // Поздний вердик адаптера по тому же steerId.
        lock (entry.PendingLock)
            entry.SteerIntakes[steerId] = new SteerIntakeState(steerId, AgentSteerText,
                TurnIntake.SteerSource.Agent, null, sender.Id, null, Ag4ChatName, null, 1) { Finished = true };
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, AgentSteerText, steerId)).Should().BeTrue(
            "текст уже прошёл свою доставку — полная очередь не отказ и не потеря");

        _sut.GetPending(session.Id).Should().NotContain(p => p.SteerId == steerId, "второй записи нет");
        UserMessagesInHistory(entry).Should().Be(0, "no-op не дописывает историю");
        Sent<UserMessageMessage>().Should().BeEmpty("no-op не дописывает live");
        AssertModelNotCalledStatic(adapter);
        entry.SteerIntakes.Should().BeEmpty();
    }

    // AG-4-REWORK (ревью 67c7e869, major): предикат допуска AG-3 — «персона ИЛИ глубина»
    // (SteeringAdapterFor), поэтому доверенная агентская подача может нести персону без
    // X-Agent-Depth (SessionMessagingService: глубина остаёт fallback 0). Kind восстановления
    // обязан совпадать с источником подачи, а не с глубиной: persona-only стир —
    // AgentSteerRestore даже при agentDepth = 0. Иначе реплика получала человеческий
    // SteerRestore: HumanMessageAccepted, снимок хода в композере по «Стоп» и человеческое
    // продолжение WorkLoop. Мутация «вернуть выбор kind по AgentDepth» красит ровно этот
    // тест (persona-only — единственный случай «агент по источнику, не по глубине»).
    [Fact]
    public async Task AgentSteerRestore_PersonaOnlyDepthZero_KeepsAgentKind()
    {
        var (session, entry, adapter, _, sender) = await MkSteerAgentChatAsync("ag4-persona-only");
        var barrier = new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 };
        SwapHistory(barrier);
        var acceptedEvents = SubscribeHumanMessageAccepted();

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 0, senderPersonaId: sender.Id, senderOrigin: Ag4Origin,
            senderChatName: Ag4ChatName, mode: DeliveryMode.Steer);
        result.Should().BeOfType<SendAndWaitResult.Steered>(
            "доверенная агентская подача несёт персону — предикат пропускает её и без глубины");

        // Собственная постановка приёма (история не записана): kind — по источнику приёма.
        var placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore,
            "источник подачи — агент: глубина подачи на выбор kind не влияет");
        placed.AgentDepth.Should().Be(0, "глубина остаётся отдельной атрибуцией и доезжает до доставки");
        placed.SenderPersonaId.Should().Be(sender.Id);

        // Поздний вердик адаптера («не доказано») поднимает стоящую запись до model replay —
        // kind подъём не меняет.
        var steerId = placed.SteerId!;
        lock (entry.PendingLock)
            entry.SteerIntakes[steerId] = new SteerIntakeState(steerId, AgentSteerText,
                TurnIntake.SteerSource.Agent, null, sender.Id, Ag4Origin, Ag4ChatName, null, 0)
                { Finished = true };
        (await ProcessHost.RestoreSteerCoreAsync(session.Id, AgentSteerText, steerId)).Should().BeTrue();
        placed = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore, "подъём не перебивает kind");
        placed.SteerModelReplay.Should().BeTrue();

        // WorkLoop: агентская restore-запись не продолжение цикла (тот же состав, что у
        // гейта ContinueWorkLoopAsync и dispatch-гейта постановки).
        PendingQueueService.HasContinuingPending(entry).Should().BeFalse(
            "агентская реплика не будит WorkLoop как человеческое продолжение");

        // Штатная доставка поднятой записи: agent replay — без события «человек ответил»
        // и без снимка хода в композере.
        session.Status = SessionStatus.Active;
        lock (entry.PendingLock) entry.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", session.Id, entry, placed);

        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entry) == 1, TimeSpan.FromSeconds(5));
        AssertModelSent(adapter, 1); // реплика ушла модели ровно один раз — агентской веткой
        entry.CurrentTurnSnapshot.Should().BeNull(
            "реплика агента не возвращается в композер по «Стоп»");
        (await WaitForNoEventsAsync(acceptedEvents)).Should().BeEmpty(
            "HumanMessageAccepted нет: это не ответ человека");
    }

    // ─── R1-4. Restore auto-steer: одна запись, один replay, повтор — no-op ────────────
    // Auto-ход исполнителя принимает уточнение через fenced-шов (R1-3), но история приёма
    // срывается: сервер ставит AgentSteerRestore с исходной атрибуцией. Инварианты:
    //  • Accepted+сбой доказательства даёт ОДНУ запись history/live с атрибуцией приёма;
    //  • запись переживает рестарт (pending.json) ровно одна, с той же меткой;
    //  • два restore одного steerId — одна запись; repair модель не зовёт; подъём до
    //    model replay даёт максимум один прогон модели; replay не наследует auto-маркер;
    //  • повторный restore после dequeue — no-op; TurnWaiter у auto-хода не появляется.
    // Мутации: снять защиту повторного restore (внешняя проверка ClaimedSteerIds и CAS в
    // EnqueuePendingAsync) — краснеет этот тест (вторая запись после dequeue); создать
    // waiter/второй restore — краснят проверки ContainSingle и TurnWaiter=null.
    [Fact]
    public async Task TaskExecutorAutoSteer_RestoreTwice_SingleRecordSingleReplay()
    {
        // ── A. Accepted, история приёма сорвалась → repair без модели ──
        var (sessionA, entryA, adapterA, fencedA, senderA) = await MkFencedAgentChatAsync("auto-restore-repair");
        entryA.ActiveTaskExecutorAutoTurn = true;
        SwapHistory(new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 });
        var acceptedEvents = SubscribeHumanMessageAccepted();

        var resultA = await _sut.SendMessageAndWaitAsync(sessionA.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: senderA.Id, senderOrigin: Ag4Origin,
            senderChatName: Ag4ChatName, mode: DeliveryMode.Steer, senderUserId: TestUserId,
            allowFencedSteer: true);
        resultA.Should().BeOfType<SendAndWaitResult.Steered>("fenced auto-ход принял уточнение");
        fencedA.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()), Times.Once);
        AssertTrySteerNever(adapterA);
        ((object?)GetTurnWaiter(entryA)).Should().BeNull("у auto-хода ожидателя нет и он не появился");

        var placed = _sut.GetPending(sessionA.Id).Should().ContainSingle().Subject;
        placed.Kind.Should().Be(PendingKind.AgentSteerRestore);
        placed.SteerModelReplay.Should().BeFalse("о доставке ничего не известно — repair без модели");
        placed.SenderPersonaId.Should().Be(senderA.Id);
        placed.SenderOrigin.Should().Be(Ag4Origin);
        placed.SenderChatName.Should().Be(Ag4ChatName);
        placed.AgentDepth.Should().Be(1);
        placed.IntakeTimestampMs.Should().BeGreaterThan(0, "метка приёма перенесена в запись");
        var steerIdA = placed.SteerId!;
        var intakeTsA = placed.IntakeTimestampMs;

        // Рестарт: запись переживает подъём с диска ровно одна, атрибуция и метка те же.
        var restarted = BuildSecondManager();
        var restored = restarted.GetPending(sessionA.Id).Should().ContainSingle().Subject;
        restored.Kind.Should().Be(PendingKind.AgentSteerRestore);
        restored.SteerId.Should().Be(steerIdA, "второго restore после рестарта нет");
        restored.SenderPersonaId.Should().Be(senderA.Id);
        restored.AgentDepth.Should().Be(1);
        restored.IntakeTimestampMs.Should().Be(intakeTsA);

        // Repair: дописка без модели, ровно одна история/live, auto-маркер не наследуется.
        sessionA.Status = SessionStatus.Active;
        lock (entryA.PendingLock) entryA.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", sessionA.Id, entryA, placed);
        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entryA) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entryA).Should().Be(1);
        Sent<UserMessageMessage>().Should().ContainSingle();
        AssertModelNotCalledStatic(adapterA);
        // Repair хода не поднимает: маркер идущего auto-хода им не переписывается. Снимает его
        // только начало следующего хода — на нём и проверяется «replay без auto-маркера» ниже.
        entryA.ActiveTaskExecutorAutoTurn.Should().BeTrue(
            "repair не начинает нового хода и не трогает признак идущего");
        (await WaitForNoEventsAsync(acceptedEvents)).Should().BeEmpty(
            "auto-steer — не ответ человека: HumanMessageAccepted не публикуется");

        // Повторный restore после dequeue — no-op: ключ занят, второй доставки нет.
        (await ProcessHost.RestoreSteerCoreAsync(sessionA.Id, AgentSteerText, steerIdA)).Should().BeTrue(
            "текст уже прошёл свою доставку — это дедуп, а не потеря");
        _sut.GetPending(sessionA.Id).Should().BeEmpty("второй записи нет");
        UserMessagesInHistory(entryA).Should().Be(1);
        Sent<UserMessageMessage>().Should().ContainSingle();
        AssertModelNotCalledStatic(adapterA);

        // ── B. Поздний restore поднимает запись до model replay; replay ровно один ──
        ClearSent(); // лента живых сообщений общая на фикстуру — считаем только сценарий B
        var (sessionB, entryB, adapterB, _, senderB) = await MkFencedAgentChatAsync("auto-restore-replay");
        entryB.ActiveTaskExecutorAutoTurn = true;
        SwapHistory(new BarrierHistory(SteerConfig()) { FailFirstSaves = 1 });
        var acceptedEventsB = SubscribeHumanMessageAccepted();

        var resultB = await _sut.SendMessageAndWaitAsync(sessionB.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: senderB.Id, senderOrigin: Ag4Origin,
            senderChatName: Ag4ChatName, mode: DeliveryMode.Steer, senderUserId: TestUserId,
            allowFencedSteer: true);
        resultB.Should().BeOfType<SendAndWaitResult.Steered>();
        var placedB = _sut.GetPending(sessionB.Id).Should().ContainSingle().Subject;
        placedB.Kind.Should().Be(PendingKind.AgentSteerRestore);
        placedB.SteerModelReplay.Should().BeFalse();
        var steerIdB = placedB.SteerId!;
        var intakeTsB = placedB.IntakeTimestampMs;

        // Два restore одного steerId одновременно — одна запись, поднятая до replay.
        var first = Task.Run(() => ProcessHost.RestoreSteerCoreAsync(sessionB.Id, AgentSteerText, steerIdB));
        var second = Task.Run(() => ProcessHost.RestoreSteerCoreAsync(sessionB.Id, AgentSteerText, steerIdB));
        (await Task.WhenAll(first, second)).Should().OnlyContain(ok => ok);
        placedB = _sut.GetPending(sessionB.Id).Should().ContainSingle().Subject;
        placedB.SteerId.Should().Be(steerIdB, "два restore одного steerId — одна запись");
        placedB.SteerModelReplay.Should().BeTrue("поздний вердикт поднял до полной replay");
        placedB.SenderPersonaId.Should().Be(senderB.Id, "атрибуция приёма не переписана");
        placedB.IntakeTimestampMs.Should().Be(intakeTsB, "метка приёма не переписана");

        // Третий restore — no-op: та же одна запись.
        (await ProcessHost.RestoreSteerCoreAsync(sessionB.Id, AgentSteerText, steerIdB)).Should().BeTrue();
        _sut.GetPending(sessionB.Id).Should().ContainSingle();

        // Доставка: ровно один model replay, маркер auto снят, ожидателя нет.
        sessionB.Status = SessionStatus.Active;
        lock (entryB.PendingLock) entryB.Pending.RemoveAt(0);
        await InvokePrivateAsync("DeliverPendingAsync", sessionB.Id, entryB, placedB);
        await WaitForConditionAsync(() => UserMessagesInHistoryStatic(entryB) == 1, TimeSpan.FromSeconds(5));
        UserMessagesInHistory(entryB).Should().Be(1);
        Sent<UserMessageMessage>().Should().ContainSingle();
        AssertModelSent(adapterB, 1);
        entryB.ActiveTaskExecutorAutoTurn.Should().BeFalse("replay не наследует auto-маркер исполнителя");
        ((object?)GetTurnWaiter(entryB)).Should().BeNull("replay не заводит ожидателя");
        (await WaitForNoEventsAsync(acceptedEventsB)).Should().BeEmpty(
            "auto-steer — не ответ человека: HumanMessageAccepted не публикуется");
    }

    // Занятый auto-ход исполнителя с fenced-адаптером и БЕЗ awaited-ожидателя: та же форма,
    // что у R1-3, плюс персона-отправитель для атрибуции приёма.
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter,
        Mock<ITurnFencedSteeringAdapter> Fenced, Persona Sender)> MkFencedAgentChatAsync(string suffix)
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
        fenced.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()))
            .ReturnsAsync(SteerOutcome.Accepted);
        SetProcess(entry, adapter.Object);
        var sender = MkPersona("отправитель-" + suffix, null, session.ProjectId!);
        return (session, entry, adapter, fenced, sender);
    }

    // ─── B2. Пути 3 и 4: fenced-steer в ход без ожидателя ───────────────────────────────

    // B2: актор идущего хода — та же точка, что у реальной подачи (SessionManager.NoteTurnActor).
    private void NoteTurnActorOn(SessionEntry entry, string? actor, bool fromHuman) =>
        typeof(SessionManager).GetMethod("NoteTurnActor", BindingFlags.NonPublic | BindingFlags.Instance)!
            .Invoke(_sut, [entry, actor, fromHuman]);

    // Путь 3: ход исполнителя после доставки из очереди (без ожидателя и без человеческого
    // актора). Уточнение входит в тот же ход, атрибуция приёма — лицом персоны-отправителя.
    [Fact]
    public async Task B2_FencedSteer_DrainedTurn_SteeredWithPersonaAttribution()
    {
        var (session, entry, adapter, fenced, sender) = await MkFencedAgentChatAsync("b2-drained");
        entry.ActiveTaskExecutorAutoTurn.Should().BeFalse("drain-ход не первичный auto-ход исполнителя");

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, mode: DeliveryMode.Steer,
            senderUserId: TestUserId, allowFencedSteer: true);

        result.Should().BeOfType<SendAndWaitResult.Steered>("ход без актора принимает доверенное уточнение");
        fenced.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()),
            Times.Once);
        AssertTrySteerNever(adapter);
        _sut.GetPending(session.Id).Should().BeEmpty();
        adapter.Verify(a => a.Interrupt(), Times.Never);
        ((object?)GetTurnWaiter(entry)).Should().BeNull();
        UserMessagesInHistory(entry).Should().Be(1);
        Sent<UserMessageMessage>().Should().ContainSingle("live-баллон с подписью персоны-отправителя")
            .Which.SenderPersonaId.Should().Be(sender.Id);
    }

    // Путь 4 с чужим актором: агент не вписывается в ход участника — очередь без прерывания,
    // fence не зовётся, история и live не трогаются.
    [Fact]
    public async Task B2_FencedSteer_HumanTurnForeignActor_QueuedWithoutInterrupt()
    {
        var (session, entry, adapter, fenced, sender) = await MkFencedAgentChatAsync("b2-human-foreign");
        NoteTurnActorOn(entry, TestUserId, fromHuman: true);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, AgentSteerText, TimeSpan.Zero,
            agentDepth: 1, senderPersonaId: sender.Id, mode: DeliveryMode.Steer,
            senderUserId: "чужой-актор", allowFencedSteer: true);

        result.Should().BeOfType<SendAndWaitResult.Queued>("чужой актор в чужой ход не вписывается");
        fenced.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()),
            Times.Never);
        AssertTrySteerNever(adapter);
        var pending = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        pending.Kind.Should().Be(PendingKind.Agent);
        pending.SenderPersonaId.Should().Be(sender.Id, "атрибуция очереди не потеряна");
        adapter.Verify(a => a.Interrupt(), Times.Never, "очередь steer'а ход не рвёт");
        ((object?)GetTurnWaiter(entry)).Should().BeNull();
        UserMessagesInHistory(entry).Should().Be(0);
        Sent<UserMessageMessage>().Should().BeEmpty();
    }

    // Подписка на шину того же контейнера, что резолвит фасад (образец — HumanMessageAcceptedTests):
    // для AG-4 нужен отрицательный факт «agent-подача не есть ответ человека».
    private List<ClaudeHomeServer.Services.Turn.HumanMessageAccepted> SubscribeHumanMessageAccepted()
    {
        var events = new List<ClaudeHomeServer.Services.Turn.HumanMessageAccepted>();
        var bus = (ClaudeHomeServer.Services.Turn.ITurnEventBus)typeof(SessionManager)
            .GetField("_turnEvents", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(_sut)!;
        bus.OnNotification<ClaudeHomeServer.Services.Turn.HumanMessageAccepted>(e =>
        {
            lock (events) events.Add(e);
            return Task.CompletedTask;
        }, "MidTurnSteeringPathTests.AG4");
        return events;
    }

    // Публикация fire-and-forget: короткий снимок с ожиданием — чтобы «пусто» не значило
    // «мой подписчик ещё не дошёл» (образец — WaitForEventsAsync в HumanMessageAcceptedTests).
    private static async Task<List<ClaudeHomeServer.Services.Turn.HumanMessageAccepted>> WaitForNoEventsAsync(
        List<ClaudeHomeServer.Services.Turn.HumanMessageAccepted> events)
    {
        await Task.Delay(150);
        lock (events) return events.ToList();
    }

    // Занятый чат с живым ожидателем awaited-хода и персоной-отправителем: та же форма
    // MkSteerChatAsync плюс белый приём ожидателя (образец — SessionManagerQueueTests) и
    // имена подачи: без них доверенный агент неотличим от служебной подачи, а без ожидателя
    // некому отдать результат.
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter,
        TaskCompletionSource<TurnResult> Waiter, Persona Sender)> MkSteerAgentChatAsync(
        string suffix, SessionStatus status = SessionStatus.Working,
        SteerOutcome outcome = SteerOutcome.Accepted)
    {
        var (session, entry, adapter) = await MkSteerChatAsync(suffix, status, outcome);
        var sender = MkPersona("отправитель-" + suffix, null, session.ProjectId!);
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);
        return (session, entry, adapter, waiter, sender);
    }

    // Та же фаза через настоящий первый вызов: прямой путь SendMessageAndWaitAsync сам
    // поднимает ожидатель и ведёт статус в Working (образец — SessionManagerQueueTests
    // «ПрямойРестХод…»). Нужен для того, чтобы «второго ожидателя нет» проверялось над
    // настоящим, а не подставленным.
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter,
        TaskCompletionSource<TurnResult> Waiter, Persona Sender)> MkSteerChatWithRealTurnAsync(
        string suffix)
    {
        var session = await MkFreeSessionWithStubAsync("a-" + suffix);
        var entry = (SessionEntry)GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()))
            .ReturnsAsync(SteerOutcome.Accepted);
        SetProcess(entry, adapter.Object);
        entry.Accumulator = new TurnAccumulator(new List<StoredMessage>());
        var sender = MkPersona("отправитель-" + suffix, null, session.ProjectId!);

        var first = await _sut.SendMessageAndWaitAsync(session.Id, "первоначальный запрос",
            TimeSpan.Zero, agentDepth: 1, senderPersonaId: sender.Id);
        first.Should().BeOfType<SendAndWaitResult.Running>("таймаут нулевой — первый ход не ждём");
        session.Status.Should().Be(SessionStatus.Working, "первый ход занят — второй идёт в него");
        var waiter = GetTurnWaiter(entry)
            ?? throw new InvalidOperationException("первый вызов не оставил ожидателя");
        return (session, entry, adapter, waiter, sender);
    }

    private IConfiguration SteerConfig() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        })
        .Build();

    // Подмена ChatHistoryService у роли истории (white-box): сбой записи нужен ровно в том
    // сервисе, через который идёт снимок приёма.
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
        var intake = (object)Intake;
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

    private async Task InvokePrivateAsync(string name, params object?[] args)
    {
        var result = InvokePrivate(name, args);
        if (result is Task task) await task;
    }

    // ChatHistoryService с боем/сбоем записи: сбой ровно в снимке приёма.
    // FailFirstSaves — падают первые N записей, дальше диск здоров (та же форма, что у
    // transient-сбоя на стенде: к концу хода запись проходит).
    private sealed class BarrierHistory(IConfiguration config) : ChatHistoryService(config)
    {
        public bool ThrowOnSave { get; init; }
        public int FailFirstSaves { get; init; }
        private int _saves;

        public override async Task SaveAsync(string id, List<StoredMessage> messages)
        {
            if (ThrowOnSave || ++_saves <= FailFirstSaves) throw new IOException("сбой записи истории (тест)");
            await base.SaveAsync(id, messages);
        }
    }

    // ChatSettings с подменёнными вердиктами зоны/детского маршрута (та же форма, что у
    // TurnIntakeSteeringTests): юниту не нужно поднимать живую сферу и ребёнка, а общий
    // вердикт в агентской ветке обязан сработать до записи в stdin.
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
