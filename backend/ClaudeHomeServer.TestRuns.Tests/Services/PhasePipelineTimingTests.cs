using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.TestRuns;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Services.TestRuns;

public class PhasePipelineTimingTests
{
    private sealed class Capture : ILogger
    {
        public List<string> Lines { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? error,
            Func<TState, Exception?, string> format) => Lines.Add(format(state, error));
    }

    [Fact]
    public async Task Очередь_ОтменаИОсвобождение_ПоОднойЗаписиБезАргументов()
    {
        // Учёт пишет гейт: приёмник подсаживается в него, конвейер метки только передаёт
        var log = new Capture();
        var gate = new BuildConcurrencyGate(1, log);
        var pipeline = new PhasePipeline(gate, TimeSpan.Zero);
        var heavy = new ProcessSpec { FileName = "dotnet", Heavy = true, Args = ["private"], WorkingDirectory = "private" };
        var owner = gate.TryAcquire(heavy, "dotnet-build", "back")!;
        using var cancelled = new CancellationTokenSource();
        var aborted = await pipeline.AcquireAsync(heavy, _ => cancelled.Cancel(), cancelled.Token, "dotnet-test", "back");
        Assert.Null(aborted);
        // Отмена в очереди — ровно одна запись status=cancelled: конвейер её не дублирует
        Assert.Matches(@"^BuildQueue operation=dotnet-test lane=back limit=1 status=cancelled waitMs=\d+ heldMs=0 started=False$",
            Assert.Single(log.Lines));
        // Лёгкий spec и выключенный потолок записей не делают вовсе
        using var light = await pipeline.AcquireAsync(heavy with { Heavy = false }, _ => Assert.Fail(), CancellationToken.None);
        light!.Dispose();
        Assert.Single(log.Lines);
        var waiting = pipeline.AcquireAsync(heavy, _ => { }, CancellationToken.None, "npm-build", "back");
        Assert.False(waiting.IsCompleted);
        owner.Dispose();
        // Освобождение прямого захвата тоже записано (метка дошла до гейта)
        Assert.Equal(2, log.Lines.Count);
        Assert.Matches(@"^BuildQueue operation=dotnet-build lane=back limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$",
            log.Lines[1]);
        using var slot = await waiting.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(2, log.Lines.Count);
        Assert.Equal(0, gate.Available);
        // Двойной Dispose — один возврат слота и одна запись (один Interlocked на слот)
        slot!.Dispose();
        slot.Dispose();
        Assert.Equal(1, gate.Available);
        Assert.Equal(3, log.Lines.Count);
        Assert.Matches(@"^BuildQueue operation=npm-build lane=back limit=1 status=released waitMs=\d+ heldMs=\d+ started=False$",
            log.Lines[2]);
    }
}