using ClaudeHomeServer.Services.Llm.External;
using FluentAssertions;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Llm.Tests.External;

// Счётчик внешних запросов фасада (карточка S2-meter, разрез 29752e2a §1, §6):
// конкуренция Begin/Dispose (50 параллельных по 2 ключам × 2 дорожкам), очистка при
// нуле, одноразовость Dispose (двойной не уводит в минус), контракт пика (TakePeak —
// максимум с прошлого взятия со сбросом к текущему; ResetPeakAfterGap выбрасывает
// накопленное), память дорожки в токене при смене StatsEngine посреди запроса и
// IsAttributed по явному StatsEngine конфига.
public sealed class ExternalLoadMeterTests
{
    // ─── c1: конкуренция и очистка ───────────────────────────────────────────────────

    [Fact]
    public async Task ПятьдесятПараллельныхBeginDispose_СчётчикиПусты_ПикНеНижеФактическогоМаксимума()
    {
        var meter = new ExternalLoadMeter(new FakeMonitor());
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
        var meter = new ExternalLoadMeter(new FakeMonitor());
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
        var meter = new ExternalLoadMeter(new FakeMonitor());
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
        var meter = new ExternalLoadMeter(new FakeMonitor());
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
        var meter = new ExternalLoadMeter(monitor);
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
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "a", StatsEngine = "main" });
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "b", StatsEngine = "gemma" });
        monitor.CurrentValue.Engines.Add(new ExternalEngineOptions { Model = "c", StatsEngine = "" });
        var meter = new ExternalLoadMeter(monitor);

        meter.IsAttributed("main").Should().BeTrue();
        meter.IsAttributed("gemma").Should().BeTrue();
        meter.IsAttributed("другая").Should().BeFalse("движок с такой дорожкой не настроен");
        meter.IsAttributed("").Should().BeFalse("пустое имя — не привязка");
    }

    [Fact]
    public void Active_VozvrshaetImyaISchisloPoslePovtornogoBegin()
    {
        var meter = new ExternalLoadMeter(new FakeMonitor());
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