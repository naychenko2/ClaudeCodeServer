using ClaudeHomeServer.Services.TestRuns;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.TestRuns;

/// <summary>
/// BuildFingerprintStore: покрытие урезанного slnx (только свои проекты — affected.slnx
/// предгейта не покрывает проекты вне затронутого), параллельная регистрация разных
/// деревьев (записи по разным ключам не теряются) и несовпадение отпечатка, если файл
/// изменён после его снятия.
/// </summary>
public class BuildFingerprintStoreTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "ccs-fingerprint-" + Guid.NewGuid().ToString("N"));

    public BuildFingerprintStoreTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        try { Directory.Delete(_root, recursive: true); } catch { /* занят */ }
        GC.SuppressFinalize(this);
    }

    private string Tree(string name)
    {
        var path = Path.Combine(_root, name);
        Directory.CreateDirectory(path);
        return path;
    }

    // affected.slnx в дереве: пути проектов — относительно его каталога (.cc-attachments/pregate/)
    private void AffectedSolution(string tree, params string[] projects)
    {
        var dir = Path.Combine(tree, ".cc-attachments", "pregate");
        Directory.CreateDirectory(dir);
        var items = string.Concat(projects.Select(p => $"<Project Path=\"../../{p}\" />"));
        File.WriteAllText(Path.Combine(dir, "affected.slnx"), $"<Solution>{items}</Solution>");
    }

    [Fact]
    public void Covers_УрезанныйSlnx_ПокрываетТолькоСвоиПроекты()
    {
        var tree = Tree("t1");
        AffectedSolution(tree, "backend/A/A.csproj");
        var store = new BuildFingerprintStore();
        store.Remember(tree, ".cc-attachments/pregate/affected.slnx", "fp");

        store.Covers(tree, "backend/A", "fp").Should().NotBeNull("проект есть в affected.slnx");
        store.Covers(tree, "backend/B", "fp").Should().BeNull("проекта нет в affected.slnx — он соберётся");
        store.Covers(tree, "backend/A", "другой").Should().BeNull("отпечаток не совпал");
    }

    [Fact]
    public async Task Remember_ПараллельныеДеревья_ЗаписиНеТеряются()
    {
        var store = new BuildFingerprintStore();
        const int trees = 8, rounds = 50;
        var paths = Enumerable.Range(0, trees).Select(i => Tree("tree" + i)).ToArray();
        // Все потоки стартуют запись одновременно (барьер), иначе тест всего лишь последовательный
        var go = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var work = paths.Select((tree, i) => Task.Run(() =>
        {
            go.Task.Wait();
            for (var r = 0; r < rounds; r++)
                store.Remember(tree, "backend/X", $"fp-{i}-{r}");
        })).ToArray();
        go.SetResult();
        await Task.WhenAll(work);

        for (var i = 0; i < trees; i++)
            store.Covers(paths[i], "backend/X", $"fp-{i}-{rounds - 1}")
                .Should().NotBeNull($"дерево {i}: последняя запись видна");
    }

    [Fact]
    public void Covers_ПравкаПослеСнятияОтпечатка_НеПокрывает()
    {
        var tree = Tree("t2");
        var file = Path.Combine(tree, "backend", "A", "A.cs");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, "class A {}");
        var old = BuildFingerprint.Compute(tree);
        File.SetLastWriteTimeUtc(file, DateTime.UtcNow.AddHours(1));
        var store = new BuildFingerprintStore();
        // Регистрация со старым отпечатком (снятым до правки)
        store.Remember(tree, "backend/A", old);

        store.Covers(tree, "backend/A", BuildFingerprint.Compute(tree))
            .Should().BeNull("файл изменён после снятия отпечатка — сборка нужна");
    }
}