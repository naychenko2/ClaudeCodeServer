using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Spend;

// Реализация швы агрегации расхода по провайдерам (ISpendProviderReader, Core, разрез
// bbe6f109 §2.3) поверх SpendStore.DetailsBetween + SpendStore.DailyBetween.
//
// Ключ — СЫРОЙ SpendRecord.Provider: «sub-*» не схлопывать до «claude» (NormalizeProvider
// применяет план-сервис в одной точке джойна, не здесь), «free» и локальные не отсеивать
// (бесплатность решает план-сервис).
//
// Инвариант стора «день ЛИБО в деталях, ЛИБО в daily» соблюдает только этот код.
// Порядок: детали — первыми, дневные — вторыми (тот же порядок, что у образца
// SpendAnalyticsService.Slices); даты прочитанных агрегатов собираются в множество и
// детали этих дат пропускаются. Каждый источник читается ОДНИМ вызовом — множество
// дат и сумма относятся к одному снимку. Порядок закрывает окно rollup
// (SpendStore.RollupOlderThan: `_daily = next` до удаления деталей): если rollup
// случился между двумя чтениями, день виден в старом снимке деталей и в новом —
// агрегате — он считается ровно один раз по агрегату. Обратный порядок дал бы пропуск:
// дневные прочитаны до rollup (дня там нет), детали — после его конца (дня уже нет).
//
// Конкурентность: шаг только читает, кэша нет. DetailsBetween отдаёт копию под lock(list)
// дня (тот же lock, под которым Record() дописывает), DailyBetween — из volatile-снапшота
// _daily (при записи он заменяется целиком, внутренние списки не мутируются). Ридер
// работает по этим копиям и складывает значения в свои бакеты — внутренние списки
// стора не удерживает: параллельный Record или RollupOlderThan во время чтения не
// роняет чтение и не даёт двойного счёта.
//
// Двойной суммы здесь нет по построению (день живёт в одном источнике), и каждая
// валюта складывается отдельно: CostUsd/CostRub/CostCredits нигде не смешиваются
// (SpendRecord).
public sealed class ProviderSpendReader(SpendStore store) : ISpendProviderReader
{
    public IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to)
    {
        // Один снимок на источник: множества дат и сумма относятся к одному чтению
        var details = store.DetailsBetween(from, to);
        var daily = store.DailyBetween(from, to);

        var buckets = new Dictionary<string, ProviderSpendBucket>();

        // Даты свёрнутых дней — из строк прочитанных агрегатов (тот же формат ключа,
        // что у _daily): день, учтённый агрегатом, в деталях не считается второй раз
        var aggregated = new HashSet<string>(StringComparer.Ordinal);
        foreach (var d in daily)
        {
            if (!DateOnly.TryParse(d.Date, out var day) || day < from || day > to) continue;
            aggregated.Add(d.Date);
            Add(buckets, d.Provider, d.InputTokens, d.OutputTokens, d.CacheReadTokens,
                d.CacheCreationTokens, d.CostUsd, d.CostRub, d.CostCredits, d.Turns, d.Generations);
        }

        foreach (var r in details)
        {
            var date = r.Date.ToString("yyyy-MM-dd");
            if (aggregated.Contains(date)) continue;
            Add(buckets, r.Provider, r.InputTokens, r.OutputTokens, r.CacheReadTokens,
                r.CacheCreationTokens, r.CostUsd ?? 0, r.CostRub ?? 0, r.CostCredits ?? 0, 1, r.Generations);
        }

        return [.. buckets.Values.OrderBy(b => b.Provider, StringComparer.Ordinal)];
    }

    private static void Add(Dictionary<string, ProviderSpendBucket> buckets, string provider,
        long input, long output, long cacheRead, long cacheCreation,
        double costUsd, double costRub, double costCredits, int turns, int generations)
    {
        if (!buckets.TryGetValue(provider, out var b))
            buckets[provider] = b = new ProviderSpendBucket(provider, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        buckets[provider] = b with
        {
            Input = b.Input + input,
            Output = b.Output + output,
            CacheRead = b.CacheRead + cacheRead,
            CacheCreation = b.CacheCreation + cacheCreation,
            CostUsd = b.CostUsd + costUsd,
            CostRub = b.CostRub + costRub,
            CostCredits = b.CostCredits + costCredits,
            Turns = b.Turns + turns,
            Generations = b.Generations + generations,
        };
    }
}
