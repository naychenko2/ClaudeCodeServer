using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text.Json;
using ClaudeHomeServer.Hubs;
using ClaudeHomeServer.Filters;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Personas;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.TriggerSources;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Sessions;

namespace ClaudeHomeServer.Controllers;

// Персоны, per-owner (изоляция как у задач/заметок — по claim sub).
// Тяжёлая оркестрация (создание/правка/удаление/дефолт, AI-команда, подбор привязок,
// аватар, автоматизации) живёт в PersonasCrudService — общий код с http-тулсетом персон
// (ADR-012, фаза 2 волна 2); экшены ниже — тонкие обёртки, читающие UserId и заголовок.
[ProjectCapability(ProjectCapabilityArea.Platform)]
[ApiController]
[Authorize]
[Route("api/personas")]
public class PersonasController(
    PersonaManager personas,
    ProjectManager projects,
    SessionManager sessions,
    PersonaMemoryService memory,
    PersonaBindingsService bindings,
    SkillsService skills,
    KnowledgeService knowledge,
    Services.Llm.OneShotClaudeRunner oneShot,
    Services.Llm.ICheapTextRunner cheap,
    PersonaPromptBuilder promptBuilder,
    PersonaAskService ask,
    PersonaAutomationService automation,
    PersonaDraftService drafts,
    PersonasCrudService crud,
    PersonaAvatarThumbService avatarThumbs,
    IConfiguration config,
    ILogger<PersonasController> log,
    IHubContext<SessionHub> hub,
    // Единственная точка чтения эффективных секций промпта (Г6): ручка {id}/prompt-sections
    // считает через неё, своего наложения в контроллере нет. Зарегистрирована безусловно
    // (Program.cs → AddPromptSectionContributors), поэтому зависимость обязательная
    Services.Turn.PromptSectionsContributor promptSections,
    // `= null` — обязательность для DI (S2b-1, ADR-014): на выключенной вертикали images
    // активация контроллера не должна падать — аватарные ручки отвечают гейтом (503/catch),
    // остальные эндпоинты персон живут без неё
    Services.Images.ImageGenerationService? images = null,
    INoteAccessor? notes = null,
    // Доступ к проекту для списков и /match по projectId (W3-B2, разрез §3.1): область и ключ —
    // IProjectAccess.Resolve; null — fail-closed (проект недоступен)
    IProjectAccess? access = null,
    // Проекция репетиторов (KM-T1e, И5, разрез §4 №3): GET {id}/avatar по этой политике
    // решает, ребёнок запрашивающий или взрослый. Регистрируется безусловно (AddSessionCore);
    // зависимость опциональна — ради юнит-тестов, создающих контроллер напрямую
    // (PrivateChat*Tests): без политики вызывающий читается взрослым, поведение
    // взрослых ручек не меняется.
    IChildModePolicy? childPolicy = null,
    // Реестр специальностей-данных (B1b): гейт тела «только владелец» сверяет строку specialty
    // тем же разборщиком, что запись — ключ реестра ни при каком раскладе не проходит за
    // «неизменённое поле». null (юнит-тесты без реестра) — известны только встроенные ключи.
    ISpecialtyRegistry? specialtyRegistry = null,
    // Хранилище картинок специальностей (дефект fd0a06fb, эпик 95956633): шов
    // specialtyAvatar для резолвера отображения. Зарегистрировано в вертикали
    // images — опционально, тот же прецедент, что у ImageGenerationService (S2b-1):
    // на выключенной подсистеме унаследованная картинка получает штатный фолбэк
    Services.Images.SpecialtyAvatarStore? specialtyAvatars = null) : ControllerBase
{
    private readonly PersonaManager _personas = personas;
    private readonly ProjectManager _projects = projects;
    private readonly SessionManager _sessions = sessions;
    private readonly PersonaMemoryService _memory = memory;
    private readonly PersonaBindingsService _bindings = bindings;
    private readonly INoteAccessor? _notes = notes;
    private readonly IProjectAccess? _access = access;
    private readonly SkillsService _skills = skills;
    private readonly KnowledgeService _knowledge = knowledge;
    private readonly Services.Images.ImageGenerationService? _images = images;
    private readonly Services.Llm.OneShotClaudeRunner _oneShot = oneShot;
    private readonly Services.Llm.ICheapTextRunner _cheap = cheap;
    private readonly PersonaPromptBuilder _promptBuilder = promptBuilder;
    private readonly PersonaAskService _ask = ask;
    private readonly PersonaAutomationService _automation = automation;
    private readonly PersonaDraftService _drafts = drafts;
    private readonly PersonasCrudService _crud = crud;
    private readonly PersonaAvatarThumbService _avatarThumbs = avatarThumbs;
    private readonly IConfiguration _config = config;
    private readonly ILogger<PersonasController> _log = log;
    private readonly IHubContext<SessionHub> _hub = hub;
    private readonly Services.Turn.PromptSectionsContributor _promptSections = promptSections;
    private readonly IChildModePolicy? _childPolicy = childPolicy;
    private readonly ISpecialtyRegistry? _specialtyRegistry = specialtyRegistry;
    private readonly Func<string, PersonaAvatar?>? _specialtyAvatar =
        SpecialtyAvatarSeam.FromStore(specialtyAvatars);

    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Сессия-вызыватель MCP-вызова (заголовок ставит конфиг хода): по ней crud отличает
    // вызовы из чата (онбординг-предохранители) от рукотворного REST
    private string? CallerSessionId() =>
        Request.Headers[McpEndpoints.CallerSessionHeader].FirstOrDefault();

    // Запись фактов консультации в память персоны закрыта, если чат-вызыватель приватный ИЛИ
    // не определён (нет заголовка, чужая или несуществующая сессия): fail-closed, ответ отдаётся
    private bool AskCallerIsPrivateOrUnknown(string? callerSessionId) =>
        callerSessionId is null || _sessions.GetOwnedVisible(callerSessionId, UserId) is not { } caller
        || caller.PrivateToUserId is not null;

    // И-8 (W3-B6, разрез docs/research/shared-projects-personas-cut-2026-11.md §3.1): событие
    // проектной персоны идёт группе проекта И её владельцу — доходит до всех участников проекта;
    // событие личной (глобальной/сферной) — только вызывающему владельцу, как раньше. Сообщение
    // то же PersonasChangedMessage, без новых полей. Имена групп — через публичные хелперы
    // SessionHubBroadcaster: единый источник префиксов (тот же приём, что у FileWatcherService).
    private Task Broadcast(string action, string? personaId = null) =>
        _hub.Clients.Group(SessionHubBroadcaster.OwnerGroup(UserId))
            .SendAsync("message", new PersonasChangedMessage(action, personaId));

    private Task Broadcast(Persona persona, string action, string? personaId = null)
    {
        if (!PersonaZone.IsProjectPersona(persona) || string.IsNullOrEmpty(persona.ProjectId))
            return Broadcast(action, personaId);
        var message = new PersonasChangedMessage(action, personaId);
        return Task.WhenAll(
            _hub.Clients.Group(SessionHubBroadcaster.ProjectGroup(persona.ProjectId)).SendAsync("message", message),
            _hub.Clients.Group(SessionHubBroadcaster.OwnerGroup(persona.OwnerId)).SendAsync("message", message));
    }

    // Отображаемая проекция для ответа (эпик 95956633, шаг 2): расчёт в ЕДИНОМ резолвере
    // PersonaDisplayResolver (Core) — к нему подключаются все каналы отображения.
    // Унаследованные role/avatar подставляются в КОПИЮ ответа (запись кэша и
    // personas.json не мутируются); name не подменяется. Запись без признака
    // наследования возвращается как есть — копия не создаётся.
    private Persona Displayed(Persona persona) =>
        PersonaDisplayResolver.ApplyToCopy(persona, _specialtyRegistry, _specialtyAvatar);

    private IReadOnlyList<Persona> Displayed(IEnumerable<Persona> personas) =>
        PersonaDisplayResolver.ApplyToCopy(personas, _specialtyRegistry, _specialtyAvatar);

    // Проекция ответа мутации (создание/правка/аватар): Ok(persona) → копия с
    // отображаемыми значениями; прочие исходы (400/404/502) не трогаются
    private ActionResult<Persona> Displayed(ActionResult<Persona> result)
    {
        if (result.Result is OkObjectResult { Value: Persona persona }) return Ok(Displayed(persona));
        return result;
    }

    // То же для нетипизированных IActionResult (make-default и подобные)
    private IActionResult Displayed(IActionResult result)
    {
        if (result is OkObjectResult { Value: Persona persona }) return Ok(Displayed(persona));
        return result;
    }

    // Список персон. scope: "context" — глобальные + этого проекта (+ extraProjectIds/
    // extraPersonaIds — кросс-проектные привязки ProjectPersonas текущей персоны-вызывающего);
    // "project" — только привязанные к projectId; "global" — только глобальные;
    // иначе — свои персоны + проектные персоны проектов, где вызывающий участник.
    // Доступ к проекту в "context"/"project" — через IProjectAccess (нет доступа или проекта → 404,
    // как несуществующему); дальнейшие вызовы — под ключом арендатора (W3-B2, разрез §3.1; И-2).
    [HttpGet]
    public ActionResult<IReadOnlyList<Persona>> List(
        [FromQuery] string? scope, [FromQuery] string? projectId,
        [FromQuery] string? extraProjectIds = null, [FromQuery] string? extraPersonaIds = null,
        [FromQuery] string? sphereId = null)
    {
        if (string.Equals(scope, "context", StringComparison.OrdinalIgnoreCase))
        {
            if (string.IsNullOrEmpty(projectId))
            {
                // Нет проекта — вызывающий сам свой арендатор: свои глобальные + extras, как раньше
                // (тот же приём, что ResolveSession для чата вне проекта).
                var ownTenant = UserId;
                return Ok(Displayed(_personas.GetForContextWithExtras(ownTenant, null,
                    SplitCsv(extraProjectIds), SplitCsv(extraPersonaIds))));
            }
            var area = _access?.Resolve(UserId, projectId, ProjectRight.Read);
            if (area is null) return NotFound();
            if (area.Role != ProjectRole.Owner)
                // Участнику — только команда проекта: глобальная и сферная персона владельца
                // не видна ни в одном списке (И-3).
                return Ok(Displayed(_personas.GetProjectTeam(area.TenantOwnerId, projectId)));
            return Ok(Displayed(_personas.GetForContextWithExtras(area.TenantOwnerId, projectId,
                SplitCsv(extraProjectIds), SplitCsv(extraPersonaIds))));
        }
        if (string.Equals(scope, "project", StringComparison.OrdinalIgnoreCase))
        {
            var area = _access?.Resolve(UserId, projectId, ProjectRight.Read);
            if (area is null) return NotFound();
            return Ok(Displayed(_personas.GetProjectTeam(area.TenantOwnerId, projectId)));
        }
        if (string.Equals(scope, "sphere", StringComparison.OrdinalIgnoreCase))
            return Ok(Displayed(_personas.GetSphereTeam(UserId, sphereId)));
        if (string.Equals(scope, "global", StringComparison.OrdinalIgnoreCase))
            return Ok(Displayed(_personas.GetByOwner(UserId)
                .Where(p => p.Scope == PersonaScope.Global).ToList()));
        // Без scope — свои (как раньше) + проектные персоны проектов, где вызывающий участник
        // (разрез §3.1 «GET /api/personas без scope»). Список проектов участника — существующая
        // видимость ProjectManager.GetAccessible (с рубильником и флагом), не новая выборка по
        // OwnerId; ключ чужой команды — её владелец. Отсев своих проектов — сравнением с
        // вызывающим осознанно: их персоны уже в own (дублей быть не должно), доступа здесь
        // никто не решает — он решён GetAccessible; вердикт в снимке OwnerIdInlineAllowList.
        var own = _personas.GetByOwner(UserId);
        var memberProjects = _projects.GetAccessible(UserId)
            .Where(p => p.OwnerId != UserId)
            .Select(p => (p.Id, p.OwnerId!))
            .ToList();
        return Ok(Displayed(own.Concat(_personas.GetProjectTeamsOfMemberProjects(memberProjects))
            .OrderByDescending(p => p.UpdatedAt).ToList()));
    }

    // Подбор максимально релевантной персоны под задачу (для чат-действий AI-хаба, которые
    // открывают новый чат). Локальная модель выбирает из доступных персон; нет подходящей /
    // нет персон / ошибка → personaId=null (чат создаётся без персоны, как раньше).
    // requiredTool — ключ инструментов, без которого действие не выполнить (напр.
    // notes-annotations у разбора комментариев): персоны без него из выбора выбывают,
    // иначе подобранная персона ответила бы «инструмент недоступен». Пустой остаток —
    // personaId=null, то есть обычный чат, у которого есть всё.
    [HttpPost("match")]
    public async Task<IActionResult> MatchPersona([FromBody] MatchPersonaRequest req)
    {
        var task = (req?.Task ?? "").Trim();
        // W3-B2 (разрез §3.1 «POST /match»): с projectId — доступ через IProjectAccess (нет доступа
        // или проекта → 404), кандидаты — команда проекта, ключ вызовов — арендатор (И-2); фильтр
        // requiredTool — тоже по арендатору: доступность возможностей персоны решается в пространстве
        // её владельца. Без проекта — вызывающий сам свой арендатор: свои глобальные, как раньше.
        string tenant;
        IReadOnlyCollection<Persona> personas;
        if (req?.ProjectId is { Length: > 0 } projectId)
        {
            var area = _access?.Resolve(UserId, projectId, ProjectRight.Read);
            if (area is null) return NotFound();
            tenant = area.TenantOwnerId;
            personas = _personas.GetProjectTeam(tenant, projectId);
        }
        else
        {
            tenant = UserId;
            personas = _personas.GetForContext(tenant, null);
        }
        var requiredTool = (req?.RequiredTool ?? "").Trim();
        if (requiredTool.Length > 0)
            personas = personas.Where(p => _bindings.ToolKeyAvailable(tenant, p, requiredTool)).ToList();
        if (task.Length == 0 || personas.Count == 0) return Ok(new { personaId = (string?)null });

        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Ниже — задача пользователя и список доступных персон-ассистентов. Выбери ОДНУ персону, " +
            "максимально релевантную задаче по её роли и специализации. Ответь ТОЛЬКО id выбранной персоны " +
            "(одной строкой). Если ни одна явно не подходит — ответь none.");
        sb.AppendLine($"\nЗадача: {task}\n");
        sb.AppendLine("Персоны (id | роль | описание):");
        foreach (var p in personas.Take(40))
        {
            var desc = p.Description ?? p.Contract?.Character ?? "";
            if (desc.Length > 120) desc = desc[..120];
            sb.AppendLine($"{p.Id} | {p.Role ?? p.Name} | {desc.Replace('\n', ' ')}");
        }
        try
        {
            var raw = await _cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaMatch, sb.ToString(),
                _config["Notes:AiModel"] ?? _config["Tasks:AiModel"] ?? "haiku", UserId, ct: HttpContext.RequestAborted);
            var first = raw.Split('\n', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()?.Trim() ?? "";
            // Устойчиво к обрамлению: ищем id из списка внутри ответа модели
            var id = personas.FirstOrDefault(p => first.Contains(p.Id, StringComparison.Ordinal))?.Id;
            return Ok(new { personaId = id });
        }
        catch { return Ok(new { personaId = (string?)null }); }
    }

    // Каталог пантеона OmO: карточки-шаблоны + связь с уже подключёнными персонами
    // владельца (connectedPersonaId по TemplateKey). Единый источник — бэкенд-каталог.
    [HttpGet("pantheon")]
    public IActionResult GetPantheon() =>
        Ok(new
        {
            templates = Services.Prompts.OmoPantheonCatalog.All.Select(t => new
            {
                key = t.Key,
                role = t.Role,
                name = t.Name,
                description = t.Description,
                contract = t.Contract,
                greeting = t.Greeting,
                color = t.Color,
                tools = t.Tools,
                access = t.Access,
                model = t.Model,
                // Роль каталога задаёт уровень модели, а не конкретную (см. PantheonTemplate.ModelTier)
                modelTier = t.ModelTier?.ToString().ToLowerInvariant(),
                effort = t.Effort,
                specialty = t.Specialty,
                connectedPersonaId = _personas.GetByTemplateKey(UserId, t.Key)?.Id,
            }),
        });

    // Подключить команду пантеона: идемпотентно создаёт глобальные персоны с готовыми
    // именами для недостающих ключей (пустой keys = все роли каталога).
    [HttpPost("pantheon/connect")]
    public async Task<IActionResult> ConnectPantheon([FromBody] ConnectPantheonRequest? req)
    {
        try
        {
            var personas = _personas.ConnectPantheon(UserId, req?.Keys);
            await Broadcast("created");
            return Ok(Displayed(personas));
        }
        catch (KeyNotFoundException ex) { return BadRequest(new { error = ex.Message }); }
    }

    [HttpGet("{id}")]
    [ProjectScope(From = ScopeSource.Persona)]
    public ActionResult<Persona> Get(string id)
    {
        // W3-B1c (разрез §3.1 строка GET {id}; И-1, И-2): персона и область — из резолва
        // атрибута (ResolvePersona): проектная персона читается под ключом арендатора её проекта.
        // Отказ 404/403 решает фильтр (И-3: чужая глобальная к телу не доходит), проверка здесь —
        // fail-closed на гонку между резолвом и чтением.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        return persona is null ? NotFound() : Ok(Displayed(persona));
    }

    /// <summary>
    /// Эффективное состояние секций промпта персоны (разрез 2, §2.6; инвариант Г6): базовые
    /// секции её специальности с наложенным слоем самой персоны. Считается ТОЛЬКО через
    /// PromptSectionsContributor.EffectiveSectionsFor — единственное место, где зовётся
    /// IPromptSectionProvider и где живёт наложение (PromptSectionOverlay.Apply); своя копия
    /// порядка здесь была бы второй точкой правды (урок MediaFormatResolver: фронт и любой
    /// другой читатель получают готовое состояние).
    /// Доступ — как у GET {id} выше: тот же [ProjectScope(From = Persona)] и тот же ключ
    /// арендатора из резолва; чужая персона не доходит до тела. Ключ слоёв — владелец персоны
    /// (тот же, под которым её отдал резолв). Specialty=None — пустой массив: у такой
    /// специальности секций нет (§2.3), и своего слоя нечего накладывать.
    /// </summary>
    [HttpGet("{id}/prompt-sections")]
    [ProjectScope(From = ScopeSource.Persona)]
    public ActionResult<IReadOnlyList<PersonaPromptSectionView>> PromptSections(string id)
    {
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        // B09: updatedFromRole — см. PersonaManager.UpdatedFromRole
        var changed = persona.ChangedByAdminSince == true;
        return Ok(_promptSections.EffectiveSectionsFor(persona.OwnerId, persona)
            .Select(s => new PersonaPromptSectionView(s, PersonaManager.UpdatedFromRole(changed, s)))
            .ToList());
    }

    /// <summary>
    /// B09: человек просмотрел секции специальности — текущий набор становится базой для
    /// «изменено админом с тех пор» (Persona.ChangedByAdminSince). Права — как у правки персоны
    /// (ConfigurePersonas, решение 12.11): в обычном проекте — только владелец, участник-редактор
    /// базу не сбрасывает; в проекте-предмете право есть куратору-редактору (ADR-041 ред. 7).
    /// </summary>
    [HttpPost("{id}/sections-seen")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public ActionResult<Persona> MarkSectionsSeen(string id)
    {
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        return Ok(Displayed(_personas.MarkSectionsSeen(id, scope.TenantOwnerId)));
    }

    // Арендатор проекта, названного в ТЕЛЕ записывающего действия персон (W3-B3a, разрез §3.1
    // строки «POST /», «POST /ai/quick-create», «POST /ai/team»). [ProjectScope] здесь невозможен:
    // id проекта не в маршруте и не в аргументах действия — право решает IProjectAccess.Resolve в
    // теле (тот же приём, что TaskActionDenied в TasksController.cs:232). Отказ — та же грань и та
    // же форма, что у атрибута (ProjectScopeAttribute.cs:75-115): нет id → 400 (тот же текст тела,
    // что отдавал ValidProject), невидимому (чужой/несуществующий проект) → 404, видимому без права
    // (читателю) → 403 project_scope. Ключ дальнейших вызовов — TenantOwnerId резолва, не
    // вызывающий (И-2); OwnerId новой персоны — владелец проекта (И-7).
    private (RequestScope? Area, ActionResult? Denied) ProjectWriteArea(string? projectId)
    {
        if (string.IsNullOrWhiteSpace(projectId))
            return (null, BadRequest(new { error = "Для проектной персоны нужен корректный projectId" }));
        if (_access?.Resolve(UserId, projectId, ProjectRight.ConfigurePersonas) is { } area) return (area, null);
        return _access?.Resolve(UserId, projectId, ProjectRight.Read) is null
            ? (null, NotFound())
            : (null, StatusCode(403, new { error = "Нет права на запись", code = ProjectScopeAttribute.ErrorCode }));
    }

    // Атрибуция траты аватара по REST-входу (дефект stdio-пути, ревью 3c6055aa): человек из
    // формы и агент через stdio-MCP приходят одним POST /api/personas — канал их не различает.
    // Различает их чат-вызыватель (заголовок ставят MCP-серверы, браузер — никогда) и признак
    // его живого хода (защёлка TurnFromHuman — тот же, по которой ядро метит учёт хода):
    // ход начал человек → Human; ход начал агент, или живого хода нет (заголовок бывает только
    // у агентского вызова) → Agent. Актор — подавший: актор хода, а не владелец токена: в
    // stdio-песочнице токен арендатора, а ход может принадлежать участнику.
    private (string Initiator, string? Actor) CallerSpendAttribution()
    {
        var sessionId = CallerSessionId();
        // Нет своего чата-вызывателя — три случая: заголовка нет (вызов из формы), он чужой
        // (GetOwned резолвит владельца) или такой сессии нет вовсе. Все три атрибуруются
        // как вызов без чата: Human, актор не назван → равняется обратившемуся
        // (PersonasCrudService.AvatarSpendAttribution).
        if (sessionId is not { Length: > 0 } || _sessions.GetOwned(sessionId, UserId) is null)
            return (SpendInitiators.Human, null);
        var actor = _sessions.GetTurnActor(sessionId, UserId) ?? UserId; // актор неизвестен — права арендатора
        return _sessions.IsTurnFromHuman(sessionId, UserId)
            ? (SpendInitiators.Human, actor)
            : (SpendInitiators.Agent, actor);
    }

    // Глобальную/сферную персону — личное пространство вызывающего, как раньше; проектную — по
    // праву ConfigurePersonas (в обычном проекте — только владелец, решение 12.11) на её проект, под ключом его владельца (W3-B3a; тот же приём, что
    // ProjectTasksController.Create: право по проекту из тела, запись — по TenantOwnerId).
    // Роль вызывающего и проект персоны идут дальше — в ИИ-подбор при создании (доработка
    // ревью aaf13fce): авто-привязки и типовые умения не пишут участнику личных целей
    // владельца и mcp/плагин-целей. Для глобальной/сферной — вызывающий сам свой арендатор:
    // роль остаётся Owner, сужения нет.
    // Инициатор и актор траты аватара называет здесь вызывающий, сам сервис их не вычисывает
    // (S-SPEND-8); для REST-входа их выводит CallerSpendAttribution, а не канал доставки
    [HttpPost]
    public async Task<ActionResult<Persona>> Create([FromBody] CreatePersonaRequest req)
    {
        var tenant = UserId;
        var callerRole = ProjectRole.Owner;
        string? boundProjectId = null;
        if (PersonaZone.IsProjectScope(req.Scope))
        {
            var (area, denied) = ProjectWriteArea(req.ProjectId);
            if (denied is not null) return denied;
            tenant = area!.TenantOwnerId;
            callerRole = area!.Role;
            boundProjectId = req.ProjectId;
        }
        var (initiator, actor) = CallerSpendAttribution();
        // Источники наследования (эпик 95956633): wire-поле запроса — дефолт по
        // зоне применяет менеджер, здесь его только пробрасывают как есть
        return Displayed(await _crud.CreateAsync(tenant, req, CallerSessionId(), initiator, actor,
            callerRole: callerRole, projectId: boundProjectId, inheritance: req.Inheritance));
    }

    [HttpPut("{id}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<Persona>> Update(string id, [FromBody] UpdatePersonaRequest req)
    {
        // W3-B3b (разрез §3.1 строка «PUT /{id}», §2 строка «Поля зоны и денег»; И-2, И-7): ключ —
        // арендатор. Поля зоны и денег персоны (Scope/ProjectId/SphereId, профиль доступа,
        // модель/уровень/усилие/матрица уровней) — не право двери, а гейт тела «только владелец»
        // (тот же, что OwnerSettingsGate, S2a-10b): не-владельцу — 403 с кодом owner_settings
        // до записи.
        // Сравнение с текущими значениями персоны: поле, принесённое DTO без изменения, — не отказ
        // (форма персоны шлёт карточку целиком).
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } current) return NotFound();
        // Б16c (И10, ADR-041 ред. 7, решение 73 «Scope, ProjectId, удаление руководителя — 409»):
        // репетитор предмета не уходит из проекта и не переносится в другой — его зону задал
        // провижн предмета (решение 70). Отказ идёт ПЕРЕД гейтом «только владелец»: он не про право
        // вызывающего, а про невозможность действия — поэтому он и куратору, и владельцу.
        if (ChildSubjectProjectOf(current) is not null
            && ((req.Scope is { } newScope && newScope != current.Scope)
                || ChangedOwnerField(req.ProjectId, current.ProjectId)))
            return Conflict(ChildSubjectRefusal(
                "Репетитор предмета остаётся в своём проекте: его зону и проект задаёт профиль предмета"));
        // КП-Б1 (дефект 43930d3d, ADR-041 ред. 72): куратор проекта-предмета (Editor его проекта)
        // правит модель и уровни репетитора; зона и права — по-прежнему только владелец.
        var callerIsCuratorOfSubject = scope.Role == ProjectRole.Editor && ChildSubjectProjectOf(current) is not null;
        if (scope.Role != ProjectRole.Owner && ChangesOwnerSettings(current, req, callerIsCuratorOfSubject))
            return StatusCode(403, new { error = "Настройки персоны выбирает её владелец", code = OwnerSettingsGate.ErrorCode });
        // Источники наследования (эпик 95956633): null — не менять, патч мержится
        // пофлагово в менеджере
        return Displayed(await _crud.UpdateAsync(scope.TenantOwnerId, id, req, CallerSessionId(),
            callerIsOwner: scope.Role == ProjectRole.Owner, inheritance: req.Inheritance));
    }

    // Гейт тела «только владелец» (не право двери) — два класса полей, ADR-041 ред. 72 (КП-Б1):
    // «зона и права» (Scope/ProjectId/SphereId, профиль доступа, специальность, списки инструментов)
    // — только владельцу; «модель и уровни» (Model, ModelTier, матрица уровней, Effort) — владельцу и
    // куратору проекта-предмета (Editor его проекта, ADR-041 ред. 72: модель и уровни репетитора —
    // право куратора; в обычном общем проекте для Editor поведение не меняется — 403).
    // «Меняется» — когда DTO
    // задаёт значение отличное от текущего: null — не менять; ""/пробел — сброс в null (как
    // PersonaManager.Update:739-754), изменением считается только реальная разница значений.
    // Неразбираемое значение (уровень, профиль доступа) здесь не изменение: его 400 — дело сервиса,
    // гейт не должен менять 400 на 403.
    private bool ChangesOwnerSettings(
        Persona current, UpdatePersonaRequest req, bool callerIsCuratorOfSubjectProject) =>
        ChangesSubjectSettings(current, req)
        || (!callerIsCuratorOfSubjectProject && ChangesModelSettings(current, req));

    // «Зона и права» — только владелец: и в обычном общем проекте, и в проекте-предмете.
    private bool ChangesSubjectSettings(Persona current, UpdatePersonaRequest req)
    {
        if (req.Scope is { } scope && scope != current.Scope) return true;
        if (ChangedOwnerField(req.ProjectId, current.ProjectId)) return true;
        if (ChangedOwnerField(req.SphereId, current.SphereId)) return true;
        if (PersonasCrudService.TryParseAccess(req.Access, out var access) && access is not null
            && access.Value != current.Access) return true;
        // П1 ревью e6029e19: профиль доступа — не только поле Access. Специальность — его часть
        // всегда: её смена подставляет шаблон в access/tools/disallowed (SpecialtyTemplatesService.cs:41,
        // SpecialtyCatalog.cs:37-38), поэтому сверяется полем напрямую, без симуляции эффекта шаблона:
        // запрос с той же специальностью шаблон не применяет (SpecialtyTemplatesService.cs:34) — отказом
        // не считается. B1b: строка разбирается тем же разборщиком, что запись; сравнение —
        // по эффективным ключам (SpecialtyKey ?? KeyOf(Specialty)). Неизвестное значение —
        // не изменение: его 400 — дело сервиса, гейт не должен менять 400 на 403.
        if (req.Specialty is { } requestedSpecialty)
        {
            var parsed = SpecialtyRefParser.Parse(requestedSpecialty, _specialtyRegistry);
            if (!parsed.IsError && !string.Equals(parsed.Key,
                    PersonaManager.PersonaSpecialtyKey(current), StringComparison.OrdinalIgnoreCase))
                return true;
        }
        // Списки — сравнение с ЭФФЕКТИВНЫМ значением после записи, теми же нормализаторами, что у
        // писателя (PersonaManager.cs:772-776): полный набор allowed схлопывается в null, запреты живут
        // только при Custom (effectiveAccess — что реально останется после записи). Запрос, не меняющий
        // эффективное значение, — не отказ: форма шлёт карточку целиком.
        if (req.Tools is not null && !SameToolSet(PersonaManager.NormalizeTools(req.Tools), current.Tools))
            return true;
        var effectiveAccess = access ?? current.Access;
        if (req.DisallowedTools is not null && !SameToolSet(
                effectiveAccess == PersonaAccess.Custom ? PersonaManager.NormalizeDisallowed(req.DisallowedTools) : null,
                current.DisallowedTools))
            return true;
        return false;
    }

    // «Модель и уровни» — владелец и куратор проекта-предмета (КП-Б1).
    // internal (шов для тестов, как IsValidTierCell/BuildUpdateRequest): для участника гейт
    // через REST недостижим — в обычном общем проекте дверь атрибута (ConfigurePersonas)
    // отсекает Editor раньше гейта тела, а куратор проекта-предмета исключён из сверки
    // намеренно (модель и уровни — его право, КП-Б1). Состав полей закреплён прямым вызовом.
    internal static bool ChangesModelSettings(Persona current, UpdatePersonaRequest req)
    {
        if (ChangedOwnerField(req.Model, current.Model)) return true;
        if (ChangedOwnerField(req.Effort, current.Effort)) return true;
        if (ChangedOwnerField(req.TierStrong, current.TierStrong)) return true;
        if (ChangedOwnerField(req.TierMedium, current.TierMedium)) return true;
        if (ChangedOwnerField(req.TierWeak, current.TierWeak)) return true;
        // Ячейки усилия (фича tier-effort) — та же зона «модель и уровни» (КП-Б1): без
        // этой сверки участник общего проекта смог бы менять усилия владельца. Сравнение
        // без учёта регистра: ячейка нормализуется в нижний при записи, «HIGH» при «high» —
        // не смена (запись дала бы то же значение), 403 не нужен (хвост R1 п.4)
        if (ChangedOwnerField(req.EffortStrong, current.EffortStrong, ignoreCase: true)) return true;
        if (ChangedOwnerField(req.EffortMedium, current.EffortMedium, ignoreCase: true)) return true;
        if (ChangedOwnerField(req.EffortWeak, current.EffortWeak, ignoreCase: true)) return true;
        if (req.ModelTier is not null && ModelTiers.IsValidWireValue(req.ModelTier)
            && (ModelTiers.TryParse(req.ModelTier, out var tier) ? (ModelTier?)tier : null) != current.ModelTier)
            return true;
        return false;
    }

    // Список ключей инструментов — сравнение множеством: порядок в JSON не значим (писатель тоже
    // Distinct, без порядка). null — «без ограничений»/«нет запретов», равно только null.
    private static bool SameToolSet(List<string>? a, List<string>? b) =>
        (a ?? []).ToHashSet(StringComparer.OrdinalIgnoreCase)
            .SetEquals((b ?? []).ToHashSet(StringComparer.OrdinalIgnoreCase));

    // ignoreCase — для ячеек усилия: NormalizeEffortCell приводит их к нижнему регистру при
    // записи, поэтому «HIGH» при «high» — не смена (запись дала бы то же значение), 403 не
    // нужен (хвост R1 п.4). Остальные поля гейта (модель, тир-ячейки, effort по умолчанию)
    // сравнение не тронуто — чувствительность к регистру прежняя.
    private static bool ChangedOwnerField(string? requested, string? current, bool ignoreCase = false)
    {
        if (requested is null) return false;
        var effective = string.IsNullOrWhiteSpace(requested) ? null : requested.Trim();
        var owner = string.IsNullOrWhiteSpace(current) ? null : current.Trim();
        return ignoreCase
            ? !string.Equals(effective, owner, StringComparison.OrdinalIgnoreCase)
            : effective != owner;
    }

    // --- Б16c: граница И10 персоны проекта-предмета (ADR-041 ред. 7, решения 69/73, таблица И10) ---

    // Проект-предмет, к которому принадлежит персона: её зона → её проект → признак предмета из
    // единой точки его чтения (ProjectCapabilities.IsChildSubject, Б16b). Иначе null: у обычной
    // проектной персоны границ этого шага нет. Принадлежность — не то же, что руководитель:
    // дверь «удаление» отказывает по роли руководителя (DefaultPersonaId — единственная точка
    // правды репетитора, решение 69), прочие двери — по самой принадлежности.
    private Project? ChildSubjectProjectOf(Persona persona)
    {
        // Зона и её проект — через единую точку правды PersonaZone (сторож PersonaZoneGuardTests):
        // OwnProjectId — ровно «проектная персона с названным проектом», иначе null.
        if (PersonaZone.OwnProjectId(persona) is not { } projectId)
            return null;
        var project = _projects.GetById(projectId);
        return ProjectCapabilities.IsChildSubject(project) ? project : null;
    }

    // Тело отказа границы: один машинный код на все двери шага (child_subject_persona), текст —
    // человеку, что именно держит детский слой.
    private static object ChildSubjectRefusal(string what) => new { error = what, code = "child_subject_persona" };

    [HttpDelete("{id}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public Task<IActionResult> Delete(string id, [FromQuery] string? successorId = null)
    {
        // W3-B1c (разрез §3.1 строка DELETE {id}; И-2): право (ConfigurePersonas) на атрибуте,
        // ключ удаления — арендатор: проектная персона удаляется из стора владельца.
        var scope = HttpContext.GetRequestScope();
        // Б16c (И10, решение 73): руководителя проекта-предмета не удаляет никто — на нём держатся
        // уроки ребёнка; выключить репетитора — выключением предмета (решение 70). Отказ до каскада
        // преемника в crud (PersonasCrudService.cs:448): там дефолт-персона просит преемника — это
        // про обычных персон, репетитору преемник не подбирается. Инертные персоны проекта-предмета
        // (решение 69) остаются удаляемыми: их отсутствие урок не трогает.
        if (_personas.Get(id, scope.TenantOwnerId) is { } persona
            && ChildSubjectProjectOf(persona) is { } subject && subject.DefaultPersonaId == id)
            return Task.FromResult<IActionResult>(Conflict(ChildSubjectRefusal(
                "Репетитор предмета — руководитель его проекта: его не удаляют, выключают предмет")));
        return _crud.DeleteAsync(scope.TenantOwnerId, id, successorId);
    }

    // Назначить персону дефолтной: глобальную — личным дефолтом владельца, проектную —
    // дефолтом её проекта. Вызов из чата разрешён ТОЛЬКО онбординг-сессии — гейт и
    // финализация онбординга внутри crud (по callerSessionId).
    [HttpPost("{id}/make-default")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    [DenyOnDelegatedTurn("Назначение дефолт-персоны")]
    public async Task<IActionResult> MakeDefault(string id)
    {
        // W3-B1c (разрез §3.1 строка POST {id}/make-default; И-2): ключ назначения — арендатор.
        // Right=ConfigurePersonas: в обычном проекте — только владелец (матрица: редактору и
        // читателю 403), в проекте-предмете право есть и куратору-редактору (ADR-041 ред. 7),
        // а MakeDefaultAsync сверяет project.OwnerId с первым аргументом: для владельца ключи
        // совпадают, поведение не меняется — ключ из резолва здесь единая точка правды, не права.
        var scope = HttpContext.GetRequestScope();
        // Б16c (И10): руководитель проекта-предмета — не рычаг этой двери. Его ставит провижн
        // предмета (решение 70); смена репетитора — через профиль предмета, а не через make-default
        // проекта: здесь она была бы молчаливой подменой того, с кем ребёнок ведёт уроки.
        if (_personas.Get(id, scope.TenantOwnerId) is { } persona && ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Руководителя проекта-предмета назначает профиль предмета, не его двери"));
        return Displayed(await _crud.MakeDefaultAsync(scope.TenantOwnerId, id, CallerSessionId()));
    }

    // Чаты, которые ведутся от лица этой персоны
    [HttpGet("{id}/chats")]
    [ProjectScope(From = ScopeSource.Persona)]
    public IActionResult Chats(string id)
    {
        // W3-B4a (разрез §3.1, строка {id}/chats; И-2, И-5): ключ — арендатор, не вызывающий:
        // чаты проектной персоны живут в пространстве её проекта, и участник общего проекта
        // ведётся туда, а не к своему ключу (раньше — 404). Список фильтруется видимостью
        // вызывающего: приватные чаты владельца с этой персоной в список участника не входят.
        var scope = HttpContext.GetRequestScope();
        // viewer — именованный аргумент: это не ключ хранилища, а фильтр видимости вызывающего (И-5).
        return Ok(_sessions.GetPersonaChats(scope.TenantOwnerId, id, viewer: UserId));
    }

    // Открыть новый чат с персоной (или продолжить существующий по resumeSessionId)
    [HttpPost("{id}/chats")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.RunTurn)]
    public async Task<ActionResult<Session>> CreateChat(string id, [FromBody] CreatePersonaChatRequest req)
    {
        // W3-B4a (дефект прода 05.11: «Новый чат» с персоной общего проекта → 404): персона и
        // область — из резолва атрибута (ResolvePersona, §3.1): редактора ведёт к арендатору
        // проекта, вызывающий идёт только в автора (createdByUserId, И-2). Своего резолва
        // персоны здесь больше нет: одна точка правды — IProjectAccess.ResolvePersona (И-1).
        var scope = HttpContext.GetRequestScope();
        // Приватный чат создаётся приватным атомарно (W4-B1b): флаг принимает только общий проект —
        // та же проверка и тот же отказ, что у тумблера (ChatsController.SetVisibility) и у
        // POST /api/projects/{pid}/sessions (W4-B1a, SessionsController.cs:49). Целевой проект —
        // тот же, что у фабрики (CreatePersonaChatAsync): проектная персона → её проект,
        // иначе запросный. Отказ идёт ДО фабрики: отказанное создание не оставило ни чата, ни
        // следа. 409 — только чату, который реально родился бы в необщем месте (W4-T13, финал
        // d13dffc7): проектной персоне необщего проекта и глобальной без запросного проекта.
        // Неизвестная персона и битая проектная (ProjectId пуст или проект удалён) остаются на
        // отказе фабрики (400): такой чат не родился бы вовсе, и ответ с флагом не отличается
        // от ответа без него.
        if (req.Private && _personas.Get(id, scope.TenantOwnerId) is { } privatePersona)
        {
            if (PersonaZone.IsProjectPersona(privatePersona))
            {
                // Битая проектная персона (OwnProjectId пуст или проект не находится) — гейт
                // пропускает: решает фабрика (ChatCreation.cs:467-473 → 400), как без флага.
                var ownProjectId = PersonaZone.OwnProjectId(privatePersona);
                var ownProject = ownProjectId is { Length: > 0 } opid ? _projects.GetById(opid) : null;
                if (ownProject is not null && !ProjectAccess.IsShared(ownProject))
                    return Conflict(new { error = "Приватным можно сделать только чат общего проекта", code = "not_shared_project" });
            }
            else if (!ProjectAccess.IsShared(
                    req.ProjectId is { Length: > 0 } rpid ? _projects.GetById(rpid) : null))
                return Conflict(new { error = "Приватным можно сделать только чат общего проекта", code = "not_shared_project" });
        }
        // FIN3-2 (доработка по возврату ревью cea595f7): тот же гейт, что на POST /sessions
        // (SessionsController.cs:55), для обеих веток CreatePersonaChatAsync — проектной
        // (contextProjectId) и чата вне проекта: ClaudeSessionId = resumeSessionId — ключ
        // истории (HistoryKeyOf) и транскрипта CLI. Отказ неотличим от несуществующего;
        // неизвестный ключ не трогается. Гейт здесь, не в сервисе: исключение из
        // StartNewSessionAsync дало бы 400 в catch ниже, а нужен 404.
        if (req.ResumeSessionId is { Length: > 0 } resumeId && _sessions.IsTranscriptReservedForOthers(resumeId, UserId))
            return NotFound(new { error = "Чат не найден" });
        var mode = ClaudeModeExtensions.ForNewChat(req.Mode, hasPersona: true);
        try
        {
            var chat = await _sessions.CreatePersonaChatAsync(scope.TenantOwnerId, id, mode, req.ResumeSessionId, req.Name,
                contextProjectId: req.ProjectId, createdByUserId: UserId,
                // Приватность ставится в объект чата ДО его регистрации (W4-B1b): окна, в котором
                // чат был бы общим, нет по построению; приватный с рождения исключён и из
                // «Истории решений» — это ставит фабрика (ChatCreation.cs:519)
                privateToUserId: req.Private ? UserId : null,
                // Ось движка (H5B) — отдельная от модели; допуск пилотного ключа до создания
                // сессии (ChatCreation → SessionStore.AdmitHarness), отказ — 400 в catch ниже.
                harnessKey: req.HarnessKey);
            return Ok(chat);
        }
        catch (KeyNotFoundException ex) { return BadRequest(new { error = ex.Message }); }
        // Чат от лица глобальной персоны в общем проекте (доработка R-S2a-8): 400 с машинным кодом.
        catch (GlobalPersonaInSharedException ex)
        { return BadRequest(new { error = ex.Message, code = GlobalPersonaInSharedException.Code }); }
        // И-6 (W3-B4a): проектная персона с проектом чужого владельца — отказ 400, а не тихий
        // чат вне проекта; через ResolvePersona этот путь из HTTP не достижим, это второй рубеж.
        catch (InvalidOperationException ex) { return BadRequest(new { error = ex.Message }); }
    }

    // --- Аватар персоны ---

    // Доступна ли AI-генерация аватара и чем именно её сделают (провайдер + модель).
    // Поле generate НЕ переименовывать: на него завязаны формы персоны на фронте.
    // Атрибут на методе (S2b-1): это эндпоинт вертикали images в смешанной ручке персон —
    // на выключенной вертикали отвечает 503 (фронт читает его как «генерации нет», .catch).
    [HttpGet("avatar/caps")]
    [SubsystemUsage("images")]
    public ActionResult Caps()
    {
        if (_images is null) return StatusCode(503, new
        {
            error = "Подсистема генерации изображений выключена (Subsystems:images:Enabled=false)",
        });
        var provider = _images.ActiveProviderFor(Services.Images.ImagePlaces.PersonaAvatar);
        return Ok(new
        {
            generate = provider is not null,
            provider = provider?.Key,
            providerName = provider?.DisplayName,
            // Эффективная модель настройки; null — дефолт самого драйвера
            model = provider is null ? null : _images.ModelFor(Services.Images.ImagePlaces.PersonaAvatar, provider.Key),
        });
    }

    // Сгенерировать НЕСКОЛЬКО вариантов аватар-фото по описанию (для выбора); провайдера
    // и модель выбирает роутер по настройке инстанса. Кандидаты сохраняются во временную
    // папку, аватар персоны НЕ меняется до выбора.
    // prompt пуст → строим фото-промпт из имени/описания персоны.
    // Атрибут на методе (S2b-1): генерация аватара — обращение к вертикали images
    // (отказ выключенной вертикали держит PersonasCrudService, закрыто в S2a-2).
    // Инициатора и актора выводит CallerSpendAttribution: форма (без чата-вызывателя) — человек,
    // агентский вызов через stdio-MCP — по признаку живого хода (S-SPEND-8)
    [HttpPost("{id}/avatar/generate")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    [SubsystemUsage("images")]
    // Гейт выключенной вертикали идёт раньше ProjectScope (Order): 503 с причиной, а не 404 «Не найдено»
    [SubsystemEnabled("images", "Подсистема генерации изображений выключена")]
    public async Task<ActionResult> GenerateAvatar(string id, [FromBody] GenerateAvatarRequest req)
    {
        // W3-B3b (разрез §3.1 строка «POST {id}/avatar/generate»; И-2): ключ — арендатор: кандидаты
        // аватара проектной персоны идут в папку ассетов владельца её проекта.
        var scope = HttpContext.GetRequestScope();
        var (initiator, actor) = CallerSpendAttribution();
        return await _crud.GenerateAvatarAsync(scope.TenantOwnerId, id, req, initiator, actor);
    }

    // Отдать кандидата аватара (превью в галерее выбора). access_token в query для <img>.
    [HttpGet("{id}/avatar/candidate/{file}")]
    [ProjectScope(From = ScopeSource.Persona)]
    public IActionResult AvatarCandidate(string id, string file)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/avatar/candidate; И-2): ключ чтения персоны — арендатор
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        var safe = Path.GetFileName(file);   // защита от path-traversal
        var full = SafePath.Join(_personas.AssetsDir, Path.Combine(id, "candidates", safe));
        if (!System.IO.File.Exists(full)) return NotFound();
        return ImageAssetHelper.PhysicalFileByExt(full);
    }

    // Выбрать кандидата как аватар персоны: делаем основным, чистим остальных кандидатов.
    [HttpPost("{id}/avatar/select")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<Persona>> SelectAvatar(string id, [FromBody] SelectAvatarRequest req)
    {
        // W3-B3b (разрез §3.1 строка «POST {id}/avatar/select»; И-2): ключ — арендатор.
        var scope = HttpContext.GetRequestScope();
        return Displayed(await _crud.SelectAvatarAsync(scope.TenantOwnerId, id, req));
    }

    // Отдать картинку аватара. JWT принимается и в query access_token (браузерный <img>).
    // size — размер показа (device px): сервер отдаёт миниатюру ближайшей ступени
    // (64/128/256, генерируется один раз и лежит рядом с оригиналом); без параметра —
    // оригинал (нужен для перекропа и большого вида).
    [HttpGet("{id}/avatar")]
    [ProjectScope(From = ScopeSource.Persona)]
    [ChildAllowed]
    public async Task<IActionResult> Avatar(string id, [FromQuery] int? size = null)
    {
        // KM-T1e (И5, разрез §4 №3): ребёнку открыт только аватар его репетиторов — проекция,
        // а не любая его персона: руководитель его проекта-предмета (Project.DefaultPersonaId, Б17c)
        // или TutorPersonaId профиля (чат правил).
        // Чужая и не-репетитор — один 404 (существование персоны не раскрываем); DenyAll и
        // нечитаемый профиль — тоже 404: репетиторов назвать нечем (fail-closed). Взрослому
        // (политика null) ветка не выполняется — поведение ручки не меняется.
        // DenyAll доходит до этой строки сам (Г14: гейт отвечает за allow-list, а аватар —
        // читающая ручка, [ChildRequiresProfile] на ней нет намеренно) и отказывается здесь:
        // репетиторов назвать нечем. Тот же отказ выходит и гонкой двух чтений — профиль стал
        // невалидным между чтением гейта и этим (тот же случай, что у ChildStatusController).
        if (_childPolicy?.For(UserId) is { } child && (child.DenyAll || !IsChildTutor(child.Profile, UserId, id)))
            return NotFound();

        // W3-B1c (разрез §3.1 строка GET {id}/avatar; И-2): ключ чтения персоны — арендатор:
        // аватар проектной персоны лежит в пространстве владельца проекта.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        // Чтение картинки персоны остаётся за существующим путём (разрез 7c75c982): ручка
        // отдаёт файл из записи персоны и не смотрит на признаки наследования —
        // отображаемая картинка живёт в поле avatar ответа (PersonaDisplayResolver),
        // а потребитель решает по kind, какой запрос слать. Хранилище картинок
        // специальностей (волна 3) сюда не заходит: унаследованная картинка показывается
        // фронтом из своего каталога specialties.
        if (persona is null || persona.Avatar.Kind != PersonaAvatarKind.Image
            || string.IsNullOrEmpty(persona.Avatar.ImageFile))
            return NotFound();

        var full = SafePath.Join(_personas.AssetsDir, Path.Combine(id, persona.Avatar.ImageFile));
        if (!System.IO.File.Exists(full)) return NotFound();

        var step = ImageAssetHelper.AvatarThumbStep(size);
        if (step is null)
        {
            // Оригинал (большой вид): имя файла в URL (v) меняется при каждой смене аватара —
            // кэш браузера может быть долгим и immutable (тот же приём, что у картинки-иконки
            // проекта, ADR-009 §8)
            Response.Headers.CacheControl = "private, max-age=604800, immutable";
            return ImageAssetHelper.PhysicalFileByExt(full);
        }

        var thumb = await _avatarThumbs.GetOrGenerateAsync(persona, full, step.Value);
        if (thumb is null)
        {
            // Фолбэк на оригинал: миниатюра не получилась (гонка/сбой генерации) — отдаём
            // оригинал, но БЕЗ долгого кэша (no-cache), чтобы следующий запрос получил
            // миниатюру, а не держал оригинал на этом URL неделю (дефект: 1,5 МБ PNG с
            // immutable на size=64)
            Response.Headers.CacheControl = "no-cache";
            return ImageAssetHelper.PhysicalFileByExt(full);
        }

        // Миниатюра: имя стабильно до смены аватара — кэш долгий и immutable
        Response.Headers.CacheControl = "private, max-age=604800, immutable";
        return ImageAssetHelper.PhysicalFileByExt(thumb);
    }

    // Репетитор ребёнка (KM-T1e, разрез §4 №3): закреплённая персона профиля (чат правил) или
    // руководитель проекта-предмета ребёнка — и включённого, и выключенного предмета (Б17c: поля
    // предмета сняты, репетитор живёт в проекте). Нечитаемый профиль (null) — не репетитор никого
    // (fail-closed). Сравнение id — Ordinal: это GUID.
    private bool IsChildTutor(ChildProfile? profile, string childId, string id) =>
        profile is not null &&
        (string.Equals(profile.TutorPersonaId, id, StringComparison.Ordinal)
         || _projects.GetByOwner(childId).Any(p => ProjectCapabilities.IsChildSubject(p)
             && string.Equals(p.DefaultPersonaId, id, StringComparison.Ordinal)));

    // Оригинал загруженного аватара (для перекропа). access_token в query — как GET avatar.
    // v в URL — имя файла оригинала: меняется при повторной загрузке, кэш — как у аватара.
    [HttpGet("{id}/avatar/original")]
    [ProjectScope(From = ScopeSource.Persona)]
    public IActionResult AvatarOriginal(string id)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/avatar/original; И-2): ключ чтения персоны — арендатор
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null || string.IsNullOrEmpty(persona.Avatar.OriginalFile))
            return NotFound();

        var full = SafePath.Join(_personas.AssetsDir, Path.Combine(id, persona.Avatar.OriginalFile));
        if (!System.IO.File.Exists(full)) return NotFound();

        Response.Headers.CacheControl = "private, max-age=604800, immutable";
        return ImageAssetHelper.PhysicalFileByExt(full);
    }

    // Загрузка своего аватара: оригинал + кропнутый квадрат + параметры кропа (JSON).
    // Валидация: заявленный ContentType из белого списка И настоящие magic bytes;
    // расширение файла — по фактическому типу, а не по имени от клиента.
    [HttpPost("{id}/avatar/upload")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    [RequestSizeLimit(15_000_000)]
    public async Task<ActionResult<Persona>> UploadAvatar(string id,
        [FromForm] IFormFile? original, [FromForm] IFormFile? cropped, [FromForm] string? crop)
    {
        // W3-B3b (разрез §3.1 строка «POST {id}/avatar/upload»; И-2): ключ — арендатор: файлы аватара
        // проектной персоны лежат в папке ассетов владельца её проекта.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        if (original is null || cropped is null)
            return BadRequest(new { error = "Нужны файлы original и cropped" });

        var originalCheck = await ImageAssetHelper.ValidateImageAsync(original);
        if (originalCheck.Error is not null) return BadRequest(new { error = originalCheck.Error });
        var croppedCheck = await ImageAssetHelper.ValidateImageAsync(cropped);
        if (croppedCheck.Error is not null) return BadRequest(new { error = croppedCheck.Error });

        var cropState = ImageAssetHelper.ParseCrop(crop);

        var dir = SafePath.Join(_personas.AssetsDir, id);
        Directory.CreateDirectory(dir);
        var originalName = $"original-{Guid.NewGuid():N}{originalCheck.Ext}";
        var imageName = $"avatar-{Guid.NewGuid():N}{croppedCheck.Ext}";
        await ImageAssetHelper.SaveFormFileAsync(original, SafePath.Join(dir, originalName));
        await ImageAssetHelper.SaveFormFileAsync(cropped, SafePath.Join(dir, imageName));

        var updated = _personas.SetAvatarUploaded(id, scope.TenantOwnerId, imageName, originalName, cropState);
        await Broadcast(updated, "updated", id);
        return Ok(Displayed(updated));
    }

    // Перекроп сохранённого оригинала: новая кропнутая картинка + параметры.
    [HttpPost("{id}/avatar/recrop")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    [RequestSizeLimit(5_000_000)]
    public async Task<ActionResult<Persona>> RecropAvatar(string id,
        [FromForm] IFormFile? cropped, [FromForm] string? crop)
    {
        // W3-B3b (разрез §3.1 строка «POST {id}/avatar/recrop»; И-2): ключ — арендатор.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        if (string.IsNullOrEmpty(persona.Avatar.OriginalFile))
            return BadRequest(new { error = "У персоны нет оригинала для перекропа" });
        if (cropped is null) return BadRequest(new { error = "Нужен файл cropped" });

        var croppedCheck = await ImageAssetHelper.ValidateImageAsync(cropped);
        if (croppedCheck.Error is not null) return BadRequest(new { error = croppedCheck.Error });

        var dir = SafePath.Join(_personas.AssetsDir, id);
        Directory.CreateDirectory(dir);
        var imageName = $"avatar-{Guid.NewGuid():N}{croppedCheck.Ext}";
        await ImageAssetHelper.SaveFormFileAsync(cropped, SafePath.Join(dir, imageName));

        var updated = _personas.SetAvatarRecropped(id, scope.TenantOwnerId, imageName, ImageAssetHelper.ParseCrop(crop));
        await Broadcast(updated, "updated", id);
        return Ok(Displayed(updated));
    }

    // Кандидаты для кнопки «Подобрать под персону»: три обычных голоса и отдельно один
    // живой (LiveTTS) — его форма показывает с явной ценой. БЕЗ id: характер в момент подбора
    // живёт в форме и ещё не сохранён, а у новой персоны id попросту нет. Автоподбор при
    // создании сюда не ходит: он по-прежнему берёт только обычные голоса (PickVoiceAsync).
    //
    // Пустой список — честный ответ (200): подходящих нет или показанные исчерпали каталог;
    // мусор и сбой — 502 с текстом: человек нажал кнопку и ждёт реакции
    [HttpPost("ai/voice/candidates")]
    public async Task<ActionResult> AiVoiceCandidates([FromBody] AiVoiceCandidatesRequest req)
    {
        try
        {
            var pick = await _crud.PickVoiceCandidatesAsync(UserId, req.Persona, req.Exclude,
                HttpContext.RequestAborted);
            if (pick.Outcome == PersonasCrudService.VoicePickOutcome.Unrecognized)
            {
                _log.LogWarning("ai/voice/candidates: ответ не распознан; сырой ответ: {Raw}",
                    pick.Raw.Length > 600 ? pick.Raw[..600] + "…" : pick.Raw);
                return StatusCode(502, new { error = "Модель не выбрала голоса из списка — попробуйте ещё раз" });
            }
            return Ok(new
            {
                candidates = pick.Candidates.Select(c => new { voice = c.Voice, role = c.Role, why = c.Why }),
                live = pick.Live is { } l ? new { voice = l.Voice, role = l.Role, why = l.Why } : null,
                exhausted = pick.Exhausted,
            });
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !HttpContext.RequestAborted.IsCancellationRequested)
        {
            return StatusCode(502, new { error = $"Не удалось подобрать голоса: {ex.Message}" });
        }
    }

    // AI-помощь с характером персоны: сгенерировать с нуля или улучшить/дополнить существующий
    // (one-shot LLM). Возвращает структурированный контракт (P1) для подстановки в форму.
    [HttpPost("ai/character")]
    public async Task<ActionResult> AiCharacter([FromBody] AiCharacterRequest req)
    {
        var model = _oneShot.NormalizeModel(_config["Notes:AiModel"] ?? _config["Tasks:AiModel"] ?? "haiku");
        var prompt = BuildCharacterPrompt(req);
        try
        {
            var raw = await _cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaAiCharacter,
                prompt, model, UserId, jsonFormat: "json", ct: HttpContext.RequestAborted);
            var contract = PersonaManager.NormalizeContract(PersonaDraftService.ParseJsonObject<PersonaContract>(raw));
            if (contract is null)
            {
                _log.LogWarning("ai/character: контракт не распознан; сырой ответ: {Raw}",
                    raw.Length > 600 ? raw[..600] + "…" : raw);
                return StatusCode(502, new { error = "Модель не вернула корректный контракт — попробуйте ещё раз" });
            }
            return Ok(new { contract });
        }
        catch (Exception ex)
        {
            return StatusCode(502, new { error = $"Не удалось сгенерировать характер: {ex.Message}" });
        }
    }

    private static string BuildCharacterPrompt(AiCharacterRequest req)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Ты помогаешь описать характер и стиль общения персоны-ассистента. " +
                      "Составь структурированный контракт персоны — как она общается и действует.");
        if (!string.IsNullOrWhiteSpace(req.Role)) sb.AppendLine($"Роль персоны: {req.Role.Trim()}.");
        if (!string.IsNullOrWhiteSpace(req.Name)) sb.AppendLine($"Имя персоны: {req.Name.Trim()}.");
        if (!string.IsNullOrWhiteSpace(req.Description)) sb.AppendLine($"Кратко: {req.Description.Trim()}.");
        if (!string.IsNullOrWhiteSpace(req.Current))
        {
            // Current — либо legacy-текст характера, либо сериализованный контракт (JSON)
            sb.AppendLine($"\nТекущий характер (текст или JSON-контракт — переработай/улучши его):\n{req.Current.Trim()}");
        }
        if (!string.IsNullOrWhiteSpace(req.Instruction))
            sb.AppendLine($"\nПожелание пользователя: {req.Instruction.Trim()}");
        sb.AppendLine("\nВерни ТОЛЬКО JSON-объект (без пояснений и markdown) с полями:");
        sb.AppendLine("  character — характер и манера общения: обращение на «ты» («Ты …»), живо и конкретно, 2-4 предложения;");
        sb.AppendLine("  tone — тон одной короткой фразой (напр. «тепло и на равных», «сухо и по делу»);");
        sb.AppendLine("  mustDo — массив из 2-4 правил «что делать всегда», каждое — короткое предложение;");
        sb.AppendLine("  mustNot — массив из 2-4 правил «чего не делать никогда»;");
        sb.AppendLine("  outputFormat — требования к формату ответов, 1-2 предложения;");
        sb.AppendLine("  speechExamples — массив из 1-2 характерных реплик персоны от её лица.");
        sb.AppendLine("Всё по-русски. НЕ упоминай имя модели.");
        return sb.ToString();
    }

    // Быстрое создание персоны по одному промпту: LLM заполняет роль/имя/описание/характер/
    // приветствие/цвет, персона создаётся, фото-аватар генерируется автоматически (если настроен fal).
    // Возвращает созданную персону — фронт открывает её в редакторе для доводки.
    [HttpPost("ai/quick-create")]
    public async Task<ActionResult<Persona>> AiQuickCreate([FromBody] AiQuickCreateRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.Prompt))
            return BadRequest(new { error = "Опишите, кто это и чем будет заниматься" });

        var scope = req.Scope ?? PersonaScope.Global;
        // Проектная персона — по праву ConfigurePersonas (в обычном проекте — только владелец,
        // решение 12.11) на её проект и под ключом его владельца
        // (W3-B3a, разрез §3.1 «POST /ai/quick-create», И-2); глобальная/сферная — личное
        // пространство вызывающего, как раньше. Роль вызывающего и проект идут в авто-подбор
        // привязок ниже (доработка ревью aaf13fce): участнику подбор не пишет личных целей
        // владельца и mcp/плагин-целей.
        var tenant = UserId;
        var callerRole = ProjectRole.Owner;
        string? boundProjectId = null;
        if (PersonaZone.IsProjectScope(scope))
        {
            var (area, denied) = ProjectWriteArea(req.ProjectId);
            if (denied is not null) return denied;
            tenant = area!.TenantOwnerId;
            callerRole = area!.Role;
            boundProjectId = req.ProjectId;
        }

        // 1. Черновик всех полей одним one-shot вызовом (строгий JSON-объект).
        // LLM иногда отвечает без валидного JSON — логируем сырой ответ и повторяем один раз.
        // Ключ one-shot — тот же, что у всего создания (tenant): персона и её аватар/привязки
        // пойдут в пространство владельца проекта, поэтому и черновик оплачивает он.
        var model = _oneShot.NormalizeModel(_config["Notes:AiModel"] ?? _config["Tasks:AiModel"] ?? "haiku");
        DraftRaw? draft = null;
        for (var attempt = 1; attempt <= 2 && draft is null; attempt++)
        {
            string raw;
            try
            {
                raw = await _cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaQuickCreate,
                    _drafts.BuildDraftPrompt(req.Prompt), model, tenant, jsonFormat: "json",
                    ct: HttpContext.RequestAborted);
            }
            catch (Exception ex)
            {
                _log.LogWarning(ex, "quick-create: one-shot упал (попытка {Attempt})", attempt);
                if (attempt == 2)
                    return StatusCode(502, new { error = $"Не удалось сгенерировать черновик: {ex.Message}" });
                continue;
            }
            draft = _drafts.ParseDraft(raw);
            if (draft is null || string.IsNullOrWhiteSpace(draft.Name))
            {
                _log.LogWarning("quick-create: черновик не распознан (попытка {Attempt}); сырой ответ: {Raw}",
                    attempt, raw.Length > 600 ? raw[..600] + "…" : raw);
                draft = null;
            }
        }
        if (draft is null)
            return StatusCode(502, new { error = "Модель не вернула корректный черновик — попробуйте ещё раз" });

        // 2. Создаём персону с заполненными полями; характер — сразу контрактом (P1)
        var color = PersonasCrudService.ValidColor(draft.Color) ? draft.Color : "orange";
        var contract = new PersonaContract
        {
            Character = draft.Character,
            Tone = draft.Tone,
            MustDo = draft.MustDo,
            MustNot = draft.MustNot,
            OutputFormat = draft.OutputFormat,
            SpeechExamples = draft.SpeechExamples,
        };
        if (PersonaManager.ExceedsContractLimit(contract, null, 0, out var tooBig))
            return BadRequest(new { error = tooBig });
        var persona = _personas.Create(tenant, draft.Name!, draft.Role, draft.Description,
            systemPrompt: null, model: null, effort: null, scope, req.ProjectId,
            color, draft.Greeting, memoryEnabled: true, tools: null, contract: contract);

        // 3. Фото-аватар — автоматически (не критично: при сбое остаются инициалы).
        // Quick-create — действие человека из UI, инициатор траты — он (S-SPEND-8); ключ —
        // арендатор проекта персоны (W3-B3a), как у всей остальной записи этой ручки.
        persona = await _crud.TryAutoGenerateAvatarAsync(tenant, persona, draft.AvatarPrompt, SpendInitiators.Human);

        // 3.5. Проектной персоне — дефолтные привязки к данным проекта (файлы/заметки/знания)
        persona = _bindings.SeedProjectDefaults(tenant, persona);

        // 4. Авто-подбор привязок (по умолчанию включён) —
        // best-effort: сбой не роняет создание, персона остаётся без привязок
        if (req.AutoBindings != false)
            persona = await _crud.TryAutoBindAsync(tenant, persona,
                callerRole: callerRole, projectId: boundProjectId, ct: HttpContext.RequestAborted);

        await Broadcast(persona, "created", persona.Id);
        return Ok(Displayed(persona));
    }

    // AI-формирование команды: по промпту + контексту проекта (CLAUDE.md) LLM предлагает набор
    // персон (роль/имя/характер/специальность) для создания в команде проекта. Возвращает
    // черновики — фронт показывает их для одобрения, затем создаёт через обычный POST /api/personas.
    // Право и ключ — те же, что у создания проектной персоны (W3-B3a, разрез §3.1 «POST /ai/team»,
    // И-2): ConfigurePersonas на проект из тела, AiTeamAsync — под ключом его владельца (состав команды
    // строится по CLAUDE.md проекта и оплачивается тем же ключом).
    [HttpPost("ai/team")]
    public async Task<ActionResult> AiTeam([FromBody] AiTeamRequest req)
    {
        var (area, denied) = ProjectWriteArea(req.ProjectId);
        if (denied is not null) return denied;
        return await _crud.AiTeamAsync(area!.TenantOwnerId, req.ProjectId, req.Prompt ?? "",
            HttpContext.RequestAborted);
    }

    // --- Привязки персоны: источники знаний и правила (фича persona-bindings) ---
    // CRUD работает независимо от флага (данные безвредны и переживают выключение);
    // за флагом — только suggest/autoBindings и сам блок в промпте (PersonaBindingsService).

    [HttpGet("{id}/bindings")]
    [ProjectScope(From = ScopeSource.Persona)]
    public ActionResult Bindings(string id)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/bindings; И-2): ключ чтения персоны — арендатор:
        // участник видит привязки владельца, в том числе к личным целям (И-4: видеть, не менять).
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // A2 (разрез §2 «Типовые умения»): эффективный список — Skill-умения специальности
        // первыми, с признаком источника inherited=true (фронт A3b показывает их с пометкой
        // «от специальности» и кнопкой «Отключить»), затем свои привязки персоны.
        // Путь записи не меняется: в Persona.Bindings пишутся только свои.
        return Ok(_bindings.EffectiveBindings(scope.TenantOwnerId, persona)
            .Select(e => new
            {
                id = e.Binding.Id,
                type = e.Binding.Type,
                target = e.Binding.Target,
                path = e.Binding.Path,
                condition = e.Binding.Condition,
                mode = e.Binding.Mode,
                createdAt = e.Binding.CreatedAt,
                updatedAt = e.Binding.UpdatedAt,
                inherited = e.Inherited,
            }));
    }

    // Добавить одну привязку (мгновенное сохранение)
    [HttpPost("{id}/bindings")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<PersonaBinding>> AddBinding(string id, [FromBody] PersonaBindingRequest req)
    {
        // W3-B5a (разрез §3.1 строка «POST/PUT/DELETE {id}/bindings»; И-2, И-4): ключ — арендатор;
        // для не-владельца — сужение целей одним методом PersonaBindingsService (отказ по праву
        // решается до валидности цели — тот же порядок, что у [ProjectScope]).
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();

        var (binding, parseError) = PersonasCrudService.ParseBinding(req);
        if (binding is null) return BadRequest(new { error = parseError });
        if (_bindings.NonOwnerBindingEditDenied(scope.Role, persona.ProjectId, binding)
                is (int deniedStatus, string deniedError))
            return StatusCode(deniedStatus, new { error = deniedError });
        var err = await _bindings.ValidateAsync(scope.TenantOwnerId, binding, persona.Bindings, persona);
        if (err is not null) return BadRequest(new { error = err });

        // AppendBinding, не UpdateBindings поверх снимка: additive-запись строит список под
        // _saveLock из текущего значения — одновременные записи владельца и редактора
        // не перечёркивают друг друга (тест гонки).
        _personas.AppendBinding(id, scope.TenantOwnerId, binding);
        await Broadcast(persona, "updated", id);
        return Ok(binding);
    }

    // Полная замена набора привязок (PUT-семантика; дёргается MCP personas_bindings_set)
    [HttpPut("{id}/bindings")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<IReadOnlyList<PersonaBinding>>> SetBindings(string id,
        [FromBody] PersonaBindingsSetRequest req)
    {
        // W3-B5a доработка (хвост 1 возврата 5a794ef5): ключ — арендатора; сужение набора
        // для не-владельца — тем же NonOwnerBindingEditDenied внутри SetBindingsAsync:
        // личные привязки владельца не-владелец не удаляет и не подменяет (403), проектные — может.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Единая точка с http-тулсетом (personas_bindings_set): дословная копия тела здесь
        // уже однажды разошлась бы с сервисом — рассинхрон, ради устранения которого
        // PersonasCrudService и заводили
        return await _crud.SetBindingsAsync(scope.TenantOwnerId, id, req.Bindings,
            scope.Role, persona.ProjectId);
    }

    // Голос персоны в голосовом режиме. Пустое тело (или объект без единого заполненного
    // поля) снимает голос — персона возвращается к голосу инстанса.
    //
    // Здесь валидация СТРОГАЯ (400), в отличие от пути озвучки, где кривое значение молча
    // вырождается в дефолт: там на другом конце ухо человека посреди разговора, а тут —
    // форма, которой ошибку надо показать.
    // Валидация и запись — PersonasCrudService (та же копия правила у MCP personas_update)
    [HttpPut("{id}/voice")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<Persona>> SetVoice(string id, [FromBody] PersonaVoice? req)
    {
        // W3-B3b (разрез §3.1 строка «PUT {id}/voice»; И-2): ключ — арендатор.
        var scope = HttpContext.GetRequestScope();
        return await _crud.SetVoiceAsync(scope.TenantOwnerId, id, req);
    }

    // Изменить одну привязку
    [HttpPut("{id}/bindings/{bindingId}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<PersonaBinding>> UpdateBinding(string id, string bindingId,
        [FromBody] PersonaBindingRequest req)
    {
        // W3-B5a (та же строка §3.1; И-2, И-4): ключ — арендатор; сужение — тем же методом,
        // с существующей привязкой (личную цель владельца участник не меняет — 403).
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        var current = persona.Bindings?.FirstOrDefault(b => b.Id == bindingId);
        if (current is null) return NotFound(new { error = "Привязка не найдена" });

        var (parsed, parseError) = PersonasCrudService.ParseBinding(req);
        if (parsed is null) return BadRequest(new { error = parseError });

        // Валидируем копию с Id исходной привязки (сама себя дубликатом не считается)
        var candidate = new PersonaBinding
        {
            Id = current.Id,
            Type = parsed.Type,
            Target = parsed.Target,
            Path = parsed.Path,
            Condition = parsed.Condition,
            Mode = parsed.Mode,
            CreatedAt = current.CreatedAt,
        };
        if (_bindings.NonOwnerBindingEditDenied(scope.Role, persona.ProjectId, candidate, current)
                is (int deniedStatus, string deniedError))
            return StatusCode(deniedStatus, new { error = deniedError });
        var err = await _bindings.ValidateAsync(scope.TenantOwnerId, candidate, persona.Bindings, persona);
        if (err is not null) return BadRequest(new { error = err });

        // Правка под _saveLock в PersonaManager (доработка возврата 5a794ef5): поиск, мутация
        // и запись — атомарны относительно одновременного AppendBinding/RemoveBinding;
        // прежняя запись всего списка из снимка вызывающего теряла параллельную привязку.
        var updated = _personas.UpdateBinding(id, scope.TenantOwnerId, bindingId, b =>
        {
            b.Type = candidate.Type;
            b.Target = candidate.Target;
            b.Path = candidate.Path;
            b.Condition = candidate.Condition;
            b.Mode = candidate.Mode;
        });
        if (updated is null) return NotFound(new { error = "Привязка не найдена" });
        await Broadcast(persona, "updated", id);
        return Ok(updated);
    }

    [HttpDelete("{id}/bindings/{bindingId}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> DeleteBinding(string id, string bindingId)
    {
        // W3-B5a (та же строка §3.1; И-2, И-4): ключ — арендатор; существующую привязку
        // владельца к личной цели не-владелец не удаляет (403, тот же метод).
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        var current = persona.Bindings?.FirstOrDefault(b => b.Id == bindingId);
        if (current is null) return NotFound(new { error = "Привязка не найдена" });
        if (_bindings.NonOwnerBindingEditDenied(scope.Role, persona.ProjectId, current, current)
                is (int deniedStatus, string deniedError))
            return StatusCode(deniedStatus, new { error = deniedError });
        // Удаление под _saveLock в PersonaManager (та же доработка): список строится из
        // текущего значения, а не из снимка — одновременный POST не затирается.
        if (!_personas.RemoveBinding(id, scope.TenantOwnerId, bindingId))
            return NotFound(new { error = "Привязка не найдена" });
        await Broadcast(persona, "updated", id);
        return NoContent();
    }

    // --- Автоматизации персоны (событийно-управляемая проактивность): правила «триггер → действие» ---

    [HttpGet("{id}/automation")]
    [ProjectScope(From = ScopeSource.Persona)]
    public ActionResult<IReadOnlyList<PersonaAutomationRule>> Automation(string id)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/automation, только чтение; И-2): ключ чтения — арендатор;
        // write-пути автоматики (ConfigurePersonas) остаются W3-B1d.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        return Ok(persona.AutomationRules ?? []);
    }

    // Добавить правило (мгновенное сохранение)
    [HttpPost("{id}/automation")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<PersonaAutomationRule>> AddAutomationRule(string id,
        [FromBody] AutomationRuleRequest req)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/automation»; И-2): ключ чтения персоны и записи
        // правил — арендатор. Право (ConfigurePersonas) из фильтра в обычном проекте допускает
        // только владельца: для него
        // ключ совпадает с вызывающим, но берут его из резолва атрибута, а не из UserId.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, ADR-041 ред. 7, решение 73): двери правил автоматики для персоны
        // проекта-предмета закрыты — проактивный ход репетитора шёл бы вне детского чата и
        // нарушил бы его окна, лимиты и приватность. Отказ до всякой работы с правилом.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не ставят правила автоматики: его проактивный ход шёл бы вне детского чата"));
        // Валидация projectId в triggerArgs
        var error = ValidateTriggerProjectId(persona, req);
        if (error is not null) return BadRequest(new { error });
        var rule = ParseRule(req);
        // Идемпотентность: повторный вызов с теми же параметрами (ретрай MCP-инструмента,
        // автопродолжение цикла, повтор хода после сбоя) не плодит дубль — если правило с той
        // же сигнатурой уже есть, возвращаем существующее вместо создания второго.
        var dup = persona.AutomationRules?.FirstOrDefault(r => AutomationSignature(r) == AutomationSignature(rule));
        if (dup is not null) return Ok(dup);
        var list = new List<PersonaAutomationRule>(persona.AutomationRules ?? []) { rule };
        _personas.UpdateRules(id, scope.TenantOwnerId, list);
        await Broadcast(persona, "updated", id);
        return Ok(rule);
    }

    // Сигнатура правила для дедупа: тип и аргументы триггера, тяжесть и инструкция действия, имя.
    // Полное совпадение = дубль (защита от повторных POST при ретраях/сбоях хода).
    private static string AutomationSignature(PersonaAutomationRule r) =>
        string.Join("",
            r.Trigger.Type,
            JsonSerializer.Serialize(r.Trigger.Args),
            r.Action.Weight,
            r.Action.Instruction?.Trim() ?? "",
            r.Name.Trim());

    // Валидация projectId в triggerArgs: для File/GitCommit-триггера нужна
    // Project/ProjectPath-привязка, для остальных — любая.
    // Возвращает null при успехе или текст ошибки для 400.
    private string? ValidateTriggerProjectId(Persona persona, AutomationRuleRequest req, PersonaAutomationRule? current = null)
    {
        var triggerArgs = req.TriggerArgs ?? current?.Trigger.Args;
        if (triggerArgs is null) return null;
        var projectId = triggerArgs.TryGetValue("projectId", out var el) ? el.GetString() : null;
        if (string.IsNullOrWhiteSpace(projectId)) return null;

        var triggerType = req.TriggerType ?? current?.Trigger.Type;
        var isFileTrigger = triggerType is AutomationTriggerType.File or AutomationTriggerType.GitCommit;

        if (isFileTrigger)
        {
            if (!_bindings.HasFileBindingToProject(persona, projectId))
                return $"Для триггера {triggerType} с projectId нужна привязка Project или ProjectPath к проекту «{_projects.GetById(projectId)?.Name ?? projectId}»";
        }
        else
        {
            if (!_bindings.HasAnyBindingToProject(persona, projectId))
                return $"Для правила с projectId нужна привязка Project, ProjectPath или ProjectTasks к проекту «{_projects.GetById(projectId)?.Name ?? projectId}»";
        }
        return null;
    }

    // Полная замена набора правил (PUT-семантика)
    [HttpPut("{id}/automation")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<IReadOnlyList<PersonaAutomationRule>>> SetAutomationRules(string id,
        [FromBody] AutomationRulesSetRequest req)
    {
        // W3-B1d (разрез §3.1 строка «PUT {id}/automation»; И-2): та же ключевая замена, что в AddAutomationRule
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, решение 73): та же граница, что у AddAutomationRule: замена набора правил
        // — это их создание, репетитору предмета она закрыта.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не ставят правила автоматики: его проактивный ход шёл бы вне детского чата"));
        var list = (req.Rules ?? []).Select(r => ParseRule(r)).ToList();
        var updated = _personas.UpdateRules(id, scope.TenantOwnerId, list);
        await Broadcast(updated, "updated", id);
        return Ok(updated.AutomationRules ?? []);
    }

    // Изменить одно правило (partial-merge: null-поля наследуются от текущего)
    [HttpPut("{id}/automation/{ruleId}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<PersonaAutomationRule>> UpdateAutomationRule(string id, string ruleId,
        [FromBody] AutomationRuleRequest req)
    {
        // W3-B1d (разрез §3.1 строка «PUT {id}/automation/{ruleId}»; И-2): ключ — арендатор
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, решение 73): правка и включение правила (Enabled в теле) — та же граница.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не правят и не включают правила автоматики: его проактивный ход шёл бы вне детского чата"));
        var current = persona.AutomationRules?.FirstOrDefault(r => r.Id == ruleId);
        if (current is null) return NotFound(new { error = "Правило не найдено" });

        // Валидация projectId — учитываем как новые, так и текущие параметры
        var error = ValidateTriggerProjectId(persona, req, current);
        if (error is not null) return BadRequest(new { error });

        var merged = ParseRule(req, current);
        var list = (persona.AutomationRules ?? []).Select(r => r.Id == ruleId ? merged : r).ToList();
        _personas.UpdateRules(id, scope.TenantOwnerId, list);
        await Broadcast(persona, "updated", id);
        return Ok(merged);
    }

    [HttpDelete("{id}/automation/{ruleId}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> DeleteAutomationRule(string id, string ruleId)
    {
        // W3-B1d (разрез §3.1 строка «DELETE {id}/automation/{ruleId}»; И-2): ключ — арендатор
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, решение 73): снято и удаление правила — правил у репетитора быть не должно.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не ставят правила автоматики: его проактивный ход шёл бы вне детского чата"));
        var list = persona.AutomationRules?.Where(r => r.Id != ruleId).ToList();
        if (list is null || list.Count == (persona.AutomationRules?.Count ?? 0))
            return NotFound(new { error = "Правило не найдено" });
        _personas.UpdateRules(id, scope.TenantOwnerId, list);
        await Broadcast(persona, "updated", id);
        return NoContent();
    }

    // Ручной прогон правила (UX «Проверить»): синтетическое событие, байпас троттлинга.
    [HttpPost("{id}/automation/{ruleId}/test")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> TestAutomationRule(string id, string ruleId)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/automation/{ruleId}/test»; И-2): ключ — арендатор:
        // TestAsync ищет правило по GetByOwner(ownerId) — параметр сервиса именован ownerId,
        // ключ ему дают из резолва, а не из UserId.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, решение 73): ручной прогон правила — тот же проактивный ход вне детского
        // чата, отказан так же.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не ставят правила автоматики: его проактивный ход шёл бы вне детского чата"));
        if (persona.AutomationRules?.Any(r => r.Id == ruleId) != true) return NotFound();
        _ = _automation.TestAsync(scope.TenantOwnerId, id, ruleId);   // в фон — ход может быть долгим
        return Accepted();
    }

    // AI-подбор правил автоматизации под роль персоны: возвращает кандидатов, НЕ сохраняет
    [HttpPost("{id}/automation/suggest")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult> SuggestAutomation(string id)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/automation/suggest»; И-2): ключ чтения персоны — арендатор
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, решение 73): подбор кандидатов — тоже дверь правил: отказ до обращения к модели.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не подбирают правила автоматики: его проактивный ход шёл бы вне детского чата"));

        try
        {
            var candidates = await SuggestAutomationRulesAsync(persona);
            return Ok(new { candidates });
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "suggest automation для персоны {Persona}", id);
            return StatusCode(502, new { error = $"Не удалось подобрать правила: {ex.Message}" });
        }
    }

    // Генерация правил автоматизации под свободный запрос пользователя: тот же конвейер, что и
    // подбор под роль, но главный ориентир — текст пользователя. Возвращает кандидатов, НЕ сохраняет.
    [HttpPost("{id}/automation/generate")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult> GenerateAutomation(string id, [FromBody] GenerateAutomationRequest req)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/automation/generate»; И-2): та же ключевая замена, что в suggest
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        // Б16c (И10, решение 73): генерация под запрос пользователя — та же дверь правил.
        if (ChildSubjectProjectOf(persona) is not null)
            return Conflict(ChildSubjectRefusal(
                "Репетитору предмета не генерируют правила автоматики: его проактивный ход шёл бы вне детского чата"));
        if (string.IsNullOrWhiteSpace(req.Prompt))
            return BadRequest(new { error = "Опишите, что должна отслеживать персона" });

        try
        {
            var candidates = await SuggestAutomationRulesAsync(persona, req.Prompt.Trim());
            return Ok(new { candidates });
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "generate automation для персоны {Persona}", id);
            return StatusCode(502, new { error = $"Не удалось создать правило: {ex.Message}" });
        }
    }

    // Подбор кандидатов-правил: каталог целей владельца + профиль персоны → one-shot LLM
    // (строгий JSON-массив, ретрай как в suggest bindings), невалидные кандидаты отбрасываются.
    // userPrompt задан — генерация под свободный запрос пользователя, иначе подбор под роль.
    private async Task<List<PersonaAutomationRule>> SuggestAutomationRulesAsync(Persona persona, string? userPrompt = null)
    {
        var prompt = BuildAutomationSuggestPrompt(persona, userPrompt);
        var model = _oneShot.NormalizeModel(_config["Notes:AiModel"] ?? _config["Tasks:AiModel"] ?? "haiku");

        List<SuggestRuleRaw>? raws = null;
        for (var attempt = 1; attempt <= 2 && raws is null; attempt++)
        {
            var raw = await _cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaAutomationSuggest,
                prompt, model, UserId, jsonFormat: "json", ct: HttpContext.RequestAborted);
            raws = ParseSuggestRuleArray(raw);
            if (raws is null)
                _log.LogWarning("suggest automation: ответ не распознан (попытка {Attempt}); сырой ответ: {Raw}",
                    attempt, raw.Length > 600 ? raw[..600] + "…" : raw);
        }
        if (raws is null) return [];

        var result = new List<PersonaAutomationRule>();
        foreach (var r in raws.Take(4))
        {
            if (!Enum.TryParse<AutomationTriggerType>(r.TriggerType, true, out var triggerType)) continue;
            if (!ValidateTriggerArgs(triggerType, r.TriggerArgs, out var normalizedArgs)) continue;
            if (!Enum.TryParse<AutomationActionWeight>(r.ActionWeight, true, out var weight))
                weight = AutomationActionWeight.Gate;

            result.Add(new PersonaAutomationRule
            {
                Name = string.IsNullOrWhiteSpace(r.Name) ? "Правило" : r.Name.Trim(),
                Trigger = new AutomationTrigger { Type = triggerType, Args = normalizedArgs },
                Condition = string.IsNullOrWhiteSpace(r.ConditionOnlyIf)
                    ? null
                    : new AutomationCondition { OnlyIf = r.ConditionOnlyIf.Trim() },
                Action = new AutomationAction
                {
                    Weight = weight,
                    Instruction = r.ActionInstruction?.Trim() ?? "",
                    RememberInHistory = r.RememberInHistory ?? false,
                    ExpiresAfterMinutes = 1440,
                },
            });
        }
        return result;
    }

    private string BuildAutomationSuggestPrompt(Persona persona, string? userPrompt = null)
    {
        var hasUserPrompt = !string.IsNullOrWhiteSpace(userPrompt);
        var sb = new System.Text.StringBuilder();
        sb.AppendLine(hasUserPrompt
            ? "Составь AI-персоне правило(а) автоматизации («когда X — делай Y») по запросу пользователя. " +
              "Правило — событийный триггер + действие персоны при срабатывании."
            : "Подбери AI-персоне правила автоматизации («когда X — делай Y») под её роль. " +
              "Правило — событийный триггер + действие персоны при срабатывании.");
        sb.AppendLine($"\nПерсона: {persona.Role ?? "без роли"} ({persona.Name}).");
        if (!string.IsNullOrWhiteSpace(persona.Description))
            sb.AppendLine($"Кто это: {persona.Description.Trim()}");
        // Характер: у персон с контрактом (P1) источник правды — Contract.Character,
        // SystemPrompt — legacy-фолбэк
        var personaCharacter = persona.Contract?.Character ?? persona.SystemPrompt;
        if (!string.IsNullOrWhiteSpace(personaCharacter))
        {
            var character = personaCharacter.Trim();
            if (character.Length > 800) character = character[..800] + "…";
            sb.AppendLine($"Характер: {character}");
        }

        if (hasUserPrompt)
            sb.AppendLine($"\nЗапрос пользователя (главный ориентир — построй правило(а) под него): {userPrompt!.Trim()}");

        var existingRules = persona.AutomationRules ?? [];
        if (existingRules.Count > 0)
        {
            sb.AppendLine("\nУже есть правила (не дублируй их по смыслу):");
            foreach (var r in existingRules)
                sb.AppendLine($"- «{r.Name}» — {r.Trigger.Type}{(r.Enabled ? "" : " (выкл)")}");
        }
        else
        {
            sb.AppendLine("\nПравил ещё нет.");
        }

        sb.AppendLine("\nКаталог целей:");
        var projects = _projects.GetByOwner(UserId);
        if (projects.Count > 0)
        {
            sb.AppendLine("Проекты (для триггеров file/gitCommit/taskStatus, projectId = id):");
            foreach (var p in projects.Take(20)) sb.AppendLine($"- {p.Id} — {p.Name}");
        }
        var sources = _notes?.GetSources(UserId) ?? [];
        if (sources.Count > 0)
        {
            sb.AppendLine("Источники заметок (для триггера note, source = key):");
            foreach (var s in sources.Take(20)) sb.AppendLine($"- {s.Key} — {s.Label}");
        }
        sb.AppendLine($"Персона (для триггера mention — детект по @{persona.Handle}, доп. данных не нужно): handle = {persona.Handle}");

        sb.AppendLine("\nСхема triggerArgs по типам триггера (строго соблюдай ключи):");
        sb.AppendLine("- timer: {\"schedule\":{\"type\":\"daily|weekdays|weekly|interval\",\"time\":\"HH:mm\"," +
                      "\"weekdays\":[1..7, ISO пн=1],\"intervalMinutes\":число}}");
        sb.AppendLine("- file: {\"projectId\":\"id проекта\",\"glob\":\"**/*.ts\" (по умолчанию \"**/*\")," +
                      "\"kinds\":[\"created\",\"changed\"]}");
        sb.AppendLine("- note: {\"source\":\"personal|id источника\",\"tags\":[\"#тег\"] (опц.),\"section\":\"папка\" (опц.)}");
        sb.AppendLine("- gitCommit: {\"projectId\":\"id проекта\"}");
        sb.AppendLine("- taskStatus: {\"projectId\":\"id проекта\" (опц.),\"from\":\"Todo|InProgress|Done\" (опц.)," +
                      "\"to\":\"Todo|InProgress|Done\" (опц.)}");
        sb.AppendLine("- mention: {} (пусто)");

        sb.AppendLine("\nВерни ТОЛЬКО JSON-массив (без пояснений и markdown) из НЕ БОЛЕЕ 4 объектов:");
        sb.AppendLine("[{\"name\":\"короткое имя правила по-русски\",\"triggerType\":\"timer|file|note|gitCommit|taskStatus|mention\"," +
                      "\"triggerArgs\":{...по схеме своего типа...},\"conditionOnlyIf\":\"доп. условие реакции (опционально) или null\"," +
                      "\"actionWeight\":\"gate|work\",\"actionInstruction\":\"что делать персоне при срабатывании, 1-3 предложения по-русски\"," +
                      "\"rememberInHistory\":false}]");
        sb.AppendLine(hasUserPrompt
            ? "Построй правило(а) под запрос пользователя, опираясь на доступные типы триггеров и цели; " +
              "если запрос не укладывается ни в один триггер — верни []."
            : "Бери только правила, реально полезные роли и доступным проектам/источникам; если подходящих нет — верни [].");
        return sb.ToString();
    }

    // Парс JSON-массива из ответа модели (устойчиво к преамбуле/markdown-fence) — та же логика,
    // что ParseSuggestArray у bindings, но своя DTO-схема (generic-хелпер не выносим ради простоты)
    private static List<SuggestRuleRaw>? ParseSuggestRuleArray(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var start = raw.IndexOf('[');
        if (start < 0) return null;
        int depth = 0; bool inStr = false, esc = false;
        for (var i = start; i < raw.Length; i++)
        {
            var c = raw[i];
            if (inStr)
            {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') inStr = false;
                continue;
            }
            if (c == '"') inStr = true;
            else if (c == '[') depth++;
            else if (c == ']' && --depth == 0)
            {
                try
                {
                    return System.Text.Json.JsonSerializer.Deserialize<List<SuggestRuleRaw>>(raw[start..(i + 1)],
                        new System.Text.Json.JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                }
                catch (System.Text.Json.JsonException) { return null; }
            }
        }
        return null;
    }

    private sealed record SuggestRuleRaw(string? Name, string? TriggerType, Dictionary<string, JsonElement>? TriggerArgs,
        string? ConditionOnlyIf, string? ActionWeight, string? ActionInstruction, bool? RememberInHistory);

    // Валидация triggerArgs кандидата по типу триггера — та же логика, что должна проходить
    // при ручном создании правила, но невалидный кандидат целиком отбрасывается (continue),
    // а не 400: подбор best-effort, часть предложений может не подойти.
    private bool ValidateTriggerArgs(AutomationTriggerType type, Dictionary<string, JsonElement>? args,
        out Dictionary<string, JsonElement>? normalized)
    {
        normalized = args;
        IReadOnlyDictionary<string, JsonElement> dict = args ?? new Dictionary<string, JsonElement>();
        switch (type)
        {
            case AutomationTriggerType.Timer:
                {
                    var sched = TimerTriggerSource.ParseSchedule(dict);
                    if (sched is null || sched.Type is not ("daily" or "weekdays" or "weekly" or "interval"))
                        return false;
                    return sched.Type == "interval" ? sched.IntervalMinutes is > 0 : sched.Time is not null;
                }
            case AutomationTriggerType.File:
            case AutomationTriggerType.GitCommit:
            case AutomationTriggerType.TaskStatus:
                {
                    // Пустой projectId допустим: File/GitCommit — режим «папка без проекта»
                    // (args.folder, глобальный агент; traversal-guard на рантайме в AutomationRootResolver),
                    // TaskStatus — «любой проект». Заданный projectId обязан принадлежать владельцу.
                    var projectId = dict.GetString("projectId");
                    if (string.IsNullOrWhiteSpace(projectId)) return true;
                    var project = _projects.GetById(projectId);
                    return project is not null && project.OwnerId == UserId;
                }
            case AutomationTriggerType.Note:
                {
                    var source = dict.GetString("source");
                    if (string.IsNullOrWhiteSpace(source)) return false;
                    if (source == "personal") return true;
                    return _notes?.GetSources(UserId)?.Any(s => s.Key == source) ?? false;
                }
            case AutomationTriggerType.Mention:
                return true;
            default:
                return false;
        }
    }

    // Маппинг DTO → модель правила. existing передаётся при обновлении — Id/CreatedAt и
    // null-поля (Args/Condition/Weight/…) наследуются от текущего правила.
    private static PersonaAutomationRule ParseRule(AutomationRuleRequest req, PersonaAutomationRule? existing = null)
    {
        var cond = new AutomationCondition
        {
            OnlyIf = req.ConditionOnlyIf,
            QuietFrom = req.QuietFrom,
            QuietTo = req.QuietTo,
            MinIntervalMinutes = req.MinIntervalMinutes,
        };
        return new PersonaAutomationRule
        {
            Id = existing?.Id ?? Guid.NewGuid().ToString(),
            CreatedAt = existing?.CreatedAt ?? DateTime.UtcNow,
            Enabled = req.Enabled ?? existing?.Enabled ?? true,
            Name = string.IsNullOrWhiteSpace(req.Name) ? (existing?.Name ?? "Правило") : req.Name.Trim(),
            Trigger = new AutomationTrigger
            {
                Type = req.TriggerType ?? existing?.Trigger.Type ?? AutomationTriggerType.Timer,
                Args = req.TriggerArgs ?? existing?.Trigger.Args,
            },
            Condition = cond.IsEmpty ? null : cond,
            Action = new AutomationAction
            {
                Weight = req.ActionWeight ?? existing?.Action.Weight ?? AutomationActionWeight.Gate,
                Instruction = req.ActionInstruction ?? existing?.Action.Instruction ?? "",
                RememberInHistory = req.RememberInHistory ?? existing?.Action.RememberInHistory ?? false,
                // -1 (не передано) — унаследовать текущее значение / дефолт 1440 при создании;
                // null — явный выбор «бессрочно»; N>0 — TTL в минутах
                ExpiresAfterMinutes = req.ActionExpiresAfterMinutes == -1
                    ? existing?.Action.ExpiresAfterMinutes ?? 1440
                    : req.ActionExpiresAfterMinutes,
            },
            UpdatedAt = DateTime.UtcNow,
        };
    }

    // Каталог возможных целей привязки для пикера фронта: type = project | knowledge |
    // notes | tool | skill; для notes с ?source= — папки внутри источника; для узкого пикера
    // ProjectPersonas — personasInProject?source={projectId} (персоны команды проекта).
    // W3-B5b (разрез §3.1 строка «GET /binding-targets»; И-2, И-4): с ?personaId= каталог
    // строится для этой персоны и под её ключом-арендатором (для своей персоны или без
    // personaId — вызывающий сам, как раньше). Чужая проектная персона (вызывающий — участник
    // её проекта) — только цели этого проекта: каждый элемент каталога проходит тот же
    // NonOwnerBindingEditDenied, что запись привязки (И-4): личные цели владельца и mcp/плагин-
    // цели в выдачу редактору не попадают. Чужая глобальная/сферная персона или посторонний —
    // 404 (И-3, существование не раскрываем).
    [HttpGet("binding-targets")]
    public async Task<ActionResult> BindingTargets([FromQuery] string? type, [FromQuery] string? source,
        [FromQuery] string? personaId)
    {
        // Цель каталога — через единую точку резолва (ResolvePersona, И-1): проектная персона
        // резолвится к арендатору её проекта, чужие глобальная/сферная — не видны вовсе.
        RequestScope? scope = null;
        Persona? targetPersona = null;
        if (!string.IsNullOrWhiteSpace(personaId))
        {
            scope = _access?.ResolvePersona(UserId, personaId, ProjectRight.Read);
            if (scope is null) return NotFound();
            targetPersona = _personas.Get(personaId, scope.TenantOwnerId);
            if (targetPersona is null) return NotFound();
        }
        // Ключ каталога — арендатор: для своей персоны или без personaId он совпадает с вызывающим.
        var tenant = scope?.TenantOwnerId ?? UserId;
        // Сужение — только не-владельцу чужой персоны; владелец своей — без сужения (И-4).
        var narrow = scope is not null && scope.Role != ProjectRole.Owner;
        // Допустимость цели каталога — тот же метод И-4, что у записи привязки: проба никуда
        // не пишется, она только решает, отдавать ли элемент.
        bool TargetAllowed(PersonaBindingType probeType, string probeTarget) =>
            !narrow || _bindings.NonOwnerBindingEditDenied(scope!.Role, targetPersona!.ProjectId,
                new PersonaBinding { Type = probeType, Target = probeTarget }) is null;

        switch (type?.Trim().ToLowerInvariant())
        {
            case "project":
                return Ok(_projects.GetByOwner(tenant)
                    .Where(p => TargetAllowed(PersonaBindingType.Project, p.Id))
                    .Select(p => new { id = p.Id, label = p.Name, hint = p.RootPath, meta = (string?)null }));

            case "personasinproject" when !string.IsNullOrWhiteSpace(source):
                // Второй уровень пикера ProjectPersonas: команда конкретного (чужого) проекта —
                // сужение привязки до одной персоны вместо всей команды. Не-владельцу — только
                // команда ЭТОГО проекта (цель ProjectPersonas = этот projectId, И-4).
                return Ok(_personas.GetByOwner(tenant)
                    .Where(p => PersonaZone.IsProjectTeam(p, source))
                    .Where(p => TargetAllowed(PersonaBindingType.ProjectPersonas, source))
                    .Select(p => new { id = p.Id, label = PersonaManager.PersonaLabel(p), hint = p.Description, meta = source }));

            case "knowledge":
                // Все базы знаний Dify, доступные пользователю (его проекты/заметки + датасеты
                // без префикса-владельца или с его префиксом); чужие пользователи скрыты.
                // Не-владельцу чужой персоны — только датасет этого проекта (тот же метод).
                return Ok((await _bindings.KnowledgeTargetsAsync(tenant))
                    .Where(d => TargetAllowed(PersonaBindingType.Knowledge, d.Id))
                    .Select(d => new
                    {
                        id = d.Id,
                        label = d.Label,
                        hint = d.ProjectId is null ? "База знаний" : "База знаний проекта",
                        meta = d.ProjectId,
                    }));

            case "notes" when !string.IsNullOrWhiteSpace(source):
                {
                    // Папки источника — из путей его заметок (все промежуточные уровни).
                    // Не-владельцу чужой персоны папки отдаются только для источника ЭТОГО
                    // проекта: чужой источник (личный vault, другой проект) закрыт целиком.
                    if (!TargetAllowed(PersonaBindingType.Notes, source)) return Ok(new object[0]);
                    var folders = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var s in _notes?.GetSummaries(tenant, source, null) ?? [])
                    {
                        var dir = System.IO.Path.GetDirectoryName(s.Path)?.Replace('\\', '/');
                        while (!string.IsNullOrEmpty(dir))
                        {
                            folders.Add(dir);
                            dir = System.IO.Path.GetDirectoryName(dir)?.Replace('\\', '/');
                        }
                    }
                    return Ok(folders.Select(f => new { id = f, label = f, hint = (string?)null, meta = source }));
                }

            case "notes":
                return Ok((_notes?.GetSources(tenant) ?? [])
                    .Where(s => TargetAllowed(PersonaBindingType.Notes, s.Key))
                    .Select(s => new { id = s.Key, label = s.Label, hint = (string?)null, meta = (string?)null }));

            case "tool":
                {
                    // Каталог владельца персоны (не-владельцу чужой персоны — без mcp:*: это
                    // право ConfigurePersonas, тот же метод И-4): статические ключи плюс серверы
                    // личного MCP-реестра арендатора.
                    return Ok(_bindings.ToolCatalogFor(tenant)
                        .Where(kv => TargetAllowed(PersonaBindingType.Tool, kv.Key))
                        .Select(kv =>
                        {
                            if (targetPersona is null)
                                return (object)new { id = kv.Key, label = kv.Value.Label, hint = kv.Value.Hint, meta = (string?)null };
                            var (enabled, origin) = _bindings.GetToolDefaultState(tenant, targetPersona, kv.Key);
                            return (object)new
                            {
                                id = kv.Key,
                                label = kv.Value.Label,
                                hint = kv.Value.Hint,
                                meta = (string?)null,
                                defaultEnabled = enabled,
                                defaultOrigin = origin,
                            };
                        }));
                }

            case "skill":
                // Глобальные скиллы — общая цель (без «plugin:»); плагин-цели владельца
                // не-владельцу закрыты (право ConfigurePersonas) — здесь их и так нет.
                return Ok(_skills.GetGlobalSkills()
                    .Where(s => TargetAllowed(PersonaBindingType.Skill, s.Name))
                    .Select(s => new { id = s.Name, label = s.Name, hint = s.Description, meta = (string?)null }));

            default:
                return BadRequest(new { error = "Укажите type: project | knowledge | notes | tool | skill" });
        }
    }

    // Семантический поиск по привязанной базе знаний Dify (по id датасета). Зовётся
    // MCP-инструментом personas-server, когда персона по условию привязки решает
    // подгрузить знания. Датасет должен быть доступен владельцу (правило префикса).
    [HttpPost("knowledge-search")]
    public async Task<ActionResult> KnowledgeSearch([FromBody] KnowledgeSearchRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.DatasetId) || string.IsNullOrWhiteSpace(req.Query))
            return BadRequest(new { error = "Нужны datasetId и query" });
        if (!_knowledge.IsConfigured)
            return BadRequest(new { error = "База знаний (Dify) не настроена" });
        // Только датасеты, доступные пользователю (его/общие; чужие скрыты)
        if ((await _bindings.KnowledgeTargetsAsync(UserId)).All(d => d.Id != req.DatasetId))
            return NotFound(new { error = "База знаний не найдена или недоступна" });

        // Доступные поля метаданных базы — для валидации фильтра и подсказки персоне
        IReadOnlyList<KnowledgeMetadataFieldInfo> fields;
        try { fields = await _knowledge.ListMetadataFieldsAsync(req.DatasetId); }
        catch { fields = []; }

        // Валидация фильтров: оператор из разрешённого набора + поле есть в базе.
        // Иначе Dify молча вернул бы 0 (по несуществующему полю) — вместо этого
        // честно говорим персоне, что не так и по каким полям можно фильтровать.
        List<KnowledgeMetadataFilter>? filters = null;
        if (req.Filters is { Count: > 0 })
        {
            filters = [];
            foreach (var f in req.Filters)
            {
                if (string.IsNullOrWhiteSpace(f.Name) || string.IsNullOrWhiteSpace(f.Operator))
                    return BadRequest(new { error = "У фильтра нужны name и operator" });
                if (!MetadataFilterOperators.Contains(f.Operator))
                    return BadRequest(new { error = $"Недопустимый оператор «{f.Operator}»", allowedOperators = MetadataFilterOperators });
                if (fields.All(x => !string.Equals(x.Name, f.Name, StringComparison.OrdinalIgnoreCase)))
                    return BadRequest(new
                    {
                        error = $"В этой базе знаний нет поля метаданных «{f.Name}» — фильтровать по нему нельзя",
                        availableFields = fields.Select(x => new { x.Name, x.Type }),
                    });
                filters.Add(new KnowledgeMetadataFilter(f.Name, f.Operator, f.Value));
            }
        }

        var topK = req.TopK is > 0 and <= 20 ? req.TopK.Value : 6;
        var chunks = await _knowledge.RetrieveAsync(req.DatasetId, req.Query, topK, filters, req.Logic ?? "and");
        return Ok(new
        {
            // metadataFields — по каким полям можно фильтровать (имя+тип); может быть пусто
            metadataFields = fields.Select(x => new { x.Name, x.Type }),
            // metadata у выдержки — структурные поля документа (дата встречи, id, источник), если есть
            hits = chunks.Select(c => new { document = c.DocumentName, score = c.Score, content = c.Content, metadata = c.Metadata }),
        });
    }

    // Разрешённые операторы фильтра метаданных Dify (строковые поля; диапазоны дат не
    // поддерживаются — meeting_date хранится строкой, только contains/start with и т.п.)
    private static readonly HashSet<string> MetadataFilterOperators = new(StringComparer.OrdinalIgnoreCase)
    {
        "contains", "not contains", "start with", "end with", "is", "is not", "empty", "not empty",
    };

    // AI-формулировка условия «когда персоне применять источник» по превью его содержимого
    [HttpPost("bindings/ai-condition")]
    public async Task<ActionResult> AiCondition([FromBody] AiConditionRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.Type) || string.IsNullOrWhiteSpace(req.Target))
            return BadRequest(new { error = "Нужны type и target" });

        var preview = await BuildSourcePreviewAsync(req.Type.Trim(), req.Target.Trim(), req.Path);
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("Пользователь привязывает к AI-персоне источник знаний. Сформулируй условие — " +
                      "КОГДА персоне стоит обращаться к этому источнику (в каких вопросах/задачах он полезен).");
        sb.AppendLine($"\nТип источника: {req.Type.Trim()}.");
        if (!string.IsNullOrWhiteSpace(req.Path)) sb.AppendLine($"Путь внутри источника: {req.Path.Trim()}.");
        if (!string.IsNullOrWhiteSpace(preview)) sb.AppendLine($"\nПревью содержимого:\n{preview}");
        sb.AppendLine("\nТребования к ответу:");
        sb.AppendLine("- 1-2 предложения по-русски, начиная с сути («вопросы по …», «когда …»);");
        sb.AppendLine("- конкретно по содержимому источника, без общих слов;");
        sb.AppendLine("- ТОЛЬКО текст условия, без преамбул, кавычек и markdown.");

        var model = _oneShot.NormalizeModel(_config["Notes:AiModel"] ?? _config["Tasks:AiModel"] ?? "haiku");
        try
        {
            // Свободный текст (1-2 предложения) — JSON-режим здесь не нужен
            var text = await _cheap.RunAsync(Services.Llm.LocalActionCatalog.PersonaAiCondition,
                sb.ToString(), model, UserId, ct: HttpContext.RequestAborted);
            var condition = text.Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(condition))
                return StatusCode(502, new { error = "Пустой ответ модели" });
            return Ok(new { condition });
        }
        catch (Exception ex)
        {
            return StatusCode(502, new { error = $"Не удалось сформулировать условие: {ex.Message}" });
        }
    }

    // AI-подбор привязок под роль персоны: возвращает кандидатов, НЕ сохраняет
    [HttpPost("{id}/bindings/suggest")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult> SuggestBindings(string id)
    {
        // W3-B5b (разрез §3.1 строка «POST {id}/bindings/suggest»; И-2, И-4): ключ — арендатора;
        // кандидаты для не-владельца сужены тем же NonOwnerBindingEditDenied до ответа.
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();

        try
        {
            var candidates = await _crud.SuggestBindingsAsync(scope.TenantOwnerId, persona,
                callerRole: scope.Role, projectId: persona.ProjectId, ct: HttpContext.RequestAborted);
            return Ok(new { candidates });
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "suggest bindings для персоны {Persona}", id);
            return StatusCode(502, new { error = $"Не удалось подобрать привязки: {ex.Message}" });
        }
    }

    // Генерация привязок под свободный запрос пользователя: тот же конвейер, что и подбор
    // под роль, но главный ориентир — текст пользователя. Возвращает кандидатов, НЕ сохраняет.
    [HttpPost("{id}/bindings/generate")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult> GenerateBindings(string id, [FromBody] GenerateBindingsRequest req)
    {
        // W3-B5b (та же строка §3.1; И-2, И-4): ключ — арендатора; сужение кандидатов — тем же
        // методом до ответа (тот же путь обработки, что у suggest).
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        if (string.IsNullOrWhiteSpace(req.Prompt))
            return BadRequest(new { error = "Опишите, какая привязка нужна персоне" });

        try
        {
            var candidates = await _crud.SuggestBindingsAsync(scope.TenantOwnerId, persona, req.Prompt.Trim(),
                callerRole: scope.Role, projectId: persona.ProjectId, ct: HttpContext.RequestAborted);
            return Ok(new { candidates });
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "generate bindings для персоны {Persona}", id);
            return StatusCode(502, new { error = $"Не удалось создать привязку: {ex.Message}" });
        }
    }

    // Применить типовые умения специальности к существующей персоне (кнопка «Применить
    // типовые»): материализует профиль роли в личные привязки поверх текущих — вручную
    // настроенное не трогается, дубликаты и недоступные цели пропускаются. Ответ несёт
    // число ДОБАВЛЕННЫХ умений; внутренний сбой (AI-подбор целей, каталог знаний) —
    // это 502, а не applied=0: у кнопки есть ветка «Не удалось применить — попробуйте
    // позже», и без ошибки она недостижима (сбой до записи ничего не меняет).
    [HttpPost("{id}/bindings/apply-defaults")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult> ApplyDefaultBindings(string id)
    {
        // W3-B5b (та же строка §3.1; И-2, И-4): ключ — арендатора; типовые цели материализуются
        // только разрешённые вызывающему — сужение тем же методом ДО записи (личных целей
        // владельца и mcp/плагин-целей участник персоне не добавляет).
        var scope = HttpContext.GetRequestScope();
        var persona = _personas.Get(id, scope.TenantOwnerId);
        if (persona is null) return NotFound();
        if (persona.Specialty == PersonaSpecialty.None)
            return BadRequest(new { error = "У персоны не задана специальность — типовых умений роли нет" });
        try
        {
            var (updated, applied) = await _crud.MaterializeDefaultBindingsAsync(scope.TenantOwnerId, persona,
                scope.Role, persona.ProjectId, HttpContext.RequestAborted);
            return Ok(new { persona = updated, applied });
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "типовые умения: применение для персоны {Persona} не удалось", id);
            return StatusCode(502, new { error = $"Не удалось применить типовые умения: {ex.Message}" });
        }
    }

    // Разбор DTO привязки — общая точка PersonasCrudService.ParseBinding (internal):
    // дословные копии здесь и в сервисе расходились бы молча (приёмка волны 2.1, пункт A)

    // Превью содержимого источника для ai-condition (2-4 КБ: имена файлов/документов/заметок)
    private async Task<string?> BuildSourcePreviewAsync(string type, string target, string? path)
    {
        const int cap = 4000;
        try
        {
            switch (type.ToLowerInvariant())
            {
                case "project":
                case "projectpath":
                    {
                        var project = _projects.GetById(target);
                        // Папка локального проекта на устройстве — превью сервер не строит (ADR-016 §4)
                        if (project is null || project.OwnerId != UserId
                            || !ProjectCapabilityGuard.Allows(project, ProjectCapabilityArea.FileBound)
                            || !Directory.Exists(project.RootPath))
                            return null;
                        var dir = string.IsNullOrWhiteSpace(path)
                            ? project.RootPath
                            : FileService.SafeJoinPublic(project.RootPath, path);
                        if (!Directory.Exists(dir)) return null;
                        var names = Directory.EnumerateFileSystemEntries(dir)
                            .Select(System.IO.Path.GetFileName)
                            .Where(n => n is not null && !n.StartsWith('.'))
                            .Take(40);
                        var preview = $"Проект «{project.Name}». Содержимое папки: {string.Join(", ", names)}";
                        // README — лучший источник сути проекта
                        var readme = System.IO.Path.Combine(dir, "README.md");
                        if (System.IO.File.Exists(readme))
                        {
                            var head = (await System.IO.File.ReadAllTextAsync(readme)).Trim();
                            if (head.Length > 2000) head = head[..2000] + "…";
                            preview += $"\nREADME.md:\n{head}";
                        }
                        return preview.Length > cap ? preview[..cap] + "…" : preview;
                    }
                case "knowledge":
                    {
                        var ds = _bindings.KnownDatasets(UserId).FirstOrDefault(d => d.Id == target);
                        if (ds.Id is null || !_knowledge.IsConfigured) return null;
                        var docs = await _knowledge.ListAllDocumentsAsync(target);
                        var names = docs.Data.Select(d => d.Name).Take(40);
                        return $"База знаний «{ds.Label}». Документы: {string.Join(", ", names)}";
                    }
                case "notes":
                    {
                        var summaries = (_notes?.GetSummaries(UserId, target, null) ?? []).AsEnumerable();
                        if (!string.IsNullOrWhiteSpace(path))
                        {
                            var prefix = path.Trim().Replace('\\', '/').Trim('/') + "/";
                            summaries = summaries.Where(s =>
                                s.Path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
                        }
                        var titles = summaries.Select(s => s.Title).Take(40).ToList();
                        return titles.Count == 0 ? null : $"Заголовки заметок: {string.Join(", ", titles)}";
                    }
                case "skill":
                    {
                        var skill = _skills.GetGlobalSkills()
                            .FirstOrDefault(s => string.Equals(s.Name, target, StringComparison.OrdinalIgnoreCase));
                        return skill is null ? null : $"Скилл «{skill.Name}»: {skill.Description}";
                    }
                case "tool":
                    return PersonaBindingsService.ToolCatalog.TryGetValue(target, out var t)
                        ? $"Инструмент «{t.Label}»: {t.Hint}"
                        : null;
                default:
                    return null;
            }
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "ai-condition: превью источника {Type}:{Target}", type, target);
            return null;
        }
    }

    // --- Долгая память персоны (дёргается MCP memory-server и UI-панелью «что помнит персона») ---

    // Записи памяти (type — необязательный фильтр semantic|episodic|procedural)
    [HttpGet("{id}/memory")]
    [ProjectScope(From = ScopeSource.Persona)]
    public ActionResult<IReadOnlyList<PersonaMemoryEntry>> Memory(string id, [FromQuery] string? type)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/memory; И-2): память проектной персоны ключована
        // арендатором: и чтение персоны, и чтение памяти — под ключом владельца.
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        PersonaMemoryType? filter = Enum.TryParse<PersonaMemoryType>(type, true, out var t) ? t : null;
        return Ok(_memory.List(scope.TenantOwnerId, id, filter));
    }

    // Поиск по памяти (relevance × recency × typeWeight)
    [HttpGet("{id}/memory/search")]
    [ProjectScope(From = ScopeSource.Persona)]
    public async Task<ActionResult> MemorySearch(string id, [FromQuery] string q, [FromQuery] int topK = 8)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/memory/search; И-2): поиск — по памяти арендатора
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        if (string.IsNullOrWhiteSpace(q)) return BadRequest("Пустой запрос");
        var hits = await _memory.SearchAsync(scope.TenantOwnerId, id, q, Math.Clamp(topK, 1, 20));
        return Ok(hits);
    }

    // Recall-блок памяти (рабочий фокус + скоринг relevance × recency × type × salience +
    // командная память проектной персоны) — тот же BuildRecallAsync, что подмешивается в
    // системный промпт персонной сессии. Дёргается memory_recall из MCP memory-server:
    // файловый сабагент получает память того же качества, что собеседник чата.
    [HttpGet("{id}/memory/recall")]
    [ProjectScope(From = ScopeSource.Persona)]
    public async Task<ActionResult> MemoryRecall(string id, [FromQuery] string q, [FromQuery] int topK = 5)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/memory/recall; И-2): recall строится из памяти
        // арендатора — того же качества, что recall персонной сессии под токеном арендатора.
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        if (string.IsNullOrWhiteSpace(q)) return BadRequest("Пустой запрос");
        var minScore = double.TryParse(_config["Persona:RecallMinScore"],
            System.Globalization.CultureInfo.InvariantCulture, out var ms) ? ms : 0.30;
        var recall = await _memory.BuildRecallAsync(scope.TenantOwnerId, id, q, Math.Clamp(topK, 1, 20), minScore);
        return Ok(new { text = recall?.Text });
    }

    // Запомнить (явный write-path); salience — важность 0..1 (опционально)
    [HttpPost("{id}/memory")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<PersonaMemoryEntry>> Remember(string id, [FromBody] RememberRequest req)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/memory»; И-2): запись памяти — под ключом арендатора,
        // как её чтение в B1c: редактор общего проекта (право ConfigurePersonas из фильтра) пишет в тот
        // же стор персоны, который читает владелец; с ключом вызывающего персону не нашёл бы
        // ни гейт тела, ни валидация RememberAsync — запись стала бы 404. Отказ 403/404 — за фильтром (И-3).
        var scope = HttpContext.GetRequestScope();
        // R-W3-B6 (доработка, И-8): событие памяти — по зоне персоны, как created/updated
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        if (string.IsNullOrWhiteSpace(req.Text)) return BadRequest("Пустой текст");
        if (!Enum.TryParse<PersonaMemoryType>(req.Type, true, out var type)) type = PersonaMemoryType.Semantic;
        // Семантический write-path: близкий факт усилит существующую запись, а не создаст дубль
        var entry = await _memory.RememberAsync(scope.TenantOwnerId, id, type, req.Text, req.Tags, req.SourceSessionId, req.Salience);
        if (entry is null) return NotFound();
        _memory.EnforceCap(scope.TenantOwnerId, id);   // потолок и для явного write-path
        await Broadcast(persona, "memory", id);
        return Ok(entry);
    }

    // --- Рабочий фокус персоны (P3): «что я сейчас делаю» ---

    // Текущий фокус; 204 — фокуса нет
    [HttpGet("{id}/focus")]
    [ProjectScope(From = ScopeSource.Persona)]
    public ActionResult<PersonaWorkingFocus> GetFocus(string id)
    {
        // W3-B1c (разрез §3.1 строка GET {id}/focus; И-2): фокус проектной персоны лежит
        // в сторе памяти под ключом арендатора.
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        var focus = _memory.GetFocus(scope.TenantOwnerId, id);
        return focus is null ? NoContent() : Ok(focus);
    }

    // Сбросить фокус (кнопка «Сбросить» в карточке памяти)
    [HttpDelete("{id}/focus")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> ClearFocus(string id)
    {
        // W3-B1d (разрез §3.1 строка «DELETE {id}/focus»; И-2): фокус лежит в сторе под ключом
        // арендатора (тот же ключ, что чтение GetFocus в B1c) — сброс идёт им же
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        _memory.ClearFocus(scope.TenantOwnerId, id);
        await Broadcast(persona, "memory", id);
        return NoContent();
    }

    // Отредактировать текст записи (UI-редактирование)
    [HttpPut("{id}/memory/{entryId}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<ActionResult<PersonaMemoryEntry>> UpdateMemory(string id, string entryId, [FromBody] UpdateMemoryRequest req)
    {
        // W3-B1d (разрез §3.1 строка «PUT {id}/memory/{entryId}»; И-2): ключ записи — арендатор
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        if (string.IsNullOrWhiteSpace(req.Text)) return BadRequest("Пустой текст");
        var entry = _memory.Update(scope.TenantOwnerId, id, entryId, req.Text);
        if (entry is null) return NotFound();
        await Broadcast(persona, "memory", id);
        return Ok(entry);
    }

    // Забыть запись
    [HttpDelete("{id}/memory/{entryId}")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> Forget(string id, string entryId)
    {
        // W3-B1d (разрез §3.1 строка «DELETE {id}/memory/{entryId}»; И-2): ключ записи — арендатор
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        if (!_memory.Forget(scope.TenantOwnerId, id, entryId)) return NotFound();
        await Broadcast(persona, "memory", id);
        return NoContent();
    }

    // Подтвердить предложенную autolearn запись (③-3.2) — снимает pending, попадает в recall
    [HttpPost("{id}/memory/{entryId}/confirm")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> ConfirmMemory(string id, string entryId)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/memory/{entryId}/confirm»; И-2): ключ записи — арендатор
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        if (!_memory.Confirm(scope.TenantOwnerId, id, entryId)) return NotFound();
        await Broadcast(persona, "memory", id);
        return NoContent();
    }

    // Превратить запись памяти в заметку (③-3.3): инсайт выходит из личного датасета
    // персоны в общий vault — виден/доступен всей команде и вне чата с персоной.
    // Склейка (заголовок/подпись) — в PersonaMemoryService.MemoryToNote, единая точка с
    // MCP-инструментом memory_to_note.
    [HttpPost("{id}/memory/{entryId}/to-note")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public IActionResult MemoryToNote(string id, string entryId)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/memory/{entryId}/to-note»; И-2): ключ — арендатор:
        // заметка выходит в vault владельца (Create(ownerId) в сервисе) — право ConfigurePersonas,
        // участник до тела не доходит, ключ берётся из резолва
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is null) return NotFound();
        return _memory.MemoryToNote(scope.TenantOwnerId, id, entryId) is { } note
            ? Ok(new { noteId = note.NoteId, noteTitle = note.NoteTitle })
            : NotFound("Запись памяти не найдена");
    }

    // Закрепить заметку в памяти персоны (③-3.3): важное подчёркивается, попадает в recall
    // с высоким salience (1.0) как semantic-факт.
    [HttpPost("{id}/memory/from-note")]
    [ProjectScope(From = ScopeSource.Persona, Right = ProjectRight.ConfigurePersonas)]
    public async Task<IActionResult> NoteToMemory(string id, [FromBody] NoteToMemoryRequest req)
    {
        // W3-B1d (разрез §3.1 строка «POST {id}/memory/from-note»; И-2): ключ — арендатор:
        // заметка читается в vault владельца (GetDetail(ownerId) в сервисе), запись — в тот же стор
        var scope = HttpContext.GetRequestScope();
        if (_personas.Get(id, scope.TenantOwnerId) is not { } persona) return NotFound();
        if (!await _memory.NoteToMemoryAsync(scope.TenantOwnerId, id, req.NoteId)) return NotFound("Заметка не найдена");
        await Broadcast(persona, "memory", id);
        return Ok();
    }

    // --- @упоминания: спросить персону (persona_ask из MCP personas-server) ---

    // One-shot ответ персоны от своего лица (PersonaAskService): слой персоны + recall
    // долгой памяти + вопрос; модель — модель персоны. PersonaId — однозначный путь (обходит
    // резолв по handle); без него handle резолвится в контексте + кросс-проектных extra-скоупах
    // (ProjectPersonas) — коллизия (тёзки в разных проектах) → 409 со списком кандидатов.
    [HttpPost("ask")]
    // Анти-рекурсия: с делегированного хода персону не переспрашивают (раньше — снятием
    // persona_ask из состава инструментов, что перезапускало процесс CLI со всеми MCP)
    [DenyOnDelegatedTurn("Вопрос другой персоне")]
    public async Task<ActionResult> Ask([FromBody] PersonaAskRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.Question)) return BadRequest(new { error = "Пустой вопрос" });

        var projectId = string.IsNullOrWhiteSpace(req.ProjectId) ? null : req.ProjectId;
        Persona? persona;
        if (!string.IsNullOrWhiteSpace(req.PersonaId))
        {
            // Тот же пул достижимости, что и у резолва по handle (AccessiblePool) — personaId
            // не должен быть лазейкой мимо кросс-проектных привязок в любую чужую персону
            persona = _personas.GetReachable(UserId, req.PersonaId, projectId, req.ExtraProjectIds, req.ExtraPersonaIds);
            if (persona is null) return NotFound(new { error = "Персона не найдена или недоступна в этом контексте" });
        }
        else
        {
            if (string.IsNullOrWhiteSpace(req.Handle)) return BadRequest(new { error = "Не указан handle персоны" });
            var handle = req.Handle.Trim().TrimStart('@');
            var candidates = _personas.ResolveHandleCandidates(UserId, handle, projectId,
                req.ExtraProjectIds, req.ExtraPersonaIds);
            if (candidates.Count == 0) return NotFound(new { error = $"Персона @{handle} не найдена" });
            if (candidates.Count > 1)
                return Conflict(new
                {
                    error = $"Персона @{handle} есть в нескольких проектах — уточни personaId",
                    // Отображаемая роль (эпик 95956633, шаг 2): унаследованная — подпись
                    // специальности, те же значения, что в списках REST
                    candidates = candidates.Select(p => new
                    {
                        id = p.Id,
                        name = p.Name,
                        role = Displayed(p).Role,
                        projectId = p.ProjectId,
                        projectName = p.ProjectId is null ? null : _projects.GetById(p.ProjectId)?.Name,
                    }),
                });
            persona = candidates[0];
        }

        try
        {
            // B5 (фича «Запрещённые провайдеры в локальных проектах»): контекст запроса из
            // локального проекта — модель персоны с запрещённым провайдером деградирует
            // в дефолт CLI (признак localProject в PersonaAskService.AskAsync).
            var askProjectId = projectId ?? persona.ProjectId;
            var localProject = askProjectId is { } pid && _projects.GetById(pid) is { } askProject
                && ProjectCapabilities.IsDeviceBound(askProject);
            var answer = await _ask.AskAsync(UserId, persona, req.Question, req.Context,
                HttpContext.RequestAborted, AskCallerIsPrivateOrUnknown(CallerSessionId()),
                localProject: localProject);
            // Роль в конверте ответа — отображаемая (шаг 2 эпика 95956633): та же точка
            // расчёта, что у списков REST
            return Ok(new { handle = persona.Handle, name = persona.Name, role = Displayed(persona).Role, answer });
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "persona_ask: one-shot ответа @{Handle} не удался", persona.Handle);
            return StatusCode(502, new { error = $"Не удалось получить ответ персоны: {ex.Message}" });
        }
    }

    /// <summary>
    /// Разовая миграция персон к наследованию от специальности (разрез §2 «Миграция», A1b —
    /// права; A2 — удаление Skill-копий типовых умений, они наследуются в рантайме).
    /// dryRun=true — только отчёт поимённо: ни personas.json, ни specialty-settings.json не
    /// пишутся, и флаг не нужен (это способ посмотреть ДО включения). Без dryRun миграция
    /// выполняется, если она включена флагом Personas:SpecialtyInheritanceMigration:Enabled
    /// (дефолт false) — иначе 400 с указанием, как посмотреть прогон.
    /// Только админ: отчёт перечисляет персон всех владельцев.
    /// </summary>
    [Authorize(Roles = "admin")]
    [HttpPost("migrations/specialty-inheritance")]
    public IActionResult MigrateSpecialtyInheritance([FromQuery] bool dryRun = false)
    {
        var migrationEnabled = bool.TryParse(
            _config["Personas:SpecialtyInheritanceMigration:Enabled"], out var flag) && flag;
        if (!dryRun && !migrationEnabled)
            return BadRequest(new
            {
                error = "Миграция выключена флагом Personas:SpecialtyInheritanceMigration:Enabled. "
                    + "Сухой прогон доступен всегда: ?dryRun=true",
            });

        var plan = dryRun ? _personas.DryRunSpecialtyInheritance() : _personas.RunSpecialtyInheritanceMigration();
        return Ok(new
        {
            dryRun,
            counts = new
            {
                total = plan.Decisions.Count,
                inherits = plan.CountOf(PersonaSpecialtyMigration.Group.Inherits),
                overrideRights = plan.CountOf(PersonaSpecialtyMigration.Group.Override),
                noTemplate = plan.CountOf(PersonaSpecialtyMigration.Group.NoTemplate),
                changes = plan.CountChanges(),
                alreadyMigrated = plan.Decisions.Count(d => d.AlreadyMigrated),
                modelCellsMatched = plan.ModelCells.Count,
                // A2: Skill-копии типовых умений, которые прогон удалит (теперь они наследуются)
                removedSkillBindings = plan.CountRemovedSkills(),
            },
            personas = plan.Decisions.Select(d => new
            {
                id = d.PersonaId,
                name = d.Name,
                ownerId = d.OwnerId,
                specialty = SpecialtyCatalog.KeyOf(d.Specialty),
                group = d.Group.ToString(),
                currentAccess = d.CurrentAccess.ToString(),
                currentTools = d.CurrentTools,
                currentDisallowedTools = d.CurrentDisallowed,
                inheritsAccess = d.InheritsAccess,
                changed = d.IsChange && !d.AlreadyMigrated,
                alreadyMigrated = d.AlreadyMigrated,
                // A2: поимённо — какая Skill-привязка и с каким именем удалится прогоном
                removedSkills = d.RemovedSkills.Select(r => new { id = r.BindingId, target = r.Target }),
            }),
            modelCells = plan.ModelCells.Select(c => new { id = c.PersonaId, name = c.Name, cell = c.Cell, value = c.Value }),
        });
    }

    // Разбор CSV-параметра запроса (extraProjectIds/extraPersonaIds) в список id
    private static List<string> SplitCsv(string? csv) =>
        string.IsNullOrWhiteSpace(csv)
            ? []
            : csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();

    // Парс профиля доступа и валидация ячейки матрицы уровней — общие точки
    // PersonasCrudService.TryParseAccess / IsValidTierCell / ValidProject (internal):
    // бывшие приватные копии оставались мёртвыми дублями (приёмка волны 2.1, пункт A)
}

