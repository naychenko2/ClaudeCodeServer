using ClaudeHomeServer.Services.Spheres;
using System.Collections.Concurrent;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.ChatSubjects;

namespace ClaudeHomeServer.Services;

public class ProjectManager : IProjectManager
{
    // Встроенная часть системного промпта — всегда добавляется, пользователь не редактирует
    public const string BuiltInSystemPrompt =
        "Всегда общайся с пользователем на русском языке. Все сообщения, пояснения, вопросы и итоговые ответы пиши исключительно по-русски, независимо от языка запроса. Технические термины, идентификаторы кода, названия инструментов и команды оставляй в оригинальном виде.\n\n" +
        "Если пользователь просит сгенерировать, нарисовать, создать или изобразить что-либо визуальное (изображение, картинку, рисунок, арт, фото, иллюстрацию), видео, аудио или музыку — используй подключённые MCP-серверы генерации медиа: glif и fal-ai. Приоритет: по умолчанию иди в glif; в fal-ai уходи, только если glif не подключён, недоступен, вернул ошибку или задача явно требует конкретного endpoint'а fal. fal-ai — прямой доступ к моделям: явный выбор endpoint'а, очередь задач, точная стоимость прогона; подбери модель (recommend_model или search_models), запусти задачу (submit_job / run_model) и верни результат как есть. glif — агентские workflow из топовых моделей, готовые стили и скиллы, мультимодальные входы (upload_file для референсов): генерация асинхронная — вызови compose_project, затем опрашивай get_job_status до статуса completed/failed, и после completed один раз вызови view_media. Ссылки на изображение/видео/аудио из ответов fal-ai и glif отображаются в чате автоматически — НЕ открывай их в браузере и не используй для показа playwright, WebFetch или другие инструменты; после вызова генератора просто заверши ход. Если в этом ходе виден блок «Картинки в этом чате» — для картинок (в том числе локальных) следуй его правилу приоритета. Без этого блока картинки рисуй как написано здесь (glif/fal-ai, local-media — по правилу ниже), даже если в чате есть инструменты image-editor. Никогда не рисуй ASCII-арт вместо настоящей генерации. Если подключён MCP-сервер local-media — это наши модели на своей GPU (картинки Qwen-Image, правка по референсам, доводка лиц, видео со звуком MiniMax H3 по тексту, из картинки и по референсам): вызывай его по правилу хвостовой секции «Картинки и видео: локальная модель по умолчанию», если она есть в ходе; без неё — ТОЛЬКО если пользователь явно попросил локальную генерацию (локально / нашими моделями / на своей видеокарте / бесплатно) в ТЕКУЩЕЙ просьбе — прошлые локальные генерации в этом чате не в счёт; иначе используй glif/fal-ai. local-media есть только в чатах проектов (результат ложится в папку проекта), в чате вне проекта его нет по построению — но это не отказ в локальной генерации: если в чате вне проекта виден блок «Картинки в этом чате», локальную картинку рисуй через image_new → image_generate с provider local по его правилу. Результат local-media приходит асинхронно — жди через local_jobs_wait.\n\n" +
        // Workflow в новых CLI фоновый (сразу отдаёт Task ID), а в нашей архитектуре ход,
        // завершённый раньше workflow, убивает его процесс — уведомление о завершении не придёт
        "Инструмент Workflow запускается в фоне и сразу возвращает Task ID. НИКОГДА не завершай ход, пока запущенный workflow работает: сразу после запуска вызывай TaskOutput с его task_id и block=true, при таймауте повторяй вызов, дождись завершения и изложи итог workflow в этом же ходу. Уведомления о завершении фоновых задач в этой среде не приходят — ход, завершённый раньше workflow, необратимо убивает его.\n\n" +
        // Схемы — кодом Mermaid: чат рендерит ```mermaid-блоки в интерактивный SVG
        // (MermaidDiagram.tsx). ASCII-арт разъезжается при переносе строк; виджет
        // остаётся запасным путём для того, что Mermaid не выражает
        "Схемы и диаграммы рисуй кодом Mermaid в кодовом блоке ```mermaid — чат рендерит его в интерактивный SVG: flowchart TD для структуры, sequenceDiagram для взаимодействия, erDiagram/classDiagram для моделей данных, xychart-beta для графиков. Подписи узлов пиши коротко; спецсимволы и скобки в подписях заключай в кавычки. ASCII-арт для схем не используй — он разъезжается при переносе строк. Если Mermaid не подходит (свободная вёрстка, интерактив) — рисуй виджетом (инструмент widget_show, SVG/HTML): там линии — это элементы с фиксированными координатами.\n\n";

    private readonly ConcurrentDictionary<string, Project> _projects = new();
    private readonly string _storePath;
    private readonly UserStore _users;
    // Песочница container-пользователей: их проекты живут только под Sandbox:ProjectsRoot.
    // null — в тестах (все пользователи считаются local)
    private readonly Execution.SandboxManager? _sandbox;
    // Домашняя папка владельца ({база по среде}/{username} либо override из конфига)
    private readonly UserHomeResolver _homes;
    private readonly Lock _saveLock = new();
    // Рубильник и флаг общих проектов; null — в тестах без гейта (участники не видны, fail-closed)
    private readonly SharedProjectsGate? _sharedGate;
    // Стор «Личного»: нужен только EnsureRootFree; null — в тестах без стора
    private readonly IPersonalProjects? _personal;

    public ProjectManager(IConfiguration config, UserStore users, AppSettingsService appSettings,
        Execution.SandboxManager? sandbox = null, UserHomeResolver? homes = null,
        SharedProjectsGate? sharedGate = null, IPersonalProjects? personal = null)
    {
        _personal = personal;
        _users = users;
        _sharedGate = sharedGate;
        _sandbox = sandbox;
        _homes = homes ?? UserHomeResolver.WithoutOverrides(appSettings, sandbox);
        _storePath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        Load();
    }

