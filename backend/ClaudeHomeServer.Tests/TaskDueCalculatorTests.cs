using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Tests;

public class TaskDueCalculatorTests
{
    private static readonly TimeZoneInfo Moscow = TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");

    private static TaskItem Task(string? dueDate, string? dueTime = null, int? reminderMinutes = null) =>
        new() { Title = "t", DueDate = dueDate, DueTime = dueTime, ReminderMinutes = reminderMinutes };

    [Fact]
    public void DueMoment_переводит_локальный_срок_в_UTC()
    {
        // Москва UTC+3: 14:00 локальных = 11:00 UTC
        var due = TaskDueCalculator.DueMomentUtc(Task("2026-07-03", "14:00"), Moscow);
        Assert.Equal(new DateTime(2026, 7, 3, 11, 0, 0, DateTimeKind.Utc), due);
    }

    [Fact]
    public void DueMoment_без_времени_берёт_09_00_локальных()
    {
        var due = TaskDueCalculator.DueMomentUtc(Task("2026-07-03"), Moscow);
        Assert.Equal(new DateTime(2026, 7, 3, 6, 0, 0, DateTimeKind.Utc), due);
    }

    [Fact]
    public void DueMoment_null_когда_срока_нет_или_он_кривой()
    {
        Assert.Null(TaskDueCalculator.DueMomentUtc(Task(null), Moscow));
        Assert.Null(TaskDueCalculator.DueMomentUtc(Task("03.07.2026"), Moscow));
        Assert.Null(TaskDueCalculator.DueMomentUtc(Task("2026-07-03", "25:99"), Moscow));
    }

    [Fact]
    public void ReminderMoment_вычитает_офсет_из_срока()
    {
        var remind = TaskDueCalculator.ReminderMomentUtc(Task("2026-07-03", "14:00", reminderMinutes: 60), Moscow);
        Assert.Equal(new DateTime(2026, 7, 3, 10, 0, 0, DateTimeKind.Utc), remind);
    }

    [Fact]
    public void ReminderMoment_ноль_означает_в_момент_срока()
    {
        var remind = TaskDueCalculator.ReminderMomentUtc(Task("2026-07-03", "14:00", reminderMinutes: 0), Moscow);
        Assert.Equal(new DateTime(2026, 7, 3, 11, 0, 0, DateTimeKind.Utc), remind);
    }

    [Fact]
    public void ReminderMoment_null_без_настроенного_напоминания()
    {
        Assert.Null(TaskDueCalculator.ReminderMomentUtc(Task("2026-07-03", "14:00"), Moscow));
    }

    [Fact]
    public void ResolveTimeZone_фолбэк_на_UTC_для_мусора()
    {
        Assert.Equal(TimeZoneInfo.Utc, TaskDueCalculator.ResolveTimeZone(null));
        Assert.Equal(TimeZoneInfo.Utc, TaskDueCalculator.ResolveTimeZone("Mars/Olympus_Mons"));
        Assert.Equal("Europe/Moscow", TaskDueCalculator.ResolveTimeZone("Europe/Moscow").Id);
    }

    // ─── Переходы на летнее/зимнее время (Europe/Berlin: CET +1 / CEST +2) ────
    // 2026: spring-forward 29.03 (02:00→03:00), fall-back 25.10 (03:00→02:00)

    private static readonly TimeZoneInfo Berlin = TimeZoneInfo.FindSystemTimeZoneById("Europe/Berlin");

    [Fact]
    public void DueMoment_летом_и_зимой_даёт_разный_UTC_офсет()
    {
        // Лето: CEST +2 → 09:00 локальных = 07:00 UTC
        var summer = TaskDueCalculator.DueMomentUtc(Task("2026-07-01", "09:00"), Berlin);
        Assert.Equal(new DateTime(2026, 7, 1, 7, 0, 0, DateTimeKind.Utc), summer);

        // Зима: CET +1 → 09:00 локальных = 08:00 UTC
        var winter = TaskDueCalculator.DueMomentUtc(Task("2026-01-15", "09:00"), Berlin);
        Assert.Equal(new DateTime(2026, 1, 15, 8, 0, 0, DateTimeKind.Utc), winter);
    }

    [Fact]
    public void DueMoment_несуществующее_время_spring_forward_не_бросает()
    {
        // 29.03.2026 02:30 в Берлине не существует (часы прыгают 02:00→03:00).
        // GetUtcOffset для invalid time документированно берёт офсет стандартного времени (+1)
        var due = TaskDueCalculator.DueMomentUtc(Task("2026-03-29", "02:30"), Berlin);
        Assert.Equal(new DateTime(2026, 3, 29, 1, 30, 0, DateTimeKind.Utc), due);
    }

