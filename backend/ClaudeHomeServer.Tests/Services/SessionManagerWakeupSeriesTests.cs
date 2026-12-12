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

        public ManualResetEventSlim Entered { get; } = new();
        public ManualResetEventSlim Release { get; } = new();

        public static void ArmThisThread() => _armed.Value = true;

        public override IReadOnlyCollection<TaskItem> GetBySourceSession(string sourceSessionId)
        {
            var result = base.GetBySourceSession(sourceSessionId);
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