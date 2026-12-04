namespace ClaudeHomeServer.Models;

// Значения ProviderPlan.Kind: план LLM-провайдера (ключ — LlmProviderConfig.Key из реестра)
// или подписки Claude (ключ — ключ аккаунта пула, никогда не схлопывается с «claude»).
// Строки на диске, не enum: неизвестное значение не должно ронять чтение файла (инвариант
// аддитивной схемы разреза bbe6f109 §2.8.8).
public static class ProviderPlanKinds
{
    public const string Provider = "provider";
    public const string Subscription = "subscription";

    // Толерантный разбор с провода: трим и регистр не важны, неизвестное значение — false
    // (запись пропускается, а не роняет стор).
    public static bool TryParse(string? value, out string kind)
    {
        kind = value?.Trim().ToLowerInvariant() switch
        {
            Provider => Provider,
            Subscription => Subscription,
            _ => "",
        };
        return kind.Length > 0;
    }
}

// Значения ProviderPlan.Unit — единица плана. Одна на план; единицы и валюты нигде не
// складываются (инвариант §2.8.2): money — деньги (валюту несёт Currency), tokens — токены,
// requests — счётчик запросов (единицы тарификации tts-подобных сервисов), quota — окна
// квоты подписки (денег к ним не применяются).
public static class ProviderPlanUnits
{
    public const string Money = "money";
    public const string Tokens = "tokens";
    public const string Requests = "requests";
    public const string Quota = "quota";

    public static bool TryParse(string? value, out string unit)
    {
        unit = value?.Trim().ToLowerInvariant() switch
        {
            Money => Money,
            Tokens => Tokens,
            Requests => Requests,
            Quota => Quota,
            _ => "",
        };
        return unit.Length > 0;
    }
}

// Значения ProviderPlan.Period — период цикла оплаты. Арифметика цикла — календарная
// (AddMonths/AddYears/AddDays), не «30 дней»: иначе февраль съезжает (§2.2).
public static class ProviderPlanPeriods
{
    public const string Week = "week";
    public const string Month = "month";
    public const string Year = "year";

    public static bool TryParse(string? value, out string period)
    {
        period = value?.Trim().ToLowerInvariant() switch
        {
            Week => Week,
            Month => Month,
            Year => Year,
            _ => "",
        };
        return period.Length > 0;
    }
}

// Закрытый период плана — строка истории, добавляется только явным действием админа
// («Оплачено — новый период»), автоматического закрытия нет: срок прошёл — это «просрочено»,
// а не факт оплаты (§2.2). Значения лимита/суммы — на момент закрытия: их позже уже не
// восстановить (расход пересчитывается из Spend, а значения плана и утилизация квоты — нет).
public sealed class ProviderClosedPeriod
{
    // Границы цикла: [Start, End), DateOnly без времени (§2.8.7)
    public DateOnly Start { get; init; }
    public DateOnly End { get; init; }
    public string Unit { get; init; } = "";
    public double? Limit { get; init; }
    public double? Amount { get; init; }
    // Измеренный расход за закрытый период в единицах плана (null — не измерен: spend-аналитика
    // была выключена или данных не было)
    public double? MeasuredSpend { get; init; }
    // Средняя пиковая утилизация недельного окна за закрытый период (только для unit=quota)
    public double? MeasuredQuotaAvg { get; init; }
    // Вердикт на момент закрытия — строка класса ("ok" и т.п., §3); набор классов считает
    // прогнозный сервис (шаг Б3), здесь значение только сохраняется
    public string? VerdictAtClose { get; init; }
}

// План провайдера или подписки: админская конфигурация о том, когда платим, сколько и какой
// лимит купили (разрез bbe6f109 §3). Одна запись на составной ключ (Kind, Key); план —
// серверный, не per-owner (ответ Андрея №4). Хранится в data/provider-plans.json (стор —
// в вертикали Llm, шаг Б3); на диске — camelCase через опции стора, по образцу usage.json.
// Модель здесь — доменная: Kind/Unit/Period прошли разбор ProviderPlan*.TryParse, даты —
// DateOnly без времени. Запись с неизвестным kind/unit/period в доменную модель не
// превращается (TryFromRecord ниже), но сам файл от неё не перестаёт читаться.
public sealed class ProviderPlan
{
    // Потолок истории на план: дальше строки ничего не стоят (§2.2). Срезает тот, кто
    // дописывает строку (стор/сервис), не сериализация.
    public const int MaxClosedPeriods = 24;

