using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Hubs;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR;
using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Controllers;

[ProjectCapability(ProjectCapabilityArea.Platform, ProjectKey = "id")]
[ApiController]
[Authorize]
[Route("api/projects")]
public class ProjectsController(ProjectManager projects, SessionManager sessions, AppSettingsService appSettings, UserStore users, UserHomeResolver homes, WorkspaceKnowledgeStore wkStore, ProjectEventLogService events, TeamMemoryService teamMemory, KnowledgeService knowledge, PersonaManager personas, SphereManager spheres, ClaudeHomeServer.Services.Git.GitService git, ClaudeHomeServer.Services.Git.GitServerService gitServer, ClaudeHomeServer.Services.ProjectIcons.ProjectIconGlyphService iconGlyphs, Services.Mcp.McpRegistry mcpRegistry, ChatArchiveService autoArchive, ProjectDeletionService deletion, ILogger<ProjectsController> logger, IHubContext<SessionHub> hub, INoteSemanticIndex? notesKb = null, ClaudeHomeServer.Services.Execution.IDeviceExecChannel? deviceExec = null, ClaudeHomeServer.Services.Execution.IDeviceRelayChannel? deviceRelay = null, ClaudeHomeServer.Services.Execution.IDeviceFolderBindChannel? deviceFolders = null) : ControllerBase
{
    // DefaultMapInboundClaims = false → sub не ремапится в NameIdentifier, читаем напрямую
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Ключ хранилищ проектных действий — только арендатор из RequestScope ([ProjectScope]), не вызывающий
    private string TenantId => HttpContext.GetRequestScope().TenantOwnerId;

    private Task BroadcastTeamMemory(string action, string projectId, string? entryId = null) =>
        hub.Clients.Group(SessionHubBroadcaster.ProjectGroup(projectId)).SendAsync("message", new TeamMemoryChangedMessage(action, projectId, entryId));

    private object WithCount(Project p) => WithCount(p, folderNotice: null);

    // folderNotice — строка «Папка … создана и разрешена агенту» из ответа создания и перепривязки
    private object WithCount(Project p, string? folderNotice)
    {
        // Путь показываем относительно домашней папки владельца — с учётом override она может
        // не совпадать с DefaultProjectsPath (иначе получилось бы «..\..\GIT\myproj»)
        var basePath = homes.Resolve(users.GetById(p.OwnerId!)) ?? appSettings.Get().DefaultProjectsPath;
        // У локального проекта путь — на устройстве, относительно серверной домашней папки он не считается
        var relativePath = string.IsNullOrEmpty(basePath) || !ProjectCapabilities.FilesOnServer(p)
            ? p.RootPath : Path.GetRelativePath(basePath, p.RootPath);
        var device = DeviceStatusOf(p);
        // Дефолт-персона проекта. Сирота (персона удалена в обход проверки преемника)
        // нормализуется в null — онбординг-гейт фронта сам чинит
        // осиротевший дефолт (как в AuthController.Me для личной)
        var defaultPersonaId = p.DefaultPersonaId is { } dpid && personas.Get(dpid, p.OwnerId!) is not null
            ? dpid : null;
        // OwnerId — часть контракта (ревью F2): фронтовые гейты «только владелец» читают
        // поле; API отдаёт проекты запросившего и общие, где он участник: OwnerId — владелец, не обязательно запросивший
        var shared = ProjectMembersView.Summary(p, UserId, users);
        // ChildSubjectId — маркер проекта-предмета (Б8a): им фронт находит предмет
        // («Новый урок», шапка урока); у обычного проекта — null, как в модели.
        return new { p.Id, p.OwnerId, Members = shared.Members, MyRole = shared.MyRole, OwnerUsername = shared.OwnerUsername, OwnerDisplayName = shared.OwnerDisplayName, FormerMembers = shared.FormerMembers, p.Name, p.RootPath, RelativePath = relativePath, p.CreatedAt, p.UpdatedAt, p.GroupId, p.SystemPrompt, p.ShowHiddenFiles, p.PermissionRules, p.BoardColumns, p.TagRegistry, p.SubjectRegistry, p.SubjectsSweepSince, Icon = ProjectIconDto(p.Icon), p.McpServersOn, p.HandsEnabled, HandsRefusal = HandsToggleRefusal(p, device), Background = Services.Backgrounds.ProjectBackgroundView.Of(p), BuiltInSystemPrompt = ProjectManager.BuiltInSystemPrompt, SessionCount = sessions.CountByProject(p.Id), DefaultPersonaId = defaultPersonaId, p.OnboardingSessionId, p.PresetKey, IntroState = IntroStateDto(p, defaultPersonaId), IntroCompletedVia = p.IntroCompletedVia, p.AutoImportDossiers, p.ArchiveAfterDays, p.DeviceId, p.ChildSubjectId, Device = DeviceDto(device), Capabilities = ProjectCapabilities.For(p, device), FolderNotice = folderNotice };
    }

    // Производный introState знакомства (D2): "declined" — человек снял баннер; "done" —
    // знакомство завершено (есть руководитель И каркас уже не в pending); null — идёт или
    // не начиналось. defaultPersonaId — нормализованный (сирота → null), как в DTO выше.
    private static string? IntroStateDto(Project p, string? defaultPersonaId) =>
        p.IntroState == ProjectIntroState.Declined ? ProjectIntroState.Declined
        : defaultPersonaId is not null && p.PresetKey != ProjectPreset.Pending ? "done"
        : null;

    // Можно ли включить руки проекта (ADR-016 §7): матрица без тумблера самого проекта —
    // человеку нужна причина, по которой тумблер недоступен, а не «выключено тумблером».
    // null — тумблер доступен.
    private string? HandsToggleRefusal(Project p, ClaudeHomeServer.Services.Execution.DeviceExecStatus? device) =>
        ProjectCapabilities.HandsRefusal(p, device, projectHandsEnabled: true);

    // Состояние устройства локального проекта (ADR-016); у серверного — null. Канала нет
    // (подсистема устройств выключена) — устройство считается ненайденным, а не падает.
    private ClaudeHomeServer.Services.Execution.DeviceExecStatus? DeviceStatusOf(Project p) =>
        ProjectCapabilities.IsDeviceBound(p) ? deviceExec?.GetStatus(p.OwnerId!, p.DeviceId!) : null;

