using ClaudeHomeServer.Services.Composition;
using FluentAssertions;
using Xunit.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Регрессионный тест: после включения IL-скана в сторожах (задача <c>8beee75e</c>,
/// волна 1) IL-скан ОБЯЗАН находить 7 известных швов, которые прежние рефлексионные
/// сторожа не видели. Без этого теста свежее изменение логики обхода тел методов
/// или вложенных типов могло бы пройти молча — сторож выглядел бы работающим,
/// но фактически стал декоративным (3 из 7 швов живут во вложенных типах:
/// async-state-машинах <c>Foo+&lt;BarAsync&gt;d__12</c>, замыканиях
/// <c>Foo+&lt;&gt;c__DisplayClass3_0</c>).
///
/// Полная разведка и таблица «шв → где нашлось» — в
/// <c>docs/research/il-boundary-scan-2026-09.md</c> §«Вердикт по слепым пятнам».
/// </summary>
[Trait("Category", "Invariant")]
public class IlBoundaryRegressionTests
{
    private readonly ITestOutputHelper _out;

    // Форс-загрузка сборок вынесенных вертикалей: .NET 5+ лодит сборку по первому
    // использованию типа, а не из каталога. Без явного typeof() AppDomain.GetAssemblies()
    // не видит сборку, если ни один тип из неё не вызывался в этом процессе.
    static IlBoundaryRegressionTests()
    {
        // Main (ClaudeHomeServer.dll): тест ищет DeployAgentLockAdapter (Services.Composition.Deploy)
        // в Main. В монолите Main грузился побочно (746 файлов); в Guards.Tests — только если
        // какой-то тип Main вызван. xunit гоняет классы параллельно, поэтому форс-загружаем Main
        // явно — иначе прогон, где этот класс стартовал раньше SubsystemBoundaryTests, не видит
        // тип и ложно краснеет.
        _ = typeof(ClaudeHomeServer.Services.Composition.Deploy.DeployAgentLockAdapter).Assembly;
        _ = typeof(ClaudeHomeServer.Services.Execution.DockerProcessRunner).Assembly;
        _ = typeof(ClaudeHomeServer.Services.Deploy.DeployService).Assembly;
        // Files — отдельная сборка (ADR-016, задача 4.1): форс-загрузка нужна, чтобы
        // сторож видел FileService и проверял границы вертикали по Files.dll.
        _ = typeof(ClaudeHomeServer.Services.Files.FileService).Assembly;
        // TestRuns — отдельная сборка (движок run_tests): IL-скан обязан видеть её типы.
        _ = typeof(ClaudeHomeServer.Services.TestRuns.TestRunsSubsystem).Assembly;
        // AudioEditor — динамический модуль «Звук» (ADR-021): Main на него не ссылается,
        // без форс-загрузки сторож прошёл бы по нему вакуумно.
        _ = typeof(ClaudeHomeServer.Services.AudioEditor.AudioEditorSubsystem).Assembly;
        // VideoEditor — динамический модуль «Видео» (ADR-022): Main на него не ссылается,
        // без форс-загрузки сторож прошёл бы по нему вакуумно.
        _ = typeof(ClaudeHomeServer.Services.VideoEditor.VideoEditorSubsystem).Assembly;
    }

    public IlBoundaryRegressionTests(ITestOutputHelper output) => _out = output;

    private static Type? Find(IEnumerable<System.Reflection.Assembly> asms, string full) =>
        asms.Select(a => a.GetType(full, false)).FirstOrDefault(t => t is not null);

    [Fact]
    public void IlScan_ВидитВсеСемьИзвестныхШвов()
    {
        var asms = AppDomain.CurrentDomain.GetAssemblies()
            .Where(a => a.GetName().Name is { } n
                && (n == "ClaudeHomeServer" || n.StartsWith("ClaudeHomeServer.", StringComparison.Ordinal))
                && !n.EndsWith(".Tests", StringComparison.Ordinal))
            .ToList();

        // 6 известных швов из CLAUDE.md «Известное ограничение», которые раньше
        // объявлялись «вслепую, для будущего IL-скана». Теперь это живой гейт.
        // После Этапа 5, Ф4 «шов вещания» extension-метод TaskHubExtensions.BroadcastTaskChangedAsync
        // удалён (все потребители переехали на ISessionBroadcaster), case
        // «Tasks → Hubs.TaskHubExtensions» снят — соответствующая статическая ссылка
        // больше не существует.
        var checks = new (string Label, string SourceType, string Needle)[]
        {
            ("DeployHost → IGitRepoChecker", "ClaudeHomeServer.Services.Deploy.DeployHost", "ClaudeHomeServer.Services.Composition.IGitRepoChecker"),
            ("DeployAgentLockAdapter → Backup.InstanceLock", "ClaudeHomeServer.Services.Composition.Deploy.DeployAgentLockAdapter", "ClaudeHomeServer.Services.Backup.InstanceLock"),
            ("ReaderService → SsrfGuard", "ClaudeHomeServer.Services.Reader.ReaderService", "ClaudeHomeServer.Services.SsrfGuard"),
            // Этап 5, волна 3: прежняя проба этой строки — `Memory → SessionSummaryService` —
            // умерла вместе со швом: чистая функция сборки транскрипта переехала из корня
            // `Services/` в спину (`Services.SessionTranscript`), потому что после выноса
            // Memory в отдельную сборку обращение к Main не собиралось вовсе. Проба
            // проверяет ВИДИМОСТЬ IL-скана, а не политику границ, поэтому цель в Core
            // годится ровно так же: форма та же — статический вызов из тела метода того же
            // исходного типа, и подмена обхода тел по-прежнему красит тест.
            ("Memory → SessionTranscript", "ClaudeHomeServer.Services.Memory.PersonaMemoryAutolearnService", "ClaudeHomeServer.Services.SessionTranscript"),
            ("Execution → TranscriptRoots", "ClaudeHomeServer.Services.Execution.DockerProcessRunner", "ClaudeHomeServer.Services.TranscriptRoots"),
            ("Llm → SpecialtyCatalog", "ClaudeHomeServer.Services.Llm.SpecialtySettingsStore", "ClaudeHomeServer.Services.SpecialtyCatalog"),
        };

        var missed = new List<string>();
        foreach (var (label, typeName, needle) in checks)
        {
            var t = Find(asms, typeName);
            if (t is null) { missed.Add($"{label}: тип {typeName} не найден"); continue; }

            // Единый сбор (CollectAllReferencedTypes) — тот же вызов, что и в
            // Theory-сторожах: если обход nested-типов в нём сломать, тест станет
            // красным. 3 из 7 швов живут во вложенных async-state-машинах и замыканиях.
            var referenced = BoundaryIlScanner.CollectAllReferencedTypes(t)
                .Where(r => r.FullName == needle || (r.FullName?.StartsWith(needle + "+", StringComparison.Ordinal) ?? false))
                .Select(r => r.Name)
                .Distinct().ToList();

            if (referenced.Count == 0)
            {
                missed.Add($"{label}: IL-скан НЕ видит");
                continue;
            }
            _out.WriteLine($"{label}: ВИДИТ — {string.Join(", ", referenced.Take(3))}");
        }

        Assert.True(missed.Count == 0,
            "IL-скан должен видеть все 7 известных швов. Без этого теста сторож " +
            "может стать декоративным при изменении логики обхода тел/вложенных типов. " +
            "Не найдено: " + string.Join("; ", missed));
    }

    // Пробы ссылок, которых нет в IL тел методов: поле, ни разу не тронутое в коде,
    // и параметр конструктора, который тело не использует. До скана сигнатур сторож
    // пропускал такую ссылку на чужую вертикаль молча (дефект 86a0d03e).
#pragma warning disable CS0169 // поле намеренно не используется — в этом и суть пробы
    private sealed class FieldOnlyProbe
    {
        private IGitRepoChecker? _checker;
    }

    private sealed class GenericFieldOnlyProbe
    {
        private List<Dictionary<string, IGitRepoChecker>>? _checkers;
    }
#pragma warning restore CS0169

    private sealed class CtorParameterOnlyProbe
    {
        public CtorParameterOnlyProbe(IGitRepoChecker checker) { }
    }

    [Theory]
    [InlineData(typeof(FieldOnlyProbe))]
    [InlineData(typeof(GenericFieldOnlyProbe))]
    [InlineData(typeof(CtorParameterOnlyProbe))]
    public void Scan_ВидитСсылкуВнеТелМетодов(Type probe)
    {
        BoundaryIlScanner.CollectAllReferencedTypes(probe)
            .Should().Contain(typeof(IGitRepoChecker),
                $"ссылка из {probe.Name} живёт только в метаданных (поле/параметр конструктора), " +
                "и сторож границ обязан её видеть");
    }

    // === Константа enum в теле метода (задача fada2814) ===
    // Обращение к константе enum не оставляет в IL метадата-токена: оно компилируется
    // в ldc.i4 <число> (проверено дампом тел), и прежний обход опкодов его не видел.
    // Значит допуск на такой тип в allow-list сторожа не защищён ничем: снял строку —
    // прогон зелёный. Это ровно та дыра, из-за которой запись
    // «ClaudeHomeServer.Services.Sessions.PendingKind» держалась как описание ребра.
    // Формы ниже — те, что дал дамп реальных тел (аргумент в конце списка, внутри
    // try/catch, внутри лямбды — её тело живёт в nested-типе), плюс «аргумент перед
    // вычисляемым»: её в дампе не было, она закрыта на модели стека.
    private enum ProbeKind { Agent = 0, User = 1, Report = 2 }

    private static class ProbeSink
    {
        public static void Take(int x, ProbeKind kind) { }
        public static void TakeAfter(ProbeKind kind, string s) { }
        public static void Opt(int x, ProbeKind kind = ProbeKind.Agent) { }
    }

    private sealed class EnumConstInBodyProbe
    {
        public void LastArg(int x) => ProbeSink.Take(x, ProbeKind.Report);
        public void BeforeComputedArg(int x) => ProbeSink.TakeAfter(ProbeKind.Report, x.ToString());
        public void InsideTry(int x) { try { ProbeSink.Take(x, ProbeKind.Report); } catch { } }
        public void InLambda(int x) { Action a = () => ProbeSink.Take(x, ProbeKind.Report); a(); }
    }

    private sealed class EnumConstDefaultProbe
    {
        public void DefaultNotPassed(int x) => ProbeSink.Opt(x);
    }

    [Fact]
    public void Scan_НеСчитаетРебромПодставленноеЗначениеПоУмолчанию()
    {
        // default optional-параметра компилятор печёт той же константой на месте вызова
        // (ldc.i4 0 вместо PendingKind.Agent). В исходниках обращения к типу нет —
        // иначе каждая ленивая запись о необязательном параметре стала бы допуском.
        BoundaryIlScanner.CollectAllReferencedTypes(typeof(EnumConstDefaultProbe))
            .Should().NotContain(typeof(ProbeKind),
                "аргумент не назван в исходниках — это не ребро root→ядро");
    }

    // === Закреплённые пределы сканера (хвосты R-IL-СКАН) ===
    // Тесты ниже фиксируют ТЕКУЩЕЕ поведение: упадут, если правка сканера изменит
    // видимость этих форм. Менять их — только осознанным решением, не «заодно».

    private sealed class PureCastProbe
    {
        public bool Compare(int i) => (ProbeKind)i == ProbeKind.Report;    }

    private sealed class ZeroLiteralProbe
    {
        private const int Zero = 0;
        public void Literal(int x) => ProbeSink.Take(x, 0);
        public void ConstInt(int x) => ProbeSink.Take(x, Zero);
    }

    private sealed class ExplicitDefaultProbe
    {
        public void SameAsDefault(int x) => ProbeSink.Opt(x, ProbeKind.Agent);
    }

    private sealed class DifferentFromDefaultProbe
    {
        public void Other(int x) => ProbeSink.Opt(x, ProbeKind.Report);
    }

    [Fact]
    public void Scan_НеВидитЧистыйCastСоСравнением_ИзвестныйПредел()
    {
        // Значение приходит из int, локальной переменной ProbeKind нет, сигнатура тип не
        // называет: в сборке нет ни одного следа типа. Дыра названа в доке WalkBody;
        // красный тест = сканер стал видеть эту форму — это решение, а не побочный эффект.
        BoundaryIlScanner.CollectAllReferencedTypes(typeof(PureCastProbe))
            .Should().NotContain(typeof(ProbeKind),
                "чистый cast enum не оставляет типа в IL — известный предел сканера");
    }

    [Fact]
    public void Scan_НулевойЛитералВПозицииEnum_ЛожноеРебро_ИзвестныйПредел()
    {
        // ldc.i4 0 для литерала 0 и для Kind.Agent одинаков — отделить нельзя.
        BoundaryIlScanner.CollectAllReferencedTypes(typeof(ZeroLiteralProbe))
            .Should().Contain(typeof(ProbeKind),
                "литерал 0 неотличим от названного enum — ложное ребро, закреплено как предел");
    }

    [Fact]
    public void Scan_ЯвнаяКонстантаРавнаяDefault_НеВидна_СознательныйКомпромисс()
    {
        BoundaryIlScanner.CollectAllReferencedTypes(typeof(ExplicitDefaultProbe))
            .Should().NotContain(typeof(ProbeKind),
                "явный аргумент, равный default, печётся идентично подстановке default");
    }

    [Fact]
    public void Scan_ЯвнаяКонстантаОтличнаяОтDefault_Видна()
    {
        BoundaryIlScanner.CollectAllReferencedTypes(typeof(DifferentFromDefaultProbe))
            .Should().Contain(typeof(ProbeKind));
    }

    [Fact]
    public void Scan_ВидитКонстантуEnumИзТелаМетода()
    {
        // Ни сигнатура, ни поля, ни локальные переменные пробника ProbeKind не называют:
        // тип появляется только как константа-аргумент в теле.
        BoundaryIlScanner.CollectAllReferencedTypes(typeof(EnumConstInBodyProbe))
            .Should().Contain(typeof(ProbeKind),
                "обращение к константе enum в теле метода — реальное ребро; сканер границ " +
                "обязан видеть его по позиции аргумента в сигнатуре вызова");
    }

    /// <summary>То же ребро в реальном коде: TaskExecutionService (root) зовёт фасад
    /// SessionManager с kind: Sessions.PendingKind.Report (TaskExecutionService.cs:2093,
    /// 2541). До починки сканера это ребро было невидимым для гейта.</summary>
    [Fact]
    public void IlScan_ВидитКонстантуEnumЯдраИзТелаRoot()
    {
        var asms = AppDomain.CurrentDomain.GetAssemblies()
            .Where(a => a.GetName().Name is { } n
                && (n == "ClaudeHomeServer" || n.StartsWith("ClaudeHomeServer.", StringComparison.Ordinal))
                && !n.EndsWith(".Tests", StringComparison.Ordinal))
            .ToList();

        var root = Find(asms, "ClaudeHomeServer.Services.TaskExecutionService");
        var kind = Find(asms, "ClaudeHomeServer.Services.Sessions.PendingKind");
        Assert.True(root is not null && kind is not null,
            "типа TaskExecutionService или Sessions.PendingKind нет в сборке — проба не о чём");

        BoundaryIlScanner.CollectAllReferencedTypes(root!)
            .Should().Contain(kind!,
                "TaskExecutionService передаёт фасаду константу PendingKind.Report: " +
                "ребро root→ядро должно быть видно гейту, а не описано комментарием в allow-list");
    }
}
