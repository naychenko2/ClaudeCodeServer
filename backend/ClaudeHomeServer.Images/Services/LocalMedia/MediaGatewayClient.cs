using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Вид отказа шлюза: адаптер шва картинок мапит их в Busy/Failed, админ-ручка проверки
// связи — в причину по-русски. Различать причины полезно («ключ отозван» ≠ «очередь занята»)
public enum MediaGatewayFailure
{
    // 401/403: ключ инсталляции отозван или неверен
    Unauthorized,

    // Сеть, таймаут или 5xx: медиа-сервер недоступен
    Unavailable,

    // 429 busy: очередь шлюза занята — «попробуй позже»
    Busy,

    // 429 rate_limited: исчерпан лимит частоты по ключу; RetryAfterSeconds — когда повторять
    RateLimited,

    // Задача с таким id чужая или несуществующая (404)
    NotFound,

    // Прочий 4xx: шлюз отверг запрос (невалидное тело, потолок)
    Rejected,

    // Шлюз ответил, но ответ не разобрать: не-JSON, мусорные типы, чужая версия протокола
    InvalidResponse,
}

// Отказ клиента медиа-шлюза: текст — для человека и модели, Kind — для маппинга вызывающим,
// RetryAfterSeconds — срок ожидания из заголовка Retry-After (только у RateLimited)
public sealed class MediaGatewayException(string message, MediaGatewayFailure kind, Exception? inner = null)
    : Exception(message, inner)
{
    public MediaGatewayFailure Kind { get; } = kind;

    public int? RetryAfterSeconds { get; init; }
}

// Тонкий HTTP-клиент медиа-шлюза (ADR-044): health/capabilities/queue/submit/poll/result/cancel.
// В отличие от ComfyClient ходит ЧЕРЕЗ egress-прокси — шлюз внешний боевой инстанс, а не
// соседний сервис на loopback. Только https (http допустим лишь для loopback в тестах);
// короткие таймауты на каждый вызов.
//
// Ответы НЕДОВЕРЕННЫЕ: потолки на размер тела и JSON, разбор через TryGetValue (GetValue на
// мусоре бросает), исключение из разбора наружу не выходит — всё сводится к
// MediaGatewayException. Отмены вызывающего пробрасываются; повторный poll идемпотентен (GET).
public sealed class MediaGatewayClient(IHttpClientFactory http, LocalMediaProviderSettingsStore settings)
{
    public const string HttpClientName = "local-media-gateway";

    // Схема заголовка авторизации — совпадает с MediaGatewayKeyHandler.TokenPrefix (Main):
    // Images не может ссылаться на Main, литерал продублирован намеренно; контракт —
    // MediaGatewayProtocol (Core), схема заголовка его часть
    public const string AuthTokenPrefix = "MediaKey ";

    // Потолок JSON-ответа: health/capabilities/queue/status — маленькие снимки,
    // 1 МиБ с большим запасом
    public const int MaxJsonBodyBytes = 1024 * 1024;

    // Потолок результата: те же 64 МиБ, что и тело запроса (MediaGatewayProtocol.MaxRequestBytes);
    // JSON-обёртка с base64 раздувает тело на треть — потолок JSON-разбора результата с запасом
    public const int MaxResultBytes = MediaGatewayProtocol.MaxRequestBytes;
    public const int MaxResultJsonBytes = (int)(MediaGatewayProtocol.MaxRequestBytes * 1.5);

    // Потолки разбора недоверенного JSON
    private const int MaxModels = 64;
    private const int MaxOps = 16;
    private const int MaxEtaEntries = 256;
    private const int MaxQueuePositions = 1024;
    private const int MaxResultFiles = 16;

    // Короткие таймауты на вызов: снимки — секунды, постановка с загрузкой входов — минута,
    // выкачка результата — две
    private static readonly TimeSpan SnapshotTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan SubmitTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan ResultTimeout = TimeSpan.FromSeconds(120);

