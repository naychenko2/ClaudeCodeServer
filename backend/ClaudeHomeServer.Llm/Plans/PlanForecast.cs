using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Классы вердикта плана — серверный словарь статуса; текст для человека собирает фронт
// (макет «Планы и прогнозы», «Состояния и тексты»). Новый класс здесь — новое состояние
// в макете, а не свободная строка.
public static class PlanVerdicts
{
    public const string Ok = "ok";                                     // хватит до оплаты
    public const string ExhaustBeforePayment = "exhaust_before_payment"; // кончится раньше оплаты
    public const string Tight = "tight";                               // впритык
    public const string UnusedLimit = "unused_limit";                 // неиспользованный лимит
    public const string NoForecast = "no_forecast";                    // не задан лимит или остаток
    public const string InsufficientData = "insufficient_data";       // мало данных для прогноза
    public const string Overdue = "overdue";                          // дата оплаты прошла
    public const string NotRenewed = "not_renewed";                   // подписка не продлевается
    public const string RemainingUnknown = "remaining_unknown";       // остаток неизвестен
    public const string AnalyticsOff = "analytics_off";               // аналитика выключена
    public const string CurrencyMismatch = "currency_mismatch";       // валюты баланса и плана разошлись
    // Классы для unit=quota (средняя пиковая утилизация недельного окна — отдельный
    // показатель, не прогноз окна): «Ожидаемая утилизация» / «Квота почти выбрана» /
    // «Часть квоты не используется» / «Мало снимков».
    public const string QuotaExpected = "quota_expected";
    public const string QuotaHigh = "quota_high";
    public const string QuotaLow = "quota_low";
    public const string QuotaInsufficient = "quota_insufficient";
}

// Арифметика цикла плана: [Start, End), календарная (AddMonths/AddYears/AddDays),
// не «30 дней»: февраль съезжает (разрез bbe6f109 §2.2). Start = End − период.
public sealed record PlanCycle(DateOnly Start, DateOnly End, int DaysTotal, int DaysElapsed, int DaysLeft)
{
    public static PlanCycle ForPeriod(DateOnly end, string period, DateOnly today)
    {
        var start = period switch
        {
            ProviderPlanPeriods.Month => end.AddMonths(-1),
            ProviderPlanPeriods.Year => end.AddYears(-1),
            ProviderPlanPeriods.Week => end.AddDays(-7),
            _ => end, // неизвестный период не доходит сюда: план прошёл ProviderPlanPeriods.TryParse
        };
        var daysTotal = Math.Max(1, end.DayNumber - start.DayNumber);
        var daysElapsed = Math.Clamp(today.DayNumber - start.DayNumber, 0, daysTotal);
        return new PlanCycle(start, end, daysTotal, daysElapsed, daysTotal - daysElapsed);
    }

    // Сдвиг даты оплаты на период — только как часть явного действия «Оплачено» (close-period):
    // сервер сам дату никогда не двигает (§2.8.6).
    public static DateOnly NextPeriod(DateOnly date, string period) => period switch
    {
        ProviderPlanPeriods.Month => date.AddMonths(1),
        ProviderPlanPeriods.Year => date.AddYears(1),
        ProviderPlanPeriods.Week => date.AddDays(7),
        _ => date,
    };
}

// Прогноз плана в денежных/единичных единицах (money/tokens/requests). ЧИСТАЯ математика:
// без DI и диска — вход отдаёт вызывающий (ProviderPlanService собирает его из баланса,
// расхода и конфига), выход — описание для стора статуса. Даты и проценты здесь не смешиваются
// с чужими единицами (инвариант §2.8.2).
public sealed record MoneyForecast
{
    public required string Verdict { get; init; }
    // Дата исчерпания остатка при текущем темпе; null — не выдумываем (rate=0, нет темпа,
    // просрочка). Дата оплаты в неё не превращается: «Впритык» и «Хватит» даты не получают.
    public DateOnly? EtaDate { get; init; }
    // Остаток на сейчас по выбранному источнику (для «Остаток неизвестен» — null)
    public double? Remaining { get; init; }
    // Проекция остатка к дате оплаты (для «Хватит»/«Неиспользованный лимит»/«Впритык»)
    public double? RemainingAtPayment { get; init; }
    // Доля неиспользованного к оплате (RemainingAtPayment / Limit) — для «около N % лимита»
    public double? UnusedShare { get; init; }
    public double? RatePerDay { get; init; }
    // Окно, по которому считался темп (для основания «по темпу последних N дней»)
    public int RateDays { get; init; }
    // Источник остатка: balance | manual | computed — подписан, приоритет не усредняется
    public string RemainingSource { get; init; } = "";
    public int DaysElapsed { get; init; }
    public int DaysLeft { get; init; }
}

