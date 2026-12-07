using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace ClaudeHomeServer.Tasks.Tests;

// В2-W2 (orchestrator-guard), находка Киры (В2-W2F): DI-шов IFeatureStallActionHandler
// (фабрика резолвит FeatureWatchService) не должен ронять тестовый хост, где hosted-сервисы
// не регистрируются (Testing) или подсистема tasks выключена (Subsystems:tasks:Enabled=false).
// Контракт ADR-014: гейт Testing/подсистемы стоит на регистрации hosted; singleton сторожа и
// DI-шов действий зарегистрированы всегда, фоновый цикл — под гейтом.
public class TasksSubsystemRegistrationTests : IDisposable
{
    private readonly string _dir = Directory.CreateDirectory(
        Path.Combine(Path.GetTempPath(), "tsreg_" + Guid.NewGuid().ToString("N"))).FullName;

    public void Dispose() => Directory.Delete(_dir, true);

    private IServiceCollection Register(Dictionary<string, string?> cfg)
    {
        var dict = new Dictionary<string, string?>(cfg)
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
        };
        var config = new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        var services = new ServiceCollection();
        services.AddLogging();
        // IConfiguration в бою регистрирует Program; TasksSubsystem его только читает.
        services.AddSingleton<IConfiguration>(config);
        new TasksSubsystem().Register(services, config);
        return services;
    }

    // Кира-сценарий: Testing-хост без Testing:EnableHostedServices — hosted-циклы не
    // регистрируются вовсе, но DI-шов действий обязан резолвиться: хост стартует.
    [Fact]
    public void TestingХост_БезHostedЦиклов_ШовДействийРезолвится()
    {
        var services = Register(new Dictionary<string, string?>
        {
            ["ASPNETCORE_ENVIRONMENT"] = "Testing",
        });
        var sp = services.BuildServiceProvider();

        sp.GetServices<IHostedService>().Should().BeEmpty("Testing без EnableHostedServices — hosted нет");
        sp.GetService<IFeatureStallActionHandler>().Should().NotBeNull();
    }

    // Подсистема tasks выключена (Subsystems:tasks:Enabled=false): хост строится, шов
    // резолвится (дефект Киры — «No service for FeatureWatchService» — устранён), а
    // hosted-дескрипторов под ключом tasks становится меньше, чем при включённой.
    [Fact]
    public void ПодсистемаВыключена_ХостСтартует_ХостедСторожаНет()
    {
        var enabled = Register([]);
        var disabled = Register(new Dictionary<string, string?> { ["Subsystems:tasks:Enabled"] = "false" });

        disabled.Count(d => d.ServiceType == typeof(IHostedService)).Should()
            .BeLessThan(enabled.Count(d => d.ServiceType == typeof(IHostedService)),
                "гейт подсистемы снимает hosted-дескрипторы, зарегистрированные с ключом tasks");
        disabled.BuildServiceProvider().GetService<IFeatureStallActionHandler>().Should().NotBeNull();
    }

    // Включённая подсистема: шов действий — тот же инстанс, что singleton сторожа
    // (состояние сторожа и замок тика общие).
    [Fact]
    public void Включённая_ШовДействий_ТотЖеИнстансЧтоИСторож()
    {
        var services = Register([]);
        var sp = services.BuildServiceProvider();

        var same = sp.GetRequiredService<FeatureWatchService>();
        sp.GetRequiredService<IFeatureStallActionHandler>().Should().BeSameAs(same);
    }
}
