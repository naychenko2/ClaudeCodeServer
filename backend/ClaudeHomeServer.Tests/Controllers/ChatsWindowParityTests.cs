using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

// W3 C2: новый REST-путь страницы (сегментный read-cache) против прежней полной ветки.
// На одном и том же дереве и одном запросе ответ обязан быть идентичен (паритет веток,
// разрез §7), а читается при этом — только сегменты пересечения диапазона.
// Хост на класс: порог монолита/сегментов 1 МиБ (тот же ключ History:ReadCacheMaxFileMiB,
// что читает ChatHistoryService), сегмент 1 МиБ — история ~3,6 МиБ выходит за монолит и
// бьётся на ≥3 сегмента. Числа масштабированы, механизм продовой конфигурации.
[Trait("Category", "Host")]
public class ChatsWindowParityTests : IClassFixture<ChatsWindowParityTests.Host>
{
    public sealed class Host : TestWebApplicationFactory
    {
        public Host()
        {
            ExtraConfig["History:ReadCacheMaxFileMiB"] = "1";
            ExtraConfig["History:SegmentSizeMiB"] = "1";
        }
    }

    private readonly Host _host;
    private readonly HttpClient _client;

    public ChatsWindowParityTests(Host host)
    {
        _host = host;
        _client = host.CreateAuthenticatedClient();
    }

    // ~300 КБ на запись, 12 записей + терминатор хода: > порога 1 МиБ, ≥3 сегмента
    private static List<StoredMessage> LargeHistory() =>
        [.. Enumerable.Range(0, 12).Select(i => (StoredMessage)new StoredTextMessage($"r{i}-" + new string('x', 300_000))),
            new StoredResultMessage("success", 10, 100)];

    private ChatHistoryService HistoryService() =>
        _host.Services.GetRequiredService<ChatHistoryService>();

    private ChatHistorySegmentCache SegmentCache() =>
        _host.Services.GetRequiredService<ChatHistorySegmentCache>();

    // Холодный чат: запись в реестре без аккумулятора — состояние, равное холодному
    // открытию после рестарта (аккумулятор создаётся только стартом процесса,
    // StartNewSessionAsync; POST /api/chats его даёт всегда, поэтому чат составляется
    // в реестре напрямую). Именно холодная ветка — предмет C2: живой аккумулятор
    // отвечает из памяти и сегментного пути не имеет по контракту.
    private async Task<(string ChatId, string Csid)> SeedColdChatAsync(List<StoredMessage> history)
    {
        var csid = "w3-parity-" + Guid.NewGuid().ToString("N")[..16];
        await HistoryService().SaveAsync(csid, history);
        // OwnerId — id пользователя (суб JWT), не имя: тот же признак, что у реального чата
        var owner = _host.Services.GetRequiredService<UserStore>().FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        var session = new Session { OwnerId = owner, ClaudeSessionId = csid };
        _host.Services.GetRequiredService<SessionStore>().Sessions[session.Id] =
            new SessionEntry { Info = session };
        return (session.Id, csid);
    }

