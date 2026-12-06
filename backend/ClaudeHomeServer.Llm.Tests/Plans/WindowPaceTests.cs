using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Plans;

// Прогноз окна квоты (WindowPace): формула, границы «окно только началось» и «окно
// сброшено», пересечение строго раньше сброса. ЧИСТЫЕ вызовы — ни стора, ни диска
// (тот же приём, что у PlanForecastTests).
public class WindowPaceTests
{
    private static readonly DateTime Now = new(2026, 12, 4, 12, 0, 0, DateTimeKind.Utc);
    private static readonly TimeSpan Week = TimeSpan.FromDays(7);

    [Fact]
    public void Projected_UsedHalfOfElapsed_DoublesPct()
    {
        // Начало окна = Now − 3.5 дня, сброс = Now + 3.5 дня: половина окна прошла.
        // Использовано 40 % → проекция к сбросу 80 %.
        var pace = WindowPace.Compute(40.0, Now.AddDays(3.5), Week, Now);

        pace.Should().NotBeNull();
        pace!.ElapsedPct.Should().BeApproximately(50.0, 1e-6);
        pace.ProjectedPct.Should().BeApproximately(80.0, 1e-6);
        pace.CrossingAt.Should().BeNull("проекция 80 % — ниже 100 %, пересечения нет");
    }

    [Fact]
    public void Crossing_PaceAboveHundred_BeforeReset()
    {
        // 60 % за 3.5 дня → проекция 120 %: пересечение на Now + 40/(60/3.5) ≈ Now + 2.33 дня —
        // строго раньше сброса (Now + 3.5 дня).
        var pace = WindowPace.Compute(60.0, Now.AddDays(3.5), Week, Now);

        pace!.CrossingAt.Should().NotBeNull();
        pace.CrossingAt!.Value.Should().BeAfter(Now);
        pace.CrossingAt.Value.Should().BeBefore(Now.AddDays(3.5));
    }

    [Fact]
    public void Crossing_ProjectedExactlyHundred_None()
    {
        // Граница: 50 % за половину окна → проекция ровно 100 %: пересечения нет
        // (условие строгое — > 100).
        var pace = WindowPace.Compute(50.0, Now.AddDays(3.5), Week, Now);

        pace!.ProjectedPct.Should().BeApproximately(100.0, 1e-6);
        pace.CrossingAt.Should().BeNull();
    }

    [Fact]
    public void WindowJustStarted_Null()
    {
        // 0.1/7 ≈ 1.4 % окна прошло < MinElapsedShare (0.10) — темп не считается.
        WindowPace.Compute(40.0, Now.AddDays(6.9), Week, Now).Should().BeNull();
    }

    [Fact]
    public void ElapsedShareExactlyThreshold_Computed()
    {
        // Граница: ровно 10 % окна прошло (0.7 дня из 7) — считается.
        var pace = WindowPace.Compute(10.0, Now.AddDays(6.3), Week, Now);

        pace.Should().NotBeNull();
        pace!.ElapsedPct.Should().BeApproximately(10.0, 1e-6);
        pace.ProjectedPct.Should().BeApproximately(100.0, 1e-6);
    }

    [Fact]
    public void WindowReset_Null()
    {
        // resetsAt ≤ now — окно сброшено: прогноза нет.
        WindowPace.Compute(40.0, Now, Week, Now).Should().BeNull();
        WindowPace.Compute(40.0, Now.AddHours(-1), Week, Now).Should().BeNull();
    }

    [Fact]
    public void NoUtilization_Null()
    {
        // percent без доли (count/alive) — прогноза нет.
        WindowPace.Compute(null, Now.AddDays(3.5), Week, Now).Should().BeNull();
    }

    [Fact]
    public void MinutesToReset_And_PacePct()
    {
        // Сброс через 3.5 дня = 5040 минут; темп = 40 % / 3.5 дня ≈ 11.43 п.п./сутки.
        var pace = WindowPace.Compute(40.0, Now.AddDays(3.5), Week, Now);

        pace!.MinutesToReset.Should().Be(5040);
        pace.PacePct.Should().BeApproximately(40.0 / 3.5, 1e-6);
    }

    [Fact]
    public void ComputeLatest_LiveWindow_PaceAndFact()
    {
        var reset = Now.AddDays(3);
        var snaps = new[] {
            Snap("seven_day", Now.AddHours(-16), 0.45, reset),
            Snap("seven_day", Now.AddHours(-2), 0.70, reset),
            Snap("five_hour", Now.AddHours(-1), 0.30, Now.AddHours(2)),
        };

        var (pace, usedPct) = WindowPace.ComputeLatest(snaps, "seven_day", Now);

        // Последний снимок живого окна — 70 %; начало окна = сброс − 7 дней = Now − 4 дня,
        // прошло 4 из 7 долей.
        usedPct.Should().BeApproximately(70.0, 1e-6);
        pace.Should().NotBeNull();
        pace!.UsedPct.Should().BeApproximately(70.0, 1e-6);
        pace.ElapsedPct.Should().BeApproximately(4.0 / 7.0 * 100.0, 1e-6);
    }

    [Fact]
    public void ComputeLatest_JustStarted_FactWithoutForecast()
    {
        // Окно только началось (сброс = Now + 6.9 дня): факт есть, прогноз null —
        // сигналы читают факт независимо от прогноза.
        var snaps = new[] { Snap("seven_day", Now.AddHours(-2), 0.70, Now.AddDays(6.9)) };

        var (pace, usedPct) = WindowPace.ComputeLatest(snaps, "seven_day", Now);

        pace.Should().BeNull();
        usedPct.Should().BeApproximately(70.0, 1e-6);
    }

    [Fact]
    public void ComputeLatest_ResetWindow_BothNull()
    {
        // Единственный снимок принадлежит сброшенному окну: его данные — история,
        // а не текущее окно.
        var snaps = new[] { Snap("seven_day", Now.AddHours(-30), 0.70, Now.AddHours(-6)) };

        var (pace, usedPct) = WindowPace.ComputeLatest(snaps, "seven_day", Now);

        pace.Should().BeNull();
        usedPct.Should().BeNull();
    }

    private static UsageSnapshot Snap(string limitType, DateTime ts, double util, DateTime reset) =>
        new(ts, limitType, util, "allowed", false, reset.ToString("o"));
}