public record CreatePersonaRequest(
    string Name,
    string? Role,
    string? Description,
    string? SystemPrompt,
    string? Model,
    string? Effort,
    PersonaScope? Scope,
    string? ProjectId,
    string? Color,
    string? Greeting,
    bool? MemoryEnabled,
    List<string>? Tools = null,
    // Структурированный контракт характера (P1); null — не задан
    PersonaContract? Contract = null,
    // Профиль доступа (P6): full | readOnly | custom; null — дефолт (full)
    string? Access = null,
    // Свой список запрещённых инструментов (для custom)
    List<string>? DisallowedTools = null,
    // Специальность персоны (функциональная роль для оркестрации), строкой: встроенный
    // ключ каталога (camelCase, как раньше) или ключ специальности-данных реестра; null/пусто —
    // не задана. Разбирается одним SpecialtyRefParser (B1b) в CRUD-сервисе, неизвестный → 400
    string? Specialty = null,
    // Явные привязки при создании (валидируются до создания персоны)
    List<PersonaBindingRequest>? Bindings = null,
    // true — после создания подобрать привязки AI (за флагом persona-bindings, best-effort)
    bool? AutoBindings = null,
    // Доступ ко всем проектам владельца (текущим и будущим) — только для Scope.Global
    bool? AllProjectsAccess = null,
    // true — после создания сгенерировать фото-аватар (best-effort, требует Fal:ApiKey).
    // Опт-ин для авто/LLM-путей создания (напр. пакетная команда из ai/team) — обычное
    // создание через форму/мастер не шлёт этот параметр, там инициалы или явный выбор
    bool? AutoAvatar = null,
    // Описание внешности для фотопортрета (англ.); пусто — берём из роли/описания персоны
    string? AvatarPrompt = null,
    // Ручной @handle (latin-slug); пусто — авто-генерация из имени. Занят/невалиден → 400
    string? Handle = null,
    // Уровень модели («strong|medium|weak») вместо конкретной Model; null/"" — не задан
    string? ModelTier = null,
    // Свои модели по уровням (ADR-007 §2): id модели ИЛИ "preset:{id}"; null/"" — не задана
    string? TierStrong = null,
    string? TierMedium = null,
    string? TierWeak = null,
    // Свои усилия по уровням (фича tier-effort): значение — усилие из шкалы
    // ModelCellRules.EffortScale (low/medium/high/xhigh/max), без учёта регистра;
    // null/"" — не задано. Пустая ячейка наследуется: специальность → Effort персоны
    string? EffortStrong = null,
    string? EffortMedium = null,
    string? EffortWeak = null,
    // Облегчённый контекст (краткая карта, урезанные инструменты и MCP); null — не менять
    // (при создании — выключен)
    bool? LightContext = null,
    // Явный пол (дефолт Unspecified — сигнал рода в промпт не подставляется)
    PersonaGender? Gender = null,
    // Сфера для Scope.Sphere: обязательна и должна быть сферой владельца; при другом scope сбрасывается
    string? SphereId = null,
    // Голос (валидация как у PUT /voice). null — подобрать по характеру после создания
    // (best-effort); пустой объект — создать без голоса (голос инстанса), ничего не подбирая
    PersonaVoice? Voice = null,
    // Права «как у специальности» (true) или свои (false). null — false (свои права):
    // поведение прежнее — без специальности Full без ограничений, со специальностью
    // непереданные поля запроса берутся из её эффективного шаблона (A1d)
    bool? InheritsAccess = null,
    // Слой секций промпта персоны (разрез 2, §2.2): [{id, enabled?, text?}]. Id — только из
    // каталога /api/specialties/prompt-sections; неизвестный id или текст сверх 1024 символов —
    // 400 (нормализация PersonaManager, P1b), персона при этом не создана. null — «своих
    // секций нет», всё как у специальности (поведение прежних вызовов не меняется)
    List<Services.Llm.PromptSectionOverride>? PromptSections = null,
    // Источники наследования роли и аватара (эпик 95956633, хвосты плана v2):
    // {"role": true|false, "avatar": true|false} — каждый источник либо «как у
    // специальности», либо своё. null — дефолт по зоне в PersonaManager.Create
    // (проектная персона наследует оба источника, личные и сферные — свои
    // значения); поведение вызовов без поля не меняется
    Models.PersonaInheritance? Inheritance = null);