    // Тайлы фонов: data/project-backgrounds/{id}/tile-{guid}.svg (ADR-008 §6).
    // В бэкап едут по общему правилу — исключений и своего способа копирования не требуют.
    public string BackgroundsDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "project-backgrounds");

    // Загруженные картинки иконок: data/project-icon-images/{id}/icon-{guid}.{ext}.
    // НЕ project-icons: тот каталог сносит на старте миграция ADR-009 (ProjectIconMigration).
    public string IconImagesDir => Path.Combine(Path.GetDirectoryName(_storePath)!, "project-icon-images");

    // Container-пользователь заперт в корне песочницы: путь вне него claude не увидит
    // (в контейнер монтируется только Sandbox:ProjectsRoot), а FileService увидел бы хост —
    // расхождение недопустимо
    private void EnsureRootAllowed(string userId, string rootPath)
    {
        if (_sandbox is null) return;
        if (_users.GetById(userId)?.ExecutionEnvironment != ExecutionEnvironments.Container) return;
        var sandboxRoot = _sandbox.Options.ProjectsRoot;
        // Сравнение вложенности — общим хелпером: голый StartsWith пропускал бы соседа
        // «C:\Sandbox-old» при корне «C:\Sandbox»
        if (string.IsNullOrWhiteSpace(sandboxRoot)
            || !UserHomeResolver.IsInside(rootPath, sandboxRoot))
            throw new ArgumentException(
                "Проекты изолированного пользователя должны находиться внутри папки песочницы (Sandbox:ProjectsRoot)");
    }

    public IReadOnlyCollection<Project> GetAll() => _projects.Values.ToList();

    public IReadOnlyCollection<Project> GetByOwner(string userId) =>
        _projects.Values.Where(p => p.OwnerId == userId).ToList();

    // Видимость: свои проекты и проекты, где человек участник (Editor/Reader). Участник видит
    // общий проект только при включённых рубильнике и флаге (SharedProjectsGate); без членства
    // чужое не отдаётся. Места «владение» (каскады, ключи хранилищ) остаются на GetByOwner.
    public IReadOnlyCollection<Project> GetAccessible(string userId)
    {
        var sharedOn = _sharedGate?.IsOn(userId) == true;
        return _projects.Values
            .Where(p => p.OwnerId == userId
                || (sharedOn && Services.Access.ProjectAccess.Check(p, userId) is not null))
            .ToList();
    }

    public Project? GetById(string id) => _projects.GetValueOrDefault(id);

    public Project? GetByName(string name) =>
        _projects.Values.FirstOrDefault(p => string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase));

    // Одна папка — один проект НА ВЛАДЕЛЬЦА. Иначе появляются проекты-близнецы (пользователь
    // подключил ту же папку второй раз, например записав путь иначе — «c:\\GIT\\x» вместо
    // «c:\GIT\x»), а датасет знаний в Dify общий на RootPath: два проекта начинают спорить за
    // одну базу. У РАЗНЫХ владельцев общая папка допустима — на этом держатся каскады
    // «соседей по папке» (GetByRootPath).
    // Ключ — пара «устройство + путь» (ADR-016 §1): одинаковая строка пути на сервере и на
    // устройстве — две разные папки и два разных проекта.
    private void EnsureRootFree(string userId, string? deviceId, string rootPath, string? exceptProjectId = null)
    {
        var key = ProjectCapabilities.FolderKey(deviceId, rootPath);
        var taken = _projects.Values.FirstOrDefault(p =>
            p.OwnerId == userId
            && p.Id != exceptProjectId
            && ProjectCapabilities.FolderKey(p) == key);
        if (taken is not null)
            throw new ArgumentException($"Эта папка уже подключена как проект «{taken.Name}»");
        // «Личное» лежит в другом сторе и в _projects не попадает, но папку делить с ним нельзя (ADR-040 §1.3)
        // Совпадение, вложенность и родитель: корень проекта не должен пересекаться с папкой «Личного»
        if (_personal?.GetPersonalOf(userId) is { } personal
            && (ProjectCapabilities.FolderKey(personal) == key
                || deviceId is null && ProjectCapabilities.FilesOnServer(personal)
                    && (UserHomeResolver.IsInside(rootPath, personal.RootPath) || UserHomeResolver.IsInside(personal.RootPath, rootPath))))
            throw new ArgumentException("Эта папка занята служебным проектом");
    }

    // Путь серверного проекта: каноничная форма, папка обязана существовать на сервере
    private string ResolveServerRoot(string userId, string rootPath)
    {
        rootPath = Path.GetFullPath(rootPath);
        if (!Directory.Exists(rootPath))
            throw new DirectoryNotFoundException($"Папка не найдена: {rootPath}");
        EnsureRootAllowed(userId, rootPath);
        return rootPath;
    }

    // Локальный проект (ADR-016): папка живёт на устройстве, сервер её не видит и не создаёт.
    // Возможность exec у устройства проверяет вызывающий (ProjectCapabilities.BindRefusal):
    // устройства принадлежат вертикали Desktop, у менеджера проектов ссылки на неё нет.
    public Project CreateLocal(string name, string rootPath, string userId, string deviceId,
        string? groupId = null, string? color = null)
    {
        if (string.IsNullOrWhiteSpace(deviceId))
            throw new ArgumentException("Не указано устройство проекта");
        if (string.IsNullOrWhiteSpace(rootPath))
            throw new ArgumentException("Укажите путь к папке на устройстве");
        rootPath = ProjectCapabilities.NormalizeDevicePath(rootPath);
        EnsureRootFree(userId, deviceId, rootPath);

        var project = new Project
        {
            Name = name,
            RootPath = rootPath,
            DeviceId = deviceId,
            OwnerId = userId,
            GroupId = string.IsNullOrEmpty(groupId) ? null : groupId,
            Icon = new ProjectIcon { Color = string.IsNullOrEmpty(color) ? null : color },
        };
        // Новый проект — кандидат на предложение каркаса (знакомство v2); локальный и
        // проект-предмет — нет (D2: единственная точка InitialPresetKey, не инлайн-проверки)
        project.PresetKey = ProjectCapabilities.InitialPresetKey(project);
        _projects[project.Id] = project;
        Save();
        return project;
    }

    // Перепривязка проекта к устройству (deviceId) или обратно на сервер (null), с новым путём
    // или прежним. Запрет при существующих чатах — на вызывающем (409 в контроллере): у менеджера
    // проектов нет доступа к сессиям.
    public Project SetDevice(string id, string? deviceId, string? rootPath = null)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        var ownerId = project.OwnerId ?? throw new InvalidOperationException("У проекта нет владельца");
        deviceId = string.IsNullOrWhiteSpace(deviceId) ? null : deviceId;
        var path = string.IsNullOrWhiteSpace(rootPath) ? project.RootPath : rootPath;
        path = deviceId is null ? ResolveServerRoot(ownerId, path) : ProjectCapabilities.NormalizeDevicePath(path);
        EnsureRootFree(ownerId, deviceId, path, exceptProjectId: project.Id);
        project.DeviceId = deviceId;
        project.RootPath = path;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // childSubjectId (Б8b, ADR-041 ред. 5): маркер «это проект-предмет ребёнка» пишется вместе
    // с записью — полупроекта без маркера не бывает: после рестарта идемпотентность провижна
    // держится на нём, а не на памяти процесса. Вызывает его только провижнер предмета (Б8b).
    public Project Create(string name, string? rootPath, string userId, string username, bool createDirectory = false, string? groupId = null, string? color = null,
        string? childSubjectId = null)
    {
        // Путь не задан — «Новый проект»: папку под него придумываем сами.
        // Проверка стоит прямо в if (а не через заранее вычисленный флаг): так компилятор
        // видит, что ниже rootPath уже не null, и GetFullPath обходится без подавления
        var autoPath = false;
        if (string.IsNullOrWhiteSpace(rootPath))
        {
            autoPath = true;
            // Домашняя папка владельца: у изолированных — в корне песочницы, у остальных —
            // в DefaultProjectsPath; прослойка {username} может быть снята override'ом конфига
            var env = _sandbox is not null
                ? _users.GetById(userId)?.ExecutionEnvironment
                : ExecutionEnvironments.Local;
            var home = _homes.Resolve(username, env)
                ?? throw new ArgumentException(env == ExecutionEnvironments.Container
                    ? UserHomeResolver.NotConfiguredMessage(env)
                    : "Укажите путь к папке или задайте папку по умолчанию в настройках");
            rootPath = Path.Combine(home, name);
            createDirectory = true;
        }
        // Путь приводим к каноничному виду СРАЗУ: иначе «c:\GIT\x» и «c:\\GIT\\x» лягут в стор
        // как разные проекты, хотя это одна папка (Windows схлопывает двойные разделители сам)
        rootPath = Path.GetFullPath(rootPath);
        EnsureRootAllowed(userId, rootPath);
        EnsureRootFree(userId, null, rootPath);

        // «Новый проект» обязан получить НОВУЮ папку. Раньше домашняя папка была отдельной
        // ({база}/{логин}), и совпасть с рабочей репой не могла; с override домашней папкой
        // может быть общий корень вроде C:\GIT — и совпадение имени тихо подцепило бы чужую
        // репу со всем содержимым. Явный отказ вместо молчаливого «Новый = Существующий».
        if (autoPath && Directory.Exists(rootPath))
            throw new ArgumentException(
                $"Папка «{rootPath}» уже существует. Чтобы работать с ней, добавьте её как существующую.");

        if (createDirectory)
            Directory.CreateDirectory(rootPath);
        else if (!Directory.Exists(rootPath))
            throw new DirectoryNotFoundException($"Папка не найдена: {rootPath}");

        var project = new Project
        {
            Name = name,
            RootPath = rootPath,
            OwnerId = userId,
            GroupId = string.IsNullOrEmpty(groupId) ? null : groupId,
            Icon = new ProjectIcon { Color = string.IsNullOrEmpty(color) ? null : color },
            ChildSubjectId = string.IsNullOrWhiteSpace(childSubjectId) ? null : childSubjectId,
        };
        // Новый проект — кандидат на предложение каркаса (знакомство v2); проект-предмет —
        // нет (D2: единственная точка InitialPresetKey). Созданные до фичи проекты в сторе
        // остаются с null и предложение не получают никогда
        project.PresetKey = ProjectCapabilities.InitialPresetKey(project);
        _projects[project.Id] = project;
        Save();
        return project;
    }

    /// <summary>Проект сменил сферу (<c>GroupId</c>); вызывается после сохранения.</summary>
    public event Action<SphereMembershipChanged>? OnSphereMembershipChanged;

    private void RaiseMembership(Project project, string? oldSphereId)
    {
        if (project.OwnerId is null || project.GroupId == oldSphereId) return;
        try { OnSphereMembershipChanged?.Invoke(new SphereMembershipChanged(project.OwnerId, project.Id, oldSphereId, project.GroupId)); }
        catch { /* подписчик не должен ломать правку проекта */ }
    }

    public Project Update(string id, string? name, string? rootPath, string? systemPrompt = null,
        bool? showHiddenFiles = null, List<PermissionRule>? permissionRules = null, string? groupId = null,
        string? color = null, List<string>? mcpServersOn = null, bool? autoImportDossiers = null)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");

        var oldSphereId = project.GroupId;
        if (name is not null) project.Name = name;
        if (rootPath is not null)
        {
            if (!ProjectCapabilities.FilesOnServer(project))
                // Путь на устройстве: сервер его не видит, проверить наличие может только агент
                rootPath = ProjectCapabilities.NormalizeDevicePath(rootPath);
            else
            {
                rootPath = Path.GetFullPath(rootPath);
                if (!Directory.Exists(rootPath))
                    throw new DirectoryNotFoundException($"Папка не найдена: {rootPath}");
            }
            if (project.OwnerId is { } ownerId)
            {
                if (ProjectCapabilities.FilesOnServer(project)) EnsureRootAllowed(ownerId, rootPath);
                // сам проект из проверки исключаем: сохранение без смены папки — не дубль
                EnsureRootFree(ownerId, project.DeviceId, rootPath, exceptProjectId: project.Id);
            }
            project.RootPath = rootPath;
        }
        if (systemPrompt is not null) project.SystemPrompt = systemPrompt;
        if (showHiddenFiles is not null) project.ShowHiddenFiles = showHiddenFiles.Value;
        if (permissionRules is not null) project.PermissionRules = permissionRules.Count == 0 ? null : permissionRules;
        // groupId: null = не менять; "" = убрать из группы; иначе — привязать к группе
        if (groupId is not null) project.GroupId = groupId.Length == 0 ? null : groupId;
        // color: null = не менять; "" = сброс цвета (дефолтный фолбэк на фронте); иначе — ключ палитры.
        // Смена цвета картинку НЕ сбрасывает — она приоритетнее инициалов при Kind==Image.
        if (color is not null) project.Icon.Color = color.Length == 0 ? null : color;
        // mcpServersOn: allow-смысл. null = не менять; пустой список = «в проекте не включён никто».
        // Ключи нормализуем как в реестре (нижний регистр) — сравнение при доставке идёт по ним
        if (mcpServersOn is not null)
            project.McpServersOn = mcpServersOn.Count == 0
                ? null
                : [.. mcpServersOn.Select(k => k.Trim().ToLowerInvariant())
                    .Where(k => k.Length > 0).Distinct(StringComparer.Ordinal)];
        if (autoImportDossiers is not null) project.AutoImportDossiers = autoImportDossiers.Value;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        RaiseMembership(project, oldSphereId);
        return project;
    }

    // Дефолт-персона проекта («руководитель», фича default-personas-onboarding); null — сброс.
    // Отдельным методом, а не параметром Update — настройка узкая, приходит из make-default.
    public Project SetDefaultPersona(string id, string? personaId)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.DefaultPersonaId = string.IsNullOrWhiteSpace(personaId) ? null : personaId;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Сессия незавершённого онбординга проекта (null — онбординг завершён/сброшен)
    public Project SetOnboardingSession(string id, string? sessionId)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.OnboardingSessionId = string.IsNullOrWhiteSpace(sessionId) ? null : sessionId;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Область документации для панели «Документы». Отдельным методом, а не параметром
    // Update: настройка узкая и приходит из самой панели, а Update и без того на девяти
    // параметрах. null у оси = вернуть её к дефолту; пустой список = «ничего отсюда».
    // Исключения устроены иначе: null = «не трогать» (старый бандл фронта, не знающий
    // оси, не должен стирать их своим null), [] = «убрать все».
    public Project SetDocsScope(string id, IReadOnlyList<string>? folders,
        IReadOnlyList<string>? rootFiles, IReadOnlyList<string>? types, string? home,
        IReadOnlyList<string>? excludeFolders = null)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        List<string>? normalizedFolders = folders is null ? null : [.. Docs.DocsIndexService.NormalizeFolders(folders)];
        project.DocsFolders = normalizedFolders;
        project.DocsRootFiles = rootFiles is null ? null : [.. Docs.DocsIndexService.NormalizeRootFiles(rootFiles)];
        project.DocsTypes = types is null ? null : [.. Docs.DocsIndexService.NormalizeTypes(types)];
        // Пустая строка — «вернуть авто-выбор README», как у color/groupId выше
        project.DocsHome = home is null ? project.DocsHome : Docs.DocsIndexService.NormalizeHome(home);
        // Исключения нормализуются против ИТОГОВЫХ папок: правка folders здесь же
        // выкидывает исключения, ставшие неактуальными
        if (excludeFolders is not null)
            project.DocsExcludeFolders =
                [.. Docs.DocsIndexService.NormalizeExcludeFolders(excludeFolders,
                    normalizedFolders ?? [.. Docs.DocsIndexService.DefaultScope.Folders])];
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Установить подобранный значок (ADR-009 §6): Kind = Glyph, Glyph = {Name, SetAt}.
    // Значок обязан пройти валидацию ДО вызова (контроллер, ProjectIconGlyphService.ValidateGlyph) —
    // инвариант «валидация на входе в стор» (§11.3).
    public Project SetIconGlyph(string id, ProjectGlyph glyph)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.Icon.Kind = ProjectIconKind.Glyph;
        project.Icon.Glyph = glyph;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Переключить режим отображения иконки (инициалы ↔ значок) БЕЗ стирания значка —
    // это «путь назад» на инициалы с сохранённым значком (и обратно). Переход в Glyph
    // допустим только при наличии Glyph (иначе показывать нечего) — гарантирует контроллер.
    public Project SetIconKind(string id, ProjectIconKind kind)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.Icon.Kind = kind;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Поставить загруженную картинку иконкой: байты уже проверены вызывающим
    // (ProjectIconImage.Detect). Новый файл пишется под новым именем — оно же cache-buster,
    // прежний удаляется после сохранения стора.
    public Project SetIconImage(string id, byte[] content, string extension)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        var dir = Path.Combine(IconImagesDir, id);
        Directory.CreateDirectory(dir);
        var file = $"icon-{Guid.NewGuid():N}.{extension}";
        File.WriteAllBytes(Path.Combine(dir, file), content);

        var previous = project.Icon.ImageFile;
        project.Icon.Kind = ProjectIconKind.Image;
        project.Icon.ImageFile = file;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        if (!string.IsNullOrEmpty(previous))
            try { File.Delete(Path.Combine(dir, previous)); } catch { /* не критично */ }
        return project;
    }

    // Установить значок фоновой миграцией (ADR-009 §10). Отличается от SetIconGlyph двумя
    // вещами: UpdatedAt НЕ трогаем — по нему сортируется список проектов, и массовая
    // миграция перетасовала бы его целиком (та же причина, что у методов фона ниже); а
    // проверка «значка ещё нет» идёт под тем же локом, что и запись — выбор пользователя,
    // случившийся между отбором кандидатов миграции и обработкой, не перетирается.
    public bool TrySetIconGlyphMigrated(string id, ProjectGlyph glyph)
    {
        lock (_saveLock)
        {
            var project = _projects.GetValueOrDefault(id);
            // Загруженная картинка — явный выбор владельца, значок поверх неё не ставим
            if (project is null || project.Icon.Glyph is not null
                || project.Icon.Kind == ProjectIconKind.Image) return false;
            project.Icon.Kind = ProjectIconKind.Glyph;
            project.Icon.Glyph = glyph;
            JsonFileStore.Save(_storePath, _projects.Values.ToList());
            return true;
        }
    }

    // === Фон проекта (ADR-008) ===
    // Состояние живёт в самой записи проекта — отдельного стора «что уже прогнали» нет,
    // поэтому повторный запуск массового прогона это no-op. UpdatedAt здесь НЕ трогаем:
    // по нему идёт сортировка списка проектов, а фоновая генерация 39 фонов перетасовала
    // бы его целиком.

    /// <summary>
    /// Взять проект в работу: Pending + StartedAt под тем же локом, что и Save. Два тика
    /// прогона или тик и кнопка не заберут один проект дважды. Протухший Pending (сервер
    /// упал в середине) перезабирается.
    /// </summary>
    /// <param name="candidatesOnly">
    /// Режим массового прогона (ADR-008 §10): забирать только проекты, которых генерация
    /// НИКОГДА не касалась (<c>Background == null</c>), плюс протухший Pending.
    /// Failed механика захвата пропускает, но отбор кандидатов
    /// (<c>ProjectBackgroundBackfill.IsCandidate</c>) его не возвращает: единственный путь
    /// Failed → прогон — тот, где он успел протухнуть в Pending.
    /// Generated/Standard не проходят — защита от перетирания чужой успешной работы.
    /// Проверка идёт под тем же локом, что и захват, — иначе кнопка «Вернуть стандартный»,
    /// нажатая между выбором кандидатов и их обработкой, была бы перетёрта прогоном.
    /// </param>
    public bool TryBeginBackground(string id, TimeSpan? staleAfter = null, bool candidatesOnly = false)
    {
        var stale = staleAfter ?? TimeSpan.FromMinutes(10);
        lock (_saveLock)
        {
            var project = _projects.GetValueOrDefault(id);
            if (project is null) return false;
            var current = project.Background;
            if (current is { Kind: ProjectBackgroundKind.Pending }
                && current.StartedAt is { } started
                && DateTime.UtcNow - started < stale)
                return false;
            if (candidatesOnly && current is not null
                               and not { Kind: ProjectBackgroundKind.Pending }
                               and not { Kind: ProjectBackgroundKind.Failed })
                return false;

            project.Background = new ProjectBackground
            {
                Kind = ProjectBackgroundKind.Pending,
                TileFile = current?.TileFile,   // прежний тайл живёт, пока новый не готов
                StartedAt = DateTime.UtcNow,
                GeneratedAt = current?.GeneratedAt,
                Attempts = (current?.Attempts ?? 0) + 1,
            };
            JsonFileStore.Save(_storePath, _projects.Values.ToList());
        }
        return true;
    }

    /// <summary>Успешная генерация: ссылка на новый тайл, прежний файл удаляется.</summary>
    public Project SetBackgroundGenerated(string id, string tileFile)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        DeleteBackgroundAsset(id, project.Background?.TileFile, keep: tileFile);
        project.Background = new ProjectBackground
        {
            Kind = ProjectBackgroundKind.Generated,
            TileFile = tileFile,
            GeneratedAt = DateTime.UtcNow,
            Attempts = project.Background?.Attempts ?? 1,
        };
        Save();
        return project;
    }

    /// <summary>«Вернуть стандартный»: файл удаляется, автопрогон такой проект не трогает.</summary>
    public Project SetBackgroundStandard(string id)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        DeleteBackgroundAsset(id, project.Background?.TileFile, keep: null);
        project.Background = new ProjectBackground
        {
            Kind = ProjectBackgroundKind.Standard,
            Attempts = project.Background?.Attempts ?? 0,
        };
        Save();
        return project;
    }

    /// <summary>Неудача генерации: прежний тайл (если был) остаётся, повтор — только руками.</summary>
    public Project SetBackgroundFailed(string id, string reason)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        var previous = project.Background;
        // Был удачный тайл — остаёмся на нём: неудачная перегенерация не должна отбирать
        // у пользователя уже работающий фон
        project.Background = previous is { Kind: ProjectBackgroundKind.Pending, TileFile: not null }
            ? new ProjectBackground
            {
                Kind = ProjectBackgroundKind.Generated,
                TileFile = previous.TileFile,
                GeneratedAt = previous.GeneratedAt,
                Attempts = previous.Attempts,
                FailReason = reason,
            }
            : new ProjectBackground
            {
                Kind = ProjectBackgroundKind.Failed,
                Attempts = previous?.Attempts ?? 1,
                FailReason = reason,
            };
        Save();
        return project;
    }

    // Удалить прежний тайл фона (кроме keep); ошибки удаления не критичны
    private void DeleteBackgroundAsset(string projectId, string? file, string? keep)
    {
        if (string.IsNullOrEmpty(file) || file == keep) return;
        try { File.Delete(Path.Combine(BackgroundsDir, projectId, file)); } catch { /* не критично */ }
    }

    /// <summary>Сохраняет git-настройки проекта (remote, режим авто-коммита, override промпта коммита).</summary>
    /// <remarks>Конвенция строковых полей: null = «не менять», "" = «очистить» (сбросить в null).</remarks>
    public Project UpdateGitSettings(string id, string? remoteUrl = null, bool? autoCommit = null,
        bool? autoPush = null, string? commitPromptOverride = null)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        if (remoteUrl is not null) project.GitRemoteUrl = remoteUrl.Length == 0 ? null : remoteUrl;
        if (autoCommit is not null) project.GitAutoCommit = autoCommit.Value;
        if (autoPush is not null) project.GitAutoPush = autoPush.Value;
        if (commitPromptOverride is not null)
            project.CommitPromptOverride = commitPromptOverride.Length == 0 ? null : commitPromptOverride;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Зафиксировать исход каркаса знакомства v2: ключ применённого пресета или отказ
    // (ProjectPreset.None). Валидацию ключа делает вызывающий код (эндпоинт резолвит
    // его по каталогу) — здесь сеттер, как у остальных точечных обновлений.
    public Project SetPresetKey(string id, string key)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.PresetKey = key;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Зафиксировать состояние знакомства проекта (D2): "declined" — человек снял баннер,
    // незавершённая сессия знакомства чистится вместе с ним; null — восстановлено.
    // Проверку устаревшего состояния (409) делает вызывающий под ProjectIntroLocks.
    public Project SetIntroState(string id, string? state)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.IntroState = state;
        if (state == ProjectIntroState.Declined) project.OnboardingSessionId = null;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Зафиксировать завершение знакомства проекта (Б3, быстрый проход): IntroState=done
    // (ярлык стора — повторный quick отвечает 409) и IntroCompletedVia=чем завершено
    // ("quick"). Пишется ПОСЛЕДНИМ шагом быстрого прохода — как PresetKey в применении
    // каркаса: до этой записи повтор добирает недостающее, после — 409.
    public Project SetIntroCompleted(string id, string via)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.IntroState = ProjectIntroState.Done;
        project.IntroCompletedVia = via;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Список участников общего проекта (shared-projects). Пустой список нормализует сама
    // модель в null. Валидацию (роли, дубли, владельца) делает ProjectMembershipService.
    public Project SetMembers(string id, List<ProjectMember>? members)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.Members = members;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Кастомные колонки Kanban-доски проекта; пустой список/null → дефолтные 3
    // Тумблер рук локального проекта (ADR-016 §7): одно из условий ProjectCapabilities.HandsRefusal.
    // Пересоздание адаптеров живых чатов — забота вызывающего контроллера.
    public Project SetHandsEnabled(string id, bool enabled)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.HandsEnabled = enabled;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // Порог автоправила архивации чатов проекта (флаг chat-auto-archive): null — наследовать
    // личный порог владельца. Диапазон валидирует контроллер, здесь сеттер, как у остальных
    // точечных обновлений.
    public Project SetArchiveAfterDays(string id, int? days)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.ArchiveAfterDays = days;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    public Project UpdateBoardColumns(string id, List<BoardColumn>? columns)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.BoardColumns = columns is null || columns.Count == 0 ? null : columns;
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    public Project UpdateTags(string id, List<ProjectTag> registry)
    {
        var project = _projects.GetValueOrDefault(id)
            ?? throw new KeyNotFoundException($"Проект не найден: {id}");
        project.TagRegistry = registry ?? [];
        project.UpdatedAt = DateTime.UtcNow;
        Save();
        return project;
    }

    // --- Темы чатов проекта ---
    // Реестр меняется копией списка под _subjectsLock: читатели (группировка, проход) держат
    // старый экземпляр и не ловят «коллекция изменена». Удаление темы чатов не трогает —
    // висячий SubjectId везде читается как «без темы», каскада нет (и цикла DI тоже:
    // ProjectManager про сессии не знает).
    private readonly Lock _subjectsLock = new();

    public IReadOnlyList<ProjectSubject> GetSubjects(string projectId) =>
        _projects.GetValueOrDefault(projectId)?.SubjectRegistry.OrderBy(s => s.Order).ToList() ?? [];

    public bool HasSubject(string projectId, string subjectId) =>
        _projects.GetValueOrDefault(projectId)?.SubjectRegistry.Any(s => s.Id == subjectId) == true;

    // Ручной PUT реестра целиком. Тема с известным Id — правка существующей: изменение имени,
    // цвета или места среди прежних тем у темы модели переводит её в human (уборка пустых тем
    // такую больше не удалит). Место сравнивается ОТНОСИТЕЛЬНОЕ: абсолютный Order съезжает сам
    // (удалили соседа, клиент не прислал order), и это не правка темы человеком. Цвет клиент
    // обязан присылать всегда — пропущенный color читается как «цвет снят». Без Id или с
    // неизвестным Id — новая тема человека. Тем нет в запросе — удалены. Имена чистит
    // санитайзер; дубли по ключу имени и повтор Id — отказ.
    public IReadOnlyList<ProjectSubject> ReplaceSubjects(string projectId, IReadOnlyList<ProjectSubjectEdit> edits)
    {
        if (edits.Count > ChatSubjectRules.MaxSubjectsHuman)
            throw new ArgumentException($"Тем не больше {ChatSubjectRules.MaxSubjectsHuman}");
        lock (_subjectsLock)
        {
            var project = _projects.GetValueOrDefault(projectId)
                ?? throw new KeyNotFoundException($"Проект не найден: {projectId}");
            var current = project.SubjectRegistry.ToDictionary(s => s.Id);
            var keys = new HashSet<string>(StringComparer.Ordinal);
            var ids = new HashSet<string>(StringComparer.Ordinal);
            var rows = new List<(ProjectSubjectEdit Edit, string Name, int Order, ProjectSubject? Old)>(edits.Count);
            for (var i = 0; i < edits.Count; i++)
            {
                var edit = edits[i];
                var name = ChatSubjectRules.SanitizeName(edit.Name)
                    ?? throw new ArgumentException(
                        $"Недопустимое имя темы «{edit.Name}»: 2–{ChatSubjectRules.MaxNameLength} символов, буквы, цифры, пробел и дефис");
                if (!keys.Add(ChatSubjectRules.NameKey(name)))
                    throw new ArgumentException($"Тема «{name}» указана дважды");
                // Две строки с одним Id дали бы две темы с одним ключом — следующий PUT
                // падал бы на ToDictionary, и реестр через API больше не правился бы
                if (edit.Id is { } eid && !ids.Add(eid))
                    throw new ArgumentException($"Тема с id «{eid}» указана дважды");
                rows.Add((edit, name, edit.Order ?? i,
                    edit.Id is { } id && current.TryGetValue(id, out var old) ? old : null));
            }

            // Место прежней темы среди прежних тем, переживших правку: до и после
            var survivors = rows.Where(r => r.Old is not null).Select(r => r.Old!.Id).ToHashSet(StringComparer.Ordinal);
            var rankBefore = project.SubjectRegistry.Where(s => survivors.Contains(s.Id)).OrderBy(s => s.Order)
                .Select((s, idx) => (s.Id, idx)).ToDictionary(x => x.Id, x => x.idx, StringComparer.Ordinal);
            var rankAfter = rows.Select((r, pos) => (r, pos)).Where(x => x.r.Old is not null)
                .OrderBy(x => x.r.Order).ThenBy(x => x.pos)
                .Select((x, idx) => (x.r.Old!.Id, idx)).ToDictionary(x => x.Id, x => x.idx, StringComparer.Ordinal);

            var next = new List<ProjectSubject>(rows.Count);
            foreach (var (edit, name, order, old) in rows)
            {
                if (old is not null)
                {
                    var touched = old.Name != name || old.Color != edit.Color
                        || rankBefore[old.Id] != rankAfter[old.Id];
                    next.Add(new ProjectSubject
                    {
                        Id = old.Id, Name = name, Order = order, Color = edit.Color, CreatedAt = old.CreatedAt,
                        CreatedBy = touched ? SubjectSources.Human : old.CreatedBy,
                    });
                }
                else
                {
                    next.Add(new ProjectSubject
                    {
                        Name = name, Order = order, Color = edit.Color, CreatedBy = SubjectSources.Human,
                    });
                }
            }
            project.SubjectRegistry = next;
            project.UpdatedAt = DateTime.UtcNow;
            Save();
            return GetSubjects(projectId);
        }
    }

    // Новые темы от модели. Под замком ещё раз сверяет ключи имён с реестром (между снимком
    // прохода и записью человек мог завести такую же тему) и потолки MaxSubjectsPerProject
    // (на темы модели) и MaxSubjectsHuman (на реестр целиком).
    // Возвращает ключ имени → id темы (существующей или новой); имя, не влезшее в потолок,
    // в словарь не попадает — его чаты остаются «без темы». UpdatedAt проекта не двигает:
    // фоновая работа — не правка проекта человеком.
    public IReadOnlyDictionary<string, string> AddAiSubjects(string projectId, IReadOnlyList<string> names, DateTime nowUtc)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (names.Count == 0) return result;
        lock (_subjectsLock)
        {
            if (_projects.GetValueOrDefault(projectId) is not { } project) return result;
            var next = project.SubjectRegistry.ToList();
            var byKey = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var s in next) byKey.TryAdd(ChatSubjectRules.NameKey(s.Name), s.Id);
            var added = false;
            foreach (var raw in names)
            {
                if (ChatSubjectRules.SanitizeName(raw) is not { } name) continue;
                var key = ChatSubjectRules.NameKey(name);
                if (byKey.TryGetValue(key, out var existing)) { result[key] = existing; continue; }
                // Потолок модели считает только ЕЁ темы (темы человека его не съедают), общий
                // потолок реестра — все
                if (next.Count(s => s.CreatedBy == SubjectSources.Ai) >= ChatSubjectRules.MaxSubjectsPerProject
                    || next.Count >= ChatSubjectRules.MaxSubjectsHuman) continue;
                var subject = new ProjectSubject
                {
                    Name = name,
                    Order = next.Count == 0 ? 0 : next.Max(s => s.Order) + 1,
                    CreatedBy = SubjectSources.Ai,
                    CreatedAt = nowUtc,
                };
                next.Add(subject);
                byKey[key] = subject.Id;
                result[key] = subject.Id;
                added = true;
            }
            if (added)
            {
                project.SubjectRegistry = next;
                Save();
            }
        }
        return result;
    }

    // Человек кладёт чат в тему — тема становится его (замечание Н-5 повторного ревью): иначе
    // уборка пустых AI-тем в конце прохода могла бы снести тему, в которую он только что
    // перенёс чат. Зовётся ДО записи сессии: проверка «тема есть» и перевод в human — одно
    // действие под замком реестра, уборка (тот же замок) больше не вклинится между ними.
    // false — темы нет (удалена или чужая), запись сессии не делается.
    public bool MarkSubjectHuman(string projectId, string subjectId)
    {
        lock (_subjectsLock)
        {
            if (_projects.GetValueOrDefault(projectId) is not { } project) return false;
            var subject = project.SubjectRegistry.FirstOrDefault(s => s.Id == subjectId);
            if (subject is null) return false;
            if (subject.CreatedBy == SubjectSources.Human) return true;
            project.SubjectRegistry = project.SubjectRegistry
                .Select(s => s.Id == subjectId
                    ? new ProjectSubject
                    {
                        Id = s.Id, Name = s.Name, Order = s.Order, Color = s.Color, CreatedAt = s.CreatedAt,
                        CreatedBy = SubjectSources.Human,
                    }
                    : s)
                .ToList();
            Save();
            return true;
        }
    }

    // Уборка в конце прохода: тема модели без единого чата удаляется. Темы человека — никогда.
    // used — id тем, на которые сейчас ссылается хоть один чат проекта.
    public int RemoveEmptyAiSubjects(string projectId, IReadOnlySet<string> used)
    {
        lock (_subjectsLock)
        {
            if (_projects.GetValueOrDefault(projectId) is not { } project) return 0;
            var next = project.SubjectRegistry
                .Where(s => s.CreatedBy != SubjectSources.Ai || used.Contains(s.Id))
                .ToList();
            var removed = project.SubjectRegistry.Count - next.Count;
            if (removed == 0) return 0;
            project.SubjectRegistry = next;
            Save();
            return removed;
        }
    }

    // Нижняя граница фонового разбора: ставится один раз, на первом тике фона по проекту.
    // Возвращает действующее значение.
    public DateTime EnsureSubjectsSweepSince(string projectId, DateTime nowUtc)
    {
        lock (_subjectsLock)
        {
            if (_projects.GetValueOrDefault(projectId) is not { } project) return nowUtc;
            if (project.SubjectsSweepSince is { } since) return since;
            project.SubjectsSweepSince = nowUtc;
            Save();
            return nowUtc;
        }
    }

    // Все проекты, чей RootPath указывает на ту же папку (датасет знаний общий per-RootPath):
    // каскад удаления и события синка знаний должны учитывать соседей по папке.
    // rootPath — путь НА СЕРВЕРЕ, поэтому локальные проекты (ADR-016) в соседи не попадают
    // никогда: их папка на другой машине, даже если строка пути совпала.
    public IReadOnlyCollection<Project> GetByRootPath(string rootPath)
    {
        var key = ProjectCapabilities.FolderKey(null, rootPath);
        return _projects.Values
            .Where(p => ProjectCapabilities.FolderKey(p) == key)
            .ToList();
    }

    // Подмести ключ сервера из McpServersOn всех проектов владельца — вызывается при
    // удалении сервера из реестра и смене его ключа: новый сервер под старым ключом
    // молча унаследовал бы чужие права. Возвращает число тронутых проектов.
    public int PurgeMcpKey(string ownerId, string serverKey)
    {
        var key = serverKey.Trim().ToLowerInvariant();
        var touched = 0;
        foreach (var p in _projects.Values.Where(p => p.OwnerId == ownerId))
        {
            if (p.McpServersOn is not { Count: > 0 } on) continue;
            var kept = on.Where(k => !string.Equals(k, key, StringComparison.OrdinalIgnoreCase)).ToList();
            if (kept.Count == on.Count) continue;
            p.McpServersOn = kept.Count == 0 ? null : kept;
            p.UpdatedAt = DateTime.UtcNow;
            touched++;
        }
        if (touched > 0) Save();
        return touched;
    }

    // Отвязывает все проекты от удаляемой группы (вызывается при удалении группы)
    public void ClearGroup(string groupId)
    {
        var moved = _projects.Values.Where(p => p.GroupId == groupId).ToList();
        foreach (var p in moved) p.GroupId = null;
        if (moved.Count > 0) Save();
        foreach (var p in moved) RaiseMembership(p, groupId);
    }

    // Сборка частей промпта переехала в спину (Core: Services/Llm/SystemPromptComposer) —
    // вертикали Llm нужна была сама функция, а не ProjectManager. Встроенная часть
    // остаётся здесь и уходит в композитор параметром.
    public static string BuildSystemPrompt(string? userPrompt, bool hasDify,
        Dictionary<string, List<string>>? documentTags = null) =>
        Llm.SystemPromptComposer.BuildSystemPrompt(BuiltInSystemPrompt, userPrompt, hasDify, documentTags);

    public bool Delete(string id)
    {
        var removed = _projects.TryRemove(id, out _);
        if (removed)
        {
            // Тайлы фона и загруженная картинка иконки: осиротевших файлов не остаётся,
            // сборщика сирот не требуется
            foreach (var root in new[] { BackgroundsDir, IconImagesDir })
            {
                try
                {
                    var dir = Path.Combine(root, id);
                    if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
                }
                catch { /* не критично */ }
            }
            Save();
        }
        return removed;
    }

    private void Load()
    {
        var list = JsonFileStore.Load<List<Project>>(_storePath,
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        if (list is not null)
            foreach (var p in list)
            {
                // Старые записи (данные до ADR-009) не несут icon или несут явный null —
                // нормализуем на чтении в «без значка»: тот же дефолтный запись initials,
                // что получает новый проект без цвета. Без этого разыменования Icon в
                // контроллере (ProjectIconDto, endpoints иконки), в мутациях стора и в
                // миграции значков падают на таком проекте (дефект d77bd1bf: один старый
                // проект ронял весь GET /api/projects с 500). Create задаёт Icon всегда,
                // Load — единственный вход данных в память: инвариант «Icon в памяти
                // не null» держится этой одной строкой.
                p.Icon ??= new();
                _projects[p.Id] = p;
            }

        // Миграция: проекты без OwnerId → первый пользователь
        var firstUser = _users.GetFirst();
        if (firstUser is not null)
        {
            var needsSave = false;
            foreach (var p in _projects.Values.Where(p => p.OwnerId is null))
            {
                p.OwnerId = firstUser.Id;
                needsSave = true;
            }
            if (needsSave) Save();
        }

        // Миграция: очищаем SystemPrompt от встроенных частей — теперь хранится только пользовательский текст
        var needsPromptMigration = false;
        foreach (var p in _projects.Values)
        {
            var original = p.SystemPrompt;

            // Убираем Dify-инструкцию из хранимого промпта (теперь добавляется динамически)
            if (p.SystemPrompt?.Contains("mcp__dify__search_knowledge") == true)
            {
                p.SystemPrompt = null;
            }

            // Старый дефолтный промпт теперь является встроенным — убираем из хранимого значения
            if (p.SystemPrompt == BuiltInSystemPrompt)
                p.SystemPrompt = null;

            // Встроенный fal-ai промпт мог попасть в пользовательскую часть — зачищаем
            var builtIn = BuiltInSystemPrompt.TrimEnd();
            if (p.SystemPrompt?.Contains(builtIn) == true)
            {
                if (p.SystemPrompt.Length <= builtIn.Length + 50)
                {
                    p.SystemPrompt = null;
                }
                else
                {
                    p.SystemPrompt = p.SystemPrompt
                        .Replace("\n\n" + builtIn, "")
                        .Replace(builtIn + "\n\n", "")
                        .Replace(builtIn, "")
                        .Trim();
                    if (string.IsNullOrWhiteSpace(p.SystemPrompt)) p.SystemPrompt = null;
                }
            }

            if (p.SystemPrompt != original)
                needsPromptMigration = true;
        }
        if (needsPromptMigration) Save();
    }

    private void Save()
    {
        lock (_saveLock)
        {
            JsonFileStore.Save(_storePath, _projects.Values.ToList());
        }
    }
}
