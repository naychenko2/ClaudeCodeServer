using ClaudeHomeServer.Models;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services.Llm.Gateway;

public enum GatewayUpstreamKind { Subscription, Provider }

// Маршрут хода через шлюз: куда и с какой моделью. Решается при выдаче токена хода (до запуска
// CLI) и едет в его привязке; посреди хода меняется только аккаунт подписки — ротацией внутри
// setup-token набора (UpstreamSelector.ResolveUpstream).
public sealed record GatewayRoute(
    GatewayUpstreamKind Kind,
    string Model,
    string? SubscriptionKey = null,
    string? ProviderKey = null);

// Итог выбора маршрута при старте хода: маршрут либо текст отказа для карточки ошибки хода.
public sealed record GatewayRouteDecision(GatewayRoute? Route, string? FailureText);

// Итог старта хода через шлюз: токен хода либо отказ. Ход без токена не стартует — вызывающий
// завершает его error с FailureText.
public sealed record GatewayTurnStart(IssuedTurnToken? Token, string? FailureText);

// Upstream конкретного запроса: адрес и учётные данные сервера. Credential наружу не уходит
// никогда — его ставит шлюз в заголовок upstream-запроса.
public sealed record GatewayUpstream(string BaseUrl, string Credential, GatewayRoute Route)
{
    public bool IsSubscription => Route.Kind == GatewayUpstreamKind.Subscription;
}

// Upstream запроса либо отказ (HTTP-статус + текст). Route — маршрут после возможной ротации.
public sealed record GatewayUpstreamDecision(GatewayUpstream? Upstream, int FailureStatus = 0, string? FailureText = null);

