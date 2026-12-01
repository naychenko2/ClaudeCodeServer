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

namespace ClaudeHomeServer.Tests.Composition;

// Юнит-тест Main-адаптера шва IChatSearchSource (CS-1): ListAll/Stamp/ReadTolerant
// делегируют фасаду SessionManager (GetAll/ResolveOwnerId) и ChatHistoryService без новой
// логики. Стор и фасад — через SessionCoreTestHost: тот же AddSessionCore, что в Program.cs,
// поэтому тест проверяет адаптера на боевом контракте. Зависимости адаптера ленивые
// (Lazy<T> — разрыв DI-цикла с индексером), поэтому здесь же проверяется, что создание
// адаптера не активирует фасад и историю до первого вызова.
public class ChatSearchSourceAdapterTests
{
    private const string ValidKey = "cs_abc123-DEF_456"; // форма белого списка SessionIdGuard

    private static (SessionCoreTestHost Host, SessionStore Store, string TempDir, IConfiguration Config) Build()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "h2_cs_adapter_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        // Конфиг хоста: DataPath = tempDir/projects.json (автосейв выключен в его умолчаниях) —
        // путь истории адаптера = tempDir/sessions, тот же, что у ChatHistoryService хоста.
        var host = SessionCoreTestHost.Build(tempDir);
        return (host,
            host.Services.GetRequiredService<SessionStore>(),
            tempDir,
            host.Services.GetRequiredService<IConfiguration>());
    }

    // Адаптер собирается как в боевой регистрации (CoreSeamsGlue): Lazy на фасад и историю
    // этого же контейнера.
    private static ChatSearchSourceAdapter BuildAdapter(SessionCoreTestHost host, IConfiguration config) =>
        new(new Lazy<SessionManager>(() => host.Services.GetRequiredService<SessionManager>()),
            new Lazy<ChatHistoryService>(() => host.Services.GetRequiredService<ChatHistoryService>()),
            config);

    // Путь файла истории в тестовом data-каталоге
    private static string HistPath(string tempDir, string key) =>
        Path.Combine(tempDir, "sessions", key, "history.json");

    // Чат в сторе напрямую (SessionEntry internal — доступен тестам): проектный чат
    // с ClaudeSessionId и личный без CLI-ходов. Стор — тот же экземпляр, за которым фасад.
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
        var (host, store, tempDir, config) = Build();
        try
        {
            AddChat(store, "chat-1", ownerId: "u1", projectId: null, csid: null);
            AddChat(store, "chat-2", ownerId: null, projectId: "p1", csid: "cs-2");

            var adapter = BuildAdapter(host, config);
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
            host.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public void Создание_НеАктивируетФасадИИсториюДоПервогоВызова()
    {
        var (host, _, tempDir, config) = Build();
        try
        {
            // Lazy с счётчиком: боевой контракт — создание адаптера не резолвит ни фасад,
            // ни историю (иначе DI-цикл индексера вернулся бы в конструктор).
            int resolved = 0;
            var adapter = new ChatSearchSourceAdapter(
                new Lazy<SessionManager>(() => { resolved++; return host.Manager; }),
                new Lazy<ChatHistoryService>(() => { resolved++; return host.Services.GetRequiredService<ChatHistoryService>(); }),
                config);

            resolved.Should().Be(0, "создание адаптера не требует фасада и истории — разрыв цикла в Lazy");

            adapter.ListAll();
            // первый ListAll резолвит ровно фасад (один раз: Lazy кэширует)
            resolved.Should().Be(1, "первый ListAll активирует ровно фасад");

            adapter.ReadTolerant(ValidKey);
            resolved.Should().Be(2, "первое чтение истории активирует историю");
        }
        finally
        {
            host.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public void Stamp_ОтдаётMtimeИLength_ОтсутствиеФайла_ДаетNull()
    {
        var (host, _, tempDir, config) = Build();
        try
        {
            Directory.CreateDirectory(Path.Combine(tempDir, "sessions", ValidKey));
            File.WriteAllText(HistPath(tempDir, ValidKey), "[{\"kind\":\"user_message\",\"text\":\"привет\"}]");

            var adapter = BuildAdapter(host, config);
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
            host.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public async Task ReadTolerant_ПускаетИзвестныеИПропускаетНеизвестные()
    {
        var (host, _, tempDir, config) = Build();
        try
        {
            Directory.CreateDirectory(Path.Combine(tempDir, "sessions", ValidKey));
            await File.WriteAllTextAsync(HistPath(tempDir, ValidKey),
                "[{\"kind\":\"user_message\",\"text\":\"привет\"}," +
                "{\"kind\":\"legacy_unknown\",\"x\":1}]");

            var adapter = BuildAdapter(host, config);
            var msgs = adapter.ReadTolerant(ValidKey);

            msgs.Should().HaveCount(1, "неизвестный kind пропускается поэлементно");
            ((StoredUserMessage)msgs[0]).Text.Should().Be("привет");
        }
        finally
        {
            host.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }

    [Fact]
    public void ReadTolerant_НебезопасныйКлюч_ПустойСписок()
    {
        var (host, _, tempDir, config) = Build();
        try
        {
            var adapter = BuildAdapter(host, config);
            adapter.ReadTolerant("../escape").Should().BeEmpty("guard отсекает traversal");
        }
        finally
        {
            host.Dispose();
            TestFs.DeleteDirectoryResilient(tempDir);
        }
    }
}
