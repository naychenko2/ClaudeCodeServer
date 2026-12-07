using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Models;

/// <summary>
/// Где работает группа подсистем проекта (ADR-016 §4): на сервере, на устройстве (в агенте)
/// или нигде. Строки, а не enum: в DTO едут как есть, фронт сравнивает их литералами.
/// </summary>
public static class CapabilityHost
{
    public const string Server = "server";
    public const string Device = "device";
    public const string Off = "off";
}

/// <summary>Состояние одной группы подсистем у конкретного проекта.</summary>
/// <param name="Host">Где группа работает — <see cref="CapabilityHost"/>.</param>
/// <param name="Available">Можно ли пользоваться группой прямо сейчас.</param>
/// <param name="Reason">Почему недоступна — готовый текст для человека; null, если доступна.</param>
/// <param name="Features">Состав группы — ключи <see cref="ProjectFeatures"/>.</param>
public sealed record ProjectCapabilityGroup(string Host, bool Available, string? Reason, IReadOnlyList<string> Features);

/// <summary>Можно ли запускать ход проекта прямо сейчас.</summary>
public sealed record ProjectExecCapability(bool Available, string? Reason);

/// <summary>
/// Доступны ли плагины проекта (ADR-031 §5.8): у серверного — да, у локального в MVP —
/// нет (каталог пакетов и секреты на устройство не едут). Причина — текст для человека.
/// </summary>
public sealed record ProjectPluginsCapability(bool Available, string? Reason);

/// <summary>
/// Можно ли вести раздел вики для проекта (ADR-035, решение 9а, Ф0–Ф1): у серверного — да;
/// у локального — нет, до фичи «Вики локальных проектов» (вариант А: раздел на сервере,
/// условия включения — там). Причина — текст для человека.
/// </summary>
public sealed record ProjectWikiSectionCapability(bool Available, string? Reason);

/// <summary>Вердикт для фоновой работы по проекту (ADR-016, план §5).</summary>
public enum ProjectBackgroundVerdict
{
    /// <summary>Запускать можно: серверный проект или готовое устройство.</summary>
    Ready,
    /// <summary>Устройство не готово (офлайн, нет exec, харнес) — ждать его выхода в онлайн.</summary>
    WaitDevice,
    /// <summary>Устройства нет или оно отозвано — ждать нечего.</summary>
    DeviceGone,
}

/// <summary>
/// Вердикт фоновой работы с устройством проекта. <see cref="DeviceId"/> — устройство
/// локального проекта (null у серверного), <see cref="Reason"/> — текст для человека.
/// </summary>
public sealed record ProjectBackgroundGate(ProjectBackgroundVerdict Verdict, string? DeviceId, string? Reason)
{
    public static readonly ProjectBackgroundGate Ready = new(ProjectBackgroundVerdict.Ready, null, null);

    public bool IsReady => Verdict == ProjectBackgroundVerdict.Ready;
    public bool MustWait => Verdict == ProjectBackgroundVerdict.WaitDevice;
}

/// <summary>
/// Ключи подсистем проекта для матрицы (ADR-016 §4). Фронт скрывает панели по группе, в
/// которую входит ключ, а не по <c>deviceId</c> проекта.
/// </summary>
public static class ProjectFeatures
{
    // Привязаны к файлам проекта
    public const string Files = "files";
    public const string Diff = "diff";
    public const string Git = "git";
    public const string FileWatcher = "fileWatcher";
    public const string Terminal = "terminal";
    public const string DevServers = "devServers";
    public const string Skills = "skills";
    public const string Attachments = "attachments";

    // Платформа
    public const string Chat = "chat";
    public const string History = "history";
    public const string Tasks = "tasks";
    public const string Memory = "memory";
    public const string Personas = "personas";
    public const string Notes = "notes";
    public const string Costs = "costs";
    public const string Tts = "tts";

    // Нужен контент проекта на сервере
    public const string Knowledge = "knowledge";
    public const string CodeGraph = "codeGraph";
    public const string Dossiers = "dossiers";
    public const string Docs = "docs";
    public const string MapHygiene = "mapHygiene";

    // Нужен транскрипт CLI на сервере (ADR-016: у локального проекта он живёт на устройстве)
    public const string LiveSubagents = "liveSubagents";
    public const string WorkflowView = "workflowView";
    public const string ChatBranch = "chatBranch";