// Выбор upstream шлюза LLM (ADR-016, план §2 пп. 1 и 3). Провайдера и модель решает сервер,
// а не CLI: `--model` клиента — только подсказка, а фоновые haiku-вызовы CLI у стороннего
// upstream переписываются на модель провайдера (грабля 2 спайка).
//
// Подписки — только аккаунты на `claude setup-token`, и только через PickSetupToken: общий Pick
// тут не зовётся нигде (на пустом наборе он отдаёт интерактивный логин, а на аккаунте с ключом —
// API-ключ). Тумблер AllowSubscriptions читается живьём и проверяется ДО любого обращения к
// пулу — и при старте хода, и на каждом запросе, включая ротацию.
public class UpstreamSelector(
    ClaudeSubscriptionPool pool,
    LlmProviderRegistry providers,
    IOptionsMonitor<LlmGatewayOptions> options,
    Services.ChildMode.IChildModePolicy? childPolicy = null)
{
    public GatewayRouteDecision SelectRoute(string? model)
    {
        // Шлюз выключен — его маршруты отвечают 404, и CLI упал бы посреди хода без объяснений.
        if (!options.CurrentValue.Enabled)
            return new(null, TurnFailureText.GatewayDisabled);
        // Выключенный провайдер (нет ключа) модель не перехватывает: иначе его префикс «claude-»
        // уводит родные модели Claude в 503, хотя их обслуживает подписка.
        if (ResolveEnabled(model) is { } p)
        {
            var main = string.IsNullOrWhiteSpace(model) ? p.Models.FirstOrDefault()?.Id ?? "" : model!;
            return new(new GatewayRoute(GatewayUpstreamKind.Provider, main, ProviderKey: p.Key), null);
        }
        // Модель выключенного стороннего провайдера — причина «не настроен», а не «не найдена».
        if (!LlmProviderRegistry.IsNativeClaudeModel(model))
            return providers.ResolveByModel(model) is not null
                ? new(null, TurnFailureText.GatewayProviderNotConfigured)
                : new(null, $"Модель «{model}» не найдена ни у одного провайдера сервера.");

        if (!options.CurrentValue.AllowSubscriptions)
            return new(null, TurnFailureText.GatewaySubscriptionsDisabled);
        var key = pool.PickSetupToken(model);
        return key is null
            ? new(null, TurnFailureText.LocalProjectsNeedSetupToken)
            : new(new GatewayRoute(GatewayUpstreamKind.Subscription, model ?? "", SubscriptionKey: key), null);
    }

    private LlmProviderConfig? ResolveEnabled(string? model) =>
        providers.ResolveByModel(model) is { Enabled: true } p ? p : null;

    // Точка входа старта хода через шлюз: маршрут решается и привязывается к токену ДО запуска
    // CLI. Подходящего маршрута нет — токена нет, ход не стартует.
    public GatewayTurnStart StartTurn(TurnTokenService tokens, string ownerId, string sessionId,
        string? deviceId, string? model, TurnTokenLifetime lifetime = TurnTokenLifetime.Turn)
    {
        var decision = SelectRoute(model);
        // И2: ребёнок (и неопознанный владелец — fail-closed) не получает маршрут по подписке никогда — шлюз единственный выдаёт такие маршруты.
        // Текст без обещания (доработка ревью Б4b, п.3): этот отказ события child/route-refusal
        // не публикует — рассылки кураторам не было бы никогда.
        if (decision.Route is { Kind: GatewayUpstreamKind.Subscription }
            && (string.IsNullOrWhiteSpace(ownerId) || childPolicy?.For(ownerId) is not null))
            return new(null, ChildRoute.RefusedTextNoGuardians);
        return decision.Route is null
            ? new(null, decision.FailureText)
            : new(tokens.Issue(ownerId, sessionId, deviceId, decision.Route, lifetime), null);
    }

    // sessionId — чей ход: аккаунт провайдера, выданный запросу, запоминается для паузы фолбэка.
    public GatewayUpstreamDecision ResolveUpstream(GatewayRoute route, string? sessionId = null)
    {
        if (route.Kind == GatewayUpstreamKind.Provider)
        {
            var p = providers.GetByKey(route.ProviderKey);
            if (p is null || !p.Enabled)
                return new(null, StatusCodes.Status503ServiceUnavailable, TurnFailureText.GatewayProviderNotConfigured);
            // Аккаунт — на КАЖДЫЙ запрос (тот же выбор, что у прямого запуска CLI): аккаунт, ушедший
            // на паузу посреди хода, следующий запрос уже обходит.
            var account = providers.PickAccount(p);
            if (account is not null) providers.RememberAccount(sessionId, account.Key);
            var apiKey = account?.ApiKey ?? p.ApiKey;
            var credential = string.IsNullOrWhiteSpace(apiKey) && p.IsLocal
                ? LlmProviderRegistry.LocalNoAuthToken
                : apiKey;
            return new(new GatewayUpstream(p.AnthropicBaseUrl, credential, route));
        }

        var opts = options.CurrentValue;
        if (!opts.AllowSubscriptions)
            return new(null, StatusCodes.Status403Forbidden, TurnFailureText.GatewaySubscriptionsDisabled);

        var key = route.SubscriptionKey;
        if (key is null || pool.IsExhausted(key) || pool.IsAuthDead(key) || pool.SetupTokenOf(key) is null)
        {
            // Ротация посреди хода — только внутри setup-token набора.
            key = pool.PickSetupToken(route.Model);
            if (key is null)
                return new(null, StatusCodes.Status403Forbidden, TurnFailureText.LocalProjectsNeedSetupToken);
            route = route with { SubscriptionKey = key };
        }
        // Токен строго из конфига пула, профиль CLI (.credentials.json) не читается.
        return new(new GatewayUpstream(opts.AnthropicBaseUrl, pool.SetupTokenOf(key)!, route));
    }

    // Upstream отверг учётные данные подписки: следующий запрос хода уйдёт на соседний
    // setup-token аккаунт. Пометку снимет первый же ответ с заголовками лимитов (рекордер).
    public void ReportAuthRejected(GatewayRoute route)
    {
        if (route.Kind == GatewayUpstreamKind.Subscription && route.SubscriptionKey is { } key)
            pool.MarkAuthDead(key);
    }

    // Ответ upstream нужно чинить нормализатором tool_use.input (флаг провайдера
    // NormalizeToolInputArrays). Подписки Claude — никогда: у родной модели дефекта нет.
    public bool NormalizesToolInput(GatewayRoute route) =>
        route.Kind == GatewayUpstreamKind.Provider
        && providers.GetByKey(route.ProviderKey) is { NormalizeToolInputArrays: true };

    // Тело запроса нужно чистить от блоков фичи CLI «late tool additions» (флаг провайдера
    // ScrubLateToolBlocks). Подписки Claude — никогда: родной API block-тип принимает.
    public bool ScrubsLateToolBlocks(GatewayRoute route) =>
        route.Kind == GatewayUpstreamKind.Provider
        && providers.GetByKey(route.ProviderKey) is { ScrubLateToolBlocks: true };

    // Тело запроса нужно чистить от thinking-блоков истории (флаг провайдера
    // ScrubHistoryThinking, дефект c5266392). Подписки Claude — никогда: там thinking
    // нужен родному API и кэшу Anthropic.
    public bool ScrubsHistoryThinking(GatewayRoute route) =>
        route.Kind == GatewayUpstreamKind.Provider
        && providers.GetByKey(route.ProviderKey) is { ScrubHistoryThinking: true };

    // Тело запроса нужно чистить от блоков tool_reference (флаг провайдера
    // ScrubToolReferenceBlocks, дефект стенда H6P 15.12.2026: llama.cpp падает 500 на
    // «Unexpected content part type tool_reference»). Подписки Claude — никогда.
    public bool ScrubsToolReferenceBlocks(GatewayRoute route) =>
        route.Kind == GatewayUpstreamKind.Provider
        && providers.GetByKey(route.ProviderKey) is { ScrubToolReferenceBlocks: true };

    // Папка транскриптов CLI-профиля провайдера, из которой шлюз восстанавливает thinking-блоки
    // истории (флаг RestoreHistoryThinking, дефект c5266392); null — восстановления нет.
    // Подписки Claude — никогда, как и у вычистки.
    public string? HistoryThinkingTranscriptsDir(GatewayRoute route) =>
        route.Kind == GatewayUpstreamKind.Provider
        && providers.GetByKey(route.ProviderKey) is { RestoreHistoryThinking: true } p
            ? Path.Combine(providers.GetProfileDir(p.Key), "projects")
            : null;

    // Модель, с которой запрос уйдёт upstream.
    public string RewriteModel(GatewayRoute route, string? requested)
    {
        if (route.Kind == GatewayUpstreamKind.Subscription)
        {
            // Родные id Claude (в т.ч. фоновый haiku) у Anthropic валидны — оставляем.
            if (!string.IsNullOrWhiteSpace(requested) && ResolveEnabled(requested) is null
                && LlmProviderRegistry.IsNativeClaudeModel(requested))
                return requested!;
            return string.IsNullOrWhiteSpace(route.Model) ? requested ?? "" : route.Model;
        }

        var p = providers.GetByKey(route.ProviderKey);
        if (!string.IsNullOrWhiteSpace(requested) && p is not null
            && string.Equals(providers.ResolveByModel(requested)?.Key, p.Key, StringComparison.OrdinalIgnoreCase))
            return ApiModelId(requested);
        var main = string.IsNullOrWhiteSpace(route.Model) ? p?.Models.FirstOrDefault()?.Id ?? requested ?? "" : route.Model;
        if (p is null || string.IsNullOrWhiteSpace(requested)) return ApiModelId(main);
        // Слоты — как в LlmProviderRegistry.BuildCliEnv для серверного хода.
        if (requested.Contains("haiku", StringComparison.OrdinalIgnoreCase))
            return ApiModelId(string.IsNullOrWhiteSpace(p.SmallModel) ? main : p.SmallModel);
        if (requested.Contains("sonnet", StringComparison.OrdinalIgnoreCase))
            return ApiModelId(string.IsNullOrWhiteSpace(p.MediumModel) ? main : p.MediumModel);
        return ApiModelId(main);
    }

    // id модели для тела запроса upstream: суффикс окна «[1m]» — конфигурационная запись Claude Code,
    // CLI разбирает его сам и в запрос не отправляет. Шлюз собирает запрос мимо CLI, поэтому
    // срезает суффикс сам — иначе upstream получает «MiniMax-M4[1m]» и отвечает 400 unknown model.
    // Только для сторонних провайдеров: у подписки суффикс нужен CLI (ClaudeModelFamily.WindowSuffix).
    private static string ApiModelId(string? model) =>
        model is { Length: > 0 } && model.EndsWith(ClaudeModelFamily.WindowSuffix, StringComparison.OrdinalIgnoreCase)
            ? model[..^ClaudeModelFamily.WindowSuffix.Length]
            : model ?? "";
}
