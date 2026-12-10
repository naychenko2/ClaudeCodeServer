using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.External;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Tests.Services.LocalStats;

// Дорожка статистики и внешний счётчик фасада /ext/llm (карточка S3-track, разрез 29752e2a §3, §6):
// ExternalActive точки — пик одновременных внешних запросов с прошлой точки. Три состояния:
// привязано и тихо → 0; не привязано или фасад выключен → null; дорожка down → точек нет.
// Контракт пика S2 (потребитель): TakePeak на точке, ResetPeakAfterGap перед первой точкой
// после разрыва (> 2×PointStep) — старый пик не переносится. Горячая смена StatsEngine
// посреди запроса: End остаётся на дорожке Begin, после снятия привязки новые точки — null,
// записанные пики не переписываются.
public sealed class EngineStatsTrackExternalTests
{
    // ─── c1: три состояния ExternalActive ────────────────────────────────────────────────

    // Привязано и тихо: фасад включён, StatsEngine=main, запросов не было → ExternalActive=0
    // (ноль — измерение: линия по нулю, а не «нет данных»).
    // Мутация: не вызывать TakePeak на точке — поле останется null, тест краснеет.
    [Fact]
    public async Task ПривязаноITихо_ТочкаSPikom0()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main"));

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync();

        var history = h.GetHistory();
        history.Should().HaveCount(1);
        history[0].ExternalActive.Should().Be(0, "привязано и тихо — ноль, не null");
    }

    // Фасад выключен (StatsEngine в конфиге остался, Enabled=false): привязки нет →
    // ExternalActive=null (не 0: «нет данных», а не «наблюдали ноль»).
    // Мутация: убрать проверку Enabled из IsAttributed — точка получит 0, тест краснеет.
    [Fact]
    public async Task ФасадВыключен_ТочкаSCnull()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main")); // Enabled остаётся false

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync();

        h.GetHistory()[0].ExternalActive.Should().BeNull("фасад выключен — нет данных");
    }

    // Дорожка не привязана (движок фасада смотрит в другую дорожку): ExternalActive=null.
    [Fact]
    public async Task НеПривязано_ТочкаSCnull()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "gemma" });
        var h = new Harness(NewMeter(monitor, "main")); // StatsEngine=gemma, дорожка — main

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync();

        h.GetHistory()[0].ExternalActive.Should().BeNull("дорожка main не привязана к внешнему движку");
    }

    // Дорожка down: точек кольца нет вовсе — и ExternalActive не появляется (разрыв для фронта).
    [Fact]
    public async Task ДорожкаDown_ТочекНет()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main"));

        h.Source.Snapshots.Enqueue(null); // /metrics молчит — down
        await h.PollOnceAsync();

        h.GetHistory().Should().BeEmpty("у down нет точек кольца");
    }

    // Без счётчика в дорожке (необязательный шов): поведение прежнее — ExternalActive=null.
    [Fact]
    public async Task БезСчётчика_ТочкаSCnull()
    {
        var h = new Harness(meter: null);

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync();

        h.GetHistory()[0].ExternalActive.Should().BeNull("нет счётчика — поле не заполняется");
    }

    // ─── c2: пик между точками и разрыв ─────────────────────────────────────────────────

    // Запрос 300 мс между точками: следующая точка — 1 (пик не потерян), ещё следующая — 0.
    // Мутация: не вызывать TakePeak на точке — обе точки получат null, тест краснеет.
    [Fact]
    public async Task ЗапросМеждуТочками_СледующаяТочка1_ЕщёСледующая0()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main"));

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 0 (t=0): пик 0

        // Допущенный запрос живёт 300 мс между точками кольца (шаг 5 с).
        var token = h.Meter!.Begin("main", "k1", "площадка");
        h.Time.Advance(TimeSpan.FromMilliseconds(300));
        token.Dispose();

        h.Time.Advance(TimeSpan.FromSeconds(5) - TimeSpan.FromMilliseconds(300));
        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 1 (t=5s): TakePeak → 1

        h.Time.Advance(TimeSpan.FromSeconds(5));
        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 2 (t=10s): пик сброшен → 0

        var history = h.GetHistory();
        history.Should().HaveCount(3);
        history[1].ExternalActive.Should().Be(1, "пик между точками не теряется");
        history[2].ExternalActive.Should().Be(0, "пик взят: следующая точка — ноль");
    }

    // Разрыв (> 2×PointStep): перед точкой ResetPeakAfterGap — накопленный ДО разрыва пик
    // не переносится: точка получает ТЕКУЩЕЕ значение (запрос успел завершиться → 0).
    // Мутация: убрать вызов ResetPeakAfterGap после разрыва — точка получит старый пик 1,
    // тест краснеет.
    [Fact]
    public async Task Разрыв_СтарыйПикНеПереносится_ТочкаEqualsТекущееЗначение()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main"));

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 0 (t=0)

        // Запрос допущен и завершён до разрыва: накопленный пик 1, текущее 0.
        var token = h.Meter!.Begin("main", "k1", "площадка");
        token.Dispose();

        h.Time.Advance(TimeSpan.FromSeconds(15)); // разрыв: > 2×PointStep (10 с)
        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 1 (t=15s): сброс пика → текущее значение

        h.GetHistory()[1].ExternalActive.Should().Be(0, "пик до разрыва не перенесён в новую точку");
    }

    // Разрыв при ЖИВОМ запросе: точка получает текущее значение (1) — длящийся запрос
    // виден и после разрыва (сброс пика к текущему, а не к нулю).
    [Fact]
    public async Task РазрывСЖивымЗапросом_ТочкаEqualsТекущееЗначение()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main"));

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 0 (t=0)

        var token = h.Meter!.Begin("main", "k1", "площадка"); // запрос жив через разрыв

        h.Time.Advance(TimeSpan.FromSeconds(15));
        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 1 (t=15s): сброс к текущему → 1

        h.GetHistory()[1].ExternalActive.Should().Be(1, "длящийся запрос попадает в точку после разрыва");
        token.Dispose();
    }

    // ─── c4: горячая смена StatsEngine ──────────────────────────────────────────────────

    // Begin на main, смена StatsEngine на gemma, Dispose: End вычтен с main (токен помнит
    // дорожку), gemma не ушла в минус. После снятия привязки новая точка — null (не 0),
    // записанные пики в кольце не переписаны.
    // Мутация: после снятия привязки писать 0 вместо null — тест краснеет.
    [Fact]
    public async Task ГорячаяСмена_EndNaStarsheyDorozhke_NovyeTochkiNull()
    {
        var monitor = new FakeExternalMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });
        var h = new Harness(NewMeter(monitor, "main", "gemma"));

        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 0 (t=0): привязано, пик 0

        var token = h.Meter!.Begin("main", "k1", "площадка");
        // Горячая смена опций посреди запроса: StatsEngine main → gemma.
        monitor.CurrentValue.Engines[0].StatsEngine = "gemma";
        token.Dispose(); // End обязан вычесться с main (дорожка Begin), не с gemma

        h.Time.Advance(TimeSpan.FromSeconds(5));
        h.Source.Snapshots.Enqueue(new EngineSnapshot { Running = 0, Waiting = 0 });
        await h.PollOnceAsync(); // точка 1 (t=5s): main больше не привязан → null

        var history = h.GetHistory();
        history[0].ExternalActive.Should().Be(0, "записанный пик не переписан снятием привязки");
        history[1].ExternalActive.Should().BeNull("после снятия привязки новые точки — null, не 0");
        h.Meter!.Active("main").Should().BeEmpty("End вычтен с дорожки Begin");
        h.Meter.TakePeak("gemma").Should().Be(0, "чужая дорожка не ушла в минус");
    }

    // ─── Обвязка ────────────────────────────────────────────────────────────────────────

    // Дорожка на фейковых часах и фейковом источнике; счётчик — необязательный шов
    // (null — поведение прежнее). Опросы гоняются напрямую (PollOnceAsync), без фонового цикла.
    private sealed class Harness
    {
        public ManualTime Time { get; } = new();
        public FakeOptionsMonitor<LocalModelStatsOptions> Options { get; } =
            new(new LocalModelStatsOptions { Enabled = true });
        public FakeSource Source { get; } = new();
        public EngineStatsTrack Track { get; }
        public ExternalLoadMeter? Meter { get; }

        public Harness(ExternalLoadMeter? meter = null)
        {
            Meter = meter;
            Track = new EngineStatsTrack(
                "main", Options, () => (Source, "vllm", "m", null, true),
                Time, NullLogger.Instance, null, meter);
        }

        public Task PollOnceAsync() => Track.PollOnceAsync();

        public IReadOnlyList<LocalModelStatsPoint> GetHistory() => Track.GetHistory(TimeSpan.FromHours(1));
    }

    // Счётчик с фейковым каталогом дорожек: список дорожек передаётся явно —
    // IsAttributed сверяется с ним (каталог поллера в юнит-тестах не поднимаем).
    private static ExternalLoadMeter NewMeter(FakeExternalMonitor monitor, params string[] directoryTracks)
    {
        var dir = new FakeDirectory();
        dir.NamesList.AddRange(directoryTracks);
        return new ExternalLoadMeter(monitor, new Lazy<ILocalEngineStatsDirectory>(() => dir));
    }

    // Фейковые часы: время двигает тест, а не Task.Delay.
    private sealed class ManualTime : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 10, 13, 12, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan by) => _now += by;
    }

    // IOptionsMonitor с переключаемым значением (горячая смена StatsEngine).
    private sealed class FakeOptionsMonitor<T>(T value) : IOptionsMonitor<T>
    {
        public T CurrentValue { get; set; } = value;
        public T Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<T, string?> listener) => null;
    }

    // Фейковый источник метрик: тест задаёт очередь снимков (null — сбой /metrics).
    private sealed class FakeSource : IEngineMetricsSource
    {
        public Queue<EngineSnapshot?> Snapshots { get; } = new();
        public Task<EngineSnapshot?> ReadAsync(CancellationToken ct = default)
            => Task.FromResult(Snapshots.Count > 0 ? Snapshots.Dequeue() : null);
    }

    // Минимальный ILocalEngineStatsDirectory: для IsAttributed значим только Names.
    private sealed class FakeDirectory : ILocalEngineStatsDirectory
    {
        public List<string> NamesList { get; } = [];
        public IReadOnlyList<string> Names => NamesList;
        public LocalModelStatsCurrent? CurrentOf(string name) => null;
        public IReadOnlyList<LocalModelStatsPoint> HistoryOf(string name, TimeSpan window, long? sinceUnixMs = null) => [];
    }

    // Минимальный IOptionsMonitor опций фасада: CurrentValue меняется из теста.
    private sealed class FakeExternalMonitor : IOptionsMonitor<ExternalLlmOptions>
    {
        public ExternalLlmOptions CurrentValue { get; set; } = new();
        public string Name => string.Empty;
        public ExternalLlmOptions Get(string? name) => CurrentValue;
        public IDisposable OnChange(Action<ExternalLlmOptions, string?> listener) => new Noop();

        private sealed class Noop : IDisposable
        {
            public void Dispose() { }
        }
    }
}