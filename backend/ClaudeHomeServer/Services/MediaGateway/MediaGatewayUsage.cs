using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Services.MediaHistory;

namespace ClaudeHomeServer.Services.MediaGateway;

// Статистика ключа инсталляции (§Д2): считается из журнала истории медиа (ADR-030) по
// происхождению прогона — Origin.Source = media-gateway и OwnerId "gw:<installId>" (шлюз
// ставит владельца сам, отдельного поля в журнале нет). Промпт и результат площадки в
// журнале не лежат (§5), поэтому статистика — только счётчики, время и исходы.
//
// «Всего» ограничено окном журнала: индекс истории читает 7 файлов дня, т.е. 7 дней на диске.
// Считаются записи журнала, а не постановки: один прогон = одна запись по уникальному prompt_id
// шва, поэтому две задачи ключа дают два прогона и идемпотентный Register их не схлопывает.
// Среднее время — по завершённым прогонам с известной длительностью (RunSeconds задан);
// прогоны без finished в среднее не идут. LastUsedAt — последнее известное событие записи.
public sealed record MediaGatewayUsage(
    int TotalRuns,
    int RunsLast24Hours,
    IReadOnlyDictionary<string, int> RunsByKind,
    IReadOnlyDictionary<string, int> RunsLast24HoursByKind,
    // М2б: GPU-секунды прогонов ключа за 24 ч по виду (image/video/audio) —
    // сумма RunSeconds записей окна, прогону без длительности 0
    IReadOnlyDictionary<string, int> GpuSecondsLast24HoursByKind,
    int? AverageRunSeconds,
    DateTimeOffset? LastUsedAt)
{
    public static MediaGatewayUsage Empty { get; } = new(
        0, 0,
        new Dictionary<string, int>(StringComparer.Ordinal),
        new Dictionary<string, int>(StringComparer.Ordinal),
        new Dictionary<string, int>(StringComparer.Ordinal),
        null, null);
}

// Нагрузка стенда за сутки (М2б): сколько GPU-времени забирает площадка и как от неё
// ждут наши. Только измерение — квот и отказов по нагрузке нет (решение Андрея).
// GpuSecondsLast24Hours — все GPU-секунды стенда за 24 ч (сумма RunSeconds записей окна,
// любой источник); GatewayGpuSecondsLast24Hours — из них прогоны площадки
// (Origin.Source = media-gateway); OwnWaitP95SecondsLast24Hours — 95-й перцентиль
// ожидания очереди (StartedAt − EnqueuedAt) у НЕ-шлюзовых прогонов окна,
// null — не-шлюзовых прогонов с известными обоими временами нет.
public sealed record MediaStandLoad(
    int GpuSecondsLast24Hours,
    int GatewayGpuSecondsLast24Hours,
    int? OwnWaitP95SecondsLast24Hours);

// Расчёт по записям истории — чистая функция от среза журнала и «сейчас» (мутаций нет,
// часы приходят параметром). Окно суточной статистики — [now - 24 ч, +∞):
// нижняя граница включена (событие ровно на ней входит в сутки, на секунду старше — нет),
// верхней границы нет — событие из будущего тоже войдёт.
public static class MediaGatewayUsageCalculator
{
    public static readonly TimeSpan RecentWindow = TimeSpan.FromHours(24);

    /// <summary>
    /// Статистика по перечисленным инсталляциям: записи чужих источников и чужой инсталляции
    /// пропускаются. Принадлежность — OwnerId "gw:&lt;installId&gt;": так шлюз подписывает
    /// каждую задачу сама, отдельного поля инсталляции в журнале нет.
    /// </summary>
    public static IReadOnlyDictionary<string, MediaGatewayUsage> ByInstall(
        IEnumerable<MediaHistoryRecord> records,
        IEnumerable<string> installIds,
        DateTimeOffset now)
    {
        var since = now - RecentWindow;
        var acc = new Dictionary<string, Accumulator>(StringComparer.Ordinal);
        foreach (var id in installIds)
            acc.TryAdd(id, new Accumulator());

        foreach (var record in records)
        {
            if (record.Origin is not { } origin) continue;
            if (origin.Source != LocalJobOrigin.SourceMediaGateway) continue;
            if (OwnerInstallId(origin.OwnerId) is not { } installId) continue;
            if (!acc.TryGetValue(installId, out var a)) continue;

            var at = SortTime(record);
            var kind = KindOf(origin.Kind);
            a.Total++;
            a.ByKind[kind] = a.ByKind.GetValueOrDefault(kind) + 1;
            if (at >= since)
            {
                a.Recent++;
                a.RecentByKind[kind] = a.RecentByKind.GetValueOrDefault(kind) + 1;
                // М2б: GPU-секунды окна по виду; прогон без длительности в сумму не входит
                if (record.RunSeconds is int recentSeconds)
                    a.RecentGpuSecondsByKind[kind] = a.RecentGpuSecondsByKind.GetValueOrDefault(kind) + recentSeconds;
            }

            if (record.RunSeconds is int seconds)
            {
                a.RunSeconds += seconds;
                a.RunsWithTime++;
            }

            if (at is { } time && (a.LastUsedAt is null || time > a.LastUsedAt))
                a.LastUsedAt = time;
        }

        return acc.ToDictionary(
            pair => pair.Key,
            pair => pair.Value.ToUsage(),
            StringComparer.Ordinal);
    }

