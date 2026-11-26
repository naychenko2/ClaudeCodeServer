using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Moq;

namespace ClaudeHomeServer.Tests.Services.Sessions;

/// <summary>
/// S-SRV-3: исход постановки «refused» — только там, где реплика НЕ принята в переписку.
///
/// Прежний исход: SendMessageCoreAsync возвращал Started безусловно, после SendDirectAsync —
/// и при отказе сферы, и при отказе не-владельца детского чата. Клиент по «started» рисовал
/// оптимистичный баллон, которого нет ни в ленте (live-рассылка не прошла), ни в истории
/// (реплика не записана): после перезагрузки реплика исчезала, и пользователь видел то, чего
/// не было нигде.
///
/// Граница — точка live-рассылки реплики в SendDirectAsync (TurnIntake.cs:489-498): до неё
/// ранние точки отказа (сфера персоны, не-владелец детского чата) — Refused, ни баллона, ни
/// записи; после неё (вердикт детского маршрута и лимитов, пересборка процесса) и парковка
/// DeviceWait — исход остаётся «принято»: реплику человек уже увидел или увидит.
///
/// Живая карточка отказа при этом несёт CanRetry=false: повтор той же отправкой упирается в
/// тот же отказ, а кнопка «Повторить» отправила бы ПРЕДЫДУЩУЮ реплику вместо отклонённой.
/// В историю поле не идёт (StoredErrorMessage его не несёт, снимок истории всегда canRetry=false
/// — chatReducer.ts:233), поэтому здесь оно проверяется на живом канале.
///
/// S-SRV-8 (дефект d9757dfd): отказ не переводит чат в Error и не рассылает статус.
/// Прежний порядок: RefuseTurnAsync пишет error/result/exited в текущий прогон, и обработчик
/// сообщений ставил статус по тем же кадрам, что и в ленту (ErrorMessage→Error,
/// ResultMessage subtype=error→Error) — ДВЕ рассылки status_changed('error') на один отказ,
/// чат в Error и «Ошибка хода.» у клиента о ходе, которого не было. Теперь отказанный прогон
/// помечен своим id (SessionEntry.RefusedRun), и его терминалы статуса не касаются.
///
/// S-SRV-9 (дефект 49464d80): у отказа нет result-кадра — карточка отказа остаётся единственной
/// правдой об отказе (контракт b49bb364). Прежний порядок писал рядом с карточкой и
/// ResultMessage(subtype:"error"), а он обрабатывался как обычный терминал хода: OnResultAsync
/// клал StoredResultMessage("error") в историю, живая лента рисовала по нему плашку «ход
/// завершился с ошибкой» с кнопкой «Повторить» (ChatItemView.tsx) и вторую общую плашку в детской
/// ленте (childFeedFilter.ts: case 'result' → plate при subtype ≠ success), а по «Повторить»
/// ушла бы предыдущая реплика — ровно то, что CanRetry=false закрыл на самой карточке. Хода не
/// было — завершать нечего. Кадр завершения прогона (exited) при этом остаётся: он закрывает
/// прогон (снятие занятости, разбор очереди) и на клиенте не рисует ничего поверх карточки —
/// «аварийный выход» там ставится только по живому ожиданию (chatReducer.ts: prev.isWaiting),
/// а его сняла сама карточка отказа.
///
/// Мутации (каждая краснит ровно названное, проба — в копии scripts/mutation-copy.sh):
/// • вернуть безусловный `return SendUserOutcome.Started` в SendMessageCoreAsync — краснеет
///   РаннийОтказ… (исход снова «принято» при непринятой реплике);
/// • вернуть default `action = PersonaZone.ChangeCompanionAction` в RefuseTurnAsync — краснеет
///   сверка Action == null в РаннийОтказ… (чужое предложение на чужом отказе);
/// • снять `CanRetry: false` в RefuseTurnAsync — краснеет сверка CanRetry (кнопка «Повторить»
///   на отказе);
/// • вернуть `return true` в ветке ChildTurnRefusal и `return false` в ветке вердикта
///   ЖивойПроцессНедопустимыйМаршрут… — краснеет контроль ХодВладельца_Принят (отказом
///   становился бы любой детский ход);
/// • снять `entry.RefusedRun = runId` в RefuseTurnAsync ИЛИ `newStatus = null` на refusedRun
///   в TurnCompletion (защита без метки / метка без защиты) — краснеет
///   РаннийОтказ_НеМеняетСтатусЧата… (тот же чат снова в Error и с двумя status_changed);
/// • привязать защиту к типу сообщения, а не к id прогона (убрать `runId == entry.RefusedRun`) —
///   краснеет контроль ОшибкаИдущегоХода… (молчал бы любой error, в т.ч. реального хода);
/// • привязать защиту к факту отказа вместо id прогона (`runId == entry.RefusedRun` →
///   `entry.RefusedRun != 0`) — опаснее всех: RefusedRun после первого отказа не обнуляется,
///   и молчали бы все будущие error/result/exited этого чата, включая реальный сбой хода;
///   краснеет контроль ПослеОтказа_ЧестнаяОшибка… (тот же чат, где отказ был, а ошибка —
///   следующего прогона).
/// </summary>
public class TurnIntakeRefusedOutcomeTests : SessionManagerTestBase
{
    // Детский урок (тот же признак, что у ChildToolResultRedactionTests.MkChatAsync): чат
    // свободный, под процесса — считющий мокадтер, чтобы по нему видеть: отказ не дошёл до хода.
    private async Task<(Session Session, Mock<ILlmSessionAdapter> Adapter)> MkChildLessonAsync(string suffix)
    {
        // Тот же «свободный чат с подставным процессом», что MkFreeSessionWithStubAsync, но мокадтер
        // остаётся в тесте: по нему видно, что отказанный ход до процесса не дошёл.
        var session = await MkBusySessionAsync("refused_" + suffix, SessionStatus.Active);
        session.Name = "есть имя"; // иначе фоновый уточнятор заголовка полезет в локальную модель
        var entry = GetEntry(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);
        session.ChildSpace = ChildSpaces.Lessons;
        return (session, adapter);
    }

