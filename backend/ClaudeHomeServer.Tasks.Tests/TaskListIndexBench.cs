using System.Diagnostics;
using Xunit.Abstractions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Tests.Services;

// Измерительный прибор волны 2: сколько стоит формулировка списка задач владельца.
// Три формулировки одного и того же выбора:
//   A — индекс (HEAD T2): OwnerTasks + порядок DueDate → CreatedAt → Id;
//   B — линейный проход с тем же tiebreaker по Id;
//   C — прежняя формулировка (064517fe6): линейный проход без tiebreaker.
// A−C — полная цена HEAD-формулировки, B−C — цена tiebreaker'а, A−B — цена
// индексного прохода. Замер попарный (вызовы идут чередуясь), как в методике
// волны 2: медиана по 101 паре.
//
// Корпус: реальный стор замера (16 121 задача) — путь задаётся переменной
// CPW2_BENCH_DIR; при её отсутствии берётся каталог корпуса машины замера, а
// если и его нет — синтетический корпус того же размера (в CI внешнего стора
// нет, и прибор всё равно должен работать). Числа пишутся в файл рядом с
// выводом теста: вывод xunit в лог раннера не попадает.
//
// Прибор НЕ проверяет времени (тайминги на загруженной машине нестабильны) —
// он проверяет, что все три формулировки дают ОДИН И ТОТ ЖЕ набор и что
// порядок детерминирован. Величины — в файле результата.

public class TaskListIndexBench : IDisposable
{
    private const int Reps = 101;
    private const int SyntheticCount = 16_121;
    private const string DefaultCorpusDir = "/home/an/cpw2-head/data-headmaster";

    private readonly string _dir;
    private readonly TaskManager _sut;
    private readonly string _owner;
    private readonly ITestOutputHelper _out;
    private readonly bool _realCorpus;

    public TaskListIndexBench(ITestOutputHelper out1)
    {
        _out = out1;
        _dir = Path.Combine(Path.GetTempPath(), "tasks_bench_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);

        var corpus = Environment.GetEnvironmentVariable("CPW2_BENCH_DIR");
        if (string.IsNullOrWhiteSpace(corpus)) corpus = DefaultCorpusDir;
        _realCorpus = Directory.Exists(corpus) &&
            Directory.GetFiles(corpus, "tasks*.json").Length > 0;
        if (_realCorpus)
        {
            // Реальный корпус копируем к себе: флеши стенда не должны трогать оригинал.
            foreach (var f in Directory.GetFiles(corpus, "tasks*.json"))
                File.Copy(f, Path.Combine(_dir, Path.GetFileName(f)));
        }
        else
        {
            WriteSyntheticCorpus();
        }

        _sut = new TaskManager(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build());
        // В реальном корпусе владелец — его id; берём первого владельца из загруженного стора.
        _owner = _sut.GetAll().Select(t => t.OwnerId).OfType<string>().FirstOrDefault() ?? "u0";
    }

    public void Dispose()
    {
        _sut.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    [Fact]
    [Trait("Category", "Slow")]
    public void Bench_GetByOwner_Formulations()
    {
        for (var i = 0; i < 30; i++) { Use(A()); Use(B()); Use(C()); }
        GC.Collect();
        GC.WaitForPendingFinalizers();

        var a = new double[Reps];
        var b = new double[Reps];
        var c = new double[Reps];
        var sw = new Stopwatch();
        for (var i = 0; i < Reps; i++)
        {
            sw.Restart(); var r1 = A(); a[i] = sw.Elapsed.TotalMilliseconds; Use(r1);
            sw.Restart(); var r2 = B(); b[i] = sw.Elapsed.TotalMilliseconds; Use(r2);
            sw.Restart(); var r3 = C(); c[i] = sw.Elapsed.TotalMilliseconds; Use(r3);
        }
        Array.Sort(a); Array.Sort(b); Array.Sort(c);
        var line = $"loaded={_sut.GetAll().Count} corpus={( _realCorpus ? "реальный" : "синтетический")} | " +
            $"A индекс med {a[Reps / 2]:F2} | B линейная+tb med {b[Reps / 2]:F2} | C линейная без tb med {c[Reps / 2]:F2} | " +
            $"B−C med {Median(Pair(b, c)):F2} | A−C med {Median(Pair(a, c)):F2}";
        _out.WriteLine(line);
        // Вывод xunit в console.log от раннера не виден — дублируем в файл, чтобы прочитать результат прогона.
        File.WriteAllText(Path.Combine(Path.GetTempPath(), "tasks_bench_result.txt"), line);

        // Набор задач у всех трёх формулировок один и тот же (порядок различается:
        // у C нет tiebreaker'а, поэтому сравниваем множества, а не последовательности).
        var setA = A().Select(t => t.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();
        var setB = B().Select(t => t.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();
        var setC = C().Select(t => t.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();
        setB.Should().Equal(setA, "линейный проход с tiebreaker даёт тот же набор, что индекс");
        setC.Should().Equal(setA, "прежняя формулировка даёт тот же набор, что индекс");

        // Порядок A детерминирован (иначе tiebreaker не нужен).
        var idsA = A().Select(t => t.Id).ToArray();
        A().Select(t => t.Id).Should().Equal(idsA, "порядок формулировки A детерминирован");
        B().Select(t => t.Id).Should().Equal(idsA, "порядок формулировки B совпадает с A");
    }

    private static double[] Pair(double[] x, double[] y)
    {
        var d = new double[x.Length];
        for (var i = 0; i < x.Length; i++) d[i] = x[i] - y[i];
        Array.Sort(d);
        return d;
    }

    private static double Median(double[] d) => d[d.Length / 2];

    // A: текущий HEAD-путь — индекс (OwnerTasks) плюс порядок с tiebreaker.
    private List<TaskItem> A() =>
        CallPrivate("OwnerTasks", _owner)
            .OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ThenBy(t => t.Id).ToList();

    // B: линейный проход с тем же tiebreaker (как в бисект-сборке стенда).
    private List<TaskItem> B() =>
        _sut.GetAll().Where(t => t.OwnerId == _owner)
            .OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ThenBy(t => t.Id).ToList();

    // C: прежняя формулировка (064517fe6) — линейный проход без tiebreaker.
    private List<TaskItem> C() =>
        _sut.GetAll().Where(t => t.OwnerId == _owner)
            .OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ToList();

    private List<TaskItem> CallPrivate(string name, string arg)
    {
        var m = typeof(TaskManager).GetMethod(name, System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        return (List<TaskItem>)m.Invoke(_sut, [arg])!;
    }

    private static void Use(IReadOnlyCollection<TaskItem> xs) => GC.KeepAlive(xs.Count);

    private void WriteSyntheticCorpus()
    {
        var baseUtc = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var items = new List<TaskItem>(SyntheticCount);
        for (var i = 0; i < SyntheticCount; i++)
        {
            items.Add(new TaskItem
            {
                Id = $"task-{i:D6}",
                OwnerId = "u0",
                Title = $"Задача {i}",
                Description = new string('о', 200),
                Status = i % 4 == 0 ? TaskItemStatus.Done : i % 4 == 1 ? TaskItemStatus.InProgress : TaskItemStatus.Todo,
                CreatedAt = baseUtc.AddMinutes(i),
                UpdatedAt = baseUtc.AddMinutes(i),
                CompletedAt = i % 4 == 0 ? baseUtc.AddMinutes(i + 1) : null,
                Order = (i + 1) * 1000.0,
            });
        }
        File.WriteAllText(Path.Combine(_dir, "tasks.json"), System.Text.Json.JsonSerializer.Serialize(items));
    }
}
