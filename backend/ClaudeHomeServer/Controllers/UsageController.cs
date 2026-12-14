using System.Globalization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Plans;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Ручка расхода вертикали LLM (снимки лимитов, тариф, Ollama) — привязана к ключу S2b-1:
// обращения к ней — использование llm (учёт S1b) и её строка в матрице отключения.
[ApiController]
[Authorize]
[Route("api/usage")]
[SubsystemUsage("llm")]
public class UsageController(UsageService usage, ClaudeSubscriptionPool? subscriptionPool,
    LlmProviderRegistry providers, LocalActionRouter localRouter,
    SubscriptionOAuthUsageService oauthUsage,
    LocalActionOverridesStore localActions, SpecialtySettingsStore specialty,
    // Исполнители места и именованные движки — блок «Исполнители ночи» (разрез §2, W2c):
    // список места читается из стора как есть (порядок = приоритет), список движков для выбора
    // строится из реестра LocalEngines (только локальные, И3). Оба — синглтоны Llm (LlmSubsystem.cs:227, 284).
    LocalActionExecutorsStore executors, NamedLocalEngines namedEngines,
    // Точка правила «провайдер исчерпан по лимиту» — LlmProviderAvailability.ExhaustedProviders;
    // здесь только проекция в wire-блок providerLimits и его хеш в отпечаток кэша.
    LlmProviderAvailability availability, UsageResponseCache cache) : ControllerBase
{
    // История снимков использования лимитов подписки + тариф + per-subscription (для экрана usage).
    // scope=limits — ЛЁГКИЙ ответ для шапки чата: только последний снимок на (подписку, окно),
    // без 8-дневной истории и без блока Ollama — в десятки раз меньше, и отдаётся из кэша, пока
    // не изменились входы (версии снимков/пула/опроса + mtime тарифа). Тяжёлый (полная история)
    // — только экранам «Расход»/«Квоты», которые её реально показывают (спарклайн тренда).
    // Одна служба (UsageService) считает, проекции разные — второго источника правды нет.
    [HttpGet]
    public IActionResult Get([FromQuery] string? scope = null)
    {
        var limits = string.Equals(scope, "limits", StringComparison.OrdinalIgnoreCase);
        var isAdmin = User.IsInRole("admin");
        // Блок «провайдер исчерпан» считаем ДО поиска в кэше: истечение пометки не двигает
        // версии пула/опроса, поэтому только хеш самого блока меняет отпечаток и сбрасывает
        // залипший ответ. Снимок один на запрос — и отпечаток, и тело берут этот словарь.
        var exhausted = availability.ExhaustedProviders();
        var providerLimits = exhausted.Count == 0
            ? null
            : exhausted.ToDictionary(
                kv => kv.Key,
                kv => new ProviderLimitInfo(kv.Value?.ToString("o", CultureInfo.InvariantCulture)),
                StringComparer.OrdinalIgnoreCase);
        var fingerprint = new UsageResponseCache.Fingerprint(
            Usage: usage.Version,
            Pool: subscriptionPool?.Version ?? 0,
            Poll: oauthUsage.Version,
            Plan: usage.PlanVersion,
            Providers: UsageResponseCache.ProviderFingerprint(providers.All),
            Limits: UsageResponseCache.ProviderLimitsFingerprint(exhausted));

        if (limits && cache.TryGet("limits", isAdmin, fingerprint, out var cached))
            return Ok(cached);

        var plan = usage.GetPlan();
        // Лёгкий — проекция «последний на окно»; полный — вся история (GetAll/GetAllBySubscription).
        var bySub = limits ? usage.GetLatestPerWindow() : usage.GetAllBySubscription();
        var all = limits
            ? bySub.Values.SelectMany(s => s).ToList()
            : usage.GetAll();
        var ollamaInfo = limits ? null : BuildOllamaInfo();

        // Снимки окон лимитов сторонних CLI-провайдеров: их Anthropic-совместимые
        // эндпоинты тоже шлют rate_limit_event, и снимок пишется под ключ провайдера.
        // Отдаём отдельным блоком — вкладки провайдеров на экране usage показывают
        // те же окна (5ч/недельное, сброс), что и у Claude.
        var providerKeys = new HashSet<string>(providers.All.Select(p => p.Key), StringComparer.OrdinalIgnoreCase);
        Dictionary<string, IReadOnlyList<UsageSnapshot>>? providerSnaps = null;
        foreach (var (key, snaps) in bySub)
        {
            if (!providerKeys.Contains(key)) continue;
            providerSnaps ??= new Dictionary<string, IReadOnlyList<UsageSnapshot>>(StringComparer.OrdinalIgnoreCase);
            providerSnaps[key] = snaps;
        }

        // Статусы опроса api/oauth/usage per-аккаунт: по "unauthorized" вкладка честно
        // показывает «нужен claude login», а не гадает по свежести снимков.
        // Копия в НОВЫЙ словарь: кэшируемый ответ не должен держать ссылку на живую
        // ConcurrentDictionary (иначе «изменялся бы» под нами и дёргал инвалидацию).
        var pollStatuses = oauthUsage.Statuses.Count > 0
            ? new Dictionary<string, string>(oauthUsage.Statuses)
            : null;

        // Для подписок из пула — проставляем DisplayName + статус роутинга (в ротации / выведен)
        if (subscriptionPool?.HasExtra == true)
        {
            // Показываем ВСЕ настроенные подписки пула (включая "claude", если она — подписка
            // с токеном), даже если снимков у аккаунта ещё нет: вкладке нужен статус опроса.
            // Чужие снапшоты per-subscription стора не попадают: ключи сторонних провайдеров
            // (уходят в блок Providers) и сироты после переименования аккаунта отсекаются.
            var named = new Dictionary<string, SubscriptionUsage>();
            // Пометки «модель недоступна на подписке» — админское состояние ротации: снимает их
            // только админ (ClearModelAvailability ниже), значит и видеть их должен он же.
            // Не-админу отдаём пустой список: карточка просто не рисует блок.
            foreach (var sub in subscriptionPool.All)
            {
                var key = sub.Key;
                var snaps = bySub.TryGetValue(key, out var s) ? s : new List<UsageSnapshot>();
                named[key] = new SubscriptionUsage(snaps, sub.DisplayName,
                    InRotation: subscriptionPool.IsInRotation(key),
                    Utilization: subscriptionPool.EffectiveUtilization(key),
                    Exhausted: subscriptionPool.IsExhausted(key),
                    Tier: subscriptionPool.TierLabel(key),
                    LoginCommand: oauthUsage.LoginCommandFor(key),
                    SupportsOpus: sub.SupportsOpus,
                    Supports1M: sub.Supports1M,
                    WeeklyUtilization: subscriptionPool.WeeklyUtilization(key),
                    // Живые пометки «модель недоступна на этой подписке»: без них модель молча
                    // не выбирается при полностью здоровой на вид подписке.
                    UnavailableModels: isAdmin ? subscriptionPool.ModelUnavailableMarks(key) : [],
                    // Прогноз по живым окнам (limitType → WindowPace): только полный ответ;
                    // лёгкий scope=limits — без прогноза (windowPaces = null).
                    WindowPaces: limits ? null : BuildWindowPaces(snaps),
                    // Маршруты (SUB-2KEY): эффективный маршрут хода + состояние резервного
                    // API-маршрута — карточка показывает, по какому маршруту идёт ход сейчас.
                    AuthRoute: subscriptionPool.ResolveRoute(key) is { } route
                        ? route == ClaudeSubRoute.Api ? "api" : "oauth"
                        : null,
                    HasFallbackApiKey: subscriptionPool.HasFallbackApiKey(key),
                    ApiRouteDown: subscriptionPool.IsApiExhausted(key) || subscriptionPool.IsApiAuthDead(key));
            }
            // Фактическая цель роутинга (куда ушёл бы новый чат) — детерминированный выбор,
            // чтобы бейдж не мигал между равными аккаунтами при обновлении экрана
            var poolResponse = new UsageResponse(all, plan, named, subscriptionPool.SoftThreshold, providerSnaps, ollamaInfo, pollStatuses,
                RoutingTarget: subscriptionPool.PickForDisplay(),
                WeeklyThreshold: subscriptionPool.WeeklyThreshold,
                ProviderLimits: providerLimits);
            if (limits) cache.Set("limits", isAdmin, fingerprint, poolResponse);
            return Ok(poolResponse);
        }

        var response = new UsageResponse(all, plan, null, null, providerSnaps, ollamaInfo, pollStatuses,
            ProviderLimits: providerLimits);
        if (limits) cache.Set("limits", isAdmin, fingerprint, response);
        return Ok(response);
    }

    // Снять пометку «модель недоступна на этой подписке» досрочно — кнопка «Проверить сейчас».
    // Третий путь возврата пары в ротацию рядом с двумя автоматическими (истечение TTL и успешный
    // ход этой модели на этой подписке): пометка ставится по одному отказу, а причина могла уйти
    // за минуту (пополнили кредиты, включили доступ) — ждать сутки TTL человеку незачем.
    // Только админ: пометки глобальные для инстанса, как и вся ротация подписок.
    // Модель — в теле, а не в пути: в именах моделей встречаются точки и суффикс окна «[1m]»,
    // сегмент маршрута с ними приходится экранировать на каждом вызывающем.
    [HttpPost("subscriptions/{key}/model-availability/clear")]
    [Authorize(Roles = "admin")]
    public IActionResult ClearModelAvailability(string key, [FromBody] ClearModelAvailabilityRequest body)
    {
        if (subscriptionPool is null) return NotFound(new { error = "Пул подписок не настроен" });
        if (string.IsNullOrWhiteSpace(body.Model)) return BadRequest(new { error = "Не указана модель" });
        // Неизвестный ключ — 404, а не молчаливый успех: иначе опечатка в ключе выглядит как
        // «сбросили», и человек ждёт от пары работы, которой не будет.
        if (!subscriptionPool.All.Any(s => s.Key == key))
            return NotFound(new { error = $"Подписка «{key}» не найдена" });

        subscriptionPool.ClearModelUnavailable(key, body.Model);
        return Ok(new { unavailableModels = subscriptionPool.ModelUnavailableMarks(key) });
    }

    public record ClearModelAvailabilityRequest(string? Model);

    // Прогноз по живым окнам подписки: последний снимок каждого типа → WindowPace (единственное
    // место расчёта — WindowPace.Compute). Список типов окон — из WindowPace (единый источник,
    // хвост ревью П1). Окна без прогноза (сброшено, только началось, нет утилизации) в словарь
    // не входят; пусто — null.
    private static Dictionary<string, WindowPaceInfo>? BuildWindowPaces(IReadOnlyList<UsageSnapshot> snaps) {
        var now = DateTime.UtcNow;
        Dictionary<string, WindowPaceInfo>? paces = null;
        foreach (var limitType in WindowPace.SubscriptionWindowTypes) {
            if (WindowPace.ComputeLatest(snaps, limitType, now).Pace is { } pace) {
                paces ??= [];
                paces[limitType] = pace;
            }
        }
        return paces;
    }

    // Блок локальной модели: настройки Ollama + маршрут каждого фонового действия (локаль/claude)
    private OllamaUsageInfo BuildOllamaInfo()
    {
        var enabled = localRouter.OllamaEnabled;
        var globalPresets = specialty.Snapshot.Global.Presets;
        var actions = LocalActionCatalog.All
            .Select(a =>
            {
                var route = localRouter.Resolve(a.Key);
                return new OllamaActionInfo(a.Key, a.Title, a.Group,
                    // Именованный движок (Gemma на Video) доступен независимо от основного LocalLlm
                    RoutedToOllama: route.Engine is null ? route.Kind == RouteKind.Local && enabled : localRouter.UsesLocal(a.Key),
                    Source: route.Source.ToString().ToLowerInvariant(),
                    Route: route.Kind switch
                    {
                        RouteKind.Local => LocalActionOverridesStore.LocalRoute,
                        RouteKind.Claude => LocalActionOverridesStore.ClaudeRoute,
                        RouteKind.FacePose => LocalActionOverridesStore.FacePoseRoute,
                        RouteKind.Tier => LocalActionOverridesStore.TierRoute(route.Tier ?? ModelTier.Medium),
                        _ => route.Model ?? LocalActionOverridesStore.ClaudeRoute,
                    },
                    RequiresStrong: !a.DefaultLocal,
                    Agentic: a.Agentic,
                    Input: a.Input.ToString().ToLowerInvariant(),
                    FacePose: a.FacePose,
                    // Та же логика, что в LocalActionsAdminController.Describe — без дубля:
                    // preset раскрывается по сырому значению стора и общим пресетам.
                    Preset: LocalActionsAdminController.DescribePreset(localActions.TryGet(a.Key), globalPresets),
                    Engine: localRouter.EngineLabel(route),
                    // Флаг каталога и список исполнителей — блок «Исполнители ночи» (W2c):
                    // TryGet уже отфильтровал мёртвые имена (не живой движок), порядок — как в сторе.
                    ParallelExecutors: a.ParallelExecutors,
                    Executors: DescribeExecutors(executors.TryGet(a.Key)));
            })
            .ToList();
        return new OllamaUsageInfo(enabled, enabled ? localRouter.LocalModel : null,
            enabled ? localRouter.LocalBaseUrl : null, actions, Provider: localRouter.LocalProviderKey,
            LocalEngines: BuildLocalEngineOptions());
    }

    // Конфиг стора → wire-запись: items вместо executors (контракт W2c/W7a), порядок сохраняется —
    // он и есть приоритет (свободный слот первого получает чат раньше).
    private static OllamaExecutorsInfo? DescribeExecutors(LocalActionExecutorsConfig? cfg) =>
        cfg is null ? null : new OllamaExecutorsInfo(cfg.MaxTotal,
            [.. cfg.Executors.Select(e => new OllamaExecutorInfo(e.Engine, e.Parallel))]);

    // Список локальных движков для UI «Исполнители ночи» (И3: только локальные — облачных здесь нет
    // по построению, имя = значение engine в PUT). Основная локаль — всегда первой («local», как в
    // сторе и в маршруте), затем включённые именованные движки в порядке регистрации.
    private List<OllamaLocalEngineInfo> BuildLocalEngineOptions()
    {
        var options = new List<OllamaLocalEngineInfo>
        {
            new(LocalActionOverridesStore.LocalRoute,
                // Подпись той же цепочки, что Engine (EngineLabel: Title → модель → имя). Роль Title
                // у основной локали играет явная подпись реестра (MainLocalTitle — то же значение,
                // что читает вкладка панели «Локальные модели»): список исполнителей и панель не
                // имеют права звать одну модель по-разному. Без неё — прежнее: модель, на которую
                // она ходит; без неё — «Основная» (тот же запасный вариант, что у панели,
                // LocalModelStatsController:177).
                providers.MainLocalTitle
                    ?? (localRouter.LocalModel is { Length: > 0 } mainModel ? mainModel : "Основная"),
                executors.MaxConcurrencyOf(LocalActionOverridesStore.LocalRoute)),
        };
        foreach (var engine in namedEngines.Engines)
        {
            // Выключенный движок (нет BaseUrl/Model у клиента) не исполнитель: UI предлагал бы то,
            // что не может ответить.
            if (!engine.Enabled) continue;
            options.Add(new(engine.Name,
                // Та же цепочка подписи, что у localRouter.EngineLabel (LocalActionRouter.cs:151):
                // Title, иначе модель, иначе имя движка.
                engine.Spec.Title ?? engine.Spec.Model ?? engine.Name,
                engine.Spec.MaxConcurrency));
        }
        return options;
    }
}
