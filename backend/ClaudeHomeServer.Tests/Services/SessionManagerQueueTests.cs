using System.Diagnostics.Metrics;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Services.TriggerSources;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

public class SessionManagerQueueTests : SessionManagerTestBase
{
    [Theory]
    [InlineData(SessionStatus.Working)]
    [InlineData(SessionStatus.Waiting)]
    public async Task SendMessageAndWait_ЗанятаяСессия_СообщениеВОчередьАНеОтказ(SessionStatus status)
    {
        // Раньше сюда прилетал Busy → 409, и сообщение агента терялось
        var session = await MkBusySessionAsync("busy" + status, status);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "привет из другого чата",
            TimeSpan.FromSeconds(5));

        result.Should().BeOfType<SendAndWaitResult.Queued>()
            .Which.Position.Should().Be(1);
        _sut.GetPending(session.Id).Should().ContainSingle()
            .Which.Text.Should().Be("привет из другого чата");
    }

    [Fact]
    public async Task SendMessageAndWait_ОдинаковыйТекстОтТогоЖеОтправителя_НеДублируется()
    {
        // Прежний контракт chats_send советовал ретраить при отказе — наивный агент
        // насыпал бы очередь копиями одного сообщения
        var session = await MkBusySessionAsync("dup");
        await _sut.SendMessageAndWaitAsync(session.Id, "повтор", TimeSpan.Zero, senderPersonaId: "p-1");

        var again = await _sut.SendMessageAndWaitAsync(session.Id, "повтор", TimeSpan.Zero, senderPersonaId: "p-1");

        again.Should().BeOfType<SendAndWaitResult.Queued>().Which.Duplicate.Should().BeTrue();
        _sut.GetPending(session.Id).Should().HaveCount(1);
    }

    [Fact]
    public async Task SendMessageAndWait_ТотЖеТекстОтДругогоОтправителя_ЭтоРазныеСообщения()
    {
        var session = await MkBusySessionAsync("dup2");
        await _sut.SendMessageAndWaitAsync(session.Id, "готово?", TimeSpan.Zero, senderPersonaId: "p-1");

        await _sut.SendMessageAndWaitAsync(session.Id, "готово?", TimeSpan.Zero, senderPersonaId: "p-2");

        _sut.GetPending(session.Id).Should().HaveCount(2);
    }

    [Fact]
    public async Task SendMessageAndWait_ПереполненнаяОчередь_Отклоняет()
    {
        var session = await MkBusySessionAsync("full");
        for (var i = 0; i < 10; i++)
            await _sut.SendMessageAndWaitAsync(session.Id, $"сообщение {i}", TimeSpan.Zero);

        var overflow = await _sut.SendMessageAndWaitAsync(session.Id, "лишнее", TimeSpan.Zero);

        overflow.Should().BeOfType<SendAndWaitResult.QueueFull>().Which.Limit.Should().Be(10);
        _sut.GetPending(session.Id).Should().HaveCount(10, "лишнее не должно вытеснять принятое");
    }

    [Fact]
    public async Task SendMessageAndWait_ОчередьХранитИсточникИОтправителя()
    {
        var session = await MkBusySessionAsync("meta");

        await _sut.SendMessageAndWaitAsync(session.Id, "из соседнего проекта", TimeSpan.Zero,
            senderPersonaId: "p-9", senderOrigin: "Проект Альфа");

        var queued = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        queued.SenderPersonaId.Should().Be("p-9");
        queued.SenderOrigin.Should().Be("Проект Альфа");
        queued.Id.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public async Task ДоставкаИзОчереди_СохраняетИмяЧатаОтправителя_ВЖивомБаллонеИИстории()
    {
        // Имя чата-отправителя — подпись карточки очереди (PendingMessageDto). Стоявшее
        // в очереди сообщение доставляется с той же подписью: иначе межчатовый доклад
        // приходит в живую ленту «Авто: » без имени, а после перезагрузки теряет его
        // и в истории.
        var session = await MkBusySessionAsync("delivered-name", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = (SessionEntry)GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        entry.Accumulator = new TurnAccumulator(new List<StoredMessage>());

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "доклад из соседнего чата", TimeSpan.Zero,
            senderChatName: "Чат: починить билд");

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        _sut.GetPending(session.Id).Should().ContainSingle()
            .Which.SenderChatName.Should().Be("Чат: починить билд", "очередь хранит имя, как раньше");

        // Ход дожил до конца сам — очередь разбирает штатный result, сообщение доставляется
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        var balloon = _broadcaster.Inner.Session.Select(t => t.Message).OfType<UserMessageMessage>()
            .Should().ContainSingle().Subject;
        balloon.Text.Should().Be("доклад из соседнего чата");
        balloon.SenderChatName.Should().Be("Чат: починить билд");
        GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Should().ContainSingle()
            .Which.SenderChatName.Should().Be("Чат: починить билд",
                "запись истории несёт ту же подпись, что живой баллон");
    }

    [Fact]
    public async Task SendOrEnqueue_ЗанятыйЧат_ДокладДоезжаетСИменемЧатаОтправителя()
    {
        // Хвост S-SRV-5: реакция-доклад, поставленная в очередь серверной отправкой
        // (SendOrEnqueueAsync с занятым родителем), доезжала без подписи: карточка доклада
        // имя несла, а доставленный ход-реакция — нет. Тот же класс дефекта, что чинил шаг,
        // на другом пути постановки. Проброс имени через очередь обязывает доставить его
        // той же подписью, что хранила очередь.
        var session = await MkBusySessionAsync("enqueue-name", SessionStatus.Working);
        session.Name = "родитель";
        var entry = (SessionEntry)GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        entry.Accumulator = new TurnAccumulator(new List<StoredMessage>());

        var deferred = await _sut.SendOrEnqueueAsync(session.Id, "отреагируй на отчёт",
            silent: true, suppressTasksExecute: true, senderChatName: "Чат: починить билд");

        deferred.Should().BeTrue();
        _sut.GetPending(session.Id).Should().ContainSingle()
            .Which.SenderChatName.Should().Be("Чат: починить билд", "очередь хранит имя");

        // Ход дожил до конца сам — очередь разбирает штатный result, сообщение доставляется
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        var balloon = _broadcaster.Inner.Session.Select(t => t.Message).OfType<UserMessageMessage>()
            .Should().ContainSingle().Subject;
        balloon.Text.Should().Be("отреагируй на отчёт");
        balloon.SenderChatName.Should().Be("Чат: починить билд");
        GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Should().ContainSingle()
            .Which.SenderChatName.Should().Be("Чат: починить билд",
                "запись истории несёт ту же подпись, что живой баллон");
    }

    [Fact]
    public async Task CancelPending_СнимаетСообщениеИзОчереди()
    {
        var session = await MkBusySessionAsync("cancel");
        await _sut.SendMessageAndWaitAsync(session.Id, "первое", TimeSpan.Zero);
        await _sut.SendMessageAndWaitAsync(session.Id, "второе", TimeSpan.Zero);
        var first = _sut.GetPending(session.Id)[0];

        (await _sut.CancelPendingAsync(session.Id, first.Id)).Should().BeTrue();

        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("второе");
        (await _sut.CancelPendingAsync(session.Id, first.Id)).Should().BeFalse("повторная отмена — уже нечего снимать");
    }

    [Fact]
    public async Task Interrupt_ЗамораживаетОчередьНеЧистит()
    {
        // «Стоп» замораживает очередь: агентское сообщение остаётся ждать возобновления,
        // а не вычищается (как было раньше) — иначе сразу после прерывания хлынул бы ход
        var session = await MkBusySessionAsync("interrupt");
        SetProcess(GetEntry(session.Id), StubAdapter(GetEntry(session.Id)).Object);
        await _sut.SendMessageAndWaitAsync(session.Id, "не доставлять", TimeSpan.Zero);

        _sut.Interrupt(session.Id);

        _sut.GetPending(session.Id).Should().ContainSingle()
            .Which.Text.Should().Be("не доставлять");
    }

    [Fact]
    public async Task Interrupt_Человеком_ПишетОтметкуВИсторию()
    {
        var (session, adapter) = await MkRunningTurnAsync("stop-marker");

        _sut.Interrupt(session.Id);

        adapter.Verify(a => a.Interrupt(), Times.Once());
        var history = await _sut.GetHistoryAsync(session.Id);
        history.Select(m => m.GetType()).Should().Equal(
            typeof(StoredUserMessage), typeof(StoredTextMessage), typeof(StoredInterruptedMessage));
    }

    [Fact]
    public async Task InterruptTurn_Штабом_ОтметкуНеПишет()
    {
        // Штаб снимает исполнителя той же механикой, но это не «Стоп» человека.
        // С S3-7 штабной шов держит ядро приёма (карта §3): тест зовёт его через поле
        // фасада — тот же экземляр, что получают вертикальные сервисы.
        var (session, adapter) = await MkRunningTurnAsync("staff-stop");

        var intake = (ITeamTurnIntake)typeof(SessionManager)
            .GetField("_intake", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(_sut)!;
        intake.InterruptTurn(session.Id);

        adapter.Verify(a => a.Interrupt(), Times.Once());
        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredInterruptedMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task ОбрывХодаБезСтопа_ОтметкуНеПишет()
    {
        // Падение процесса: ошибка и голый exited — отметки «остановлен пользователем» нет
        var (session, _) = await MkRunningTurnAsync("crash");
        var acc = GetAccumulator(GetEntry(session.Id));

        await InvokeOnMessageAsync(session.Id, acc, new ErrorMessage("процесс упал"), TestRunId);
        await InvokeOnMessageAsync(session.Id, acc, new ExitedMessage(), TestRunId);

        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredInterruptedMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task Interrupt_СвободныйЧат_ОтметкуНеПишет()
    {
        var (session, _) = await MkRunningTurnAsync("idle-stop", SessionStatus.Active);

        _sut.Interrupt(session.Id);

        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredInterruptedMessage>().Should().BeEmpty();
    }

    // «Стоп» в чате и «Стоп» в трее рук — один исход: прерывание адаптера (фолбэк на нём
    // запрещён), отметка в истории и пометка модели в начале следующего хода
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Стоп_ВЧатеИВТрееРук_ОдинИсход_ОтметкаИПометкаМодели(bool fromTray)
    {
        var (session, adapter) = await MkRunningTurnAsync("stop-note-" + fromTray);
        string? sent = null;
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
                It.IsAny<int>(), It.IsAny<bool>()))
            .Callback<string, IReadOnlyList<string>?, int, bool, string?>((t, _, _, _, _) => sent = t)
            .Returns(Task.CompletedTask);

        if (fromTray) new ClaudeHomeServer.Services.Composition.HumanTurnStop(_sut).StoppedByHuman(session.Id);
        else _sut.Interrupt(session.Id);

        adapter.Verify(a => a.Interrupt(), Times.Once());
        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredInterruptedMessage>().Should().ContainSingle();

        // Ход прерван — чат свободен, следующее сообщение человека уходит в CLI с пометкой
        session.Status = SessionStatus.Active;
        await _sut.SendMessageAsync(session.Id, "что дальше?", []);
        sent.Should().StartWith(SessionManager.UserStopNoteText).And.EndWith("что дальше?");

        // Пометка одноразовая
        session.Status = SessionStatus.Active;
        await _sut.SendMessageAsync(session.Id, "ещё", []);
        // В CLI уходит сырая реплика с маркером человека (шаг 1 сжатия), без обвязки
        sent.Should().Be(ClaudeHomeServer.Services.Llm.Claude.ClaudeSession.WithHumanTextMarker("ещё"));
    }

    // Слэш-команда после «Стоп» уходит без пометки (иначе CLI не узнает /compact), а пометка
    // не теряется — уезжает со следующей прозой
    [Fact]
    public async Task Стоп_ПотомСлэшКоманда_БезПометки_ПометкаУезжаетСоСледующейПрозой()
    {
        var (session, adapter) = await MkRunningTurnAsync("stop-slash");
        var sent = new List<string>();
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
                It.IsAny<int>(), It.IsAny<bool>()))
            .Callback<string, IReadOnlyList<string>?, int, bool, string?>((t, _, _, _, _) => sent.Add(t))
            .Returns(Task.CompletedTask);

        _sut.Interrupt(session.Id);

        session.Status = SessionStatus.Active;
        await _sut.SendMessageAsync(session.Id, "/compact", []);
        sent[0].Should().Be("/compact");

        session.Status = SessionStatus.Active;
        await _sut.SendMessageAsync(session.Id, "что дальше?", []);
        sent[1].Should().StartWith(SessionManager.UserStopNoteText).And.EndWith("что дальше?");
    }

    [Fact]
    public async Task PreemptForPending_ПишетОтметкуВИсторию()
    {
        var (session, _) = await MkRunningTurnAsync("preempt-marker");
        await _sut.SendMessageAsync(session.Id, "срочное", []);

        _sut.PreemptForPending(session.Id).Should().Be(PendingPreemptOutcome.Preempted);

        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredInterruptedMessage>().Should().ContainSingle();
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task SendMessage_ПрерываетЖдущийХод_ОтметкаТолькоДляЧеловека(bool fromHub)
    {
        var (session, _) = await MkRunningTurnAsync("preempt-send-" + fromHub, SessionStatus.Waiting);

        var outcome = fromHub
            ? await _sut.SendMessageAsync(session.Id, "не спрашивай, делай", [], cause: DeliveryCause.User)
            // Отправка не из хаба (cause не User) — живая лента чужого клиента отметки не ставит
            : await _sut.SendMessageAsync(session.Id, "директива", []);

        outcome.Should().Be(SendUserOutcome.QueuedPreempted);
        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredInterruptedMessage>()
            .Should().HaveCount(fromHub ? 1 : 0);
    }

    [Fact]
    public async Task RespondPermission_КарточкиУжеНет_НеТрогаетАдаптерИСтатус()
    {
        // Гонка: ватчдог оборвал зависший ход (карточку снял обработчик конца хода), а клик
        // пользователя долетел позже. Раньше такой ответ ставил Working на мёртвом процессе
        var session = await MkBusySessionAsync("stale-perm", SessionStatus.Error);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        _sut.RespondPermission(session.Id, "req-1", "allow");

        await Task.Delay(100);
        adapter.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()), Times.Never());
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Error);
    }

    [Fact]
    public async Task AnswerQuestion_КарточкиУжеНет_НеТрогаетАдаптерИСтатус()
    {
        var session = await MkBusySessionAsync("stale-question", SessionStatus.Error);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        _sut.AnswerQuestion(session.Id, "tool-1", "{\"answers\":[]}");

        await Task.Delay(100);
        adapter.Verify(a => a.AnswerQuestion(It.IsAny<string>(), It.IsAny<string>()), Times.Never());
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Error);
    }

    [Fact]
    public async Task RespondPlan_КарточкиУжеНет_НеТрогаетАдаптерИСтатус()
    {
        var session = await MkBusySessionAsync("stale-plan", SessionStatus.Error);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        _sut.RespondPlan(session.Id, "req-1", approve: true, feedback: null);

        await Task.Delay(100);
        adapter.Verify(a => a.RespondPlan(It.IsAny<string>(), It.IsAny<bool>(), It.IsAny<string>()), Times.Never());
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Error);
    }

    [Fact]
    public async Task RespondPermission_КарточкаЖива_ОтветУходитАдаптеруИЧатВРаботу()
    {
        // Контроль гейта: обычный сценарий не задет
        var session = await MkBusySessionAsync("live-perm", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        SetPendingInteraction(entry, new PermissionRequestMessage("req-1", "Bash", new { }));

        _sut.RespondPermission(session.Id, "req-1", "allow");

        await WaitForConditionAsync(() => _sut.GetById(session.Id)!.Status == SessionStatus.Working,
            TimeSpan.FromSeconds(2));
        adapter.Verify(a => a.RespondPermission("req-1", "allow"), Times.Once());
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Working);
    }

    [Fact]
    public async Task RespondPermission_КарточкаФоновогоАгентаПослеКонцаХода_ЧатСвободен()
    {
        // Дефект 8ebd5bec: ход отдал «агент запущен» и закончился (Active), Bash фонового агента
        // запросил разрешение — Waiting. Ответ ставил Working, а result хода-продолжения
        // ClaudeSession отбрасывает как «между ходами» — снять Working было некому, чат висел
        // в «Концентрируюсь…» до «Стопа». Вне хода ответ возвращает чат в свободный Active.
        var (session, adapter) = await MkRunningTurnAsync("bg-perm-after-turn", SessionStatus.Active);
        var entry = GetEntry(session.Id);
        var acc = GetAccumulator(entry);

        await InvokeOnMessageAsync(session.Id, acc,
            new PermissionRequestMessage("req-bg", "Bash", new { command = "sleep 60" }), TestRunId);
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Waiting, "карточка ждёт человека");

        _sut.RespondPermission(session.Id, "req-bg", "allow");

        await WaitForConditionAsync(() => _sut.GetById(session.Id)!.Status != SessionStatus.Waiting,
            TimeSpan.FromSeconds(2));
        adapter.Verify(a => a.RespondPermission("req-bg", "allow"), Times.Once());
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Active,
            "хода нет — result продолжения до SessionManager не дойдёт, Working стал бы вечным");
        GetLastTurnEndedAt(entry).Should().NotBeNull("sweep должен суметь довести чат до Finished");
    }

    [Fact]
    public async Task RespondPermission_КарточкаВнутриХода_ЧатОстаётсяВРаботе()
    {
        // Контроль: карточка посреди пользовательского хода — после ответа ход идёт дальше
        var (session, adapter) = await MkRunningTurnAsync("perm-in-turn");
        var acc = GetAccumulator(GetEntry(session.Id));

        await InvokeOnMessageAsync(session.Id, acc,
            new PermissionRequestMessage("req-1", "Bash", new { command = "dotnet build" }), TestRunId);
        _sut.RespondPermission(session.Id, "req-1", "allow");

        await WaitForConditionAsync(() => _sut.GetById(session.Id)!.Status != SessionStatus.Waiting,
            TimeSpan.FromSeconds(2));
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Working);
    }

    // --- Ответ на карточку гасит её на ОСТАЛЬНЫХ устройствах чата ---
    // Отвечающий клиент гасит свою копию оптимистично, остальным нужно событие: без него
    // форма висела активной до перезагрузки страницы (перезагрузка истории не помогает —
    // ответ не добавляет элемент в ленту, и сверка по длине даёт «сервер не новее»).

    [Fact]
    public async Task RespondPermission_КарточкаЖива_РассылаетРешениеОстальнымУстройствам()
    {
        var session = await MkBusySessionAsync("bcast-perm", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);
        SetPendingInteraction(entry, new PermissionRequestMessage("req-1", "Bash", new { }));
        ClearSent();

        _sut.RespondPermission(session.Id, "req-1", "allow_always");

        await WaitForConditionAsync(() => Sent<InteractionResolvedMessage>().Count > 0,
            TimeSpan.FromSeconds(2));
        var msg = Sent<InteractionResolvedMessage>().Single();
        msg.Kind.Should().Be("permission");
        msg.Id.Should().Be("req-1");
        msg.Decision.Should().Be("always");
        msg.SessionId.Should().Be(session.Id);
    }

    [Fact]
    public async Task AnswerQuestion_КарточкаЖива_РассылаетОтветОстальнымУстройствам()
    {
        var session = await MkBusySessionAsync("bcast-question", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);
        SetPendingInteraction(entry, new AskQuestionMessage("tool-1", new { }));
        ClearSent();

        _sut.AnswerQuestion(session.Id, "tool-1", "{\"answers\":{\"Подход\":\"Первый\"}}");

        await WaitForConditionAsync(() => Sent<InteractionResolvedMessage>().Count > 0,
            TimeSpan.FromSeconds(2));
        var msg = Sent<InteractionResolvedMessage>().Single();
        msg.Kind.Should().Be("question");
        msg.Id.Should().Be("tool-1");
        msg.Answers.Should().NotBeNull();
    }

    [Fact]
    public async Task RespondPlan_КарточкаЖива_РассылаетРешениеОстальнымУстройствам()
    {
        var session = await MkBusySessionAsync("bcast-plan", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);
        SetPendingInteraction(entry, new PlanReviewMessage("req-2", "план"));
        ClearSent();

        _sut.RespondPlan(session.Id, "req-2", approve: false, feedback: "доработать");

        await WaitForConditionAsync(() => Sent<InteractionResolvedMessage>().Count > 0,
            TimeSpan.FromSeconds(2));
        var msg = Sent<InteractionResolvedMessage>().Single();
        msg.Kind.Should().Be("plan");
        msg.Id.Should().Be("req-2");
        msg.Approved.Should().BeFalse();
        msg.Feedback.Should().Be("доработать");
    }

    [Fact]
    public async Task AnswerQuestion_КарточкиУжеНет_НичегоНеРассылает()
    {
        // Протухший ответ (ход уже оборван) не должен гасить чужие карточки
        var session = await MkBusySessionAsync("bcast-stale", SessionStatus.Error);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        ClearSent();

        _sut.AnswerQuestion(session.Id, "tool-1", "{\"answers\":[]}");

        await Task.Delay(100);
        // Ассерт на пустую рассылку сам по себе зеленел бы и на голодном раннере, не успевшем
        // выполнить фоновую отправку. Проверка адаптера детерминированна: гейт стоит раньше
        // обоих действий, и снятие гейта роняет тест независимо от таймингов CI.
        adapter.Verify(a => a.AnswerQuestion(It.IsAny<string>(), It.IsAny<string>()), Times.Never());
        Sent<InteractionResolvedMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task RespondPermission_AllowAlways_КладётИнструментНаСессиюИСохраняетСтор()
    {
        // До фикса список жил в ConcurrentDictionary адаптера и обнулялся рестартом сервера,
        // ленивым восстановлением чата и сменой собеседника — человек жал «всегда» заново
        var session = await MkBusySessionAsync("always-perm", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        SetPendingInteraction(entry, new PermissionRequestMessage("req-1", "Bash", new { }));

        _sut.RespondPermission(session.Id, "req-1", "allow_always");

        _sut.GetById(session.Id)!.AutoAllowTools.Should().BeEquivalentTo(["Bash"]);
        (await StoredAutoAllowAsync(session.Id)).Should().BeEquivalentTo(["Bash"],
            "решение обязано пережить рестарт сервера");
        // Само решение уходит адаптеру как есть — «allow» из allow_always делает ClaudeSession
        adapter.Verify(a => a.RespondPermission("req-1", "allow_always"), Times.Once());
    }

    [Fact]
    public async Task RespondPermission_AllowAlwaysПовторно_НеДублируетИнструмент()
    {
        var session = await MkBusySessionAsync("always-dup", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);

        SetPendingInteraction(entry, new PermissionRequestMessage("req-1", "Bash", new { }));
        _sut.RespondPermission(session.Id, "req-1", "allow_always");
        SetPendingInteraction(entry, new PermissionRequestMessage("req-2", "bash", new { }));
        _sut.RespondPermission(session.Id, "req-2", "allow_always");

        _sut.GetById(session.Id)!.AutoAllowTools.Should().BeEquivalentTo(["Bash"],
            "сравнение имён — OrdinalIgnoreCase");
    }

    [Fact]
    public async Task RespondPermission_AllowAlwaysПоЧужойКарточке_НичегоНеЗапоминает()
    {
        // У одного хода карточек может быть несколько (параллельные tool_use). Запомнить
        // «всегда» по чужой карточке значило бы выдать бессрочные права не тому инструменту
        var session = await MkBusySessionAsync("always-mismatch", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);
        SetPendingInteraction(entry, new PermissionRequestMessage("req-2", "Write", new { }));

        _sut.RespondPermission(session.Id, "req-1", "allow_always");

        _sut.GetById(session.Id)!.AutoAllowTools.Should().BeEmpty();
    }

    [Fact]
    public async Task RemoveAutoAllowTool_УбираетИнструментИСохраняетСтор()
    {
        var session = await MkBusySessionAsync("always-remove", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);
        SetPendingInteraction(entry, new PermissionRequestMessage("req-1", "Bash", new { }));
        _sut.RespondPermission(session.Id, "req-1", "allow_always");
        var updatedBefore = _sut.GetById(session.Id)!.UpdatedAt;

        // Регистр иной — снятие всё равно обязано сработать
        var updated = _sut.RemoveAutoAllowTool(session.Id, "bash");

        updated!.AutoAllowTools.Should().BeEmpty();
        (await StoredAutoAllowAsync(session.Id)).Should().BeEmpty();
        updated.UpdatedAt.Should().Be(updatedBefore, "смена настройки чата — не активность");
        _sut.RemoveAutoAllowTool(session.Id, "bash").Should().NotBeNull("снятие идемпотентно");
        _sut.RemoveAutoAllowTool("no-such-session", "Bash").Should().BeNull();
    }

    [Fact]
    public async Task RemapModels_ПерепиcываетТолькоМоделиИзКарты()
    {
        var stale = await MkSessionWithModelAsync("stale", "glm-5.2[1m]");
        // Чистка каталога 21.11.2026: запись glm-4.5-air → glm-4.7 удалена из карты как
        // выработанная — вторым источником берём glm-5.1 (тоже алиас 5.3 из карты)
        var mid = await MkSessionWithModelAsync("mid", "glm-5.1");
        var preset = await MkSessionWithModelAsync("preset", "preset:" + Guid.NewGuid());
        var unknown = await MkSessionWithModelAsync("unknown", "glm-5-turbo");
        var empty = await MkSessionWithModelAsync("empty", null);
        var presetBefore = preset.Model;

        _sut.RemapModels(GlmModelAliasMigration.Map).Should().Be(2);

        stale.Model.Should().Be("glm-5.3[1m]");
        mid.Model.Should().Be("glm-5.3");
        preset.Model.Should().Be(presetBefore, "ссылка на пресет — не id модели");
        unknown.Model.Should().Be("glm-5-turbo", "незнакомая модель остаётся как была");
        empty.Model.Should().BeNull();
        (await File.ReadAllTextAsync(Path.Combine(_tempDir, "sessions.json")))
            .Should().Contain("glm-5.3[1m]").And.NotContain("glm-5.2[1m]");
    }

    [Fact]
    public async Task МиграцияGlm_ПереписываетЧатыСнимаетКопиюИСтавитМаркер()
    {
        var session = await MkSessionWithModelAsync("hosted", "glm-5.2[1m]");
        // Стор на диске должен существовать до миграции — иначе копию снимать не с чего
        _sut.SetVoiceMode(session.Id, false);

        await NewGlmMigration().StartAsync(CancellationToken.None);

        session.Model.Should().Be("glm-5.3[1m]");
        File.Exists(Path.Combine(_tempDir, ".glm-model-aliases-migrated")).Should().BeTrue();
        Directory.GetFiles(_tempDir, "sessions.json.bak-*").Should().ContainSingle(
            "боевой стор перезаписывается только после снимка");
    }

    [Fact]
    public async Task МиграцияGlm_ПовторныйСтарт_НичегоНеТрогает()
    {
        await NewGlmMigration().StartAsync(CancellationToken.None);
        var session = await MkSessionWithModelAsync("second-run", "glm-5.2[1m]");

        await NewGlmMigration().StartAsync(CancellationToken.None);

        session.Model.Should().Be("glm-5.2[1m]",
            "маркер уже стоит — повторный проход не перебивает выбор пользователя");
    }

    [Fact]
    public async Task МиграцияСемейств_СводитПрибитыеВерсииИСтавитМаркер()
    {
        var opus48 = await MkSessionWithModelAsync("opus48", "claude-opus-4-8");
        var fable5 = await MkSessionWithModelAsync("fable5", "claude-fable-5[1m]");
        var fable51 = await MkSessionWithModelAsync("fable51", "claude-fable-5-1[1m]");
        var opus1m = await MkSessionWithModelAsync("opus1m", "opus[1m]");
        var fable1m = await MkSessionWithModelAsync("fable1m", "fable[1m]");
        var glm = await MkSessionWithModelAsync("glm", "glm-5.2");
        var def = await MkSessionWithModelAsync("def", "default");
        var empty = await MkSessionWithModelAsync("empty", null);
        var persona = _personaManager.Create(TestUserId, "Модельная", null, null, null,
            model: null, effort: null, PersonaScope.Global, projectId: null, color: null,
            greeting: null, memoryEnabled: false);
        persona.Model = "claude-opus-5";
        persona.TierStrong = "claude-fable-5-1[1m]";
        _sut.SetVoiceMode(opus48.Id, false); // стор на диске — чтобы было с чего снять копию

        await NewFamilyMigration().StartAsync(CancellationToken.None);

        opus48.Model.Should().Be("opus");
        fable5.Model.Should().Be("fable");
        fable51.Model.Should().Be("fable");
        opus1m.Model.Should().Be("opus");
        fable1m.Model.Should().Be("fable");
        glm.Model.Should().Be("glm-5.2", "модель стороннего провайдера не трогаем");
        def.Model.Should().Be("default");
        empty.Model.Should().BeNull();
        _personaManager.Get(persona.Id, TestUserId)!.Model.Should().Be("opus");
        _personaManager.Get(persona.Id, TestUserId)!.TierStrong.Should().Be("fable");
        File.Exists(Path.Combine(_tempDir, ClaudeModelFamilyMigration.MarkerFileName)).Should().BeTrue();
        Directory.GetFiles(_tempDir, "sessions.json.bak-*").Should().ContainSingle();
        (await File.ReadAllTextAsync(Path.Combine(_tempDir, "sessions.json")))
            .Should().NotContain("claude-opus-4-8").And.NotContain("[1m]");

        // Идемпотентность: повторное сведение ничего не меняет
        var migration = NewFamilyMigration();
        _sut.RemapModels(migration.Canonical).Should().Be(0);
        _personaManager.RemapModels(migration.Canonical).Should().Be(0);
    }

    [Fact]
    public async Task МиграцияСемейств_ПовторныйСтарт_НичегоНеТрогает()
    {
        await NewFamilyMigration().StartAsync(CancellationToken.None);
        var session = await MkSessionWithModelAsync("second-run", "claude-opus-4-8");

        await NewFamilyMigration().StartAsync(CancellationToken.None);

        session.Model.Should().Be("claude-opus-4-8", "маркер уже стоит — второй проход не идёт");
    }

    [Fact]
    public async Task ЗаписьМодели_РоднойClaudeСводитсяКСемейству()
    {
        var session = await MkSessionWithModelAsync("write", null);

        var updated = await _sut.UpdateAsync(session.Id, TestUserId, null, "claude-fable-5-1[1m]", null);

        updated!.Model.Should().Be("fable");
        _personaManager.Create(TestUserId, "Пин", null, null, null, model: "opus[1m]", effort: null,
            PersonaScope.Global, projectId: null, color: null, greeting: null, memoryEnabled: false)
            .Model.Should().Be("opus");
    }

    [Fact]
    public async Task Interrupt_ЗанятыйЧатБезЖивогоПрогона_РеанимируетЧат()
    {
        // Working без хода терминален: сообщения уходят в Pending, разбор которой ждёт конца
        // хода, а хода уже нет. «Стоп» вместо no-op сбрасывает чат в рабочее состояние
        var session = await MkBusySessionAsync("revive", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false); // ход умер, адаптер осиротел
        SetProcess(entry, adapter.Object);
        SetPendingInteraction(entry, new PermissionRequestMessage("req-1", "Bash", new { }));

        _sut.Interrupt(session.Id);

        await WaitForConditionAsync(() => _sut.GetById(session.Id)!.Status == SessionStatus.Active,
            TimeSpan.FromSeconds(2));
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Active);
        GetProcess(entry).Should().BeNull("отравленный адаптер выброшен — следующий ход поднимет свежий");
        _sut.GetPendingInteraction(session.Id).Should().BeNull();
        adapter.Verify(a => a.DisposeAsync(), Times.Once());
        var notice = _sentMessages.OfType<WorkLoopStoppedMessage>().Should().ContainSingle().Subject;
        notice.Reason.Should().Be("stuck_reset");
        notice.Text.Should().Be("Зависший ход сброшен — чат снова доступен.");
        (await _sut.GetHistoryAsync(session.Id)).OfType<StoredWorkLoopStoppedMessage>()
            .Should().ContainSingle("карточка сброса переживает перезагрузку страницы");
    }

    [Fact]
    public async Task Interrupt_ЗанятыйЧатБезЖивогоПрогона_ОчередьНеЗамораживает()
    {
        // Заморозка снимается концом хода, которого не будет — отложенное застряло бы навсегда
        var session = await MkBusySessionAsync("revive-queue", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        SetProcess(entry, adapter.Object);
        await _sut.SendMessageAndWaitAsync(session.Id, "от агента", TimeSpan.Zero);

        _sut.Interrupt(session.Id);

        await WaitForConditionAsync(() => _sut.GetById(session.Id)!.Status == SessionStatus.Active,
            TimeSpan.FromSeconds(2));
        entry.GetType().GetField("QueueFrozen")!.GetValue(entry).Should().Be(false);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("от агента");
    }

    [Fact]
    public async Task Interrupt_ХодВОчередиБезПрогона_АдаптерНеВыбрасывается()
    {
        // Прогон появляется только после старта процесса CLI (это секунды), и «Стоп»,
        // нажатый сразу после отправки, попадал ровно в это окно: чат объявлялся зависшим,
        // адаптер выбрасывался из-под живого хода, и тот падал ObjectDisposedException'ом
        // прямо в ленту («Cannot access a disposed object: SemaphoreSlim», 2026-08-15)
        var session = await MkBusySessionAsync("queued-turn", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);   // прогон ещё не создан
        adapter.SetupGet(a => a.HasQueuedTurn).Returns(true);  // но ход уже принят и поднимает CLI
        SetProcess(entry, adapter.Object);

        _sut.Interrupt(session.Id);

        await Task.Delay(100);
        adapter.Verify(a => a.Interrupt(), Times.Once());
        adapter.Verify(a => a.DisposeAsync(), Times.Never());
        GetProcess(entry).Should().NotBeNull("ход в полёте — адаптер убирать нельзя");
        _sentMessages.OfType<WorkLoopStoppedMessage>().Should().BeEmpty("это не реанимация зависшего чата");
    }

    [Fact]
    public async Task Interrupt_ЖивойПрогон_ПрежнееПоведение()
    {
        // Контроль: у честно занятого чата «Стоп» по-прежнему бьёт по адаптеру, статус
        // синхронно не трогает (его сменит exited убитого хода) и реанимации не устраивает
        var session = await MkBusySessionAsync("revive-control", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry); // HasLiveTurn = true
        SetProcess(entry, adapter.Object);

        _sut.Interrupt(session.Id);

        await Task.Delay(100);
        adapter.Verify(a => a.Interrupt(), Times.Once());
        adapter.Verify(a => a.DisposeAsync(), Times.Never());
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Working);
        GetProcess(entry).Should().NotBeNull();
        _sentMessages.OfType<WorkLoopStoppedMessage>().Should().BeEmpty();
    }

    [Fact]
    public void GetPending_НесуществующаяСессия_Пусто()
    {
        _sut.GetPending("nonexistent").Should().BeEmpty();
    }

    [Fact]
    public async Task SendOrEnqueue_ЗанятыйЧат_ОткладываетСлужебныйХодИНеПоказываетПризрак()
    {
        // Доклад исполнителя (модель Z): его текст уже лежит в ленте гостевой репликой,
        // поэтому ход-реакция откладывается молча — призрак дублировал бы служебный промпт
        var session = await MkBusySessionAsync("silent");

        var deferred = await _sut.SendOrEnqueueAsync(session.Id, "отреагируй на отчёт",
            senderPersonaId: "delegator-1", silent: true, suppressTasksExecute: true);

        deferred.Should().BeTrue();
        var queued = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        queued.Silent.Should().BeTrue();
        queued.SuppressTasksExecute.Should().BeTrue("признак хода-реакции едет с отложенным ходом");
        _sut.GetVisiblePending(session.Id).Should().BeEmpty("служебный ход призраком не показываем");
    }

    [Fact]
    public async Task SendOrEnqueue_ДваОдновременныхОднойСессии_ОдинХодИВторойВОчереди()
    {
        // Конкурентность приёма хода (S3-7): второй вызов в чат, где первый уже начал ход,
        // обязан встать в очередь, а не запустить второй ход в тот же процесс. Порядок здесь
        // не гонка: в тестовой сборке весь путь первого вызова до смены статуса идёт без
        // реальных await (подставной процесс, тестовый broadcaster), поэтому Working стоит
        // до старта второго вызова — и второй видит занятый чат.
        var session = await MkBusySessionAsync("conc-two", SessionStatus.Active);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var first = _sut.SendOrEnqueueAsync(session.Id, "первый ход");
        var second = _sut.SendOrEnqueueAsync(session.Id, "второй ход");
        var results = await Task.WhenAll(first, second);

        results[0].Should().BeFalse("свободный чат — первый ход идёт напрямую");
        results[1].Should().BeTrue("чат занят — второй вызов встаёт в очередь, а не начинает ход");
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("первый ход")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("второй ход")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never()); // «второй ход» в процесс не идёт
        var queued = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        queued.Text.Should().Be("второй ход");
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Working);
    }

    [Fact]
    public async Task GetVisiblePending_ОбычноеСообщение_Видно()
    {
        var session = await MkBusySessionAsync("visible");

        await _sut.SendMessageAndWaitAsync(session.Id, "привет", TimeSpan.Zero, senderOrigin: "Проект Бета");

        var visible = _sut.GetVisiblePending(session.Id).Should().ContainSingle().Subject;
        visible.Text.Should().Be("привет");
        visible.SenderOrigin.Should().Be("Проект Бета");
    }

    // B3: признак перебоя приходит в DTO очереди. Клиент по нему решает, рисовать ли кнопку
    // «Прервать и отправить»: служебное восстановление steer (kind в wire-контракте свёрнут
    // в "user"/"agent") не должно выглядеть как новая отправка.
    [Theory]
    [InlineData(PendingKind.Agent, true)]
    [InlineData(PendingKind.User, true)]
    [InlineData(PendingKind.Report, true)]
    [InlineData(PendingKind.SteerRestore, false)]
    [InlineData(PendingKind.AgentSteerRestore, false)]
    public async Task GetVisiblePending_ПризнакПеребоя_ПоВидамЗаписи(PendingKind kind, bool expected)
    {
        var session = await MkBusySessionAsync($"preemptable-{kind}");
        var entry = GetEntry(session.Id);
        EnqueueWithId(entry, "запись очереди", kind);

        var visible = _sut.GetVisiblePending(session.Id).Should().ContainSingle().Subject;
        visible.Preemptable.Should().Be(expected);
        visible.Kind.Should().Be(kind is PendingKind.User or PendingKind.SteerRestore ? "user" : "agent",
            "wire-вид по-прежнему свёрнут, признак живёт отдельным полем");
    }

    [Fact]
    public async Task ПризнакПеребоя_СкрытаяЗапись_Ложь()
    {
        // Silent — служебная подача без карточки: в видимый снимок она не попадает вовсе
        // (призрак дублировал бы служебный промпт), поэтому проверяем признак самой записи —
        // им же отклоняет PreemptForPending. Кнопки на скрытой записи нет и появиться не может.
        var session = await MkBusySessionAsync("preemptable-silent");
        var entry = GetEntry(session.Id);
        EnqueueWithId(entry, "служебный ход", PendingKind.Agent, silent: true);

        _sut.GetPending(session.Id).Should().ContainSingle().Which.Preemptable.Should().BeFalse();
        _sut.GetVisiblePending(session.Id).Should().BeEmpty("скрытая запись призраком не показывается");
    }

    // --- «Честная очередь»: пользовательские сообщения в занятый чат ---

    [Theory]
    [InlineData(SessionStatus.Working)]
    [InlineData(SessionStatus.Waiting)]
    public async Task SendMessage_User_ЗанятыйЧат_СтавитВВидимуюОчередь(SessionStatus status)
    {
        // Раньше сообщение пользователя молча писалось в stdin занятого CLI — теперь
        // встаёт в видимую серверную очередь с вложениями и режимом (FIFO)
        var session = await MkBusySessionAsync("uq" + status, status);

        var outcome = await _sut.SendMessageAsync(session.Id, "подожди меня", ["a.txt", "b.txt"], mode: "plan");

        // Working — ход доживает сам (Queued); Waiting — он ждёт человека и не закончится
        // никогда, поэтому прерывается ради доставки (QueuedPreempted)
        outcome.Should().Be(status == SessionStatus.Waiting
            ? SendUserOutcome.QueuedPreempted
            : SendUserOutcome.Queued);
        var queued = _sut.GetPending(session.Id).Should().ContainSingle().Subject;
        queued.Text.Should().Be("подожди меня");
        queued.Kind.Should().Be(PendingKind.User);
        queued.AttachedPaths.Should().BeEquivalentTo(["a.txt", "b.txt"]);
        queued.Mode.Should().Be("plan");
        // В видимом снимке пользовательское тоже отражается (карточка-призрак)
        _sut.GetVisiblePending(session.Id).Should().ContainSingle();
    }

    [Fact]
    public async Task SendMessage_User_ДубликатыДопускаются()
    {
        // Человек может осознанно слать повторы («продолжи», «ещё раз») — дедуп только
        // для агентских, пользовательские не дедупятся
        var session = await MkBusySessionAsync("uqdup");

        await _sut.SendMessageAsync(session.Id, "ещё раз", []);
        await _sut.SendMessageAsync(session.Id, "ещё раз", []);

        _sut.GetPending(session.Id).Should().HaveCount(2);
    }

    // --- Синхронизация устройств: live-баллон ручного ввода ---

    [Fact]
    public async Task SendMessage_User_РучнойВвод_РассылаетсяВсемКромеОтправителя()
    {
        // Фикс синхронизации устройств: реплика, отправленная с устройства А, раньше не
        // приезжала устройству Б live (только из истории по F5) — сервер не рассылал
        // user_message для ручного ввода, потому что отправитель рисует баллон оптимистично.
        // Теперь реплика идёт в session-группу с исключением соединения-отправителя:
        // у А дубля нет, Б видит сообщение сразу.
        var session = await MkFreeSessionWithStubAsync("live-except");
        ClearSent();

        await _sut.SendMessageAsync(session.Id, "привет с ноута", [], senderConnectionId: "conn-A");

        var except = _broadcaster.Inner.SessionExcept.Should().ContainSingle().Subject;
        except.SessionId.Should().Be(session.Id);
        except.ExceptConnectionId.Should().Be("conn-A");
        except.Message.Should().BeOfType<UserMessageMessage>().Which.Text.Should().Be("привет с ноута");
        // В общий session-канал дубль не падал — эха отправителю нет
        _broadcaster.Inner.Session.Select(t => t.Message).OfType<UserMessageMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task SendMessage_User_БезСоединения_РассылаетсяВсем()
    {
        // REST/сервисные вызовы (connectionId нет): оптимистичного баллона ни у кого нет —
        // реплика уходит всем соединениям session-группы, исключать некого
        var session = await MkFreeSessionWithStubAsync("live-rest");
        ClearSent();

        await _sut.SendMessageAsync(session.Id, "из REST", []);

        _broadcaster.Inner.Session.Select(t => t.Message).OfType<UserMessageMessage>().Should().ContainSingle()
            .Which.Text.Should().Be("из REST");
        _broadcaster.Inner.SessionExcept.Should().BeEmpty();
    }

    [Fact]
    public async Task SendMessage_User_ЖиваяРепликаНесётТуЖеМеткуЧтоИстория()
    {
        // Дефект 2b9a5252: у live-реплики без метки доставки нет идентичности — попавшая
        // в окно открытия чата она печатается и из снимка истории, и из живого буфера.
        // Метка одна на оба канала, рождается в точке приёма: по ней клиент строит
        // идентичность доставки и сверяет с ней же запись истории (одним числом).
        var session = await MkFreeSessionWithStubAsync("live-ts");
        ClearSent();

        await _sut.SendMessageAsync(session.Id, "привет с другого устройства", []);

        var live = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        live.Timestamp.Should().NotBeNull("живая реплика обязана нести идентичность доставки");
        var stored = GetAccumulator(GetEntry(session.Id)).GetAll().OfType<StoredUserMessage>().Single();
        stored.Timestamp.Should().Be(live.Timestamp!.Value,
            "запись истории и live-баллон несут одно число — иначе снимок не опознаёт ту же реплику");
    }

    [Fact]
    public async Task SendMessageAndWait_ПрямойРестХод_РепликаРассылаетсяВЛентуСПодписьюОтправителя()
    {
        // Дефект приёмки 10e7114b: доклад по POST /api/sessions/{id}/messages доходил до
        // открытого чата только как ответ хода («Стрим: …» + «✓ Итог: success»). На этом пути
        // (SendMessageAndWaitAsync, прямая ветка) реплика писалась в историю, но её live-копии
        // не было вовсе: в живой ленте её не видел никто, а по /history она есть и подписана.
        var session = await MkFreeSessionWithStubAsync("rest-live-balcony");
        var entry = (SessionEntry)GetEntry(session.Id);
        entry.Accumulator = new TurnAccumulator(new List<StoredMessage>());
        ClearSent();

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "доклад по имени чата", TimeSpan.Zero,
            senderChatName: "Чат: починить билд");

        result.Should().BeOfType<SendAndWaitResult.Running>("таймаут нулевой — ход не ждём");
        var live = Sent<UserMessageMessage>().Should().ContainSingle(
            "live-баллон реплики обязан уйти в session-группу получателя").Subject;
        live.Text.Should().Be("доклад по имени чата");
        live.SenderChatName.Should().Be("Чат: починить билд",
            "живая лента подписывает отправителя тем же именем, что и запись истории (S-SRV-5)");
        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Should().ContainSingle().Subject;
        stored.SenderChatName.Should().Be("Чат: починить билд",
            "запись истории несёт ту же подпись, что живой баллон");
        stored.Timestamp.Should().Be(live.Timestamp!.Value,
            "запись и live-баллон несут одно число — иначе снимок не опознаёт живую реплику и печатает её дважды");
    }

    [Fact]
    public async Task CancelPending_СнимаетПользовательскоеСообщение()
    {
        var session = await MkBusySessionAsync("uqcancel");
        await _sut.SendMessageAsync(session.Id, "первое", []);
        await _sut.SendMessageAsync(session.Id, "второе", []);
        var first = _sut.GetPending(session.Id)[0];

        (await _sut.CancelPendingAsync(session.Id, first.Id)).Should().BeTrue();

        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("второе");
    }

    [Fact]
    public async Task Interrupt_ИзымаетПоследнееПользовательское_АгентскиеОстаются()
    {
        // «Стоп» замораживает очередь и возвращает в композер ПОСЛЕДНЕЕ пользовательское:
        // оно изымается, агентские и более ранние пользовательские остаются ждать возобновления
        var session = await MkBusySessionAsync("uqfreeze");
        SetProcess(GetEntry(session.Id), StubAdapter(GetEntry(session.Id)).Object);
        await _sut.SendMessageAndWaitAsync(session.Id, "от агента", TimeSpan.Zero);       // agent
        await _sut.SendMessageAsync(session.Id, "user-1", []);                              // user
        await _sut.SendMessageAsync(session.Id, "user-последнее", []);                      // user (последнее)

        _sut.Interrupt(session.Id);

        var pending = _sut.GetPending(session.Id);
        pending.Should().HaveCount(2); // agent + user-1 (последнее user изъято)
        pending.Select(p => p.Text).Should().BeEquivalentTo(["от агента", "user-1"]);
        pending.Should().NotContain(p => p.Text == "user-последнее");
    }

    [Fact]
    public async Task Превью_ОбычныйХод_ИсходныйТекстБезОбвязкиХода()
    {
        // В CLI ход уходит с обвязкой (BuildCliTurnText — здесь пометка об обрыве фонового
        // агента), а в карточке чата обязано остаться то, что написал человек
        var (session, entry, sentText) = await MkPreviewChatAsync("prev-plain");
        entry.GetType().GetField("TruncatedBgNote")!.SetValue(entry, PreviewBgRun());

        await _sut.SendMessageAsync(session.Id, "почини тесты", []);

        session.LastMessage.Should().Be("почини тесты");
        sentText()!.Should().EndWith("почини тесты").And.Contain("обрывок",
            "обвязка хода в CLI уехала — и именно её не должно быть в превью");
    }

    [Fact]
    public async Task Превью_СистемнаяДиректива_ОстаётсяПоследнееСообщениеЧеловека()
    {
        // Директива («[СИСТЕМНАЯ ДИРЕКТИВА — ОБРЫВ САБАГЕНТА 1/2] …») человеку в списке
        // чатов не адресована: превью держит его последнюю реплику
        var (session, _, sentText) = await MkPreviewChatAsync("prev-directive");
        await _sut.SendMessageAsync(session.Id, "почини тесты", []);

        await _sut.SendMessageAsync(session.Id, "[СИСТЕМНАЯ ДИРЕКТИВА — ОБРЫВ САБАГЕНТА 1/2] Сабагент «kostya» замолчал",
            [], systemDirective: true);

        session.LastMessage.Should().Be("почини тесты");
        sentText()!.Should().Contain("СИСТЕМНАЯ ДИРЕКТИВА", "в CLI директива уходит как обычный ход");
    }

    [Fact]
    public async Task Превью_ДлинноеСообщение_ОбрезаетсяСоМноготочием()
    {
        var (session, _, _) = await MkPreviewChatAsync("prev-long");
        var text = new string('я', 150);

        await _sut.SendMessageAsync(session.Id, text, []);

        session.LastMessage.Should().Be(new string('я', 100) + "…");
    }

    [Fact]
    public async Task Превью_ХодАгента_СообщениемАгентаБезОбвязки()
    {
        // chats_send (SendMessageAndWaitAsync): превью агентскому ходу ставит SessionManager —
        // адаптер LastMessage больше не пишет, без записи здесь карточка чата вовсе не видела
        // бы сообщения агента. Обвязки хода нет и в CLI: BuildCliTurnText агентскому пути не клеится
        var (session, _, sentText) = await MkPreviewChatAsync("prev-agent");

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "доклад из соседнего чата", TimeSpan.Zero);

        result.Should().BeOfType<SendAndWaitResult.Running>("таймаут нулевой — ход не ждём");
        session.LastMessage.Should().Be("доклад из соседнего чата");
        sentText().Should().Be("доклад из соседнего чата", "агентскому ходу обвязка не клеится");
    }

    // --- Очередь входящих сообщений в занятом чате (enqueue, прерывание — точечное) ---

    [Fact]
    public async Task SendMessage_User_ЗанятыйЧат_НеПрерываетХод_ИДоставляетПоResult()
    {
        // Отправка ≠ остановка (поведение claude CLI): сообщение пользователя встаёт в
        // очередь и ЖДЁТ штатного конца хода. Kill посреди хода выбрасывал бы сделанную
        // работу и оплаченные токены, а в транскрипте оставлял tool_use без tool_result.
        var session = await MkBusySessionAsync("preempt", SessionStatus.Working);
        session.Name = "есть имя"; // иначе фоновый уточнятор заголовка полезет в локальную модель
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var outcome = await _sut.SendMessageAsync(session.Id, "срочное", []);

        outcome.Should().Be(SendUserOutcome.Queued);
        adapter.Verify(a => a.Interrupt(), Times.Never());
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("срочное");

        // Ход дожил до конца сам — очередь разбирает штатный result
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
        _sut.GetPending(session.Id).Should().BeEmpty("по концу хода очередь разобрана");
    }

    [Fact]
    public async Task SendMessage_User_ЧатЖдётЧеловека_ПрерываетХод_ИДоставляетПоExited()
    {
        // Waiting — ход стоит на запросе разрешения/вопросе и сам не закончится никогда:
        // текст вместо ответа на диалог означает, что отвечать на него не будут. Здесь
        // прерывание обязательно, иначе сообщение висело бы в очереди вечно. Убитый процесс
        // result не шлёт — очередь разбирается по exited ТОГО ЖЕ прогона (DrainOnExitedRun).
        var session = await MkBusySessionAsync("preempt-waiting", SessionStatus.Waiting);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var outcome = await _sut.SendMessageAsync(session.Id, "не спрашивай, делай", []);

        // Клиенту важно отличить это от аварии: убитый ход пришлёт голый exited
        outcome.Should().Be(SendUserOutcome.QueuedPreempted);
        adapter.Verify(a => a.Interrupt(), Times.Once());

        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        _sut.GetPending(session.Id).Should().BeEmpty("прерывание доставляет сообщение немедленно");
    }

    [Fact]
    public async Task PreemptForPending_ПрерываетХодИДоставляетЖдущееПоExited()
    {
        // Явный перебой (кнопка «Прервать и отправить» на карточке очереди): в отличие от
        // «Стоп» очередь НЕ морозится — прерывание здесь и есть требование доставить сейчас
        var session = await MkBusySessionAsync("manual-preempt", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        await _sut.SendMessageAsync(session.Id, "срочное", []);
        // Предусловие: сама отправка ход не рвёт
        adapter.Verify(a => a.Interrupt(), Times.Never());

        _sut.PreemptForPending(session.Id).Should().Be(PendingPreemptOutcome.Preempted);

        adapter.Verify(a => a.Interrupt(), Times.Once());
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));
        _sut.GetPending(session.Id).Should().BeEmpty("очередь разобрана по exited убитого хода");
    }

    // --- Перебой по id: «Прервать и отправить» у КОНКРЕТНОЙ записи очереди (B1) ---

    // Очередь сессии white-box: id и полная атрибуция отправителя нужны тесту как есть.
    private static PendingQueue PendingOf(object entry) =>
        (PendingQueue)entry.GetType().GetField("Pending")!.GetValue(entry)!;

    private static QueuedMessage EnqueueWithId(object entry, string text,
        PendingKind kind = PendingKind.Agent, string? senderPersonaId = null, string? senderOrigin = null,
        int agentDepth = 0, bool silent = false, bool suppressTasksExecute = false,
        string? senderChatName = null, string? senderUserId = null)
    {
        var message = new QueuedMessage(Guid.NewGuid().ToString("N"), text, senderPersonaId, senderOrigin,
            agentDepth, DateTime.UtcNow, silent, suppressTasksExecute, senderChatName, kind,
            SenderUserId: senderUserId);
        PendingOf(entry).Add(message);
        return message;
    }

    [Fact]
    public async Task PreemptById_ПереставляетНеПервуюВГолову_ИДоставляетРовноОдинРаз()
    {
        // Человек нажал «Прервать и отправить» у третьей (агентской) записи: ход прерывается,
        // следующим уходит именно она, порядок остальных не меняется, доставка — ровно одна.
        var session = await MkBusySessionAsync("byid-reorder", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var first = EnqueueWithId(entry, "первое");
        var second = EnqueueWithId(entry, "второе");
        var third = EnqueueWithId(entry, "третье");

        _sut.PreemptForPending(session.Id, third.Id).Should().Be(PendingPreemptOutcome.Preempted);

        adapter.Verify(a => a.Interrupt(), Times.Once());
        _sut.GetPending(session.Id).Select(p => p.Id).Should().Equal(new[] { third.Id, first.Id, second.Id },
            "переставленная запись в голове, порядок остальных сохранён");

        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        adapter.Verify(a => a.SendMessageAsync(It.Is<string>(t => t.Contains("третье")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Once(),
            "доставлена ровно одна — переставленная");
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("первое") || t.Contains("второе")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Never(),
            "остальные ждут своего хода");
        _sut.GetPending(session.Id).Select(p => p.Id).Should().Equal(first.Id, second.Id);
    }

    [Fact]
    public async Task PreemptById_ДвойнойКлик_ОдинInterruptВторойУжеВзведено()
    {
        // Два одновременных вызова с одним id: ровно один Interrupt (второй убил бы уже
        // следующий ход), второй получает AlreadyArmed. Взведение и проверка — под PendingLock.
        var session = await MkBusySessionAsync("byid-double", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var head = EnqueueWithId(entry, "первое");
        var target = EnqueueWithId(entry, "второе");

        var outcomes = await Task.WhenAll(
            Task.Run(() => _sut.PreemptForPending(session.Id, target.Id)),
            Task.Run(() => _sut.PreemptForPending(session.Id, target.Id)));

        outcomes.Should().BeEquivalentTo(
            new[] { PendingPreemptOutcome.Preempted, PendingPreemptOutcome.AlreadyArmed },
            "ровно один вызов прерывает, второй видит уже взведённый разбор");
        adapter.Verify(a => a.Interrupt(), Times.Once());
        _sut.GetPending(session.Id).Select(p => p.Id).Should().Equal(target.Id, head.Id);
    }

    [Fact]
    public async Task PreemptById_УстаревшийId_НовыйХодНеПрерывается()
    {
        // Кнопку нажали на карточке, которую штатный drain уже доставил: записи в очереди нет,
        // а в чате идёт УЖЕ следующий ход — его прерывать нельзя.
        var session = await MkBusySessionAsync("byid-stale", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var delivered = EnqueueWithId(entry, "уже в работе");
        PendingOf(entry).Remove(delivered);
        SetProcess(entry, adapter.Object, runId: TestRunId + 1);

        _sut.PreemptForPending(session.Id, delivered.Id).Should().Be(PendingPreemptOutcome.AlreadyDelivered);

        adapter.Verify(a => a.Interrupt(), Times.Never(), "новый ход чужой записью не трогаем");
    }

    [Fact]
    public async Task PreemptById_ПрогонСменилсяМеждуСнимкомИInterrupt_PromotedБезInterrupt()
    {
        // Гонка с концом хода: прогон завершился, начался следующий. Снимок RunId устарел —
        // Interrupt не делается (убили бы новый ход), запись уже в голове и уйдёт следующим
        // штатным разбором.
        var session = await MkBusySessionAsync("byid-promoted", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var head = EnqueueWithId(entry, "первое");
        var target = EnqueueWithId(entry, "второе");
        // Точка встречи — чтение SubmittedTurnSeq в снимке (идёт после RunId под PendingLock):
        // меняем RunId ровно между снимком и сверкой, без таймаутов и Task.Delay.
        adapter.SetupGet(a => a.SubmittedTurnSeq).Returns(() =>
        {
            entry.GetType().GetField("RunId")!.SetValue(entry, TestRunId + 1);
            return 0;
        });

        _sut.PreemptForPending(session.Id, target.Id).Should().Be(PendingPreemptOutcome.Promoted);

        adapter.Verify(a => a.Interrupt(), Times.Never(), "устаревший прогон не прерываем");
        _sut.GetPending(session.Id).Select(p => p.Id).Should().Equal(new[] { target.Id, head.Id },
            "запись в голове — уйдёт следующим штатным разбором");

        // Следующий ход кончился сам — разбор доставляет переставленную запись.
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId + 1);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));
        adapter.Verify(a => a.SendMessageAsync(It.Is<string>(t => t.Contains("второе")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
    }

    [Fact]
    public async Task PreemptById_ГонкаСОтменой_ИтогСогласованВОбоихПорядках()
    {
        // Отмена и перестановка сериализованы ОДНИМ entry.PendingLock: кто первый, тот прав.
        // Обе операции стартуют одновременно (общий ивент + Task.WhenAll), порядок задаёт
        // планировщик — Task.Delay окна не создаёт. Раунды множат редкие межпоточные окна;
        // в каждом итог обязан быть согласован: запись отменена и покинула очередь, соседние
        // записи целы и сохранили порядок, Interrupt — не более одного на перебой.
        var session = await MkBusySessionAsync("byid-cancel-race", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        // Персистенция очереди в раундах не нужна и только утяжеляет отмену, сужая окно гонки.
        PendingOf(entry).Changed = null;

        const int rounds = 1000;
        var preempted = 0;
        for (var r = 0; r < rounds; r++)
        {
            // Свой прогон на раунд: DrainOnExitedRun прошлого раунда не должен дать AlreadyArmed.
            SetProcess(entry, adapter.Object, runId: TestRunId + r);
            PendingOf(entry).Clear();
            var first = EnqueueWithId(entry, "первое");
            var target = EnqueueWithId(entry, "спорная");
            var third = EnqueueWithId(entry, "третье");

            using var go = new ManualResetEventSlim(false);
            var cancel = Task.Run(() => { go.Wait(); return _sut.CancelPendingAsync(session.Id, target.Id); });
            var preempt = Task.Run(() => { go.Wait(); return _sut.PreemptForPending(session.Id, target.Id); });
            go.Set();
            await Task.WhenAll(cancel, preempt);

            var outcome = await preempt;
            var cancelled = await cancel;
            if (outcome == PendingPreemptOutcome.Preempted) preempted++;

            outcome.Should().BeOneOf(
                new[] { PendingPreemptOutcome.Preempted, PendingPreemptOutcome.AlreadyDelivered },
                "на одном замке иных исходов гонка не даёт (раунд {0})", r);
            cancelled.Should().BeTrue(
                "отмена доходит всегда: перебой запись не изымает, а только переставляет (раунд {0})", r);
            _sut.GetPending(session.Id).Select(p => p.Id).Should().Equal(new[] { first.Id, third.Id },
                "запись снята, соседние целы, порядок сохранён (раунд {0})", r);
        }

        adapter.Invocations.Count(i => i.Method.Name == nameof(ILlmSessionAdapter.Interrupt))
            .Should().Be(preempted, "Interrupt — ровно на перебитом прогоне, не более одного раза");
    }

    [Fact]
    public async Task PreemptById_ПерестановкаРассылаетОчередьВСерверномПорядке()
    {
        // Перестановка меняет серверный порядок очереди: клиент обязан получить его тем же
        // pending_messages, иначе показывал бы запись ниже, чем её на самом деле пошлют.
        var session = await MkBusySessionAsync("byid-broadcast", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var first = EnqueueWithId(entry, "первое");
        var target = EnqueueWithId(entry, "спорная");
        ClearSent();

        _sut.PreemptForPending(session.Id, target.Id).Should().Be(PendingPreemptOutcome.Preempted);

        // Рассылка стартует синхронно внутри синхронного API; WaitUntil страхует от сдвига
        // планировщика, если транспорт когда-нибудь станет настоящим асинхронным.
        WaitUntil(() => Sent<PendingMessagesMessage>().Any(), "перестановка обязана разослать очередь");
        Sent<PendingMessagesMessage>().Last().Items.Select(i => i.Id)
            .Should().Equal(new[] { target.Id, first.Id }, "клиент видит серверный порядок: цель в голове");
    }

    [Theory]
    [InlineData(PendingKind.SteerRestore, false)]
    [InlineData(PendingKind.AgentSteerRestore, false)]
    [InlineData(PendingKind.Agent, true)]
    public async Task PreemptById_НеперебиваемыеЗаписи_ОтказБезInterrupt(PendingKind kind, bool silent)
    {
        // Восстановление уточнения — не самостоятельный ход очереди, скрытая запись — служебная
        // подача без карточки: кнопки на них нет, и перебой не должен их «повышать» в голову.
        var session = await MkBusySessionAsync($"byid-nonpreempt-{kind}-{silent}", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var record = EnqueueWithId(entry, "не перебивать", kind, silent: silent);

        _sut.PreemptForPending(session.Id, record.Id).Should().Be(PendingPreemptOutcome.NotPreemptable);

        adapter.Verify(a => a.Interrupt(), Times.Never());
        _sut.GetPending(session.Id).Should().ContainSingle();
    }

    // B3-инвариант: DTO очереди и перебой не расходятся в допуске. Кнопку клиент рисует по
    // признаку записи, сервер решает тем же признаком — значит preemptable=false обязан дать
    // NotPreemptable, а preemptable=true не может получить этот отказ (остальные отказы
    // зависят от состояния чата и допуска не касаются).
    [Theory]
    [InlineData(PendingKind.Agent, false)]
    [InlineData(PendingKind.User, false)]
    [InlineData(PendingKind.Report, false)]
    [InlineData(PendingKind.SteerRestore, false)]
    [InlineData(PendingKind.AgentSteerRestore, false)]
    [InlineData(PendingKind.Agent, true)]
    public async Task PreemptById_ДопускСовпадаетСПризнакомЗаписи(PendingKind kind, bool silent)
    {
        var session = await MkBusySessionAsync($"byid-agree-{kind}-{silent}", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var record = EnqueueWithId(entry, "запись", kind, silent: silent);

        var outcome = _sut.PreemptForPending(session.Id, record.Id);

        if (record.Preemptable)
            outcome.Should().NotBe(PendingPreemptOutcome.NotPreemptable,
                "кнопка есть — сервер обязан допустить перебой");
        else
            outcome.Should().Be(PendingPreemptOutcome.NotPreemptable,
                "кнопки нет — сервер обязан отказать тем же признаком");
    }

    [Fact]
    public async Task PreemptById_АктивныйЦикл_ОтказLoopActive()
    {
        // При активном цикле «до готово» drain агентскую запись пропустит — перебой убил бы
        // итерацию, ничего не доставив. Решение Софьи: честный отказ loop_active.
        var session = await MkBusySessionAsync("byid-loop", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var target = EnqueueWithId(entry, "агентский доклад");

        _sut.PreemptForPending(session.Id, target.Id).Should().Be(PendingPreemptOutcome.LoopActive);

        adapter.Verify(a => a.Interrupt(), Times.Never());
        _sut.GetPending(session.Id).Select(p => p.Id).Should().Contain(target.Id);
    }

    [Fact]
    public async Task PreemptById_АктивныйЦикл_УстаревшийIdДаётAlreadyDelivered()
    {
        // Поиск записи идёт раньше отказа цикла: карточку нажали, а запись уже доставлена или
        // снята крестиком. Клиенту нужен already_delivered, а не loop_active — по коду он
        // отличает «уже ушло» от «идёт цикл».
        var session = await MkBusySessionAsync("byid-loop-stale", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var gone = EnqueueWithId(entry, "уже снята");
        PendingOf(entry).Remove(gone);

        _sut.PreemptForPending(session.Id, gone.Id).Should().Be(PendingPreemptOutcome.AlreadyDelivered,
            "записи нет — отказ цикла описывает только живую запись");

        adapter.Verify(a => a.Interrupt(), Times.Never());
    }

    [Fact]
    public async Task PreemptById_АгентскаяЗапись_ДоставляетсяСоТвоимиОтправителем()
    {
        // Агентское не становится человеческим: перестановка не переписывает запись, а доставка
        // несёт исходные поля отправителя.
        var session = await MkBusySessionAsync("byid-agent", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        EnqueueWithId(entry, "человеческое первое", PendingKind.User);
        var target = EnqueueWithId(entry, "агентский доклад", PendingKind.Agent,
            senderPersonaId: "persona-1", senderOrigin: "Проект А", agentDepth: 2,
            suppressTasksExecute: true, senderChatName: "Чат-отправитель", senderUserId: "user-9");

        _sut.PreemptForPending(session.Id, target.Id).Should().Be(PendingPreemptOutcome.Preempted);

        _sut.GetPending(session.Id).First().Should().Be(target, "перестановка не переписывает запись");

        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        var stored = GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Single();
        stored.Text.Should().Be("агентский доклад");
        stored.ViaAgent.Should().BeTrue("агентская подача не становится человеческой");
        stored.SenderPersonaId.Should().Be("persona-1");
        stored.SenderOrigin.Should().Be("Проект А");
        stored.SenderChatName.Should().Be("Чат-отправитель");
        // История не объявляет человека автором агентской подачи (HumanAuthorOf), но запись
        // очереди свой SenderUserId сохранила — это доказано сверкой с ней выше.
        stored.SenderUserId.Should().BeNull("агентская подача не объявляет человека автором");
        // Глубина подачи и подавление задач — часть тех же полей отправителя: доставка из
        // очереди не должна «повышать» агентский ход до человеческих возможностей.
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("агентский доклад")),
            It.IsAny<IReadOnlyList<string>>(), 2, true), Times.Once(),
            "AgentDepth и SuppressTasksExecute доезжают до процесса вместе с записью");
    }

    // --- Живой ожидатель awaited-хода агента (TurnWaiter, дефект 583b48ae) ---
    // Прод-дефект: человек писал в чат, пока шёл awaited-ход агента через chats_send, и получал
    // общую «Ошибка отправки: An unexpected error occurred invoking 'SendMessage' on the server»:
    // ядро приёма бросало «Сессия занята другим ходом» вместо постановки в очередь.

    [Theory]
    [InlineData(SessionStatus.Working)]
    [InlineData(SessionStatus.Waiting)]
    [InlineData(SessionStatus.Active)]
    public async Task SendMessage_ЖивойTurnWaiter_РепликаВОчередьБезПрерыванияИВторогоХода(SessionStatus status)
    {
        // Живой ожидатель awaited-хода — такая же занятость, как идущий ход, при любом статусе:
        // Active — окно между взятием ожидателя и ApplyStatusAsync(Working), и без проверки
        // реплика человека запустила бы параллельный ход (его result разрешил бы чужого ожидателя).
        var session = await MkBusySessionAsync("waiter-" + status, status);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);

        var outcome = await _sut.SendMessageAsync(session.Id, "Ну как?", []);

        outcome.Should().Be(SendUserOutcome.Queued, "ожидатель awaited-хода — занятость, а не отказ хаба");
        adapter.Verify(a => a.Interrupt(), Times.Never(), "awaited-ход агента не прерываем — chats_send ждёт не обрубок");
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("Ну как?");
        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(waiter, "ожидатель жив и не разрешён");

        // В статусе Active постановка форсирует drain — гейт ожидателя обязан его отбить.
        // В Working/Waiting тот же инвариант держит штатный разбор по терминалу (следующий тест).
        await (Task)InvokePrivate("DrainNextPendingAsync", session.Id)!;
        await WaitForSendAsync(adapter, TimeSpan.FromMilliseconds(300));
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never(), "параллельный ход не запускается");
        _sut.GetPending(session.Id).Should().ContainSingle("drain не изымает сообщение при живом ожидателе");
    }

    [Fact]
    public async Task DrainNextPending_ЖивойTurnWaiter_НеИзымаетСообщение_АПослеСнятияДоставляет()
    {
        // Гонка Active + TurnWaiter: чат по статусу свободен, а awaited-ход агента ещё жив.
        // Drain обязан уступить ПОД PendingLock (fail-fast), не изымая сообщение; снятие
        // ожидателя (то же Interlocked-снятие, что делает TurnCompletion) открывает разбор.
        var session = await MkBusySessionAsync("drain-waiter", SessionStatus.Active);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        EnqueueUser(entry, "ждала ожидателя");
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);

        await (Task)InvokePrivate("DrainNextPendingAsync", session.Id)!;
        await WaitForSendAsync(adapter, TimeSpan.FromMilliseconds(300));
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
        _sut.GetPending(session.Id).Should().ContainSingle("сообщение не изъято, пока ожидатель жив");

        SetTurnWaiter(entry, null);

        await (Task)InvokePrivate("DrainNextPendingAsync", session.Id)!;
        adapter.Verify(a => a.SendMessageAsync(It.Is<string>(t => t.Contains("ждала ожидателя")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Once(),
            "после снятия ожидателя очередь доигрывается");
        _sut.GetPending(session.Id).Should().BeEmpty();
    }

    [Theory]
    [InlineData("result")]
    [InlineData("error")]
    [InlineData("exited")]
    public async Task TurnWaiter_Терминал_СнимаетОжидателяИДоставляетОчередьПоФИФО(string kind)
    {
        // Ожидатель живёт до терминала прогона и снимается TurnCompletion ДО запуска drain —
        // на этом порядке держится доставка накопленного. Ровно один ход за терминал и прежний
        // FIFO: второй drain не запускается (после первой доставки статус снова Working), голова
        // очереди уходит первой, хвост ждёт конца уже этого хода.
        var session = await MkBusySessionAsync("waiter-end-" + kind, SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        // exited без result: разбор по мёртвому прогону (drainOnDeadRun) видит HasLiveTurn=false
        if (kind == "exited")
            adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);

        (await _sut.SendMessageAsync(session.Id, "первая реплика", [])).Should().Be(SendUserOutcome.Queued);
        (await _sut.SendMessageAsync(session.Id, "вторая реплика", [])).Should().Be(SendUserOutcome.Queued);
        _sut.GetPending(session.Id).Should().HaveCount(2);

        ServerMessage terminal = kind switch
        {
            "result" => new ResultMessage("success", 10, 1, null, null),
            "error" => new ErrorMessage("провайдер недоступен"),
            _ => new ExitedMessage(),
        };
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            terminal, TestRunId);

        ((object?)GetTurnWaiter(entry)).Should().BeNull("терминал снимает ожидателя");
        waiter.Task.IsCompleted.Should().BeTrue("ожидатель chats_send разрешён, а не брошен");
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));
        adapter.Verify(a => a.SendMessageAsync(It.Is<string>(t => t.Contains("первая реплика")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Once(),
            "голова очереди доставлена ровно один раз");
        adapter.Verify(a => a.SendMessageAsync(It.Is<string>(t => t.Contains("вторая реплика")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Never(),
            "второе сообщение ждёт конца уже доставленного хода");
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("вторая реплика");
    }

    // ─── C-D4-H4B (вердикт 0838693c, блокер 3): резолв ожидателя — только по кадрам своего прогона ───
    // Поздний терминал ЧУЖОГО (доживающего/заменённого) прогона не разрешает ожидатель
    // СВЕЖЕГО awaited-хода: иначе свежий ход получает ложный Succeeded:false с чужим
    // текстом, пока его собственный прогон жив и донесёт настоящий результат без
    // ожидателя. Кадры с runId == 0 (тестовый шов без привязки) — прежнее поведение;
    // контроль: терминал СВОЕГО прогона ожидатель разрешает как прежде.
    [Theory]
    [InlineData("error")]
    [InlineData("exited")]
    public async Task TurnWaiter_ЧужойПрогон_ТерминалНеРезолвитОжидателя(string kind)
    {
        var session = await MkBusySessionAsync("waiter-foreign-" + kind, SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object); // entry.RunId = TestRunId
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);

        // Терминал чужого прогона — поздний хвост доживающего (старый runId).
        ServerMessage foreign = kind == "error"
            ? new ErrorMessage("хвост умирающего прогона")
            : new ExitedMessage();
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            foreign, TestRunId + 1);

        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(waiter,
            "чужой кадр не забрал ожидатель свежего awaited-хода");
        waiter.Task.IsCompleted.Should().BeFalse("ложного резолва при живом awaited-ходе нет");
        adapter.Verify(a => a.Interrupt(), Times.Never());

        // Контроль: терминал СВОЕГО прогона разрешает ожидатель (гейт не отрезает штатный путь).
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        waiter.Task.IsCompleted.Should().BeTrue("свой прогон разрешает ожидатель как прежде");
    }

    // ─── C-D4-H4B (вердикт 0838693c, блокер 4): разбор очереди — только по кадрам своего прогона ───
    // Поздний result ЧУЖОГО прогона не запускает разбор очереди при идущем живом прогоне:
    // доставка через DeliverPendingAsync ждёт смерти живого прогона
    // (AwaitPreviousTurnExitAsync) и по потолку зовёт его Interrupt — живой ход убивался
    // бы ради очереди чужим терминалом. Разбор fire-and-forget: «красный» сигнал обязан
    // давать assertion, а не гонка (то же окно, что у Exited_ЧужогоПрогона).
    [Fact]
    public async Task РазборОчереди_ЧужойПрогон_ResultНеЗапускаетDrain()
    {
        var session = await MkBusySessionAsync("drain-foreign", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object); // entry.RunId = TestRunId, HasLiveTurn = true
        EnqueueUser(entry, "сообщение ждёт конца своего прогона");

        // Result чужого прогона (поздний хвост доживающего).
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId + 1);

        await Task.Delay(150); // разбор fire-and-forget: даём ему шанс (неправильно) стартовать
        _sut.GetPending(session.Id).Should().ContainSingle("чужой кадр не запускает разбор очереди");
        adapter.Verify(a => a.Interrupt(), Times.Never, "живой прогон не убит чужим кадром");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never, "доставки по чужому кадру нет");

        // Контроль: result СВОЕГО прогона разбирает очередь как прежде.
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));
        _sut.GetPending(session.Id).Should().BeEmpty("свой result — штатный разбор очереди");
    }

    [Fact]
    public async Task SendMessage_ЖивойTurnWaiter_ПереполненнаяОчередь_ОтказHubException()
    {
        // Потолок очереди и текст отказа не менялись: реплика сверх десяти не добавляется,
        // ожидатель не трогается. Тип — HubException (дефект fc21270f): SignalR доносит до
        // клиента текстом и маркером «HubException: » только этот тип, а прежний
        // InvalidOperationException доезжал общей ошибкой invoke без причины — фронт
        // классифицировал отказ как «исход неизвестен» («не подтверждено») вместо возврата
        // текста реплике. REST-путь (SendMessageAndWaitAsync) по-прежнему возвращает
        // QueueFull значением — контракт там не менялся.
        var session = await MkBusySessionAsync("waiter-full", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);
        for (var i = 0; i < 10; i++) EnqueueUser(entry, "ждёт " + i);

        var act = async () => await _sut.SendMessageAsync(session.Id, "сверх потолка", []);

        (await act.Should().ThrowAsync<HubException>())
            .Which.Message.Should().Contain("В очереди чата уже 10 сообщений")
            .And.Contain("дождитесь, пока она разберётся");
        _sut.GetPending(session.Id).Should().HaveCount(10, "реплика сверх потолка не добавлена");
        ((object?)GetTurnWaiter(entry)).Should().BeSameAs(waiter);
        adapter.Verify(a => a.Interrupt(), Times.Never());
    }

    // --- Непрочитанность: доводка статуса не воскрешает точку у прочитанного чата ---

    [Fact]
    public async Task Exited_ПослеПрочтения_НеДелаетЧатНепрочитанным()
    {
        // Инцидент 06.09.2026: чат открыли (LastReadAt догнал UpdatedAt), ушли из него, а
        // спустя секунды пришла доводка exited — безусловный UpdatedAt снова обгонял отметку
        // прочтения, и серая точка на кнопках проекта и стены возвращалась сама собой
        var session = await MkBusySessionAsync("unread-exited", SessionStatus.Active);
        session.UpdatedAt = DateTime.UtcNow.AddMinutes(-1);
        session.LastReadAt = session.UpdatedAt;
        var updatedAt0 = session.UpdatedAt;

        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);

        session.Status.Should().Be(SessionStatus.Finished, "статус доводится как раньше");
        session.UpdatedAt.Should().Be(updatedAt0, "за exited нового содержимого нет");
        session.LastReadAt.Should().Be(session.UpdatedAt, "чат остаётся прочитанным");
    }

    [Fact]
    public async Task Result_ДвигаетUpdatedAt_ОтветЭтоНовоеСодержимое()
    {
        // Контроль пары к предыдущему: ответ хода обязан помечать чат непрочитанным —
        // иначе на другом устройстве ход прошёл бы вовсе незаметно
        var session = await MkBusySessionAsync("unread-result", SessionStatus.Working);
        session.UpdatedAt = DateTime.UtcNow.AddMinutes(-1);
        session.LastReadAt = session.UpdatedAt;
        var updatedAt0 = session.UpdatedAt;

        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);

        session.Status.Should().Be(SessionStatus.Active);
        session.UpdatedAt.Should().BeAfter(updatedAt0);
    }

    [Fact]
    public async Task Exited_БезResult_ПриНепустойОчереди_РазбираетЕё()
    {
        // Прогон умер без result (смерть процесса, ватчдог), а сообщение стоит в очереди.
        // Пока каждая отправка убивала ход, дыру закрывала метка DrainOnExitedRun; теперь
        // отправка ход не трогает, и без разбора по exited сообщение висело бы призраком
        // при простаивающем чате — забрать его смогла бы только следующая отправка.
        var session = await MkBusySessionAsync("dead-run-drain", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        await _sut.SendMessageAsync(session.Id, "жду доставки", []);
        adapter.Verify(a => a.Interrupt(), Times.Never());

        // Боевой порядок: ClaudeSession обнуляет прогон ДО отправки exited (HasLiveTurn=false),
        // но обёртка FallbackLlmSessionAdapter отдаёт придержанный exited вниз из SettleAsync и
        // снимает оркестрацию лишь в finally — то есть ПОСЛЕ нас. Стаб это воспроизводит: гейт
        // разбора обязан смотреть на живой прогон, а не на занятость адаптера целиком.
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(true);
        // Процесс умер сам: exited без предшествующего result и без метки разбора
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        _sut.GetPending(session.Id).Should().BeEmpty("очередь разобрана по смерти прогона");
    }

    [Fact]
    public async Task Стоп_ЗатемОтправка_ДоставляетПоExitedУбитогоХода()
    {
        // Ходовой сценарий: «Стоп» → сразу отправить исправленный текст, пока exited убитого
        // хода ещё в пути. Статус до exited остаётся Working, метку разбора «Стоп» не ставит —
        // без разбора по смерти прогона сообщение застряло бы навсегда.
        var session = await MkBusySessionAsync("stop-then-send", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        _sut.Interrupt(session.Id);                                  // «Стоп»: очередь заморожена
        await _sut.SendMessageAsync(session.Id, "давай иначе", []);  // возобновление: разморозка + enqueue

        // Прогон, убитый «Стопом», мёртв, а оркестрация фолбэка ещё не снята — тот же боевой
        // порядок, что и в тесте выше (её снимает finally уже после доставки exited вниз)
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(true);
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        _sut.GetPending(session.Id).Should().BeEmpty("сообщение ушло в работу, а не зависло");
    }

    [Fact]
    public async Task Exited_ЗамороженнаяОчередь_НеРазбираетсяРазборомМёртвогоПрогона()
    {
        // Инвариант «Стоп»: заморозку снимает только возобновление пользователем. Новый
        // разбор по смерти прогона не должен его обходить, иначе сразу после «Стоп» хлынул
        // бы ход из очереди — ровно то, от чего заморозка и защищает.
        var session = await MkBusySessionAsync("frozen-dead-run", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        await _sut.SendMessageAndWaitAsync(session.Id, "агентский доклад", TimeSpan.Zero);
        _sut.Interrupt(session.Id); // «Стоп» морозит очередь

        adapter.SetupGet(a => a.HasLiveTurn).Returns(false); // прогон убит «Стопом»
        adapter.SetupGet(a => a.OrchestrationActive).Returns(true);
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ExitedMessage(), TestRunId);
        await Task.Delay(150);

        _sut.GetPending(session.Id).Should().ContainSingle("замороженная очередь ждёт возобновления");
    }

    [Fact]
    public async Task PreemptForPending_ЧатБезЖивогоПрогона_Отказывает()
    {
        // Чат числится занятым, а прогона нет (ход убил ватчдог/сбой, статус остался): убивать
        // нечего, exited не придёт. Ответить «прервал» значило бы соврать клиенту — он нарисует
        // «Прервано», а сообщение так и не уйдёт. Такой чат реанимирует «Стоп».
        var session = await MkBusySessionAsync("preempt-stuck", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        SetProcess(entry, adapter.Object);
        await _sut.SendMessageAsync(session.Id, "срочное", []);

        _sut.PreemptForPending(session.Id).Should().Be(PendingPreemptOutcome.NothingToPreempt);

        adapter.Verify(a => a.Interrupt(), Times.Never());
        _sut.GetPending(session.Id).Should().ContainSingle("сообщение осталось ждать");
    }

    [Fact]
    public async Task PreemptForPending_ВоВремяКомпакции_Отказывает()
    {
        // Компакция — обычный ход, но обёртка фолбэка его не оркеструет и exited убитой
        // компакции ГЛОТАЕТ: до SessionManager не дошло бы ничего, чат остался бы в вечном
        // Working с застрявшей очередью. Прерывать её нельзя — отказываем честно.
        var session = await MkBusySessionAsync("preempt-compact", SessionStatus.Active);
        session.ClaudeSessionId = "csid-compact"; // иначе сворачивать нечего и CompactAsync выйдет сразу
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        await _sut.CompactAsync(session.Id);
        await _sut.SendMessageAsync(session.Id, "во время сжатия", []);

        _sut.PreemptForPending(session.Id).Should().Be(PendingPreemptOutcome.NothingToPreempt);
        adapter.Verify(a => a.Interrupt(), Times.Never());

        // Компакция дошла до конца сама — очередь разбирается штатным путём, по её result
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        _sut.GetPending(session.Id).Should().BeEmpty("очередь разобрана по result компакции");
    }

    [Fact]
    public async Task PreemptForPending_БезОчередиИлиБезХода_НичегоНеПрерывает()
    {
        // Холостой перебой убил бы чужой только что стартовавший ход, ничего не доставив
        var session = await MkBusySessionAsync("manual-preempt-noop", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        _sut.PreemptForPending(session.Id).Should().Be(PendingPreemptOutcome.NothingToPreempt, "очередь пуста — доставлять нечего");

        await _sut.SendMessageAsync(session.Id, "срочное", []);
        session.Status = SessionStatus.Active; // ход кончился сам, пока пользователь целился в кнопку
        _sut.PreemptForPending(session.Id).Should().Be(PendingPreemptOutcome.NothingToPreempt, "ход уже не идёт — прерывать нечего");
        adapter.Verify(a => a.Interrupt(), Times.Never());
    }

    [Fact]
    public async Task SendMessage_User_ВЦиклеДоГотово_НеСнимаетЦиклИПрерываетХод()
    {
        // Сообщение пользователя в чат с активным циклом НЕ снимает цикл (решение владельца
        // 2026-08-08): ход прерывается, сообщение встаёт в очередь, цикл остаётся активным.
        // WorkLoopMessage(active:false) не рассылается — цикл не выключен.
        var session = await MkBusySessionAsync("preempt-loop", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        ClearSent();

        var outcome = await _sut.SendMessageAsync(session.Id, "вмешаться в цикл", []);

        outcome.Should().Be(SendUserOutcome.QueuedPreempted);
        _sut.GetById(session.Id)!.WorkLoop.Should().NotBeNull("сообщение пользователя не снимает цикл");
        Sent<WorkLoopMessage>().Should().NotContain(m => !m.Active,
            "выключение цикла не рассылается — цикл остаётся активным");
        adapter.Verify(a => a.Interrupt(), Times.Once());
        _sut.GetPending(session.Id).Should().ContainSingle()
            .Which.Kind.Should().Be(PendingKind.User);
    }

    [Fact]
    public async Task SendMessage_User_ЦиклМеждуИтерациями_НеСнимаетЦиклИДоставляетИтерациюСПротоколом()
    {
        // Между итерациями цикла чат на мгновение свободен: прерывать нечего (Interrupt не
        // зовётся), но цикл НЕ снимается — сообщение продолжает его следующей итерацией:
        // dispatchNow форсирует разбор, и доставленный ход несёт протокол цикла (WorkLoopTurn).
        var session = await MkBusySessionAsync("preempt-idle-loop", SessionStatus.Active);
        session.Name = "есть имя";
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var outcome = await _sut.SendMessageAsync(session.Id, "вмешаться между итерациями", []);

        outcome.Should().Be(SendUserOutcome.Queued);
        _sut.GetById(session.Id)!.WorkLoop.Should().NotBeNull("цикл продолжается");
        adapter.Verify(a => a.Interrupt(), Times.Never());
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("вмешаться между итерациями")
                            && t.Contains("[ЦИКЛ «ДО ГОТОВО»]")),
            It.IsAny<IReadOnlyList<string>>(), It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
        _sut.GetPending(session.Id).Should().BeEmpty();
    }

    // Дыра в очереди (решение владельца 17.10): chats_send в ЗАНЯТЫЙ чат кладёт QueuedMessage
    // с правильной AgentDepth, но DeliverPendingAsync для агентского сообщения звал
    // SendMessageAsync(…, auto: true, …) БЕЗ глубины — ход стартует с глубиной 0, и потолок
    // глубины запуска (allowedDepth = 1) становится фиктивным: глубина 1, доставленная из
    // очереди, проходила гейт как 0 (живой инцидент 17.10: второе сообщение Александра
    // Софье пришло через очередь, и запуск прошёл, хотя первое, прямое, получило отказ).
    // Регрессия: агентское сообщение глубины 1, доставленное из очереди, даёт ход с глубиной 1.
    [Fact]
    public async Task Очередь_ДоставкаАгентскогоГлубины1_ХодСГлубиной1()
    {
        var session = await MkBusySessionAsync("queue-depth", SessionStatus.Working);
        var entry = GetEntry(session.Id);

        // Мок-адаптер, фиксирующий глубину, которую ход реально получил (аргумент SendMessageAsync)
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        int? capturedDepth = null;
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string>()))
            .Callback<string, IReadOnlyList<string>?, int, bool, string?>(
                (_, _, depth, _, _) => capturedDepth = depth)
            .Returns(Task.CompletedTask);
        SetProcess(entry, adapter.Object);

        // Агентское сообщение глубины 1 — как chats_send из другого чата
        var next = new QueuedMessage(Guid.NewGuid().ToString("N"), "сообщение глубины 1",
            null, null, 1, DateTime.UtcNow, Kind: PendingKind.Agent);

        var method = typeof(SessionManager).GetMethod("DeliverPendingAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var task = (Task)method.Invoke(_sut, [session.Id, entry, next])!;
        await task;

        capturedDepth.Should().Be(1,
            "доставка из очереди донесла глубину хода — потолок глубины запуска не фиктивный");
    }

    private static QueuedMessage UserQueued(string text) =>
        new(Guid.NewGuid().ToString("N"), text, null, null, 0, DateTime.UtcNow, Kind: PendingKind.User);

    // Поздний restore адаптера («доставка не доказана») — SteerModelReplay=true: реплика едет
    // модели новым ходом (replay-ветка SendDirectAsync), как в сценарии W5-BLOCKERS п.5.
    private static QueuedMessage SteerRestoreQueued(string text) =>
        new(Guid.NewGuid().ToString("N"), text, null, null, 0, DateTime.UtcNow, Kind: PendingKind.SteerRestore,
            SteerModelReplay: true);

    // White-box: кладёт готовое QueuedMessage в очередь — для видов, у которых нет хелпера в базе
    // (SteerRestore). Та же мотивация, что у EnqueueUser: моделирует «запись встала в очередь, пока
    // ход стримился» без побочных эффектов реальной постановки (interrupt/dispatchNow).
    private static void EnqueuePending(object entry, QueuedMessage msg) =>
        ((System.Collections.IList)entry.GetType().GetField("Pending")!.GetValue(entry)!).Add(msg);

    // TS-5: очередь живёт в TurnIntake, и пока доживает прогон предыдущего хода, у человека
    // нет ни карточки очереди (уже снята), ни баллона (ещё не показан) — «queued» закрывает дыру.
    [Fact]
    public async Task Очередь_ПредыдущийПрогонЖив_QueuedРаньшеБаллонаСообщения()
    {
        EnableAwaitPreviousExit(5);
        var session = await MkBusySessionAsync("queued-phase", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        var alive = true;
        adapter.SetupGet(a => a.HasLiveTurn).Returns(() => Volatile.Read(ref alive));
        SetProcess(entry, adapter.Object);
        // Прогон «умирает» сразу после рассылки queued — ожидание заканчивается без потолка
        _broadcaster.Gate = msg =>
        {
            if (msg is TurnStartPhaseMessage { Phase: "queued" }) Volatile.Write(ref alive, false);
            return Task.CompletedTask;
        };
        try
        {
            var method = typeof(SessionManager).GetMethod("DeliverPendingAsync",
                BindingFlags.NonPublic | BindingFlags.Instance)!;
            await (Task)method.Invoke(_sut, [session.Id, entry, UserQueued("второе сообщение")])!;
        }
        finally { _broadcaster.Gate = null; }

        List<ServerMessage> all;
        lock (_sentMessagesLock) all = _sentMessages.ToList();
        var queuedAt = all.FindIndex(m => m is TurnStartPhaseMessage { Phase: "queued" });
        var balloonAt = all.FindIndex(m => m is UserMessageMessage { Text: "второе сообщение" });
        queuedAt.Should().BeGreaterThanOrEqualTo(0, "ждали смерти прогона — строка «В очереди» обязана появиться");
        balloonAt.Should().BeGreaterThan(queuedAt, "queued идёт раньше пользовательского баллона");
    }

    // TS-5 (доработка): «queued» уже показан, а ход не стартует — отказ по зоне персоны.
    // done шлёт сам TurnIntake: ClaudeSession до старта не дойдёт и фазу не закроет.
    [Theory]
    [InlineData(false)] // пользовательское сообщение из очереди
    [InlineData(true)]  // агентское сообщение из очереди
    public async Task Очередь_ОтказПоЗонеПослеQueued_ШлётсяDone(bool agent)
    {
        EnableAwaitPreviousExit(5);
        var session = await MkBusySessionAsync("queued-zone" + agent, SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var persona = _personaManager.Create(TestUserId, "Сферная", role: null, description: null,
            systemPrompt: null, model: null, effort: null, scope: PersonaScope.Sphere,
            projectId: null, color: null, greeting: null, memoryEnabled: false, sphereId: "s-gone");
        session.PersonaId = persona.Id;
        var adapter = StubAdapter(entry);
        var alive = true;
        adapter.SetupGet(a => a.HasLiveTurn).Returns(() => Volatile.Read(ref alive));
        SetProcess(entry, adapter.Object);
        _broadcaster.Gate = msg =>
        {
            if (msg is TurnStartPhaseMessage { Phase: "queued" }) Volatile.Write(ref alive, false);
            return Task.CompletedTask;
        };
        var next = agent
            ? new QueuedMessage(Guid.NewGuid().ToString("N"), "от агента", null, null, 0, DateTime.UtcNow, Kind: PendingKind.Agent)
            : UserQueued("от человека");
        try
        {
            var method = typeof(SessionManager).GetMethod("DeliverPendingAsync",
                BindingFlags.NonPublic | BindingFlags.Instance)!;
            await (Task)method.Invoke(_sut, [session.Id, entry, next])!;
        }
        finally { _broadcaster.Gate = null; }

        Sent<TurnStartPhaseMessage>().Select(p => p.Phase).Should().Equal(["queued", "done"],
            "ход отклонён зоной персоны и не стартует — строка «В очереди» обязана закрыться");
    }

    [Fact]
    public async Task Очередь_ПредыдущийПрогонУжеМёртв_QueuedНеШлётся()
    {
        EnableAwaitPreviousExit(5);
        var session = await MkBusySessionAsync("queued-dead", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(false);
        SetProcess(entry, adapter.Object);

        var method = typeof(SessionManager).GetMethod("DeliverPendingAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        await (Task)method.Invoke(_sut, [session.Id, entry, UserQueued("без ожидания")])!;

        Sent<TurnStartPhaseMessage>().Should().NotContain(p => p.Phase == "queued",
            "ждать нечего — строка мигнула бы зря");
    }

    // ── TS-13 (решение 21eb0bcf §2б): ожидание прошлого хода — метрика ccs.delivery.await_exit_ms ──
    // В паспорт хода оно не пишется (вторая точка правды); здесь — ровно одно измерение на ожидание,
    // с тегами ceiling_hit/orchestration. Метка «измерение из этого теста» (образец
    // ClaudeSessionPromptCacheTests): колбэк MeterListener исполняется синхронно в потоке Record,
    // поэтому AsyncLocal отсекает измерения параллельных тестов других классов.
    private static readonly AsyncLocal<bool> AwaitMetricMine = new();

    private sealed record AwaitSample(double Value, Dictionary<string, object?> Tags);

    private static List<AwaitSample> CaptureAwaitExitMetrics(Func<Task> action)
    {
        var samples = new List<AwaitSample>();
        using var listener = new MeterListener();
        listener.InstrumentPublished = (instrument, l) =>
        {
            if (instrument.Meter.Name == ServerMetrics.MeterName &&
                instrument.Name == "ccs.delivery.await_exit_ms")
                l.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<double>((_, value, tags, _) =>
        {
            if (!AwaitMetricMine.Value) return;
            var dict = new Dictionary<string, object?>();
            foreach (var t in tags) dict[t.Key] = t.Value;
            lock (samples) samples.Add(new AwaitSample(value, dict));
        });
        listener.Start();
        try
        {
            AwaitMetricMine.Value = true;
            action().GetAwaiter().GetResult();
        }
        finally { AwaitMetricMine.Value = false; }
        return samples;
    }

    private Task InvokeDeliverPendingAsync(string sessionId, object entry, QueuedMessage next)
    {
        var method = typeof(SessionManager).GetMethod("DeliverPendingAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        return (Task)method.Invoke(_sut, [sessionId, entry, next])!;
    }

    [Fact]
    public async Task Очередь_ОжиданиеПрошлогоПрогона_МетрикаОдноИзмерениеБезПотолка()
    {
        EnableAwaitPreviousExit(5);
        var session = await MkBusySessionAsync("await-metric", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        var alive = true;
        adapter.SetupGet(a => a.HasLiveTurn).Returns(() => Volatile.Read(ref alive));
        SetProcess(entry, adapter.Object);
        // Прогон «умирает» через 120 мс после рассылки queued: ожидание проходит цикл опросов
        // (≥1 паузы 50 мс), но заканчивается до потолка — обычный боевой путь.
        _broadcaster.Gate = msg =>
        {
            if (msg is TurnStartPhaseMessage { Phase: "queued" })
                _ = Task.Run(async () => { await Task.Delay(120); Volatile.Write(ref alive, false); });
            return Task.CompletedTask;
        };

        List<AwaitSample> samples;
        try
        {
            samples = CaptureAwaitExitMetrics(() =>
                InvokeDeliverPendingAsync(session.Id, entry, UserQueued("после ожидания")));
        }
        finally { _broadcaster.Gate = null; }

        var sample = samples.Should().ContainSingle(
            "одно ожидание — одно измерение: повторная запись удваивала бы гистограмму").Subject;
        sample.Tags["ceiling_hit"].Should().Be("false", "ожидание закончилось до потолка");
        sample.Tags["orchestration"].Should().Be("false", "обычный адаптер — фолбэка нет");
        sample.Value.Should().BeGreaterThanOrEqualTo(50, "ожидание прошло хотя бы один цикл опроса — значение есть замер, мс");
        sample.Tags.Keys.Should().OnlyContain(tag => ServerMetrics.AllowedTags.Contains(tag));
    }

    [Fact]
    public async Task Очередь_ПотолокОжидания_МетрикаОтмеченаCeilingHitTrue()
    {
        EnableAwaitPreviousExit(1);
        var session = await MkBusySessionAsync("await-ceiling", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        var alive = true;
        adapter.SetupGet(a => a.HasLiveTurn).Returns(() => Volatile.Read(ref alive));
        // Прогон живёт до потолка: умирает только от Interrupt — ветка потолка зовёт его,
        // и grace после этого выходит сразу.
        adapter.Setup(a => a.Interrupt()).Callback(() => Volatile.Write(ref alive, false));
        SetProcess(entry, adapter.Object);

        var samples = CaptureAwaitExitMetrics(() =>
            InvokeDeliverPendingAsync(session.Id, entry, UserQueued("после потолка")));

        var sample = samples.Should().ContainSingle("потолок — тоже выход из ожидания, одно измерение").Subject;
        sample.Tags["ceiling_hit"].Should().Be("true", "ожидание достигло потолка");
        sample.Tags["orchestration"].Should().Be("false", "живой прогон, не фолбэк-оркестрация");
        sample.Value.Should().BeGreaterThanOrEqualTo(1000, "потолок 1 с — значение не меньше ожидания");
    }

    [Fact]
    public async Task Очередь_СбойВМоментОжидания_МетрикаЗаписанаДоПробросаИОдинРаз()
    {
        EnableAwaitPreviousExit(5);
        var session = await MkBusySessionAsync("await-throw", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        int calls = 0;
        // Первый вызов — проверка «есть ли чего ждать» перед ожиданием (true — есть), второй — первый опрос
        // цикла ожидания: исключение уже ВНУТРИ ожидания. Запись в catch делается одна — флаг
        // не даёт повторить её на обычном пути (повтор удвоил бы гистограмму).
        adapter.SetupGet(a => a.HasLiveTurn).Returns(() =>
        {
            if (++calls == 2) throw new InvalidOperationException("сбой чтения занятости");
            return true;
        });
        SetProcess(entry, adapter.Object);

        var samples = CaptureAwaitExitMetrics(async () =>
        {
            Func<Task> act = () => InvokeDeliverPendingAsync(session.Id, entry, UserQueued("сбой"));
            await act.Should().ThrowAsync<InvalidOperationException>();
        });

        var sample = samples.Should().ContainSingle(
            "исключение в момент ожидания не отменяет запись — и не дублирует её").Subject;
        sample.Tags["ceiling_hit"].Should().Be("false");
        sample.Tags["orchestration"].Should().Be("false");
        // Поведение исключительного пути не изменилось (TS-5): показанная «queued» закрывается «done»
        Sent<TurnStartPhaseMessage>().Select(p => p.Phase).Should().Equal(["queued", "done"]);
    }

    [Fact]
    public async Task Очередь_СбойРассылкиDone_ИсходнаяОшибкаОжиданияСохраняется()
    {
        // TS-15 (п.2): сбой самой уборочной рассылки «done» не должен подменять исходную ошибку
        // ожидания — без гарда в catch её исключение заменило бы причину в стексе вызывающего.
        EnableAwaitPreviousExit(5);
        var session = await MkBusySessionAsync("await-done-fail", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        int calls = 0;
        // Как в тесте выше: второй вызов — первый опрос цикла ожидания, исключение ВНУТРИ ожидания.
        adapter.SetupGet(a => a.HasLiveTurn).Returns(() =>
        {
            if (++calls == 2) throw new InvalidOperationException("сбой чтения занятости");
            return true;
        });
        SetProcess(entry, adapter.Object);
        // И уборочная рассылка «done» тоже бросает — её исключение не должно всплыть вместо исходного.
        _broadcaster.Gate = msg =>
        {
            if (msg is TurnStartPhaseMessage { Phase: "done" })
                throw new InvalidOperationException("сбой рассылки done");
            return Task.CompletedTask;
        };
        try
        {
            var act = () => InvokeDeliverPendingAsync(session.Id, entry, UserQueued("сбой"));
            await act.Should().ThrowAsync<InvalidOperationException>()
                .WithMessage("сбой чтения занятости", "исходная причина ожидания, не ошибка уборочной рассылки");
        }
        finally { _broadcaster.Gate = null; }

        // Неудачная уборочная рассылка не считается доставленной (запись — только после гейта):
        // «done» в потоке нет, «queued» остался — строку погасить нечем, это и есть задокументированный отказ.
        Sent<TurnStartPhaseMessage>().Select(p => p.Phase).Should().Equal(["queued"]);
    }

    [Fact]
    public async Task ContinueWorkLoop_ПользовательскоеСообщениеВОчереди_НеШлётДирективуПродолжения()
    {
        // Без двойной отправки (п.4): при user-pending в очереди директива продолжения НЕ шлётся —
        // продолжением служит само сообщение пользователя. Ход-итерация завершается result,
        // в очереди лежит вводная пользователя.
        var session = await MkBusySessionAsync("loop-pending-race", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        SetLoopTurnInFlight(entry, true); // ход-итерация в полёте
        EnqueueUser(entry, "доп. вводная человека");

        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        // Доставка из очереди пошла (сообщение пользователя как следующая итерация)…
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("доп. вводная человека")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
        // …а системной директивы продолжения НЕ было — иначе два хода подряд в один процесс
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("СИСТЕМНАЯ ДИРЕКТИВА — ЦИКЛ")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
        _sut.GetById(session.Id)!.WorkLoop.Should().NotBeNull("цикл продолжается на сообщении пользователя");
    }

    // W5-BLOCKERS п.5 (rework cfd8f405, Major 1): прицельный тест гейта ContinueWorkLoopAsync
    // по составу продолжения. Страховка маркера (SetLoopTurnInFlight) из сценария убрана:
    // в боевом потоке TurnCompletion по result гасит маркер ДО запуска ContinueWorkLoopAsync
    // в фоне, поэтому при мутации гейта соседний if по маркеру не спасает — единственная
    // защита в этом сценарии состав гейта. Прямой белый вызов ContinueWorkLoopAsync делает
    // проверку детерминированной: при мутации директива реально уходит в адаптер (см.
    // ContinueWorkLoop_ВзводитМаркерДоОтправки_ОчередьНеДублируетХод), при верном гейте —
    // уступка до взведения маркера. Позитивный контроль отдельно доигрывает штатный путь:
    // drain по result доставляет реплику как следующую итерацию цикла.
    [Fact]
    public async Task ContinueWorkLoop_ВосстановлениеУточненияВОчереди_НеШлётДирективуПродолжения()
    {
        var session = await MkBusySessionAsync("loop-steer-restore-race", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        EnqueuePending(entry, SteerRestoreQueued("восстановленная реплика человека"));
        // Страховки маркера нет: маркер свободен — единственная защита от директивы здесь гейт.

        // Белый вызов — ровно путь «result хода-итерации → ContinueWorkLoopAsync», но без
        // гонки с drain'ом: TurnCompletion по result ниже ещё не запускал разбор очереди.
        var method = typeof(SessionManager).GetMethod("ContinueWorkLoopAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        await (Task)method.Invoke(_sut, [session.Id])!;

        // Гейт уступил: ни директивы, ни доставок, маркер не взведён, очередь не тронута —
        // реплика дожидается штатного drain'а по result.
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never(),
            "директива продолжения ушла бы в тот же процесс, где drain достанет реплику как итерацию");
        GetLoopTurnInFlight(entry).Should().BeFalse("гейт уступает до взведения маркера итерации");
        _sut.GetPending(session.Id).Should().ContainSingle("реплика ждёт штатного drain по result");

        // Позитивный контроль: доигрываем штатный путь — drain по result подхватывает реплику
        // как следующую итерацию цикла (ход модели по ней поднимается, директива не нужна).
        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("восстановленная реплика человека")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once(),
            "уступка гейта реальна: drain по result доставляет реплику как итерацию");
        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("СИСТЕМНАЯ ДИРЕКТИВА — ЦИКЛ")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never(),
            "системной директивы продолжения не было — иначе два хода подряд в один процесс");
        _sut.GetById(session.Id)!.WorkLoop.Should().NotBeNull("цикл продолжается на восстановленной реплике");
    }

    [Fact]
    public async Task SetWorkLoop_СтопВоВремяХодаСАгентскимВОчереди_НеЗапускаетВторойХод()
    {
        // Major: ручной стоп цикла приходит ВО ВРЕМЯ хода (Status=Working). В очереди лежит
        // агентское сообщение (ждало конца цикла). Без гейта статуса SetWorkLoopAsync завёл бы
        // drain → голова очереди ушла бы вторым ходом в ЖИВОЙ процесс (SendMessageAsync(auto)
        // минует гейт занятости). Гейт: drain запускается только когда чат уже свободен.
        var session = await MkBusySessionAsync("loop-stop-busy", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        SetLoopTurnInFlight(entry, true); // ход-итерация цикла в полёте
        EnqueueAgent(entry, "доклад из параллельного чата");

        await _sut.SetWorkLoopAsync(session.Id, enabled: false, userId: TestUserId, manual: true);

        // Drain запускается в фоне; подставной адаптер синхронен, поэтому, будь гейт снят,
        // SendMessageAsync прилетел бы за доли секунды. Ждём окно и проверяем, что вызова НЕ было.
        await WaitForSendAsync(adapter, TimeSpan.FromMilliseconds(500));
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never(),
            "стоп цикла во время хода не должен пускать второй ход в живой процесс");
        _sut.GetPending(session.Id).Should().ContainSingle(
            "агентское сообщение остаётся ждать штатного drain по result текущего хода");

        // Позитивный контроль (Minor 3): негативная проверка выше — по таймауту, без неё не видно,
        // что сообщение не потерялось, а дождётся своего часа. Доигрываем result текущего хода:
        // статус падает в Active, drain разбирает очередь — накопленное агентское доставляется.
        // Этим же закрывается, что доставка накопленного по result не сломана правками Minor 1–2.
        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));

        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("доклад из параллельного чата")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once(),
            "по result текущего хода накопленное агентское доставляется");
        _sut.GetPending(session.Id).Should().BeEmpty("очередь разобрана после result");
    }

    [Fact]
    public async Task DrainNextPending_ПараллельныеВызовыВне_ОтправляютТолькоОдно()
    {
        // Minor 1: два параллельных drain (выключение цикла из SetWorkLoopAsync + штатный
        // из OnMessageAsync по result) без сериализации вытащили бы по сообщению каждый → два
        // хода. DrainInFlight сериализует разбор вне цикла: второй drain уступает, сообщение
        // ждёт result первого. Чтобы смоделировать реальную параллельность (на ThreadPool),
        // задерживаем отправку первого drain на gate — он висит со взведённым DrainInFlight.
        var session = await MkBusySessionAsync("drain-dedup", SessionStatus.Active);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        EnqueueAgent(entry, "доклад-1");
        EnqueueAgent(entry, "доклад-2");

        var sendGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).Returns(() => sendGate.Task);

        var drain = typeof(SessionManager).GetMethod("DrainNextPendingAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var t1 = Task.Run(async () => await (Task)drain.Invoke(_sut, [session.Id])!);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(1)); // t1 дошёл до отправки, DrainInFlight=true

        var t2 = Task.Run(async () => await (Task)drain.Invoke(_sut, [session.Id])!);
        await Task.WhenAny(t2, Task.Delay(TimeSpan.FromSeconds(1))); // t2 уступил по DrainInFlight

        sendGate.SetResult(); // отпустить первый drain — finally погасит DrainInFlight
        await t1;

        // Отправлено ровно одно — второе сообщение осталось ждать своего хода.
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
        _sut.GetPending(session.Id).Should().ContainSingle("второе сообщение осталось в очереди");
    }

    [Fact]
    public async Task Interrupt_ЧатВЦиклеДоГотово_СнимаетЦикл()
    {
        // «Стоп» — явный путь выключения цикла (п.5): прерывает ход и снимает цикл синхронно,
        // поведение прежнее. WorkLoopMessage(active:false) рассылается.
        var session = await MkBusySessionAsync("loop-stop", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        ClearSent();

        _sut.Interrupt(session.Id);

        _sut.GetById(session.Id)!.WorkLoop.Should().BeNull("«Стоп» снимает цикл");
        Sent<WorkLoopMessage>().Should().ContainSingle(m => !m.Active);
    }

    [Fact]
    public async Task SendMessageAndWait_ОбычныйЗанятыйЧат_ПрерываетХод()
    {
        // Агентское сообщение (chats_send) в обычный занятый чат тоже прерывает ход —
        // доклад доставится сразу, а не после многоминутного хода
        var session = await MkBusySessionAsync("agent-preempt", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "срочный доклад", TimeSpan.Zero);

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        adapter.Verify(a => a.Interrupt(), Times.Once());
        _sut.GetPending(session.Id).Should().ContainSingle();
    }

    [Fact]
    public async Task SendMessageAndWait_ЧатВЦиклеДоГотово_НеПрерывает()
    {
        // Доклады персон не рушат цикл «до готово»: сообщение ждёт конца всего цикла
        var session = await MkBusySessionAsync("agent-loop", SessionStatus.Working);
        await _sut.SetWorkLoopAsync(session.Id, enabled: true, userId: TestUserId);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "доклад в цикл", TimeSpan.Zero);

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        adapter.Verify(a => a.Interrupt(), Times.Never());
        _sut.GetById(session.Id)!.WorkLoop.Should().NotBeNull("агентское сообщение не трогает цикл");
        _sut.GetPending(session.Id).Should().ContainSingle();
    }

    [Fact]
    public async Task SendMessageAndWait_ModeQueue_ОбычныйЗанятыйЧат_НеПрерываетИДоставляетПоResult()
    {
        // DeliveryMode.Queue (прежний preempt=false): агент не рубит чужой рабочий ход (Kill
        // убил бы фоновых сабагентов внутри него) — сообщение ждёт штатного result и уходит
        // в ЖИВОЙ процесс
        var session = await MkBusySessionAsync("agent-nopreempt", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "доклад без прерывания",
            TimeSpan.Zero, mode: DeliveryMode.Queue);

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        adapter.Verify(a => a.Interrupt(), Times.Never());
        _sut.GetPending(session.Id).Should().ContainSingle();

        // Штатный конец хода разбирает очередь: сообщение доставлено, очередь пуста
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 10, 1, null, null), TestRunId);
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(2));
        _sut.GetPending(session.Id).Should().BeEmpty();
        // «Доклад» — агентское (chats_send): drain доставляет как auto: true — не-человеческий ход, маркера не получает (ShouldMarkHumanText: auto → false).
        adapter.Verify(a => a.SendMessageAsync("доклад без прерывания", It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
    }

    [Fact]
    public async Task SendMessageAndWait_ModeQueue_ОжидающийЧат_ПрерываетХод()
    {
        // Waiting прерывается и при Queue (как при прежнем preempt=false): ход на карточке
        // разрешения сам не закончится — «не прерывать» означало бы вечное ожидание.
        // Без прерывания в Waiting умеет только Steer — см. AgentSteer_Waiting_…
        var session = await MkBusySessionAsync("agent-nopreempt-waiting", SessionStatus.Waiting);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "ответ вместо человека",
            TimeSpan.Zero, mode: DeliveryMode.Queue);

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        adapter.Verify(a => a.Interrupt(), Times.Once());
        _sut.GetPending(session.Id).Should().ContainSingle();
    }

    [Fact]
    public async Task SendMessageAndWait_ModePreemptЯвно_ОбычныйЗанятыйЧат_ПрерываетХод()
    {
        // Явный Preempt ведёт себя как дефолт (обратная совместимость контракта)
        var session = await MkBusySessionAsync("agent-preempt-true", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, "срочный доклад",
            TimeSpan.Zero, mode: DeliveryMode.Preempt);

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        adapter.Verify(a => a.Interrupt(), Times.Once());
        _sut.GetPending(session.Id).Should().ContainSingle();
    }

    // --- Гонка TOCTOU очереди: автодоставка при постановке в момент завершения хода ---
    //
    // SendMessageAsync/SendMessageAndWaitAsync читают Info.Status БЕЗ лока, а EnqueuePendingAsync
    // делает Add ПОД PendingLock. Между ними окно: ход завершился (ResultMessage → OnMessageAsync →
    // DrainNextPendingAsync отработал по ЕЩЁ ПУСТОЙ очереди, статус упал в Active), и новое сообщение
    // встаёт в очередь при СВОБОДНОМ чате — триггер автодоступы (по result) уже стрелял. Фикс: в
    // EnqueuePendingAsync после Add, под локом, проверить переход очереди 0→1 при свободном статусе
    // и форсировать DrainNextPendingAsync (идемпотентен). Проверяем сам инвариант white-box'ом:
    // приватный EnqueuePendingAsync + заглушка адаптера (чтобы доставка не запускала claude.exe).

    [Fact]
    public async Task EnqueuePending_СвободныйЧат_ФорсируетДоставкуИОчищаетОчередь()
    {
        // Симуляция окна result: ход «только что» завершился, статус Active, очередь пуста.
        // Без фикса сообщение зависло бы в очереди до следующего действия пользователя.
        var session = await MkBusySessionAsync("race", SessionStatus.Active);
        session.Name = "есть имя"; // иначе фоновый уточнятор заголовка полезет в локальную модель
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        // Детерминированный сигнал доставки: адаптер зажигает TCS в момент вызова. Poll по
        // очереди (как и по invocations) здесь не годится — DrainNextPendingAsync изымает
        // сообщение (RemoveAt → очередь пуста) ДО вызова adapter.SendMessageAsync, а под
        // нагрузкой между RemoveAt и вызовом адаптера проходит значимое время. TCS ловит
        // сам факт доставки без гонок и таймаутных окон.
        var delivered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()))
            .Callback(() => delivered.TrySetResult(true))
            .Returns(Task.CompletedTask);

        var result = await InvokeEnqueuePendingAsync(session.Id, entry, "зависшее сообщение");

        result.Should().BeOfType<SendAndWaitResult.Queued>().Which.Position.Should().Be(1);
        // DrainNextPendingAsync работает в fire-and-forget Task.Run: очередь пустеет
        // (RemoveAt) ДО фактической доставки (Process.SendMessageAsync). Ждём не пустоту
        // очереди, а сам вызов адаптера — иначе Verify ловит гонку.
        await WaitForAdapterCallAsync(adapter, TimeSpan.FromSeconds(2));

        _sut.GetPending(session.Id).Should().BeEmpty(
            "при свободном чате форсированный drain разбирает очередь сам, без зависания");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.AtLeastOnce());
    }

    [Fact]
    public async Task EnqueuePending_ЗанятыйЧат_НеФорсируетДоставку()
    {
        // Регрессия: при Working/Waiting доставка не форсируется — сообщение ждёт конца хода
        // (result разберёт очередь). Иначе нормальная очередь дёргала бы процесс на каждом Add.
        var session = await MkBusySessionAsync("race-busy", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        var result = await InvokeEnqueuePendingAsync(session.Id, entry, "ждёт хода");

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        await Task.Delay(150); // drain не запущен — за это время ничего не должно поменяться
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("ждёт хода");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
    }

    [Fact]
    public async Task EnqueuePending_ЗамороженнаяОчередь_НеФорсируетДоставку()
    {
        // Регрессия: «Стоп» заморозил очередь (QueueFrozen). Даже при свободном чате
        // авто-доставка запрещена — возобновляет только новое пользовательское сообщение.
        var session = await MkBusySessionAsync("race-frozen", SessionStatus.Active);
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        SetQueueFrozen(entry, true);

        var result = await InvokeEnqueuePendingAsync(session.Id, entry, "в заморозке");

        result.Should().BeOfType<SendAndWaitResult.Queued>();
        await Task.Delay(150);
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("в заморозке");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
    }

    [Fact]
    public async Task Pending_РестартСервера_ОчередьВосстановленаВТомЖеПорядке()
    {
        var session = await MkBusySessionAsync("persist-rt");
        session.Name = "есть имя";

        await _sut.SendOrEnqueueAsync(session.Id, "доклад исполнителя", senderPersonaId: "exec-1",
            silent: true, suppressTasksExecute: true, staffNote: "служебная заметка",
            kind: PendingKind.Report);
        await _sut.SendMessageAsync(session.Id, "вопрос человека", []);

        File.Exists(PendingFilePath(session.Id)).Should().BeTrue("очередь записана на диск при постановке");

        var restarted = BuildSecondManager();
        var restored = restarted.GetPending(session.Id);

        restored.Select(m => m.Text).Should().Equal("доклад исполнителя", "вопрос человека");
        restored[0].Kind.Should().Be(PendingKind.Report);
        restored[0].StaffNote.Should().Be("служебная заметка");
        restored[0].Silent.Should().BeTrue();
        restored[0].SuppressTasksExecute.Should().BeTrue();
        restored[0].SenderPersonaId.Should().Be("exec-1");
        restored[1].Kind.Should().Be(PendingKind.User);
    }

    [Fact]
    public async Task Pending_ОчередьРазобрана_ФайлУдалён()
    {
        var session = await MkBusySessionAsync("persist-empty");
        await _sut.SendOrEnqueueAsync(session.Id, "доклад", kind: PendingKind.Report);
        File.Exists(PendingFilePath(session.Id)).Should().BeTrue();

        var entry = GetEntry(session.Id);
        var pending = (System.Collections.IList)entry.GetType().GetField("Pending")!.GetValue(entry)!;
        pending.RemoveAt(0);

        File.Exists(PendingFilePath(session.Id)).Should().BeFalse("пустая очередь — файла нет");
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task Pending_АвтодренажНаСтарте_ЧатБезХодаПолучаетСообщение()
    {
        var session = await MkBusySessionAsync("persist-drain");
        await _sut.SendOrEnqueueAsync(session.Id, "доклад до рестарта", kind: PendingKind.Report);

        var restarted = BuildSecondManager();
        var entry = GetEntryOf(restarted, session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        await restarted.DrainRestoredPendingAsync();
        await WaitForSendAsync(adapter, TimeSpan.FromSeconds(3));

        adapter.Verify(a => a.SendMessageAsync(
            It.Is<string>(t => t.Contains("доклад до рестарта")), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Once());
        restarted.GetPending(session.Id).Should().BeEmpty();
    }

    [Fact]
    public async Task Pending_ЗамороженнаяОчередь_ПослеРестартаНеРазбираетсяАвтоматически()
    {
        var session = await MkBusySessionAsync("persist-frozen");
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object);
        await _sut.SendOrEnqueueAsync(session.Id, "ждёт возобновления", kind: PendingKind.Report);

        _sut.Interrupt(session.Id); // «Стоп» замораживает очередь
        await WaitForComposerRestoresAsync(1);

        var restarted = BuildSecondManager();
        var restartedEntry = GetEntryOf(restarted, session.Id);
        restartedEntry.GetType().GetField("QueueFrozen")!.GetValue(restartedEntry).Should().Be(true);
        var adapter = StubAdapter(restartedEntry);
        SetProcess(restartedEntry, adapter.Object);

        await restarted.DrainRestoredPendingAsync();
        await Task.Delay(200);

        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
        restarted.GetPending(session.Id).Should().ContainSingle().Which.Text.Should().Be("ждёт возобновления");
    }

    [Fact]
    public async Task Pending_СтаршеСуток_НеОживляетсяАВИсторииПлашкаНеДоставлено()
    {
        var session = await MkBusySessionAsync("persist-expired");
        var old = new QueuedMessage(Guid.NewGuid().ToString("N"), "недельной давности", null, null,
            0, DateTime.UtcNow - TimeSpan.FromDays(7), Kind: PendingKind.Report);
        _historyService.SavePending(session.Id, new PendingQueueFile(false, [old]));

        var restarted = BuildSecondManager();
        var entry = GetEntryOf(restarted, session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        restarted.GetPending(session.Id).Should().BeEmpty("просроченное не оживляем");
        await restarted.DrainRestoredPendingAsync();

        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>()), Times.Never());
        File.Exists(PendingFilePath(session.Id)).Should().BeFalse();
        var history = await _historyService.LoadAsync(session.Id);
        history.OfType<StoredWorkLoopStoppedMessage>()
            .Should().ContainSingle(m => m.Reason == "pending_expired" && m.Text.Contains("Не доставлено"));
    }

    // --- FreezePending и CurrentTurnSnapshot (фикс бага композера) ---

    [Fact]
    public async Task FreezePending_AfterDelivery_ГаситCurrentTurnSnapshot()
    {
        // Симулируем прерванный пользовательский ход: задаём CurrentTurnSnapshot напрямую
        var session = await MkBusySessionAsync("freeze", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object); // ход идёт — иначе «Стоп» уходит в реанимацию

        SetCurrentTurnSnapshot(entry, "текст прерванного хода", ["file.txt"], "plan");

        _sut.Interrupt(session.Id);
        var restores = await WaitForComposerRestoresAsync(1);

        restores.Should().ContainSingle()
            .Which.Text.Should().Be("текст прерванного хода");

        // Повторный Interrupt не должен resurrect старый текст
        _sut.Interrupt(session.Id);
        restores = await WaitForComposerRestoresAsync(2);

        restores.Last().Text.Should().BeNull("snapshot должен быть погашен после доставки restore");
    }

    [Fact]
    public async Task FreezePending_ПовторныйВызовПриПогашенномSnapshot_НеResurrectТекст()
    {
        var session = await MkBusySessionAsync("freeze2", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object); // ход идёт — иначе «Стоп» уходит в реанимацию

        SetCurrentTurnSnapshot(entry, "старый текст", ["old.txt"], "auto");

        _sut.Interrupt(session.Id);
        var restores = await WaitForComposerRestoresAsync(1);
        restores.Should().ContainSingle().Which.Text.Should().Be("старый текст");

        _sut.Interrupt(session.Id);
        restores = await WaitForComposerRestoresAsync(2);

        restores.Last().Text.Should().BeNull("повторный FreezePending не должен resurrect текст");
    }

    [Fact]
    public async Task FreezePending_БезSnapshot_ВозвращаетRestoreСNullТекстом()
    {
        var session = await MkBusySessionAsync("freeze3", SessionStatus.Working);
        var entry = GetEntry(session.Id);
        SetProcess(entry, StubAdapter(entry).Object); // ход идёт — иначе «Стоп» уходит в реанимацию

        _sut.Interrupt(session.Id);
        var restores = await WaitForComposerRestoresAsync(1);

        restores.Should().ContainSingle()
            .Which.Text.Should().BeNull("прерван авто/агентский ход — восстанавливать нечего");
    }

    [Fact]
    public async Task Pipeline_МедленныйКлиент_ОбработчикВозвращаетсяБыстро_ПорядокСохранён()
    {
        var session = AddPipelineSession();
        var acc = new TurnAccumulator(new List<StoredMessage>());
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _broadcaster.Gate = _ => release.Task;

        var sw = System.Diagnostics.Stopwatch.StartNew();
        var feed = Task.Run(async () =>
        {
            await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("a"));
            await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("b"));
            await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("c"));
        });
        await feed.WaitAsync(TimeSpan.FromSeconds(5)); // при синхронной рассылке повисло бы на гейте
        sw.Elapsed.Should().BeLessThan(TimeSpan.FromSeconds(1));
        Sent<TextDeltaMessage>().Should().BeEmpty("клиент ещё не принял ни одного кадра");

        release.SetResult();
        await _sut.DrainPipelineAsync(session.Id);

        Sent<TextDeltaMessage>().Select(m => m.Text).Should().Equal("a", "b", "c");
    }

    [Fact]
    public async Task Pipeline_МедленныйНаблюдатель_ResultДоходитПоследним_ПослеВсехПредыдущих()
    {
        var session = AddPipelineSession(executor: true);
        var acc = new TurnAccumulator(new List<StoredMessage>());
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var seen = new List<string>();
        _sut.OnSessionMessage += async (_, msg) =>
        {
            await release.Task;
            lock (seen) seen.Add(msg.GetType().Name);
        };

        await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("x"))
            .WaitAsync(TimeSpan.FromSeconds(5));
        await _sut.OnMessageQueuedAsync(session.Id, acc, new ToolUseMessage("t1", "Read", JsonDocument.Parse("{}").RootElement))
            .WaitAsync(TimeSpan.FromSeconds(5));
        await _sut.OnMessageQueuedAsync(session.Id, acc, new ResultMessage("success", 1, 1, null, null))
            .WaitAsync(TimeSpan.FromSeconds(5));
        lock (seen) seen.Should().BeEmpty("наблюдатель ещё не отпущен");

        release.SetResult();
        await _sut.DrainPipelineAsync(session.Id);

        lock (seen) seen.Should().Equal(nameof(TextDeltaMessage), nameof(ToolUseMessage), nameof(ResultMessage));
    }

    [Fact]
    public async Task Pipeline_УдалениеСессии_НеБлокируетВызывающего_ДренажВФонеДоводитResult()
    {
        var session = AddPipelineSession(executor: true);
        var acc = new TurnAccumulator(new List<StoredMessage>());
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var seen = new List<string>();
        _sut.OnSessionMessage += async (_, msg) =>
        {
            await release.Task;
            lock (seen) seen.Add(msg.GetType().Name);
        };
        await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("x"));
        await _sut.OnMessageQueuedAsync(session.Id, acc, new ResultMessage("success", 1, 1, null, null));

        // Удаление не держит HTTP-путь на дренаже: возвращается, пока наблюдатель ещё держит Result
        await _sut.DeleteAsync(session.Id).WaitAsync(TimeSpan.FromSeconds(5));
        lock (seen) seen.Should().BeEmpty("наблюдатель ещё не отпущен");

        release.SetResult();
        // Дренаж идёт в фоне и доводит Result до наблюдателя
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (DateTime.UtcNow < deadline)
        {
            lock (seen) if (seen.Count == 2) break;
            await Task.Delay(20);
        }

        lock (seen) seen.Should().Equal(nameof(TextDeltaMessage), nameof(ResultMessage));
    }

    [Fact]
    public async Task Pipeline_Переполнение_ДельтыСклеиваются_ТекстНеТеряется_ToolUseИResultВПорядке()
    {
        var session = AddPipelineSession();
        var acc = new TurnAccumulator(new List<StoredMessage>());
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _broadcaster.Gate = _ =>
        {
            started.TrySetResult();
            return release.Task;
        };

        // Первая дельта повисает у «клиента», остальные заполняют очередь и сверх ёмкости сливаются
        await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("0"));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        // Дельты не блокируют писателя: при полной очереди лишние сливаются. Потолок ожидания
        // превращает «зависло на back-pressure» (слив сломан) в красный тест, а не в повисший прогон
        await Task.Run(async () =>
        {
            for (var i = 1; i < 5000; i++)
                await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage(i.ToString() + ","));
        }).WaitAsync(TimeSpan.FromSeconds(5));

        // Редкие кадры не сливаются и писателя не блокируют: кладутся даже в «полную» очередь
        await Task.Run(async () =>
        {
            await _sut.OnMessageQueuedAsync(session.Id, acc, new ToolUseMessage("t1", "Read", JsonDocument.Parse("{}").RootElement));
            await _sut.OnMessageQueuedAsync(session.Id, acc, new ResultMessage("success", 1, 1, null, null));
        }).WaitAsync(TimeSpan.FromSeconds(5));

        release.SetResult();
        await _sut.DrainPipelineAsync(session.Id);

        // Ни одного символа не потеряно: слитые дельты склеены в том же порядке
        var expected = "0" + string.Concat(Enumerable.Range(1, 4999).Select(i => i.ToString() + ","));
        string.Concat(Sent<TextDeltaMessage>().Select(m => m.Text)).Should().Be(expected);
        _sut.PipelineForTest(session.Id)!.Coalesced.Should().BeGreaterThan(0, "дельты сверх ёмкости слиты, а не выброшены");
        var all = Sent<ServerMessage>();
        var toolIdx = all.FindIndex(m => m is ToolUseMessage);
        var resultIdx = all.FindIndex(m => m is ResultMessage);
        toolIdx.Should().BeGreaterThan(-1, "ToolUse не теряется");
        resultIdx.Should().BeGreaterThan(toolIdx, "Result дошёл после ToolUse");
        all.FindLastIndex(m => m is TextDeltaMessage).Should().BeLessThan(toolIdx);
    }

    [Fact]
    public async Task Pipeline_ОдинПотребитель_ПорядокНеЛомаетсяЗадержкойПервогоКадра()
    {
        var session = AddPipelineSession();
        var acc = new TurnAccumulator(new List<StoredMessage>());
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var second = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _broadcaster.Gate = async msg =>
        {
            if (msg is TextDeltaMessage { Text: "1" }) await release.Task;
            else second.TrySetResult();
        };

        await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("1"));
        await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("2"));
        await _sut.OnMessageQueuedAsync(session.Id, acc, new TextDeltaMessage("3"));
        // Второй потребитель (если бы он был) разобрал бы «2» не дожидаясь «1»
        await Task.WhenAny(second.Task, Task.Delay(300));
        second.Task.IsCompleted.Should().BeFalse("второй потребитель не разбирает «2» мимо зависшего «1»");
        release.SetResult();
        await _sut.DrainPipelineAsync(session.Id);

        Sent<TextDeltaMessage>().Select(m => m.Text).Should().Equal("1", "2", "3");
    }

    [Fact]
    public async Task Pipeline_НаблюдательКладётКадрыВТуЖеСессию_ТупикаНет()
    {
        var session = AddPipelineSession(executor: true);
        var acc = new TurnAccumulator(new List<StoredMessage>());
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        const int Count = 2500;
        _sut.OnSessionMessage += async (_, msg) =>
        {
            if (msg is not ResultMessage) return;
            // Из потока потребителя кладём в очередь той же сессии больше ёмкости несливаемых кадров
            for (var i = 0; i < Count; i++)
                await _sut.OnMessageQueuedAsync(session.Id, acc, new ToolUseMessage("t" + i, "Read", JsonDocument.Parse("{}").RootElement));
            finished.TrySetResult();
        };

        await _sut.OnMessageQueuedAsync(session.Id, acc, new ResultMessage("success", 1, 1, null, null));

        await finished.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await _sut.DrainPipelineAsync(session.Id).WaitAsync(TimeSpan.FromSeconds(10));
        Sent<ToolUseMessage>().Should().HaveCount(Count, "несливаемые кадры не теряются");
    }

    // R1-2: флаг цели по mid-turn-steering решается РОВНО ОДИН раз на вызов chats_send и
    // кормит обе ветви — выбор режима доставки и разрешение ядру на auto-steer исполнителя.
    // Поведение при OFF — прежнее: авто-запрос остаётся очередью, а явный deliver=steer в
    // awaited-ход по-прежнему Steered (явный режим старше флага).
    [Fact]
    public async Task SessionMessaging_TargetFlagResolvedOnce()
    {
        var session = await MkBusySessionAsync("msg-target-flag", SessionStatus.Working);
        session.Name = "есть имя";
        var entry = (SessionEntry)GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        adapter.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>()))
            .ReturnsAsync(SteerOutcome.Accepted);
        SetProcess(entry, adapter.Object);

        var log = new MessagingLogSink();
        var messaging = new SessionMessagingService(_sut, _projectManager, _taskStore,
            log, broadcaster: null, flags: new FeatureFlagService(_userStore));

        // OFF + явный steer в awaited-ход: флаг уточнению не указ — Steered.
        _userStore.SetFeatureFlag(TestUserId, FeatureFlagKeys.MidTurnSteering, false);
        var waiter = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        SetTurnWaiter(entry, waiter);
        var steered = await messaging.SendAsync(TestUserId, session.Id, "явное уточнение",
            callerSessionId: null, senderSessionId: null, agentDepthFallback: 1, wait: "none",
            timeoutSec: null, deliver: "steer");
        steered.Should().BeOfType<SessionMessagingService.SendOutcome.Steered>(
            "явный deliver=steer старше флага и работает в awaited-ходе");
        SetTurnWaiter(entry, null);

        // OFF + auto-запрос (deliver не передан): прежний preempt эпохи выключенного флага — очередь.
        var queued = await messaging.SendAsync(TestUserId, session.Id, "сообщение агента",
            callerSessionId: null, senderSessionId: null, agentDepthFallback: 1, wait: "none",
            timeoutSec: null);
        queued.Should().BeOfType<SessionMessagingService.SendOutcome.Queued>(
            "флаг OFF — прежний путь очереди");

        // Один вердикт на вызов: второго резолвера флага нет (ни у режима, ни у ядра).
        log.Verdicts().Should().HaveCount(2, "резолв флага цели — ровно один на каждый вызов");
    }

    // Стоик журнала SessionMessagingService: различает строку вердикта флага цели.
    private sealed class MessagingLogSink : Microsoft.Extensions.Logging.ILogger<SessionMessagingService>
    {
        private readonly List<string> _entries = [];

        public IReadOnlyList<string> Verdicts()
        {
            lock (_entries) return _entries.Where(l => l.Contains("флаг mid-turn-steering цели")).ToList();
        }

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel logLevel) => true;

        public void Log<TState>(Microsoft.Extensions.Logging.LogLevel logLevel,
            Microsoft.Extensions.Logging.EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (_entries) _entries.Add(formatter(state, exception));
        }
    }
}
