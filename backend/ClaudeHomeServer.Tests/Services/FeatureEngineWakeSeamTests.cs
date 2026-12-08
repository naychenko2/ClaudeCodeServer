using ClaudeHomeServer.Services.Composition;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// ADR-043 I9 / шаги A3+C2C3: при выключенной подсистеме tasks шов IFeatureEngineWake резолвится
// в no-op и не бросает. НЕ через TestWebApplicationFactory: хост с выключенной tasks не
// поднимается вовсе (та же грабля, что у TasksPrivateChatDoorTests M3 — TeamWaveService
// требует TaskManager), здесь — отдельный ServiceCollection и НАСТОЯЩИЙ AddCore (не копия
// снипета: убери регистрацию NoFeatureEngineWake из CoreRegistration — тест покраснеет).
// С C2C3 боевую реализацию (TeamFeatureEngineWake) регистрирует Program.cs после AddSubsystems
// (гейт подсистемы); здесь контейнер из одной вертикали — заглушка из TasksSubsystem.
public class FeatureEngineWakeSeamTests
{
    private static ServiceProvider Container(bool tasksEnabled)
    {
        var dir = Path.Combine(Path.GetTempPath(), "wake-seam-" + Guid.NewGuid().ToString("N"));
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
                ["Subsystems:tasks:Enabled"] = tasksEnabled ? "true" : "false",
            })
            .Build();
        var services = new ServiceCollection();
        services.AddCore(config);
        return services.BuildServiceProvider();
    }

    [Fact]
    public async Task TasksВыключена_ШовРезолвитсяNoOpINeБросает()
    {
        using var sp = Container(tasksEnabled: false);
        var seam = sp.GetRequiredService<IFeatureEngineWake>();
        seam.Should().BeOfType<NoFeatureEngineWake>();

        var verdict = await seam.WakeAsync("owner", "feature", "chat", DateTime.UtcNow);
        verdict.Should().Be(FeatureWakeVerdict.NotMine);
    }

    // No-op не бросает и на любое пробуждение: «не моё» — фича не движковая (или движка нет).
    [Fact]
    public async Task NoOp_ВсегдаNotMine_БезИсключений()
    {
        var seam = new NoFeatureEngineWake();
        (await seam.WakeAsync("o", "f", "c", DateTime.UtcNow))
            .Should().Be(FeatureWakeVerdict.NotMine);
    }

    // ADR-043 I9 / ревью M4 (дефект 01937d1e): при ВКЛЮЧЁнной Tasks шов резолвится из
    // TasksSubsystem (no-op-заглушка; боевую реализацию поверх неё ставит Program.cs —
    // MS DI берёт последнюю регистрацию). AddSubsystems зовёт Register только при включённой
    // подсистеме (дефолт true) — прямой вызов Register имитирует включённый режим. Мутация —
    // убрать регистрацию шва из TasksSubsystem → этот тест и CompositionNamespaceResolutionTests
    // краснеют (шов при включённой Tasks резолвиться больше нечем в этом контейнере).
    [Fact]
    public void TasksВключена_ШовРезолвитсяИзTasksSubsystem()
    {
        var dir = Path.Combine(Path.GetTempPath(), "wake-seam-" + Guid.NewGuid().ToString("N"));
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
                ["Subsystems:tasks:Enabled"] = "true",
            })
            .Build();
        var services = new ServiceCollection();
        services.AddLogging();
        // IConfiguration в бою регистрирует Program; TasksSubsystem его только читает.
        services.AddSingleton<IConfiguration>(config);
        new ClaudeHomeServer.Services.Tasks.TasksSubsystem().Register(services, config);
        using var sp = services.BuildServiceProvider();

        var seam = sp.GetRequiredService<IFeatureEngineWake>();
        seam.Should().BeOfType<NoFeatureEngineWake>();
    }
}