using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Spend;

namespace ClaudeHomeServer.Tests.Services;

// Шва агрегации расхода по провайдерам (ISpendProviderReader, Core, шаг Б2): срез по
// сырому Provider без схлопывания sub-*, сумма деталей и дневных агрегатов без двойного
// счёта, безопасность чтения при параллельной записи.
public class ProviderSpendReaderTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "spend-provider-" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }

    // Окно деталей 1 день: любой ноябрьский день за его окном — свёртка RollupOlderThan
    // возможна детерминированно, независимо от системной даты
    private SpendStore NewStore() => new(_dir, detailDays: 1);

    private static readonly DateOnly From = new(2026, 11, 1);
    private static readonly DateOnly To = new(2026, 11, 20);
    private static readonly DateTime NovTs = new(2026, 11, 10, 12, 0, 0, DateTimeKind.Utc);

    private static SpendRecord Rec(DateTime ts, string provider = "claude",
        long input = 10, long output = 5, long cacheRead = 100, long cacheCreate = 20,
        double? costUsd = 1.0, double? costRub = null, double? costCredits = null,
        int generations = 0, string source = SpendSources.ChatTurn) => new()
    {
        Timestamp = ts,
        OwnerId = "u1",
        Provider = provider,
        Model = "claude-opus-4",
        Source = source,
        InputTokens = input,
        OutputTokens = output,
        CacheReadTokens = cacheRead,
        CacheCreationTokens = cacheCreate,
        CostUsd = costUsd,
        CostRub = costRub,
        CostCredits = costCredits,
        Generations = generations,
    };

    // --- инвариант «день ЛИБО в деталях, ЛИБО в daily»: один день, двойного счёта нет ---

    [Fact]
    public void ДеталиИДневныеОдинДень_БезДвойногоСчёта()
    {
        var store = NewStore();
        store.Record(Rec(NovTs, input: 100, output: 10, costUsd: 1.5));
        store.RollupOlderThan(DateOnly.FromDateTime(DateTime.UtcNow)); // день 2026-11-10 свёрнут в daily
        // «Поздняя» запись того же дня (обрванный backfill): день снова и в деталях, и в daily
        store.Record(Rec(NovTs, input: 7, output: 3, costUsd: 0.25));

        var buckets = new ProviderSpendReader(store).SpendByProvider(From, To);

        // День учтён один раз — агрегатом: 100/10, а не 107/13; сумма и Turns — из агрегата
        var b = Assert.Single(buckets);
        Assert.Equal(100, b.Input);
        Assert.Equal(10, b.Output);
        Assert.Equal(1.5, b.CostUsd);
        Assert.Equal(1, b.Turns);
    }

    // Тот же инвариант на обычном пути: свёрнутый день есть только в daily, несвёрнутый —
    // только в деталях; оба дня диапазона сложены ровно по одному разу
    [Fact]
    public void СвёрнутыйИЖивойДни_СложеныПоОдномуРазу()
    {
        var store = NewStore();
        store.Record(Rec(NovTs, input: 100, output: 10)); // 2026-11-10 → будет свёрнут
        store.RollupOlderThan(DateOnly.FromDateTime(DateTime.UtcNow));
        var today = DateOnly.FromDateTime(DateTime.UtcNow); // сегодня — в окне деталей
        store.Record(Rec(DateTime.SpecifyKind(DateTime.UtcNow, DateTimeKind.Utc), input: 40, output: 4));

        var buckets = new ProviderSpendReader(store).SpendByProvider(new DateOnly(2026, 11, 1), today);

        var b = Assert.Single(buckets);
        Assert.Equal(140, b.Input); // 100 из агрегата + 40 из деталей, без пропуска и без повтора
        Assert.Equal(2, b.Turns);
    }

    // --- пустой диапазон ---

    [Fact]
    public void ПустойДиапазон_ПустойСписок()
    {
        var store = NewStore();
        store.Record(Rec(NovTs));

        // from > to: ни одна дата не входит в диапазон
        Assert.Empty(new ProviderSpendReader(store).SpendByProvider(To, From));
        // нормальный диапазон целиком до данных
        Assert.Empty(new ProviderSpendReader(store).SpendByProvider(new DateOnly(2026, 10, 1), new DateOnly(2026, 10, 31)));
    }

    // --- два провайдера раздельно ---

    [Fact]
    public void ДваПровайдера_Раздельно()
    {
        var store = NewStore();
        store.Record(Rec(NovTs, provider: "claude", input: 100, costUsd: 2.0));
        store.Record(Rec(NovTs, provider: "minimax", input: 50, costUsd: 0.5, costRub: 40.0));

        var buckets = new ProviderSpendReader(store).SpendByProvider(From, To);

        Assert.Equal(2, buckets.Count);
        var claude = buckets.Single(b => b.Provider == "claude");
        var minimax = buckets.Single(b => b.Provider == "minimax");
        Assert.Equal(100, claude.Input);
        Assert.Equal(2.0, claude.CostUsd);
        Assert.Equal(0, claude.CostRub);
        Assert.Equal(50, minimax.Input);
        Assert.Equal(0.5, minimax.CostUsd);
        // Валюты не смешиваются: рублёвая сумма живёт в CostRub своей строки
        Assert.Equal(40.0, minimax.CostRub);
        Assert.Equal(2, claude.Turns + minimax.Turns);
    }

    // --- ключ СЫРОЙ: sub-* не схлопывать, free/локальные не отсеивать ---

    [Fact]
    public void SubKey_ОстаётсяСырым_AFreeНеОтсеивается()
    {
        var store = NewStore();
        store.Record(Rec(NovTs, provider: "sub-x", input: 100, costUsd: 1.0));
        store.Record(Rec(NovTs, provider: "claude", input: 7, costUsd: 0.1));
        store.Record(Rec(NovTs, provider: "local-qwen", input: 55, costUsd: 0, source: SpendSources.Free));

        var buckets = new ProviderSpendReader(store).SpendByProvider(From, To);

        // NormalizeProvider (sub-* → claude) — дело план-сервиса при джойне, не ридера;
        // порядок выдачи — Ordinal по ключу
        Assert.Equal(new[] { "claude", "local-qwen", "sub-x" }, buckets.Select(b => b.Provider).ToArray());
        Assert.Equal(100, buckets.Single(b => b.Provider == "sub-x").Input);
        // Локальный провайдер остаётся в выдаче: бесплатность решает план-сервис
        Assert.Equal(55, buckets.Single(b => b.Provider == "local-qwen").Input);
    }

    // --- конкурентность: параллельный Record во время чтения не роняет его и не двоит ---

    [Fact]
    public async Task Гонка_ПараллельныйRecord_НеРоняетЧтение_ИНеДаётДвойногоСчёта()
    {
        var store = NewStore();
        const int writers = 30;
        const long unitInput = 1000, unitOutput = 100; // одинаковая «единица» записи: кратность суммы проверяема точно
        store.Record(Rec(NovTs, input: 7, output: 3)); // база вне единиц гонки

        var reader = new ProviderSpendReader(store);

        // Чтение идёт ПОСЛЕ начала записи, без Task.Delay: Record ещё в работе
        var writeTasks = Enumerable.Range(0, writers)
            .Select(_ => Task.Run(() => store.Record(Rec(NovTs, input: unitInput, output: unitOutput))))
            .ToList();
        var readTask = Task.Run(() => reader.SpendByProvider(From, To));
        writeTasks.Add(readTask);
        await Task.WhenAll(writeTasks); // исключение из чтения прилетит сюда

        // Раннее чтение не роняется и не «рвёт» запись: сумма — база + k полных единиц,
        // 0 ≤ k ≤ writers (запись атомарна под lock дня: либо видна целиком, либо нет;
        // двойного счёта одной записи нет ни при каком переплетении)
        var during = Assert.Single(await readTask);
        Assert.True(during.Input % unitInput == 7 && during.Output % unitOutput == 3,
            $"сумма раннего чтения не кратна целым записям: Input={during.Input}, Output={during.Output}");
        var duringUnits = (during.Input - 7) / unitInput;
        Assert.InRange(duringUnits, 0, writers);
        Assert.Equal(duringUnits + 1, during.Turns); // Turns сходится с числом видимых записей

        // После конца записи — ровно база + все единицы: параллельная запись ничего не
        // потеряла и не продублировала
        var after = Assert.Single(reader.SpendByProvider(From, To));
        Assert.Equal(7 + writers * unitInput, after.Input);
        Assert.Equal(3 + writers * unitOutput, after.Output);
        Assert.Equal(writers + 1, after.Turns);
    }
}
