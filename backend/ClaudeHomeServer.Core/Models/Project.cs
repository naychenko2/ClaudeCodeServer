using System.Text.Json.Serialization;

namespace ClaudeHomeServer.Models;

// Значок проекта (ADR-009 §6). Номера закреплены ЯВНО, значение 1 выведено из
// обращения: в старом сторе им была растровая картинка (Image), enum лежит на диске
// числом, и без явных номеров каждая старая запись молча стала бы «значковой» с пустым
// значком. Ту же дисциплину обязан соблюдать любой, кто добавит сюда новое значение.
// Image = 3 — картинка, загруженная владельцем (ревизия ADR-009 от 01.10.2026); номер 1
// по-прежнему не используется: старая растровая запись не должна стать «новой картинкой».
public enum ProjectIconKind { Initials = 0, Glyph = 2, Image = 3 }

// Вид проекта (ADR-040). Числа закреплены явно, как у ProjectIconKind: enum лежит на диске
// числом. Personal — проект «Личное» из отдельного стора personal-projects.json; в
// projects.json такие записи не попадают, поле — маркер для защиты в глубину.
public enum ProjectKind { Regular = 0, Personal = 1 }

// Тег проекта — элемент реестра общих тегов (имя, порядок, цвет)
public sealed class ProjectTag
{
    public string Name { get; set; } = "";
    public int Order { get; set; }
    public string? Color { get; set; }
}

// Кто завёл тему чатов / назначил её чату
public static class SubjectSources
{
    public const string Ai = "ai";
    public const string Human = "human";
}

// Тема чатов проекта — элемент Project.SubjectRegistry. Не путать с Session.Topic (значок
// чата). CreatedBy = ai — тему завела модель, и уборка пустых тем вправе её удалить; любое
// ручное действие с темой (переименование, порядок, цвет, перенос чата в неё) переводит её
// в human, и такую тему уборка не трогает никогда.
public sealed class ProjectSubject
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Name { get; set; } = "";
    public int Order { get; set; }
    public string? Color { get; set; }
    public string CreatedBy { get; set; } = SubjectSources.Human;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

// Строка ручной правки реестра тем (PUT /api/projects/{id}/subjects): Id известной темы —
// правка, без Id — новая тема человека. Order null — порядок по позиции в запросе.
public sealed record ProjectSubjectEdit(string? Id, string Name, int? Order = null, string? Color = null);

// Иконка проекта: инициалы+цвет по умолчанию, подобранный значок или загруженная
// владельцем картинка опционально. Значок — данные записи (ADR-009 §6), картинка —
// файл в data/project-icon-images/{id}/ (ревизия ADR-009 от 01.10.2026).
public class ProjectIcon
{
    public ProjectIconKind Kind { get; set; } = ProjectIconKind.Initials;
    // Ключ цвета из палитры AGENT_COLORS фронта (yellow/orange/blue/green/purple/red/brown/cyan/pink)
    public string? Color { get; set; }
    // Подобранный значок; null — не подбирался. Заполнен ⇔ Kind может быть Glyph.
    public ProjectGlyph? Glyph { get; set; }
    // Имя файла загруженной картинки (icon-{guid}.{ext}), оно же cache-buster у GET
    // icon/image; null — картинку не загружали. Заполнен ⇔ Kind может быть Image.
    public string? ImageFile { get; set; }
}

// Значок (ADR-009 §6): имя иконки из белого списка lucide. Рисованные моделью пути
// вырезаны — значок всегда называется именем (инвариант держит валидатор на входе
// в стор, ProjectIconGlyphService.ValidateGlyph).
public sealed class ProjectGlyph
{
    // Имя из белого списка lucide
    public string? Name { get; set; }
    public DateTime SetAt { get; set; }
}

// Состояние фона проекта (ADR-008 §6). Pending — генерация в работе (протухает через
// 10 минут, если сервер упал), Standard — пользователь вернул стандартный дудл,
// Failed — генерация не удалась (повтор только руками).
public enum ProjectBackgroundKind { Pending, Generated, Standard, Failed }

// Фон проекта: сам тайл лежит файлом в data/project-backgrounds/{id}/, в записи — только
// ссылка и состояние (стор читается и пишется целиком, тайл на 2-6 КБ ему не место).
public sealed class ProjectBackground
{
    public ProjectBackgroundKind Kind { get; set; }
    // Имя файла в data/project-backgrounds/{id}/ (только при Kind == Generated)
    public string? TileFile { get; set; }
    public DateTime? StartedAt { get; set; }
    public DateTime? GeneratedAt { get; set; }
    public int Attempts { get; set; }
    // no-model | bad-json | rejected | io
    public string? FailReason { get; set; }
}

