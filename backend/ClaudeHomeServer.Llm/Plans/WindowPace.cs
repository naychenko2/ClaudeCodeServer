using System.Globalization;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Прогноз окна квоты (вариант А — темп СРЕДНИЙ с начала окна): единственное место расчёта.
// Читают его PlanSignal (сигналы карточки), ProviderPlanService (PlanStatus.WindowPace) и
// карточка использования (SubscriptionUsage.WindowPaces). ЧИСТАЯ функция: вход — снимки и
// текущий момент, выход — описание для карточки; текст человеку собирает фронт.
//
// Порог «окно только началось» (MinElapsedShare) — ЕДИНСТВЕННЫЙ: второй копии порога нет
// ни здесь же, ни в TS, ни в вызывающих.
public static class WindowPace
{
    // Меньше этой доли окна прошло — темп не считается: короткая база раздувает прогноз
    // (первые часы окна любой темп «разгоняют» до паники).
    public const double MinElapsedShare = 0.10;

    // Типы окон подписки и их длины — ЕДИНСТВЕННЫЙ источник (хвост ревью П1): TryGetWindowLength
    // и перебор прогноза в контроллере использования читают отсюда, списка у вызывающих нет.
    private static readonly Dictionary<string, TimeSpan> WindowLengths =
        new(StringComparer.Ordinal) {
            ["five_hour"] = TimeSpan.FromHours(5),
            ["seven_day"] = TimeSpan.FromDays(7),
        };

    // Типы окон, по которым строится прогноз (порядок перебора значения не имеет: прогноз
    // складывается в словарь по типу).
    public static IReadOnlyCollection<string> SubscriptionWindowTypes => WindowLengths.Keys;

    // Длина окна по типу лимита: начало окна = resetsAt − windowLength.
    public static bool TryGetWindowLength(string limitType, out TimeSpan length) =>
        WindowLengths.TryGetValue(limitType, out length);

    // Формула (одна):
    //   start        = resetsAt − windowLength
    //   elapsed      = clamp(now − start, 0, windowLength)
    //   elapsedShare = elapsed / windowLength
    //   projectedPct = usedPct / elapsedShare
    //   crossingAt   = now + (100 − usedPct) / (usedPct / elapsed) — только если
    //                 projectedPct > 100 и пересечение строго раньше сброса.
    // null — прогноза нет: окно сброшено (resetsAt ≤ now), окно только началось
    // (elapsedShare < MinElapsedShare) или нет утилизации (percent без доли/count/alive).
    public static WindowPaceInfo? Compute(double? usedPct, DateTime resetsAt, TimeSpan windowLength, DateTime now)
    {
        if (resetsAt <= now || windowLength <= TimeSpan.Zero) return null;
        var start = resetsAt - windowLength;
        var elapsed = TimeSpan.FromTicks(Math.Clamp((now - start).Ticks, 0, windowLength.Ticks));
        var elapsedShare = (double)elapsed.Ticks / windowLength.Ticks;
        if (elapsedShare < MinElapsedShare) return null;
        if (usedPct is not double used) return null;

        var projectedPct = used / elapsedShare;
        DateTime? crossingAt = null;
        if (projectedPct > 100.0) {
            // Время до 100 % при текущем темпе: (100 − used) / (used / elapsed).
            // При projectedPct > 100 пересечение линейного темпа всегда строго раньше
            // сброса — проверка оставлена как явное условие контракта.
            var ticksToFull = (100.0 - used) / (used / elapsed.Ticks);
            var crossing = now.AddTicks((long)ticksToFull);
            if (crossing < resetsAt) crossingAt = crossing;
        }
        return new WindowPaceInfo(
            UsedPct: used,
            ElapsedPct: elapsedShare * 100.0,
            ProjectedPct: projectedPct,
            PacePct: used / elapsed.TotalDays, // средний расход в процентных пунктах за сутки
            CrossingAt: crossingAt,
            MinutesToReset: (int)Math.Ceiling((resetsAt - now).TotalMinutes));
    }

    // Последний снимок ЖИВОГО окна данного типа (с утилизацией и разборчивым сбросом,
    // resetsAt > now) → (прогноз, факт утилизации в процентах). Факт отдаётся и без прогноза
    // (окно только началось) — сигналы карточки читают его независимо от прогноза.
    // Снимков живого окна нет — (null, null): данные сброшенного окна это история, а не
    // текущее окно.
    public static (WindowPaceInfo? Pace, double? UsedPct) ComputeLatest(
        IEnumerable<UsageSnapshot> snapshots, string limitType, DateTime now)
    {
        if (!TryGetWindowLength(limitType, out var windowLength)) return (null, null);
        UsageSnapshot? latest = null;
        var latestReset = default(DateTime);
        foreach (var s in snapshots) {
            if (!string.Equals(s.LimitType, limitType, StringComparison.OrdinalIgnoreCase)) continue;
            if (s.Utilization is null) continue;
            if (!TryParseUtc(s.ResetsAt, out var resetsAt)) continue;
            if (resetsAt <= now) continue; // окно сброшено: его данные — история
            if (latest is null || s.Timestamp > latest.Timestamp) {
                latest = s;
                latestReset = resetsAt;
            }
        }
        if (latest is null) return (null, null);
        var usedPct = latest.Utilization!.Value * 100.0;
        return (Compute(usedPct, latestReset, windowLength, now), usedPct);
    }

    // Разбор ISO-строки сброса в UTC — тот же признак, что IsExpired в UsageService.
    private static bool TryParseUtc(string? raw, out DateTime value)
        => DateTime.TryParse(raw, CultureInfo.InvariantCulture,
            DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out value);
}