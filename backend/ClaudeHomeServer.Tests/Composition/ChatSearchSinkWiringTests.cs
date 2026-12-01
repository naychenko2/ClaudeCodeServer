using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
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
// зависимости, а не живой хост. Шов IChatSearchSource — РЕАЛЬНЫЙ Main-адаптер из
// AddCoreSeams (без подмены заглушкой): его ленивые Lazy и есть предмет регрессии —
// резолв истории и индексера плюс первый ListAll() не дают цикла
// ChatSearchIndexer → IChatSearchSource → адаптер → ChatHistoryService → sink → индексер.
// Фасад для боевого резолва Lazy<SessionManager> ставится реальным SessionManager из
// SessionCoreTestHost (тот же AddSessionCore, что в Program.cs) — подмены класса фасада
// в DI нет.
public class ChatSearchSinkWiringTests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(),
        "chatsearch-wiring-" + Guid.NewGuid().ToString("N"));
    // Тестовые ядра (фасады) живут вместе с контейнером теста: гасятся в Dispose.
    private readonly List<SessionCoreTestHost> _hosts = new();

    public ChatSearchSinkWiringTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        foreach (var host in _hosts) host.Dispose();
        try { Directory.Delete(_tempDir, true); } catch (IOException) { /* уже чисто */ }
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
        if (enabled)
        {
            // Фасад — реальный экземпляр из тестового ядра: его требует Lazy адаптера при
            // первом ListAll. Сам тест его не настраивает — только обеспечивает резолв.
            var host = SessionCoreTestHost.Build(_tempDir);
            _hosts.Add(host);
            services.AddSingleton(host.Manager);
        }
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
    public void РеальныйИсточникРезолвится_ИListAllНеДаётЦикла()
    {
        using var sp = Build(true);

        // Резолв истории тянет индексера (sink), тот — реальный Main-адаптер шва:
        // с прямыми зависимостями здесь был бы DI-цикл (хвост CS-1).
        var history = sp.GetRequiredService<ChatHistoryService>();
        var source = sp.GetRequiredService<IChatSearchSource>();
        source.Should().NotBeNull();

        // Чат в сторе фасада (тот же экземпляр, за которым фасад тестового ядра):
        // ListAll обязан пройти по боевой цепочке и вернуть его.
        var store = _hosts[^1].Services.GetRequiredService<SessionStore>();
        store.Sessions["chat-1"] = new SessionEntry
        {
            Info = new Session { Id = "chat-1", OwnerId = "u1" },
        };
        source.ListAll().Should().Contain(e => e.SessionId == "chat-1" && e.HistoryKey == "chat-1");

        // Индексер держит ровно этот экземпляр источника (один на процесс).
        var field = typeof(ChatSearchIndexer).GetField("_source", BindingFlags.NonPublic | BindingFlags.Instance);
        field.Should().NotBeNull();
        ReferenceEquals(field!.GetValue(sp.GetRequiredService<ChatSearchIndexer>()), source).Should().BeTrue();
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
