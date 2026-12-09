using System.Buffers;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.Gateway;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services.Llm.External;

// Фасад «локальная модель как внешний LLM-провайдер» (разрез a705a20b §0, §1, §4, §5):
// чужие клиенты (площадки, SDK, Claude Code с ANTHROPIC_BASE_URL) ходят сюда по привычному
// API, а фасад проверяет ключ площадки, нормализует тело и проксирует запрос НАПРЯМУЮ в vLLM.
//
// Что фасад делает сам, а не отдаёт на откуп движку:
// - только явные маршруты, никакого {**path}: catch-all открыл бы /metrics, /tokenize,
//   /v1/load_lora_adapter и прочие служебные ручки vLLM (разрез §1);
// - ключ площадки (x-api-key или Authorization: Bearer) проверяется ДО чтения тела: без
//   валидного неотозванного ключа запрос до движка не доходит (разрез §1, «Инварианты»);
// - upstream берётся ТОЛЬКО из ExternalLlm:Engines[].UpstreamBaseUrl — никогда не через
//   thinking-strip-proxy: тот прокси написан под CLI хода и молча портит чужие запросы
//   (разрез §0, «Грабля»);
// - модель обязана точно совпасть с Engines[].Model и входить в AllowedModels ключа,
//   иначе 404: внешний клиент не выбирает ни движок, ни чужие модели (разрез §1);
// - опасные параметры не доходят до GPU: n=1, max_tokens ≤ MaxOutputTokens, best_of и
//   chat_template удаляются, тело ограничено MaxBodyBytes (разрез §1);
// - секреты и тела запросов в логи не пишутся: в логе только префикс ключа (разрез §1).
//
// Слот движка (LocalEngineBusyTracker) и квоты — шаг Ф5: фасад Ф4 их не заводит.
// Прокси и сброс SSE — по образцу LlmGatewayEndpoints.cs:63-73, 215-335.
public static class ExternalLlmEndpoints
{
    public const string HttpClientName = "external-llm";
    public const string RateLimitPolicy = "external-llm";
    public const string LogCategory = "ClaudeHomeServer.ExternalLlm";

    public const string MessagesPath = "/ext/llm/v1/messages";
    public const string ChatCompletionsPath = "/ext/llm/v1/chat/completions";
    public const string ModelsPath = "/ext/llm/v1/models";

    // Протоколы наружу: от их вида зависит формат тела отказа (разрез §5).
    private enum Protocol { Anthropic, OpenAi }

    // Заголовки запроса, которые едут до движка (белый список анонимного периметра):
    // ключ площадки, куки и hop-by-hop за фасадом не едут. Content-Type тела задаётся
    // явно из типа контента запроса. anthropic-version/beta — протокольные заголовки
    // Anthropic-роутера движка.
    private static readonly string[] ForwardedRequestHeaders =
        ["Accept", "anthropic-version", "anthropic-beta"];

    public static void MapExternalLlm(this IEndpointRouteBuilder app)
    {
        // Выключенный фасад не отличим от отсутствующего: 404 раньше проверки ключа —
        // тот же приём, что у шлюза (LlmGatewayEndpoints.cs:65-69). Методы явные
        // (MapPost/MapGet, не Map-ANY): чужой клиент не должен застучать PUT/DELETE
        // в маршруты прокси, а сторож анонимных ручек сверяет метод с белым списком.
        app.MapPost(MessagesPath, HandleMessagesAsync)
            .AddEndpointFilter(EnabledFilter)
            .AllowAnonymous()
            .RequireRateLimiting(RateLimitPolicy)
            .WithMetadata(new ExternalLlmRouteMarker());
        app.MapPost(ChatCompletionsPath, HandleChatCompletionsAsync)
            .AddEndpointFilter(EnabledFilter)
            .AllowAnonymous()
            .RequireRateLimiting(RateLimitPolicy)
            .WithMetadata(new ExternalLlmRouteMarker());
        app.MapGet(ModelsPath, HandleModelsAsync)
            .AddEndpointFilter(EnabledFilter)
            .AllowAnonymous()
            .RequireRateLimiting(RateLimitPolicy)
            .WithMetadata(new ExternalLlmRouteMarker());
    }

