using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Composition;

// Юнит-тест Main-адаптера шва IChatSearchSource (CS-1): ListAll/Stamp/ReadTolerant
// делегируют SessionStore/ChatHistoryService без новой логики. Стор собирается по
// образцу TurnAccumulatorTests.BuildStore (минимальный набор зависимостей, автосейв
// выключен — никакие таймеры не пишут между ассертами).
public class ChatSearchSourceAdapterTests
{
    private const string ValidKey = "cs_abc123-DEF_456"; // форма белого списка SessionIdGuard

    private static (SessionStore Store, ChatHistoryService History, string TempDir, IConfiguration Config) Build()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "h2_cs_adapter_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tempDir, "projects.json"),
            // Автосейв выключен: таймеры не пишут между ассертами
            ["Session:AutoSaveSeconds"] = "0",
        }).Build();
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var projects = new ProjectManager(config, users, new AppSettingsService(config));
        var store = new SessionStore(config, projects, new TestSessionBroadcaster(), NullLogger<SessionStore>.Instance);
        var history = new ChatHistoryService(config);
        return (store, history, tempDir, config);
    }

    // Путь файла истории в тестовом data-каталоге
    private static string HistPath(string tempDir, string key) =>
        Path.Combine(tempDir, "sessions", key, "history.json");

    // Чат в сторе напрямую (SessionEntry internal — доступен тестам): проектный чат
    // с ClaudeSessionId и личный без CLI-ходов.
    private static void AddChat(SessionStore store, string id, string? ownerId,
        string? projectId, string? csid)
    {
        store.Sessions[id] = new SessionEntry
        {
            Info = new Session
            {
                Id = id,
                OwnerId = ownerId,
                ProjectId = projectId,
                ClaudeSessionId = csid,
            },
        };
    }

    [Fact]
    public void ListAll_КлючИсторииИHints()
    {
        var (store, history, tempDir, config) = Build();
        try
        {
            AddChat(store, "chat-1", ownerId: "u1", projectId: null, csid: null);
            AddChat(store, "chat-2", ownerId: null, projectId: "p1", csid: "cs-2");

            var adapter = new ChatSearchSourceAdapter(store, history, config);
            var all = adapter.ListAll();

            // Личный: ключ истории = id чата, owner_hint — сам владелец
            all.Should().Contain(e => e.SessionId == "chat-1"
                && e.HistoryKey == "chat-1"
                && e.OwnerHint == "u1" && e.ProjectHint == null);
            // Проектный: ключ = ClaudeSessionId, owner_hint резолвится через проект
            // (пустой реестр проектов → null; hints — грубое ускорение SQL, не права)
            all.Should().Contain(e => e.SessionId == "chat-2"
                && e.HistoryKey == "cs-2"
                && e.OwnerHint == null && e.ProjectHint == "p1");
        }
        finally
        {
            store.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public void Stamp_ОтдаётMtimeИLength_ОтсутствиеФайла_ДаетNull()
    {
        var (store, history, tempDir, config) = Build();
        try
        {
            Directory.CreateDirectory(Path.Combine(tempDir, "sessions", ValidKey));
            File.WriteAllText(HistPath(tempDir, ValidKey), "[{\"kind\":\"user_message\",\"text\":\"привет\"}]");

            var adapter = new ChatSearchSourceAdapter(store, history, config);
            var stamp = adapter.Stamp(ValidKey);

            stamp.Should().NotBeNull();
            stamp!.LengthBytes.Should().Be(new FileInfo(HistPath(tempDir, ValidKey)).Length);
            stamp.LastWriteUtc.Should().NotBeNull();

            // Файла нет → null (новый чат без ходов)
            adapter.Stamp("cs_missing000").Should().BeNull();

            // path traversal — guard SessionIdGuard.IsSafe
            adapter.Stamp("../other").Should().BeNull(
                "ключ вне белого списка не превращается в путь");
        }
        finally
        {
            store.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public async Task ReadTolerant_ПускаетИзвестныеИПропускаетНеизвестные()
    {
        var (store, history, tempDir, config) = Build();
        try
        {
            Directory.CreateDirectory(Path.Combine(tempDir, "sessions", ValidKey));
            await File.WriteAllTextAsync(HistPath(tempDir, ValidKey),
                "[{\"kind\":\"user_message\",\"text\":\"привет\"}," +
                "{\"kind\":\"legacy_unknown\",\"x\":1}]");

            var adapter = new ChatSearchSourceAdapter(store, history, config);
            var msgs = adapter.ReadTolerant(ValidKey);

            msgs.Should().HaveCount(1, "неизвестный kind пропускается поэлементно");
            ((StoredUserMessage)msgs[0]).Text.Should().Be("привет");
        }
        finally
        {
            store.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public async Task ReadTolerant_НебезопасныйКлюч_ПустойСписок()
    {
        var (store, history, tempDir, config) = Build();
        try
        {
            var adapter = new ChatSearchSourceAdapter(store, history, config);
            adapter.ReadTolerant("../escape").Should().BeEmpty("guard отсекает traversal");
        }
        finally
        {
            store.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }
}