public static class PlanForecast
{
    // Пороги — константы здесь, не в вызывающих: вердикт «неиспользовано» и «мало данных»
    // обязаны читаться одинаково везде, где считается прогноз.
    public const double UnusedLimitShare = 0.20; // >= 20% Limit к оплате → «неиспользованный лимит»
    public const int MinDataDays = 2;            // < 2 дней данных для суммы → «мало данных»

    // Остаток по приоритету: баланс провайдера > ручной из плана > расчётный Limit − расход.
    // Ни один источник не усредняется с другим; источник подписан в RemainingSource.
    public static (double? Remaining, string Source) ResolveRemaining(
        ProviderPlan plan, double? balanceRemaining, double? spentInCycle)
    {
        if (balanceRemaining is double b) return (b, "balance");
        if (plan.Remaining is double m) return (m, "manual");
        if (plan.Limit is double l && spentInCycle is double s) return (l - s, "computed");
        return (null, "");
    }

    // Прогноз по остатку и темпу. spentCycle — расход с начала цикла [Start, End) в единицах
    // плана: он уходит в расчётный остаток (Limit − spentCycle). spentRate — расход окна
    // темпа за rateDays дней: он даёт темп. РАЗНЫЕ числа: расход окна не подменяет расход
    // цикла в остатке, иначе остаток первой половины выглядел бы как весь цикл, потраченный
    // по темпу окна (вердикт F1 §4). rateDays — сколько дней наблюдался темп (0 — нет данных).
    // balanceCurrency — валюта баланса провайдера (для money-планов с Currency); расхождение
    // валют → «Валюты разошлись», прогноз не считаем (деньги в разных валютах не складываются).
    public static MoneyForecast Predict(
        ProviderPlan plan, DateOnly today, double? balanceRemaining, string? balanceCurrency,
        double? spentCycle, double? spentRate, int rateDays)
    {
        // Этот прогноз — арифметика оплаченного цикла: без его даты и периода цикла нет,
        // и ни «до оплаты», ни просрочки здесь быть не может (бесцикловой режим читает
        // PredictUsage).
        if (plan.NextPaymentDate is not DateOnly payDate || !ProviderPlanPeriods.TryParse(plan.Period, out var period))
            return new MoneyForecast { Verdict = PlanVerdicts.NoForecast };
        var cycle = PlanCycle.ForPeriod(payDate, period, today);
        var baseResult = new MoneyForecast {
            Verdict = PlanVerdicts.NoForecast,
            DaysElapsed = cycle.DaysElapsed,
            DaysLeft = cycle.DaysLeft,
        };

        // Срок наступил — это «просрочено», а не факт оплаты (авто-закрытия нет, §2.2).
        // Без автопродления план просто действует до даты — отдельный класс.
        if (cycle.End <= today)
            return baseResult with {
                // Несказанное читается как прежде (default true): явный «не продлевается» — false.
                Verdict = plan.AutoRenew != false ? PlanVerdicts.Overdue : PlanVerdicts.NotRenewed,
            };

        // Пустая валюта плана — валюта не заявлена (стор такие записи принимает):
        // сравнивать не с чем — это не «разошлись», ниже.
        // Валюта баланса и плана — разные деньги: сумм нет, и вымышленных нет. Признак —
        // сам ответ провайдера, а не взятый ли из него остаток: вызывающий чужую валюту
        // в остаток не берёт, но разнобой остаётся видимым (вердикт F1 §5).
        if (plan.Unit == ProviderPlanUnits.Money
            && balanceCurrency is not null && !string.IsNullOrWhiteSpace(plan.Currency)
            && !string.Equals(balanceCurrency, plan.Currency, StringComparison.OrdinalIgnoreCase))
            return baseResult with { Verdict = PlanVerdicts.CurrencyMismatch };

        // План не в USD (записан до запрета): темп всегда измеряется в USD (Spend/balance) —
        // вычитать его из лимита в другой валюте нельзя, арифметики нет. Пустая валюта —
        // не «другая валюта»: план валюту не заявлял, остаток берётся как есть.
        if (plan.Unit == ProviderPlanUnits.Money && !string.IsNullOrWhiteSpace(plan.Currency)
            && !string.Equals(plan.Currency, "USD", StringComparison.OrdinalIgnoreCase))
            return baseResult with { Verdict = PlanVerdicts.CurrencyMismatch };

        var (remainingOpt, source) = ResolveRemaining(plan, balanceRemaining, spentCycle);
        if (remainingOpt is not double remaining)
            return baseResult with { Verdict = PlanVerdicts.RemainingUnknown, RemainingSource = source };
        if (plan.Limit is not double limit || limit <= 0)
            return baseResult with { Verdict = PlanVerdicts.NoForecast, Remaining = remaining, RemainingSource = source };

        if (cycle.DaysElapsed < MinDataDays)
            return baseResult with { Verdict = PlanVerdicts.InsufficientData, Remaining = remaining, RemainingSource = source };

        // Остаток уже нулевой/отрицательный — лимит исчерпан сегодня, дата не вымысел.
        if (remaining <= 0)
            return baseResult with {
                Verdict = PlanVerdicts.ExhaustBeforePayment,
                EtaDate = today,
                Remaining = remaining,
                RemainingSource = source,
            };

        // Наблюдения нет (< MinDataDays дней) — выводить не из чего: «мало данных».
        if (rateDays < MinDataDays)
            return baseResult with { Verdict = PlanVerdicts.InsufficientData, Remaining = remaining, RemainingSource = source };

        // Наблюдение есть, расхода в окне нет (rate=0) — дату не выдумываем: при нулевом темпе
        // остаток к оплате не уменьшается, «хватит» — без даты исчерпания.
        if (spentRate is not double spentValue || spentValue <= 0)
            return baseResult with {
                Verdict = PlanVerdicts.Ok,
                RemainingAtPayment = remaining,
                UnusedShare = Math.Min(1.0, remaining / limit),
                Remaining = remaining,
                RemainingSource = source,
            };

        var rate = spentValue / rateDays;
        var remainingAtPayment = remaining - rate * cycle.DaysLeft;
        var withRate = baseResult with {
            RatePerDay = rate,
            RateDays = rateDays,
            Remaining = remaining,
            RemainingSource = source,
        };

        if (remainingAtPayment < 0)
        {
            // Дата исчерпания = сегодня + остаток/темп. Округление вниз: «меньше суток
            // осталось» — это исчерпание сегодня, а не завтра.
            var daysToZero = (int)Math.Floor(remaining / rate);
            return withRate with {
                Verdict = PlanVerdicts.ExhaustBeforePayment,
                EtaDate = today.AddDays(Math.Max(0, daysToZero)),
                RemainingAtPayment = remainingAtPayment,
            };
        }

        var unusedShare = remainingAtPayment / limit;
        if (unusedShare >= UnusedLimitShare)
            return withRate with {
                Verdict = PlanVerdicts.UnusedLimit,
                RemainingAtPayment = remainingAtPayment,
                UnusedShare = unusedShare,
            };
        // Хватит меньше чем на сутки после оплаты — «впритык», даты не выдумываем.
        if (remainingAtPayment < rate)
            return withRate with { Verdict = PlanVerdicts.Tight, RemainingAtPayment = remainingAtPayment };

        return withRate with {
            Verdict = PlanVerdicts.Ok,
            RemainingAtPayment = remainingAtPayment,
            UnusedShare = unusedShare,
        };
    }

