using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Перевод локального срока задачи (DueDate/DueTime в таймзоне пользователя) в UTC-моменты
// для планировщика. Контейнер живёт в UTC — никакой математики через DateTime.Now.
public static class TaskDueCalculator
{
    // Расчётное время дня для задач без DueTime (напоминания, автозапуск исполнителя)
    public static readonly TimeOnly DefaultDueTime = new(9, 0);

    /// <summary>UTC-момент срока задачи; null — срок не задан или не парсится.</summary>
    public static DateTime? DueMomentUtc(TaskItem task, TimeZoneInfo tz)
    {
        if (task.DueDate is null) return null;
        if (!DateOnly.TryParseExact(task.DueDate, "yyyy-MM-dd", out var date)) return null;

        var time = DefaultDueTime;
        if (task.DueTime is not null && !TimeOnly.TryParseExact(task.DueTime, "HH:mm", out time))
            return null;

        var local = date.ToDateTime(time, DateTimeKind.Unspecified);
        // GetUtcOffset вместо ConvertTimeToUtc: не бросает на несуществующем локальном
        // времени (переход на летнее время), а берёт действующий офсет
        return new DateTimeOffset(local, tz.GetUtcOffset(local)).UtcDateTime;
    }

    /// <summary>UTC-момент напоминания (срок минус офсет); null — напоминание не настроено.</summary>
    public static DateTime? ReminderMomentUtc(TaskItem task, TimeZoneInfo tz) =>
        task.ReminderMinutes is int minutes
            ? DueMomentUtc(task, tz) - TimeSpan.FromMinutes(minutes)
            : null;

    /// <summary>Таймзона по IANA-иду с фолбэком на UTC (повреждённое/неизвестное значение).</summary>
    public static TimeZoneInfo ResolveTimeZone(string? ianaId) =>
        ianaId is not null && TimeZoneInfo.TryFindSystemTimeZoneById(ianaId, out var tz)
            ? tz
            : TimeZoneInfo.Utc;

    // Эхо срока в ответе mcp tasks_create/tasks_update (задача 30f6a219): CLI хода идёт
    // по поясу CCS_CHAT_TZ (например America/New_York), а срок сервер считает в поясе
    // пользователя. Без эха модель, поставив «через 2 часа» по своему локальному часу,
    // видела бы в ответе лишь dueDate/dueTime — те самые, что сама прислала, — и не
    // замечала 8-часового сдвига. Показываем фактический момент пояса пользователя и
    // остаток времени: расхождение с намерением модель видит и сама правит срок.

    /// <summary>Локальное время пояса по UTC-моменту, "yyyy-MM-dd HH:mm".</summary>
    public static string FormatLocal(DateTime utcMoment, TimeZoneInfo tz) =>
        TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(utcMoment, DateTimeKind.Utc), tz)
            .ToString("yyyy-MM-dd HH:mm");

    /// <summary>Строка-эхо срока для ответа мутации; null — срока нет или он не парсится.</summary>
    public static string? DueEchoText(TaskItem task, TimeZoneInfo tz, DateTimeOffset now)
    {
        var moment = DueMomentUtc(task, tz);
        if (moment is null) return null;
        return $"сработает {FormatLocal(moment.Value, tz)} {tz.Id}"
            + (task.DueTime is null ? " (время дня по умолчанию 09:00)" : "")
            + $" — {TimeLeftText(moment.Value, now)}";
    }

    /// <summary>Строка-эхо напоминания; null — напоминание не настроено или срок не парсится.</summary>
    public static string? ReminderEchoText(TaskItem task, TimeZoneInfo tz, DateTimeOffset now)
    {
        var moment = DueMomentUtc(task, tz);
        if (task.ReminderMinutes is not int minutes || moment is null) return null;
        var remindAt = moment.Value - TimeSpan.FromMinutes(minutes);
        return $"напоминание {FormatLocal(remindAt, tz)} {tz.Id} — {TimeLeftText(remindAt, now)}";
    }

    /// <summary>«Через N д M ч / N ч M мин / N мин / через &lt;1 мин» либо «уже в прошлом».</summary>
    private static string TimeLeftText(DateTime dueUtc, DateTimeOffset now)
    {
        var left = dueUtc - now.UtcDateTime;
        if (left < TimeSpan.Zero) return "уже в прошлом";
        if (left < TimeSpan.FromMinutes(1)) return "через <1 мин";
        if (left < TimeSpan.FromHours(1)) return $"через {left.Minutes} мин";
        // Floor, а не формат "0": TotalHours/TotalDays дробные, "0" округляет —
        // 1 ч 30 мин печаталось бы как «2 ч 30 мин» и модель видела неверный остаток
        if (left < TimeSpan.FromHours(48)) return $"через {(int)left.TotalHours} ч {left.Minutes} мин";
        return $"через {left.Days} д {left.Hours} ч";
    }
}
