using System.Buffers;
using System.Collections.Frozen;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm.Claude;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services.Llm.Gateway;

// Шлюз LLM (ADR-016, план §3 задача 1.2): CLI на устройстве ходит сюда через сайдкар по адресу
// /gw/t/{turnId}/llm/…, шлюз подставляет учётные данные сервера и проксирует на upstream.
//
// Что шлюз делает сам, а не отдаёт на откуп клиенту:
// - upstream и модель — по маршруту токена хода (UpstreamSelector), заголовки авторизации
//   клиента выбрасываются;
// - GET api/hello отвечает сам: CLI стучится туда при старте, а сторонние upstream дают 404;
// - к подписке добавляет anthropic-beta: oauth-2025-04-20 (CLI в режиме AUTH_TOKEN его не шлёт);
// - заголовки anthropic-ratelimit-unified-* ответа пишет в пул через SubscriptionLimitRecorder —
//   ту же точку, что rate_limit_event хода;
// - SSE отдаёт без буферизации: каждый прочитанный кусок сразу уходит клиенту с Flush.
// Любой HTTP-метод проходит: CLI и streamable HTTP шлют не только POST.
public static class LlmGatewayEndpoints
{
    public const string HttpClientName = "llm-gateway";
    public const string Route = "/gw/t/{turnId}/llm/{**path}";
    public const string OAuthBeta = "oauth-2025-04-20";
    // Маркер сжатия, который шлюз добавляет upstream: CLI-заголовок x-claude-code-compaction
    // (ADR-029) вырезается (DropRequestHeaders), а прокси локальной модели маршрутизирует
    // запрос-суммаризацию в облако по этому собственному маркеру, не разбирая тело.
    public const string CompactionMarkerHeader = "x-ccs-compaction";

