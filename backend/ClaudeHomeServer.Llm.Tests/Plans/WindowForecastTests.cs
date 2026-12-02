using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Plans;

// Прогноз ТЕКУЩЕГО недельного окна по снимкам usage (вариант Г): пересечение 100 %
// только строго до сброса; ненадёжные окна — без оценки.
public class WindowForecastTests
{
    // Якорь теста — «сейчас»: окно строится относительно текущего момента, фиксированные
    // даты были бы тайм-бомбой.
    private static readonly DateTime Now = DateTime.UtcNow;

    private static UsageSnapshot Snap(DateTime ts, double? utilization, DateTime resetsAt) =>
        new(ts, "seven_day", utilization, "allowed", false, resetsAt.ToString("o"), SubscriptionKey: "sub-1");

    private static DateTime Reset => Now.AddDays(4);

    // Наклон по первой и последней точке: 0.10 → 0.70 за 16 ч → 0.0375/ч; 100 % — через
    // 8 ч после последней точки = Now+6ч, строго до сброса (Now+96ч).
    private static List<UsageSnapshot> RisingWindow() => [
        Snap(Now.AddHours(-18), 0.10, Reset),
        Snap(Now.AddHours(-12), 0.25, Reset),
        Snap(Now.AddHours(-6), 0.45, Reset),
        Snap(Now.AddHours(-2), 0.70, Reset),
    ];

    [Fact]
    public void Build_ПересечениеСтрогоДоСброса_ДаётДатуПересечения()
    {
        var wf = WindowForecast.Build(RisingWindow(), Now);

        wf.Should().NotBeNull();
        wf!.CrossingAt.Should().NotBeNull();
        wf.CrossingAt!.Value.Should().BeCloseTo(Now.AddHours(6), TimeSpan.FromSeconds(1));
        wf.PctAtReset.Should().BeNull(); // пересечение есть — оценка к сбросу не нужна
        wf.WillLastToReset.Should().BeFalse();
        wf.ResetsAt.Should().BeCloseTo(Reset, TimeSpan.FromSeconds(1));
        // Точки — полные моменты UTC и проценты, по возрастанию
        wf.Points.Should().HaveCount(4);
        wf.Points.Select(p => p.Pct).Should().BeInAscendingOrder();
        wf.Points.Select(p => p.Timestamp).Should().BeInAscendingOrder();
    }

    [Fact]
    public void Build_ПересечениеЗаЧасДоСбросаВТотЖеДень_ДатаЕсть_ПолныеМеткиАНеДата()
    {
        // Фиксированный момент (чистая функция принимает now явно): пересечение 16:00,
        // сброс 20:00 — один календарный день, но пересечение строго раньше. По полным
        // меткам дата есть; сравнение по DateOnly (мутация) её бы съело — тест красный.
        var now = new DateTime(2026, 12, 3, 10, 0, 0, DateTimeKind.Utc);
        var reset = new DateTime(2026, 12, 3, 20, 0, 0, DateTimeKind.Utc);
        var snapshots = new List<UsageSnapshot> {
            Snap(now.AddHours(-18), 0.10, reset),
            Snap(now.AddHours(-12), 0.25, reset),
            Snap(now.AddHours(-6), 0.45, reset),
            Snap(now.AddHours(-2), 0.70, reset),
        };

        var wf = WindowForecast.Build(snapshots, now);

        wf.Should().NotBeNull();
        // наклон 0.0375/ч → 100 % через 8 ч после последней точки = 16:00, ровно за 4 ч до сброса
        wf!.CrossingAt.Should().Be(new DateTime(2026, 12, 3, 16, 0, 0, DateTimeKind.Utc));
        wf.WillLastToReset.Should().BeFalse();
    }

