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
}