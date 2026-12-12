using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Prompts;

namespace ClaudeHomeServer.Services;

// CRUD персон с изоляцией per-owner. Хранилище — data/personas.json
// (образец: ProjectManager + JsonFileStore). Все запросы фильтруются по OwnerId.
// Реализует IPersonaLookup (Core) для выноса Tasks (Этап 5): TaskManager/Spend читают
// персону по id через узкий шов, минуя проверки доступа и без зависимости на полный
// менеджер. `GetByIdInternal` уже был здесь — оформлен как реализация шва без правок
// логики.
public class PersonaManager : IPersonaLookup, IPersonaResolver, IPersonaAvatarStore, ClaudeHomeServer.Services.Composition.IPersonaHandleResolver
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    private readonly ConcurrentDictionary<string, Persona> _personas = new();
    private readonly string _storePath;
    private readonly Lock _saveLock = new();
    // Сериализация ConnectPantheon: check-then-create (GetByTemplateKey → Create) без лока
    // давал дубли персон с одним TemplateKey при параллельных connect. Отдельный от _saveLock,
    // чтобы не держать его во время Save/OnPersonaCreated внутри Create.
    private readonly Lock _connectLock = new();
    private readonly ILogger<PersonaManager>? _log;
    private readonly ProjectEventLogService? _events;
    // Разворот уровня → значение ячейки; в DI всегда передаются (Program), опциональность —
    // ради юнит-тестов, создающих стор без них. В менеджере не читается с снятием миграции
    // уровней персоны (решение 09.12.2026): уровень живёт в цепочке ModelAssignmentResolver
    private readonly UserModelTierResolver? _userTiers;
    private readonly SpecialtySettingsStore? _specialty;
    // Сведение родного Claude к семейству на записи; без реестра (юнит-тесты) — по форме id
    private readonly LlmProviderRegistry? _providers;
    // Справочник сфер: зона персоны сферы (видимость, уникальность handle); без него (юнит-тесты) сфер нет
    private readonly ISphereDirectory? _spheres;
    // Разовая миграция прав к наследованию (A1b): выполняется только когда включена явно
    // (флаг Personas:SpecialtyInheritanceMigration:Enabled, дефолт false — сначала сухой прогон)
    private readonly bool _specialtyInheritanceMigration;

    public PersonaManager(IConfiguration config, ILogger<PersonaManager>? log = null,
        ProjectEventLogService? events = null, UserModelTierResolver? userTiers = null,
        SpecialtySettingsStore? specialty = null, LlmProviderRegistry? providers = null,
        ISphereDirectory? spheres = null)
    {
        _spheres = spheres;
        _providers = providers;
        _log = log;
        _events = events;
        _userTiers = userTiers;
        _specialty = specialty;
        _specialtyInheritanceMigration =
            bool.TryParse(config["Personas:SpecialtyInheritanceMigration:Enabled"], out var inheritMigration)
            && inheritMigration;
        // Стор — в каталоге DataPath (как у всех сервисов): в контейнере это /data (volume).
        // Прежний фолбэк AppContext.BaseDirectory/data жил ВНУТРИ контейнера, и персоны
        // с аватарами пропадали при каждом его пересоздании (деплое).
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _storePath = config["PersonasPath"] ?? Path.Combine(dataDir, "personas.json");
        Load();
        // Каталог пантеона мог обновиться с релизом — подтянуть регламенты нетронутых персон
        RefreshPantheonInstructions();
        // Разовый перенос зашитых Claude-пинов пантеона на уровни (B3 приёмки «Командной реализации»)
        MigratePantheonModelPins();
        // Разовый перенос явной модели персоны в ячейку её рабочего уровня. Уровень персоны
        // (Persona.ModelTier) живёт в цепочке резолва и тут не мигрирует (решение 09.12.2026):
        // миграция «уровень → TierMedium» (15.08.2026) снята, поле читает ModelAssignmentResolver
        MigratePersonaModelToTierCell();
        // Разовая миграция прав к наследованию от специальности — ПОСЛЕ модельных миграций:
        // её отчёт по ячейкам моделей читает уже приведённые к ячейкам значения
        MigrateSpecialtyInheritance();
    }

    // Папка с ассетами персон (аватары): data/personas/
    public string AssetsDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "personas");

    // Изменение персоны (профиль/возможности/привязки) — SessionManager сбрасывает адаптеры
    // её живых сессий, чтобы Tool-рубильники и MCP-серверы перемонтировались со следующего хода
    public event Action<Persona>? OnPersonaChanged;

    // Создание/удаление персоны — PersonaAgentFileSync генерирует/удаляет файл сабагента.
    // RefreshPantheonInstructions в ctor отрабатывает ДО подписок — это покрывает ленивый
    // полный reconcile синка перед ходом.
    public event Action<Persona>? OnPersonaCreated;
    public event Action<Persona>? OnPersonaDeleted;

    // Смена handle персоны (ручное переименование): PersonaAgentFileSync удаляет .md-файлы
    // по СТАРОМУ handle (2-й аргумент), затем OnPersonaChanged запишет новые. Поднимается
    // в Update ДО OnPersonaChanged.
    public event Action<Persona, string>? OnPersonaHandleChanged;

    // Выдача персоны наружу: при InheritsAccess права подставляются эффективным шаблоном
    // специальности в КОПИИ, запись кэша не трогается (там остаются материализованные значения).
    // Шаблон читается одним снимком на вызов, поэтому группа Access/Tools/DisallowedTools не
    // рвётся; сбой чтения — материализованные поля персоны.
    // Соглашение A1b (M3 из R-A1a): EffectiveAccessTemplate возвращает null и для Specialty=None,
    // и для «шаблона нет» — поэтому None проверяется ЯВНО до вызова, а null после него значит
    // только «шаблона нет»: права персоны остаются материализованными (как в Apply), не Full.
    internal Persona Hydrate(Persona p) => DecorateInheritance(HydrateAccess(p));

    // Поля ответа наследования (B09): число отличий копии прав и «админ менял секции». Считаются
    // только когда есть от чего (AccessCopiedAt / SectionsSeenVersion), на копии — запись кэша
    // не мутируется и в personas.json эти поля не попадают.
    private Persona DecorateInheritance(Persona p)
    {
        var diff = p is { InheritsAccess: false, AccessCopiedAt: not null } ? AccessDiff(p) : null;
        var version = p.SectionsSeenVersion is null ? null : CurrentSectionsVersion(p);
        if (diff is null && version is null) return p;
        var copy = p.ShallowCopy();
        copy.AccessDiffCount = diff;
        if (version is not null)
        {
            copy.SectionsVersion = version;
            copy.ChangedByAdminSince = !string.Equals(version, p.SectionsSeenVersion, StringComparison.Ordinal);
        }
        return copy;
    }

    // Отличия копии прав персоны от текущего шаблона её специальности: профиль, инструменты,
    // запрещённые (null и пустой список запрещённых равны). Нет шаблона — null.
    private int? AccessDiff(Persona p)
    {
        SpecialtyTemplate? template;
        try { template = SpecialtyTemplatesService.EffectiveAccessTemplate(_specialty, p.OwnerId, p.Specialty); }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Не удалось прочитать шаблон прав специальности для персоны {Id}", p.Id);
            return null;
        }
        if (template is null) return null;
        var diff = p.Access != template.Access ? 1 : 0;
        var tools = NormalizeTools(template.Tools?.ToList());
        if (!SameSet(p.Tools, tools)) diff++;
        // Как в RematerializeSpecialtyAccess: запреты живут только при Custom, иначе null
        var disallowed = template.Access == PersonaAccess.Custom
            ? NormalizeDisallowed(template.DisallowedTools?.ToList())
            : null;
        if (!SameSet(p.DisallowedTools, disallowed)) diff++;
        return diff;
    }

    private static bool SameSet(IReadOnlyCollection<string>? a, IReadOnlyCollection<string>? b) =>
        (a ?? []).ToHashSet(StringComparer.Ordinal).SetEquals(b ?? []);

    // Версия набора секций специальности: хеш (id, enabled, text) базового состояния в порядке
    // каталога — без слоя персоны, чтобы правка секций самой персоны версию не двигала.
    // Короткий hex (12 знаков SHA-256): сравнение на равенство, не безопасность.
    internal static string SectionsVersion(IReadOnlyList<EffectivePromptSection> baseStates)
    {
        var sb = new System.Text.StringBuilder();
        foreach (var s in baseStates)
            sb.Append(s.Id).Append('\u001f').Append(s.Enabled ? '1' : '0').Append('\u001f').Append(s.Text).Append('\u001e');
        var hash = System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(sb.ToString()));
        return Convert.ToHexString(hash, 0, 6).ToLowerInvariant();
    }

    // «Обновилось от специальности» (B09): набор менялся админом с момента отметки, и значение секции
    // сейчас идёт от настройки специальности (Global), а не от своего слоя персоны
    public static bool UpdatedFromRole(bool changedByAdminSince, EffectivePromptSection s) =>
        changedByAdminSince && (s.EnabledSource == Llm.SectionSource.Global || s.TextSource == Llm.SectionSource.Global);

    // Текущая версия набора секций специальности персоны; без стора настроек или при сбое — null
    // (ChangedByAdminSince тогда не выставляется)
    public string? CurrentSectionsVersion(Persona p)
    {
        if (_specialty is null || p.Specialty == PersonaSpecialty.None) return null;
        try { return SectionsVersion(_specialty.EffectivePromptSectionStates(p.OwnerId, p.Specialty)); }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Не удалось посчитать версию секций специальности для персоны {Id}", p.Id);
            return null;
        }
    }

    // Отмечает текущий набор секций специальности как «виденный» (база для ChangedByAdminSince).
    // Specialty=None — секций нет, отмечать нечего (null не пишется).
    public Persona MarkSectionsSeen(string id, string userId)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        var version = CurrentSectionsVersion(persona);
        if (version is not null)
        {
            lock (_saveLock) { persona.SectionsSeenVersion = version; }
            Save();
        }
        return Hydrate(persona);
    }

    // Персоны владельца, наследующие секции специальности (все с этой специальностью), и число
    // секций, которые у каждой «своё» (слой PromptSections нормализован: только реальные подмены)
    public IReadOnlyList<(string PersonaId, string Name, int OwnSections)> SpecialtyInheritors(
        string ownerId, PersonaSpecialty specialty) =>
        specialty == PersonaSpecialty.None
            ? []
            : SpecialtyInheritors(ownerId, SpecialtyCatalog.KeyOf(specialty));

    // То же по ключу-строке (B1a): специальность-данные реестра не имеет значения enum,
    // поэтому наследники ищутся по эффективному ключу персоны (SpecialtyKey ?? каталог).
    public IReadOnlyList<(string PersonaId, string Name, int OwnSections)> SpecialtyInheritors(
        string ownerId, string specialtyKey)
    {
        var key = specialtyKey?.Trim() ?? "";
        if (key.Length == 0
            || string.Equals(key, SpecialtyCatalog.KeyOf(PersonaSpecialty.None), StringComparison.OrdinalIgnoreCase))
            return [];
        return _personas.Values
            .Where(p => p.OwnerId == ownerId
                && string.Equals(PersonaSpecialtyKey(p), key, StringComparison.OrdinalIgnoreCase))
            .OrderBy(p => p.Name, StringComparer.CurrentCultureIgnoreCase)
            .Select(p => (p.Id, p.Name, p.PromptSections?.Count ?? 0))
            .ToList();
    }

    // Эффективный ключ специальности персоны (SpecialtyKey ?? ключ встроенной): единая
    // точка сравнения «та же специальность / смена» для записи (B1b). internal — им
    // пользуются CRUD-сервис и REST-гейт тела той же сборки.
    internal static string PersonaSpecialtyKey(Persona p) =>
        string.IsNullOrWhiteSpace(p.SpecialtyKey)
            ? SpecialtyCatalog.KeyOf(p.Specialty)
            : p.SpecialtyKey.Trim();

    private Persona HydrateAccess(Persona p)
    {
        if (!p.InheritsAccess) return p;
        if (p.Specialty == PersonaSpecialty.None)
        {
            // None — осознанный шаблон кода: Full без ограничений (поведение A1a не меняется)
            var none = p.ShallowCopy();
            none.Access = PersonaAccess.Full;
            none.Tools = null;
            none.DisallowedTools = null;
            return none;
        }
        try
        {
            var template = SpecialtyTemplatesService.EffectiveAccessTemplate(_specialty, p.OwnerId, p.Specialty);
            if (template is null) return p; // шаблона нет — наследовать нечего, права персоны целы
            var copy = p.ShallowCopy();
            copy.Access = template.Access;
            copy.Tools = NormalizeTools(template.Tools?.ToList());
            copy.DisallowedTools = template.DisallowedTools?.ToList();
            return copy;
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Не удалось прочитать шаблон прав специальности для персоны {Id}", p.Id);
            return p;
        }
    }

    public IReadOnlyCollection<Persona> GetByOwner(string userId) =>
        _personas.Values.Where(p => p.OwnerId == userId)
            .OrderByDescending(p => p.UpdatedAt).Select(Hydrate).ToList();

    // Сфера проекта на текущий момент (без кэша); null — вне сфер, флаг выключен или справочника нет
    private string? SphereOfProject(string userId, string? projectId) =>
        projectId is null ? null : _spheres?.SphereOf(userId, projectId);

    // Персоны, доступные в контексте: глобальные + проекта + сферы проекта
    public IReadOnlyCollection<Persona> GetForContext(string userId, string? projectId)
    {
        var sphereId = SphereOfProject(userId, projectId);
        return _personas.Values.Where(p => p.OwnerId == userId
                && (p.Scope == PersonaScope.Global
                    || PersonaZone.IsProjectTeam(p, projectId)
                    || (sphereId is not null && PersonaZone.IsSphereTeam(p, sphereId))))
            .OrderByDescending(p => p.UpdatedAt).Select(Hydrate).ToList();
    }

    // Контекст + внешние кросс-проектные scope-ы вызывающей персоны (ProjectPersonas-привязки):
    // extraProjectIds — вся команда проекта, extraPersonaIds — точечные персоны. Общая точка для
    // REST, MCP и persona_ask: фильтр не дублируется по местам.
    public List<Persona> GetForContextWithExtras(string userId, string? projectId,
        IReadOnlyCollection<string>? extraProjectIds, IReadOnlyCollection<string>? extraPersonaIds)
    {
        var pool = GetForContext(userId, projectId).ToList();
        if (extraProjectIds is not { Count: > 0 } && extraPersonaIds is not { Count: > 0 }) return pool;
        var seen = pool.Select(p => p.Id).ToHashSet(StringComparer.Ordinal);
        var extraPersonaSet = (extraPersonaIds ?? []).ToHashSet(StringComparer.Ordinal);
        foreach (var p in GetByOwner(userId))
        {
            if (seen.Contains(p.Id)) continue;
            var included = extraPersonaSet.Contains(p.Id)
                || (PersonaZone.OwnProjectId(p) is { } ownProjectId
                    && extraProjectIds is not null && extraProjectIds.Contains(ownProjectId));
            if (!included) continue;
            pool.Add(p);
            seen.Add(p.Id);
        }
        return pool;
    }

    // Команда сферы; пусто, если флаг сфер выключен (fail-closed, как зона)
    public IReadOnlyList<Persona> GetSphereTeam(string userId, string? sphereId) =>
        string.IsNullOrEmpty(sphereId) || _spheres?.Enabled(userId) != true
            ? []
            : GetByOwner(userId).Where(p => PersonaZone.IsSphereTeam(p, sphereId)).ToList();

    // Команда проекта (проектные персоны)
    public IReadOnlyList<Persona> GetProjectTeam(string userId, string? projectId) =>
        GetByOwner(userId).Where(p => PersonaZone.IsProjectTeam(p, projectId)).ToList();

    // Проектные персоны проектов, где вызывающий — участник (W3-B2, разрез §3.1 «GET /api/personas
    // без scope»). Список проектов готовый и принадлежит вызывающему контроллеру
    // (ProjectManager.GetAccessible — видимость с рубильником и флагом): здесь НЕТ выборки по
    // OwnerId, метод принимает пары (projectId, tenantOwnerId) и отдаёт команды этих проектов.
    // Проектная персона с чужим владельцем — битая запись, а не доступ (та же сверка, что в
    // ProjectAccessService.ResolvePersona, §2.2).
    public List<Persona> GetProjectTeamsOfMemberProjects(
        IReadOnlyCollection<(string ProjectId, string TenantOwnerId)> memberProjects)
    {
        if (memberProjects is not { Count: > 0 }) return [];
        var tenants = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (projectId, tenantOwnerId) in memberProjects) tenants[projectId] = tenantOwnerId;
        return _personas.Values
            .Where(p => PersonaZone.OwnProjectId(p) is { } ownProjectId
                && tenants.TryGetValue(ownProjectId, out var tenant)
                && p.OwnerId == tenant)
            .OrderByDescending(p => p.UpdatedAt).Select(Hydrate).ToList();
    }

    // Персона по id с проверкой владельца (null — нет или чужая)
    public Persona? Get(string id, string userId) =>
        _personas.TryGetValue(id, out var p) && p.OwnerId == userId ? Hydrate(p) : null;

    // Запись кэша как есть (без подстановки прав) — ТОЛЬКО для мутаторов самого менеджера:
    // правка копии из Hydrate пропала бы
    internal Persona? GetRaw(string id, string userId) =>
        _personas.TryGetValue(id, out var p) && p.OwnerId == userId ? p : null;

    // Персона по id без проверки владельца — ТОЛЬКО для внутренних сервисов (авто-память),
    // где владелец берётся из самой персоны. Не использовать в обработчиках запросов.
    public Persona? GetByIdInternal(string id) =>
        _personas.TryGetValue(id, out var p) ? Hydrate(p) : null;

    // Все персоны всех владельцев — ТОЛЬКО для фоновых сервисов (консолидация памяти),
    // где гейт по владельцу делается через саму персону. Не использовать в обработчиках запросов.
    public IReadOnlyCollection<Persona> GetAllInternal() => _personas.Values.Select(Hydrate).ToList();

    // Персона владельца по handle без учёта контекста (legacy). Handle больше НЕ уникален
    // per-owner (проектные персоны разных проектов могут делить handle) — предпочитайте
    // перегрузку с projectId. Оставлено для мест, где контекст неизвестен.
    public Persona? GetByHandle(string userId, string handle) =>
        _personas.Values.FirstOrDefault(p => p.OwnerId == userId
            && string.Equals(p.Handle, handle, StringComparison.OrdinalIgnoreCase));

    // Персона по handle В КОНТЕКСТЕ (глобальные + проектные projectId + сферы проекта). Именно так
    // резолвятся @упоминания и persona_ask: две проектные «маши» из разных проектов не путаются.
    // Страховка на случай остаточных дублей: проектная приоритетнее сферной, сферная — глобальной.
    public Persona? GetByHandle(string userId, string handle, string? projectId)
    {
        var sphereId = SphereOfProject(userId, projectId);
        return _personas.Values.Where(p => p.OwnerId == userId
                && string.Equals(p.Handle, handle, StringComparison.OrdinalIgnoreCase)
                && (p.Scope == PersonaScope.Global
                    || PersonaZone.IsProjectTeam(p, projectId)
                    || (sphereId is not null && PersonaZone.IsSphereTeam(p, sphereId))))
            .OrderBy(p => PersonaZone.IsProjectPersona(p) ? 0 : PersonaZone.IsSpherePersona(p) ? 1 : 2)
            .FirstOrDefault();
    }

    // Пул персон, ДОСТИЖИМЫХ из контекста вызывающего: глобальные + текущего проекта (как
    // GetForContext) + внешние кросс-проектные scope-ы (ProjectPersonas-привязки вызывающей
    // персоны): extraProjectIds — вся команда проекта, extraPersonaIds — точечные персоны.
    // Общая точка правды для persona_ask (и по handle, и по personaId) — обходить её нельзя,
    // иначе personaId стал бы лазейкой мимо привязок в ЛЮБУЮ персону владельца.
    private List<Persona> AccessiblePool(string userId, string? projectId,
        IReadOnlyList<string>? extraProjectIds, IReadOnlyList<string>? extraPersonaIds)
    {
        return GetForContextWithExtras(userId, projectId, extraProjectIds, extraPersonaIds);
    }

    // Кандидаты по handle в достижимом пуле (см. AccessiblePool). Используется persona_ask
    // при возможной коллизии handle между проектами — 0 совпадений, 1 (однозначно) или
    // >1 (клиент должен уточнить personaId).
    public IReadOnlyList<Persona> ResolveHandleCandidates(string userId, string handle, string? projectId,
        IReadOnlyList<string>? extraProjectIds, IReadOnlyList<string>? extraPersonaIds) =>
        AccessiblePool(userId, projectId, extraProjectIds, extraPersonaIds)
            .Where(p => string.Equals(p.Handle, handle, StringComparison.OrdinalIgnoreCase))
            .ToList();

    // Персона по id, ЕСЛИ она достижима из контекста вызывающего (см. AccessiblePool) — иначе
    // null, даже если персона существует и принадлежит тому же владельцу. Однозначный путь
    // persona_ask (personaId вместо handle) обязан идти через ту же проверку, что и резолв по
    // handle — иначе personaId стал бы обходом кросс-проектных привязок.
    public Persona? GetReachable(string userId, string id, string? projectId,
        IReadOnlyList<string>? extraProjectIds, IReadOnlyList<string>? extraPersonaIds) =>
        AccessiblePool(userId, projectId, extraProjectIds, extraPersonaIds)
            .FirstOrDefault(p => p.Id == id);

    // Известные ключи возможностей персоны. Полный набор эквивалентен «без ограничений»
    // и нормализуется в null (поведение как раньше, по фич-флагам владельца).
    private static readonly string[] AllTools = ["tasks", "notes", "web"];

    // internal — тот же нормализатор нужен гейту owner_settings в контроллере, чтобы сверять
    // запрос с ЭФФЕКТИВНЫМ значением записи, а не с дословным телом (PersonasController.ChangesOwnerSettings)
    internal static List<string>? NormalizeTools(List<string>? tools)
    {
        if (tools is null) return null;
        var clean = tools.Select(t => t.Trim().ToLowerInvariant())
            .Where(t => AllTools.Contains(t)).Distinct().ToList();
        return AllTools.All(clean.Contains) ? null : clean;
    }

    // Нормализация ячейки матрицы уровней персоны (ADR-007 §2): пусто → null, иначе трим
    // (id модели, в т.ч. тир-алиас с окном opus[1m], либо "preset:{id}"). Окно [1m] не срезаем:
    // стор хранит намерение, рантайм резолвит его по способности пула. tier:* в ячейке запрещает
    // контроллер (ячейка уже адресована уровнем) — здесь не проверяем.
    // Модель персоны или ячейки уровня на записи: родной Claude — семейством (opus/fable…),
    // версию выбирает CLI, окно — сервер. preset:{id}, сторонние id и пустое — как есть.
    private string? NormalizeModel(string? model)
    {
        var trimmed = TrimToNull(model);
        return _providers is not null ? _providers.CanonicalizeModel(trimmed) : ClaudeModelFamily.Canonicalize(trimmed);
    }

    // Разовая миграция (ClaudeModelFamilyMigration): модель и ячейки уровней всех персон через
    // map (null — не менять). Возвращает число изменённых полей; 0 — стор не переписывается.
    public int RemapModels(Func<string, string?> map)
    {
        lock (_saveLock)
        {
            var changed = 0;
            foreach (var persona in _personas.Values)
            {
                if (Remapped(persona.Model, map) is { } model) { persona.Model = model; changed++; }
                if (Remapped(persona.TierStrong, map) is { } strong) { persona.TierStrong = strong; changed++; }
                if (Remapped(persona.TierMedium, map) is { } medium) { persona.TierMedium = medium; changed++; }
                if (Remapped(persona.TierWeak, map) is { } weak) { persona.TierWeak = weak; changed++; }
            }
            if (changed > 0) Save();
            return changed;
        }
    }

    private static string? Remapped(string? value, Func<string, string?> map) =>
        value is not null && map(value.Trim()) is { } next && next != value ? next : null;

    // Нормализация контракта (P1): трим слотов, выброс пустых элементов списков;
    // полностью пустой контракт эквивалентен отсутствию → null (legacy-режим).
    internal static PersonaContract? NormalizeContract(PersonaContract? contract)
    {
        if (contract is null) return null;
        var clean = new PersonaContract
        {
            Character = TrimToNull(contract.Character),
            Tone = TrimToNull(contract.Tone),
            MustDo = CleanList(contract.MustDo),
            MustNot = CleanList(contract.MustNot),
            OutputFormat = TrimToNull(contract.OutputFormat),
            SpeechExamples = CleanList(contract.SpeechExamples),
            Instructions = TrimToNull(contract.Instructions),
        };
        return clean.IsEmpty ? null : clean;
    }

    // Частичная правка контракта по слотам: null-слот патча — «не менять» (берётся текущий),
    // пустая строка / пустой список — явная очистка (её доделает NormalizeContract).
    // Без мержа частичный personas_update обнулял все не переданные слоты.
    internal static PersonaContract? MergeContract(PersonaContract? current, PersonaContract? patch)
    {
        if (patch is null) return current;
        return new PersonaContract
        {
            Character = patch.Character ?? current?.Character,
            Tone = patch.Tone ?? current?.Tone,
            MustDo = patch.MustDo ?? current?.MustDo,
            MustNot = patch.MustNot ?? current?.MustNot,
            OutputFormat = patch.OutputFormat ?? current?.OutputFormat,
            SpeechExamples = patch.SpeechExamples ?? current?.SpeechExamples,
            Instructions = patch.Instructions ?? current?.Instructions,
        };
    }

    private static string? TrimToNull(string? s) =>
        string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    // Текст ответа о сбросе слоя секций (разрез 2, §2.3): одна строка на REST-тело и на ответ
    // personas_update — она описывает ровно ту мутацию, что делает Update ниже, поэтому держит
    // её писатель, а не каждый вызывающий свою формулировку (P1d).
    public const string PromptSectionsResetNotice =
        "свои секции промпта сброшены: сменилась специальность";

    // Признак сброса — ровно тот же, что у мутации в Update: РЕАЛЬНАЯ смена специальности у
    // персоны, у которой слой был. Одна функция на писателя и на ответ: иначе текст «сброшены»
    // мог бы прозвучать о правке, которая ничего не сбрасывала (Г4).
    // requestedKey (B1b) — эффективный ключ новой специальности (встроенный или реестра),
    // сравнивается с эффективным ключом персоны (SpecialtyKey ?? KeyOf(Specialty)).
    internal static bool ResetsPromptSections(Persona persona, string? requestedKey) =>
        !string.IsNullOrWhiteSpace(requestedKey)
        && !string.Equals(PersonaSpecialtyKey(persona), requestedKey.Trim(), StringComparison.OrdinalIgnoreCase)
        && persona.PromptSections is { Count: > 0 };

    // Нормализация слоя секций промпта персоны (разрез 2, §2.2 и Г4) — по образцу NormalizeContract:
    // id — только из каталога SpecialtyPromptPresets, текст — в общем с UI счётчиком лимите
    // SectionTextLimit; дубли id схлопываются (побеждает последняя запись — тот же смысл, что у
    // «последний слот патча побеждает» в MergeContract); пустой override (Enabled == null и текста
    // нет — «ни один параметр не задан») выбрасывается, пустой список → null («всё как у
    // специальности»). Id нормализуется к каталожному (регистронезависимый поиск, канонический
    // вид — из каталога), Text — трим.
    // Ошибки — ArgumentException: та же точка отказа, что у handle в Create/Update, — контроллер
    // отдаёт 400, персона остаётся нетронутой.
    internal static List<PromptSectionOverride>? NormalizePromptSections(List<PromptSectionOverride>? sections)
    {
        if (sections is not { Count: > 0 }) return null;
        var byId = new Dictionary<string, PromptSectionOverride>(StringComparer.OrdinalIgnoreCase);
        foreach (var s in sections)
        {
            if (s is null || !SpecialtyPromptPresets.TryGetSection(s.Id, out var meta))
                throw new ArgumentException($"Неизвестная секция промпта: {s?.Id}");
            if (s.Text?.Length > SpecialtyPromptPresets.SectionTextLimit)
                throw new ArgumentException(
                    $"Текст секции промпта «{meta.Label}» длиннее {SpecialtyPromptPresets.SectionTextLimit} символов");
            var text = TrimToNull(s.Text);
            // Пустой override ничего не меняет в эффективном состоянии — его нет; если той же
            // секции значение уже задано, решает последняя запись (пустая — снимает)
            if (s.Enabled is null && text is null)
            {
                byId.Remove(meta.Id);
                continue;
            }
            byId[meta.Id] = s with { Id = meta.Id, Text = text };
        }
        return byId.Count > 0 ? [.. byId.Values] : null; // порядок — порядок первых упоминаний каталога в запросе
    }

    // --- Потолок контракта персоны ---

    // Весь слой персоны уезжает в claude аргументом --append-system-prompt (ClaudeSession),
    // а командная строка Windows ограничена 32767 символами вместе с остальным промптом хода
    // (контекст проекта, привязки, code graph, recall памяти, дисциплинарный слой). Замер
    // 2026-09-07 по 48 чатам в зоне риска (≥ 28 000): обвязка — ~27 КБ (persona-layer,
    // recall-memory, project-builtin-0, persona-mentions, recall-notes, mcp-tasks, code-graph,
    // voice-mode, mcp-memory, images, mcp-workspace, mcp-personas, persona-bindings,
    // dossier-recall). Раньше комментарий говорил «8-12 КБ остального промпта» — это
    // устарело: по факту обвязки выросли в 2-3 раза за счёт подключения MCP-серверов и
    // recall-каналов. Отсюда потолок самого контракта: 12 000 символов оставляют запас,
    // при котором TurnPromptAssembler.ApplyBudget (задача dc641949) срезает нестабильные
    // секции в порядке code-graph → dossier-recall → recall-notes → recall-memory →
    // persona-mentions и ход укладывается в лимит. Без срезания ~5 КБ уводят из зоны
    // 30-32к все 48 чатов, и ход стартует. Проверяется только на пользовательской записи
    // (PersonasController → UI и MCP personas_create/update); ConnectPantheon с его
    // каталожными регламентами идёт мимо.
    public const int MaxContractChars = 12_000;

    // Суммарный размер контракта: все слоты плюс legacy-SystemPrompt — ровно то, что
    // PersonaPromptBuilder разворачивает в секции системного промпта.
    public static int ContractSize(PersonaContract? contract, string? systemPrompt)
    {
        var size = systemPrompt?.Length ?? 0;
        if (contract is null) return size;
        size += (contract.Character?.Length ?? 0) + (contract.Tone?.Length ?? 0)
            + (contract.OutputFormat?.Length ?? 0) + (contract.Instructions?.Length ?? 0);
        foreach (var list in new[] { contract.MustDo, contract.MustNot, contract.SpeechExamples })
            if (list is not null)
                foreach (var item in list) size += item?.Length ?? 0;
        return size;
    }

    // Превышен ли потолок. current — размер уже сохранённого контракта (0 при создании):
    // существующие раздутые персоны должны продолжать работать и правиться, поэтому запрет
    // срабатывает только на РОСТ сверх лимита — сокращать такой контракт можно всегда.
    public static bool ExceedsContractLimit(
        PersonaContract? contract, string? systemPrompt, int current, out string error)
    {
        var size = ContractSize(contract, systemPrompt);
        error = $"Контракт персоны — {size} символов при потолке {MaxContractChars}. "
            + "Весь характер уезжает в системный промпт хода, и при таком размере запуск чата "
            + "упрётся в лимит командной строки. Сократи слоты (обычно длинна «Инструкция»), "
            + "а подробный регламент держи в заметке или файле проекта.";
        return size > MaxContractChars && size > current;
    }

    // Нормализация пользовательского списка запретов (Custom-профиль):
    // трим, выброс пустых, дедуп; пустой список → null
    internal static List<string>? NormalizeDisallowed(List<string>? tools)
    {
        var clean = tools?.Select(t => t.Trim()).Where(t => t.Length > 0)
            .Distinct(StringComparer.Ordinal).ToList();
        return clean is { Count: > 0 } ? clean : null;
    }

    private static List<string>? CleanList(List<string>? items)
    {
        var clean = items?.Where(i => !string.IsNullOrWhiteSpace(i)).Select(i => i.Trim()).ToList();
        return clean is { Count: > 0 } ? clean : null;
    }

    // Д1 (B1b): нормализация пары «enum + ключ реестра» на записи. Ключ встроенной
    // специальности в SpecialtyKey НЕ хранится (становится enum, ключ = null); непустой
    // ключ реестра означает Specialty = None. Обеспечивает только PersonaManager: REST и
    // MCP приходят сюда через разборщик, но прямой вызов тоже обязан соблюсти инвариант.
    internal static (PersonaSpecialty Specialty, string? SpecialtyKey) NormalizeSpecialtyRef(
        PersonaSpecialty specialty, string? specialtyKey)
    {
        var key = specialtyKey?.Trim();
        if (string.IsNullOrEmpty(key)) return (specialty, null);
        if (SpecialtyCatalog.TryGetByKey(key, out var builtin)) return (builtin.Specialty, null);
        return (PersonaSpecialty.None, key);
    }

    public Persona Create(string userId, string name, string? role, string? description, string? systemPrompt,
        string? model, string? effort, PersonaScope scope, string? projectId,
        string? color, string? greeting, bool memoryEnabled, List<string>? tools = null,
        PersonaContract? contract = null, PersonaAccess access = PersonaAccess.Full,
        List<string>? disallowedTools = null, PersonaSpecialty specialty = PersonaSpecialty.None,
        bool allProjectsAccess = false, string? handle = null,
        string? modelTier = null,
        string? tierStrong = null, string? tierMedium = null, string? tierWeak = null,
        string? effortStrong = null, string? effortMedium = null, string? effortWeak = null,
        bool? lightContext = null, PersonaGender? gender = null, string? sphereId = null,
        bool? inheritsAccess = null, List<PromptSectionOverride>? promptSections = null,
        // B1a: ключ специальности-данных из реестра; null/пусто — ключ выводится из Specialty
        string? specialtyKey = null,
        // Источники наследования роли и аватара (эпик 95956633): null — дефолт
        // по зоне (см. PersonaInheritance.DefaultFor в теле метода)
        PersonaInheritance? inheritance = null)
    {
        // Д1: ключ встроенной специальности в SpecialtyKey не хранится, непустой ключ
        // реестра означает Specialty = None
        var (normalizedSpecialty, normalizedSpecialtyKey) = NormalizeSpecialtyRef(specialty, specialtyKey);
        var persona = new Persona
        {
            OwnerId = userId,
            Name = string.IsNullOrWhiteSpace(name) ? "Персона" : name.Trim(),
            Role = string.IsNullOrWhiteSpace(role) ? null : role.Trim(),
            Description = description,
            SystemPrompt = systemPrompt,
            Contract = NormalizeContract(contract),
            // Стор хранит семейство (opus, не opus[1m]); окно резолвится в рантайме по пулу
            Model = NormalizeModel(model),
            // Уровень модели: мусор и пустая строка — «не задан» (валидация — в контроллере)
            ModelTier = ModelTiers.TryParse(modelTier, out var tier) ? tier : null,
            // Свои модели по уровням (ADR-007 §2): значение ячейки — id модели ИЛИ "preset:{id}".
            // tier:* в ячейке запрещает контроллер; здесь только нормализация.
            TierStrong = NormalizeModel(tierStrong),
            TierMedium = NormalizeModel(tierMedium),
            TierWeak = NormalizeModel(tierWeak),
            // Свои усилия по уровням (фича tier-effort): значение ячейки — усилие из шкалы
            // ModelCellRules.EffortScale (low/medium/high/xhigh/max). Пустая ячейка = «спроси
            // специальность, затем Effort ниже». Нормализация (трим + нижний регистр) — та же,
            // что у ячеек специальности; проверку шкалы выполняет CRUD-сервис до создания.
            EffortStrong = ModelCellRules.NormalizeEffortCell(effortStrong),
            EffortMedium = ModelCellRules.NormalizeEffortCell(effortMedium),
            EffortWeak = ModelCellRules.NormalizeEffortCell(effortWeak),
            Effort = effort,
            Specialty = normalizedSpecialty,
            SpecialtyKey = normalizedSpecialtyKey,
            Scope = scope,
            ProjectId = scope == PersonaScope.Project ? projectId : null,
            SphereId = scope == PersonaScope.Sphere && !string.IsNullOrEmpty(sphereId) ? sphereId : null,
            Greeting = greeting,
            MemoryEnabled = memoryEnabled,
            // Явное false, а не null: null — «решение не принято», его подбирает разовая миграция
            LightContext = lightContext ?? false,
            // Не задан — Unspecified: сигнал рода в промпт не подставляется
            Gender = gender ?? PersonaGender.Unspecified,
            Tools = NormalizeTools(tools),
            Access = access,
            // Свой список запретов имеет смысл только при Custom-профиле
            DisallowedTools = access == PersonaAccess.Custom ? NormalizeDisallowed(disallowedTools) : null,
            // Доступ ко всем проектам имеет смысл только у глобальных персон
            AllProjectsAccess = scope == PersonaScope.Global && allProjectsAccess,
            // Наследование прав от специальности: null — false (MCP, ai/quick-create, ai/team,
            // pantheon/connect флаг не передают → поведение не меняется). true — права при
            // каждой выдаче подставляет шаблон специальности (Hydrate); вызывающий
            // (PersonasCrudService) материализует эффективный шаблон в полях выше —
            // персистентные поля остаются снимком для отката кода
            InheritsAccess = inheritsAccess ?? false,
            // Слой секций промпта (Г4): не передан — null, «всё как у специальности» (поведение
            // pantheon/connect, ai/quick-create, ai/team, Onboarding не меняется); передан —
            // нормализованный набор по каталогу
            PromptSections = NormalizePromptSections(promptSections),
            // Источники наследования роли и аватара (эпик 95956633): не передан —
            // дефолт по зоне: проектная персона наследует оба источника «как у
            // специальности», собственные и сферные остаются со своими значениями
            // (флаг не пишется — их умолчания не меняются)
            Inheritance = PersonaInheritance.Normalize(inheritance)
                ?? PersonaInheritance.DefaultFor(scope),
            Avatar = new PersonaAvatar { Kind = PersonaAvatarKind.Initials, Color = color },
        };
        // Явная непустая роль — значение человека: источник «роль как у специальности»
        // снят (инвариант эпик 95956633: явное действие человека побеждает наследование)
        if (!string.IsNullOrWhiteSpace(role) && persona.Inheritance is { Role: true })
            persona.Inheritance.Role = false;
        // Генерация handle и вставка атомарны: без лока два одновременных Create
        // с одинаковым именем вычислили бы один и тот же слаг (гонка TOCTOU)
        lock (_saveLock)
        {
            if (!string.IsNullOrWhiteSpace(handle))
            {
                var norm = NormalizeHandle(handle);
                if (norm is null || PersonaAgentFileSync.IsReserved(norm)
                    || OccupiedHandles(userId, persona.Scope, persona.ProjectId, null, persona.SphereId).Contains(norm))
                    throw new ArgumentException($"Handle @{handle} занят или невалиден");
                persona.Handle = norm;
                persona.HandleCustom = true;
            }
            else
            {
                persona.Handle = MakeUniqueHandle(persona.Name, userId, persona.Scope,
                    persona.ProjectId, null, persona.Role, persona.SphereId);
            }
            _personas[persona.Id] = persona;
        }
        Save();
        // Проектная персона — член команды проекта; попадает в активность-ленту
        if (persona.Scope == PersonaScope.Project && !string.IsNullOrEmpty(persona.ProjectId))
            _events?.Append(persona.ProjectId, userId, ProjectEventTypes.TeamJoined, "user",
                $"В команде: {PersonaLabel(persona)}", persona.Id);
        OnPersonaCreated?.Invoke(Hydrate(persona));
        return persona;
    }

    // Разовая миграция облегчённого контекста: персонам, у которых решение ещё не принято
    // (LightContext == null), выставляет значение от predicate. Идемпотентна — после прохода
    // null не остаётся, повторный запуск ничего не находит. UpdatedAt не бампаем (как у
    // миграции уровней: иначе перетасовался бы список персон).
    public int MigrateLightContext(Func<Persona, bool> shouldBeLight)
    {
        var migrated = 0;
        lock (_saveLock)
        {
            foreach (var persona in _personas.Values)
            {
                if (persona.LightContext is not null) continue;
                persona.LightContext = shouldBeLight(persona);
                migrated++;
            }
        }
        if (migrated > 0) Save();
        return migrated;
    }

    // Подпись персоны для логов: «Роль (Имя)» либо просто имя.
    // Утилита форматирования переехала в Core как `PersonaLabel.Of` (Этап 5, вынос Tasks):
    // несколько вертикалей (Tasks/Spend/DailyBriefing/Team/Memory) подписывали персону
    // в логах и уведомлениях и ради этого тащили `PersonaManager` целиком. Здесь —
    // тонкий форвардер для совместимости с прежними вызывающими, вычищается в следующих
    // волнах (за рамками данной задачи).
    internal static string PersonaLabel(Persona p) => global::ClaudeHomeServer.Services.PersonaLabel.Of(p);

    // --- Подключаемая команда «Пантеон OmO» (built-in-подход, как у самих OmO) ---

    // Персона владельца, подключённая из каталога по ключу (null — не подключена)
    public Persona? GetByTemplateKey(string userId, string templateKey) =>
        _personas.Values.FirstOrDefault(p => p.OwnerId == userId
            && string.Equals(p.TemplateKey, templateKey, StringComparison.OrdinalIgnoreCase));

    // Идемпотентное подключение ролей пантеона: создаёт ГЛОБАЛЬНЫЕ персоны для ключей,
    // которых у владельца ещё нет (keys == null — все роли каталога). Существующие не трогает.
    public IReadOnlyList<Persona> ConnectPantheon(string userId, IReadOnlyList<string>? keys = null)
    {
        var wanted = keys is { Count: > 0 }
            ? keys.Select(k => OmoPantheonCatalog.Get(k)
                ?? throw new KeyNotFoundException($"Роль пантеона не найдена: {k}")).ToList()
            : OmoPantheonCatalog.All.ToList();

        // Весь connect атомарен: параллельный вызов ждёт и находит уже созданных
        lock (_connectLock)
        {
            var result = new List<Persona>();
            foreach (var t in wanted)
            {
                var existing = GetByTemplateKey(userId, t.Key);
                if (existing is not null) { result.Add(existing); continue; }

                var persona = Create(userId, t.Name, t.Role, t.Description, systemPrompt: null,
                    t.Model, t.Effort, PersonaScope.Global, projectId: null,
                    t.Color, t.Greeting, memoryEnabled: true, t.Tools, t.Contract, t.Access,
                    specialty: t.Specialty,
                    // Роль каталога требует УРОВЕНЬ модели, а не конкретную: слот резолвится
                    // по провайдеру инстанса (см. комментарий к PantheonTemplate.ModelTier)
                    modelTier: t.ModelTier?.ToString().ToLowerInvariant());
                persona.TemplateKey = t.Key;
                persona.TemplateInstructionsHash = HashInstructions(t.Contract.Instructions);
                result.Add(persona);
            }
            Save();
            return result;
        }
    }

    // Авто-обновление регламентов подключённых ролей при изменении каталога (апдейт сервера):
    // нетронутая инструкция (hash совпадает с поставленной) заменяется каталожной; правленная
    // пользователем — «пришпилена» и не трогается (поведение prompt-оверрайдов OmO).
    private void RefreshPantheonInstructions()
    {
        var updated = 0;
        foreach (var persona in _personas.Values)
        {
            if (persona.TemplateKey is null || persona.TemplateInstructionsHash is null) continue;
            var template = OmoPantheonCatalog.Get(persona.TemplateKey);
            if (template?.Contract.Instructions is not { } fresh) continue;

            var current = persona.Contract?.Instructions;
            if (HashInstructions(current) != persona.TemplateInstructionsHash) continue; // пришпилено
            if (current == fresh) continue; // уже актуальна

            persona.Contract ??= new PersonaContract();
            persona.Contract.Instructions = fresh;
            persona.TemplateInstructionsHash = HashInstructions(fresh);
            persona.UpdatedAt = DateTime.UtcNow;
            updated++;
        }
        if (updated > 0)
        {
            Save();
            Console.WriteLine($"[PersonaManager] Пантеон: обновлены регламенты {updated} нетронутых персон(ы)");
        }
    }

    // Перенос зашитого Claude-алиаса пантеонной персоны на уровень модели (B3 приёмки).
    // До этого каталог пинил opus/sonnet/haiku конкретной моделью, и на инстансе, переведённом
    // на стороннего провайдера, такая персона молча уходила в Claude — а её исполнитель задачи
    // упирался в лимит подписки. Алиас и есть уровень, так что смысл роли сохраняется.
    // Трогаем ТОЛЬКО подключённых из каталога (TemplateKey) и только три алиас-значения:
    // конкретную модель, выбранную человеком (kimi-k3, claude-fable-5), не перетираем.
    private void MigratePantheonModelPins()
    {
        var migrated = 0;
        foreach (var persona in _personas.Values)
        {
            if (persona.TemplateKey is null || persona.ModelTier is not null) continue;
            var tier = persona.Model?.Trim().ToLowerInvariant() switch
            {
                "opus" => ModelTier.Strong,
                "sonnet" => ModelTier.Medium,
                "haiku" => ModelTier.Weak,
                _ => (ModelTier?)null,
            };
            if (tier is null) continue;

            persona.Model = null;
            persona.ModelTier = tier;
            persona.UpdatedAt = DateTime.UtcNow;
            migrated++;
        }
        if (migrated > 0)
        {
            Save();
            Console.WriteLine($"[PersonaManager] Пантеон: пины моделей переведены на уровни у {migrated} персон(ы)");
        }
    }

    // Разовая миграция «явная модель персоны → ячейка её рабочего уровня» (15.08.2026):
    // поле «Модель» убрано из формы персоны, настройка модели осталась только в трёх ячейках
    // Сильная/Средняя/Слабая. Persona.Model по приоритету резолва (ModelAssignmentResolver
    // .PersonaModelDetailed, шаг 1) сильнее любых уровней, так что оставленное значение стало бы
    // невидимой из интерфейса настройкой: персона молча ходила бы старой моделью.
    // Уровень-получатель — тот, которым персона фактически работает в своём чате: её ModelTier
    // (живое поле с 09.12.2026 — уровень персоны в цепочке резолва), иначе уровень специальности,
    // иначе дефолт места «Чат с персоной» (chat-persona → Strong). Значение переносится КАК
    // ЕСТЬ (id модели или "preset:{id}") — разворачивать нечего, шаг 1 резолва брал его дословно.
    // Пишем ТОЛЬКО в пустую ячейку: заданная руками ячейка — осознанный выбор человека, её не
    // перетираем. Model при этом всё равно очищается: держать невидимое поле, которое перебивает
    // видимую ячейку, хуже, чем один раз отдать управление ячейке.
    // Идемпотентно: после миграции Model пуст, повторный запуск ничего не находит.
    // UpdatedAt НЕ бампаем — иначе миграция перетасовала бы список персон (как соседние).
    private void MigratePersonaModelToTierCell()
    {
        var migrated = 0;
        foreach (var persona in _personas.Values)
        {
            if (string.IsNullOrWhiteSpace(persona.Model)) continue;
            var value = persona.Model.Trim();
            var tier = persona.ModelTier
                ?? (persona.Specialty != PersonaSpecialty.None
                    ? _specialty?.SpecialtyDefaultTier(persona.OwnerId, persona.Specialty)
                    : null)
                ?? LocalActionCatalog.DefaultTierOf(LocalActionCatalog.ChatPersona)
                ?? ModelTier.Medium;

            var busy = tier switch
            {
                ModelTier.Strong => !string.IsNullOrWhiteSpace(persona.TierStrong),
                ModelTier.Weak => !string.IsNullOrWhiteSpace(persona.TierWeak),
                _ => !string.IsNullOrWhiteSpace(persona.TierMedium),
            };
            if (!busy)
            {
                switch (tier)
                {
                    case ModelTier.Strong: persona.TierStrong = value; break;
                    case ModelTier.Weak: persona.TierWeak = value; break;
                    default: persona.TierMedium = value; break;
                }
            }
            persona.Model = null;
            migrated++;
            _log?.LogInformation(
                "Миграция модели персоны: «{Name}» (owner={Owner}) {Value} → ячейка {Tier}{Skipped}",
                persona.Name, persona.OwnerId, value, tier,
                busy ? " (ячейка занята — значение отброшено)" : "");
        }
        if (migrated > 0)
        {
            Save();
            Console.WriteLine($"[PersonaManager] Миграция: явная модель перенесена в ячейку уровня у {migrated} персон(ы)");
        }
    }

    // Разовая миграция прав персон к наследованию от специальности (разрез §2 «Миграция», A1b):
    // группа персоны совпадает с эффективным шаблоном его специальности → InheritsAccess=true,
    // иначе false — override сохраняется байт в байт. Включается флагом
    // Personas:SpecialtyInheritanceMigration:Enabled (дефолт false: сначала отчёт админской ручки
    // сухого прогона, потом включение). Идемпотентна по маркеру InheritsAccessMigratedAt, а не по
    // данным: после смены шаблона специальности повторный прогон пересчитал бы группу и молча
    // переключил бы наследование — в том числе у прав, которые человек выбрал сам после миграции.
    // Маркер ставится и тем, чьё значение уже верное: решение принято, второй раз его не решаем.
    // A2: в том же пуске у ещё не решённых персон удаляются точные Skill-копии типовых умений
    // профиля специальности (совпадение по SkillName, Mode и Condition, R-A2 M1) — умение теперь
    // наследуется в рантайме.
    // UpdatedAt НЕ бампаем (как соседние миграции) — иначе перетасовался бы список персон.
    // Сбой — лог, без маркера и без записи: стор поднимается на прежних данных.
    internal PersonaSpecialtyMigration.Plan MigrateSpecialtyInheritance()
    {
        if (!_specialtyInheritanceMigration)
            return new PersonaSpecialtyMigration.Plan([], []);

        try
        {
            var plan = PlanOfSpecialtyInheritance();
            var pending = plan.Pending;
            if (pending.Count > 0)
            {
                var now = DateTime.UtcNow;
                lock (_saveLock)
                {
                    foreach (var d in pending)
                    {
                        // Персону могли удалить между снимком и записью — её решение больше не нужно
                        if (!_personas.TryGetValue(d.PersonaId, out var persona)) continue;
                        persona.InheritsAccess = d.InheritsAccess;
                        persona.InheritsAccessMigratedAt = now;
                        // A2 (разрез §2 п.4): Skill-копии типовых умений удаляются — теперь они
                        // наследуются в рантайме (PersonaBindingsService.EffectiveBindings).
                        // Удаление по id из плана: привязку могли править между снимком и записью —
                        // её нет, нечего и удалять. Тот же лок и тот же Save, что у прав.
                        if (d.RemovedSkills.Count > 0 && persona.Bindings is { Count: > 0 } bindings)
                        {
                            var drop = d.RemovedSkills.Select(r => r.BindingId).ToHashSet(StringComparer.Ordinal);
                            var kept = bindings.Where(b => !drop.Contains(b.Id)).ToList();
                            if (kept.Count < bindings.Count) persona.Bindings = kept;
                        }
                    }
                    JsonFileStore.Save(_storePath, _personas.Values.ToList(), JsonOpts);
                }
                _log?.LogInformation(
                    "Миграция прав к наследованию: персон {Total} — наследуют {Inherits}, override {Override}, "
                    + "без эффективного шаблона {NoTemplate}, правка значений {Changes}, "
                    + "ячеек моделей, совпавших со специальностью: {Cells}, "
                    + "Skill-копий умений удалено (теперь наследуются): {Skills}",
                    plan.Decisions.Count, plan.CountOf(PersonaSpecialtyMigration.Group.Inherits),
                    plan.CountOf(PersonaSpecialtyMigration.Group.Override),
                    plan.CountOf(PersonaSpecialtyMigration.Group.NoTemplate), plan.CountChanges(),
                    plan.ModelCells.Count, plan.CountRemovedSkills());
            }
            return plan;
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Миграция прав к наследованию не выполнена — стор поднимается на прежних данных");
            return new PersonaSpecialtyMigration.Plan([], []);
        }
    }

    // Снимок плана под _saveLock — под тем же локом, под которым Update меняет группу прав:
    // отчёт не собирает состояние из середины чужой правки и не перемешивается с миграцией
    private PersonaSpecialtyMigration.Plan PlanOfSpecialtyInheritance()
    {
        lock (_saveLock)
            return PersonaSpecialtyMigration.Build(
                _personas.Values,
                (ownerId, specialty) => SpecialtyTemplatesService.EffectiveAccessTemplate(_specialty, ownerId, specialty),
                _specialty is null
                    ? null
                    : (Func<string, PersonaSpecialty, PersonaSpecialtyMigration.SpecialtyCells?>)CellsOfSpecialty,
                _specialty is null
                    ? null
                    : (Func<string, PersonaSpecialty, IReadOnlyList<SpecialtyDefaultBinding>>)
                        DefaultBindingsOfSpecialty);
    }

    // Типовой профиль умений специальности (A2): та же точка EffectiveDefaultBindings, что
    // читает рантайм (PersonaBindingsService.EffectiveBindings) и материализация
    // (PersonasCrudService.MaterializeDefaultBindingsAsync) — по ней миграция находит копии.
    private IReadOnlyList<SpecialtyDefaultBinding> DefaultBindingsOfSpecialty(
        string ownerId, PersonaSpecialty specialty) =>
        _specialty!.EffectiveDefaultBindings(ownerId, specialty);

    // Ячейки моделей специальности — только для отчёта (A1b их не чистит): тот же слой настроек,
    // что читает боевой резолв (ModelAssignmentResolver.PersonaMatrices)
    private PersonaSpecialtyMigration.SpecialtyCells? CellsOfSpecialty(
        string ownerId, PersonaSpecialty specialty) =>
        _specialty?.TemplateSettings(ownerId, specialty) is { } settings
            ? new PersonaSpecialtyMigration.SpecialtyCells(settings.TierStrong, settings.TierMedium, settings.TierWeak)
            : null;

    // Сухой прогон (админская ручка): отчёт по снимку, ничего не пишет — ни personas.json, ни
    // specialty-settings.json. Флаг не нужен: это способ посмотреть ДО включения миграции
    public PersonaSpecialtyMigration.Plan DryRunSpecialtyInheritance() => PlanOfSpecialtyInheritance();

    // Выполнить миграцию сейчас (админская ручка без перезапуска): тот же путь, что при загрузке
    public PersonaSpecialtyMigration.Plan RunSpecialtyInheritanceMigration() => MigrateSpecialtyInheritance();

    // A1c (разрез §2 «Персистентные…»): после успешного сохранения специальности — переписать
    // персистентные Access/Tools/DisallowedTools её персон с InheritsAccess=true эффективными
    // значениями: снимок для отката кода не должен протухать. Override (false) не трогается:
    // флаг перепроверяется под тем же _saveLock, под которым пишет Update, — персона, параллельно
    // переключённая в «своё», не затирается.
    // Эффективный шаблон читается ОДНИМ снимком вне лока (та же конвенция, что у Hydrate):
    // группа прав внутри одного вызова не рвётся параллельной правкой настроек. None — дефолт
    // кода Full без ограничений (как Hydrate). Одна запись стора на вызов (образец:
    // MigrateSpecialtyInheritance); изменений нет — записи нет. UpdatedAt не бампаем (как
    // соседние системные правки): перематериализация не должна перетасовывать список персон.
    // События не поднимаются: фронт перечитывает персоны после сохранения (контракт шага).
    // Сбой — только лог: ответ ручки специальности перематериализация не валит, исключение
    // наружу не выходит.
    public void RematerializeSpecialtyAccess(PersonaSpecialty specialty)
    {
        if (_specialty is null) return; // нет стора настроек — брать шаблон нечего
        try
        {
            // Резолв стора плоский с v5: ownerId на результат не влияет (разрез §2),
            // меж-владелецный вызов передаёт его пустым. None — явный дефолт кода, как в Hydrate.
            var template = specialty == PersonaSpecialty.None
                ? new SpecialtyTemplate(PersonaAccess.Full, null, null)
                : SpecialtyTemplatesService.EffectiveAccessTemplate(_specialty, "", specialty);
            if (template is null) return; // шаблона нет — наследовать нечего, снимки персон целы

            var access = template.Access;
            var tools = NormalizeTools(template.Tools?.ToList());
            // Инвариант персоны (Create/Update): свой список запретов живёт только при Custom
            var disallowed = access == PersonaAccess.Custom
                ? NormalizeDisallowed(template.DisallowedTools?.ToList())
                : null;

            static bool Same(List<string>? a, List<string>? b) =>
                a is null ? b is null : b is not null && a.SequenceEqual(b);

            var changed = 0;
            lock (_saveLock)
            {
                foreach (var persona in _personas.Values)
                {
                    if (persona.Specialty != specialty) continue;
                    // Флаг проверяется под тем же локом, что и Update: параллельный переход
                    // в override побеждает этот вызов
                    if (!persona.InheritsAccess) continue;
                    if (persona.Access == access && Same(persona.Tools, tools) && Same(persona.DisallowedTools, disallowed))
                        continue; // снимок уже свежий — писать нечего
                    persona.Access = access;
                    persona.Tools = tools;
                    persona.DisallowedTools = disallowed;
                    changed++;
                }
                if (changed > 0)
                    JsonFileStore.Save(_storePath, _personas.Values.ToList(), JsonOpts);
            }
            if (changed > 0)
                _log?.LogInformation("Перематериализация прав специальности {Specialty}: обновлено {Changed} персон(ы)",
                    specialty, changed);
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Перематериализация прав специальности {Specialty} не выполнена — стор остаётся на прежнем снимке",
                specialty);
        }
    }

    internal static string HashInstructions(string? instructions) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(instructions?.Trim() ?? "")));

    public Persona Update(string id, string userId, string? name, string? role, string? description,
        string? systemPrompt, string? model, string? effort, PersonaScope? scope, string? projectId,
        string? color, string? greeting, bool? memoryEnabled, List<string>? tools = null,
        PersonaContract? contract = null, PersonaAccess? access = null,
        List<string>? disallowedTools = null, PersonaSpecialty? specialty = null,
        bool? allProjectsAccess = null, string? handle = null,
        string? modelTier = null,
        string? tierStrong = null, string? tierMedium = null, string? tierWeak = null,
        string? effortStrong = null, string? effortMedium = null, string? effortWeak = null,
        bool? lightContext = null, PersonaGender? gender = null, string? sphereId = null,
        bool? inheritsAccess = null, List<PromptSectionOverride>? promptSections = null,
        // B1b: ключ специальности-данных из реестра (смена на «свою» специальность);
        // null — не менять, встроенная/None меняется параметром specialty
        string? specialtyKey = null,
        // Источники наследования роли и аватара (эпик 95956633): null — не менять;
        // патч мержится пофлагово (null-слот — «не менять»)
        PersonaInheritance? inheritance = null)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");

        // Нормализация слоя секций — ДО мутаций и вне лока: отказ по каталогу или лимиту не должен
        // тронуть персону (тот же порядок, что у валидации handle ниже). null — «не менять»,
        // пустой список — явный сброс к «всё как у специальности» (нормализуется в null)
        var normalizedSections = promptSections is null ? null : NormalizePromptSections(promptSections);

        var oldHandle = persona.Handle;
        // Мутации полей — под _saveLock, чтобы параллельные читатели (Save/enumerate _personas)
        // не видели полу-обновлённую персону. Save/OnPersonaChanged — вне лока (внешний код).
        lock (_saveLock)
        {
            // Эффективный контекст уникальности после этого Update — для валидации handle.
            // Валидируем ДО мутаций полей: при ошибке персона остаётся нетронутой.
            var effScope = scope ?? persona.Scope;
            var effProjectId = effScope == PersonaScope.Project
                ? (scope is not null ? projectId : projectId ?? persona.ProjectId)
                : null;
            var effSphereId = effScope == PersonaScope.Sphere
                ? (scope is not null ? sphereId : sphereId ?? persona.SphereId)
                : null;
            // "" — маркер сброса кастомного handle (авто-генерация ниже); непустой — ручной handle
            string? resolvedHandle = null;
            if (handle is not null)
            {
                if (handle.Trim().Length == 0) resolvedHandle = "";
                else
                {
                    var norm = NormalizeHandle(handle);
                    if (norm is null || PersonaAgentFileSync.IsReserved(norm)
                        || OccupiedHandles(userId, effScope, effProjectId, persona.Id, effSphereId).Contains(norm))
                        throw new ArgumentException($"Handle @{handle} занят или невалиден");
                    resolvedHandle = norm;
                }
            }

            if (name is not null) persona.Name = string.IsNullOrWhiteSpace(name) ? persona.Name : name.Trim();
            if (role is not null) persona.Role = role.Length == 0 ? null : role.Trim();
            if (description is not null) persona.Description = description;
            if (systemPrompt is not null) persona.SystemPrompt = systemPrompt;
            // Мерж по слотам: null-слот — не менять, ""/[] — очистить; все слоты пусты —
            // контракт нормализуется в null
            if (contract is not null) persona.Contract = NormalizeContract(MergeContract(persona.Contract, contract));
            if (model is not null) persona.Model = NormalizeModel(model);
            // Уровень модели: null — не менять, "" (и мусор — его отсекает контроллер) — сбросить
            if (modelTier is not null)
                persona.ModelTier = ModelTiers.TryParse(modelTier, out var tier) ? tier : null;
            // Свои модели по уровням: null — не менять, "" — сбросить, иначе id/preset:{id}
            if (tierStrong is not null) persona.TierStrong = NormalizeModel(tierStrong);
            if (tierMedium is not null) persona.TierMedium = NormalizeModel(tierMedium);
            if (tierWeak is not null) persona.TierWeak = NormalizeModel(tierWeak);
            // Свои усилия по уровням (фича tier-effort): null — не менять (устаревший запрос без
            // новых полей не затирает сохранённое усилие), "" — сбросить (нормализация в null),
            // иначе значение из шкалы ModelCellRules.EffortScale. Проверку шкалы выполняет
            // CRUD-сервис до этого вызова (тот же порядок, что у ячеек моделей).
            if (effortStrong is not null) persona.EffortStrong = ModelCellRules.NormalizeEffortCell(effortStrong);
            if (effortMedium is not null) persona.EffortMedium = ModelCellRules.NormalizeEffortCell(effortMedium);
            if (effortWeak is not null) persona.EffortWeak = ModelCellRules.NormalizeEffortCell(effortWeak);
            if (effort is not null) persona.Effort = effort.Length == 0 ? null : effort;
            // Специальность (функциональная роль): null — не менять; None — сбросить явно.
            // «Смена» — только реальная разница значений: тот же признак, что у
            // SpecialtyTemplatesService.Apply (та же специальность — не смена, права не трогает).
            // Слой секций промпта (Г4): null — не менять; список — нормализованный набор по
            // каталогу (пустой → null, «всё как у специальности»); при РЕАЛЬНОЙ смене специальности
            // сбрасывается целиком (§2.3, временное решение вопроса Андрею №2): тексты секций
            // ролевые — под новой специальностью они бессмысленны. Порядок внутри одного лока —
            // сброс, запись новых секций, затем специальность: «Update с секциями и новой
            // специальностью» = «секции поверх новой специальности», а не старой; промежуточного
            // «специальность уже новая, старый слой ещё висит» нет вовсе — P1c наложил бы его
            // поверх новой. Соседние поля не теряются: обе правки — под одним _saveLock, итог
            // гонки «смена специальности ∥ свои секции» — одна из двух сериализаций целиком.
            // Признак — ResetsPromptSections: та же функция, которой ответ REST/MCP (P1d)
            // сообщает сброс человеку; без слоя в записи сбрасывать нечего — мутация молчит.
            // Специальность (B1b): задан ровно один из параметров — specialty (встроенная/None)
            // либо specialtyKey (ключ реестра); Д1 нормализует пару. «Смена» — сравнение
            // эффективных ключей (SpecialtyKey ?? KeyOf(Specialty)).
            var specialtyChanged = false;
            if (specialtyKey is not null)
            {
                var normalized = NormalizeSpecialtyRef(PersonaSpecialty.None, specialtyKey);
                var newKey = normalized.SpecialtyKey ?? SpecialtyCatalog.KeyOf(normalized.Specialty);
                if (ResetsPromptSections(persona, newKey)) persona.PromptSections = null;
                specialtyChanged = !string.Equals(PersonaSpecialtyKey(persona), newKey,
                    StringComparison.OrdinalIgnoreCase);
                persona.Specialty = normalized.Specialty;
                persona.SpecialtyKey = normalized.SpecialtyKey;
            }
            else if (specialty is not null)
            {
                var newKey = SpecialtyCatalog.KeyOf(specialty.Value);
                if (ResetsPromptSections(persona, newKey)) persona.PromptSections = null;
                specialtyChanged = !string.Equals(PersonaSpecialtyKey(persona), newKey,
                    StringComparison.OrdinalIgnoreCase);
                persona.Specialty = specialty.Value;
                persona.SpecialtyKey = null;
            }
            if (promptSections is not null) persona.PromptSections = normalizedSections;
            // База «секции просмотрены» привязана к набору СТАРОЙ специальности: после смены хеш
            // другой, и без сброса все секции получили бы ложное «обновилось от специальности».
            if (specialtyChanged) persona.SectionsSeenVersion = null;
            if (scope is not null)
            {
                persona.Scope = scope.Value;
                persona.ProjectId = scope.Value == PersonaScope.Project ? projectId : null;
                persona.SphereId = scope.Value == PersonaScope.Sphere && !string.IsNullOrEmpty(sphereId) ? sphereId : null;
                // Доступ ко всем проектам имеет смысл только у глобальных персон
                if (scope.Value == PersonaScope.Project) persona.AllProjectsAccess = false;
            }
            else
            {
                if (projectId is not null && persona.Scope == PersonaScope.Project)
                    persona.ProjectId = projectId;
                if (!string.IsNullOrEmpty(sphereId) && persona.Scope == PersonaScope.Sphere)
                    persona.SphereId = sphereId;
            }
            if (color is not null) persona.Avatar.Color = color.Length == 0 ? null : color;
            if (greeting is not null) persona.Greeting = greeting.Length == 0 ? null : greeting;
            if (memoryEnabled is not null) persona.MemoryEnabled = memoryEnabled.Value;
            if (lightContext is not null) persona.LightContext = lightContext.Value;
            // Наследование прав (A1d): null — не менять (частичный PUT не сбрасывает флаг);
            // запись — в объект из GetRaw под тем же _saveLock, что и остальные поля:
            // гидратированная копия из Hydrate наружу не пишется, её правка пропала бы (A1a)
            if (inheritsAccess is not null)
            {
                // true → false: фиксируем момент копирования прав; повторное включение — сброс
                if (persona.InheritsAccess && !inheritsAccess.Value) persona.AccessCopiedAt = DateTime.UtcNow;
                else if (inheritsAccess.Value) persona.AccessCopiedAt = null;
                persona.InheritsAccess = inheritsAccess.Value;
            }
            // Источники наследования роли и аватара (эпик 95956633): null — не менять
            // (запись без признака остаётся с собственными значениями, частичная
            // правка флаг не переворачивает); патч мержится пофлагово — независимые
            // источники не трогают друг друга. Различитель и @handle при этом НЕ
            // пересчитываются: закреплены при создании (эпик 95956633)
            if (inheritance is not null)
                persona.Inheritance = PersonaInheritance.Merge(persona.Inheritance, inheritance);
            // Явная непустая роль ЭТОГО обновления — значение человека: источник
            // «роль как у специальности» снят (инвариант эпик 95956633). Пустая роль
            // (сброс) флаг НЕ снимает; ПЕРЕДАННАЯ НЕПУСТАЯ роль снимает — не любое
            // непустое значение в записи: иначе явный патч флага {Role:true} (возврат
            // к «как у специальности», дефект eb8856f6) тут же снимался бы же правилом,
            // и вернуть источник было бы нечем — «возврат только через явную патч-запись
            // флага» выполнялось бы лишь при пустой роли
            if (role is not null && !string.IsNullOrWhiteSpace(persona.Role)
                && persona.Inheritance is { Role: true })
                persona.Inheritance.Role = false;
            // null — не менять; явный Unspecified — сбросить сигнал рода
            if (gender is not null) persona.Gender = gender.Value;
            // null — не менять; список — установить (полный набор нормализуется в null)
            if (tools is not null) persona.Tools = NormalizeTools(tools);
            // Профиль доступа: null — не менять; свой список запретов живёт только при Custom
            if (access is not null) persona.Access = access.Value;
            if (disallowedTools is not null) persona.DisallowedTools = NormalizeDisallowed(disallowedTools);
            if (persona.Access != PersonaAccess.Custom) persona.DisallowedTools = null;
            // null — не менять; иначе — только для глобальной персоны (после применения scope выше)
            if (allProjectsAccess is not null)
                persona.AllProjectsAccess = allProjectsAccess.Value && persona.Scope == PersonaScope.Global;

            // Handle: ручной ввод приоритетен; сброс ("") → авто-генерация; иначе авто-починка,
            // если смена scope/projectId столкнула авто-handle с чужим в новом контексте.
            if (resolvedHandle == "")
            {
                persona.HandleCustom = false;
                persona.Handle = MakeUniqueHandle(persona.Name, userId, persona.Scope,
                    persona.ProjectId, persona.Id, persona.Role, persona.SphereId);
            }
            else if (resolvedHandle is not null)
            {
                persona.Handle = resolvedHandle;
                persona.HandleCustom = true;
            }
            else if (!persona.HandleCustom
                     && OccupiedHandles(userId, persona.Scope, persona.ProjectId, persona.Id, persona.SphereId).Contains(persona.Handle))
            {
                persona.Handle = MakeUniqueHandle(persona.Name, userId, persona.Scope,
                    persona.ProjectId, persona.Id, persona.Role, persona.SphereId);
            }
            persona.UpdatedAt = DateTime.UtcNow;
        }
        Save();
        // Сначала чистка старых .md по прежнему handle, затем запись новых через OnPersonaChanged
        if (!string.Equals(oldHandle, persona.Handle, StringComparison.Ordinal))
            OnPersonaHandleChanged?.Invoke(persona, oldHandle);
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return Hydrate(persona);
    }

    // Голос персоны в голосовом режиме; сохранение мгновенное. Пустой объект (ни голоса,
    // ни роли, ни темпа) нормализуется в null — так форма сбрасывает голос к дефолту
    // инстанса, не изобретая отдельного маркера «сбросить».
    //
    // Отдельным методом, а не очередным параметром Update: там их уже больше двадцати,
    // и двадцать пятый позиционный аргумент ради голоса — плохой шов.
    public Persona SetVoice(string id, string userId, PersonaVoice? voice)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        lock (_saveLock)
        {
            // Имя голоса нормализуем к каноническому: алиас в сторе означал бы, что форма
            // не найдёт его в списке и покажет «голос не выбран» у настроенной персоны
            if (voice is { IsEmpty: false })
                voice.Voice = Services.Tts.TtsVoiceCatalog.Canonical(voice.Voice) ?? voice.Voice;
            persona.Voice = voice is { IsEmpty: false } ? voice : null;
            persona.UpdatedAt = DateTime.UtcNow;
        }
        Save();
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return Hydrate(persona);
    }

    // Полная замена привязок персоны (фича persona-bindings); сохранение мгновенное.
    // Пустой список нормализуется в null (поведение как без привязок).
    public Persona UpdateBindings(string id, string userId, List<PersonaBinding>? bindings)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        lock (_saveLock)
        {
            persona.Bindings = bindings is { Count: > 0 } ? bindings : null;
            persona.UpdatedAt = DateTime.UtcNow;
        }
        Save();
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return Hydrate(persona);
    }

    // Добавление одной привязки к набору (W3-B5a, POST {id}/bindings): список строится
    // под _saveLock из ТЕКУЩЕГО значения — снимок вызывающего не основа записи.
    // Иначе две одновременные записи (владелец и редактор) перечёркивают друг друга:
    // UpdateBindings пишет список целиком, и additive-вызов поверх его снимка —
    // классическая потерянная правка. Полная замена — остаётся за UpdateBindings.
    public Persona AppendBinding(string id, string userId, PersonaBinding binding)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        lock (_saveLock)
        {
            persona.Bindings = [.. persona.Bindings ?? [], binding];
            persona.UpdatedAt = DateTime.UtcNow;
        }
        Save();
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return Hydrate(persona);
    }

    // Правка одной привязки (W3-B5a доработка, PUT {id}/bindings/{bindingId}; возврат ревью
    // 5a794ef5): read-modify-write под _saveLock, как AppendBinding — поиск, мутация и запись
    // атомарны относительно одновременных AppendBinding/RemoveBinding. Прежняя форма
    // (контроллер мутировал найденный объект и писал весь список) затирала привязку,
    // добавленную параллельным POST после момента снятия списка. Возвращает изменённую
    // привязку; null — персоны или привязки уже нет (гонка с удалением: 404, а не 500).
    public PersonaBinding? UpdateBinding(string id, string userId, string bindingId,
        Action<PersonaBinding> mutate)
    {
        var persona = GetRaw(id, userId);
        if (persona is null) return null;
        PersonaBinding? updated = null;
        lock (_saveLock)
        {
            var current = persona.Bindings?.FirstOrDefault(b => b.Id == bindingId);
            if (current is null) return null;
            mutate(current);
            current.UpdatedAt = DateTime.UtcNow;
            persona.UpdatedAt = DateTime.UtcNow;
            updated = current;
        }
        Save();
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return updated;
    }

    // Удаление одной привязки (W3-B5a доработка, DELETE {id}/bindings/{bindingId}): тот же
    // read-modify-write под _saveLock из текущего значения. Пустой список нормализуется
    // в null (как UpdateBindings). false — персоны или привязки уже нет.
    public bool RemoveBinding(string id, string userId, string bindingId)
    {
        var persona = GetRaw(id, userId);
        if (persona is null) return false;
        lock (_saveLock)
        {
            if (persona.Bindings?.Any(b => b.Id == bindingId) != true) return false;
            var kept = persona.Bindings!.Where(b => b.Id != bindingId).ToList();
            persona.Bindings = kept.Count > 0 ? kept : null;
            persona.UpdatedAt = DateTime.UtcNow;
        }
        Save();
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return true;
    }

    // Полная замена правил автоматизации персоны (событийно-управляемая проактивность);
    // сохранение мгновенное. Пустой список → null (поведение как без правил).
    // Конфигурация только: runtime-состояние (LastFiredAt/счётчики/снапшоты) живёт отдельно
    // в PersonaAutomationService, чтобы не переписывать personas.json на каждом тике.
    public Persona UpdateRules(string id, string userId, List<PersonaAutomationRule>? rules)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        lock (_saveLock)
        {
            if (rules is { Count: > 0 })
            {
                // Пустое условие нормализуется в null (как пустой контракт/набор инструментов)
                foreach (var r in rules)
                    if (r.Condition is { } c && c.IsEmpty) r.Condition = null;
                persona.AutomationRules = rules;
            }
            else persona.AutomationRules = null;
            persona.UpdatedAt = DateTime.UtcNow;
        }
        Save();
        OnPersonaChanged?.Invoke(Hydrate(persona));
        return Hydrate(persona);
    }

    // Массовый сброс СВОИХ уровней персон владельца («Сбросить исключения», scope=owner):
    // снимает TierStrong/TierMedium/TierWeak и EffortStrong/EffortMedium/EffortWeak там, где
    // они заданы — ячейка усилия пара ячейке модели того же уровня, сброс снимает их вместе
    // (то же правило, что у StripTiers стора специальностей). Model и ModelTier не трогает —
    // это другая ось настройки. UpdatedAt НЕ бампается: по нему сортируется список персон,
    // иначе массовый жест перетасовал бы его человеку. apply = false — предпросмотр.
    // Возвращает изменённые персоны (у предпросмотра — те, что изменятся).
    public IReadOnlyList<Persona> ResetTierMatrices(string userId, bool apply)
    {
        var changed = new List<Persona>();
        // Мутации — под _saveLock (как Update/Delete), Save и события — вне его
        lock (_saveLock)
        {
            foreach (var p in _personas.Values.Where(x => x.OwnerId == userId).OrderByDescending(x => x.UpdatedAt).ToList())
            {
                if (string.IsNullOrWhiteSpace(p.TierStrong) && string.IsNullOrWhiteSpace(p.TierMedium)
                    && string.IsNullOrWhiteSpace(p.TierWeak)
                    && string.IsNullOrWhiteSpace(p.EffortStrong) && string.IsNullOrWhiteSpace(p.EffortMedium)
                    && string.IsNullOrWhiteSpace(p.EffortWeak)) continue;
                changed.Add(p);
                if (!apply) continue;
                p.TierStrong = null;
                p.TierMedium = null;
                p.TierWeak = null;
                p.EffortStrong = null;
                p.EffortMedium = null;
                p.EffortWeak = null;
            }
        }
        if (!apply || changed.Count == 0) return changed;
        Save();
        foreach (var p in changed) OnPersonaChanged?.Invoke(Hydrate(p));
        _log?.LogInformation("Сброшены свои уровни моделей и усилия у {Count} персон (owner={Owner})",
            changed.Count, userId);
        return changed;
    }

    // Установить сгенерированный аватар-картинку. Оригинал/кроп загруженного файла
    // при этом теряют смысл — чистим (и файл оригинала тоже).
    public Persona SetAvatarImage(string id, string userId, string imageFile)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        DeleteAvatarAssets(id, persona.Avatar.ImageFile, keep: null);
        DeleteAsset(id, persona.Avatar.OriginalFile, keep: null);
        persona.Avatar.Kind = PersonaAvatarKind.Image;
        persona.Avatar.ImageFile = imageFile;
        persona.Avatar.OriginalFile = null;
        persona.Avatar.Crop = null;
        // Явная смена аватара — действие человека побеждает наследование: источник
        // «картинка как у специальности» снят (инвариант эпик 95956633: наследование
        // действует, пока человек не переопределил). У персон без признака нечего снимать
        if (persona.Inheritance is { Avatar: true }) persona.Inheritance.Avatar = false;
        persona.UpdatedAt = DateTime.UtcNow;
        Save();
        return Hydrate(persona);
    }

    // Загруженный аватар: кропнутая картинка + оригинал (для перекропа) + параметры кропа.
    // Прежние avatar-*/original-* файлы (включая миниатюры) удаляются.
    public Persona SetAvatarUploaded(string id, string userId, string imageFile, string originalFile,
        AvatarCropState? crop)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        DeleteAvatarAssets(id, persona.Avatar.ImageFile, keep: imageFile);
        DeleteAsset(id, persona.Avatar.OriginalFile, keep: originalFile);
        persona.Avatar.Kind = PersonaAvatarKind.Image;
        persona.Avatar.ImageFile = imageFile;
        persona.Avatar.OriginalFile = originalFile;
        persona.Avatar.Crop = crop;
        // Явная смена аватара — действие человека побеждает наследование: источник
        // «картинка как у специальности» снят (см. SetAvatarImage)
        if (persona.Inheritance is { Avatar: true }) persona.Inheritance.Avatar = false;
        persona.UpdatedAt = DateTime.UtcNow;
        Save();
        return Hydrate(persona);
    }

    // Перекроп существующего оригинала: заменяется только кропнутая картинка и параметры;
    // прежняя картинка с её миниатюрами удаляется.
    public Persona SetAvatarRecropped(string id, string userId, string imageFile, AvatarCropState? crop)
    {
        var persona = GetRaw(id, userId)
            ?? throw new KeyNotFoundException($"Персона не найдена: {id}");
        DeleteAvatarAssets(id, persona.Avatar.ImageFile, keep: imageFile);
        persona.Avatar.Kind = PersonaAvatarKind.Image;
        persona.Avatar.ImageFile = imageFile;
        persona.Avatar.Crop = crop;
        // Явная смена аватара — действие человека побеждает наследование: источник
        // «картинка как у специальности» снят (см. SetAvatarImage)
        if (persona.Inheritance is { Avatar: true }) persona.Inheritance.Avatar = false;
        persona.UpdatedAt = DateTime.UtcNow;
        Save();
        return Hydrate(persona);
    }

    // Удалить файл-ассет персоны (кроме keep); ошибки удаления не критичны
    private void DeleteAsset(string personaId, string? file, string? keep)
    {
        if (string.IsNullOrEmpty(file) || file == keep) return;
        try { File.Delete(SafePath.Join(AssetsDir, Path.Combine(personaId, file))); } catch { /* не критично */ }
    }

    // Удалить файл аватара и ВСЕ его миниатюры (64/128/256): зовётся при замене аватара
    // (upload/recrop/select) — старое имя больше не ссылается, и его миниатюры осирали бы.
    public void DeleteAvatarAssets(string personaId, string? imageFile, string? keep = null)
    {
        if (string.IsNullOrEmpty(imageFile) || imageFile == keep) return;
        DeleteAsset(personaId, imageFile, keep: null);
        foreach (var step in ImageAssetHelper.AvatarThumbSteps)
        {
            var thumb = ImageAssetHelper.AvatarThumbName(imageFile, step);
            if (thumb is null) continue;
            try { File.Delete(SafePath.Join(AssetsDir, Path.Combine(personaId, thumb))); } catch { /* не критично */ }
        }
    }

    public bool Delete(string id, string userId)
    {
        // Проверка владельца + удаление из словаря — атомарно под _saveLock (консистентно
        // с генерацией handle в Create и снапшотом в Save). Чистка ассетов/Save — вне лока.
        string? projectId = null;
        string? label = null;
        Persona? deleted;
        lock (_saveLock)
        {
            deleted = GetRaw(id, userId);
            if (deleted is null) return false;
            // Запоминаем проектную принадлежность до удаления — для лога команды проекта
            if (deleted.Scope == PersonaScope.Project && !string.IsNullOrEmpty(deleted.ProjectId))
            {
                projectId = deleted.ProjectId;
                label = PersonaLabel(deleted);
            }
            _personas.TryRemove(id, out _);
        }
        if (projectId is not null && label is not null)
            _events?.Append(projectId, userId, ProjectEventTypes.TeamLeft, "user", $"Из команды: {label}", id);
        // Чистим ассеты персоны (аватар)
        try
        {
            var dir = SafePath.Join(AssetsDir, id);
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
        catch { /* не критично */ }
        Save();
        OnPersonaDeleted?.Invoke(deleted);
        return true;
    }

    // Зона уникальности handle. Глобальная персона видна и пишет файлы сабагентов во ВСЕ
    // проекты владельца — её handle не должен пересекаться ни с кем. Проектная конфликтует
    // только с глобальными и проектными СВОЕГО проекта (файлы в разных корнях, per-turn
    // контекст их не сводит вместе) — проектные других проектов могут делить handle.
    // Персона сферы конфликтует с глобальными, со своей сферой и с проектными персонами проектов
    // сферы; проектная — дополнительно с персонами сферы своего проекта.
    private HashSet<string> OccupiedHandles(string userId, PersonaScope scope, string? projectId, string? excludeId,
        string? sphereId = null)
    {
        var scoped = _personas.Values.Where(p => p.OwnerId == userId && p.Id != excludeId);
        if (scope == PersonaScope.Sphere)
        {
            var sphereProjects = (string.IsNullOrEmpty(sphereId) ? [] : _spheres?.ProjectsOf(userId, sphereId) ?? [])
                .ToHashSet(StringComparer.Ordinal);
            scoped = scoped.Where(p => p.Scope == PersonaScope.Global
                || PersonaZone.IsSphereTeam(p, sphereId)
                || (PersonaZone.OwnProjectId(p) is { } pid && sphereProjects.Contains(pid)));
        }
        else if (scope != PersonaScope.Global)
        {
            var ownSphere = SphereOfProject(userId, projectId);
            scoped = scoped.Where(p => p.Scope == PersonaScope.Global
                || PersonaZone.IsProjectTeam(p, projectId)
                || (ownSphere is not null && PersonaZone.IsSphereTeam(p, ownSphere)));
        }
        return scoped.Select(p => p.Handle).ToHashSet(StringComparer.OrdinalIgnoreCase);
    }

    // Пересекаются ли зоны уникальности двух персон одного владельца (тогда одинаковый handle —
    // это коллизия). Глобальная видна везде → пересекается с любой; две проектные — только внутри
    // одного проекта; сферная — со своей сферой и проектными персонами её проектов. Симметрично.
    private bool InUniquenessZone(Persona a, Persona b)
    {
        if (a.OwnerId != b.OwnerId) return false;
        if (a.Scope == PersonaScope.Global || b.Scope == PersonaScope.Global) return true;
        if (a.Scope == PersonaScope.Sphere && b.Scope == PersonaScope.Sphere) return a.SphereId == b.SphereId;
        if (a.Scope == PersonaScope.Sphere || b.Scope == PersonaScope.Sphere)
        {
            var (sphere, project) = a.Scope == PersonaScope.Sphere ? (a, b) : (b, a);
            return SphereOfProject(sphere.OwnerId, project.ProjectId) is { } sid && sid == sphere.SphereId;
        }
        return a.ProjectId == b.ProjectId;
    }

    // Уникальный В КОНТЕКСТЕ slug из имени. При коллизии — осмысленный суффикс из роли
    // (masha-analitik), затем числовой (masha-2). Зону уникальности задаёт OccupiedHandles.
    private string MakeUniqueHandle(string name, string userId, PersonaScope scope,
        string? projectId, string? excludeId, string? role, string? sphereId = null)
    {
        var baseSlug = Slugify(name);
        if (baseSlug.Length == 0) baseSlug = "agent";
        var occupied = OccupiedHandles(userId, scope, projectId, excludeId, sphereId);
        if (!occupied.Contains(baseSlug)) return baseSlug;

        // Осмысленный суффикс из роли — вместо безликой цифры
        var roleSlug = Slugify(role ?? "");
        if (roleSlug.Length > 0 && !roleSlug.Equals(baseSlug, StringComparison.OrdinalIgnoreCase))
        {
            var byRole = $"{baseSlug}-{roleSlug}";
            if (!occupied.Contains(byRole)) return byRole;
        }
        for (var i = 2; ; i++)
        {
            var candidate = $"{baseSlug}-{i}";
            if (!occupied.Contains(candidate)) return candidate;
        }
    }

    // Нормализация пользовательского handle: тот же slug-алгоритм, что и автоген (транслит
    // кириллицы, латиница/цифры, дефисы). null — если после нормализации пусто.
    public static string? NormalizeHandle(string? handle)
    {
        if (string.IsNullOrWhiteSpace(handle)) return null;
        var slug = Slugify(handle.Trim().TrimStart('@'));
        return slug.Length == 0 ? null : slug;
    }

    // Свободен ли handle для ручного ввода: валиден, не зарезервирован встроенным агентом CLI
    // и не занят другой персоной в её зоне уникальности.
    public bool IsHandleAvailable(string userId, string handle, PersonaScope scope,
        string? projectId, string? excludeId)
    {
        var norm = NormalizeHandle(handle);
        if (norm is null || PersonaAgentFileSync.IsReserved(norm)) return false;
        return !OccupiedHandles(userId, scope, projectId, excludeId).Contains(norm);
    }

    // Свободен ли handle в зоне уникальности персоны СФЕРЫ (сфера ∪ глобальные ∪ проектные персоны её проектов)
    public bool IsHandleAvailableForSphere(string userId, string handle, string sphereId, string? excludeId)
    {
        var norm = NormalizeHandle(handle);
        if (norm is null || PersonaAgentFileSync.IsReserved(norm)) return false;
        return !OccupiedHandles(userId, PersonaScope.Sphere, null, excludeId, sphereId).Contains(norm);
    }

    // Лёгкий клон персоны с другим handle — чтобы PersonaAgentFileSync.ResolvePaths указал на
    // СТАРЫЕ файлы сабагента (для их удаления при переименовании handle / миграции).
    public static Persona WithHandle(Persona p, string handle) => new()
    {
        Id = p.Id,
        OwnerId = p.OwnerId,
        Scope = p.Scope,
        ProjectId = p.ProjectId,
        Handle = handle,
    };

    // Транслитерация кириллицы для slug: без неё русские имена давали handle «agent»,
    // и @упоминания превращались в безликие @agent-2. Сам алгоритм живёт в спине
    // (`Slugifier`, Этап 3) — здесь тонкий forwarding: имя зовут из десятка мест этого
    // класса плюс `GitServerService` (имена репозиториев) и `SessionManager` (имена ветвей
    // и папок worktree). Стиль «х»→«h» зафиксирован: handle персистятся в personas.json
    // и в @упоминаниях, смена буквы переименовала бы существующие персоны.
    // public: переиспользуется GitServerService для имён репозиториев (транслит кириллицы)
    public static string Slugify(string s) => Slugifier.Slugify(s, Slugifier.XStyle.H);

    private void Load()
    {
        var list = JsonFileStore.Load<List<Persona>>(_storePath, JsonOpts);
        if (list is null) return;

        // Проход 1: вставить всех как есть — генерация handle ниже должна видеть
        // ВСЕ занятые handle, иначе legacy-персона без handle могла занять чужой
        foreach (var p in list)
        {
            p.Avatar ??= new PersonaAvatar();
            _personas[p.Id] = p;
        }

        var changed = false;

        // Проход 2: миграция legacy-персон без handle (детерминированно по CreatedAt)
        foreach (var p in _personas.Values.Where(p => string.IsNullOrEmpty(p.Handle))
                     .OrderBy(p => p.CreatedAt).ToList())
        {
            p.Handle = MakeUniqueHandle(p.Name, p.OwnerId, p.Scope, p.ProjectId, p.Id, p.Role, p.SphereId);
            changed = true;
        }

        // Проход 3: самолечение КОНТЕКСТНЫХ дублей (глобальные между собой + проектные внутри
        // одного проекта). Cross-project дубли проектных персон легитимны — не трогаем. Идём по
        // CreatedAt: старейшая держит handle, младшим (конфликтующим с уже закреплёнными в их
        // зоне уникальности) перегенерируется. Ручной handle (HandleCustom) не переопределяем.
        var processed = new List<Persona>();
        foreach (var p in _personas.Values.OrderBy(p => p.CreatedAt).ToList())
        {
            if (p.HandleCustom || string.IsNullOrEmpty(p.Handle)) { processed.Add(p); continue; }
            var conflict = processed.Any(q => InUniquenessZone(p, q)
                && string.Equals(q.Handle, p.Handle, StringComparison.OrdinalIgnoreCase));
            if (conflict)
            {
                var old = p.Handle;
                p.Handle = MakeUniqueHandle(p.Name, p.OwnerId, p.Scope, p.ProjectId, p.Id, p.Role, p.SphereId);
                _log?.LogWarning("Дубль handle в контексте у владельца {OwnerId}: «{Name}» @{Old} → @{New}",
                    p.OwnerId, p.Name, old, p.Handle);
                changed = true;
            }
            processed.Add(p);
        }

        if (changed) Save();
    }

    // Одноразовая миграция под контекстное правило: снимает ЛИШНИЙ числовой суффикс с handle
    // (masha-2 → masha), если базовый свободен в зоне уникальности персоны. ТОЛЬКО суффикс:
    // «тело» handle не пересчитывается по имени, иначе осмысленные короткие handle (@mark у
    // «Марк Слиянский») превратились бы в длинные @mark-sliyanskiy. Детерминированно по CreatedAt
    // (старейшая с данной базой держит её). Идемпотентно: повторный вызов на минимизированных
    // данных возвращает пустой список. Ручной handle (HandleCustom) не трогает. Возвращает пары
    // (персона, старый handle) — вызывающий чистит по ним старые .md-файлы сабагентов.
    public IReadOnlyList<(Persona Persona, string OldHandle)> MigrateContextualHandles()
    {
        var renamed = new List<(Persona, string)>();
        lock (_saveLock)
        {
            foreach (var p in _personas.Values.OrderBy(p => p.CreatedAt).ToList())
            {
                if (p.HandleCustom || string.IsNullOrEmpty(p.Handle)) continue;
                // Снимаем только числовой хвост «-N»; тело handle не меняем
                var m = SuffixRe.Match(p.Handle);
                if (!m.Success) continue;
                var baseSlug = m.Groups[1].Value;
                // База не должна быть зарезервирована и должна быть свободна в контексте персоны
                if (PersonaAgentFileSync.IsReserved(baseSlug)) continue;
                if (OccupiedHandles(p.OwnerId, p.Scope, p.ProjectId, p.Id, p.SphereId).Contains(baseSlug)) continue;
                var old = p.Handle;
                p.Handle = baseSlug;
                p.UpdatedAt = DateTime.UtcNow;
                renamed.Add((p, old));
                _log?.LogInformation("Миграция handle {OwnerId}: «{Name}» @{Old} → @{New}",
                    p.OwnerId, p.Name, old, baseSlug);
            }
            if (renamed.Count > 0)
                JsonFileStore.Save(_storePath, _personas.Values.ToList(), JsonOpts);
        }
        return renamed;
    }

    // Числовой суффикс handle: «masha-2» → база «masha»
    private static readonly System.Text.RegularExpressions.Regex SuffixRe =
        new(@"^(.+)-\d+$", System.Text.RegularExpressions.RegexOptions.Compiled);

    private void Save()
    {
        lock (_saveLock)
            JsonFileStore.Save(_storePath, _personas.Values.ToList(), JsonOpts);
    }
}