    // Руки на устройстве (ADR-016, раздел «Руки»): ни в одну группу не входят — доступность
    // считает ProjectCapabilities.HandsRefusal, а не состояние группы
    public const string Hands = "hands";

    // Плагины (ADR-031): пакет владельца — навыки/команды CLI, панели, MCP/секреты.
    // Доступность считает ProjectCapabilities.Plugins, а не группа.
    public const string Plugins = "plugins";

    public static readonly IReadOnlyList<string> FileBound =
        [Files, Diff, Git, FileWatcher, Terminal, DevServers, Skills, Attachments];

    public static readonly IReadOnlyList<string> Platform =
        [Chat, History, Tasks, Memory, Personas, Notes, Costs, Tts];

    public static readonly IReadOnlyList<string> ServerContent =
        [Knowledge, CodeGraph, Dossiers, Docs, MapHygiene];

    public static readonly IReadOnlyList<string> Transcript =
        [LiveSubagents, WorkflowView, ChatBranch];
}

/// <summary>
/// Профиль «проект-предмет» (детский режим, ADR-041 ред. 5–6, разрез §11.2/§12): что можно
/// проекту, привязанному к предмету ребёнка. Включены только файлы, синк Dify, доска задач
/// (задачи ребёнка, Б20d) и заметки проекта (решения 60/76/80); остальное выключено. Каждое bool-свойство — строка таблицы в
/// <c>ProjectCapabilitiesTests</c>: новое свойство без строки там — красный тест.
/// Фронт получает профиль в поле <c>capabilities.childSubject</c> ответа проекта (null у обычных).
/// </summary>
public sealed record ProjectChildSubjectProfile
{
    public bool Files { get; init; } = true;
    public bool KnowledgeSync { get; init; } = true;
    public bool TasksBoard { get; init; } = true;
    public bool TaskExecutor { get; init; }
    public bool Workflows { get; init; }
    public bool Git { get; init; }
    public bool DevServers { get; init; }
    public bool Terminal { get; init; }
    public bool CodeGraph { get; init; }
    public bool Onboarding { get; init; }
    public bool Icon { get; init; }
    public bool Background { get; init; }
    public bool MapHygiene { get; init; }
    public bool Wiki { get; init; }
    public bool Plugins { get; init; }
    public bool McpRegistry { get; init; }
    public bool PersonaAutomation { get; init; }
    public bool FileWatchers { get; init; }
    public bool Tags { get; init; }
    public bool Summaries { get; init; }
    public bool Memory { get; init; }
    public bool Changelog { get; init; }
    public bool ChangedBy { get; init; }
    public bool Notes { get; init; } = true;
    /// <summary>Ход в проекте-предмете допустим только у детских чатов.</summary>
    public bool TurnsOnlyForChildChats { get; init; } = true;
}

