using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Режим гигиены и совместимость со старым полем Enabled. Цена ошибки: боевой конфиг
// с Enabled:false обязан остаться Off (уборка не должна включиться сама), а Enabled:true
// без Mode — DryRun (fail-safe: сначала посмотреть, потом удалять).
public class HygieneOptionsTests
{
    [Fact]
    public void EnabledFalse_БезMode_ЕстьOff()
    {
        HygieneOptions.ResolveMode(enabled: false, mode: null).Should().Be(HygieneMode.Off);
    }

    [Fact]
    public void EnabledTrue_БезMode_ЕстьDryRun()
    {
        HygieneOptions.ResolveMode(enabled: true, mode: null).Should().Be(HygieneMode.DryRun);
    }

    [Fact]
    public void ModeDryRun_ЕстьDryRun()
    {
        HygieneOptions.ResolveMode(enabled: true, mode: "DryRun").Should().Be(HygieneMode.DryRun);
    }

    [Fact]
    public void ModeOn_ЕстьOn()
    {
        HygieneOptions.ResolveMode(enabled: true, mode: "On").Should().Be(HygieneMode.On);
    }

    [Fact]
    public void EnabledFalse_ПобеждаетMode_ДажеЕслиModeOn()
    {
        // Боевой конфиг с Enabled:false не должен включаться установкой Mode в конфиге
        HygieneOptions.ResolveMode(enabled: false, mode: "On").Should().Be(HygieneMode.Off);
    }

    [Fact]
    public void НераспознанныйMode_ЕстьDryRun()
    {
        HygieneOptions.ResolveMode(enabled: true, mode: "какая-то дичь").Should().Be(HygieneMode.DryRun);
    }

