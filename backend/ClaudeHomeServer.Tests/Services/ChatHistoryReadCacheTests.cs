using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Read-only LRU холодных чтений истории (волна 2, H3): hit только по паре
// (csid, версия файла = mtime+длина); Save/Delete и внешняя смена версии дают мисс;
// гонка с записью не публикует stale; снимок неизменяемый и разделяемый;
// LRU вытесняет давно не затребованное; файл за порогом не кэшируется.
public class ChatHistoryReadCacheTests : IDisposable
{
    private readonly string _tempDir;

    public ChatHistoryReadCacheTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "chat_readcache_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    private ChatHistoryService Sut(int budgetMiB, int maxFileMiB) =>
        new(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
                ["History:ReadCacheBudgetMiB"] = budgetMiB.ToString(),
                ["History:ReadCacheMaxFileMiB"] = maxFileMiB.ToString(),
            }).Build());

    private string PathOf(string csid) => Path.Combine(_tempDir, "sessions", csid, "history.json");

    private static List<StoredMessage> History(int n, int textLen = 8) =>
        Enumerable.Range(0, n).Select(i => (StoredMessage)new StoredTextMessage($"record-{i}-{new string('x', textLen)}")).ToList();

    // Та же длина записей, другой хвост — версия файла не меняется, отличается только содержимое
    private static List<StoredMessage> HistorySameLen(int n, string tail) =>
        Enumerable.Range(0, n).Select(i => (StoredMessage)new StoredTextMessage($"record-{i}-{tail}")).ToList();

    private static string TextOf(IReadOnlyList<StoredMessage> messages) =>
        string.Join("|", messages.OfType<StoredTextMessage>().Select(m => m.Text));

    [Fact]
    public async Task ReadCache_HitOnlyWhenVersionMatches()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 20);
        await sut.SaveAsync(sid, History(3));

        var first = await sut.LoadReadOnlyAsync(sid);
        first.Should().HaveCount(3);
        sut.LastWriteUtc(sid).Should().NotBeNull();

        // Неизменённый файл — hit: тот же разделяемый снимок, без нового чтения
        var second = await sut.LoadReadOnlyAsync(sid);
        second.Should().BeSameAs(first, "hit отдаёт разделяемый снимок, а не перечитанный");
        sut.ObservedReadCacheCount.Should().Be(1);
    }

    [Fact]
    public async Task ReadCache_SaveAndDeleteInvalidateKey()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 20);
        await sut.SaveAsync(sid, History(2));
        var first = await sut.LoadReadOnlyAsync(sid);

        // Запись через тот же сервис: ключ инвалидируется явно, старым снимком не отвечает
        await sut.SaveAsync(sid, History(3));
        var afterSave = await sut.LoadReadOnlyAsync(sid);
        afterSave.Should().HaveCount(3, "после записи — свежее содержимое, не кэшированное");
        afterSave.Should().NotBeSameAs(first);

        // Удаление истории: кэш не должен отвечать удалённым чатом
        sut.Delete(sid);
        (await sut.LoadReadOnlyAsync(sid)).Should().BeEmpty("после Delete кэш не возвращает снимок");
    }

    // Инвалидация по Save — явным Invalidate, а не совпадением версии (хвост H3, ревью
    // ee5a5d2f №1): запись через сервис той же длины с возвращённым mtime не меняет версию
    // файла — без Invalidate старый снимок ответил бы stale-hit. Мутация «убрать
    // _readCache.Invalidate из SaveAsync» краснит этот тест.
    [Fact]
    public async Task ReadCache_SaveSameLengthSameMtime_InvalidateWins()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 20);
        await sut.SaveAsync(sid, History(2)); // текст "record-N-xxxxxxxx"
        var first = await sut.LoadReadOnlyAsync(sid);

        var mtime = File.GetLastWriteTimeUtc(PathOf(sid));
        // Тот же размер файла байт-в-байт: замена только ASCII той же длины
        // (кириллица в JSON экранируется \uXXXX и длину меняет)
        await sut.SaveAsync(sid, HistorySameLen(2, "altxxxxx"));
        File.SetLastWriteTimeUtc(PathOf(sid), mtime); // и тот же mtime: версия не изменилась

        var afterSave = await sut.LoadReadOnlyAsync(sid);
        afterSave.Should().NotBeSameAs(first,
            "версия та же — только явная инвалидация при Save не даёт старому снимку ответить");
        TextOf(afterSave).Should().Contain("alt", "после записи — свежее содержимое, не кэшированное");
    }

    // Внешняя запись мимо сервиса: mtime возвращён на прежний (гранулярность времени
    // не надёжна), длина изменилась — версия не совпала, мисс и свежее содержимое.
    [Fact]
    public async Task ReadCache_ExternalChangeOfLengthWithSameMtime_GivesMiss()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 20);
        await sut.SaveAsync(sid, History(2));
        var first = await sut.LoadReadOnlyAsync(sid);
        TextOf(first).Should().NotContain("added");

        var mtime = File.GetLastWriteTimeUtc(PathOf(sid));
        var raw = File.ReadAllText(PathOf(sid));
        File.WriteAllText(PathOf(sid), raw[..^1] + ",{\"kind\":\"text\",\"text\":\"added\"}]");
        File.SetLastWriteTimeUtc(PathOf(sid), mtime); // только длина меняет версию

        var second = await sut.LoadReadOnlyAsync(sid);
        second.Should().NotBeSameAs(first, "hit по одному mtime вернул бы старый снимок");
        TextOf(second).Should().Contain("added");
    }

    // Писающий путь (гидратация аккумулятора, append/backfill) живёт вне кэша:
    // LoadAsync даёт отдельный мутабельный список, разделяемый снимок он не мутирует,
    // и сам снимок мутировать нельзя.
    [Fact]
    public async Task ReadCache_WriterGetsFreshMutableListNotSnapshot()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 20);
        await sut.SaveAsync(sid, History(2));
        var snapshot = await sut.LoadReadOnlyAsync(sid);

        var mutable = await sut.LoadAsync(sid);
        mutable.Should().NotBeSameAs(snapshot, "писатель получает свой список, не разделяемый снимок");
        mutable.Add(new StoredTextMessage("appended"));
        snapshot.Should().HaveCount(2, "мутация писателя не касается снимка кэша");

        Action mutateSnapshot = () => ((IList<StoredMessage>)snapshot).Add(new StoredTextMessage("x"));
        mutateSnapshot.Should().Throw<NotSupportedException>("снимок разделяемый — он неизменяемый");

        // И следующий читатель не видит побочки писателя: он идёт через SaveAsync
        var again = await sut.LoadReadOnlyAsync(sid);
        TextOf(again).Should().NotContain("appended");
    }

    // Гонка «чтение + внешняя запись»: версия до/после расшлась — снимок отдан
    // вызывающему, но в кэш не опубликован (stale в кэше нет).
    [Fact]
    public async Task ReadCache_RaceWithWriteDoesNotPublishStaleSnapshot()
    {
        var sid = Guid.NewGuid().ToString("N");
        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var slow = new GateHistory(_tempDir, gate);
        var writer = Sut(256, 20);

        await writer.SaveAsync(sid, History(2));

        var pending = slow.LoadReadOnlyAsync(sid); // версия снята, чтение стоит на gate
        await writer.SaveAsync(sid, History(3)); // внешняя запись посреди чтения
        gate.SetResult(true);

        var read = await pending;
        slow.ObservedReadCacheCount.Should().Be(0,
            "файл менялся, пока мы читали — снимок не публикуется (иначе stale ответил бы следующему)");
        read.Should().NotBeEmpty();

        // Следующее чтение при стабильном файле перечитывает и публикуется нормально
        var fresh = await slow.LoadReadOnlyAsync(sid);
        slow.ObservedReadCacheCount.Should().Be(1);
        var hit = await slow.LoadReadOnlyAsync(sid);
        hit.Should().BeSameAs(fresh, "после гонки кэш работает: стабильная версия дала hit");
    }

    // LRU при переходе бюджета вытесняет давно не затребованное до половины бюджета;
    // последняя запись остаётся. Размеры подобраны с запасом: 3 снимка по ~0,6 МиБ
    // в бюджет 2 МиБ помещаются, четвёртый его переводит.
    [Fact]
    public async Task ReadCache_LruEvictsLeastRecentlyUsedAtBudget()
    {
        var sut = Sut(2, 20); // 2 МиБ на весь кэш
        var sids = Enumerable.Range(0, 4).Select(_ => Guid.NewGuid().ToString("N")).ToArray();
        var firsts = new IReadOnlyList<StoredMessage>[sids.Length];
        for (var i = 0; i < sids.Length; i++)
        {
            await sut.SaveAsync(sids[i], History(128, 4500)); // ~0,6 МиБ каждый
            firsts[i] = await sut.LoadReadOnlyAsync(sids[i]); // снимок + touch: порядок запроса = порядок вытеснения
        }

        var againFirst = await sut.LoadReadOnlyAsync(sids[0]);
        againFirst.Should().NotBeSameAs(firsts[0], "самый старый снимок вытеснен — его чат перечитан");

        var keptLast = await sut.LoadReadOnlyAsync(sids[3]);
        keptLast.Should().BeSameAs(firsts[3], "последний затребованный снимок остался в кэше");
    }

    // Файл больше порога (ReadCacheMaxFileMiB) в кэш не помещается до шага S3:
    // каждое чтение перечитывается, в кэше пусто.
    [Fact]
    public async Task ReadCache_FileOverMaxSizeNotCached()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 1); // порог 1 МиБ
        await sut.SaveAsync(sid, History(1024, 2000)); // >2 МиБ
        File.Exists(PathOf(sid)).Should().BeTrue();
        new FileInfo(PathOf(sid)).Length.Should().BeGreaterThan(1 * 1024 * 1024);

        var first = await sut.LoadReadOnlyAsync(sid);
        var second = await sut.LoadReadOnlyAsync(sid);
        first.Should().HaveCount(1024);
        second.Should().NotBeSameAs(first, "файл за порогом не кэшируется");
        sut.ObservedReadCacheCount.Should().Be(0);
    }

    // Сегментные записи (C2) живут в тех же _entries и инвалидятся тем же Invalidate:
    // ключ «csid.имяСегмента» снимается по префиксу вместе с монолитным ключом.
    [Fact]
    public void ReadCache_SegmentEntriesLiveInSameEntriesAndInvalidateWithKey()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(256, 20);
        var cache = sut.SharedReadCache;
        var version = new HistoryFileVersion(DateTime.UnixEpoch, 10);

        var published = cache.PutSegment(sid, version, "00000000.json", [new StoredTextMessage("сегмент")], 10);
        cache.TryGetSegment(sid, version, "00000000.json", out var hit).Should().BeTrue();
        hit.Should().BeSameAs(published, "hit отдаёт разделяемый снимок сегмента");

        // Мисс по чужой версии:hit только по версии источника поколения
        cache.TryGetSegment(sid, new HistoryFileVersion(DateTime.UnixEpoch, 11), "00000000.json", out _).Should().BeFalse();

        cache.Invalidate(sid);
        cache.TryGetSegment(sid, version, "00000000.json", out _).Should().BeFalse(
            "запись/удаление ключа снимает и сегментные записи (префикс «csid.»)");
    }

    // Бюджет 0 — кэш выключен совсем: read-only путь = обычный LoadAsync.
    [Fact]
    public async Task ReadCache_ZeroBudgetTurnsOffCache()
    {
        var sid = Guid.NewGuid().ToString("N");
        var sut = Sut(0, 20);
        await sut.SaveAsync(sid, History(2));
        var first = await sut.LoadReadOnlyAsync(sid);
        var second = await sut.LoadReadOnlyAsync(sid);
        second.Should().NotBeSameAs(first);
        sut.ObservedReadCacheCount.Should().Be(0);
    }

    // Фейк с чтением на gate: LoadAsync держится, пока gate не откроют, — версия
    // «после» снимается посреди внешней записи.
    private sealed class GateHistory : ChatHistoryService
    {
        private readonly TaskCompletionSource<bool> _gate;

        internal GateHistory(string tempDir, TaskCompletionSource<bool> gate)
            : base(new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(tempDir, "projects.json"),
                    ["History:ReadCacheBudgetMiB"] = "256",
                    ["History:ReadCacheMaxFileMiB"] = "20",
                }).Build())
        {
            _gate = gate;
        }

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            await _gate.Task;
            return await base.LoadAsync(claudeSessionId);
        }
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir))
            Directory.Delete(_tempDir, recursive: true);
    }
}