    private static void AssertTurnNotSent(Mock<ILlmSessionAdapter> adapter, string what) =>
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>?>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()), Times.Never, what);

    // ── c1+c3+c4+c5: ранний отказ (не-владелец детского чата) ────────────────────────

    [Fact]
    public async Task РаннийОтказНеВладельцаДетскогоЧата_Refused_БезРеплики_ОднаКарточкаБезДействия()
    {
        var (session, adapter) = await MkChildLessonAsync("stranger");
        var stranger = _userStore.Add("refused-stranger", "refused-stranger-pw-123456", "user");

        var outcome = await _sut.SendMessageAsync(session.Id, "чужая реплика", [],
            senderUserId: stranger.Id);

        outcome.Should().Be(SendUserOutcome.Refused,
            "реплика не дошла до live-рассылки: «started» обещал бы баллон, которого нет нигде");
        // Кадры отказа уходят в ленту через очередь сессии (TurnCompletion.GetPipeline) и к
        // возврату SendMessageAsync могут ещё не быть доставлены: без разбора «ни чего нет»
        // означало бы «ещё не доехало», а не «не было» (тот же шов, что у SessionManagerQueueTests).
        await _sut.DrainPipelineAsync(session.Id).WaitAsync(TimeSpan.FromSeconds(10));
        AssertTurnNotSent(adapter, "отказанный ход не дошёл до процесса");

        // Живая лента: ни баллона реплики, ни второй ошибки — ровно одна карточка отказа.
        Sent<UserMessageMessage>().Should().BeEmpty("отклонённая реплика не рассылалась");
        var card = Sent<ErrorMessage>().Should().ContainSingle("отказ — одна карточка").Subject;
        card.Text.Should().Contain("владелец-ребёнок", "отказ назван, а не молчание");
        card.Action.Should().BeNull(
            "это не отказ сферы: собеседник урока при ребёнке остаётся, «сменить собеседника» здесь нечего предлагать");
        card.CanRetry.Should().Be(false,
            "повтор той же отправкой упирается в тот же отказ — «Повторить» отправил бы предыдущую реплику");

        var history = await _sut.GetHistoryAsync(session.Id);
        history.OfType<StoredUserMessage>().Should().BeEmpty("реплика в переписку не принята");
        history.OfType<StoredErrorMessage>().Should().ContainSingle(
            "в истории — только причина отказа (та же одна карточка, что в ленте)");
        // S-SRV-9 (дефект 49464d80): второй правды об отказе нет ни в ленте, ни на диске —
        // result-кадра «subtype error» и его записи в истории. Кадр завершения прогона остаётся:
        // без него чат не закрыл бы прогон и остался бы занятым (он ничего не рисует поверх
        // карточки — см. шапку класса).
        Sent<ResultMessage>().Should().BeEmpty("хода не было — нечего завершать");
        history.OfType<StoredResultMessage>().Should().BeEmpty(
            "после F5 та же ложь вернулась бы плашкой «ход завершился с ошибкой»");
        Sent<ExitedMessage>().Should().ContainSingle("прогон закрыт — это своё exited несёт");
    }

    // ── S-SRV-8 (дефект d9757dfd): отказ не трогает состояние чата ────────────────────

    // Отказ — про реплику, а не про ход: ход не начинался, ломать нечего. Прежний порядок
    // вёл чат в Error по тем же кадрам, что пишет в ленту (ErrorMessage→Error и
    // ResultMessage subtype=error→Error), и на каждый уходил status_changed('error') —
    // клиент печатал «Ошибка хода.», а веб-морда показывала ошибку чата, которого не было.
    [Fact]
    public async Task РаннийОтказ_НеМеняетСтатусЧата_НиОднойРассылкиStatusChanged()
    {
        var (session, _) = await MkChildLessonAsync("status");
        var stranger = _userStore.Add("refused-status-stranger", "refused-status-pw-123456", "user");
        // Мерим только отказ: всё, что дала до него фикстура (создание чата), — вне замера.
        ClearSent();

        var outcome = await _sut.SendMessageAsync(session.Id, "чужая реплика", [],
            senderUserId: stranger.Id);

        outcome.Should().Be(SendUserOutcome.Refused);
        // Разбор очереди сессии перед проверкой живой ленты обязателен: без него пустой
        // Sent<StatusChangedMessage>() значал бы «ещё не доехало», а не «не рассылалось».
        await _sut.DrainPipelineAsync(session.Id).WaitAsync(TimeSpan.FromSeconds(10));
        // Снята не «правда об отказе», а только её ложное продолжение: карточка остаётся
        // единственной точкой отказа (b49bb364).
        Sent<ErrorMessage>().Should().ContainSingle("отказ по-прежнему одна карточка в ленте");

        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Active,
            "хода не было — чату не из чего быть в Error; отказанные карточка отказа и exited статуса не двигают");
        Sent<StatusChangedMessage>().Should().BeEmpty(
            "прежний порядок давал две рассылки status_changed('error') на один отказ; теперь — ни одной");
    }

    // Контроль границы: защита привязана к id отказанного прогона, а не к типу сообщения.
    // Без неё «не менять статус по отказу» съехало бы в «молчать на любом error»: ошибка
    // реального хода (тот же runId, что у процесса) по-прежнему ведёт чат в Error — ровно
    // одной рассылкой.
    [Fact]
    public async Task ОшибкаИдущегоХода_ВедётЧатВError_РовноОднойРассылкой()
    {
        var (session, _) = await MkChildLessonAsync("realerror");
        ClearSent();

        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ErrorMessage("сбой хода", ExpectResultFollows: true), TestRunId);

        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Error,
            "здесь ход был и оборвался: переход в Error — своё, он не под защитой отказа");
        Sent<StatusChangedMessage>().Should().ContainSingle().Which.Status.Should().Be("error");
    }

    // Граница «защита по id прогона», а не «по факту отказа» (возврат ревью R-S-SRV-8):
    // RefusedRun после первого отказа не обнуляется, и если привязать защиту к нему как к
    // факту (`entry.RefusedRun != 0`), все будущие error/result/exited этого чата молчали
    // бы — реальный сбой хода больше не вёл бы чат в Error и не слал status_changed.
    // Тот же чат, где отказ УЖЕ был (метка ненулевая), а ошибка принадлежит СЛЕДУЮЩЕМУ
    // прогону (id из того же сквозного счётчика, отличный от метки): чат уходит в Error
    // ровно одной рассылкой. Карточка отказа при этом остаётся единственной правдой об
    // отказе: ни в ленте, ни в истории ошибка следующего прогона не добавила второй.
    [Fact]
    public async Task ПослеОтказа_ЧестнаяОшибкаСледующегоПрогона_ВедётЧатВError_РовноОднойРассылкой()
    {
        var (session, _) = await MkChildLessonAsync("refusedthen");
        var stranger = _userStore.Add("refused-then-stranger", "refused-then-pw-123456", "user");
        // Мерим весь путь после создания чата: отказ и следующий прогон вместе.
        ClearSent();

        // 1) Отказ: чат получает метку отказанного прогона.
        var outcome = await _sut.SendMessageAsync(session.Id, "чужая реплика", [],
            senderUserId: stranger.Id);
        outcome.Should().Be(SendUserOutcome.Refused);
        // Та же дисциплина, что выше: живая лента меряется после разбора очереди сессии.
        await _sut.DrainPipelineAsync(session.Id).WaitAsync(TimeSpan.FromSeconds(10));
        var entry = GetEntry(session.Id);
        var refusedRun = (long)entry.GetType().GetField("RefusedRun")!.GetValue(entry)!;
        refusedRun.Should().NotBe(0L, "отказ обязан оставить метку своего прогона — на ней держится защита");

        // 2) Честная ошибка СЛЕДУЮЩЕГО прогона: id из того же счётчика прогонов
        //    (TurnProcessHost.NextRunId), отличный от метки — не отказанный прогон.
        await InvokeOnMessageAsync(session.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ErrorMessage("сбой хода", ExpectResultFollows: true), refusedRun + 1);

        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Error,
            "ход был и оборвался: отказ прошлого прогона не снимает защиту с будущего — тот же чат не должен молчать на своей реальной ошибке");
        Sent<StatusChangedMessage>().Should().ContainSingle().Which.Status.Should().Be("error",
            "один сбой хода — одна рассылка; отказ её не добавил, защита по id его не касается");

        // Единственная правда об отказе — та же одна карточка (b49bb364): и в ленте, и в
        // истории она ровно одна; «сбой хода» — про другой прогон, а не про отказ.
        Sent<ErrorMessage>().Count(m => m.Text.Contains("владелец-ребёнок")).Should().Be(1,
            "отказ назван ровно один раз и не удваивается ошибкой следующего прогона");
        var history = await _sut.GetHistoryAsync(session.Id);
        history.OfType<StoredErrorMessage>().Count(m => m.Text.Contains("владелец-ребёнок")).Should().Be(1,
            "карточка отказа в истории остаётся единственной правдой об отказе");
    }

    // ── «не сломай exited»: отказ не оставляет чат занятым, следующий ход идёт ─────────
    // Тот же чат, что с отказом выше, и тот же мокадтер. Если бы отказ оставил прогон
    // незакрытым (или снял бы защиту со следующего), своя реплика ребёнка дальше не прошла
    // бы: «refused» — про одну постановку, а не про чат.
    [Fact]
    public async Task ПослеОтказаСледующийХодВладельца_ИдётОбычнымПутём()
    {
        var (session, adapter) = await MkChildLessonAsync("nextturn");
        var stranger = _userStore.Add("refused-next-stranger", "refused-next-pw-123456", "user");

        var refused = await _sut.SendMessageAsync(session.Id, "чужая реплика", [], senderUserId: stranger.Id);
        refused.Should().Be(SendUserOutcome.Refused, "первая постановка — отказ не-владельца");
        AssertTurnNotSent(adapter, "отказанный ход не дошёл до процесса");

        var outcome = await _sut.SendMessageAsync(session.Id, "свой урок", []);

        outcome.Should().Be(SendUserOutcome.Started,
            "отказ не оставил чат занятым: следующий ход своего ребёнка идёт обычным путём");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>?>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()), Times.AtLeastOnce,
            "свой ход дошёл до процесса");
        _sut.GetById(session.Id)!.Status.Should().NotBe(SessionStatus.Error,
            "отказ прошлого прогона не перевёл чат в Error: следующий старт не начинается из «ошибки»");
    }

    // ── контроль границы: та же фикстура, отправитель — владелец → реплика принята ────

    // Без этого контроля «Refused» значал бы просто «любой детский ход отказан»: граница
    // проходит по отправителю, а не по тому, что чат детский.
    [Fact]
    public async Task ХодВладельцаДетскогоЧата_Принят_РепликаРовноОдинРаз()
    {
        var (session, adapter) = await MkChildLessonAsync("owner");

        var outcome = await _sut.SendMessageAsync(session.Id, "свой урок", []);

        outcome.Should().Be(SendUserOutcome.Started, "свой чат своего ребёнка: граница не тронута");
        adapter.Verify(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>?>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()), Times.AtLeastOnce,
            "принятый ход дошёл до процесса");
        Sent<UserMessageMessage>().Should().ContainSingle("баллон ровно один").Which.Text.Should().Be("свой урок");
        Sent<ErrorMessage>().Should().BeEmpty("отказа нет");
    }
}
