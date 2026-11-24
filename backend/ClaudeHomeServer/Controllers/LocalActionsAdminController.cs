using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Управление исполнителем фоновых действий в рантайме: локальная модель, Claude или
// конкретная модель настроенного провайдера. Дальше действие идёт по общей цепочке
// «выбранное → локаль → claude» (см. CheapTextRunner).
//
// Только для админов: настройка глобальная — влияет на фоновые вызовы всех пользователей.
// Чтение текущего состояния отдельного эндпоинта не имеет: список действий с маршрутом и
// источником значения уже приходит в блоке ollama ответа GET /api/usage.
[ApiController]
[Route("api/admin/local-actions")]
[Authorize(Roles = "admin")]
public class LocalActionsAdminController(
    LocalActionOverridesStore store, LocalActionRouter router,
    LlmProviderRegistry providers, ModelCatalogService models,
    LocalActionPresetService presets, SpecialtySettingsStore specialty,
    LocalActionExecutorsStore executors, IWikiJudgeProbe? wikiJudgeProbe = null) : ControllerBase
{
    // Владелец — из sub JWT (как у соседних контроллеров: DefaultMapInboundClaims=false,
    // поэтому claim читается по исходному имени, без ремапа в NameIdentifier).
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;
    // route: "local" | "tier:strong|medium|weak" (слоты тиров) | id модели провайдера;
    // легаси "claude"/"default" принимаются и трактуются как tier:medium (LocalActionRouter.Parse)
    public record RouteRequest(string Route);

    // preset: "recommended" | "free" | "local" | "balanced" | "tiers" | "tiers-local"
    public record PresetRequest(string Preset);

    // Тело PUT {key}/executors — та же форма, что запись стора (data/local-action-executors.
    // json), но тип свой и поля nullable: MVC молча отвергает null в non-nullable свойстве
    // ещё до тела метода (implicit required) и отвечал бы своим ValidationProblemDetails
    // вместо этого контракта; здесь null доходит до явной проверки ниже и 400 одинаковой
    // формы. parallel/двигатель по умолчанию — как инициализаторы стора (1, "").
    public sealed record ExecutorRequest(string? Engine, int? Parallel);
    public sealed record ExecutorsRequest(int? MaxTotal, List<ExecutorRequest?>? Executors);

    // Массово подобрать исполнителя всем действиям по пресету. Возвращает применённый пресет и
    // число затронутых действий; актуальный список маршрутов фронт перечитывает из GET /api/usage.
    [HttpPost("preset")]
    public async Task<IActionResult> ApplyPreset([FromBody] PresetRequest req, CancellationToken ct)
    {
        var preset = (req.Preset ?? "").Trim().ToLowerInvariant() switch
        {
            "recommended" => ActionPreset.Recommended,
            "free" => ActionPreset.FreeOnly,
            "local" => ActionPreset.LocalFirst,
            "balanced" => ActionPreset.Balanced,
            "tiers" => ActionPreset.Tiers,
            "tiers-local" => ActionPreset.TiersLocal,
            _ => (ActionPreset?)null,
        };
        if (preset is null)
            return BadRequest(new { error = $"Неизвестный пресет «{req.Preset}»" });

        // Пресеты с бесплатной облачной моделью требуют настроенного агрегатора — иначе
        // «бесплатный» выбор молча выродился бы в Claude, что вводит в заблуждение.
        if (preset is ActionPreset.FreeOnly && !await presets.FreeAvailableAsync(ct))
            return BadRequest(new { error = "Бесплатные модели OpenRouter не настроены — пресет недоступен" });

        var count = await presets.ApplyAsync(preset.Value, ct);
        return Ok(new { preset = req.Preset, count });
    }

    // Ручная проба судьи вики (S1): один синтетический вызов места wiki-judge — с текущей
    // настройкой маршрута, настоящим промптом и разбором, без единой записи в вики. Маршрут
    // статический, а не общий `{key}/probe`: проба есть ровно у одного места, и общий рубильник
    // исполнителя тут ни при чём. Авторизация — admin-only на классе.
    //
    // Зависимость необязательная, а не обязательный параметр: вертикаль Notes — динамический
    // модуль, Main её типов не видит и держит Core-шов `IWikiJudgeProbe?`. При выключенной
    // подсистеме регистрации нет — честный 503 с причиной, а не падение DI в 500. Отказ
    // модели (ProbeAsync ловит его сам) — тоже 200 с ok=false и error, не 500.
    [HttpPost("wiki-judge/probe")]
    public async Task<IActionResult> ProbeWikiJudge(CancellationToken ct)
    {
        if (wikiJudgeProbe is null)
            return StatusCode(StatusCodes.Status503ServiceUnavailable,
                new { error = "Подсистема «Заметки» выключена — проба судьи вики недоступна" });

        var ownerId = UserId;
        if (string.IsNullOrEmpty(ownerId))
            return Unauthorized(new { error = "Токен не содержит владельца" });

        var probe = await wikiJudgeProbe.ProbeAsync(ownerId, ct);
        return Ok(new
        {
            ok = probe.Ok,
            route = probe.Route,
            model = probe.Model,
            costUsd = probe.CostUsd,
            error = probe.Error,
        });
    }

    [HttpPut("{key}")]
    public async Task<IActionResult> Set(string key, [FromBody] RouteRequest req, CancellationToken ct)
    {
        if (LocalActionCatalog.Find(key) is null)
            return NotFound(new { error = $"Неизвестное действие «{key}»" });

        var route = (req.Route ?? "").Trim();
        if (route.Length == 0)
            return BadRequest(new { error = "Не указан исполнитель действия" });

        // Агентным местам (группа «Чаты и персоны») локаль и direct:-модели непригодны —
        // отклоняем на входе, а не молча игнорируем при резолве
        var action = LocalActionCatalog.Find(key)!;
        if (action.Agentic && (route == LocalActionOverridesStore.LocalRoute
                || CloudCheapClient.IsDirectRoute(route)))
            return BadRequest(new { error = "Этому месту нужна агентная модель — локальная и direct-модели не подходят" });

        // face-pose — локальный расчёт ракурса, только месту с FacePose; остальным 400
        if (route == LocalActionOverridesStore.FacePoseRoute && !action.FacePose)
            return BadRequest(new { error = "Локальный расчёт ракурса подходит только месту разметки ракурса фото" });

        // Места с картинками на входе: слепой маршрут «разметил» бы фото вслепую (ADR-027 §2)
        if (action.Input == ActionInput.Images && route != LocalActionOverridesStore.FacePoseRoute
            && ValidateImageRoute(route, providers) is { } imageError)
            return BadRequest(new { error = imageError });

        // preset:{id} — ссылка на пресет-цепочку (ADR-007 §3): допустимое значение места
        // каталога. Место назначения общее для всех, поэтому пресет обязан быть общим
        // (глобальным) — личный пресет у других пользователей стал бы битой ссылкой.
        if (LocalActionOverridesStore.IsPresetRoute(route))
        {
            var presetId = LocalActionOverridesStore.ParsePresetRoute(route);
            if (presetId is null || !specialty.Snapshot.Global.Presets
                    .Any(p => string.Equals(p.Id, presetId, StringComparison.OrdinalIgnoreCase)))
                return BadRequest(new { error = "Пресет не найден среди общих пресетов" });
        }
        else if (route is not (LocalActionOverridesStore.LocalRoute
                or LocalActionOverridesStore.ClaudeRoute
                or LocalActionOverridesStore.DefaultRoute
                or LocalActionOverridesStore.FacePoseRoute)
            && LocalActionOverridesStore.ParseTierRoute(route) is null
            && await ValidateModelAsync(route, ct) is { } error)
            return BadRequest(new { error });

        if (!store.Set(key, route))
            return StatusCode(StatusCodes.Status500InternalServerError,
                new { error = "Не удалось сохранить настройку на диск — проверьте путь и права data" });

        return Ok(Describe(key));
    }

    // Исполнители-движки места с ParallelExecutors (разрез «ночь вики на нескольких
    // локальных исполнителях» §2): список локальных движков, их параллельность и потолок
    // слотов одного владельца. Форма тела — ровно запись стора (data/local-action-executors.
    // json): инициализатор LocalActionExecutorConfig даёт parallel=1, когда поле не прислано.
    // Пустой executors — снять ключ: место идёт по своему маршруту, как до фичи. Массовые
    // пресеты (ApplyPreset) этот список не трогают: маршрут и исполнители — разные слои
    // одной настройки (И3, путь 7).
    [HttpPut("{key}/executors")]
    public IActionResult SetExecutors(string key, [FromBody] ExecutorsRequest req)
    {
        // Тело правят и руками: «"executors": null» или «[…, null]» доходят до тела метода
        // (поля запроса nullable — см. ExecutorsRequest). Без этой проверки Validate/Save
        // стора прочитали бы .Count и дали бы 500 вместо 400 с текстом (дельта-ревью W2a).
        if (req is null || req.Executors is null)
            return BadRequest(new { errors = new[] {
                "Список исполнителей не прислан: чтобы сбросить к нынешнему поведению, пришлите пустой список" } });

        // Конфиг для стора — из запроса, с дефолтами инициализаторов стора (parallel=1,
        // engine="": пустое имя отвергается его валидатором как «Исполнитель без имени»).
        // Пустая запись в списке — 400 здесь, до стора: его Validate/Save читают .Count и на
        // null-элементе дали бы 500 (дельта-ревью W2a).
        var items = new List<LocalActionExecutorConfig>(req.Executors.Count);
        foreach (var e in req.Executors)
        {
            if (e is null)
                return BadRequest(new { errors = new[] { "В списке исполнителей пустая запись" } });
            items.Add(new LocalActionExecutorConfig { Engine = e.Engine ?? "", Parallel = e.Parallel ?? 1 });
        }
        var cfg = new LocalActionExecutorsConfig { MaxTotal = req.MaxTotal ?? 0, Executors = items };

        // Валидатор — сам стор (W2a): все его ошибки, включая «места нет в каталоге» и
        // «место не ведёт нескольких исполнителей», уходят 400 списком: админ обязан видеть,
        // ЧТО именно не принято (И3, путь 5: через HTTP в список не попадает ничего, кроме
        // локального движка).
        var errors = executors.Validate(key, cfg);
        if (errors.Count > 0)
            return BadRequest(new { errors });

        if (!executors.Save(key, cfg))
            return StatusCode(StatusCodes.Status500InternalServerError,
                new { error = "Не удалось сохранить настройку на диск — проверьте путь и права data" });

        // 200 — сохранённое состояние так, как его видит стор после записи: только живые
        // движки (после принятого Validate все живые), порядок — приоритет. Пустой список:
        // ключ снят, maxTotal при нём не значится (0).
        var saved = executors.TryGet(key);
        return Ok(new
        {
            key,
            maxTotal = saved?.MaxTotal ?? 0,
            executors = (IReadOnlyList<LocalActionExecutorConfig>?)saved?.Executors ?? [],
        });
    }

    // Сброс к значению из конфига/каталога
    [HttpDelete("{key}")]
    public IActionResult Reset(string key)
    {
        if (!store.Reset(key))
            return NotFound(new { error = $"Неизвестное действие «{key}»" });
        return Ok(Describe(key));
    }

    // null — модель годится. Классификация значения по каталогу (ADR-009 §1, форма 8):
    // обычная модель / модель без поставщика (есть только как direct:) / неизвестная.
    // Тексты ошибок — утверждённые, из docs/features/model-route-format-validation.md.
    // Провайдер должен быть настроен (иначе вызов упадёт в фолбэк и выбор был бы декорацией) —
    // но эту проверку делаем только для найденной обычной модели: для «без поставщика» и
    // «неизвестная» причина яснее из текста классификатора, а не из «провайдер выключен».
    private async Task<string?> ValidateModelAsync(string model, CancellationToken ct)
    {
        var known = await models.GetModelsAsync(ct);
        var verdict = LocalActionRouteValidator.ClassifyModelRoute(model, known.Select(m => m.Value));
        if (verdict is not null) return verdict;

        if (providers.ResolveByModel(model) is { } p && !p.Enabled)
            return $"Провайдер «{p.DisplayName}» не настроен — задайте LlmProviders:{p.Key}:ApiKey";

        return null;
    }

    // null — маршрут годится месту с картинками. Слот (tier:*) допустим: зрение слота проверяется
    // в рантайме по владельцу. Модель вне провайдеров — родной Claude, он картинки видит.
    internal static string? ValidateImageRoute(string route, LlmProviderRegistry providers)
    {
        if (route == LocalActionOverridesStore.LocalRoute
            || CloudCheapClient.IsDirectRoute(route)
            || LocalActionOverridesStore.IsPresetRoute(route)
            || providers.ResolveByModel(route) is { } provider && !provider.SupportsImagesFor(route))
            return "Эта модель не видит картинки — для разметки фото не подойдёт.";
        return null;
    }

    private object Describe(string key)
    {
        var route = router.Resolve(key);
        var action = LocalActionCatalog.Find(key);
        return new
        {
            key,
            input = (action?.Input ?? ActionInput.Text).ToString().ToLowerInvariant(),
            facePose = action?.FacePose ?? false,
            route = route.Kind switch
            {
                RouteKind.Local => LocalActionOverridesStore.LocalRoute,
                RouteKind.Claude => LocalActionOverridesStore.ClaudeRoute,
                RouteKind.FacePose => LocalActionOverridesStore.FacePoseRoute,
                RouteKind.Tier => LocalActionOverridesStore.TierRoute(route.Tier ?? ModelTier.Medium),
                _ => route.Model,
            },
            source = route.Source.ToString().ToLowerInvariant(),
            // preset:{id} (ADR-007 §3) — ссылка на цепочку. Развёрнутый route/source выше не
            // ломаем — они для «Сейчас пойдёт» и обратной совместимости; по preset UI показывает
            // имя цепочки, а не маскирует его слотом первого шага. Место общее для всех → пресет
            // ищем только среди общих (global). Битая ссылка (id нет в общих) → name=null, steps=[].
            preset = DescribePreset(store.TryGet(key), specialty.Snapshot.Global.Presets),
            // Подпись именованного движка (Gemma на Video) — иначе «local» читался бы как основной движок
            engine = router.EngineLabel(route),
        };
    }

    // Блок preset-ответа места каталога. name=null + пустые steps — признак битой ссылки.
    private sealed record CatalogPresetDescriptor(string Id, string? Name, IReadOnlyList<string> Steps);

    // Собирает preset-блок ответа места каталога. null — хранимое значение не является валидной
    // ссылкой preset:{id} (обычный маршрут: слот, модель, локаль, легаси). Валидная ссылка —
    // { id, name, steps }; битая (id не найден среди общих пресетов) — { id, name: null, steps: [] }.
    // Вынесено в internal static ради прямого unit-теста: через HTTP битую ссылку не смоделировать,
    // т.к. валидация Set отсекает несуществующий id ещё до записи в стор.
    internal static object? DescribePreset(string? stored, IReadOnlyList<ModelRoutePreset> globalPresets)
    {
        // ParsePresetRoute отсекает и не-ссылки, и «preset:» без id (невалидный маршрут,
        // которого в сторе не бывает) — для обоих случаев preset отсутствует.
        if (LocalActionOverridesStore.ParsePresetRoute(stored) is not { } id) return null;
        var preset = globalPresets.FirstOrDefault(
            p => string.Equals(p.Id, id, StringComparison.OrdinalIgnoreCase));
        return preset is null
            ? new CatalogPresetDescriptor(id, null, Array.Empty<string>())
            : new CatalogPresetDescriptor(preset.Id, preset.Name, preset.Steps);
    }
}
