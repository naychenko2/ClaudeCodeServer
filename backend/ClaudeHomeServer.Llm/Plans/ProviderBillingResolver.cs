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
// ProviderKey/AccountLabel — аддитивные поля фичи «Оплата по аккаунту» (эпик 0aa4777c):
// ключ провайдера реестра и подпись аккаунта (та же, что у EffectiveAccounts).
public sealed record ProviderBillingRow(
    string Key,
    string DisplayName,
    bool Connected,
    string? Model,
    DateTime? UpdatedAt,
    string? Suggestion,
    string ProviderKey,
    string AccountLabel);

// Один аккаунт провайдера, по которому могут жить план и настройка оплаты: основной
// (Key = ключ провайдера — прежние записи читаются как есть) и каждый объявленный
// Accounts («provider#id», в том числе на паузе). HasCredentials — у аккаунта есть ключ
// доступа и он не на паузе: без него выбор модели доступен, план и баланс — нет.
public sealed record PlanAccount(string Key, string ProviderKey, string Label, bool HasCredentials);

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
    // Ключ живёт в своём источнике: provider — среди аккаунтов провайдеров реестра
    // (основной = ключ провайдера, остальные provider#id), subscription — в пуле (или
    // «claude» при пустом пуле). Выбывший ключ остаётся видимым, но без расчёта.
    bool KeyKnown,
    bool Connected,
    IReadOnlyList<string> AllowedUnits,
    // «Оплачено — новый период» разрешено только действующему датированному плану
    // подтверждённого состояния.
    bool CanClosePeriod,
    bool RequiresConfirmation,
    string? Reason);