    // Id ключа для партиции rate-limit (Program.cs, другая сборка — поэтому public):
    // разбирается из формата токена БЕЗ проверки — партиционер выполняется до фильтра
    // ключа. Поддельный id уводит запрос в другую партицию, сам запрос всё равно упрётся
    // в фильтр ключа.
    public static string? TryReadPartitionKey(HttpRequest request)
    {
        var raw = ExtractKey(request);
        return raw is not null && ExternalKeyStore.TryParseKey(raw, out var id, out _) ? id : null;
    }

    private static ValueTask<object?> EnabledFilter(EndpointFilterInvocationContext ctx, EndpointFilterDelegate next) =>
        ctx.HttpContext.RequestServices
            .GetRequiredService<IOptionsMonitor<ExternalLlmOptions>>().CurrentValue.Enabled
                ? next(ctx)
                : ValueTask.FromResult<object?>(Results.NotFound());

    // ─── Обработчики маршрутов ───────────────────────────────────────────────────────

    private static Task HandleMessagesAsync(HttpContext ctx, ExternalKeyStore keys,
        IOptionsMonitor<ExternalLlmOptions> options, IHttpClientFactory httpFactory, ILoggerFactory loggers) =>
        HandleChatAsync(ctx, keys, options, httpFactory, loggers, Protocol.Anthropic, "/v1/messages");

    private static Task HandleChatCompletionsAsync(HttpContext ctx, ExternalKeyStore keys,
        IOptionsMonitor<ExternalLlmOptions> options, IHttpClientFactory httpFactory, ILoggerFactory loggers) =>
        HandleChatAsync(ctx, keys, options, httpFactory, loggers, Protocol.OpenAi, "/v1/chat/completions");

    // Общий поток двух POST-маршрутов: ключ → тело → модель → нормализация → прокси.
    private static async Task HandleChatAsync(HttpContext ctx, ExternalKeyStore keys,
        IOptionsMonitor<ExternalLlmOptions> options, IHttpClientFactory httpFactory,
        ILoggerFactory loggers, Protocol protocol, string upstreamPath)
    {
        var log = loggers.CreateLogger(LogCategory);
        var key = await AuthenticateAsync(ctx, keys, protocol, log);
        if (key is null) return;

        var opts = options.CurrentValue;
        var (body, ok) = await TryReadBodyAsync(ctx, opts.MaxBodyBytes, protocol, log);
        if (!ok) return;

        JsonObject obj;
        try
        {
            obj = JsonNode.Parse(body) as JsonObject
                ?? throw new JsonException("тело запроса — не JSON-объект");
        }
        catch (JsonException)
        {
            log.LogWarning("Внешний фасад: тело запроса не разобрано как JSON-объект");
            await WriteErrorAsync(ctx, protocol, 400, "Тело запроса не разобрано как JSON-объект.");
            return;
        }

        var model = obj["model"] is JsonValue mv && mv.TryGetValue<string>(out var requested)
            ? requested : null;
        var engine = model is null
            ? null
            : opts.Engines.FirstOrDefault(e => string.Equals(e.Model, model, StringComparison.Ordinal));
        if (engine is null || !AllowsModel(key, model!))
        {
            // Имя модели в лог не пишем: это ввод чужого клиента (лог-инъекция), а ключ
            // у запроса уже есть — по префиксу он опознаётся.
            log.LogWarning("Внешний фасад: запрос к неизвестной или чужой модели отклонён (ключ {Prefix})",
                key.Prefix);
            await WriteErrorAsync(ctx, protocol, 404, $"Модель {model ?? "<нет>"} не найдена.");
            return;
        }

        NormalizeBody(obj, engine.MaxOutputTokens);
        var normalized = JsonSerializer.SerializeToUtf8Bytes(obj);
        await ProxyAsync(ctx, protocol, engine, upstreamPath, normalized,
            ctx.Request.ContentType, httpFactory, log, key);
    }