public record UpdatePersonaRequest(
    string? Name,
    string? Role,
    string? Description,
    string? SystemPrompt,
    string? Model,
    string? Effort,
    PersonaScope? Scope,
    string? ProjectId,
    string? Color,
    string? Greeting,
    bool? MemoryEnabled,
    List<string>? Tools = null,
    // null — не менять; объект с пустыми слотами — сбросить контракт
    PersonaContract? Contract = null,
    // Профиль доступа (P6): full | readOnly | custom; null — не менять
    string? Access = null,
    // Свой список запрещённых инструментов (для custom); null — не менять
    List<string>? DisallowedTools = null,
    // Специальность персоны строкой: null — не менять, «none»/пусто — сбросить, встроенный
    // ключ — enum, ключ реестра — SpecialtyKey (разбор — SpecialtyRefParser, B1b)
    string? Specialty = null,
    // Доступ ко всем проектам владельца (текущим и будущим); null — не менять.
    // Игнорируется (сбрасывается в false), если персона не Scope.Global
    bool? AllProjectsAccess = null,
    // Ручной @handle (latin-slug); null — не менять, "" — сбросить к авто-генерации.
    // Занят/невалиден → 400
    string? Handle = null,
    // Уровень модели: null — не менять, "" — сбросить, "strong|medium|weak" — задать
    string? ModelTier = null,
    // Свои модели по уровням (ADR-007 §2): null — не менять, "" — сбросить, иначе id/preset:{id}
    string? TierStrong = null,
    string? TierMedium = null,
    string? TierWeak = null,
    // Свои усилия по уровням (фича tier-effort): значение — усилие из шкалы
    // ModelCellRules.EffortScale (low/medium/high/xhigh/max), без учёта регистра;
    // null — не менять, "" — сбросить (устаревший запрос без полей усилие не затирает)
    string? EffortStrong = null,
    string? EffortMedium = null,
    string? EffortWeak = null,
    // Облегчённый контекст (краткая карта, урезанные инструменты и MCP); null — не менять
    // (при создании — выключен)
    bool? LightContext = null,
    // Явный пол; null — не менять, "unspecified" — сбросить сигнал рода
    PersonaGender? Gender = null,
    // Сфера для Scope.Sphere (смена scope на Sphere требует её); null — не менять
    string? SphereId = null,
    // Права «как у специальности» (true) / свои (false); null — не менять.
    // При итоговом true access/tools/disallowedTools запроса игнорируются: права —
    // эффективный шаблон специальности (A1d)
    bool? InheritsAccess = null,
    // Слой секций промпта: null — не менять; список — заменить целиком (по каталогу,
    // нормализация и отказ 400 — в PersonaManager); пустой список — явный сброс к «всё как у
    // специальности». При РЕАЛЬНОЙ смене specialty слой сбрасывается сам (§2.3), и ответ
    // несёт об этом строку notice (§2.3, P1d)
    List<Services.Llm.PromptSectionOverride>? PromptSections = null,
    // Источники наследования роли и аватара (эпик 95956633, хвосты плана v2):
    // null — не менять; объект — патч, мерж пофлаговый в PersonaManager.Update:
    // независимые источники не трогают друг друга. Явная смена role/аватара
    // снимает соответствующий флаг (504d81771)
    Models.PersonaInheritance? Inheritance = null);