/// <summary>
/// Матрица возможностей проекта (ADR-016 §4) — ЕДИНСТВЕННАЯ точка правды о том, серверный
/// проект или локальный и что из этого следует, для фронта и серверных guard'ов. Инлайновых
/// проверок локальности (<c>DeviceId != null</c>, <c>IsLocal</c>) вне этого файла не заводим:
/// их ловит сторож G10 (<c>ProjectCapabilitiesGuardTests</c>).
///
/// Четыре группы: <see cref="Files"/> — подсистемы, привязанные к файлам (у локального проекта —
/// в агенте устройства), <see cref="Platform"/> — всегда на сервере, <see cref="ServerContent"/>
/// — нужен контент проекта на сервере (у локального выключены), <see cref="Transcript"/> —
/// механики, читающие транскрипт CLI с диска сервера (у локального выключены).
/// </summary>
public sealed record ProjectCapabilities(
    string Host,
    string? DeviceId,
    ProjectCapabilityGroup Files,
    ProjectCapabilityGroup Platform,
    ProjectCapabilityGroup ServerContent,
    ProjectCapabilityGroup Transcript,
    ProjectExecCapability Exec,
    ProjectPluginsCapability Plugins,
    ProjectChildSubjectProfile? ChildSubject = null)
{
    public const string DeviceMissingReason = "Устройство проекта не найдено или отозвано";
    public const string DeviceOfflineReason = "Устройство проекта не в сети";
    public const string NoExecReason = "На устройстве нет агента AI Home для локальных проектов: чаты проекта не могут работать";
    public const string NoFilesReason = "Агент устройства пока не открывает файлы проекта: обновите агента";
    public const string NoRelayReason = "Агент устройства не умеет показывать файлы проекта на других устройствах: обновите агента";
    public const string NotDeviceBoundReason = "Проект не локальный: его файлы на сервере";
    public const string ServerContentOffReason = "У локального проекта недоступно: его файлы лежат на устройстве, а не на сервере";
    public const string TranscriptOnDeviceReason =
        "У локального проекта недоступно: подробная история чата хранится на его устройстве";
    public const string HandsNotLocalReason = "Руки есть только у локального проекта: ИИ управляет программами на устройстве проекта";
    public const string HandsAgentOutdatedReason =
        "Агент устройства старой версии, в нём нет рук: обновите агента AI Home на устройстве";
    public const string HandsNotWindowsReason = "Руки есть только у агента на Windows: на этом устройстве их нет";
    public const string HandsProjectOffReason = "Руки выключены в настройках проекта";
    public const string PluginsLocalOffReason =
        "У локального проекта плагины выключены: каталог пакетов и секреты на устройство не едут (MVP)";
    public const string ChildSubjectOffReason = "В проекте-предмете ребёнка это отключено";
    public const string WikiSectionLocalOffReason =
        "У локального проекта вики пока не ведётся: его раздел появится на сервере после пилота (Ф0–Ф1 — отказ)";

    /// <summary>Проект привязан к устройству. Единственная проверка локальности во всём коде.</summary>
    public static bool IsDeviceBound(Project project) => project.DeviceId is not null;

    /// <summary>
    /// Проект-предмет ребёнка (ADR-041 ред. 7): ЕДИНСТВЕННАЯ точка чтения признака для
    /// матрицы, права доступа (<see cref="Access.ProjectAccess"/>), ChildModeGate и индексатора
    /// базы знаний предмета. Определение маркера остаётся в модели (<c>Project.IsChildSubject</c>
    /// по <c>ChildSubjectId</c>), здесь — то, как его читают: инлайновых
    /// <c>project.IsChildSubject</c> вне этого файла не заводим (тот же приём, что
    /// <see cref="IsDeviceBound"/> для локальности). null-проект — не проект-предмет.
    /// </summary>
    public static bool IsChildSubject(Project? project) => project?.IsChildSubject == true;

    /// <summary>Файлы проекта лежат на диске сервера — вход серверной файловой подсистемы допустим.</summary>
    public static bool FilesOnServer(Project project) => !IsDeviceBound(project);

    /// <summary>
    /// Начальный <see cref="Project.PresetKey"/> нового проекта (D2, разрез онбординга):
    /// ЕДИНСТВЕННАЯ точка для <c>ProjectManager.Create</c>/<c>CreateLocal</c> — инлайновых
    /// проверок локальности в вызывающих не заводим (сторож G10). Серверный проект → "pending"
    /// (каркас можно предложить); локальный (файлы на устройстве) и проект-предмет ребёнка
    /// (свой состав папок, ADR-041) → "none" (каркас не предлагаем, инвариант: ни один новый
    /// проект не остаётся в pending без выхода).
    /// </summary>
    public static string InitialPresetKey(Project project) =>
        IsDeviceBound(project) || IsChildSubject(project) ? ProjectPreset.None : ProjectPreset.Pending;

    /// <summary>
    /// Может ли проект быть общим (shared-projects, разрез §2.6): только серверный. У локального
    /// файлы живут на машине владельца, а запись к ним идёт только агентом по localhost с машины
    /// проекта — участник с другой машины не смог бы править их вообще. Отказ проверяется ДО
    /// записи участника; это та же единственная точка правды, что и остальная матрица.
    /// </summary>
    public static bool Shareable(Project project) => FilesOnServer(project);

    /// <summary>
    /// Доступны ли плагины проекта (ADR-031 §5.8, M8/minor) — ЕДИНАЯ точка для
    /// <c>PluginDirSource</c> и тестов: серверный проект (и ход без привязки, <c>project == null</c>)
    /// — да; локальный (<c>DeviceId != null</c>) в MVP — нет (каталог пакетов и секреты на
    /// устройство не едут). Устраняет дубль прямой проверки <see cref="IsDeviceBound"/> в
    /// <c>PluginDirSource</c>.
    /// </summary>
    public static ProjectPluginsCapability PluginsFor(Project? project) =>
        IsChildSubject(project) ? new ProjectPluginsCapability(false, ChildSubjectOffReason)
        : project is null || !IsDeviceBound(project)
            ? new ProjectPluginsCapability(true, null)
            : new ProjectPluginsCapability(false, PluginsLocalOffReason);

    /// <summary>
    /// Можно ли вести раздел вики для проекта (ADR-035, решение 9а, Ф0–Ф1) — ЕДИНАЯ точка для
    /// REST вики (S2f) и её тестов: серверный проект — да; локальный — нет, до фичи
    /// «Вики локальных проектов» (вариант А — раздел на сервере). Инлайновых проверок
    /// локальности в вызывающих не заводим (сторож G10).
    /// </summary>
    public static ProjectWikiSectionCapability WikiSectionFor(Project? project) =>
        IsChildSubject(project) ? new ProjectWikiSectionCapability(false, ChildSubjectOffReason)
        : project is null || !IsDeviceBound(project)
            ? new ProjectWikiSectionCapability(true, null)
            : new ProjectWikiSectionCapability(false, WikiSectionLocalOffReason);

    /// <summary>Работает ли у проекта группа «нужен контент на сервере» (Dify, CodeGraph, досье, Docs, уборка карты).</summary>
    public static bool ServerContentEnabled(Project project) => !IsDeviceBound(project);

    /// <summary>
    /// Транскрипты CLI (<c>.jsonl</c>) чатов проекта лежат на диске сервера. У локального проекта
    /// они живут только на устройстве: сервер их не ищет, не копирует и не удаляет — промах
    /// поиска по своему пути он принял бы за «транскрипта нет».
    /// </summary>
    public static bool TranscriptOnServer(Project project) => !IsDeviceBound(project);

    /// <summary>
    /// Можно ли отдавать ленту чата (<c>history.json</c> на сервере) серверной фоновой модели —
    /// например, разбору чатов по темам. Лента живёт на сервере у ВСЕХ проектов, включая
    /// локальные, а фоновый разбор ходит только в локальную модель (решение по плану
    /// «AI-группировка чатов», вариант Б), поэтому сейчас — всегда да. Метод остаётся точкой
    /// правды на случай смены политики; не путать с <see cref="TranscriptOnServer"/> — тот про
    /// <c>.jsonl</c> CLI.
    /// </summary>
    public static bool ChatFeedForServerAi(Project project) => true;

    /// <summary>
    /// Ключ папки проекта — пара «устройство + путь» (ADR-016 §1): одна и та же строка пути на
    /// сервере и на устройстве даёт разные ключи. У серверного проекта ключ совпадает с
    /// прежним <see cref="PathNormalizer.NormalizePath"/> — сторы на диске не мигрируют.
    /// </summary>
    public static string FolderKey(Project project) => FolderKey(project.DeviceId, project.RootPath);

    public static string FolderKey(string? deviceId, string rootPath) =>
        deviceId is null
            ? PathNormalizer.NormalizePath(rootPath)
            // Путь чужой машины: GetFullPath сервера его исказил бы (Windows-путь на Linux),
            // поэтому только разделители, хвост и регистр
            : "device:" + deviceId + ":" + NormalizeDevicePath(rootPath).ToLowerInvariant();

    /// <summary>
    /// Ключ датасета знаний проекта. null — у проекта нет серверного датасета вовсе (локальный:
    /// группа «контент на сервере» выключена), поэтому одноимённая серверная папка не делит с
    /// ним базу знаний.
    /// </summary>
    public static string? KnowledgeRoot(Project project) =>
        ServerContentEnabled(project) ? project.RootPath : null;

    /// <summary>
    /// Путь на устройстве в каноничной форме: абсолютный (корень диска Windows или «/»), без
    /// сегментов «.»/«..», единый разделитель по виду пути, без хвостового разделителя. На
    /// сервере не существует — проверять его наличие некому, кроме агента.
    /// </summary>
    public static string NormalizeDevicePath(string rootPath)
    {
        var raw = rootPath.Trim();
        var windows = raw.Length >= 3 && char.IsAsciiLetter(raw[0]) && raw[1] == ':' && raw[2] is '\\' or '/';
        if (!windows && !raw.StartsWith('/'))
            throw new ArgumentException("Путь на устройстве должен быть абсолютным: «C:\\папка» или «/папка»");
        var sep = windows ? '\\' : '/';
        var segments = raw.Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        if (segments.Any(s => s is "." or ".."))
            throw new ArgumentException("Путь на устройстве не должен содержать «.» и «..»");
        return windows
            ? segments.Length == 1 ? segments[0] + sep : string.Join(sep, segments)
            : "/" + string.Join(sep, segments);
    }

    /// <summary>
    /// Можно ли привязать проект к устройству: устройство должно существовать и иметь возможность
    /// <c>exec</c>. null — можно, иначе готовый текст отказа. Онлайн не требуется:
    /// возможность хранится у устройства и в офлайне.
    /// </summary>
    public static string? BindRefusal(DeviceExecStatus? device)
    {
        if (device is null) return DeviceMissingReason;
        if (!device.HasCapability(DeviceCapabilities.Exec)) return NoExecReason;
        return null;
    }

    /// <summary>
    /// Потолок ожидания устройства для разовой фоновой работы (ADR-016, вариант А плана §5):
    /// то же окно, что у автозапуска задач по сроку. Истёк — отказ с уведомлением, а не тишина.
    /// </summary>
    public static readonly TimeSpan DeviceWaitCeiling = TimeSpan.FromHours(24);

    /// <summary>
    /// Просрочено ли ожидание устройства: с отметки прошло не меньше потолка. Half-open окно
    /// [Since, Since + Ceiling): ровно на потолке — уже просрочено. Одна формула просрочки
    /// для всех точек (сweep исполнителя и ответ снятия паузы) — второй копии быть не должно.
    /// </summary>
    public static bool DeviceWaitExpired(TaskItem task, DateTime nowUtc) =>
        task.DeviceWaitSince is { } since && nowUtc - since >= DeviceWaitCeiling;

    /// <summary>
    /// Можно ли фоновой работе (исполнитель задачи, волна штаба, очередь чата, автоматизация,
    /// опрос сторожа) запускать ход проекта прямо сейчас. Серверный проект — всегда да.
    /// Локальный: устройство готово — да; устройства нет (отозвано) — ждать нечего, отказ;
    /// иначе (офлайн, нет exec, агент устарел, харнес не готов) — ждать выхода устройства в
    /// онлайн. Устаревший агент — тоже ожидание, а не ошибка: после обновления он переподключится,
    /// а причина различает «агент обновляется» и «обновите агента».
    /// </summary>
    public static ProjectBackgroundGate BackgroundGate(Project project, DeviceExecStatus? device)
    {
        if (!IsDeviceBound(project)) return ProjectBackgroundGate.Ready;
        if (device is null)
            return new ProjectBackgroundGate(ProjectBackgroundVerdict.DeviceGone, project.DeviceId, DeviceMissingReason);
        var exec = For(project, device).Exec;
        return exec.Available
            ? new ProjectBackgroundGate(ProjectBackgroundVerdict.Ready, project.DeviceId, null)
            : new ProjectBackgroundGate(ProjectBackgroundVerdict.WaitDevice, project.DeviceId, exec.Reason);
    }

    /// <summary>
    /// Чтение файлов проекта с другого устройства через ретранслятор (ADR-016 §5): только у
    /// локального проекта и только пока его устройство онлайн, объявило ретранслятор и агент
    /// не ниже минимальной версии.
    /// null — можно, иначе причина для человека.
    /// </summary>
    public static string? RelayRefusal(Project project, DeviceExecStatus? device) =>
        !IsDeviceBound(project) ? NotDeviceBoundReason
        : device is null ? DeviceMissingReason
        : !device.Online ? DeviceOfflineReason
        : !device.HasCapability(DeviceCapabilities.Relay) ? NoRelayReason
        : device.AgentProblem;

    /// <summary>
    /// Можно ли чатам проекта подключать руки (ADR-016, раздел «Руки»): локальный проект,
    /// устройство объявило <see cref="DeviceCapabilities.Hands"/>, тумблер рук у проекта включён.
    /// null — можно, иначе причина для человека. Флага нет: руки у всех, выключатель — тумблер
    /// проекта. Мост едет в составе агента под Windows, поэтому Windows-устройство без
    /// возможности — это агент старой версии. Онлайн не требуется, как у <see cref="BindRefusal"/>:
    /// без сети ход откажет по <see cref="Exec"/>. Сеанса рук на машине нет (решение 1в): наличие
    /// моста, режим прав хода и занятость рук машины проверяет агент при подключении.
    /// Контракт шага Ш1; к серверу и фронту матрицу подключает Ш4.
    /// </summary>
    public static string? HandsRefusal(Project project, DeviceExecStatus? device, bool projectHandsEnabled) =>
        !IsDeviceBound(project) ? HandsNotLocalReason
        : device is null ? DeviceMissingReason
        : !device.HasCapability(DeviceCapabilities.Hands)
            ? device.Platform is null or "windows" ? HandsAgentOutdatedReason : HandsNotWindowsReason
        : !projectHandsEnabled ? HandsProjectOffReason
        : null;

    /// <summary>Профиль проекта-предмета: единственный экземпляр, значения — по умолчанию записи.</summary>
    public static readonly ProjectChildSubjectProfile ChildSubjectProfile = new();

    private static ProjectCapabilities ForChildSubject()
    {
        const string off = ChildSubjectOffReason;
        return new ProjectCapabilities(
            CapabilityHost.Server, null,
            new ProjectCapabilityGroup(CapabilityHost.Server, true, null, [ProjectFeatures.Files]),
            new ProjectCapabilityGroup(CapabilityHost.Server, true, null,
                [ProjectFeatures.Chat, ProjectFeatures.History, ProjectFeatures.Tasks, ProjectFeatures.Personas,
                 ProjectFeatures.Notes, ProjectFeatures.Costs, ProjectFeatures.Tts]),
            new ProjectCapabilityGroup(CapabilityHost.Server, true, null, [ProjectFeatures.Knowledge]),
            new ProjectCapabilityGroup(CapabilityHost.Off, false, off, ProjectFeatures.Transcript),
            new ProjectExecCapability(true, null),
            new ProjectPluginsCapability(false, off),
            ChildSubjectProfile);
    }

    /// <summary>
    /// Матрица для проекта. <paramref name="device"/> — состояние устройства проекта из шва
    /// <see cref="IDeviceExecChannel"/>; у серверного проекта не нужен, у локального null
    /// означает «устройства нет» (отозвано или канал недоступен).
    /// </summary>
    public static ProjectCapabilities For(Project project, DeviceExecStatus? device)
    {
        if (IsChildSubject(project)) return ForChildSubject();

        var platform = new ProjectCapabilityGroup(CapabilityHost.Server, true, null, ProjectFeatures.Platform);
        if (!IsDeviceBound(project))
            return new ProjectCapabilities(
                CapabilityHost.Server, null,
                new ProjectCapabilityGroup(CapabilityHost.Server, true, null, ProjectFeatures.FileBound),
                platform,
                new ProjectCapabilityGroup(CapabilityHost.Server, true, null, ProjectFeatures.ServerContent),
                new ProjectCapabilityGroup(CapabilityHost.Server, true, null, ProjectFeatures.Transcript),
                new ProjectExecCapability(true, null),
                PluginsFor(project));

        string? filesReason =
            device is null ? DeviceMissingReason
            : !device.Online ? DeviceOfflineReason
            : !device.HasCapability(DeviceCapabilities.Files) ? NoFilesReason
            : null;

        string? execReason =
            device is null ? DeviceMissingReason
            : !device.Online ? DeviceOfflineReason
            : !device.HasCapability(DeviceCapabilities.Exec) ? NoExecReason
            : device.AgentOutdated ? device.AgentProblem
            : !device.HarnessReady ? device.HarnessProblem ?? "Харнес устройства не готов"
            : null;

        return new ProjectCapabilities(
            CapabilityHost.Device, project.DeviceId,
            new ProjectCapabilityGroup(CapabilityHost.Device, filesReason is null, filesReason, ProjectFeatures.FileBound),
            platform,
            new ProjectCapabilityGroup(CapabilityHost.Off, false, ServerContentOffReason, ProjectFeatures.ServerContent),
            new ProjectCapabilityGroup(CapabilityHost.Off, false, TranscriptOnDeviceReason, ProjectFeatures.Transcript),
            new ProjectExecCapability(execReason is null, execReason),
            PluginsFor(project));
    }
}
