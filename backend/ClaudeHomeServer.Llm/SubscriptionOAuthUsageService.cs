using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Services.Llm;

// Периодический опрос точной утилизации подписок Claude через OAuth-эндпоинт
// GET api.anthropic.com/api/oauth/usage (тот же источник, что интерактивный экран /usage CLI):
// в отличие от rate_limit_event, он отдаёт проценты ВСЕХ окон (5-часового, недельного,
// per-model Opus/Sonnet и перерасхода) с временем сброса — и без траты хода. Снимки пишутся
// в UsageService под ключ аккаунта, откуда их читают виджет «Использование» и вкладки
// аккаунтов на экране usage. rate_limit_event ходов остаётся вторым источником —
// в момент активности он свежее.
//
// Best-effort: основной аккаунт опрашивается токеном из ~/.claude/.credentials.json
// (его CLI обновляет сам — интерактивные сессии пользователя ходят этим профилем),
// дополнительные — access-токеном их изолированного профиля sub-{key}. Профильные креды
// CLI НЕ рефрешит (ходы пула идут setup-токеном из env, файл профиля не трогается),
// поэтому их обновляем МЫ: протухший access-токен меняется по refresh-токену через
// OAuth-эндпоинт — тем же путём, что сам CLI (см. TryRefreshProfileAsync). Иначе через
// 8 часов после `claude login` файл мёртв и опрос ловил вечный 401 («плашка про
// setup-токен» при живом логине). Не-2xx по аккаунту — пропуск тика с фиксацией
// статуса (401/403 = «токен не подходит», см. StatusOf) и логом при смене статуса:
// для такого аккаунта остаются данные warmup-хода и живых rate_limit_event.
public sealed partial class SubscriptionOAuthUsageService(
    ClaudeSubscriptionPool pool,
    UsageService usage,
    Llm.LlmProviderRegistry providers,
    IHttpClientFactory httpFactory,
    SubscriptionWindowMismatchGuard guard,
    IConfiguration config) : BackgroundService
{
    private const string Endpoint = "https://api.anthropic.com/api/oauth/usage";
    // OAuth-эндпоинт обмена refresh-токена и публичный client_id Claude Code —
    // те же значения, какими CLI сам продлевает свой логин (адрес — из бинаря CLI 2.1.287;
    // прежний console.anthropic.com отвечает 429 на любой запрос)
    private const string TokenEndpoint = "https://platform.claude.com/v1/oauth/token";
    private const string OAuthClientId = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
    // User-Agent продления: CLI продлевает логин голым axios без своего UA. С UA claude-code/…
    // (и браузерным) token-эндпоинт держит запрос в жёстком 429-бакете — продление не проходило
    // четыре дня (прод 2026-10-06, проверено фальшивым refresh-токеном: axios → 400, прочие → 429).
    // Эмпирика, не контракт: сломается снова — будет видно по статусу refresh_rate_limited
    internal const string RefreshUserAgent = "axios/1.8.4";
    private const int DefaultPollMinutes = 10;
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan StartupDelay = TimeSpan.FromSeconds(5);
    // Потолок экспоненциального backoff по 429: интервал удваивается с каждым
    // последовательным отказом, но не разрастается дольше часа
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromHours(1);
    // Версия CLI на случай, если `claude --version` недоступен: без User-Agent
    // claude-code/<версия> эндпоинт кладёт запрос в агрессивно лимитируемый бакет
    // (вечные 429 — issues #31021/#31637 в repo claude-code)
    private const string FallbackCliVersion = "2.1.169";

    // Статусы последнего опроса per-аккаунт: ok — эндпоинт отвечает; unauthorized —
    // токен не принят (401/403: setup-токен sk-ant-oat01 вместо полноценного логина
    // эндпоинт не пускает); error — прочий не-2xx. Читает /api/usage (плашка на вкладке).
    public const string StatusOk = "ok";
    public const string StatusUnauthorized = "unauthorized";
    public const string StatusError = "error";
    // rate_limited — эндпоинт ответил 429 на запрос usage: токен годный, но опрос упёрся
    // в лимит частоты (у setup-токена он около раза в час) и ждёт backoff
    public const string StatusRateLimited = "rate_limited";
    // refresh_rate_limited — 429 на ПРОДЛЕНИИ access-токена профиля: логин живой, повтор
    // идёт сам после backoff. Отдельно от rate_limited, чтобы вкладка не советовала claude login
    public const string StatusRefreshRateLimited = "refresh_rate_limited";

    private readonly ConcurrentDictionary<string, string> _status = new();

    // Версия статусов опроса: растёт на каждом SetStatus. Для инвалидации кэша /api/usage:
    // блок pollStatuses в ответе меняется только когда опрос поменял статус аккаунта.
    private long _version;
    public long Version => Interlocked.Read(ref _version);

    // Состояние backoff по ключу подписки: до какого момента не опрашивать
    // и сколько 429 подряд уже словили (для удвоения интервала)
    private readonly Dictionary<string, (DateTime AllowedAt, int Strikes)> _backoff = new();
    private string? _userAgent;
    private int _pollMinutes = DefaultPollMinutes;

    /// <summary>Статус последнего опроса аккаунта (null — поллер до него ещё не доходил).</summary>
    public string? StatusOf(string key) => _status.TryGetValue(key, out var s) ? s : null;

    /// <summary>Все известные статусы опроса — блок pollStatuses в /api/usage.</summary>
    public IReadOnlyDictionary<string, string> Statuses => _status;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!config.GetValue("ClaudeUsage:Enabled", true)) return;
        // Новый ключ ClaudeUsage:PollMinutes; прежний ClaudeSubscriptions:UsagePollMinutes
        // остаётся как fallback (его используют существующие конфиги и тесты)
        var minutes = config.GetValue("ClaudeUsage:PollMinutes",
            config.GetValue($"{ClaudeSubscriptionPool.Section}:UsagePollMinutes", DefaultPollMinutes));
        if (minutes <= 0) return;
        _pollMinutes = minutes;

        try
        {
            await Task.Delay(StartupDelay, stoppingToken);
            await PollAllAsync(stoppingToken);

            using var timer = new PeriodicTimer(TimeSpan.FromMinutes(minutes));
            while (await timer.WaitForNextTickAsync(stoppingToken))
                await PollAllAsync(stoppingToken);
        }
        catch (OperationCanceledException) { /* остановка приложения */ }
    }

    private async Task PollAllAsync(CancellationToken ct)
    {
        foreach (var (key, token, profileDir) in EnumerateAccounts())
        {
            if (ct.IsCancellationRequested) return;
            try
            {
                await PollAsync(key, token, profileDir, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[OAuthUsage] Опрос usage подписки '{key}' не удался: {ex.Message}");
            }
        }
    }

    // Основной аккаунт + дополнительные подписки пула с OAuth-токеном
    // (аккаунты на чистом ApiKey опросить нечем). ProfileDir не-null у аккаунтов,
    // чей токен взят из .credentials.json профиля — таким доступен рефреш.
    internal IEnumerable<(string Key, string Token, string? ProfileDir)> EnumerateAccounts()
    {
        // Запись "claude" в пуле уже покрывает primary-ключ профильным токеном — отдельный
        // опрос primary-веткой шёл бы ДРУГИМ токеном (env/конфиг/~/.claude, возможно другой
        // аккаунт) под тем же ключом: два источника перезаписывали бы снимки друг друга.
        // Одно окно — один источник.
        var primaryPooled = pool.All.Any(s => s.Key == ClaudeSubscriptionPool.PrimaryKey);
        if (!primaryPooled)
        {
            // ProfileDir у primary — всегда null: его .credentials.json делит живая
            // интерактивная сессия CLI пользователя. Refresh-токен одноразовый — наш рефреш
            // погасил бы его у CLI, а сорвавшаяся запись новой пары убила бы логин целиком.
            // Продлевает этот файл только сам CLI (ревью d04dcd2e, откат фикса df14723e).
            var primary = ResolvePrimaryToken();
            if (!string.IsNullOrWhiteSpace(primary))
                yield return (ClaudeSubscriptionPool.PrimaryKey, primary!, null);
        }

        foreach (var sub in pool.All)
        {
            // Полноценный access-токен из изолированного профиля подписки (если в нём
            // делали `claude login`) предпочтительнее setup-токена: его эндпоинт
            // отдаёт без часового лимита
            var profileDir = PoolProfileDir(sub.Key);
            var profileToken = ReadProfileCreds(profileDir)?.AccessToken;
            var token = !string.IsNullOrWhiteSpace(profileToken) ? profileToken : sub.OAuthToken;
            if (!string.IsNullOrWhiteSpace(token))
                yield return (sub.Key, token!, string.IsNullOrWhiteSpace(profileToken) ? null : profileDir);
        }
    }

    // Путь к изолированному профилю CLI подписки пула — единая точка правды на конкатенацию
    // "sub-{key}" (используется и опросом EnumerateAccounts, и LoginCommandFor).
    private string PoolProfileDir(string key) => Path.Combine(providers.ProfilesDir, "sub-" + key);

    // Готовая PowerShell-команда входа в профиль аккаунта — для плашки «нужен claude login»
    // на экране usage (кнопка «скопировать команду», фронт Киры). Null — у аккаунта нет
    // файлового профиля, куда логин имел бы смысл: primary НЕ в пуле и его токен реально
    // берётся из env/конфига — они перекроют вход, записанный в файл ~/.claude.
    public string? LoginCommandFor(string key)
    {
        if (key == ClaudeSubscriptionPool.PrimaryKey && !pool.All.Any(s => s.Key == ClaudeSubscriptionPool.PrimaryKey))
        {
            if (!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN")))
                return null;
            if (!string.IsNullOrWhiteSpace(config["Claude:OAuthToken"]))
                return null;
            return BuildLoginCommand(PrimaryProfileDir());
        }
        return BuildLoginCommand(PoolProfileDir(key));
    }

    private static string BuildLoginCommand(string profileDir)
        => $"$env:CLAUDE_CONFIG_DIR = \"{EscapePowerShellDoubleQuoted(profileDir)}\"; claude login";

    // Экранирование для PowerShell double-quoted строки: обратная кавычка — escape-символ
    // (экранируется первой), доллар и двойная кавычка иначе запустили бы интерполяцию
    // переменной или закрыли строку раньше времени.
    private static string EscapePowerShellDoubleQuoted(string value)
        => value.Replace("`", "``").Replace("\"", "`\"").Replace("$", "`$");

    // Токен основной подписки — В ТОМ ЖЕ порядке, в котором его берёт сам claude.exe
    // при запуске ходов: env CLAUDE_CODE_OAUTH_TOKEN (Program.cs кладёт туда
    // Claude:OAuthToken из конфига; прод задаёт env стартовым скриптом) перекрывает
    // логин ~/.claude. Иначе опрос уйдёт не в тот аккаунт, которым сервер реально ходит.
    private string? ResolvePrimaryToken()
    {
        var envToken = Environment.GetEnvironmentVariable("CLAUDE_CODE_OAUTH_TOKEN");
        if (!string.IsNullOrWhiteSpace(envToken)) return envToken;

        var cfgToken = config["Claude:OAuthToken"];
        if (!string.IsNullOrWhiteSpace(cfgToken)) return cfgToken;

        return ReadCredentialsAccessToken();
    }

    private string? ReadCredentialsAccessToken() => ReadProfileCreds(PrimaryProfileDir())?.AccessToken;

    private string PrimaryProfileDir()
        => config["ClaudeUserProfileDir"]
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude");

    // Креды профиля из .credentials.json: access-токен и средства его продления.
    internal sealed record ProfileCreds(string? AccessToken, string? RefreshToken, long? ExpiresAtMs)
    {
        // Запас 5 минут — не отправлять запрос токеном, который умрёт по дороге
        public bool Expired => ExpiresAtMs is { } ms
            && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= ms - 5 * 60_000;
    }

    private static ProfileCreds? ReadProfileCreds(string profileDir)
    {
        try
        {
            var credsPath = Path.Combine(profileDir, ".credentials.json");
            if (!File.Exists(credsPath)) return null;
            using var doc = JsonDocument.Parse(File.ReadAllText(credsPath));
            if (!doc.RootElement.TryGetProperty("claudeAiOauth", out var oauth)) return null;
            return new ProfileCreds(
                oauth.TryGetProperty("accessToken", out var at) ? at.GetString() : null,
                oauth.TryGetProperty("refreshToken", out var rt) ? rt.GetString() : null,
                oauth.TryGetProperty("expiresAt", out var ea) && ea.ValueKind == JsonValueKind.Number
                    ? ea.GetInt64() : null);
        }
        catch { return null; }
    }

    internal Task PollAsync(string key, string token, CancellationToken ct)
        => PollAsync(key, token, profileDir: null, ct);

    internal async Task PollAsync(string key, string token, string? profileDir, CancellationToken ct)
    {
        if (_backoff.TryGetValue(key, out var b) && DateTime.UtcNow < b.AllowedAt)
            return;

        // Заведомо протухший access-токен профиля продлеваем ДО запроса — не жечь
        // тик на гарантированный 401. Не больше ОДНОЙ попытки рефреша за тик: 429 token-эндпоинта —
        // скользящее окно, повторный залп только продлевает окно отказов.
        var refreshAttempted = false;
        RefreshResult? refresh = null;
        if (profileDir is not null && ReadProfileCreds(profileDir) is { Expired: true, RefreshToken.Length: > 0 })
        {
            refresh = await TryRefreshProfileAsync(key, profileDir, ct);
            refreshAttempted = true;
            if (refresh.Token is not null) token = refresh.Token;
        }

        // Рефреш упёрся в 429 — уводим аккаунт в общий backoff, не трогая usage-эндпоинт:
        // запрос протухшим токеном дал бы гарантированный 401 и лишний трафик. Раньше эта ветка
        // молчала — и продление тихо крутилось в 429 четыре дня (прод 2026-10-02..06). SetStatus —
        // строго ПОСЛЕ ApplyBackoff: текст лога берёт время следующей попытки из _backoff
        if (refresh is { RateLimited: true })
        {
            ApplyBackoff(key, b.Strikes, retryAfter: null);
            SetStatus(key, StatusRefreshRateLimited, 429);
            return;
        }

        var r = await SendUsageRequestAsync(token, ct);

        // Токен отвергнут при непротухшем expiresAt (отзыв, рассинхрон часов) — одна
        // попытка продлиться по refresh-токену и повторить; дальше честный unauthorized
        if (r.Code is 401 or 403 && profileDir is not null && !refreshAttempted)
        {
            refresh = await TryRefreshProfileAsync(key, profileDir, ct);
            if (refresh.Token is not null)
                r = await SendUsageRequestAsync(refresh.Token, ct);
        }

        if (r.Code == 429)
        {
            ApplyBackoff(key, b.Strikes, r.RetryAfter);
            // Раньше 429 уходил в backoff молча: процентов нет, плашки нет, в логе пусто
            SetStatus(key, StatusRateLimited, r.Code);
            return;
        }
        if (r.Code is < 200 or >= 300)
        {
            // 401/403 — токен не подходит (setup-токен вместо полноценного логина;
            // живой 403 «Request not allowed» именно от sk-ant-oat01) и рефреш не помог.
            // Прочие коды — временная ошибка эндпоинта. У аккаунта остаются прежние снимки.
            SetStatus(key, r.Code is 401 or 403 ? StatusUnauthorized : StatusError, r.Code);
            return;
        }
        _backoff.Remove(key); // успех — вернуться к обычному интервалу опроса
        SetStatus(key, StatusOk);

        using var doc = JsonDocument.Parse(r.Body!);
        RecordWindows(key, doc.RootElement);

        // Свежий oauth-снимок записан — сверить сброс окна с setup-токеном того же ключа
        // (сторож чужого setup-токена). Этот тик идёт независимо от простоя аккаунта,
        // поэтому ловит расхождение и у активно используемых подписок
        await guard.CheckAsync(key);
    }

    // Экспоненциальный backoff по 429: интервал ×2 с каждым отказом подряд, потолок час;
    // Retry-After сервера (если пришёл) уважаем как есть
    private void ApplyBackoff(string key, int prevStrikes, TimeSpan? retryAfter)
    {
        var strikes = prevStrikes + 1;
        var backoff = TimeSpan.FromMinutes(Math.Min(
            _pollMinutes * Math.Pow(2, strikes), MaxBackoff.TotalMinutes));
        _backoff[key] = (DateTime.UtcNow + (retryAfter ?? backoff), strikes);
    }

    private sealed record UsageResponse(int Code, TimeSpan? RetryAfter, string? Body);

    // Итог попытки рефреша: Token — свежий access-токен (null — не продлилось),
    // RateLimited — эндпоинт ответил 429 (окно бакета, повторять в этом тике нельзя)
    private sealed record RefreshResult(string? Token, bool RateLimited = false);

    private async Task<UsageResponse> SendUsageRequestAsync(string token, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(RequestTimeout);

        var client = httpFactory.CreateClient("anthropic-oauth");
        using var req = new HttpRequestMessage(HttpMethod.Get, Endpoint);
        req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {token}");
        req.Headers.TryAddWithoutValidation("anthropic-beta", "oauth-2025-04-20");
        req.Headers.TryAddWithoutValidation("User-Agent", await ResolveUserAgentAsync(cts.Token));

        using var resp = await client.SendAsync(req, cts.Token);
        var body = resp.IsSuccessStatusCode ? await resp.Content.ReadAsStringAsync(cts.Token) : null;
        return new UsageResponse((int)resp.StatusCode, resp.Headers.RetryAfter?.Delta, body);
    }

    // Продление access-токена профиля по refresh-токену — тем же путём, что сам CLI:
    // POST platform.claude.com/v1/oauth/token с client_id Claude Code и UA axios (RefreshUserAgent). Свежая пара
    // пишется обратно в .credentials.json (остальные поля файла сохраняются как есть).
    // Token=null — продлить не вышло: нет refresh-токена, эндпоинт отверг, файл не читается.
    private async Task<RefreshResult> TryRefreshProfileAsync(string key, string profileDir, CancellationToken ct)
    {
        try
        {
            var credsPath = Path.Combine(profileDir, ".credentials.json");
            if (!File.Exists(credsPath)) return new RefreshResult(null);
            var root = JsonNode.Parse(await File.ReadAllTextAsync(credsPath, ct)) as JsonObject;
            var oauth = root?["claudeAiOauth"] as JsonObject;
            var refreshToken = oauth?["refreshToken"]?.GetValue<string>();
            if (string.IsNullOrWhiteSpace(refreshToken)) return new RefreshResult(null);

            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(RequestTimeout);

            var client = httpFactory.CreateClient("anthropic-oauth");
            using var req = new HttpRequestMessage(HttpMethod.Post, TokenEndpoint)
            {
                Content = new StringContent(JsonSerializer.Serialize(new
                {
                    grant_type = "refresh_token",
                    refresh_token = refreshToken,
                    client_id = OAuthClientId,
                }), Encoding.UTF8, "application/json"),
            };
            req.Headers.TryAddWithoutValidation("User-Agent", RefreshUserAgent);

            using var resp = await client.SendAsync(req, cts.Token);
            if (resp.StatusCode == System.Net.HttpStatusCode.TooManyRequests)
                return new RefreshResult(null, RateLimited: true); // окно бакета — молча ждать backoff
            if (!resp.IsSuccessStatusCode)
            {
                // Не чаще раза: дальше тик всё равно кончится 401 и SetStatus залогирует
                // unauthorized однократно — повторять отказ рефреша каждые 10 минут незачем
                if (StatusOf(key) != StatusUnauthorized)
                    Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': рефреш токена отвергнут (HTTP {(int)resp.StatusCode}) — " +
                        "нужен `claude login` в профиле подписки");
                return new RefreshResult(null);
            }

            using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(cts.Token));
            var access = doc.RootElement.TryGetProperty("access_token", out var at) ? at.GetString() : null;
            if (string.IsNullOrWhiteSpace(access)) return new RefreshResult(null);
            var newRefresh = doc.RootElement.TryGetProperty("refresh_token", out var rt) ? rt.GetString() : null;
            var expiresIn = doc.RootElement.TryGetProperty("expires_in", out var ei)
                && ei.ValueKind == JsonValueKind.Number ? ei.GetInt64() : 0;

            oauth!["accessToken"] = access;
            if (!string.IsNullOrWhiteSpace(newRefresh)) oauth["refreshToken"] = newRefresh;
            if (expiresIn > 0)
                oauth["expiresAt"] = DateTimeOffset.UtcNow.AddSeconds(expiresIn).ToUnixTimeMilliseconds();

            await WriteCredentialsAsync(credsPath, root!.ToJsonString(new JsonSerializerOptions { WriteIndented = true }), ct);
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': access-токен профиля продлён по refresh-токену");
            return new RefreshResult(access);
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': рефреш токена не удался: {ex.Message}");
            return new RefreshResult(null);
        }
    }

    // Запись свежей пары в .credentials.json. Атомарно через .tmp + rename: недописанный файл
    // не должен убить логин профиля. Но если файл — bind-mount (прод: креды профилей примонтированы
    // поштучно), rename поверх него даёт EBUSY, а refresh-токен уже израсходован: не записать пару =
    // потерять логин (claude-1, 2026-11-30). Поэтому при IOException пишем в тот же файл на месте.
    internal static async Task WriteCredentialsAsync(string credsPath, string json, CancellationToken ct,
        Action<string, string>? move = null)
    {
        var tmp = credsPath + ".tmp";
        await File.WriteAllTextAsync(tmp, json, ct);
        try
        {
            (move ?? ((s, d) => File.Move(s, d, overwrite: true)))(tmp, credsPath);
        }
        catch (IOException)
        {
            await File.WriteAllTextAsync(credsPath, json, CancellationToken.None);
            File.Delete(tmp);
        }
    }

    // Лог не чаще раза на аккаунт: только при смене статуса (иначе 401 каждые 10 минут
    // засорял бы журнал). Токен в лог не пишем никогда.
    private void SetStatus(string key, string status, int httpCode = 0)
    {
        var prev = _status.TryGetValue(key, out var p) ? p : null;
        _status[key] = status;
        if (prev == status) return;
        Interlocked.Increment(ref _version);
        if (status == StatusUnauthorized)
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': HTTP {httpCode} — токен не принят эндпоинтом usage " +
                "(setup-токен вместо полноценного входа?); нужен `claude login` в профиле подписки");
        else if (status == StatusRateLimited)
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': HTTP 429 — эндпоинт usage ограничил частоту опроса " +
                $"(у setup-токена лимит около раза в час; без него — `claude login` в профиле подписки); " +
                $"следующая попытка после {_backoff[key].AllowedAt.ToLocalTime():HH:mm}");
        else if (status == StatusRefreshRateLimited)
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': HTTP 429 на продлении access-токена профиля — " +
                $"следующая попытка после {_backoff[key].AllowedAt.ToLocalTime():HH:mm}");
        else if (status == StatusError)
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': HTTP {httpCode}");
        else if (prev is not null)
            Console.Error.WriteLine($"[OAuthUsage] аккаунт '{key}': опрос восстановился");
    }

    // Для тестов: не дёргать `claude --version` при опросе
    internal void OverrideUserAgent(string ua) => _userAgent = ua;

    // User-Agent claude-code/<версия установленного CLI> — обязателен (см. FallbackCliVersion).
    // Версию узнаём один раз за жизнь процесса (ClaudeCliVersion).
    private async Task<string> ResolveUserAgentAsync(CancellationToken ct)
    {
        if (_userAgent is not null) return _userAgent;
        var version = await ClaudeHomeServer.Services.Execution.ClaudeCliVersion.GetAsync().WaitAsync(ct) ?? FallbackCliVersion;
        return _userAgent = $"claude-code/{version}";
    }

    // Динамический перебор окон ответа: любое свойство-объект с utilization/resets_at —
    // окно лимита (five_hour, seven_day, per-model seven_day_opus/sonnet/fable и любые
    // будущие подхватываются без правок кода); extra_usage устроен иначе — разбирается отдельно.
    private void RecordWindows(string key, JsonElement root)
    {
        foreach (var prop in root.EnumerateObject())
        {
            if (prop.Value.ValueKind != JsonValueKind.Object) continue;
            if (prop.Name == "extra_usage") RecordExtraUsage(key, root);
            else if (IsLimitWindow(prop.Name)) RecordWindow(key, prop.Name, prop.Value);
        }
    }

    // Окна лимитов — только five_hour и seven_day / seven_day_<модель>: новые per-model окна
    // подхватываются без правок, а посторонние объекты ответа — нет. Прод 30.09: эндпоинт
    // отдаёт недокументированный nimbus_quill (utilization 0, без сброса) — кодовое имя
    // Anthropic, а не лимит; всеядный разбор выводил его на пилюлю вечным «0%».
    internal static bool IsLimitWindow(string name)
        => name is "five_hour" or "seven_day" || name.StartsWith("seven_day_", StringComparison.Ordinal);

    // Окно из ответа: { "utilization": 51.0 (проценты), "resets_at": ISO }.
    private void RecordWindow(string key, string window, JsonElement w)
    {
        var utilization = w.TryGetProperty("utilization", out var u) && u.ValueKind == JsonValueKind.Number
            ? u.GetDouble() / 100.0 : (double?)null;
        var resetsAt = w.TryGetProperty("resets_at", out var r) && r.ValueKind == JsonValueKind.String
            ? r.GetString() : null;
        if (utilization is null && resetsAt is null) return;

        usage.Record(window, utilization, "allowed", isUsingOverage: false, resetsAt, subscriptionKey: key, source: "oauth");
    }

    // Перерасход: { "is_enabled": bool, "monthly_limit": N, "used_credits": N, "utilization": 0..100 }.
    // Пишем отдельным окном extra_usage (рендер на фронте общий, по limitType);
    // выключенный перерасход не показываем вовсе — не шуметь у тех, кому он не нужен.
    private void RecordExtraUsage(string key, JsonElement root)
    {
        if (!root.TryGetProperty("extra_usage", out var e) || e.ValueKind != JsonValueKind.Object) return;
        if (!e.TryGetProperty("is_enabled", out var en) || en.ValueKind != JsonValueKind.True) return;

        var utilization = e.TryGetProperty("utilization", out var u) && u.ValueKind == JsonValueKind.Number
            ? u.GetDouble() / 100.0 : (double?)null;
        if (utilization is null) return;

        // isUsingOverage не ставим: окно и так называется «Перерасход», а флаг красил бы
        // его в danger при любой ненулевой трате — уровень тревоги пусть идёт по проценту
        usage.Record("extra_usage", utilization, "allowed", isUsingOverage: false,
            resetsAt: null, subscriptionKey: key, source: "oauth");
    }
}
