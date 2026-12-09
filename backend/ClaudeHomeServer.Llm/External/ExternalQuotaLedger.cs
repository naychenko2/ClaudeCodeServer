using System.Text.Json;
using ClaudeHomeServer.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Llm.External;

// Леджер квоты внешнего фасада /ext/llm (фича «Локальная модель как внешний LLM-провайдер»,
// разрез a705a20b §2, §3): резерв и списание токенов по ключу площадки, суточный и месячный
// потолок (границы — Europe/Moscow), файлы data/external-llm/usage-YYYY-MM.json (13 месяцев).
//
// Порядок на запрос (разрез §2): ДО апстрима резерв оценки входа (байты тела / 4 + max_tokens)
// — не влезло, фасад отвечает 429; ПОСЛЕ ответа списание факта (usage движка либо оценка)
// с возвратом излишка резерва. Так параллельные запросы не перебегут лимит: проверка
// «влезает» и инкремент резерва неразрывны.
//
// Конкурентность: ОДИН замок на весь леджер. Карточка Ф5 требует «lock по ключу, не по
// экземпляру записи» — единый замок сильнее поключевого: проверка «влезает» + инкремент
// атомарны для всех ключей сразу, а сброс суток (00:00 МСК) и месяца (1-го) происходит
// внутри того же замка и не может разойтись с резервом. Замок по экземпляру записи не
// годился бы: состояние месяца заменяется целиком при загрузке.
//
// Диск: запись раз в PersistInterval и при Dispose (остановка хоста), атомарная
// (JsonFileStore: temp + fsync + File.Move). Сбой записи НЕ теряет счётчик в памяти
// (месяц остаётся dirty) и повторяется на следующем такте. Settle в окне записи не
// теряется: Dirty проверяется повторно после Save — месяц остаётся в _dirty и доедет
// на следующем такте. Устаревший ответ (резерв сделан до сброса суток, списание
// после) не уменьшает уже потраченное: Settle только прибавляет.
//
// Формат файла — контракт чтения ExternalKeyStore.GetUsage (ExternalKeyStore.cs:476):
// Keys → { monthTokens, days, estimatedTokens }. estimatedTokens — аддитивное поле
// (схема аддитивная): токены, списанные ОЦЕНКОЙ при обрыве потока (разрез §3, «≈» в UI);
// стор его не читает и не пишет.
public sealed class ExternalQuotaLedger : IDisposable
{
    /// <summary>Сколько месяцев расхода храним: файлы usage-YYYY-MM.json старше — удаляются.</summary>
    public const int MonthsRetained = 13;

    /// <summary>Как часто dirty-месяцы доезжают до диска в фоне.</summary>
    public static readonly TimeSpan DefaultPersistInterval = TimeSpan.FromSeconds(5);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    private readonly string _usageDir;
    private readonly ILogger<ExternalQuotaLedger>? _log;
    private readonly TimeProvider _time;
    private readonly Lock _lock = new();

    // Состояние по месяцам: ключ — «yyyy-MM» (граница месяца — 1-е, Europe/Moscow).
    private readonly Dictionary<string, MonthState> _months = new(StringComparer.Ordinal);

    // Резерв по ключам (в файл НЕ пишется: резерв живёт ровно столько, сколько запрос).
    private readonly Dictionary<string, long> _reserved = new(StringComparer.Ordinal);

    // Месяцы с несброшенными на диск изменениями: сбой записи оставляет их dirty —
    // повтор на следующем такте, счётчик в памяти при этом не теряется.
    private readonly HashSet<string> _dirty = new(StringComparer.Ordinal);

    private readonly CancellationTokenSource _cts = new();
    private readonly Task _persistLoop;

    public ExternalQuotaLedger(IConfiguration config,
        ILogger<ExternalQuotaLedger>? log = null,
        TimeProvider? time = null)
        : this(DataDirOf(config), log, time)
    {
    }

    // Отдельный конструктор по каталогу: юнит-тесты не поднимают конфигурацию
    // (тот же приём, что у ExternalKeyStore).
    public ExternalQuotaLedger(string dataDir, ILogger<ExternalQuotaLedger>? log = null,
        TimeProvider? time = null)
    {
        _log = log;
        _time = time ?? TimeProvider.System;
        _usageDir = Path.Combine(dataDir, ExternalKeyStore.DirName);
        Load();
        _persistLoop = Task.Run(PersistLoopAsync);
    }

