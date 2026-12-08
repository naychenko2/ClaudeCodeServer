using System.Text.RegularExpressions;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Deploy;
using FluentAssertions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace ClaudeHomeServer.Tests.Composition;

// Первый старт площадки Selectel (Р6): шаблон выключает подсистему `deploy`, а
// HealthController (ядро) требовал BuildIdProvider, который регистрирует только она. Итог —
// 500 на каждый GET /api/health. Фикс — TryAddSingleton<BuildIdProvider> в Program.cs после
// AddSubsystems. Через TestWebApplicationFactory гейт подсистем недостижим (top-level
// Program.cs читает конфиг раньше ExtraConfig), поэтому контейнер собирается как в бою, а
// наличие регистрации ядра в Program.cs стережёт отдельный тест по исходнику.
public class HealthWithoutDeploySubsystemTests
{
    private static ServiceCollection Compose(bool deployEnabled)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Subsystems:deploy:Enabled"] = deployEnabled ? "true" : "false",
            })
            .Build();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSubsystems(config, new DeploySubsystem());
        return services;
    }

    [Fact]
    public void ПодсистемаВыключена_ПровайдераОтНеёНет()
    {
        // Предпосылка дефекта: без регистрации ядра контейнер провайдера не знает
        using var sp = Compose(deployEnabled: false).BuildServiceProvider();
        sp.GetService<BuildIdProvider>().Should().BeNull();
    }

    [Fact]
    public void ПодсистемаВыключена_HealthАктивируется_204()
    {
        var services = Compose(deployEnabled: false);
        services.TryAddSingleton<BuildIdProvider>();   // как в Program.cs
        services.AddTransient<HealthController>();
        using var sp = services.BuildServiceProvider();

        var ctl = sp.GetRequiredService<HealthController>();
        ctl.ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() };
        ctl.Get().Should().BeOfType<NoContentResult>();
    }

    [Fact]
    public void ПодсистемаВключена_ОстаётсяОдинЭкземпляр()
    {
        var services = Compose(deployEnabled: true);
        services.TryAddSingleton<BuildIdProvider>();
        services.Count(d => d.ServiceType == typeof(BuildIdProvider)).Should().Be(1,
            "регистрация ядра — запасная, при включённой подсистеме дубль не нужен");
    }

    [Fact]
    public void ProgramCs_РегистрируетПровайдерПослеПодсистем()
    {
        var program = File.ReadAllText(Path.Combine(RepoRoot(), "backend", "ClaudeHomeServer", "Program.cs"));
        // С начала строки: закомментированная регистрация не считается
        var subsystems = Regex.Match(program, @"^builder\.Services\.AddSubsystems\(", RegexOptions.Multiline).Index;
        var fallback = Regex.Match(program, @"^builder\.Services\.TryAddSingleton<BuildIdProvider>\(\);", RegexOptions.Multiline);
        fallback.Success.Should().BeTrue("Program.cs обязан регистрировать BuildIdProvider в ядре");

        subsystems.Should().BePositive();
        fallback.Index.Should().BeGreaterThan(subsystems,
            "без запасной регистрации ядра /api/health отдаёт 500 при Subsystems:deploy:Enabled=false; " +
            "TryAdd обязан идти после AddSubsystems, иначе при включённой подсистеме регистраций станет две");
    }

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "backend", "ClaudeHomeServer", "Program.cs")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Корень репозитория не найден");
    }
}
