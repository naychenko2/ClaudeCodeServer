using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// P2-3 (F2): артефакт плана штаб-фичи — RecordStaffPlan единственный писатель plan-артефактов.
//
// Инвариант: артефакт плана штаб-фичи пишет ТОЛЬКО RecordStaffPlan (волна TeamWaveService
// зовёт его; инлайн-создание/закрытие plan-задач в волне удалено — P2-3 п.2).
// Пути, которые тесты закрывают поимённо:
// - идемпотентность по маркеру в сторе задач: повторный вызов — одна задача
//   (мутация «убрать поиск маркера» → красный);
// - конкурентность: два параллельных вызова с одним маркером — одна задача (поиск и вставка
//   под замком; мутация «поиск маркера вне замка» → красный);
// - новая версия: прошлый артефакт снят withdrawn с пометкой «заменено {id}»; артефакты
//   СВЕЖЕ текущего не трогаются (мутация «не снимать прошлую версию» → красный);
// - артефакт несёт ResultVersion=1 и пустое StageDecision — решение по нему ставит S-AP
//   (мутация «не проставить ResultVersion» → красный);
// - версия входит в ПЕРВУЮ запись артефакта на диск: повтор после открытия стора новым
//   экземпляром TaskManager находит тот же ID с версией, без второго артефакта
//   (доработка P2-3, M-1; мутация «присваивание после Create без сохранения» → красный);
// - PlanSteps совпадают со переданными шагами (StepRef/Title);
// - нет эпика — null: артефакт не записан, вызывающий логирует и возвращает пустую волну.
public class StaffPlanTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"staffplan_{Guid.NewGuid():N}");
    private readonly TaskManager _tasks;
    private const string Owner = "u";

    public StaffPlanTests()
    {
        Directory.CreateDirectory(_dir);
        _tasks = new TaskManager(BuildConfig());
    }

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private IConfiguration BuildConfig() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            ["Tasks:SaveDebounceMs"] = "0",
        })
        .Build();

    // Эпик фичи без маршрута: RecordStaffPlan от маршрута не зависит (артефакт плана создаётся
    // ДО step-задач, маршрут подтверждается отдельно — ConfirmTeamRouteIfNeeded в волне).
    private TaskItem MkEpic() => _tasks.Create(null, Owner, new CreateTaskRequest(
        Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
        Role: TaskRoles.Feature, CreatedByHuman: false));

    // Шаги плана с РАЗНЫМИ ключами на каждый вызов (префикс): иначе InsertWithPlanReplacement
    // снимал бы прошлый артефакт сам по пересекающимся ключам шагов, и тест не проверял бы
    // наше снятие (тот же приём, что у Т4 в TeamWaveServiceTests).
    private static List<PlannedStep> Steps(string prefix = "S") =>
    [
        new PlannedStep { StepRef = prefix + "1", Title = $"Шаг {prefix}1" },
        new PlannedStep { StepRef = prefix + "2", Title = $"Шаг {prefix}2" },
    ];

    // Артефакты плана фичи (role=plan с маркером в описании)
    private List<TaskItem> Artifacts(string epicId) =>
        _tasks.GetAll()
            .Where(t => t.FeatureId == epicId && t.Role == TaskRoles.Plan
                && t.Description!.Contains(TaskManager.StaffPlanMarkerPrefix, StringComparison.Ordinal))
            .ToList();

    [Fact]
    public void RecordStaffPlan_ПовторныйВызов_ОднаЗадача()
    {
        var epic = MkEpic();
        var first = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"));
        var second = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"));

        first!.Id.Should().Be(second!.Id, "ключ идемпотентности — маркер, а не экземпляр плана");
        Artifacts(epic.Id).Should().ContainSingle("один артефакт на версию");
    }

    [Fact]
    public async Task RecordStaffPlan_ДвеПараллельных_ОднаЗадача()
    {
        var epic = MkEpic();
        // Детерминированная гонка (образец — Интервью_ДваСтарта_ОднаЗадача): первый вызов
        // входит в замок, находит «маркера нет» и висит на шве ДО вставки; второй вызов
        // запускается в этом окне. С замком второй ждёт замок, а после его освобождения
        // находит созданного и возвращает ту же задачу. Мутация «поиск маркера вне замка»
        // красит тест: поиск второго вызова уже прошёл (пусто) — он создаст дубль.
        //
        // Блокировка швы — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри швы, не в теле теста.
#pragma warning disable xUnit1031
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _tasks.StaffPlanInterleaveHook = () =>
        {
            entered.TrySetResult();
            release.Task.GetAwaiter().GetResult();
        };
        try
        {
            var first = Task.Run(() => _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A")));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var second = Task.Run(() => _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A")));
            release.TrySetResult();
            var results = await Task.WhenAll(first, second);

            results[0]!.Id.Should().Be(results[1]!.Id, "один вызов на маркер: ключ идемпотентности — маркер");
            Artifacts(epic.Id).Should().ContainSingle("дублей нет");
        }
        finally
        {
            _tasks.StaffPlanInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    [Fact]
    public void RecordStaffPlan_НоваяВерсия_ПрошлыйАртефактWithdrawn()
    {
        var epic = MkEpic();
        var v1 = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"));
        var v2 = _tasks.RecordStaffPlan(epic.Id, "plan-1", 2, Steps("B"));

        var old = _tasks.GetById(v1!.Id)!;
        old.Verification.Should().NotBeNull("артефакт старой версии снят");
        old.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn, "вердикт снятой версии — withdrawn");
        old.Verification.Notes.Should().Contain(v2!.Id, "пометка «заменено {id}»");
        v2.Verification.Should().BeNull("активный план один — v2");

        // Другой planId тоже заменяет: plan-2/v1 снимает артефакты plan-1.
        var v3 = _tasks.RecordStaffPlan(epic.Id, "plan-2", 1, Steps("C"));
        _tasks.GetById(v2!.Id)!.Verification!.Notes.Should().Contain(v3!.Id, "пометка обновлена на id замены");

        // Артефакты СВЕЖЕ текущего не трогаются: устаревший вызов (plan-1/v1) находит свой
        // маркер и не снимает plan-1/v2 — снятие задним числом затёрло бы более новую версию.
        var stale = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"));
        stale!.Id.Should().Be(v1.Id, "маркер старой версии найден — новый артефакт не создаётся");
        var v2After = _tasks.GetById(v2.Id)!;
        v2After.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn,
            "v2 снят ещё планом plan-2 — устаревший вызов его не трогает");
        v2After.Verification.Notes.Should().Contain(v3.Id, "устаревший вызов не меняет пометку");
    }

    [Fact]
    public void RecordStaffPlan_АртефактНесётResultVersion1ИApprovedРешение()
    {
        var epic = MkEpic();
        var artifact = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"), sourceSessionId: "chat-staff");

        artifact!.Status.Should().Be(TaskItemStatus.Done, "артефакт рождается закрытым");
        artifact.Role.Should().Be(TaskRoles.Plan);
        artifact.FeatureId.Should().Be(epic.Id);
        artifact.ResultVersion.Should().Be(1, "артефакт рождается с версией результата 1");
        // Уточнение по блокеру (10.12, штаб): штабной план рождается УЖЕ approved — решение
        // принадлежит триггеру волны (approvedBy), pending у штабного артефакта не ставится.
        artifact.StageDecision.Should().NotBeNull();
        artifact.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        artifact.StageDecision.Version.Should().Be(1);
        artifact.StageDecision.By.Should().Be("auto", "автор по умолчанию — авто-утверждение");
        artifact.Description.Should().Contain(TaskManager.StaffPlanMarkerPrefix);
        artifact.Description.Should().Contain("plan-1:v1", "маркер — ключ идемпотентности в сторе");
    }

    [Fact]
    public void RecordStaffPlan_ВерсияВПервойЗаписиПовторНовымМенеджером()
    {
        // Доработка P2-3 (M-1): ResultVersion=1 — часть ПЕРВОЙ записи артефакта на диск.
        // При SaveDebounceMs=0 Create пишет стор синхронно, поэтому тест НЕ делает Flush
        // старого экземпляра (лишний Flush скрыл бы дефект «версия проставлена после Create»):
        // открывает тот же стор новым TaskManager и повторяет запись — находит тот же ID
        // с версией, без второго артефакта. Первый план без предшественника.
        var epic = MkEpic();
        var artifact = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"));

        using var reopened = new TaskManager(BuildConfig());
        var retry = reopened.RecordStaffPlan(epic.Id, "plan-1", 1, Steps("A"));

        retry.Should().NotBeNull("эпик и артефакт прочитаны из стора новым экземпляром");
        retry!.Id.Should().Be(artifact!.Id, "ключ идемпотентности — маркер, а не экземпляр плана");
        retry.ResultVersion.Should().Be(1, "версия входит в первую запись артефакта, до публикации в сторе");
        retry.StageDecision.Should().BeNull("решение по артефакту ставит S-AP, повтор его не создаёт");
        reopened.GetAll()
            .Where(t => t.FeatureId == epic.Id && t.Role == TaskRoles.Plan
                && t.Description!.Contains(TaskManager.StaffPlanMarkerPrefix, StringComparison.Ordinal))
            .Should().ContainSingle("повтор не создаёт второй артефакт");
    }

    [Fact]
    public void RecordStaffPlan_PlanStepsСовпадаютСоШагами()
    {
        var epic = MkEpic();
        var steps = Steps("B");
        var artifact = _tasks.RecordStaffPlan(epic.Id, "plan-1", 1, steps);

        artifact!.PlanSteps!.Select(s => s.StepRef).Should().Equal(steps.Select(s => s.StepRef),
            "StepRef — id под-задачи плана");
        artifact.PlanSteps!.Select(s => s.Title).Should().Equal(steps.Select(s => s.Title));
    }

    [Fact]
    public void RecordStaffPlan_НетЭпика_ВозвращаетNull()
    {
        // Отказ: эпик не найден — артефакт не записан (вызывающий логирует и возвращает
        // пустую волну; исключение наружу не уходит).
        _tasks.RecordStaffPlan("missing-epic", "plan-1", 1, Steps("A")).Should().BeNull();
        _tasks.GetAll().Should().BeEmpty("отказ не оставляет полузаписанного артефакта");
    }
}