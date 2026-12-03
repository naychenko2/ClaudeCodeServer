using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Строка админского среза «модель оплаты провайдера». Безопасный DTO: ключи доступа (ApiKey,
// BalanceSecret, ConsoleCookie), URL (AnthropicBaseUrl/ApiBaseUrl/BalanceUrl) и ExtraEnv в
// ответ не попадают — их здесь нет по построению, а не по фильтру.
//
// model — null означает «выбор не сделан»: это не третий тариф и не дефолт. Для уже
// существующих планов отсутствие записи — прежний режим (их поведение держит Kind/Unit плана);
// новый план требует явного выбора (шаг Б2 читает это отсюда же).
// suggestion — предложение из машинной конфигурации, только для известных ненастроенных
// ключей; само ничего не записывает.
// updatedAt — версия записи (для PUT) или null, если записи нет.
public sealed record ProviderBillingRow(
    string Key,
    string DisplayName,
    bool Connected,
    string? Model,
    DateTime? UpdatedAt,
    string? Suggestion);

public sealed record ProviderBillingSlice(IReadOnlyList<ProviderBillingRow> Providers);

// Что резолвер отвечает о ПЛАНЕ: эффективная модель оплаты, круг единиц, возможность
// закрыть период и состояние подтверждения — с причиной. Это единственный источник этих
// значений: ни фронт, ни контроллер не выводят их из имени вида или наличия даты
// (разрез d4041b9b §2–3). Значений на диске здесь нет ни одного: всё выводится из
// записи настройки, реестра, пула и переданного плана.
public sealed record PlanScope(
    string Kind,
    string Key,
    // Эффективная модель оплаты; null — выбор не сделан. Для уже существующего плана это
    // прежний режим волны 1 (его держат Kind/Unit плана), для нового — RequiresModel.
    string? Model,
    DateTime? ModelVersion,
    bool RequiresModel,
    // Ключ живёт в своём источнике: provider — в реестре, subscription — в пуле (или
    // «claude» при пустом пуле). Выбывший ключ остаётся видимым, но без расчёта.
    bool KeyKnown,
    bool Connected,
    IReadOnlyList<string> AllowedUnits,
    // «Оплачено — новый период» разрешено только действующему датированному плану
    // подтверждённого состояния.
    bool CanClosePeriod,
    bool RequiresConfirmation,
    string? Reason);

// Одна точка модели оплаты провайдера (фича ba1509e6, волна 2): круг кандидатов, их
// состояние и запись выбора. Кандидат — провайдер РЕЕСТРА (LlmProviders), которого не
// исключают общие предикаты бесплатности: локальный (IsLocal) и «freellm*»
// (SpendSources.IsFreeProviderKey) — ровно тот же круг, что у кандидатов планов
// (ProviderPlanService.BuildCandidates) без фильтра по Enabled: известный провайдер без
// ключа доступа остаётся в списке как «Не подключён» (Connected=false) — модель оплаты
// можно выбрать заранее, план и баланс станут доступны после подключения.
//
// Аккаунты пула Claude в реестре не живут (их держит ClaudeSubscriptionPool), поэтому в
// этот список не входят по построению: их окна квоты и прежний редактор плана подписки —
// прежний путь. Ключей, которых нет в реестре, список не создаёт — в том числе для
// сохранённой записи: удалённый из каталога провайдер остаётся на диске, но не в срезе.
//
// Предложение — явный список из необязательной машинной конфигурации
// (ProviderBilling:Preview, appsettings.Local.json): он нигде не зашит в продукт, не
// пишется на GET и при старте и не меняет боевой конфиг. Работает только как подсказка
// для известных ключей без записи; подтверждает и пишет по ключу админ (К1).
public sealed class ProviderBillingResolver(
    ProviderBillingStore store,
    LlmProviderRegistry providers,
    // Пул нужен для матрицы аккаунтов: «quota» разрешена ровно живому ключу пула (или
    // штатному «claude» при пустом пуле) — не по имени вида плана.
    ClaudeSubscriptionPool pool,
    IConfiguration config,
    ILogger<ProviderBillingResolver>? log = null)
{
    // Секция машинного предложения (словарь ключ реестра → модель). Отдельная от
    // LlmProviders: её ключ внутри LlmProviders реестр принял бы провайдером.
    public const string PreviewSectionKey = "ProviderBilling:Preview";

    public const string UnknownKeyError = "billing_unknown_key";
    public const string NotApplicableError = "billing_not_applicable";

    // Причины состояния плана — машинные коды (текст человеку собирает фронт по Reason, как
    // по вердикту плана). Каждый означает, почему активной проекции нет до явного действия.
    public const string ReasonModelRequired = "billing_model_required";       // новый план: выбор не сделан
    public const string ReasonModelNotSelected = "billing_model_not_selected"; // существующий план: режим совместимости
    public const string ReasonKeyGone = "billing_key_gone";                   // ключ выбыл из реестра/пула
    public const string ReasonUnitNotAllowed = "billing_unit_not_allowed";     // единица вне матрицы модели
    public const string ReasonCycleIncomplete = "billing_cycle_incomplete";   // «Проверьте дату, сумму и лимит подписки»

    // Матрица «модель оплаты × единица» (разрез d4041b9b §2): подписка провайдера считается
    // деньгами, токенами или запросами (окна квоты — не свойство провайдера); режим расхода в
    // этой волне — только деньги. Без выбора — прежний круг волны 1: любые единицы, кроме
    // quota (квоту навязывал Kind, а не модель). Ключ — модель; для не-выбранной — "" .
    private static readonly Dictionary<string, string[]> UnitMatrix = new() {
        [ProviderBillingModels.Subscription] = [ProviderPlanUnits.Money, ProviderPlanUnits.Tokens, ProviderPlanUnits.Requests],
        [ProviderBillingModels.Usage] = [ProviderPlanUnits.Money],
        [""] = [ProviderPlanUnits.Money, ProviderPlanUnits.Tokens, ProviderPlanUnits.Requests],
    };

    // Общий предикат исключения: бесплатные провайдеры (свой движок, «freellm*») не платят —
    // модель оплаты им не выбирается. Не «по бренду» и не «по наличию плана»: только по
    // флагам конфига, которые уже держат эту семантику в Core.
    public static bool IsEligible(LlmProviderConfig p) =>
        !p.IsLocal && !SpendSources.IsFreeProviderKey(p.Key);

    /// <summary>
    /// Модель оплаты ключа: null — выбор не сделан. Для старых планов это прежний режим
    /// (он держится их Kind/Unit), для нового — «требуется выбор», а не дефолт.
    /// </summary>
    public string? ModelFor(string? key) => store.Find(key)?.Model;

    /// <summary>
    /// Живой ли это аккаунт Claude: точный ключ пула; при пустом пуле — штатный «claude»
    /// (его окна видны в usage именно под этим ключом). План выбывшего аккаунта ни к какому
    /// соседу не привязывается и не удаляется (разрез d4041b9b §2).
    /// </summary>
    public bool IsLiveClaudeKey(string? key) =>
        !string.IsNullOrWhiteSpace(key)
        && (pool.All.Any(s => KeyEquals(s.Key, key!))
            || (pool.All.Count == 0 && KeyEquals(key!, "claude")));

    private static bool KeyEquals(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Матрица и состояние одного плана: эффективная модель, разрешённые единицы,
    /// возможность закрыть период, нужен ли явный подтверждающий вызов. Ни записей, ни
    /// внешних запросов здесь нет; план передаётся вызывающим (null — плана ещё нет).
    /// </summary>
    public PlanScope ResolvePlanScope(string kind, string key, ProviderPlan? plan) {
        var isSubscription = ProviderPlanKinds.TryParse(kind, out var kindNorm)
            && kindNorm == ProviderPlanKinds.Subscription;

        var keyKnown = isSubscription ? IsLiveClaudeKey(key) : providers.GetByKey(key) is not null;
        var entry = isSubscription ? null : store.Find(key);
        var model = entry?.Model;
        var version = entry?.UpdatedAt;
        var requiresModel = !isSubscription && model is null && plan is null;

        // Круг единиц: для аккаунта Claude — только окна (деньгами аккаунт не измеряется,
        // а Kind=subscription — имя объекта, а не способ задать подписку провайдеру).
        // Для провайдера — строка матрицы по его модели; без модели — круг волны 1.
        string[] allowed;
        if (isSubscription)
            allowed = [ProviderPlanUnits.Quota];
        else
            allowed = UnitMatrix.TryGetValue(model ?? "", out var row) ? [.. row] : [.. UnitMatrix[""]];

        // Действующий платёжный цикл есть только там, где его требует модель оплаты. При
        // режиме «по расходу» сохранённые дата и период прежнего цикла хранятся, но циклом не
        // считаются: ни напоминания, ни закрытия периода к ним не применяется (разрез
        // d4041b9b §3). Без этого остаток старой даты открывал бы close-period и полосу.
        var hasCycle = model != ProviderBillingModels.Usage
            && plan?.HasCoherentCycle() == true && plan.NextPaymentDate is not null;
        var unitAllowed = plan is null || Array.IndexOf(allowed, plan.Unit) >= 0;
        // Дата и период — пара оплаченного цикла: без неё нет ни цикла, ни напоминания,
        // ни закрытия. Для режима расхода её и не должно быть.
        var cycleIncomplete = plan is not null && model == ProviderBillingModels.Subscription && !hasCycle;

        var reason = !keyKnown ? ReasonKeyGone
            : requiresModel ? ReasonModelRequired
            : !unitAllowed ? ReasonUnitNotAllowed
            : cycleIncomplete ? ReasonCycleIncomplete
            : model is null && plan is not null && !isSubscription ? ReasonModelNotSelected
            : null;

        var needsConfirmation = reason is not null && reason != ReasonModelNotSelected;
        return new PlanScope(
            kind, key, model, version, requiresModel, keyKnown,
            providers.GetByKey(key)?.Enabled ?? false,
            allowed, !needsConfirmation && hasCycle, needsConfirmation, reason);
    }

    /// <summary>
    /// Версия настройки по ключу — то, чем клиент подтверждает, что видит актуальное
    /// состояние (тот же оптимистический контракт, что у версии плана). Для аккаунтов
    /// Claude её нет вовсе: настройки оплаты у них не существует, окна — их собственный путь.
    /// </summary>
    public DateTime? ModelVersion(string kind, string? key) =>
        ProviderPlanKinds.TryParse(kind, out var kindNorm) && kindNorm == ProviderPlanKinds.Subscription
            ? null
            : store.Find(key)?.UpdatedAt;

    internal ProviderPlanStore.PlanWriteGate? PlanWriteGate(string kind, string key, DateTime? version) =>
        ProviderPlanKinds.TryParse(kind, out var normalized) && normalized == ProviderPlanKinds.Subscription
            ? null : persist => store.WritePlanAtVersion(key, version, persist);

    /// <summary>
    /// Админский срез: кандидаты по ключу, с их состоянием и предложениями. Ничего не
    /// записывает и никуда не ходит (внешних запросов у среза нет).
    /// </summary>
    public ProviderBillingSlice GetSlice()
    {
        var preview = ReadPreview();
        var rows = new List<ProviderBillingRow>();
        foreach (var p in providers.All)
        {
            if (!IsEligible(p)) continue;
            var stored = store.Find(p.Key);
            rows.Add(new ProviderBillingRow(
                p.Key,
                string.IsNullOrWhiteSpace(p.DisplayName) ? p.Key : p.DisplayName,
                // «Подключён» = провайдер живой: для не-локального это ключ доступа + базовый
                // URL (LlmProviderConfig.Enabled); без него выбор модели доступен, план и баланс — нет.
                p.Enabled,
                stored?.Model,
                stored?.UpdatedAt,
                // Предложение — только ненастроенному известному ключу: своя запись сильнее
                // подсказки, и переспрашивать админа незачем.
                stored is null && preview.TryGetValue(p.Key, out var suggestion) ? suggestion : null));
        }
        rows.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
        return new ProviderBillingSlice(rows);
    }

    /// <summary>
    /// Записать выбор по ключу. Валидация ключа — здесь (реестр — единственный источник
    /// того, что ключ «известен»): неизвестный — UnknownKeyError, исключённый общим
    /// предикатом — NotApplicableError; дальше — версия и запись стора (ConflictError).
    /// Ключ в запись идёт канонический из реестра: правка не приводит регистр.
    /// </summary>
    public bool TrySetModel(string? key, string? model, DateTime? expectedUpdatedAt, string? updatedBy,
        out string? error)
    {
        var provider = providers.GetByKey(key);
        if (provider is null) {
            error = UnknownKeyError;
            return false;
        }
        if (!IsEligible(provider)) {
            error = NotApplicableError;
            return false;
        }
        if (!ProviderBillingModels.TryParse(model, out var parsed)) {
            error = ProviderBillingStore.InvalidError;
            return false;
        }
        return store.TrySet(new ProviderBilling {
            Key = provider.Key,
            Model = parsed,
            UpdatedAt = DateTime.UtcNow,
            UpdatedBy = updatedBy,
        }, expectedUpdatedAt, out error);
    }

    // Машинное предложение читается явно и целиком из конфига: ключ нормализуется как в
    // реестре (lower), значение обязано пройти разбор модели — иначе строка конфиг-ошибка
    // и она не участвует (с WARN: молча съеденная опечатка в предложении выглядит как
    // «предложения нет»).
    private Dictionary<string, string> ReadPreview()
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var child in config.GetSection(PreviewSectionKey).GetChildren())
        {
            if (string.IsNullOrWhiteSpace(child.Key)) continue;
            if (!ProviderBillingModels.TryParse(child.Value, out var model)) {
                log?.LogWarning(
                    "модели оплаты провайдеров: предложение для {Key} пропущено — неизвестная модель «{Value}»",
                    child.Key, child.Value);
                continue;
            }
            result[child.Key.ToLowerInvariant()] = model;
        }
        return result;
    }
}