// Private: чат создаётся приватным сразу (W4-B1b) — только для общего проекта, иначе 409
// not_shared_project; тот же смысл и тот же отказ, что у тумблера и у POST /api/projects/{pid}/sessions
// HarnessKey (H5B) — ось движка (модель чата с персоной резолвится из персоны, не из запроса):
// см. комментарий CreateChatRequest (ChatsController.cs).
public record CreatePersonaChatRequest(string? Mode = null, string? ResumeSessionId = null, string? Name = null,
    string? ProjectId = null, bool Private = false, string? HarnessKey = null);

public record ConnectPantheonRequest(List<string>? Keys = null);
public record MatchPersonaRequest(string? Task = null, string? ProjectId = null, string? RequiredTool = null);

// Правило автоматизации персоны (CRUD /automation). TriggerArgs — гибкий JSON-мешок
// (ключи зависят от TriggerType, см. комментарий к AutomationTrigger).
public record AutomationRuleRequest(
    bool? Enabled,
    string? Name,
    AutomationTriggerType? TriggerType,
    Dictionary<string, JsonElement>? TriggerArgs,
    string? ConditionOnlyIf,
    string? QuietFrom,
    string? QuietTo,
    int? MinIntervalMinutes,
    AutomationActionWeight? ActionWeight,
    string? ActionInstruction,
    bool? RememberInHistory,
    // Время жизни чата правила: -1 (сентинел, не передано) — сохранить текущее при
    // обновлении / дефолт 1440 при создании; null — бессрочно; N>0 — TTL в минутах.
    int? ActionExpiresAfterMinutes = -1);

