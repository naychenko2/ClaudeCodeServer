using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Plans;

// Оценщик сигнала свёрнутой карточки: границы порогов и приоритет тонов. ЧИСТЫЕ вызовы —
// вход уже собранный статус, никаких сторов и диска (тот же приём, что у PlanForecastTests).
public class PlanSignalTests
{
    private static readonly DateOnly Today = new(2026, 12, 4);

    // Пустой статус: ни даты, ни прогноза, ни остатка — сигналов не даёт.
    private static PlanStatus Base(
        DateOnly? nextPayment = null, DateOnly? eta = null,
        string? remainingSource = null, DateOnly? remainingAsOf = null,
        bool requiresConfirmation = false, string unit = ProviderPlanUnits.Money,
        WindowPaceInfo? pace = null, double? usedPct = null) => new() {
            Kind = ProviderPlanKinds.Provider,
            Key = "p",
            DisplayName = "P",
            Unit = unit,
            NextPaymentDate = nextPayment,
            EtaDate = eta,
            RemainingSource = remainingSource,
            RemainingAsOf = remainingAsOf,
            RequiresConfirmation = requiresConfirmation,
            WindowPace = pace,
            WindowUsedPct = usedPct,
        };

    // Прогноз текущего окна: факт, проекция к сбросу и (при наличии) пересечение.
    private static WindowPaceInfo PaceWith(double usedPct, double projectedPct, DateTime? crossingAt = null) =>
        new(UsedPct: usedPct, ElapsedPct: 50, ProjectedPct: projectedPct, PacePct: 1,
            CrossingAt: crossingAt, MinutesToReset: 4320);

    // === Просрочка ===

