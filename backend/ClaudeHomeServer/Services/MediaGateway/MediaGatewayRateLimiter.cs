using System.Collections.Concurrent;

namespace ClaudeHomeServer.Services.MediaGateway;

/// <summary>
/// Rate limiter медиа-шлюза v1 (ADR-044 §6): окно «запросов за минуту» на installId.
/// Singleton: MVC создаёт контроллер per-request, окно в его поле жило бы один запрос
/// и лимит не срабатывал бы никогда (R-К3 M1) — состояние живёт здесь.
/// </summary>
public sealed class MediaGatewayRateLimiter
{
    // installId → окно попаданий; окна без попаданий не чистим: инсталляций по ключу
    // единицы, а dequeue в TryAcquire держит каждое окно пустым между всплесками
    private readonly ConcurrentDictionary<string, RateWindow> _windows = new();

    /// <summary>
    /// Проба и запись попадания: false — лимит превышен, запрос не считается попаданием
    /// (как и раньше: отказ не ужесточает окно). <paramref name="retryAfter"/> — сколько
    /// ждать до ближайшего свободного слота (когда самое старое попадание окна выйдет
    /// из минуты); при отказе едет в заголовок Retry-After ответа шлюза.
    /// </summary>
    public bool TryAcquire(string installId, int limit, out TimeSpan retryAfter)
    {
        retryAfter = TimeSpan.Zero;
        var window = _windows.GetOrAdd(installId, _ => new RateWindow());
        lock (window.Gate)
        {
            var now = DateTime.UtcNow;
            while (window.Hits.Count > 0 && now - window.Hits.Peek() >= TimeSpan.FromMinutes(1))
                window.Hits.Dequeue();
            if (window.Hits.Count >= limit)
            {
                var wait = TimeSpan.FromMinutes(1) - (now - window.Hits.Peek());
                retryAfter = wait > TimeSpan.Zero ? wait : TimeSpan.Zero;
                return false;
            }
            window.Hits.Enqueue(now);
        }
        return true;
    }

    private sealed class RateWindow
    {
        public object Gate { get; } = new();
        public Queue<DateTime> Hits { get; } = new();
    }
}