public record AutomationRulesSetRequest(List<AutomationRuleRequest>? Rules);

// Свободный запрос пользователя для генерации правил автоматизации (POST {id}/automation/generate)
public record GenerateAutomationRequest(string? Prompt);

public record RememberRequest(string Type, string Text, List<string>? Tags = null,
    string? SourceSessionId = null, double? Salience = null);

// Закрепить заметку в памяти персоны (③-3.3)
public record NoteToMemoryRequest(string NoteId);

public record UpdateMemoryRequest(string Text);

public record GenerateAvatarRequest(string? Prompt = null, int? Count = null);

public record AiCharacterRequest(string? Name, string? Role, string? Description, string? Current, string? Instruction);

// Подбор голоса: всё нужное приходит в теле, потому что персона может быть ещё не сохранена
public record AiVoiceRequest(string? Name, string? Role, string? Description, string? Character, string? Tone);

// Подбор кандидатов для формы: то же описание персоны плюс уже показанные голоса
// («Подобрать ещё» не должно возвращать их снова)
public record AiVoiceCandidatesRequest(string? Name, string? Role, string? Description, string? Character,
    string? Tone, IReadOnlyList<string>? Exclude = null)
{
    public AiVoiceRequest Persona => new(Name, Role, Description, Character, Tone);
}