    private static string DataDirOf(IConfiguration config) =>
        Path.GetDirectoryName(config["DataPath"]
            ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))!;

    // ─── Публичный контракт фасада ───────────────────────────────────────────────────

    /// <summary>
    /// Резерв до апстрима: проверка «влезает» и инкремент резерва под одним замком.
    /// Отказ — причина (сутки/месяц) и снапшоты ДО и ПОСЛЕ попытки (для заголовков
    /// x-ratelimit-*: на 429 наружу идёт After, на успехе — Before).
    /// </summary>
    public QuotaCheck TryReserve(string keyId, long tokens, long? dailyLimit, long? monthlyLimit)
    {
        lock (_lock)
        {
            var (day, month) = CurrentPeriod();
            var usage = KeyUsageFor(StateFor(month), keyId);
            var daySpent = usage.Days.GetValueOrDefault(day);
            var reserved = _reserved.GetValueOrDefault(keyId);
            var before = new QuotaSnapshot(daySpent, reserved, usage.MonthTokens, reserved);

            if (dailyLimit is { } dl && daySpent + reserved + tokens > dl)
                return new QuotaCheck(false, QuotaReason.Daily, before,
                    new QuotaSnapshot(daySpent, reserved, usage.MonthTokens, reserved));
            if (monthlyLimit is { } ml && usage.MonthTokens + reserved + tokens > ml)
                return new QuotaCheck(false, QuotaReason.Monthly, before,
                    new QuotaSnapshot(daySpent, reserved, usage.MonthTokens, reserved));

            _reserved[keyId] = reserved + tokens;
            var after = new QuotaSnapshot(daySpent, reserved + tokens, usage.MonthTokens, reserved + tokens);
            return new QuotaCheck(true, QuotaReason.None, before, after,
                new QuotaReservation(keyId, tokens, day, month));
        }
    }

    /// <summary>
    /// Списание факта после ответа: spent += fact, резерв возвращается. Только прибавляет —
    /// устаревший ответ (резерв до сброса суток, списание после) не уменьшает уже
    /// потраченное. Ноль не списывается никогда (разрез §3): оценка при обрыве обязана
    /// быть больше нуля, иначе квота обходится бесплатными обрывами.
    /// Снятие резерва одноразовое (TryRelease): повторный Settle/Cancel того же резерва —
    /// no-op, чужой резерв параллельного запроса не задевает.
    /// </summary>
    public void Settle(QuotaReservation? reservation, long actualTokens, bool estimated)
    {
        if (reservation is null || !reservation.TryRelease()) return;
        var amount = Math.Max(actualTokens, 1);
        lock (_lock)
        {
            var reserved = _reserved.GetValueOrDefault(reservation.KeyId);
            if (reserved > 0) _reserved[reservation.KeyId] = Math.Max(0, reserved - reservation.Tokens);
            var usage = KeyUsageFor(StateFor(reservation.Month), reservation.KeyId);
            usage.MonthTokens += amount;
            usage.Days[reservation.Day] = usage.Days.GetValueOrDefault(reservation.Day) + amount;
            if (estimated) usage.EstimatedTokens += amount;
            MarkDirty(reservation.Month);
        }
    }

    /// <summary>
    /// Снятие резерва без списания (апстрим не ответил, клиент отменил запрос): резерв
    /// возвращается. Одноразово (TryRelease): повторный вызов для того же резерва —
    /// no-op. _reserved общий по ключу, не по резерву: без одноразовости повторное
    /// снятие (например, Cancel в catch фасада после сбоя Settle) заденет резерв
    /// параллельного запроса того же ключа (дельта R-Ф5, п.2).
    /// </summary>
    public void Cancel(QuotaReservation? reservation)
    {
        if (reservation is null || !reservation.TryRelease()) return;
        lock (_lock)
        {
            var reserved = _reserved.GetValueOrDefault(reservation.KeyId);
            if (reserved > 0) _reserved[reservation.KeyId] = Math.Max(0, reserved - reservation.Tokens);
        }
    }

    /// <summary>Границы сброса квоты (Europe/Moscow) — для заголовков x-ratelimit-reset-*
    /// и Retry-After: ближайшие 00:00 МСК (сутки) и 1-е число (месяц).</summary>
    public (DateTimeOffset DayReset, DateTimeOffset MonthReset) ResetTimes()
    {
        var moscow = MoscowZone();
        var local = TimeZoneInfo.ConvertTime(_time.GetUtcNow(), moscow);
        var dayReset = local.Date.AddDays(1); // полночь следующих суток в МСК
        var monthReset = new DateOnly(local.Year, local.Month, 1)
            .AddMonths(1)
            .ToDateTime(TimeOnly.MinValue); // 1-е число следующего месяца в МСК
        return (new DateTimeOffset(dayReset, moscow.GetUtcOffset(dayReset)),
            new DateTimeOffset(monthReset, moscow.GetUtcOffset(monthReset)));
    }

    /// <summary>Синхронный сброс dirty-месяцев на диск: остановка хоста и тесты.
    /// Сбой записи гасится и логируется: счётчик в памяти остаётся dirty и повторится
    /// на следующем такте фона.</summary>
    public void Flush()
    {
        List<string> months;
        lock (_lock)
        {
            if (_dirty.Count == 0) return;
            months = [.. _dirty];
        }
        foreach (var month in months)
        {
            try
            {
                var path = PathFor(month);
                MonthState state;
                ExternalUsageFile file;
                lock (_lock)
                {
                    state = StateFor(month);
                    state.Dirty = false;
                    // Файл месяца: Keys — по ключам площадок (контракт ExternalKeyStore.cs:476),
                    // чужие месяцы в нём не ездят.
                    file = new ExternalUsageFile
                    {
                        Keys = state.Keys.ToDictionary(
                            kv => kv.Key,
                            kv => new ExternalUsageEntry
                            {
                                MonthTokens = kv.Value.MonthTokens,
                                Days = new Dictionary<string, long>(kv.Value.Days, StringComparer.Ordinal),
                                EstimatedTokens = kv.Value.EstimatedTokens,
                            }),
                    };
                }
                JsonFileStore.Save(path, file, JsonOpts);
                lock (_lock)
                {
                    // Повторная проверка после Save (гонка R-Ф5): Settle, пришедший за
                    // окно между сериализацией и концом записи, снова сделал месяц
                    // dirty — не снимаем его из _dirty, свежие данные доедут на
                    // следующем такте. Без проверки месяц вынут из _dirty со свежими
                    // данными вне файла.
                    if (!state.Dirty) _dirty.Remove(month);
                }
                PruneOldMonths(month);
            }
            catch (Exception ex)
            {
                // Сбой записи не теряет счётчик: месяц остаётся dirty, повтор на следующем такте.
                _log?.LogWarning(ex, "Не удалось записать расход месяца {Month} на диск", month);
            }
        }
    }

    // ─── Состояние ───────────────────────────────────────────────────────────────────

    private MonthState StateFor(string month)
    {
        if (!_months.TryGetValue(month, out var state))
        {
            state = new MonthState();
            _months[month] = state;
        }
        return state;
    }

    // Расход ключа внутри месяца: создаётся при первом резерве/списании ключа.
    private static KeyUsage KeyUsageFor(MonthState month, string keyId)
    {
        if (!month.Keys.TryGetValue(keyId, out var usage))
        {
            usage = new KeyUsage();
            month.Keys[keyId] = usage;
        }
        return usage;
    }

    private void MarkDirty(string month)
    {
        StateFor(month).Dirty = true;
        _dirty.Add(month);
    }

    // Текущий период квоты: сутки и месяц по Europe/Moscow (разрез §2). Сброс суток —
    // смена строки даты, сброс месяца — смена «yyyy-MM»: новых состояний не требуется,
    // spent старого дня/месяца просто остаётся в своих записях.
    private (string Day, string Month) CurrentPeriod()
    {
        var moscow = MoscowZone();
        var local = TimeZoneInfo.ConvertTime(_time.GetUtcNow(), moscow);
        var day = local.ToString("yyyy-MM-dd");
        return (day, day[..7]);
    }

    private TimeZoneInfo MoscowZone()
    {
        try
        {
            return TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");
        }
        catch (TimeZoneNotFoundException)
        {
            // Без tzdata (урезанные образы) граница периода сдвигается на полночь UTC —
            // тот же откат, что у ExternalKeyStore.CurrentMoscowDate.
            return TimeZoneInfo.Utc;
        }
    }

    private string PathFor(string month) =>
        Path.Combine(_usageDir, $"{ExternalKeyStore.UsageFilePrefix}{month}.json");

    // Храним 13 месяцев (разрез §6): файлы старше отсечки удаляются при каждой записи.
    private void PruneOldMonths(string justWritten)
    {
        var cutoff = MonthShift(justWritten, -(MonthsRetained - 1));
        foreach (var path in Directory.EnumerateFiles(_usageDir, $"{ExternalKeyStore.UsageFilePrefix}*.json"))
        {
            var name = Path.GetFileName(path);
            var month = name[ExternalKeyStore.UsageFilePrefix.Length..^".json".Length];
            if (month.Length == 7 && string.CompareOrdinal(month, cutoff) < 0)
            {
                try { File.Delete(path); }
                catch (Exception ex) { _log?.LogWarning(ex, "Не удалось удалить старый файл расхода {Path}", path); }
            }
        }
    }

    // Сдвиг месяца «yyyy-MM» на N месяцев (календарный, не «30 дней» — образец
    // ProviderPlan.cs:51-52).
    private static string MonthShift(string month, int delta)
    {
        var year = int.Parse(month[..4]);
        var monthNumber = int.Parse(month[5..]);
        var total = year * 12 + monthNumber - 1 + delta;
        return $"{total / 12:0000}-{total % 12 + 1:00}";
    }

    private void Load()
    {
        if (!Directory.Exists(_usageDir)) return;
        foreach (var path in Directory.EnumerateFiles(_usageDir, $"{ExternalKeyStore.UsageFilePrefix}*.json"))
        {
            var name = Path.GetFileName(path);
            var month = name[ExternalKeyStore.UsageFilePrefix.Length..^".json".Length];
            if (month.Length != 7) continue;
            try
            {
                var file = JsonFileStore.Load<ExternalUsageFile>(path, JsonOpts, _log);
                if (file?.Keys is null) continue;
                var state = StateFor(month);
                foreach (var (keyId, entry) in file.Keys)
                {
                    if (entry is null) continue;
                    var usage = KeyUsageFor(state, keyId);
                    usage.MonthTokens += entry.MonthTokens;
                    foreach (var (day, tokens) in entry.Days)
                        usage.Days[day] = tokens;
                    usage.EstimatedTokens += entry.EstimatedTokens;
                }
            }
            catch (Exception ex)
            {
                // Битый файл месяца — ноль по нему: фасад не встаёт, расход не подделывается.
                _log?.LogWarning(ex, "Не удалось прочитать {Path}, месяц начат с нуля", path);
            }
        }
    }

    // ─── Фон: запись раз в N секунд ──────────────────────────────────────────────────

    private async Task PersistLoopAsync()
    {
        try
        {
            while (!_cts.IsCancellationRequested)
            {
                await Task.Delay(DefaultPersistInterval, _cts.Token);
                Flush();
            }
        }
        catch (OperationCanceledException) { /* остановка хоста */ }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Фоновая запись расхода остановлена аварийно");
        }
    }

    public void Dispose()
    {
        _cts.Cancel();
        try { _persistLoop.Wait(TimeSpan.FromSeconds(2)); }
        catch (Exception ex) when (ex is AggregateException or TimeoutException) { }
        Flush();
        _cts.Dispose();
    }

    // Состояние месяца: записи по ключам площадок (Keys — тот же словарь, что в файле)
    // и флаг «изменён с момента последней сериализации»: Flush гасит его под замком
    // при сериализации и повторно проверяет после Save — Settle, пришедший за окно
    // записи, оставляет месяц в _dirty (иначе свежие данные остались бы вне файла
    // до следующего Settle этого же месяца).
    private sealed class MonthState
    {
        public bool Dirty;
        public readonly Dictionary<string, KeyUsage> Keys = new(StringComparer.Ordinal);
    }

    // Расход одного ключа в одном месяце: итог месяца, разбивка по суткам и оценка.
    private sealed class KeyUsage
    {
        public long MonthTokens;
        public long EstimatedTokens;
        public readonly Dictionary<string, long> Days = new(StringComparer.Ordinal);
    }
}