    // DTO устройства проекта для фронта (контракт задачи 3.4): онлайн и готовность харнеса
    private static object? DeviceDto(ClaudeHomeServer.Services.Execution.DeviceExecStatus? d) => d is null ? null : new
    {
        Id = d.DeviceId,
        Name = d.DeviceName,
        d.Online,
        d.Platform,
        d.AgentVersion,
        d.HarnessReady,
        d.HarnessProblem,
    };

    // Отказ привязать проект к устройству: возможность exec у устройства (ADR-016 §1)
    private string? BindRefusal(string deviceId) => ProjectCapabilities.BindRefusal(deviceExec?.GetStatus(UserId, deviceId));

    // Папка на устройстве под проект: агент сам создаёт и разрешает её (DeviceFolderCheck.BindAsync),
    // старый агент — только проверка. Refusal — отказ; Notice — что агент создал или разрешил
    private async Task<DeviceFolderCheck.Verdict> DeviceFolderAsync(string deviceId, string devicePath, string? projectName)
    {
        if (deviceExec?.GetStatus(UserId, deviceId) is not { } device) return new(null, null); // отказал бы BindRefusal
        var verdict = await DeviceFolderCheck.BindAsync(deviceFolders, deviceRelay, UserId, device, devicePath, projectName,
            HttpContext.RequestAborted);
        if (verdict.Warning is { } warning)
            logger.LogWarning("Папка {Path} на устройстве {DeviceId} не проверена: {Warning}", devicePath, deviceId, warning);
        return verdict;
    }

    // DTO иконки (ADR-009 §4): значок едет ДАННЫМИ — имя рисует компонент lucide фронта,
    // разметки фронт не получает. Поле v — версия содержимого значка (ADR-009 §8).
    private static object ProjectIconDto(ProjectIcon icon) => new
    {
        icon.Kind,
        icon.Color,
        Glyph = icon.Glyph is null ? null : new
        {
            icon.Glyph.Name,
            icon.Glyph.SetAt,
            V = GlyphVersion(icon.Glyph),
        },
        // Имя файла своей картинки — оно же cache-buster у GET icon/image (ревизия 01.10.2026)
        icon.ImageFile,
    };

