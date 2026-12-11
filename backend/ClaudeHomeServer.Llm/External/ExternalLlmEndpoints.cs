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
// API, а фасад проверяет ключ площадки, нормализует тело и проксирует запрос в upstream движка.
//
// Что фасад делает сам, а не отдаёт на откуп движку:
// - только явные маршруты, никакого {**path}: catch-all открыл бы /metrics, /tokenize,
//   /v1/load_lora_adapter и прочие служебные ручки vLLM (разрез §1);
// - ключ площадки (x-api-key или Authorization: Bearer) проверяется ДО чтения тела: без
//   валидного неотозванного ключа запрос до движка не доходит (разрез §1, «Инварианты»);
// - upstream берётся ТОЛЬКО из ExternalLlm:Engines[].UpstreamBaseUrl. Прежде это был сам vLLM:
//   thinking-strip-proxy правил любое тело под CLI хода (разрез §0, «Грабля»). С 11.12.2026
//   (решение Андрея) upstream может быть прокси :18021: он правит только Anthropic /v1/messages
//   (сэмплинг и размышления — по карточке Qwen4, облачное сжатие через Go), а OpenAI
//   /v1/chat/completions пропускает в движок байт в байт (proxy.py, путь_messages);
// - модель обязана точно совпасть с Engines[].Model и входить в AllowedModels ключа,
//   иначе 404: внешний клиент не выбирает ни движок, ни чужие модели (разрез §1);
// - опасные параметры не доходят до GPU: n=1, max_tokens ≤ MaxOutputTokens, best_of и
//   chat_template удаляются, тело ограничено MaxBodyBytes (разрез §1);
// - секреты и тела запросов в логи не пишутся: в логе только префикс ключа (разрез §1).
//
// Слот движка (LocalEngineBusyTracker) и квоты — шаг Ф5 (разрез a705a20b §2, §3, §5):
// резерв до апстрима, слот из ЕДИНСТВЕННОГО счётчика, списание факта после ответа.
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
        IOptionsMonitor<ExternalLlmOptions> options, IHttpClientFactory httpFactory, ILoggerFactory loggers,
        ExternalQuotaLedger ledger, ExternalLoadMeter meter, ILocalEngineStatsDirectory statsDirectory) =>
        HandleChatAsync(ctx, keys, options, httpFactory, loggers, ledger, meter, statsDirectory,
            Protocol.Anthropic, "/v1/messages");

    private static Task HandleChatCompletionsAsync(HttpContext ctx, ExternalKeyStore keys,
        IOptionsMonitor<ExternalLlmOptions> options, IHttpClientFactory httpFactory, ILoggerFactory loggers,
        ExternalQuotaLedger ledger, ExternalLoadMeter meter, ILocalEngineStatsDirectory statsDirectory) =>
        HandleChatAsync(ctx, keys, options, httpFactory, loggers, ledger, meter, statsDirectory,
            Protocol.OpenAi, "/v1/chat/completions");

    // Общий поток двух POST-маршрутов: ключ → тело → модель → нормализация → резерв квоты
    // → слот движка → прокси → списание факта.
    private static async Task HandleChatAsync(HttpContext ctx, ExternalKeyStore keys,
        IOptionsMonitor<ExternalLlmOptions> options, IHttpClientFactory httpFactory,
        ILoggerFactory loggers, ExternalQuotaLedger ledger, ExternalLoadMeter meter,
        ILocalEngineStatsDirectory statsDirectory, Protocol protocol, string upstreamPath)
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

        NormalizeBody(obj, engine.MaxOutputTokens, protocol, opts.LoopGuard);

        // OpenAI-стрим (разрез §3): фасад сам добавляет stream_options.include_usage=true —
        // иначе движок не отдаёт usage, и расход считается оценкой (байты потока / 4).
        // Свой stream_options.include_usage клиента не трогаем: в этом случае финальный
        // чанк с usage едет клиенту как есть, фильтр не включается.
        var suppressFinalUsageChunk = protocol == Protocol.OpenAi
            && IsStreaming(obj)
            && TryAddIncludeUsage(obj);
        var normalized = JsonSerializer.SerializeToUtf8Bytes(obj);

        // Квота (разрез §2): резерв оценки входа (байты тела / 4) плюс max_tokens ДО
        // апстрима — не влезло, 429. Проверка «влезает» и инкремент резерва атомарны
        // внутри леджера: параллельные запросы не перебегут лимит.
        var reserveTokens = normalized.Length / 4 + MaxTokensRequested(obj);
        var check = ledger.TryReserve(key.Id, reserveTokens, key.DailyTokenLimit, key.MonthlyTokenLimit);
        if (!check.Admitted)
        {
            await WriteQuotaRefusalAsync(ctx, protocol, check, key, ledger, log);
            return;
        }

        // Слот движка (разрез §1, «Нагрузка извне»): ТОТ ЖЕ счётчик, что и у чатов,
        // raiseBusy:false — второго семафора нет. Отказано — 503 «Модель занята…» (§5).
        var slot = LocalEngineBusyTracker.Instance.TryEnter(engine.BusyKey, engine.MaxConcurrent,
            raiseBusy: false);
        if (slot is null)
        {
            ledger.Cancel(check.Reservation);
            log.LogWarning("Внешний фасад: движок «{Engine}» занят — внешний запрос отклонён (ключ {Prefix})",
                engine.Model, key.Prefix);
            await WriteErrorAsync(ctx, protocol, 503, "Модель занята, повторите через несколько секунд.",
                retryAfterSeconds: 5, busy: true);
            return;
        }

        using (slot)
        {
            // Дорожка статистики (разрез 29752e2a §0): явный StatsEngine движка. Пусто —
            // запросы не приписываются никому (в отличие от провайдеров, неявного «main»
            // нет: вывести его можно было бы только из BusyKey или URL, а ни одно не
            // доказывает привязку). Неизвестное имя — Warning и тоже без приписывания
            // (fail-closed: лучше «Прочие», чем чужая дорожка).
            var track = ResolveTrack(engine, statsDirectory, log);

            // Счётчик допущенных внешних запросов (разрез 29752e2a §1): токен закрывается
            // при ЛЮБОМ исходе ProxyAsync (штатный конец, обрыв клиента, разрыв движка,
            // сторож петли, исключение) — using; освобождение одноразовое. Без привязки
            // (track null) токен не заводится — запрос уходит в «Прочие» той модели, где
            // реально идут. Всё, что отклонено ДО допуска к слоту (401/403/404/413/400,
            // 429, 503 «занята»), счётчика не касается.
            using var load = track is null ? null : meter.Begin(track, key.Id, key.Name);

            // Пороги сторожа петли (шаг L5) едут тем же снапшотом, что и NormalizeBody:
            // opts читается живьём через IOptionsMonitor на запрос.
            await ProxyAsync(ctx, protocol, engine, upstreamPath, normalized,
                ctx.Request.ContentType, httpFactory, log, key, ledger, check,
                suppressFinalUsageChunk, opts.LoopGuard);
        }
    }

    // Разбор дорожки статистики движка (разрез 29752e2a §0): имя из явного StatsEngine,
    // если оно есть в каталоге дорожек поллера. Пусто или неизвестно — null (без
    // приписывания); неизвестное имя дополнительно даёт Warning. В лог уходит только имя
    // дорожки и модель движка — обе из конфига, не ввод чужого клиента; ключ не печатается.
    private static string? ResolveTrack(ExternalEngineOptions engine,
        ILocalEngineStatsDirectory statsDirectory, ILogger log)
    {
        var configured = engine.StatsEngine?.Trim();
        if (string.IsNullOrEmpty(configured)) return null;
        if (statsDirectory.Names.Any(n => string.Equals(n, configured, StringComparison.Ordinal)))
            return configured;
        log.LogWarning("Внешний фасад: движок «{Engine}» ссылается на неизвестную дорожку статистики «{Track}» — запросы не приписываются",
            engine.Model, configured);
        return null;
    }

    // stream=true в теле запроса (строго bool: не булево значение — не стрим).
    private static bool IsStreaming(JsonObject obj) =>
        obj["stream"] is JsonValue v && v.TryGetValue<bool>(out var s) && s;

    // Добавляет stream_options.include_usage=true, если клиент не передал свой. Возвращает
    // true, если параметр добавил фасад — тогда финальный чанк с usage клиенту не
    // пробрасывается. Свой stream_options клиента не трогаем — это его выбор:
    // include_usage=true значит, что финальный чанк нужен клиенту; остальное (false,
    // не-объект) фасадом не интерпретируется.
    private static bool TryAddIncludeUsage(JsonObject obj)
    {
        if (obj["stream_options"] is JsonObject so)
        {
            if (so.ContainsKey("include_usage")) return false;
            so["include_usage"] = true;
            return true;
        }
        if (obj.ContainsKey("stream_options")) return false;
        obj["stream_options"] = new JsonObject { ["include_usage"] = true };
        return true;
    }

    // max_tokens для резерва (разрез §2): значение после клампа NormalizeBody (оба имени
    // потолка); поля нет — 0. После клампа значение всегда целое (дробное округляется к
    // Ceiling в NormalizeBody), но читается тем же TryReadNumber — кламп резерва не должен
    // зависеть от формы ввода в теле.
    private static long MaxTokensRequested(JsonObject obj)
    {
        foreach (var name in new[] { "max_tokens", "max_completion_tokens" })
            if (obj[name] is JsonValue v && TryReadNumber(v, out var tokens) && tokens > 0)
                return (long)Math.Ceiling(tokens);
        return 0;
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
    // - thinking (Anthropic-путь) — см. NormalizeThinking: поле удаляется, размышление
    //   включается chat_template_kwargs.enable_thinking, max_tokens клампится потолком;
    // - n — только если поле есть (дефолт и так 1; дописывать n в тело Anthropic-запроса
    //   рискованно — роутер движка может не принять незнакомое поле);
    // - max_tokens и max_completion_tokens — два имени одного потолка (OpenAI переименовал):
    //   клампим оба, иначе потолок обходится переименованием. Кламп — для ЛЮБОГО числового
    //   ввода: целые вне int32 (99999999999) читаются как long, дробные (50000.5) — как
    //   double; значение ≤ 0 — тоже к потолку (vLLM трактует -1 как «без лимита»);
    //   дробное в допустимом диапазоне (500.5) — к Ceiling (дельта R-Ф4): дробное строгий
    //   валидатор движка (pydantic strict) отклонил бы 400, а резерв квоты и так считает
    //   тем же Ceiling (MaxTokensRequested) — тело и учёт согласованы;
    //   нечисловое ("50000", объект, массив) — поле удаляется, движок берёт свой дефолт;
    // - best_of и chat_template удаляются целиком: произвольный Jinja-шаблон от чужого
    //   клиента — вектор нагрузки на GPU. chat_template_kwargs оставляем (это переключатели,
    //   не шаблон).
    private static void NormalizeBody(JsonObject obj, int maxOutputTokens, Protocol protocol,
        ExternalLoopGuardOptions loopGuard)
    {
        // Порядок: thinking → потолок → существующие клампы → presence_penalty
        // (штраф добавляется ПОСЛЕ клампов: он смотрит в итоговое тело — см. ниже).
        // OpenAI-путь не трогаем: reasoning_effort и потолок там — отдельная документация.
        if (protocol == Protocol.Anthropic)
            NormalizeThinking(obj, maxOutputTokens);
        if (obj.ContainsKey("n")) obj["n"] = 1;
        foreach (var name in new[] { "max_tokens", "max_completion_tokens" })
        {
            if (!obj.ContainsKey(name)) continue;
            if (obj[name] is not JsonValue v || !TryReadNumber(v, out var tokens))
            {
                obj.Remove(name);
                continue;
            }
            if (tokens <= 0 || tokens > maxOutputTokens)
                obj[name] = maxOutputTokens;
            else if (tokens != Math.Floor(tokens))
                // Дробное в допустимом диапазоне — к Ceiling (дельта R-Ф4): дробное
                // строгий валидатор движка (pydantic strict) отклонил бы 400.
                obj[name] = (int)Math.Ceiling(tokens);
        }
        obj.Remove("best_of");
        obj.Remove("chat_template");

        // presence_penalty (шаг L3, доработка по ревью 73b8a0e1): дефолт добавляется
        // ОБОИМ протоколам, только если клиент своего значения не задал — ContainsKey:
        // клиентский 0 тоже выбор, не перетираем. При LoopGuard:Enabled=false поле
        // не добавляется вовсе.
        //
        // Штраф добавляется ТОЛЬКО при выключенном размышлении в итоговом теле (после
        // NormalizeThinking) — то же правило, что в tools/thinking-strip-proxy/proxy.py:51-53:
        // «внутри размышлений штраф вреден (смешение языков, синтаксис кода)», поэтому
        // он применяется лишь на шагах без размышлений.
        //
        // Как определяется «выключено» (единый признак для обоих протоколов — итоговое
        // тело): движок начинает думать ТОЛЬКО при chat_template_kwargs.enable_thinking=true
        // (комментарий NormalizeThinking — прямые запросы к движку 09.12.2026: стандартное
        // thinking:{type:"enabled"} движок игнорирует, размышлений нет). Отсюда умолчание
        // шаблона Qwen при отсутствии флага — размышление ВЫКЛЮЧЕНО (штраф добавляем):
        // если бы шаблон по умолчанию включал размышление, запрос thinking:{type:"enabled"}
        // без флага всё равно думал бы, а замер показал обратное. Anthropic-путь:
        // NormalizeThinking переводит thinking.type ("enabled"/"disabled") в
        // chat_template_kwargs.enable_thinking, клиентское значение не перетирает —
        // после него единственный признак и есть enable_thinking. OpenAI-путь:
        // NormalizeThinking не вызывается, клиент задаёт enable_thinking напрямую
        // (chat_template_kwargs фасад пробрасывает как есть).
        //
        // Anthropic-тело: presence_penalty принимает ТОЛЬКО патченный Anthropic-роутер
        // vLLM (vllm-patch/presence-penalty; комментарий — tools/thinking-strip-proxy/
        // proxy.py около строки 51), поэтому добавлять его в Anthropic-тело допустимо.
        //
        // Решение по нестриму: сторож петли работает только на SSE-потоке; нестрим
        // защищает presence_penalty — проверки готового тела после ответа нет, сторож
        // не может остановить генерацию, а порча тела ломает JSON-контракт клиента.
        if (loopGuard.Enabled && !obj.ContainsKey("presence_penalty") && ThinkingDisabledInFinalBody(obj))
            obj["presence_penalty"] = loopGuard.PresencePenalty;
    }

    // Размышление выключено в итоговом теле? Движок думает только при
    // chat_template_kwargs.enable_thinking=true (см. комментарий в NormalizeBody):
    // - флага нет (в т.ч. chat_template_kwargs без enable_thinking) — умолчание шаблона
    //   Qwen, размышление выключено → true (штраф добавляем);
    // - enable_thinking=false — явно выключено → true;
    // - enable_thinking=true — размышление включено → false (штраф не добавляем);
    // - небулево значение ("false", 0, …) — как шаблон его трактует, не уверен:
    //   считаю размышление ВКЛЮЧЕННЫМ → false (штраф не добавляем: внутри размышлений
    //   он вреден, пропуск защиты дешевле порчи размышления).
    private static bool ThinkingDisabledInFinalBody(JsonObject obj)
    {
        if (obj["chat_template_kwargs"] is not JsonObject kwargs)
            return true;
        if (kwargs["enable_thinking"] is not JsonValue ev)
            return true;
        if (!ev.TryGetValue<bool>(out var enabled))
            return false;
        return !enabled;
    }

    // Нормализация размышления Anthropic-запроса (S2). Факты движка (прямые запросы
    // 09.12.2026): стандартное thinking:{type:"enabled",budget_tokens:N} движок
    // ИГНОРИРУЕТ (размышления нет, один text-блок), а валидатор бюджета на
    // budget_tokens<1024 отдаёт 400 — поле удаляется из тела ВСЕГДА. Думать движок
    // начинает только при chat_template_kwargs.enable_thinking=true.
    // Потолок: при enable_thinking=true размышление и ответ делят один max_tokens;
    // ответу гарантируется не меньше 1024 токенов за бюджетом, но не выше
    // MaxOutputTokens (в бою 8192).
    private static void NormalizeThinking(JsonObject obj, int maxOutputTokens)
    {
        // 1) Поле thinking удаляется всегда (и enabled, и disabled): движок его
        //    не использует, а валидатор бюджета рождает 400. type/budget_tokens
        //    читаются ДО удаления — пока узел ещё привязан к телу.
        var thinking = obj["thinking"] as JsonObject;
        var type = thinking?["type"] is JsonValue tv && tv.TryGetValue<string>(out var t) ? t : null;
        var budget = thinking?["budget_tokens"] is JsonValue bv && TryReadNumber(bv, out var b) ? b : (double?)null;
        obj.Remove("thinking");

        // 2) Включаем размышление в chat_template_kwargs. Клиентское значение
        //    enable_thinking не перетираем НИКОГДА — это его выбор.
        if (type is "enabled" or "disabled")
        {
            if (obj["chat_template_kwargs"] is not JsonObject ctk)
            {
                obj.Remove("chat_template_kwargs");
                obj["chat_template_kwargs"] = ctk = new JsonObject();
            }
            if (!ctk.ContainsKey("enable_thinking"))
                ctk["enable_thinking"] = type == "enabled";
        }

        // Наши правки не оставляют chat_template_kwargs пустым: создав его, мы всегда
        // дописываем enable_thinking. Клиентский {} не трогаем — это его тело, не наше.

        // 3) Потолок — только при эффективном enable_thinking == true.
        if (obj["chat_template_kwargs"] is not JsonObject kwargs
            || kwargs["enable_thinking"] is not JsonValue ev
            || !ev.TryGetValue<bool>(out var enabled) || !enabled)
            return;

        double? current = null;
        string? currentName = null;
        foreach (var name in new[] { "max_tokens", "max_completion_tokens" })
            if (obj[name] is JsonValue v && TryReadNumber(v, out var tokens))
            { current = tokens; currentName = name; break; }

        if (current is null)
        {
            // Потолка нет вовсе — движок взял бы свой дефолт; даём полный потолок.
            obj["max_tokens"] = maxOutputTokens;
            return;
        }
        if (budget is double budgetValue)
            // min(потолок, max(текущий, бюджет + 1024)): ответу гарантированы 1024
            // токена за бюджетом размышления, но не выше потолка движка.
            obj[currentName!] = (int)Math.Min(maxOutputTokens, Math.Max(current.Value, budgetValue + 1024));
        // Бюджета нет — действует только правило «отсутствует → MaxOutputTokens».
    }

    // Чтение ЛЮБОГО числового ввода JSON: целые — как long (99999999999 в int32 не лезет),
    // дробные — как double. Строка "50000" числом не считается — false.
    // Ветка int — узлы, которые фасад сам дописал в тело (JsonValue<int> от
    // obj[name] = потолок): TryGetValue<long> на них не срабатывает, и без этой
    // ветки повторное чтение (кламп после NormalizeThinking) удалило бы поле.
    private static bool TryReadNumber(JsonValue v, out double value)
    {
        if (v.TryGetValue<long>(out var l)) { value = l; return true; }
        if (v.TryGetValue<double>(out var d)) { value = d; return true; }
        if (v.TryGetValue<int>(out var i)) { value = i; return true; }
        value = 0;
        return false;
    }

    // ─── Прокси ──────────────────────────────────────────────────────────────────────

    // Проксирование в движок и сброс ответа (образец — LlmGatewayEndpoints.cs:215-335):
    // статус и тело — байт в байт, SSE — кусками с Flush, отмена клиента рвёт upstream
    // тем же ctx.RequestAborted. Состояние — только локальное на запрос: два параллельных
    // запроса не делят ни одного изменяемого поля. Учёт расхода (разрез §3): наблюдатели
    // получают копию кусков ПОСЛЕ записи клиенту; после потока — списание факта (usage
    // либо оценка) с возвратом излишка резерва.
    private const long UsageCopyCapBytes = 16L << 20;

    private static async Task ProxyAsync(HttpContext ctx, Protocol protocol, ExternalEngineOptions engine,
        string upstreamPath, byte[] body, string? contentType, IHttpClientFactory httpFactory,
        ILogger log, ExternalApiKey key, ExternalQuotaLedger ledger, QuotaCheck check,
        bool suppressFinalUsageChunk, ExternalLoopGuardOptions loopGuard)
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
            // Апстрим не ответил: запроса не было — резерв возвращается, не списывается.
            ledger.Cancel(check.Reservation);
            await WriteErrorAsync(ctx, protocol, 503, "Локальная модель сейчас недоступна.",
                retryAfterSeconds: 30);
            return;
        }
        catch (OperationCanceledException)
        {
            // Отмена клиента ДО заголовков движка: SendAsync идёт с ctx.RequestAborted,
            // отмена бросает TaskCanceledException (OperationCanceledException) — catch
            // выше её не покрывает. Отвечать некому, но резерв обязан вернуться: иначе
            // он навсегда останется в _reserved и будет душить ключ 429 до рестарта
            // (проба ревью R-Ф5: фаза SendAsync вне try с инвариантом «резерв живёт
            // не дольше запроса»).
            ledger.Cancel(check.Reservation);
            log.LogDebug("Внешний фасад: клиент отменил запрос до ответа движка «{Engine}» (ключ {Prefix})",
                engine.Model, key.Prefix);
            return;
        }

        // Ревью R-Ф5 (0fb50092): «резерв живёт не дольше запроса». ЛЮБОЙ исход после
        // резерва — обрыв клиента до ответа, разрыв TCP со стороны движка, сбой до
        // Settle — обязан вернуть резерв: иначе он навсегда висит в _reserved (память),
        // и повторные обрывы душат ключ 429 до рестарта. Флаг settled не даёт снять
        // резерв дважды, когда Settle уже прошёл.
        var settled = false;
        try
        {
            using (response)
            {
                // Остатки лимитов (разрез §5) — на каждый успешный ответ: остаток на момент
                // ВХОДА запроса (снапшот Before, без его собственного резерва). На 429 фасад
                // пишет остаток After сам (WriteQuotaRefusalAsync).
                AddQuotaHeaders(ctx, key, check.Before, ledger.ResetTimes());
                ctx.Response.StatusCode = (int)response.StatusCode;
                var sse = response.Content.Headers.ContentType?.MediaType == "text/event-stream";
                // Нестрим OpenAI (S4, доработка Content-Length): тело копится и переписывается
                // через нестрим-хелпер ПЕРЕД записью клиенту, поэтому заголовки откладываются
                // до сборки тела, а Content-Length выставляется по фактической длине тела
                // (образец — LlmGatewayEndpoints.cs:206-209). Апстримский Content-Length не
                // пробрасывается: переписанное тело длиннее исходного (проба ревью: 1253 → 1694),
                // контракт заголовок/тело нарушался бы. Anthropic-нестрим не трогаем — байт в байт.
                var bufferNonStream = !sse && protocol != Protocol.Anthropic;
                foreach (var (name, values) in response.Headers.Concat(response.Content.Headers))
                    if (!LlmGatewayEndpoints.DroppedResponseHeaders.Contains(name)
                        && !(bufferNonStream && string.Equals(name, "Content-Length", StringComparison.OrdinalIgnoreCase)))
                        ctx.Response.Headers[name] = values.ToArray();

                ctx.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
                // Заголовки — клиенту сразу, не дожидаясь первого куска тела (тот же приём,
                // что у шлюза: клиент ждёт их, чтобы начать разбор потока). Исключение — нестрим
                // OpenAI: заголовки отложены до сборки тела (Content-Length выставляется ниже).
                if (!bufferNonStream)
                {
                    await ctx.Response.StartAsync(ctx.RequestAborted);
                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                }
                // Наблюдатели учёта (разрез §3): Anthropic — SseUsageObserver (вход из
                // message_start, выход из message_delta, оценка по дельтам через OnTokenCount);
                // OpenAI — OpenAiSseUsageObserver (usage финального чанка).
                SseUsageObserver? anthropic = null;
                OpenAiSseUsageObserver? openai = null;
                var estimatedOutput = 0L;
                if (sse)
                {
                    if (protocol == Protocol.Anthropic)
                    {
                        anthropic = new SseUsageObserver(TimeProvider.System);
                        anthropic.OnTokenCount = count => estimatedOutput = count;
                    }
                    else
                    {
                        openai = new OpenAiSseUsageObserver();
                    }
                }
                // Финальный чанк с usage (choices: []) — служебный: его попросил фасад
                // (клиент не просил). Клиенту не пробрасываем (разрез §3); наблюдатель
                // видит весь поток — расход списывается точным usage, не оценкой.
                OpenAiUsageChunkFilter? usageChunkFilter = null;
                if (sse && suppressFinalUsageChunk)
                    usageChunkFilter = new OpenAiUsageChunkFilter();
                // OpenAI-поток (S4): reasoning-фильтр (delta.reasoning → reasoning_content)
                // создаётся ВСЕГДА — он не зависит от usage-фильтра: если клиент сам просил
                // stream_options.include_usage, финальный чанк едет клиенту и usage-фильтр
                // не включается, а нормализация размышления нужна всё равно. Экземпляр —
                // на запрос: общих изменяемых полей нет (конкурентность S4).
                OpenAiReasoningChunkFilter? reasoningFilter = null;
                if (sse && protocol != Protocol.Anthropic)
                    reasoningFilter = new OpenAiReasoningChunkFilter();
                // Сторож петли (шаг L5): только SSE-путь, ОБОИХ протоколов. Пороги — из
                // конфига (детектор внутри фильтра); состояние — только на запрос: общих
                // изменяемых полей и static нет. Нестрим сторож не включается: проверки
                // готового тела после ответа нет, генерацию он остановить не может —
                // нестрим защищает presence_penalty (шаг L3).
                //
                // Повтор запроса с иным сэмплингом после петли (proxy.py:337-340,
                // LOOP_RETRY: presence_penalty=0.5, temperature=0.1) в этой волне НЕ
                // делаем: у фасада нет заголовка сессии (X-CCS-Session) и соли карантина
                // prefix cache — повтор лёг бы в тот же prefix cache и повторил петлю.
                // Это шаг L6.
                LoopGuardSseFilter? loopGuardFilter = null;
                if (sse && loopGuard.Enabled)
                {
                    if (IsLoopGuardConfigValid(loopGuard))
                        loopGuardFilter = new LoopGuardSseFilter(loopGuard);
                    else
                        // Неверный конфиг (находка R-L2 п.4): LoopDetector.cs:123 (GetRange)
                        // при Ngram > Window+Span или пороге ≤ 0 бросил бы
                        // ArgumentOutOfRangeException. Fail-open: поток идёт как без
                        // сторожа, одна строка лога, исключение в поток не уходит.
                        log.LogWarning("Внешний фасад: конфиг LoopGuard невалиден (Window={Window}, Ngram={Ngram}, Span={Span}, Repeats={Repeats}, MinWords={MinWords}) — сторож не создан, поток идёт без сторожа",
                            loopGuard.Window, loopGuard.Ngram, loopGuard.Span, loopGuard.Repeats, loopGuard.MinWords);
                }
                // Нестрим: копия ответа для разбора usage. Движок — свой vLLM (доверенный),
                // но потолок памяти на запрос всё же есть: сверх UsageCopyCapBytes usage не
                // разбирается, списывается оценка.
                MemoryStream? copy = sse ? null : new MemoryStream();
                // copyOverflow — потолок копирования превышен (fail-open):
                // накопленное отдано как есть, дальше пишем потоково, как до правки.
                var copyOverflow = false;
                var streamBytes = 0L;
                var aborted = false;
                // Петля сработала (шаг L5): штатный хвост потока скипается — клиент уже
                // получил закрытие (BuildTermination), дописывать нечего.
                var loopFired = false;

                var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
                try
                {
                    await using var upstreamBody = await response.Content.ReadAsStreamAsync(ctx.RequestAborted);
                    int read;
                    try
                    {
                        while ((read = await upstreamBody.ReadAsync(buffer, ctx.RequestAborted)) > 0)
                        {
                            // Клиенту — ПЕРВЫМИ (разрез §3): копия куска наблюдателю учёта
                            // передаётся после записи клиенту, не раньше. Порядок на каждый
                            // кусок (S4, L5): reasoning-фильтр → usage-фильтр (если включён)
                            // → сторож петли (если включён) → запись клиенту. Наблюдателям
                            // учёта — ИСХОДНЫЕ байты куска: счёт расхода нормализацией не
                            // меняется. Anthropic-поток проходит мимо цепочки (байт в байт,
                            // без аллокаций) ТОЛЬКО когда сторож выключен: при включённом
                            // стороже он идёт через цепочку наравне с OpenAI.
                            if (sse && (reasoningFilter is not null || usageChunkFilter is not null
                                    || loopGuardFilter is not null))
                            {
                                ReadOnlySpan<byte> toClient = buffer.AsSpan(0, read);
                                if (reasoningFilter is not null)
                                    toClient = reasoningFilter.Feed(toClient);
                                if (usageChunkFilter is not null)
                                    toClient = usageChunkFilter.Feed(toClient);
                                if (loopGuardFilter is not null)
                                    toClient = loopGuardFilter.Feed(toClient);
                                if (toClient.Length > 0)
                                {
                                    await ctx.Response.Body.WriteAsync(toClient.ToArray(), ctx.RequestAborted);
                                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                                }
                                // Петля (шаг L5): отфильтрованные байты клиенту записаны —
                                // теперь штатное закрытие (BuildTermination), Flush и выход
                                // из цикла чтения: using (response) закроет соединение, vLLM
                                // снимет генерацию. Штатный хвост потока скипается
                                // (loopFired). Общий SettleUsage ниже вызывается РОВНО ОДИН
                                // раз: usage не приедет (поток оборван фасадом) — леджер
                                // спишет оценку (дельты/байты). Обрыв клиента во время
                                // закрытия наружу необработанным исключением не уходит:
                                // внешний catch вернёт резерв и заглушит сбой начатого
                                // ответа. Повтор с иным сэмплингом — не в этой волне (L6,
                                // см. комментарий у создания сторожа).
                                if (loopGuardFilter is { LoopDetected: true })
                                {
                                    var termination = loopGuardFilter.BuildTermination();
                                    await ctx.Response.Body.WriteAsync(termination, ctx.RequestAborted);
                                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                                    loopFired = true;
                                    log.LogWarning("Внешний фасад: петля в потоке — движок «{Engine}» остановлен (ключ {Prefix})",
                                        engine.Model, key.Prefix);
                                    break;
                                }
                            }
                            else if (bufferNonStream && !copyOverflow)
                            {
                                if (copy!.Length + read <= UsageCopyCapBytes)
                                {
                                    // Копим: клиенту — после конца потока, переписанным тело.
                                    copy.Write(buffer, 0, read);
                                }
                                else
                                {
                                    // Потолок превышен (fail-open, без исключений):
                                    // накопленное — как есть, дальше потоково, как до правки.
                                    copyOverflow = true;
                                    // Заголовки нестрима OpenAI отложены до сборки тела, но тело
                                    // не собирается (потолок): стартуем ответ перед первой записью.
                                    // Content-Length не выставляется — уходит chunked.
                                    if (!ctx.Response.HasStarted)
                                        await ctx.Response.StartAsync(ctx.RequestAborted);
                                    await ctx.Response.Body.WriteAsync(copy.ToArray(), ctx.RequestAborted);
                                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                                    await ctx.Response.Body.WriteAsync(buffer.AsMemory(0, read), ctx.RequestAborted);
                                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                                }
                            }
                            else
                            {
                                await ctx.Response.Body.WriteAsync(buffer.AsMemory(0, read), ctx.RequestAborted);
                                await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                            }
                            streamBytes += read;
                            if (anthropic is not null)
                            {
                                try { anthropic.Feed(buffer.AsSpan(0, read)); }
                                catch (Exception ex) { log.LogDebug(ex, "Наблюдатель Anthropic упал — учёт по оценке"); anthropic = null; }
                            }
                            if (openai is not null)
                            {
                                try { openai.Feed(buffer.AsSpan(0, read)); }
                                catch (Exception ex) { log.LogDebug(ex, "Наблюдатель OpenAI упал — учёт по оценке"); openai = null; }
                            }
                            // Копия для разбора usage: нестрим OpenAI копится в своей ветке
                            // выше (иначе двойная запись), Anthropic-нестрим — здесь.
                            if (copy is not null && !bufferNonStream && copy.Length + read <= UsageCopyCapBytes)
                                copy.Write(buffer, 0, read);
                        }
                    }
                    catch (OperationCanceledException)
                    {
                        // Клиент оборвал поток: ответ уже начат, дописывать некому. Обрыв без
                        // usage — не повод списывать ноль (разрез §3): ниже списывается оценка.
                        aborted = true;
                    }
                    // Конец потока: хвост последнего события (если пустая строка не пришла)
                    // — клиенту, если это не отброшенный финальный чанк. При обрыве клиента
                    // не пишем: дописывать некому, исход и так уйдёт в оценку. При петле
                    // (шаг L5) хвост тоже скипается: закрытие уже записано из
                    // BuildTermination, остаток буфера сторожа — хвост сработавшего события.
                    if (!aborted && !loopFired)
                    {
                        if (sse)
                        {
                            // Хвост reasoning-фильтра (S4) → в usage-фильтр (если он есть)
                            // → клиенту; затем хвост usage-фильтра клиенту (как раньше).
                            var tail = reasoningFilter?.Flush() ?? [];
                            if (usageChunkFilter is not null && tail.Length > 0)
                                tail = usageChunkFilter.Feed(tail);
                            if (tail.Length > 0)
                            {
                                await ctx.Response.Body.WriteAsync(tail, ctx.RequestAborted);
                                await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                            }
                            if (usageChunkFilter is not null)
                            {
                                var usageTail = usageChunkFilter.Flush();
                                if (usageTail.Length > 0)
                                {
                                    await ctx.Response.Body.WriteAsync(usageTail, ctx.RequestAborted);
                                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                                }
                            }
                        }
                        else if (bufferNonStream && !copyOverflow)
                        {
                            // Нестрим OpenAI (S4): накопленное тело переписывается через
                            // нестрим-хелпер ПЕРЕД записью клиенту. Не JSON или reasoning
                            // нет — тело уходит как есть (fail-open).
                            var bytes = copy!.ToArray();
                            if (OpenAiReasoningChunkFilter.TryRewriteNonStream(bytes, out var rewritten))
                                bytes = rewritten;
                            // Content-Length — по фактической длине тела: заголовки нестрима
                            // OpenAI отложены до сборки тела (см. выше), ответ ещё не начат —
                            // заголовок выставляется. Переписанное тело может отличаться от
                            // апстримского, пробрасывать его длину нельзя (доработка S4).
                            ctx.Response.ContentLength = bytes.Length;
                            await ctx.Response.Body.WriteAsync(bytes, ctx.RequestAborted);
                            await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                        }
                    }
                }
                finally
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                }

                var (actual, estimated) = SettleUsage(protocol, anthropic, openai, estimatedOutput,
                    body.Length, streamBytes, copy);
                ledger.Settle(check.Reservation, actual, estimated);
                settled = true;
                log.LogInformation("Внешний фасад: движок «{Engine}», ключ {Prefix}, статус {Status}, списано {Tokens}{Est}",
                    engine.Model, key.Prefix, (int)response.StatusCode, actual, estimated ? " (оценка)" : "");
                if (aborted)
                    log.LogDebug("Внешний фасад: клиент оборвал поток движка «{Engine}» (ключ {Prefix})",
                        engine.Model, key.Prefix);
            }
        }
        catch (Exception ex)
        {
            // Исход, не дошедший до Settle: разрыв TCP движка (HttpRequestException/
            // IOException/HttpIOException на ReadAsync), обрыв клиента до ответа, сбой
            // заголовков. Резерв возвращается, НЕ списывается (проба ревью: usage не
            // изменился, следующий запрос ключа не получает 429).
            if (!settled)
            {
                ledger.Cancel(check.Reservation);
                log.LogWarning(ex, "Внешний фасад: соединение оборвалось после резерва — резерв возвращён (движок «{Engine}», ключ {Prefix})",
                    engine.Model, key.Prefix);
            }
            // Сбой ДО начала ответа (заголовки, копирование, StartAsync): заглушать
            // нельзя — ASP.NET считает запрос штатно завершённым, и клиент получит
            // 200 с пустым телом вместо ошибки. Ответ не начат — пробрасываем хосту
            // (дельта R-Ф5, п.1). Начат — глушим: клиенту уже уходит поток.
            if (!ctx.Response.HasStarted) throw;
        }
    }

    // Защита от неверного конфига сторожа (находка R-L2 п.4): при Ngram > Window+Span
    // или любом пороге ≤ 0 сторож НЕ создаётся (fail-open — поток идёт как без сторожа,
    // одна строка лога пишется у создания). LoopDetector.cs:123 (GetRange) на таком
    // конфиге бросил бы ArgumentOutOfRangeException — исключение в поток не должно уходить.
    private static bool IsLoopGuardConfigValid(ExternalLoopGuardOptions g) =>
        g.Window > 0 && g.Ngram > 0 && g.Repeats > 0 && g.MinWords > 0 && g.Span > 0
        && g.Ngram <= g.Window + g.Span;

    // Полный вход Anthropic-usage: input_tokens не включает кэш, поэтому составные
    // части cache_creation_input_tokens и cache_read_input_tokens прибавляются к нему.
    // Ни одного из трёх полей нет — null (SettleUsage спишет оценку).
    private static long? SumPromptTokens(long? input, long? cacheCreation, long? cacheRead)
    {
        if (input is null && cacheCreation is null && cacheRead is null) return null;
        return (input ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0);
    }

    // Итог списания после ответа (разрез §3): usage наблюдателя (SSE) либо JSON нестрима;
    // usage нет (обрыв, движок не прислал) — оценка: вход = байты тела / 4, выход =
    // символы дельт / 4 (для Anthropic — OnTokenCount, та же эвристика SseUsageObserver:87-90;
    // для OpenAI — размер потока / 4: наблюдатель шага Ф3 символы дельт не ведёт, а его
    // файл сейчас в доработке Д-Ф3, не трогаем). estimated=true; ноль не списывается
    // никогда — леджер поднимает до 1.
    private static (long Actual, bool Estimated) SettleUsage(Protocol protocol,
        SseUsageObserver? anthropic, OpenAiSseUsageObserver? openai, long estimatedOutput,
        long bodyBytes, long streamBytes, MemoryStream? copy)
    {
        long? input = null;
        long? output = null;
        if (anthropic is not null)
        {
            var usage = anthropic.Complete();
            // Anthropic-usage: input_tokens идёт БЕЗ кэша — полный prompt это
            // input + cache_creation + cache_read. Без кэш-составляющих квота ключа
            // площадки занижается на порядки (инцидент Р49: 1,15K вместо ≈57,7K).
            input = SumPromptTokens(usage.InputTokens, usage.CacheCreationTokens, usage.CacheReadTokens);
            output = usage.OutputTokens;
        }
        else if (openai is not null)
        {
            var usage = openai.Complete();
            input = usage.InputTokens;
            output = usage.OutputTokens;
        }
        else if (copy is not null)
        {
            TryReadUsage(copy, protocol, out input, out output);
        }

        var inputEstimate = bodyBytes / 4;
        var outputEstimate = anthropic is not null ? estimatedOutput : streamBytes / 4;
        var actual = (input ?? inputEstimate) + (output ?? outputEstimate);
        return (actual, input is null || output is null);
    }

    // usage нестрим-ответа (разрез §3): Anthropic — usage.input_tokens ВМЕСТЕ с
    // cache_creation_input_tokens/cache_read_input_tokens (input их не включает), плюс
    // usage.output_tokens; OpenAI — usage.prompt_tokens/completion_tokens.
    // Битый JSON или поля нет — null.
    private static void TryReadUsage(MemoryStream copy, Protocol protocol, out long? input, out long? output)
    {
        input = null;
        output = null;
        try
        {
            copy.Position = 0;
            using var doc = JsonDocument.Parse(copy);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            if (!doc.RootElement.TryGetProperty("usage", out var usage)) return;
            if (protocol == Protocol.Anthropic)
            {
                long? inTokens = null, cacheCreation = null, cacheRead = null;
                if (usage.TryGetProperty("input_tokens", out var i) && i.TryGetInt64(out var iv)) inTokens = iv;
                if (usage.TryGetProperty("cache_creation_input_tokens", out var cc) && cc.TryGetInt64(out var ccv)) cacheCreation = ccv;
                if (usage.TryGetProperty("cache_read_input_tokens", out var cr) && cr.TryGetInt64(out var crv)) cacheRead = crv;
                input = SumPromptTokens(inTokens, cacheCreation, cacheRead);
                if (usage.TryGetProperty("output_tokens", out var o) && o.TryGetInt64(out var ov)) output = ov;
            }
            else
            {
                if (usage.TryGetProperty("prompt_tokens", out var i) && i.TryGetInt64(out var iv)) input = iv;
                if (usage.TryGetProperty("completion_tokens", out var o) && o.TryGetInt64(out var ov)) output = ov;
            }
        }
        catch (JsonException)
        {
            // Ответ не JSON или обрезан — списывается оценка.
        }
    }

    // Заголовки остатков (разрез §5): x-ratelimit-{limit,remaining,reset}-tokens-day|month.
    // Сброс — ISO-8601; остаток не уходит в минус.
    private static void AddQuotaHeaders(HttpContext ctx, ExternalApiKey key, QuotaSnapshot snapshot,
        (DateTimeOffset DayReset, DateTimeOffset MonthReset) resets)
    {
        const string IsoFormat = "yyyy-MM-ddTHH:mm:sszzz";
        if (key.DailyTokenLimit is { } dayLimit)
        {
            ctx.Response.Headers["x-ratelimit-limit-tokens-day"] = dayLimit.ToString();
            ctx.Response.Headers["x-ratelimit-remaining-tokens-day"] =
                Math.Max(0, dayLimit - snapshot.DaySpent - snapshot.DayReserved).ToString();
            ctx.Response.Headers["x-ratelimit-reset-tokens-day"] = resets.DayReset.ToString(IsoFormat);
        }
        if (key.MonthlyTokenLimit is { } monthLimit)
        {
            ctx.Response.Headers["x-ratelimit-limit-tokens-month"] = monthLimit.ToString();
            ctx.Response.Headers["x-ratelimit-remaining-tokens-month"] =
                Math.Max(0, monthLimit - snapshot.MonthSpent - snapshot.MonthReserved).ToString();
            ctx.Response.Headers["x-ratelimit-reset-tokens-month"] = resets.MonthReset.ToString(IsoFormat);
        }
    }

    // 429 квота (разрез §5): текст по периоду, остатки лимитов (After — резерв не влез)
    // и Retry-After в секундах до сброса.
    private static async Task WriteQuotaRefusalAsync(HttpContext ctx, Protocol protocol,
        QuotaCheck check, ExternalApiKey key, ExternalQuotaLedger ledger, ILogger log)
    {
        var resets = ledger.ResetTimes();
        var (message, reset) = check.Reason == QuotaReason.Daily
            ? ("Исчерпана суточная квота ключа, сброс в 00:00 МСК.", resets.DayReset)
            : ("Исчерпана месячная квота ключа, сброс 1-го числа.", resets.MonthReset);
        var retryAfter = (long)Math.Max(1, (reset - DateTimeOffset.UtcNow).TotalSeconds);
        log.LogWarning("Внешний фасад: у ключа {Prefix} кончилась квота ({Reason})", key.Prefix, check.Reason);
        AddQuotaHeaders(ctx, key, check.After, resets);
        await WriteErrorAsync(ctx, protocol, 429, message, retryAfterSeconds: retryAfter);
    }

    // ─── Отказы ──────────────────────────────────────────────────────────────────────

    // Тело отказа — родной формат протокола (разрез §5): Anthropic
    // {"type":"error","error":{"type","message"}}, OpenAI {"error":{"message","type","code"}}.
    // Тексты по-русски. busy — 503 «движок занят нашими чатами» (overloaded/server_overloaded,
    // §5): отличается от «движок не отвечает» (api_error/service_unavailable).
    private static Task WriteErrorAsync(HttpContext ctx, Protocol protocol, int status, string message,
        long? retryAfterSeconds = null, bool busy = false)
    {
        var (anthropicType, openaiType, openaiCode) = status switch
        {
            400 => ("invalid_request_error", "invalid_request_error", "invalid_json_body"),
            401 => ("authentication_error", "invalid_request_error", "invalid_api_key"),
            403 => ("permission_error", "invalid_request_error", "permission_denied"),
            404 => ("not_found_error", "invalid_request_error", "model_not_found"),
            413 => ("request_too_large", "invalid_request_error", "request_too_large"),
            429 => ("rate_limit_error", "rate_limit_error", "insufficient_quota"),
            503 => busy
                ? ("overloaded_error", "server_error", "server_overloaded")
                : ("api_error", "server_error", "service_unavailable"),
            _ => throw new ArgumentOutOfRangeException(nameof(status)),
        };
        // Retry-After в секундах — на всех 429 и 503 (разрез §5).
        if (retryAfterSeconds is { } retryAfter)
            ctx.Response.Headers.RetryAfter = retryAfter.ToString();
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