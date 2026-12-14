namespace ClaudeHomeServer.Services.Execution;

// Эксклюзивная аренда ресурса стенда на время опыта (шаг H2A фичи c4946503).
//
// Зачем: два опыта не должны одновременно занять один ресурс (локальный маршрут модели,
// набор заглушек, каталог стенда). Аренда — на ресурс, а не на процесс целиком: разные
// ресурсы живут параллельно. Второй владелец получает «занято», а не ждёт в очереди.
//
// Номер поколения (§ «устаревшее освобождение не действует»): каждая выдача аренды
// получает возрастающий номер. Освобождение сверяет ресурс, владельца И номер, поэтому
// старый токен того же владельца не снимет его новую аренду. Это не таймаут и не
// эвристика: устаревший токен — ошибка вызывающего, и освобождать по нему нечего.
public enum StandLeaseStatus
{
    Granted,
    Busy,
}

public sealed record StandLease(string Resource, string Owner, long Generation);

public sealed record StandLeaseAttempt(StandLeaseStatus Status, StandLease? Lease, string? Holder)
{
    public bool IsGranted => Status == StandLeaseStatus.Granted;

    public static StandLeaseAttempt Busy(string holder) => new(StandLeaseStatus.Busy, null, holder);
}

// Книга аренды одного процесса. Состояние намеренно в памяти: стенд H2A живёт внутри
// одного прогона, а файловый лок добавил бы окна смерти процесса. МЕЖПРОЦЕССНОЙ аренды нет:
// два независимых прогона стенда друг друга не видят, «занято» работает только внутри одного
// процесса. Появится долгий стенд — поверх этой книги ставится внешний лок, сами правила
// выдачи не меняются.
public sealed class StandLeaseBook
{
    private readonly object _gate = new();
    private readonly Dictionary<string, StandLease> _held = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> _lastGeneration = new(StringComparer.Ordinal);

    public StandLeaseAttempt TryAcquire(string resource, string owner)
    {
        var key = NormalizeResource(resource);
        var trimmedOwner = RequireOwner(owner);

        lock (_gate)
        {
            if (_held.TryGetValue(key, out var current))
                return StandLeaseAttempt.Busy(current.Owner);

            var generation = _lastGeneration.GetValueOrDefault(key) + 1;
            _lastGeneration[key] = generation;
            var lease = new StandLease(key, trimmedOwner, generation);
            _held[key] = lease;
            return new StandLeaseAttempt(StandLeaseStatus.Granted, lease, trimmedOwner);
        }
    }

    // Снимает аренду только при совпадении ресурса, владельца и номера поколения.
    // false — токен устаревший (или аренду уже сняли); текущая аренда не тронута.
    public bool Release(StandLease lease)
    {
        ArgumentNullException.ThrowIfNull(lease);
        var key = NormalizeResource(lease.Resource);

        lock (_gate)
        {
            if (!_held.TryGetValue(key, out var current))
                return false;
            if (current.Generation != lease.Generation ||
                !string.Equals(current.Owner, lease.Owner, StringComparison.Ordinal))
                return false;

            _held.Remove(key);
            return true;
        }
    }

    // null — ресурс свободен. Возвращается копия текущей аренды для диагностики.
    public StandLease? Current(string resource)
    {
        var key = NormalizeResource(resource);
        lock (_gate)
            return _held.GetValueOrDefault(key);
    }

    private static string NormalizeResource(string resource)
    {
        if (string.IsNullOrWhiteSpace(resource))
            throw new ArgumentException("Ресурс аренды не задан", nameof(resource));
        return resource.Trim();
    }

    private static string RequireOwner(string owner)
    {
        if (string.IsNullOrWhiteSpace(owner))
            throw new ArgumentException("Владелец аренды не задан", nameof(owner));
        return owner.Trim();
    }
}
