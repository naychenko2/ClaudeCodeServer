using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;

namespace ClaudeHomeServer.Services.Llm;

// AsOf — UTC-время последнего УСПЕШНОГО обновления (при отдаче протухшего кэша остаётся
// временем того успешного обновления — фронт показывает свежесть данных).
// ResetsAt — момент сброса ОСНОВНОГО (самого короткого) окна квоты, null — не применимо.
// Windows — все окна квоты подписки списком произвольной длины (GLM — три: 5 часов + неделя
// + месячный лимит веб-инструментов; Kimi/MiniMax — два; Alibaba — одно (неделя Token Plan));
// у провайдеров с денежным балансом (deepseek/moonshot/openrouter) остаётся
// пустым — там TotalBalance и есть весь ответ.
// TrackHistory — годится ли TotalBalance точкой в историю графика: false, когда основным
// стало НЕ то окно, что обычно (провайдер не отдал короткое), иначе в один ряд попали бы
// точки разных окон и график запрыгал бы между шкалами.
//
// GrantedBalance — подарочный остаток (DeepSeek), валюта общая из Currency.
// PlanLabel — уровень подписки строкой без приставки («Advanced» у Kimi); подпись рисует фронт.
// KeyLimit — денежный лимит ключа (OpenRouter): это ПРЕДЕЛ, а не примечание, фронт рисует его
//   шкалой с предупреждением, как квоту.
// Spend — расход по данным самого провайдера (OpenRouter /key), НЕ наш SpendStore: у него своя
//   правда, фронт подписывает «по данным OpenRouter».
// Health — здоровье пула бесплатных моделей (FreeLLM): трафик за 24ч и состав живых платформ.
public sealed record ProviderBalance(bool Available, string Currency, string TotalBalance,
    DateTime AsOf = default, DateTime? ResetsAt = null,
    IReadOnlyList<ProviderQuotaWindow>? Windows = null, bool TrackHistory = true,
    double? GrantedBalance = null, string? PlanLabel = null,
    ProviderKeyLimit? KeyLimit = null, ProviderSpend? Spend = null,
    ProviderHealth? Health = null)
{
    // true — баланс это КВОТА (процент/счётчик), а не сумма в валюте. Whitelist: подтверждено только
    // для "%" и "count"; пустая и неразобранная валюта → false (считаем деньгами). По нему контроллер
    // режет историю не-админу — «по умолчанию закрыто» (см. GetUsage): сбой провайдера не должен
    // раскрывать кошелёк. WithoutMoney() срезает денежные поля безусловно, это правило — только истории.
    public bool IsQuota => Currency is "%" or "count";

    // Вид без денег для не-админа: убираем баланс, валюту, подарочный остаток, лимит ключа и расход
    // провайдера. Остаются квоты окон, сроки сброса, PlanLabel, Health — они объясняют поведение
    // моделей и денег не раскрывают.
    public object WithoutMoney() => new
    {
        Available, AsOf, ResetsAt, Windows, TrackHistory, PlanLabel, Health,
    };
}

// Одно окно квоты подписки: подпись для UI, значение уже отформатированной строкой,
// момент сброса и единица: "percent" (остаток в %, как у GLM/Kimi/MiniMax), "count" — занято
// сейчас из лимита, моментальный снимок "120/300" (Kimi), или "consumed" — израсходовано
// из лимита, растёт монотонно и сбрасывается по ResetsAt "101/4000" (веб-вызовы GLM), или
// "alive" — живых платформ из всех "6/6" (FreeLLM): чем больше, тем лучше — это здоровье
// пула, а не расход; N=M — норма, окно никогда не «исчерпано». Фронт по Unit
// выбирает, как рисовать значение, и не пишет "токенов" там, где их нет.
//
// SpanMinutes — длина окна в минутах (null — длина неизвестна: GLM TIME_LIMIT, Kimi count,
// FreeLLM alive; у денежных провайдеров окон нет вовсе). Forecast — прогноз окна
// (WindowPace.Compute — единственное место расчёта): ДОРИСОВЫВАЕТСЯ поверх кэша на выходе
// GetAsync, в кэше его нет (прогноз зависит от now). Нет длины или сброса — Forecast null.
public sealed record ProviderQuotaWindow(string Label, string Value, DateTime? ResetsAt, string Unit,
    WindowPaceInfo? Forecast = null, double? SpanMinutes = null);

// Денежный лимит ключа провайдера (OpenRouter /key): сколько ещё осталось из общего лимита.
// Отдельная от ProviderQuotaWindow модель: это не процент и не счётчик вызовов, а пара сумм в валюте.
public sealed record ProviderKeyLimit(double Remaining, double Total);

// Расход по данным самого провайдера (OpenRouter /key): ежедневный/недельный/месячный в валюте.
public sealed record ProviderSpend(double Daily, double Weekly, double Monthly);

// Здоровье пула бесплатных моделей (FreeLLM): трафик за 24ч и состав живых платформ. Поля
// nullable — соответствующий источник (provider_health / usage_summary) мог не ответить; фронт
// живёт без каждого по отдельности. Сам Health есть, если разобралось хоть что-то.
public sealed record ProviderHealth(double? Requests24h, double? SuccessRate,
    int? PlatformsAlive, int? PlatformsTotal);

// Точка истории баланса — для графика на экране «Использование»
public sealed record ProviderBalanceSnapshot(DateTime Timestamp, double Balance, string Currency);

/// <summary>Контракт сервиса баланса для контроллера и подмены в тестах ролей.</summary>
public interface IProviderBalanceService
{
    LlmProviderConfig? GetSupported(string key);
    Task<ProviderBalance?> GetAsync(string key, CancellationToken ct);
    IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key);
}

