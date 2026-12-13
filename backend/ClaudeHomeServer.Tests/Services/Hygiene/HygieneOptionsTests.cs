using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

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
        settings.TryUpdate(new HygieneSettingsUpdate(true, HygieneMode.On, false, null, "admin"))
            .Should().BeTrue();
        settings.Apply(new HygieneOptions { Enabled = false, Mode = HygieneMode.Off })
            .Mode.Should().Be(HygieneMode.Off);
        // Контроль: при Enabled=true тот же оверрайд действует
        settings.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
            .Mode.Should().Be(HygieneMode.On);
    }

    // === S12: режим и пауза переживают рестарт (data/hygiene/settings.json) ===

    private static string MakeSettingsDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "hygiene_settings_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static HygieneRuntimeSettings MakeSettings(string path) =>
        new(new HygieneSettingsStore(), path, NullLogger<HygieneRuntimeSettings>.Instance);

    // c1: PUT режима → новый экземпляр HygieneRuntimeSettings на том же каталоге
    // даёт PUT-режим (рестарт). Мутация «не читать файл при старте» краснит этот тест.
    [Fact]
    public void Restart_РежимИзФайлаПереживаетРестарт()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            var first = MakeSettings(path);
            first.TryUpdate(new HygieneSettingsUpdate(true, HygieneMode.On, false, null, "admin"))
                .Should().BeTrue();

            // «Рестарт»: новый экземпляр на том же каталоге читает файл один раз
            var second = MakeSettings(path);
            second.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
                .Mode.Should().Be(HygieneMode.On, "режим из файла переживает рестарт");
        }
        finally { Directory.Delete(dir, true); }
    }

    // c2 (юнит-часть): Reset удаляет файл — новый экземпляр берёт режим из конфига.
    [Fact]
    public void Reset_УдаляетФайл_РежимИзКонфига()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            var first = MakeSettings(path);
            first.TryUpdate(new HygieneSettingsUpdate(true, HygieneMode.On, false, null, "admin"))
                .Should().BeTrue();

            first.Reset().Should().BeTrue();
            File.Exists(path).Should().BeFalse("DELETE убирает файл настроек");

            var second = MakeSettings(path);
            second.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
                .Mode.Should().Be(HygieneMode.DryRun, "после сброса действует конфиг");
        }
        finally { Directory.Delete(dir, true); }
    }

    // c3: Enabled=false + файл On → Off (правило Apply распространяется и на файловый оверрайд).
    [Fact]
    public void EnabledFalse_ФайлOn_естьOff()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            var first = MakeSettings(path);
            first.TryUpdate(new HygieneSettingsUpdate(true, HygieneMode.On, false, null, "admin"))
                .Should().BeTrue();

            var second = MakeSettings(path);
            second.Apply(new HygieneOptions { Enabled = false, Mode = HygieneMode.On })
                .Mode.Should().Be(HygieneMode.Off, "выключенная в конфиге уборка не поднимается файлом");
        }
        finally { Directory.Delete(dir, true); }
    }

    // c4: пауза берётся БОЛЬШАЯ из конфиг- и файловой: конфиг 10.12 + файл 12.12 → 12.12;
    // конфиг 12.12 + файл 12.11 → 12.12. Мутация «файл перекрывает конфиг» краснит.
    [Fact]
    public void Пауза_БерётсяБольшаяИзКонфигаИФайла()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        var utc = DateTimeKind.Utc;
        try
        {
            var settings = MakeSettings(path);
            settings.TryUpdate(new HygieneSettingsUpdate(false, null, true,
                new DateTime(2026, 12, 12, 0, 0, 0, utc), "admin")).Should().BeTrue();
            settings.PauseUntilEffective(new DateTime(2026, 12, 10, 0, 0, 0, utc))
                .Should().Be(new DateTime(2026, 12, 12, 0, 0, 0, utc), "пауза файла позже конфиг-паузы");

            // Файловая пауза РАНЬШЕ конфиг-паузы — побеждает конфиг (берётся большая)
            var settings2 = MakeSettings(path);
            settings2.TryUpdate(new HygieneSettingsUpdate(false, null, true,
                new DateTime(2026, 12, 11, 0, 0, 0, utc), "admin")).Should().BeTrue();
            settings2.PauseUntilEffective(new DateTime(2026, 12, 12, 0, 0, 0, utc))
                .Should().Be(new DateTime(2026, 12, 12, 0, 0, 0, utc), "конфиг-пауза позже файловой");
        }
        finally { Directory.Delete(dir, true); }
    }

    // c4: PUT pauseUntil:null и DELETE не снимают паузу из конфига — файл убирает
    // только свою паузу, конфиг-пауза продолжает действовать.
    [Fact]
    public void Пауза_PutNullИReset_НеСнимаютКонфигПаузу()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        var configPause = new DateTime(2026, 12, 10, 0, 0, 0, DateTimeKind.Utc);
        try
        {
            var settings = MakeSettings(path);
            // PUT pauseUntil:null — файловой паузы нет, конфиг-пауза действует
            settings.TryUpdate(new HygieneSettingsUpdate(false, null, true, null, "admin"))
                .Should().BeTrue();
            settings.PauseUntilEffective(configPause).Should().Be(configPause,
                "PUT pauseUntil:null снимает только файловую паузу");

            // DELETE — файла нет, конфиг-пауза действует
            settings.Reset().Should().BeTrue();
            var afterReset = MakeSettings(path);
            afterReset.PauseUntilEffective(configPause).Should().Be(configPause,
                "DELETE не снимает паузу из конфига");
        }
        finally { Directory.Delete(dir, true); }
    }

    // c5: битый файл → режим конфига, .corrupt-*.bak создан, исключения нет.
    [Fact]
    public void БитыйФайл_РежимКонфига_CorruptСоздан()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            File.WriteAllText(path, "{ это не JSON");
            var settings = MakeSettings(path);
            settings.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
                .Mode.Should().Be(HygieneMode.DryRun, "битый файл — действует конфиг");
            Directory.GetFiles(dir, "settings.json.corrupt-*.bak")
                .Should().HaveCount(1, "битый файл уходит в .corrupt-*.bak");
        }
        finally { Directory.Delete(dir, true); }
    }

    // c5: неизвестный mode в файле → Warning, файл в .corrupt, режим конфига.
    [Fact]
    public void НеизвестныйModeВФайле_РежимКонфига_CorruptСоздан()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            File.WriteAllText(path,
                """{"version":1,"mode":"какая-то дичь","pauseUntil":null,"updatedAt":"2026-12-08T00:00:00Z","updatedBy":"admin"}""");
            var settings = MakeSettings(path);
            settings.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
                .Mode.Should().Be(HygieneMode.DryRun);
            Directory.GetFiles(dir, "settings.json.corrupt-*.bak").Should().HaveCount(1);
        }
        finally { Directory.Delete(dir, true); }
    }

    // c5: version > 1 → файл не принимается (Warning, .corrupt), режим конфига.
    [Fact]
    public void ВерсияБольшеЕдиницы_РежимКонфига_CorruptСоздан()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            File.WriteAllText(path,
                """{"version":2,"mode":"On","pauseUntil":null,"updatedAt":"2026-12-08T00:00:00Z","updatedBy":"admin"}""");
            var settings = MakeSettings(path);
            settings.Apply(new HygieneOptions { Enabled = true, Mode = HygieneMode.DryRun })
                .Mode.Should().Be(HygieneMode.DryRun);
            Directory.GetFiles(dir, "settings.json.corrupt-*.bak").Should().HaveCount(1);
        }
        finally { Directory.Delete(dir, true); }
    }

    // c5: сбой записи (каталог вместо файла — File.Move не пройдёт) → TryUpdate false,
    // память не изменилась; конструктор при этом не упал (конфиг действует).
    [Fact]
    public void СбойЗаписи_TryUpdateFalse_ПамятьНеИзменилась()
    {
        var dir = MakeSettingsDir();
        var path = Path.Combine(dir, "settings.json");
        try
        {
            // По пути файла — КАТАЛОГ: атомарная запись (File.Move) об него падает
            Directory.CreateDirectory(path);
            var settings = MakeSettings(path);
            settings.ModeEffective(HygieneMode.DryRun).Should().Be(HygieneMode.DryRun,
                "файл не прочитан — действует конфиг, старт не упал");

            settings.TryUpdate(new HygieneSettingsUpdate(true, HygieneMode.On, false, null, "admin"))
                .Should().BeFalse("запись не удалась");
            settings.ModeEffective(HygieneMode.DryRun).Should().Be(HygieneMode.DryRun,
                "память не изменилась после сбоя записи");
        }
        finally { Directory.Delete(dir, true); }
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

    // === S19: потолок параллельного сбора ===

    // Потолок зажат до границ 1..64 при любом конфиге: 0 → 1, 9999 → 64 — не fallback
    // к дефолту, а clamp до границы (опечатка в конфиге сдвигает скорость, а не молча
    // возвращает 4). Нижняя граница дополнительно страхуется в рантайме: Math.Max(1, …)
    // в HygieneFanout.MapAsync.
    [Fact]
    public void ИзКонфига_CollectParallelism_ЗажатДиапазонОт1До64()
    {
        From(("WorktreeCleanup:CollectParallelism", "0")).CollectParallelism
            .Should().Be(1, "ниже нижней границы — зажат до границы");
        From(("WorktreeCleanup:CollectParallelism", "9999")).CollectParallelism
            .Should().Be(64, "выше верхней границы — зажат до границы");
        From().CollectParallelism
            .Should().Be(4, "не задан — дефолт контракта S19");
        From(("WorktreeCleanup:CollectParallelism", "8")).CollectParallelism
            .Should().Be(8, "значение в диапазоне проходит как есть");
    }

    // === S26: AllowAllProjects — осознанное разрешение уборки по всем проектам ===

    // По умолчанию флаг ВЫКЛЮЧЕН: защита S17 действует без правок конфига.
    // Мутация «дефолт true» краснит этот тест.
    [Fact]
    public void ИзКонфига_AllowAllProjects_ПоУмолчаниюFalse_ИзКонфигаЧитается()
    {
        From().AllowAllProjects.Should().BeFalse("защита по умолчанию (S17)");
        From(("WorktreeCleanup:AllowAllProjects", "true")).AllowAllProjects
            .Should().BeTrue("явное разрешение из конфига");
    }

    // Сторож копии: забыть скопировать флаг в Apply или WithLightBudget — гейт белого
    // списка молча останется заблокированным при включённом AllowAllProjects (эффективный
    // снимок опций строится через Apply, дневной проход — через WithLightBudget).
    [Fact]
    public void Apply_ИWithLightBudget_КопируютAllowAllProjects()
    {
        var settings = new HygieneRuntimeSettings();
        settings.Apply(new HygieneOptions { AllowAllProjects = true }).AllowAllProjects
            .Should().BeTrue("Apply копирует флаг — гейт читает эффективный снимок опций");
        new HygieneOptions { AllowAllProjects = true }.WithLightBudget().AllowAllProjects
            .Should().BeTrue("дневной лёгкий проход получает флаг");
    }
}