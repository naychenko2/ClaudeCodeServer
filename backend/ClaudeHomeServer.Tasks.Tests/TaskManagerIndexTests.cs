using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// In-memory индекс задач (волна 2, T2). Дифференциальная проверка: после каждой мутации
/// owner/project/status/CompletedAt-выборка индекса совпадает с линейным эталоном — и по
/// элементам, и по порядку. Эталон — линейный скан GetAll() с прежними предикатами: он
/// не зависит от кода индекса, поэтому расхождение — дефект индекса, а не эталона.
/// Проверяются пути СТАВКИ и СМЕНЫ существующего статусного ключа: Create, Update,
/// MarkClaudeStarted (старт), замещение плана (WithdrawPlan), Delete/DeleteByProject —
/// хвост ревью X-1.1. Снятие хвоста мержа прогоняется как путь чтения индекса под своим
/// замком: смены статусного ключа в нём здесь нет (см. комментарий case 5). Операции seeded
/// и воспроизводимые; при падении в сообщении — последние шаги последовательности.
/// </summary>
public class TaskManagerIndexTests : IDisposable
{
    private static readonly string[] Owners = ["u0", "u1", "u2"];
    private static readonly string[] Projects = ["p0", "p1", "p2"];

    private readonly string _dir;
    private readonly TaskManager _sut;
    private readonly List<TaskManager> _created = [];

