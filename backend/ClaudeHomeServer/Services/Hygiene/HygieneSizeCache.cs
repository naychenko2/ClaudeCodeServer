namespace ClaudeHomeServer.Services.Hygiene;

// Размеры каталогов для инвентаря: обход диска дорогой (сотни тысяч файлов на дерево),
// а хвосты меняются редко. Кэш по пути+mtime: каталог не менялся (mtime прежний) —
// размер берётся из кэша без обхода. Бюджет обхода на скан — PassBudgetMinutes:
// исчерпан — оставшиеся размеры помечаются «оценка» (кэш-значение, если было, иначе ноль),
// а не считаются заново ценой ночи.
//
// Известный перерасход (принято, не чинится): SizeOf вызывается из параллельного сбора
// (HygieneInventory → HygieneFanout.MapAsync, потолок CollectParallelism, дефолт 4).
// Проверка бюджета — на входе в SizeOf, а Walk выполняется вне лока, поэтому до
// CollectParallelism перекрывающихся обходов могут стартовать до исчерпания бюджета:
// суммарный перерасход — до ~4 незавершённых обходов вместо одного. Контракт мягкий
// (исчерпание → «оценка»), поведение не ломается; ограничивать вход семафором потолка
// не стали — это сериализовало бы обходы диска и убило ускорение параллельного сбора.
//
// Исключения (exclude) — пути вложенных деревьев: размер основного дерева считается
// БЕЗ них (иначе размер основного включал бы вложенные деревья и завышал бы хвосты).
// Ключ кэша включает исключения: то же дерево с другим набором вложенных — другой размер.
public sealed class HygieneSizeCache
{
    private readonly Dictionary<string, Entry> _cache = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private TimeSpan _budget = TimeSpan.Zero;
    private DateTime _scanStartUtc = DateTime.MinValue;

    // Счётчик реальных обходов диска — для тестов «повторный скан без правок не пересчитывает».
    public int Recomputations { get; private set; }

    private readonly record struct Entry(DateTime MtimeUtc, long Bytes);

    /// <summary>Начать скан: бюджет обхода обнуляется, отсчёт времени — с этого момента.</summary>
    public void BeginScan(TimeSpan budget)
    {
        lock (_gate)
        {
            _budget = budget;
            _scanStartUtc = DateTime.UtcNow;
        }
    }

    /// <summary>
    /// Размер каталога (или файла) без захода в симлинки. Exact=false — бюджет исчерпан
    /// и размер взят из устаревшего кэша либо равен нулю.
    /// </summary>
    public (long Bytes, bool Exact) SizeOf(string path, IReadOnlyList<string>? exclude = null)
    {
        var key = KeyOf(path, exclude);
        var mtime = LastWriteUtc(path);
        lock (_gate)
        {
            if (_cache.TryGetValue(key, out var entry) && entry.MtimeUtc == mtime)
                return (entry.Bytes, true);

            var budgetLeft = _budget - (DateTime.UtcNow - _scanStartUtc);
            if (budgetLeft <= TimeSpan.Zero)
                // Бюджет исчерпан: старое значение помечаем «оценка», без него — ноль
                return _cache.TryGetValue(key, out var stale) ? (stale.Bytes, false) : (0, false);
        }

        var bytes = Walk(path, exclude);
        lock (_gate)
        {
            Recomputations++;
            _cache[key] = new Entry(mtime, bytes);
        }
        return (bytes, true);
    }

    private static string KeyOf(string path, IReadOnlyList<string>? exclude)
    {
        if (exclude is null || exclude.Count == 0) return path;
        return path + "|" + string.Join(";", exclude.Order(StringComparer.Ordinal));
    }

    private static DateTime LastWriteUtc(string path)
    {
        try
        {
            return File.Exists(path) ? File.GetLastWriteTimeUtc(path) : Directory.GetLastWriteTimeUtc(path);
        }
        catch (Exception) { return DateTime.MinValue; }
    }

    // Обход без симлинков; каталоги из exclude (и всё, что строго внутри них) пропускаются.
    private static long Walk(string path, IReadOnlyList<string>? exclude)
    {
        var excluded = exclude is { Count: > 0 }
            ? exclude.Select(PathNormalizer.NormalizePath).ToList()
            : null;
        long total = 0;
        var stack = new Stack<string>();
        stack.Push(path);
        while (stack.Count > 0)
        {
            var current = stack.Pop();
            try
            {
                foreach (var entry in new DirectoryInfo(current).EnumerateFileSystemInfos())
                {
                    if (entry.LinkTarget is not null) continue;
                    if (entry is DirectoryInfo dir)
                    {
                        if (excluded is not null && IsExcluded(dir.FullName, excluded)) continue;
                        stack.Push(dir.FullName);
                    }
                    else if (entry is FileInfo f) total += f.Length;
                }
            }
            catch (Exception) { /* исчез или недоступен — не считаем */ }
        }
        return total;
    }

    private static bool IsExcluded(string path, List<string> excluded)
    {
        var full = PathNormalizer.NormalizePath(path);
        foreach (var e in excluded)
            if (string.Equals(full, e, StringComparison.Ordinal) || full.StartsWith(e + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                return true;
        return false;
    }
}