using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Team;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Серия пробуждений штаба без прогресса: гонка снимка и списания, дедуп карточки
// «координатор крутится без прогресса» и путь её погашения (доработка B1 по вердикту
// ревью 0c86cb0d: блокеры 1–2, миноры 2–3). Каркас штаба и хелперы — SessionManagerTestBase.
public sealed class SessionManagerWakeupSeriesTests : SessionManagerTestBase
{
    // Оракул снимка продвижения: первый вызов GetBySourceSession с «взводного» потока
    // ЗАМОРАЖИВАЕТ список (копия step-задач с состоянием до продвижения — именно так
    // выглядит устаревший снимок: снимок снят, а стор уже живёт дальше) и держит его
    // до Release — окно гонки прежнего кода, где снимок снимался ДО транзакции. В новом
    // коде тот же вызов идёт внутри WithTeamState: пока оракул держит снимок, лок штаба
    // занят и чужое списание не коммитится — это и проверяет тест гонки ниже.
    // Копия, а не отложенный возврат живых ссылок: ComputeProgressKey читает t.Status
    // уже ПОСЛЕ задержки — с живыми ссылками «устаревший» снимок прочёл бы НОВЫЙ статус.
    private sealed class GatedTaskManager : TaskManager
    {
        public GatedTaskManager(IConfiguration config) : base(config) { }

        private static readonly AsyncLocal<bool> _armed = new();

        // Счётная заморозка (доработка B1-4, тест пролога raiser'а): морозит N-Й вызов
        // GetBySourceSession с вооружённого потока. N=2: первый вызов — отпечаток
        // TryConsumeTeamWakeup (проходит), второй — ReadWave в прологе raiser'а
        // (TeamStageReader.cs:64), до первого await и до публикации. В отличие от
        // ArmThisThread снимок-копию не делает: прологе нужен только номер волны.
        private static readonly AsyncLocal<int?> _freezeOnCall = new();
        private int _armedCalls;

        public ManualResetEventSlim Entered { get; } = new();
        public ManualResetEventSlim Release { get; } = new();

        public static void ArmThisThread() => _armed.Value = true;
        public static void ArmFreezeOnCall(int callNumber) => _freezeOnCall.Value = callNumber;

        public override IReadOnlyCollection<TaskItem> GetBySourceSession(string sourceSessionId)
        {
            var result = base.GetBySourceSession(sourceSessionId);
            if (_freezeOnCall.Value is int target)
            {
                if (++_armedCalls != target) return result;
                _freezeOnCall.Value = null; // одноразовый: дальше стор работает как обычно
                Entered.Set();
                Release.Wait();
                return result;
            }
            if (!_armed.Value) return result;
            _armed.Value = false; // одноразовый: дальше стор работает как обычно
            // Заморозка: снимок «до продвижения» — поля, читаемые отпечатком и фильтром.
            var frozen = result
                .Where(t => t.Role == TaskRoles.Step)
                .Select(t => new TaskItem
                {
                    Id = t.Id,
                    Status = t.Status,
                    Role = t.Role,
                    FeatureId = t.FeatureId,
                    SourceSessionId = t.SourceSessionId,
                    Verification = t.Verification,
                })
                .ToList();
            Entered.Set();
            Release.Wait();
            return frozen;
        }
    }

    protected override TaskManager CreateTaskStore(IConfiguration config) => new GatedTaskManager(config);

