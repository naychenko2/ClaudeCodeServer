using System.Text.Json;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;

namespace ClaudeHomeServer.Tasks.Tests;

// Стор стартов фич (B1 разреза «Персоны заводят фичи сами»): платформонезависимо —
// пути от Path.GetTempPath(); конкурентность — c2 задачи B1.
public class FeatureStartStoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"fss-{Guid.NewGuid():N}");

    public FeatureStartStoreTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private string FilePath => Path.Combine(_dir, "feature-starts.json");

    private FeatureStartStore NewStore() => new(FilePath);

    private static FeatureStartRecord NewRecord(string key = "k1") => new()
    {
        Key = key,
        TenantOwnerId = "tenant-1",
        ProjectId = "p1",
        ProjectTenantId = "tenant-1",
        Snapshot = new FeatureStartSnapshot
        {
            Title = "Фича",
            Brief = new FeatureStartBrief { Kind = "text", Text = "бриф" },
            PreferredRoute = "",
        },
    };

    [Fact]
    public void НовыйСтор_Пуст()
    {
        NewStore().Find("k1", "tenant-1").Should().BeNull();
    }

    [Fact]
    public void GetOrCreate_НовыйКлюч_СоздаётОднуЗаписьВФайле()
    {
        var store = NewStore();
        var (record, created) = store.GetOrCreate("k1", "tenant-1", () => NewRecord("k1"));

        created.Should().BeTrue();
        record.State.Should().Be(FeatureStartState.ChatPending);
        record.ReservedChatId.Should().NotBeNullOrEmpty();
        record.ReservedEpicId.Should().NotBeNullOrEmpty();
        JsonDocument.Parse(File.ReadAllText(FilePath)).RootElement.GetProperty("Starts").GetArrayLength().Should().Be(1);
    }

    [Fact]
    public void GetOrCreate_СуществующийКлюч_ВозвращаетТуже_БезНовойЗаписи()
    {
        var store = NewStore();
        var (first, created) = store.GetOrCreate("k1", "tenant-1", () => NewRecord("k1"));
        created.Should().BeTrue();

        var (second, secondCreated) = store.GetOrCreate("k1", "tenant-1", () => NewRecord("k1"));
        secondCreated.Should().BeFalse("повтор ключа не создаёт вторую запись");
        second.Id.Should().Be(first.Id);
        second.ReservedChatId.Should().Be(first.ReservedChatId);
        second.ReservedEpicId.Should().Be(first.ReservedEpicId);
        JsonDocument.Parse(File.ReadAllText(FilePath)).RootElement.GetProperty("Starts").GetArrayLength().Should().Be(1);
    }

    [Fact]
    public void Reload_PreservesReservedIdsAndState()
    {
        var store = NewStore();
        var (record, _) = store.GetOrCreate("k1", "tenant-1", () => NewRecord("k1"));
        record.State = FeatureStartState.EpicPending;
        record.LastError = null;
        store.Update(record);

        var reloaded = NewStore();
        var found = reloaded.Find("k1", "tenant-1");
        found.Should().NotBeNull("запись переживает рестарт");
        found!.Id.Should().Be(record.Id);
        found.ReservedChatId.Should().Be(record.ReservedChatId);
        found.ReservedEpicId.Should().Be(record.ReservedEpicId);
        found.State.Should().Be(FeatureStartState.EpicPending);
    }

    [Fact]
    public async Task ConcurrentGetOrCreate_SameKeySingleRecord()
    {
        const int workers = 16;
        var store = NewStore();
        // Пауза внутри create() растягивает окно find→add: без per-key lock потоки
        // пересекаются в нём гарантированно (иначе гонка микроскопична и мутация не краснеет)
        var results = await Task.WhenAll(Enumerable.Range(0, workers)
            .Select(_ => Task.Run(() => store.GetOrCreate("k1", "tenant-1",
                () => { Thread.Sleep(20); return NewRecord("k1"); })))
            .ToArray());

        results.Select(r => r.Record.Id).Distinct().Should().HaveCount(1,
            "одна запись на ключ при параллельных вызовах");
        results.Select(r => r.Record.ReservedChatId).Distinct().Should().HaveCount(1);
        results.Select(r => r.Record.ReservedEpicId).Distinct().Should().HaveCount(1);
        JsonDocument.Parse(File.ReadAllText(FilePath)).RootElement.GetProperty("Starts").GetArrayLength()
            .Should().Be(1, "в файле одна запись на ключ");
    }

    [Fact]
    public void ComputeKey_Детерминирован_И_ЧувствителенКСегментам()
    {
        // Одинаковые входы — один ключ
        FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "бриф", null, "")
            .Should().Be(FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "бриф", null, ""));

        // length-prefix закрывает склейку: (title="x", brief="abc") ≠ (title="xa", brief="bc")
        FeatureStartStore.ComputeKey("t", "p", "x", "text", "abc", null, "")
            .Should().NotBe(FeatureStartStore.ComputeKey("t", "p", "xa", "text", "bc", null, ""));

        // caller/persona вне ключа — в сигнатуре их НЕТ; чувствительность к снимку:
        FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "бриф", null, "")
            .Should().NotBe(FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "другой бриф", null, ""),
                "изменённый бриф — новый ключ и новая фича");
        FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "бриф", null, "")
            .Should().NotBe(FeatureStartStore.ComputeKey("t2", "p", "Фича", "text", "бриф", null, ""),
                "другой арендатор — другой ключ");

        // Нормализация: CRLF→LF и Trim краёв — тот же бриф
        FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "бриф", null, "")
            .Should().Be(FeatureStartStore.ComputeKey("t", "p", "Фича", "text", "  бриф\r\n", null, ""));
    }

    // Хвост ревью R-B1 №3: записи эпохи B1 (для note-брифа ключ выводился из id заметки, текст
    // снимка пустой, заголовка заметки стор не писал) после перехода на ключ по содержимому
    // осиротели — ни один повтор их не найдёт. Стор вычищает их при загрузке и сохраняет файл.
    [Fact]
    public void Load_ВычищаетОсиротевшиеЗаписиЭпохиB1_ЖивыеОстаются()
    {
        var orphanKey = FeatureStartStore.ComputeKey("tenant-1", "p1", "Фича B1", "note", "", "note-1", "");
        var liveKey = FeatureStartStore.ComputeKey("tenant-1", "p1", "Фича B2", "note", "тело", "note-2", "");
        File.WriteAllText(FilePath, JsonSerializer.Serialize(new FeatureStartFile
        {
            Version = FeatureStartStore.FormatVersion,
            Starts =
            [
                new FeatureStartRecord
                {
                    Key = orphanKey, TenantOwnerId = "tenant-1", ProjectId = "p1", ProjectTenantId = "tenant-1",
                    Snapshot = new FeatureStartSnapshot
                    {
                        Title = "Фича B1",
                        Brief = new FeatureStartBrief { Kind = "note", Text = "", NoteId = "note-1" },
                    },
                },
                new FeatureStartRecord
                {
                    Key = liveKey, TenantOwnerId = "tenant-1", ProjectId = "p1", ProjectTenantId = "tenant-1",
                    Snapshot = new FeatureStartSnapshot
                    {
                        Title = "Фича B2",
                        Brief = new FeatureStartBrief
                        {
                            Kind = "note", Text = "тело", NoteId = "note-2",
                            NoteTitle = "Заметка", NoteSource = "p1", NoteUpdatedAt = "2026-11-30T00:00:00Z",
                        },
                    },
                },
            ],
        }));

        var store = NewStore();

        store.Find(orphanKey, "tenant-1").Should().BeNull("осиротевшая запись B1 вычищена");
        // живой снимок B2 не тронут: Equal — сравнение последовательности, «причина» тут не аргумент
        store.All("tenant-1").Select(r => r.Key).Should().Equal(liveKey);

        // Вычистка сохранена на диск: файл не возит мусор на каждом старте
        JsonDocument.Parse(File.ReadAllText(FilePath)).RootElement.GetProperty("Starts")
            .EnumerateArray().Select(e => e.GetProperty("Key").GetString()).Should().Equal(liveKey);
    }
}
