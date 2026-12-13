using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using System.Threading;

namespace ClaudeHomeServer.Tests.Services;

// Потолок одновременных тяжёлых запусков: занятые слоты ставят следующего в очередь,
// освобождение пускает его дальше, лёгкие запуски и выключенный потолок проходят насквозь.
// Ожидание проверяется СОБЫТИЕМ (Task.WhenAny с таймаутом), а не паузой: CI гоняет тесты
// на голодном ubuntu-latest, где Task.Delay даёт флейки.
public class BuildConcurrencyGateTests
{
    private static readonly TimeSpan Beat = TimeSpan.FromSeconds(5);

    private static ProcessSpec Heavy => new() { FileName = "dotnet", Args = ["build"], Heavy = true };
    private static ProcessSpec Light => new() { FileName = "git", Args = ["status"] };

    // Задача не завершилась к контрольному сроку — ждём заведомо дольше, чем «мгновенно»
    private static async Task<bool> CompletedAsync(Task task) =>
        await Task.WhenAny(task, Task.Delay(Beat)) == task;

    [Fact]
    public async Task ПревышениеПотолка_СтавитВОчередь_ОсвобождениеПускаетСледующего()
    {
        var gate = new BuildConcurrencyGate(2);

        var first = await gate.AcquireAsync(Heavy);
        var second = await gate.AcquireAsync(Heavy);
        gate.Available.Should().Be(0);

        var third = gate.AcquireAsync(Heavy);
        // Семафор без свободного слота не завершает WaitAsync синхронно — ждать пятисекундный срок незачем
        third.IsCompleted.Should().BeFalse("оба слота заняты — третий ждёт");

        first.Dispose();

        (await CompletedAsync(third)).Should().BeTrue("освобождённый слот достался очереди");
        (await third).Dispose();
        second.Dispose();
        gate.Available.Should().Be(2);
    }

    [Fact]
    public async Task ПотолокНоль_СквознойПроход()
    {
        var gate = new BuildConcurrencyGate(0);

        // Тяжёлых запусков заведомо больше любого разумного потолка — ни один не ждёт.
        // Через CompletedAsync, а не голым await: сломанный сквозной проход обязан дать
        // КРАСНЫЙ, а не вечное ожидание, в котором CI отваливается по таймауту джобы
        var all = Task.WhenAll(Enumerable.Range(0, 20).Select(_ => gate.AcquireAsync(Heavy)));

        (await CompletedAsync(all)).Should().BeTrue("потолка нет — ждать нечего");
        gate.Limit.Should().Be(0);
        var slots = await all;
        slots.Should().HaveCount(20);
        foreach (var s in slots) s.Dispose();
    }

    [Fact]
    public async Task ЛёгкийЗапуск_ПотолокНеТрогает()
    {
        var gate = new BuildConcurrencyGate(1);
        using var busy = await gate.AcquireAsync(Heavy);
        gate.Available.Should().Be(0);

        // Сотни git status в очереди за сборкой парализовали бы git-бар
        var light = gate.AcquireAsync(Light);

        (await CompletedAsync(light)).Should().BeTrue("git не тяжёлый — слот ему не нужен");
        gate.TryAcquire(Light).Should().NotBeNull("занятый потолок лёгкий запуск не отказывает");
        gate.Available.Should().Be(0, "лёгкие запуски слотов не занимают");
    }

    [Fact]
    public async Task TryAcquire_БезСлота_ОтдаётNull_АНеЖдёт()
    {
        var gate = new BuildConcurrencyGate(1);
        var busy = await gate.AcquireAsync(Heavy);

        gate.TryAcquire(Heavy).Should().BeNull();

        busy.Dispose();
        var free = gate.TryAcquire(Heavy);
        free.Should().NotBeNull("слот освободился");
        free!.Dispose();
    }

    [Fact]
    public async Task ПовторныйDispose_НеПоднимаетСчётчикВышеПотолка()
    {
        var gate = new BuildConcurrencyGate(1);
        var slot = await gate.AcquireAsync(Heavy);

        slot.Dispose();
        slot.Dispose();

        gate.Available.Should().Be(1, "слот возвращается ровно один раз");
    }

    [Fact]
    public void Отмена_СнимаетОжидающего()
    {
        var gate = new BuildConcurrencyGate(1);
        using var busy = gate.TryAcquire(Heavy)!;
        using var cts = new CancellationTokenSource();

        var waiting = gate.AcquireAsync(Heavy, cts.Token);
        cts.Cancel();

        waiting.Invoking(t => t.GetAwaiter().GetResult()).Should().Throw<OperationCanceledException>();
        gate.Available.Should().Be(0, "отменённое ожидание чужой слот не отпускает");
    }