public class Project
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public string Name { get; set; } = "";
    public string RootPath { get; set; } = "";
    // Устройство локального проекта (ADR-016): null — серверный проект, иначе id устройства
    // владельца (DesktopDevice.Id), и RootPath — путь НА ЭТОМ устройстве, а не на сервере.
    // Спрашивать «локальный ли проект» — только через ProjectCapabilities (сторож G10).
    // Смена при существующих чатах запрещена (409). Nullable-поле: старые записи
    // projects.json читаются серверными, BackupSchema.Version не двигается.
    public string? DeviceId { get; set; }
    // Предмет ребёнка (детский режим, ADR-041): id ChildSubject, к которому привязан проект.
    // Единственная точка правды связи (у ChildSubject поля ProjectId нет). Что можно проекту-предмету —
    // только через ProjectCapabilities.ChildSubject, инлайновых проверок не заводим.
    public string? ChildSubjectId { get; set; }
    [JsonIgnore] public bool IsChildSubject => !string.IsNullOrEmpty(ChildSubjectId);
    // Вид проекта; обычный в файл не пишется — projects.json остаётся прежним
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public ProjectKind Kind { get; set; } = ProjectKind.Regular;
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public string? OwnerId { get; set; }
    // Группа проектов; null = проект вне групп. GroupId = id сферы (см. Sphere)
    public string? GroupId { get; set; }
    [JsonIgnore] public string? SphereId => GroupId;
    public string? DifyDatasetId { get; set; }
    public string? SystemPrompt { get; set; }
    public bool ShowHiddenFiles { get; set; } = false;
    public Dictionary<string, List<string>>? DocumentTags { get; set; }
    // Область документации для панели «Документы». Везде null — «дефолт», а пустой
    // список — осознанный выбор «ничего отсюда»:
    //   DocsFolders    — папки (относительные пути от RootPath), дефолт docs/;
    //   DocsRootFiles  — файлы в корне поимённо, дефолт README.md (в корне лежит и код,
    //                    поэтому папкой он не выбирается — только конкретные файлы);
    //   DocsTypes      — группы типов файлов («markdown», «pdf», «visio»…), дефолт markdown;
    //   DocsHome       — документ «Начала» панели; null — авто (README в корне).
    //   DocsExcludeFolders — подпапки, вычитаемые из выбранных папок (workdir спайков,
    //                    демо-данные рядом с документацией); null — исключений нет.
    public List<string>? DocsFolders { get; set; }
    public List<string>? DocsRootFiles { get; set; }
    public List<string>? DocsTypes { get; set; }
    public string? DocsHome { get; set; }
    public List<string>? DocsExcludeFolders { get; set; }
    // Реестр общих тегов проекта (имя, порядок, цвет) — per-owner изоляция
    public List<ProjectTag> TagRegistry { get; set; } = [];
    // Правила авто-разрешений/запретов для permission-запросов (см. PermissionRule)
    public List<PermissionRule>? PermissionRules { get; set; }
    // Кастомные колонки Kanban-доски проекта; null = дефолтные 3 (по категориям статусов)
    public List<BoardColumn>? BoardColumns { get; set; }
    // Git: clone URL репозитория на Forgejo (null — remote не подключён; сам факт
    // «в папке есть git» определяется по .git, отдельного флага нет)
    public string? GitRemoteUrl { get; set; }
    // Режим документов: авто-commit после каждого хода Claude (+push при GitAutoPush)
    public bool GitAutoCommit { get; set; } = false;
    public bool GitAutoPush { get; set; } = false;
    // Проектный override промпта AI-генерации сообщения коммита (панель «Изменения»);
    // null — использовать глобальный (User.GitCommitPrompt) или дефолт. Пусто ("") = очищено.
    public string? CommitPromptOverride { get; set; }
    // Иконка проекта: инициалы+цвет по умолчанию, картинка (сгенерированная/загруженная) опционально
    public ProjectIcon Icon { get; set; } = new();
    // Дефолт-персона проекта («руководитель проекта»): итог онбординга проекта.
    // null — онбординг проекта не пройден.
    public string? DefaultPersonaId { get; set; }
    // Сессия незавершённого онбординга проекта — для резюма прерванного интервью.
    // Чистится при финализации (назначении дефолт-персоны проекта из этой сессии).
    // Сирота (сессию удалили через DELETE /api/chats/{id}) НЕ ломает повторный вход:
    // OnboardingController.StartProject нормализует ссылку на чтении — GetOwned по
    // несуществующему id даёт null и создаёт свежую сессию (каскада на удаление не нужно).
    public string? OnboardingSessionId { get; set; }
    // Дискриминатор «новый проект» для каркаса знакомства v2: null — создан до фичи
    // (каркас не предлагаем никогда), "pending" — новый, можно предложить (ставит Create),
    // "none" — человек отказался, иначе — ключ применённого пресета (ProjectPreset).
    // Миграции стора нет и быть не может: проход «всем null → none» неидемпотентен —
    // первый же рестарт погасил бы предложение у нового проекта. Nullable-поле в списке
    // projects.json формат стора не ломает, BackupSchema.Version не поднимаем.
    public string? PresetKey { get; set; }
    // Выход из баннера знакомства (D2, разрез онбординга): null — обычный проект,
    // "declined" — человек снял баннер (POST /intro/decline), обратно — /intro/restore.
    // При declined надстройка проектного знакомства не живёт (OnboardingPrompts.ProjectOverlayActive).
    // Аддитивное поле: старые записи projects.json читаются штатно, BackupSchema.Version не двигаем.
    public string? IntroState { get; set; }
    // Чем знакомство завершено: null — не завершено, "quick" — быстрый проход (Б3),
    // "interview" — интервью. Пишет финализация; DTO отдаёт как есть (introCompletedVia).
    public string? IntroCompletedVia { get; set; }
    // Ключи серверов личного реестра MCP, включённых В ЭТОМ проекте — allow-модель доступа:
    // сервер доезжает в проект только при явном включении. null/пустой список = «не включён
    // никто». Ось каскада реестр → проект → персона (см. SessionManager.BuildExternalMcpProvider).
    public List<string>? McpServersOn { get; set; }
    // Фон рабочего пространства. null = генерацию НИКОГДА не пробовали —
    // единственный кандидат массового прогона (ADR-008 §10).
    public ProjectBackground? Background { get; set; }
    // Руки на устройстве локального проекта (ADR-016 §7) — одно из условий
    // ProjectCapabilities.HandsRefusal. Это свойство чата, а не хода: начатые чаты подхватят
    // перемену со следующего сообщения через перезапуск CLI. Дефолт false — формат не ломается.
    public bool HandsEnabled { get; set; }
    // Автоимпорт «Историй решений»: наблюдать ветку ccs/dossiers/v1 и подтягивать
    // паспорта по новому tip (сценарий «вторая машина / сосед по общей папке» —
    // ветку привозит чужой git pull, DossierAutoImporter только читает её).
    public bool AutoImportDossiers { get; set; } = false;
    // Порог автоправила архивации чатов проекта (флаг chat-auto-archive): убирать в архив
    // чаты проекта без сообщений дольше N дней. null = наследовать личный порог владельца
    // (User.ArchiveAfterDays); явное значение перекрывает его для этого проекта.
    // Nullable с дефолтом: старые записи projects.json читаются штатно, стор уже в бэкапе.
    public int? ArchiveAfterDays { get; set; }
    // Темы чатов проекта. Правка — только через ProjectManager.
    // Аддитивные поля: старые записи projects.json читаются штатно, BackupSchema.Version
    // не двигается.
    public List<ProjectSubject> SubjectRegistry { get; set; } = [];
    // Нижняя граница фонового разбора: ставится на первом тике, где флаг владельца включён.
    // Фон берёт только чаты с активностью не раньше неё, залежи — только кнопкой.
    public DateTime? SubjectsSweepSince { get; set; }
    // Участники общего проекта (shared-projects, разрез §2.1, S1-1). «Нет участников» —
    // всегда null: пустой список нормализуется в null на записи, и в projects.json поле
    // не пишется вовсе (WhenWritingNull). Старые записи без поля читаются штатно: миграции
    // нет, BackupSchema.Version не двигается (разрез §6.3); откат кода молча потеряет поле —
    // проект снова станет личным, это принято.
    private List<ProjectMember>? _members;
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<ProjectMember>? Members
    {
        get => _members;
        set => _members = value is { Count: 0 } ? null : value;
    }

    // Бывшие участники общего проекта (след отзыва/ухода). Как и Members: пусто — null,
    // в projects.json не пишется; повторное приглашение убирает человека из списка.
    // Старые записи без поля читаются штатно: миграции нет, BackupSchema.Version не двигается.
    private List<FormerProjectMember>? _formerMembers;
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<FormerProjectMember>? FormerMembers
    {
        get => _formerMembers;
        set => _formerMembers = value is { Count: 0 } ? null : value;
    }
}

/// <summary>Значения <see cref="Project.IntroState"/> (D2, выход из баннера знакомства).</summary>
public static class ProjectIntroState
{
    // Человек снял баннер знакомства — надстройка проектного знакомства не живёт
    public const string Declined = "declined";
    // Знакомство завершено быстрым проходом (Б3): руководитель и каркас решены одним кликом.
    // Отличается от производного "done" в DTO (есть руководитель И каркас не в pending):
    // это ЯРЛЫК стора, что быстрый проход уже прошёл — повтор отвечает 409.
    public const string Done = "done";
}