    // Ждём условие с дедлайном (паблицы карточек и гашения приходят fire-and-forget).
    private async Task WaitUntilAsync(Func<bool> condition, TimeSpan? timeout = null)
    {
        var deadline = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(5));
        while (DateTime.UtcNow < deadline)
        {
            if (condition()) return;
            await Task.Delay(20);
        }
        condition().Should().BeTrue("условие должно выполниться в отведённое время");
    }

    private bool SpinningClaimed(string sessionId) =>
        ((ITeamRunState)_sut).WithTeamState(sessionId, t => t.SpinningCardRaised);

    // Блокер 1 (канд.1): снимок отпечатка и списание атомарны. Параллельные TryConsume
    // — точка списания chats_send (SessionMessagingService.cs:147 зовёт ровно
    // TryConsumeTeamWakeup) и путь доклада-блокера (TeamTurnCompletionService.cs:545).
    // Прежний код: снимок снимался ДО транзакции — доклады-блокер успевал закоммитить
    // списание поверх устаревшего снимка, а его собственный коммит делал фантомный
    // сброс серии и стирал легитимные списания (потолок MaxWakeups обходиллся).
    [Fact]
    public async Task СерияПробуждений_ГонкаСнимкаИСписания_СписанияСохраняются()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-race");
        var featureId = _sut.GetById(stab.Id)!.TeamImplement!.FeatureId!;
        var step = CreateStep(stab.ProjectId!, featureId, stab.Id, "шаг гонки");
        var gate = (GatedTaskManager)_taskStore;
        var child = await _sut.CreateAsync(stab.ProjectId!, ClaudeMode.Auto, name: "Задача: эндпоинт");
        _sut.SetParent(child.Id, stab.Id, TestUserId);

        // Точка A — списание chats_send: берёт ЗАМОРОЖЕННЫЙ снимок «до продвижения»
        // и держит его (в новом коде — внутри транзакции, под локом штаба).
        var wakeA = Task.Run(() =>
        {
            GatedTaskManager.ArmThisThread();
            return _sut.TryConsumeTeamWakeup(stab.Id);
        });
        (await Task.Run(() => gate.Entered.Wait(5000))).Should().BeTrue(
            "первое списание дошло до снимка продвижения и держит его");

        // Продвижение, пока снимок A устаревает.
        _taskStore.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))
            .Should().NotBeNull("продвижение step-задачи — смена статуса");

        // Точка B — путь доклада-блокера.
        var reportB = Task.Run(() => _sut.ReportBlockerAsync(child.Id, "застрял", TestUserId));

        // Ключевая проверка: пока устаревший снимок держится, чужое списание НЕ коммитится
        // (снимок и списание сериализованы локом штаба). Прежний код краснел здесь:
        // снимок снимался ДО транзакции, доклад-блокер успевал закоммитить списание
        // (WakeupsUsed уже 1), а коммит устаревшего снимка потом делал фантомный сброс
        // серии и стирал легитимные списания.
        await Task.Delay(300);
        reportB.IsCompleted.Should().BeFalse(
            "параллельное списание сериализовано с снимком: лок штаба занят первым списанием");
        var midTeam = _sut.GetById(stab.Id)!.TeamImplement!;
        (midTeam.WakeupsUsed, midTeam.WakeupGeneration).Should().Be((0, 0),
            "пока устаревший снимок держится, списаний и сбросов ещё нет");

        gate.Release.Set();
        var (teamMode, allowedA, _, _) = await wakeA;
        var reportResult = await reportB;

        teamMode.Should().BeTrue();
        allowedA.Should().BeTrue();
        reportResult.Should().BeOneOf(ReportUpResult.Delivered, ReportUpResult.Queued);
        // Оба списания дожили до конца и НЕ стёрты: A закоммитил фиксацию своего
        // устаревшего снимка, продвижение легитимно сбросило серию у точки B —
        // итог: серия новой генерации с одним списанием (списание B уцелело).
        var finalTeam = _sut.GetById(stab.Id)!.TeamImplement!;
        (finalTeam.WakeupsUsed, finalTeam.WakeupGeneration).Should().Be((1, 2),
            "списания сохранены: A — первая фиксация снимка, B — сброс по продвижению");
        finalTeam.WakeupProgressKey.Should().Contain(step.Id);
    }

    // Блокер 2 (канд.4): параллельные отказы при исчерпанной серии — ровно одна карточка
    // и один push. Прежний дедуп check-then-publish неатомарен, а raiser
    // (TeamWaveService.RaiseEscalationAsync) дедупа не имеет вовсе.
    [Fact]
    public async Task СерияПробуждений_Выбрана_ПараллельныеОтказы_ОднаКарточкаIOдинPush()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-dedup");
        var child = await _sut.CreateAsync(stab.ProjectId!, ClaudeMode.Auto, name: "Задача: эндпоинт");
        _sut.SetParent(child.Id, stab.Id, TestUserId);
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        // Push в проде уходит ВНУТРИ raiser'а (TeamWaveService.RaiseEscalationAsync —
        // один вызов = одно уведомление + push). В тест-хосте TeamWaveService нет:
        // ставим raiser, который считает вызовы и публикует карточку штатным путём.
        var raises = 0;
        _sut.TeamHandlers.EscalationRaiser = async (s, card) =>
        {
            Interlocked.Increment(ref raises);
            await ((ITeamHistoryStore)_sut).PublishTeamEscalationAsync(s.Id, card);
        };

        var reports = Enumerable.Range(0, 16)
            .Select(i => Task.Run(() => _sut.ReportBlockerAsync(child.Id, $"застрял {i}", TestUserId)))
            .ToArray();
        var results = await Task.WhenAll(reports);

        results.Should().OnlyContain(r =>
                r == ReportUpResult.Delivered || r == ReportUpResult.Queued,
            "доклад ложится в ленту даже при исчерпанной серии — отказ только про ход штаба");
        var cards = await WaitForEscalationCardsAsync(stab.Id, 1);
        cards.Should().ContainSingle(c => c.Kind == "coordinatorSpinning");
        // Даём догнать возможному дублю (каждая публикация — fire-and-forget).
        await Task.Delay(300);
        Sent<TeamEscalationMessage>()
            .Should().ContainSingle(m => m.Kind == "coordinatorSpinning",
                "карточка одна на серию: claim атомарен (одна транзакция под локом штаба)");
        raises.Should().Be(1, "один вызов raiser'а = один push; дубль — спам вместо сигнала");
    }

    // Минор 2 (канд.2): путь погашения карточки — продвижение step-задач. Карточка
    // гасится автоматически, и ВТОРАЯ серия кружения поднимает новую карточку
    // (прежний код: второй серии не было видно, оставалась устаревшая карточка).
    [Fact]
    public async Task КарточкаВращения_ПродвижениеШагаГаситЕё_ВтораяСерияПоднимаетНовую()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-ack");
        var featureId = _sut.GetById(stab.Id)!.TeamImplement!.FeatureId!;
        var step = CreateStep(stab.ProjectId!, featureId, stab.Id, "шаг погашения");
        // Отпечаток серии фиксируется ПЕРВЫМ списанием (первая фиксация — сброс от null,
        // не «продвижение»): без него следующий вызов принял бы новую фиксацию за
        // продвижение и серия не исчерпалась бы к моменту проверки отказа.
        _sut.TryConsumeTeamWakeup(stab.Id).Allowed.Should().BeTrue();
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        // Первая серия исчерпана: отказ поднимает карточку.
        var deny = _sut.TryConsumeTeamWakeup(stab.Id);
        deny.Allowed.Should().BeFalse();
        SpinningClaimed(stab.Id).Should().BeTrue("claim поднят вместе с карточкой");
        var first = (await WaitForEscalationCardsAsync(stab.Id, 1))
            .Single(c => c.Kind == "coordinatorSpinning");

        // Продвижение: статус step-задачи сменился.
        _taskStore.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))
            .Should().NotBeNull();

        // Следующее списание: продвижение сбрасывает серию и гасит карточку.
        var next = _sut.TryConsumeTeamWakeup(stab.Id);
        next.Allowed.Should().BeTrue("серию обнулило продвижение — ход поднят");

        // Гашение дошло: resolved-рассылка в ленте И claim снят (пока claim висит,
        // новая серия карточку поднять не может — это не должно подвиснуть).
        await WaitUntilAsync(() =>
            Sent<TeamEscalationMessage>().Any(m => m.Kind == "coordinatorSpinning" && m.Resolved)
            && !SpinningClaimed(stab.Id));
        var resolved = Sent<TeamEscalationMessage>()
            .Single(m => m.Kind == "coordinatorSpinning" && m.Resolved);
        resolved.EscalationId.Should().Be(first.EscalationId);
        resolved.ChosenActionId.Should().Be("resolvedByStaff");
        resolved.ResolutionNote.Should().Contain("продвинулись");

        // Вторая серия исчерпана — поднимается НОВАЯ карточка (вторая серия не молчит).
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.WakeupsUsed = t.MaxWakeups;
            return true;
        });
        var deny2 = _sut.TryConsumeTeamWakeup(stab.Id);
        deny2.Allowed.Should().BeFalse();
        await WaitUntilAsync(() => Sent<TeamEscalationMessage>()
            .Count(m => m.Kind == "coordinatorSpinning") == 2);
        var spinning = Sent<TeamEscalationMessage>()
            .Where(m => m.Kind == "coordinatorSpinning").ToList();
        spinning.Count(m => !m.Resolved).Should().Be(1,
            "открыта ровно одна — карточка второй серии; первая погашена продвижением");
        spinning.Count(m => m.Resolved).Should().Be(1);
    }

    // Блокер 1 (доработка B1-3, вердикт 3f967b48): гонка гашения и публикации. Отказ при
    // исчерпанной серии поднимает claim и СТАРТует публикацию карточки, но AppendAsync
    // ещё не лёг в историю; продвижение зовёт AcknowledgeSpinningCardsAsync — прежний код
    // читал пустую историю, снимал claim безусловно ВНЕ цикла (гасил ВНИКУДЬ), а потом
    // публикация ложилась — оставалась открытая протухшая карточка при claim=false, и новая
    // серия находила её страховкой (:214-218) вместо поднятия новой. Теперь гашение
    // ждёт хвоста публикации: карточка гасится, claim свободен, новая серия поднимает
    // НОВУЮ карточку.
    [Fact]
    public async Task КарточкаВращения_ГонкаГашенияИПубликации_ПубликацияДождивается()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-ack-race");
        var featureId = _sut.GetById(stab.Id)!.TeamImplement!.FeatureId!;
        var step = CreateStep(stab.ProjectId!, featureId, stab.Id, "шаг гонки гашения");
        // Отпечаток серии фиксируется первым списанием (как в тесте погашения выше).
        _sut.TryConsumeTeamWakeup(stab.Id).Allowed.Should().BeTrue();
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        // Raiser держит ПЕРВУЮ публикацию в полёте: claim уже поднят, карточка в
        // историю не легла. Вторая публикация (новая серия) идёт без задержки.
        // Гейт — WaitAsync, не Wait: raiser зовётся СИНХРОННО из TryConsumeTeamWakeup
        // (fire-and-forget до первого await), блокирующий Wait подвесил бы поток
        // вызывающей стороны вместо паузы самой публикации.
        var raises = 0;
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.TeamHandlers.EscalationRaiser = async (s, card) =>
        {
            if (Interlocked.Increment(ref raises) == 1)
            {
                entered.SetResult();
                await release.Task;
            }
            await ((ITeamHistoryStore)_sut).PublishTeamEscalationAsync(s.Id, card);
        };

        // Серия исчерпана: отказ claim'нул карточку, публикация в полёте (под гейтом raiser'а).
        var deny = _sut.TryConsumeTeamWakeup(stab.Id);
        deny.Allowed.Should().BeFalse();
        SpinningClaimed(stab.Id).Should().BeTrue("claim поднят до публикации");
        var enteredTask = await Task.WhenAny(entered.Task, Task.Delay(5000));
        ReferenceEquals(enteredTask, entered.Task).Should().BeTrue(
            "первая публикация должна дойти до raiser'а и держаться в полёте");

        // Продвижение + следующее списание: Acknowledge зовётся, когда карточка
        // ещё НЕ в истории — ключевое условие гонки.
        _taskStore.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))
            .Should().NotBeNull("продвижение step-задачи — смена статуса");
        var next = _sut.TryConsumeTeamWakeup(stab.Id);
        next.Allowed.Should().BeTrue("продвижение сбросило серию — ход поднят");

        // Даём гашению отработать (в новом коде оно стоит на ожидании публикации;
        // в прежнем — успело бы прочесть пустую историю и снять claim) — и только
        // потом отпускаем публикацию.
        await Task.Delay(200);
        release.SetResult();

        // После продвижения карточка погашена и claim свободен.
        await WaitUntilAsync(() =>
            Sent<TeamEscalationMessage>().Any(m => m.Kind == "coordinatorSpinning" && m.Resolved)
            && !SpinningClaimed(stab.Id));
        var resolved = Sent<TeamEscalationMessage>()
            .Single(m => m.Kind == "coordinatorSpinning" && m.Resolved);
        resolved.ResolutionNote.Should().Contain("продвинулись");
        (await ((ITeamHistoryStore)_sut).GetOpenTeamEscalationsAsync(stab.Id))
            .Should().BeEmpty("первая карточка погашена, открытых не осталось");

        // Новая серия исчерпана — поднимается НОВАЯ карточка (страховка не находит
        // протухшую открытую: та погашена, claim свободен).
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.WakeupsUsed = t.MaxWakeups;
            return true;
        });
        var deny2 = _sut.TryConsumeTeamWakeup(stab.Id);
        deny2.Allowed.Should().BeFalse();
        await WaitUntilAsync(() =>
            Sent<TeamEscalationMessage>().Count(m => m.Kind == "coordinatorSpinning" && !m.Resolved) == 1);
        var open = (await ((ITeamHistoryStore)_sut).GetOpenTeamEscalationsAsync(stab.Id))
            .Single(c => c.Kind == TeamEscalationKind.CoordinatorSpinning);
        open.Id.Should().NotBe(resolved.EscalationId,
            "новая серия поднимает НОВУЮ карточку, а не переиспользует протухшую");
        raises.Should().Be(2, "две серии — два вызова raiser'а, без дублей и пропусков");
    }

    // Блокер (доработка B1-4, вердикт 1170d563, канд.3 — интерливинг A): гасящий НЕ
    // снимает claim нового raiser'а. Публикация P1 падает — её catch снимает claim,
    // новая серия P2 claim'нула claim и начала публикацию. Гасящий (стоял на хвосте
    // P1) читает историю и на шаге снятия claim обязан перепроверить реестр: хвост P2
    // в нём — claim чужой, не трогаем. Прежний код снимал безусловно: P2 докладывал
    // карточку, оставалась открытая карточка при claim=false, и следующая серия
    // страховкой находила протухшую карточку вместо поднятия новой.
    // Детерминизм: гасящий задерживается гейтом resolved-рассылки СТАРОЙ карточки
    // (TrackingBroadcaster.Gate) — регистрация и claim P2 происходят, пока гасящий
    // стоит на гейте, а шаг снятия claim исполняется после открытия гейта.
    [Fact]
    public async Task КарточкаВращения_ГасящийНеСнимаетClaimНовогоРайзера()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-ack-newclaim");
        // Отпечаток серии фиксируется первым списанием (как в тесте погашения выше).
        _sut.TryConsumeTeamWakeup(stab.Id).Allowed.Should().BeTrue();
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        // Raiser: публикация P1 падает (после гейта — throw; catch снимает claim),
        // P2 держится под гейтом (claim поднят, карточка в историю не легла).
        var raises = 0;
        var enteredP1 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseP1 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var enteredP2 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseP2 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.TeamHandlers.EscalationRaiser = async (s, card) =>
        {
            if (Interlocked.Increment(ref raises) == 1)
            {
                enteredP1.SetResult();
                await releaseP1.Task;
                throw new InvalidOperationException("сбой публикации (тест)");
            }
            enteredP2.SetResult();
            await releaseP2.Task;
            await ((ITeamHistoryStore)_sut).PublishTeamEscalationAsync(s.Id, card);
        };

        // Первая серия исчерпана: P1 claim'нул claim и стартовал публикацию (под гейтом).
        var deny = _sut.TryConsumeTeamWakeup(stab.Id);
        deny.Allowed.Should().BeFalse();
        SpinningClaimed(stab.Id).Should().BeTrue("P1 поднял claim карточки");
        var enteredTask = await Task.WhenAny(enteredP1.Task, Task.Delay(5000));
        ReferenceEquals(enteredTask, enteredP1.Task).Should().BeTrue(
            "публикация P1 должна дойти до raiser'а и держаться в полёте");

        // Гасящий уже стоит на хвосте P1.
        var ack = _sut.TeamWakeups.AcknowledgeSpinningCardsAsync(stab.Id, "тест гашения");
        ack.IsCompleted.Should().BeFalse("гасящий стоит на хвосте P1");

        // СТАРАЯ карточка прошлой серии: гасящий её погасит — resolved-рассылка под
        // гейтом, гасящий замирает ПЕРЕД снятием claim. Опубликована после отказа P1:
        // страховка P1 открытой карточки не нашла (пролог шёл до её публикации).
        var oldCard = new TeamEscalation
        {
            Kind = TeamEscalationKind.CoordinatorSpinning,
            Title = "Координатор крутится без прогресса (старая карточка)",
            Details = "Старая карточка — гасится гашящим под гейтом рассылки",
            Wave = 1,
        };
        await ((ITeamHistoryStore)_sut).PublishTeamEscalationAsync(stab.Id, oldCard);

        // Гейт ловит гашящего на resolved-рассылке старой карточки: до неё гасящий
        // доходит после завершения хвоста P1 (catch снял claim) и чтения истории.
        var reachedGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ((TrackingBroadcaster)_broadcaster).Gate = msg =>
        {
            if (msg is TeamEscalationMessage { Resolved: true } resolved
                && resolved.EscalationId == oldCard.Id)
            {
                reachedGate.TrySetResult();
                return releaseGate.Task;
            }
            return Task.CompletedTask;
        };

        // Отпускаем P1: raiser бросает — catch снимает claim; гасящий возобновляется:
        // убирает свой хвост из реестра, читает историю, гасит старую карточку — встаёт на гейт.
        releaseP1.SetResult();
        var gateTask = await Task.WhenAny(reachedGate.Task, Task.Delay(5000));
        ReferenceEquals(gateTask, reachedGate.Task).Should().BeTrue(
            "гасящий должен дойти до resolved-рассылки старой карточки и замереть на ней");

        // Пока гасящий стоит на гейте: новая серия P2 claim'нула claim и начала
        // публикацию (её карточки в истории ещё нет — P2 под гейтом).
        var deny2 = _sut.TryConsumeTeamWakeup(stab.Id);
        deny2.Allowed.Should().BeFalse();
        var entered2Task = await Task.WhenAny(enteredP2.Task, Task.Delay(5000));
        ReferenceEquals(entered2Task, enteredP2.Task).Should().BeTrue("P2 должен быть в публикации");
        SpinningClaimed(stab.Id).Should().BeTrue("claim P2 (свой claim P1 снял его catch)");

        // Открываем гейт: гасящий завершает гашение и доходит до снятия claim.
        // Прежний код снял бы claim безусловно — claim P2; новый перепроверяет реестр:
        // хвост P2 в нём — claim не трогается.
        releaseGate.SetResult();
        var ackTask = await Task.WhenAny(ack, Task.Delay(5000));
        ReferenceEquals(ackTask, ack).Should().BeTrue("гашение должно завершиться");

        // Ключевая проверка: claim P2 НЕ снят (прежний код — false, тест краснеет).
        SpinningClaimed(stab.Id).Should().BeTrue(
            "гасящий не снимает claim raiser'а, опубликовавшегося во время гашения");

        // Отпускаем P2: карточка ложится в историю — открытая карточка при claim=true
        // согласованное состояние (подавление работает, страховка не дублирует).
        releaseP2.SetResult();
        await WaitUntilAsync(() => Sent<TeamEscalationMessage>()
            .Any(m => m.Kind == "coordinatorSpinning" && !m.Resolved
                && m.EscalationId != oldCard.Id));
        var openId = Sent<TeamEscalationMessage>()
            .Where(m => m.Kind == "coordinatorSpinning" && !m.Resolved && m.EscalationId != oldCard.Id)
            .Select(m => m.EscalationId).Single();
        var historyCards = await ((ITeamHistoryStore)_sut).GetOpenTeamEscalationsAsync(stab.Id);
        historyCards.Single(c => c.Kind == TeamEscalationKind.CoordinatorSpinning).Id
            .Should().Be(openId, "карточка P2 легла в историю");
        SpinningClaimed(stab.Id).Should().BeTrue("claim цел, пока карточка открыта");

        // Второе гашение: ждёт хвост P2, гасит карточку P2 и только потом снимает claim.
        var ack2 = _sut.TeamWakeups.AcknowledgeSpinningCardsAsync(stab.Id, "тест гашения после публикации");
        var ack2Task = await Task.WhenAny(ack2, Task.Delay(5000));
        ReferenceEquals(ack2Task, ack2).Should().BeTrue("второе гашение должно завершиться");
        SpinningClaimed(stab.Id).Should().BeFalse("после гашения карточки claim снят");
        Sent<TeamEscalationMessage>()
            .Should().Contain(m => m.Kind == "coordinatorSpinning" && m.Resolved
                && m.EscalationId == openId,
            "карточка P2 гасится после её публикации");
        (await ((ITeamHistoryStore)_sut).GetOpenTeamEscalationsAsync(stab.Id))
            .Should().BeEmpty("открытых карточек не осталось");
    }

    // Блокер (доработка B1-4, вердикт 1170d563, канд.4 — интерливинг B): хвост
    // регистрируется ДО claim'а. Tело raiser'а синхронно исполняется до первого await:
    // пролог включает claim-лок, страховку LoadSync с диска и ReadWave стора задач.
    // Прежний код регистрировал хвост на месте вызова ПОСЛЕ пролога — гасящий,
    // вызванный в прологе, хвоста не находил: читал пустую историю, гасил в никуда
    // и снимал только что поднятый claim. Теперь регистрация — первый шаг raiser'а.
    // Тест морозит raiser в прологе (второй вызов GetBySourceSession — ReadWave;
    // первый — отпечаток TryConsumeTeamWakeup): гасящий, вызванный в это окно,
    // обязан найти хвост и ждать его — claim не снимать, историю вхолостую не читать;
    // после завершения пролога и публикации карточку погасить.
    [Fact]
    public async Task КарточкаВращения_ХвостДоClaim_ГасящийЖдётПрологРайзера()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-ack-prolog");
        var featureId = _sut.GetById(stab.Id)!.TeamImplement!.FeatureId!;
        CreateStep(stab.ProjectId!, featureId, stab.Id, "шаг пролога");
        // Отпечаток серии фиксируется первым списанием (иначе первый отказ принял бы
        // фиксацию за сброс от null и заспаунтил лишнее гашение).
        _sut.TryConsumeTeamWakeup(stab.Id).Allowed.Should().BeTrue();
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        var gate = (GatedTaskManager)_taskStore;
        _sut.TeamHandlers.EscalationRaiser = async (s, card) =>
            await ((ITeamHistoryStore)_sut).PublishTeamEscalationAsync(s.Id, card);

        // Отказ: raiser claim'нул карточку и замер в прологе (ReadWave) — до первого
        // await и до публикации. Вооружение счёта — внутри потока отказа (AsyncLocal).
        var denyTask = Task.Run(() =>
        {
            GatedTaskManager.ArmFreezeOnCall(2);
            return _sut.TryConsumeTeamWakeup(stab.Id);
        });
        (await Task.Run(() => gate.Entered.Wait(5000))).Should().BeTrue(
            "raiser должен дойти до ReadWave пролога и замереть на нём");
        SpinningClaimed(stab.Id).Should().BeTrue("claim поднят в прологе — до первого await");

        // Гасящий, вызванный в прологе raiser'а: в новом коде находит хвост (зарегистрирован
        // первым шагом — ДО claim'а) и ждёт его; в прежнем (регистрация после пролога) не
        // находил бы: прочёл бы пустую историю и снял claim.
        var ack = _sut.TeamWakeups.AcknowledgeSpinningCardsAsync(stab.Id, "тест гашения в прологе");
        // В прежнем коде гасящий отработал бы здесь же до конца (история пуста, гасить
        // нечего, claim снят); в новом коде завершённым быть не может по построению —
        // стоит на хвосте.
        await Task.Delay(200);
        ack.IsCompleted.Should().BeFalse(
            "гасящий ждёт хвост: хвост зарегистрирован до claim'а");
        SpinningClaimed(stab.Id).Should().BeTrue(
            "гасящий не снимает claim raiser'а, стоящего в прологе");

        // Отпускаем пролог: ReadWave вернулся, карточка опубликована — хвост завершён,
        // гасящий возобновился: убрал хвост, прочитал историю, погасил карточку и снял claim.
        gate.Release.Set();
        var denyResult = await denyTask;
        denyResult.Allowed.Should().BeFalse("серия исчерпана — отказ");
        var ackTask = await Task.WhenAny(ack, Task.Delay(5000));
        ReferenceEquals(ackTask, ack).Should().BeTrue("гашение должно завершиться после хвоста");
        // Гашение не читало историю вхолостую: карточку нашло и погасило.
        Sent<TeamEscalationMessage>()
            .Should().Contain(m => m.Kind == "coordinatorSpinning" && m.Resolved
                && m.ResolutionNote == "тест гашения в прологе",
            "карточка погашена гашящим, дождавшимся хвоста");
        SpinningClaimed(stab.Id).Should().BeFalse("claim снят после гашения");
        (await ((ITeamHistoryStore)_sut).GetOpenTeamEscalationsAsync(stab.Id))
            .Should().BeEmpty("карточка погашена, открытых не осталось");
    }

    // Блокер (доработка B1-5, вердикт 7c48a606, канд.2): реестр не затирается
    // проигравшим. Параллельные отказы — штатный паттерн (SessionMessagingService.cs:147
    // зовёт TryConsumeTeamWakeup с каждого chats_send агента, TeamTurnCompletionService —
    // с доклада-блокера; тест дедупа выше имитирует 16 докладов): победитель claim'ит
    // и публикуется МЕДЛЕННО (гейт raiser'а), проигравшие завершаются мгновенно.
    // Прежний реестр «последний wins» (ключ — только чат, индексер): хвосты проигравших
    // затирали полётный хвост победителя — гасящий в окне публикации потреблял
    // мгновенный хвост, читал историю ДО append'а победителя (пусто) и снимал claim;
    // победитель дописывал карточку — оставалась открытая карточка при claim=false,
    // и следующая серия страховкой находила протухшую карточку вместо поднятия новой
    // (симптом блокера B1-3). Теперь ключ уникален на raiser'а, гасящий ждёт ВСЕ
    // хвосты: в окне публикации не завершается, claim победителя цел, карточка
    // гасится после её публикации.
    [Fact]
    public async Task КарточкаВращения_ПараллельныеОтказы_РеестрНеЗатираетсяПроигравшим()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-registry");
        var featureId = _sut.GetById(stab.Id)!.TeamImplement!.FeatureId!;
        CreateStep(stab.ProjectId!, featureId, stab.Id, "шаг реестра");
        // Отпечаток серии фиксируется ПЕРВЫМ списанием (первая фиксация — сброс от
        // null, не «продвижение»): без него следующий вызов принял бы новую
        // фиксацию за продвижение и спавнил лишнее гашение.
        _sut.TryConsumeTeamWakeup(stab.Id).Allowed.Should().BeTrue();
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        // Raiser держит ПЕРВУЮ (победную) публикацию в полёте: claim поднят, карточки
        // в истории ещё нет. Гейт — WaitAsync: raiser зовётся СИНХРОННО из
        // TryConsumeTeamWakeup (fire-and-forget до первого await).
        var raises = 0;
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.TeamHandlers.EscalationRaiser = async (s, card) =>
        {
            if (Interlocked.Increment(ref raises) == 1)
            {
                entered.SetResult();
                await release.Task;
            }
            await ((ITeamHistoryStore)_sut).PublishTeamEscalationAsync(s.Id, card);
        };

        // Отказ №1 — победитель: хвост зарегистрирован (первый шаг до claim'а),
        // claim поднят, публикация держится под гейтом.
        var deny1 = _sut.TryConsumeTeamWakeup(stab.Id);
        deny1.Allowed.Should().BeFalse("серия исчерпана — отказ");
        SpinningClaimed(stab.Id).Should().BeTrue("claim победителя поднят");
        var enteredTask = await Task.WhenAny(entered.Task, Task.Delay(5000));
        ReferenceEquals(enteredTask, entered.Task).Should().BeTrue(
            "публикация победителя должна дойти до raiser'а и держаться под гейтом");

        // Параллельные отказы-проигравшие (образец — тест дедупа: 16 докладов):
        // каждый получает отказ и завершается МГНОВЕННО, не доходя до raiser'а.
        var loserResults = await Task.WhenAll(Enumerable.Range(0, 15)
            .Select(i => Task.Run(() => _sut.TryConsumeTeamWakeup(stab.Id))));
        loserResults.Should().OnlyContain(r => !r.Allowed,
            "серия исчерпана — все параллельные вызовы получают отказ");
        raises.Should().Be(1, "до raiser'а доходит только победитель: claim атомарен");

        // Гасящий в ОКНЕ ПУБЛИКАЦИИ: новый код ждёт хвост победителя (уникальный
        // ключ — проигравшие свой хвост не затирали) и не завершается, пока
        // публикация под гейтом. Прежний код потреблял завершённый хвост последнего
        // проигравшего, читал пустую историю и снимал claim — гасящий завершался
        // здесь же, и тест краснел на обеих проверках окна.
        var ack = _sut.TeamWakeups.AcknowledgeSpinningCardsAsync(stab.Id, "тест гашения реестра");
        await Task.Delay(300);
        ack.IsCompleted.Should().BeFalse(
            "гасящий ждёт хвост победителя: реестр не затирается проигравшим");
        SpinningClaimed(stab.Id).Should().BeTrue(
            "claim победителя не снят, пока публикация в полёте");

        // Отпускаем публикацию: карточка ложится в историю, хвост победителя
        // завершён — гасящий возобновляется: убирает хвосты, читает историю,
        // гасит карточку и снимает claim.
        release.SetResult();
        var ackTask = await Task.WhenAny(ack, Task.Delay(5000));
        ReferenceEquals(ackTask, ack).Should().BeTrue("гашение должно завершиться после хвоста победителя");

        var resolvedMessages = Sent<TeamEscalationMessage>()
            .Where(m => m.Kind == "coordinatorSpinning" && m.Resolved).ToList();
        resolvedMessages.Should().ContainSingle("карточка гасится ровно один раз");
        resolvedMessages[0].ResolutionNote.Should().Contain("реестра");
        (await ((ITeamHistoryStore)_sut).GetOpenTeamEscalationsAsync(stab.Id))
            .Should().BeEmpty("карточка погашена после её публикации");
        SpinningClaimed(stab.Id).Should().BeFalse("claim снят после гашения");
    }

    // Минор 2 (канд.2) в части «решение человека»: новая вводная гасит карточку прошлой
    // серии — единый сброс (TeamWakeupService.ResetSeriesLocked) + гашение в
    // ResetTeamIterationOnUserInput.
    [Fact]
    public async Task КарточкаВращения_НоваяВводнаяЧеловекаГаситЕё()
    {
        var (stab, _, _) = await MakeTeamStabAsync("ti-wakeup-ack-input");
        ((ITeamRunState)_sut).WithTeamState(stab.Id, t =>
        {
            t.MaxWakeups = 2;
            t.WakeupsUsed = 2;
            return true;
        });

        // Серия исчерпана: карточка поднята.
        var deny = _sut.TryConsumeTeamWakeup(stab.Id);
        deny.Allowed.Should().BeFalse();
        var first = (await WaitForEscalationCardsAsync(stab.Id, 1))
            .Single(c => c.Kind == "coordinatorSpinning");

        // Новая вводная человека: чат занят своим ходом — вводная встаёт в очередь,
        // сброс серии и гашение карточки происходят на приёме.
        stab.Status = SessionStatus.Working;
        await _sut.SendMessageAsync(stab.Id, "теперь добавь экспорт в XLSX", []);

        await WaitUntilAsync(() => !SpinningClaimed(stab.Id));
        var resolved = Sent<TeamEscalationMessage>()
            .Single(m => m.Kind == "coordinatorSpinning" && m.Resolved);
        resolved.EscalationId.Should().Be(first.EscalationId);
        resolved.ChosenActionId.Should().Be("resolvedByStaff");
        resolved.ResolutionNote.Should().Contain("вводная");
        // Серия новой вводной начата с нуля.
        _sut.GetById(stab.Id)!.TeamImplement!.WakeupsUsed.Should().Be(0);
        _sut.GetById(stab.Id)!.TeamImplement!.WakeupProgressKey.Should().BeNull(
            "отпечаток новой серии ещё не снимался");
    }
}