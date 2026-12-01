using System.Reflection;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Composition;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Composition;

// Подключение поискового sink'а в боевой регистрации (CS-3, И2): та же цепочка, что в
// Program.cs — AddSubsystems(чат-поиск) → AddCoreSeams → AddSingleton<ChatHistoryService>().
// При включённой вертикали ChatHistoryService получает ровно тот экземпляр индексера,
// который резолвится как IChatSearchChangeSink; при выключенной — опциональная зависимость
// null, и запись идёт ровно как прежде.
//
// Не через TestWebApplicationFactory: предмет — регистрация и резолв опциональной
// зависимости, а не живой хост. Шов IChatSearchSource подменён заглушкой: Main-адаптер
// здесь требовал бы SessionStore, а он — не предмет теста.
public class ChatSearchSinkWiringTests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(),
        "chatsearch-wiring-" + Guid.NewGuid().ToString("N"));

    public ChatSearchSinkWiringTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch (IOException) { /* уже чисто */ }
    }

    // Заглушка шва: конструктор индексера обязан резолвить источник, но тест его не зовёт.
    private sealed class StubSource : IChatSearchSource
    {
        public IReadOnlyList<ChatSearchSessionEntry> ListAll() => [];
        public ChatHistoryStamp? Stamp(string historyKey) => null;
        public IReadOnlyList<StoredMessage> ReadTolerant(string historyKey) => [];
    }

    private ServiceProvider Build(bool enabled)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Subsystems:chat-search:Enabled"] = enabled ? "true" : "false",
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        }).Build();

        var services = new ServiceCollection();
        services.AddSingleton<IConfiguration>(config);
        services.AddLogging();
        // Порядок как в бою (Program.cs): AddSubsystems раньше AddCoreSeams.
        services.AddSubsystems(config, new ChatSearchSubsystem());
        services.AddCoreSeams(config);
        services.AddSingleton<IChatSearchSource>(new StubSource()); // подмена Main-адаптера: последнийWins
        services.AddSingleton<ChatHistoryService>(); // та же авто-активация, что в Program.cs:465
        return services.BuildServiceProvider();
    }

    [Fact]
    public void ВертикальВключена_РегистрируетсяSink_ИЕгоЖивётТотЖеЭкземплярЧтоУЗаписи()
    {
        using var sp = Build(true);

        var sink = sp.GetService<IChatSearchChangeSink>();
        sink.Should().NotBeNull("активная вертикаль регистрирует индексер как IChatSearchChangeSink");
        sink.Should().BeAssignableTo<ChatSearchIndexer>();

        // Та же авто-активация, что в бою: ChatHistoryService резолвит опциональную
        // зависимость — и это ровно тот же экземпляр, а не второй индексер.
        var history = sp.GetRequiredService<ChatHistoryService>();
        var field = typeof(ChatHistoryService).GetField("_chatSearch", BindingFlags.NonPublic | BindingFlags.Instance);
        field.Should().NotBeNull("sink держится полем — тот же путь, что у других наблюдателей записи");
        ReferenceEquals(field!.GetValue(history), sink).Should().BeTrue();
    }

    [Fact]
    public async Task ВертикальВыключена_SinkНет_ИЗаписьЖивётБезНего()
    {
        using var sp = Build(false);

        // Register не вызывается при выключенной подсистеме — sink'а в коллекции нет.
        sp.GetService<IChatSearchChangeSink>().Should().BeNull();

        // Опциональная зависимость — null: ChatHistoryService строится и пишет как прежде.
        var history = sp.GetRequiredService<ChatHistoryService>();
        var sessionId = Guid.NewGuid().ToString();
        await history.SaveAsync(sessionId, [new StoredUserMessage("запись без поиска")]);
        (await history.LoadAsync(sessionId)).Should().ContainSingle();
    }
}