    [Fact]
    public void Build_ПересечениеРовноНаСбросе_ДатыНет_ОценкаКСбросуСто()
    {
        // Тот же ряд, но сброс ровно в момент пересечения (Now+6ч): «строго раньше» не выполнено
        // — даты нет, есть оценка 100 % к сбросу. Мутация «< → <=» красит этот тест.
        var reset = Now.AddHours(6);
        var wf = WindowForecast.Build(RisingWindowWithReset(reset), Now);

        wf.Should().NotBeNull();
        wf!.CrossingAt.Should().BeNull();
        wf.PctAtReset.Should().BeApproximately(100.0, 1e-6); // шкала наружу — проценты 0..100
        wf.WillLastToReset.Should().BeTrue();
    }

    private static List<UsageSnapshot> RisingWindowWithReset(DateTime reset) => [
        Snap(Now.AddHours(-18), 0.10, reset),
        Snap(Now.AddHours(-12), 0.25, reset),
        Snap(Now.AddHours(-6), 0.45, reset),
        Snap(Now.AddHours(-2), 0.70, reset),
    ];

    [Fact]
    public void Build_ПересечениеВТотЖеДеньНоПослеСброса_ДатыНет_ОценкаКСбросуМеньшеСта()
    {
        // Наклон 0.05/ч (0.10 → 0.60 за 10 ч): 100 % — через 8 ч после последней точки
        // (Now+6ч), а сброс — раньше (Now+2ч), в тот же календарный день. По полным меткам
        // это «сброс раньше»: даты нет, есть оценка утилизации к моменту сброса (80 %).
        var reset = Now.AddHours(2);
        var snapshots = new List<UsageSnapshot> {
            Snap(Now.AddHours(-12), 0.10, reset),
            Snap(Now.AddHours(-6), 0.40, reset),
            Snap(Now.AddHours(-4), 0.50, reset),
            Snap(Now.AddHours(-2), 0.60, reset),
        };

        var wf = WindowForecast.Build(snapshots, Now);

        wf.Should().NotBeNull();
        wf!.CrossingAt.Should().BeNull();
        wf.PctAtReset.Should().BeApproximately(80.0, 1e-6); // (0.6 + 0.05×4ч) × 100
        wf.WillLastToReset.Should().BeTrue();
    }

    [Fact]
    public void Build_ОкноУжеСброшено_ПрогнозаНет()
    {
        var reset = Now.AddHours(-1); // сброс в прошлом — текущего окна нет
        var snapshots = new List<UsageSnapshot> {
            Snap(Now.AddHours(-24), 0.10, reset),
            Snap(Now.AddHours(-18), 0.40, reset),
            Snap(Now.AddHours(-6), 0.60, reset),
            Snap(Now.AddHours(-2), 0.80, reset),
        };

        WindowForecast.Build(snapshots, Now).Should().BeNull();
    }

    [Fact]
    public void Build_МеньшеТрёхТочекИлиКороткийРазмах_ПрогнозаНет()
    {
        var shortList = new List<UsageSnapshot> {
            Snap(Now.AddHours(-24), 0.10, Reset),
            Snap(Now.AddHours(-2), 0.80, Reset),
        };
        WindowForecast.Build(shortList, Now).Should().BeNull();

        var narrowSpan = new List<UsageSnapshot> {
            Snap(Now.AddHours(-3), 0.10, Reset),
            Snap(Now.AddHours(-2), 0.40, Reset),
            Snap(Now.AddHours(-1), 0.70, Reset), // размах 2 ч < 6 ч
        };
        WindowForecast.Build(narrowSpan, Now).Should().BeNull();
    }

    [Fact]
    public void Build_ПоследняяТочкаУжеСто_ТолькоФакт_БезОценки()
    {
        var snapshots = new List<UsageSnapshot> {
            Snap(Now.AddHours(-24), 0.30, Reset),
            Snap(Now.AddHours(-12), 0.70, Reset),
            Snap(Now.AddHours(-6), 0.95, Reset),
            Snap(Now.AddHours(-2), 1.00, Reset),
        };

        var wf = WindowForecast.Build(snapshots, Now);

        wf.Should().NotBeNull();
        wf!.CrossingAt.Should().BeNull();
        wf.PctAtReset.Should().BeNull(); // только фактические снимки
        wf.Points.Should().HaveCount(4);
    }

