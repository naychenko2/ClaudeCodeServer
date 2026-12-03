using System.Globalization;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Точка текущего недельного окна: полный момент снимка (UTC) и процент утилизации.
// Момент — полный DateTime, не дата: сравнение с сбросом идёт по полным меткам,
// даже если в карточке видны только даты (макет «Г · Как показать прогноз»).
public sealed record WindowPoint(DateTime Timestamp, double Pct);

// Прогноз ТЕКУЩЕГО недельного окна подписки (вариант Г). ЧИСТАЯ функция: вход — снимки
// UsageService, выход — описание для карточки. Дату оплаты в расчёт не берём: оплата
// недельное окно не обнуляет.
public sealed record WindowForecast
{
    public required DateTime ResetsAt { get; init; }
    public required IReadOnlyList<WindowPoint> Points { get; init; }
    // Момент, когда линия доходит до 100 % — заполняется ТОЛЬКО если пересечение строго
    // раньше сброса (сравнение полных DateTime). Иначе null.
    public DateTime? CrossingAt { get; init; }
    // Оценка утилизации к моменту сброса (пунктир обрывается на сбросе), 0..100 — та же
    // шкала, что у points[].pct: фронт не умножает. null — когда последняя точка уже
    // ≥100 % (только фактические снимки) или когда пересечение есть (там оценка не нужна).
    public double? PctAtReset { get; init; }
    // Хватит ли текущего темпа до сброса (наклон ≤ 0 или пересечение не раньше сброса).
    public bool WillLastToReset { get; init; }

    // Надёжность оценки: минимум столько снимков с утилизацией…
    public const int MinPoints = 3;
    // …и размах между первым и последним не меньше этого (по короткому окну темп не считается).
    public static readonly TimeSpan MinSpan = TimeSpan.FromHours(6);

    // Собирает прогноз по снимкам одного ключа подписки (UsageService.GetAllBySubscription()[key]).
    // null — текущего окна нет (все сброшены), данных недостаточно или они ненадёжны:
    // фронт без пунктира и даты показывает прежнюю историю дневных пиков.
    public static WindowForecast? Build(IEnumerable<UsageSnapshot> snapshots, DateTime now)
    {
        // Только недельные окна с утилизацией и разборчивым сбросом; группировка — по
        // РАЗОБРАННОМУ resetsAt (UTC), не по сырой строке (один момент в двух форматах —
        // одна группа).
        var groups = new Dictionary<DateTime, List<UsageSnapshot>>();
        foreach (var s in snapshots)
        {
            if (s.LimitType != "seven_day" || s.Utilization is null) continue;
            if (!TryParseUtc(s.ResetsAt, out var resetsAt)) continue;
            // Первая точка группы тоже должна попасть в список (TryAdd один раз не Add).
            if (!groups.TryGetValue(resetsAt, out var list)) groups[resetsAt] = list = [];
            list.Add(s);
        }

        // Текущее окно — несброшенная группа с самым поздним снимком; таких нет — прогноза нет.
        var current = groups
            .Where(kv => kv.Value.Any(s => s.Timestamp <= now) && kv.Key > now)
            .OrderByDescending(kv => kv.Value.Max(s => s.Timestamp))
            .FirstOrDefault();
        if (current.Value is null) return null;
        var resets = current.Key;

        var points = current.Value
            .OrderBy(s => s.Timestamp)
            .Select(s => new WindowPoint(s.Timestamp, s.Utilization!.Value * 100.0))
            .ToList();
        if (points.Count < MinPoints) return null;
        var firstAt = points[0].Timestamp;
        var lastAt = points[^1].Timestamp;
        if (lastAt - firstAt < MinSpan) return null;

        // Расчёт — в долях (0..1), как в формулах макета; точки наружу — проценты.
        var lastU = points[^1].Pct / 100.0;

        // Последняя точка уже ≥100 % — окна хватит не предсказываем: только факт.
        if (lastU >= 1.0)
            return new WindowForecast {
                ResetsAt = resets,
                Points = points,
                WillLastToReset = false,
            };

        var slopePerHour = (lastU - points[0].Pct / 100.0) / (lastAt - firstAt).TotalHours; // долей за час
        if (slopePerHour <= 0)
        {
            // Темп нулевой или падающий — дата исчерпания не выдумывается, «хватит до сброса».
            return new WindowForecast {
                ResetsAt = resets,
                Points = points,
                CrossingAt = null,
                PctAtReset = ClampPct(lastU + slopePerHour * (resets - lastAt).TotalHours),
                WillLastToReset = true,
            };
        }

        var crossing = lastAt + TimeSpan.FromHours((1.0 - lastU) / slopePerHour);
        // Строго раньше сброса — по полным меткам: тот же календарный день, но пересечение
        // позже сброса — уже «сброс раньше», даты нет.
        if (crossing < resets)
            return new WindowForecast {
                ResetsAt = resets,
                Points = points,
                CrossingAt = crossing,
                WillLastToReset = false,
            };

        return new WindowForecast {
            ResetsAt = resets,
            Points = points,
            CrossingAt = null,
            PctAtReset = ClampPct(lastU + slopePerHour * (resets - lastAt).TotalHours),
            WillLastToReset = true,
        };
    }

    // Разбор ISO-строки сброса в UTC — тот же признак, что IsExpired в UsageService.
    private static bool TryParseUtc(string? raw, out DateTime value)
        => DateTime.TryParse(raw, CultureInfo.InvariantCulture,
            DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out value);

    // Оценка наружу — проценты 0..100 (та же шкала, что points[].pct): расчёт внутри в долях,
    // перевод в проценты — в одном этом месте.
    private static double ClampPct(double ratio) => Math.Clamp(ratio, 0.0, 1.0) * 100.0;
}