    /// <summary>
    /// Нагрузка стенда за 24 ч (М2б): все GPU-секунды записей окна (любой источник), из них —
    /// прогоны площадки (Origin.Source = media-gateway); 95-й перцентиль ожидания очереди
    /// (StartedAt − EnqueuedAt) только у НЕ-шлюзовых прогонов окна. Окно то же, что у
    /// суточной статистики: [now − 24 ч, +∞), время записи — SortTime. Прогон без
    /// длительности в GPU-секунды не входит; без обоих времён ожидания — в перцентиль.
    /// </summary>
    public static MediaStandLoad Stand(IEnumerable<MediaHistoryRecord> records, DateTimeOffset now)
    {
        var since = now - RecentWindow;
        long gpuSeconds = 0;
        long gatewaySeconds = 0;
        var waits = new List<int>();

        foreach (var record in records)
        {
            if (SortTime(record) < since) continue;

            if (record.RunSeconds is int seconds)
            {
                gpuSeconds += seconds;
                if (record.Origin is { Source: LocalJobOrigin.SourceMediaGateway })
                    gatewaySeconds += seconds;
            }

            // Ожидание очереди — только у не-шлюзовых прогонов: у шлюза очередь на стороне площадки
            if (record.Origin is not { Source: LocalJobOrigin.SourceMediaGateway }
                && record.StartedAt is { } started && record.EnqueuedAt is { } enqueued)
                waits.Add(Math.Max(0, (int)(started - enqueued).TotalSeconds));
        }

        return new MediaStandLoad(
            (int)gpuSeconds,
            (int)gatewaySeconds,
            waits.Count == 0 ? null : Percentile95(waits));
    }

    // 95-й перцентиль по методу ближайшего ранга: индекс ceil(0.95·n) − 1 отсортированного ряда
    private static int Percentile95(List<int> sorted)
    {
        sorted.Sort();
        var index = (int)Math.Ceiling(0.95 * sorted.Count) - 1;
        return sorted[Math.Max(0, index)];
    }

    // Инсталляция записи — из владельца "gw:<installId>"; чужой/пустой владелец — не наша запись
    private static string? OwnerInstallId(string ownerId)
    {
        const string prefix = "gw:";
        return ownerId.StartsWith(prefix, StringComparison.Ordinal) && ownerId.Length > prefix.Length
            ? ownerId[prefix.Length..]
            : null;
    }

    // Вид медиа. Шлюз v1 исторически писал в Kind место применения (persona-avatar,
    // image-editor) — это не вид медиа; все такие прогоны шлюза — изображения.
    private static string KindOf(string kind) =>
        kind is InstallationLimits.KindImage or InstallationLimits.KindVideo or InstallationLimits.KindAudio
            ? kind
            : InstallationLimits.KindImage;

    // Время записи: завершение, иначе начало, иначе постановка (как в индексе истории)
    private static DateTimeOffset SortTime(MediaHistoryRecord r) =>
        r.FinishedAt ?? r.StartedAt ?? r.EnqueuedAt ?? DateTimeOffset.MinValue;

    private sealed class Accumulator
    {
        public int Total;
        public int Recent;
        public long RunSeconds;
        public int RunsWithTime;
        public DateTimeOffset? LastUsedAt;
        public readonly Dictionary<string, int> ByKind = new(StringComparer.Ordinal);
        public readonly Dictionary<string, int> RecentByKind = new(StringComparer.Ordinal);
        public readonly Dictionary<string, int> RecentGpuSecondsByKind = new(StringComparer.Ordinal);

        public MediaGatewayUsage ToUsage() => new(
            Total,
            Recent,
            ByKind,
            RecentByKind,
            RecentGpuSecondsByKind,
            RunsWithTime == 0 ? null : (int)Math.Round((double)RunSeconds / RunsWithTime),
            LastUsedAt);
    }
}

// Источник записей для статистики: индекс истории медиа (Main). Load() ленивый, как в
// контроллере истории. Часы — в тестах подменяются, в бою системные.
public sealed class MediaGatewayUsageService(MediaHistoryIndex history, TimeProvider? time = null)
{
    private readonly TimeProvider _time = time ?? TimeProvider.System;

    public IReadOnlyDictionary<string, MediaGatewayUsage> DescribeAll(IEnumerable<string> installIds)
    {
        history.Load();
        return MediaGatewayUsageCalculator.ByInstall(history.All(), installIds, _time.GetUtcNow());
    }

    // Нагрузка стенда за сутки (М2б): GPU-секунды, доля шлюза, p95 ожидания наших прогонов
    public MediaStandLoad DescribeStand()
    {
        history.Load();
        return MediaGatewayUsageCalculator.Stand(history.All(), _time.GetUtcNow());
    }
}
