using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm; // ModelCellRules — нормализация ячеек усилия этапа

namespace ClaudeHomeServer.Services.Tasks;

// Область шаблона: глобальный (правит админ) или проектный (правит владелец проекта, И8).
public enum WorkflowTemplateScope { Global, Project }

// Строка списка: шаблон вместе с областью (у проектного — id проекта).
public sealed record WorkflowTemplateEntry(WorkflowTemplateScope Scope, string? ProjectId, WorkflowTemplate Template);

public enum WorkflowTemplateErrorKind { Validation, Conflict, NotFound, Forbidden }

// Отказ стора: вызывающая сторона (REST B1c) раскладывает по Kind в 400/409/404/403.
public sealed class WorkflowTemplateException(
    WorkflowTemplateErrorKind kind, string message, IReadOnlyList<string>? errors = null) : Exception(message)
{
    public WorkflowTemplateErrorKind Kind { get; } = kind;
    // Для Validation — полный список ошибок WorkflowRules.Validate.
    public IReadOnlyList<string> Errors { get; } = errors ?? [];
}

// Стор шаблонов процесса фичи (разрез docs/research/ai-fabrika-workflow-cut-2026-11.md §1, §4):
// data/workflow-templates.json. Файл в data/ — в бэкап попадает по умолчанию (BackupPaths
// работает от обратного), tasks.json не трогается никогда (И4).
//
// - Каждое сохранение идёт через WorkflowRules.Validate, Version +1; старые версии не храним.
// - Встроенные пресеты живут в коде (BuiltInKey): удалить нельзя, «сбросить к коду» можно.
// - Все методы чтения отдают КОПИИ: живой объект наружу не уходит, правка копии стор не меняет.
// - Единственный экземпляр (singleton) и один лок на файл: запись = клон снимка → правка →
//   атомарный JsonFileStore.Save → подмена снимка. Сбой записи оставляет прежний снимок.
// - Битый файл JsonFileStore уносит в .corrupt-*.bak, стор поднимается на пресетах кода;
//   исключение из конструктора не выходит.
public sealed class WorkflowTemplateStore
{
    public const int FormatVersion = 1;
    public const string FullCycleKey = "full-cycle";
    public const string FastTrackKey = "fast-track";
    public const string ParallelCycleKey = "parallel-cycle";
    // Контур штаба (B1, ADR-043 §3): маршрут фичи чата-штаба — план, шаги, финал, мерж.
    public const string TeamKey = "team";

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        WriteIndented = true,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    private readonly string _path;
    private readonly ILogger<WorkflowTemplateStore>? _log;
    private readonly object _lock = new();
    private WorkflowTemplateFile _file;
    // Файл записан более новым кодом: читаем на пресетах, не перезаписываем чужой формат.
    private readonly bool _futureFormat;

    public WorkflowTemplateStore(IConfiguration config, ILogger<WorkflowTemplateStore>? log = null)
        : this(ResolvePath(config), log, withBuiltIns: true) { }

    // Прямой конструктор для тестов: произвольный путь файла.
    public WorkflowTemplateStore(string path, ILogger<WorkflowTemplateStore>? log = null)
        : this(path, log, withBuiltIns: true) { }

    // Шов для тестов (минор ревью R-M1+M2): стор с ПУСТЫМ каталогом — пресеты кода сюда не
    // добавляются. В работе пустого каталога не бывает (EnsureBuiltIns всегда), состояние нужно
    // только чтобы проверить guard маркера M1: при пустом каталоге фичу не запираем.
    internal static WorkflowTemplateStore EmptyCatalogForTests(string path) => new(path, null, withBuiltIns: false);

    private WorkflowTemplateStore(string path, ILogger<WorkflowTemplateStore>? log, bool withBuiltIns)
    {
        _path = path;
        _log = log;
        _file = new WorkflowTemplateFile { Version = FormatVersion };
        try
        {
            var loaded = JsonFileStore.Load<WorkflowTemplateFile>(_path, JsonOpts, _log);
            if (loaded is { Version: > FormatVersion })
            {
                _futureFormat = true;
                _log?.LogWarning("{Path}: формат v{V} новее кода (v{Code}) — файл игнорируется, запись отключена",
                    _path, loaded.Version, FormatVersion);
            }
            else if (loaded is not null)
            {
                _file = Sanitize(loaded);
            }
        }
        catch (Exception ex)
        {
            _log?.LogError(ex, "{Path}: шаблоны не прочитаны, стартуем на пресетах кода", _path);
        }
        if (withBuiltIns) EnsureBuiltIns(_file);
    }

