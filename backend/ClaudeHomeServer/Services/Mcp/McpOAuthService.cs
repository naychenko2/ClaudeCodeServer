using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Mcp;

/// <summary>Что отдаём фронту после старта входа: адрес окна провайдера и ключ pending-записи.</summary>
public sealed record McpOAuthStart(string AuthorizeUrl, string State, string RedirectUri);

/// <summary>Итог обмена кода: ключ сервера нужен странице callback, чтобы адресовать postMessage.</summary>
public sealed record McpOAuthCompleted(string ServerId, string ServerKey, string RedirectUri);

/// <summary>Класс отказа входа: по нему решают код и тесты, текст — только для человека.</summary>
public enum McpOAuthFailure
{
    Other,
    /// <summary>Сервер авторизации не ответил ни на один запрос.</summary>
    Unreachable,
    /// <summary>Сервер не объявил регистрацию клиента (DCR) — нужен ручной client_id.</summary>
    RegistrationUnsupported,
}

/// <summary>Беда, о которой человеку надо сказать словами (400 или страница callback).</summary>
public class McpOAuthException(string message, McpOAuthFailure failure = McpOAuthFailure.Other)
    : Exception(message)
{
    public McpOAuthFailure Failure { get; } = failure;

    /// <summary>
    /// HTTP-код отказа провайдера, если отказ пришёл ответом сервера (token endpoint,
    /// DCR). null — сетевой сбой, таймаут или разбор ответа. По нему отрицательный кэш
    /// refresh делит провалы: 4xx — провайдер отверг сам refresh-токен (invalid_grant),
    /// до нового входа не повторяем; 5xx и остальное — временный сбой, короткий backoff.
    /// </summary>
    internal int? HttpStatus { get; init; }
}

