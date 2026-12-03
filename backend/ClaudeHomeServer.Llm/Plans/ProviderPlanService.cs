using System.Globalization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Spend;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Кандидат для нового плана: провайдер или подписка без завёденного плана. Фронт по этому
// списку даёт «Задать план» и выбор подписки; отдельного запроса кандидатов нет.
public sealed record PlanCandidate(string Kind, string Key, string DisplayName);

// Статус одного плана — всё, что нужно карточке: дата, сумма, вердикт и его основания,
// остаток с источником, прогноз (дата/доля), средняя утилизация квоты (отдельный показатель)
// и прогноз текущего недельного окна. Текстов человеку собирает фронт по Verdict.
public sealed record PlanStatus
{
    public required string Kind { get; init; }
    public required string Key { get; init; }
    public required string DisplayName { get; init; }
    public bool HasPlan { get; init; }

    public string? Unit { get; init; }
    public string? Currency { get; init; }
    public double? Amount { get; init; }
    public string? Period { get; init; }
    public DateOnly? NextPaymentDate { get; init; }
    public double? Limit { get; init; }
    public bool AutoRenew { get; init; }
    public DateTime? UpdatedAt { get; init; }
    public IReadOnlyList<ProviderClosedPeriod>? ClosedPeriods { get; init; }

    public string? Verdict { get; init; }
    public string? RemainingSource { get; init; }
    public double? Remaining { get; init; }
    public DateOnly? RemainingAsOf { get; init; }
    public DateOnly? EtaDate { get; init; }
    public double? RemainingAtPayment { get; init; }
    public double? UnusedShare { get; init; }
    public int RateDays { get; init; }
    public string? RateBasis { get; init; }
    // Средняя пиковая утилизация недельного окна (unit=quota) — отдельный показатель,
    // с прогнозом окна не смешивается.
    public double? AvgPct { get; init; }
    public int AvgDays { get; init; }
    // Прогноз ТЕКУЩЕГО недельного окна (вариант Г): только unit=quota; для provider — null.
    public WindowForecast? WindowForecast { get; init; }
}

public sealed record PlansSnapshot(
    bool AnalyticsAvailable,
    IReadOnlyList<PlanStatus> Plans,
    IReadOnlyList<PlanCandidate> Candidates);