    // Заголовки, которые не пересылаются upstream: авторизация клиента (её заменяет шлюз),
    // токен хода и hop-by-hop. anthropic-beta собирается отдельно.
    // Gateway hint headers (CLAUDE_CODE_GATEWAY_HINT_HEADERS=1) — consumed шлюзом для
    // статистики локальных моделей (ADR-029): upstream (vLLM/прокси) их не ждёт, строгий
    // прокси мог бы отклонить неизвестные x-claude-code-*.
    private static readonly HashSet<string> DropRequestHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "Host", "Authorization", "x-api-key", TurnTokenEndpointFilter.HeaderName,
        TurnTokenEndpointFilter.DeviceFingerprintHeader, "anthropic-beta",
        "Connection", "Keep-Alive", "Proxy-Authorization", "Proxy-Connection", "TE", "Trailer",
        "Transfer-Encoding", "Upgrade", "Content-Length", "Cookie",
        GatewayHintHeaders.RequestClassHeader, GatewayHintHeaders.AgentTypeHeader,
        GatewayHintHeaders.CompactionHeader, GatewayHintHeaders.ContextCompactedHeader,
        "x-claude-code-prompt-id", "x-claude-code-prev-tool-durations",
    };

    // Общий для обоих шлюзов (LLM и MCP): hop-by-hop и всё, чем upstream мог бы выставить
    // куки или затеять аутентификацию на стороне устройства — клиент шлюза знает только токен хода.
    internal static readonly FrozenSet<string> DroppedResponseHeaders = new[]
    {
        "Connection", "Keep-Alive", "Proxy-Connection", "TE", "Trailer", "Transfer-Encoding", "Upgrade",
        "Set-Cookie", "Set-Cookie2", "WWW-Authenticate", "Proxy-Authenticate", "Authentication-Info",
    }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    public static IEndpointConventionBuilder MapLlmGateway(this IEndpointRouteBuilder app) =>
        app.Map(Route, HandleAsync)
            // Выключенный шлюз не отличим от отсутствующего: 404 раньше проверки токена.
            .AddEndpointFilter((ctx, next) =>
                ctx.HttpContext.RequestServices.GetRequiredService<IOptionsMonitor<LlmGatewayOptions>>().CurrentValue.Enabled
                    ? next(ctx)
                    : ValueTask.FromResult<object?>(Results.NotFound()))
            // Токен хода устройства или серверного хода провайдера (NormalizeToolInputArrays)
            .AddEndpointFilter(TurnTokenEndpointFilter.InvokeWithServerTurnAsync)
            // Авторизация — токен хода (фильтр выше), а не JWT пользователя.
            .AllowAnonymous();

    private static async Task HandleAsync(HttpContext ctx, string? path, UpstreamSelector selector,
        TurnTokenService tokens, SubscriptionLimitRecorder limits, IHttpClientFactory httpFactory,
        IOptionsMonitor<LlmGatewayOptions> options, ILoggerFactory loggers)
    {
        var grant = (TurnTokenGrant)ctx.Items[typeof(TurnTokenGrant)]!;
        path ??= "";

        if (HttpMethods.IsGet(ctx.Request.Method) && path.Equals("api/hello", StringComparison.OrdinalIgnoreCase))
        {
            await Results.Json(new { message = "hello" }).ExecuteAsync(ctx);
            return;
        }

        if (grant.Route is null)
        {
            await WriteErrorAsync(ctx, StatusCodes.Status403Forbidden, "Ход не проходит через шлюз LLM.");
            return;
        }

        var decision = selector.ResolveUpstream(grant.Route, grant.SessionId);
        if (decision.Upstream is not { } upstream)
        {
            await WriteErrorAsync(ctx, decision.FailureStatus, decision.FailureText ?? "Шлюз отказал.");
            return;
        }
        if (upstream.Route != grant.Route)
            tokens.Reroute(grant.TurnId, upstream.Route);

        var normalize = selector.NormalizesToolInput(upstream.Route);
        var scrub = selector.ScrubsLateToolBlocks(upstream.Route);
        var scrubThinking = selector.ScrubsHistoryThinking(upstream.Route);
        var scrubToolRef = selector.ScrubsToolReferenceBlocks(upstream.Route);
        // Вычистка побеждает восстановление: оба флага сразу — ошибка конфига (LlmProviderConfig).
        var restoreThinkingDir = scrubThinking ? null : selector.HistoryThinkingTranscriptsDir(upstream.Route);
        var (request, requestBody, scrubStats, thinkingBlocks, restoreStats, toolRefBlocks) =
            await BuildRequestAsync(ctx, path, upstream, selector, normalize, scrub, scrubThinking,
                scrubToolRef, restoreThinkingDir);
        using var _ = request;
        if (scrubToolRef && IsMessagesPath(path) && toolRefBlocks > 0)
        {
            loggers.CreateLogger(LogCategory).LogWarning(
                "Шлюз LLM заменил блоки tool_reference текстом: провайдер {Provider}, блоков {Blocks}, ход {TurnId}",
                upstream.Route.ProviderKey, toolRefBlocks, grant.TurnId);
        }
        if (scrubThinking && IsMessagesPath(path) && thinkingBlocks > 0)
        {
            loggers.CreateLogger(LogCategory).LogWarning(
                "Шлюз LLM вычистил thinking-блоки истории для стабильности префиксного кэша: провайдер {Provider}, блоков {Blocks}, ход {TurnId}",
                upstream.Route.ProviderKey, thinkingBlocks, grant.TurnId);
        }
        if (restoreStats.RestoredBlocks > 0)
        {
            loggers.CreateLogger(LogCategory).LogInformation(
                "Шлюз LLM восстановил thinking-блоки истории из транскрипта CLI: провайдер {Provider}, блоков {Blocks}, ответов {Messages}, ход {TurnId}",
                upstream.Route.ProviderKey, restoreStats.RestoredBlocks, restoreStats.Messages, grant.TurnId);
        }
        if (scrubStats.RemovedBlocks > 0)
        {
            var scrubLog = loggers.CreateLogger(LogCategory);
            scrubLog.LogWarning(
                "Шлюз LLM вычистил блоки late tool additions из тела запроса: провайдер {Provider}, блоков {Blocks}, сообщений {Messages}, ход {TurnId}",
                upstream.Route.ProviderKey, scrubStats.RemovedBlocks, scrubStats.RemovedMessages, grant.TurnId);
            DumpRequest(options.CurrentValue, requestBody, grant.TurnId, scrubLog);
        }

        // Опциональные швы метрик локальной модели — через GetService (единый стиль: биндинг
        // endpoint'а не тянет их как обязательные параметры HandleAsync, а тесты без них — null).
        // Решаются ДО отправки запроса: «скорость ответа» мерится от SendAsync, поэтому её гейт
        // («маршрут локальный, метрики включены») нужен тоже до него.
        var statsOptions = ctx.RequestServices.GetService<IOptionsMonitor<LocalModelStatsOptions>>();
        var time = ctx.RequestServices.GetService<TimeProvider>();
        var providers = ctx.RequestServices.GetService<LlmProviderRegistry>();
        var answerSpeed = ctx.RequestServices.GetService<ILocalModelAnswerSpeed>();
        // Время старта снимаем только когда оно кому-то нужно: без сборщика — ни одной лишней
        // аллокации, поведение шлюза прежнее. Гейт — тот же, что у CreateUsageObserver ниже
        // (локальный маршрут по модели + включённые метрики): облачный запрос в скорость
        // локальной модели не входит. Дорожка — по ProviderKey маршрута (StatsTrackOf), как у
        // счётчика хода; неизвестный ключ и подписка без провайдера — «main».
        DateTimeOffset? startedAt = null;
        string? answerTrack = null;
        if (answerSpeed is not null && statsOptions?.CurrentValue.Enabled == true && time is not null
            && providers?.ResolveByModel(upstream.Route.Model)?.IsLocal is true)
        {
            startedAt = time.GetUtcNow();
            answerTrack = providers.StatsTrackOf(upstream.Route.ProviderKey) ?? LocalModelStatsPoller.MainTrackName;
        }

        HttpResponseMessage response;
        try
        {
            response = await httpFactory.CreateClient(HttpClientName)
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ctx.RequestAborted);
        }
        catch (HttpRequestException ex)
        {
            await WriteErrorAsync(ctx, StatusCodes.Status502BadGateway, $"Upstream недоступен: {ex.Message}");
            return;
        }

        using (response)
        {
            if (upstream.IsSubscription)
            {
                if ((int)response.StatusCode == StatusCodes.Status401Unauthorized)
                    selector.ReportAuthRejected(upstream.Route);
                foreach (var m in ClaudeRateLimitParser.FromUnifiedHeaders(name => Header(response, name)))
                    limits.Record(upstream.Route.SubscriptionKey, m, "gateway", context: $"шлюз, ход {grant.TurnId}");
            }

            // Нормализатор (флаг провайдера): решаем по типу ответа. Успешный JSON правится
            // целиком ДО заголовков — меняется Content-Length; SSE — фильтром в цикле ниже.
            // Без флага — прежний путь байт в байт, ни одной лишней аллокации.
            var mediaType = response.Content.Headers.ContentType?.MediaType;
            ToolInputResponseFilter? sse = null;
            byte[]? fixedJson = null;
            if (normalize)
            {
                var schemas = ToolInputResponseFilter.ToolSchemas(requestBody);
                var log = loggers.CreateLogger(LogCategory);
                var fixes = 0;
                void OnFix(ToolInputFix fix)
                {
                    fixes++;
                    log.LogWarning(
                        "Шлюз LLM развернул обёртку {{\"item\": …}} в tool_use.input: инструмент {Tool}, провайдер {Provider}, поля {Paths}, ход {TurnId}",
                        fix.ToolName, upstream.Route.ProviderKey, string.Join(", ", fix.Paths), grant.TurnId);
                    if (fixes == 1) DumpRequest(options.CurrentValue, requestBody, grant.TurnId, log);
                }
                if (string.Equals(mediaType, "text/event-stream", StringComparison.OrdinalIgnoreCase))
                    sse = new ToolInputResponseFilter(schemas, OnFix);
                else if (response.IsSuccessStatusCode && mediaType?.Contains("json", StringComparison.OrdinalIgnoreCase) == true)
                    fixedJson = ToolInputResponseFilter.NormalizeMessage(
                        await response.Content.ReadAsByteArrayAsync(ctx.RequestAborted), schemas, OnFix);
            }

            ctx.Response.StatusCode = (int)response.StatusCode;
            foreach (var (name, values) in response.Headers.Concat(response.Content.Headers))
                if (!DroppedResponseHeaders.Contains(name))
                    ctx.Response.Headers[name] = values.ToArray();

            if (fixedJson is not null)
            {
                ctx.Response.ContentLength = fixedJson.Length;
                await ctx.Response.Body.WriteAsync(fixedJson, ctx.RequestAborted);
                return;
            }

            ctx.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
            // Заголовки — клиенту сразу, не дожидаясь первого куска тела: CLI ждёт их, чтобы
            // начать разбор потока.
            await ctx.Response.StartAsync(ctx.RequestAborted);
            await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
            // Тело JSON уже прочитано нормализатором (ReadAsByteArrayAsync буферизует контент)
            // — повторное чтение отдаёт те же байты
            await using var body = await response.Content.ReadAsStreamAsync(ctx.RequestAborted);
            var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
            var filtered = sse is null ? null : new ArrayBufferWriter<byte>();

            // Наблюдатель метрик локальной модели (статистика локальных моделей): создаётся только
            // в ветке БЕЗ нормализатора (sse is null) и только когда ответ — SSE, маршрут
            // локальный и метрики включены; иначе поведение шлюза не меняется ни на байт.
            // Копия каждого куска идёт наблюдателю ПОСЛЕ записи клиенту (клиент — первым).
            // LlmProviderRegistry — из DI (GetService): в тестах шлюза без него null →
            // наблюдатель не создаётся, поведение прежнее.
            // Все опциональные швы — через GetService (единый стиль); statsOptions/time/providers
            // решены выше, до SendAsync (их требует гейт скорости ответа), здесь — только sink.
            var sink = ctx.RequestServices.GetService<ILocalModelRequestSink>();
            var observer = CreateUsageObserver(sse, mediaType, grant, providers, statsOptions, time, sink);
            // observer non-null ⟹ sink non-null (CreateUsageObserver проверяет sink is null → null).
            // requestId — уникальный на HTTP-запрос (Guid "N"): параллельные запросы одного
            // хода (сабагенты, боковые) не затирают друг друга в счётчике (M4).
            var requestId = Guid.NewGuid().ToString("N");
            if (observer is not null)
            {
                // providerKey — ключ провайдера ИЗ МАРШРУТА гранта (B6): атрибуция по маршруту,
                // а не по разрешению модели; у подписки провайдера нет — null. Гейт создания
                // наблюдателя (CreateUsageObserver) не меняется: учёт хода — только шлюз (ADR-029 п.3).
                sink!.OnRequestStarted(requestId, grant.TurnId, grant.Route?.ProviderKey);
                // Подсказочные заголовки CLI (ADR-029): класс запроса, тип агента, компакция —
                // бесплатная атрибуция для разреза «основной ход / субагенты / компакция».
                // Недоверенный ввод: GatewayHintHeaders.From валидирует/обрезает; null — нет.
                var hints = GatewayHintHeaders.From(ctx.Request.Headers);
                if (hints is not null)
                    sink!.OnRequestHints(requestId, grant.TurnId, hints);
                // M5: живая скорость — наблюдатель шлёт счётчик токенов на каждую дельту.
                observer.OnTokenCount = count => sink!.OnTokenCount(requestId, grant.TurnId, count);
            }
            // Скорость ответа: тот же requestId, что у приёмника хода. Начало — ДО отправки
            // (снималось выше), поэтому в полное время запроса входят и установка соединения, и
            // ожидание заголовков. Конец даёт только наблюдатель, поэтому начало — только с ним:
            // без наблюдателя (не-SSE ответ, работает нормализатор) запись не открывается —
            // она висела бы открытой до TTL и в метрику не попадала. Если наблюдатель упадёт
            // посреди потока, начатая запись не завершится — её снимает TTL открытых запросов.
            // Вызов защищён: исключение сборщика не рвёт поток клиента (тот же запрет, что у
            // двух остальных точек; здесь поток ещё не начал писаться).
            if (observer is not null && answerSpeed is { } speed && startedAt is { } started)
            {
                try
                {
                    speed.OnRequestStarted(requestId, answerTrack!, started);
                }
                catch (Exception ex)
                {
                    loggers.CreateLogger(LogCategory).LogDebug(ex,
                        "Сборщик скорости ответа не принял начало (ход {TurnId}) — запрос вне метрики", grant.TurnId);
                }
            }
            // «Первый токен» сообщаем приёмнику один раз: SawFirstDelta после первой дельты
            // остаётся true на всех последующих кусках, без флага OnFirstToken ушёл бы на каждый.
            var firstTokenSent = false;

            try
            {
                int read;
                while ((read = await body.ReadAsync(buffer, ctx.RequestAborted)) > 0)
                {
                    if (sse is null)
                        await ctx.Response.Body.WriteAsync(buffer.AsMemory(0, read), ctx.RequestAborted);
                    else
                    {
                        sse.Push(buffer.AsSpan(0, read), filtered!);
                        await WriteFilteredAsync(ctx, filtered!);
                    }
                    // Наблюдатель — ПОСЛЕ клиента: клиент уже получил байты, копия только
                    // для метрик. Любое исключение глотается (лог Debug), поток клиента не
                    // искажается; упавший наблюдатель отключается до конца запроса.
                    if (observer is { } obs)
                    {
                        try
                        {
                            obs.Feed(buffer.AsSpan(0, read));
                            if (obs.SawFirstDelta && !firstTokenSent)
                            {
                                firstTokenSent = true;
                                sink!.OnFirstToken(requestId, grant.TurnId);
                                // Тот же момент «первого токена» для скорости ответа (time не null:
                                // он уже нужен был, чтобы снять startedAt и создать наблюдателя).
                                // Свой try: без него падение сборщика скорости ловилось бы общим
                                // catch ниже — а тот гасит наблюдателя до конца запроса
                                // (observer = null), то есть весь учёт метрик хода, а не только
                                // скорость ответа.
                                try
                                {
                                    answerSpeed?.OnFirstToken(requestId, time!.GetUtcNow());
                                }
                                catch (Exception ex)
                                {
                                    loggers.CreateLogger(LogCategory).LogDebug(ex,
                                        "Сборщик скорости ответа не принял первый токен (ход {TurnId})", grant.TurnId);
                                }
                            }
                        }
                        catch (Exception ex)
                        {
                            loggers.CreateLogger(LogCategory).LogDebug(ex,
                                "Наблюдатель метрик локальной модели упал (ход {TurnId}) — отключён до конца запроса",
                                grant.TurnId);
                            observer = null;
                        }
                    }
                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                }
                if (sse is not null)
                {
                    sse.Complete(filtered!);
                    await WriteFilteredAsync(ctx, filtered!);
                    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
                }
                // Поток закончился: снимаем итог и отдаём приёмнику.
                if (observer is { } done)
                {
                    try
                    {
                        var usage = done.Complete();
                        // Токены — из usage ответа (null — движок usage не отдал): тогда запрос не
                        // входит в Σ скорости, но считается в requests окна. Каждый получатель — в
                        // своём try: падение одного получателя не стоит итога другого.
                        try
                        {
                            answerSpeed?.OnRequestCompleted(requestId, usage.OutputTokens, time!.GetUtcNow());
                        }
                        catch (Exception ex)
                        {
                            loggers.CreateLogger(LogCategory).LogDebug(ex,
                                "Сборщик скорости ответа не принял итог (ход {TurnId})", grant.TurnId);
                        }
                        sink!.OnRequestCompleted(requestId, grant.TurnId, usage);
                    }
                    catch (Exception ex)
                    {
                        loggers.CreateLogger(LogCategory).LogDebug(ex,
                            "Итог наблюдателя метрик не доставлен (ход {TurnId})", grant.TurnId);
                    }
                }
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }
        }
    }

    public const string LogCategory = "ClaudeHomeServer.LlmGateway";

    // Имя файла дампа: префикс, метка времени UTC и id хода шлюза (Guid "N")
    public const string DumpFilePrefix = "gw-normalized-";
    private static readonly System.Text.RegularExpressions.Regex DumpFileName =
        new(@"^gw-normalized-\d{8}-\d{6}-\d{3}-[0-9a-f]{32}\.json$", System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    // Наблюдатель метрик локальной модели (статистика локальных моделей): создаётся только когда
    // (а) ответ — SSE, (б) маршрут локальный (ResolveByModel → IsLocal) и (в) метрики
    // включены (IOptionsMonitor<LocalModelStatsOptions>.Enabled). Иначе null — поведение
    // шлюза не меняется ни на байт и ни на аллокацию. Нормализатор (sse != null) здесь
    // исключает наблюдателя: он живёт в ветке «байт в байт без нормализатора».
    // providers/sink — необязательные (GetService): null — наблюдатель не создаётся
    // (нет локального маршрута / итог некуда отдать).
    private static SseUsageObserver? CreateUsageObserver(
        ToolInputResponseFilter? sse, string? mediaType, TurnTokenGrant grant,
        LlmProviderRegistry? providers, IOptionsMonitor<LocalModelStatsOptions>? statsOptions,
        TimeProvider? time, ILocalModelRequestSink? sink)
    {
        if (sse is not null) return null;
        if (!string.Equals(mediaType, "text/event-stream", StringComparison.OrdinalIgnoreCase)) return null;
        if (statsOptions is null || !statsOptions.CurrentValue.Enabled) return null;
        if (providers?.ResolveByModel(grant.Route?.Model)?.IsLocal is not true) return null;
        if (sink is null) return null;
        if (time is null) return null;
        return new SseUsageObserver(time);
    }

    private static async Task WriteFilteredAsync(HttpContext ctx, ArrayBufferWriter<byte> filtered)
    {
        if (filtered.WrittenCount == 0) return;
        await ctx.Response.Body.WriteAsync(filtered.WrittenMemory, ctx.RequestAborted);
        filtered.ResetWrittenCount();
    }

    // Дамп тела запроса, ответ на который пришлось нормализовать (LlmGateway:DumpNormalizedRequestsDir):
    // по нему дефект провайдера воспроизводится голым запросом. Заголовки не пишутся — ключей
    // в файле нет. Сбой дампа ход не трогает.
    //
    // Чистка старых дампов удаляет ТОЛЬКО файлы с точным именем дампа (DumpFileName), никогда по
    // маске «*.json»: каталог задаёт админ, и «.» или data/ иначе унесли бы appsettings и сторы.
    private static void DumpRequest(LlmGatewayOptions opts, byte[]? body, string turnId, ILogger log)
    {
        if (string.IsNullOrWhiteSpace(opts.DumpNormalizedRequestsDir) || body is not { Length: > 0 }) return;
        try
        {
            Directory.CreateDirectory(opts.DumpNormalizedRequestsDir);
            var file = Path.Combine(opts.DumpNormalizedRequestsDir,
                $"{DumpFilePrefix}{DateTime.UtcNow:yyyyMMdd-HHmmss-fff}-{turnId}.json");
            File.WriteAllBytes(file, body);
            foreach (var old in new DirectoryInfo(opts.DumpNormalizedRequestsDir).GetFiles(DumpFilePrefix + "*.json")
                         .Where(f => DumpFileName.IsMatch(f.Name))
                         .OrderByDescending(f => f.Name).Skip(Math.Max(1, opts.DumpKeep)))
                old.Delete();
            log.LogWarning("Тело запроса с нормализованным ответом сохранено: {File}", file);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log.LogWarning(ex, "Дамп запроса с нормализованным ответом не записан");
        }
    }

    private static async Task<(HttpRequestMessage Request, byte[]? Body, LateToolScrubStats ScrubStats, int ThinkingBlocks, ThinkingRestoreStats RestoreStats, int ToolRefBlocks)> BuildRequestAsync(HttpContext ctx, string path,
        GatewayUpstream upstream, UpstreamSelector selector, bool normalize, bool scrub, bool scrubThinking, bool scrubToolRef, string? restoreThinkingDir)
    {
        var target = upstream.BaseUrl.TrimEnd('/') + "/" + path + ctx.Request.QueryString.Value;
        var request = new HttpRequestMessage(new HttpMethod(ctx.Request.Method), target);

        byte[]? bytes = null;
        var scrubStats = default(LateToolScrubStats);
        var thinkingScrubBlocks = 0;
        var toolRefBlocks = 0;
        var restoreStats = default(ThinkingRestoreStats);
        if (ctx.Request.ContentLength > 0 || ctx.Request.Headers.TransferEncoding.Count > 0)
        {
            using var ms = new MemoryStream();
            await ctx.Request.Body.CopyToAsync(ms, ctx.RequestAborted);
            bytes = ms.ToArray();
            if (ctx.Request.ContentType?.Contains("json", StringComparison.OrdinalIgnoreCase) == true)
                bytes = RewriteModel(bytes, upstream.Route, selector);
            // До остальных правок тела: ответы сверяются с транскриптом в том виде, в каком их шлёт CLI.
            if (restoreThinkingDir is not null && IsMessagesPath(path))
                bytes = ThinkingHistoryRestorer.Restore(bytes, restoreThinkingDir, out restoreStats);
            if (scrub)
                bytes = LateToolBlockFilter.Scrub(bytes, out scrubStats);
            if (scrubThinking && IsMessagesPath(path))
            {
                bytes = ThinkingHistoryScrubber.Scrub(bytes, out var scrubThinkingStats);
                thinkingScrubBlocks = scrubThinkingStats.RemovedBlocks;
            }
            if (scrubToolRef && IsMessagesPath(path))
            {
                bytes = ToolReferenceBlockFilter.Scrub(bytes, out var toolRefStats);
                toolRefBlocks = toolRefStats.RemovedBlocks;
            }
            request.Content = new ByteArrayContent(bytes);
        }

        foreach (var (name, values) in ctx.Request.Headers)
        {
            if (DropRequestHeaders.Contains(name)) continue;
            // Ответ под нормализатор разбирается шлюзом — сжатый он был бы непрозрачен
            if (normalize && name.Equals("Accept-Encoding", StringComparison.OrdinalIgnoreCase)) continue;
            if (name.StartsWith("Content-", StringComparison.OrdinalIgnoreCase))
                request.Content?.Headers.TryAddWithoutValidation(name, values.ToArray());
            else
                request.Headers.TryAddWithoutValidation(name, values.ToArray());
        }

        // Запрос-суммаризация: CLI помечает его x-claude-code-compaction (ADR-029), шлюз
        // вырезает hint-заголовок (DropRequestHeaders) и ставит собственный маркер — прокси
        // локальной модели по нему шлёт сжатие в облако, не глядя на тело. Значение уже
        // провалидировано GatewayHintHeaders (CompactionKinds); облачному upstream лишний
        // заголовок безвреден, поэтому не завязываем на вид upstream.
        var hints = GatewayHintHeaders.From(ctx.Request.Headers);
        if (hints?.Compaction is { } compaction)
            request.Headers.TryAddWithoutValidation(CompactionMarkerHeader, compaction);

        var betas = ctx.Request.Headers["anthropic-beta"]
            .SelectMany(v => (v ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            .ToList();
        if (upstream.IsSubscription)
        {
            request.Headers.TryAddWithoutValidation("Authorization", "Bearer " + upstream.Credential);
            if (!betas.Contains(OAuthBeta, StringComparer.OrdinalIgnoreCase)) betas.Add(OAuthBeta);
        }
        else
        {
            // Anthropic-совместимые провайдеры принимают ключ одним из двух способов — как и
            // серверный CLI (ANTHROPIC_AUTH_TOKEN + ANTHROPIC_API_KEY), шлём оба.
            request.Headers.TryAddWithoutValidation("Authorization", "Bearer " + upstream.Credential);
            request.Headers.TryAddWithoutValidation("x-api-key", upstream.Credential);
        }
        if (betas.Count > 0)
            request.Headers.TryAddWithoutValidation("anthropic-beta", string.Join(",", betas));
        return (request, bytes, scrubStats, thinkingScrubBlocks, restoreStats, toolRefBlocks);
    }

    // /v1/messages — единственный путь с телом messages; чистка thinking касается только его.
    private static bool IsMessagesPath(string path) =>
        path.Equals("v1/messages", StringComparison.OrdinalIgnoreCase);

    // Поле model тела запроса переписывается по маршруту хода; не JSON или без model — как есть.
    private static byte[] RewriteModel(byte[] body, GatewayRoute route, UpstreamSelector selector)
    {
        try
        {
            if (JsonNode.Parse(body) is not JsonObject obj) return body;
            if (obj["model"] is not JsonValue v || !v.TryGetValue<string>(out var requested)) return body;
            var model = selector.RewriteModel(route, requested);
            if (model == requested) return body;
            obj["model"] = model;
            return JsonSerializer.SerializeToUtf8Bytes(obj);
        }
        catch (JsonException)
        {
            return body;
        }
    }

    private static string? Header(HttpResponseMessage response, string name) =>
        response.Headers.TryGetValues(name, out var values) ? values.FirstOrDefault() : null;

    // Ошибка в формате Anthropic API: CLI показывает message человеку.
    private static Task WriteErrorAsync(HttpContext ctx, int status, string message) =>
        Results.Json(new
        {
            type = "error",
            error = new
            {
                type = status == StatusCodes.Status403Forbidden ? "permission_error" : "api_error",
                message,
            },
        }, statusCode: status).ExecuteAsync(ctx);
}
