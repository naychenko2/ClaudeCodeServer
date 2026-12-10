using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.External;
using FluentAssertions;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Llm.Tests.External;

// Счётчик внешних запросов фасада (карточка S2-meter, разрез 29752e2a §1, §6):
// конкуренция Begin/Dispose (50 параллельных по 2 ключам × 2 дорожкам), очистка при
// нуле, одноразовость Dispose (двойной не уводит в минус), контракт пика (TakePeak —
// максимум с прошлого взятия со сбросом к текущему; ResetPeakAfterGap выбрасывает
// накопленное), память дорожки в токене при смене StatsEngine посреди запроса и
// IsAttributed: Enabled фасада + каталог дорожек поллера + явный StatsEngine конфига.
public sealed class ExternalLoadMeterTests
{
    // ─── c1: конкуренция и очистка ───────────────────────────────────────────────────

    [Fact]
    public async Task ПятьдесятПараллельныхBeginDispose_СчётчикиПусты_ПикНеНижеФактическогоМаксимума()
    {
        var meter = NewMeter(new FakeMonitor());
        var tracks = new[] { "main", "gemma" };
        var keys = new[] { ("k1", "площадка-один"), ("k2", "площадка-два") };

        // Независимый от счётчика замер одновременности: окно замера УЗЕ внутри окна
        // счётчика (Begin раньше инкремента, Dispose позже декремента), поэтому пик
        // счётчика ≥ замеренного максимума — нижняя граница для проверки.
        var live = new int[2];
        var max = new int[2];

        var tasks = new List<Task>();
        for (var i = 0; i < 50; i++)
        {
            var ti = i % 2;
            var (keyId, keyName) = keys[i % 2];
            tasks.Add(Task.Run(() =>
            {
                var token = meter.Begin(tracks[ti], keyId, keyName);
                var cur = Interlocked.Increment(ref live[ti]);
                int old;
                while ((old = Volatile.Read(ref max[ti])) < cur
                       && Interlocked.CompareExchange(ref max[ti], cur, old) != old) { }
                token.Dispose();
                if (i % 5 == 0) token.Dispose(); // повторный Dispose — no-op
                Interlocked.Decrement(ref live[ti]);
            }));
        }
        await Task.WhenAll(tasks);

        for (var t = 0; t < tracks.Length; t++)
        {
            meter.Active(tracks[t]).Should().BeEmpty("все токены закрыты: счётчики пусты");
            var peak = meter.TakePeak(tracks[t]);
            peak.Should().BeGreaterThanOrEqualTo(max[t],
                "пик счётчика не ниже замеренного максимума одновременности");
            peak.Should().BeGreaterThanOrEqualTo(1, "на каждой дорожке были запросы");
        }
    }

    [Fact]
    public void ДвойнойDisposeНеУводитСчётчикВМинус()
    {
        var meter = NewMeter(new FakeMonitor());
        var token = meter.Begin("main", "k1", "площадка");
        token.Dispose();
        token.Dispose(); // повторный — no-op (одноразовость, образец Slot трекера)

        meter.Active("main").Should().BeEmpty();
        // Сброс пика к текущему: если бы повторный Dispose снял счётчик ещё раз,
        // текущее значение ушло бы в −1 и следующий Begin дал бы пик 0 вместо 1.
        meter.TakePeak("main");
        var next = meter.Begin("main", "k1", "площадка");
        meter.TakePeak("main").Should().Be(1, "двойной Dispose не увёл счётчик ниже нуля");
        next.Dispose();
        meter.Active("main").Should().BeEmpty();
    }

    // ─── контракт пика (владелец — здесь, потребитель S3-track) ──────────────────────

    [Fact]
    public void TakePeak_ОтдаётМаксимумСПрошлогоВзятияISbrosaKTekushchemu()
    {
        var meter = NewMeter(new FakeMonitor());
        var a = meter.Begin("main", "k1", "один");
        var b = meter.Begin("main", "k2", "два");

        meter.TakePeak("main").Should().Be(2);
        // Сброс к текущему: запросы ещё живы — повторный TakePeak без новой активности
        // выдаёт тот же пик (длящийся запрос попадает в обе точки кольца — контракт S3).
        meter.TakePeak("main").Should().Be(2);

        a.Dispose(); // Current=1, пик остаётся 2
        meter.TakePeak("main").Should().Be(2, "пик с прошлого взятия не уменьшается текущим");
        // После этого взятия базой стал текущий момент (1): снижение Current до 0 пик
        // «с прошлого взятия» не меняет.
        b.Dispose();
        meter.TakePeak("main").Should().Be(1);
        meter.Active("main").Should().BeEmpty();
    }

    [Fact]
    public void ResetPeakAfterGap_ВыбрасываетНакопленныйПик()
    {
        var meter = NewMeter(new FakeMonitor());
        var tokens = Enumerable.Range(0, 5).Select(_ => meter.Begin("main", "k1", "площадка")).ToArray();
        for (var i = 0; i < 4; i++) tokens[i].Dispose(); // Current=1, накопленный пик=5

        meter.ResetPeakAfterGap("main");
        meter.TakePeak("main").Should().Be(1, "накопленный пик 5 выброшен, пик сброшен к текущему");
        tokens[4].Dispose();
        meter.Active("main").Should().BeEmpty();
    }

