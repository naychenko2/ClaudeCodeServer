using System.Text.Json;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Стор планов провайдеров и подписок: data/provider-plans.json (составной ключ (Kind, Key),
// одна запись на план; серверный, не per-owner — ответ Андрея №4).
//
// Чтение — через JsonFileStore (битая запись пропускается с WARN, файл остаётся). Снимок в
// памяти — неизменяемый список, при записи заменяется ЦЕЛИКОМ (образец LocalActionOverridesStore):
// читатели никогда не видят полумутированного состояния и не нуждаются в блокировке.
//
// Запись — под ОДНИМ файловым замком по пути файла (образец SubsystemUsageStore.FileGates):
// замок на весь provider-plans.json, а не на ключ плана — пишется весь снимок, и замок обязан
// покрывать ровно то, что перезаписывается. Под тем же замом читается и следующий снимок
// (read-modify-write): две параллельные правки разных планов сериализуются целиком, вторая
// не затирает первую молча.
//
// Оптимистическая конкуренция PUT: клиент приносит updatedAt своей правки; расхождение с
// хранимым — "plan_conflict", файл не меняется (никто не теряет правку молча).
public sealed class ProviderPlanStore
{
    public const string ConflictError = "plan_conflict";
    // Валюта плана вне разрешённой (не USD) — отказ записи: денежный план в другой валюте
    // смешивался бы с темпом в USD (Spend/balance).
    public const string CurrencyError = "currency_mismatch";
    // Несовместная пара вида и единицы (provider+quota, subscription+money) — отказ записи:
    // режима у такой пары нет, прогноз по unit молча считал бы не то, что записано (вердикт F1 §6).
    public const string KindUnitPairError =
        "Вид плана и единица несовместимы: план провайдера не бывает квотой, план подписки — денежным";
    // Закрытие периода у плана без действующего датированного цикла (режим расхода, неполный
    // набор) — отказ безопасным кодом, без списания и без сдвига даты (разрез d4041b9b §3).
    public const string NoCycleError = "plan_no_cycle";

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> FileGates =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly JsonSerializerOptions _opts = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private readonly string _storePath;
    private readonly ILogger<ProviderPlanStore>? _log;
    private volatile List<ProviderPlan> _plans = [];

    public ProviderPlanStore(IConfiguration config, ILogger<ProviderPlanStore>? log = null)
    {
        _log = log;
        // Путь — как у UsageService: каталог из DataPath + provider-plans.json.
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _storePath = Path.Combine(dataDir, "provider-plans.json");
        Load();
    }

    public IReadOnlyList<ProviderPlan> All => _plans;

    public ProviderPlan? Find(string kind, string key) =>
        _plans.FirstOrDefault(p => KeyEquals(p.Kind, kind) && KeyEquals(p.Key, key));

    private static bool KeyEquals(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    // Создать или заменить план. expectedUpdatedAt (PUT) — оптимистическая конкуренция:
    // не совпадает с хранимым — ConflictError, файл не меняется. Новый план (expected null)
    // при уже существующем ключе не перезаписывает чужую правку вслепую: тоже ConflictError.
    //
    // Замена — не слепая перезапись записи: под тем же замком поля правки сливаются с
    // хранимым. История закрытых периодов рождается только close-period и никогда не
    // приходит в теле PUT — она сохраняется сервером (финальный вердикт F1 §2). Ручной
    // остаток без значения — «не заявляли», а не «стерли»: прежнее ручное сохраняется, и
    // расчётный Limit − spent не может стать ручным через правку другой суммы (§2).
    //
    // Условия двух режимов живут в отдельных полях (вердикт F2 §2): лимит за периода —
    // условие режима «по подписке», лимит с датой начала — режима «по расходу». Одна запись на
    // оба режима делала бы правку расхода правкой условия подписки: 500 → 80 в расходе →
    // обратно в подписку 80 вместо 500. Режим правки решает, в какое поле идёт пришедший
    // лимит; хранимое другого поля при этом не трогается.
    //
    // Явное снятие условия — отдельное действие, а не отсутствие поля: его выражают
    // значения, которые ни одна форма не записывает (лимит 0, дата начала отсчёта epoch).
    // Пустое поле формы прислать их не может; отсутствие же поля (null) — «не сказали».
    // Смена единицы — третье, не второе: число в новую шкалу не переносится ни у лимита,
    // ни у остатка.
    public const double ClearLimit = 0;
    public static readonly DateOnly ClearLimitStartDate = DateOnly.MinValue;

    // activeModel — модель оплаты, по которой пришла правка («subscription» | «usage»,
    // null — режима не сказали): она решает, какой форме какой маркер снятия разрешает
    // принять (маркер чужой формы — случайный ноль в поле, а не действие админа).
    // Отсутствие поля сохраняется при любом режиме — условия неактивного режима молча
    // не теряются (вердикт ревью Б2/Б3, M1).
    //
    // modelGate — проверка версии настройки оплаты, если у ключа она есть (вердикт финала
    // F2 §4): вызывающий передаёт не результат сверки, а саму сверку — стор зовёт её под
    // этим же замком, что и запись. Отдельная сверка «перед записью» не закрывает гонку:
    // смена модели между сверкой вызывающего и входом в замок оставила бы запись по
    // устаревшему состоянию. Под замом вызывающий держит и версию плана: обе версии
    // оцениваются на одном состоянии.
    public bool TryUpsert(ProviderPlan plan, DateTime? expectedUpdatedAt, out string? error,
        string? activeModel = null, Func<string?>? modelGate = null)
    {
        error = null;
        if (plan is null || !plan.HasValidKindUnitPeriod() || string.IsNullOrWhiteSpace(plan.Key)) {
            error = "plan_invalid";
            return false;
        }
        // Дата и период — пара: половина пары не «цикла нет», а неполный набор (синтетической
        // даты или «периода по умолчанию» здесь быть не может).
        if (!plan.HasCoherentCycle()) {
            error = "plan_invalid";
            return false;
        }
        if (!plan.HasValidCurrency()) {
            error = CurrencyError;
            return false;
        }
        if (!plan.HasValidKindUnitPair()) {
            error = KindUnitPairError;
            return false;
        }
        var gate = FileGates.GetOrAdd(_storePath, static _ => new SemaphoreSlim(1, 1));
        gate.Wait();
        try {
            // Снимок читается под тем же замом, под которым пишется: параллельная правка
            // другого плана уже в нём — потеря правки невозможна при любом порядке гонки.
            var prev = ReadSnapshot();
            var existing = prev.FirstOrDefault(p => KeyEquals(p.Kind, plan.Kind) && KeyEquals(p.Key, plan.Key));
            if (expectedUpdatedAt is not null && existing?.UpdatedAt != expectedUpdatedAt) {
                error = ConflictError;
                return false;
            }
            if (expectedUpdatedAt is null && existing is not null) {
                error = ConflictError;
                return false;
            }
            // Версия настройки — под этим же замком, что и запись: отказ без записи, когда
            // контекст клиента устарел (тот же контракт, что у версии плана выше).
            if (modelGate?.Invoke() is string modelError) {
                error = modelError;
                return false;
            }
            // Слияние под замком: правка несёт только поля своего режима — всё остальное
            // берётся из хранимого. История закрытых периодов и несказанный ручной остаток
            // — как прежде; с волны 2 к ним относятся и условия НЕактивного режима: дата и
            // период оплаченного цикла, дата начала отсчёта лимита (разрез d4041b9b §3:
            // «при редактировании одного режима поля другого сохраняются под тем же ключом»).
            // Смена модели при этом ничего в план не пишет — её делает запись настройки.
            //
            // M1 вердикта ревью Б2/Б3: форма «по расходу» физически не несёт лимит за
            // период, дату/период/сумму цикла и автопродление; форма подписки не несёт дату
            // начала отсчёта. Пришедший null в любом поле — «не сказали»: хранимое
            // (в том числе условие неактивного режима) сохраняется всегда. Явное снятие —
            // маркер своего режима (0 / epoch), его принимает только правка того режима,
            // чья форма это поле несёт. Валюта в обеих формах только чтение: явного
            // «снять валюту» нет ни у одной правки.
            // Куда пришёл лимит правки — решает режим, по которому она пришла. Форма расхода
            // двух лимитов не различает и несёт «свой» в общее поле (контроллер знает только
            // limit): здесь он становится условием расхода; форма подписки пишет лимит за
            // периода. Хранимое другого поля не трогается ни в одну сторону: условия режимов
            // не делят одну запись — лимит подписки 500 переживает правку расхода с 80 и
            // дату начала (вердикт F2 §2).
            var incoming = activeModel == ProviderBillingModels.Usage && plan.Limit is not null
                ? WithSplitLimits(plan, limit: null, usageLimit: plan.Limit)
                : plan;
            var subscriptionForm = activeModel != ProviderBillingModels.Usage;
            var usageForm = activeModel != ProviderBillingModels.Subscription;
            var clearLimit = subscriptionForm && incoming.Limit == ClearLimit;
            var clearUsageLimit = usageForm && incoming.UsageLimit == ClearLimit;
            var clearLimitStart = usageForm && incoming.LimitStartDate == ClearLimitStartDate;
            // Единица решает совместимость числа: денежный «60» — не 60 токенов. Смена
            // Unit без нового значения — прежнее снимается (форма намеренно чистит
            // несовместные поля, PlanEditorDialog.changeUnit): «не заявляли» при той же
            // единице — одно, «сменили единицу» — другое (вердикт F2 §2).
            var sameUnit = existing is not null && plan.Unit == existing.Unit;
            var merged = existing is null ? incoming : new ProviderPlan {
                Kind = incoming.Kind,
                Key = incoming.Key,
                DisplayName = incoming.DisplayName,
                Unit = incoming.Unit,
                // Валюта — поле денежного цикла подписки, в форме только чтение: явного
                // «снять валюту» ни одна форма не выражает, и пришедший null — всегда «не
                // сказали» (правка расхода её не несёт вовсе): прежняя сохраняется (M1).
                Currency = incoming.Currency ?? existing.Currency,
                // Сумма — поле денежного цикла: в теле правки режима расхода её нет (0 —
                // «не заявляли»), и прежняя цена другого режима сохраняется. Обнулить её
                // правкой нельзя: нулевой цены оплаченного цикла не бывает.
                Amount = incoming.Amount > 0 ? incoming.Amount : existing.Amount,
                Period = incoming.Period ?? existing.Period,
                NextPaymentDate = incoming.NextPaymentDate ?? existing.NextPaymentDate,
                // Лимит за периода (условие режима подписки): отсутствие — не сказали
                // (сохраняется, M1); маркер 0 правки подписки — явное снятие.
                Limit = MergeCondition(existing.Limit, incoming.Limit, sameUnit, clearLimit),
                // Лимит расхода (своё поле): маркер 0 правки расхода — явное снятие своего
                // условия; правка подписки его не видит и не трогает.
                UsageLimit = MergeCondition(existing.UsageLimit, incoming.UsageLimit, sameUnit, clearUsageLimit),
                // Дата начала отсчёта: отсутствие — сохраняется; маркер epoch правки
                // расхода — явное снятие.
                LimitStartDate = clearLimitStart ? null : incoming.LimitStartDate ?? existing.LimitStartDate,
                Remaining = incoming.Remaining ?? (sameUnit ? existing.Remaining : null),
                RemainingAsOf = incoming.Remaining is not null
                    ? incoming.RemainingAsOf
                    : sameUnit ? existing.RemainingAsOf : null,
                // Автопродление: отсутствие — не сказали, прежнее решение админа
                // сохраняется (M1); явное значение правки подписки применяется.
                AutoRenew = incoming.AutoRenew ?? existing.AutoRenew,
                UpdatedAt = incoming.UpdatedAt,
                UpdatedBy = incoming.UpdatedBy,
                ClosedPeriods = existing.ClosedPeriods,
            };
            var next = existing is null
                ? [.. prev, merged]
                : prev.ConvertAll(p => ReferenceEquals(p, existing) ? merged : p);
            if (!Persist(next)) {
                error = "save_failed";
                return false;
            }
            _plans = next;
            return true;
        } finally {
            gate.Release();
        }
    }

    // Копия правки с другим распределением лимитов по полям режимов: все прочие поля —
    // как пришли. Нужна ровно для одного случая: правка режима расхода несёт свой лимит в
    // общем поле API (другого поля у запроса нет) — оно становится полем расхода.
    private static ProviderPlan WithSplitLimits(ProviderPlan p, double? limit, double? usageLimit) => new() {
        Kind = p.Kind,
        Key = p.Key,
        DisplayName = p.DisplayName,
        Unit = p.Unit,
        Currency = p.Currency,
        Amount = p.Amount,
        Period = p.Period,
        NextPaymentDate = p.NextPaymentDate,
        Limit = limit,
        UsageLimit = usageLimit,
        LimitStartDate = p.LimitStartDate,
        Remaining = p.Remaining,
        RemainingAsOf = p.RemainingAsOf,
        AutoRenew = p.AutoRenew,
        UpdatedAt = p.UpdatedAt,
        UpdatedBy = p.UpdatedBy,
        ClosedPeriods = p.ClosedPeriods,
    };

    // Одно числовое условие одного режима. Отсутствие правки — «не сказали»: хранимое живо.
    // Маркер снятия (0) — явное действие, и только правки того режима, чья форма несёт поле.
    // Смена единицы — число в новую шкалу не переносится: остаётся ровно то, что принесли
    // (ничего — снято). Три случая разные, и ни один не выводится из двух других
    // (вердикт F2 §2).
    private static double? MergeCondition(double? stored, double? incoming, bool sameUnit, bool clear) =>
        clear || !sameUnit ? incoming == ClearLimit ? null : incoming : incoming ?? stored;

    // Явное действие админа «Оплачено — новый период» (close-period): read-modify-write под
    // тем же замком — строка закрытого периода + сдвиг даты оплаты на период (сервер сам дату
    // не двигает, §2.8.6 — этот сдвиг и есть явное действие). История — потолок MaxClosedPeriods,
    // старая строка уходит. Значения лимита/суммы/утилизации — на момент закрытия: их позже
    // не восстановить.
    //
    // Версия обязательна: close — действие над конкретным состоянием плана. Без версии или
    // с устаревшей — ConflictError без записи: два подтверждения одного уведомления из
    // разных вкладок не сдвигают дату на два периода (финальный вердикт F1 §3).
    // modelGate — та же граница для версии настройки оплаты (вердикт F2 §4): закрытие
    // измеряет период по долгому снимку, и пока сервис ждал данные, модель могли сменить —
    // сверка здесь, под замом, видит состояние момента записи, а не момент до ожидания.
    public bool TryClosePeriod(
        string kind, string key, DateOnly periodStart, double? measuredSpend, double? measuredQuotaAvg,
        string? verdictAtClose, DateTime? expectedUpdatedAt, out string? error, Func<string?>? modelGate = null)
    {
        error = null;
        var gate = FileGates.GetOrAdd(_storePath, static _ => new SemaphoreSlim(1, 1));
        gate.Wait();
        try {
            var prev = ReadSnapshot();
            var existing = prev.FirstOrDefault(p => KeyEquals(p.Kind, kind) && KeyEquals(p.Key, key));
            if (existing is null) {
                error = "plan_not_found";
                return false;
            }
            if (expectedUpdatedAt is null || existing.UpdatedAt != expectedUpdatedAt) {
                error = ConflictError;
                return false;
            }
            if (modelGate?.Invoke() is string modelError) {
                error = modelError;
                return false;
            }
            // Закрыть можно только действующий датированный цикл: без даты и периода нет ни
            // периода, ни его конца — отказ без списания и без сдвига (разрез d4041b9b §3).
            if (existing.NextPaymentDate is not DateOnly end || !ProviderPlanPeriods.TryParse(existing.Period, out var period)) {
                error = NoCycleError;
                return false;
            }
            var closed = new List<ProviderClosedPeriod>(existing.ClosedPeriods ?? []) {
                new() {
                    Start = periodStart,
                    End = end,
                    Unit = existing.Unit,
                    Limit = existing.Limit,
                    Amount = existing.Amount,
                    MeasuredSpend = measuredSpend,
                    MeasuredQuotaAvg = measuredQuotaAvg,
                    VerdictAtClose = verdictAtClose,
                },
            };
            // Потолок 24 — срезает тот, кто дописывает строку (Model), не сериализация.
            if (closed.Count > ProviderPlan.MaxClosedPeriods)
                closed.RemoveRange(0, closed.Count - ProviderPlan.MaxClosedPeriods);
            var updated = new ProviderPlan {
                Kind = existing.Kind,
                Key = existing.Key,
                DisplayName = existing.DisplayName,
                Unit = existing.Unit,
                Currency = existing.Currency,
                Amount = existing.Amount,
                Period = existing.Period,
                NextPaymentDate = PlanCycle.NextPeriod(end, period),
                // Условия обоих режимов и история — как были: закрытие двигает только дату
                // оплаты и дописывает строку периода.
                Limit = existing.Limit,
                UsageLimit = existing.UsageLimit,
                LimitStartDate = existing.LimitStartDate,
                Remaining = existing.Remaining,
                RemainingAsOf = existing.RemainingAsOf,
                AutoRenew = existing.AutoRenew,
                UpdatedAt = DateTime.UtcNow,
                UpdatedBy = existing.UpdatedBy,
                ClosedPeriods = closed,
            };
            var next = prev.ConvertAll(p => ReferenceEquals(p, existing) ? updated : p);
            if (!Persist(next)) {
                error = "save_failed";
                return false;
            }
            _plans = next;
            return true;
        } finally {
            gate.Release();
        }
    }

    // Удаление плана (DELETE контроллера, шаг Б4): под тем же замком — «plan_not_found», если
    // плана нет; история закрытых периодов уходит вместе с планом (макет: «История закрытых
    // периодов этого плана тоже удалится»).
    //
    // Версия обязательна, как у close-period: удаление без версии или с устаревшей —
    // ConflictError без правки файла — иначе клиент с устаревшего экрана сносит более новый
    // план вместе с его историей (финальный вердикт F1 §3). modelGate — версия настройки
    // оплаты под тем же замом (вердикт F2 §4): смена модели после чужой сверки не должна
    // пропускать снос плана по устаревшему контексту.
    public bool TryDelete(string kind, string key, DateTime? expectedUpdatedAt, out string? error,
        Func<string?>? modelGate = null)
    {
        error = null;
        var gate = FileGates.GetOrAdd(_storePath, static _ => new SemaphoreSlim(1, 1));
        gate.Wait();
        try {
            var prev = ReadSnapshot();
            var existing = prev.FirstOrDefault(p => KeyEquals(p.Kind, kind) && KeyEquals(p.Key, key));
            if (existing is null) {
                error = "plan_not_found";
                return false;
            }
            if (expectedUpdatedAt is null || existing.UpdatedAt != expectedUpdatedAt) {
                error = ConflictError;
                return false;
            }
            if (modelGate?.Invoke() is string modelError) {
                error = modelError;
                return false;
            }
            var next = prev.Where(p => !ReferenceEquals(p, existing)).ToList();
            if (!Persist(next)) {
                error = "save_failed";
                return false;
            }
            _plans = next;
            return true;
        } finally {
            gate.Release();
        }
    }

    private bool Persist(List<ProviderPlan> snapshot)
    {
        try {
            JsonFileStore.Save(_storePath, snapshot.ConvertAll(ProviderPlanRecord.FromPlan), _opts);
            return true;
        } catch (Exception ex) {
            _log?.LogError(ex, "планы провайдеров: сохранение {Path} не удалось", _storePath);
            return false;
        }
    }

    private void Load() => _plans = ReadSnapshot();

    // Чтение снимка с диска — тот же разбор, что при старте. Вызывается под файловым замом
    // пути: read-modify-write строит следующий список из актуального содержимого файла,
    // а не из снимка, застывшего в памяти этого экземпляра.
    private List<ProviderPlan> ReadSnapshot()
    {
        var records = JsonFileStore.Load<List<ProviderPlanRecord>>(_storePath, _opts, _log);
        if (records is null) return [];
        var plans = new List<ProviderPlan>(records.Count);
        foreach (var r in records) {
            // Неизвестный kind/unit/period не роняет чтение файла: запись пропускается с WARN,
            // остальные читаются (инвариант аддитивной схемы).
            if (ProviderPlan.TryFromRecord(r, out var plan)) plans.Add(plan);
            else _log?.LogWarning("планы провайдеров: запись с неизвестным kind/unit/period пропущена (key={Key})", r.Key);
        }
        return plans;
    }
}