    // Прогноз режима «по расходу»: цикла нет — ни даты оплаты, ни «до оплаты», ни доли
    // неиспользованного к оплате. Остаток по тому же приоритету (баланс > снимок с датой >
    // лимит своего режима минус покрытый расход с даты начала), но просроченный снимок — не сегодняшний:
    // от него даты не выдумываем. Нулевой остаток — исчерпание независимо от темпа; нет
    // темпа — нет даты. Пороги и «мало данных» — те же, что в цикле: один словарь вердиктов
    // на оба режима.
    public static MoneyForecast PredictUsage(
        ProviderPlan plan, DateOnly today, double? balanceRemaining, string? balanceCurrency,
        double? coveredSpend, double? spentRate, int rateDays, int staleManualDays)
    {
        var baseResult = new MoneyForecast { Verdict = PlanVerdicts.NoForecast };

        // Валюта — те же границы, что в цикле: чужой кошелёк не подменяет оплаченный пакет
        // и не складывается с лимитом в другой валюте (инвариант §2.8.2).
        if (plan.Unit == ProviderPlanUnits.Money
            && balanceCurrency is not null && !string.IsNullOrWhiteSpace(plan.Currency)
            && !string.Equals(balanceCurrency, plan.Currency, StringComparison.OrdinalIgnoreCase))
            return baseResult with { Verdict = PlanVerdicts.CurrencyMismatch };
        if (plan.Unit == ProviderPlanUnits.Money && !string.IsNullOrWhiteSpace(plan.Currency)
            && !string.Equals(plan.Currency, "USD", StringComparison.OrdinalIgnoreCase))
            return baseResult with { Verdict = PlanVerdicts.CurrencyMismatch };

        var (remainingOpt, source) = ResolveRemainingUsage(plan, today, balanceRemaining, coveredSpend, staleManualDays);
        if (remainingOpt is not double remaining)
            return baseResult with { Verdict = PlanVerdicts.RemainingUnknown, RemainingSource = source };
        // Лимит здесь — своего режима (UsageLimit): лимита за периода у этого режима нет, и
        // вычитать расход из условия другого режима нельзя (вердикт F2 §2).
        if (plan.UsageLimit is not double limit || limit <= 0)
            return baseResult with { Verdict = PlanVerdicts.NoForecast, Remaining = remaining, RemainingSource = source };

        // Остаток нулевой/отрицательный — исчерпан сегодня: это факт источника, а не вывод
        // из темпа, поэтому темпа здесь не требуется.
        if (remaining <= 0)
            return baseResult with {
                Verdict = PlanVerdicts.ExhaustBeforePayment,
                EtaDate = today,
                Remaining = remaining,
                RemainingSource = source,
            };

        if (rateDays < MinDataDays)
            return baseResult with { Verdict = PlanVerdicts.InsufficientData, Remaining = remaining, RemainingSource = source };

        // Наблюдение есть, расхода нет — дату не выдумываем: при нулевом темпе остаток не тает.
        if (spentRate is not double spentValue || spentValue <= 0)
            return baseResult with { Verdict = PlanVerdicts.NoForecast, Remaining = remaining, RemainingSource = source };

        var rate = spentValue / rateDays;
        // Дата исчерпания = сегодня + остаток/темп, вниз: «меньше суток» — это сегодня.
        var daysToZero = (int)Math.Floor(remaining / rate);
        return new MoneyForecast {
            Verdict = PlanVerdicts.ExhaustBeforePayment,
            EtaDate = today.AddDays(Math.Max(0, daysToZero)),
            Remaining = remaining,
            RemainingSource = source,
            RatePerDay = rate,
            RateDays = rateDays,
        };
    }

