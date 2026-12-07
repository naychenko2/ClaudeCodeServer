using System.Text;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services;

public enum TaskPregateStatus
{
    // Прогон состоялся (зелёный или красный), результат записан в задачу
    Recorded,
    NotFound,
    // Подсистема test-runs выключена — шва нет, прогонять нечем
    Disabled,
    // Не шаг/доработка или нет собственного дерева: предгейт задачу не касается
    NotApplicable,
    // Прогон не состоялся (дерево занято, потолок, «Стоп», нет git): результат не записан
    NotRun,
}

public sealed record TaskPregateOutcome(TaskPregateStatus Status, string Text, PregateRecord? Record = null);

// Запуск предгейта шага (NC-P1b): общий для ручки POST /api/tasks/{id}/pregate и инструмента pregate.
// Шов ITaskPregate опциональный (вертикаль TestRuns отключаемая), сам прогон ничего не знает о задачах:
// здесь вердикт превращается в запись трекера, которую видит ревьюер; закрытие шага запись не блокирует.
public sealed class TaskPregateService(TaskManager tasks, ProjectManager projects, IWorktreeHeadReader heads,
    ITaskPregate? pregate = null)
{
    public async Task<TaskPregateOutcome> RunAsync(string ownerId, string taskId, string sessionId, CancellationToken ct)
    {
        var task = tasks.GetById(taskId);
        if (task is null || task.OwnerId != ownerId)
            return new(TaskPregateStatus.NotFound, "Задача не найдена.");
        if (pregate is null)
            return new(TaskPregateStatus.Disabled, "Предгейт выключен на этом сервере (подсистема test-runs): предгейт не запускается.");
        if (!PregateRules.Applies(task.Role, task.WorktreePath))
            return new(TaskPregateStatus.NotApplicable, "Предгейт нужен только шагу или доработке с собственным деревом (role=step|rework и worktreePath).");
        var project = task.ProjectId is null ? null : projects.GetById(task.ProjectId);
        if (project is null)
            return new(TaskPregateStatus.NotRun, "Проект задачи не найден — предгейт не запущен.");

        // Начало предгейта: объяснение отбора (explain.json) берётся, только если оно свежее
        // этого момента — файл от прошлого предгейта описывал бы чужой набор проверок (В2-G1)
        var startedAt = DateTimeOffset.UtcNow;

        // Потолок прогона — от первого касания дерева: git-проверки (Head/IsClean/ChangedFiles)
        // входят в тот же бюджет, что и сами проверки. Иначе сумма (git + проверки) могла бы
        // перевалить MCP_TOOL_TIMEOUT хода, а ход обязан успеть ответить модели.
        // Значение приходит из шва (чужая реализация): мусор в нём — 0 (мгновенный отказ),
        // отрицательное (исключение на ручке) или слишком большое (нарушение инварианта
        // «потолок < MCP_TOOL_TIMEOUT») — в CancelAfter не годится, поэтому чистится на границе.
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var ceilingSeconds = PregateCeiling.Sanitize(pregate.CeilingSeconds);
        limit.CancelAfter(TimeSpan.FromSeconds(ceilingSeconds));
        var sha = heads.Head(task.WorktreePath!);
        if (sha is null)
            return new(TaskPregateStatus.NotRun, "Не удалось определить текущий коммит дерева шага — предгейт не запущен.");

        // Проверки идут по рабочему дереву, а вердикт привязывается к HEAD: грязное дерево дало бы зелёный
        // коду, которого в коммите нет. Чистота читается ДО прогона, HEAD сверяется ПОСЛЕ: дерево занято
        // блокировкой PregateService на время прогона, а правка файлов между проверками без коммита
        // сдвинула бы только чистоту, не HEAD — для вердикта по коммиту это не меняет привязки
        var clean = heads.IsClean(task.WorktreePath!);
        if (clean is null)
            return new(TaskPregateStatus.NotRun, "Не удалось прочитать состояние дерева шага (git status) — предгейт не запущен.");
        if (!clean.Value)
            return new(TaskPregateStatus.NotRun, "В дереве шага есть незакоммиченные или неотслеживаемые изменения: "
                + "результат привязывается к коммиту, а проверки идут по файлам. Закоммить правки и прогони предгейт снова.");
        // Потолок истёк на git-проверках — проверки уже не запустить: бюджет хода общий.
        // Потолок в отказе называем: иначе исполнитель не отличит исчерпание бюджета от
        // ошибки проверки.
        if (limit.IsCancellationRequested)
            return new(TaskPregateStatus.NotRun, $"Потолок предгейта {ceilingSeconds} с истёк на проверках дерева — предгейт не запущен.");

        var verdict = await pregate.RunAsync(new PregateRequest(project, task.WorktreePath!, sessionId,
            heads.ChangedFiles(task.WorktreePath!), PregateRules.UiRoutes(task.Description)), limit.Token);
        // Наш потолок истёк уже во время прогна: внешний CancelAfter бьёт по часам до git-проверок,
        // поэтому в отказ уходит «предгейт остановлен» без числа. Отличаем свой потолок от отмены
        // хода (ct): своего потолка он называет сам, с числом.
        if (limit.IsCancellationRequested && !ct.IsCancellationRequested)
            return new(TaskPregateStatus.NotRun, $"Потолок предгейта {ceilingSeconds} с истёк — предгейт остановлен (вместе с проверками дерева).");
        if (verdict.Refusal is { } refusal)
            return new(TaskPregateStatus.NotRun, "Предгейт не состоялся: " + refusal);
        if (!string.Equals(heads.Head(task.WorktreePath!), sha, StringComparison.OrdinalIgnoreCase))
            return new(TaskPregateStatus.NotRun, "Коммит дерева сменился во время прогона — результат не записан, прогони предгейт снова.");

        if (verdict.Unmeasured is { } unmeasured)
            return new(TaskPregateStatus.NotRun, "Предгейт не дал вердикта, результат не записан — " + unmeasured + ".");

        var red = verdict.Checks.Where(c => c.Status == PregateStatus.Red).ToList();
        var summary = PregateRules.Summary(verdict);
        var redKey = red.Count == 0 ? null : string.Join("|", red.Select(c => c.Name).Order(StringComparer.Ordinal));
        var nothing = verdict.NothingApplicable || verdict.Checks.Count == 0;
        if (nothing) summary = "NotRun: изменения не касаются ни одной проверки";
        // Объяснение отбора затронутого — в карточку шага рядом с вердиктом; вердикт не меняет
        var explain = ExplainBlock(task.WorktreePath!, startedAt);
        summary = summary.Length == 0 ? explain : summary + "\n" + explain;
        var record = tasks.RecordPregate(task.Id, sha, verdict.IsGreen && !nothing, summary, redKey, nothing);
        return new(TaskPregateStatus.Recorded, Format(verdict, sha, record, nothing), record);
    }

    // Строка «объяснение отбора недоступно» — и когда файла нет, и когда он не разбирается.
    // public: текст в карточке шага — контракт, на который опирается тест
    public const string ExplainUnavailable = "объяснение отбора недоступно";

    // Блок объяснения отбора к сводке предгейта (В2-G1): уровень прогона, число затронутых
    // тест-проектов и до 10 строк «проект ← файл (правило)» из .cc-attachments/pregate/explain.json
    // дерева шага. Файл берётся, только если он свежее начала текущого предгейта: объяснение от
    // прошлого прогона описывало бы чужой набор проверок. Любой сбой — строка недоступности:
    // вердикт от объяснения не зависит (запись вердикта идёт следом за этим вызовом),
    // исключение наружу не выходит
    internal static string ExplainBlock(string worktreePath, DateTimeOffset startedAt)
    {
        try
        {
            var path = SafePath.Join(worktreePath, ".cc-attachments/pregate/explain.json");
            var info = new FileInfo(path);
            // mtime ≥ начала предгейта: файл от прошлого прогона отсекается по времени
            if (!info.Exists || info.LastWriteTimeUtc < startedAt.ToUniversalTime())
                return ExplainUnavailable;
            var node = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(path));
            if (node is not System.Text.Json.Nodes.JsonObject root)
                return ExplainUnavailable;
            var lines = new List<string> { "Уровень: L0" };
            // Нет массива projects (ключа нет, projects: null или объект) — структура битая:
            // недоступно, а не «0 проектов, фолбэк» (фолбэка не было). Раньше projects!.Count
            // на хвосте бросал NRE и ронял предгейт ДО записи вердикта — вердикт терялся вовсе (R-В2-G1)
            var projects = root["projects"] as System.Text.Json.Nodes.JsonArray;
            if (projects is null)
                return ExplainUnavailable;
            var count = projects.Count;
            lines.Add(count > 0 ? $"Затронуто тест-проектов: {count}" : "Затронуто тест-проектов: 0 (сужения не было — фолбэк)");
            if (root["fallback"] is System.Text.Json.Nodes.JsonValue fb && fb.TryGetValue<string>(out var fallback))
                lines.Add($"Фолбэк: {fallback}");
            foreach (var p in projects.OfType<System.Text.Json.Nodes.JsonObject>().Take(10))
            {
                var projectPath = p["path"] is System.Text.Json.Nodes.JsonValue pv && pv.TryGetValue<string>(out var pathValue)
                    ? pathValue : null;
                var reason = p["reasons"] as System.Text.Json.Nodes.JsonArray;
                var first = reason?.OfType<System.Text.Json.Nodes.JsonObject>().FirstOrDefault();
                var file = first?["file"] is System.Text.Json.Nodes.JsonValue fv && fv.TryGetValue<string>(out var fileValue)
                    ? fileValue : null;
                var rule = first?["rule"] is System.Text.Json.Nodes.JsonValue rv && rv.TryGetValue<string>(out var ruleValue)
                    ? ruleValue : null;
                if (projectPath is null || file is null || rule is null) return ExplainUnavailable;
                lines.Add($"{projectPath} ← {file} ({rule})");
            }
            // До 10 строк перечисления; остальное — одной строкой с числом
            if (projects is { Count: > 10 }) lines.Add($"…и ещё {projects.Count - 10} проектов без перечисления");
            return string.Join('\n', lines);
        }
        // Любой сбой чтения или разбора (включая непредвиденный) — недоступно: инварианты
        // «нет/битый/устарел — недоступно» и «исключение не выходит». Отмены внутри блока нет
        // (никакого токена сюда не доходит), поэтому catch (Exception) без фильтра не глотает OCE
        catch (Exception)
        { return ExplainUnavailable; }
    }

    private static string Format(PregateVerdict verdict, string sha, PregateRecord? record, bool nothing)
    {
        var text = new StringBuilder();
        text.Append(nothing ? "Предгейт NotRun (проверять нечего)"
                : verdict.IsGreen ? "Предгейт ЗЕЛЁНЫЙ" : "Предгейт КРАСНЫЙ").Append(" по коммиту ")
            .Append(sha.Length > 8 ? sha[..8] : sha).Append('\n');
        foreach (var c in verdict.Checks)
        {
            var mark = c.Status switch
            {
                PregateStatus.Green => c.Detail.Length > 0 ? "⚠" : "✓",
                PregateStatus.Red => "✗",
                _ => "–",
            };
            text.Append(mark).Append(' ').Append(c.Name);
            // Длительность выполненной проверки — вверх до целой секунды, чтобы короткая не читалась «0 с»
            if (c.ElapsedSeconds is { } sec) text.Append(" — ").Append((long)Math.Ceiling(sec)).Append(" с");
            if (c.Detail.Length > 0) text.Append(": ").Append(c.Detail);
            text.Append('\n');
        }
        if (!verdict.IsGreen)
            text.Append(record is { RedStreak: >= PregateRules.MaxRedStreak }
                ? "Второй красный подряд по той же причине: доклад постановщику уходит с сервера, самому звать не нужно."
                : "Исправь причину, закоммить и прогони предгейт снова.");
        return text.ToString().TrimEnd();
    }
}