    private static string ResolvePath(IConfiguration config)
    {
        var dataPath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        return Path.Combine(Path.GetDirectoryName(dataPath)!, "workflow-templates.json");
    }

    // Встроенные пресеты в коде, версия v2 (разрез d605d245 §1.6): этап «Интервью» у всех
    // пресетов и атрибуты Show/Approval/Executor у интерактивных ролей. Id стабильный и
    // производный от ключа: BasedOn проектных шаблонов ссылается на него, он не должен
    // меняться между перезапусками.
    public static WorkflowTemplate BuiltInPreset(string key) => key switch
    {
        FullCycleKey => Preset(key, "Полный цикл",
            "Все этапы конвейера: нарезка, дизайн и QA — по необходимости.",
            InterviewOptional(),
            new() { Role = TaskRoles.Cut, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional, Show = true, Approval = false },
            new() { Role = TaskRoles.Plan, Presence = WorkflowStagePresence.On, Show = true, Approval = false },
            new() { Role = TaskRoles.Step, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Review, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
            new() { Role = TaskRoles.Final, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Merge, Presence = WorkflowStagePresence.On }),
        FastTrackKey => Preset(key, "Быстрый трек",
            "Малая фича: без нарезки, дизайна и QA; план — по необходимости.",
            new() { Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Off },
            new() { Role = TaskRoles.Cut, Presence = WorkflowStagePresence.Off },
            new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Off },
            // План без показа (разрез §1.6): результат plan-задачи не выводится карточкой.
            new() { Role = TaskRoles.Plan, Presence = WorkflowStagePresence.Optional, Show = false },
            new() { Role = TaskRoles.Step, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Review, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Off },
            new() { Role = TaskRoles.Final, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Merge, Presence = WorkflowStagePresence.On }),
        // Третий пресет — графовой формы (разрез 2 §1.10): две линии шага параллельно и
        // отдельная ветка QA плана. Presence — по образцу full-cycle (съёмные там же, где у
        // него); несъёмные (step/final/merge) — всегда «on», их требует WorkflowRules.
        // Имена qa-этапов (G7, a5d0c76e): qa-plan и qa делят роль (линии у qa нет) — по правилу
        // WorkflowRules у каждого обязателен Title, различный в группе; без них граф показал бы
        // две неотличимые «Проверки». Остальным этапам имени не нужно: их роли в шаблоне уникальны.
        // Атрибуты интерактивных этапов — как у full-cycle (разрез d605d245 §1.6).
        ParallelCycleKey => Preset(key, "Параллельный цикл",
            "Две линии работы: шаг по бэку и фронту параллельно, проверка плана — отдельной веткой.",
            InterviewOptional(),
            new() { Role = TaskRoles.Cut, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional, Show = true, Approval = false },
            new() { Role = TaskRoles.Plan, Presence = WorkflowStagePresence.On, Show = true, Approval = false },
            new()
            {
                Id = "qa-plan", Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional,
                After = ["design"], Specialty = PersonaSpecialty.Tester, Title = "Проверка плана",
            },
            new() { Id = "step-back", Role = TaskRoles.Step, Lane = "back", After = ["plan"] },
            new() { Id = "step-front", Role = TaskRoles.Step, Lane = "front", After = ["plan"] },
            new() { Role = TaskRoles.Review, After = ["step-back", "step-front"] },
            new() { Id = "qa", Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional, After = ["review", "qa-plan"], Title = "Проверка" },
            new() { Role = TaskRoles.Final },
            new() { Role = TaskRoles.Merge }),
        // Контур штаба (B1, ADR-043 §3): фича чата-штаба идёт интервью (по ситуации), планом,
        // затем шагами, финальной проверкой и мержем. Все этапы, кроме интервью, «on»: штабная
        // фича не бывает без шагов и финала — «Запустить» заводит step-задачи, а финал
        // закрывает контур. План штаба — единственный пресет с согласованием по умолчанию
        // (разрез d605d245 §1.6: «Согласование по умолчанию включено только там, где оно уже
        // было») и Executor=staff.
        TeamKey => Preset(key, "Контур штаба",
            "Фича чата-штаба: план, шаги, финальная проверка и мерж.",
            InterviewOptional(),
            new() { Role = TaskRoles.Plan, Presence = WorkflowStagePresence.On, Show = true, Approval = true, Executor = WorkflowStageExecutors.Staff },
            new() { Role = TaskRoles.Step, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Final, Presence = WorkflowStagePresence.On },
            new() { Role = TaskRoles.Merge, Presence = WorkflowStagePresence.On }),
        _ => throw new ArgumentException($"неизвестный встроенный пресет «{key}»", nameof(key)),
    };