// Планы и прогнозы (разрез bbe6f109 §3, вариант Г): стор + кандидаты + прогноз.
// Кандидаты: реестр LLM-провайдеров (Enabled, не локальный, не «freellm*» — их планы не нужны,
// они бесплатны) и пул подписок Claude; при пустом пуле — кандидат «claude» (родная подписка:
// ранний возврат «Ни один провайдер не подключён» не должен скрыть планы).
//
// Остаток по приоритету: баланс провайдера > ручной из плана > расчётный Limit − расход;
// источник подписан, ничего не усредняется. Отказ провайдера баланса — remainingUnknown
// наружу, исключение не летит. Денежный остаток и ряд темпа — только в USD (валюте темпа):
// %/count и чужая валюта провайдера — не деньги плана; явный разнобой (план заявил USD,
// провайдер ответил другим) остаётся вердиктом «валюты разошлись» в прогнозе.
// Темп money: по ряду баланса при ≥2 точках цикла (день и расход одного ряда — «с начала
// цикла»), иначе по расходу Spend: остаток = расход цикла [Start, End), темп = окно
// RateWindowDays дней, зажатое границами цикла. Два разных числа: расход окна не подменяет
// расход цикла в остатке.
// Подписка — quota-режим: средняя пиковая утилизация по ОПЛАЧЕННЫМ циклам (снимки до
// начала текущего — в историю, текущего — в прогноз окна), с расходом не джойнится.
//
// Инварианты: дату оплаты сервер сам не двигает (только явный close-period в сторе); валюты
// и единицы не складываются; Spend выключена — статус «аналитика выключена», не исключение.
public sealed class ProviderPlanService(
    ProviderPlanStore store,
    LlmProviderRegistry providers,
    ClaudeSubscriptionPool pool,
    // Интерфейс, не конкретный класс: единственное, что сервис берёт у баланса, — контракт
    // IProviderBalanceService (в DI — форвард на тот же синглтон). Тестам пробы единиц
    // нужна подмена баланса без HTTP.
    IProviderBalanceService balance,
    UsageService usage,
    ISpendProviderReader? spendReader = null)
{
    // Ручной остаток старше этого — показывается с пометкой («остаток не обновлялся N дней»).
    public const int StaleManualRemainingDays = 30;
    // Длина окна темпа, дней: окно заканчивается сегодня и зажимается границами цикла —
    // молодой цикл сам сжимает его до своих границ, отдельной ветки «цикл короткий» нет.
    private const int RateWindowDays = 7;

    public async Task<PlansSnapshot> GetSnapshotAsync(CancellationToken ct)
    {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var plans = store.All;
        var byKey = new Dictionary<string, ProviderPlan>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in plans) byKey[$"{p.Kind}\n{p.Key}"] = p;

        var candidates = BuildCandidates(byKey);

        // Снимки подписок читаются один раз на срез и только когда они нужны: они нужны и для
        // средней утилизации, и для прогноза окна (по ТОЧНОМУ ключу плана, наличие ключа в пуле
        // не требуется).
        Dictionary<string, List<UsageSnapshot>>? usageBySub =
            plans.Any(p => p.Unit == ProviderPlanUnits.Quota)
                ? usage.GetAllBySubscription()
                : null;

        var statuses = new List<PlanStatus>(plans.Count);
        foreach (var plan in plans)
            statuses.Add(await BuildStatusAsync(plan, today, usageBySub, ct));

        return new PlansSnapshot(
            AnalyticsAvailable: spendReader is not null,
            Plans: statuses,
            Candidates: candidates);
    }

    private List<PlanCandidate> BuildCandidates(Dictionary<string, ProviderPlan> byKey)
    {
        var list = new List<PlanCandidate>();
        foreach (var p in providers.All)
        {
            if (!p.Enabled || p.IsLocal || SpendSources.IsFreeProviderKey(p.Key)) continue;
            if (byKey.ContainsKey($"{ProviderPlanKinds.Provider}\n{p.Key}")) continue;
            list.Add(new PlanCandidate(ProviderPlanKinds.Provider, p.Key,
                string.IsNullOrWhiteSpace(p.DisplayName) ? p.Key : p.DisplayName));
        }
        foreach (var s in pool.All)
        {
            if (byKey.ContainsKey($"{ProviderPlanKinds.Subscription}\n{s.Key}")) continue;
            list.Add(new PlanCandidate(ProviderPlanKinds.Subscription, s.Key,
                string.IsNullOrWhiteSpace(s.DisplayName) ? s.Key : s.DisplayName));
        }
        // Пустой пул — родная подписка всё равно существует (её окна видны в usage как "claude"):
        // план для неё должен быть доступен, иначе полоса пустая на машине без доп. подписок.
        if (pool.All.Count == 0 && !byKey.ContainsKey($"{ProviderPlanKinds.Subscription}\nclaude"))
            list.Add(new PlanCandidate(ProviderPlanKinds.Subscription, "claude", "Claude"));
        return list;
    }

    private async Task<PlanStatus> BuildStatusAsync(
        ProviderPlan plan, DateOnly today,
        Dictionary<string, List<UsageSnapshot>>? usageBySub, CancellationToken ct)
    {
        var status = new PlanStatus {
            Kind = plan.Kind,
            Key = plan.Key,
            DisplayName = string.IsNullOrWhiteSpace(plan.DisplayName) ? plan.Key : plan.DisplayName!,
            HasPlan = true,
            Unit = plan.Unit,
            Currency = plan.Currency,
            Amount = plan.Amount,
            Period = plan.Period,
            NextPaymentDate = plan.NextPaymentDate,
            Limit = plan.Limit,
            AutoRenew = plan.AutoRenew,
            UpdatedAt = plan.UpdatedAt,
            ClosedPeriods = plan.ClosedPeriods,
            RemainingAsOf = plan.Remaining is not null ? plan.RemainingAsOf : null,
        };

        var isProvider = plan.Kind == ProviderPlanKinds.Provider;

        // Остаток по приоритету: баланс > ручной > расчётный. Баланс берётся только у
        // provider-плана, только денежный и только в USD: %/count — шкала квоты провайдера,
        // чужая валюта — не деньги плана (темп и Spend измеряются в USD; единицы и валюты
        // нигде не складываются). Валюта ответа идёт в Predict как есть: план заявил USD,
        // провайдер ответил другим — там это вердикт «валюты разошлись», не арифметика.
        var useBalance = isProvider && plan.Unit == ProviderPlanUnits.Money;
        ProviderBalance? balanceData = null;
        double? balanceRemaining = null;
        if (useBalance) {
            try {
                balanceData = await balance.GetAsync(plan.Key, ct);
            } catch { /* отказ сервиса — как отказ провайдера: remainingUnknown наружу */ }
            if (balanceData is { Available: true } b
                && string.Equals(b.Currency, "USD", StringComparison.OrdinalIgnoreCase)
                && double.TryParse(b.TotalBalance, CultureInfo.InvariantCulture, out var br))
                balanceRemaining = br;
        }

        var cycle = PlanCycle.ForPeriod(plan.NextPaymentDate, plan.Period, today);

        if (plan.Unit == ProviderPlanUnits.Quota)
            return WithQuota(status, plan, today, cycle, usageBySub);

        // Темп money/tokens/requests: сначала по ряду баланса (≥2 точек цикла), иначе по
        // расходу Spend. Ряд баланса не сечётся по дням (дневных сумм у него нет) — его
        // падение и есть расход цикла. Расход — сечётся, и там два РАЗНЫХ числа: расход
        // цикла [Start, End) уходит в остаток (Limit − spent), расход окна темпа — в темп.
        // Расход окна не подменяет расход цикла: иначе остаток первой половины выглядел бы
        // как весь цикл, потраченный по темпу окна (вердикт F1 §4).
        double? spentCycle = null;
        double? spentRate = null;
        int rateDays = 0;
        string? rateBasis = null;
        if (useBalance) {
            var (balanceSpent, balanceDays) = BalanceRate(balance, plan, cycle);
            if (balanceSpent is not null) {
                spentCycle = balanceSpent;
                spentRate = balanceSpent;
                rateDays = balanceDays;
                rateBasis = "balance";
            }
        }
        if (spentCycle is null && spendReader is not null) {
            // Оба диапазона — half-open внутри цикла [Start, End) и не дальше сегодня
            // включительно: расход цикла — с его начала; окно темпа — RateWindowDays дней,
            // заканчивающееся сегодня, зажатое границами цикла: в прошлый период оно не
            // залезает, а молодой цикл сам сжимает окно до своих границ.
            var to = MinDate(today.AddDays(1), cycle.End);
            (spentCycle, _, _) = SpendRate(spendReader, plan, cycle.Start, to);
            (spentRate, rateDays, _) = SpendRate(
                spendReader, plan, MaxDate(cycle.Start, today.AddDays(-(RateWindowDays - 1))), to);
            rateBasis = "spend";
        }

        var forecast = PlanForecast.Predict(
            plan, today, balanceRemaining, balanceData is { Available: true } ab ? ab.Currency : null,
            spentCycle, spentRate, rateDays);

        // Spend выключена и анализировать было нечем (нет ни баланса, ни ручного остатка) —
        // это «аналитика выключена», не исключение плана из списка.
        if (spendReader is null && balanceRemaining is null && plan.Remaining is null
            && forecast.Verdict is PlanVerdicts.RemainingUnknown or PlanVerdicts.NoForecast)
            return status with { Verdict = PlanVerdicts.AnalyticsOff };

        return status with {
            Verdict = forecast.Verdict,
            RemainingSource = string.IsNullOrEmpty(forecast.RemainingSource) ? null : forecast.RemainingSource,
            Remaining = forecast.Remaining,
            EtaDate = forecast.EtaDate,
            RemainingAtPayment = forecast.RemainingAtPayment,
            UnusedShare = forecast.UnusedShare,
            RateDays = forecast.RateDays,
            RateBasis = rateBasis,
        };
    }

    // Темп по истории баланса: ≥2 точек цикла → расход = падение ряда, дни = между первой
    // и последней точкой. Точки — только в USD (валюте темпа): снимок другой валюты — не
    // точка денежного ряда, он не участвует и не «разошит» ряд. Пополнение ряда не
    // отвергает его: чистое падение и есть расход цикла (вердикт F1 §4), а рост ряда даёт
    // неположительное падение — «темпа нет» решают ниже по spent ≤ 0, не здесь.
    private static (double? Spent, int Days) BalanceRate(
        IProviderBalanceService balance, ProviderPlan plan, PlanCycle cycle)
    {
        var snapshots = balance.GetSnapshots(plan.Key)
            .Where(s => s.Timestamp >= cycle.Start.ToDateTime(TimeOnly.MinValue)
                && s.Timestamp < cycle.End.ToDateTime(TimeOnly.MinValue)
                && string.Equals(s.Currency, "USD", StringComparison.OrdinalIgnoreCase))
            .OrderBy(s => s.Timestamp)
            .ToList();
        if (snapshots.Count < 2) return (null, 0);
        var first = snapshots[0];
        var last = snapshots[^1];
        var drop = first.Balance - last.Balance;
        var days = Math.Max(1, (int)Math.Ceiling((last.Timestamp - first.Timestamp).TotalDays));
        return (drop, days); // drop <= 0 — темпа нет (rate=0), дату не выдумываем
    }

    // Расход плана по ридеру: сырой ключ плана + sub-* того же ключа (суб-подписки пишутся
    // своим ключом, но это тот же провайдер — NormalizeProvider). Витые ключа (claude-план
    // против sub-*) здесь нет: ключ плана — из реестра или пула, чужие подписки в него не льются.
    // Диапазон — half-open [from, to): конец исключительный, как границы закрытого периода
    // [Start, End) (ProviderClosedPeriod): дата оплаты — уже следующий цикл, в расход
    // текущего не входит. Ридер — включительный [from, to], сдвиг здесь, в одной точке.
    private static (double? Spent, int Days, string Basis) SpendRate(
        ISpendProviderReader reader, ProviderPlan plan, DateOnly from, DateOnly to)
    {
        if (from >= to) return (null, 0, null!);
        var buckets = reader.SpendByProvider(from, to.AddDays(-1));
        double sum = 0;
        foreach (var b in buckets) {
            var norm = SpendSources.NormalizeProvider(b.Provider);
            if (!string.Equals(norm, plan.Key, StringComparison.OrdinalIgnoreCase)) continue;
            sum += plan.Unit switch {
                ProviderPlanUnits.Money => b.CostUsd,
                ProviderPlanUnits.Tokens => b.Input + b.Output + b.CacheRead + b.CacheCreation,
                _ => b.Turns + b.Generations,
            };
        }
        var days = Math.Max(1, to.DayNumber - from.DayNumber);
        return (sum, days, "spend");
    }

    private static DateOnly MinDate(DateOnly a, DateOnly b) => a < b ? a : b;
    private static DateOnly MaxDate(DateOnly a, DateOnly b) => a > b ? a : b;

    // unit=quota: средняя пиковая утилизация недельного окна по ОПЛАЧЕННЫМ циклам
    // (отдельный показатель) и прогноз текущего окна (по снимкам ТОЧНОГО ключа плана;
    // наличия ключа в пуле не требуем). С расходом не джойнится: квоты считаются по
    // снимкам, а не по Spend.
    private static PlanStatus WithQuota(
        PlanStatus status, ProviderPlan plan, DateOnly today, PlanCycle cycle,
        Dictionary<string, List<UsageSnapshot>>? usageBySub)
    {
        var snapshots = usageBySub is not null && usageBySub.TryGetValue(plan.Key, out var list)
            ? list
            : [];

        // Пик каждой недели: группировка по разобранному resetsAt (UTC); вердикт средней —
        // по ЗАВЕРШЁННЫМ окнам ОПЛАЧЕННОГО цикла: оплаченный цикл — [Start, NextPayment)
        // (план действует с начала купленного периода). Окно, чей сброс раньше начала
        // цикла, — прошлая жизнь подписки до этого плана; окно с сбросом на дате оплаты и
        // позже — уже следующий цикл: оба не входят в среднее и в дни наблюдения (вердикт
        // F1 §6, F2 §3). Снимки и дни пересекающего границу окна — только его часть внутри
        // цикла. Текущее окно — это прогноз ниже.
        // Дни наблюдения («квоту видим только за N дней») — покрытие оплаченных окон, в
        // которых есть снимки: от первого снимка (или начала окна/цикла, если оно застало
        // целиком) до сброса (или даты оплаты), будущее и время за границами цикла не считаются.
        var nowUtc = DateTime.UtcNow;
        var paidFrom = cycle.Start.ToDateTime(TimeOnly.MinValue);
        var byReset = new Dictionary<DateTime, List<UsageSnapshot>>();
        var hasUsable = false; // хоть один снимок недельного окна с утилизацией
        foreach (var s in snapshots) {
            if (s.LimitType != "seven_day" || s.Utilization is null) continue;
            if (!DateTime.TryParse(s.ResetsAt, CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var reset)) continue;
            hasUsable = true;
            if (!byReset.TryGetValue(reset, out var bucket)) byReset[reset] = bucket = [];
            bucket.Add(s);
        }
        var observed = new HashSet<DateTime>();
        var peakByReset = new Dictionary<DateTime, double>();
        var paidUntil = cycle.End.ToDateTime(TimeOnly.MinValue);
        foreach (var (reset, bucket) in byReset) {
            // несброшенное (текущее — это прогноз) или сброшенное вне оплаченного цикла:
            // цикл [paidFrom, paidUntil) закрыт обеими границами — окно с reset ровно на
            // границе с началом ещё прошлый период, ровно на дате оплаты и позже — уже
            // следующий цикл (вердикт F1 §6, F2 §3)
            if (reset > nowUtc || reset <= paidFrom || reset >= paidUntil) continue;
            // Снимки и дни — только внутри оплаченного цикла: окно, пересекающее границу,
            // даёт свою часть внутри неё, а не всю семидневку (вердикт F2 §3: «6 вместо 4»
            // — дни до начала, «2 вместо 0» — дни за датой оплаты). Дни после этого
            // автоматически в [paidFrom, paidUntil): первый снимок не раньше начала,
            // reset ровно раньше даты оплаты.
            var inCycle = bucket.Where(s => s.Timestamp >= paidFrom && s.Timestamp < paidUntil).ToList();
            if (inCycle.Count == 0) continue;
            var firstTs = inCycle.Min(s => s.Timestamp);
            var from = (reset.AddDays(-7) > firstTs ? reset.AddDays(-7) : firstTs).Date;
            for (var d = from; d <= reset.Date; d = d.AddDays(1)) observed.Add(d);
            peakByReset[reset] = inCycle.Max(s => s.Utilization!.Value);
        }
        var observedDays = observed.Count;

        var verdict = PlanVerdicts.NoForecast;
        double? avgPct = null;
        if (peakByReset.Count > 0 || observedDays > 0) {
            (verdict, avgPct) = PlanForecast.PredictQuotaAverage([.. peakByReset.Values], observedDays);
            status = status with { AvgDays = observedDays };
        } else if (hasUsable) {
            // Снимки есть, но ни один не покрывает оплаченный цикл (всё наблюдение —
            // прошлая жизнь или текущее окно) — это «мало данных», а не «нет чего смотреть».
            verdict = PlanVerdicts.QuotaInsufficient;
        }

        // Просрочка/непродление читаются и у квоты: без автопродления план действует до даты.
        if (cycle.End <= today)
            verdict = plan.AutoRenew ? PlanVerdicts.Overdue : PlanVerdicts.NotRenewed;

        return status with {
            Verdict = verdict,
            AvgPct = avgPct,
            WindowForecast = WindowForecast.Build(snapshots, DateTime.UtcNow),
        };
    }

    // --- Запись планов (шаг Б4, контроллер api/usage/plans) ---
    // Единственная точка записи планов — этот сервис (не стор напрямую): close-period собирает
    // измеренные значения периода из тех же статусов, что читает GET, и не даёт двум действиям
    // разойтись по разным состояниям. Конфликт/отказ — строка ошибки наружу, исключения нет.

    public bool TryUpsert(ProviderPlan plan, DateTime? expectedUpdatedAt, out string? error) =>
        store.TryUpsert(plan, expectedUpdatedAt, out error);

    // Версия — сквозная: контроллер принимает updatedAt из тела DELETE, стор проверяет её
    // под файловым замком (файла планов).
    public bool TryDelete(string kind, string key, DateTime? expectedUpdatedAt, out string? error) =>
        store.TryDelete(kind, key, expectedUpdatedAt, out error);

    // «Оплачено — новый период»: measuredSpend и measuredQuotaAvg — фактический замер на
    // момент закрытия (тот же расчёт, что строит статус: расход по полному циклу, средняя
    // утилизация по снимкам), вердикт — текущий из статуса. Нечем измерить — null, не ноль.
    // (ok, ошибка) кортежем: async-метод не может иметь out-параметр (CS1988).
    public async Task<(bool Ok, string? Error)> TryClosePeriodAsync(
        string kind, string key, DateTime? expectedUpdatedAt, CancellationToken ct)
    {
        var snapshot = await GetSnapshotAsync(ct);
        var status = snapshot.Plans.FirstOrDefault(p =>
            string.Equals(p.Kind, kind, StringComparison.OrdinalIgnoreCase)
            && string.Equals(p.Key, key, StringComparison.OrdinalIgnoreCase));
        if (status is null)
            return (false, "plan_not_found");
        var plan = store.Find(kind, key);
        if (plan is null)
            return (false, "plan_not_found");

        var cycle = PlanCycle.ForPeriod(plan.NextPaymentDate, plan.Period, DateOnly.FromDateTime(DateTime.UtcNow));

        // Измеренный расход — только для provider-плана в денежных/единичных единицах и только
        // когда есть чем мерить (ридер Spend): за весь закрываемый цикл [Start, End), End —
        // дата оплаты. Нечем измерить — null, не ноль (строка «не измерено» честнее нуля).
        double? measuredSpend = null;
        if (plan.Kind == ProviderPlanKinds.Provider && plan.Unit != ProviderPlanUnits.Quota
            && spendReader is not null)
            (measuredSpend, _, _) = SpendRate(spendReader, plan, cycle.Start, plan.NextPaymentDate);

        // MeasuredQuotaAvg — средняя утилизация из текущего статуса (тот же показатель, что
        // читает GET; для не-quota статуса AvgPct null по построению).
        var ok = store.TryClosePeriod(kind, key, cycle.Start, measuredSpend, status.AvgPct,
            status.Verdict, expectedUpdatedAt, out var error);
        return (ok, error);
    }
}
