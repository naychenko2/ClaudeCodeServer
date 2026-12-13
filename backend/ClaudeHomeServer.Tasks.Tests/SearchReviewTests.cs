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
// Признак — ЯВНЫЙ флаг WorkflowStage.NoVerdict (замораживается в маршрут при подтверждении и
// копируется в слепок задачи при создании). Структурное правило «review → review» НЕ читается:
// оно ловит pilot-double-local-review (у проверяющего настоящий вердикт) и перечитывает
// старые accepted — запрещено брифом. Слепки без флага читаются как раньше.
// Присланный вердикт-суждение поиска ОТКЛОНЯЕТСЯ явно до мутации (accepted молча не
// нормализуется); поиск закрывается без вердикта, withdrawn разрешён.
//
// Покрытые группы:
// • SearchThenCheck — пара проходит насквозь на четырёх графах брифа (полный, быстрый,
//   параллельный, пилот): после Done поиска без принятия проверка реально создаётся и
//   запускается с теми же reviewOf; до её решения 0 принятых шагов, после принятия 1.
//   Ветка returned → rework → новая пара: второй поиск не снимает возврат и не добавляет
//   витков, проверка оценивает новую сдачу, чужая линия не продвигается.
// • SearchAccounting — один завершённый поиск: 0 принятий/замечаний/возвратов/витков в
//   счётчиках, стадии, сверке, сводке; поиск не входит в знаменатель вердиктов.
//   Двойное локальное ревью (accepted сохраняется и считается), переименование этапов,
//   переподтверждение маршрута без перечитания, записи без слепка — прежняя семантика.
// • ОтказПоиска — присланные accepted/accepted_with_remarks/returned отклоняются до мутации,
//   карточка цела, журнал пуст; withdrawn разрешён.
// • CloseRace — два закрытия через барьер: один переход в Done, 0 ложных вердиктов;
//   мутация «снять замок» краснеет.
// • Журнал шести путей — ни one accepted/accepted_with_remarks/returned-записи журнала.
//
// Мутации (копия scripts/mutation-copy.sh): predicate и отказ в SearchReviewPair, копия
// флага в BuildStageSnapshot/Resolve, замок в UpdateInternal, фильтры searchIds в
// FeatureProjector/WithdrawMergeTail, подавление предупреждения в FeatureVerdict.Warning.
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
    // Этапы поиска помечены ЯВНЫМ флагом NoVerdict — признак из брифа, а не из рёбер.
    private static (List<RouteStage> Stages, string SearchId, string CheckId, bool Parallel) GraphOf(string name) =>
        name switch
        {
            // ai-home-full-cycle-local-review: план → шаг → поиск → проверка → финал → мерж.
            "full" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true, After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["check"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["final"] },
            ], "search", "check", false),
            // ai-home-fast-track-local-review: без финала.
            "fast" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true, After = ["step"] },
                new RouteStage { Id = "check", Role = TaskRoles.Review, Title = "Проверка", After = ["search"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["check"] },
            ], "search", "check", false),
            // ai-home-parallel-cycle-local-review: две линии, у каждой своя пара «Поиск → Проверка».
            "parallel" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step-back", Role = TaskRoles.Step, Lane = "back", Title = "Бэк", After = ["plan"] },
                new RouteStage { Id = "step-front", Role = TaskRoles.Step, Lane = "front", Title = "Фронт", After = ["plan"] },
                new RouteStage { Id = "search-back", Role = TaskRoles.Review, Title = "Поиск · бэк", NoVerdict = true, After = ["step-back"] },
                new RouteStage { Id = "check-back", Role = TaskRoles.Review, Title = "Проверка · бэк", After = ["search-back"] },
                new RouteStage { Id = "search-front", Role = TaskRoles.Review, Title = "Поиск · фронт", NoVerdict = true, After = ["step-front"] },
                new RouteStage { Id = "check-front", Role = TaskRoles.Review, Title = "Проверка · фронт", After = ["search-front"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["check-back", "check-front"] },
            ], "search-back", "check-back", true),
            // pilot-search-ilya-check-nika: пилотная пара с именами в заголовках (признак их не читает).
            "pilot" => ([
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
                new RouteStage { Id = "search", Role = TaskRoles.Review, Title = "Поиск · Илья", NoVerdict = true, After = ["step"] },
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

    private TaskItem All(string id) => _tasks.GetById(id)!;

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

        // Присланный accepted для поиска ОТКЛОНЯЕТСЯ до мутации (поправка 13.12 п.3): карточка
        // цела. Штатное закрытие поиска — без вердикта; сдача (resultMarkdown) остаётся.
        var search = MkReview(epic, searchId, step.Id);
        Record.Exception(() => _tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "кандидаты",
            Verification: Verdict(TaskVerdicts.Accepted, "кандидаты выписаны"))))
            .Should().BeOfType<InvalidOperationException>();
        All(search.Id).Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");

        var closed = _tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            ResultMarkdown: "список кандидатов: A, B, C"));
        closed!.Status.Should().Be(TaskItemStatus.Done, "завершение поиска — штатный переход");
        closed.Verification.Should().BeNull("поиск не принимает код: вердикта нет");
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

        // Круг 1: поиск (без вердикта) → проверка вернула.
        var search1 = MkReview(epic, searchId, stepBack.Id);
        _tasks.Update(search1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            ResultMarkdown: "кандидаты круга 1"));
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

        // Круг 2: второй поиск сдаёт кандидатов — снова без вердикта. Возврат не снимается,
        // лишний виток не появляется.
        var search2 = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Поиск (круг 2)", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: searchId, ReviewOf: [rework.Id]))!;
        var closed2 = _tasks.Update(search2.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            ResultMarkdown: "повторный список кандидатов"));
        closed2!.Verification.Should().BeNull("второй поиск тоже не принимает код");
        // Присланный accepted второго поиска отклоняется до мутации — как и в круге 1.
        Record.Exception(() => _tasks.Update(search2.Id, new UpdateTaskRequest(
            Verification: Verdict(TaskVerdicts.Accepted))))
            .Should().BeOfType<InvalidOperationException>();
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
            ResultMarkdown: "кандидаты фронта"));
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
            ResultMarkdown: "кандидаты"));
        // Административное снятие поиска (withdrawn разрешён отказу) тоже не попадает в
        // счётчики: поиск — не знаменатель вердиктов ни при каком исходе.
        _tasks.Update(search.Id, new UpdateTaskRequest(
            Verification: Verdict(TaskVerdicts.Withdrawn, "снят постановщиком")));

        var run = Run(epic);

        // Счётчики вердиктов и знаменатель: поиск не входит.
        run.Verdicts.Accepted.Should().Be(0);
        run.Verdicts.AcceptedWithRemarks.Should().Be(0);
        run.Verdicts.Returned.Should().Be(0);
        run.Verdicts.Withdrawn.Should().Be(0, "поиск, снятый как withdrawn, не считается снятием шага");
        run.StepProgress.Accepted.Should().Be(0);
        run.StepProgress.Total.Should().Be(1, "знаменатель — шаги, не поиск");
        run.ReturnsBySource.Review.Count.Should().Be(0);
        run.ReturnsBySource.Review.Remarks.Should().Be(0, "замечаний поиска нет");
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
            ResultMarkdown: "кандидаты"));

        // Этапы переименованы (заголовок — не признак): маршрут подтверждён заново; флаг
        // поиска переживает переименование (копия этапа сохраняет NoVerdict).
        var renamed = stages
            .Select(s => s.Id is "search" or "check"
                ? new RouteStage
                {
                    Id = s.Id, Role = s.Role, Lane = s.Lane, After = s.After,
                    Presence = s.Presence, Show = s.Show, Approval = s.Approval, Executor = s.Executor,
                    NoVerdict = s.NoVerdict,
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
            ResultMarkdown: "кандидаты после переименования"));
        closed!.Verification.Should().BeNull("после переименования этап всё ещё поиск: признак — флаг, не имя");
        // Отказ по-прежнему в силе: флаг пережил переименование, вердикт-суждение отклоняется.
        Record.Exception(() => _tasks.Update(search2.Id, new UpdateTaskRequest(
            Verification: Verdict(TaskVerdicts.Accepted))))
            .Should().BeOfType<InvalidOperationException>();
        Run(epic).Verdicts.Accepted.Should().Be(0);
    }

    [Fact]
    public void SearchAccounting_ДвойноеЛокальноеРевью_AcceptedСохраняетсяИСчитается()
    {
        // pilot-double-local-review (поправка 13.12 п.1): два review-этапа, связанных ребром.
        // Структурное правило «review → review» поймало бы первый review как поиск — флаг НЕ
        // читается: настоящий вердикт Ильи сохраняется и считается.
        var epic = MkEpic([
            new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План" },
            new RouteStage { Id = "step", Role = TaskRoles.Step, Lane = "back", Title = "Разработка", After = ["plan"] },
            new RouteStage { Id = "review-ilya", Role = TaskRoles.Review, Title = "Ревью · Илья", After = ["step"] },
            new RouteStage { Id = "review-nika", Role = TaskRoles.Review, Title = "Ревью · Ника", After = ["review-ilya"] },
            new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["review-nika"] },
        ]);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var review = MkReview(epic, "review-ilya", step.Id);
        var closed = _tasks.Update(review.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted, "илья принял")));

        closed!.Verification!.Verdict.Should().Be(TaskVerdicts.Accepted,
            "без флага NoVerdict это не поиск: accepted записан");
        var run = Run(epic);
        run.Verdicts.Accepted.Should().Be(1, "двойное локальное ревью — обычное принятие");
        run.StepProgress.Accepted.Should().Be(1);
        Chain(run, "S1").Rounds.Should().ContainSingle().Which.Verdict.Should().Be(TaskVerdicts.Accepted);
    }

    [Fact]
    public void SearchAccounting_ПереподтверждениеМаршрутаНеПеречитываетПринятия()
    {
        // Старый слепок без флага: маршрут переподтверждён так, что у review-этапа появился
        // review-наследник. Признак живёт в СЛепКЕ задачи, а не в текущем маршруте — принятие
        // не перечитывается и данные не перезаписываются (запрет брифа на ретроспективу).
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
        Run(epic).Verdicts.Accepted.Should().Be(1);

        // Маршрут переподтверждён: у review-этапа теперь есть review-наследник (проверка).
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

        All(review.Id).Verification!.Verdict.Should().Be(TaskVerdicts.Accepted,
            "данные не перезаписаны ни в какую сторону");
        var run = Run(epic);
        run.Verdicts.Accepted.Should().Be(1, "принятие не перечитано: флага у старого слепка нет");
        Chain(run, "S1").Rounds.Should().ContainSingle().Which.Verdict.Should().Be(TaskVerdicts.Accepted);
    }

    [Fact]
    public void SearchAccounting_ОбычноеРевьюИЗаписьБезСлепка_СемантикаПрежняя()
    {
        // Обычное ревью (маршрут без флага): accepted считается принятием — семантика прежняя.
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

    // ─── ОтказПоиска: присланный вердикт-суждение отклоняется до мутации ───────────────────

    [Theory]
    [InlineData(TaskVerdicts.Accepted)]
    [InlineData(TaskVerdicts.AcceptedWithRemarks)]
    [InlineData(TaskVerdicts.Returned)]
    public void ОтказПоиска_ПрисланныйВердиктОтклоняетсяДоМутации(string verdict)
    {
        var (stages, searchId, _, _) = GraphOf("fast");
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = MkReview(epic, searchId, step.Id);

        var ex = Record.Exception(() => _tasks.Update(search.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: Verdict(verdict))));
        ex.Should().BeOfType<InvalidOperationException>()
            .Which.Message.Should().Contain("Этап поиска закрывается без вердикта-суждения");

        All(search.Id).Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");
        All(search.Id).Verification.Should().BeNull();
        Journal(epic.Id).Where(e => e.Kind == "verdict" && e.TaskId == search.Id)
            .Should().BeEmpty("отказ не оставляет записей в журнале");
    }

    [Fact]
    public void ОтказПоиска_WithdrawnРазрешён()
    {
        // withdrawn — административное снятие, не суждение о коде: поиск его не отклоняет
        // (тот же путь, по которому снятие хвоста при мерже доходит до задач).
        var (stages, searchId, _, _) = GraphOf("fast");
        var epic = MkEpic(stages);
        var step = MkStep(epic, "S1", "back");
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var search = MkReview(epic, searchId, step.Id);

        var closed = _tasks.Update(search.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Withdrawn, "снят постановщиком")))!;
        closed.Status.Should().Be(TaskItemStatus.Done);
        closed.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn, "withdrawn поиска не снимается");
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
        // Второе закрытие шлёт запоздалый accepted: под замком оно отклоняется до мутации,
        // наружу — исключение, которое тест перехватывает и проверяет.
        Exception? rejectB = null;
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
                try
                {
                    _tasks.Update(search.Id, new UpdateTaskRequest(
                        Status: TaskItemStatus.Done,
                        Verification: Verdict(TaskVerdicts.Accepted, "запоздалая запись")));
                    return (Exception?)null;
                }
                catch (InvalidOperationException ex) { return ex; }
            });

            inLock.Wait(TimeSpan.FromSeconds(5)).Should()
                .BeTrue("первое закрытие должно дойти до шва внутри замка");
            Task other = hookThread == aThread ? taskB : taskA;
            var finished = await Task.WhenAny(Task.Delay(300), other);
            finished.Should().NotBe(other,
                "второе закрытие сериализуется замком по ключу задачи: состояние перечитывается под защитой");

            release.Set();
            await Task.WhenAll(taskA, taskB);
            rejectB = await taskB;
        }
        finally
        {
            _tasks.CloseInterleaveHook = null;
            release.Set();
        }

        rejectB.Should().NotBeNull("запоздалый accepted отклонён, а не записан");
        rejectB!.Message.Should().Contain("Этап поиска закрывается без вердикта-суждения");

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
        // один вход TaskManager.Update): присланный accepted ОТКЛОНЯЕТСЯ до мутации; штатное
        // закрытие — без вердикта; повторная запись в Done вердикта не добавляет.
        var s1 = MkReview(epic, searchId, step.Id);
        Record.Exception(() => _tasks.Update(s1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted))))
            .Should().BeOfType<InvalidOperationException>();
        All(s1.Id).Status.Should().Be(TaskItemStatus.Todo, "отказ — без частичной записи");
        _tasks.Update(s1.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            ResultMarkdown: "кандидаты"));
        _tasks.Update(s1.Id, new UpdateTaskRequest(ResultMarkdown: "кандидаты (уточнено)"));
        All(s1.Id).Verification.Should().BeNull();

        // Путь BornDone: создание закрытым с accepted — отказ, карточка не создана;
        // создание закрытым без вердикта — штатно.
        Record.Exception(() => _tasks.Create(null, Owner, new CreateTaskRequest(
            "Поиск рождённым закрытым", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: searchId, ReviewOf: [step.Id], Status: TaskItemStatus.Done,
            Verification: Verdict(TaskVerdicts.Accepted))))
            .Should().BeOfType<InvalidOperationException>();
        var s2 = _tasks.Create(null, Owner, new CreateTaskRequest(
            "Поиск рождённым закрытым", FeatureId: epic.Id, Role: TaskRoles.Review,
            StageId: searchId, ReviewOf: [step.Id], Status: TaskItemStatus.Done))!;
        s2.Verification.Should().BeNull();

        // Путь TailWithdrawn: снятие хвоста — withdrawn сохраняется (не снят отказом,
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