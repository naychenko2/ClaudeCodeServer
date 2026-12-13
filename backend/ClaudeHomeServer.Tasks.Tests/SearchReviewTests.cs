using System.Threading;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Tasks.Projector;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// B1 (эпик «Этап поиска ревью-пары без вердикта „принято“»): завершение поиска отделено от
// вердикта проверяющего. Инвариант: поиск не принимает и не возвращает код — суждение о коде
// выносит проверка (второй review пары) по тем же reviewOf.
//
// Покрытые группы:
// • SearchThenCheck — пара проходит насквозь на четырёх графах брифа (полный, быстрый,
//   параллельный, пилот): после Done поиска без принятия проверка реально создаётся и
//   запускается с теми же reviewOf; до её решения 0 принятых шагов, после принятия 1.
//   Ветка returned → rework → новая пара: второй поиск не снимает возврат и не добавляет
//   витков, проверка оценивает новую сдачу, чужая линия не продвигается.
// • SearchAccounting — один завершённый поиск: 0 принятий/замечаний/возвратов/витков в
//   счётчиках, стадии, сверке, сводке; поиск не входит в знаменатель вердиктов.
//   Переименование этапов, исторический accepted без перезаписи данных, обычное ревью и
//   записи без слепка — прежняя семантика.
// • CloseRace — два закрытия через барьер: один переход в Done, 0 ложных вердиктов;
//   мутация «снять замок» краснеет.
// • Журнал шести путей — ни one accepted/accepted_with_remarks/returned-записи журнала.
//
// Мутации (копия scripts/mutation-copy.sh): predicates и Normalization в SearchReviewPair,
// замк в UpdateInternal, фильтры searchIds в FeatureProjector/WithdrawMergeTail.
public class SearchReviewTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"searchrev_{Guid.NewGuid():N}");
    private readonly TaskManager _tasks;
    private readonly FeatureJournalStore _journal;
    private const string Owner = "u";

    public SearchReviewTests()
    {
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["Tasks:SaveDebounceMs"] = "0",
            })
            .Build();
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _tasks = new TaskManager(config, journal: _journal);
    }

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    // ─── Фикстуры: маршруты-пары из брифа (четыре графа) ────────────────────────────────────

    // Граф маршрута: этапы, id этапа поиска, id этапа проверки, параллельный ли (две линии).
    private static (List<RouteStage> Stages, string SearchId, string CheckId, bool Parallel) GraphOf(string name) =>
        name switch
        {
            // ai-home-full-cycle-local-review: план → шаг → поиск → проверка → финал → мерж.
            "full" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["check"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["final"] },
            ], "search", "check", false),
            // ai-home-fast-track-local-review: без финала.
            "fast" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["check"] },
            ], "search", "check", false),
            // ai-home-parallel-cycle-local-review: две линии, у каждой своя пара «Поиск → Проверка».
            "parallel" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step-back", Role = TaskRoles.Step, Lane = "back", Title = "Бэк", After = ["plan"] },
                new RouteStage { Id = "step-front", Role = TaskRoles.Step, Lane = "front", Title = "Фронт", After = ["plan"] },
                new RouteStage { Id = "search-back", Role = TaskRoles.Review, Title = "Поиск · бэк", After = ["step-back"] },
                new RouteStage { Id = "check-back", Role = TaskRoles.Review, Title = "Проверка · бэк", After = ["search-back"] },
                new RouteStage { Id = "search-front", Role = TaskRoles.Review, Title = "Поиск · фронт", After = ["step-front"] },
                new RouteStage { Id = "check-front", Role = TaskRoles.Review, Title = "Проверка · фронт", After = ["search-front"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["check-back", "check-front"] },
            ], "search-back", "check-back", true),
            // pilot-search-ilya-check-nika: пилотная пара с именами в заголовках (признак их не читает).
            "pilot" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск · Илья", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка · Ника", After = ["search"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["check"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["final"] },
            ], "search", "check", false),
            _ => throw new ArgumentOutOfRangeException(nameof(name), name, "неизвестный граф"),
        };

    private TaskItem MkEpic(List<RouteStage> stages)
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Фича " + Guid.NewGuid().ToString("N")[..8], Role: TaskRoles.Feature));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test",
            Scope = "global",
            Stages = stages,
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        return _tasks.GetById(epic.Id)!;
    }

    private TaskItem MkStep(TaskItem epic, string stepRef, string lane) =>
        _tasks.Create(null, Owner, new CreateTaskRequest(
            "Шаг " + stepRef, FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: stepRef, Lane: lane))!;

    private TaskItem MkReview(TaskItem epic, string stageId, params string[] reviewOf) =>
        _tasks.Create(null, Owner, new CreateTaskRequest(
            "Ревью " + stageId, FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: stageId, ReviewOf: reviewOf.ToList()))!;

    private static TaskVerification Verdict(string verdict, string? notes = null) => new()
    {
        Verdict = verdict,
        VerifiedAt = DateTime.UtcNow,
        Notes = notes,
    };

    private TaskItem All(string featureId) => _tasks.GetById(featureId)!;

    private FeatureRun Run(TaskItem epic) =>
        FeatureProjector.BuildCore(epic,
            _tasks.GetAll().Where(t => t.Id == epic.Id || t.FeatureId == epic.Id).ToList());

    private static FeatureStepChain Chain(FeatureRun run, string stepRef) =>
        run.StepChains.First(c => c.StepRef == stepRef);

    private List<FeatureJournalEntry> Journal(string featureId) => _journal.Read(Owner, featureId).Entries;

    // ─── SearchThenCheck: пара проходит насквозь на четырёх графах ──────────────────────────

    [Theory]
    [InlineData("full")]
    [InlineData("fast")]
    [InlineData("parallel")]
    [InlineData("pilot")]
    public void SearchThenCheck_ПараПроходитНасквозь(string graphName)
    {
        var (stages, searchId, checkId, parallel) = GraphOf(graphName);
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        if (parallel)
        {
            // Чужая линия: шаг заведён, но не сдан — продвигаться нечему.
            MkStep(epic, "S2", "front");
        }

        // Поиск сдаёт кандидатов с поданным accepted — нормализация снимает вердикт,
        // сдача (resultMarkdown) остаётся.
        var search = MkReview(epic, searchId, step.Id);
        var closed = _tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            ResultMarkdown: "список кандидатов: A, B, C",
            Verification: Verdict(TaskVerdicts.Accepted, "кандидаты выписаны")));
        closed!.Status.Should().Be(TaskItemStatus.Done, "завершение поиска — штатный переход");
        closed.Verification.Should().BeNull("поиск не принимает код: вердикт снят до записи");
        closed.ResultMarkdown.Should().Contain("кандидатов", "сдача поиска сохраняется");

        // До решения проверки: 0 принятий, 0 витков поиска, знаменатель вердиктов пуст.
        var run0 = Run(epic);
        Chain(run0, "S1").Rounds.Should().BeEmpty("поиск — не виток: лишних кругов нет");
        run0.StepProgress.Accepted.Should().Be(0);
        run0.Verdicts.Accepted.Should().Be(0);
        run0.Verdicts.AcceptedWithRemarks.Should().Be(0);
        run0.Verdicts.Returned.Should().Be(0);
        run0.Verdicts.Withdrawn.Should().Be(0);

        // Проверка РЕАЛЬНО создаётся и запускается с теми же reviewOf.
        var check = MkReview(epic, checkId, step.Id);
        check.ReviewOf.Should().BeEquivalentTo(search.ReviewOf!, "проверка — по тем же reviewOf");
        _tasks.MarkClaudeStarted(check.Id, "sess-check-" + graphName, DateTime.UtcNow);
        Run(epic).StepProgress.Accepted.Should().Be(0, "до решения проверки шаг не принят");

        // Проверка выносит accepted — шаг принят один раз.
        _tasks.Update(check.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: Verdict(TaskVerdicts.Accepted)));
        var run1 = Run(epic);
        run1.StepProgress.Accepted.Should().Be(1);
        Chain(run1, "S1").Outcome.Should().Be("accepted");
        Chain(run1, "S1").Rounds.Should().ContainSingle().Which.Verdict.Should().Be(TaskVerdicts.Accepted);
        run1.Verdicts.Accepted.Should().Be(1, "принятие выносит проверка, не поиск");

        if (parallel)
        {
            // Чужая линия не продвинулась: принят только бэк.
            run1.StepChains.Should().HaveCount(2);
            Chain(run1, "S2").Outcome.Should().NotBe("accepted");
        }
    }

    [Fact]
    public void SearchThenCheck_ВеткаВозврата_НоваяПараНеСнимаетВозврат()
    {
        var (stages, searchId, checkId, _) = GraphOf("parallel");
        var epic = MkEpic(stages);
        var stepBack = MkStep(epic, "S1", "back");
        var stepFront = MkStep(epic, "S2", "front");
        _tasks.Update(stepBack.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        _tasks.Update(stepFront.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        // Круг 1: поиск (вердикт снят) → проверка вернула.
        var search1 = MkReview(epic, searchId, stepBack.Id);
        _tasks.Update(search1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        var check1 = MkReview(epic, checkId, stepBack.Id);
        _tasks.Update(check1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Returned, "находки по контракту")));
        // Доработка — новая сдача.
        var rework = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Доработка S1", FeatureId: epic.Id, Role: TaskRoles.Rework,
            StepRef: "S1", Lane: "back", ReviewOf: [check1.Id]))!;
        _tasks.Update(rework.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var runA = Run(epic);
        Chain(runA, "S1").Outcome.Should().Be("returned", "возврат проверки жив");
        Chain(runA, "S1").Rounds.Should().ContainSingle();

        // Круг 2: второй поиск сдаёт кандидатов — снова с поданным accepted. Возврат не снимается,
        // лишний виток не появляется.
        var search2 = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Поиск (круг 2)", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: searchId, ReviewOf: [rework.Id]))!;
        var closed2 = _tasks.Update(search2.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: Verdict(TaskVerdicts.Accepted, "повторный список")));
        closed2!.Verification.Should().BeNull("второй поиск тоже не принимает код");
        var runB = Run(epic);
        Chain(runB, "S1").Rounds.Should().ContainSingle("второй поиск не добавляет виток");
        Chain(runB, "S1").Outcome.Should().Be("returned", "возврат снят нельзя завершением поиска");
        runB.Verdicts.Accepted.Should().Be(0);

        // Проверка круга 2 оценивает новую сдачу и принимает.
        var check2 = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Проверка (круг 2)", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: checkId, ReviewOf: [rework.Id]))!;
        _tasks.Update(check2.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: Verdict(TaskVerdicts.Accepted)));
        var runC = Run(epic);
        Chain(runC, "S1").Rounds.Should().HaveCount(2);
        Chain(runC, "S1").Outcome.Should().Be("accepted");
        runC.StepProgress.Accepted.Should().Be(1);

        // Чужая линия не продвинулась: её поиск закрыт без вердикта, проверки нет.
        var searchFront = MkReview(epic, "search-front", stepFront.Id);
        _tasks.Update(searchFront.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        var runD = Run(epic);
        Chain(runD, "S2").Outcome.Should().NotBe("accepted");
        runD.StepProgress.Accepted.Should().Be(1, "принят только бэк");
    }

    // ─── SearchAccounting: один завершённый поиск ни во что не засчитывается ───────────────

    [Fact]
    public void SearchAccounting_ОдинЗавершённыйПоиск_НольПринятийВезде()
    {
        var (stages, searchId, _, _) = GraphOf("fast");
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = MkReview(epic, searchId, step.Id);
        _tasks.Update(search.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted, "кандидаты")));

        var run = Run(epic);

        // Счётчики вердиктов и знаменатель: поиск не входит.
        run.Verdicts.Accepted.Should().Be(0);
        run.Verdicts.AcceptedWithRemarks.Should().Be(0);
        run.Verdicts.Returned.Should().Be(0);
        run.Verdicts.Withdrawn.Should().Be(0);
        run.StepProgress.Accepted.Should().Be(0);
        run.StepProgress.Total.Should().Be(1, "знаменатель — шаги, не поиск");
        run.ReturnsBySource.Review.Count.Should().Be(0);
        run.ReturnsBySource.Review.Remarks.Should().Be(0, "замечаний поиска нет: accepted_with_remarks тоже снят");
        run.ReturnsBySource.Qa.Count.Should().Be(0);
        run.ReturnsBySource.Final.Count.Should().Be(0);

        // Витки: у цепочки поиска нет вовсе.
        Chain(run, "S1").Rounds.Should().BeEmpty();

        // Стадия: исход стадии поиска — null (ни accepted, ни возврата).
        var searchStage = run.Stages.First(s => s.Id == searchId);
        searchStage.Verdict.Should().BeNull("поиск не выносит исход стадии");

        // Сверка трекера: завершённый поиск ложного расхождения не создаёт.
        run.Tracker.Should().NotContain(i => i.TaskId == search.Id);

        // Сводка (выжимка): ноль принятий, ноль возвратов, витков поиска нет.
        var (digest, _) = FeatureSummaryDigest.Build(run);
        digest.Should().Contain("принято 0");
        digest.Should().Contain("возвращено 0");
        digest.Should().NotContain("виток 1");

        // Волна: поиск — не шаг, волну после мержа не заводит.
        run.WaveAfterMerge.Should().BeFalse();
    }

    [Fact]
    public void SearchAccounting_ПереименованиеЭтапов_ПризнакНеЗависитОтИмени()
    {
        var (stages, searchId, _, _) = GraphOf("fast");
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search1 = MkReview(epic, searchId, step.Id);
        _tasks.Update(search1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));

        // Этапы переименованы (заголовок — не признак): маршрут подтверждён заново.
        var renamed = stages
            .Select(s => s.Id is "search" or "check"
                ? new RouteStage
                {
                    Id = s.Id, Role = s.Role, Lane = s.Lane, After = s.After,
                    Presence = s.Presence, Show = s.Show, Approval = s.Approval, Executor = s.Executor,
                    Title = s.Id == searchId ? "Искатель" : "Ревизор",
                }
                : s)
            .ToList();
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test", Scope = "global", Stages = renamed,
            ConfirmedVersion = 2, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);

        var search2 = MkReview(epic, searchId, step.Id);
        var closed = _tasks.Update(search2.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        closed!.Verification.Should().BeNull("после переименования этап всё ещё поиск");
        Run(epic).Verdicts.Accepted.Should().Be(0);
    }

    [Fact]
    public void SearchAccounting_ИсторическийAccepted_НеПерезаписанИНеСчитается()
    {
        // Легаси-маршрут без пары: один review-этап. Задача рождается НЕ поиском (наследника
        // review нет) и закрывается принятым вердиктом — прежняя семантия.
        var epic = MkEpic([
            new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
            new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
            new RouteStage { Id = "review", Role = TaskRoles.Review, Title = "Ревью", After = ["step"] },
            new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["review"] },
        ]);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var review = MkReview(epic, "review", step.Id);
        _tasks.Update(review.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        All(review.Id).Verification!.Verdict.Should().Be(TaskVerdicts.Accepted,
            "без пары в маршруте это обычное ревью — вердикт законен");

        // Маршрут подтверждён заново: у review-этапа появляется review-наследник (проверка).
        // Задача структурно распознаётся как поиск — без перезаписи её данных.
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test", Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "review", Role = TaskRoles.Review, Title = "Ревью", After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["review"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["check"] },
            ],
            ConfirmedVersion = 2, ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);

        // Данные не перезаписаны: исторический accepted на месте (миграции нет).
        All(review.Id).Verification!.Verdict.Should().Be(TaskVerdicts.Accepted);

        // Но потребители его не считают: 0 принятий, 0 витков, исход стадии — null.
        var run = Run(epic);
        run.Verdicts.Accepted.Should().Be(0, "исторический accepted поиска — не принятие");
        run.StepProgress.Accepted.Should().Be(0);
        Chain(run, "S1").Rounds.Should().BeEmpty();
        run.Stages.First(s => s.Id == "review").Verdict.Should().BeNull();

        // Запоздалая запись вердикта (returned) не восстанавливается и не перезаписывает:
        // нормализация снимает её до стора, историческая запись остаётся как есть.
        _tasks.Update(review.Id, new UpdateTaskRequest(Verification: Verdict(TaskVerdicts.Returned)));
        All(review.Id).Verification!.Verdict.Should().Be(TaskVerdicts.Accepted,
            "данные не перезаписываются ни в какую сторону");
        Run(epic).Verdicts.Returned.Should().Be(0);
    }

    [Fact]
    public void SearchAccounting_ОбычноеРевьюИЗаписьБезСлепка_СемантикаПрежняя()
    {
        // Обычное ревью (маршрут без пары): accepted считается принятием — семантика прежняя.
        var epic = MkEpic([
            new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
            new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
            new RouteStage { Id = "review", Role = TaskRoles.Review, Title = "Ревью", After = ["step"] },
            new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["review"] },
        ]);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var review = MkReview(epic, "review", step.Id);
        _tasks.Update(review.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        var run = Run(epic);
        run.Verdicts.Accepted.Should().Be(1);
        run.StepProgress.Accepted.Should().Be(1);
        Chain(run, "S1").Rounds.Should().ContainSingle().Which.Verdict.Should().Be(TaskVerdicts.Accepted);

        // Запись без слепка (эпик без маршрута — легаси): поиск не выводится, accepted считается.
        var legacyEpic = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Легаси-фича", Role: TaskRoles.Feature));
        var legacyStep = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Шаг", FeatureId: legacyEpic.Id, Role: TaskRoles.Step, StepRef: "L1"))!;
        _tasks.Update(legacyStep.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var legacyReview = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Ревью", FeatureId: legacyEpic.Id, Role: TaskRoles.Review, ReviewOf: [legacyStep.Id]))!;
        legacyReview.Stage.Should().BeNull("запись без слепка этапа");
        _tasks.Update(legacyReview.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        var legacyRun = Run(legacyEpic);
        legacyRun.Verdicts.Accepted.Should().Be(1, "без слепка и маршрута прежняя семантика");
        legacyRun.StepProgress.Accepted.Should().Be(1);
    }

    // ─── CloseRace: два закрытия через барьер ──────────────────────────────────────────────

    [Fact]
    public async Task CloseRace_ДваЗакрытияЧерезБарьер_ОдинПереходНОльЛожныхВердиктов()
    {
        var (stages, searchId, _, _) = GraphOf("fast");
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = MkReview(epic, searchId, step.Id);

        // Замок закрытия: первое закрытие встаёт в шов ВНУТРИ замка и ждёт снятия; второе ждёт
        // тот же замок. Мутация «снять замок» — шов не удерживает, второе закрытие проходит,
        // проверка «другое ждёт» краснеет.
        using var release = new ManualResetEventSlim(false);
        using var inLock = new ManualResetEventSlim(false);
        var entered = 0;
        var hookThread = 0;
        _tasks.CloseInterleaveHook = () =>
        {
            if (Interlocked.Exchange(ref entered, 1) == 0)
            {
                hookThread = Thread.CurrentThread.ManagedThreadId;
                inLock.Set();
                release.Wait(TimeSpan.FromSeconds(10));
            }
        };
        try
        {
            var barrier = new Barrier(2);
            var aThread = 0;
            // Два закрытия через барьер: A — переход в Done без вердикта, B — запоздалый
            // tasks_complete-подобный вызов с accepted.
            var taskA = Task.Run(() =>
            {
                barrier.SignalAndWait();
                aThread = Environment.CurrentManagedThreadId;
                return _tasks.Update(search.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
            });
            var taskB = Task.Run(() =>
            {
                barrier.SignalAndWait();
                return _tasks.Update(search.Id, new UpdateTaskRequest(
                    Status: TaskItemStatus.Done,
                    Verification: Verdict(TaskVerdicts.Accepted, "запоздалая запись")));
            });

            inLock.Wait(TimeSpan.FromSeconds(5)).Should()
                .BeTrue("первое закрытие должно дойти до шва внутри замка");
            var other = hookThread == aThread ? taskB : taskA;
            var finished = await Task.WhenAny(Task.Delay(300), other);
            finished.Should().NotBe(other,
                "второе закрытие сериализуется замком по ключу задачи: состояние перечитывается под защитой");

            release.Set();
            await Task.WhenAll(taskA, taskB);
        }
        finally
        {
            _tasks.CloseInterleaveHook = null;
            release.Set();
        }

        var stored = All(search.Id);
        stored.Status.Should().Be(TaskItemStatus.Done);
        stored.CompletedAt.Should().NotBeNull();
        stored.Verification.Should().BeNull("запоздалая запись не восстановила вердикт");

        // Журнал: ровно один переход в Done и ни одной записи вердикта.
        var entries = Journal(epic.Id).Where(e => e.TaskId == search.Id).ToList();
        entries.Where(e => e.Kind == "status" && e.To == nameof(TaskItemStatus.Done))
            .Should().ContainSingle("переход в Done записан один раз");
        entries.Where(e => e.Kind == "verdict").Should().BeEmpty("ложных вердиктов нет");
    }

    // ─── Журнал: ни одного принятия/возврата поиска на путях закрытия ─────────────────────

    [Fact]
    public void ЖурналЗакрытийПоиска_НольПринятийИВозвратов()
    {
        var (stages, searchId, _, _) = GraphOf("fast");
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        // Путь Update (двери REST PUT / tasks_update / tasks_complete и внутренний Update —
        // один вход TaskManager.Update): закрытие с поданным accepted.
        var s1 = MkReview(epic, searchId, step.Id);
        _tasks.Update(s1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)));
        // Повторная запись в Done с accepted_with_remarks — вердикт снова не пишется.
        _tasks.Update(s1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.AcceptedWithRemarks)));
        // Путь BornDone: создание закрытым с accepted.
        var s2 = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Поиск рождённым закрытым", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: searchId, ReviewOf: [step.Id], Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted)))!;
        s2.Verification.Should().BeNull();
        // Путь TailWithdrawn: снятие хвоста — withdrawn сохраняется (не снят нормализацией,
        // не «успех»).
        var s3 = MkReview(epic, searchId, step.Id);
        var result = _tasks.WithdrawMergeTail(epic.Id, ["S1"], Owner);
        result.Withdrawn.Should().Contain(t => t.Id == step.Id, "голова хвоста снята");

        var verdictEntries = Journal(epic.Id)
            .Where(e => e.Kind == "verdict"
                && (e.TaskId == s1.Id || e.TaskId == s2.Id || e.TaskId == s3.Id || e.TaskId == step.Id))
            .ToList();
        verdictEntries.Should().OnlyContain(e => e.Verdict == TaskVerdicts.Withdrawn,
            "ни одного accepted/accepted_with_remarks/returned в журнале поиска");
        verdictEntries.Should().NotBeEmpty("снятие хвоста пишет withdrawn");
        All(step.Id).Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        All(step.Id).Verification!.Origin.Should().Be(TaskVerificationOrigins.MergeTail);
        All(s2.Id).Verification.Should().BeNull("рождение закрытым не оставило вердикта");
    }
}