    private async Task<JsonElement> GetJsonAsync(string url, HttpStatusCode expected = HttpStatusCode.OK)
    {
        var resp = await _client.GetAsync(url);
        resp.StatusCode.Should().Be(expected);
        return JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task ОкноБольшогоХолодногоЧата_ИдентичноПолнойВетке_ИЧитаетТолькоПересечение()
    {
        var history = LargeHistory();
        var (id, csid) = await SeedColdChatAsync(history);

        var cache = SegmentCache();
        var generation = await cache.BuildAsync(csid); // первая сборка — как она бывает после
        // записи источника: окно этого теста проверяет чтение, а не гонку с пересборкой
        generation.Should().NotBeNull();
        var manifest = JsonDocument.Parse(File.ReadAllText(
            Path.Combine(_host.TempDir, "sessions", csid, "history-cache", generation!, "manifest.json")));
        var segments = manifest.RootElement.GetProperty("segments").GetArrayLength();
        segments.Should().BeGreaterThan(2, "история разбита: есть сегменты, которых окно не касается");

        // Прямой путь кэша: чтения диска — только пересечения диапазона, не весь файл
        var readsBefore = cache.ObservedSegmentReads;
        var direct = await cache.ReadWindowAsync(csid, null, null, 2, null);
        direct.Should().NotBeNull();
        var directReads = cache.ObservedSegmentReads - readsBefore;
        directReads.Should().BeGreaterThan(0);
        directReads.Should().BeLessThan(segments, "не весь файл");

        var hitsBefore = cache.ObservedSegmentCacheHits;
        var body = await GetJsonAsync($"/api/chats/{id}/history?limit=2");

        // Паритет: тот же Compute на полном списке даёт ровно те же поля окна
        var expected = ChatHistoryTail.Compute(history, null, null, 2, null,
            ChatHistoryTail.AllPrefixFingerprints(history));
        body.GetProperty("reset").GetBoolean().Should().Be(expected.Reset);
        body.GetProperty("start").GetInt32().Should().Be(expected.Start);
        body.GetProperty("total").GetInt32().Should().Be(expected.Total);
        body.GetProperty("hasMore").GetBoolean().Should().Be(expected.HasMore);
        body.GetProperty("cursor").GetInt32().Should().Be((int)expected.Cursor!);
        body.GetProperty("anchorIndex").GetInt32().Should().Be(expected.AnchorIndex);
        body.GetProperty("anchorFp").GetString().Should().Be(expected.AnchorFp);
        body.GetProperty("messages").GetArrayLength().Should().Be(expected.Messages.Count);
        var items = body.GetProperty("messages").EnumerateArray().ToList();
        for (var i = 0; i < items.Count; i++)
        {
            // Тот же элемент, что отдал бы полный путь: и kind, и содержимое
            items[i].GetProperty("kind").GetString().Should().Be(
                expected.Messages[i] is StoredTextMessage ? "text" : "result");
            if (expected.Messages[i] is StoredTextMessage tm)
                items[i].GetProperty("text").GetString().Should().Be(tm.Text);
        }

        // Путь контроллера доказан счётчиком того же экземпляра кэша, который ему служит:
        // окно отдали сегментным LRU (its диапазона прогревал прямой путь), а не полным чтением
        var hits = cache.ObservedSegmentCacheHits - hitsBefore;
        hits.Should().BeGreaterThan(0, "окно отдали сегменты кэша, не полный путь");
    }

    [Fact]
    public async Task МалыйХолодныйЧат_OкноОтдаётПолнаяВетка_LayoutНеСоздаётся()
    {
        var (id, csid) = await SeedColdChatAsync([
            new StoredUserMessage("первый"),
            new StoredTextMessage("ответ 1"),
            new StoredResultMessage("success", 10, 1),
        ]);

        var body = await GetJsonAsync($"/api/chats/{id}/history?limit=2");

        body.GetProperty("total").GetInt32().Should().Be(3);
        body.GetProperty("messages").GetArrayLength().Should().Be(2);
        body.GetProperty("cursor").GetInt32().Should().Be(1);

        // Для малой истории сегментного пути нет: монолитный LRU — её территория
        Directory.Exists(Path.Combine(_host.TempDir, "sessions", csid, "history-cache"))
            .Should().BeFalse("layout для историй ниже порога не создаётся");
    }

    [Fact]
    public async Task КурсорЗаПределамиИстории_400_КакПрежняяВетка()
    {
        var (id, csid) = await SeedColdChatAsync(LargeHistory());
        (await SegmentCache().BuildAsync(csid)).Should().NotBeNull();

        // Курсор за пределами истории — отказ в page-входе: вызывающий отдаёт прежний 400
        var direct = await SegmentCache().ReadWindowAsync(csid, null, null, 5, 99999);
        direct.Should().BeNull("несуществующий before не подменяется хвостовой страницей");

        var body = await GetJsonAsync($"/api/chats/{id}/history?before=99999&limit=5", HttpStatusCode.BadRequest);
        body.GetProperty("error").GetString().Should().NotBeNullOrEmpty();
    }

    [Fact]
    public async Task УдалениеЧатаУноситИсторическийКэш_АЗащитаОбщегоCsidСрабатываетДоУдаления()
    {
        // Двойник: два чата на одном csid. Удаление первого — история и кэш целы (тот же
        // гейт ChatDeletion, что для history.json и транскрипта).
        var history = LargeHistory();
        var csid = "w3-del-" + Guid.NewGuid().ToString("N")[..16];
        await HistoryService().SaveAsync(csid, history);
        var generation = await SegmentCache().BuildAsync(csid);
        generation.Should().NotBeNull();

        var dir = Path.Combine(_host.TempDir, "sessions", csid);
        Directory.Exists(Path.Combine(dir, "history-cache", generation!)).Should().BeTrue();

        var first = await _client.PostAsJsonAsync("/api/chats", new { mode = "auto", resumeSessionId = csid });
        first.EnsureSuccessStatusCode();
        var firstId = JsonSerializer.Deserialize<JsonElement>(await first.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;
        var second = await _client.PostAsJsonAsync("/api/chats", new { mode = "auto", resumeSessionId = csid });
        second.EnsureSuccessStatusCode();
        var secondId = JsonSerializer.Deserialize<JsonElement>(await second.Content.ReadAsStringAsync())
            .GetProperty("id").GetString()!;

        (await _client.DeleteAsync($"/api/chats/{firstId}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        File.Exists(Path.Combine(dir, "history.json")).Should().BeTrue("на csid ещё ссылается второй чат");
        Directory.Exists(Path.Combine(dir, "history-cache", generation!)).Should().BeTrue(
            "защита общего csid распространяется и на производный кэш");

        (await _client.DeleteAsync($"/api/chats/{secondId}")).StatusCode.Should().Be(HttpStatusCode.NoContent);
        File.Exists(Path.Combine(dir, "history.json")).Should().BeFalse();
        Directory.Exists(Path.Combine(dir, "history-cache")).Should().BeFalse(
            "последний чат унёс и источник, и history-cache целиком");
    }
}