    [Fact]
    public void DueMoment_двойное_время_fall_back_берёт_стандартный_офсет()
    {
        // 25.10.2026 02:30 в Берлине случается дважды (CEST 00:30 UTC и CET 01:30 UTC).
        // Для ambiguous time GetUtcOffset берёт офсет стандартного времени (+1) → 01:30 UTC
        var due = TaskDueCalculator.DueMomentUtc(Task("2026-10-25", "02:30"), Berlin);
        Assert.Equal(new DateTime(2026, 10, 25, 1, 30, 0, DateTimeKind.Utc), due);
    }

    [Fact]
    public void ReminderMoment_через_границу_DST_вычитается_в_UTC()
    {
        // Срок 29.03.2026 12:00 CEST (+2) = 10:00 UTC; напоминание за 12 часов.
        // Офсет вычитается из UTC-момента срока: 28.03 22:00 UTC (локально это 23:00 CET,
        // между напоминанием и сроком проходит 12 реальных часов, а не 13 «настенных»)
        var remind = TaskDueCalculator.ReminderMomentUtc(
            Task("2026-03-29", "12:00", reminderMinutes: 12 * 60), Berlin);
        Assert.Equal(new DateTime(2026, 3, 28, 22, 0, 0, DateTimeKind.Utc), remind);
    }

    [Fact]
    public void ReminderMoment_fall_back_вычитается_в_UTC()
    {
        // Срок 25.10.2026 12:00 CET (+1) = 11:00 UTC; напоминание за 12 часов = 24.10 23:00 UTC
        var remind = TaskDueCalculator.ReminderMomentUtc(
            Task("2026-10-25", "12:00", reminderMinutes: 12 * 60), Berlin);
        Assert.Equal(new DateTime(2026, 10, 24, 23, 0, 0, DateTimeKind.Utc), remind);
    }

    // --- Эхо срока в ответе мутаций (задача 30f6a219) ---

    [Fact]
    public void DueEchoText_показывает_момент_пояса_и_остаток()
    {
        // now = 07.12 17:00 UTC = 20:00 МСК; срок 22:00 МСК — «через 2 ч»
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        var echo = TaskDueCalculator.DueEchoText(Task("2026-12-07", "22:00"), Moscow, now);
        Assert.Equal("сработает 2026-12-07 22:00 Europe/Moscow — через 2 ч 0 мин", echo);
    }

    [Fact]
    public void DueEchoText_без_времени_поясняет_дефолт_09_00()
    {
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        // 08.12 09:00 МСК = 06:00 UTC → 13 ч от now (07.12 17:00 UTC)
        var echo = TaskDueCalculator.DueEchoText(Task("2026-12-08"), Moscow, now);
        Assert.Equal("сработает 2026-12-08 09:00 Europe/Moscow (время дня по умолчанию 09:00) — через 13 ч 0 мин", echo);
    }

    [Fact]
    public void DueEchoText_прошедший_срок_говорит_об_этом_прямо()
    {
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        // 12:00 МСК того же дня = 09:00 UTC — на 8 часов раньше now
        var echo = TaskDueCalculator.DueEchoText(Task("2026-12-07", "12:00"), Moscow, now);
        Assert.Equal("сработает 2026-12-07 12:00 Europe/Moscow — уже в прошлом", echo);
    }

    [Fact]
    public void DueEchoText_кривой_срок_даёт_null()
    {
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        Assert.Null(TaskDueCalculator.DueEchoText(Task("07.12.2026"), Moscow, now));
        Assert.Null(TaskDueCalculator.DueEchoText(Task(null), Moscow, now));
    }

    [Fact]
    public void DueEchoText_дальние_сроки_в_днях_и_часах()
    {
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        // 10.12 17:00 МСК = 14:00 UTC → 2 д 21 ч от now (ветка ≥48 ч: «д», а не «ч»;
        // дробные TotalDays форматом "0" округлили бы до 3 — floor обязан быть)
        var echo = TaskDueCalculator.DueEchoText(Task("2026-12-10", "17:00"), Moscow, now);
        Assert.Equal("сработает 2026-12-10 17:00 Europe/Moscow — через 2 д 21 ч", echo);
    }

    [Fact]
    public void ReminderEchoText_показывает_момент_напоминания()
    {
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        var echo = TaskDueCalculator.ReminderEchoText(Task("2026-12-07", "22:00", reminderMinutes: 30), Moscow, now);
        Assert.Equal("напоминание 2026-12-07 21:30 Europe/Moscow — через 1 ч 30 мин", echo);
    }

    [Fact]
    public void ReminderEchoText_null_без_напоминания_или_кривого_срока()
    {
        var now = new DateTimeOffset(2026, 12, 7, 17, 0, 0, TimeSpan.Zero);
        Assert.Null(TaskDueCalculator.ReminderEchoText(Task("2026-12-07", "22:00"), Moscow, now));
        Assert.Null(TaskDueCalculator.ReminderEchoText(Task("07.12.2026", reminderMinutes: 30), Moscow, now));
    }
}
