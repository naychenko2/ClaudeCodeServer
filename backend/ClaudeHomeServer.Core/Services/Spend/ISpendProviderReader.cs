namespace ClaudeHomeServer.Services.Spend;

// Расход по ОДНОМУ сырому ключу провайдера за диапазон (UTC-даты). Счётчик Turn/Generation
// здесь — то же, что в дневном агрегате: количество свёрнутых записей (для unit=requests
// это единицы плана).
public sealed record ProviderSpendBucket(
    string Provider, long Input, long Output, long CacheRead, long CacheCreation,
    double CostUsd, double CostRub, double CostCredits, int Turns, int Generations);

// Узкий шов агрегации расхода по провайдерам для планов и прогнозов (разрез bbe6f109 §2.3,
// инвариант §2.8.4: агрегация деталей+дневных — одна, повторять её в Llm нельзя).
// Ключ Provider — СЫРОЙ, как записан в SpendRecord: NormalizeProvider (sub-* → claude)
// применяет план-сервис в одной точке джойна, не ридер. Границы [from, to] — UTC-даты,
// как в остальных диапазонах Spend. Реализация — ProviderSpendReader в вертикали Spend
// (шаг Б2) поверх DetailsBetween + DailyBetween; для потребителя шов опционален
// (`ISpendProviderReader?`, прецедент ISpendCollector в Llm): выключенная подсистема —
// это «аналитика выключена», не 500.
public interface ISpendProviderReader
{
    IReadOnlyList<ProviderSpendBucket> SpendByProvider(DateOnly from, DateOnly to);
}