// AutoBindings: null/true — подобрать привязки AI после создания (за флагом persona-bindings),
// false — не подбирать.
public record AiQuickCreateRequest(string Prompt, PersonaScope? Scope = null, string? ProjectId = null,
    bool? AutoBindings = null);

// AI-формирование команды: промпт + проект → LLM предлагает состав (черновики, без создания)
public record AiTeamRequest(string ProjectId, string Prompt);
public record TeamMemberDraft(string? Name, string? Role, string? Description, string? Character,
    string? Tone, string? Specialty, string? Color, string? Greeting, string? AvatarPrompt);

// DTO привязки персоны: type/mode — строками (project|projectPath|knowledge|notes|tool|skill;
// auto|always|off), парсятся без учёта регистра.
public record PersonaBindingRequest(string Type, string Target, string? Path = null,
    string? Condition = null, string? Mode = null);

public record PersonaBindingsSetRequest(List<PersonaBindingRequest>? Bindings);

// Свободный запрос пользователя для генерации привязок (POST {id}/bindings/generate)
public record GenerateBindingsRequest(string? Prompt);

public record AiConditionRequest(string Type, string Target, string? Path = null);

public record KnowledgeSearchRequest(string DatasetId, string Query, int? TopK = null,
    List<KnowledgeSearchFilter>? Filters = null, string? Logic = null);