/// <summary>
/// OAuth 2.1 для внешних MCP-серверов по спеке MCP (2025-03-26 / 2025-06-18):
/// discovery (401 → WWW-Authenticate → protected-resource → authorization-server),
/// Dynamic Client Registration (RFC 7591), Authorization Code + PKCE S256 + resource
/// (RFC 8707), обновление токена перед ходом.
///
/// Топология продукта — бэкенд на хосте, UI открывается откуда угодно, — упирается
/// в redirect_uri: он обязан совпасть у трёх сторон (DCR, /authorize, обмен кода).
/// Канонический адрес берём из <c>Mcp:PublicBaseUrl</c>, а без настройки — origin
/// того запроса, которым человек нажал «Войти»: между стартом и callback он меняться
/// не может, и сервер сверяет точное совпадение.
///
/// Токены наружу не выходят никогда: в реестре лежит ссылка на запись McpSecretStore,
/// DTO отдаёт только срок и признак «токены есть» (McpServerMapper).
/// </summary>
public class McpOAuthService(
    McpRegistry registry,
    McpSecretStore secrets,
    McpStatusStore statuses,
    IHttpClientFactory httpFactory,
    IConfiguration config,
    ILogger<McpOAuthService> log)
{
    /// <summary>Имя тихого HTTP-клиента: чужой authorization server лежит штатно.</summary>
    public const string HttpClientName = "mcp-oauth";

    /// <summary>Путь страницы, на которую провайдер возвращает код.</summary>
    public const string CallbackPath = "/api/mcp/oauth/callback";

    // Окно, за которое человек успевает пройти вход у провайдера
    private static readonly TimeSpan PendingTtl = TimeSpan.FromMinutes(10);

    // Рефрешим не в момент истечения, а чуть раньше: ход только стартует, и токен,
    // живущий последние секунды, протухнет прямо посреди работы CLI
    private static readonly TimeSpan RefreshMargin = TimeSpan.FromMinutes(1);

    private readonly TimeSpan _timeout = TimeSpan.FromSeconds(
        Math.Clamp(config.GetValue("Mcp:OAuthTimeoutSeconds", 20), 1, 120));

    // Discovery обходит несколько адресов подряд (проба 401 + well-known кандидаты ресурса
    // и authorization server) — без своего таймаута на попытку общий таймаут одного запроса
    // (_timeout выше) складывается по недоступному хосту в минуты. Общий потолок на всю
    // цепочку — на случай, если кандидатов набежит больше, чем закладывались, по образцу
    // Mcp:ProbeTimeoutSeconds у McpProbeService.
    // internal-поля с прежними дефолтами конфигурации: тесты сокращают их и ждут события,
    // а не реальных секунд (conventions.md, паттерн «интервал — опция, ожидание — событие»);
    // продуктовые значения не меняются — их держит тест на дефолт.
    internal TimeSpan DiscoveryTimeout = TimeSpan.FromSeconds(
        Math.Clamp(config.GetValue("Mcp:OAuthDiscoveryTimeoutSeconds", 5), 1, 30));

    internal TimeSpan DiscoveryOverallTimeout = TimeSpan.FromSeconds(
        Math.Clamp(config.GetValue("Mcp:OAuthDiscoveryOverallTimeoutSeconds", 20), 5, 60));

    private readonly string? _publicBaseUrl = config["Mcp:PublicBaseUrl"]?.TrimEnd('/');

    // state → незавершённый вход. Только в памяти: рестарт сервера обрывает вход, и это
    // честно — verifier переживать рестарт не должен
    private readonly ConcurrentDictionary<string, Pending> _pending = new(StringComparer.Ordinal);

    // Один рефреш на (владелец, сервер): параллельные ходы иначе сожгут refresh-токен
    // друг друга — часть серверов выдаёт его одноразовым
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _refreshGates = new(StringComparer.Ordinal);

    // Отрицательный кэш провалов refresh-токена (прод-инцидент 2026-12-11, Higgsfield:
    // отозванный refresh-токен давал ~300 запросов к clerk.higgsfield.ai в час, и каждый
    // вызов сериализовался на _refreshGates — открытие чата p95 12 с, GET …/state p50 2.8 с).
    // Ключ тот же, что у _refreshGates: (ownerId, record.Id). Только в памяти: рестарт
    // снимает кэш — после него один запрос на отпечаток уйдёт в сеть, это честная цена
    // рестарта против получаса шторма.
    private readonly ConcurrentDictionary<string, RefreshFailure> _refreshFailures = new(StringComparer.Ordinal);

    // Backoff временных отказов refresh (сеть/5xx/таймаут): длинный, чтобы гасить шторм
    // вызовов, короткий, чтобы восстанавливаться своим ходом без нового входа. Мёртвый
    // (4xx) refresh окном не связан — он мёртв, пока refresh-токен в секрете не сменится.
    internal TimeSpan RefreshFailureBackoff = TimeSpan.FromSeconds(60);

    // Шов для тестов: backoff проверяется подстановкой часов, а не реальным ожиданием
    // (тот же паттерн, что у DiscoveryTimeout — internal-поле с дефолтом продукта).
    internal Func<DateTime> Clock = () => DateTime.UtcNow;

    // Запомненный провал refresh-токена. Отпечаток — SHA-256 токена, не сам токен
    // (секрет в память/лог не кладём); At — момент записи провала; Fatal — провайдер
    // отверг сам refresh-токен (4xx): до нового входа повторять нечего.
    private sealed record RefreshFailure(string Fingerprint, DateTime At, bool Fatal);

    private sealed record Pending(
        string OwnerId, string ServerId, string Verifier, string RedirectUri,
        string TokenEndpoint, string ClientId, string? ClientSecretRef, string Resource,
        DateTime ExpiresAt);

    // ── redirect_uri ─────────────────────────────────────────────────────────────────

    /// <summary>
    /// Адрес возврата: настроенный публичный URL либо origin запроса. Настройка сильнее —
    /// на удалённом доступе UI и бэкенд смотрят наружу под одним именем, а origin вкладки
    /// может оказаться туннелем, о котором провайдер не знает.
    /// </summary>
    public string ResolveRedirectUri(string requestOrigin) =>
        (string.IsNullOrWhiteSpace(_publicBaseUrl) ? requestOrigin.TrimEnd('/') : _publicBaseUrl) + CallbackPath;

    // ── старт входа ──────────────────────────────────────────────────────────────────

    /// <summary>
    /// Готовит вход: discovery, при необходимости DCR, сохранение настроек клиента
    /// в записи и pending-запись под state. Возвращает адрес окна провайдера.
    /// </summary>
    public async Task<McpOAuthStart> StartAsync(string ownerId, McpServerRecord record,
        string redirectUri, McpOAuthClientInput? input, CancellationToken ct = default)
    {
        // Свой адрес возврата — для серверов, которые принимают только http://127.0.0.1:PORT/…:
        // до нашего callback код не доедет, человек копирует его из адресной строки
        // и заканчивает вход через POST …/oauth/complete
        if (Trim(input?.RedirectUri) is { } custom) redirectUri = custom;
        if (record.Transport == McpTransport.Stdio)
            throw new McpOAuthException("OAuth есть только у http/sse-серверов");
        if (string.IsNullOrWhiteSpace(record.Url)
            || !Uri.TryCreate(record.Url, UriKind.Absolute, out var serverUrl))
            throw new McpOAuthException("У записи не задан адрес сервера");

        CleanupPending();

        var oauth = record.Auth.OAuth ?? new McpOAuthConfig();
        var (issuer, endpoints) = await DiscoverWithinBudgetAsync(serverUrl, oauth, ct);

        // Сохранённый redirect_uri мог разойтись с актуальным (смена домена, туннель,
        // переезд пути — случай Higgsfield 2026-09-15: собственный callback появился
        // позже, клиент был зарегистрирован под общий /api/mcp/oauth/callback).
        // Без проверки authorize уедет со старым client_id и новым redirect_uri —
        // провайдер отбивает «redirect_uri does not match any pre-registered url»
        // и повторный «Войти» не помогает. Ручной client_id из формы всегда побеждает:
        // это явное решение человека, дальше он сам отвечает за соответствие своему
        // провайдеру. Refresh-токен лежит в той же McpSecretEntry, что и access
        // (через AccessTokenRef), — повторный DCR его не задевает.
        //
        // Расхождение она диагностирует, но НЕ лечит автоматически: у Clerk DCR по
        // client_name возвращает прежнего клиента с прежним списком адресов, новый
        // redirect_uri в этот список не попадает (см. HiggsfieldInstanceController —
        // лечение там: привести адрес к зарегистрированному, т.е. взять общий
        // callback McpOAuthService.CallbackPath).
        var manualClientId = Trim(input?.ClientId);
        var storedRedirect = Trim(oauth.RedirectUri);
        var currentRedirect = Trim(redirectUri);
        var redirectMismatch = storedRedirect is not null
            && currentRedirect is not null
            && !string.Equals(storedRedirect, currentRedirect, StringComparison.OrdinalIgnoreCase);

        // Сбрасываем client_id только когда можем его перерегистрировать: при наличии
        // registration_endpoint у провайдера (DCR) идём в RegisterClientAsync. Если DCR
        // нет — провайдер сам решает, зарегистрированы ли у него оба адреса возврата;
        // откатываемся на сохранённый client_id иначе вход сломался бы требованием
        // «впиши client_id вручную», хотя прежний уже годен (находка ревью Глеба,
        // задача 39a034c7).
        var hasDcr = !string.IsNullOrWhiteSpace(endpoints.RegistrationEndpoint);
        var clientId = manualClientId
            ?? (redirectMismatch && hasDcr ? null : Trim(oauth.ClientId));
        // Сбрасываем секрет вместе с client_id: при redirectMismatch идём в DCR, а новый
        // клиент может оказаться публичным (DCR без client_secret) — оставшийся
        // ClientSecretRef от старого клиента привёл бы к отправке чужого секрета в обмене
        // кода. Сейчас не стреляет (Higgsfield — публичный Clerk-клиент), но логически
        // обязательно держать пары в унисон. Без DCR прежний клиент пригоден — секрет
        // оставляем.
        var clientSecretRef = (manualClientId is null && redirectMismatch && hasDcr)
            ? null
            : oauth.ClientSecretRef;
        if (manualClientId is null && redirectMismatch)
        {
            if (hasDcr)
                log.LogWarning(
                    "OAuth-клиент «{Key}» зарегистрирован под «{Old}», запрошен «{New}» — перерегистрация",
                    record.Key, storedRedirect, currentRedirect);
            else
                log.LogWarning(
                    "OAuth-клиент «{Key}» зарегистрирован под «{Old}», запрошен «{New}» — DCR недоступна, пробуем прежний client_id",
                    record.Key, storedRedirect, currentRedirect);
        }
        if (Trim(input?.ClientSecret) is { } freshSecret)
            clientSecretRef = secrets.Set(ownerId, freshSecret);

        // Что именно запросим у провайдера. Приоритет:
        // - input.Scopes — явно заданный человеком набор (всегда побеждает, и при DCR, и без);
        // - иначе scope из ответа DCR — то, что сервер фактически выдал нашему клиенту
        //   (RFC 7591 §3.2.1: при отличии от запрошенного сервер возвращает его здесь);
        // - иначе null — провайдер применит дефолт клиента (заведомо разрешённый).
        // Никогда не подставляем endpoints.ScopesSupported: это возможности СЕРВЕРА,
        // а не права КЛИЕНТА. У Clerk (Higgsfield) провайдер отбивает authorize
        // до формы согласия, если клиент просит хоть один scope, который ему не выдан.
        List<string>? authorizeScopes;
        if (clientId is null)
        {
            var registered = await RegisterClientAsync(endpoints, redirectUri,
                input?.Scopes ?? oauth.Scopes, ct);
            clientId = registered.ClientId;
            if (registered.ClientSecret is { Length: > 0 } secret)
                clientSecretRef = secrets.SetEntry(ownerId, McpSecretEntry.Plain(secret), clientSecretRef);
            authorizeScopes = input?.Scopes ?? SplitScopes(registered.Scope);
        }
        else
        {
            // Ручной client_id — DCR не было, за набор отвечает человек (или прежняя запись).
            // Прежний oauth.Scopes здесь допустим: он задан человеком и не отравлен фолбэком.
            authorizeScopes = input?.Scopes ?? oauth.Scopes;
        }

        // Настройки клиента переживают неудачный вход: повторный «Войти» не станет
        // регистрировать в провайдере ещё одного клиента. Scopes в запись кладём ровно то,
        // на что опирался authorize: либо явный ввод человека, либо ответ DCR. Если
        // ничего из этого не известно — кладём null: повторный вход должен перерегистрировать
        // клиента с нуля, а не пробить теми же scope, что отказали в прошлый раз.
        var updated = SaveAuth(ownerId, record, auth =>
        {
            auth.Kind = McpAuthKind.OAuth2;
            auth.OAuth = new McpOAuthConfig
            {
                AuthorizationServer = issuer.ToString(),
                TokenEndpoint = endpoints.TokenEndpoint,
                ClientId = clientId,
                ClientSecretRef = clientSecretRef,
                Scopes = authorizeScopes,
                AccessTokenRef = oauth.AccessTokenRef,
                ExpiresAt = oauth.ExpiresAt,
                RedirectUri = redirectUri,
            };
        });

        var state = McpPkce.CreateState();
        var verifier = McpPkce.CreateVerifier();
        var resource = CanonicalResource(serverUrl);
        _pending[state] = new Pending(ownerId, updated.Id, verifier, redirectUri,
            endpoints.TokenEndpoint, clientId!, clientSecretRef, resource,
            DateTime.UtcNow.Add(PendingTtl));

        var query = new Dictionary<string, string?>
        {
            ["response_type"] = "code",
            ["client_id"] = clientId,
            ["redirect_uri"] = redirectUri,
            ["state"] = state,
            ["code_challenge"] = McpPkce.Challenge(verifier),
            ["code_challenge_method"] = "S256",
            ["resource"] = resource,
            ["scope"] = authorizeScopes is { Count: > 0 } ? string.Join(' ', authorizeScopes) : null,
        };
        return new McpOAuthStart(AppendQuery(endpoints.AuthorizationEndpoint, query), state, redirectUri);
    }

    // ── завершение входа ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Меняет код на токены. <paramref name="expectedOwnerId"/> задан — путь ручной вставки
    /// кода, и state обязан принадлежать этому владельцу; callback провайдера приходит без
    /// JWT, там авторизация — сам state (непредсказуемый и одноразовый).
    /// </summary>
    public async Task<McpOAuthCompleted> CompleteAsync(string? state, string? code,
        string? expectedOwnerId = null, string? expectedServerId = null, string? arrivedAt = null,
        CancellationToken ct = default)
    {
        CleanupPending();
        if (string.IsNullOrWhiteSpace(state) || string.IsNullOrWhiteSpace(code))
            throw new McpOAuthException("Провайдер вернул неполный ответ — повтори вход");
        // Одноразовость: код повторно не примут, а зависшая запись — лишний verifier в памяти
        if (!_pending.TryRemove(state, out var pending))
            throw new McpOAuthException("Вход не найден или истёк — начни заново");
        if (pending.ExpiresAt <= DateTime.UtcNow)
            throw new McpOAuthException("Вход истёк — начни заново");
        // Чужой владелец или чужая запись — проверяем ДО обмена: код одноразовый, и после
        // обмена «не тот сервер» означало бы уже записанные не туда токены
        if (expectedOwnerId is not null && !string.Equals(expectedOwnerId, pending.OwnerId, StringComparison.Ordinal))
            throw new McpOAuthException("Вход не найден или истёк — начни заново");
        // Адрес возврата между стартом и callback меняться не может. Сверяем только когда
        // он выведен из origin запроса: при настроенном Mcp:PublicBaseUrl бэкенд может
        // стоять за прокси, и фактический Host законно отличается от публичного имени
        if (arrivedAt is not null && string.IsNullOrWhiteSpace(_publicBaseUrl)
            && !string.Equals(arrivedAt, pending.RedirectUri, StringComparison.OrdinalIgnoreCase))
            throw new McpOAuthException("Ответ пришёл на другой адрес — начни вход заново");
        if (expectedServerId is not null && !string.Equals(expectedServerId, pending.ServerId, StringComparison.Ordinal))
            throw new McpOAuthException("Код относится к другому серверу — начни вход заново");

        var record = registry.Get(pending.OwnerId, pending.ServerId)
            ?? throw new McpOAuthException("Сервер удалён, пока шёл вход");

        var form = new Dictionary<string, string>
        {
            ["grant_type"] = "authorization_code",
            ["code"] = code,
            ["redirect_uri"] = pending.RedirectUri,
            ["client_id"] = pending.ClientId,
            ["code_verifier"] = pending.Verifier,
            ["resource"] = pending.Resource,
        };
        var token = await RequestTokenAsync(pending.TokenEndpoint, form,
            pending.OwnerId, pending.ClientSecretRef, ct);

        var saved = StoreTokens(pending.OwnerId, record, token);
        statuses.Remove(pending.OwnerId, saved.Key); // прежнее «нужен вход» больше не правда
        return new McpOAuthCompleted(saved.Id, saved.Key, pending.RedirectUri);
    }

    // ── обновление токена ────────────────────────────────────────────────────────────

    /// <summary>
    /// Актуальная запись с живым токеном; null — нужен вход (токенов нет либо рефреш
    /// провалился). Вызывается перед сборкой конфига хода и перед пробой: молчаливая
    /// работа с протухшим токеном давала бы 401 у каждого инструмента.
    /// </summary>
    public async Task<McpServerRecord?> EnsureFreshAsync(string ownerId, McpServerRecord record,
        CancellationToken ct = default)
    {
        if (record.Auth.Kind != McpAuthKind.OAuth2) return record;
        if (!NeedsRefresh(ownerId, record, out var entry))
            return entry is null ? MarkNeedsAuth(ownerId, record, "Сервер не авторизован — нужен вход") : record;

        var gateKey = ownerId + "\n" + record.Id;

        // Быстрый путь ДО замка: провал refresh-токена уже запомнен — не становимся в
        // очередь семафора и не идём в сеть (прод-инцидент 2026-12-11: мёртвый refresh
        // Higgsfield — каждый вызов делал HTTP-запрос ~0.3–0.4 с и сериализовался
        // на _refreshGates). Под замком та же проверка повторится — на случай гонки.
        if (entry?.RefreshToken is { Length: > 0 } blockedToken && RefreshBlocked(gateKey, blockedToken))
            return MarkNeedsAuth(ownerId, record, "Не удалось обновить токен — нужен вход");

        var gate = _refreshGates.GetOrAdd(gateKey, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            // Пока ждали замок, соседний ход мог обновить токен — перечитываем запись
            var current = registry.Get(ownerId, record.Id) ?? record;
            if (!NeedsRefresh(ownerId, current, out var fresh))
                return fresh is null ? MarkNeedsAuth(ownerId, current, "Сервер не авторизован — нужен вход") : current;

            var oauth = current.Auth.OAuth!;
            if (fresh!.RefreshToken is not { Length: > 0 } refreshToken)
                return MarkNeedsAuth(ownerId, current, "Срок токена истёк, обновить нечем — нужен вход");
            if (oauth.TokenEndpoint is not { Length: > 0 } tokenEndpoint
                || oauth.ClientId is not { Length: > 0 } clientId)
                return MarkNeedsAuth(ownerId, current, "Настройки OAuth неполны — нужен вход");

            // Под замком — та же проверка кэша: пока ждали очередь, соседний ход мог
            // зафиксировать тот же провал
            if (RefreshBlocked(gateKey, refreshToken))
                return MarkNeedsAuth(ownerId, current, "Не удалось обновить токен — нужен вход");

            var form = new Dictionary<string, string>
            {
                ["grant_type"] = "refresh_token",
                ["refresh_token"] = refreshToken,
                ["client_id"] = clientId,
            };
            if (current.Url is { Length: > 0 } url && Uri.TryCreate(url, UriKind.Absolute, out var serverUrl))
                form["resource"] = CanonicalResource(serverUrl);
            if (oauth.Scopes is { Count: > 0 } scopes) form["scope"] = string.Join(' ', scopes);

            try
            {
                var token = await RequestTokenAsync(tokenEndpoint, form, ownerId, oauth.ClientSecretRef, ct);
                // Провайдер вправе не прислать новый refresh — старый остаётся в силе
                return StoreTokens(ownerId, current, token with { RefreshToken = token.RefreshToken ?? refreshToken });
            }
            catch (McpOAuthException ex)
            {
                // Запоминаем провал: следующие вызовы не будут повторять поход в сеть
                RecordRefreshFailure(gateKey, current, refreshToken, ex);
                return MarkNeedsAuth(ownerId, current, "Не удалось обновить токен — нужен вход");
            }
        }
        finally { gate.Release(); }
    }

    /// <summary>
    /// Синхронная обёртка для сборки конфига хода (провайдер там синхронный). Ход и так
    /// стартует секундами, а без свежего токена сервер всё равно пришлось бы снять.
    /// </summary>
    public McpServerRecord? EnsureFresh(string ownerId, McpServerRecord record)
    {
        if (record.Auth.Kind != McpAuthKind.OAuth2) return record;
        try
        {
            using var cts = new CancellationTokenSource(_timeout + TimeSpan.FromSeconds(5));
            return EnsureFreshAsync(ownerId, record, cts.Token).GetAwaiter().GetResult();
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Обновление токена MCP-сервера «{Key}» сорвалось", record.Key);
            return MarkNeedsAuth(ownerId, record, "Не удалось обновить токен — нужен вход");
        }
    }

    // Токен есть и живёт — рефреш не нужен. entry = null означает «токенов нет вовсе»
    private bool NeedsRefresh(string ownerId, McpServerRecord record, out McpSecretEntry? entry)
    {
        entry = record.Auth.OAuth?.AccessTokenRef is { Length: > 0 } tokenRef
            ? secrets.ResolveEntry(ownerId, tokenRef) : null;
        if (entry?.Value is not { Length: > 0 }) { entry = null; return false; }
        var expires = entry.ExpiresAt ?? record.Auth.OAuth?.ExpiresAt;
        return expires is not null && expires <= DateTime.UtcNow.Add(RefreshMargin);
    }

    // «Нужен вход» — видимое состояние, а не тихий пропуск: плитка сервера должна гореть
    private McpServerRecord? MarkNeedsAuth(string ownerId, McpServerRecord record, string error)
    {
        statuses.RecordAuthFailure(ownerId, record.Key, error);
        return null;
    }

    // Блокировка провала refresh-токена: быстрый путь до замка и повтор под замком.
    // Блок привязан к отпечатку refresh-токена, который лежит в секрете СЕЙЧАС: новый
    // вход (StoreTokens) меняет токен — отпечаток другой, блок снят сам собой. Мёртвый
    // (4xx) refresh в сеть не пускаем вовсе; временный сбой — только внутри backoff-окна
    // (полуинтервал: ровно на границе попытка уже разрешена).
    private bool RefreshBlocked(string gateKey, string refreshToken)
    {
        if (!_refreshFailures.TryGetValue(gateKey, out var failure)) return false;
        if (!string.Equals(failure.Fingerprint, RefreshFingerprint(refreshToken), StringComparison.Ordinal))
            return false;
        return failure.Fatal || Clock() - failure.At < RefreshFailureBackoff;
    }

    // Запись провала refresh-токена. В журнал — одно предупреждение на отпечаток,
    // а не на каждый вызов: повторами журнал забивается ровно так же, как штормом
    // запросов (прод-инцидент 2026-12-11 — ~300 «не обновился» в час).
    private void RecordRefreshFailure(string gateKey, McpServerRecord record,
        string refreshToken, McpOAuthException ex)
    {
        var fingerprint = RefreshFingerprint(refreshToken);
        var alreadyKnown = _refreshFailures.TryGetValue(gateKey, out var previous)
                           && previous.Fingerprint == fingerprint;
        var fatal = ex.HttpStatus is >= 400 and < 500;
        _refreshFailures[gateKey] = new RefreshFailure(fingerprint, Clock(), fatal);
        if (alreadyKnown) return;

        var pause = fatal
            ? ". Повторные обновления отключены до нового входа"
            : $". Повторим через {RefreshFailureBackoff.TotalSeconds:0} с";
        log.LogWarning("Токен MCP-сервера «{Key}» не обновился: {Error}{Pause}",
            record.Key, ex.Message, pause);
    }

    // Отпечаток refresh-токена: SHA-256, а не сам токен — секрет в память и логи
    // не кладём; отпечаток необратим и для сверки «тот же ли токен» хватает.
    private static string RefreshFingerprint(string refreshToken) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(refreshToken)));

    // ── discovery ────────────────────────────────────────────────────────────────────

    // Отметка «хоть один запрос discovery получил HTTP-ответ» — своя на каждый вход
    private sealed class DiscoveryReach { public bool Responded; }

    // Общий потолок на всю цепочку discovery. Каждый шаг внутри (GetJsonAsync,
    // ProbeResourceMetadataUrlAsync) сам глотает сетевые ошибки и таймауты попытки и просто
    // переходит к следующему кандидату — при недоступном хосте DiscoverAsync поэтому не
    // бросает исключение, а тихо доезжает до дефолтных путей спеки, у которых нет DCR.
    // «Не отвечает» решаем по факту: ни один запрос не получил ответа. Потолок сам по себе
    // признаком не годится — если попытки кончились по своим таймаутам раньше него, код
    // уезжал в регистрацию и говорил «не поддерживает автоматическую регистрацию»
    private async Task<(Uri Issuer, McpOAuthEndpoints Endpoints)> DiscoverWithinBudgetAsync(
        Uri serverUrl, McpOAuthConfig oauth, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(DiscoveryOverallTimeout);
        var reach = new DiscoveryReach();
        // Вниз по цепочке идут оба токена: cts.Token — рабочий (сеть отменяется и бюджетом,
        // и «Стопом»), ct — хостовый, по нему guard'ы отличают «Стоп» от внутреннего бюджета.
        // Без этого разделения внутренний бюджет выглядел бы отменой хоста, а «Стоп» —
        // молчанием сервера.
        var result = await DiscoverAsync(serverUrl, oauth, reach, cts.Token, ct);
        if (!ct.IsCancellationRequested && cts.IsCancellationRequested)
            throw new McpOAuthException(
                $"Сервер авторизации не отвечает (проверка адресов заняла больше {DiscoveryOverallTimeout.TotalSeconds:0} с)",
                McpOAuthFailure.Unreachable);
        if (!ct.IsCancellationRequested && !reach.Responded)
            throw new McpOAuthException(
                "Сервер авторизации не отвечает — ни один адрес discovery не ответил",
                McpOAuthFailure.Unreachable);
        return result;
    }

    // Адрес authorization server и его эндпоинты. Уже найденный issuer не ищем заново:
    // повторный вход после отзыва доступа не должен зависеть от того, отвечает ли сервер 401
    private async Task<(Uri Issuer, McpOAuthEndpoints Endpoints)> DiscoverAsync(
        Uri serverUrl, McpOAuthConfig oauth, DiscoveryReach reach,
        CancellationToken ct, CancellationToken hostCt)
    {
        var issuer = await FindIssuerAsync(serverUrl, oauth, reach, ct, hostCt);
        foreach (var candidate in McpOAuthDiscovery.AuthorizationServerCandidates(issuer))
        {
            var metadata = await GetJsonAsync(candidate, reach, ct, hostCt);
            if (metadata is { } json) return (issuer, McpOAuthDiscovery.EndpointsFrom(json, issuer));
        }
        // Метаданных нет — по спеке остаются дефолтные пути
        return (issuer, McpOAuthDiscovery.DefaultEndpoints(issuer));
    }

    private async Task<Uri> FindIssuerAsync(Uri serverUrl, McpOAuthConfig oauth, DiscoveryReach reach,
        CancellationToken ct, CancellationToken hostCt)
    {
        if (oauth.AuthorizationServer is { Length: > 0 } known
            && Uri.TryCreate(known, UriKind.Absolute, out var knownUri)) return knownUri;

        var metadataUrl = await ProbeResourceMetadataUrlAsync(serverUrl, reach, ct, hostCt);
        var candidates = metadataUrl is null
            ? McpOAuthDiscovery.ProtectedResourceCandidates(serverUrl)
            : [metadataUrl, .. McpOAuthDiscovery.ProtectedResourceCandidates(serverUrl)];

        foreach (var candidate in candidates)
        {
            if (await GetJsonAsync(candidate, reach, ct, hostCt) is not { } json) continue;
            if (McpOAuthDiscovery.AuthorizationServerFrom(json) is not { } server) continue;
            if (Uri.TryCreate(server, UriKind.Absolute, out var uri)) return uri;
        }
        // Метаданных ресурса нет — считаем сам сервер и его authorization server одним хостом
        return new Uri(serverUrl.GetLeftPart(UriPartial.Authority));
    }

    // 401 от самого MCP-сервера: в WWW-Authenticate лежит адрес метаданных ресурса
    private async Task<string?> ProbeResourceMetadataUrlAsync(Uri serverUrl, DiscoveryReach reach,
        CancellationToken ct, CancellationToken hostCt)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, serverUrl)
            {
                Content = new StringContent(McpProbeProtocol.InitializeRequest(), Encoding.UTF8, "application/json"),
            };
            request.Headers.TryAddWithoutValidation("Accept", "application/json, text/event-stream");
            using var response = await DiscoveryClient().SendAsync(request, ct);
            reach.Responded = true;
            if (response.StatusCode is not (HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)) return null;
            return McpOAuthDiscovery.ResourceMetadataFrom(
                response.Headers.WwwAuthenticate.Select(h => h.ToString()));
        }
        // «Стоп» хоста — не молчание сервера: он не должен продолжаться в дисквери
        // дальше, как и в любом другом месте входа (тот же guard, что в RegisterClientAsync).
        // Проверяем хостовый токен, а не рабочий: срабатывание внутреннего бюджета discovery
        // — не отмена хоста, оно называется ниже по факту «ни один адрес не ответил».
        catch (OperationCanceledException) when (hostCt.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            return null; // молчащий сервер не отменяет вход — идём по дефолтным путям
        }
    }

    private async Task<JsonElement?> GetJsonAsync(string url, DiscoveryReach reach,
        CancellationToken ct, CancellationToken hostCt)
    {
        try
        {
            using var response = await DiscoveryClient().GetAsync(url, ct);
            reach.Responded = true;
            if (!response.IsSuccessStatusCode) return null;
            var body = await response.Content.ReadAsStringAsync(ct);
            using var document = JsonDocument.Parse(body);
            return document.RootElement.Clone();
        }
        // Тот же порядок, что у ProbeResourceMetadataUrlAsync: отмена хоста идёт наверх,
        // тихий пропуск — только молчанию или битому ответу самого сервера.
        catch (OperationCanceledException) when (hostCt.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException)
        {
            return null;
        }
    }

    // ── регистрация клиента (RFC 7591) ───────────────────────────────────────────────

    // Scope — то, что сервер фактически выдал клиенту (RFC 7591 §3.2.1). Приходит
    // пробело-разделённой строкой в ответе /register и отличается от запрошенного,
    // если провайдер урезал набор. Это ЕДИНСТВЕННЫЙ безопасный набор для authorize:
    // scopes_supported описывает возможности сервера, а не права нашего клиента.
    private sealed record RegisteredClient(string ClientId, string? ClientSecret, string? Scope);

    private async Task<RegisteredClient> RegisterClientAsync(McpOAuthEndpoints endpoints,
        string redirectUri, List<string>? scopes, CancellationToken ct)
    {
        if (endpoints.RegistrationEndpoint is not { Length: > 0 } endpoint)
            throw new McpOAuthException(
                "Сервер не поддерживает автоматическую регистрацию — впиши client_id вручную",
                McpOAuthFailure.RegistrationUnsupported);

        var payload = new Dictionary<string, object?>
        {
            ["client_name"] = "AI Home",
            ["redirect_uris"] = new[] { redirectUri },
            ["grant_types"] = new[] { "authorization_code", "refresh_token" },
            ["response_types"] = new[] { "code" },
            // Публичный клиент с PKCE: секрет бэкенду не нужен, а серверы, которые всё же
            // его выдают, присылают его в ответе — тогда используем client_secret_post
            ["token_endpoint_auth_method"] = "none",
            ["scope"] = scopes is { Count: > 0 } ? string.Join(' ', scopes) : null,
        };

        HttpResponseMessage response;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
            {
                Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
            };
            response = await Client().SendAsync(request, ct);
        }
        // TaskCanceledException от таймаута несёт бесполезное для человека «A task was
        // canceled» — называем настоящую причину, а не пересказываем исключение
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new McpOAuthException("Сервер авторизации не отвечает — регистрация клиента не выполнена",
                McpOAuthFailure.Unreachable);
        }
        catch (HttpRequestException ex)
        {
            throw new McpOAuthException("Регистрация клиента не удалась: " + ex.Message);
        }

        using (response)
        {
            var body = await response.Content.ReadAsStringAsync(ct);
            if (!response.IsSuccessStatusCode)
                throw new McpOAuthException(
                    $"Сервер отказал в регистрации клиента ({(int)response.StatusCode}) — впиши client_id вручную");
            try
            {
                using var document = JsonDocument.Parse(body);
                var root = document.RootElement;
                if (!root.TryGetProperty("client_id", out var id) || id.ValueKind != JsonValueKind.String)
                    throw new McpOAuthException("Сервер не вернул client_id — впиши его вручную");
                var secret = root.TryGetProperty("client_secret", out var s) && s.ValueKind == JsonValueKind.String
                    ? s.GetString() : null;
                // RFC 7591 §3.2.1: scope при отличии от запрошенного. Отсутствие — null,
                // и тогда в authorize параметр scope не шлём вовсе (провайдер применит
                // дефолт клиента).
                var scope = root.TryGetProperty("scope", out var sc) && sc.ValueKind == JsonValueKind.String
                    ? sc.GetString() : null;
                return new RegisteredClient(id.GetString()!, secret, scope);
            }
            catch (JsonException)
            {
                throw new McpOAuthException("Ответ регистрации не разобран — впиши client_id вручную");
            }
        }
    }

    // ── токены ───────────────────────────────────────────────────────────────────────

    /// <summary>Ответ token endpoint. Наружу не выходит — живёт до записи в McpSecretStore.</summary>
    private sealed record TokenResponse(string AccessToken, string? RefreshToken,
        DateTime? ExpiresAt, string? Scope, string? TokenType);

    private async Task<TokenResponse> RequestTokenAsync(string tokenEndpoint,
        Dictionary<string, string> form, string ownerId, string? clientSecretRef, CancellationToken ct)
    {
        if (clientSecretRef is { Length: > 0 } && secrets.Resolve(ownerId, clientSecretRef) is { Length: > 0 } secret)
            form["client_secret"] = secret;

        HttpResponseMessage response;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, tokenEndpoint)
            {
                Content = new FormUrlEncodedContent(form),
            };
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            response = await Client().SendAsync(request, ct);
        }
        // Тот же порядок, что у RegisterClientAsync выше: таймаут называется таймаутом
        // (TaskCanceledException несёт бесполезное «A task was canceled»), недоступность —
        // недоступностью, а «Стоп» хоста не прикинется отказом сервера токенов: он уходит
        // наверх как отмена и не красит плитку «нужен вход».
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new McpOAuthException("Сервер токенов не отвечает — токен не получен",
                McpOAuthFailure.Unreachable);
        }
        catch (HttpRequestException ex)
        {
            throw new McpOAuthException("Сервер токенов недоступен: " + ex.Message);
        }

        using (response)
        {
            var body = await response.Content.ReadAsStringAsync(ct);
            if (!response.IsSuccessStatusCode)
                // Код отказа несём в исключении: 4xx — провайдер отверг сам refresh-токен
                // (отрицательный кэш блокирует повторы до нового входа), 5xx — временный сбой
                throw new McpOAuthException(
                    $"Сервер отказал в выдаче токена ({(int)response.StatusCode}): {ErrorFrom(body)}")
                { HttpStatus = (int)response.StatusCode };
            try
            {
                using var document = JsonDocument.Parse(body);
                var root = document.RootElement;
                if (!root.TryGetProperty("access_token", out var access) || access.ValueKind != JsonValueKind.String)
                    throw new McpOAuthException("Сервер не вернул access_token");
                DateTime? expiresAt = root.TryGetProperty("expires_in", out var expires)
                                      && expires.TryGetInt32(out var seconds) && seconds > 0
                    ? DateTime.UtcNow.AddSeconds(seconds) : null;
                return new TokenResponse(
                    access.GetString()!,
                    Str(root, "refresh_token"), expiresAt, Str(root, "scope"), Str(root, "token_type"));
            }
            catch (JsonException)
            {
                throw new McpOAuthException("Ответ сервера токенов не разобран");
            }
        }

        static string? Str(JsonElement node, string name) =>
            node.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

        static string ErrorFrom(string body)
        {
            try
            {
                using var document = JsonDocument.Parse(body);
                var root = document.RootElement;
                var error = root.TryGetProperty("error_description", out var d) && d.ValueKind == JsonValueKind.String
                    ? d.GetString()
                    : root.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String
                        ? e.GetString() : null;
                return error ?? "ответ без описания";
            }
            catch (JsonException) { return "ответ без описания"; }
        }
    }

    // Токены — в стор (ссылка сохраняется, чтобы рефреш не правил реестр), срок и scope —
    // в запись. AuthVersion растёт внутри registry.Update: заголовок запекается в конфиг
    // на старте CLI, и без смены сигнатуры живой процесс остался бы со старым токеном.
    private McpServerRecord StoreTokens(string ownerId, McpServerRecord record, TokenResponse token)
    {
        // Новая пара токенов — новый вход или удачный refresh: отрицательный кэш провалов
        // refresh-токена утратил силу. Чистим запись и при том же refresh-токене
        // (провайдер вправе выдать прежний при повторном входе): отпечаток не сменился,
        // и блок мёртвого refresh остался бы навсегда.
        _refreshFailures.TryRemove(ownerId + "\n" + record.Id, out _);

        var oauth = record.Auth.OAuth ?? new McpOAuthConfig();
        var tokenRef = secrets.SetEntry(ownerId, new McpSecretEntry
        {
            Value = token.AccessToken,
            RefreshToken = token.RefreshToken,
            ExpiresAt = token.ExpiresAt,
            Scope = token.Scope,
            TokenType = token.TokenType,
        }, oauth.AccessTokenRef);

        return SaveAuth(ownerId, record, auth =>
        {
            auth.Kind = McpAuthKind.OAuth2;
            auth.OAuth = new McpOAuthConfig
            {
                AuthorizationServer = oauth.AuthorizationServer,
                TokenEndpoint = oauth.TokenEndpoint,
                ClientId = oauth.ClientId,
                ClientSecretRef = oauth.ClientSecretRef,
                Scopes = token.Scope is { Length: > 0 }
                    ? token.Scope.Split(' ', StringSplitOptions.RemoveEmptyEntries).ToList()
                    : oauth.Scopes,
                AccessTokenRef = tokenRef,
                ExpiresAt = token.ExpiresAt,
                RedirectUri = oauth.RedirectUri,
            };
        });
    }

    // Правка авторизации записи через штатный Update — он же поднимает AuthVersion.
    // Черновик собираем копией: Update заменяет запись целиком, и урезанный черновик
    // стёр бы env, headers и флаги доступности.
    private McpServerRecord SaveAuth(string ownerId, McpServerRecord record, Action<McpAuthConfig> apply)
    {
        var draft = JsonSerializer.Deserialize<McpServerRecord>(JsonSerializer.Serialize(record))!;
        draft.Auth ??= new McpAuthConfig();
        apply(draft.Auth);
        try
        {
            return registry.Update(ownerId, record.Id, draft)
                   ?? throw new McpOAuthException("Сервер удалён, пока шёл вход");
        }
        catch (InvalidOperationException ex)
        {
            throw new McpOAuthException(ex.Message);
        }
    }

    // ── мелочи ───────────────────────────────────────────────────────────────────────

    private HttpClient Client()
    {
        var client = httpFactory.CreateClient(HttpClientName);
        client.Timeout = _timeout;
        return client;
    }

    // Короткий таймаут одной попытки discovery — DiscoveryTimeout, а не общий _timeout
    private HttpClient DiscoveryClient()
    {
        var client = httpFactory.CreateClient(HttpClientName);
        client.Timeout = DiscoveryTimeout;
        return client;
    }

    // Идентификатор ресурса (RFC 8707) — адрес MCP-сервера без фрагмента и без query
    private static string CanonicalResource(Uri serverUrl) =>
        serverUrl.GetLeftPart(UriPartial.Path).TrimEnd('/');

    private static string AppendQuery(string url, Dictionary<string, string?> query)
    {
        var parts = query
            .Where(kv => !string.IsNullOrEmpty(kv.Value))
            .Select(kv => Uri.EscapeDataString(kv.Key) + "=" + Uri.EscapeDataString(kv.Value!));
        return url + (url.Contains('?') ? "&" : "?") + string.Join("&", parts);
    }

    private static string? Trim(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    // RFC 6749 §3.3 и RFC 7591 §3.2.1: scope в ответе регистрации — строка,
    // разделённая пробелами. Пустая строка и пробелы по краям — не набор.
    private static List<string>? SplitScopes(string? scope) =>
        string.IsNullOrWhiteSpace(scope)
            ? null
            : scope.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();

    private void CleanupPending()
    {
        var now = DateTime.UtcNow;
        foreach (var (state, pending) in _pending)
            if (pending.ExpiresAt <= now) _pending.TryRemove(state, out _);
    }
}

/// <summary>
/// Ручные настройки из формы: client_id/secret — для серверов, которые DCR не умеют,
/// RedirectUri — для тех, кто принимает только loopback-адрес.
/// </summary>
public sealed record McpOAuthClientInput(string? ClientId, string? ClientSecret,
    List<string>? Scopes, string? RedirectUri = null);