    public TaskManagerIndexTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "tasks_index_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _sut = NewManager();
    }

    public void Dispose()
    {
        foreach (var m in _created) m.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private TaskManager NewManager()
    {
        var m = new TaskManager(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build());
        _created.Add(m);
        return m;
    }

    // ─── c1: дифференциальный тест по 1000+ операций ───────────────────────────

    [Fact]
    public void Index_1000Operations_EveryQueryMatchesLinearBaseline()
    {
        var rng = new Random(20261130);
        var live = new List<string>(); // id живых записей (кандидаты Update/Delete)
        var log = new List<string>();
        var mgr = _sut;

        // Фичи путей «замещение плана» и «хвост мержа»: эпики создаются один раз и НЕ кладутся
        // в live — должны пережить Delete/DeleteByProject; их цепочки создаются свежими на
        // каждую операцию (идемпотентные пути прогоняются многократно).
        var epicPlan = mgr.Create(null, "u0", new CreateTaskRequest("epic-plan", Id: "ep-plan", Role: TaskRoles.Feature));
        var epicMerge = mgr.Create(null, "u0", new CreateTaskRequest("epic-merge", Id: "ep-merge", Role: TaskRoles.Feature));

        for (var op = 0; op < 1100; op++)
        {
            var kind = op switch
            {
                < 400 => 0,   // Create (в т.ч. сразу Done)
                < 700 => 1,   // Update: статус / complete / reopen
                < 760 => 2,   // Update: переезд проекта и владельца (tenant)
                < 800 => 3,   // MarkClaudeStarted: запуск исполнителя (Todo→InProgress)
                < 830 => 4,   // Замещение плана (WithdrawPlan: старый план → Done)
                < 860 => 5,   // Снятие хвоста мержа (WithdrawMergeTailVerdict: открытый виток → Done)
                < 910 => 6,   // Delete
                < 1010 => 7,  // DeleteByProject
                _ => 8,       // Load (перезапуск поверх диска)
            };
            switch (kind)
            {
                case 0:
                {
                    var owner = Owners[rng.Next(Owners.Length)];
                    var project = rng.Next(4) == 0 ? null : Projects[rng.Next(Projects.Length)];
                    var status = (TaskItemStatus)rng.Next(3);
                    var t = mgr.Create(project, owner, new CreateTaskRequest($"t{op}", Status: status));
                    live.Add(t.Id);
                    log.Add($"#{op} Create {t.Id} owner={owner} project={project} status={status}");
                    break;
                }
                case 1:
                {
                    if (live.Count == 0) continue;
                    var id = live[rng.Next(live.Count)];
                    var req = new UpdateTaskRequest(Status: (TaskItemStatus)rng.Next(3));
                    mgr.Update(id, req);
                    log.Add($"#{op} Update {id} status={req.Status}");
                    break;
                }
                case 2:
                {
                    if (live.Count == 0) continue;
                    var id = live[rng.Next(live.Count)];
                    var toProject = rng.Next(2) == 0;
                    if (toProject)
                    {
                        // Переезд в проект — ключом становится арендатор (тот же путь, что
                        // POST /api/projects/{p}/tasks): Owner и Project меняются за один Update.
                        var project = Projects[rng.Next(Projects.Length)];
                        var tenant = Owners[rng.Next(Owners.Length)];
                        mgr.Update(id, new UpdateTaskRequest(ProjectId: project), tenantOwnerId: tenant);
                        log.Add($"#{op} Move {id} project={project} tenant={tenant}");
                    }
                    else
                    {
                        mgr.Update(id, new UpdateTaskRequest(ProjectId: ""));
                        log.Add($"#{op} Personalize {id}");
                    }
                    break;
                }
                case 3:
                {
                    // Запуск исполнителя: Todo→InProgress через MutateKey (MarkClaudeStarted) —
                    // статусный ключ меняется; для не-Todo запись переход — no-op (тот же фильтр).
                    if (live.Count == 0) continue;
                    var id = live[rng.Next(live.Count)];
                    mgr.MarkClaudeStarted(id, $"sess-{op}", DateTime.UtcNow);
                    log.Add($"#{op} Start {id}");
                    break;
                }
                case 4:
                {
                    // План с тем же ключом шага S1, что у предыдущего: старый план снимается
                    // (WithdrawPlan: →Done, смена статусного ключа), новый вставляется (Todo).
                    var plan = mgr.Create(null, "u0", new CreateTaskRequest(
                        $"plan-{op}", Id: $"pl-{op}", Role: TaskRoles.Plan, FeatureId: epicPlan.Id,
                        PlanSteps: [new PlannedStep { StepRef = "S1", Title = "шаг S1" }]));
                    live.Add(plan.Id);
                    log.Add($"#{op} PlanReplace {plan.Id} feature={epicPlan.Id}");
                    break;
                }
                case 5:
                {
                    // Цепочка с открытым витком: сданный шаг + незакрытое ревью на него. Ключ НЕ
                    // является закрытым хвостом: FeatureStepAccounting требует, чтобы все задачи
                    // цепочки были сданы (allDone), — поэтому снятие не применяется (notApplied).
                    // Смены статусного ключа в этом пути нет: WithdrawMergeTailVerdict закрывает
                    // только не-Done задачи, а их в закрытом хвосте быть не может. Прогоняется сам
                    // путь чтения индекса под _mergeTailLocks параллельно с мутациями (X-1.1).
                    var step = mgr.Create(null, "u0", new CreateTaskRequest(
                        $"step-{op}", Id: $"sm-{op}", Role: TaskRoles.Step, FeatureId: epicMerge.Id,
                        StepRef: $"M{op}", Status: TaskItemStatus.Done));
                    var review = mgr.Create(null, "u0", new CreateTaskRequest(
                        $"review-{op}", Id: $"rv-{op}", Role: TaskRoles.Review, FeatureId: epicMerge.Id,
                        ReviewOf: [step.Id]));
                    live.Add(step.Id);
                    live.Add(review.Id);
                    var res = mgr.WithdrawMergeTail(epicMerge.Id, [$"M{op}"], "u0");
                    log.Add($"#{op} MergeTail M{op} withdrawn={res.Withdrawn.Count} notApplied={res.NotAppliedKeys.Count}");
                    break;
                }
                case 6:
                {
                    if (live.Count == 0) continue;
                    var id = live[rng.Next(live.Count)];
                    if (!mgr.Delete(id)) continue;
                    live.Remove(id);
                    log.Add($"#{op} Delete {id}");
                    break;
                }
                case 7:
                {
                    var p = Projects[rng.Next(Projects.Length)];
                    var removed = mgr.DeleteByProject(p);
                    foreach (var id in removed) live.Remove(id);
                    log.Add($"#{op} DeleteByProject {p} removed={removed.Count}");
                    break;
                }
                case 8:
                {
                    mgr.Flush();
                    log.Add($"#{op} Load");
                    mgr = NewManager();
                    break;
                }
            }
            CheckIndex(mgr, $"после #{op} (kind={kind})", log);
        }
        log.Count.Should().BeGreaterThanOrEqualTo(1000);
    }

    // ─── c2: гонка мутации и чтения ────────────────────────────────────────────

    [Fact]
    public async Task Index_ConcurrentMutationsAndReads_ReaderGetsWholeSnapshotOfOneRevision()
    {
        var ids = new List<string>();
        for (var i = 0; i < 40; i++)
            ids.Add(_sut.Create(i % 2 == 0 ? "p0" : null, Owners[i % Owners.Length], new CreateTaskRequest($"t{i}")).Id);

        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var failures = new List<string>();

        var writers = Enumerable.Range(0, 4).Select(w => Task.Run(() =>
        {
            var rng = new Random(1000 + w);
            while (!stop.IsCancellationRequested)
            {
                var id = ids[rng.Next(ids.Count)];
                _ = rng.Next(2) == 0
                    ? _sut.Update(id, new UpdateTaskRequest(Status: (TaskItemStatus)rng.Next(3)))
                    : _sut.Update(id, new UpdateTaskRequest(ProjectId: rng.Next(2) == 0 ? "" : "p0"));
            }
        })).ToArray();

        var readers = Enumerable.Range(0, 4).Select(_ => Task.Run(() =>
        {
            while (!stop.IsCancellationRequested)
            {
                var snap = _sut.CurrentIndexSnapshot;
                var statusUnion = snap.ByStatus.Values.SelectMany(x => x).ToList();
                if (statusUnion.Count != statusUnion.Distinct(StringComparer.Ordinal).Count())
                {
                    lock (failures) failures.Add($"ревизия {snap.Revision}: id в двух статусных бакетах — снимок оборван на середине свопa");
                    return;
                }
                var ownerUnion = snap.ByOwner.Values.SelectMany(x => x).ToList();
                if (!ownerUnion.OrderBy(x => x, StringComparer.Ordinal).SequenceEqual(
                        statusUnion.OrderBy(x => x, StringComparer.Ordinal)))
                {
                    lock (failures) failures.Add($"ревизия {snap.Revision}: owner- и status-бакеты одного снимка описывают разные наборы");
                    return;
                }
            }
        })).ToArray();

        await Task.WhenAll([.. writers, .. readers]);
        failures.Should().BeEmpty();
    }

    // ─── c2: старый ключ снимается тем же свопом, что ставится новый ───────────

    [Fact]
    public void Index_CompleteAndReopen_OnlyNewKeyRemains()
    {
        var t = _sut.Create("p1", "u1", new CreateTaskRequest("complete"));
        _sut.Update(t.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var snap = _sut.CurrentIndexSnapshot;
        snap.ByStatus[TaskItemStatus.Done].Should().Contain(t.Id);
        snap.ByStatus.ContainsKey(TaskItemStatus.Todo).Should().BeFalse(
            "закрытая задача не должна оставаться под старым ключом статуса");
        snap.DoneByCompletedAt.Should().ContainSingle(e => e.Id == t.Id);

        // Переоткрытие: Done → Todo — Done-ключ (и позиция в DoneByCompletedAt) снят, Todo поставлен.
        _sut.Update(t.Id, new UpdateTaskRequest(Status: TaskItemStatus.Todo));
        snap = _sut.CurrentIndexSnapshot;
        snap.ByStatus[TaskItemStatus.Todo].Should().Contain(t.Id);
        snap.ByStatus.ContainsKey(TaskItemStatus.Done).Should().BeFalse();
        snap.DoneByCompletedAt.Should().BeEmpty();
    }

    [Fact]
    public void Index_ProjectAndOwnerMove_OnlyNewKeyRemains()
    {
        var t = _sut.Create("p1", "u1", new CreateTaskRequest("move"));
        _sut.Update(t.Id, new UpdateTaskRequest(ProjectId: "p2"), tenantOwnerId: "u2");

        var snap = _sut.CurrentIndexSnapshot;
        snap.ByProject["p2"].Should().Contain(t.Id);
        snap.ByProject.ContainsKey("p1").Should().BeFalse("старый проектный ключ не снят");
        snap.ByOwner["u2"].Should().Contain(t.Id);
        snap.ByOwner.ContainsKey("u1").Should().BeFalse("старый owner-ключ не снят");
    }

    // ─── c3: доработка T2 — ключ свопa не вычисляется вне _indexLock ───────────
    // Возврат ревью 0689f432: при гонке Update одной задачи порядок записи ключевых полей
    // и порядок публикаций не совпадали — индекс оставался с ключом ранней мутации при
    // поздних полях записи (бакет [u3] при OwnerId=u2), и само не лечилось до Load.

    [Fact]
    public async Task Index_ConcurrentOwnerMoves_IndexMatchesRecordAfterJoin()
    {
        var id = _sut.Create("p1", "u1", new CreateTaskRequest("hammer")).Id;
        // Шов расширяет окно между мутацией полей и свопом — тот самый промежуток,
        // в который попал пробой ревьюера (в прежнем коде ключ считался до входа в лок).
        // Задержка РАЗНОСРОЧНАЯ: равная всем не ломает порядок входа в лок относительно
        // порядка ключей — рассогласование даёт именно разброс.
        _sut.IndexSwapInterleaveHook = () => Thread.Sleep(Random.Shared.Next(0, 5));

        // Прогон 2 с (хвост ревью X-1.9): при 4 с тест шёл 4,01 с — вплотную к порогу
        // Fast-сторожа (5 с), с машинным разбросом мог его пробить. Окно гонки здесь —
        // не статистика: шов раздвигает промежуток между мутацией полей и свопом до
        // миллисекунд, четыре потока бьют одну запись непрерывно. Замер после сокращения:
        // 2,02 с — двукратный запас до порога.
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        var writers = Enumerable.Range(0, 4).Select(w => Task.Run(() =>
        {
            var rng = new Random(2000 + w);
            while (!stop.IsCancellationRequested)
            {
                if (rng.Next(2) == 0)
                    _ = _sut.Update(id, new UpdateTaskRequest(Status: (TaskItemStatus)rng.Next(3)));
                else
                    _ = _sut.Update(id, new UpdateTaskRequest(ProjectId: "p2"),
                        tenantOwnerId: rng.Next(2) == 0 ? "u2" : "u3");
            }
        })).ToArray();
        await Task.WhenAll(writers);

        var task = _sut.GetAll().Single(t => t.Id == id);
        var snap = _sut.CurrentIndexSnapshot;
        // Индекс после успокоения — по фактическим полям записи: id ровно в одном owner-,
        // project- и status-бакете, и это бакет его владельца/проекта/статуса.
        foreach (var (owner, bucket) in snap.ByOwner)
            bucket.Contains(id).Should().Be(owner == task.OwnerId,
                $"owner-бакет {owner} не соответствует записи (OwnerId={task.OwnerId})");
        foreach (var (project, bucket) in snap.ByProject)
            bucket.Contains(id).Should().Be(project == task.ProjectId,
                $"project-бакет {project} не соответствует записи (ProjectId={task.ProjectId})");
        foreach (var (status, bucket) in snap.ByStatus)
            bucket.Contains(id).Should().Be(status == task.Status,
                $"status-бакет {status} не соответствует записи (Status={task.Status})");
        task.OwnerId.Should().NotBeNull("переезд в проект всегда ставит владельца-арендатора");
        _sut.GetByOwner(task.OwnerId!).Select(t => t.Id).Should().Contain(id);
        foreach (var other in new[] { "u2", "u3" }.Where(o => o != task.OwnerId))
            _sut.GetByOwner(other).Select(t => t.Id).Should().NotContain(id,
                $"GetByOwner({other}) отдаёт задачу, которой этот владелец не владеет");
    }

    [Fact]
    public async Task Index_StaleKeyFromEarlierMove_IsNotPublishedAfterLaterMove()
    {
        var id = _sut.Create("p1", "u1", new CreateTaskRequest("race")).Id;

        using var arrived = new ManualResetEventSlim();
        using var proceed = new ManualResetEventSlim();
        var firstSwap = 0;
        // Первый своп (поток A: переезд с tenant u2) ждёт шва, пока второй переезд (u3)
        // не отработает весь Update целиком. В прежнем коде ключ A уже вычислен до шва
        // (u2) — и после него публикуется, переставляя опубликованный u3: бакет u2 при
        // записи u3. В исправленном коде ключ A берётся из записи под своп-локом (u3) —
        // своп A не находит различия и ничего не переписывает.
        _sut.IndexSwapInterleaveHook = () =>
        {
            if (Interlocked.Exchange(ref firstSwap, 1) == 0)
            {
                arrived.Set();
                if (!proceed.Wait(TimeSpan.FromSeconds(10)))
                    throw new TimeoutException("переезд u3 не дошёл до индекса");
            }
        };

        var a = Task.Run(() => _sut.Update(id, new UpdateTaskRequest(ProjectId: "p2"), tenantOwnerId: "u2"));
        arrived.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("поток u2 не дошёл до свопa индекса");
        _sut.Update(id, new UpdateTaskRequest(ProjectId: "p2"), tenantOwnerId: "u3");
        proceed.Set();
        await Task.WhenAny(a, Task.Delay(TimeSpan.FromSeconds(10)));
        a.IsCompleted.Should().BeTrue("поток u2 не закончил Update");
        if (a.IsFaulted) throw a.Exception!;

        var task = _sut.GetAll().Single(t => t.Id == id);
        task.OwnerId.Should().Be("u3", "поздняя запись поля — u3");
        var snap = _sut.CurrentIndexSnapshot;
        snap.ByOwner.TryGetValue("u3", out var held).Should().BeTrue(
            "индекс не держит id под владельцем записи: " + string.Join(",", snap.ByOwner.Keys));
        foreach (var (owner, bucket) in snap.ByOwner)
            (owner == "u3" || !bucket.Contains(id)).Should().BeTrue(
                $"id остался в чужом owner-бакете {owner}");
        _sut.GetByOwner("u2").Select(t => t.Id).Should().NotContain(id,
            "GetByOwner чужого владельца отдаёт задачу");
    }

    // ─── Load + MigrateOrders: индекс после загрузки легаси-стора ───────────────

    [Fact]
    public void Index_AfterLoadWithMigrateOrders_MatchesLinearBaseline()
    {
        // Легаси-стор: записи с Order == 0 — при Load идёт MigrateOrders (ключей не меняет).
        var legacy = new[]
        {
            new TaskItem { Id = "a1", OwnerId = "u1", ProjectId = "p1", Title = "a1", Order = 0 },
            new TaskItem
            {
                Id = "a2", OwnerId = "u1", Title = "a2", Order = 0,
                Status = TaskItemStatus.Done, CompletedAt = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc),
            },
            new TaskItem { Id = "a3", OwnerId = "u2", ProjectId = "p1", Title = "a3", Order = 0, Status = TaskItemStatus.InProgress },
        };
        File.WriteAllText(Path.Combine(_dir, "tasks.json"), JsonSerializer.Serialize(legacy));
        var mgr = NewManager(); // Load → union + MigrateOrders

        CheckIndex(mgr, "после Load+MigrateOrders", []);
        mgr.GetAll().Should().OnlyContain(t => t.Order > 0, "миграция Order не выполнена");
    }

    // ─── Эталон ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Инвариант снимка против линейного эталона: каждая запись ровно в одном статусном
    /// бакете; owner/project-бакеты равны линейному фильтру (по id); DoneByCompletedAt —
    /// линейная выборка Done с тем же порядком; GetByOwner/GetByProject через индекс дают
    /// те же id и тот же порядок, что прежняя сортировка.
    /// </summary>
    private static void CheckIndex(TaskManager mgr, string where, IReadOnlyList<string> log)
    {
        var all = mgr.GetAll();
        var snap = mgr.CurrentIndexSnapshot;
        var ctx = string.Join("\n", log.TakeLast(8));

        var statusUnion = snap.ByStatus.Values.SelectMany(x => x).ToList();
        statusUnion.Should().OnlyHaveUniqueItems($"{where}: id в двух статусных бакетах (старый ключ не снят)\n{ctx}");
        statusUnion.OrderBy(x => x, StringComparer.Ordinal)
            .Should().Equal(all.Select(t => t.Id).OrderBy(x => x, StringComparer.Ordinal),
                $"{where}: статусный индекс не покрывает корпус\n{ctx}");

        foreach (var owner in Owners)
            ExpectIds(snap.ByOwner.GetValueOrDefault(owner) ?? [],
                all.Where(t => t.OwnerId == owner).Select(t => t.Id), $"{where}: owner={owner}\n{ctx}");
        foreach (var project in Projects)
            ExpectIds(snap.ByProject.GetValueOrDefault(project) ?? [],
                all.Where(t => t.ProjectId == project).Select(t => t.Id), $"{where}: project={project}\n{ctx}");
        foreach (var status in new[] { TaskItemStatus.Todo, TaskItemStatus.InProgress, TaskItemStatus.Done })
            ExpectIds(snap.ByStatus.GetValueOrDefault(status) ?? [],
                all.Where(t => t.Status == status).Select(t => t.Id), $"{where}: status={status}\n{ctx}");

        var expectedDone = all.Where(t => t.Status == TaskItemStatus.Done)
            .Select(t => (t.CompletedAt, t.Id)).ToList();
        expectedDone.Sort(CompareDone);
        snap.DoneByCompletedAt.Should().Equal(expectedDone, $"{where}: DoneByCompletedAt\n{ctx}");

        // Выборка через индекс = прежняя выборка: те же id и тот же порядок.
        foreach (var owner in Owners)
            mgr.GetByOwner(owner).Select(t => t.Id).Should()
                .Equal(LinearOrder(all, t => t.OwnerId == owner), $"{where}: GetByOwner({owner})\n{ctx}");
        foreach (var project in Projects)
            mgr.GetByProject(project).Select(t => t.Id).Should()
                .Equal(LinearOrder(all, t => t.ProjectId == project), $"{where}: GetByProject({project})\n{ctx}");
    }

    private static void ExpectIds(string[] actual, IEnumerable<string> expected, string because) =>
        actual.Should().Equal(expected.OrderBy(x => x, StringComparer.Ordinal), because);

    private static IEnumerable<string> LinearOrder(IEnumerable<TaskItem> all, Func<TaskItem, bool> pred) =>
        all.Where(pred).OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ThenBy(t => t.Id).Select(t => t.Id);

    // Порядок Done-списка эталона — тот же, что обещан индексом: null CompletedAt первым
    // (закрытая до появления CompletedAt старше любого окна), затем по времени, при равных — по id.
    private static int CompareDone((DateTime? At, string Id) x, (DateTime? At, string Id) y)
    {
        if (x.At != y.At)
        {
            if (x.At is null) return -1;
            if (y.At is null) return 1;
            return x.At.Value.CompareTo(y.At.Value);
        }
        return string.CompareOrdinal(x.Id, y.Id);
    }
}
