using System.Threading.RateLimiting;

namespace ClaudeHomeServer.Services.ChatSearch;

// Составной ограничитель политики `chat-search` (CS-4): окно N запросов/мин И не более K
// одновременно на одного sub. Оба ограничителя с QueueLimit=0 — очередь не копится, отказ
// сразу 429 (клиент показывает ошибку и «Повторить»). Лиза общая: захват берёт оба,
// освобождение отпускает оба; отказ второго освобождает уже взятое первым, иначе счётчик
// параллелизма рос бы от каждого отказа окна.
//
// Почему не PartitionedRateLimiter.CreateChained: её результат — partitioned-лимитер на
// весь конвейер, а политика [EnableRateLimiting] ждёт фабрику партиции. Поэтому композиция
// живёт внутри одной партиции (ключ — sub), а Program.cs отдаёт её через RateLimitPartition.Get.
public sealed class ChatSearchRateLimiter : RateLimiter
{
    private readonly FixedWindowRateLimiter _window;
    private readonly ConcurrencyLimiter _concurrency;

    public ChatSearchRateLimiter(int permitsPerMinute, int concurrent)
    {
        _window = new FixedWindowRateLimiter(new FixedWindowRateLimiterOptions
        {
            PermitLimit = Math.Max(1, permitsPerMinute),
            Window = TimeSpan.FromMinutes(1),
            QueueLimit = 0,
        });
        _concurrency = new ConcurrencyLimiter(new ConcurrencyLimiterOptions
        {
            PermitLimit = Math.Max(1, concurrent),
            QueueLimit = 0,
        });
    }

    public override TimeSpan? IdleDuration => null;

    public override RateLimiterStatistics? GetStatistics() => null;

    protected override RateLimitLease AttemptAcquireCore(int permitCount)
    {
        // Окно первым: его отказ несёт RetryAfter (контракт 429 + Retry-After), а отказ
        // параллелизма — нет; оба случая клиент трактует одинаково, пауза подсказывается.
        var window = _window.AttemptAcquire(permitCount);
        if (!window.IsAcquired) return window;

        var concurrency = _concurrency.AttemptAcquire(permitCount);
        if (!concurrency.IsAcquired)
        {
            window.Dispose();
            return concurrency;
        }
        return new CompositeLease(window, concurrency);
    }

    protected override ValueTask<RateLimitLease> AcquireAsyncCore(
        int permitCount, CancellationToken cancellationToken) =>
        new(AttemptAcquireCore(permitCount));

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _window.Dispose();
            _concurrency.Dispose();
        }
        base.Dispose(disposing);
    }

    private sealed class CompositeLease(RateLimitLease window, RateLimitLease concurrency) : RateLimitLease
    {
        public override bool IsAcquired => window.IsAcquired && concurrency.IsAcquired;

        public override IEnumerable<string> MetadataNames =>
            window.MetadataNames.Concat(concurrency.MetadataNames);

        public override bool TryGetMetadata(string metadataName, out object? metadata) =>
            window.TryGetMetadata(metadataName, out metadata)
            || concurrency.TryGetMetadata(metadataName, out metadata);

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                window.Dispose();
                concurrency.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