    public string Kind { get; init; } = "";
    // provider: ключ реестра LlmProviderConfig; subscription: ключ аккаунта пула
    public string Key { get; init; } = "";
    // Показываемое имя; пусто — брать из реестра/пула
    public string? DisplayName { get; init; }
    public string Unit { get; init; } = "";
    // Только для unit=money: "USD" (RUB зарезервирован, в v1 не используется)
    public string? Currency { get; init; }
    // Сколько платим за период
    public double Amount { get; init; }
    // Период цикла оплаты; null — цикла нет вовсе (модель оплаты «по расходу»: там нет ни
    // периода, ни даты оплаты, ни суммы). Пустая строка на диске — не «нет периода», а
    // неразборчивое значение: такая запись не превращается в план (аддитивная схема).
    public string? Period { get; init; }
    // Дата следующей оплаты; двигает её только явный admin-POST close-period — сервер никогда
    // не сдвигает дату сам (§2.8.6). null — даты нет (режим расхода: напоминание и close-period
    // к такой строке не применяются).
    public DateOnly? NextPaymentDate { get; init; }
    // Лимит за период в единицах плана; null — не задан (тогда вердикт «прогноз недоступен»).
    // Это условие режима «по подписке» (и прежнего режима совместимости): режима расхода здесь
    // нет — он в UsageLimit (вердикт F2 §2).
    public double? Limit { get; init; }
    // Лимит режима «по расходу»: «лимит минус расход с даты начала». Отдельное поле от лимита
    // за периода: одна запись на оба режима делала бы правку расхода правкой условия подписки
    // (лимит 500 → 80 в расходе → обратно в подписку 80 вместо 500) и переносила бы число в
    // новую шкалу при смене единицы. Дату ведёт LimitStartDate.
    public double? UsageLimit { get; init; }
    // Дата начала отсчёта лимита — только для режима «по расходу»: «лимит минус расход с
    // явно указанной даты начала». Это НЕ дата пополнения и не дата оплаты: планового
    // пополнения и его напоминания здесь нет (разрез d4041b9b §2). Дата одна на UsageLimit.
    public DateOnly? LimitStartDate { get; init; }
    // Ручной остаток; только когда провайдер не отдаёт баланс (§2.3, приоритет остатка:
    // баланс > ручной > расчётный, без усреднений)
    public double? Remaining { get; init; }
    // Дата, на которую остаток указан; старше 30 дней — показывается с пометкой
    public DateOnly? RemainingAsOf { get; init; }
    // null — «автопродления не заявляли» (дефолта в модели нет: отсутствие значения и
    // есть отсутствие поля). Значение решает слияние стора (для нового плана — true, как
    // прежде); на диске всегда есть (FromPlan дописывает дефолт), и явный false сохраняется.
    public bool? AutoRenew { get; init; }
    // Момент последней правки (UTC) и кто правил — для прозрачности админской записи
    public DateTime UpdatedAt { get; init; }
    public string? UpdatedBy { get; init; }
    // Закрытые периоды, новые в конце; не более MaxClosedPeriods
    public IReadOnlyList<ProviderClosedPeriod>? ClosedPeriods { get; init; }

    // Проверка, что экземпляр пришёл из доменной сборки (константы прошли TryParse), а не
    // собран кто-то сбоку с произвольными строками. Период здесь может отсутствовать (null —
    // цикла нет, режим «по расходу»); отсутствующий — не «неизвестный»: пустая строка или
    // неразборчивое значение по-прежнему не проходят.
    public bool HasValidKindUnitPeriod() =>
        ProviderPlanKinds.TryParse(Kind, out _)
        && ProviderPlanUnits.TryParse(Unit, out _)
        && (Period is null || ProviderPlanPeriods.TryParse(Period, out _));

    // Дата и период — пара оплаченного цикла: либо оба, либо ни одного. Половина пары — не
    // «цикла нет», а неполный набор: она не даёт ни цикла, ни напоминания, ни закрытия.
    public bool HasCoherentCycle() => NextPaymentDate is null == Period is null;

    // Вид плана и единица — совместимая пара (вердикт F1 §6): план провайдера не бывает
    // квотой (окна квоты — свойство подписки, у провайдера окно — шкала % в балансе, не unit
    // плана), план подписки не бывает денежным (подписку оплачивают деньгами, а план измеряет
    // её утилизацией окон). Несовместная пара не имеет режима: прогноз по unit молча считал
    // бы не то, что записано, — поэтому пара отвергается на входе, а не выбирается на чтении.
    public bool HasValidKindUnitPair() {
        if (!ProviderPlanKinds.TryParse(Kind, out var kind) || !ProviderPlanUnits.TryParse(Unit, out var unit))
            return false;
        return kind == ProviderPlanKinds.Provider
            ? unit != ProviderPlanUnits.Quota
            : unit != ProviderPlanUnits.Money;
    }

    // Валюта плана — только USD (v1): темп измеряется в USD (Spend/balance), и денежный
    // план в другой валюте смешивал бы единицы. Для не-money валюта не нужна вовсе;
    // money без валюты — можно (прогноз по ручному остатку валивается), чужая валюта — нет.
    public bool HasValidCurrency() =>
        Unit != ProviderPlanUnits.Money
        || string.IsNullOrWhiteSpace(Currency)
        || string.Equals(Currency, "USD", StringComparison.OrdinalIgnoreCase);

