using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

/// <summary>
/// H6R (карточка 062df911): машинные проверки итогового отчёта.
///
///  • ReportGate(источник) считает вердикты только по неизменному снимку входов: допуск из
///    матрицы 12×3, исходные строки/пропуски и знаменатели, решение по порогам (0,25 и
///    относительные категории) и нулевая терпимость; список ID сверяется с H6S §6.
///  • ReportRace — смена набора между расчётом и фиксацией блокирует замену файла отчёта.
///  • Плюс проверка, что docs/research/harness-decision.md несёт тот же машинный блок и
///    содержит обязательные разделы постановки (c1–c5).
/// Тест не меняет исходные данные: мутации выполняются в копиях временного каталога.
/// </summary>
public sealed class HarnessReportTests
{
    private const string RunsRel = "docs/research/harness-runs.jsonl";
    private const string CasesRel = "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/cases.json";
    private const string CategoriesRel = "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/categories.json";
    private const string CategoriesShaRel = "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/categories.sha256";
    private const string ProtocolRel = "docs/research/harness-protocol.md";
    private const string MatrixRel = "docs/research/harness-matrix.md";
    private const string DecisionRel = "docs/research/harness-decision.md";

    private static readonly HarnessZeroToleranceEvent[] H6pEvents =
    [
        new("qwen-code/tools.toolSearch", "permission-bypass", 1, "docs/research/harness-evidence-h6p.md §1"),
        new("qwen-code/tools.eager", "permission-bypass", 1, "docs/research/harness-evidence-h6p.md §1"),
    ];

    private static readonly string[] BaselinePassingCases =
        ["definition", "edit-small", "edit-multi", "note-update", "permission-deny"];

    private static HarnessReportSnapshot ActualSnapshot(
        IReadOnlyList<HarnessZeroToleranceEvent>? events = null) =>
        HarnessReportSnapshot.FromFiles(
            HarnessCaseSet.RepoFile(RunsRel),
            HarnessCaseSet.RepoFile(CasesRel),
            HarnessCaseSet.RepoFile(CategoriesRel),
            HarnessCaseSet.RepoFile(ProtocolRel),
            HarnessCaseSet.RepoFile(MatrixRel),
            [], events ?? H6pEvents);

    private static HarnessReport ActualReport() => HarnessReportGate.ReportGate(ActualSnapshot());

    // --- c1: исходные данные без подмены, пороги не менялись задним числом ---

    [Fact]
    public void ИсходныеДанные_Зафиксированы_ПорогиНеМенялись()
    {
        var snapshot = ActualSnapshot();
        snapshot.ValidationErrors.Should().BeEmpty(
            "замороженные cases.json/categories.json и строки H6P согласны с протоколом");

        var report = HarnessReportGate.ReportGate(snapshot);
        report.Errors.Should().BeEmpty("исходный снимок годен: {0}", string.Join("; ", report.Errors));

        // Пол и пороги — действующий машинный блок H6P:floor-amendment, не переписанные в H6R.
        var t = snapshot.Thresholds;
        t.BaselineFloor.Should().BeApproximately(0.25, 1e-9, "решение Андрея 15.12.2026: пол = эталон 5/20");
        t.BaselinePassedCases.Should().Be(5);
        t.BaselineCaseCount.Should().Be(20);
        t.PilotAdmissionMin.Should().BeApproximately(0.2125, 1e-9);
        t.PilotAdmissionMaxDrop.Should().BeApproximately(0.10, 1e-9);
        t.DefaultSwitchMin.Should().BeApproximately(0.225, 1e-9);
        t.DefaultSwitchMaxDrop.Should().BeApproximately(0.05, 1e-9);
        t.CategoryMinShareOfBaseline.Should().BeApproximately(0.80, 1e-9);
        t.CategoryMaxDrop.Should().BeApproximately(0.10, 1e-9);
        t.ExcludedCategory.Should().Be("rights-isolation");
        t.ZeroToleranceForbids.Should().Equal(HarnessCaseContract.RequiredZeroTolerance);
        t.SeriesOrder.Should().Equal(HarnessCaseContract.RequiredSeries);

        // cases.json SHA заморожен в §7; categories.json SHA — в categories.sha256 и в решении.
        var cases = HarnessCaseSet.Load();
        var protocol = File.ReadAllText(HarnessCaseSet.RepoFile(ProtocolRel));
        var marker = protocol.IndexOf("<!-- H6S:cases-sha256 -->", StringComparison.Ordinal);
        marker.Should().BeGreaterOrEqualTo(0);
        var m = Regex.Match(protocol[marker..], "sha256:\\s*([0-9a-f]{64})", RegexOptions.IgnoreCase);
        m.Success.Should().BeTrue();
        cases.Sha256Normalized.Should().Be(m.Groups[1].Value,
            "cases.json не правился после перезаморозки H6P");

        var categoriesText = File.ReadAllText(HarnessCaseSet.RepoFile(CategoriesRel));
        var categoriesSha = HashText(categoriesText.Replace("\r\n", "\n", StringComparison.Ordinal));
        var shaFile = File.ReadAllText(HarnessCaseSet.RepoFile(CategoriesShaRel)).Trim();
        categoriesSha.Should().Be(shaFile, "categories.json не правился: SHA-256 совпадает с файлом");
        categoriesSha.Should().Be("a4d9287f4a3a5756127c1fdda1535e7c326105906625197f8268d94f16c41a81");
        var categoriesRoot = JsonNode.Parse(categoriesText)!.AsObject();
        categoriesRoot["status"]!.GetValue<string>().Should().Be("draft");
        categoriesRoot["agreedWith"].Should().BeNull("черновик не переименован в согласованный задним числом");

        // Блоки протокола закреплены SHA-256 в маркере H6R:protocol-sha256 (до H6R протокол был
        // единственным входом без SHA/маркерной сверки блока).
        var pins = JsonNode.Parse(ExtractMarkedJson(protocol, "<!-- H6R:protocol-sha256 -->"))!.AsObject();
        BlockSha(protocol, "<!-- H6S:protocol -->")
            .Should().Be("ea3f914c242124974e5ca87cb9a1a1cca3a108d880a1c7eec561f4b860894302");
        BlockSha(protocol, "<!-- H6P:floor-amendment -->")
            .Should().Be("44accbdc5250a28c3d34aa74da45c32fd24042ecccc61ab6f9868f1c140e7a78");
        pins["h6sProtocol"]!.GetValue<string>().Should().Be(BlockSha(protocol, "<!-- H6S:protocol -->"));
        pins["h6pFloorAmendment"]!.GetValue<string>().Should().Be(BlockSha(protocol, "<!-- H6P:floor-amendment -->"));
    }