    // Интервью «по ситуации» с показом брифа и без согласования (разрез d605d245 §1.6):
    // общий этап трёх пресетов; у fast-track интервью выключено (off).
    private static WorkflowStage InterviewOptional() => new()
    {
        Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional, Show = true, Approval = false,
    };

    public static readonly IReadOnlyList<string> BuiltInKeys =
        [FullCycleKey, FastTrackKey, ParallelCycleKey, TeamKey];

    // Пресет: в записи этапа — только то, что отличается от значения по умолчанию
    // (id = роль — WorkflowGraph.Normalize; «после» = предыдущий в списке там же; Presence =
    // «on» — в самом WorkflowStage). Порядок списка — топологический: After ссылается только
    // на более ранние. Version — версия контента пресета (v2 — интерактивные этапы,
    // разрез d605d245); FormatVersion файла при этом НЕ растёт (поля аддитивные).
    private static WorkflowTemplate Preset(string key, string name, string description,
        params WorkflowStage[] stages) => new()
    {
        Id = $"builtin-{key}",
        Name = name,
        Description = description,
        Version = 2,
        BuiltInKey = key,
        Stages = [.. stages],
    };

    // Кодовая v1 пресета (до интерактивных этапов, разрез d605d245 §1.7): нужна ТОЛЬКО для
    // сравнения сохранённой копии при обновлении до v2 (EnsureBuiltIns) — «админ не правил».
    // Производная от v2: v1 = v2 минус interview-этапы и минус поля Show/Approval/Executor
    // (v2 построена из v1 только их добавлением). Каталог v1 не отдаёт: живой пресет — v2.
    private static WorkflowTemplate PresetV1Of(WorkflowTemplate v2) => new()
    {
        Id = v2.Id,
        Name = v2.Name,
        Description = v2.Description,
        Version = 1,
        BuiltInKey = v2.BuiltInKey,
        Stages = v2.Stages
            .Where(s => s.Role != TaskRoles.Interview)
            .Select(s => new WorkflowStage
            {
                Role = s.Role, Id = s.Id, Title = s.Title, After = s.After, Lane = s.Lane,
                Presence = s.Presence, Specialty = s.Specialty, PersonaId = s.PersonaId, Prompt = s.Prompt,
                // фича 446f75cc: поле входит в производную v1 — иначе копия v1 молча теряла бы его
                // при сравнении содержимого (разрез f7f0b82b §2.1).
                OnReportPrompt = s.OnReportPrompt,
                TierStrong = s.TierStrong, TierMedium = s.TierMedium, TierWeak = s.TierWeak,
                EffortStrong = s.EffortStrong, EffortMedium = s.EffortMedium, EffortWeak = s.EffortWeak,
                DefaultTier = s.DefaultTier, DisallowedTools = s.DisallowedTools, McpAllow = s.McpAllow,
                StallMinutes = s.StallMinutes, StallPolicy = s.StallPolicy,
            }).ToList(),
    };

    // Глобальные шаблоны, затем (если задан projectId) проектные. Копии.
    public IReadOnlyList<WorkflowTemplateEntry> List(string? projectId = null)
    {
        lock (_lock)
        {
            var result = _file.Global
                .Select(t => new WorkflowTemplateEntry(WorkflowTemplateScope.Global, null, Clone(t)))
                .ToList();
            if (!string.IsNullOrEmpty(projectId) && _file.Projects.TryGetValue(projectId, out var own))
                result.AddRange(own.Select(t => new WorkflowTemplateEntry(WorkflowTemplateScope.Project, projectId, Clone(t))));
            return result;
        }
    }

    public WorkflowTemplate? Get(string id, WorkflowTemplateScope scope, string? projectId = null)
    {
        lock (_lock)
        {
            var found = ListFor(_file, scope, projectId, create: false)?.FirstOrDefault(t => t.Id == id);
            return found is null ? null : Clone(found);
        }
    }