    [Fact]
    public void ПросрочкаОплаты_Risk_PaymentOverdue() {
        var s = PlanSignal.Evaluate(Base(nextPayment: Today.AddDays(-1)), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.PaymentOverdue));
    }

    [Fact]
    public void ПросрочкаПеребиваетОкно90() {
        var s = PlanSignal.Evaluate(Base(nextPayment: Today.AddDays(-1), usedPct: 95), Today);
        s!.Code.Should().Be(PlanSignal.PaymentOverdue, "просрочка — самый сильный сигнал");
    }

    // === Окно: 90/80 по факту утилизации и прогнозу (WindowPace) ===

    [Fact]
    public void ОкноРовно90_Risk_Window90() {
        var s = PlanSignal.Evaluate(Base(usedPct: 90.0), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.Window90));
    }

    [Fact]
    public void Окно89_9_Warn_Window80() {
        var s = PlanSignal.Evaluate(Base(usedPct: 89.9), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Window80));
    }

    [Fact]
    public void ОкноРовно80_Warn_Window80() {
        var s = PlanSignal.Evaluate(Base(usedPct: 80.0), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Window80));
    }

    [Fact]
    public void Окно79_9_СигналаНет() {
        var s = PlanSignal.Evaluate(Base(usedPct: 79.9), Today);
        s.Should().BeNull();
    }

    [Fact]
    public void CrossingRisk_Window90() {
        // Пересечение сброса — risk, даже когда факт ниже 90.
        var s = PlanSignal.Evaluate(
            Base(pace: PaceWith(60, 120, crossingAt: Today.AddDays(1).ToDateTime(TimeOnly.MinValue))), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.Window90));
    }

    [Fact]
    public void ProjectedWarn_Window80() {
        // Проекция к сбросу ровно 80 — warn, даже когда факт ниже 80 (граница включительна).
        var s = PlanSignal.Evaluate(Base(pace: PaceWith(40, 80.0)), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Window80));
    }

    [Fact]
    public void Окно95IPaymentЧерез2Дня_RiskOknoPerebivaetPayment3d() {
        // Окно risk сильнее платёжного warn: тон выбирается сильный, не порядок проверки.
        var s = PlanSignal.Evaluate(Base(nextPayment: Today.AddDays(2), usedPct: 95), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.Window90));
    }

    // === Прогноз раньше оплаты ===

    [Fact]
    public void EtaRansheOplaty_Risk_EtaBeforePayment() {
        var s = PlanSignal.Evaluate(
            Base(nextPayment: Today.AddDays(10), eta: Today.AddDays(5)), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.EtaBeforePayment));
    }

    [Fact]
    public void EtaRovnoVDenOplaty_NeEtaBeforePayment() {
        // Дата ровно в день оплаты — «не раньше»: eta_before_payment не звучит. При этом
        // eta_7d тоже нет (10 дней > 7) — сигнала нет вовсе, а не risk.
        var s = PlanSignal.Evaluate(
            Base(nextPayment: Today.AddDays(10), eta: Today.AddDays(10)), Today);
        s.Should().BeNull();
    }

    [Fact]
    public void EtaRansheOplatyPerebivaetOkno80() {
        // Окно warn (85) + eta раньше оплаты → risk eta_before_payment: проверка eta стоит
        // между 90 и 80, сильный тон выигрывает у слабого окна.
        var s = PlanSignal.Evaluate(
            Base(nextPayment: Today.AddDays(10), eta: Today.AddDays(5), usedPct: 85), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneRisk, PlanSignal.EtaBeforePayment));
    }

    // === ETA в горизонте недели ===

    [Fact]
    public void EtaRovno7Dney_Warn_Eta7d() {
        var s = PlanSignal.Evaluate(Base(eta: Today.AddDays(7)), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Eta7d));
    }

    [Fact]
    public void Eta8Dney_SignalaNet() {
        var s = PlanSignal.Evaluate(Base(eta: Today.AddDays(8)), Today);
        s.Should().BeNull();
    }

    // === Платёж на пороге ===

    [Fact]
    public void PaymentCherez3_Warn_Payment3d() {
        var s = PlanSignal.Evaluate(Base(nextPayment: Today.AddDays(3)), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Payment3d));
    }

    [Fact]
    public void PaymentSegodnya_Warn_Payment3d() {
        // Сегодня — не просрочка (не «< сегодня»): платёж на пороге.
        var s = PlanSignal.Evaluate(Base(nextPayment: Today), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Payment3d));
    }

    [Fact]
    public void PaymentCherez4_SignalaNet() {
        var s = PlanSignal.Evaluate(Base(nextPayment: Today.AddDays(4)), Today);
        s.Should().BeNull();
    }

    // === Ручной остаток старше 5 дней ===

    [Fact]
    public void RuchnoyOstatok5Dney_Warn_Manual5d() {
        var s = PlanSignal.Evaluate(
            Base(remainingSource: "manual", remainingAsOf: Today.AddDays(-5)), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneWarn, PlanSignal.Manual5d));
    }

    [Fact]
    public void RuchnoyOstatok4Dney_SignalaNet() {
        var s = PlanSignal.Evaluate(
            Base(remainingSource: "manual", remainingAsOf: Today.AddDays(-4)), Today);
        s.Should().BeNull();
    }

    [Fact]
    public void RuchnoyOstatokSvezhiy_BezDannih_SignalaNet() {
        // Не ручной источник — свежесть не проверяется.
        var s = PlanSignal.Evaluate(
            Base(remainingSource: "computed", remainingAsOf: Today.AddDays(-30)), Today);
        s.Should().BeNull();
    }

    // === Info ===

    [Fact]
    public void RequiresConfirmation_Info_NeedsConfirmation() {
        var s = PlanSignal.Evaluate(Base(requiresConfirmation: true), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneInfo, PlanSignal.NeedsConfirmation));
    }

    [Fact]
    public void KvotaBezSnimkov_Info_NoSnapshot() {
        var s = PlanSignal.Evaluate(Base(unit: ProviderPlanUnits.Quota), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneInfo, PlanSignal.NoSnapshot));
    }

    [Fact]
    public void KvotaSoSnimkami_BezNoSnapshot() {
        // Есть окно с данными — «смотреть есть на что», no_snapshot не звучит.
        var s = PlanSignal.Evaluate(Base(unit: ProviderPlanUnits.Quota, usedPct: 10), Today);
        s.Should().BeNull();
    }

    [Fact]
    public void KvotaOknoTolkoNachalos_FaktBezNoSnapshot() {
        // Окно только началось: прогноза нет, но факт утилизации есть — no_snapshot
        // не звучит («смотреть есть на что»).
        var s = PlanSignal.Evaluate(Base(unit: ProviderPlanUnits.Quota, usedPct: 5.0), Today);
        s.Should().BeNull();
    }

    [Fact]
    public void RequiresConfirmationPerebivaetPayment3d_Info() {
        // «Требует шага админа» читается ПЕРВЫМ: у строки без активной проекции дата
        // оплаты недействующая — платёж «через 2 дня» её не касается (критерий Б1/c3).
        var s = PlanSignal.Evaluate(Base(nextPayment: Today.AddDays(2), requiresConfirmation: true), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneInfo, PlanSignal.NeedsConfirmation));
    }

    [Fact]
    public void ProsrochkaSRequiresConfirmation_Info_NeRisk() {
        // Выбывший ключ с прошедшей датой оплаты — info/needs_confirmation, НЕ risk:
        // просрочка по недействующей дате не звучит (критерий Б1/c3).
        var s = PlanSignal.Evaluate(
            Base(nextPayment: Today.AddDays(-3), requiresConfirmation: true), Today);
        s.Should().Be(new PlanSignal(PlanSignal.ToneInfo, PlanSignal.NeedsConfirmation));
    }

    // === Пустой статус ===

    [Fact]
    public void PustoyStatus_Null() {
        PlanSignal.Evaluate(Base(), Today).Should().BeNull();
    }
}