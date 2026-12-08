using System.Text.RegularExpressions;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Сторож категории Invariant (В2-E). Категория — набор дешёвых общих сторожей (границы
/// подсистем, состав tools/list, SafePath, изоляция владельцев), который проверка предгейта
/// «инварианты» гоняет ВСЕГДА (WhenChanged пусто), пока сужение «быстрых тестов» до
/// затронутого проектов (В2-C) снимало бы их с каждой правки. Два правила:
/// 1. каждый класс фиксированного списка ниже помечен <c>[Trait("Category", "Invariant")]</c>
///    (xUnit v2 не наследует трейты класса — метка нужна на самом классе);
/// 2. класс с <c>Category=Host</c> или <c>Category=Slow</c> трейт Invariant не носит: набор
///    инвариантов обязан оставаться дешёвым (≤ 5 с на класс, ≤ 60 с целиком, без хоста).
///
/// Скан — по МЕТАДАННЫМ собранных сборок всех тестовых проектов решения (включая сам
/// Guards.Tests), по образцу <see cref="HostCategoryGuardTests"/>: сборки в процесс не
/// грузятся, IL не разбираются — читаются только атрибуты Trait. Сборки нет — красный с
/// просьбой собрать решение: молча пропущенный проект был бы вакуумным проходом.
/// Основные проверки помечены Slow: скан сборок решения — работа, а не ожидание
/// (то же правило, что у HostCategoryGuardTests).
/// </summary>
public class InvariantCategoryGuardTests
{
    // Фиксированный список категории Invariant (В2-E, п.1). Класс вне Guards.Tests —
    // PersonaZoneGuardTests (Personas.Tests): единственный читатель frontend/src в своём
    // проекте, карта tests-affected.sh гоняет Personas.Tests по правкам фронта из-за него.
    private static readonly string[] InvariantClasses =
    [
        "SubsystemBoundaryTests",
        "SubsystemBoundaryCoverageTests",
        "IlBoundaryRegressionTests",
        "McpToolsetStabilityTests",
        "CiNoWarnGuardTests",
        "CorePackageReferenceGuardTests",
        "SafePathTests",
        "PersonaZoneGuardTests",
    ];

    // Копии по простой ссылке: одно имя может жить в нескольких собранных сборках —
    // устаревшая dll проекта, из которой класс уже перенесён (сборка проекта не пересобирает
    // соседей). Имя считается помеченным, если трейт есть хотя бы у одной копии.
    private static readonly Lazy<Dictionary<string, List<(bool Invariant, bool Host, bool Slow)>>> Scan =
        new(() =>
        {
            var result = new Dictionary<string, List<(bool, bool, bool)>>(StringComparer.Ordinal);
            foreach (var dll in TestAssemblies())
            {
                using var asm = new HostScan.Asm(dll);
                foreach (var t in asm.Types().Where(t => t.IsTestClass))
                {
                    // Простое имя: в сборках классы тестов топлевельные
                    var simple = t.Name[(t.Name.LastIndexOf('.') + 1)..];
                    if (!result.TryGetValue(simple, out var copies))
                        result[simple] = copies = [];
                    copies.Add((t.HasCategory("Invariant"), t.HasCategory("Host"), t.HasCategory("Slow")));
                }
            }
            return result;
        });

    [Fact]
    [Trait("Category", "Slow")]
    public void КлассыКатегорииInvariant_ПомеченыТрейтомИНеСмешиваютHostИSlow()
    {
        var classes = Scan.Value;

        // Не вакуумный: каждый класс фиксированного списка найден в собранных сборках
        var notFound = InvariantClasses.Where(n => !classes.ContainsKey(n)).ToList();
        Assert.True(notFound.Count == 0,
            $"Классы категории Invariant не найдены в собранных тест-сборках решения: {string.Join(", ", notFound.Order(StringComparer.Ordinal))} "
            + "— собери решение (dotnet build backend/ClaudeHomeServer.slnx): без сборок сторож прошёл бы вакуумно");

        // Правило 1: трейт стоит (хотя бы у одной копии имени)
        var missing = InvariantClasses.Where(n => !classes[n].Any(c => c.Invariant)).ToList();
        Assert.True(missing.Count == 0,
            $"Классы без [Trait(\"Category\", \"Invariant\")] — они выпали бы из проверки предгейта «инварианты» "
            + $"(WhenChanged пусто) и из набора Fast не исключались бы как Host/Slow: {string.Join(", ", missing.Order(StringComparer.Ordinal))}");

        // Правило 2: Invariant несовместим с Host/Slow — набор инвариантов обязан оставаться дешёвым.
        // Связка проверяется по каждой копии: живая копия со связкой красная, даже если
        // у соседа по имени (устаревшая dll) трейта нет.
        var mixed = classes.Where(kv => kv.Value.Any(c => c.Invariant && (c.Host || c.Slow)))
            .Select(kv => kv.Key).ToList();
        Assert.True(mixed.Count == 0,
            $"Классы с Invariant вместе с Host/Slow утяжеляют набор инвариантов предгейта (≤ 60 с, без хоста): "
            + $"{string.Join(", ", mixed.Order(StringComparer.Ordinal))} — сними Invariant или перенеси класс из категории");
    }

    // Перечисление тест-сборок — как HostCategoryGuardTests.TestAssemblies(), но С Guards.Tests:
    // фиксированный список категории живёт в том числе в собственной сборке
    private static IEnumerable<string> TestAssemblies()
    {
        var own = new DirectoryInfo(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
        var tfm = own.Name;
        var config = own.Parent!.Name;
        var slnx = File.ReadAllText(Path.Combine(FindBackend(), "ClaudeHomeServer.slnx"));
        var projects = Regex.Matches(slnx, "Path=\"([^\"]+\\.Tests)/[^\"]+\\.csproj\"").Select(m => m.Groups[1].Value).ToList();
        projects.Should().NotBeEmpty();
        foreach (var project in projects)
        {
            var name = Path.GetFileName(project);
            var dll = Path.Combine(FindBackend(), project, "bin", config, tfm, name + ".dll");
            File.Exists(dll).Should().BeTrue($"нет сборки {dll}: собери решение (dotnet build backend/ClaudeHomeServer.slnx) — "
                + "без неё сторож прошёл бы проект вакуумно");
            yield return dll;
        }
    }

    private static string FindBackend()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
            if (File.Exists(Path.Combine(dir.FullName, "ClaudeHomeServer.slnx"))) return dir.FullName;
        throw new InvalidOperationException("не найден backend/ClaudeHomeServer.slnx выше " + AppContext.BaseDirectory);
    }
}