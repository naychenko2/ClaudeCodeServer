using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Services.MediaHistory;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Статистика ключа медиа-шлюза (§Д2): чистая арифметика по срезу журнала истории —
/// «всего»/«за сутки» по типам, среднее время прогона, последнее использование. Отдельно —
/// несколько инсталляций, старые записи без InstallId и граница суточного окна.
/// </summary>
public class MediaGatewayUsageTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);

    // Запись истории с происхождением шлюза; времена — как их видит индекс (SortTime).
    // Инсталляция записи — только владелец "gw:<installId>", как шлюз подписывает задачи
    private static MediaHistoryRecord Record(
        string installId,
        string kind,
        DateTimeOffset enqueuedAt,
        int? runSeconds = null,
        string source = LocalJobOrigin.SourceMediaGateway,
        string? ownerId = null,
        DateTimeOffset? finishedAt = null)
    {
        return new MediaHistoryRecord("p-" + Guid.NewGuid().ToString("N"))
        {
            Origin = new LocalJobOrigin(
                ownerId ?? "gw:" + installId,
                SessionId: null,
                Kind: kind,
                Op: "generate",
                Heavy: false,
                Source: source,
                SourceJobId: "job-1"),
            EnqueuedAt = enqueuedAt,
            FinishedAt = finishedAt,
            RunSeconds = runSeconds,
        };
    }

    private static MediaGatewayUsage UsageOf(
        IReadOnlyDictionary<string, MediaGatewayUsage> all, string installId) =>
        all[installId];

    [Fact]
    public void ВсегоИЗаСуткиПоТипам()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1)),
            Record("A", "image", Now.AddHours(-2)),
            Record("A", "image", Now.AddDays(-2)),
            Record("A", "video", Now.AddHours(-3)),
        };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.TotalRuns.Should().Be(4);
        usage.RunsLast24Hours.Should().Be(3);
        usage.RunsByKind.Should().BeEquivalentTo(new Dictionary<string, int> { ["image"] = 3, ["video"] = 1 });
        usage.RunsLast24HoursByKind.Should().BeEquivalentTo(new Dictionary<string, int> { ["image"] = 2, ["video"] = 1 });
    }

    [Fact]
    public void ГраницаСуток_РовноСуткиВходит_СекундойСтаршеНет()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-24)),          // ровно граница — входит
            Record("A", "image", Now.AddHours(-24).AddSeconds(-1)), // старше — нет
        };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.TotalRuns.Should().Be(2);
        usage.RunsLast24Hours.Should().Be(1);
    }

    [Fact]
    public void ПустойНаборЗаписей_НулеваяСтатистика()
    {
        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall([], ["A"], Now), "A");

        usage.TotalRuns.Should().Be(0);
        usage.RunsLast24Hours.Should().Be(0);
        usage.RunsByKind.Should().BeEmpty();
        usage.AverageRunSeconds.Should().BeNull();
        usage.LastUsedAt.Should().BeNull();
    }

    [Fact]
    public void СреднееВремя_ПоЗавершённымСИзвестнойДлительностью()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1), runSeconds: 10, finishedAt: Now.AddMinutes(-50)),
            Record("A", "image", Now.AddHours(-2), runSeconds: 20, finishedAt: Now.AddMinutes(-90)),
            Record("A", "image", Now.AddHours(-3)), // без finished/RunSeconds — в среднее не идёт
        };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.AverageRunSeconds.Should().Be(15);
        usage.TotalRuns.Should().Be(3);
    }

    [Fact]
    public void ПоследнееИспользование_ПоПозднемуСобытию()
    {
        var last = Now.AddMinutes(-5);
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-2), finishedAt: Now.AddHours(-1)),
            Record("A", "image", Now.AddHours(-3), finishedAt: last),
        };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.LastUsedAt.Should().Be(last);
    }

    [Fact]
    public void НесколькоИнсталляций_СчётчикиНеСмешиваются()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1)),
            Record("A", "image", Now.AddHours(-2)),
            Record("B", "image", Now.AddHours(-1)),
        };

        var all = MediaGatewayUsageCalculator.ByInstall(records, ["A", "B"], Now);

        all["A"].TotalRuns.Should().Be(2);
        all["B"].TotalRuns.Should().Be(1);
    }

    [Fact]
    public void ЧужойИсточникИЧужаяИнсталляция_НеСчитаются()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1), source: LocalJobOrigin.SourceImageEditor),
            Record("B", "image", Now.AddHours(-1)),
        };

        var all = MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now);

        all["A"].TotalRuns.Should().Be(0);
    }

    [Fact]
    public void МестоПримененияВKind_СчитаетсяИзображением()
    {
        // Шлюз v1 исторически писал в Kind место применения, а не вид медиа
        var records = new[] { Record("A", MediaGatewayProtocol.KindPersonaAvatar, Now.AddHours(-1)) };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.RunsByKind.Should().ContainKey(InstallationLimits.KindImage).WhoseValue.Should().Be(1);
    }
}