// Одна точка модели оплаты провайдера (фича ba1509e6, волна 2; аккаунты — эпик 0aa4777c):
// круг кандидатов, их состояние и запись выбора. Кандидат — АККАУНТ провайдера реестра
// (LlmProviders): основной (ключ = ключ провайдера) и каждый объявленный Accounts
// («provider#id», в том числе на паузе). Провайдеры не исключаются общими предикатами
// бесплатности: локальный (IsLocal) и «freellm*» (SpendSources.IsFreeProviderKey) — ровно
// тот же круг, что у кандидатов планов (ProviderPlanService.BuildCandidates) без фильтра
// по Enabled: известный провайдер без ключа доступа остаётся в списке как «Не подключён»
// (Connected=false) — модель оплаты можно выбрать заранее, план и баланс станут доступны
// после подключения.
//
// План и настройка ключуются АККАУНТОМ (PlanAccounts — единственная точка «по каким
// аккаунтам бывают план и настройка»): прежние записи под ключом провайдера читаются как
// основной аккаунт и не переезжают. Аккаунты пула Claude в реестре не живут (их держит
// ClaudeSubscriptionPool), поэтому в этот список не входят по построению: их окна квоты
// и прежний редактор плана подписки — прежний путь. Ключей, которых нет среди аккаунтов
// провайдеров реестра, список не создаёт — в том числе для сохранённой записи: удалённый
// из каталога провайдер остаётся на диске, но не в срезе.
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
    /// По каким аккаунтам у провайдера бывают план и настройка оплаты — единственная точка
    /// этого списка (эпик 0aa4777c). Первым ВСЕГДА идёт основной аккаунт (ключ = ключ
    /// провайдера), даже если у провайдера нет ApiKey (провайдер настроен только Accounts):
    /// иначе старые планы под ключом провайдера уехали бы в billing_key_gone. Затем каждый
    /// объявленный Accounts с непустым Id — ВКЛЮЧАЯ Enabled=false: пауза аккаунта не должна
    /// превращать его план в «ключ выбыл», у него просто нет ключа доступа (HasCredentials=false).
    /// Подписи — те же, что у LlmProviderConfig.EffectiveAccounts (он отключённые выкидывает,
    /// поэтому для планов не используется).
    /// </summary>
    public IReadOnlyList<PlanAccount> PlanAccounts(LlmProviderConfig p)
    {
        var providerLabel = string.IsNullOrWhiteSpace(p.DisplayName) ? p.Key : p.DisplayName;
        var list = new List<PlanAccount> {
            new(p.Key, p.Key, providerLabel, !string.IsNullOrWhiteSpace(p.ApiKey)),
        };
        foreach (var a in p.Accounts) {
            if (string.IsNullOrWhiteSpace(a.Id)) continue;
            var id = a.Id.Trim();
            list.Add(new PlanAccount(
                $"{p.Key}{LlmProviderConfig.AccountSeparator}{id}", p.Key,
                string.IsNullOrWhiteSpace(a.DisplayName) ? $"{providerLabel} · {id}" : a.DisplayName,
                a.Enabled && !string.IsNullOrWhiteSpace(a.ApiKey)));
        }
        return list;
    }

    /// <summary>
    /// Аккаунт по ключу плана/настройки: провайдер резолвится через ProviderKeyOf
    /// («glm#2» → «glm»), сравнение без учёта регистра — как у прежнего GetByKey. Ключ,
    /// которого нет среди аккаунтов провайдера реестра (в том числе «glm#9» без записи в
    /// Accounts), — null: ключ выбыл.
    /// </summary>
    public PlanAccount? FindPlanAccount(string? key)
    {
        if (string.IsNullOrWhiteSpace(key)) return null;
        var provider = providers.GetByKey(LlmProviderConfig.ProviderKeyOf(key));
        return provider is null
            ? null
            : PlanAccounts(provider).FirstOrDefault(a => KeyEquals(a.Key, key));
    }

    /// <summary>Сколько аккаунтов плановых у провайдера (основной + объявленные Accounts).</summary>
    public int PlanAccountCount(string providerKey) =>
        providers.GetByKey(providerKey) is { } p ? PlanAccounts(p).Count : 0;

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

        // Ключ плана провайдера — аккаунт (основной = ключ провайдера, остальные provider#id):
        // неизвестен аккаунт (провайдер выбыл из реестра или аккаунт из Accounts) — ключ выбыл.
        var account = isSubscription ? null : FindPlanAccount(key);
        var keyKnown = isSubscription ? IsLiveClaudeKey(key) : account is not null;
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
        // «Подключён» = провайдер живой (Enabled: ключ доступа + базовый URL) И у аккаунта
        // есть ключ доступа: аккаунт на паузе остаётся известным, но не подключённым.
        var connected = account is not null
            && providers.GetByKey(account.ProviderKey)?.Enabled == true
            && account.HasCredentials;
        return new PlanScope(
            kind, key, model, version, requiresModel, keyKnown,
            connected,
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
    /// Админский срез: строка на КАЖДЫЙ аккаунт подходящего провайдера, с его состоянием и
    /// предложениями. Ничего не записывает и никуда не ходит (внешних запросов у среза нет).
    /// Строка основного аккаунта имеет тот же Key, что раньше строка провайдера: ни одна
    /// существующая строка среза не исчезает (инвариант эпик 0aa4777c).
    /// </summary>
    public ProviderBillingSlice GetSlice()
    {
        var preview = ReadPreview();
        var rows = new List<ProviderBillingRow>();
        foreach (var p in providers.All)
        {
            if (!IsEligible(p)) continue;
            foreach (var a in PlanAccounts(p)) {
                var stored = store.Find(a.Key);
                rows.Add(new ProviderBillingRow(
                    a.Key,
                    a.Label,
                    // «Подключён» = провайдер живой (ключ доступа + базовый URL,
                    // LlmProviderConfig.Enabled) И у аккаунта есть ключ доступа: без него
                    // выбор модели доступен, план и баланс — нет.
                    p.Enabled && a.HasCredentials,
                    stored?.Model,
                    stored?.UpdatedAt,
                    // Предложение — только ненастроенному ОСНОВНОМУ аккаунту: превью
                    // ключуется провайдером, а своя запись сильнее подсказки.
                    stored is null && a.Key == p.Key
                        && preview.TryGetValue(a.Key, out var suggestion) ? suggestion : null,
                    p.Key,
                    a.Label));
            }
        }
        rows.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
        return new ProviderBillingSlice(rows);
    }

    /// <summary>
    /// Записать выбор по ключу аккаунта. Валидация ключа — здесь (FindPlanAccount: реестр —
    /// единственный источник того, что ключ «известен»): неизвестный аккаунт —
    /// UnknownKeyError, исключённый общим предикатом — NotApplicableError; дальше — версия
    /// и запись стора (ConflictError). Ключ в запись идёт канонический ключ аккаунта
    /// (регистр из реестра): правка не приводит регистр.
    /// </summary>
    public bool TrySetModel(string? key, string? model, DateTime? expectedUpdatedAt, string? updatedBy,
        out string? error)
    {
        var account = FindPlanAccount(key);
        if (account is null) {
            error = UnknownKeyError;
            return false;
        }
        if (providers.GetByKey(account.ProviderKey) is not { } provider || !IsEligible(provider)) {
            error = NotApplicableError;
            return false;
        }
        if (!ProviderBillingModels.TryParse(model, out var parsed)) {
            error = ProviderBillingStore.InvalidError;
            return false;
        }
        return store.TrySet(new ProviderBilling {
            Key = account.Key,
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
