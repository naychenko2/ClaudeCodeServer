using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Composition;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Composition;

// Гейт подсистемы ChatSearch (CS-1): при `Subsystems:chat-search:Enabled=false`
// Register не вызывается — дескрипторов вертикали в коллекции нет. CS-1 пока не
// регистрирует сервисов (SQLite-драйвер — CS-2, индексер — CS-3), поэтому структурная
// часть гейта меряется самим фактом регистрации IAppSubsystem и записью стора.
//
// НЕ через TestWebApplicationFactory: как в PluginsSubsystemGateTests — точечный
// ServiceCollection + реальный AddSubsystems, детерминировано и без параллельных хостов.
public class ChatSearchSubsystemGateTests
{
    private static IConfiguration Config(bool enabled) => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Subsystems:chat-search:Enabled"] = enabled ? "true" : "false",
        })
        .Build();

    private static (ServiceProvider Sp, List<ServiceDescriptor> Descriptors, SubsystemStateStore State) Build(bool enabled)
    {
        var config = Config(enabled);
        var services = new ServiceCollection();
        services.AddSingleton<IConfiguration>(config);
        // Порядок как в бою (Program.cs): AddSubsystems раньше AddCoreSeams —
        // NotesKnowledgeGlue внутри клея требует уже созданный стор подсистем.
        services.AddSubsystems(config, new ChatSearchSubsystem());
        // AddCoreSeams — как в бою: Main-адаптеры швов регистрируются безусловно,
        // вне Register вертикали.
        services.AddCoreSeams(config);
        // Стор состава подсистем AddSubsystems создаёт как ImplementationInstance в
        // коллекции — достаём через расширение (SubsystemsState бросает, если рано).
        var state = services.SubsystemsState();
        return (services.BuildServiceProvider(), services.ToList(), state);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void ChatSearch_RegisteredOnlyWhenSubsystemEnabled(bool enabled)
    {
        var (sp, descriptors, state) = Build(enabled);

        // IAppSubsystem singleton появляется только у включённой подсистемы
        // (AddSubsystems: гейт до Register; disabled → RecordDisabled и continue).
        descriptors.Any(d => d.ServiceType == typeof(IAppSubsystem)
            && d.ImplementationInstance is ChatSearchSubsystem).Should().Be(enabled,
            $"ChatSearchSubsystem регистрируется как IAppSubsystem только при Enabled={enabled}");

        // Стор состава: запись chat-search есть в обоих состояниях, Active — по гейту
        // (панель «Компоненты» обязана показывать и задизейбленную вертикаль).
        var row = state.Snapshot(Config(enabled)).Single(r => r.Key == "chat-search");
        row.Active.Should().Be(enabled, "запись стора существует в обоих состояниях, Active — по гейту");
        row.CanDisable.Should().BeTrue("вертикаль отключаемая (ADR-014)");

        // Шов IChatSearchSource — безусловный Main-адаптер (CoreSeamsGlue): дескриптор
        // есть в ОБОИХ состояниях, обязательной зависимости от вертикали у него нет.
        // Регистрация — фабрика с Lazy<SessionManager>/Lazy<ChatHistoryService>: прямые
        // конструкторные зависимости дают цикл ChatSearchIndexer → IChatSearchSource →
        // адаптер → ChatHistoryService → IChatSearchChangeSink → ChatSearchIndexer.
        var sourceDescriptor = descriptors.Single(d => d.ServiceType == typeof(IChatSearchSource));
        sourceDescriptor.ImplementationFactory.Should().NotBeNull(
            "шов IChatSearchSource регистрируется CoreSeamsGlue фабрикой (Lazy — разрыв DI-цикла)");
        sp.GetRequiredService<IChatSearchSource>().Should().BeOfType<ChatSearchSourceAdapter>(
            "собранный шов — тот же Main-адаптер, вне Register вертикали");

        sp.Dispose();
    }
}
