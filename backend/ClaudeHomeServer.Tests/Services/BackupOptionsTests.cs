using ClaudeHomeServer.Services.Backup;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Настройки бэкапа читаются ТОЛЬКО из конфига (секция Backup в appsettings.Local.json).
// В data/app-settings.json они лежать не могут: восстановление уносит data целиком и
// откатило бы настройки собственного бэкапа вместе с данными.
public class BackupOptionsTests
{
    private static BackupOptions Build(params (string Key, string? Value)[] pairs) =>
        BackupOptions.From(new ConfigurationBuilder()
            .AddInMemoryCollection(pairs.ToDictionary(p => p.Key, p => p.Value))
            .Build());

    [Fact]
    public void БезСекции_ВыключеноИСутки()
    {
        var options = Build();

        options.Enabled.Should().BeFalse();
        options.IntervalHours.Should().Be(24);
        options.Path.Should().BeEmpty();
    }

    [Fact]
    public void ЗначенияИзКонфига_Читаются()
    {
        var options = Build(
            ("Backup:Enabled", "true"),
            ("Backup:Path", @"D:\OneDrive\CCS"),
            ("Backup:IntervalHours", "6"),
            ("Backup:SecretsPath", @"E:\secrets"));

        options.Enabled.Should().BeTrue();
        options.Path.Should().Be(@"D:\OneDrive\CCS");
        options.IntervalHours.Should().Be(6);
        options.SecretsPath.Should().Be(@"E:\secrets");
    }

    [Theory]
    [InlineData("0")]
    [InlineData("-5")]
    [InlineData("100000")]
    public void НегодныйИнтервал_ПадаетНаСутки(string value)
    {
        // Опечатка в конфиге не должна означать «снимать каждую секунду» или «никогда»
        Build(("Backup:IntervalHours", value)).IntervalHours.Should().Be(24);
    }

    [Fact]
    public void ПустойПуть_РезолвитсяВПапкуПоУмолчанию()
    {
        BackupPaths.ResolveBackupDir("", @"C:\app\data")
            .Should().Be(Path.Combine(@"C:\app\data", "backups"));

        // Секреты — рядом с exe, а НЕ в data: восстановление заменяет data целиком,
        // и архив секретов уехал бы в data.old вместе с ней
        BackupPaths.ResolveSecretsDir("", @"C:\app")
            .Should().Be(Path.Combine(@"C:\app", "backups-secrets"));
    }

    // ===== Ночное окно (09.12.2026) =====

    private static readonly DateTimeOffset Day = new(2026, 12, 10, 0, 0, 0, TimeSpan.Zero);

    // Москва = UTC+3: 02:30 МСК = 23:30 UTC предыдущих суток
    private static DateTimeOffset Msk(int hour, int minute = 0) =>
        Day.AddHours(hour - 3).AddMinutes(minute);

    private static BackupOptions Night(string window = "02:00-06:00") => Build(
        ("Backup:Enabled", "true"), ("Backup:Window", window), ("Backup:TimeZone", "Europe/Moscow"));

    [Fact]
    public void БезОкна_ПоведениеПрежнее()
    {
        var o = Build(("Backup:Enabled", "true"));
        var now = new DateTime(2026, 12, 10, 14, 0, 0);

        o.Window.Should().BeNull();
        o.IsDue(null, now, Msk(14)).Should().BeTrue();
        o.IsDue(now.AddHours(-23), now, Msk(14)).Should().BeFalse();
        o.IsDue(now.AddHours(-24), now, Msk(14)).Should().BeTrue();
    }

    [Fact]
    public void Окно_ДнёмНеСнимаетДажеПросроченный()
    {
        var now = new DateTime(2026, 12, 10, 14, 0, 0);
        // Ровно сегодняшний случай: рестарт днём при бэкапе старше суток
        Night().IsDue(now.AddDays(-3), now, Msk(14)).Should().BeFalse();
        Night().IsDue(null, now, Msk(14)).Should().BeFalse();
    }

    [Fact]
    public void Окно_НочьюСнимаетПросроченный()
    {
        var now = new DateTime(2026, 12, 10, 2, 30, 0);
        Night().IsDue(now.AddDays(-3), now, Msk(2, 30)).Should().BeTrue();
        Night().IsDue(null, now, Msk(2, 30)).Should().BeTrue();
    }

    [Fact]
    public void Окно_НеСползает_ВчерашнийПозднийНеМешаетРаннемуСегодня()
    {
        // Вчера сняли в 05:10, сегодня первый тик в 02:05 — прошло меньше 24 ч, но больше 24−4
        var now = new DateTime(2026, 12, 10, 2, 5, 0);
        Night().IsDue(now.AddHours(-21).AddMinutes(-5), now, Msk(2, 5)).Should().BeTrue();
    }

    [Fact]
    public void Окно_ДваждыЗаНочьНеСнимает()
    {
        var now = new DateTime(2026, 12, 10, 4, 0, 0);
        Night().IsDue(now.AddHours(-2), now, Msk(4)).Should().BeFalse();
    }

    [Fact]
    public void Окно_КонецНеВходит()
    {
        var now = new DateTime(2026, 12, 10, 6, 0, 0);
        Night().IsDue(null, now, Msk(6)).Should().BeFalse();
        Night().IsDue(null, now, Msk(5, 59)).Should().BeTrue();
    }

    [Fact]
    public void Окно_ЧерезПолночь()
    {
        var o = Night("23:00-05:00");
        var now = new DateTime(2026, 12, 10, 0, 30, 0);
        o.Window!.Length.Should().Be(TimeSpan.FromHours(6));
        o.IsDue(null, now, Msk(0, 30)).Should().BeTrue();
        o.IsDue(null, now, Msk(23, 30)).Should().BeTrue();
        o.IsDue(null, now, Msk(12)).Should().BeFalse();
    }

    [Fact]
    public void Окно_ПоясПрименяется_НеЛокальныйПроцесса()
    {
        // 02:30 по Нью-Йорку (UTC−5) = 10:30 МСК — вне окна, хотя «часы» 02:30
        var nyc = new DateTimeOffset(2026, 12, 10, 2, 30, 0, TimeSpan.FromHours(-5));
        Night().IsDue(null, DateTime.Now, nyc).Should().BeFalse();
    }

    [Theory]
    [InlineData("02:00")]
    [InlineData("2-6")]
    [InlineData("02:00-02:00")]
    [InlineData("02:00-02:30")]
    [InlineData("25:00-06:00")]
    [InlineData("мусор")]
    public void НегодноеОкно_ЗначитБезОкна(string value)
    {
        // Опечатка не должна молча выключить бэкап навсегда
        Night(value).Window.Should().BeNull();
    }

    [Fact]
    public void ВыключенныйНеСнимаетНикогда()
    {
        var o = Build(("Backup:Enabled", "false"), ("Backup:Window", "02:00-06:00"));
        o.IsDue(null, DateTime.Now, Msk(3)).Should().BeFalse();
    }
}