    // Первые 8 hex от SHA-256 содержимого значка: меняется вместе со значком,
    // стабильна между рестартами (ADR-009 §8)
    private static string GlyphVersion(ProjectGlyph glyph) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("n:" + glyph.Name)))[..8].ToLowerInvariant();

    [HttpGet("builtin-prompt")]
    public IActionResult GetBuiltinPrompt() => Ok(new { content = ProjectManager.BuiltInSystemPrompt });

    // Эффективный системный промпт проекта — ровно те части, что уходят в --append-system-prompt
    // (без промпта агента: он добавляется per-session для агент-чатов)
    [HttpGet("{id}/effective-prompt")]
    [ProjectScope(Key = "id")]
    public IActionResult GetEffectivePrompt(string id)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        var wk = ProjectCapabilities.KnowledgeRoot(p) is { } knowledgeRoot ? wkStore.GetByPath(knowledgeRoot) : null;
        var parts = Services.Llm.SystemPromptComposer.GetSystemPromptParts(
            ProjectManager.BuiltInSystemPrompt, p.SystemPrompt, wk?.DifyDatasetId != null, wk?.DocumentTags);
        return Ok(new { parts });
    }

    // ── листинг каталогов хоста для шторки выбора папки нового проекта (шаг В3 мобильного «Нового проекта») ──
    // Граница: каноническая форма пути обязана лежать в доме владельца (UserHomeResolver) или в корне
    // одного из его серверных проектов. Гейт — по канонической форме (SafePath.Canonical: сегментный
    // обход с разыменованием ссылок, «..» к разыменованному каталогу): симлинк наружу канонизируется
    // в путь наружу → 403; ссылка внутри корней легальна. Лексической нормализации (GetFullPath)
    // недостаточно: «link/../x» она сносит до разыменования ссылки. Ошибки — с текстом, не 500:
    // неоднозначный/относительный путь 400, за границей 403, нет папки 404, недоступна 403.
    [HttpGet("folders")]
    public IActionResult BrowseFolders([FromQuery] string? path)
    {
        var user = users.GetById(UserId);
        if (user is null) return Unauthorized();

        // Постановка В3: ручка только для владельцев с локальным окружением. У изолированного
        // папки находятся внутри песочницы (Sandbox:ProjectsRoot), навигация по хосту ему не нужна;
        // монтирования песочницы видит только его агент (тот же принцип, что у HostFilesController).
        if (user.ExecutionEnvironment == ExecutionEnvironments.Container)
            return StatusCode(403, new { error = "Листинг папок хоста доступен только локальным пользователям" });

        var home = homes.Resolve(user);
        if (home is null)
            return BadRequest(new { error = UserHomeResolver.NotConfiguredMessage(user.ExecutionEnvironment) });

        // Разрешённые корни: дом владельца + корни его серверных проектов — корни могут лежать вне
        // дома (override домашней папки или ручной выбор при создании). Тот же набор, из которого
        // создание проекта выбирает папку (Create/SetDevice → ResolveServerRoot), поэтому папка,
        // которую создание проекта примет, листингом уже достижима.
        // Корень, который канонизовать не удалось (цикл ссылок на пути корня), пропускается с
        // предупреждением: он недостижим из листинга в любом случае (гейт такой путь отколет
        // 403), а отказ всей ручки из-за одного битого корня превращал бы один битый проект
        // в отказ листинга у владельца с десятком живых проектов. Если не канонизуется ВСЁ
        // (включая дом) — гейт ниже отдаёт 403: листать нечего, fail-closed сохранён.
        var canonicalRoots = new[] { home }.Concat(projects.GetByOwner(UserId)
                .Where(p => ProjectCapabilities.FilesOnServer(p))
                .Select(p => p.RootPath))
            .Select(r => (Raw: r, Canon: SafePath.Canonical(r)))
            .ToList();
        foreach (var (raw, canon) in canonicalRoots.Where(r => r.Canon is null))
            logger.LogWarning("Корень {Root} не канонизуется (цикл ссылок?): листинг ограничен остальными корнями", raw);
        var roots = canonicalRoots.Where(r => r.Canon is not null).Select(r => r.Canon!).ToList();

        string full;
        if (string.IsNullOrWhiteSpace(path)) full = home;
        else
        {
            // NUL в пути: ни один syscall его не примет, а .NET на GetFullPath/Canonical
            // с NUL на Unix бросает — отказ раньше с текстом, не 500.
            if (path.Contains('\0'))
                return BadRequest(new { error = "Путь содержит недопустимые символы" });
            // IsPathFullyQualified, а не IsPathRooted: «C:x» (drive-relative) GetFullPath склеит
            // с cwd процесса — неоднозначная форма; границу держит гейт, но отказ раньше чище.
            if (!Path.IsPathFullyQualified(path))
                return BadRequest(new { error = "Путь должен быть абсолютным" });
            full = Path.GetFullPath(path);
        }

        // Гейт: каноническая форма запрошенного пути внутри одного из корней (или равна ему).
        // Сравнение по правилам ФС хоста (SafePath.ComparisonFor): на Linux «/tmp/A/proj» и
        // «/tmp/a/proj» — разные каталоги, ignore-case пропустил бы соседа по регистру (S8, SafePath.cs);
        // на Windows игнор регистра соответствует ФС.
        var canonicalPath = SafePath.Canonical(full);
        if (canonicalPath is null)
            return StatusCode(403, new { error = "Путь не удалось безопасно разобрать (возможен цикл ссылок)" });
        if (!roots.Any(r => WithinRoot(canonicalPath, r)))
            return StatusCode(403, new { error = "Доступен только дом владельца и корни его проектов" });

        if (!Directory.Exists(full)) return NotFound(new { error = "Папка не найдена" });

        // Только директории верхнего уровня. ReparsePoint-записи (символьные ссылки, монтирования)
        // в выдачу не раскрываем: их содержимое за границей листинг не показывает, а вход в них
        // решает канонический гейт отдельно. IgnoreInaccessible=false: недоступный сам каталог —
        // честный 403 из постановки, а не [] , который легко принять за «папка пуста»;
        // перечисление верхнего уровня прав на записи-детей не требует. DirectoryNotFoundException —
        // папку снесли между Exists и листингом (гонка): тот же отказ, что у не найденной заранее.
        List<object> entries;
        try
        {
            entries = Directory.EnumerateDirectories(full, "*", new EnumerationOptions
                {
                    AttributesToSkip = FileAttributes.ReparsePoint,
                    IgnoreInaccessible = false,
                })
                .Select(d => (Name: Path.GetFileName(d), Path: Path.GetFullPath(d)))
                .OrderBy(e => e.Name, StringComparer.OrdinalIgnoreCase)
                .Select(e => (object)new { name = e.Name, path = e.Path })
                .ToList();
        }
        catch (UnauthorizedAccessException)
        {
            return StatusCode(403, new { error = "Каталог недоступен" });
        }
        catch (DirectoryNotFoundException)
        {
            return NotFound(new { error = "Папка не найдена" });
        }

        return Ok(entries);
    }

    // «Внутри корня или равен ему» по канонической форме (SafePath.Canonical: «/», NFC, регистр сохранён).
    // Не UserHomeResolver.IsInside: он всегда ignore-case — на Linux пропустил бы соседа по регистру;
    // не SafePath.Join: тот для абсолютных путей неприменим (документированная ловушка второго аргумента).
    private static bool WithinRoot(string canonicalPath, string canonicalRoot)
    {
        var comparison = SafePath.ComparisonFor(OperatingSystem.IsWindows());
        var root = canonicalRoot.TrimEnd('/'); // каноническая форма дисков «c:/» — без трейлинга «c:»
        var path = canonicalPath.TrimEnd('/');
        if (root.Length == 0) return false; // корень «/» домом владельца не бывает — fail-closed
        return path.Equals(root, comparison)
            || canonicalPath.StartsWith(root + "/", comparison);
    }

    // ── детская граница чтения проектов (Б21, ADR-041 ред. 8, решение 84) ──────────
    // Ребёнку открыты ровно список и карточка: «док проектов» ребёнка — штатный док с фильтром
    // «свои проекты-предметы» (решение 84), поэтому DTO тот же взрослый, новых полей нет.
    // Прочие ручки класса (создание, правка, удаление, настройки, значок, фон, режим) [ChildAllowed]
    // не имеют намеренно: проекты ребёнка заводит и правит только взрослый (провизер предметов,
    // куратор профиля), их отсекает сам гейт И1 до тела ручки.

    // Ребёнок ли текущий владелец и что разрешает его профиль — та же точка правды, что у гейта И1:
    // IChildModePolicy по стору, а не по claim (образец ChatsController.CurrentOwnerIsChild,
    // хвост ревью R-KM-B6f). DenyAll/нечитаемый профиль — тоже ребёнок: он доходит до тела этой
    // ручки (Г14) и видит свои предметы-предметы по их существованию — список предметов нечитаемого
    // профиля не читается, но проект-предмета и его данные ребёнку остаются видны (тот же смысл,
    // что у «предмет, удалённый из профиля, не помеха» в ChildSubjectAccess). Во взрослую ветку
    // (GetAccessible: собственные + доступные общие) DenyAll не уходит ни в какой форме —
    // ADR-041 ред. 9, Г14-д1 (Major 1 вердикта: раньше null-снимок давал именно её). Без DI-скопа
    // (бесхостовые тесты этого контроллера) — не ребёнок: детские запросы к не-размеченным
    // ручкам сюда всё равно не доходят — их отсекает тот же гейт.
    private (string ChildId, ChildProfile? Profile)? ChildScope()
    {
        var snapshot = HttpContext.RequestServices?.GetService<IChildModePolicy>()?.For(UserId);
        return snapshot switch
        {
            { DenyAll: false, Profile: { } profile } readable => (readable.OwnerId, profile),
            // DenyAll: профиль есть, но не читается — док судится существованием предмета, не профилем.
            { DenyAll: true } denied => (denied.OwnerId, null),
            _ => null,
        };
    }

    // «Свой проект-предмета включённого предмета» (решение 84): маркер из единой точки его чтения
    // (ProjectCapabilities.IsChildSubject) + владение самим ребёнком + предмет есть в профиле и
    // включён («выключенный предмет в доке не показывается»). Предмет, удалённый из профиля, в док
    // не отдаём так же: плитки о нём нет, а док отражает плитки (тот же охват, что у проекции
    // ChildSubjectsController.Subjects: только включённые предметы). Ключ предмета сравнивается
    // OrdinalIgnoreCase — как во всех местах, читающих ключ предмета (ChildModeGate.cs:134,
    // ChildSubjectsController.cs:57).
    private static bool IsOwnEnabledSubjectProject(Project p, string childId, ChildProfile profile) =>
        ProjectCapabilities.IsChildSubject(p) && p.OwnerId == childId
        && (profile.Subjects ?? []).Any(s => s is { Enabled: true }
            && string.Equals(s.Id, p.ChildSubjectId, StringComparison.OrdinalIgnoreCase));

    [ChildAllowed]
    [HttpGet]
    public IActionResult GetAll()
    {
        // Ребёнку — только его проекты-предметы включённых предметов; «владение» — на GetByOwner,
        // как во всех местах владения. DenyAll (нечитаемый профиль) — та же детская ветка, но без
        // фильтра по списку профиля: свои предметы-предметы по их существованию (ADR-041 ред. 9);
        // взрослый GetAccessible ему закрыт. Взрослый путь — без изменений.
        if (ChildScope() is (string childId, var profile))
            return Ok(projects.GetByOwner(childId)
                .Where(p => profile is null ? ChildSubjectAccess.IsOwnSubjectProject(p, childId)
                    : IsOwnEnabledSubjectProject(p, childId, profile))
                .Select(WithCount));
        return Ok(projects.GetAccessible(UserId).Select(WithCount));
    }

    [ChildAllowed]
    [HttpGet("{id}")]
    [ProjectScope(Key = "id")]
    public IActionResult GetById(string id)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        // Чужой или обычный проект ребёнку — тот же 404, что «не найдено»: проекты ребёнка —
        // только его проекты-предметы, существование остального ему не раскрываем. Видимость
        // чужого (участник + SharedProjects) здесь не помогает: ProjectScope её пропускает,
        // отказывает эта проверка. DenyAll — своя форма той же границы: свой предмет-предмета
        // по владению и маркеру (профиль не читается), всё остальное — тот же 404 (ADR-041 ред. 9).
        if (ChildScope() is (string childId, var profile) &&
            !(profile is null ? ChildSubjectAccess.IsOwnSubjectProject(p, childId)
                : IsOwnEnabledSubjectProject(p, childId, profile)))
            return NotFound();
        return Ok(WithCount(p));
    }

    // Лента событий проекта (активность команды): ходы, задачи, память, база, заметки, состав.
    // Фильтры опциональны (since/type/actor/limit). Источник для командного центра (①-L1).
    [HttpGet("{id}/events")]
    [ProjectScope(Key = "id")]
    public IActionResult GetEvents(string id,
        [FromQuery] DateTime? since, [FromQuery] string? type,
        [FromQuery] string? actor, [FromQuery] int? limit)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        return Ok(events.Query(id, TenantId, since, type, actor, limit ?? 100));
    }

    // === Память команды проекта (③-3.4) === — общие факты/договорённости, которые recall'ят
    // все персоны команды проекта наравне с личной памятью.

    // Персона-вызыватель MCP-инструмента (mcp/memory-server отдаёт свой MEMORY_PERSONA_ID
    // заголовком на каждый запрос) — пусто у обычного чата проекта без персоны и у фронта
    // (UI «Командного центра» этот заголовок не шлёт вовсе, поэтому ручное управление всегда
    // разрешено). См. McpEndpoints.CallerSessionHeader — тот же паттерн, свой заголовок:
    // персона — не сессия, а MEMORY_PERSONA_ID у сессии меняется (смена спикера в группе).
    private const string CallerPersonaHeader = "X-Caller-Persona-Id";

    // Гейт записи в память команды: правило и текст отказа — в TeamMemoryService.WriteDeniedFor
    // (единая точка с http-тулсетом памяти), здесь только резолв вызывающей персоны из заголовка.
    // «Заголовка нет» и «заголовок был, персона не резолвилась» (удалена/чужой владелец) —
    // РАЗНЫЕ случаи: первый — «свой» вызов (UI, обычный проектный чат), второй обязан отказывать.
    private bool TeamMemoryWriteAllowed(string projectId, out object? error)
    {
        var callerPersonaId = Request.Headers[CallerPersonaHeader].FirstOrDefault();
        var caller = callerPersonaId is { Length: > 0 } ? personas.Get(callerPersonaId, UserId) : null;
        var denied = TeamMemoryService.WriteDeniedFor(callerPersonaId, caller, projectId);
        error = denied is null ? null : new { error = denied };
        return denied is null;
    }

    [HttpGet("{id}/team-memory")]
    [ProjectScope(Key = "id")]
    public IActionResult TeamMemory(string id)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        return Ok(teamMemory.List(TenantId, id));
    }

    [HttpPost("{id}/team-memory")]
    [ProjectScope(Key = "id", Right = ProjectRight.Write)]
    public async Task<IActionResult> AddTeamMemory(string id, [FromBody] TeamMemoryRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (!TeamMemoryWriteAllowed(id, out var denied)) return StatusCode(403, denied);
        if (string.IsNullOrWhiteSpace(req.Text)) return BadRequest(new { error = "Пустой текст" });
        if (TeamMemoryService.LengthViolation(req.Text, 0) is { } tooLong) return BadRequest(new { error = tooLong });
        var entry = teamMemory.Add(TenantId, id, req.Text, req.Type ?? TeamMemoryType.Fact);
        await BroadcastTeamMemory("added", id, entry.Id);
        return Ok(entry);
    }

    [HttpPut("{id}/team-memory/{entryId}")]
    [ProjectScope(Key = "id", Right = ProjectRight.Write)]
    public async Task<IActionResult> UpdateTeamMemory(string id, string entryId, [FromBody] TeamMemoryRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (!TeamMemoryWriteAllowed(id, out var denied)) return StatusCode(403, denied);
        var existing = teamMemory.List(TenantId, id).FirstOrDefault(e => e.Id == entryId);
        if (existing is null) return NotFound();
        if (string.IsNullOrWhiteSpace(req.Text)) return BadRequest(new { error = "Пустой текст" });
        if (TeamMemoryService.LengthViolation(req.Text, existing.Text.Trim().Length) is { } tooLong)
            return BadRequest(new { error = tooLong });
        var entry = teamMemory.Update(TenantId, id, entryId, req.Text);
        if (entry is null) return NotFound();
        await BroadcastTeamMemory("updated", id, entryId);
        return Ok(entry);
    }

    [HttpDelete("{id}/team-memory/{entryId}")]
    [ProjectScope(Key = "id", Right = ProjectRight.Write)]
    public async Task<IActionResult> RemoveTeamMemory(string id, string entryId)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (!TeamMemoryWriteAllowed(id, out var denied)) return StatusCode(403, denied);
        if (!teamMemory.Remove(TenantId, id, entryId)) return NotFound();
        await BroadcastTeamMemory("removed", id, entryId);
        return NoContent();
    }

    // Поиск по памяти команды: семантический (при Dify) либо полнотекстовый. Дёргается MCP team_memory_search.
    [HttpGet("{id}/team-memory/search")]
    [ProjectScope(Key = "id")]
    public async Task<IActionResult> SearchTeamMemory(string id, [FromQuery] string q, [FromQuery] int topK = 8)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (string.IsNullOrWhiteSpace(q)) return Ok(Array.Empty<TeamMemoryEntry>());
        return Ok(await teamMemory.SearchAsync(TenantId, id, q.Trim(), Math.Clamp(topK, 1, 20)));
    }

    [HttpPost]
    public async Task<IActionResult> Create([FromBody] CreateProjectRequest req)
    {
        try
        {
            if (spheres.GroupRefusal(UserId, req.GroupId) is { } groupRefusal)
                return BadRequest(new { error = groupRefusal });
            var username = User.FindFirstValue(ClaimTypes.Name) ?? UserId;
            Project p;
            string? folderNotice = null;
            if (!string.IsNullOrWhiteSpace(req.DeviceId))
            {
                // Локальный проект (ADR-016): только за флагом и только на устройстве с exec
                if (BindRefusal(req.DeviceId) is { } refusal) return BadRequest(new { error = refusal });
                // Папку готовит агент до сохранения: создаёт и разрешает её, иначе ошибка
                // всплыла бы первым ходом. Пустой путь отвергнет CreateLocal своим текстом
                if (!string.IsNullOrWhiteSpace(req.RootPath))
                {
                    var folder = await DeviceFolderAsync(req.DeviceId, ProjectCapabilities.NormalizeDevicePath(req.RootPath), req.Name);
                    if (folder.Refusal is { } folderRefusal) return BadRequest(new { error = folderRefusal });
                    folderNotice = folder.Notice;
                }
                p = projects.CreateLocal(req.Name, req.RootPath ?? "", UserId, req.DeviceId, req.GroupId, req.Color);
            }
            else
                p = projects.Create(req.Name, req.RootPath, UserId, username, req.CreateDirectory, req.GroupId, req.Color);

            // Git-режим из диалога создания: init (+ Forgejo-репо при настроенном сервере).
            // Best-effort: сбой git/Forgejo не отменяет создание проекта — подключить можно позже.
            // Папка локального проекта на устройстве — серверному git до неё не дотянуться
            if (req.EnableGit && ProjectCapabilities.FilesOnServer(p))
            {
                try
                {
                    await git.InitAsync(p.OwnerId, p.RootPath);
                    if (gitServer.Enabled && p.OwnerId is not null && users.GetById(p.OwnerId) is { } owner)
                    {
                        var repo = await gitServer.CreateRepoAsync(owner.Id, owner.Username, p.Name, p.Id);
                        await git.SetRemoteAsync(p.OwnerId, p.RootPath, repo.CloneUrl);
                        projects.UpdateGitSettings(p.Id, remoteUrl: repo.CloneUrl,
                            autoCommit: req.GitAutoCommit, autoPush: req.GitAutoPush);
                    }
                    else if (req.GitAutoCommit)
                        projects.UpdateGitSettings(p.Id, autoCommit: true, autoPush: false);
                }
                catch (Exception ex)
                {
                    logger.LogWarning(ex, "Git при создании проекта {Name} не подключился (проект создан)", p.Name);
                }
            }
            return CreatedAtAction(nameof(GetById), new { id = p.Id }, WithCount(p, folderNotice));
        }
        catch (DirectoryNotFoundException ex) { return BadRequest(new { error = ex.Message }); }
        catch (ArgumentException ex) { return BadRequest(new { error = ex.Message }); }
    }

    [HttpPut("{id}")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public async Task<IActionResult> Update(string id, [FromBody] UpdateProjectRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        // Update мутирует объект проекта на месте — старые значения снимаем до вызова
        var oldName = p.Name;
        var oldRoot = p.RootPath;

        // Включение каталожного stdio-сервера в проект — момент, когда чужой код впервые
        // едет в ходы (решение владельца от 28.08.2026): до этого включать нечего.
        // Гейт на сервере, а не только в диалоге — иначе он обходится прямым запросом.
        // Проверяются только НОВЫЕ ключи: пересохранение уже включённых не спрашивает
        if (req.McpServersOn is { } serversOn && req.McpCatalogConfirmed != true)
        {
            var existingOn = p.McpServersOn ?? [];
            var added = serversOn
                .Select(k => k.Trim().ToLowerInvariant())
                .Where(k => k.Length > 0 && !existingOn.Contains(k, StringComparer.Ordinal))
                .ToHashSet(StringComparer.Ordinal);
            if (added.Count > 0
                && users.GetById(UserId)?.ExecutionEnvironment != ExecutionEnvironments.Container)
            {
                // container-владельцу порога нет: процесс родится в песочнице
                var risky = mcpRegistry.GetByOwner(TenantId)
                    .Where(r => r.CatalogRef is not null && r.Transport == McpTransport.Stdio
                        && added.Contains(r.Key))
                    .Select(r => new { key = r.Key, command = McpServersController.LaunchPreviewOf(r) })
                    .ToList();
                if (risky.Count > 0)
                    return BadRequest(new
                    {
                        error = "Эти серверы запустятся на вашем компьютере — подтвердите включение, посмотрев строку запуска",
                        requiresConfirmation = true,
                        servers = risky,
                    });
            }
        }

        if (spheres.GroupRefusal(UserId, req.GroupId) is { } updateGroupRefusal)
            return BadRequest(new { error = updateGroupRefusal });

        try
        {
            var updated = projects.Update(id, req.Name, req.RootPath, req.SystemPrompt, req.ShowHiddenFiles, req.PermissionRules, req.GroupId, req.Color, req.McpServersOn, req.AutoImportDossiers);

            // Смена папки проекта: перенести запись знаний под новый ключ — иначе запись сиротеет,
            // для нового пути создаётся дубль-датасет, а mcp dify молча теряет dataset_id
            if (ProjectCapabilities.KnowledgeRoot(updated) is { } newKnowledgeRoot
                && WorkspaceKnowledgeStore.NormalizePath(oldRoot) != WorkspaceKnowledgeStore.NormalizePath(newKnowledgeRoot))
                wkStore.Move(oldRoot, newKnowledgeRoot);

            // Переименование проекта: best-effort освежить имена Dify-датасетов
            // ({user}:{project} и {user}:team:{project}); сбой не ломает работу по id
            if (!string.Equals(oldName, updated.Name, StringComparison.Ordinal))
            {
                // Датасеты ключуются именем владельца проекта (арендатора), не вызывающего
                var username = users.GetById(TenantId)?.Username ?? TenantId;
                var datasetId = ProjectCapabilities.KnowledgeRoot(updated) is { } knowledgeRoot
                    ? wkStore.GetByPath(knowledgeRoot)?.DifyDatasetId : null;
                if (!string.IsNullOrEmpty(datasetId))
                    try { await knowledge.RenameDatasetAsync(datasetId, $"{username}:{updated.Name}"); }
                    catch { /* стухшее имя не критично */ }
                try { await teamMemory.RenameProjectDatasetAsync(TenantId, id, username, updated.Name); }
                catch { /* стухшее имя не критично */ }
            }

            return Ok(WithCount(updated));
        }
        catch (DirectoryNotFoundException ex) { return BadRequest(new { error = ex.Message }); }
        // папка вне песочницы либо уже занята другим проектом владельца — это ошибка ввода, не 500
        catch (ArgumentException ex) { return BadRequest(new { error = ex.Message }); }
    }

    // Перепривязка проекта к устройству (ADR-016 §1) или обратно на сервер (deviceId = null).
    // При существующих чатах запрещена — по образцу смены среды исполнения (UsersController):
    // resume-транскрипты и рабочие деревья чатов живут на машине прежней привязки.
    [HttpPut("{id}/device")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public async Task<IActionResult> SetDevice(string id, [FromBody] SetProjectDeviceRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        var deviceId = string.IsNullOrWhiteSpace(req.DeviceId) ? null : req.DeviceId;
        if (deviceId is not null && BindRefusal(deviceId) is { } refusal)
            return BadRequest(new { error = refusal });
        if (!string.Equals(p.DeviceId, deviceId, StringComparison.Ordinal) && sessions.CountByProject(id) > 0)
            return Conflict(new { error = "Нельзя сменить устройство проекта: у проекта уже есть чаты. Удалите их и повторите." });
        string? folderNotice = null;
        if (deviceId is not null)
        {
            string devicePath;
            try { devicePath = ProjectCapabilities.NormalizeDevicePath(string.IsNullOrWhiteSpace(req.RootPath) ? p.RootPath : req.RootPath); }
            catch (ArgumentException ex) { return BadRequest(new { error = ex.Message }); }
            // Привязка не меняется — спрашивать устройство незачем (и офлайн не мешает)
            var unchanged = string.Equals(p.DeviceId, deviceId, StringComparison.Ordinal)
                && string.Equals(p.RootPath, devicePath, StringComparison.Ordinal);
            if (!unchanged)
            {
                var folder = await DeviceFolderAsync(deviceId, devicePath, p.Name);
                if (folder.Refusal is { } folderRefusal) return BadRequest(new { error = folderRefusal });
                folderNotice = folder.Notice;
            }
        }
        var oldKnowledgeRoot = ProjectCapabilities.KnowledgeRoot(p);
        Project moved;
        try { moved = projects.SetDevice(id, deviceId, req.RootPath); }
        catch (DirectoryNotFoundException ex) { return BadRequest(new { error = ex.Message }); }
        catch (ArgumentException ex) { return BadRequest(new { error = ex.Message }); }

        // Переезд с сервера на устройство: серверная папка больше не проект — её знания
        // снимаются тем же каскадом, что при удалении, иначе запись и датасет сиротеют
        // (docs/architecture/knowledge.md). Соседа по папке каскад не трогает сам.
        if (oldKnowledgeRoot is not null && ProjectCapabilities.KnowledgeRoot(moved) is null)
        {
            await deletion.DropKnowledgeIfOrphanAsync(oldKnowledgeRoot, TenantId);
            // Заметки notes/ серверной папки выпали из источников — вычистить их из индекса
            notesKb?.QueueSync(TenantId);
        }
        return Ok(WithCount(moved, folderNotice));
    }

    // Тумблер рук локального проекта (ADR-016 §7). Включение — только когда матрица пускает
    // (флаг, локальный проект, руки установлены на устройстве); выключение доступно всегда.
    // Руки — свойство чата: адаптеры живых чатов проекта пересоздаются при следующем сообщении.
    // Идущий ход доработает со старым составом — гасит руки на месте человек у машины («Стоп»).
    [HttpPut("{id}/hands")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public IActionResult SetHands(string id, [FromBody] SetHandsRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (req.Enabled && HandsToggleRefusal(p, DeviceStatusOf(p)) is { } refusal)
            return BadRequest(new { error = refusal });

        var updated = projects.SetHandsEnabled(id, req.Enabled);
        sessions.InvalidateHandsSessions(TenantId, id);
        return Ok(WithCount(updated));
    }

    // Порог автоправила архивации чатов проекта (план v4 шаг 6):
    // убирать в архив чаты проекта без сообщений дольше N дней. days = null — наследовать
    // личный порог владельца.
    [HttpPut("{id}/archive-days")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public IActionResult SetArchiveDays(string id, [FromBody] SetProjectArchiveDaysRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (req.Days is not null && req.Days is not (>= 1 and <= 365))
            return BadRequest(new { error = "Порог должен быть от 1 до 365 дней" });
        var updated = projects.SetArchiveAfterDays(id, req.Days);
        // Сохранение порога = согласие на правило: снимаем гейт первого прохода, иначе
        // фоновый тик обходил бы владельца стороной до кнопки «Применить сейчас».
        if (req.Days is not null && users.GetById(UserId)?.ArchiveRuleFirstRunAt is null)
            users.SetArchiveRuleFirstRunAt(UserId, DateTime.UtcNow);
        return Ok(WithCount(updated));
    }

    // Проход правила по ОДНОМУ проекту: «Сохранить» в настройках проекта не только задаёт
    // порог, но и сразу убирает залежи этого проекта — отдельной кнопки «Применить сейчас»
    // у проекта нет. Порог не задан ни у проекта, ни у владельца — пустой проход (0), а не
    // ошибка: настройки сохранены, убирать нечего.
    [HttpPost("{id}/archive-run")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public async Task<IActionResult> ArchiveRun(string id)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        var (archived, batchId) = await autoArchive.RunNowForProjectAsync(TenantId, id, DateTime.UtcNow);
        return Ok(new { archived, batchId });
    }

    // Кастомные колонки Kanban-доски проекта (пустой список → дефолтные 3)
    [HttpPut("{id}/board-columns")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public IActionResult UpdateBoardColumns(string id, [FromBody] UpdateBoardColumnsRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        var updated = projects.UpdateBoardColumns(id, req.Columns);
        return Ok(WithCount(updated));
    }

    // Реестр общих тегов проекта (имя, порядок, цвет) — перезапись целиком
    [HttpPut("{id}/tags")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public IActionResult UpdateTags(string id, [FromBody] List<ProjectTag> registry)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();

        // Валидация состава: имена непустые, уникальные (без учёта регистра)
        if (registry is not null)
        {
            for (var i = 0; i < registry.Count; i++)
            {
                if (string.IsNullOrWhiteSpace(registry[i].Name))
                    return BadRequest(new { error = $"Тег #{i + 1} имеет пустое имя" });
            }

            var names = registry.Select(t => t.Name.Trim()).ToList();
            var distinct = new HashSet<string>(names, StringComparer.OrdinalIgnoreCase);
            if (distinct.Count != names.Count)
                return BadRequest(new { error = "Имена тегов должны быть уникальными (без учёта регистра)" });

            // Нормализация Order по позиции массива
            for (var i = 0; i < registry.Count; i++)
                registry[i].Order = i;
        }

        var updated = projects.UpdateTags(id, registry ?? []);
        return Ok(WithCount(updated));
    }

    [HttpDelete("{id}")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public async Task<IActionResult> Delete(string id)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        await deletion.DeleteAsync(p);
        return NoContent();
    }

    // --- Значок проекта (ADR-009 §8) ---
    // Генерация растровых иконок удалена (ADR-009); своя картинка владельца вернулась
    // ревизией 01.10.2026 — icon/upload и GET icon/image ниже, без кропа и генерации.

    // Подобрать кандидатов значка: до четырёх имён из набора lucide. Стор НЕ меняется — принятие отдельным вызовом select. Любой
    // сбой (место не настроено, битый JSON, ни одного годного) = пустой набор с причиной:
    // проект остаётся на инициалах, это фолбэк, а не ошибка (ADR-009 §7).
    [HttpPost("{id}/icon/suggest")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public async Task<ActionResult> SuggestIcon(string id, [FromBody] SuggestIconRequest? req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        var result = await iconGlyphs.SuggestAsync(p.Name, req?.Hint, p.OwnerId!, HttpContext.RequestAborted);
        return Ok(IconSuggestView(result));
    }

    // Тот же подбор ДО создания проекта — по черновику названия из диалога «Добавить
    // проект» (ADR-009 §8). Проекта (и владельца-владения) ещё нет, гейт — только
    // авторизация: подбор идёт от UserId текущего пользователя, стор не меняется.
    [HttpPost("icon/suggest-preview")]
    public async Task<ActionResult> SuggestIconPreview([FromBody] SuggestIconPreviewRequest? req)
    {
        var name = req?.Name?.Trim();
        if (string.IsNullOrEmpty(name))
            return BadRequest(new { error = "Имя проекта обязательно: подбор идёт по названию" });
        var result = await iconGlyphs.SuggestAsync(name, req!.Hint, UserId, HttpContext.RequestAborted);
        return Ok(IconSuggestView(result));
    }

    // Форма ответа подбора — общая для suggest и suggest-preview: кандидаты (имена из
    // набора lucide) плюс причина пустого набора.
    private static object IconSuggestView(Services.ProjectIcons.ProjectIconGlyphResult result) => new
    {
        candidates = result.Candidates.Select(c => new { name = c.Name }),
        result.FailReason,
    };

    // Принять значок: Kind = Glyph, Glyph = {Name, SetAt}. Имя валидируется заново тем же
    // валидатором, что и ответ модели, — клиент такой же недоверенный источник
    // (ADR-009 §8, инвариант «валидация на входе в стор» §11.3).
    [HttpPost("{id}/icon/select")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public ActionResult SelectIcon(string id, [FromBody] SelectIconRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();

        var candidate = Services.ProjectIcons.ProjectIconGlyphService.ValidateGlyph(req.Name);
        // Paths в теле — пережиток вырезанной ветки рисования: неоднозначное тело (имя
        // вместе с путями или только пути) отвергаем, как и прежде «ровно одно поле»
        if (candidate is null || req.Paths is { Count: > 0 })
            return BadRequest(new
            {
                error = "Негодный значок: нужно имя иконки из набора lucide",
            });

        return Ok(WithCount(projects.SetIconGlyph(id, new ProjectGlyph
        {
            Name = candidate.Name,
            SetAt = DateTime.UtcNow,
        })));
    }

    // Переключить режим иконки: инициалы ↔ значок. Значок при возврате на инициалы НЕ
    // стирается — это путь «назад» и «снова вперёд» без повторного подбора.
    [HttpPost("{id}/icon/mode")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    public ActionResult SetIconMode(string id, [FromBody] SetIconModeRequest req)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();

        var kind = (req.Kind ?? "").Trim().ToLowerInvariant() switch
        {
            "initials" => ProjectIconKind.Initials,
            "glyph" => ProjectIconKind.Glyph,
            "image" => ProjectIconKind.Image,
            _ => (ProjectIconKind?)null,
        };
        if (kind is null) return BadRequest(new { error = "Режим должен быть 'initials', 'glyph' или 'image'" });
        if (kind == ProjectIconKind.Glyph && p.Icon.Glyph is null)
            return BadRequest(new { error = "У проекта нет значка — сначала подберите его" });
        if (kind == ProjectIconKind.Image && p.Icon.ImageFile is null)
            return BadRequest(new { error = "У проекта нет картинки — сначала загрузите её" });

        return Ok(WithCount(projects.SetIconKind(id, kind.Value)));
    }

    // Загрузить свою картинку иконкой (ревизия ADR-009 от 01.10.2026): svg/png/jpg/webp/ico
    // до 512 КБ, без кропа — плитка вписывает её как есть. Формат — по байтам
    // (ProjectIconImage.Detect), имя и Content-Type от клиента не используются вовсе.
    [HttpPost("{id}/icon/upload")]
    [ProjectScope(Key = "id", Right = ProjectRight.Configure)]
    [RequestSizeLimit(1_000_000)]
    public async Task<ActionResult> UploadIconImage(string id, [FromForm] IFormFile? file)
    {
        var p = projects.GetById(id);
        if (p is null) return NotFound();
        if (file is null || file.Length == 0) return BadRequest(new { error = "Файл не передан" });
        if (file.Length > Services.ProjectIcons.ProjectIconImage.MaxBytes)
            return BadRequest(new { error = "Картинка больше 512 КБ" });

        using var buffer = new MemoryStream();
        await file.CopyToAsync(buffer, HttpContext.RequestAborted);
        var bytes = buffer.ToArray();
        if (Services.ProjectIcons.ProjectIconImage.Detect(bytes) is not { } format)
            return BadRequest(new { error = "Нужна картинка SVG, PNG, JPG, WebP или ICO" });

        return Ok(WithCount(projects.SetIconImage(id, bytes, format.Extension)));
    }

    // Отдать загруженную картинку. access_token в query — запрос идёт из <img>, заголовок
    // туда браузер не поставит. v — только cache-buster: имя файла берётся из стора, из
    // запроса путь не строится никогда. CSP закрывает скрипты SVG при прямом открытии URL.
    [HttpGet("{id}/icon/image")]
    [ProjectScope(Key = "id")]
    public IActionResult IconImage(string id)
    {
        var p = projects.GetById(id);
        if (p is null || p.Icon.ImageFile is not { } file) return NotFound();
        var contentType = Services.ProjectIcons.ProjectIconImage.ContentTypeOf(file);
        var full = Path.Combine(projects.IconImagesDir, id, file);
        if (contentType is null || !System.IO.File.Exists(full)) return NotFound();

        Response.Headers["X-Content-Type-Options"] = "nosniff";
        Response.Headers.ContentSecurityPolicy = "default-src 'none'; style-src 'unsafe-inline'";
        // Имя файла меняется при каждой загрузке, поэтому кеш безопасно долгий
        Response.Headers.CacheControl = "private, max-age=604800, immutable";
        return PhysicalFile(full, contentType);
    }
}

// Контракт — «prompt», как шлёт фронт (api.ts); без атрибута поле молча терялось (QA 2026-08-17)
public record SuggestIconRequest([property: JsonPropertyName("prompt")] string? Hint);
// Preview-подбор до создания проекта: name — черновик названия, prompt — та же подсказка
public record SuggestIconPreviewRequest(string? Name, [property: JsonPropertyName("prompt")] string? Hint);
// Paths в select больше не принимается — поле читается только чтобы отвергнуть
// пережиточное тело старого фронта явным 400 вместо молчаливой установки имени
public record SelectIconRequest(string? Name, List<string>? Paths = null);
public record SetIconModeRequest(string? Kind);

public record CreateProjectRequest(string Name, string? RootPath, bool CreateDirectory = false, string? GroupId = null,
    bool EnableGit = false, bool GitAutoCommit = false, bool GitAutoPush = false, string? Color = null,
    // Устройство локального проекта (ADR-016); null — серверный проект. RootPath тогда — путь на устройстве
    string? DeviceId = null);
// Перепривязка проекта: DeviceId = null — вернуть на сервер; RootPath = null — оставить прежний путь
public record SetProjectDeviceRequest(string? DeviceId, string? RootPath = null);
// McpServersOn — ключи включённых серверов личного реестра (allow-модель доступа;
// null = не менять, пустой список = «никто не включён»).
public record SetHandsRequest(bool Enabled);
// Порог автоправила архивации проекта (дней); null — наследовать личный порог владельца
public record SetProjectArchiveDaysRequest(int? Days);

public record UpdateProjectRequest(string? Name, string? RootPath, string? SystemPrompt, bool? ShowHiddenFiles, List<PermissionRule>? PermissionRules = null, string? GroupId = null, string? Color = null, List<string>? McpServersOn = null, bool? AutoImportDossiers = null, bool? McpCatalogConfirmed = null);
public record UpdateBoardColumnsRequest(List<BoardColumn>? Columns);
public record TeamMemoryRequest(string Text, TeamMemoryType? Type = null);