    private static HygieneOptions From(params (string Key, string? Value)[] settings)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(settings.Select(s => new KeyValuePair<string, string?>(s.Key, s.Value)))
            .Build();
        return HygieneOptions.From(config);
    }

    [Fact]
    public void ИзКонфига_СекцияWorktreeCleanup_Читается()
    {
        var o = From(
            ("WorktreeCleanup:Enabled", "false"),
            ("WorktreeCleanup:IdleHours", "48"),
            ("WorktreeCleanup:MaxRemovalsPerPass", "7"),
            ("WorktreeCleanup:PassBudgetMinutes", "10"),
            ("WorktreeCleanup:PauseUntil", "2026-12-08T02:00:00Z"),
            ("WorktreeCleanup:OnlyProjects:0", "proj-a"),
            ("WorktreeCleanup:OnlyProjects:1", "proj-b"));

        o.Mode.Should().Be(HygieneMode.Off);
        o.IdleHours.Should().Be(48);
        o.MaxRemovalsPerPass.Should().Be(7);
        o.PassBudgetMinutes.Should().Be(10);
        o.PauseUntil.Should().Be(new DateTime(2026, 12, 8, 2, 0, 0, DateTimeKind.Utc));
        o.OnlyProjects.Should().BeEquivalentTo(["proj-a", "proj-b"]);
    }

    [Fact]
    public void ИзКонфига_ПустаяСекция_ДефолтыFailSafe()
    {
        var o = From();
        // Enabled по умолчанию true, Mode нет → DryRun; потолки — из контракта соседей
        o.Mode.Should().Be(HygieneMode.DryRun);
        o.MaxRemovalsPerPass.Should().Be(50);
        o.PassBudgetMinutes.Should().Be(45);
        o.PauseUntil.Should().BeNull();
        o.OnlyProjects.Should().BeNull();
    }

    [Fact]
    public void ИзКонфига_БитыйPauseUntil_ЕстьNull()
    {
        var o = From(("WorktreeCleanup:PauseUntil", "не дата"));
        o.PauseUntil.Should().BeNull();
    }

    [Fact]
    public void Пауза_ВБудущем_ДержитУдаление()
    {
        var o = From(("WorktreeCleanup:PauseUntil", "2026-12-08T02:00:00Z"));
        o.IsPaused(new DateTime(2026, 12, 7, 12, 0, 0, DateTimeKind.Utc)).Should().BeTrue();
        o.IsPaused(new DateTime(2026, 12, 9, 0, 0, 0, DateTimeKind.Utc)).Should().BeFalse();
    }

    // S4-д major 1: инвариант «Enabled=false побеждает Mode» распространяется и на
    // runtime-оверрайд: выключенная в конфиге уборка не поднимается PUT /settings —
    // Apply гасит режим до Off независимо от оверрайда.
    [Fact]
    public void Apply_EnabledFalse_оверрайдНеПоднимаетРежимВышеOff()
    {
        var settings = new HygieneRuntimeSettings();
        settings.SetMode(HygieneMode.On);
        settings.Apply(new HygieneOptions { Enabled = false, Mode = HygieneMode.Off })
            .Mode.Should().Be(HygieneMode.Off);
        // Контроль: при Enabled=true тот же оверрайд действует
        settings.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
            .Mode.Should().Be(HygieneMode.On);
    }

    // === S7: дневной лёгкий проход — параметры конфига ===

    [Fact]
    public void ИзКонфига_ЧитаютсяПараметрыДневногоПрохода()
    {
        var o = From(
            ("WorktreeCleanup:DayPassEnabled", "false"),
            ("WorktreeCleanup:DayFromHour", "10"),
            ("WorktreeCleanup:DayToHour", "20"),
            ("WorktreeCleanup:IdleDayHours", "3"),
            ("WorktreeCleanup:MaxLightTreesPerPass", "7"),
            ("WorktreeCleanup:LightBudgetMinutes", "10"));

        o.DayPassEnabled.Should().BeFalse();
        o.DayFromHour.Should().Be(10);
        o.DayToHour.Should().Be(20);
        o.IdleDayHours.Should().Be(3);
        o.MaxLightTreesPerPass.Should().Be(7);
        o.LightBudgetMinutes.Should().Be(10);
    }

    [Fact]
    public void ИзКонфига_ДневнойПроход_ДефолтыИКламп()
    {
        var o = From();
        // Дефолты контракта S7: окно 09:00–22:00, простой 2 ч, потолок 20 деревьев, бюджет 5 мин
        o.DayPassEnabled.Should().BeTrue();
        o.DayFromHour.Should().Be(9);
        o.DayToHour.Should().Be(22);
        o.IdleDayHours.Should().Be(2);
        o.MaxLightTreesPerPass.Should().Be(20);
        o.LightBudgetMinutes.Should().Be(5);

        // За пределами диапазона — дефолт (Clamp), не мусорное значение
        var bad = From(
            ("WorktreeCleanup:DayFromHour", "25"),
            ("WorktreeCleanup:IdleDayHours", "0"),
            ("WorktreeCleanup:LightBudgetMinutes", "9999"));
        bad.DayFromHour.Should().Be(9);
        bad.IdleDayHours.Should().Be(2);
        bad.LightBudgetMinutes.Should().Be(5);
    }

    [Fact]
    public void IsDay_ОкноПолуоткрытое_СГраницами()
    {
        var o = new HygieneOptions { DayFromHour = 9, DayToHour = 22 };
        o.IsDay(new DateTime(2026, 12, 7, 8, 59, 0)).Should().BeFalse("до начала окна");
        o.IsDay(new DateTime(2026, 12, 7, 9, 0, 0)).Should().BeTrue("граница from включена");
        o.IsDay(new DateTime(2026, 12, 7, 21, 59, 0)).Should().BeTrue("последний час окна");
        o.IsDay(new DateTime(2026, 12, 7, 22, 0, 0)).Should().BeFalse("граница to исключена");

        // Окно через полночь: 22:00–06:00
        var night = new HygieneOptions { DayFromHour = 22, DayToHour = 6 };
        night.IsDay(new DateTime(2026, 12, 7, 23, 0, 0)).Should().BeTrue();
        night.IsDay(new DateTime(2026, 12, 7, 5, 0, 0)).Should().BeTrue();
        night.IsDay(new DateTime(2026, 12, 7, 6, 0, 0)).Should().BeFalse();
        night.IsDay(new DateTime(2026, 12, 7, 21, 0, 0)).Should().BeFalse();
    }

    // Мутация-сторож: забыть скопировать дневные параметры в Apply — краснит этот тест
    [Fact]
    public void Apply_КопируетПараметрыДневногоПрохода()
    {
        var settings = new HygieneRuntimeSettings();
        var copy = settings.Apply(new HygieneOptions
        {
            DayPassEnabled = false,
            DayFromHour = 10,
            DayToHour = 20,
            IdleDayHours = 3,
            MaxLightTreesPerPass = 7,
            LightBudgetMinutes = 10,
        });

        copy.DayPassEnabled.Should().BeFalse();
        copy.DayFromHour.Should().Be(10);
        copy.DayToHour.Should().Be(20);
        copy.IdleDayHours.Should().Be(3);
        copy.MaxLightTreesPerPass.Should().Be(7);
        copy.LightBudgetMinutes.Should().Be(10);
    }

    // WithLightBudget: бюджет времени подменяется на LightBudgetMinutes, остальное — копия
    [Fact]
    public void WithLightBudget_БюджетДневногоПрохода_ОстальноеКопия()
    {
        var o = new HygieneOptions
        {
            Mode = HygieneMode.On,
            PassBudgetMinutes = 45,
            LightBudgetMinutes = 5,
            MaxLightTreesPerPass = 20,
            IdleDayHours = 2,
        };
        var light = o.WithLightBudget();
        light.PassBudgetMinutes.Should().Be(5, "бюджет дневного прохода — LightBudgetMinutes");
        light.Mode.Should().Be(HygieneMode.On);
        light.MaxLightTreesPerPass.Should().Be(20);
        light.IdleDayHours.Should().Be(2);
    }
}