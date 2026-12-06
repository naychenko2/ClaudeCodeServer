using System.Globalization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Spend;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Кандидат для нового плана: провайдер или подписка без завёденного плана. Фронт по этому
// списку даёт «Задать план» и выбор подписки; отдельного запроса кандидатов нет. Матрицу
// кандидат несёт с волны 2: эффективную модель, её версию, круг единиц и требование выбора
// — клиент не выводит их из имени вида (разрез d4041b9b §3).
public sealed record PlanCandidate(
    string Kind, string Key, string DisplayName,
    string? Model, DateTime? ModelVersion, IReadOnlyList<string> AllowedUnits, bool RequiresModel,
    // Аккаунт кандидата (эпик 0aa4777c): провайдер, к которому он относится, и подпись
    // аккаунта. Для провайдера key — ключ аккаунта («glm», «glm#2»), а ProviderKey всегда
    // ключ провайдера — по нему фронт группирует аккаунты одного провайдера.
    string? ProviderKey = null, string? AccountLabel = null);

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
    // Лимит режима «по расходу» — отдельное значение от лимита за периода: карточка берёт то
    // из них, что относится к активной модели (вердикт F2 §2).
    public double? UsageLimit { get; init; }
    // Дата начала отсчёта лимита (режим расхода) — не «дата пополнения»: планового
    // пополнения здесь нет. Дата живёт со своим лимитом (UsageLimit).
    public DateOnly? LimitStartDate { get; init; }
    public bool AutoRenew { get; init; }
    public DateTime? UpdatedAt { get; init; }
    public IReadOnlyList<ProviderClosedPeriod>? ClosedPeriods { get; init; }

    // Модель оплаты и её версия — из резолвера, не из имени вида. RequiresConfirmation с
    // Reason: активной проекции нет до явного шага админа (выбор модели, исправление
    // единицы, полный набор подписки, возвращение ключа); прогноз и закрытие к такой
    // строке не применяются.
    public string? Model { get; init; }
    public DateTime? ModelVersion { get; init; }
    public bool RequiresConfirmation { get; init; }
    public string? Reason { get; init; }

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

    // Круг единиц выбранной модели оплаты — та же матрица резолвера, что проверяет запись
    // (TryUpsert) и отдаёт кандидатам: редактор не выводит её из имени вида, второй копии
    // матрицы в ответе нет.
    public IReadOnlyList<string>? AllowedUnits { get; init; }
    // Сигнал свёрнутой карточки (тон+код, PlanSignal): считается ОДНИМ пост-проходом
    // GetSnapshotAsync по готовому статусу — не в ветках возврата BuildStatusAsync.
    public PlanSignal? Signal { get; init; }
    // Сколько процентов оплаченного периода прошло (0..100) — та же календарная арифметика
    // PlanCycle, что у прогноза (месяц календарный, не 30 дней). null без датированного
    // цикла: режим расхода и неполный набор. Фронт календарь не повторяет.
    public double? PeriodElapsedPct { get; init; }

    // Аккаунт плана (эпик 0aa4777c): провайдер и подпись аккаунта. Для подписки Claude
    // ProviderKey = "claude", AccountLabel — DisplayName аккаунта пула (или null).
    public string? ProviderKey { get; init; }
    public string? AccountLabel { get; init; }
    // У провайдера больше одного аккаунта расход Spend в план не привлекается: в записи
    // расхода аккаунта нет, только провайдер, и сравнивать с ключом аккаунта значило бы
    // получить ложный ноль «расход не идёт». true ровно в этом случае — остаток считается
    // по балансу/ручному снимку, а не по расходу.
    public bool SpendPerAccountUnavailable { get; init; }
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
// источник подписан, ничего не усредняется. Явная модель «по подписке» — исключение:
// денежный кошелёк аккаунта не является остатком оплаченного пакета, а его ряд — темпом
// расхода купленного периода, поэтому при выбранной модели подписки кошелёк в расчёт не
// берётся вовсе (остаток — ручной снимок или расчёт по лимиту; вердикт F2 §3). Режим
// совместимости волны 1 (модель не выбрана) держит прежний приоритет.
// Отказ провайдера баланса — remainingUnknown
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
// Модель оплаты (шаг Б2, разрез d4041b9b §2–3) читается через ProviderBillingResolver и
// меняет только расчёт, а не ключ и не запись: без настройки действующий план даёт прежнюю
// проекцию волны 1 (с причиной «модель не выбрана»), новый план без выбора не заводится.
// «По подписке» — прежняя арифметика календарного цикла [начало, оплата). «По расходу» —
// цикла нет вовсе: остаток по балансу/снимку/лимит-минус-расход-с-даты-начала, прогноз только
// исчерпания, ни даты оплаты, ни напоминания, ни закрытия периода. Состояние, которое требует
// явного шага админа (выбор модели, чужая матрице единица, неполный набор подписки, выбывший
// ключ), видно в строке с причиной и без прогноза: молча не превращается в «не хватает».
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
    // Одна точка матрицы и состояния плана: её же спрашивает запись (TryUpsert) и закрытие
    // (TryClosePeriodAsync) — чтение, запись и закрытие не могут разойтись по разным матрицам.
    ProviderBillingResolver billing,
    // Необязательный шв остаётся последним параметром с дефолтом: только так DI собирает
    // сервис при снятой регистрации Spend («аналитика выключена», а не 500).
    ISpendProviderReader? spendReader = null)
{
    // Ручной остаток старше этого — показывается с пометкой («остаток не обновлялся N дней»).
    public const int StaleManualRemainingDays = 30;
    // Баланс режима «по расходу» старше этого — не сегодняшний: без цикла старая цифра
    // выглядела бы сегодняшней (тот же горизонт наблюдения, что у окна темпа).
    private const int FreshBalanceDays = 7;
    // «Оплачено — новый период» вне действующего датированного цикла (режим расхода,
    // состояние «требует настройки») — отказ безопасным кодом: ни списания, ни сдвига даты.
    public const string CloseNotAllowedError = "plan_close_not_allowed";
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

        // Сигнал — пост-проход по ГОТОВОМУ статусу: одна точка оценки на весь срез, а не
        // вставка в каждую ветку возврата BuildStatusAsync (RequiresConfirmation / квота /
        // расход / основной путь). Чистая функция без внешних запросов — см. PlanSignal.
        var statuses = new List<PlanStatus>(plans.Count);
        foreach (var plan in plans) {
            var status = await BuildStatusAsync(
                plan, billing.ResolvePlanScope(plan.Kind, plan.Key, plan), today, usageBySub, ct);
            statuses.Add(status with { Signal = PlanSignal.Evaluate(status, today) });
        }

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
            // Кандидат — аккаунт провайдера, а не провайдер (эпик 0aa4777c): основной и
            // каждый объявленный Accounts. Аккаунт без ключа доступа кандидатом не
            // становится — как не становится не подключённый провайдер.
            foreach (var account in billing.PlanAccounts(p))
            {
                if (!account.HasCredentials) continue;
                if (byKey.ContainsKey($"{ProviderPlanKinds.Provider}\n{account.Key}")) continue;
                var scope = billing.ResolvePlanScope(ProviderPlanKinds.Provider, account.Key, null);
                list.Add(new PlanCandidate(
                    ProviderPlanKinds.Provider, account.Key, account.Label,
                    scope.Model, scope.ModelVersion, scope.AllowedUnits, scope.RequiresModel,
                    account.ProviderKey, account.Label));
            }
        }
        foreach (var s in pool.All)
        {
            if (byKey.ContainsKey($"{ProviderPlanKinds.Subscription}\n{s.Key}")) continue;
            var scope = billing.ResolvePlanScope(ProviderPlanKinds.Subscription, s.Key, null);
            var label = string.IsNullOrWhiteSpace(s.DisplayName) ? s.Key : s.DisplayName;
            list.Add(new PlanCandidate(
                ProviderPlanKinds.Subscription, s.Key, label,
                scope.Model, scope.ModelVersion, scope.AllowedUnits, scope.RequiresModel,
                "claude", label));
        }
        // Пустой пул — родная подписка всё равно существует (её окна видны в usage как "claude"):
        // план для неё должен быть доступен, иначе полоса пустая на машине без доп. подписок.
        if (pool.All.Count == 0 && !byKey.ContainsKey($"{ProviderPlanKinds.Subscription}\nclaude")) {
            var scope = billing.ResolvePlanScope(ProviderPlanKinds.Subscription, "claude", null);
            list.Add(new PlanCandidate(ProviderPlanKinds.Subscription, "claude", "Claude",
                scope.Model, scope.ModelVersion, scope.AllowedUnits, scope.RequiresModel,
                "claude", "Claude"));
        }
        return list;
    }

    private async Task<PlanStatus> BuildStatusAsync(
        ProviderPlan plan, PlanScope scope, DateOnly today,
        Dictionary<string, List<UsageSnapshot>>? usageBySub, CancellationToken ct)
    {
        var isProvider = plan.Kind == ProviderPlanKinds.Provider;
        // Аккаунт плана: провайдер и его подпись. Для неизвестного аккаунта провайдер всё
        // равно называется (ProviderKeyOf), подписи аккаунта нет.
        var account = isProvider ? billing.FindPlanAccount(plan.Key) : null;
        var subscription = isProvider ? null : pool.All.FirstOrDefault(s =>
            string.Equals(s.Key, plan.Key, StringComparison.OrdinalIgnoreCase));
        var canUseSpend = CanUseSpend(plan);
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
            UsageLimit = plan.UsageLimit,
            LimitStartDate = plan.LimitStartDate,
            // Наружу — resolved значение: несказанное читается как прежде (true).
            AutoRenew = plan.AutoRenew ?? true,
            UpdatedAt = plan.UpdatedAt,
            ClosedPeriods = plan.ClosedPeriods,
            Model = scope.Model,
            ModelVersion = scope.ModelVersion,
            RequiresConfirmation = scope.RequiresConfirmation,
            Reason = scope.Reason,
            RemainingAsOf = plan.Remaining is not null ? plan.RemainingAsOf : null,
            // Круг единиц — из той же матрицы резолвера, что проверяет запись и отдаёт
            // кандидатам: статус несёт её ссылкой, отдельной проекции матрицы нет.
            AllowedUnits = scope.AllowedUnits,
            ProviderKey = isProvider
                ? account?.ProviderKey ?? LlmProviderConfig.ProviderKeyOf(plan.Key)
                : "claude",
            AccountLabel = isProvider
                ? account?.Label
                : string.IsNullOrWhiteSpace(subscription?.DisplayName) ? null : subscription.DisplayName,
            SpendPerAccountUnavailable = !canUseSpend,
        };

        // План требует явного шага админа: активной проекции нет — ни прогноза, ни закрытия,
        // ни напоминания. Строка остаётся видимой с причиной: выбывший ключ и чужая матрице
        // единица не превращаются молча в «не хватает» и не чинятся автоконвертацией.
        if (scope.RequiresConfirmation)
            return status;

        // Режим расхода цикла не имеет вовсе; сохранённые условия прежнего цикла при нём
        // хранятся, но в расчёт не берутся («цена и дата скрываются», разрез d4041b9b §3).
        var usageMode = scope.Model == ProviderBillingModels.Usage;

        // Остаток по приоритету: баланс > ручной > расчётный. Баланс берётся только у
        // provider-плана, только денежный, только в USD и не берётся при явной модели
        // «по подписке»: %/count — шкала квоты провайдера, чужая валюта — не деньги плана
        // (темп и Spend измеряются в USD; единицы и валюты нигде не складываются), а
        // TotalBalance — деньги кошелька аккаунта, не остаток оплаченного пакета: при
        // выбранной подписке кошелёк не становится остатком и его ряд — темпом (вердикт
        // F2 §3). Без выбора модели — прежний приоритет волны 1. Валюта ответа идёт в
        // Predict как есть: план заявил USD, провайдер ответил другим — там это вердикт
        // «валюты разошлись», не арифметика.
        var useBalance = isProvider && plan.Unit == ProviderPlanUnits.Money
            && scope.Model != ProviderBillingModels.Subscription;
        ProviderBalance? balanceData = null;
        double? balanceRemaining = null;
        if (useBalance) {
            try {
                balanceData = await balance.GetAsync(plan.Key, ct);
            } catch { /* отказ сервиса — как отказ провайдера: remainingUnknown наружу */ }
            // Режим расхода не имеет цикла, который ограничивал бы пробу временем: баланс
            // старше горизонта наблюдения — не сегодняшний остаток, он в приоритет не входит
            // (свежий снимок или расчёт с даты — честнее просроченной цифры).
            if (balanceData is { Available: true } b
                && string.Equals(b.Currency, "USD", StringComparison.OrdinalIgnoreCase)
                && double.TryParse(b.TotalBalance, CultureInfo.InvariantCulture, out var br)
                && (!usageMode || IsFreshBalance(b.AsOf, today)))
                balanceRemaining = br;
        }

        // Цикл есть только там, где есть его дата и период и где их требует модель оплаты.
        var cycle = !usageMode
            && plan.NextPaymentDate is DateOnly payDate
            && ProviderPlanPeriods.TryParse(plan.Period, out var period)
            ? PlanCycle.ForPeriod(payDate, period, today)
            : null;

        // Прогресс оплаченного периода — та же календарная арифметика PlanCycle, что у
        // прогноза: ни своей версии календаря у фронта, ни «30 дней» здесь нет. Без
        // датированного цикла (режим расхода, неполный набор) — null, не ноль.
        if (cycle is not null)
            status = status with { PeriodElapsedPct = 100.0 * cycle.DaysElapsed / cycle.DaysTotal };

        if (plan.Unit == ProviderPlanUnits.Quota)
            return WithQuota(status, plan, today, cycle, usageBySub);

        // Цикла нет (режим расхода или неполный набор) — арифметики оплаты здесь нет вовсе:
        // только прогноз исчерпания по остатку и темпу.
        if (cycle is null)
            return WithUsage(status, plan, today, balanceRemaining, balanceData);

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
        if (spentCycle is null && spendReader is not null && canUseSpend) {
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

    // «Свежий» баланс режима расхода: не старше горизонта наблюдения (тот же, что у окна
    // темпа). AsOf = default — дата пробы неизвестна: называть её сегодняшней нельзя.
    private static bool IsFreshBalance(DateTime asOf, DateOnly today) =>
        asOf != default && today.DayNumber - DateOnly.FromDateTime(asOf).DayNumber <= FreshBalanceDays;

    // Режим «по расходу» (разрез d4041b9b §2): цикла нет вовсе. Остаток по приоритету:
    // свежий совместимый баланс → ручной снимок с датой → лимит минус покрытый расход с явно
    // указанной даты начала. Темп — последние наблюдаемые дни (не шире окна темпа), для
    // лимита — не раньше его базы; ряд с известным пополнением темпом не считается, тогда
    // берется расход Spend (это «оценка»). Баланс и Spend не суммируются: двойного учёта нет.
    // Нулевой остаток — исчерпание независимо от темпа; нет темпа — нет даты.
    private PlanStatus WithUsage(
        PlanStatus status, ProviderPlan plan, DateOnly today,
        double? balanceRemaining, ProviderBalance? balanceData)
    {
        // Окно темпа шире горизонта наблюдения только ради лимита: его нижняя граница — дата
        // начала этого же лимита. Лимита расхода нет — расширять окно нечем.
        var rateFrom = plan.UsageLimit is null
            ? today.AddDays(-(RateWindowDays - 1))
            : MaxDate(
                today.AddDays(-(RateWindowDays - 1)),
                plan.LimitStartDate ?? today.AddDays(-(RateWindowDays - 1)));

        // Покрытый расход — с даты начала отсчёта и до сегодня включительно: он уходит в
        // расчётный остаток (UsageLimit − spent). Даты начала нет — расчётного остатка нет:
        // без начала нечего вычитать, а не «вычитаем всё, что видели».
        var canUseSpend = CanUseSpend(plan);
        double? spentCycle = null;
        if (spendReader is not null && canUseSpend && plan.LimitStartDate is DateOnly start && start < today.AddDays(1))
            (spentCycle, _, _) = SpendRate(spendReader, plan, start, today.AddDays(1));

        double? spentRate = null;
        int rateDays = 0;
        string? rateBasis = null;
        var (br, bd) = UsageBalanceRate(plan, rateFrom, today);
        if (br is not null) {
            spentRate = br;
            rateDays = bd;
            rateBasis = "balance";
        } else if (spendReader is not null && canUseSpend) {
            (spentRate, rateDays, _) = SpendRate(spendReader, plan, rateFrom, today.AddDays(1));
            rateBasis = "spend";
        }

        var forecast = PlanForecast.PredictUsage(
            plan, today, balanceRemaining, balanceData is { Available: true } ab ? ab.Currency : null,
            spentCycle, spentRate, rateDays, StaleManualRemainingDays);

        // Ни баланса, ни снимка, ни расчёта и мерить нечем — «аналитика выключена», не 500
        // и не исключение строки из списка (тот же случай, что в цикле).
        if (spendReader is null && balanceRemaining is null && plan.Remaining is null
            && forecast.Verdict is PlanVerdicts.RemainingUnknown or PlanVerdicts.NoForecast)
            return status with { Verdict = PlanVerdicts.AnalyticsOff };

        return status with {
            Verdict = forecast.Verdict,
            RemainingSource = string.IsNullOrEmpty(forecast.RemainingSource) ? null : forecast.RemainingSource,
            Remaining = forecast.Remaining,
            EtaDate = forecast.EtaDate,
            RateDays = forecast.RateDays,
            RateBasis = rateBasis,
        };
    }

    // Ряд баланса режима расхода за окно наблюдения: ≥2 точек и ни одной отметки вверх —
    // иначе в ряду есть пополнение, и чистое падение через него темпом быть не может
    // (кошелёк пополняли — это не расход). Падение ≤ 0 — «темпа нет», решают ниже.
    private (double? Spent, int Days) UsageBalanceRate(ProviderPlan plan, DateOnly from, DateOnly to) {
        var snaps = balance.GetSnapshots(plan.Key)
            .Where(s => s.Timestamp >= from.ToDateTime(TimeOnly.MinValue)
                && s.Timestamp < to.ToDateTime(TimeOnly.MinValue)
                && string.Equals(s.Currency, "USD", StringComparison.OrdinalIgnoreCase))
            .OrderBy(s => s.Timestamp)
            .ToList();
        if (snaps.Count < 2) return (null, 0);
        for (var i = 1; i < snaps.Count; i++)
            if (snaps[i].Balance > snaps[i - 1].Balance) return (null, 0);
        var days = Math.Max(1, (int)Math.Ceiling((snaps[^1].Timestamp - snaps[0].Timestamp).TotalDays));
        return (snaps[0].Balance - snaps[^1].Balance, days);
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

    // Расход Spend привлекается к плану, только если у провайдера ОДИН аккаунт: в записи
    // расхода аккаунта нет — только провайдер, и сравнение с ключом аккаунта («glm#2») дало
    // бы ложный ноль «расход не идёт». Для подписок Claude и провайдера с одним аккаунтом
    // поведение прежнее.
    private bool CanUseSpend(ProviderPlan plan) =>
        plan.Kind != ProviderPlanKinds.Provider
        || billing.PlanAccountCount(LlmProviderConfig.ProviderKeyOf(plan.Key)) <= 1;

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
        PlanStatus status, ProviderPlan plan, DateOnly today, PlanCycle? cycle,
        Dictionary<string, List<UsageSnapshot>>? usageBySub)
    {
        var snapshots = usageBySub is not null && usageBySub.TryGetValue(plan.Key, out var list)
            ? list
            : [];

        // Датированного цикла нет — нет и «оплаченного периода», по которому считается
        // средняя утилизация, и даты, за которой просрочка. Прогноз текущего окна —
        // отдельный показатель, он не зависит от оплаты и считается как есть.
        if (cycle is null)
            return status with {
                Verdict = PlanVerdicts.NoForecast,
                WindowForecast = WindowForecast.Build(snapshots, DateTime.UtcNow),
            };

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
            verdict = plan.AutoRenew != false ? PlanVerdicts.Overdue : PlanVerdicts.NotRenewed;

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

    // Матрица проверяется здесь (стор реестра и пула не знает): отказ — строка ошибки
    // наружу, без записи. Матрица — по модели, которая есть сейчас: правка модели в плане
    // не несёт, её несёт запись настройки. Новый план без выбора не заводится; несочетаемая
    // с моделью единица — отказ без автоконвертации. Версия настройки — не здесь: её
    // проверяет стор под своим замом вместе с записью (вердикт финала F2 §4) — отдельная
    // сверка перед вызовом стора оставила бы открытой гонку «сменили после сверки».
    public bool TryUpsert(ProviderPlan plan, DateTime? expectedUpdatedAt, DateTime? expectedModelVersion,
        out string? error) {
        error = null;
        if (plan is null || !ProviderPlanKinds.TryParse(plan.Kind, out var kind) || string.IsNullOrWhiteSpace(plan.Key)) {
            error = "plan_invalid";
            return false;
        }
        // Идентичность раньше матрицы: «Kind — не тариф» — инвариант без настройки и с
        // ней, и его текст наружу не должен меняться из-за выбранной модели (вердикт F1 §6).
        if (!plan.HasValidKindUnitPair()) {
            error = ProviderPlanStore.KindUnitPairError;
            return false;
        }
        // Ключ провайдерского плана — известный аккаунт (эпик 0aa4777c): «glm#9» без записи
        // в Accounts или выбывший провайдер — отказ до проверки модели, чтобы причина была
        // «ключ неизвестен», а не «модель не выбрана».
        if (kind == ProviderPlanKinds.Provider && billing.FindPlanAccount(plan.Key) is null) {
            error = ProviderBillingResolver.UnknownKeyError;
            return false;
        }
        var scope = billing.ResolvePlanScope(kind, plan.Key, store.Find(kind, plan.Key));
        if (kind == ProviderPlanKinds.Provider && scope.ModelVersion != expectedModelVersion) {
            error = ProviderBillingStore.ConflictError;
            return false;
        }
        // Новый план платного провайдера без выбора модели не заводится: дефолта нет,
        // «все кроме DeepSeek» тоже нет — только явный выбор админа.
        if (scope.RequiresModel) {
            error = ProviderBillingResolver.ReasonModelRequired;
            return false;
        }
        // Единица вне матрицы выбранной модели — отказ без автоконвертации: молча
        // переводить деньги в токены никто не вправе.
        if (!scope.AllowedUnits.Contains(plan.Unit)) {
            error = ProviderBillingResolver.ReasonUnitNotAllowed;
            return false;
        }
        // Слияние — режимное: стор получает модель, по которой пришла правка, и сохраняет
        // условия неактивного режима (M1 вердикта ревью Б2/Б3). Версия настройки — гейтом,
        // который стор зовёт под замом перед записью: она оценивает тот же снимок, по
        // которому пишется правка.
        return store.TryUpsert(plan, expectedUpdatedAt, out error, scope.Model,
            billing.PlanWriteGate(kind, plan.Key, expectedModelVersion));
    }

    // Версия — сквозная: контроллер принимает updatedAt из тела DELETE, стор проверяет её
    // под файловым замком (файла планов). Версия настройки — тем же гейтом под тем же
    // замом (вердикт F2 §4): удалить план с устаревшего экрана после смены модели — тот же
    // потерянный контекст, что и правка.
    public bool TryDelete(string kind, string key, DateTime? expectedUpdatedAt, DateTime? expectedModelVersion,
        out string? error) {
        return store.TryDelete(kind, key, expectedUpdatedAt, out error,
            billing.PlanWriteGate(kind, key, expectedModelVersion));
    }

    // Совпадение версии настройки: записи нет — версии нечего сверять (полный ответ резолвера
    // и так отдаёт RequiresModel/Reason); есть — обязана совпасть с той, что клиент видел.
    // Ответ — машинный код для стора/контроллера; сам вызов принадлежит гейту записи, а не
    // отдельной сверке «перед записью» (вердикт F2 §4).
    private string? ModelVersionError(string kind, string key, DateTime? expectedModelVersion) {
        var version = billing.ModelVersion(kind, key);
        return version is not null && version != expectedModelVersion
            ? ProviderBillingStore.ConflictError
            : null;
    }

    // «Оплачено — новый период»: measuredSpend и measuredQuotaAvg — фактический замер на
    // момент закрытия (тот же расчёт, что строит статус: расход по полному циклу, средняя
    // утилизация по снимкам), вердикт — текущий из статуса. Нечем измерить — null, не ноль.
    // (ok, ошибка) кортежем: async-метод не может иметь out-параметр (CS1988).
    public async Task<(bool Ok, string? Error)> TryClosePeriodAsync(
        string kind, string key, DateTime? expectedUpdatedAt, DateTime? expectedModelVersion, CancellationToken ct)
    {
        // Ранний отказ по версии настройки — до ожидания данных (тот же контекст, что у
        // PUT/DELETE): явно устаревший экран не должен оплачивать долгий снимок ради отказа.
        // Это не гарантия атомарности — ею становится гейт стора под вызовом TryClosePeriod.
        if (ModelVersionError(kind, key, expectedModelVersion) is string versionError)
            return (false, versionError);

        var snapshot = await GetSnapshotAsync(ct);
        var status = snapshot.Plans.FirstOrDefault(p =>
            string.Equals(p.Kind, kind, StringComparison.OrdinalIgnoreCase)
            && string.Equals(p.Key, key, StringComparison.OrdinalIgnoreCase));
        if (status is null)
            return (false, "plan_not_found");

        // …и ещё раз после ожидания: пока ждали баланс и расход, модель могли сменить.
        // Устаревший контекст отвечает конфликтом, а не текущим состоянием («закрыть
        // нельзя»): подтверждать оплату надо по тому срезу, который админ видел
        // (разрез d4041b9b §3). Это порядок отказов, а не гарантия атомарности —
        // гарантией становится гейт стора под записью (вердикт F2 §4).
        if (ModelVersionError(kind, key, expectedModelVersion) is string lateVersionError)
            return (false, lateVersionError);

        var plan = store.Find(kind, key);
        if (plan is null)
            return (false, "plan_not_found");
        // Закрыть можно только действующий датированный цикл подтверждённого состояния:
        // режим расхода и план «требует настройки» отказывают без списания и без сдвига.
        if (!billing.ResolvePlanScope(kind, key, plan).CanClosePeriod)
            return (false, CloseNotAllowedError);
        if (plan.NextPaymentDate is not DateOnly payDate || !ProviderPlanPeriods.TryParse(plan.Period, out _))
            return (false, ProviderPlanStore.NoCycleError);

        var cycle = PlanCycle.ForPeriod(payDate, plan.Period!, DateOnly.FromDateTime(DateTime.UtcNow));

        // Измеренный расход — только для provider-плана в денежных/единичных единицах и только
        // когда есть чем мерить (ридер Spend): за весь закрываемый цикл [Start, End), End —
        // дата оплаты. Нечем измерить — null, не ноль (строка «не измерено» честнее нуля).
        double? measuredSpend = null;
        if (plan.Kind == ProviderPlanKinds.Provider && plan.Unit != ProviderPlanUnits.Quota
            && spendReader is not null && CanUseSpend(plan))
            (measuredSpend, _, _) = SpendRate(spendReader, plan, cycle.Start, payDate);

        // MeasuredQuotaAvg — средняя утилизация из текущего статуса (тот же показатель, что
        // читает GET; для не-quota статуса AvgPct null по построению).
        // Версия настройки — гейтом внутри стора: пока сервис ждал баланс и мерил расход,
        // модель могли сменить, и стор проверяет её под своим замом по состоянию момента
        // записи — закрытие по устаревшему контексту не сдвигает дату и не пишет строки
        // истории (разрез d4041b9b §3, вердикт F2 §4).
        var ok = store.TryClosePeriod(kind, key, cycle.Start, measuredSpend, status.AvgPct,
            status.Verdict, expectedUpdatedAt, out var error,
            billing.PlanWriteGate(kind, key, expectedModelVersion));
        return (ok, error);
    }
}