    // Тело запроса — camelCase: шлюз валидирует имена полей по whitelist'у camelCase-имен
    // свойств DTO (MediaGatewayController.AllowedFields), PascalCase-умолчание сериализатора
    // не проходит — «Поле «Op» не входит в контракт шлюза v1» (дефект 923a2aba: режим gateway
    // не работал вовсе). Разбор ответов ручной (JsonNode) и уже по camelCase-ключам,
    // совпадающим с сериализацией контроллера
    private static readonly JsonSerializerOptions RequestJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        // Null-поля не шлём: шлюз старой версии отвергает неизвестное поле (mediaType) по белому списку
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
    };

    // GET /v1/health — живость стенда и версия протокола
    public async Task<MediaGatewayHealthResponse> GetHealthAsync(CancellationToken ct)
    {
        var root = await SendJsonAsync((c, t) => c.GetAsync("v1/health", t), "проверка связи", SnapshotTimeout, ct);
        var version = RequireVersion(root);
        return new MediaGatewayHealthResponse(Str(root?["status"]) ?? "ok", version);
    }

    // GET /v1/capabilities — что шлюз умеет: модели, операции, таблица ETA
    public async Task<MediaGatewayCapabilitiesResponse> GetCapabilitiesAsync(CancellationToken ct)
    {
        var root = await SendJsonAsync((c, t) => c.GetAsync("v1/capabilities", t), "чтение возможностей", SnapshotTimeout, ct);
        var version = RequireVersion(root);

        var models = new List<string>();
        if (root?["models"] is JsonArray modelList)
            foreach (var item in modelList)
            {
                if (models.Count >= MaxModels) break;
                if (item is JsonValue v && v.TryGetValue<string>(out var s) && s.Length > 0) models.Add(s);
            }

        var ops = new List<string>();
        if (root?["ops"] is JsonArray opList)
            foreach (var item in opList)
            {
                if (ops.Count >= MaxOps) break;
                if (item is JsonValue v && v.TryGetValue<string>(out var s) && s.Length > 0) ops.Add(s);
            }

        var eta = new List<MediaGatewayEtaEntry>();
        if (root?["eta"] is JsonArray etaList)
            foreach (var item in etaList)
            {
                if (eta.Count >= MaxEtaEntries) break;
                if (item is not JsonObject o) continue;
                var model = Str(o["model"]);
                var op = Str(o["op"]);
                if (model is null || op is null) continue;
                eta.Add(new MediaGatewayEtaEntry(model, op,
                    Int(o["images"]) ?? 0, Int(o["count"]) ?? 0, Int(o["etaSeconds"]) ?? 0));
            }

        return new MediaGatewayCapabilitiesResponse(version, models, ops, eta,
            ParseVideoCapabilities(root?["video"]));
    }

    // Секция видео capabilities (v2, М3): белый список моделей и таблица ETA. Мусор
    // пропускается, не исключение; у шлюза v1 секции нет — null
    private static MediaGatewayVideoCapabilities? ParseVideoCapabilities(JsonNode? node)
    {
        if (node is not JsonObject o) return null;

        var models = new List<MediaGatewayVideoModelInfo>();
        if (o["models"] is JsonArray modelList)
            foreach (var item in modelList)
            {
                if (models.Count >= MaxModels) break;
                if (item is not JsonObject m) continue;
                var id = Str(m["model"]);
                if (id is null) continue;
                models.Add(new MediaGatewayVideoModelInfo(id,
                    Bool(m["firstFrameRequired"]) ?? false, Bool(m["textToVideo"]) ?? false,
                    Bool(m["lastFrameSupported"]) ?? false, Ints(m["seconds"]), Strs(m["sizes"]),
                    Bool(m["sound"]) ?? false));
            }

        var eta = new List<MediaGatewayVideoEtaEntry>();
        if (o["eta"] is JsonArray etaList)
            foreach (var item in etaList)
            {
                if (eta.Count >= MaxEtaEntries) break;
                if (item is not JsonObject e) continue;
                var model = Str(e["model"]);
                var size = Str(e["size"]);
                if (model is null || size is null) continue;
                eta.Add(new MediaGatewayVideoEtaEntry(model, Int(e["seconds"]) ?? 0, size,
                    Int(e["etaSeconds"]) ?? 0));
            }

        return new MediaGatewayVideoCapabilities(models, eta);
    }

    // Целочисленный массив из недоверенного JSON: мусорные элементы пропускаются
    private static IReadOnlyList<int> Ints(JsonNode? node)
    {
        var list = new List<int>();
        if (node is not JsonArray arr) return list;
        foreach (var item in arr)
        {
            if (list.Count >= 64) break;
            if (item is JsonValue v && v.TryGetValue<int>(out var n)) list.Add(n);
        }
        return list;
    }

    // Строковый массив из недоверенного JSON: мусорные элементы пропускаются
    private static IReadOnlyList<string> Strs(JsonNode? node)
    {
        var list = new List<string>();
        if (node is not JsonArray arr) return list;
        foreach (var item in arr)
        {
            if (list.Count >= 64) break;
            if (item is JsonValue v && v.TryGetValue<string>(out var s) && s.Length > 0) list.Add(s);
        }
        return list;
    }

    // GET /v1/queue — обезличенный снимок очереди
    public async Task<MediaGatewayQueueSnapshot> GetQueueAsync(CancellationToken ct)
    {
        var root = await SendJsonAsync((c, t) => c.GetAsync("v1/queue", t), "чтение очереди", SnapshotTimeout, ct);
        var positions = new List<int>();
        if (root?["ownPositions"] is JsonArray posList)
            foreach (var item in posList)
            {
                if (positions.Count >= MaxQueuePositions) break;
                if (item is JsonValue v && v.TryGetValue<int>(out var n)) positions.Add(n);
            }
        return new MediaGatewayQueueSnapshot(Int(root?["queueLength"]), Bool(root?["alive"]) ?? false,
            Date(root?["downSince"]), positions);
    }

    // POST /v1/jobs — постановка задачи; ответ — id задачи ШЛЮЗА
    public async Task<MediaGatewayJobSubmitResponse> SubmitAsync(MediaGatewayJobSubmitRequest request,
        CancellationToken ct)
    {
        var json = JsonSerializer.Serialize(request, RequestJsonOptions);
        using var content = new StringContent(json, Encoding.UTF8, "application/json");
        var root = await SendJsonAsync(
            (c, t) => c.PostAsync("v1/jobs", content, t), "постановка задачи", SubmitTimeout, ct);
        var id = Str(root?["id"]);
        if (string.IsNullOrEmpty(id))
            throw new MediaGatewayException("Шлюз не вернул id задачи", MediaGatewayFailure.InvalidResponse);
        return new MediaGatewayJobSubmitResponse(id);
    }

    // GET /v1/jobs/{id} — опрос задачи; повторный вызов идемпотентен
    public async Task<MediaGatewayJobStatusResponse> PollAsync(string jobId, CancellationToken ct)
    {
        var root = await SendJsonAsync(
            (c, t) => c.GetAsync("v1/jobs/" + Uri.EscapeDataString(jobId), t), "опрос задачи", SnapshotTimeout, ct);
        var id = Str(root?["id"]) ?? jobId;
        var state = Str(root?["state"]);
        if (state is null)
            throw new MediaGatewayException("Шлюз не вернул состояние задачи", MediaGatewayFailure.InvalidResponse);
        return new MediaGatewayJobStatusResponse(id, state, Int(root?["queuePosition"]),
            Int(root?["etaSeconds"]), Str(root?["error"]));
    }

    // GET /v1/jobs/{id}/result — результат задачи: байты вариантов
    public async Task<MediaGatewayJobResultResponse> GetResultAsync(string jobId, CancellationToken ct)
    {
        var root = await SendJsonAsync(
            (c, t) => c.GetAsync("v1/jobs/" + Uri.EscapeDataString(jobId) + "/result", t),
            "чтение результата", ResultTimeout, ct, MaxResultJsonBytes);
        var id = Str(root?["id"]) ?? jobId;
        return new MediaGatewayJobResultResponse(id, ParseFiles(root?["files"]));
    }

    // DELETE /v1/jobs/{id} — снять только СВОЮ задачу из ожидающих
    public async Task CancelAsync(string jobId, CancellationToken ct) =>
        await SendJsonAsync(
            (c, t) => c.DeleteAsync("v1/jobs/" + Uri.EscapeDataString(jobId), t), "снятие задачи", SnapshotTimeout, ct);

    // ── v2: видео (М4, ADR-044 §9) ─────────────────────────────────────────────
    // Ручки те же, что у картинок, но на /v1/video/jobs: результат едет в ответе опроса
    // ОДНИМ ответом (ролик один, отдельной ручки результата у видео нет)

    // POST /v1/video/jobs — постановка съёмки; ответ — id задачи ШЛЮЗА
    public async Task<MediaGatewayJobSubmitResponse> SubmitVideoAsync(MediaGatewayVideoSubmitRequest request,
        CancellationToken ct)
    {
        var json = JsonSerializer.Serialize(request, RequestJsonOptions);
        using var content = new StringContent(json, Encoding.UTF8, "application/json");
        var root = await SendJsonAsync(
            (c, t) => c.PostAsync("v1/video/jobs", content, t), "постановка видео-задачи", SubmitTimeout, ct);
        var id = Str(root?["id"]);
        if (string.IsNullOrEmpty(id))
            throw new MediaGatewayException("Шлюз не вернул id задачи", MediaGatewayFailure.InvalidResponse);
        return new MediaGatewayJobSubmitResponse(id);
    }

    // GET /v1/video/jobs/{id} — состояние, прогресс и результат одним ответом. Потолок —
    // MaxResultJsonBytes (в ответе едет ролик): 64 МиБ самого ролика не меняются
    public async Task<MediaGatewayVideoJobStatusResponse> PollVideoAsync(string jobId, CancellationToken ct)
    {
        var root = await SendJsonAsync(
            (c, t) => c.GetAsync("v1/video/jobs/" + Uri.EscapeDataString(jobId), t),
            "опрос видео-задачи", ResultTimeout, ct, MaxResultJsonBytes);
        var id = Str(root?["id"]) ?? jobId;
        var state = Str(root?["state"]);
        if (state is null)
            throw new MediaGatewayException("Шлюз не вернул состояние задачи", MediaGatewayFailure.InvalidResponse);
        return new MediaGatewayVideoJobStatusResponse(id, state, Int(root?["queuePosition"]),
            Int(root?["etaSeconds"]), Dbl(root?["percent"]), Str(root?["error"]), ParseFiles(root?["files"]));
    }

    // DELETE /v1/video/jobs/{id} — отмена идемпотентна (повтор по снятой задаче снова 204)
    public async Task CancelVideoAsync(string jobId, CancellationToken ct) =>
        await SendJsonAsync(
            (c, t) => c.DeleteAsync("v1/video/jobs/" + Uri.EscapeDataString(jobId), t),
            "снятие видео-задачи", SnapshotTimeout, ct);

    // ── v2: звук (М6, ADR-044 §9) ─────────────────────────────────────────────
    // Ручки на /v1/audio/jobs. У звука результат НЕСКОЛЬКИХ файлов (стемы, субтитры,
    // midi), поэтому, как у картинок, ручка результата отдельная: опрос состояний
    // файлов не несёт

    // POST /v1/audio/jobs — постановка звуковой операции; ответ — id задачи ШЛЮЗА
    public async Task<MediaGatewayJobSubmitResponse> SubmitAudioAsync(MediaGatewayAudioSubmitRequest request,
        CancellationToken ct)
    {
        var json = JsonSerializer.Serialize(request, RequestJsonOptions);
        using var content = new StringContent(json, Encoding.UTF8, "application/json");
        var root = await SendJsonAsync(
            (c, t) => c.PostAsync("v1/audio/jobs", content, t), "постановка аудио-задачи", SubmitTimeout, ct);
        var id = Str(root?["id"]);
        if (string.IsNullOrEmpty(id))
            throw new MediaGatewayException("Шлюз не вернул id задачи", MediaGatewayFailure.InvalidResponse);
        return new MediaGatewayJobSubmitResponse(id);
    }

    // GET /v1/audio/jobs/{id} — состояние, позиция в очереди и ошибка
    public async Task<MediaGatewayAudioJobStatusResponse> PollAudioAsync(string jobId, CancellationToken ct)
    {
        var root = await SendJsonAsync(
            (c, t) => c.GetAsync("v1/audio/jobs/" + Uri.EscapeDataString(jobId), t),
            "опрос аудио-задачи", SnapshotTimeout, ct);
        var id = Str(root?["id"]) ?? jobId;
        var state = Str(root?["state"]);
        if (state is null)
            throw new MediaGatewayException("Шлюз не вернул состояние задачи", MediaGatewayFailure.InvalidResponse);
        return new MediaGatewayAudioJobStatusResponse(id, state, Int(root?["queuePosition"]),
            Int(root?["etaSeconds"]), Str(root?["error"]));
    }

    // GET /v1/audio/jobs/{id}/result — файлы результата с ролями (main, stem:*, subtitles,
    // midi, …): у звука их несколько, потолок — MaxResultJsonBytes (сумма файлов в base64)
    public async Task<MediaGatewayJobResultResponse> GetAudioResultAsync(string jobId, CancellationToken ct)
    {
        var root = await SendJsonAsync(
            (c, t) => c.GetAsync("v1/audio/jobs/" + Uri.EscapeDataString(jobId) + "/result", t),
            "чтение результата аудио-задачи", ResultTimeout, ct, MaxResultJsonBytes);
        var id = Str(root?["id"]) ?? jobId;
        return new MediaGatewayJobResultResponse(id, ParseFiles(root?["files"]));
    }

    // DELETE /v1/audio/jobs/{id} — отмена идемпотентна, как у видео
    public async Task CancelAudioAsync(string jobId, CancellationToken ct) =>
        await SendJsonAsync(
            (c, t) => c.DeleteAsync("v1/audio/jobs/" + Uri.EscapeDataString(jobId), t),
            "снятие аудио-задачи", SnapshotTimeout, ct);

    // Разбор файлов результата (общий для картинок v1, видео v2 и звука v2): мусор пропускается,
    // не исключение. Role/HasSound/Width/Height — поля v2 (видео); у картинок null
    private static List<MediaGatewayResultFile> ParseFiles(JsonNode? node)
    {
        var files = new List<MediaGatewayResultFile>();
        if (node is not JsonArray fileList) return files;
        foreach (var item in fileList)
        {
            if (files.Count >= MaxResultFiles) break;
            if (item is not JsonObject o) continue;
            var bytes = B64(o["bytes"]);
            if (bytes is null) continue;
            files.Add(new MediaGatewayResultFile(Str(o["contentType"]) ?? "application/octet-stream",
                bytes, Dbl(o["similarity"]), Str(o["role"]), Bool(o["hasSound"]),
                Int(o["width"]), Int(o["height"])));
        }
        return files;
    }

    // Версия протокола в ответе: принимается окно перехода (ADR-044 §9), вне него — отказ
    // клиента. Строгое равенство одной версии в переходе v1→v2 гасило бы развёрнутую сторону
    // в любом порядке раскатки (контракт MediaGatewayProtocol)
    private static string RequireVersion(JsonNode? root)
    {
        var version = Str(root?["version"]);
        if (!MediaGatewayProtocol.IsVersionAccepted(version))
            throw new MediaGatewayException(
                $"Шлюз работает с несовместимой версией протокола (принимаются "
                + $"«{string.Join("», «", MediaGatewayProtocol.AcceptedVersions)}», "
                + $"получена «{version ?? "нет"}»)", MediaGatewayFailure.InvalidResponse);
        return version!;
    }

    private HttpClient Client()
    {
        var current = settings.Read();
        var url = current.GatewayUrl;
        if (url.Length == 0)
            throw new MediaGatewayException("Адрес шлюза не задан", MediaGatewayFailure.Rejected);
        if (!LocalMediaProviderSettings.IsAllowedGatewayUrl(url))
            throw new MediaGatewayException(
                "Адрес шлюза задан неверно: требуется https (http — только для loopback)",
                MediaGatewayFailure.Rejected);

        var client = http.CreateClient(HttpClientName);
        client.BaseAddress = new Uri(url.TrimEnd('/') + "/");
        // Ключ читается снимком на вызов: отзыв/замена на площадке подхватывается без рестарта
        if (settings.ReadKey() is { } key)
            client.DefaultRequestHeaders.TryAddWithoutValidation("Authorization", AuthTokenPrefix + key);
        return client;
    }

    private async Task<JsonNode?> SendJsonAsync(
        Func<HttpClient, CancellationToken, Task<HttpResponseMessage>> send, string what,
        TimeSpan timeout, CancellationToken ct, int? maxBodyBytes = null)
    {
        var client = Client();
        // Таймаут на каждый вызов — отдельным источником, не трогая внешний ct
        // (он может быть бесконечным); отмена вызывающего пробрасывается наверх.
        // Ограниченный токен уходит В ЗАПРОС (дефект 9298cb6e): тело буферизуется
        // внутри send(), и без него запрос ограничен лишь HttpClient.Timeout (120 с) —
        // зависший шлюз (заголовки отданы, тело не идёт) держал вызов до него
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);

        HttpResponseMessage response;
        try
        {
            response = await send(client, cts.Token);
        }
        catch (HttpRequestException ex) when (!ct.IsCancellationRequested)
        {
            throw new MediaGatewayException("Медиа-сервер недоступен", MediaGatewayFailure.Unavailable, ex);
        }
        catch (OperationCanceledException ex) when (!ct.IsCancellationRequested)
        {
            throw new MediaGatewayException("Медиа-сервер недоступен (таймаут)", MediaGatewayFailure.Unavailable, ex);
        }

        using (response)
        {
            var text = await ReadCappedAsync(response, maxBodyBytes ?? MaxJsonBodyBytes, cts.Token);
            return MapStatus(response, text, what);
        }
    }

    // Разбор статус-кода: 401/403 — ключ, 429 — лимит частоты или очередь, 5xx — недоступен,
    // прочий 4xx — отказ
    private static JsonNode? MapStatus(HttpResponseMessage response, string text, string what)
    {
        var status = (int)response.StatusCode;
        if (response.IsSuccessStatusCode) return Parse(text);
        return status switch
        {
            401 or 403 => throw new MediaGatewayException("Ключ отозван или неверен", MediaGatewayFailure.Unauthorized),
            429 => throw Error429(response, text),
            404 => throw new MediaGatewayException(
                $"Задача не найдена на шлюзе ({what})", MediaGatewayFailure.NotFound),
            >= 500 => throw ResultTooLargeOrUnavailable(text),
            _ => throw new MediaGatewayException(
                $"Шлюз отверг {what} (HTTP {status}): {Describe(text)}", MediaGatewayFailure.Rejected),
        };
    }

    // 5xx различается по коду тела: result_too_large (М3, видео > 64 МиБ) — отказ контракта
    // с понятным текстом, а не «медиа-сервер недоступен»: ролик снят, но по контракту не отдаётся
    private static MediaGatewayException ResultTooLargeOrUnavailable(string text) =>
        string.Equals(CodeOf(text), MediaGatewayErrorCodes.ResultTooLarge, StringComparison.Ordinal)
            ? new MediaGatewayException("Видео больше 64 МиБ — шлюз такой результат не отдаёт",
                MediaGatewayFailure.Rejected)
            : new MediaGatewayException("Медиа-сервер недоступен", MediaGatewayFailure.Unavailable);

    // 429 различается по коду тела: rate_limited — лимит частоты по ключу (с Retry-After:
    // «повторите через N с»), всё остальное — занятая очередь. Раньше оба сводились к
    // «очередь занята», и проверка связи врала при живой связи (R-Р47, замечание 3)
    private static MediaGatewayException Error429(HttpResponseMessage response, string text)
    {
        if (!string.Equals(CodeOf(text), MediaGatewayErrorCodes.RateLimited, StringComparison.Ordinal))
            return new MediaGatewayException("Очередь шлюза занята", MediaGatewayFailure.Busy);

        var retryAfter = RetryAfterSeconds(response);
        var message = retryAfter is int s
            ? $"Лимит частоты шлюза: повторите через {s} с"
            : "Лимит частоты шлюза превышен — повторите позже";
        return new MediaGatewayException(message, MediaGatewayFailure.RateLimited)
        {
            RetryAfterSeconds = retryAfter,
        };
    }

    // Код ошибки шлюза из тела (MediaGatewayErrorResponse.Code); не-JSON или мусор — null
    private static string? CodeOf(string text)
    {
        try
        {
            return Str(JsonNode.Parse(text)?["code"]);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    // Retry-After в секундах: шлюз присылает delta-секунды; дата — запасной вариант протокола
    private static int? RetryAfterSeconds(HttpResponseMessage response)
    {
        var retry = response.Headers.RetryAfter;
        if (retry?.Delta is { } delta)
            return Math.Max(1, (int)Math.Ceiling(delta.TotalSeconds));
        if (retry?.Date is { } date)
        {
            var seconds = (date - DateTimeOffset.UtcNow).TotalSeconds;
            return seconds > 0 ? (int)Math.Ceiling(seconds) : 1;
        }
        return null;
    }

    // Разбор недоверенного JSON: исключение парсинга наружу не выходит — только
    // MediaGatewayException. Тело уже ограничено потолком ReadCappedAsync
    private static JsonNode? Parse(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        try
        {
            return JsonNode.Parse(text);
        }
        catch (JsonException ex)
        {
            throw new MediaGatewayException("Шлюз вернул некорректный ответ", MediaGatewayFailure.InvalidResponse, ex);
        }
    }

    // Чтение тела с потолком: поток ограничивается на чтении, а не после буферизации —
    // гигантский ответ не выедает память. Превышение — отказ, без исключения парсинга
    private static async Task<string> ReadCappedAsync(HttpResponseMessage response, int maxBytes, CancellationToken ct)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        using var buffer = new MemoryStream();
        var chunk = new byte[8192];
        while (true)
        {
            var read = await stream.ReadAsync(chunk, ct);
            if (read == 0) break;
            if (buffer.Length + read > maxBytes)
                throw new MediaGatewayException(
                    $"Медиа-сервер вернул ответ больше потолка ({maxBytes} байт)", MediaGatewayFailure.Unavailable);
            buffer.Write(chunk, 0, read);
        }
        return Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
    }

    // Сообщение об ошибке шлюза (MediaGatewayErrorResponse.Message) — по-русски, усечённо
    private static string Describe(string text)
    {
        try
        {
            var message = Str(JsonNode.Parse(text)?["message"]);
            return Trim(message ?? text, 300);
        }
        catch (JsonException)
        {
            return Trim(text, 300);
        }
    }

    private static string? Str(JsonNode? node) => node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static int? Int(JsonNode? node) => node is JsonValue v && v.TryGetValue<int>(out var n) ? n : null;

    private static bool? Bool(JsonNode? node) => node is JsonValue v && v.TryGetValue<bool>(out var b) ? b : null;

    private static double? Dbl(JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<double>(out var d) && double.IsFinite(d) ? d : null;

    private static DateTime? Date(JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<DateTime>(out var d) ? d : null;

    // base64 из недоверенного JSON: мусор — null (файл пропускается), не исключение
    private static byte[]? B64(JsonNode? node)
    {
        var s = Str(node);
        if (s is null) return null;
        try
        {
            return Convert.FromBase64String(s);
        }
        catch (FormatException)
        {
            return null;
        }
    }

    private static string Trim(string text, int max) => text.Length <= max ? text : text[..max] + "…";
}