    // Сохранить шаблон (создать или обновить по Id). Version у входа игнорируется: её ставит стор.
    // expectedVersion — оптимистичная проверка: версия, которую видел редактор; не совпала с
    // текущей — отказ Conflict («шаблон изменился»). null — без проверки (правка поверх
    // последнего состояния): так два параллельных сохранения дают N+1 и N+2, а не теряют правку.
    // Новый шаблон: Version = 1, встроенным стать не может. Существующий: BuiltInKey сохраняется.
    public WorkflowTemplate Save(WorkflowTemplate template, WorkflowTemplateScope scope,
        string? projectId = null, int? expectedVersion = null)
    {
        var incoming = template is null ? null : Clone(template);
        var errors = WorkflowRules.Validate(incoming);
        if (incoming is not null && string.IsNullOrWhiteSpace(incoming.Name))
            errors.Add("шаблон: имя не задано.");
        if (errors.Count > 0)
            throw new WorkflowTemplateException(WorkflowTemplateErrorKind.Validation,
                "шаблон не прошёл проверку: " + string.Join(" ", errors), errors);

        incoming = Normalize(incoming!);
        if (scope == WorkflowTemplateScope.Global)
        {
            // Оба признака — только проектные: глобальный шаблон не «форкнут» и ничей вариант
            // по умолчанию не заменяет (иначе пометка глобального молча правила бы всех).
            incoming.BasedOn = null;
            incoming.PreferForNewFeatures = false;
        }

        lock (_lock)
        {
            EnsureWritable();
            var next = CloneFile(_file);
            var list = ListFor(next, scope, projectId, create: true)!;
            var existing = list.FindIndex(t => t.Id == incoming.Id);
            if (existing < 0)
            {
                if (expectedVersion is > 0)
                    throw new WorkflowTemplateException(WorkflowTemplateErrorKind.Conflict, "шаблон изменился: его уже нет.");
                incoming.Version = 1;
                incoming.BuiltInKey = null;
                list.Add(incoming);
            }
            else
            {
                var current = list[existing];
                if (expectedVersion is { } expected && expected != current.Version)
                    throw new WorkflowTemplateException(WorkflowTemplateErrorKind.Conflict,
                        $"шаблон изменился: версия {current.Version}, ожидалась {expected}.");
                incoming.Version = current.Version + 1;
                incoming.BuiltInKey = current.BuiltInKey;
                list[existing] = incoming;
            }
            Commit(next);
            return Clone(incoming);
        }
    }

    // Встроенный удалить нельзя; отсутствующий — NotFound.
    public void Delete(string id, WorkflowTemplateScope scope, string? projectId = null)
    {
        lock (_lock)
        {
            EnsureWritable();
            var next = CloneFile(_file);
            var list = ListFor(next, scope, projectId, create: false);
            var existing = list?.FindIndex(t => t.Id == id) ?? -1;
            if (list is null || existing < 0)
                throw new WorkflowTemplateException(WorkflowTemplateErrorKind.NotFound, "шаблон не найден.");
            if (list[existing].BuiltInKey is not null)
                throw new WorkflowTemplateException(WorkflowTemplateErrorKind.Forbidden,
                    "встроенный шаблон удалить нельзя — можно сбросить к коду.");
            list.RemoveAt(existing);
            Commit(next);
        }
    }

    // Сбросить встроенный пресет к коду: содержимое из кода, Version = текущая + 1.
    public WorkflowTemplate ResetBuiltIn(string builtInKey)
    {
        if (!BuiltInKeys.Contains(builtInKey))
            throw new WorkflowTemplateException(WorkflowTemplateErrorKind.NotFound, $"встроенный пресет «{builtInKey}» не найден.");
        lock (_lock)
        {
            EnsureWritable();
            var next = CloneFile(_file);
            var fresh = BuiltInPreset(builtInKey);
            var idx = next.Global.FindIndex(t => t.BuiltInKey == builtInKey);
            if (idx < 0) next.Global.Insert(0, fresh);
            else
            {
                fresh.Version = next.Global[idx].Version + 1;
                next.Global[idx] = fresh;
            }
            Commit(next);
            return Clone(fresh);
        }
    }

    private void EnsureWritable()
    {
        if (_futureFormat)
            throw new WorkflowTemplateException(WorkflowTemplateErrorKind.Forbidden,
                "файл шаблонов записан более новой версией сервера — запись отключена.");
    }

    private void Commit(WorkflowTemplateFile next)
    {
        next.Version = FormatVersion;
        JsonFileStore.Save(_path, next, JsonOpts);
        _file = next;
    }

