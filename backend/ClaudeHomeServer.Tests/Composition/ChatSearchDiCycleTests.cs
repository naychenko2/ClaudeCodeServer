using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Composition;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Composition;

// Сторож боевой DI-цепочки CS-3 (вердикт R-CS-3, C-1 — critical):
//   ChatHistoryService → IChatSearchChangeSink (зарегистрированный индексер)
//     → ChatSearchIndexer → IChatSearchSource → ChatSearchSourceAdapter → ChatHistoryService.
// Опциональность конструктора не спасала: DI берёт значение по умолчанию только для
// НЕзарегистрированного сервиса, а активная вертикаль sink регистрирует
// (ChatSearchSubsystem.cs:40) — при включённой подсистеме резолв ChatHistoryService
// попадал в цикл и хост не стартовал.
//
// Разрыв — ленивые Lazy в адаптере (CoreSeamsGlue.cs:144-148, хвост CS-1): создание
// адаптера не резолвит ни фасад, ни историю, и построение графа завершается; первый
// ListAll/ReadTolerant получает уже собранные синглтоны.
//
// Тест строит ту же цепочку регистраций, что Program.cs (AddSubsystems раньше
// AddCoreSeams), и резолвит вершину цикла — ChatHistoryService — под wall-clock
// потолком: с циклом резолв не завершается (зависание или рекурсия), и проба обязана
// краснеть, а не вешать раннер. Проба того же смысла, что LlmSubsystemDiCycleTests.
//
// Мутация (снять фикс): в фабрике CoreSeamsGlue заменить Lazy<ChatHistoryService> на
// прямый sp.GetRequiredService<ChatHistoryService>() — резолв ChatHistoryService
// входит в рекурсию, проба краснеет.
public class ChatSearchDiCycleTests
{
    [Fact]
    public async Task БоеваяЦепочкаРезолвитсяЗаСекунды_CycleНет()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Subsystems:chat-search:Enabled"] = "true",
            ["DataPath"] = Path.Combine(Path.GetTempPath(),
                "chatsearch-dicycle-" + Guid.NewGuid().ToString("N"), "projects.json"),
        }).Build();

        var services = new ServiceCollection();
        services.AddSingleton<IConfiguration>(config);
        services.AddLogging();
        // Порядок боя (Program.cs): AddSubsystems раньше AddCoreSeams; при включённой
        // вертикали индексер зарегистрирован как sink — вершина цикла резолвится через него.
        services.AddSubsystems(config, new ChatSearchSubsystem());
        services.AddCoreSeams(config);
        services.AddSingleton<ChatHistoryService>();

        using var sp = services.BuildServiceProvider();

        // Резолв под потолком: с циклом задача не завершается и WhenAny остаётся с false.
        var resolve = Task.Run(() => sp.GetRequiredService<ChatHistoryService>());
        var finished = await Task.WhenAny(resolve, Task.Delay(TimeSpan.FromSeconds(10))) == resolve;
        finished.Should().BeTrue(
            "боевая цепочка ChatHistoryService → sink → индексер → IChatSearchSource → адаптер " +
            "разрывается Lazy: резолв вершины цикла завершается за секунды");
        (await resolve).Should().NotBeNull();

        // Та же цепочка достижима и от другой вершины: индексер и его источник.
        sp.GetRequiredService<ChatSearchIndexer>().Should().NotBeNull();
        sp.GetRequiredService<IChatSearchSource>().Should().NotBeNull();
    }
}