    [Fact]
    public void Build_ТемпНулевойИлиПадающий_ДатыНет_ХватитДоСброса()
    {
        var flat = new List<UsageSnapshot> {
            Snap(Now.AddHours(-24), 0.40, Reset),
            Snap(Now.AddHours(-12), 0.40, Reset),
            Snap(Now.AddHours(-2), 0.40, Reset),
        };
        var wfFlat = WindowForecast.Build(flat, Now);
        wfFlat.Should().NotBeNull();
        wfFlat!.CrossingAt.Should().BeNull();
        wfFlat.WillLastToReset.Should().BeTrue();
        wfFlat.PctAtReset.Should().BeApproximately(40.0, 1e-9);

        var falling = new List<UsageSnapshot> {
            Snap(Now.AddHours(-24), 0.60, Reset),
            Snap(Now.AddHours(-12), 0.40, Reset),
            Snap(Now.AddHours(-2), 0.20, Reset),
        };
        var wfFalling = WindowForecast.Build(falling, Now);
        wfFalling.Should().NotBeNull();
        wfFalling!.CrossingAt.Should().BeNull();
        wfFalling.WillLastToReset.Should().BeTrue();
    }

    [Fact]
    public void Build_ГруппировкаПоРазобранномуСбросу_АНеПоСыройСтроке()
    {
        // Один и тот же момент сброса в двух форматах (ISO с долями и без) — одна группа,
        // а не два «окна» по две точки, из-за которых прогноз рассыпался бы на надёжности.
        // Момент ровный (без долей): тогда обе записи — один и тот же DateTime после разбора.
        var resetEven = new DateTime(Now.Date.Ticks + (Reset - Now.Date).Ticks -
            ((Reset - Now.Date).Ticks % TimeSpan.TicksPerSecond), DateTimeKind.Utc);
        var resetIso = resetEven.ToString("o");
        var resetPlain = resetEven.ToString("yyyy-MM-ddTHH:mm:ssZ");
        var snapshots = new List<UsageSnapshot> {
            SnapRaw(Now.AddHours(-24), 0.10, resetIso),
            SnapRaw(Now.AddHours(-18), 0.40, resetPlain),
            SnapRaw(Now.AddHours(-6), 0.60, resetIso),
            SnapRaw(Now.AddHours(-2), 0.80, resetPlain),
        };

        var wf = WindowForecast.Build(snapshots, Now);

        wf.Should().NotBeNull();
        wf!.Points.Should().HaveCount(4);
    }

    private static UsageSnapshot SnapRaw(DateTime ts, double utilization, string resetsAtRaw) =>
        new(ts, "seven_day", utilization, "allowed", false, resetsAtRaw, SubscriptionKey: "sub-1");

    [Fact]
    public void Build_ДругиеОкнаИСнимкиБезУтилизации_ВРасчётНеИдут()
    {
        var otherReset = Now.AddDays(2);
        var snapshots = new List<UsageSnapshot> {
            // five_hour и снимок без utilization в расчёт не идут; seven_day с utilization — все
            new(Now.AddHours(-20), "five_hour", 0.9, "allowed", false, otherReset.ToString("o"), SubscriptionKey: "sub-1"),
            Snap(Now.AddHours(-18), null, otherReset),
            Snap(Now.AddHours(-24), 0.10, otherReset),
            Snap(Now.AddHours(-19), 0.20, otherReset),
            Snap(Now.AddHours(-12), 0.40, otherReset),
            Snap(Now.AddHours(-2), 0.70, otherReset),
        };

        var wf = WindowForecast.Build(snapshots, Now);

        wf.Should().NotBeNull();
        wf!.Points.Should().HaveCount(4); // только seven_day с utilization
        wf.ResetsAt.Should().BeCloseTo(otherReset, TimeSpan.FromSeconds(1));
    }
}
