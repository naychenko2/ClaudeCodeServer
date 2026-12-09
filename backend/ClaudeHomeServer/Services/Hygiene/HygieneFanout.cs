namespace ClaudeHomeServer.Services.Hygiene;

// Параллельный сбор фактов по деревьям с потолком одновременности (дефект 627d7933):
// дорогой git-этап (merge-base / status -uall / ls-files --ignored) независим по деревьям
// и был узким местом /plan и /scan по всему парку (~1500 объектов, 61 проект — сбор не
// укладывался в 300 с фронтового таймаута). Потолок — WorktreeCleanup:CollectParallelism
// (дефолт 4): git — лёгкий процесс, но N одновременных запусков ограничивает нагрузку
// на диск и CPU; 1 — прежнее последовательное поведение.
//
// Порядок сохраняется: результат — массив, индексированный позицией элемента, поэтому
// кандидаты и снимок инвентаря собираются в том же порядке, что и при последовательном
// обходе. Отмена токена прерывает ожидание семафора — Task.WhenAll пробрасывает
// OperationCanceledException наружу.
internal static class HygieneFanout
{
    public static async Task<List<TResult>> MapAsync<T, TResult>(
        IReadOnlyList<T> items, int parallelism, CancellationToken ct,
        Func<T, CancellationToken, Task<TResult>> map)
    {
        if (items.Count == 0) return [];
        var limit = Math.Max(1, parallelism);
        var sem = new SemaphoreSlim(limit, limit);
        var results = new TResult[items.Count];
        var tasks = new List<Task>(items.Count);
        for (var i = 0; i < items.Count; i++)
        {
            var index = i;
            var item = items[i];
            // Task.Run не привязан к токену: отмена проверяется семафором внутри, а
            // уже запущенные тела доживают свой вызов (git-процесс не обрывается на середине)
            tasks.Add(Task.Run(async () =>
            {
                await sem.WaitAsync(ct);
                try { results[index] = await map(item, ct); }
                finally { sem.Release(); }
            }));
        }
        await Task.WhenAll(tasks);
        return results.ToList();
    }
}