    // Список моделей строится ИЗ КОНФИГА, а не проксируется движку: движок вернул бы все
    // served-модели, а ключ видит только свои (AllowedModels). Форма — OpenAI GET /v1/models.
    private static async Task HandleModelsAsync(HttpContext ctx, ExternalKeyStore keys,
        IOptionsMonitor<ExternalLlmOptions> options, ILoggerFactory loggers)
    {
        var log = loggers.CreateLogger(LogCategory);
        var key = await AuthenticateAsync(ctx, keys, Protocol.OpenAi, log);
        if (key is null) return;

        var models = options.CurrentValue.Engines
            .Where(e => key.AllowedModels.Count == 0 || key.AllowedModels.Contains(e.Model))
            .Select(e => e.Model)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        await Results.Json(new
        {
            @object = "list",
            data = models.Select(m => new
            {
                id = m,
                @object = "model",
                created = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                owned_by = "aihome",
            }),
        }).ExecuteAsync(ctx);
    }

    // ─── Ключ ────────────────────────────────────────────────────────────────────────

    // Ключ из заголовков: x-api-key (клиенты Anthropic) или Authorization: Bearer
    // (клиенты OpenAI). Читается ДО тела запроса: без валидного ключа тело не читается.
    private static string? ExtractKey(HttpRequest request)
    {
        if (request.Headers.TryGetValue("x-api-key", out var apiKey)
            && !string.IsNullOrWhiteSpace(apiKey))
            return apiKey.ToString();
        // Authorization: Bearer <ключ> — схема регистронезависима, токен обрезается.
        if (request.Headers.TryGetValue("Authorization", out var authValues))
        {
            const string prefix = "Bearer ";
            var auth = authValues.ToString();
            if (auth.Length > prefix.Length && auth.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return auth[prefix.Length..].Trim();
        }
        return null;
    }

    // Проверка ключа с различением отказов (разрез §5): стор Authenticate возвращает null
    // на ЛЮБОЙ отказ (ExternalKeyStore.cs:231), поэтому «отозван» (403) отделяется от
    // остальных (401) по состоянию записи. Хеш сверяется только для отозванной записи:
    // факт отзыва чужому с неверным секретом не раскрывается — ему тот же 401.
    private static async Task<ExternalApiKey?> AuthenticateAsync(HttpContext ctx, ExternalKeyStore keys,
        Protocol protocol, ILogger log)
    {
        var raw = ExtractKey(ctx.Request);
        if (raw is null)
        {
            await WriteErrorAsync(ctx, protocol, 401, "Ключ доступа не указан или неверен.");
            return null;
        }
        var record = keys.Authenticate(raw);
        if (record is not null) return record;

        if (ExternalKeyStore.TryParseKey(raw, out var id, out var secret))
        {
            var known = keys.List().FirstOrDefault(k => k.Id == id);
            if (known is { Revoked: true }
                && string.Equals(known.Hash, ExternalKeyStore.HashSecret(secret), StringComparison.Ordinal))
            {
                log.LogWarning("Внешний фасад: запрос с отозванным ключом {Prefix}", known.Prefix);
                await WriteErrorAsync(ctx, protocol, 403, "Ключ отозван.");
                return null;
            }
        }
        await WriteErrorAsync(ctx, protocol, 401, "Ключ доступа не указан или неверен.");
        return null;
    }

    // Пустой AllowedModels ключа — все движки фасада (контракт стора, ExternalKeyStore.cs:457).
    private static bool AllowsModel(ExternalApiKey key, string model) =>
        key.AllowedModels.Count == 0 || key.AllowedModels.Contains(model, StringComparer.Ordinal);

    // ─── Тело запроса ────────────────────────────────────────────────────────────────

    // Чтение тела с потолком MaxBodyBytes: чужой клиент не выливает в память гигабайты
    // (разрез §1). Потолок проверяется по ходу чтения — сверхлимит обрывается сразу.
    private static async Task<(byte[] Body, bool Ok)> TryReadBodyAsync(HttpContext ctx, long maxBytes,
        Protocol protocol, ILogger log)
    {
        using var ms = new MemoryStream();
        var buffer = new byte[8192];
        long total = 0;
        int read;
        try
        {
            while ((read = await ctx.Request.Body.ReadAsync(buffer, ctx.RequestAborted)) > 0)
            {
                total += read;
                if (total > maxBytes)
                {
                    log.LogWarning("Внешний фасад: тело запроса больше лимита {Limit} байт — отказ", maxBytes);
                    await WriteErrorAsync(ctx, protocol, 413, "Тело запроса слишком большое.");
                    return (null!, false);
                }
                ms.Write(buffer, 0, read);
            }
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException)
        {
            // Клиент оборвал соединение на теле — отвечать уже некому.
            return (null!, false);
        }
        if (total == 0)
        {
            await WriteErrorAsync(ctx, protocol, 400, "Тело запроса пустое.");
            return (null!, false);
        }
        return (ms.ToArray(), true);
    }

    // Нормализация опасных параметров (разрез §1, «Опасные параметры»):
    // - n — только если поле есть (дефолт и так 1; дописывать n в тело Anthropic-запроса
    //   рискованно — роутер движка может не принять незнакомое поле);
    // - max_tokens и max_completion_tokens — два имени одного потолка (OpenAI переименовал):
    //   клампим оба, иначе потолок обходится переименованием;
    // - best_of и chat_template удаляются целиком: произвольный Jinja-шаблон от чужого
    //   клиента — вектор нагрузки на GPU. chat_template_kwargs оставляем (это переключатели,
    //   не шаблон).
    private static void NormalizeBody(JsonObject obj, int maxOutputTokens)
    {
        if (obj.ContainsKey("n")) obj["n"] = 1;
        foreach (var name in new[] { "max_tokens", "max_completion_tokens" })
            if (obj[name] is JsonValue v && v.TryGetValue<int>(out var tokens) && tokens > maxOutputTokens)
                obj[name] = maxOutputTokens;
        obj.Remove("best_of");
        obj.Remove("chat_template");
    }

    // ─── Прокси ──────────────────────────────────────────────────────────────────────

    // Проксирование в движок и сброс ответа (образец — LlmGatewayEndpoints.cs:215-335):
    // статус и тело — байт в байт, SSE — кусками с Flush, отмена клиента рвёт upstream
    // тем же ctx.RequestAborted. Состояние — только локальное на запрос: два параллельных
    // запроса не делят ни одного изменяемого поля.
    private static async Task ProxyAsync(HttpContext ctx, Protocol protocol, ExternalEngineOptions engine,
        string upstreamPath, byte[] body, string? contentType, IHttpClientFactory httpFactory,
        ILogger log, ExternalApiKey key)
    {
        var target = engine.UpstreamBaseUrl.TrimEnd('/') + upstreamPath + ctx.Request.QueryString.Value;
        using var request = new HttpRequestMessage(HttpMethod.Post, target)
        {
            Content = new ByteArrayContent(body),
        };
        request.Content.Headers.ContentType = MediaTypeHeaderValue.TryParse(contentType, out var mt)
            ? mt
            : MediaTypeHeaderValue.Parse("application/json");
        foreach (var name in ForwardedRequestHeaders)
            if (ctx.Request.Headers.TryGetValue(name, out var values))
                request.Headers.TryAddWithoutValidation(name, values.ToArray());

        HttpResponseMessage response;
        try
        {
            response = await httpFactory.CreateClient(HttpClientName)
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ctx.RequestAborted);
        }
        catch (HttpRequestException ex)
        {
            log.LogWarning(ex, "Внешний фасад: движок «{Engine}» не ответил", engine.Model);
            await WriteErrorAsync(ctx, protocol, 503, "Локальная модель сейчас недоступна.");
            return;
        }

        using (response)
        {
            ctx.Response.StatusCode = (int)response.StatusCode;
            foreach (var (name, values) in response.Headers.Concat(response.Content.Headers))
                if (!LlmGatewayEndpoints.DroppedResponseHeaders.Contains(name))
                    ctx.Response.Headers[name] = values.ToArray();

            ctx.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
            // Заголовки — клиенту сразу, не дожидаясь первого куска тела (тот же приём,
            // что у шлюза: клиент ждёт их, чтобы начать разбор потока).
            await ctx.Response.StartAsync(ctx.RequestAborted);
            await ctx.Response.Body.FlushAsync(ctx.RequestAborted);

            var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
            try
            {
                await using var upstreamBody = await response.Content.ReadAsStreamAsync(ctx.RequestAborted);
                int read;
                while ((read = await upstreamBody.ReadAsync(buffer, ctx.RequestAborted)) > 0)
                {
                    // Клиенту — ПЕРВЫМИ (разрез §3): копия куска наблюдателю учёта
                    // (шаг Ф5) передаётся после записи клиенту, не раньше.
                    await ctx.Response.Body.WriteAsync(buffer.AsMemory(0, read), ctx.RequestAborted);
                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                }
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }
            log.LogInformation("Внешний фасад: движок «{Engine}», ключ {Prefix}, статус {Status}",
                engine.Model, key.Prefix, (int)response.StatusCode);
        }
    }

