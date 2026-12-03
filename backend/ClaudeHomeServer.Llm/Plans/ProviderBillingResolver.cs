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
    IConfiguration config,
    ILogger<ProviderBillingResolver>? log = null)
{
    // Секция машинного предложения (словарь ключ реестра → модель). Отдельная от
    // LlmProviders: её ключ внутри LlmProviders реестр принял бы провайдером.
    public const string PreviewSectionKey = "ProviderBilling:Preview";

    public const string UnknownKeyError = "billing_unknown_key";
    public const string NotApplicableError = "billing_not_applicable";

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