    // Толерантное превращение записи с диска в доменную модель: unknown kind/unit/period —
    // false (стор пропускает такую запись с WARN, остальные читаются). Отсутствие периода и
    // отсутствие даты — законотворное состояние «цикла нет» (режим расхода), а не битая
    // запись: пустая строка или неразборчивое значение по-прежнему не превращаются в план.
    public static bool TryFromRecord(ProviderPlanRecord record, out ProviderPlan plan)
    {
        plan = null!;
        if (record is null) return false;
        if (!ProviderPlanKinds.TryParse(record.Kind, out var kind)) return false;
        if (!ProviderPlanUnits.TryParse(record.Unit, out var unit)) return false;
        if (record.Period is not null && !ProviderPlanPeriods.TryParse(record.Period, out _)) return false;
        // Прежняя форма (до разделения условий режимов) писала лимит режима расхода в общее
        // поле. У записи без цикла нет периода, чьим лимитом она могла бы быть, — её лимит и
        // есть лимит расхода: старое поле читается новым, файл при этом не переписывается.
        var legacyUsageLimit = record.Period is null && record.NextPaymentDate is null
            && record.UsageLimit is null && record.Limit is double;
        plan = new ProviderPlan {
            Kind = kind,
            Key = record.Key ?? "",
            DisplayName = record.DisplayName,
            Unit = unit,
            Currency = record.Currency,
            Amount = record.Amount,
            Period = record.Period,
            NextPaymentDate = record.NextPaymentDate,
            Limit = legacyUsageLimit ? null : record.Limit,
            UsageLimit = legacyUsageLimit ? record.Limit : record.UsageLimit,
            LimitStartDate = record.LimitStartDate,
            Remaining = record.Remaining,
            RemainingAsOf = record.RemainingAsOf,
            AutoRenew = record.AutoRenew ?? true,
            UpdatedAt = record.UpdatedAt,
            UpdatedBy = record.UpdatedBy,
            ClosedPeriods = record.ClosedPeriods is { Count: > 0 } periods
                ? [.. periods]
                : [],
        };
        return true;
    }
}

// JSON-форма плана (то, что лежит в data/provider-plans.json): поля ровно разреза §3.
// Kind/Unit/Period здесь — сырые строки как на диске: доменную форму даёт ProviderPlan
// через TryFromRecord. AutoRenew здесь nullable: отсутствующее поле читается как true
// (значение по умолчанию), а явный false сохраняется.
public sealed class ProviderPlanRecord
{
    public string? Kind { get; init; }
    public string? Key { get; init; }
    public string? DisplayName { get; init; }
    public string? Unit { get; init; }
    public string? Currency { get; init; }
    public double Amount { get; init; }
    public string? Period { get; init; }
    public DateOnly? NextPaymentDate { get; init; }
    // Лимит за период (условие режима «по подписке»)
    public double? Limit { get; init; }
    // Лимит режима «по расходу»; null — не задан. Прежние записи без цикла держали его в
    // limit — TryFromRecord читает его оттуда (вердикт F2 §2)
    public double? UsageLimit { get; init; }
    // Дата начала отсчёта лимита (режим «по расходу»); null — не задана
    public DateOnly? LimitStartDate { get; init; }
    public double? Remaining { get; init; }
    public DateOnly? RemainingAsOf { get; init; }
    public bool? AutoRenew { get; init; }
    public DateTime UpdatedAt { get; init; }
    public string? UpdatedBy { get; init; }
    public List<ProviderClosedPeriod>? ClosedPeriods { get; init; }

    public static ProviderPlanRecord FromPlan(ProviderPlan plan)
    {
        return new ProviderPlanRecord {
            Kind = plan.Kind,
            Key = plan.Key,
            DisplayName = plan.DisplayName,
            Unit = plan.Unit,
            Currency = plan.Currency,
            Amount = plan.Amount,
            Period = plan.Period,
            NextPaymentDate = plan.NextPaymentDate,
            Limit = plan.Limit,
            UsageLimit = plan.UsageLimit,
            LimitStartDate = plan.LimitStartDate,
            Remaining = plan.Remaining,
            RemainingAsOf = plan.RemainingAsOf,
            // На диске значение всегда есть: несказанное дописывается дефолтом (с той же
            // семантикой, что у чтения), явный false сохраняется.
            AutoRenew = plan.AutoRenew ?? true,
            UpdatedAt = plan.UpdatedAt,
            UpdatedBy = plan.UpdatedBy,
            ClosedPeriods = plan.ClosedPeriods is { Count: > 0 } periods
                ? [.. periods]
                : [],
        };
    }
}