    // ─── Отказы ──────────────────────────────────────────────────────────────────────

    // Тело отказа — родной формат протокола (разрез §5): Anthropic
    // {"type":"error","error":{"type","message"}}, OpenAI {"error":{"message","type","code"}}.
    // Тексты по-русски.
    private static Task WriteErrorAsync(HttpContext ctx, Protocol protocol, int status, string message)
    {
        var (anthropicType, openaiType, openaiCode) = status switch
        {
            400 => ("invalid_request_error", "invalid_request_error", "invalid_json_body"),
            401 => ("authentication_error", "invalid_request_error", "invalid_api_key"),
            403 => ("permission_error", "invalid_request_error", "permission_denied"),
            404 => ("not_found_error", "invalid_request_error", "model_not_found"),
            413 => ("request_too_large", "invalid_request_error", "request_too_large"),
            503 => ("api_error", "server_error", "service_unavailable"),
            _ => throw new ArgumentOutOfRangeException(nameof(status)),
        };
        IResult result = protocol == Protocol.Anthropic
            ? Results.Json(new { type = "error", error = new { type = anthropicType, message } },
                statusCode: status)
            : Results.Json(new { error = new { message, type = openaiType, code = openaiCode } },
                statusCode: status);
        return result.ExecuteAsync(ctx);
    }
}

/// <summary>
/// Маркер-метаданные маршрутов фасада /ext/llm. Замыкание периметра (Program.cs, ветка
/// UseWhen после UseRouting) пропускает дальше ТОЛЬКО эндпоинты с этим маркером: любая
/// другая ветка /ext/llm (служебные ручки vLLM /metrics, /tokenize, /v1/load_lora_adapter,
/// опечатки) получает 404, а не 200+index.html от SPA-фолбэка, который перехватывает GET.
/// Без маркера замыканию пришлось бы дублировать знание трёх маршрутов; с ним источник
/// истины — сами маршруты. В белый список сторожа анонимных ручек маркер не добавляет
/// ничего: он не делает ручку анонимной, маршрутов фасада по-прежнему три.
/// </summary>
public sealed class ExternalLlmRouteMarker;