// Условие фильтра по метаданным от MCP-инструмента (operator — строковый оператор Dify)
public record KnowledgeSearchFilter(string Name, string Operator, string? Value = null);

public record SelectAvatarRequest(string File);

public record PersonaAskRequest(string? Handle, string Question, string? Context = null, string? ProjectId = null,
    // Однозначный путь резолва — обходит поиск по handle (и его возможную коллизию)
    string? PersonaId = null,
    // Кросс-проектные extra-скоупы вызывающей персоны (ProjectPersonas-привязки) — расширяют
    // резолв handle за пределы контекста ProjectId; заполняет MCP personas-server
    List<string>? ExtraProjectIds = null, List<string>? ExtraPersonaIds = null);

// Секция в выдаче GET {id}/prompt-sections: эффективное состояние плюс признак B09
// «обновилось от специальности» (поля состояния — в той же плоской форме, что раньше)
public sealed record PersonaPromptSectionView(
    string Id, bool Enabled, string Text,
    Services.Llm.SectionSource EnabledSource, Services.Llm.SectionSource TextSource,
    bool UpdatedFromRole)
{
    public PersonaPromptSectionView(Services.Llm.EffectivePromptSection s, bool updatedFromRole)
        : this(s.Id, s.Enabled, s.Text, s.EnabledSource, s.TextSource, updatedFromRole) { }
}