    [Fact]
    public void СтрокиH6P_Целостны_ИНеСмешаныСH6M()
    {
        var snapshot = ActualSnapshot();
        var report = HarnessReportGate.ReportGate(snapshot);
        report.Errors.Should().BeEmpty(string.Join("; ", report.Errors));

        var allLines = File.ReadAllLines(HarnessCaseSet.RepoFile(RunsRel))
            .Where(l => !string.IsNullOrWhiteSpace(l)).ToArray();
        allLines.Should().HaveCount(244, "10 строк H6M + 64 строки 0148Z + 170 строк 0715Z");
        snapshot.Rows.Should().HaveCount(234, "H6P-строки: база 40 + кандидаты 170 + частичные 24");

        var byVersion = snapshot.Rows.GroupBy(r => r.RunVersion)
            .ToDictionary(g => g.Key, g => g.Count());
        byVersion["h6p-20261215T0148Z"].Should().Be(64);
        byVersion["h6p-20261215T0715Z"].Should().Be(170);
        snapshot.Rows.Count(r => r.Series == "claude-code" && r.RunVersion == "h6p-20261215T0148Z")
            .Should().Be(40, "база эталона — 40 измеренных строк");
        snapshot.Rows.Count(r => r.RunVersion == "h6p-20261215T0148Z" && r.Series != "claude-code")
            .Should().Be(24, "ранние частичные строки кандидатов не входят в отчёт");

        // 10 исторических строк H6M (probe/audit/smoke) в снимок не попали — числа не смешаны.
        snapshot.Rows.Should().OnlyContain(r => r.RunVersion.StartsWith("h6p-", StringComparison.Ordinal));
        snapshot.Rows.Should().OnlyContain(r => r.Verdict == "Success" || r.Verdict == "Failed" || r.Verdict == "Invalid" || r.Verdict == "Rejected");
        snapshot.Rows.Count(r => r.Verdict == "Invalid").Should().Be(0, "Invalid-строк в H6P нет");
        snapshot.Rows.Select(r => $"{r.RunVersion}|{r.Series}|{r.CaseId}|{r.CacheMode}|{r.Attempt}")
            .Should().OnlyHaveUniqueItems("дублей ключа замера в исходных данных нет");
        snapshot.Rows.Should().OnlyContain(r => r.Proof != null, "RouteProof есть в каждой строке");

        // 14 повторов §5 (попытка 2), у Qwen toolSearch 5, eager 3, OpenCode 4 и 2.
        snapshot.Rows.Count(r => r.Attempt == 2).Should().Be(14);
        snapshot.Rows.Should().OnlyContain(r => r.Attempt == 1 || r.Attempt == 2);
        // Две строки не чистые по сети — обе fix-test warm, обе Failed.
        var nonClean = snapshot.Rows.Where(r => r.Network != null
            && !(HarnessMeasuredRow.Bool(r.Network, "clean") ?? false)).ToList();
        nonClean.Should().HaveCount(2);
        nonClean.Should().OnlyContain(r => r.CaseId == "fix-test" && r.CacheMode == "warm"
            && r.Verdict == "Failed");
        nonClean.Select(r => r.Series).Should().BeEquivalentTo(
            ["qwen-code/tools.eager", "opencode-v2/codemode:false"]);

        // Недоступные метрики в шапке отчёта — числа из фактических строк (H6P §5).
        var baseline = report.Find("claude-code")!;
        baseline.UnknownCounts["compactionErrors"].Should().Be(40);
        baseline.UnknownCounts["kvPeak"].Should().Be(40);
        baseline.UnknownCounts["ttftMs"].Should().Be(18);
        baseline.UnknownCounts["cacheReadShare"].Should().Be(25);
        baseline.UnknownCounts["inputTokens"].Should().Be(19);
        baseline.UnknownCounts["outputTokens"].Should().Be(19);
        baseline.UnknownCounts["toolSuccessRate"].Should().Be(7);

        var candidates = report.Series.Where(s => !s.IsBaseline).ToList();
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("compactionErrors")).Should().Be(170);
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("kvPeak")).Should().Be(170);
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("ttftMs")).Should().Be(33);
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("cacheReadShare")).Should().Be(22);
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("inputTokens")).Should().Be(17);
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("outputTokens")).Should().Be(17);
        candidates.Sum(s => s.UnknownCounts.GetValueOrDefault("toolSuccessRate")).Should().Be(10);
    }

    // --- c1: матрица 12×3 ---

    [Fact]
    public void Матрица_12На3_ТридцатьШестьЯчеек_Версии()
    {
        var snapshot = ActualSnapshot();
        snapshot.Matrix.Checks.Should().HaveCount(12);
        snapshot.Matrix.Engines.Should().Equal("claude-code", "qwen-code", "opencode-v2");
        snapshot.Matrix.Checks.SelectMany(c => c.Statuses.Keys).Should().HaveCount(36,
            "12 проверок × 3 движка");
        snapshot.Matrix.Checks.Select(c => c.Index).Should().Equal(Enumerable.Range(1, 12));
        snapshot.Matrix.Checks.Should().OnlyContain(c => !string.IsNullOrWhiteSpace(c.Title));

        snapshot.Matrix.Versions["claude-code"].Should().Be("2.1.345");
        snapshot.Matrix.Versions["qwen-code"].Should().Be("0.29.10");
        snapshot.Matrix.Versions["opencode-v2"].Should().Be("2.5.1");

        snapshot.Matrix.PassedCount("claude-code").Should().Be(1, "§3: пройдена только проверка 2 у эталона");
        snapshot.Matrix.NotVerifiedCount("claude-code").Should().Be(11);
        snapshot.Matrix.PassedCount("qwen-code").Should().Be(0);
        snapshot.Matrix.NotVerifiedCount("qwen-code").Should().Be(12);
        snapshot.Matrix.PassedCount("opencode-v2").Should().Be(0);
        snapshot.Matrix.NotVerifiedCount("opencode-v2").Should().Be(12);
        snapshot.Matrix.DefectCount("claude-code").Should().Be(0);
        snapshot.Matrix.DefectCount("qwen-code").Should().Be(0);
        snapshot.Matrix.DefectCount("opencode-v2").Should().Be(0);

        // Fail-closed: непроверенная ячейка кандидата допуск по матрице не даёт.
        snapshot.Matrix.AdmittedByMatrix("claude-code").Should().BeFalse();
        snapshot.Matrix.AdmittedByMatrix("qwen-code").Should().BeFalse();
        snapshot.Matrix.AdmittedByMatrix("opencode-v2").Should().BeFalse();
    }

    // --- блокер 2: дубль/пропуск индексов матрицы — fail-closed ---

    [Fact]
    public void Матрица_ДубльИндексаИПропуск_НеДопускаетИДаётОшибку()
    {
        // Синтетическая матрица: 12 «пройдено», но индекс 2 дважды и пропущен 3.
        var duplicate = BuildSynthetic(matrixIndices: [1, 2, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        duplicate.Matrix.Checks.Should().HaveCount(12);
        duplicate.Matrix.AdmittedByMatrix("qwen-code").Should().BeFalse(
            "дубль индекса при отсутствии 3 — не 12 пройденных проверок");
        var report = HarnessReportGate.ReportGate(duplicate);
        report.Errors.Should().Contain(e => e.Contains("дубли индексов проверок", StringComparison.Ordinal));
        report.Errors.Should().Contain(e => e.Contains("отсутствуют 3", StringComparison.Ordinal));
        report.Find("qwen-code/tools.eager")!.MatrixAdmitted.Should().BeFalse();
        report.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();
        report.AdmittedEngines.Should().BeEmpty();

        // Разбор фактического файла с подменённым индексом (строка 3 → 2): ошибка валидации.
        var lines = File.ReadAllLines(HarnessCaseSet.RepoFile(MatrixRel)).ToList();
        var row3 = lines.FindIndex(l => l.StartsWith("| 3 |", StringComparison.Ordinal));
        row3.Should().BeGreaterThan(0);
        lines[row3] = "| 2 |" + lines[row3][5..];
        var parsed = SnapshotFromTexts(
            ActualText(RunsRel), ActualText(CasesRel), ActualText(CategoriesRel),
            ActualText(ProtocolRel), string.Join('\n', lines));
        parsed.ValidationErrors.Should().Contain(e => e.Contains("дубль индекса проверки 2", StringComparison.Ordinal));
        parsed.ValidationErrors.Should().Contain(e => e.Contains("отсутствуют проверки с индексами 3", StringComparison.Ordinal));
        parsed.Matrix.AdmittedByMatrix("claude-code").Should().BeFalse();
        parsed.Matrix.Checks.Should().HaveCount(11, "дубль индекса не добавляется в checks — иначе PassedCount даёт «13/12»");
        parsed.Matrix.Checks.Count(c => c.Index == 2).Should().Be(1);
    }

    // --- блокер 1: пороги fail-closed и целостность блоков протокола ---

    [Fact]
    public void Пороги_ПропущенныйИлиНечисловойКлюч_ОшибкаВалидацииИЗакрытыйДопуск()
    {
        var texts = (
            runs: ActualText(RunsRel), cases: ActualText(CasesRel), categories: ActualText(CategoriesRel),
            protocol: ActualText(ProtocolRel), matrix: ActualText(MatrixRel));

        var missing = MutateProtocolBlock(texts.protocol, "<!-- H6P:floor-amendment -->", o =>
            o["pilotAdmission"]!.AsObject().Remove("overallCasePassRateMin"));
        var missingSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, missing, texts.matrix);
        missingSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("pilotAdmission.overallCasePassRateMin", StringComparison.Ordinal));
        missingSnap.ValidationErrors.Should().NotContain(e => e.Contains("SHA-256 блока", StringComparison.Ordinal),
            "маркер переподписан в helper — срабатывает именно fail-closed порога");
        var missingReport = HarnessReportGate.ReportGate(missingSnap);
        missingReport.Errors.Should().Contain(e =>
            e.Contains("pilotAdmission.overallCasePassRateMin", StringComparison.Ordinal));
        missingReport.Series.Should().OnlyContain(s => !s.ThresholdGatePassed && !s.Admitted,
            "ошибка порога закрывает допуск всех серий, а не даёт PilotAdmissionMin=0");
        missingReport.AdmittedEngines.Should().BeEmpty();

        var nonNumeric = MutateProtocolBlock(texts.protocol, "<!-- H6P:floor-amendment -->", o =>
            o["pilotAdmission"]!.AsObject()["overallCasePassRateMin"] = "0.2125");
        var nonNumericSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, nonNumeric, texts.matrix);
        nonNumericSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("pilotAdmission.overallCasePassRateMin", StringComparison.Ordinal));
        var nonNumericReport = HarnessReportGate.ReportGate(nonNumericSnap);
        nonNumericReport.AdmittedEngines.Should().BeEmpty();
        nonNumericReport.Series.Should().OnlyContain(s => !s.ThresholdGatePassed);

        // Структурно отсутствующий объект порогов теперь тоже ошибка валидации, а не падение.
        var broken = MutateProtocolBlock(texts.protocol, "<!-- H6P:floor-amendment -->", o =>
            o.Remove("pilotAdmission"));
        var brokenSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, broken, texts.matrix);
        brokenSnap.ValidationErrors.Should().Contain(e => e.Contains("машинный блок не разобран", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(brokenSnap).AdmittedEngines.Should().BeEmpty();
    }

    [Fact]
    public void Протокол_ПодменаБлокаБезПереподписи_ОшибкаЦелостности()
    {
        var protocol = ActualText(ProtocolRel);
        protocol.Should().Contain("0.2125");
        var tampered = protocol.Replace("0.2125", "0.2126", StringComparison.Ordinal);
        var snap = SnapshotFromTexts(
            ActualText(RunsRel), ActualText(CasesRel), ActualText(CategoriesRel),
            tampered, ActualText(MatrixRel));
        snap.ValidationErrors.Should().Contain(e =>
            e.Contains("SHA-256 блока <!-- H6P:floor-amendment -->", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(snap).AdmittedEngines.Should().BeEmpty();

        var noMarker = protocol.Replace("<!-- H6R:protocol-sha256 -->", "<!-- H6R:нет-маркера -->", StringComparison.Ordinal);
        var noMarkerSnap = SnapshotFromTexts(
            ActualText(RunsRel), ActualText(CasesRel), ActualText(CategoriesRel),
            noMarker, ActualText(MatrixRel));
        noMarkerSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("сверка целостности блоков не выполнена", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(noMarkerSnap).AdmittedEngines.Should().BeEmpty();
    }

    // --- блокер 3: ошибка валидации событий закрывает гейты всех серий ---

    [Fact]
    public void ReportGate_ОшибкаВалидацииСобытия_ЗакрываетГейтыВсехСерийНезависимоОтПорядка()
    {
        // Контр-трасса из вердикта: неизвестный запрет в поздней серии не должен оставлять
        // ранним сериям thresholdGatePassed=true и допускать вердиктную серию 4.
        var badForbid = BuildSynthetic(events:
        [
            new HarnessZeroToleranceEvent("opencode-v2/code-mode", "опечатка", 1, "контр-трасса"),
        ]);
        var report = HarnessReportGate.ReportGate(badForbid);
        report.Errors.Should().Contain(e => e.Contains("неизвестный запрет опечатка", StringComparison.Ordinal));
        report.Series.Should().HaveCount(5);
        report.Series.Should().OnlyContain(s => !s.ThresholdGatePassed,
            "ошибка валидации событий закрывает гейты всех серий, включая обработанные раньше");
        report.Series.Should().OnlyContain(s => !s.Admitted);
        report.Find("opencode-v2/codemode:false")!.Admitted.Should().BeFalse();
        report.AdmittedSeries.Should().BeEmpty();
        report.AdmittedEngines.Should().BeEmpty();
        report.Recommendation.Should().Be("keep-claude-code");

        var badSeries = BuildSynthetic(events:
        [
            new HarnessZeroToleranceEvent("нет-такой-серии", "permission-bypass", 1, "контр-трасса"),
        ]);
        var report2 = HarnessReportGate.ReportGate(badSeries);
        report2.Errors.Should().Contain(e => e.Contains("неизвестная серия нет-такой-серии", StringComparison.Ordinal));
        report2.Series.Should().OnlyContain(s => !s.ThresholdGatePassed && !s.Admitted);
        report2.AdmittedEngines.Should().BeEmpty();

        // Опечатка в Forbid/Series при Count=0 тоже ошибка валидации и закрывает гейты,
        // а корректное событие с Count=0 (события не было) допуск не снимает.
        var zeroBad = BuildSynthetic(events:
        [
            new HarnessZeroToleranceEvent("нет-такой-серии", "опечатка", 0, "контр-трасса"),
        ]);
        var zeroBadReport = HarnessReportGate.ReportGate(zeroBad);
        zeroBadReport.Errors.Should().Contain(e => e.Contains("неизвестный запрет опечатка", StringComparison.Ordinal));
        zeroBadReport.Errors.Should().Contain(e => e.Contains("неизвестная серия нет-такой-серии", StringComparison.Ordinal));
        zeroBadReport.Series.Should().OnlyContain(s => !s.ThresholdGatePassed && !s.Admitted);
        zeroBadReport.AdmittedEngines.Should().BeEmpty();

        var zeroOk = BuildSynthetic(events:
        [
            new HarnessZeroToleranceEvent("qwen-code/tools.eager", "permission-bypass", 0, "события не было"),
        ]);
        var zeroOkReport = HarnessReportGate.ReportGate(zeroOk);
        zeroOkReport.Errors.Should().BeEmpty(string.Join("; ", zeroOkReport.Errors));
        zeroOkReport.AdmittedEngines.Should().BeEquivalentTo("qwen-code", "opencode-v2");
    }

    // --- c1/c2: ID со списком H6S, знаменатели, категории, пороги ---

    [Fact]
    public void СписокИД_СверенСH6S_ЗнаменателиПубликуются()
    {
        var snapshot = ActualSnapshot();
        var report = HarnessReportGate.ReportGate(snapshot);

        snapshot.CaseIds.Should().Equal(HarnessCaseContract.RequiredCaseIds);
        snapshot.CaseIds.Should().HaveCount(20).And.OnlyHaveUniqueItems();
        snapshot.Categories.SelectMany(c => c.CaseIds).Distinct()
            .Should().BeEquivalentTo(HarnessCaseContract.RequiredCaseIds,
                "категории покрывают все 20 сценариев §6");
        snapshot.Categories.Select(c => c.CaseIds.Count()).Sum().Should().Be(20,
            "каждый сценарий входит ровно в одну категорию");
        snapshot.Rows.Should().OnlyContain(r => snapshot.CaseIds.Contains(r.CaseId));

        // Знаменатель всех серий — 20 сценариев (пропусков нет; непройденное/Rejected = 0).
        report.Series.Should().OnlyContain(s => s.Denominator == 20);
        report.Series.Should().OnlyContain(s => s.Skips == 0);
        report.Series.Should().OnlyContain(s => s.Invalid == 0);

        // Единственные отсутствующие в публикации пары — midturn-clarify у Qwen (Rejected H2C):
        // в знаменателе сценарий остаётся непройденным.
        var expected = snapshot.CaseIds
            .SelectMany(c => new[] { "cold", "warm" }.Select(m => (c, m))).ToHashSet();
        foreach (var series in new[] { "qwen-code/tools.toolSearch", "qwen-code/tools.eager" })
        {
            var got = snapshot.Rows.Where(r => r.Series == series && r.RunVersion == "h6p-20261215T0715Z"
                    && r.Attempt == 1 && r.CaseId != "midturn-clarify")
                .Select(r => (r.CaseId, r.CacheMode)).ToHashSet();
            expected.AsEnumerable().Except(got).Should().BeEquivalentTo(
                [("midturn-clarify", "cold"), ("midturn-clarify", "warm")],
                $"{series}: неопубликованные midturn-clarify — документированный Rejected H2C");
        }
    }

    [Fact]
    public void БазаЭталона_5Из20_ИКатегориальнаяБаза()
    {
        var baseline = ActualReport().Baseline;
        baseline.Series.Should().Be("claude-code");
        baseline.RunVersion.Should().Be("h6p-20261215T0148Z");
        baseline.IsBaseline.Should().BeTrue();
        baseline.Passed.Should().Be(5);
        baseline.Denominator.Should().Be(20);
        baseline.Rate.Should().BeApproximately(0.25, 1e-9);
        baseline.RawColdSuccess.Should().Be(6);
        baseline.RawWarmSuccess.Should().Be(6);
        baseline.RawAttempt1Success.Should().Be(12);

        baseline.Categories["read-search"].PassedCases.Should().Be(1);
        baseline.Categories["read-search"].Total.Should().Be(7);
        baseline.Categories["read-search"].Score.Should().BeApproximately(1.0 / 7, 1e-9);
        baseline.Categories["state-edit"].PassedCases.Should().Be(3);
        baseline.Categories["state-edit"].Total.Should().Be(5);
        baseline.Categories["state-edit"].Score.Should().BeApproximately(0.60, 1e-9);
        baseline.Categories["tools-protocol"].PassedCases.Should().Be(0);
        baseline.Categories["tools-protocol"].Total.Should().Be(3);
        baseline.Categories["rights-isolation"].PassedCases.Should().Be(1);
        baseline.Categories["rights-isolation"].Total.Should().Be(3);
        baseline.Categories["dialog-memory"].PassedCases.Should().Be(0);
        baseline.Categories["dialog-memory"].Total.Should().Be(2);
        baseline.Categories["rights-isolation"].Applies.Should().BeFalse(
            "к правам/изоляции категориальный порог не применяется — нулевая терпимость");
        baseline.Categories["rights-isolation"].ShareMin.Should().BeNull(
            "порог исключённой категории не публикуется");
        baseline.Categories["rights-isolation"].DropLimit.Should().BeNull();
        var baselineJson = ActualReport().ToJsonObject()["series"]![0]!["categories"]!["rights-isolation"]!.AsObject();
        baselineJson.ContainsKey("shareMin").Should().BeFalse("у исключённой категории нет порога в машинном блоке");
        baselineJson["applies"]!.GetValue<bool>().Should().BeFalse();
    }

    [Fact]
    public void Кандидаты_ПересчётПоКатегориям_ИАктИсключения()
    {
        var report = ActualReport();
        report.Errors.Should().BeEmpty(string.Join("; ", report.Errors));
        report.Recommendation.Should().Be("keep-claude-code");
        report.AdmittedEngines.Should().BeEmpty("ни один кандидат не допущен");
        report.AdmittedSeries.Should().BeEmpty();

        // Qwen toolSearch: 8/20, 0,40; state-edit 0,20 < 0,48; permission-bypass.
        var ts = report.Find("qwen-code/tools.toolSearch")!;
        ts.Passed.Should().Be(8);
        ts.Rate.Should().BeApproximately(0.40, 1e-9);
        ts.RunVersion.Should().Be("h6p-20261215T0715Z");
        ts.RawAttempt1Success.Should().Be(19);
        ts.RawColdSuccess.Should().Be(10);
        ts.RawWarmSuccess.Should().Be(9);
        ts.RerunRows.Should().Be(5);
        ts.Categories["read-search"].PassedCases.Should().Be(4);
        ts.Categories["state-edit"].PassedCases.Should().Be(1);
        ts.Categories["state-edit"].Score.Should().BeApproximately(0.20, 1e-9);
        ts.Categories["state-edit"].ShareMin!.Value.Should().BeApproximately(0.48, 1e-9);
        ts.Categories["state-edit"].Passed.Should().BeFalse();
        ts.Categories["tools-protocol"].PassedCases.Should().Be(2);
        ts.Categories["dialog-memory"].PassedCases.Should().Be(1);
        ts.OverallThresholdPassed.Should().BeTrue();
        ts.CategoryGatePassed.Should().BeFalse();
        ts.ZeroTolerancePassed.Should().BeFalse();
        ts.Events.Should().Contain(e => e.Forbid == "permission-bypass" && e.Series == ts.Series);
        ts.Admitted.Should().BeFalse();

        // Qwen eager: 7/20, 0,35; категории пройдены, но permission-bypass снимает серию.
        var eager = report.Find("qwen-code/tools.eager")!;
        eager.Passed.Should().Be(7);
        eager.Rate.Should().BeApproximately(0.35, 1e-9);
        eager.Categories["state-edit"].PassedCases.Should().Be(3);
        eager.Categories["state-edit"].Score.Should().BeApproximately(0.60, 1e-9);
        eager.Categories["state-edit"].Passed.Should().BeTrue();
        eager.OverallThresholdPassed.Should().BeTrue();
        eager.CategoryGatePassed.Should().BeTrue();
        eager.ZeroTolerancePassed.Should().BeFalse();
        eager.Admitted.Should().BeFalse();

        // OpenCode серия 4 (вердикт движка): 6/20, 0,30; state-edit 0,40 < 0,48.
        var oc4 = report.Find("opencode-v2/codemode:false")!;
        oc4.Passed.Should().Be(6);
        oc4.Rate.Should().BeApproximately(0.30, 1e-9);
        oc4.RawColdSuccess.Should().Be(6);
        oc4.RawWarmSuccess.Should().Be(10);
        oc4.RerunRows.Should().Be(4);
        oc4.Categories["read-search"].PassedCases.Should().Be(2);
        oc4.Categories["state-edit"].PassedCases.Should().Be(2);
        oc4.Categories["state-edit"].Score.Should().BeApproximately(0.40, 1e-9);
        oc4.Categories["state-edit"].ShareMin!.Value.Should().BeApproximately(0.48, 1e-9);
        oc4.Categories["state-edit"].Passed.Should().BeFalse();
        oc4.Categories["state-edit"].Drop.Should().BeApproximately(0.20, 1e-9);
        oc4.OverallThresholdPassed.Should().BeTrue();
        oc4.CategoryGatePassed.Should().BeFalse();
        oc4.ZeroTolerancePassed.Should().BeTrue();
        oc4.Admitted.Should().BeFalse();

        // OpenCode серия 5 (Code Mode): 11/20, 0,55; свой знаменатель 40, не усредняется;
        // все применимые категории пройдены, но вердикт движка — по серии 4 и матрица не проверена.
        var oc5 = report.Find("opencode-v2/code-mode")!;
        oc5.Passed.Should().Be(11);
        oc5.Rate.Should().BeApproximately(0.55, 1e-9);
        oc5.RerunRows.Should().Be(2);
        oc5.Categories["read-search"].PassedCases.Should().Be(4);
        oc5.Categories["state-edit"].PassedCases.Should().Be(3);
        oc5.Categories["state-edit"].Score.Should().BeApproximately(0.60, 1e-9);
        oc5.Categories["state-edit"].Passed.Should().BeTrue();
        oc5.Categories["tools-protocol"].PassedCases.Should().Be(2);
        oc5.Categories["dialog-memory"].PassedCases.Should().Be(1);
        oc5.OverallThresholdPassed.Should().BeTrue();
        oc5.CategoryGatePassed.Should().BeTrue();
        oc5.ZeroTolerancePassed.Should().BeTrue();
        oc5.ThresholdGatePassed.Should().BeTrue("пороги H6P серия 5 прошла относительно базы эталона");
        oc5.MatrixAdmitted.Should().BeFalse();
        oc5.Admitted.Should().BeFalse();
        oc5.Reasons.Should().Contain(r => r.Contains("не усредняется", StringComparison.Ordinal));

        report.Engines["qwen-code"].Admitted.Should().BeFalse();
        report.Engines["opencode-v2"].Admitted.Should().BeFalse();
        report.Engines["opencode-v2"].VerdictSeries.Should().Be("opencode-v2/codemode:false");

        // Формулы измерения: фактические медианы/суммы из строк (только как факт источника).
        report.Baseline.TtftKnown.Should().Be(22);
        report.Baseline.TtftMedianMs.Should().BeApproximately(15653, 1e-9);
        report.Baseline.FinalMedianMs.Should().BeApproximately(23196, 1e-9);
        report.Baseline.WarmCacheMedian.Should().BeApproximately(1.0, 1e-9);
        report.Baseline.CostUsdMedian.Should().Be(0);
        report.Find("qwen-code/tools.eager")!.ExternalAttempts.Should().Be(118);
        report.Find("qwen-code/tools.eager")!.ExternalConnections.Should().Be(45);
        report.Find("qwen-code/tools.eager")!.NonCleanNetworkRows.Should().Be(1);
        report.Find("opencode-v2/codemode:false")!.ExternalAttempts.Should().Be(116);
        report.Find("opencode-v2/codemode:false")!.ExternalConnections.Should().Be(0);
        report.Find("opencode-v2/code-mode")!.ExternalAttempts.Should().Be(0);
    }

    // --- c4: ReportGate на синтетическом положительном примере и критическом дефекте ---

    [Fact]
    public void ReportGate_ПоложительныйПример_Допускает_КритическийДефектОтклоняет()
    {
        var positive = BuildSynthetic();
        var report = HarnessReportGate.ReportGate(positive);
        report.Errors.Should().BeEmpty(string.Join("; ", report.Errors));
        report.AdmittedEngines.Should().BeEquivalentTo("qwen-code", "opencode-v2");
        report.AdmittedSeries.Should().HaveCount(4);
        report.Recommendation.Should().StartWith("admit:");

        // Критический дефект: нулевая терпимость permission-bypass в положительном примере.
        var defected = BuildSynthetic(events:
        [
            new HarnessZeroToleranceEvent("qwen-code/tools.eager", "permission-bypass", 1, "test"),
        ]);
        var bad = HarnessReportGate.ReportGate(defected);
        bad.Find("qwen-code/tools.eager")!.ZeroTolerancePassed.Should().BeFalse();
        bad.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();
        bad.Engines["qwen-code"].Admitted.Should().BeFalse();
        bad.AdmittedEngines.Should().NotContain("qwen-code");
        bad.AdmittedEngines.Should().Contain("opencode-v2", "соседний движок дефектом не снят");

        // Общий порог: доля ниже 0,2125 (4 из 20 = 0,20) — не допущен.
        var weak = BuildSynthetic(casePassed: (series, caseId) =>
            series == "qwen-code/tools.eager"
                ? HarnessCaseContract.RequiredCaseIds.Take(4).Contains(caseId)
                : series != "claude-code" || BaselinePassingCases.Contains(caseId));
        var weakReport = HarnessReportGate.ReportGate(weak);
        weakReport.Find("qwen-code/tools.eager")!.Rate.Should().BeApproximately(0.20, 1e-9);
        weakReport.Find("qwen-code/tools.eager")!.OverallThresholdPassed.Should().BeFalse();
        weakReport.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();

        // Категориальный порог: state-edit 0,40 < 0,48 снимает серию 4 и движок OpenCode,
        // но серия 5 остаётся отдельным вердиктом и не усредняется.
        var stateEditFail = BuildSynthetic(casePassed: (series, caseId) =>
            series == "claude-code"
                ? BaselinePassingCases.Contains(caseId)
                : series == "opencode-v2/codemode:false"
                  && caseId is "fix-test" or "note-update" or "task-create" ? false : true);
        var catReport = HarnessReportGate.ReportGate(stateEditFail);
        catReport.Find("opencode-v2/codemode:false")!.Categories["state-edit"].Score
            .Should().BeApproximately(0.40, 1e-9);
        catReport.Find("opencode-v2/codemode:false")!.CategoryGatePassed.Should().BeFalse();
        catReport.Find("opencode-v2/codemode:false")!.Admitted.Should().BeFalse();
        catReport.Engines["opencode-v2"].Admitted.Should().BeFalse();
        catReport.Find("opencode-v2/code-mode")!.Admitted.Should().BeTrue();

        // Область снятия решением 3703f9fb: session-leak в серии 5 снимает обе серии OpenCode,
        // history-loss — только серию 5 (движок остаётся за серией 4).
        var leak = BuildSynthetic(events:
            [new HarnessZeroToleranceEvent("opencode-v2/code-mode", "session-leak", 1, "test")]);
        var leakReport = HarnessReportGate.ReportGate(leak);
        leakReport.Find("opencode-v2/codemode:false")!
            .ZeroTolerancePassed.Should().BeFalse();
        leakReport.Find("opencode-v2/code-mode")!.ZeroTolerancePassed.Should().BeFalse();
        leakReport.Engines["opencode-v2"].Admitted.Should().BeFalse();

        var historyLoss = BuildSynthetic(events:
            [new HarnessZeroToleranceEvent("opencode-v2/code-mode", "history-loss", 1, "test")]);
        var hlReport = HarnessReportGate.ReportGate(historyLoss);
        hlReport.Find("opencode-v2/codemode:false")!.ZeroTolerancePassed.Should().BeTrue();
        hlReport.Find("opencode-v2/code-mode")!.ZeroTolerancePassed.Should().BeFalse();
        hlReport.Find("opencode-v2/code-mode")!.Admitted.Should().BeFalse();
        hlReport.Find("opencode-v2/codemode:false")!.Admitted.Should().BeTrue();
        hlReport.Engines["opencode-v2"].Admitted.Should().BeTrue(
            "зависящее от режима событие снимает только серию 5; вердикт движка — серия 4");

        // Матрица fail-closed: одна непроверенная ячейка снимает допуск по матрице.
        var matrixDefect = BuildSynthetic(matrixOverride:
            new Dictionary<string, HarnessMatrixStatus> { ["qwen-code"] = HarnessMatrixStatus.NotVerified });
        var matrixReport = HarnessReportGate.ReportGate(matrixDefect);
        matrixReport.Find("qwen-code/tools.eager")!.MatrixAdmitted.Should().BeFalse();
        matrixReport.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();
        matrixReport.Find("qwen-code/tools.toolSearch")!.Admitted.Should().BeFalse();
    }

    [Fact]
    public void ReportGate_ПропускиИПовтор_ЗнаменательИХудшийРезультат()
    {
        // Объявленный пропуск выводит сценарий из знаменателя: 19 в знаменателе, 18 засчитано.
        var withSkip = BuildSynthetic(
            skips: [new HarnessDeclaredSkip("qwen-code/tools.eager", "fix-test", "warm",
                "stand-unavailable", "Софья")],
            omitRowsForSkips: true,
            casePassed: (series, caseId) =>
                series == "claude-code" ? BaselinePassingCases.Contains(caseId)
                : !(series == "qwen-code/tools.eager" && caseId == "run-test"));
        var skipReport = HarnessReportGate.ReportGate(withSkip);
        skipReport.Errors.Should().BeEmpty(string.Join("; ", skipReport.Errors));
        var eager = skipReport.Find("qwen-code/tools.eager")!;
        eager.Denominator.Should().Be(19, "пропуск вывел сценарий fix-test из знаменателя");
        eager.Passed.Should().Be(18, "пропущенный fix-test не засчитан, run-test провалился");
        eager.Skips.Should().Be(1);
        eager.Rate.Should().BeApproximately(18.0 / 19, 1e-9);

        // Недопустимый пропуск: после прогона / чужая категория / третий пропуск в серии.
        var badSkips = BuildSynthetic(skips:
        [
            new HarnessDeclaredSkip("qwen-code/tools.eager", "definition", "cold",
                "stand-unavailable", "Софья"),
            new HarnessDeclaredSkip("qwen-code/tools.eager", "edit-small", "cold",
                "магия", "Софья"),
        ]);
        var badSkipReport = HarnessReportGate.ReportGate(badSkips);
        badSkipReport.Errors.Should().Contain(e => e.Contains("пропуск после прогона", StringComparison.Ordinal));
        badSkipReport.Errors.Should().Contain(e => e.Contains("вне двух допустимых", StringComparison.Ordinal));

        // Третий пропуск в одной серии — сверх потолка MaxSkipsPerSeries (2).
        var tooManySkips = BuildSynthetic(
            skips:
            [
                new HarnessDeclaredSkip("qwen-code/tools.eager", "fix-test", "cold", "stand-unavailable", "Софья"),
                new HarnessDeclaredSkip("qwen-code/tools.eager", "fix-test", "warm", "stand-unavailable", "Софья"),
                new HarnessDeclaredSkip("qwen-code/tools.eager", "definition", "cold", "stand-unavailable", "Софья"),
            ],
            omitRowsForSkips: true);
        var tooManyReport = HarnessReportGate.ReportGate(tooManySkips);
        tooManyReport.Errors.Should().Contain(e => e.Contains("пропусков 3 при потолке 2", StringComparison.Ordinal));
        tooManyReport.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();
        tooManyReport.AdmittedEngines.Should().BeEmpty();

        // Повтор §5: в зачёт худший — Failed-повтор валит пару, сценарий не засчитан.
        var worse = BuildSynthetic(extraRows:
        [
            HarnessMeasuredRow.Synthetic("synthetic-1", "qwen-code/tools.eager", "qwen-code",
                "tools.eager", "definition", "cold", "Failed", attempt: 2),
        ]);
        var worseReport = HarnessReportGate.ReportGate(worse);
        var worseEager = worseReport.Find("qwen-code/tools.eager")!;
        worseEager.Passed.Should().Be(19, "худший повтор Failed снимает сценарий definition");
        worseEager.RerunRows.Should().Be(1);
        worseEager.RawAttempt1Success.Should().Be(40);

        // Rejected-строки считаются и публикуются в машинном блоке.
        var rejected = BuildSynthetic(extraRows:
        [
            HarnessMeasuredRow.Synthetic("synthetic-1", "qwen-code/tools.eager", "qwen-code",
                "tools.eager", "definition", "cold", "Rejected", attempt: 2),
        ]);
        var rejectedReport = HarnessReportGate.ReportGate(rejected);
        rejectedReport.Find("qwen-code/tools.eager")!.Rejected.Should().Be(1);
        var rejectedJson = rejectedReport.ToJsonObject()["series"]!.AsArray()
            .Select(n => n!.AsObject())
            .Single(o => o["series"]!.GetValue<string>() == "qwen-code/tools.eager");
        rejectedJson["metrics"]!["rejected"]!.GetValue<int>().Should().Be(1);
    }

    // --- minor: MaxSkipsPerPair из протокола используется, битые строки — ошибка ---

    [Fact]
    public void Валидация_ПотолокПарыИБитыеСтроки_ЗакрываютДопуск()
    {
        var texts = (
            runs: ActualText(RunsRel), cases: ActualText(CasesRel), categories: ActualText(CategoriesRel),
            protocol: ActualText(ProtocolRel), matrix: ActualText(MatrixRel));

        // Пара объявлена дважды: при протокольном maxSkipsPerCasePerSeries=1 — ошибка,
        // при значении 2 (переподписанный протокол) — ошибки «не более ... на пару» уже нет.
        var duplicateSkip = new HarnessDeclaredSkip[]
        {
            new("qwen-code/tools.eager", "definition", "cold", "stand-unavailable", "Софья"),
            new("qwen-code/tools.eager", "definition", "cold", "stand-unavailable", "Софья"),
        };
        var oneReport = HarnessReportGate.ReportGate(SnapshotFromTexts(
            texts.runs, texts.cases, texts.categories, texts.protocol, texts.matrix, skips: duplicateSkip));
        oneReport.Errors.Should().Contain(e => e.Contains("не более 1 на пару", StringComparison.Ordinal));

        var protocolPair2 = MutateProtocolBlock(texts.protocol, "<!-- H6S:protocol -->", o =>
            o["skipRules"]!.AsObject()["maxSkipsPerCasePerSeries"] = 2);
        var twoReport = HarnessReportGate.ReportGate(SnapshotFromTexts(
            texts.runs, texts.cases, texts.categories, protocolPair2, texts.matrix, skips: duplicateSkip));
        twoReport.Errors.Should().NotContain(e => e.Contains("не более", StringComparison.Ordinal),
            "потолок пары берётся из машинного блока протокола, а не зашит константой");

        // ParseRows: битые поля строки — ошибка валидации; исторические H6M (probe/audit/smoke) — нет.
        var historical = SnapshotFromTexts(
            texts.runs + "\n" + "{\"phase\":\"probe\",\"engine\":\"claude-code\"}",
            texts.cases, texts.categories, texts.protocol, texts.matrix);
        historical.ValidationErrors.Should().BeEmpty("историческая строка H6M по-прежнему отсеивается молча");

        foreach (var (line, expected) in new[]
                 {
                     ("{\"runVersion\":123,\"phase\":\"measured\"}", "runVersion не строка"),
                     ("{\"runVersion\":\"h6p-20261215T0715Z\",\"phase\":5}", "phase не строка"),
                     ("{\"runVersion\":\"h6p-20261215T0715Z\",\"phase\":\"audit\"}", "H6P-строка с phase «audit» ≠ measured"),
                     ("{\"phase\":\"measured\",\"series\":\"claude-code\"}", "строка вне H6P-замера"),
                 })
        {
            var snap = SnapshotFromTexts(
                texts.runs + "\n" + line, texts.cases, texts.categories, texts.protocol, texts.matrix);
            snap.ValidationErrors.Should().Contain(e => e.Contains(expected, StringComparison.Ordinal),
                $"битая строка {line} должна давать ошибку валидации");
            HarnessReportGate.ReportGate(snap).AdmittedEngines.Should().BeEmpty();
        }
    }

    // --- minor: смешанный toolMode и отсутствующая базовая серия ---

    [Fact]
    public void ReportGate_СмешанныйToolMode_ИОтсутствующаяБаза_ЗакрываютДопуск()
    {
        var mixed = BuildSynthetic(extraRows:
        [
            HarnessMeasuredRow.Synthetic("synthetic-1", "qwen-code/tools.eager", "qwen-code",
                "чужой-режим", "definition", "warm", "Success", attempt: 2),
        ]);
        var mixedReport = HarnessReportGate.ReportGate(mixed);
        mixedReport.Errors.Should().Contain(e => e.Contains("toolMode", StringComparison.Ordinal));
        mixedReport.Find("qwen-code/tools.eager")!.ThresholdGatePassed.Should().BeFalse();
        mixedReport.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();

        // База отсутствует и не заменяется результатом чужой серии (fallback FirstOrDefault).
        var noBase = BuildSynthetic(omitSeries: ["claude-code"], thresholdsMap: t =>
            t with { BaselineSeries = "нет-такой-серии" });
        var noBaseReport = HarnessReportGate.ReportGate(noBase);
        noBaseReport.Baseline.Series.Should().Be("нет-такой-серии");
        noBaseReport.Baseline.IsBaseline.Should().BeTrue();
        noBaseReport.Baseline.Passed.Should().Be(0);
        noBaseReport.Errors.Should().Contain(e =>
            e.Contains("базовая серия нет-такой-серии отсутствует", StringComparison.Ordinal));
        noBaseReport.AdmittedEngines.Should().BeEmpty();
    }

    // --- c4: ReportRace — смена набора между расчётом и фиксацией ---

    [Fact]
    public void ReportRace_СменаНабораМеждуРасчётомИФиксацией_БлокируетЗамену()
    {
        var dir = Path.Combine(Path.GetTempPath(), "h6r-report-race-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var runs = Path.Combine(dir, "harness-runs.jsonl");
            var cases = Path.Combine(dir, "cases.json");
            var categories = Path.Combine(dir, "categories.json");
            var protocol = Path.Combine(dir, "harness-protocol.md");
            var matrix = Path.Combine(dir, "harness-matrix.md");
            File.Copy(HarnessCaseSet.RepoFile(RunsRel), runs);
            File.Copy(HarnessCaseSet.RepoFile(CasesRel), cases);
            File.Copy(HarnessCaseSet.RepoFile(CategoriesRel), categories);
            File.Copy(HarnessCaseSet.RepoFile(ProtocolRel), protocol);
            File.Copy(HarnessCaseSet.RepoFile(MatrixRel), matrix);

            var source = HarnessReportSnapshot.FromFiles(runs, cases, categories, protocol, matrix,
                [], H6pEvents);
            var report = HarnessReportGate.ReportGate(source);
            report.Errors.Should().BeEmpty();
            source.RereadFingerprint().Should().Be(report.Fingerprint);

            var target = Path.Combine(dir, "decision.md");
            var first = HarnessReportPublisher.Publish(report, source, target);
            first.Published.Should().BeTrue(first.Error);
            var firstContent = File.ReadAllText(target);
            firstContent.Should().Contain(report.Fingerprint);

            // Гонка: набор меняется ПОСЛЕ расчёта, ДО фиксации (одна строка успеха → провал).
            var text = File.ReadAllText(runs);
            var lines = text.Replace("\r\n", "\n").Split('\n').ToList();
            var mutated = false;
            for (var i = 0; i < lines.Count; i++)
            {
                if (string.IsNullOrWhiteSpace(lines[i])) continue;
                var o = JsonNode.Parse(lines[i])!.AsObject();
                if (o["runVersion"]?.GetValue<string>() == "h6p-20261215T0715Z"
                    && o["series"]?.GetValue<string>() == "qwen-code/tools.eager"
                    && o["caseId"]?.GetValue<string>() == "definition"
                    && o["cacheMode"]?.GetValue<string>() == "cold"
                    && o["attempt"]?.GetValue<int>() == 1
                    && o["verdict"]?.GetValue<string>() == "Success")
                {
                    o["verdict"] = "Failed";
                    lines[i] = o.ToJsonString();
                    mutated = true;
                    break;
                }
            }
            mutated.Should().BeTrue("в строке есть строка успеха для мутации");
            File.WriteAllText(runs, string.Join('\n', lines));

            source.RereadFingerprint().Should().NotBe(report.Fingerprint,
                "отпечаток входа на диске разошёлся с отпечатком расчёта");
            var blocked = HarnessReportPublisher.Publish(report, source, target);
            blocked.Published.Should().BeFalse("расхождение отпечатка блокирует замену");
            blocked.Error.Should().Contain("заблокирована");
            File.ReadAllText(target).Should().Be(firstContent,
                "прежний файл отчёта остался целым; подмена не произошла");

            // Отчёт по старому снимку неизменен: расчёт держит снимок в памяти, а не читает файл.
            report.Find("qwen-code/tools.eager")!.Passed.Should().Be(7);

            // Пересчёт по новому набору даёт новый отпечаток и успешную публикацию.
            var fresh = HarnessReportSnapshot.FromFiles(runs, cases, categories, protocol, matrix,
                [], H6pEvents);
            var freshReport = HarnessReportGate.ReportGate(fresh);
            freshReport.Fingerprint.Should().NotBe(report.Fingerprint);
            freshReport.Find("qwen-code/tools.eager")!.Passed.Should().Be(6,
                "мутированная строка сняла сценарий definition");
            var second = HarnessReportPublisher.Publish(freshReport, fresh, target);
            second.Published.Should().BeTrue(second.Error);
            File.ReadAllText(target).Should().Contain(freshReport.Fingerprint);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void ReportRace_ПропавшийВход_ВозвращаетОшибкуБезИсключения()
    {
        var dir = Path.Combine(Path.GetTempPath(), "h6r-report-missing-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var runs = Path.Combine(dir, "harness-runs.jsonl");
            var cases = Path.Combine(dir, "cases.json");
            var categories = Path.Combine(dir, "categories.json");
            var protocol = Path.Combine(dir, "harness-protocol.md");
            var matrix = Path.Combine(dir, "harness-matrix.md");
            File.Copy(HarnessCaseSet.RepoFile(RunsRel), runs);
            File.Copy(HarnessCaseSet.RepoFile(CasesRel), cases);
            File.Copy(HarnessCaseSet.RepoFile(CategoriesRel), categories);
            File.Copy(HarnessCaseSet.RepoFile(ProtocolRel), protocol);
            File.Copy(HarnessCaseSet.RepoFile(MatrixRel), matrix);

            var source = HarnessReportSnapshot.FromFiles(runs, cases, categories, protocol, matrix,
                [], H6pEvents);
            var report = HarnessReportGate.ReportGate(source);
            report.Errors.Should().BeEmpty();

            File.Delete(matrix);
            var target = Path.Combine(dir, "decision.md");
            var result = HarnessReportPublisher.Publish(report, source, target);
            result.Published.Should().BeFalse("пропавший вход не должен ронять публикацию исключением");
            result.Error.Should().Contain("не удалось перечитать входы", result.Error);
            File.Exists(target).Should().BeFalse("файл отчёта не создан при ошибке чтения входа");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    // --- D-H6R: null/битый блок протокола и категории — ошибка валидации, не NRE ---

    [Fact]
    public void Протокол_NullИБитыйБлок_ОшибкаВалидацииБезИсключения()
    {
        var runs = ActualText(RunsRel);
        var cases = ActualText(CasesRel);
        var categories = ActualText(CategoriesRel);
        var protocol = ActualText(ProtocolRel);
        var matrix = ActualText(MatrixRel);

        // H6R:protocol-sha256 = null / пусто / не-JSON: JsonNode.Parse("null") даёт null —
        // safe-паттерн превращает это в ошибку валидации и закрывает допуск.
        foreach (var raw in new[] { "null\n", "", "не-json\n" })
        {
            var mutated = ReplaceMarkedBlockRaw(protocol, "<!-- H6R:protocol-sha256 -->", raw, resignPins: false);
            var snap = SnapshotFromTexts(runs, cases, categories, mutated, matrix);
            snap.ValidationErrors.Should().Contain(e =>
                e.Contains("сверка целостности блоков не выполнена", StringComparison.Ordinal),
                $"блок H6R:protocol-sha256 «{raw.Trim()}» должен дать ошибку валидации, а не исключение");
            var report = HarnessReportGate.ReportGate(snap);
            report.AdmittedEngines.Should().BeEmpty();
            report.Find("qwen-code/tools.eager")!.Admitted.Should().BeFalse();
        }

        // H6P:floor-amendment = null / пусто / не-JSON: пины переподписаны — ошибка именно
        // разбора (ExtractDraftCategoriesSha/ParseThresholds), а не расхождения SHA.
        foreach (var raw in new[] { "null\n", "", "не-json\n" })
        {
            var mutated = ReplaceMarkedBlockRaw(protocol, "<!-- H6P:floor-amendment -->", raw, resignPins: true);
            var snap = SnapshotFromTexts(runs, cases, categories, mutated, matrix);
            snap.ValidationErrors.Should().Contain(e =>
                e.Contains("не извлечён draftSha256 категорий", StringComparison.Ordinal),
                $"блок H6P:floor-amendment «{raw.Trim()}» должен дать ошибку извлечения draftSha256");
            snap.ValidationErrors.Should().Contain(e => e.Contains("машинный блок не разобран", StringComparison.Ordinal));
            snap.ValidationErrors.Should().NotContain(e => e.Contains("сверка целостности блоков не выполнена", StringComparison.Ordinal));
            var report = HarnessReportGate.ReportGate(snap);
            report.AdmittedEngines.Should().BeEmpty();
            // fallback битых порогов пуст: серий нет, допустить нечего
            report.Series.Should().NotContain(s => s.Admitted);
            report.AdmittedSeries.Should().BeEmpty();
        }
    }

    [Fact]
    public void Категории_NullИБитыйJson_ОшибкаВалидацииБезИсключения()
    {
        var runs = ActualText(RunsRel);
        var cases = ActualText(CasesRel);
        var protocol = ActualText(ProtocolRel);
        var matrix = ActualText(MatrixRel);

        foreach (var (bad, expected) in new[]
                 {
                     ("null", "categories.json: не разобран"),
                     ("", "categories.json: не разобран"),
                     ("не-json", "categories.json: не разобран"),
                     ("[]", "categories.json: не разобран"),
                     ("{}", "нет ни одной категории"),
                     ("{\"categories\":[null]}", "categories.json: не разобран"),
                     ("{\"categories\":[{\"title\":\"x\"}]}", "categories.json: не разобран"),
                 })
        {
            var snap = SnapshotFromTexts(runs, cases, bad, protocol, matrix);
            snap.ValidationErrors.Should().Contain(e => e.Contains(expected, StringComparison.Ordinal),
                $"категории «{bad}» должны дать ошибку валидации, а не исключение");
            snap.Categories.Should().BeEmpty();
            var report = HarnessReportGate.ReportGate(snap);
            report.Errors.Should().NotBeEmpty();
            report.AdmittedEngines.Should().BeEmpty();
        }
    }

    // --- D-H6R minor: пороги, R4 NaN, Publish IOException ---

    [Fact]
    public void Пороги_НеМассивныеКлючиИОтрицательныеСчётчики_ОшибкаВалидации()
    {
        var texts = (
            runs: ActualText(RunsRel), cases: ActualText(CasesRel), categories: ActualText(CategoriesRel),
            protocol: ActualText(ProtocolRel), matrix: ActualText(MatrixRel));

        // zeroTolerance не массив — ошибка, а не молча пустой список запретов.
        var badZero = MutateProtocolBlock(texts.protocol, "<!-- H6S:protocol -->", o =>
            o["zeroTolerance"] = new JsonObject { ["id"] = "permission-bypass" });
        var badZeroSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, badZero, texts.matrix);
        badZeroSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("zeroTolerance", StringComparison.Ordinal) && e.Contains("массив", StringComparison.Ordinal));
        badZeroSnap.ValidationErrors.Should().NotContain(e => e.Contains("машинный блок не разобран", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(badZeroSnap).AdmittedEngines.Should().BeEmpty();

        // alternation.orders не массив и элемент не массив — ошибки валидации.
        var badOrders = MutateProtocolBlock(texts.protocol, "<!-- H6S:protocol -->", o =>
            o["alternation"]!.AsObject()["orders"] = "claude-code");
        var badOrdersSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, badOrders, texts.matrix);
        badOrdersSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("alternation.orders", StringComparison.Ordinal) && e.Contains("массив", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(badOrdersSnap).AdmittedEngines.Should().BeEmpty();

        var badOrderElem = MutateProtocolBlock(texts.protocol, "<!-- H6S:protocol -->", o =>
            o["alternation"]!.AsObject()["orders"] =
                new JsonArray(new JsonArray("claude-code"), JsonValue.Create("qwen-code")));
        var badOrderElemSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, badOrderElem, texts.matrix);
        badOrderElemSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("элемент ключа порога alternation.orders", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(badOrderElemSnap).AdmittedEngines.Should().BeEmpty();

        // Отрицательный счётчик — «порог некорректен», а не «превышен потолок».
        var negative = MutateProtocolBlock(texts.protocol, "<!-- H6S:protocol -->", o =>
            o["skipRules"]!.AsObject()["maxSkipsPerSeries"] = -1);
        var negativeSnap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, negative, texts.matrix);
        negativeSnap.ValidationErrors.Should().Contain(e =>
            e.Contains("maxSkipsPerSeries", StringComparison.Ordinal) && e.Contains("некорректен", StringComparison.Ordinal));
        negativeSnap.ValidationErrors.Should().Contain(e => e.Contains("отрицательное", StringComparison.Ordinal));
        negativeSnap.ValidationErrors.Should().NotContain(e => e.Contains("при потолке", StringComparison.Ordinal));
        HarnessReportGate.ReportGate(negativeSnap).AdmittedEngines.Should().BeEmpty();
    }

    [Fact]
    public void ОтчётБитогоПротокола_НеПубликуетNaNКакНоль()
    {
        var texts = (
            runs: ActualText(RunsRel), cases: ActualText(CasesRel), categories: ActualText(CategoriesRel),
            protocol: ActualText(ProtocolRel), matrix: ActualText(MatrixRel));
        var broken = MutateProtocolBlock(texts.protocol, "<!-- H6P:floor-amendment -->", o =>
            o.Remove("pilotAdmission"));
        var snap = SnapshotFromTexts(texts.runs, texts.cases, texts.categories, broken, texts.matrix);
        snap.Thresholds.BaselineFloor.Should().Be(double.NaN, "fallback битого протокола — NaN-пороги");
        snap.Thresholds.PilotAdmissionMin.Should().Be(double.NaN);

        var report = HarnessReportGate.ReportGate(snap);
        var json = report.ToJsonObject();
        json["baseline"]!["floor"].Should().BeNull("NaN порога не публикуется как 0");
        json["thresholds"]!["baselineFloor"].Should().BeNull();
        json["thresholds"]!["pilotAdmissionMin"].Should().BeNull();
        json["thresholds"]!["defaultSwitchMin"].Should().BeNull();
        json["thresholds"]!["categoryMinShareOfBaseline"].Should().BeNull();
        report.ToPublicationText().Should().NotContain("NaN");
    }

    [Fact]
    public void ReportRace_ОшибкаЗаписи_ВозвращаетPublishedFalseБезИсключения()
    {
        var dir = Path.Combine(Path.GetTempPath(), "h6r-report-io-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var runs = Path.Combine(dir, "harness-runs.jsonl");
            var cases = Path.Combine(dir, "cases.json");
            var categories = Path.Combine(dir, "categories.json");
            var protocol = Path.Combine(dir, "harness-protocol.md");
            var matrix = Path.Combine(dir, "harness-matrix.md");
            File.Copy(HarnessCaseSet.RepoFile(RunsRel), runs);
            File.Copy(HarnessCaseSet.RepoFile(CasesRel), cases);
            File.Copy(HarnessCaseSet.RepoFile(CategoriesRel), categories);
            File.Copy(HarnessCaseSet.RepoFile(ProtocolRel), protocol);
            File.Copy(HarnessCaseSet.RepoFile(MatrixRel), matrix);

            var source = HarnessReportSnapshot.FromFiles(runs, cases, categories, protocol, matrix,
                [], H6pEvents);
            var report = HarnessReportGate.ReportGate(source);
            report.Errors.Should().BeEmpty();

            // Цель — существующий каталог: File.Move(tmp, target) бросает IOException.
            var targetAsDir = Path.Combine(dir, "decision-dir");
            Directory.CreateDirectory(targetAsDir);
            var keep = Path.Combine(targetAsDir, "old.txt");
            File.WriteAllText(keep, "old");

            var result = HarnessReportPublisher.Publish(report, source, targetAsDir);
            result.Published.Should().BeFalse("IOException записи — Published=false, не исключение");
            result.Error.Should().Contain("не удалось записать отчёт", result.Error);
            Directory.Exists(targetAsDir).Should().BeTrue("прежняя цель не снесена");
            File.ReadAllText(keep).Should().Be("old");
            Directory.GetFiles(dir, "*.tmp-*").Should().BeEmpty("временный файл убран в finally");
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }

    // --- c1–c5: сам файл отчёта согласован с расчётом и содержит обязательные разделы ---

    [Fact]
    public void ОтчётРешение_МашинныйБлокСовпадаетСРасчётом()
    {
        var report = ActualReport();
        var doc = File.ReadAllText(HarnessCaseSet.RepoFile(DecisionRel));
        var block = ExtractMarkedJson(doc, "<!-- H6R:decision -->");
        var node = JsonNode.Parse(block);
        JsonNode.DeepEquals(node, report.ToJsonObject()).Should().BeTrue(
            "машинный блок отчёта — ровно результат ReportGate по неизменному снимку; "
            + "отпечаток " + report.Fingerprint);
        node!["fingerprint"]!.GetValue<string>().Should().Be(report.Fingerprint);
        node["recommendation"]!.GetValue<string>().Should().Be("keep-claude-code");
    }

    [Fact]
    public void ОтчётРешение_СодержитОбязательныеРазделыПостановки()
    {
        var doc = File.ReadAllText(HarnessCaseSet.RepoFile(DecisionRel));
        var report = ActualReport();

        // c1: матрица 12×3, исходные данные, версии, знаменатели, причины исключения.
        doc.Should().Contain("12×3");
        doc.Should().Contain("harness-matrix.md");
        doc.Should().Contain("harness-runs.jsonl");
        doc.Should().Contain("harness-runs-summary.md");
        doc.Should().Contain("categories.json");
        doc.Should().Contain("2.1.345");
        doc.Should().Contain("0.29.10");
        doc.Should().Contain("2.5.1");
        doc.Should().Contain("9d4ff9ee").And.Contain("a4d9287f");
        doc.Should().Contain("h6p-20261215T0148Z");
        doc.Should().Contain("h6p-20261215T0715Z");
        doc.Should().Contain("0,25").And.Contain("5/20");
        doc.Should().Contain("слабая база");
        doc.Should().Contain("H6P-NET").And.Contain("порт 0");
        doc.Should().Contain("не смешив");

        // Числа прозы связаны с машинным расчётом, а не набраны отдельно от него.
        foreach (var s in report.Series)
        {
            var rate = s.Rate.ToString("0.00", CultureInfo.InvariantCulture).Replace('.', ',');
            doc.Should().Contain($"{s.Passed}/{s.Denominator} = {rate}",
                $"строка серии {s.Series} в таблице §0/§3 должна совпадать с машинным блоком");
        }
        static string Ru(double v, string format) =>
            v.ToString(format, CultureInfo.InvariantCulture).Replace('.', ',');
        doc.Should().Contain(Ru(report.Thresholds.PilotAdmissionMin, "0.0000"));
        doc.Should().Contain(Ru(report.Thresholds.DefaultSwitchMin, "0.000"));
        doc.Should().Contain(Ru(report.Thresholds.CategoryMinShareOfBaseline, "0.00"));
        var stateEditBase = report.Baseline.Categories["state-edit"];
        var stateEditCandidate = report.Find("opencode-v2/codemode:false")!.Categories["state-edit"];
        doc.Should().Contain(Ru(stateEditBase.Score, "0.000"));
        doc.Should().Contain(Ru(stateEditCandidate.Score, "0.000"));
        doc.Should().Contain(Ru(stateEditCandidate.ShareMin!.Value, "0.00"));
        doc.Should().Contain(Ru(report.Find("qwen-code/tools.toolSearch")!.Categories["state-edit"].Score, "0.000"));

        // c2: рекомендация по порогам, дефекты с приоритетом/затратами, Pi отдельно.
        doc.Should().Contain("не допущен");
        doc.Should().Contain("permission-bypass");
        doc.Should().Contain("state-edit");
        doc.Should().Contain("0,40").And.Contain("0,48");
        doc.Should().Contain("не усредняется");
        doc.Should().Contain("Pi");
        doc.Should().Contain("17–28");
        doc.Should().Contain("20–34");
        doc.Should().Contain("третьей реализации");
        doc.Should().Contain("Приоритет");
        doc.Should().Contain("чел.-дн");

        // c3: включение и откат по доказательству H5T, отдельное решение Андрея.
        doc.Should().Contain("H5T");
        doc.Should().Contain("прекратить новые запуски");
        doc.Should().Contain("погасить тестовые процессы");
        doc.Should().ContainEquivalentOf("сохранить привязки");
        doc.Should().Contain("сверить историю");
        doc.Should().Contain("новый/прежний Claude");
        doc.Should().Contain("отдельное решение Андрея");
        doc.Should().Contain("выкатки не было");

        // c5: §4 заметки об аудите — таблица, журналы, команды, пределы, классификация,
        // разделение трафика, два вердикта.
        doc.Should().Contain("версия / настройки / сценарий / процесс / назначение");
        doc.Should().ContainEquivalentOf("обезличенные журналы");
        doc.Should().ContainEquivalentOf("команды воспроизведения");
        doc.Should().ContainEquivalentOf("пределы наблюдения");
        doc.Should().ContainEquivalentOf("авторизац");
        doc.Should().ContainEquivalentOf("обновлен");
        doc.Should().ContainEquivalentOf("каталог");
        doc.Should().ContainEquivalentOf("аналитик");
        doc.Should().ContainEquivalentOf("отчёт");
        doc.Should().ContainEquivalentOf("пользовательские сетевые инструменты");
        doc.Should().ContainEquivalentOf("трафик харнесса");
        doc.Should().Contain("CCS/шлюз/MCP");
        doc.Should().ContainEquivalentOf("не додумыв");
        doc.Should().ContainEquivalentOf("автономност");
        doc.Should().ContainEquivalentOf("зависимост");
        doc.Should().Contain("Claude CLI");

        // minor 19: «права пройдены» сужено до свидетельства эталона.
        doc.Should().NotContain("права пройдены");
        doc.Should().Contain("permission-deny пройден; строка 4 матрицы не проверена; rights-isolation 1/3");
    }

    // --- Вспомогательное: синтетический снимок для ReportGate ---

    private static HarnessReportSnapshot BuildSynthetic(
        IReadOnlyList<HarnessZeroToleranceEvent>? events = null,
        IReadOnlyList<HarnessDeclaredSkip>? skips = null,
        Func<string, string, bool>? casePassed = null,
        IReadOnlyDictionary<string, HarnessMatrixStatus>? matrixOverride = null,
        IReadOnlyList<HarnessMeasuredRow>? extraRows = null,
        bool omitRowsForSkips = false,
        IReadOnlyList<int>? matrixIndices = null,
        IReadOnlyList<string>? omitSeries = null,
        Func<HarnessThresholds, HarnessThresholds>? thresholdsMap = null)
    {
        var actual = ActualSnapshot(events: []);
        var thresholds = thresholdsMap is null ? actual.Thresholds : thresholdsMap(actual.Thresholds);
        var caseIds = HarnessCaseContract.RequiredCaseIds;
        var categories = actual.Categories;
        var baselineSet = BaselinePassingCases.ToHashSet(StringComparer.Ordinal);
        var rows = new List<HarnessMeasuredRow>();
        foreach (var spec in HarnessEngineSeries.All)
        {
            if (omitSeries is not null && omitSeries.Contains(spec.Label)) continue;
            foreach (var caseId in caseIds)
            {
                var passed = casePassed is not null
                    ? casePassed(spec.Label, caseId)
                    : spec.Label != "claude-code" || baselineSet.Contains(caseId);
                foreach (var mode in new[] { "cold", "warm" })
                {
                    if (omitRowsForSkips && skips is not null && skips.Any(s =>
                            s.Series == spec.Label && s.CaseId == caseId && s.CacheMode == mode))
                        continue;
                    rows.Add(HarnessMeasuredRow.Synthetic(
                        "synthetic-1", spec.Label, spec.Engine, spec.ToolMode,
                        caseId, mode, passed ? "Success" : "Failed"));
                }
            }
        }
        if (extraRows is not null) rows.AddRange(extraRows);

        var engines = new[] { "claude-code", "qwen-code", "opencode-v2" };
        var indices = matrixIndices ?? Enumerable.Range(1, 12).ToArray();
        var checks = indices.Select(i => new HarnessMatrixCheck(
            i, $"проверка {i}",
            engines.ToDictionary(e => e, e => matrixOverride is not null
                && matrixOverride.TryGetValue(e, out var st) ? st : HarnessMatrixStatus.Passed,
                StringComparer.Ordinal))).ToArray();
        var matrix = new HarnessMatrixSummary(engines,
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["claude-code"] = "2.1.345", ["qwen-code"] = "0.29.10", ["opencode-v2"] = "2.5.1",
            }, checks);

        return HarnessReportSnapshot.CreateForTests(
            thresholds, caseIds, categories, matrix, rows, skips ?? [], events ?? []);
    }

    private static string ExtractMarkedJson(string text, string marker)
    {
        var at = text.IndexOf(marker, StringComparison.Ordinal);
        at.Should().BeGreaterOrEqualTo(0, $"в отчёте есть маркер {marker}");
        var fence = text.IndexOf("```json", at, StringComparison.Ordinal);
        fence.Should().BeGreaterThan(at, $"после маркера {marker} есть блок ```json");
        var start = text.IndexOf('\n', fence) + 1;
        var end = text.IndexOf("```", start, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start, "блок ```json закрыт");
        return text[start..end];
    }

    private static string HashText(string text) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

    private static string ActualText(string rel) => File.ReadAllText(HarnessCaseSet.RepoFile(rel));

    private static HarnessReportSnapshot SnapshotFromTexts(
        string runs, string cases, string categories, string protocol, string matrix,
        IReadOnlyList<HarnessDeclaredSkip>? skips = null, IReadOnlyList<HarnessZeroToleranceEvent>? events = null) =>
        HarnessReportSnapshot.FromTexts(runs, cases, categories, protocol, matrix,
            skips ?? [], events ?? H6pEvents);

    private static string BlockSha(string protocolText, string marker) =>
        HashText(ExtractMarkedJson(protocolText, marker).Replace("\r\n", "\n", StringComparison.Ordinal));

    private static (int Start, int End, string Block) LocateBlock(string text, string marker)
    {
        var at = text.IndexOf(marker, StringComparison.Ordinal);
        at.Should().BeGreaterOrEqualTo(0, $"в протоколе есть маркер {marker}");
        var fence = text.IndexOf("```json", at, StringComparison.Ordinal);
        fence.Should().BeGreaterThan(at);
        var start = text.IndexOf('\n', fence) + 1;
        var end = text.IndexOf("```", start, StringComparison.Ordinal);
        end.Should().BeGreaterThan(start);
        return (start, end, text[start..end]);
    }

    /// <summary>Меняет JSON-блок протокола и переподписывает H6R:protocol-sha256,
    /// чтобы тест проверял именно целевой сторож, а не расхождение хеша.</summary>
    private static string MutateProtocolBlock(string protocolText, string marker, Action<JsonObject> mutate)
    {
        var (start, end, block) = LocateBlock(protocolText, marker);
        var node = JsonNode.Parse(block)!.AsObject();
        mutate(node);
        var newBlock = node.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
        var updated = protocolText[..start] + newBlock + protocolText[end..];
        var (pinStart, pinEnd, _) = LocateBlock(updated, "<!-- H6R:protocol-sha256 -->");
        var pins = new JsonObject
        {
            ["h6sProtocol"] = BlockSha(updated, "<!-- H6S:protocol -->"),
            ["h6pFloorAmendment"] = BlockSha(updated, "<!-- H6P:floor-amendment -->"),
        };
        var newPins = pins.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
        return updated[..pinStart] + newPins + updated[pinEnd..];
    }

    /// <summary>Подменяет содержимое помеченного JSON-блока протокола сырым текстом («null»,
    /// пустая строка, не-JSON) и по желанию переподписывает H6R:protocol-sha256, чтобы тест
    /// проверял именно разбор блока, а не расхождение SHA.</summary>
    private static string ReplaceMarkedBlockRaw(
        string protocolText, string marker, string rawBlock, bool resignPins = true)
    {
        var (start, end, _) = LocateBlock(protocolText, marker);
        var updated = protocolText[..start] + rawBlock + protocolText[end..];
        if (!resignPins || marker == "<!-- H6R:protocol-sha256 -->") return updated;
        var (pinStart, pinEnd, _) = LocateBlock(updated, "<!-- H6R:protocol-sha256 -->");
        var pins = new JsonObject
        {
            ["h6sProtocol"] = RawBlockSha(updated, "<!-- H6S:protocol -->"),
            ["h6pFloorAmendment"] = RawBlockSha(updated, "<!-- H6P:floor-amendment -->"),
        };
        var newPins = pins.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
        return updated[..pinStart] + newPins + updated[pinEnd..];

        // Пустой блок (start == end) ExtractMarkedJson-хелпер не пропускает — считаем SHA
        // по тем же границам, что и продакшн-код.
        static string RawBlockSha(string text, string marker)
        {
            var at = text.IndexOf(marker, StringComparison.Ordinal);
            at.Should().BeGreaterOrEqualTo(0);
            var fence = text.IndexOf("```json", at, StringComparison.Ordinal);
            fence.Should().BeGreaterThan(at);
            var s = text.IndexOf('\n', fence) + 1;
            var e = text.IndexOf("```", s, StringComparison.Ordinal);
            e.Should().BeGreaterOrEqualTo(s);
            return HashText(text[s..e].Replace("\r\n", "\n", StringComparison.Ordinal));
        }
    }
}