    private static List<WorkflowTemplate>? ListFor(WorkflowTemplateFile file, WorkflowTemplateScope scope,
        string? projectId, bool create)
    {
        if (scope == WorkflowTemplateScope.Global) return file.Global;
        if (string.IsNullOrWhiteSpace(projectId))
            throw new WorkflowTemplateException(WorkflowTemplateErrorKind.Validation, "для проектного шаблона нужен projectId.");
        if (file.Projects.TryGetValue(projectId, out var list)) return list;
        if (!create) return null;
        return file.Projects[projectId] = [];
    }

    // Пресеты кода, которых нет в файле, добавляются в начало (порядок: full-cycle,
    // fast-track, parallel-cycle, team). Сохранённая копия v1, совпадающая с кодовой v1 по
    // СОДЕРЖИМОМУ (этапы + имя + описание; админ не правил), обновляется до v2 на месте
    // (разрез d605d245 §1.7): содержимое — кодовый v2, Version — прежний + 1 (монотонно; для
    // нетронутой копии это 1→2). Правленая копия — в том числе с изменённым только именем или
    // описанием (доработка P2-1, пункт 3) — остаётся как есть: в редакторе у неё «Доступно
    // обновление» (WorkflowTemplateMeta.DiffFromPreset > 0), сброс — ResetBuiltIn. Повторный
    // прогон идемпотентен: обновлённая копия уже не совпадает с v1.
    private static void EnsureBuiltIns(WorkflowTemplateFile file)
    {
        var at = 0;
        foreach (var key in BuiltInKeys)
        {
            var idx = file.Global.FindIndex(t => t.BuiltInKey == key);
            if (idx < 0)
            {
                file.Global.Insert(at, BuiltInPreset(key));
            }
            else if (WorkflowTemplateMeta.SameContent(file.Global[idx], PresetV1Of(BuiltInPreset(key))))
            {
                var fresh = BuiltInPreset(key);
                fresh.Version = file.Global[idx].Version + 1;
                file.Global[idx] = fresh;
            }
            at++;
        }
    }

    // Файл из диска мог быть правлен руками: null-элементы и пустые списки не должны ронять стор.
    private static WorkflowTemplateFile Sanitize(WorkflowTemplateFile file)
    {
        file.Global = (file.Global ?? []).Where(t => t is not null).ToList();
        file.Projects = (file.Projects ?? new())
            .ToDictionary(p => p.Key, p => (p.Value ?? []).Where(t => t is not null).ToList(), StringComparer.Ordinal);
        foreach (var t in file.Global.Concat(file.Projects.Values.SelectMany(v => v)))
            t.Stages ??= [];
        return file;
    }

    // Триммим строки, которые Validate сравнивает после Trim, и клампим порог молчания (И3).
    private static WorkflowTemplate Normalize(WorkflowTemplate t)
    {
        t.Name = t.Name.Trim();
        foreach (var s in t.Stages)
        {
            s.Role = s.Role.Trim();
            s.Presence = s.Presence.Trim();
            // Имя этапа (G7): та же нормализация, что проверяет Validate, — «пустая → null».
            s.Title = string.IsNullOrWhiteSpace(s.Title) ? null : s.Title.Trim();
            // «Оркестратору после доклада» (фича 446f75cc): обрезка краёв, пустая строка → null
            // (null не записывается — WhenWritingNull на поле; формат старых записей не меняется).
            s.OnReportPrompt = string.IsNullOrWhiteSpace(s.OnReportPrompt) ? null : s.OnReportPrompt.Trim();
            s.StallPolicy = string.IsNullOrWhiteSpace(s.StallPolicy) ? null : s.StallPolicy.Trim();
            s.StallMinutes = WorkflowRules.NormalizeStall(s.StallMinutes);
            // Ячейки усилия — trim + нижний регистр, пусто → null (та же нормализация,
            // что у ячеек усилия специальности: SpecialtySettingsStore.NormalizeSettings).
            s.EffortStrong = ModelCellRules.NormalizeEffortCell(s.EffortStrong);
            s.EffortMedium = ModelCellRules.NormalizeEffortCell(s.EffortMedium);
            s.EffortWeak = ModelCellRules.NormalizeEffortCell(s.EffortWeak);
        }
        return t;
    }

    private static WorkflowTemplate Clone(WorkflowTemplate t) =>
        JsonSerializer.Deserialize<WorkflowTemplate>(JsonSerializer.Serialize(t, JsonOpts), JsonOpts)!;

    private static WorkflowTemplateFile CloneFile(WorkflowTemplateFile f) =>
        JsonSerializer.Deserialize<WorkflowTemplateFile>(JsonSerializer.Serialize(f, JsonOpts), JsonOpts)!;
}