// Причина отказа квоты: сутки или месяц (тексты 429 — разрез §5).
public enum QuotaReason { None, Daily, Monthly }

// Состояние квоты ключа на момент решения: потраченное и зарезервированное по суткам
// и месяцу. Before — до резерва этого запроса (заголовки успеха), After — после
// (заголовки 429: остаток обращён к нулю, когда резерв не влез).
public readonly record struct QuotaSnapshot(long DaySpent, long DayReserved, long MonthSpent, long MonthReserved);

// Итог проверки квоты: допуск, причина отказа и снапшоты для заголовков.
public sealed record QuotaCheck(
    bool Admitted,
    QuotaReason Reason,
    QuotaSnapshot Before,
    QuotaSnapshot After,
    QuotaReservation? Reservation = null);

// Резерв до апстрима: ключ, размер, период (сутки/месяц) на момент резерва. Списание
// после ответа кладёт факт в период резерва — устаревший ответ не трогает новые сутки.
// Снятие (Settle/Cancel) одноразово: TryRelease — единственный «пропуск» на резерв,
// повторное снятие не может задеть резерв параллельного запроса того же ключа.
public sealed record QuotaReservation(string KeyId, long Tokens, string Day, string Month)
{
    private int _released;

    // Атомарный «пропуск»: true ровно у первого снявшего (Settle или Cancel).
    internal bool TryRelease() =>
        System.Threading.Interlocked.CompareExchange(ref _released, 1, 0) == 0;
};