    // ── Учёт занятий слота (BuildQueue) ─────────────────────────────────────────

    // Личный приёмник гейта: перехватывает записи учёта или падает — как вздумается
    private sealed class RecordingObserver : ILogger
    {
        public List<string> Lines { get; } = [];
        public bool Throw { get; set; }

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error,
            Func<TState, Exception?, string> format)
        {
            if (Throw) throw new InvalidOperationException("приёмник упал");
            lock (Lines) Lines.Add(format(state, error));
        }
    }

    [Fact]
    public async Task ЗаписьОбОсвобождении_ИзОбеихСпособовЗахвата()
    {
        var log = new RecordingObserver();
        var gate = new BuildConcurrencyGate(1, log);

        // TryAcquire: мгновенный захват — waitMs=0, процесс не запускался — started=False
        var fast = gate.TryAcquire(Heavy, "dotnet-build", "back");
        fast.Should().NotBeNull();
        fast!.Dispose();
        log.Lines.Should().ContainSingle();
        log.Lines[0].Should().MatchRegex(@"^BuildQueue operation=dotnet-build lane=back limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$");

        // AcquireAsync через очередь: ожидание до освобождения занятого слота
        var busy = await gate.AcquireAsync(Heavy, default, "npm-build", "back");
        var waiting = gate.AcquireAsync(Heavy, default, "ui-probe", "front");
        busy.Dispose();
        (await waiting).Dispose();

        log.Lines.Should().HaveCount(3);
        log.Lines[2].Should().MatchRegex(@"^BuildQueue operation=ui-probe lane=front limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$");
    }

    [Fact]
    public async Task МаркерСтартаДоходитДоЗаписиОсвобождения()
    {
        var log = new RecordingObserver();
        var gate = new BuildConcurrencyGate(1, log);

        var slot = await gate.AcquireAsync(Heavy, default, "ffmpeg-assemble", "front");
        slot.MarkStarted();
        slot.Dispose();

        log.Lines.Should().ContainSingle().Which.Should().MatchRegex(
            @"^BuildQueue operation=ffmpeg-assemble lane=front limit=1 status=released waitMs=\d+ heldMs=\d+ started=True$");
    }

    [Fact]
    public void ОтменаВОчереди_РовноОднаЗаписьИИсключениеДальше()
    {
        var log = new RecordingObserver();
        var gate = new BuildConcurrencyGate(1, log);
        using var busy = gate.TryAcquire(Heavy)!;
        using var cts = new CancellationTokenSource();

        var waiting = gate.AcquireAsync(Heavy, cts.Token, "dotnet-test", "back");
        cts.Cancel();

        waiting.Invoking(t => t.GetAwaiter().GetResult()).Should().Throw<OperationCanceledException>();
        // Исход отмены записан ровно один раз: слот не возвращён, повторной записи нет
        log.Lines.Should().ContainSingle().Which.Should().MatchRegex(
            @"^BuildQueue operation=dotnet-test lane=back limit=1 status=cancelled waitMs=\d+ heldMs=0 started=False$");
        gate.Available.Should().Be(0, "отменённое ожидание чужой слот не отпускает и не записывает");
    }

    [Fact]
    public async Task ДвойнойDisposeИзДвухПотоков_ОдинВозвратИОднаЗапись()
    {
        var log = new RecordingObserver();
        var gate = new BuildConcurrencyGate(1, log);
        var slot = gate.TryAcquire(Heavy, "dotnet-build", "back")!;

        // Барьер, а не пауза: обе нити рвутся в Dispose одновременно
        using var barrier = new Barrier(2);
        var first = Task.Run(() => { barrier.SignalAndWait(); slot.Dispose(); });
        var second = Task.Run(() => { barrier.SignalAndWait(); slot.Dispose(); });
        await Task.WhenAll(first, second);

        gate.Available.Should().Be(1, "слот возвращается ровно один раз при любом порядке Dispose");
        log.Lines.Should().ContainSingle("запись тоже одна — один Interlocked на слот");
        log.Lines[0].Should().MatchRegex(@"^BuildQueue operation=dotnet-build lane=back limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$");
    }

    [Fact]
    public void СбойПриёмника_НеУдерживаетСлот_НеРоняетОсвобождение()
    {
        var gate = new BuildConcurrencyGate(1, new RecordingObserver { Throw = true });
        var slot = gate.TryAcquire(Heavy, "dotnet-build", "back");
        slot.Should().NotBeNull();

        var act = () => slot!.Dispose();

        act.Should().NotThrow("сломанный лог не роняет сборку");
        gate.Available.Should().Be(1, "слот отдан ДО вызова приёмника");
    }

    [Fact]
    public async Task УдержаниеОднимПутёмБлокируетОстальныхНаТомЖеГейте()
    {
        var gate = new BuildConcurrencyGate(1);

        // Удержание через прямой захват (TryAcquire) связывает и ожидающий AcquireAsync:
        // счётчик у всех путей один
        var held = gate.TryAcquire(Heavy, "dotnet-build", "back");
        held.Should().NotBeNull();
        var waiting = gate.AcquireAsync(Heavy, default, "npm-build", "back");
        (await CompletedAsync(waiting)).Should().BeFalse("слот держится прямым захватом");

        held!.Dispose();
        (await CompletedAsync(waiting)).Should().BeTrue("освобождённый слот пустил очередь");
        (await waiting).Dispose();
        gate.Available.Should().Be(1);
    }

    [Fact]
    public async Task НеизвестныеОперацияИПолоса_СворачиваютсяBOtherИНеУтекаютВЛог()
    {
        var log = new RecordingObserver();
        var gate = new BuildConcurrencyGate(1, log);
        // Сигнальные строки spec и произвольная полоса — в запись попадать не должны
        var spec = new ProcessSpec
        {
            FileName = "secret-file-marker",
            Args = ["secret-arg-marker"],
            Heavy = true,
            WorkingDirectory = "/tmp/secret-workdir-marker",
        };

        var slot = await gate.AcquireAsync(spec, default, "secret-op-marker", "secret-lane-marker");
        slot.Dispose();
        var light = gate.TryAcquire(spec, "pregate-front-qa", "front");
        light!.Dispose();

        log.Lines.Should().HaveCount(2);
        foreach (var line in log.Lines)
        {
            line.Should().NotContain("secret").And.NotContain("marker")
                .And.NotContain("pregate-front-qa");
        }
        // Неизвестное — в "other"; префикс предгейта — в "pregate", полоса проходит как есть
        log.Lines[0].Should().MatchRegex(@"^BuildQueue operation=other lane=other limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$");
        log.Lines[1].Should().MatchRegex(@"^BuildQueue operation=pregate lane=front limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$");
    }

    [Fact]
    public void ПоляЗаписиУчётаЗакрепленыРефлексией()
    {
        // Рефлексия по record: набор полей записи — только словарь учёта. Новая строка в
        // записи (путь, имя файла, чужая полоса) должна сначала пройти ревью, а не просто
        // «влезть»
        typeof(BuildQueueRecord).GetProperties().Select(p => p.Name)
            .Should().BeEquivalentTo(["Operation", "Lane", "Limit", "Status", "WaitMs", "HeldMs", "Started"],
                options => options.WithStrictOrdering());
    }

    [Fact]
    public void УГейтаОдинСчётчикПотолка()
    {
        // Потолок — единственный семафор на гейт: второй был бы второй точкой правды
        typeof(BuildConcurrencyGate)
            .GetFields(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic
                | System.Reflection.BindingFlags.Public)
            .Count(f => f.FieldType == typeof(SemaphoreSlim))
            .Should().Be(1);
    }

    [Theory]
    [InlineData(null, BuildConcurrencyGate.DefaultLimit)]  // ключа нет — разумный дефолт
    [InlineData("3", 3)]
    [InlineData("0", 0)]                                    // явный ноль — откат без пересборки
    [InlineData("-1", 0)]                                   // мусорное значение = без ограничения
    public void ПотолокЧитаетсяИзКонфига(string? value, int expected)
    {
        var values = new Dictionary<string, string?>();
        if (value is not null) values["Execution:Isolation:MaxConcurrentBuilds"] = value;
        var config = new ConfigurationBuilder().AddInMemoryCollection(values).Build();

        BuildConcurrencyGate.FromConfig(config).Limit.Should().Be(expected);
    }

    [Fact]
    public void ПризнакТяжести_БерётсяИзМеткиSpec_АНеИзИмениКоманды()
    {
        BuildConcurrencyGate.IsHeavy(Heavy).Should().BeTrue();
        BuildConcurrencyGate.IsHeavy(Light).Should().BeFalse();
        // Имя dotnet само по себе тяжести не означает: `dotnet --version` и dev-сервер проекта
        BuildConcurrencyGate.IsHeavy(new ProcessSpec { FileName = "dotnet", Args = ["--version"] })
            .Should().BeFalse();
        // Прогрев worktree — единственный тяжёлый запуск продукта на сегодня
        BuildConcurrencyGate.IsHeavy(WorktreeBuildWarmup.BuildSpec("/tmp/wt")).Should().BeTrue();
    }
}
