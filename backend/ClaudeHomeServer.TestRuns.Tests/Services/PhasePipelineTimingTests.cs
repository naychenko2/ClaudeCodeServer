using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.TestRuns;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Services.TestRuns;

public class PhasePipelineTimingTests
{
    private sealed class Capture : ILogger<PhasePipeline>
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
        var gate = new BuildConcurrencyGate(1);
        var log = new Capture();
        var pipeline = new PhasePipeline(gate, TimeSpan.Zero, log);
        var heavy = new ProcessSpec { FileName = "dotnet", Heavy = true, Args = ["private"], WorkingDirectory = "private" };
        using var owner = gate.TryAcquire(heavy)!;
        using var cancelled = new CancellationTokenSource();
        var aborted = await pipeline.AcquireAsync(heavy, _ => cancelled.Cancel(), cancelled.Token, "dotnet-test");
        Assert.Null(aborted);
        Assert.Matches(@"^BuildQueue operation=dotnet-test limit=1 status=cancelled waitMs=\d+ heldMs=0$", Assert.Single(log.Lines));
        using var light = await pipeline.AcquireAsync(heavy with { Heavy = false }, _ => Assert.Fail(), CancellationToken.None);
        light!.Dispose();
        var waiting = pipeline.AcquireAsync(heavy, _ => { }, CancellationToken.None, "dotnet-build");
        Assert.False(waiting.IsCompleted);
        owner.Dispose();
        using var slot = await waiting.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Single(log.Lines);
        Assert.Equal(0, gate.Available);
        slot!.Dispose();
        slot.Dispose();
        Assert.Equal(1, gate.Available);
        Assert.Equal(2, log.Lines.Count);
        Assert.Matches(@"^BuildQueue operation=dotnet-build limit=1 status=released waitMs=\d+ heldMs=\d+$", log.Lines[1]);
    }
}
