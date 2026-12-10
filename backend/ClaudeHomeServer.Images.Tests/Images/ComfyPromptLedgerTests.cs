using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Реестр прогонов ComfyUI (шаг 7): «чей этот prompt_id». Регистрация, перенос в кольцо
// завершённых, чистка кольца старше часа — на фейковых часах (ManualTime), не на Task.Delay,
// поэтому платформонезависимо
public class ComfyPromptLedgerTests
{
    private const string Prompt = "prompt-1";
    private const string Other = "prompt-2";

    private static LocalJobOrigin Origin() => new("owner-1", "session-1", "image", "generate_image", Heavy: false);

    // ─── Регистрация ─────────────────────────────────────────────────────────

    [Fact]
    public void Register_СоздаётАктивнуюЗапись_СПроисхождениемИEta()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register(Prompt, Origin(), etaSeconds: 42);

        ledger.Contains(Prompt).Should().BeTrue("реестр знает этот prompt_id");
        ledger.TryGet(Prompt, out var record).Should().BeTrue();
        record!.Origin.Should().Be(Origin());
        record.EtaSeconds.Should().Be(42);
        record.Outcome.Should().BeNull("ещё не завершён");
        record.StartedAt.Should().BeNull("ещё не начался");
        ledger.Active().Should().ContainSingle().Which.PromptId.Should().Be(Prompt);
    }

    [Fact]
    public void Register_Повторно_НеЗатираетСуществующуюЗапись()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register(Prompt, Origin(), etaSeconds: 42);
        ledger.Register(Prompt, null, etaSeconds: null);

        ledger.TryGet(Prompt, out var record).Should().BeTrue();
        record!.Origin.Should().Be(Origin(), "первая регистрация не затёрта повтором");
        record.EtaSeconds.Should().Be(42);
    }

    [Fact]
    public void Register_ПустойPromptId_НеКопится()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register("", Origin(), 42);

        ledger.Active().Should().BeEmpty();
    }

    // Дефект e304afb1: две точки регистрации одного prompt_id не дают второй строки журнала.
    // Enqueued пишется только для действительно новой активной записи; повторная постановка
    // после завершения (запись уже в кольце) — новый прогон, и его enqueued нужен
    [Fact]
    public void Register_Повторно_ПишетОдноEnqueued()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-ledger-" + Guid.NewGuid().ToString("N"));
        try
        {
            var time = new ManualTime();
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
            }).Build();
            var history = new ComfyRunHistory(EmptyServices.Instance, time, config,
                NullLogger<ComfyRunHistory>.Instance);
            var ledger = new ComfyPromptLedger(time, history);

            ledger.Register(Prompt, Origin(), 42);
            ledger.Register(Prompt, Origin(), 42);   // повтор уже активной записи — молчит
            ledger.Complete(Prompt, "completed", 30, error: null);
            ledger.Register(Prompt, Origin(), 42);   // новый прогон того же prompt_id — enqueued нужен

            var file = Path.Combine(dir, ComfyRunHistory.DirName,
                time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd") + ".jsonl");
            File.ReadAllLines(file).Count(l => l.Contains("\"t\":\"enqueued\""))
                .Should().Be(2, "две реальные постановки — две строки enqueued, повтор активной записи молчит");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); }
            catch (IOException) { }
        }
    }

    // ─── MarkStarted / Complete ──────────────────────────────────────────────

    [Fact]
    public void MarkStarted_СтавитВремяНачала_ОдинРаз()
    {
        var time = new ManualTime();
        var ledger = new ComfyPromptLedger(time);
        ledger.Register(Prompt, Origin(), 42);

        ledger.MarkStarted(Prompt);
        ledger.TryGet(Prompt, out var record).Should().BeTrue();
        record!.StartedAt.Should().Be(time.GetUtcNow());

        time.Advance(TimeSpan.FromSeconds(5));
        ledger.MarkStarted(Prompt);
        record.StartedAt.Should().Be(time.GetUtcNow() - TimeSpan.FromSeconds(5), "время начала не двигается");
    }

    [Fact]
    public void Complete_ПереноситИзАктивныхВКольцо_СИсходомИДлительностью()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register(Prompt, Origin(), 42);
        ledger.MarkStarted(Prompt);

        ledger.Complete(Prompt, "completed", runSeconds: 30, error: null);

        ledger.Contains(Prompt).Should().BeFalse("завершённый прогон не активен");
        ledger.TryGet(Prompt, out var record).Should().BeTrue("запись живёт в кольце завершённых");
        record!.Outcome.Should().Be("completed");
        record.RunSeconds.Should().Be(30);
        record.CompletedAt.Should().NotBeNull();
        ledger.Recent().Should().ContainSingle().Which.PromptId.Should().Be(Prompt);
    }

    [Theory]
    [InlineData("completed")]
    [InlineData("failed")]
    [InlineData("cancelled")]
    [InlineData("interrupted")]
    public void Complete_ВсеИсходы_ХранятсяВКольце(string outcome)
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register(Prompt, Origin(), null);

        ledger.Complete(Prompt, outcome, null, error: null);

        ledger.TryGet(Prompt, out var record).Should().BeTrue();
        record!.Outcome.Should().Be(outcome);
    }

    [Fact]
    public void Complete_НеизвестногоPromptId_НеРоняетРеестр()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register(Prompt, Origin(), 42);

        ledger.Complete("prompt-unknown", "failed", 10, error: null);

        ledger.Contains(Prompt).Should().BeTrue("чужой prompt_id наш не трогает");
    }

    // Есть ли активные прогоны: слушатель прогресса держит сокет, пока есть кому слушать.
    // Только по _active: завершённые (в кольце) активных не дают
    [Fact]
    public void HasActive_ПоАктивным_КольцоНеСчитает()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.HasActive().Should().BeFalse("пустой реестр — нет активных");

        ledger.Register(Prompt, Origin(), 42);
        ledger.HasActive().Should().BeTrue("поставленный прогон активен");

        ledger.Complete(Prompt, "completed", 30, error: null);
        ledger.HasActive().Should().BeFalse("завершённый переехал в кольцо, активных нет");
    }

    // ─── Дефект 2c8ff01a: гонка MarkStarted/Complete без 500 ─────────────────

    // Параллельные poll'ы шлюза (Running и Completed на одну задачу): Complete успевает
    // перенести запись в кольцо — MarkStarted по исчезнувшей записи раньше бросал
    // InvalidOperationException из add-фабрики AddOrUpdate → 500 на POST /jobs.
    // Детерминированная часть: Complete → MarkStarted — no-op, не бросок
    [Fact]
    public void MarkStarted_ПослеПолногоComplete_NoOpНеБросок()
    {
        var time = new ManualTime();
        var ledger = new ComfyPromptLedger(time);
        ledger.Register(Prompt, Origin(), 42);
        ledger.Complete(Prompt, "completed", 30, error: null);

        var act = () => ledger.MarkStarted(Prompt);
        act.Should().NotThrow("исчезнувшая запись — нормальная гонка poll'ов, не сбой");
        ledger.TryGet(Prompt, out var record).Should().BeTrue();
        record!.StartedAt.Should().BeNull("старт завершённой записи задним числом не ставится");
    }

    // Стресс: Register/Complete в одном потоке непрерывно, пока второй крутит MarkStarted —
    // любой порядок перемежения безопасен (бросок жил в микрогонке Complete между ContainsKey
    // и AddOrUpdate и последовательно не воспроизводился)
    [Fact]
    public async Task MarkStarted_ПараллельноСRegisterComplete_НиОдногоБроска()
    {
        var ledger = new ComfyPromptLedger(new ManualTime());
        const int iterations = 5000;
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Запись жива до барьера: иначе оба потока могли стартовать на пустом реестре и
        // разойтись, не войдя в гонку
        ledger.Register(Prompt, Origin(), 42);
        var markLoop = Task.Run(() =>
        {
            start.Task.Wait();
            for (var i = 0; i < iterations; i++)
            {
                ledger.MarkStarted(Prompt);
            }
        });
        // Постановщик живёт, пока идёт гонка: иначе запись «умирает» раньше, чем
        // MarkStarted успевает войти в окно
        var registerLoop = Task.Run(() =>
        {
            start.Task.Wait();
            while (!markLoop.IsCompleted)
            {
                ledger.Register(Prompt, Origin(), 42);
                ledger.Complete(Prompt, "completed", 1, error: null);
            }
        });

        // Старт барьера: оба потока уже запущены в Task.Run, отпускаем их одновременно
        start.SetResult();
        await Task.WhenAll(registerLoop, markLoop);
        ledger.TryGet(Prompt, out _).Should().BeTrue("запись осталась в реестре после гонки");
    }

    // ─── Контракт журнала: started — ровно один, и не позже finished (хвосты К15 п.2-4) ───

    private static (ComfyPromptLedger Ledger, string[] Lines) RunJournal(Action<ComfyPromptLedger> act)
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs-ledger-" + Guid.NewGuid().ToString("N"));
        try
        {
            var time = new ManualTime();
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
            }).Build();
            var history = new ComfyRunHistory(EmptyServices.Instance, time, config,
                NullLogger<ComfyRunHistory>.Instance);
            var ledger = new ComfyPromptLedger(time, history);
            act(ledger);
            var file = Path.Combine(dir, ComfyRunHistory.DirName,
                time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd") + ".jsonl");
            return (ledger, File.ReadAllLines(file));
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); }
            catch (IOException) { }
        }
    }

    [Fact]
    public void MarkStarted_Повторно_ПишетОдноStartedВЖурнал()
    {
        var (_, lines) = RunJournal(l =>
        {
            l.Register(Prompt, Origin(), 42);
            l.MarkStarted(Prompt);
            l.MarkStarted(Prompt);
            l.MarkStarted(Prompt);
        });
        lines.Count(x => x.Contains("\"t\":\"started\"")).Should().Be(1);
    }

    [Fact]
    public void MarkStarted_ПослеComplete_StartedВЖурналНеПишется()
    {
        var (_, lines) = RunJournal(l =>
        {
            l.Register(Prompt, Origin(), 42);
            l.Complete(Prompt, "completed", 1, error: null);
            l.MarkStarted(Prompt);
        });
        lines.Any(x => x.Contains("\"t\":\"started\"")).Should().BeFalse("старт после finished не пишется");
    }

    // Стресс: параллельные MarkStarted и Complete — started (если есть) всегда раньше finished
    [Fact]
    public void MarkStartedИComplete_Параллельно_StartedНеПозжеFinished()
    {
        for (var round = 0; round < 50; round++)
        {
            var (_, lines) = RunJournal(l =>
            {
                l.Register(Prompt, Origin(), 42);
                var gate = new ManualResetEventSlim();
                var a = Task.Run(() => { gate.Wait(); l.MarkStarted(Prompt); });
                var b = Task.Run(() => { gate.Wait(); l.Complete(Prompt, "completed", 1, error: null); });
                gate.Set();
                Task.WaitAll(a, b);
            });
            var started = Array.FindIndex(lines, x => x.Contains("\"t\":\"started\""));
            var finished = Array.FindIndex(lines, x => x.Contains("\"t\":\"finished\""));
            finished.Should().BeGreaterThanOrEqualTo(0);
            if (started >= 0) started.Should().BeLessThan(finished, "started не идёт в журнале после finished");
        }
    }

    // Хвост 4: повторная регистрация без origin по ЗАВЕРШЁННОЙ задаче шлюза (кольцо _recent) не обходит
    // гашение промпта. Ветка по активной записи (_active) здесь не доказывается: окно гонки между
    // словарями детерминированно не воспроизводится, ветка покрыта только чтением кода
    [Fact]
    public void Register_БезOriginПоЗавершённойЗадачеШлюза_КольцоПромптНеПопадаетВЖурнал()
    {
        var gw = new LocalJobOrigin("gw:inst-1", null, "image", "generate", Heavy: false,
            Source: LocalJobOrigin.SourceMediaGateway, SourceJobId: "job-1");
        var (_, lines) = RunJournal(l =>
        {
            l.Register(Prompt, gw, 42, new LocalRunDetails("m", "секретный промпт"));
            l.Complete(Prompt, "completed", 1, error: null);
            // Новая постановка без origin: origin восстанавливается из кольца, промпт гасится
            l.Register(Prompt, null, 42, new LocalRunDetails("m", "секретный промпт"));
        });
        foreach (var line in lines.Where(x => x.Contains("\"t\":\"enqueued\"")))
        {
            using var doc = System.Text.Json.JsonDocument.Parse(line);
            doc.RootElement.GetProperty("prompt").GetString().Should().BeNullOrEmpty();
        }
    }

    [Fact]
    public void Register_ПовторнаяРегистрацияБезOriginПоАктивной_ЗаписьНеЗатирается()
    {
        var gw = new LocalJobOrigin("gw:inst-1", null, "image", "generate", Heavy: false,
            Source: LocalJobOrigin.SourceMediaGateway, SourceJobId: "job-1");
        var ledger = new ComfyPromptLedger(new ManualTime());
        ledger.Register(Prompt, gw, 42, new LocalRunDetails("m", "p"));
        ledger.Register(Prompt, null, 42, new LocalRunDetails("m", "p"));
        ledger.TryGet(Prompt, out var record).Should().BeTrue();
        record!.Origin.Should().Be(gw);
        record.Details!.Prompt.Should().BeEmpty();
    }

    // ─── Кольцо завершённых: чистка старше часа ───────────────────────────────

    [Fact]
    public void Recent_ЗаписьСтаршеЧаса_Вычищается_Молодая_Остаётся()
    {
        var time = new ManualTime();
        var ledger = new ComfyPromptLedger(time);
        ledger.Register(Prompt, Origin(), 42);
        ledger.Complete(Prompt, "completed", 30, error: null);

        time.Advance(ComfyPromptLedger.RecentWindow - TimeSpan.FromSeconds(1));
        ledger.Recent().Should().ContainSingle("на границе окна ещё держим");

        time.Advance(TimeSpan.FromSeconds(2));
        ledger.Recent().Should().BeEmpty("старше часа — вычищено");
    }

    [Fact]
    public void Prune_СнимаетТолькоСтарое_МолодоеДержит()
    {
        var time = new ManualTime();
        var ledger = new ComfyPromptLedger(time);
        ledger.Register(Prompt, Origin(), 42);
        ledger.Complete(Prompt, "completed", 30, error: null);

        time.Advance(ComfyPromptLedger.RecentWindow + TimeSpan.FromSeconds(1));
        ledger.Register(Other, Origin(), 10);
        ledger.Complete(Other, "failed", 5, error: null);

        ledger.Prune();

        ledger.TryGet(Prompt, out _).Should().BeFalse("старое вычищено");
        ledger.TryGet(Other, out _).Should().BeTrue("молодое держим");
    }

    // ─── Фейковые часы: время двигает тест, а не сон ─────────────────────────

    private sealed class ManualTime : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 10, 2, 12, 0, 0, TimeSpan.Zero);

        public override DateTimeOffset GetUtcNow() => _now;

        public void Advance(TimeSpan by) => _now += by;
    }

    // Пустой провайдер: журналу не нужен ни монитор (карта), ни индекс (наблюдатель)
    private sealed class EmptyServices : IServiceProvider
    {
        public static readonly EmptyServices Instance = new();
        public object? GetService(Type serviceType) => null;
    }
}
