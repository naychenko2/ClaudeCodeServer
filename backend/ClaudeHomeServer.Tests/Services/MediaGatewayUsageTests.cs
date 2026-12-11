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
        DateTimeOffset? finishedAt = null,
        DateTimeOffset? startedAt = null)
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
            StartedAt = startedAt,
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

    // ─── М2б: GPU-секунды по виду за 24 ч ─────────────────────────────────────────────────

    // Сумма RunSeconds окна по виду; прогон старше 24 ч в сумму не входит.
    // Мутация: убрать проверку at >= since в накоплении GPU-секунд — «старый» прогон
    // добавит 999 к image, тест краснеет.
    [Fact]
    public void GpuSecondsPoVidu_za24Chasy_StaryeNeVhodyat()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1), runSeconds: 10),
            Record("A", "image", Now.AddHours(-2), runSeconds: 20),
            Record("A", "image", Now.AddDays(-2), runSeconds: 999), // старше суток — нет
            Record("A", "video", Now.AddHours(-3), runSeconds: 30),
        };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.GpuSecondsLast24HoursByKind.Should().BeEquivalentTo(
            new Dictionary<string, int> { ["image"] = 30, ["video"] = 30 });
    }

    // Прогон без длительности в GPU-секунды не входит (в счётчик прогонов — входит)
    [Fact]
    public void GpuSecondsPoVidu_BezDlitelnostiNeVhodyat()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1)), // без RunSeconds
            Record("A", "image", Now.AddHours(-2), runSeconds: 15),
        };

        var usage = UsageOf(MediaGatewayUsageCalculator.ByInstall(records, ["A"], Now), "A");

        usage.RunsLast24Hours.Should().Be(2);
        usage.GpuSecondsLast24HoursByKind.Should().BeEquivalentTo(
            new Dictionary<string, int> { ["image"] = 15 });
    }

    // ─── М2б: Stand — нагрузка стенда за сутки ────────────────────────────────────────────

    // Доля шлюза в GPU-секундах; p95 ожидания — только по не-шлюзовым (у шлюзового
    // прогона ожидание 5000 с в перцентиль не входит). Старше суток — не считается.
    // Мутация: включать шлюзовые ожидания в p95 — вернётся 5000, тест краснеет.
    [Fact]
    public void Stand_DolyaShlyuzaIP95OzhidaniyaTolkoNeShlyuzovye()
    {
        var records = new List<MediaHistoryRecord>
        {
            // Шлюз: 100 с GPU, «ожидание» 5000 с — в наш p95 не входит
            Record("A", "image", Now.AddHours(-1), runSeconds: 100,
                startedAt: Now.AddHours(-1).AddSeconds(5000)),
        };
        // Наши: по 10 с GPU, ожидания 1..20 с → p95 ближайшего ранга = 19
        for (var i = 1; i <= 20; i++)
            records.Add(Record("A", "image", Now.AddHours(-2), runSeconds: 10,
                source: LocalJobOrigin.SourceLocalMedia,
                startedAt: Now.AddHours(-2).AddSeconds(i)));
        // Старше суток — не считается
        records.Add(Record("A", "image", Now.AddDays(-2), runSeconds: 500,
            source: LocalJobOrigin.SourceLocalMedia,
            startedAt: Now.AddDays(-2).AddSeconds(9999)));

        var stand = MediaGatewayUsageCalculator.Stand(records, Now);

        stand.GpuSecondsLast24Hours.Should().Be(100 + 20 * 10, "все GPU-секунды окна, любой источник");
        stand.GatewayGpuSecondsLast24Hours.Should().Be(100, "из них — только шлюзовые");
        stand.OwnWaitP95SecondsLast24Hours.Should().Be(19, "p95 ближайшего ранга по ряду 1..20");
    }

    // Нет записей — нули и null ожидания
    [Fact]
    public void Stand_PustoyNabor_NuliINull()
    {
        var stand = MediaGatewayUsageCalculator.Stand([], Now);

        stand.GpuSecondsLast24Hours.Should().Be(0);
        stand.GatewayGpuSecondsLast24Hours.Should().Be(0);
        stand.OwnWaitP95SecondsLast24Hours.Should().BeNull();
    }

    // Только шлюзовые прогоны с длительностями: свои ожиданий не знают → null
    [Fact]
    public void Stand_TolkoShlyuzovye_OzhidanieNull()
    {
        var records = new[]
        {
            Record("A", "image", Now.AddHours(-1), runSeconds: 50,
                startedAt: Now.AddHours(-1).AddSeconds(30)),
        };

        var stand = MediaGatewayUsageCalculator.Stand(records, Now);

        stand.GpuSecondsLast24Hours.Should().Be(50);
        stand.GatewayGpuSecondsLast24Hours.Should().Be(50);
        stand.OwnWaitP95SecondsLast24Hours.Should().BeNull("не-шлюзовых прогонов с временами нет");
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
