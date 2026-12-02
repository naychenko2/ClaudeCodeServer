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
// Запись — под файловым замком по пути (образец SubsystemUsageStore.FileGates): под ним же
// идёт read-modify-write close-period, поэтому два одновременных действия над одним планом
// сериализуются целиком, а не только перенос файла.
//
// Оптимистическая конкуренция PUT: клиент приносит updatedAt своей правки; расхождение с
// хранимым — "plan_conflict", файл не меняется (никто не теряет правку молча).
public sealed class ProviderPlanStore
{
    public const string ConflictError = "plan_conflict";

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

    private static string GateKey(string kind, string key) => $"{kind}\n{key}";

    // Создать или заменить план. expectedUpdatedAt (PUT) — оптимистическая конкуренция:
    // не совпадает с хранимым — ConflictError, файл не меняется. Новый план (expected null)
    // при уже существующем ключе не перезаписывает чужую правку вслепую: тоже ConflictError.
    public bool TryUpsert(ProviderPlan plan, DateTime? expectedUpdatedAt, out string? error)
    {
        error = null;
        if (plan is null || !plan.HasValidKindUnitPeriod() || string.IsNullOrWhiteSpace(plan.Key)) {
            error = "plan_invalid";
            return false;
        }
        var gate = FileGates.GetOrAdd(GateKey(plan.Kind, plan.Key), static _ => new SemaphoreSlim(1, 1));
        gate.Wait();
        try {
            var prev = _plans;
            var existing = prev.FirstOrDefault(p => KeyEquals(p.Kind, plan.Kind) && KeyEquals(p.Key, plan.Key));
            if (expectedUpdatedAt is not null && existing?.UpdatedAt != expectedUpdatedAt) {
                error = ConflictError;
                return false;
            }
            if (expectedUpdatedAt is null && existing is not null) {
                error = ConflictError;
                return false;
            }
            var next = existing is null
                ? [.. prev, plan]
                : prev.ConvertAll(p => ReferenceEquals(p, existing) ? plan : p);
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

    // Явное действие админа «Оплачено — новый период» (close-period): read-modify-write под
    // тем же замком — строка закрытого периода + сдвиг даты оплаты на период (сервер сам дату
    // не двигает, §2.8.6 — этот сдвиг и есть явное действие). История — потолок MaxClosedPeriods,
    // старая строка уходит. Значения лимита/суммы/утилизации — на момент закрытия: их позже
    // не восстановить.
    public bool TryClosePeriod(
        string kind, string key, DateOnly periodStart, double? measuredSpend, double? measuredQuotaAvg,
        string? verdictAtClose, DateTime? expectedUpdatedAt, out string? error)
    {
        error = null;
        var gate = FileGates.GetOrAdd(GateKey(kind, key), static _ => new SemaphoreSlim(1, 1));
        gate.Wait();
        try {
            var prev = _plans;
            var existing = prev.FirstOrDefault(p => KeyEquals(p.Kind, kind) && KeyEquals(p.Key, key));
            if (existing is null) {
                error = "plan_not_found";
                return false;
            }
            if (expectedUpdatedAt is not null && existing.UpdatedAt != expectedUpdatedAt) {
                error = ConflictError;
                return false;
            }
            var closed = new List<ProviderClosedPeriod>(existing.ClosedPeriods ?? []) {
                new() {
                    Start = periodStart,
                    End = existing.NextPaymentDate,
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
                NextPaymentDate = PlanCycle.NextPeriod(existing.NextPaymentDate, existing.Period),
                Limit = existing.Limit,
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
    public bool TryDelete(string kind, string key, out string? error)
    {
        error = null;
        var gate = FileGates.GetOrAdd(GateKey(kind, key), static _ => new SemaphoreSlim(1, 1));
        gate.Wait();
        try {
            var prev = _plans;
            var existing = prev.FirstOrDefault(p => KeyEquals(p.Kind, kind) && KeyEquals(p.Key, key));
            if (existing is null) {
                error = "plan_not_found";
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

    private void Load()
    {
        var records = JsonFileStore.Load<List<ProviderPlanRecord>>(_storePath, _opts, _log);
        if (records is null) return;
        var plans = new List<ProviderPlan>(records.Count);
        foreach (var r in records) {
            // Неизвестный kind/unit/period не роняет чтение файла: запись пропускается с WARN,
            // остальные читаются (инвариант аддитивной схемы).
            if (ProviderPlan.TryFromRecord(r, out var plan)) plans.Add(plan);
            else _log?.LogWarning("планы провайдеров: запись с неизвестным kind/unit/period пропущена (key={Key})", r.Key);
        }
        _plans = plans;
    }
}