    // ─── дорожка в токене и привязка ────────────────────────────────────────────────

    [Fact]
    public void СменаStatsEnginePosrediZaprosa_EndNaStarsheyDorozhke()
    {
        var monitor = new FakeMonitor();
        var meter = NewMeter(monitor);
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "m", StatsEngine = "main" });

        var token = meter.Begin("main", "k1", "площадка");
        // Смена StatsEngine посреди запроса: End обязан вычесть с дорожки Begin,
        // а не с новой (токен помнит дорожку).
        monitor.CurrentValue.Engines[0].StatsEngine = "gemma";
        token.Dispose();

        meter.Active("main").Should().BeEmpty();
        meter.Active("gemma").Should().BeEmpty("End не перенёсся на новую дорожку");
        meter.TakePeak("gemma").Should().Be(0, "чужая дорожка не ушла в минус");
    }

    [Fact]
    public void IsAttributed_ПоЯвномуStatsEngineKonfiga()
    {
        var monitor = new FakeMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "a", StatsEngine = "main" });
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "b", StatsEngine = "gemma" });
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "c", StatsEngine = "" });
        var meter = NewMeter(monitor, "main", "gemma");

        meter.IsAttributed("main").Should().BeTrue();
        meter.IsAttributed("gemma").Should().BeTrue();
        meter.IsAttributed("другая").Should().BeFalse("движок с такой дорожкой не настроен");
        meter.IsAttributed("").Should().BeFalse("пустое имя — не привязка");
    }

    [Fact]
    public void IsAttributed_ВыключенныйФасадFalse_ПослеВключенияTrue()
    {
        // Фасад выключен (Enabled — дефолт false), а StatsEngine в конфиге остался:
        // привязки нет (S3 обязан получить null, а не линию по нулям). Включение не
        // меняет привязку. Тест ловит удаление проверки Enabled.
        var monitor = new FakeMonitor();
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "a", StatsEngine = "main" });
        var meter = NewMeter(monitor, "main");

        meter.IsAttributed("main").Should().BeFalse("фасад выключен — привязки нет");
        monitor.CurrentValue.Enabled = true;
        meter.IsAttributed("main").Should().BeTrue("включение не меняет привязку");
    }

    [Fact]
    public void IsAttributed_ДорожкаВнеКаталогаFalse_ИзвестнаяПривязаннаяTrue()
    {
        // StatsEngine явно настроен, но дорожки нет в каталоге поллера: фасад честно не
        // приписывает запросы (fail-closed, ResolveTrack), IsAttributed обязан говорить
        // false. Тест ловит удаление проверки каталога.
        var monitor = new FakeMonitor();
        monitor.CurrentValue.Enabled = true;
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "a", StatsEngine = "ghost" });
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "b", StatsEngine = "main" });
        var meter = NewMeter(monitor, "main"); // «ghost» в каталоге отсутствует

        meter.IsAttributed("ghost").Should().BeFalse("дорожки нет в каталоге поллера");
        meter.IsAttributed("main").Should().BeTrue("известная дорожка с явной привязкой");
    }

    [Fact]
    public void Active_VozvrshaetImyaISchisloPoslePovtornogoBegin()
    {
        var meter = NewMeter(new FakeMonitor());
        var a1 = meter.Begin("main", "k1", "старое-имя");
        var a2 = meter.Begin("main", "k1", "новое-имя"); // имя берётся последнее при Begin
        var b = meter.Begin("main", "k2", "другая");

        var active = meter.Active("main");
        active.Should().HaveCount(2);
        active.Should().Contain(e => e.Name == "новое-имя" && e.Requests == 2);
        active.Should().Contain(e => e.Name == "другая" && e.Requests == 1);

        a1.Dispose();
        a2.Dispose();
        b.Dispose();
        meter.Active("main").Should().BeEmpty("при нуле запись удаляется");
    }

    // Счётчик с фейковым каталогом дорожек: список дорожек передаётся явно —
    // IsAttributed сверяется с ним (каталог поллера в юнит-тестах не поднимаем).
    private static ExternalLoadMeter NewMeter(FakeMonitor monitor, params string[] directoryTracks)
    {
        var dir = new FakeDirectory();
        dir.NamesList.AddRange(directoryTracks);
        return new ExternalLoadMeter(monitor, new Lazy<ILocalEngineStatsDirectory>(() => dir));
    }

    // Минимальный ILocalEngineStatsDirectory: для IsAttributed значим только Names.
    private sealed class FakeDirectory : ILocalEngineStatsDirectory
    {
        public List<string> NamesList { get; } = [];
        public IReadOnlyList<string> Names => NamesList;
        public LocalModelStatsCurrent? CurrentOf(string name) => null;
        public IReadOnlyList<LocalModelStatsPoint> HistoryOf(string name, TimeSpan window, long? sinceUnixMs = null) => [];
    }

    // Минимальный IOptionsMonitor для юнит-тестов: CurrentValue меняется из теста
    // (смена StatsEngine посреди запроса).
    private sealed class FakeMonitor : IOptionsMonitor<ExternalLlmOptions>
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