    // Приоритет остатка режима расхода. Отличается от циклового одним: снимок старше
    // staleManualDays — не сегодняшний, и в приоритет он не входит (ни значения, ни даты из
    // него). Без даты снимок остаётся как в волне 1: «даты нет» — не «дата просрочена».
    private static (double? Remaining, string Source) ResolveRemainingUsage(
        ProviderPlan plan, DateOnly today, double? balanceRemaining, double? coveredSpend, int staleManualDays)
    {
        if (balanceRemaining is double b) return (b, "balance");
        if (plan.Remaining is double m
            && (plan.RemainingAsOf is not DateOnly asOf || today.DayNumber - asOf.DayNumber <= staleManualDays))
            return (m, "manual");
        if (plan.UsageLimit is double l && coveredSpend is double s) return (l - s, "computed");
        return (null, "");
    }

    // Средняя пиковая утилизация — отдельный показатель для unit=quota (квоты считаются по
    // снимкам, а не по Spend).
    public const int MinQuotaSnapshotDays = 5;
    public const double QuotaLowShare = 0.50;
    public const double QuotaHighShare = 0.85;

    // peaks — пиковые утилизации недельных окон; observedDays — за сколько календарных
    // дней эти окна наблюдались («квоту видим только за N дней»). Пороги макета: >85% —
    // «квота почти выбрана», <50% — «похоже, период используется не полностью», между —
    // «в пределах ожидаемого». <5 дней наблюдения — «мало данных».
    public static (string Verdict, double? AvgPct) PredictQuotaAverage(
        IReadOnlyList<double> peaks, int observedDays)
    {
        if (observedDays < MinQuotaSnapshotDays || peaks.Count == 0)
            return (PlanVerdicts.QuotaInsufficient, null);
        var avg = peaks.Average();
        if (avg > QuotaHighShare) return (PlanVerdicts.QuotaHigh, avg * 100.0);
        if (avg < QuotaLowShare) return (PlanVerdicts.QuotaLow, avg * 100.0);
        return (PlanVerdicts.QuotaExpected, avg * 100.0);
    }
}