// Состояние аккаунта CLI-провайдера. Источник задаётся конфигом провайдера (Balance):
// "deepseek" — GET {ApiBaseUrl}/user/balance; "moonshot" — GET {ApiBaseUrl}/users/me/balance;
// "openrouter" — GET {ApiBaseUrl}/credits (деньги); "glm" — GET {BalanceUrl} (квота подписки
// Coding Plan: окна токенов 5 часов + неделя в %, плюс месячный лимит вызовов веб-инструментов
// count "currentValue/usage", все три в Windows); "alibaba" — POST {BalanceUrl} шлюза bailian
// консоли с авторизацией по Cookie (ConsoleCookie), а не ApiKey: квота Token Plan одно окно
// (неделя) в %; "kimi" — GET {ApiBaseUrl}/usages (квота подписки
// Kimi for Coding: 5-часовое окно + недельное, оба в Windows); "minimax" — GET {BalanceUrl}
// с фолбэком на https://www.minimax.io/v1/token_plan/remains (квота Token Plan: интервальное
// окно + недельное, оба в Windows); "chatgpt" — GET {BalanceUrl} локального gpt-proxy
// (/v1/subscription-usage → chatgpt.com/backend-api/wham/usage) с полномочием BalanceSecret
// в заголовке X-Quota-Token, а НЕ с ApiKey: окна primary/secondary в % (длительности
// фактические — у Pro primary недельный, secondary=null), plan_type в PlanLabel; кредиты
// не разбираем, без BalanceSecret запроса нет вовсе (fail closed); "opencode-go" —
// GET {BalanceUrl} (/inference/go/v1/usage) с Bearer ApiKey: три окна rolling/weekly/monthly
// в % израсходованного, resetsAt приходит ISO-строкой.
// Провайдер без источника — баланс недоступен (UI скрывает блок). Кэш 5 мин;
// каждое успешное обновление пишет снапшот в data/provider-usage-{key}.json (история для графика,
// по основному — самому короткому — окну).
public class ProviderBalanceService(IHttpClientFactory httpFactory, LlmProviderRegistry providers,
    IConfiguration config) : IProviderBalanceService
{
    private static readonly TimeSpan CacheTtl = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan SnapshotRetention = TimeSpan.FromDays(8);
    // Пауза после отказа провайдера: запрос идёт с таймаутом 10с и сериализуется на семафоре,
    // так что без неё три захода на экран подряд заставляли третий ждать полминуты
    private static readonly TimeSpan FailureBackoff = TimeSpan.FromSeconds(45);

    private sealed class ProviderCache
    {
        public readonly SemaphoreSlim Lock = new(1, 1);
        public ProviderBalance? Cached;
        public DateTime CachedAt;
        public DateTime? FailedAt;
        public readonly object UsageLock = new();
    }

    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, ProviderCache> _caches = new();

    private readonly string _dataDir =
        Path.GetDirectoryName(config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");

    // Провайдер с настроенным источником баланса (и ключом) — иначе null.
    // ApiBaseUrl либо BalanceUrl: у alibabacloud ApiBaseUrl пуст (ход идёт через
    // AnthropicBaseUrl, а квота — на отдельном хосте консоли в BalanceUrl)
    // Ключ аккаунта («opencode-go#2») даёт копию конфига провайдера с ключом доступа этого
    // аккаунта: у каждой подписки свои лимиты, свой кэш и своя история (файл по ключу аккаунта).
    public LlmProviderConfig? GetSupported(string key)
    {
        var providerKey = LlmProviderConfig.ProviderKeyOf(key);
        if (providers.GetByKey(providerKey) is not { Enabled: true } p
            || string.IsNullOrWhiteSpace(p.Balance)
            || (string.IsNullOrWhiteSpace(p.ApiBaseUrl) && string.IsNullOrWhiteSpace(p.BalanceUrl)))
            return null;
        if (providerKey.Length == key.Length) return p;
        return p.EffectiveAccounts().FirstOrDefault(a => string.Equals(a.Key, key, StringComparison.OrdinalIgnoreCase))
            is { } account ? p.ForAccount(account) : null;
    }

    public async Task<ProviderBalance?> GetAsync(string key, CancellationToken ct)
    {
        var p = GetSupported(key);
        if (p is null) return null;

        // Ключ кэша — в нижнем регистре: тот же экземпляр (и его UsageLock) достаёт GetSnapshots
        var cache = _caches.GetOrAdd(p.Key.ToLowerInvariant(), _ => new ProviderCache());
        if (cache.Cached is not null && DateTime.UtcNow - cache.CachedAt < CacheTtl) return CachedView(cache);

        await cache.Lock.WaitAsync(ct);
        try
        {
            if (cache.Cached is not null && DateTime.UtcNow - cache.CachedAt < CacheTtl) return CachedView(cache);
            // Негативный кэш: провайдер только что не ответил — не стучимся в него на каждый
            // заход экрана и домашнего виджета, отдаём то, что есть (возможно, ничего)
            if (cache.FailedAt is { } failedAt && DateTime.UtcNow - failedAt < FailureBackoff)
                return CachedView(cache);

            var balance = p.Balance switch
            {
                "deepseek" => await FetchDeepSeekAsync(p, ct),
                "moonshot" => await FetchMoonshotAsync(p, ct),
                "openrouter" => await FetchOpenRouterAsync(p, ct),
                "glm" => await FetchGlmAsync(p, ct),
                "alibaba" => await FetchAlibabaAsync(p, ct),
                "kimi" => await FetchKimiAsync(p, ct),
                "minimax" => await FetchMiniMaxAsync(p, ct),
                "chatgpt" => await FetchChatGptAsync(p, ct),
                "opencode-go" => await FetchOpenCodeAsync(p, ct),
                "freellm" => await FetchFreeLlmAsync(p, ct),
                _ => null,
            };
            // Протухший лучше, чем ничего: AsOf в нём остаётся временем прошлого
            // успешного обновления — фронт по нему покажет, что данные не свежие
            if (balance is null)
            {
                cache.FailedAt = DateTime.UtcNow;
                return CachedView(cache);
            }

            cache.FailedAt = null;
            // В кэш — баланс БЕЗ прогноза: прогноз зависит от now и дорисовывается на выходе
            cache.Cached = balance with { AsOf = DateTime.UtcNow };
            cache.CachedAt = DateTime.UtcNow;
            RecordSnapshot(p.Key, cache, balance);
            return CachedView(cache);
        }
        finally { cache.Lock.Release(); }
    }

    // Шов тестов: «сейчас» для наложения прогноза. Свежесть кэша остаётся UtcNow — шов
    // сдвигает только прогноз, не время жизни кэша.
    internal Func<DateTime> ForecastClock { get; set; } = static () => DateTime.UtcNow;

    // Кэш для вызывающего: окна с длиной (SpanMinutes) лежат в кэше как есть, прогноз
    // дорисовывается свежим now (два вызова с одним кэшем и разным now дают разный Forecast).
    private ProviderBalance? CachedView(ProviderCache cache) => ApplyForecast(cache.Cached, ForecastClock());

    // Прогноз поверх кэша (internal — под тестами): percent-окнам с длиной и сбросом
    // дорисовывается Forecast от WindowPace.Compute (единственное место расчёта).
    // Нет длины / нет сброса / не-percent-юнит / неразобранное значение → Forecast = null,
    // без исключения наружу.
    internal static ProviderBalance? ApplyForecast(ProviderBalance? balance, DateTime now)
    {
        if (balance?.Windows is not { Count: > 0 } windows) return balance;
        var updated = new List<ProviderQuotaWindow>(windows.Count);
        foreach (var w in windows) {
            WindowPaceInfo? forecast = null;
            // Ограничение длины: TimeSpan.FromMinutes кидает OverflowException при SpanMinutes
            // больше TimeSpan.MaxValue.TotalMinutes (~1.5e10 мин) — провайдер (или прокси перед
            // ним) может прислать мусор (GLM unit=3 × number > 2.6e8). Окно с абсурдной длиной
            // прогноза не получает, исключение наружу не выходит (ApplyForecast вне try/catch —
            // иначе 500 на /api/providers/{key}/balance)
            if (w.Unit == "percent" && w.SpanMinutes is > 0
                && w.SpanMinutes <= TimeSpan.MaxValue.TotalMinutes
                && w.ResetsAt is { } reset
                && double.TryParse(w.Value, System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out var remaining))
                // Value — остаток: израсходовано = 100 − остаток
                forecast = WindowPace.Compute(100.0 - remaining, reset,
                    TimeSpan.FromMinutes(w.SpanMinutes.Value), now);
            updated.Add(w with { Forecast = forecast });
        }
        return balance with { Windows = updated };
    }

    // Формат DeepSeek: { is_available, balance_infos: [{ currency, total_balance }] }
    private async Task<ProviderBalance?> FetchDeepSeekAsync(LlmProviderConfig p, CancellationToken ct)
    {
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{p.ApiBaseUrl.TrimEnd('/')}/user/balance");
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            var root = doc.RootElement;
            var available = root.TryGetProperty("is_available", out var av) && av.ValueKind == JsonValueKind.True;
            string currency = "", total = "";
            double? granted = null;
            if (root.TryGetProperty("balance_infos", out var infos) && infos.ValueKind == JsonValueKind.Array
                && infos.GetArrayLength() > 0)
            {
                var first = infos[0];
                currency = first.TryGetProperty("currency", out var c) ? c.GetString() ?? "" : "";
                total = first.TryGetProperty("total_balance", out var t) ? t.GetString() ?? "" : "";
                granted = DeepSeekGrantedBalance(first);
            }
            return new ProviderBalance(available, currency, total, GrantedBalance: granted);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Подарочный остаток DeepSeek (internal — под тестами): granted_balance > 0, иначе null
    // (ноль/отсутствие не шумим). Живой запрос требует ключа, формат фиксируем фикстурой.
    internal static double? DeepSeekGrantedBalance(JsonElement info)
    {
        var granted = ReadNumber(info, "granted_balance");
        return double.IsNaN(granted) || granted <= 0 ? null : granted;
    }

    // Формат Moonshot (Kimi): { status, data: { available_balance, voucher_balance, cash_balance } }
    // available_balance — остаток в USD (наличные + ваучеры). GET {ApiBaseUrl}/users/me/balance
    private async Task<ProviderBalance?> FetchMoonshotAsync(LlmProviderConfig p, CancellationToken ct)
    {
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{p.ApiBaseUrl.TrimEnd('/')}/users/me/balance");
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            var root = doc.RootElement;
            var available = root.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.True;
            string total = "";
            if (root.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Object
                && data.TryGetProperty("available_balance", out var bal))
                total = bal.ValueKind == JsonValueKind.Number
                    ? bal.GetDouble().ToString(System.Globalization.CultureInfo.InvariantCulture)
                    : bal.GetString() ?? "";
            return new ProviderBalance(available, "USD", total);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Формат OpenRouter: { data: { total_credits, total_usage } } — GET {ApiBaseUrl}/credits.
    // Остатка отдельным полем нет: он равен разнице (сколько зачислено минус потрачено).
    // Кредиты и расход — в USD.
    private async Task<ProviderBalance?> FetchOpenRouterAsync(LlmProviderConfig p, CancellationToken ct)
    {
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{p.ApiBaseUrl.TrimEnd('/')}/credits");
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            if (!doc.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object)
                return null;
            var credits = ReadNumber(data, "total_credits");
            var used = ReadNumber(data, "total_usage");
            if (double.IsNaN(credits) || double.IsNaN(used)) return null;

            var remaining = credits - used;
            // /key самостоятелен: его отказ НЕ должен ронять деньги из /credits
            var key = await TryReadOpenRouterKeyAsync(p, ct);
            return new ProviderBalance(remaining > 0, "USD",
                remaining.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture),
                KeyLimit: key?.KeyLimit, Spend: key?.Spend);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Второй запрос баланса OpenRouter — GET {ApiBaseUrl}/key: расход по периодам и лимит ключа.
    // /key самостоятелен и НЕ должен ронять основной баланс из /credits: не ответил/не разобрался
    // → Spend/KeyLimit нет, деньги живут как раньше. Таймаут/ошибки — как у соседей (10с, swallow в null)
    private async Task<OpenRouterKeyData?> TryReadOpenRouterKeyAsync(LlmProviderConfig p, CancellationToken ct)
    {
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{p.ApiBaseUrl.TrimEnd('/')}/key");
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            if (!resp.IsSuccessStatusCode) return null;
            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            return ParseOpenRouterKey(doc.RootElement);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить расход ключа {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Разбор ответа GET /key OpenRouter (internal — под тестами): { data: { usage_daily,
    // usage_weekly, usage_monthly, limit, limit_remaining } }. Расход (Spend) и лимит ключа
    // (KeyLimit) — независимые поля: не разобрался один — нет только он, а не весь результат.
    internal sealed record OpenRouterKeyData(ProviderSpend? Spend, ProviderKeyLimit? KeyLimit);

    internal static OpenRouterKeyData? ParseOpenRouterKey(JsonElement root)
    {
        if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object)
            return null;

        // Spend — все три периода обязаны разобраться, иначе поля нет (лучше никакой, чем частичный)
        ProviderSpend? spend = null;
        var daily = ReadNumber(data, "usage_daily");
        var weekly = ReadNumber(data, "usage_weekly");
        var monthly = ReadNumber(data, "usage_monthly");
        if (!double.IsNaN(daily) && !double.IsNaN(weekly) && !double.IsNaN(monthly))
            spend = new ProviderSpend(daily, weekly, monthly);

        // KeyLimit — limit приходит null (лимита нет) либо числом; null/мусор/нет remaining → поля нет
        ProviderKeyLimit? keyLimit = null;
        if (data.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number)
        {
            var total = limEl.GetDouble();
            var remaining = ReadNumber(data, "limit_remaining");
            if (!double.IsNaN(remaining))
                keyLimit = new ProviderKeyLimit(remaining, total);
        }

        return spend is null && keyLimit is null ? null : new OpenRouterKeyData(spend, keyLimit);
    }

    // Число из JSON, приходящее как number или как строка; NaN — поля нет либо не разобрать.
    // ValueKind проверяем явно: GetString() на bool/object/array бросает, а разборщики
    // ответов обязаны переживать любой мусор от провайдера, а не падать целиком
    private static double ReadNumber(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var el)) return double.NaN;
        if (el.ValueKind == JsonValueKind.Number) return el.GetDouble();
        if (el.ValueKind != JsonValueKind.String) return double.NaN;
        return double.TryParse(el.GetString(), System.Globalization.NumberStyles.Float,
            System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : double.NaN;
    }

    private const double WeekMinutes = 7 * 24 * 60;

    // Подпись окна выводим из ФАКТИЧЕСКОЙ длительности, а не из позиции в списке: провайдер
    // может перестать отдавать короткое окно, и «5 часов» над недельным значением — прямая
    // ложь пользователю. Длительность неизвестна — «Окно квоты» без периода.
    // В подписи ТОЛЬКО период: расход это или остаток, решает экран (он приводит все окна
    // к языку расхода), поэтому оценочных слов вроде «остаток квоты» тут быть не должно.
    private static string WindowLabel(double? minutes)
    {
        if (minutes is not { } m || double.IsNaN(m) || double.IsInfinity(m) || m <= 0)
            return "Окно квоты";
        if (Math.Abs(m - WeekMinutes) < 60) return "Неделя";
        if (m >= 28 * 24 * 60 && m <= 31 * 24 * 60) return "Месяц";
        if (m >= 24 * 60 && Math.Abs(m % (24 * 60)) < 1)
            return Plural(m / (24 * 60), "день", "дня", "дней");
        if (m >= 60 && Math.Abs(m % 60) < 1)
            return Plural(m / 60, "час", "часа", "часов");
        return Plural(m, "минута", "минуты", "минут");
    }

    // Русская форма числительного: 1 час, 2 часа, 5 часов
    private static string Plural(double value, string one, string few, string many)
    {
        var n = (long)Math.Round(value);
        var mod100 = n % 100;
        var mod10 = n % 10;
        var word = mod100 is >= 11 and <= 14 ? many
            : mod10 == 1 ? one
            : mod10 is >= 2 and <= 4 ? few
            : many;
        return $"{n} {word}";
    }

    // Формат GLM (z.ai Coding Plan, недокументированный монитор):
    // GET {BalanceUrl} → { data: { limits: [ {type:"TOKENS_LIMIT", unit, number, percentage,
    // nextResetTime}, {type:"TIME_LIMIT", unit, number, currentValue, usage, nextResetTime, ...} ] } }.
    // TOKENS_LIMIT (unit=3 — часы, unit=6 — недели) → окна остатка токенов в процентах;
    // с 2026-11 новые тарифы (V3 coding plans) отдают те же окна с type=CREDIT_LIMIT — разбираем
    // обе ветки одинаково (percentage — израсходовано, nextResetTime — epoch ms; кредитные
    // usage/currentValue/remaining percent-окнам не нужны);
    // TIME_LIMIT (unit=5 — месячный лимит вызовов веб-инструментов подписки search-prime/
    // web-reader/zread) → окно count "currentValue/usage". Общей безоконной квоты токенов нет.
    // Хедер Authorization БЕЗ префикса "Bearer". Разбор — ParseGlmQuota (фиксируется тестами).
    private async Task<ProviderBalance?> FetchGlmAsync(LlmProviderConfig p, CancellationToken ct)
    {
        var url = string.IsNullOrWhiteSpace(p.BalanceUrl)
            ? $"{p.ApiBaseUrl.TrimEnd('/')}/monitor/usage/quota/limit"
            : p.BalanceUrl;
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.TryAddWithoutValidation("Authorization", p.ApiKey);
            req.Headers.TryAddWithoutValidation("Accept-Language", "en-US,en");
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            return ParseGlmQuota(doc.RootElement);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Разбор ответа квоты GLM (internal — под тестами). null — массива limits нет либо ни одного
    // percent-окна (TOKENS_LIMIT/CREDIT_LIMIT) не разобрали: основного баланса без него нет.
    // TOKENS_LIMIT-окна идут списком, отсортированными по длительности (короткое первым, с
    // неизвестной длительностью — в конец); TIME_LIMIT достраивается последним как count-окно.
    internal static ProviderBalance? ParseGlmQuota(JsonElement root)
    {
        var data = root.TryGetProperty("data", out var d) && d.ValueKind == JsonValueKind.Object ? d : root;
        if (!data.TryGetProperty("limits", out var limits) || limits.ValueKind != JsonValueKind.Array)
            return null;

        // (окно, длительность в минутах, флаг «часовое») — длительность нужна для сортировки,
        // флаг — для решения, вести ли историю (иначе в один ряд легли бы проценты разных окон)
        var tokenWindows = new List<(ProviderQuotaWindow Window, double? Minutes, bool Hourly)>();
        ProviderQuotaWindow? toolWindow = null;
        foreach (var item in limits.EnumerateArray())
        {
            if (!item.TryGetProperty("type", out var t) || t.ValueKind != JsonValueKind.String) continue;
            var type = t.GetString();

            // Старые тарифы шлют TOKENS_LIMIT, новые (кредитные) — CREDIT_LIMIT; тело окна то же
            if (string.Equals(type, "TOKENS_LIMIT", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(type, "CREDIT_LIMIT", StringComparison.OrdinalIgnoreCase))
            {
                // percentage — израсходовано; показываем остаток (100 − percentage)
                var pct = ReadNumber(item, "percentage");
                if (double.IsNaN(pct)) continue; // не разобрать процент — окно пропускаем, не роняя остальные
                var (minutes, hourly) = GlmWindowSpan(item);
                var value = Math.Clamp(100 - pct, 0, 100)
                    .ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
                tokenWindows.Add((new ProviderQuotaWindow(WindowLabel(minutes), value,
                    ReadUnixTime(item, "nextResetTime"), "percent", SpanMinutes: minutes), minutes, hourly));
            }
            else if (string.Equals(type, "TIME_LIMIT", StringComparison.OrdinalIgnoreCase))
            {
                // Месячный лимит веб-вызовов подписки — НЕ токены: значение "currentValue/usage".
                // consumed, не count: это накопительный расход со сбросом по ResetsAt, а не моментальная
                // занятость — фронт по unit=consumed рисует шкалу расхода, а не сегменты. Подпись — НЕ
                // период: «Месяц» рядом с токен-окнами читался бы как общая месячная квота токенов
                var current = ReadNumber(item, "currentValue");
                var usage = ReadNumber(item, "usage");
                if (double.IsNaN(current) || double.IsNaN(usage)) continue; // не разобрать числа — окно не добавляем
                toolWindow = new ProviderQuotaWindow("Веб-вызовы", $"{(long)current}/{(long)usage}",
                    ReadUnixTime(item, "nextResetTime"), "consumed");
            }
        }

        if (tokenWindows.Count == 0) return null; // percent-окна нет — основной баланс показать нечем

        // Короткое окно первым; неизвестная длительность (null) уходит в конец
        tokenWindows.Sort((a, b) => (a.Minutes ?? double.MaxValue).CompareTo(b.Minutes ?? double.MaxValue));

        var windows = tokenWindows.Select(w => w.Window).ToList();
        if (toolWindow is not null) windows.Add(toolWindow);

        var primary = tokenWindows[0];
        // История — только когда основное окно часовое (unit=3): иначе (провайдер отдал одно
        // недельное) в общий ряд легли бы проценты разных окон, и график запрыгал бы между шкалами
        return new ProviderBalance(true, "%", primary.Window.Value, ResetsAt: primary.Window.ResetsAt,
            Windows: windows, TrackHistory: primary.Hourly);
    }

    // Длительность окна GLM в минутах по паре (unit, number): unit=3 — часы, unit=6 — недели.
    // Код unit недокументирован — маппим только наблюдённые значения; неизвестный → null, тогда
    // подпись окна идёт без периода («Окно квоты»). Hourly = окно часовое (unit=3) — по нему
    // решаем, вести ли историю; у недельного и неизвестного она не ведётся
    private static (double? Minutes, bool Hourly) GlmWindowSpan(JsonElement item)
    {
        var unit = ReadNumber(item, "unit");
        var number = ReadNumber(item, "number");
        if (double.IsNaN(unit) || double.IsNaN(number) || number <= 0) return (null, false);
        var perUnit = unit switch
        {
            3 => 60.0,            // час
            6 => 7 * 24 * 60.0,   // неделя
            _ => (double?)null    // неизвестный код — длительность не выдумываем
        };
        return perUnit is { } m ? (m * number, unit == 3) : (null, false);
    }

    // Формат Alibaba Cloud Model Studio (Coding Plan / Token Plan, шлюз консоли bailian):
    // публичного API квоты у Token Plan нет — эндпоинт отдаёт 200 {"code":"ConsoleNeedLogin"}
    // на любую авторизацию ApiKey. Квоту видит только web-сессия консоли, поэтому авторизация —
    // по Cookie (ConsoleCookie из appsettings.Local.json), а не по ApiKey. POST {BalanceUrl} с
    // query-хвостом шлюза и form-телом params=<JSON>&region=ap-southeast-1, заголовки Cookie/Origin/
    // Referer. Ответ — глубокая обёртка data.DataV2.data.{code, data:{per1WeekResetTime,
    // per1WeekPercentage}}; окно ровно одно (пятичасового у тарифа pro нет — не выдумывать).
    // Cookie рано или поздно протухает — это штатная деградация: null → плашка скрывается, отрабатывает
    // FailureBackoff. Редиректы отключены у клиента «alibaba-console»: шлюз редиректит неавторизованную
    // сессию 302 на err.taobao.com, и следование даст HTML. Разбор — ParseAlibabaUsage (фиксируется тестами)
    private const string AlibabaUsageApi = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";

    // Конверт консольного шлюза bailian (cornerstoneParam внутри Data) — НЕ браузерная телеметрия:
    // шлюз считает его обязательным и без него отвечает 200 {"success":false,"errorCode":"Bad Request"}
    // без обёртки DataV2, из-за чего ParseAlibabaUsage не находит квоту и плашка пропадает. Значения
    // подсняты с живого запроса 07.08.2026; лишние браузерные поля (feTraceId/feURL/switchAgent/
    // userNickName) шлюзу не нужны. consoleSite «MODELSTUDIO_ALBABACLOUD» — дословно так, с опечаткой
    // в самом шлюзе (не ALIBABACLOUD), иначе снова Bad Request
    private const string AlibabaCornerstoneProtocol = "V2";
    private const string AlibabaCornerstoneConsole = "ONE_CONSOLE";
    private const string AlibabaCornerstoneProductCode = "p_efm";
    private const string AlibabaCornerstoneDomain = "modelstudio.console.alibabacloud.com";
    private const string AlibabaCornerstoneConsoleSite = "MODELSTUDIO_ALBABACLOUD";
    private const string AlibabaCornerstoneLang = "en-US";

    // Тело form-поля params запроса квоты Alibaba: {Api, V, Data:{cornerstoneParam}}. Собираем через
    // JsonSerializer, а не конкатенацию строк: внутри Data вложенный объект, и ручная склейка
    // экранирования — рассадник ошибок (прежний payload склеивался руками и терял cornerstoneParam).
    // Имена свойств анонимного типа задаём уже в нужном регистре — JsonSerializer без политик имен
    // пишет их как есть (PascalCase для Api/V/Data, camelCase/snake для полей шлюза). internal — под тестами
    internal static string BuildAlibabaParams() => JsonSerializer.Serialize(new
    {
        Api = AlibabaUsageApi,
        V = "1.0",
        Data = new
        {
            cornerstoneParam = new
            {
                protocol = AlibabaCornerstoneProtocol,
                console = AlibabaCornerstoneConsole,
                productCode = AlibabaCornerstoneProductCode,
                domain = AlibabaCornerstoneDomain,
                consoleSite = AlibabaCornerstoneConsoleSite,
                xsp_lang = AlibabaCornerstoneLang,
            }
        }
    });

    private async Task<ProviderBalance?> FetchAlibabaAsync(LlmProviderConfig p, CancellationToken ct)
    {
        // Cookie консоли — отдельный секрет; без него квоту не прочитать (ApiKey здесь ни при чём).
        // Нет cookie → молча без плашки, как «нет источника»
        if (string.IsNullOrWhiteSpace(p.ConsoleCookie)) return null;
        var url = $"{p.BalanceUrl.TrimEnd('/')}" +
            "?action=IntlBroadScopeAspnGateway&product=sfm_bailian" +
            $"&api={AlibabaUsageApi}&_v=undefined";
        try
        {
            var client = httpFactory.CreateClient("alibaba-console");
            using var req = new HttpRequestMessage(HttpMethod.Post, url);
            req.Headers.TryAddWithoutValidation("Cookie", p.ConsoleCookie);
            req.Headers.TryAddWithoutValidation("Origin", "https://modelstudio.console.alibabacloud.com");
            req.Headers.TryAddWithoutValidation("Referer", "https://modelstudio.console.alibabacloud.com/ap-southeast-1");
            // params — JSON-объект запроса (Api/V/Data + обязательный cornerstoneParam); region —
            // ап-саут-ист (Сингапур, Coding Plan intl)
            req.Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["params"] = BuildAlibabaParams(),
                ["region"] = "ap-southeast-1",
            });
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            if (!resp.IsSuccessStatusCode)
            {
                // 302/401/403 — протухшая сессия (шлюз редиректит на err.taobao.com): пользователю про
                // cookie; прочие коды (5xx и т.п.) — сбой шлюза, к cookie отношения не имеют
                var code = (int)resp.StatusCode;
                LogAlibabaExpiry($"HTTP {code}", authFailure: code is 302 or 401 or 403);
                return null;
            }
            var body = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
            // Явный отказ авторизации в теле (200 OK) — cookie протух/не тот аккаунт
            if (body.Contains("BailianGateway.Workspace.NotAuthorised", StringComparison.Ordinal))
            {
                LogAlibabaExpiry("NotAuthorised", authFailure: true);
                return null;
            }
            using var doc = JsonDocument.Parse(body);
            var parsed = ParseAlibabaUsage(doc.RootElement);
            if (parsed is null)
                // code != SUCCESS / нет per1WeekPercentage / сломана обёртка / success:false (напр.
                // Bad Request) — НЕ обязательно протухание cookie. Достаём из тела явную причину
                // (errorCode/errorMsg), иначе нейтрально «ответ без квоты»
                LogAlibabaExpiry(AlibabaDeclineReason(doc.RootElement) ?? "ответ без квоты", authFailure: false);
            return parsed;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Разбор ответа шлюза bailian Alibaba (internal — под тестами). Обёртка глубокая:
    // data.DataV2.data.{code, success, data:{per1WeekResetTime, per1WeekPercentage}}.
    // per1WeekPercentage — доля ИЗРАСХОДОВАННОГО (0..1), показываем остаток (1 − pct)·100 —
    // НЕ перепутать направление с соседними парсерами, где percentage уже остаток.
    // null — нет data/DataV2/внутреннего data, code != SUCCESS, success=false, либо нет per1WeekPercentage.
    internal static ProviderBalance? ParseAlibabaUsage(JsonElement root)
    {
        if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object) return null;
        if (!data.TryGetProperty("DataV2", out var dataV2) || dataV2.ValueKind != JsonValueKind.Object) return null;
        if (!dataV2.TryGetProperty("data", out var inner) || inner.ValueKind != JsonValueKind.Object) return null;

        // Шлюз отвечает 200 даже на отказ: code != SUCCESS / success=false — протухшая или
        // неавторизованная сессия (NotAuthorised приходит как code), квоты в ответе нет
        if (inner.TryGetProperty("success", out var ok) && ok.ValueKind == JsonValueKind.False) return null;
        if (inner.TryGetProperty("code", out var codeEl) && codeEl.ValueKind == JsonValueKind.String
            && !string.Equals(codeEl.GetString(), "SUCCESS", StringComparison.OrdinalIgnoreCase))
            return null;

        if (!inner.TryGetProperty("data", out var usage) || usage.ValueKind != JsonValueKind.Object) return null;
        var pct = ReadNumber(usage, "per1WeekPercentage");
        if (double.IsNaN(pct)) return null;

        var remaining = Math.Clamp((1 - pct) * 100, 0, 100)
            .ToString("0.##", System.Globalization.CultureInfo.InvariantCulture);
        // Длительность окна в ответе не приходит — окно недельное по контракту Token Plan
        var window = new ProviderQuotaWindow("Неделя", remaining,
            ReadUnixTime(usage, "per1WeekResetTime"), "percent", SpanMinutes: WeekMinutes);
        // Окно расходное (Token Plan): точки в историю графика пишем — TrackHistory=true
        return new ProviderBalance(true, "%", remaining, ResetsAt: window.ResetsAt,
            Windows: [window], TrackHistory: true);
    }

    // Причина отказа шлюза из тела ответа Alibaba (HTTP 200, но квоты нет): errorCode/errorMsg лежат
    // прямо в data (фикстура «Bad Request»: success:false, обёртки DataV2 нет) либо глубже в
    // data.DataV2.data. null — явной причины в теле нет (просто нет квоты). internal — под тестами:
    // живой запрос требует cookie, отказ фиксируем фикстурой
    internal static string? AlibabaDeclineReason(JsonElement root)
    {
        var data = root.TryGetProperty("data", out var d) && d.ValueKind == JsonValueKind.Object ? d : root;
        if (data.TryGetProperty("errorCode", out var ec) && ec.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(ec.GetString()))
        {
            var code = ec.GetString();
            var msg = data.TryGetProperty("errorMsg", out var em) && em.ValueKind == JsonValueKind.String
                ? em.GetString() : null;
            return string.IsNullOrWhiteSpace(msg) ? code : $"{code}: {msg}";
        }
        // Глубже: data.DataV2.data.errorCode — внутренний отказ шлюза при живой обёртке
        if (data.TryGetProperty("DataV2", out var v2) && v2.ValueKind == JsonValueKind.Object
            && v2.TryGetProperty("data", out var inner) && inner.ValueKind == JsonValueKind.Object
            && inner.TryGetProperty("errorCode", out var iec) && iec.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(iec.GetString()))
        {
            return iec.GetString();
        }
        return null;
    }

    // Протухание cookie консоли Alibaba — штатная деградация, не ошибка продукта. Логируем одной
    // строкой не чаще раза в 5 мин (по образцу QuietHttpLogger): кэш + FailureBackoff и так гасят
    // частоту, но несколько заходов на экран подряд без троттлера давали бы дубли. Скрытие плашки
    // обратимо — оживёт с новым ConsoleCookie, без вмешательства в код
    private static readonly TimeSpan AlibabaExpiryReportInterval = TimeSpan.FromMinutes(5);
    private static readonly object _alibabaExpiryGate = new();
    private static DateTime? _alibabaExpiryLastReport;

    // authFailure = true — причина в авторизации (протухшая/чужая сессия: NotAuthorised, 302/401/403):
    // говорим про cookie. Иначе (success:false, Bad Request, нет обёртки, 5xx) — нейтрально про шлюз:
    // cookie тут ни при чём, и подсказка «обновите cookie» увела бы диагностику в сторону (как на
    // исходном баге с отсутствующим cornerstoneParam). Троттлинг раз в 5 мин (по образцу QuietHttpLogger)
    private static void LogAlibabaExpiry(string reason, bool authFailure)
    {
        var now = DateTime.UtcNow;
        lock (_alibabaExpiryGate)
        {
            if (_alibabaExpiryLastReport is { } last && now - last < AlibabaExpiryReportInterval) return;
            _alibabaExpiryLastReport = now;
        }
        if (authFailure)
            Console.Error.WriteLine(
                $"[ProviderBalance] Alibaba: cookie консоли протух или сессия не авторизована ({reason}). " +
                "Плашка скрыта до обновления ConsoleCookie в appsettings.Local.json.");
        else
            Console.Error.WriteLine(
                $"[ProviderBalance] Alibaba: шлюз не отдал квоту ({reason}). " +
                "Плашка скрыта; обычно это временный сбой шлюза или изменение формата ответа.");
    }

    // Формат Kimi for Coding (подписка kimi.com, недокументированный эндпоинт):
    // GET {ApiBaseUrl}/usages →
    // { usage: {limit, used, remaining, resetTime},              // недельное окно
    //   limits: [{ window: {duration, timeUnit}, detail: {limit, used, remaining, resetTime} }] }
    // Числа приходят СТРОКАМИ; limit=100 — шкала уже процентная. Основным считаем самое
    // короткое окно из limits[] (5-часовое, 300 мин) — как у GLM; недельное — вторым окном в Windows.
    private async Task<ProviderBalance?> FetchKimiAsync(LlmProviderConfig p, CancellationToken ct)
    {
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{p.ApiBaseUrl.TrimEnd('/')}/usages");
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            return ParseKimiUsages(doc.RootElement);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Формат MiniMax Coding/Token Plan (недокументированный эндпоинт консоли):
    // GET https://www.minimax.io/v1/token_plan/remains, Authorization: Bearer <ApiKey> →
    // { model_remains: [ { model_name, end_time, current_interval_remaining_percent,
    //                       weekly_end_time, current_weekly_remaining_percent, ... }, ... ],
    //   base_resp: { status_code, status_msg } }
    // model_remains содержит несколько строк по типу ресурса (наблюдались "general" и "video" —
    // видеогенерация к CLI-квоте отношения не имеет); берём строку "general". end_time/
    // weekly_end_time — unix-миллисекунды. Формат зафиксирован живым запросом 04.08.2026,
    // фикстура — MiniMaxRemainsTests.
    private const string MiniMaxRemainsUrl = "https://www.minimax.io/v1/token_plan/remains";

    private async Task<ProviderBalance?> FetchMiniMaxAsync(LlmProviderConfig p, CancellationToken ct)
    {
        // Адрес — из конфига (BalanceUrl), как у GLM: переезд ручки не должен требовать пересборки
        var url = string.IsNullOrWhiteSpace(p.BalanceUrl) ? MiniMaxRemainsUrl : p.BalanceUrl;
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            return ParseMiniMaxRemains(doc.RootElement);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Разбор ответа /v1/token_plan/remains MiniMax (internal — под тестами).
    // null — status_code != 0, строки "general" нет, либо оба окна не разобрать.
    internal static ProviderBalance? ParseMiniMaxRemains(JsonElement root)
    {
        if (root.TryGetProperty("base_resp", out var baseResp) && baseResp.ValueKind == JsonValueKind.Object
            && baseResp.TryGetProperty("status_code", out var sc) && sc.ValueKind == JsonValueKind.Number
            && sc.GetInt32() != 0)
            return null;
        if (!root.TryGetProperty("model_remains", out var remainsEl) || remainsEl.ValueKind != JsonValueKind.Array)
            return null;

        JsonElement general = default;
        var found = false;
        foreach (var item in remainsEl.EnumerateArray())
        {
            if (item.TryGetProperty("model_name", out var mn) && mn.ValueKind == JsonValueKind.String
                && string.Equals(mn.GetString(), "general", StringComparison.OrdinalIgnoreCase))
            {
                general = item;
                found = true;
                break;
            }
        }
        if (!found) return null;

        var fiveHourPct = ReadNumber(general, "current_interval_remaining_percent");
        var weeklyPct = ReadNumber(general, "current_weekly_remaining_percent");
        if (double.IsNaN(fiveHourPct) && double.IsNaN(weeklyPct)) return null;

        var fmt = (double v) => Math.Clamp(v, 0, 100).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
        // Длительность интервального окна считаем по самому ответу (start_time..end_time):
        // нет границ — подпись идёт без периода, «пять часов» из воздуха не берём.
        // У недельного окна семантика в имени полей (weekly_*), поэтому при неразобранных
        // границах остаётся неделя
        var intervalMinutes = SpanMinutes(general, "start_time", "end_time");
        var weeklyMinutes = SpanMinutes(general, "weekly_start_time", "weekly_end_time") ?? WeekMinutes;
        var windows = new List<ProviderQuotaWindow>();
        if (!double.IsNaN(fiveHourPct))
            windows.Add(new ProviderQuotaWindow(WindowLabel(intervalMinutes), fmt(fiveHourPct),
                ReadUnixTime(general, "end_time"), "percent", SpanMinutes: intervalMinutes));
        if (!double.IsNaN(weeklyPct))
            windows.Add(new ProviderQuotaWindow(WindowLabel(weeklyMinutes), fmt(weeklyPct),
                ReadUnixTime(general, "weekly_end_time"), "percent", SpanMinutes: weeklyMinutes));
        if (windows.Count == 0) return null;

        var primary = windows[0];
        // В историю точка идёт, только когда основное окно — интервальное: иначе (провайдер
        // отдал одно недельное) в один ряд легли бы проценты разных окон
        return new ProviderBalance(true, "%", primary.Value, ResetsAt: primary.ResetsAt, Windows: windows,
            TrackHistory: !double.IsNaN(fiveHourPct));
    }

    // Формат ChatGPT/Codex (подписка ChatGPT через локальный gpt-proxy):
    // GET {BalanceUrl} (gpt-proxy /v1/subscription-usage → chatgpt.com/backend-api/wham/usage) →
    // { plan_type, rate_limit: { primary_window: { used_percent, limit_window_seconds,
    //     reset_after_seconds, reset_at }, secondary_window: { ... } } }
    // Прокси отдаёт ровно эти поля: credits, account id, email и сырой upstream наружу не
    // проходят (src/routes/subscription-usage/route.ts). used_percent — израсходовано,
    // показываем остаток (100 − used_percent). reset_at — unix-секунды. Длительность окон в
    // контракт не зашита и зависит от тарифа: у Plus primary пятичасовой, у Pro — недельный
    // (secondary_window=null). Подписи — по фактической длительности окна, история — только
    // по пятичасовому primary (см. ParseChatGptUsage). credits сознательно не разбираем.
    // Заголовок, которым бэкенд подтверждает своё полномочие читать квоту. Отдельный от
    // Authorization: ключ ходов (ApiKey) квоту не открывает — он известен песочнице и чатам
    internal const string ChatGptQuotaHeader = "X-Quota-Token";

    // Запрос чтения квоты (internal — под тестами). null — полномочия нет: без BalanceSecret
    // запроса не бывает вовсе, а не «ушёл с пустым заголовком» (fail closed)
    internal static HttpRequestMessage? BuildChatGptQuotaRequest(LlmProviderConfig p)
    {
        if (string.IsNullOrWhiteSpace(p.BalanceUrl) || string.IsNullOrWhiteSpace(p.BalanceSecret))
            return null;
        var req = new HttpRequestMessage(HttpMethod.Get, p.BalanceUrl);
        req.Headers.TryAddWithoutValidation(ChatGptQuotaHeader, p.BalanceSecret);
        return req;
    }

    private async Task<ProviderBalance?> FetchChatGptAsync(LlmProviderConfig p, CancellationToken ct)
    {
        HttpRequestMessage? req = BuildChatGptQuotaRequest(p);
        if (req is null) return null;
        using (req)
        {
            try
            {
                var client = httpFactory.CreateClient("llm-provider");
                using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
                using var resp = await client.SendAsync(req, timeoutCts.Token);
                resp.EnsureSuccessStatusCode();

                using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
                return ParseChatGptUsage(doc.RootElement);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
                return null;
            }
        }
    }

    // Разбор ответа /v1/subscription-usage gpt-proxy (internal — под тестами).
    // null — обоих окон нет либо ни одно не разобралось. Primary основное: из него TotalBalance
    // и ResetsAt; без primary живём на secondary. Историю ведём ТОЛЬКО по пятичасовому primary:
    // длительность primary зависит от тарифа (у Plus — 5 ч, у Pro — неделя), и при смене
    // подписки точки разных окон легли бы в один ряд графика (та же причина, что у GLM/Kimi)
    internal static ProviderBalance? ParseChatGptUsage(JsonElement root)
    {
        if (!root.TryGetProperty("rate_limit", out var rateLimit) || rateLimit.ValueKind != JsonValueKind.Object)
            return null;
        var primary = rateLimit.TryGetProperty("primary_window", out var pw) && pw.ValueKind == JsonValueKind.Object
            ? ParseChatGptWindow(pw) : null;
        var secondary = rateLimit.TryGetProperty("secondary_window", out var sw) && sw.ValueKind == JsonValueKind.Object
            ? ParseChatGptWindow(sw) : null;

        var main = (primary ?? secondary)?.Window;
        if (main is null) return null;

        var windows = new List<ProviderQuotaWindow> { main };
        // Вторым окном отдаём то, что не стало основным (обычно — неделю)
        var extra = primary is not null ? secondary?.Window : null;
        if (extra is not null) windows.Add(extra);

        // Уровень подписки из plan_type как есть, лишь humanize регистра и подчёркиваний
        // («plus» → «Plus», «pro_tier» → «Pro tier»); названия не выдумываем
        string? plan = null;
        if (root.TryGetProperty("plan_type", out var pt) && pt.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(pt.GetString()))
        {
            var name = pt.GetString()!.Replace('_', ' ').Trim();
            plan = char.ToUpperInvariant(name[0]) + name[1..];
        }

        return new ProviderBalance(true, "%", main.Value, ResetsAt: main.ResetsAt, Windows: windows,
            TrackHistory: IsChatGptHourlyPrimary(primary), PlanLabel: plan);
    }

    // Точка в историю — только от пятичасового primary (допуск ±1 мин — как у WindowLabel
    // с её минутной точностью). Недельный primary (Pro) и фолбэк на secondary показываем,
    // но в ряд графика не пишем — шкала окна другая
    private static bool IsChatGptHourlyPrimary((ProviderQuotaWindow Window, double? Minutes)? primary) =>
        primary is { Minutes: { } m } && Math.Abs(m - 5 * 60) <= 1;

    // Одно окно wham/usage: остаток = clamp(100 − used_percent), подпись из limit_window_seconds,
    // сброс из reset_at; длительность в минутах возвращаем рядом — по ней решаем про историю.
    // null — used_percent не разобрать: окна без значения не бывает
    private static (ProviderQuotaWindow Window, double? Minutes)? ParseChatGptWindow(JsonElement window)
    {
        var used = ReadNumber(window, "used_percent");
        if (double.IsNaN(used)) return null;
        var remaining = Math.Clamp(100 - used, 0, 100)
            .ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
        var seconds = ReadNumber(window, "limit_window_seconds");
        var minutes = double.IsNaN(seconds) || seconds <= 0 ? (double?)null : seconds / 60;
        return (new ProviderQuotaWindow(WindowLabel(minutes), remaining,
            ReadUnixTime(window, "reset_at"), "percent", SpanMinutes: minutes), minutes);
    }

    // Формат OpenCode Go (подписка Go Plus): GET {BalanceUrl} →
    // { usage: { rolling: {status, percent, resetsAt}, weekly: {...}, monthly: {...} } }
    // percent — израсходовано (0..100), показываем остаток. resetsAt — ISO 8601 строкой
    // (не unix), поэтому читается ReadIsoTime. Три окна: 5 часов, неделя, месяц — как
    // описано в конфиге провайдера (лимиты $40/5ч, $100/нед, $200/мес).
    private async Task<ProviderBalance?> FetchOpenCodeAsync(LlmProviderConfig p, CancellationToken ct)
    {
        // URL задаётся явно: у Go базы путей моделей (/inference/go/openai/v1) и usage
        // (/inference/go/v1/usage) разные, поэтому из ApiBaseUrl путь квоты не выводится —
        // без BalanceUrl запроса нет (fail closed), а не запрос на чужой путь
        if (string.IsNullOrWhiteSpace(p.BalanceUrl)) return null;
        try
        {
            var client = httpFactory.CreateClient("llm-provider");
            using var req = new HttpRequestMessage(HttpMethod.Get, p.BalanceUrl);
            req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            using var resp = await client.SendAsync(req, timeoutCts.Token);
            resp.EnsureSuccessStatusCode();

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
            return ParseOpenCodeUsage(doc.RootElement);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Разбор ответа /inference/go/v1/usage OpenCode (internal — под тестами).
    // null — блока usage нет либо ни одно окно не разобралось. Порядок окон фиксирован
    // контрактом (rolling → weekly → monthly): основное — первое живое (самое короткое),
    // история — только по пятичасовому
    internal static ProviderBalance? ParseOpenCodeUsage(JsonElement root)
    {
        if (!root.TryGetProperty("usage", out var usage) || usage.ValueKind != JsonValueKind.Object)
            return null;

        // (имя окна в ответе, подпись, длительность в минутах) — порядок задаёт и порядок выдачи,
        // и выбор основного окна; длительности фиксированы контрактом Go Plus ($40/5ч, $100/нед,
        // $200/мес) и уходят в SpanMinutes окна (прогноз по окну)
        (string Key, string Label, double Span)[] map =
        [
            ("rolling", "5 часов", 5 * 60.0),
            ("weekly", "Неделя", WeekMinutes),
            ("monthly", "Месяц", 30.0 * 24 * 60),
        ];

        var windows = new List<ProviderQuotaWindow>();
        string? primaryKey = null;
        foreach (var (key, label, span) in map)
        {
            if (!usage.TryGetProperty(key, out var w) || w.ValueKind != JsonValueKind.Object) continue;
            // Статус окна: "ok" — рабочее; "rate-limited" (и родня: limited/exceeded) — лимит
            // ИСЧЕРПАН, окно показываем как израсходованное целиком (живой ответ 04.12.2026:
            // {"status":"rate-limited","percent":100} у недели, при этом ходы ловили 402).
            // Прочие статусы — окно недействительно: значение не выдумываем, окно пропускаем
            var status = w.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.String
                ? st.GetString() ?? "" : "ok";
            var limited = IsOpenCodeLimitedStatus(status);
            if (!limited && !string.Equals(status, "ok", StringComparison.OrdinalIgnoreCase))
                continue;
            var pct = limited ? 100 : ReadNumber(w, "percent");
            if (double.IsNaN(pct)) continue;
            // percent — израсходовано; показываем остаток, как у GLM/ChatGPT
            var remaining = Math.Clamp(100 - pct, 0, 100)
                .ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
            windows.Add(new ProviderQuotaWindow(label, remaining, ReadIsoTime(w, "resetsAt"), "percent",
                SpanMinutes: span));
            primaryKey ??= key;
        }

        if (windows.Count == 0) return null;
        var primary = windows[0];
        // История — только по пятичасовому окну: если rolling недоступен, основным становится
        // недельное или месячное, и точки другой шкалы смешали бы ряд графика (как у ChatGPT)
        return new ProviderBalance(true, "%", primary.Value, ResetsAt: primary.ResetsAt,
            Windows: windows, TrackHistory: primaryKey == "rolling");
    }

    private static bool IsOpenCodeLimitedStatus(string status) =>
        status.Contains("limit", StringComparison.OrdinalIgnoreCase)
        || status.Contains("exceed", StringComparison.OrdinalIgnoreCase)
        || status.Contains("exhaust", StringComparison.OrdinalIgnoreCase);

    // ISO-8601 время из строкового поля (OpenCode присылает resetsAt строкой, а не unix-числом).
    // Отсутствует/не разобрать — null: гасим только срок сброса, а не всё окно
    private static DateTime? ReadIsoTime(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.String) return null;
        return DateTimeOffset.TryParse(el.GetString(), System.Globalization.CultureInfo.InvariantCulture,
            System.Globalization.DateTimeStyles.AssumeUniversal
            | System.Globalization.DateTimeStyles.AdjustToUniversal, out var parsed)
            ? parsed.UtcDateTime : null;
    }

    // Формат FreeLLM (локальный роутер бесплатных моделей, нет квот/денег): состояние пула и
    // трафик читаются через его MCP POST {BalanceUrl} (JSON-RPC 2.0 stateless, авторизация —
    // тот же unified-ключ, что в ApiKey, Bearer). URL по умолчанию — ApiBaseUrl без хвоста /v1 + /mcp.
    // Два вызова tools/call: provider_health → состав платформ (окно alive «Провайдеры» + Health);
    // usage_summary range=24h → трафик за 24ч (часть Health).
    // Один упал — живём на втором; оба → null. TrackHistory false: это не расход, в историю точки не идут.
    private async Task<ProviderBalance?> FetchFreeLlmAsync(LlmProviderConfig p, CancellationToken ct)
    {
        var url = string.IsNullOrWhiteSpace(p.BalanceUrl)
            ? $"{FreeLlmBase(p.ApiBaseUrl)}/mcp" : p.BalanceUrl;
        try
        {
            var client = httpFactory.CreateClient("llm-provider");

            // provider_health → состав платформ (живых/всего), флаг Available и окно «Провайдеры» (alive).
            // жива платформа с keys.healthy > 0
            (int Alive, int Total)? platforms = null;
            var available = false;
            if (await CallFreeLlmToolAsync(client, url, p.ApiKey, "provider_health", null, ct) is { } health
                && ParseFreeLlmHealth(health) is { } h)
            {
                platforms = h;
                available = h.Alive > 0;
            }

            // usage_summary range=24h → трафик за 24ч (часть Health)
            FreeLlmUsageData? usage = null;
            if (await CallFreeLlmToolAsync(client, url, p.ApiKey, "usage_summary", new { range = "24h" }, ct)
                is { } usageEl)
                usage = ParseFreeLlmUsageData(usageEl);

            // Оба вызова ничего не дали → баланса нет
            if (platforms is null && usage is null) return null;

            var value = platforms is { } pp ? $"{pp.Alive}/{pp.Total}" : null;
            // Unit "alive": числитель — живые платформы из всех, а не занято из лимита.
            // Не помечать это окно "count": фронт честно считал бы N/M выбором квоты и
            // помечал здоровый пул «Пределом» (exhausted при N=M)
            var windows = value is null ? null : new List<ProviderQuotaWindow>
            {
                new("Провайдеры", value, null, "alive")
            };
            return new ProviderBalance(available, "count", value ?? "", ResetsAt: null,
                Windows: windows, TrackHistory: false,
                Health: ComposeFreeLlmHealth(platforms, usage));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось получить баланс {p.Key}: {ex.Message}");
            return null;
        }
    }

    // Базовый URL FreeLLM без хвоста /v1 — MCP-ручка живёт в корне сервиса, а не под OpenAPI-префиксом
    private static string FreeLlmBase(string apiBaseUrl)
    {
        var b = apiBaseUrl.TrimEnd('/');
        const string suffix = "/v1";
        return b.EndsWith(suffix, StringComparison.OrdinalIgnoreCase) ? b[..^suffix.Length] : b;
    }

    // Один вызов tools/call к MCP FreeLLM: result.content[0].text — pretty-printed JSON, его и
    // возвращаем корневым элементом (Clone — переживает dispose внутреннего документа). null —
    // ответ не JSON-RPC, нет result/content/text или text не JSON (мусор). Таймаут 10с как у соседей
    private async Task<JsonElement?> CallFreeLlmToolAsync(HttpClient client, string url, string apiKey,
        string tool, object? arguments, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, url);
        req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", apiKey);
        req.Content = System.Net.Http.Json.JsonContent.Create(new
        {
            jsonrpc = "2.0",
            id = 1,
            method = "tools/call",
            @params = new { name = tool, arguments = arguments ?? new { } },
        });
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
        using var resp = await client.SendAsync(req, timeoutCts.Token);
        if (!resp.IsSuccessStatusCode) return null;
        using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
        if (!doc.RootElement.TryGetProperty("result", out var result) || result.ValueKind != JsonValueKind.Object)
            return null;
        if (!result.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array
            || content.GetArrayLength() == 0)
            return null;
        if (!content[0].TryGetProperty("text", out var t) || t.ValueKind != JsonValueKind.String)
            return null;
        var text = t.GetString();
        if (string.IsNullOrWhiteSpace(text)) return null;
        try { using var inner = JsonDocument.Parse(text!); return inner.RootElement.Clone(); }
        catch { return null; }
    }

    // Разбор provider_health FreeLLM (internal — под тестами): { "<platform>": { keys: {healthy, …},
    // … }, … }. Платформа жива, если keys.healthy > 0. Возвращаем (живых/всего); null — пусто/не объект
    internal static (int Alive, int Total)? ParseFreeLlmHealth(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object) return null;
        var alive = 0;
        var total = 0;
        foreach (var prop in root.EnumerateObject())
        {
            total++;
            if (prop.Value.ValueKind != JsonValueKind.Object) continue;
            if (!prop.Value.TryGetProperty("keys", out var keys) || keys.ValueKind != JsonValueKind.Object)
                continue;
            var healthy = ReadNumber(keys, "healthy");
            if (!double.IsNaN(healthy) && healthy > 0) alive++;
        }
        return total > 0 ? (alive, total) : null;
    }

    // Разбор usage_summary FreeLLM (internal — под тестами): { requests, success_rate }.
    // requests обязателен — без него данных нет; success_rate опционален. Health берёт оба.
    internal sealed record FreeLlmUsageData(double Requests24h, double? SuccessRate);

    internal static FreeLlmUsageData? ParseFreeLlmUsageData(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object) return null;
        var requests = ReadNumber(root, "requests");
        if (double.IsNaN(requests)) return null;
        var success = ReadNumber(root, "success_rate");
        return new FreeLlmUsageData(requests, double.IsNaN(success) ? null : success);
    }

    // Сборка Health FreeLLM из двух источников: provider_health (платформы) и usage_summary (трафик).
    // Health есть, если разобралось хоть что-то — фронт живёт без каждого поля по отдельности.
    internal static ProviderHealth? ComposeFreeLlmHealth((int Alive, int Total)? platforms, FreeLlmUsageData? usage)
    {
        if (platforms is null && usage is null) return null;
        return new ProviderHealth(usage?.Requests24h, usage?.SuccessRate,
            platforms?.Alive, platforms?.Total);
    }

    // Unix-время из числового поля; порог отличает миллисекунды от секунд (как у GLM).
    // Отсутствует/нечисловое/<=0/вне диапазона дат — null: непонятное время сброса гасит
    // ТОЛЬКО ResetsAt, а не окно и не весь баланс (иначе один кривой таймстемп оставлял
    // экран пустым при полностью разобранных процентах)
    private static DateTime? ReadUnixTime(JsonElement obj, string name)
    {
        var v = ReadNumber(obj, name);
        if (double.IsNaN(v) || v <= 0) return null;
        try
        {
            return v > 100_000_000_000d
                ? DateTimeOffset.FromUnixTimeMilliseconds((long)v).UtcDateTime
                : DateTimeOffset.FromUnixTimeSeconds((long)v).UtcDateTime;
        }
        catch (ArgumentOutOfRangeException) { return null; }
    }

    // Длительность окна в минутах по паре границ; неразобранные границы — null (неизвестна)
    private static double? SpanMinutes(JsonElement obj, string startName, string endName)
    {
        if (ReadUnixTime(obj, startName) is not { } start || ReadUnixTime(obj, endName) is not { } end)
            return null;
        var minutes = (end - start).TotalMinutes;
        return minutes > 0 ? minutes : null;
    }

    // Разбор ответа /usages Kimi (internal — под тестами). null — ни одного окна не разобрали.
    internal static ProviderBalance? ParseKimiUsages(JsonElement root)
    {
        // Недельное окно — корневое "usage" (длительность в ответе не приходит, она в контракте)
        var weekly = root.TryGetProperty("usage", out var usageEl) && usageEl.ValueKind == JsonValueKind.Object
            ? ParseKimiWindow(usageEl, WeekMinutes) : null;

        // Основное — самое короткое окно из limits[] (окно 300 мин = 5-часовое)
        KimiWindow? primary = null;
        if (root.TryGetProperty("limits", out var limitsEl) && limitsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in limitsEl.EnumerateArray())
            {
                if (!item.TryGetProperty("detail", out var detail) || detail.ValueKind != JsonValueKind.Object)
                    continue;
                var w = ParseKimiWindow(detail);
                if (w is null) continue;
                var minutes = WindowMinutes(item);
                // Окно неизвестной длины считаем самым длинным — короткое всегда выигрывает
                if (primary is null || (minutes ?? double.MaxValue) < (primary.Value.Minutes ?? double.MaxValue))
                    primary = w.Value with { Minutes = minutes };
            }
        }
        // Без limits[] живём на одном недельном окне — и подписываем его неделей, а не пятью
        // часами: длительность корневого usage задана контрактом эндпоинта
        var fromLimits = primary is not null;
        // Новый блок usages (наблюдён 04.12.2026): { limit_5h, limit_month_total, limit_month_code }
        // с used_ratio 0..1. В нём живут лимиты, которых нет в limits[]/usage, — месячные.
        // Без них карточка показывала свободные 5 часов при исчерпанном месяце
        var extra = KimiUsagesWindows(root);
        var fromUsages5h = false;
        if (primary is null && extra.FirstOrDefault(e => e.Kind == "5h") is { Kind: "5h", Window: var w5 })
        {
            primary = w5;
            fromUsages5h = true;
        }
        primary ??= weekly;
        if (primary is not { } p) return null;

        var fmt = (double v) => v.ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
        var windows = new List<ProviderQuotaWindow>
            { new(WindowLabel(p.Minutes), fmt(p.RemainingPct), p.ResetsAt, "percent", SpanMinutes: p.Minutes) };
        // Вторым окном отдаём неделю, только когда она не совпала с основным. Сравниваем
        // явно по значению и сбросу: равенство record struct тянет ещё и Minutes, из-за чего
        // совпавшее окно то задваивалось, то пропадало
        if (weekly is { } wk && (wk.RemainingPct != p.RemainingPct || wk.ResetsAt != p.ResetsAt))
            windows.Add(new ProviderQuotaWindow(WindowLabel(wk.Minutes), fmt(wk.RemainingPct), wk.ResetsAt,
                "percent", SpanMinutes: wk.Minutes));
        // Окна из usages, которых ещё нет: 5 часов уже есть основным, неделя — из корневого usage
        foreach (var (kind, label, win) in extra)
        {
            if (kind == "5h") continue;
            if (kind == "week" && weekly is not null) continue;
            windows.Add(new ProviderQuotaWindow(label, fmt(win.RemainingPct), win.ResetsAt,
                "percent", SpanMinutes: win.Minutes));
        }
        // Параллельные сессии — отдельное count-окно последним (после квотных): «занято/лимит».
        // limit и занятость (details.length) приходят строками — через ReadNumber, как весь ответ Kimi
        var parallel = KimiParallelWindow(root);
        if (parallel is not null) windows.Add(parallel);
        // Уровень подписки → поле PlanLabel (без приставки «Подписка:», её рисует интерфейс)
        var plan = KimiPlanLabel(root);
        // История — только по окну из limits[]: свалившись на недельное, мы писали бы в тот же
        // ряд проценты другого окна
        return new ProviderBalance(true, "%", fmt(p.RemainingPct), ResetsAt: p.ResetsAt, Windows: windows,
            TrackHistory: fromLimits || fromUsages5h, PlanLabel: plan);
    }

    // Окна блока usages Kimi: { "<имя>": { used_ratio: 0..1, reset_time: ISO } }. Вид окна —
    // по имени: 5h → пятичасовое, week → неделя, month → месяц (суффикс после month_ — уточнение
    // подписи: total — общий, code — кодовый). Неразобранная доля — окно пропускаем
    private static List<(string Kind, string Label, KimiWindow Window)> KimiUsagesWindows(JsonElement root)
    {
        var list = new List<(string, string, KimiWindow)>();
        if (!root.TryGetProperty("usages", out var usages) || usages.ValueKind != JsonValueKind.Object)
            return list;
        foreach (var prop in usages.EnumerateObject())
        {
            if (prop.Value.ValueKind != JsonValueKind.Object) continue;
            var ratio = ReadNumber(prop.Value, "used_ratio");
            if (double.IsNaN(ratio)) continue;
            DateTime? resetsAt = prop.Value.TryGetProperty("reset_time", out var rt) && rt.ValueKind == JsonValueKind.String
                && DateTimeOffset.TryParse(rt.GetString(), System.Globalization.CultureInfo.InvariantCulture,
                    System.Globalization.DateTimeStyles.AssumeUniversal
                    | System.Globalization.DateTimeStyles.AdjustToUniversal, out var parsed)
                    ? parsed.UtcDateTime : null;
            var name = prop.Name.ToLowerInvariant();
            var (kind, minutes, label) =
                name.Contains("5h") ? ("5h", 300.0, "5 часов")
                : name.Contains("week") ? ("week", WeekMinutes, "Неделя")
                : name.Contains("month") ? ("month", 30.0 * 24 * 60,
                    name.Contains("code") ? "Месяц · код" : "Месяц")
                : ("other", double.NaN, prop.Name);
            list.Add((kind, label, new KimiWindow(Math.Clamp((1 - ratio) * 100, 0, 100), resetsAt,
                double.IsNaN(minutes) ? null : minutes)));
        }
        return list;
    }

    // Одно окно квоты Kimi: остаток в процентах (нормализуем к 0..100, даже если limit ≠ 100),
    // сброс и длительность окна (null — неизвестна)
    private readonly record struct KimiWindow(double RemainingPct, DateTime? ResetsAt, double? Minutes);

    private static KimiWindow? ParseKimiWindow(JsonElement el, double? minutes = null)
    {
        var limit = ReadNumber(el, "limit");
        var remaining = ReadNumber(el, "remaining");
        // remaining может отсутствовать — выводим из limit − used
        if (double.IsNaN(remaining) && !double.IsNaN(limit))
        {
            var used = ReadNumber(el, "used");
            if (!double.IsNaN(used)) remaining = limit - used;
        }
        if (double.IsNaN(remaining) || double.IsNaN(limit) || limit <= 0) return null;

        // Время читаем как UTC даже без суффикса Z: RoundtripKind оставил бы Kind=Unspecified,
        // и ToUniversalTime() посчитал бы его локальным — сброс уезжал на часовой пояс машины
        DateTime? resetsAt = el.TryGetProperty("resetTime", out var rt) && rt.ValueKind == JsonValueKind.String
            && DateTimeOffset.TryParse(rt.GetString(), System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.AssumeUniversal
                | System.Globalization.DateTimeStyles.AdjustToUniversal, out var parsed)
                ? parsed.UtcDateTime : null;
        return new KimiWindow(Math.Clamp(remaining / limit * 100, 0, 100), resetsAt, minutes);
    }

    // Длительность окна limits[] в минутах (для выбора самого короткого); null — неизвестна
    private static double? WindowMinutes(JsonElement limitItem)
    {
        if (!limitItem.TryGetProperty("window", out var w) || w.ValueKind != JsonValueKind.Object)
            return null;
        var duration = ReadNumber(w, "duration");
        if (double.IsNaN(duration) || duration <= 0) return null;
        var unit = w.TryGetProperty("timeUnit", out var u) ? u.GetString() ?? "" : "";
        return unit.Contains("SECOND", StringComparison.OrdinalIgnoreCase) ? duration / 60
            : unit.Contains("HOUR", StringComparison.OrdinalIgnoreCase) ? duration * 60
            : unit.Contains("DAY", StringComparison.OrdinalIgnoreCase) ? duration * 24 * 60
            : duration; // TIME_UNIT_MINUTE и неизвестные считаем минутами
    }

    // Окно параллельных сессий Kimi: { parallel: { limit, details: [...] } } → count «занято/лимит»,
    // сброс неприменим. limit (строка) и длина details (массив) — неразбор хотя бы одного → null
    private static ProviderQuotaWindow? KimiParallelWindow(JsonElement root)
    {
        if (!root.TryGetProperty("parallel", out var par) || par.ValueKind != JsonValueKind.Object)
            return null;
        var limit = ReadNumber(par, "limit");
        if (double.IsNaN(limit) || limit <= 0) return null;
        var used = par.TryGetProperty("details", out var det) && det.ValueKind == JsonValueKind.Array
            ? (double)det.GetArrayLength() : double.NaN;
        if (double.IsNaN(used)) return null;
        return new ProviderQuotaWindow("Параллельные сессии", $"{(long)used}/{(long)limit}", null, "count");
    }

    // Уровень подписки Kimi (internal — под тестами): user.membership.level приходит как
    // LEVEL_<ИМЯ>; <ИМЯ> разворачиваем с большой буквы (LEVEL_ADVANCED → «Advanced»). Без
    // приставки «Подписка:» — её рисует интерфейс. Чужой формат уровня — null
    internal static string? KimiPlanLabel(JsonElement root)
    {
        if (!root.TryGetProperty("user", out var user) || user.ValueKind != JsonValueKind.Object
            || !user.TryGetProperty("membership", out var mem) || mem.ValueKind != JsonValueKind.Object
            || !mem.TryGetProperty("level", out var lvl) || lvl.ValueKind != JsonValueKind.String)
            return null;
        var level = lvl.GetString() ?? "";
        const string prefix = "LEVEL_";
        if (!level.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
            || level.Length <= prefix.Length)
            return null;
        var name = level[prefix.Length..]; // STANDARD, PRO, FREE …
        return char.ToUpperInvariant(name[0]) + name[1..].ToLowerInvariant();
    }

    // История баланса за последние дни — для графика на экране «Использование»
    public IReadOnlyList<ProviderBalanceSnapshot> GetSnapshots(string key)
    {
        var cache = _caches.GetOrAdd(key.ToLowerInvariant(), _ => new ProviderCache());
        lock (cache.UsageLock)
            return LoadSnapshots(key);
    }

    // Регистр ключа приводим здесь: реестр провайдеров регистронезависим, и без этого
    // /api/providers/MiniMax/usage писал бы один файл, а читал другой (на Linux — пустой график)
    // «#» аккаунта в имени файла заменяем: «provider-usage-opencode-go--2.json»
    private string UsagePath(string key) => Path.Combine(_dataDir,
        $"provider-usage-{key.ToLowerInvariant().Replace(LlmProviderConfig.AccountSeparator.ToString(), "--")}.json");
    // Прежнее имя файла истории DeepSeek — читаем, если нового ещё нет
    private string LegacyDeepSeekPath => Path.Combine(_dataDir, "deepseek-usage.json");

    private void RecordSnapshot(string key, ProviderCache cache, ProviderBalance balance)
    {
        // Точка не того окна в общий ряд не идёт: график «израсходовано окна» иначе прыгал бы
        // между шкалами разных окон (см. TrackHistory)
        if (!balance.TrackHistory) return;
        if (!double.TryParse(balance.TotalBalance,
            System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture,
            out var value)) return;
        try
        {
            lock (cache.UsageLock)
            {
                var list = LoadSnapshots(key);
                var cutoff = DateTime.UtcNow - SnapshotRetention;
                // Точки чужой валюты отбрасываем: смена ряда (у Kimi pay-per-token USD → квота
                // подписки в %) делает старую историю несопоставимой — график бы смешал шкалы
                list = list.Where(s => s.Timestamp >= cutoff && s.Currency == balance.Currency).ToList();
                // Кэш баланса живёт 5 мин — каждое обновление и есть естественный троттлинг
                list.Add(new ProviderBalanceSnapshot(DateTime.UtcNow, value, balance.Currency));
                File.WriteAllText(UsagePath(key), JsonSerializer.Serialize(list));
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось сохранить снапшот {key}: {ex.Message}");
        }
    }

    private List<ProviderBalanceSnapshot> LoadSnapshots(string key)
    {
        var path = UsagePath(key);
        if (!File.Exists(path) && string.Equals(key, "deepseek", StringComparison.OrdinalIgnoreCase)
            && File.Exists(LegacyDeepSeekPath))
            path = LegacyDeepSeekPath;
        try
        {
            if (File.Exists(path)
                && JsonSerializer.Deserialize<List<ProviderBalanceSnapshot>>(File.ReadAllText(path)) is { } list)
                return list;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[ProviderBalance] Не удалось прочитать снапшоты {key}: {ex.Message}");
        }
        return [];
    }
}
