using System.Collections.Concurrent;

namespace ClaudeHomeServer.Services.Hygiene;

// Объект ручного плана чистки (S4): кандидат с решением планировщика — тот же состав полей,
// что у HygieneCandidate ночного прохода, но план ничего не удаляет: исполнение — только
// POST /clean через HygieneExecutor со свежей перепроверкой гейтов.
public sealed record HygienePlanItem(string ProjectId, string? OwnerId, string RootPath,
    string TreePath, string? Head, HygieneAction Action, string Reason);

// План: id, когда собран (TTL 1 ч), объекты с решениями. План живёт только в памяти сервиса:
// перезапуск сервера планы забывает — план это снимок «что собирались чистить», и после
// перезапуска безопаснее составить заново (перепроверка гейтов всё равно свежая).
public sealed record HygienePlan(string PlanId, DateTime CreatedAtUtc, IReadOnlyList<HygienePlanItem> Items);

// Стор планов ручной чистки. Конкурентность по плану, не по экземпляру: занятие под исполнение —
// CAS по полю состояния записи (один clean исполняет, второй получает 409 plan_used).
// Состояния: 0 — свежий, 1 — исполняется, 2 — исполнен. Проверка TTL ДО занятия CAS: старый
// план ни на миг не выглядит «исполняется», и повторный clean по нему снова получит plan_stale
// (не ложный plan_used).
public sealed class HygienePlanStore
{
    /// <summary>Срок жизни плана: старше — 409 plan_stale на clean.</summary>
    public const int PlanTtlHours = 1;

    private sealed class Entry
    {
        public required HygienePlan Plan;
        public int State;
    }

    private readonly ConcurrentDictionary<string, Entry> _plans = new(StringComparer.Ordinal);

    // Шов тестов: часы стора.
    internal Func<DateTime> UtcNow { get; set; } = () => DateTime.UtcNow;

    public HygienePlan Create(IReadOnlyList<HygienePlanItem> items)
    {
        var plan = new HygienePlan(Guid.NewGuid().ToString("N"), UtcNow(), items);
        _plans[plan.PlanId] = new Entry { Plan = plan };
        Prune();
        return plan;
    }

    /// <summary>Чтение плана (панель S5 может показать состав). null — неизвестный id.</summary>
    public HygienePlan? Get(string planId) => _plans.TryGetValue(planId, out var e) ? e.Plan : null;

    /// <summary>
    /// Занимает план под исполнение: CAS 0→1. Возвращает план и null — либо null и код отказа:
    /// <c>plan_not_found</c> | <c>plan_used</c> | <c>plan_stale</c>. Старый план (TTL истёк)
    /// не занимает и не сгорает: повторный clean по нему снова даст plan_stale — админ увидит
    /// стабильный ответ и пересоставит план.
    /// </summary>
    public (HygienePlan? Plan, string? Error) TryTakeForExecution(string planId)
    {
        if (!_plans.TryGetValue(planId, out var entry)) return (null, "plan_not_found");
        if (UtcNow() - entry.Plan.CreatedAtUtc > TimeSpan.FromHours(PlanTtlHours))
            return (null, "plan_stale");
        if (Interlocked.CompareExchange(ref entry.State, 1, 0) != 0)
            return (null, "plan_used");
        return (entry.Plan, null);
    }

    /// <summary>Пометка «исполнен» после работы executor'а: повторный clean → 409 plan_used.</summary>
    public void MarkExecuted(string planId)
    {
        if (_plans.TryGetValue(planId, out var entry)) Volatile.Write(ref entry.State, 2);
    }

    // Гигиена самой памяти: при создании нового плана убираем записи старше 24 ч (исполненные
    // живут до чистки ради честного 409 plan_used вместо 404, старые неисполненные — мусор).
    private void Prune()
    {
        var cutoff = UtcNow().AddHours(-24);
        foreach (var (id, entry) in _plans)
            if (entry.Plan.CreatedAtUtc < cutoff)
                _plans.TryRemove(new(id, entry));
    }
}
